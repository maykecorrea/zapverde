'use strict';

const { loadDB, saveDB, addActivityLog } = require('./db');
const { callGroqChat, extractSafeJsonObject } = require('./aiEngine');
const {
  normalizeSearchText,
  canonicalizeQueryTokens,
  retrieveCatalogForQuery,
  analyzeRequestedItemsAgainstCatalog,
  isInternalCodeOnlyDesc,
  parseMoneyVal
} = require('./catalogSearch');
const {
  normalizePhone,
  getSessionState,
  sendWhatsAppMessage,
  sendWhatsAppProductCard,
  resolvePendingStockCheck,
  saveLearnedKnowledge
} = require('./whatsappManager');
const {
  syncOrderConvenioDebt,
  isClientConvenioActive,
  isConvenioPayment,
  extractConvenioAccountName
} = require('./convenioHelper');

const PENDING_STATE_TTL_MS = 30 * 60 * 1000;
const PENDING_CHECK_TTL_MS = 12 * 60 * 60 * 1000;
const VALID_ORDER_STATUSES = ['novo', 'preparando', 'saiu_entrega', 'concluido', 'cancelado'];
const ORDER_STATUS_LABELS = {
  novo: 'Novo',
  preparando: 'Preparando',
  saiu_entrega: 'Saiu para entrega',
  concluido: 'Concluído',
  cancelado: 'Cancelado'
};
const LONG_MESSAGE_CHAR_LIMIT = 280;
const LONG_MESSAGE_LINE_LIMIT = 5;
const SENSITIVE_MESSAGE_RE = /(?:\b(?:estorn|reembols|devolv|cancel|cobran[cç]|protest|advogad|bloque|negativ|demit|perdo|pix\s+errad)[a-zà-ú]*|\b(?:descontos?|gra[cç]a|gr[aá]tis|d[ií]vidas?|juros|multas?|processo|procon|judicial|cpf|cnpj|senha|chave\s+pix|banco|ag[eê]ncia|conta\s+corrente|(?:dados|n[uú]mero|clonad\w*|recusad\w*)\s+d[eo]\s+cart[aã]o|cart[aã]o\s+(?:clonad\w*|recusad\w*|bloquead\w*)|spc|scr|serasa|perd[aã]o|abono|fiado|boleto|acordo)\b)/i;

// Lightweight per-user in-memory state so Clara and the Bot remember pending clarifications across turns
const claraUserState = new Map();

function getPendingState(userId) {
  const st = claraUserState.get(userId);
  if (!st) return null;
  if (Date.now() - (st.updatedAt || 0) > PENDING_STATE_TTL_MS) {
    claraUserState.delete(userId);
    return null;
  }
  return st;
}

function setPendingState(userId, state) {
  if (!state) {
    claraUserState.delete(userId);
    return;
  }
  claraUserState.set(userId, { ...state, updatedAt: Date.now() });
}

function escapeRegex(str = '') {
  return String(str || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildBrPhoneCandidates(raw = '') {
  const digits = normalizePhone(raw);
  if (!digits) return [];
  const candidates = new Set([digits]);
  if (digits.startsWith('55') && digits.length === 13 && digits[4] === '9') {
    candidates.add(digits.slice(0, 4) + digits.slice(5));
  } else if (digits.startsWith('55') && digits.length === 12) {
    candidates.add(digits.slice(0, 4) + '9' + digits.slice(4));
  }
  return Array.from(candidates);
}

function getCanonicalBrPhoneKey(raw = '') {
  const digits = normalizePhone(raw);
  if (!digits) return '';
  if (digits.startsWith('55') && digits.length === 13 && digits[4] === '9') {
    return digits.slice(0, 4) + digits.slice(5);
  }
  return digits;
}

function phonesMatchBR(a = '', b = '') {
  const candsA = buildBrPhoneCandidates(a);
  const candsB = buildBrPhoneCandidates(b);
  if (candsA.length === 0 || candsB.length === 0) return false;
  const maxLenA = Math.max(...candsA.map(c => c.length));
  const maxLenB = Math.max(...candsB.map(c => c.length));
  if (maxLenA < 10 || maxLenB < 10) {
    return candsA[0] === candsB[0];
  }
  return candsA.some(ca => candsB.includes(ca));
}

function phoneMatchesQueryDigits(storedPhoneRaw = '', queryDigits = '') {
  const qDigits = String(queryDigits || '').replace(/\D/g, '');
  if (qDigits.length < 4) return false;
  if (qDigits.length >= 10) {
    return phonesMatchBR(storedPhoneRaw, qDigits);
  }
  const storedDigits = normalizePhone(storedPhoneRaw) || String(storedPhoneRaw || '').replace(/\D/g, '');
  if (!storedDigits) return false;
  return storedDigits.endsWith(qDigits) || storedDigits.includes(qDigits);
}

function nameMatchesQuery(nameRaw = '', qNorm = '', qToks = []) {
  if (!qNorm || qNorm.length < 2) return false;
  const nameNorm = normalizeSearchText(nameRaw);
  if (!nameNorm) return false;
  if (nameNorm === qNorm) return true;
  if (new RegExp(`(?:^|\\s)${escapeRegex(qNorm)}(?:\\s|$)`).test(nameNorm)) return true;
  if (qNorm.length >= 4 && nameNorm.includes(qNorm)) return true;
  if (qToks.length > 0) {
    const words = nameNorm.split(/\s+/).filter(Boolean);
    return qToks.every(t => words.some(w => w === t || (t.length >= 3 && w.startsWith(t))));
  }
  return false;
}

function isFreshAwaitingOwnerCheck(pendingStockCheck) {
  if (!pendingStockCheck || pendingStockCheck.status !== 'awaiting_owner') return false;
  if (pendingStockCheck.askedAt) {
    const askedMs = new Date(pendingStockCheck.askedAt).getTime();
    if (Number.isFinite(askedMs) && (Date.now() - askedMs) > PENDING_CHECK_TTL_MS) {
      return false;
    }
  }
  return true;
}

function isLongOrSensitiveMessage(text = '') {
  const str = String(text || '').trim();
  if (!str) return false;
  if (str.length > LONG_MESSAGE_CHAR_LIMIT) return true;
  const nonEmptyLines = str.split(/\r?\n/).filter(l => l.trim().length > 0).length;
  if (nonEmptyLines > LONG_MESSAGE_LINE_LIMIT) return true;
  if (SENSITIVE_MESSAGE_RE.test(str)) return true;
  const moneyMatches = str.match(/R\$\s*(\d{1,3}(?:\.\d{3})*(?:,\d{1,2})?|\d+(?:[.,]\d{1,2})?)/gi) || [];
  for (const mm of moneyMatches) {
    const val = parseMoneyVal(mm);
    if (val >= 200) return true;
  }
  return false;
}

function isAffirmativeConfirmation(text = '') {
  const n = normalizeSearchText(text);
  if (!n) return false;
  if (/\b(nao|espera|calma|cancela|para|troca|muda|outro|outra|errado|errada|mas)\b/.test(n)) {
    return false;
  }
  return /^(sim|pode|pode enviar|pode mandar|envia|envia sim|enviar|manda|manda sim|mande|confirmo|confirma|confirmado|ok|isso|isso mesmo|perfeito|bora|vai|claro|positivo)\b/.test(n);
}

function normalizeOrderStatus(raw = '') {
  const n = normalizeSearchText(raw).replace(/\s+/g, '_');
  if (VALID_ORDER_STATUSES.includes(n)) return n;
  if (/\b(novo|recebid|abert|pendent)/.test(n)) return 'novo';
  if (/\b(prepar|produ[cç]|fazendo|separa)/.test(n)) return 'preparando';
  if (/\b(saiu|entrega|motoboy|rota|enviad|caminho)/.test(n)) return 'saiu_entrega';
  if (/\b(conclu|entregu|finaliz|pront)/.test(n)) return 'concluido';
  if (/\b(cancel)/.test(n)) return 'cancelado';
  return '';
}

function parsePositiveBrPrice(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  const rawStr = String(raw).trim();
  if (!rawStr) return null;
  if (/^\s*-/.test(rawStr) || /R\$\s*-/i.test(rawStr)) return null;
  const num = parseMoneyVal(raw);
  if (!Number.isFinite(num) || num <= 0) return null;
  return { value: Number(num.toFixed(2)), formatted: num.toFixed(2).replace('.', ',') };
}

function formatBrMoneyShort(val) {
  const num = Number(val || 0);
  if (!Number.isFinite(num)) return '0,00';
  return num.toFixed(2).replace('.', ',');
}

function syncInactiveConvenioIds(ws) {
  if (!ws) return;
  if (!ws.business || typeof ws.business !== 'object') ws.business = {};
  const inactiveIds = (ws.clients || [])
    .filter(c => c && c.id && c.convenioActive === false)
    .map(c => c.id);
  if (inactiveIds.length > 0) ws.business.inactiveConvenioClientIds = inactiveIds;
  else delete ws.business.inactiveConvenioClientIds;
}

function buildOrderStatusWhatsAppMessage(ws, ord) {
  const numStr = `#${String(ord.orderNumber || 1).padStart(3, '0')}`;
  const bizName = ws.business?.name || 'nosso atendimento';
  const itemsText = (ord.items || []).map(it => `• ${it.qty || 1}x *${it.product}* — R$ ${it.unitPrice || '0,00'}`).join('\n');
  const totalStr = formatBrMoneyShort(ord.total);

  const statusHeadlines = {
    novo: `Oi *${ord.customerName}*! ✅ Recebemos o seu pedido *${numStr}* na *${bizName}*!`,
    preparando: `Oi *${ord.customerName}*! 🍳 Seu pedido *${numStr}* já está sendo *preparado* aqui na *${bizName}*!`,
    saiu_entrega: `Oi *${ord.customerName}*! 🛵 Boa notícia: seu pedido *${numStr}* acabou de *sair para entrega*!`,
    concluido: `Oi *${ord.customerName}*! 💚 Seu pedido *${numStr}* foi *concluído*! Muito obrigado pela preferência na *${bizName}*!`,
    cancelado: `Oi *${ord.customerName}*! Informamos que o pedido *${numStr}* na *${bizName}* foi cancelado. Se precisar de algo, estamos à disposição!`
  };

  const lines = [statusHeadlines[ord.status] || statusHeadlines.novo];
  if (itemsText) lines.push('', itemsText);
  lines.push('', `💰 *Total:* R$ ${totalStr} (${ord.paymentMethod || 'A combinar'})`);
  if (isConvenioPayment(ord.paymentMethod)) {
    const holder = ord.convenioClientName || extractConvenioAccountName(ord.notes || '') || ord.customerName;
    lines.push(`📒 *Convênio (Marcar):* registrado no débito da conta de *${holder}*.`);
  }
  if (ord.deliveryAddress) lines.push(`📍 *Entrega:* ${ord.deliveryAddress}`);
  return lines.join('\n');
}

function isWhatsAppReady(ws, userId) {
  const live = getSessionState(userId);
  const qrConnected = live?.status === 'connected';
  const metaReady = Boolean(ws?.whatsapp?.metaPhoneNumberId && ws?.whatsapp?.metaAccessToken);
  return {
    ready: qrConnected || metaReady,
    qrConnected,
    metaReady,
    phoneNumber: live?.phoneNumber || ws?.whatsapp?.phoneNumber || ''
  };
}

function buildPendingChecksList(ws) {
  return (ws?.conversations || [])
    .filter(c => isFreshAwaitingOwnerCheck(c?.crm?.pendingStockCheck))
    .map(c => ({
      convId: c.id,
      code: c.crm.pendingStockCheck.code || '',
      kind: c.crm.pendingStockCheck.kind || 'stock',
      itemName: c.crm.pendingStockCheck.itemName || '',
      question: c.crm.pendingStockCheck.question || '',
      customerName: c.customerName || `+${c.customerPhone}`,
      customerPhone: c.customerPhone || '',
      askedAt: c.crm.pendingStockCheck.askedAt || ''
    }));
}

function formatConvCandidate(conv, source = 'conversation') {
  return {
    source,
    convId: conv.id,
    jid: conv.jid || '',
    phone: conv.customerPhone || '',
    name: conv.customerName || `+${conv.customerPhone}`,
    aiPaused: Boolean(conv.aiPaused),
    pendingStockCheck: isFreshAwaitingOwnerCheck(conv.crm?.pendingStockCheck) ? conv.crm.pendingStockCheck : null,
    lastMessages: (conv.messages || []).slice(-4).map(m => `${m.sender === 'customer' ? 'Cliente' : 'Loja'}: ${String(m.text || '').slice(0, 140)}`)
  };
}

function doesTargetQueryMatchConv(conv, targetQuery = '') {
  const rawQ = String(targetQuery || '').trim();
  if (!rawQ) return true;
  if (!conv) return false;
  const digits = rawQ.replace(/\D/g, '');
  const qNorm = normalizeSearchText(rawQ);
  const qToks = canonicalizeQueryTokens(rawQ).filter(t => t.length >= 2);
  const phoneMatch = digits.length >= 4 && phoneMatchesQueryDigits(conv.customerPhone || conv.jid || '', digits);
  const nameMatch = nameMatchesQuery(conv.customerName || '', qNorm, qToks);
  return phoneMatch || nameMatch;
}

function findTargetCandidates(ws, { targetConvId = '', targetQuery = '', useActiveChat = false, activeChatId = '' } = {}) {
  const convs = Array.isArray(ws?.conversations) ? ws.conversations : [];
  const clients = Array.isArray(ws?.clients) ? ws.clients : [];
  const contacts = Array.isArray(ws?.waContacts) ? ws.waContacts : [];
  const rawQ = String(targetQuery || '').trim();

  // 1. Exact convId match — ONLY when targetQuery is empty OR actually matches this conversation!
  if (targetConvId) {
    const exact = convs.find(c => c.id === targetConvId);
    if (exact && (!rawQ || doesTargetQueryMatchConv(exact, rawQ))) {
      return [formatConvCandidate(exact, 'conversation')];
    }
  }

  // 2. Active open chat pronoun reference — do NOT override a non-empty mismatched targetQuery
  if (useActiveChat && activeChatId) {
    const active = convs.find(c => c.id === activeChatId);
    if (active && (!rawQ || doesTargetQueryMatchConv(active, rawQ))) {
      return [formatConvCandidate(active, 'active_conversation')];
    }
  }

  const digits = rawQ.replace(/\D/g, '');
  const qNorm = normalizeSearchText(rawQ);
  const qToks = canonicalizeQueryTokens(rawQ).filter(t => t.length >= 2);
  if (!rawQ) return [];

  const seenKeys = new Set();
  const out = [];
  const pushUnique = (entry) => {
    const brKey = getCanonicalBrPhoneKey(entry.phone || entry.jid || '');
    const key = entry.convId || brKey || normalizeSearchText(entry.name);
    if (!key || seenKeys.has(key)) return;
    if (brKey && brKey.length >= 10) {
      if (seenKeys.has(brKey)) return;
      seenKeys.add(brKey);
    }
    seenKeys.add(key);
    out.push(entry);
  };

  // Match conversations first (highest signal!)
  for (const c of convs) {
    const phoneMatch = digits.length >= 4 && phoneMatchesQueryDigits(c.customerPhone || c.jid || '', digits);
    const nameMatch = nameMatchesQuery(c.customerName || '', qNorm, qToks);
    if (phoneMatch || nameMatch) {
      pushUnique(formatConvCandidate(c, 'conversation'));
    }
  }

  // Match registered clients (CL)
  for (const cl of clients) {
    const names = Array.isArray(cl.names) ? cl.names : [];
    const phones = Array.isArray(cl.phones) ? cl.phones : [];
    const nameMatch = names.some(n => nameMatchesQuery(n, qNorm, qToks));
    const phoneMatch = digits.length >= 4 && phones.some(ph => phoneMatchesQueryDigits(ph, digits));
    if (nameMatch || phoneMatch) {
      const ph = phones[0] || '';
      const linkedConv = ph ? convs.find(c => phonesMatchBR(c.customerPhone || c.jid || '', ph)) : null;
      pushUnique({
        source: 'client',
        clientId: cl.id || '',
        convId: linkedConv?.id || '',
        jid: linkedConv?.jid || '',
        phone: linkedConv?.customerPhone || ph,
        name: names[0] || linkedConv?.customerName || ph,
        aiPaused: Boolean(linkedConv?.aiPaused),
        pendingStockCheck: isFreshAwaitingOwnerCheck(linkedConv?.crm?.pendingStockCheck) ? linkedConv.crm.pendingStockCheck : null,
        lastMessages: linkedConv ? (linkedConv.messages || []).slice(-4).map(m => `${m.sender === 'customer' ? 'Cliente' : 'Loja'}: ${String(m.text || '').slice(0, 140)}`) : []
      });
    }
  }

  // Match synced WA contacts (if present)
  for (const ct of contacts) {
    const nm = `${ct.name || ''} ${ct.notify || ''}`.trim();
    const ph = ct.phone || '';
    const phoneMatch = digits.length >= 4 && phoneMatchesQueryDigits(ph, digits);
    const nameMatch = nameMatchesQuery(nm, qNorm, qToks);
    if (phoneMatch || nameMatch) {
      const linkedConv = ph ? convs.find(c => phonesMatchBR(c.customerPhone || c.jid || '', ph)) : null;
      pushUnique({
        source: 'contact',
        convId: linkedConv?.id || '',
        jid: linkedConv?.jid || ct.jid || '',
        phone: linkedConv?.customerPhone || ph,
        name: ct.name || ct.notify || `+${normalizePhone(ph)}`,
        aiPaused: Boolean(linkedConv?.aiPaused),
        pendingStockCheck: isFreshAwaitingOwnerCheck(linkedConv?.crm?.pendingStockCheck) ? linkedConv.crm.pendingStockCheck : null,
        lastMessages: linkedConv ? (linkedConv.messages || []).slice(-4).map(m => `${m.sender === 'customer' ? 'Cliente' : 'Loja'}: ${String(m.text || '').slice(0, 140)}`) : []
      });
    }
  }

  // If user gave a full raw phone number and no saved entry matched
  if (out.length === 0 && digits.length >= 10 && digits.length <= 15 && !/[a-zA-Z]{2,}/.test(rawQ)) {
    const clean = normalizePhone(digits);
    if (clean) {
      out.push({
        source: 'raw_phone',
        convId: '',
        jid: '',
        phone: clean,
        name: `+${clean}`,
        aiPaused: false,
        pendingStockCheck: null,
        lastMessages: []
      });
    }
  }

  return out.slice(0, 8);
}

function findProductCandidates(ws, productQuery = '', { includeInactive = false } = {}) {
  const all = (ws?.products || []).filter(Boolean);
  const pool = includeInactive ? all : all.filter(p => p.active !== false);
  const q = String(productQuery || '').trim();
  if (!q) return [];
  const exactId = all.find(p => p.id === q);
  if (exactId && (includeInactive || exactId.active !== false)) return [exactId];
  const qNorm = normalizeSearchText(q);
  const exactName = pool.filter(p => normalizeSearchText(p.name || '') === qNorm);
  if (exactName.length === 1) return exactName;

  const ret = retrieveCatalogForQuery(pool, { incomingText: q, maxCount: 8 });
  if (!ret.isOutOfMenu && ret.candidates.length > 0) return ret.candidates;
  const multi = analyzeRequestedItemsAgainstCatalog(pool, { incomingText: q, history: [] });
  if (multi.allCandidates.length > 0) return multi.allCandidates.slice(0, 8);
  return pool
    .filter(p => normalizeSearchText(`${p.name || ''} ${p.category || ''}`).includes(qNorm))
    .slice(0, 8);
}

function findClientCandidates(ws, { clientId = '', targetQuery = '' } = {}) {
  const clients = Array.isArray(ws?.clients) ? ws.clients : [];
  if (clientId) {
    const exact = clients.find(c => c && c.id === clientId);
    if (exact) return [exact];
  }
  const rawQ = String(targetQuery || '').trim();
  if (!rawQ) return [];
  const digits = rawQ.replace(/\D/g, '');
  const qNorm = normalizeSearchText(rawQ);
  const qToks = canonicalizeQueryTokens(rawQ).filter(t => t.length >= 2);
  return clients.filter(cl => {
    if (!cl) return false;
    const names = Array.isArray(cl.names) ? cl.names : [];
    const phones = Array.isArray(cl.phones) ? cl.phones : [];
    const nameMatch = names.some(n => nameMatchesQuery(n, qNorm, qToks));
    const phoneMatch = digits.length >= 4 && phones.some(ph => phoneMatchesQueryDigits(ph, digits));
    return nameMatch || phoneMatch;
  }).slice(0, 8);
}

function findOrderCandidates(ws, { orderId = '', orderNumber = null, targetQuery = '' } = {}) {
  const orders = [...(ws?.orders || [])].filter(Boolean)
    .sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));
  if (orderId) {
    const exact = orders.find(o => o.id === orderId);
    if (exact) return [exact];
  }
  const rawNum = orderNumber !== null && orderNumber !== undefined ? String(orderNumber).replace(/[^\d]/g, '') : '';
  if (rawNum) {
    const num = parseInt(rawNum, 10);
    if (Number.isFinite(num) && num > 0) {
      const byNum = orders.filter(o => Number(o.orderNumber) === num);
      if (byNum.length > 0) return byNum;
    }
  }
  const rawQ = String(targetQuery || '').trim();
  if (!rawQ) return [];
  const numInQuery = rawQ.match(/^#?(\d{1,5})$/);
  if (numInQuery) {
    const num = parseInt(numInQuery[1], 10);
    const byNum = orders.filter(o => Number(o.orderNumber) === num);
    if (byNum.length > 0) return byNum;
  }
  const digits = rawQ.replace(/\D/g, '');
  const qNorm = normalizeSearchText(rawQ);
  const qToks = canonicalizeQueryTokens(rawQ).filter(t => t.length >= 2);
  return orders.filter(o => {
    const phoneMatch = digits.length >= 4 && phoneMatchesQueryDigits(o.customerPhone || '', digits);
    const nameMatch = nameMatchesQuery(o.customerName || '', qNorm, qToks);
    return phoneMatch || nameMatch;
  }).slice(0, 8);
}

function findMemoryCandidates(ws, { memoryIndex = null, memoryId = '', memoryQuery = '' } = {}) {
  const list = Array.isArray(ws?.business?.learnedFaq) ? ws.business.learnedFaq : [];
  if (list.length === 0) return [];
  const rawIdx = memoryIndex !== null && memoryIndex !== undefined ? String(memoryIndex).replace(/[^\d]/g, '') : '';
  if (rawIdx) {
    const idx = parseInt(rawIdx, 10) - 1;
    if (Number.isFinite(idx) && idx >= 0 && idx < list.length && list[idx]) {
      return [{ index: idx + 1, entry: list[idx] }];
    }
    return [];
  }
  if (memoryId) {
    const idx = list.findIndex(it => it && it.id === memoryId);
    if (idx >= 0) return [{ index: idx + 1, entry: list[idx] }];
    return [];
  }
  const rawQ = String(memoryQuery || '').trim();
  if (!rawQ) return [];
  const qNorm = normalizeSearchText(rawQ);
  const qToks = canonicalizeQueryTokens(rawQ).filter(t => t.length >= 2);
  const matches = [];
  list.forEach((it, idx) => {
    if (!it) return;
    const hay = `${it.itemName || ''} ${it.q || ''} ${it.a || ''}`.trim();
    if (nameMatchesQuery(hay, qNorm, qToks) || normalizeSearchText(hay).includes(qNorm)) {
      matches.push({ index: idx + 1, entry: it });
    }
  });
  return matches.slice(0, 8);
}

function resolveUnambiguousTarget(candidates, { explicitConvId = '', explicitQuery = '' } = {}) {
  if (!Array.isArray(candidates) || candidates.length === 0) return null;
  if (candidates.length === 1) return candidates[0];
  if (explicitConvId) {
    const byId = candidates.filter(c => c.convId === explicitConvId);
    if (byId.length === 1) return byId[0];
  }
  const rawQ = String(explicitQuery || '').trim();
  if (rawQ) {
    const qDigits = rawQ.replace(/\D/g, '');
    if (qDigits.length >= 10) {
      const byPhone = candidates.filter(c => phonesMatchBR(c.phone || c.jid || '', qDigits));
      if (byPhone.length === 1) return byPhone[0];
    }
    const qNorm = normalizeSearchText(rawQ);
    if (qNorm.length >= 2) {
      const exactName = candidates.filter(c => normalizeSearchText(c.name || '') === qNorm);
      if (exactName.length === 1) return exactName[0];
    }
  }
  return null;
}

function resolveUnambiguousProduct(candidates, { explicitProductId = '', explicitQuery = '' } = {}) {
  if (!Array.isArray(candidates) || candidates.length === 0) return null;
  if (candidates.length === 1) return candidates[0];
  if (explicitProductId) {
    const byId = candidates.filter(p => p.id === explicitProductId);
    if (byId.length === 1) return byId[0];
  }
  const qNorm = normalizeSearchText(explicitQuery || '');
  if (qNorm) {
    const exact = candidates.filter(p => normalizeSearchText(p.name || '') === qNorm);
    if (exact.length === 1) return exact[0];
  }
  return null;
}

function buildWorkspaceSnapshot(ws, userId, activeChatId = '') {
  const wa = isWhatsAppReady(ws, userId);
  const pending = buildPendingChecksList(ws);
  const allProducts = (ws?.products || []).filter(Boolean);
  const activeProducts = allProducts.filter(p => p.active !== false);
  const unpricedCount = activeProducts.filter(p => parseMoneyVal(p.price) <= 0).length;
  const soldOutCount = activeProducts.filter(p => p.availability === 'esgotado' || p.availability === 'indisponivel').length;
  const lowStockCount = activeProducts.filter(p => p.availability === 'ultimas_unidades').length;

  const allClients = (ws?.clients || []).filter(Boolean);
  const convenioActiveCount = allClients.filter(c => isClientConvenioActive(c)).length;
  const convenioInactiveCount = allClients.length - convenioActiveCount;
  const debtors = allClients
    .filter(c => Number(c.debtBalance || 0) > 0)
    .sort((a, b) => Number(b.debtBalance || 0) - Number(a.debtBalance || 0));
  const totalDebt = Number(debtors.reduce((s, c) => s + Number(c.debtBalance || 0), 0).toFixed(2));
  const topDebtors = debtors.slice(0, 5).map(c => ({
    id: c.id || '',
    name: String(c.names?.[0] || 'Cliente').slice(0, 40),
    phone: c.phones?.[0] || '',
    debtBalance: Number(Number(c.debtBalance || 0).toFixed(2)),
    convenioActive: isClientConvenioActive(c)
  }));

  const rawFaq = Array.isArray(ws?.business?.learnedFaq) ? ws.business.learnedFaq : [];
  const faqOffset = Math.max(0, rawFaq.length - 25);
  const learnedFaq = rawFaq.slice(-25).map((it, i) => ({
    index: faqOffset + i + 1,
    id: it?.id || '',
    kind: it?.kind || 'faq',
    label: String(it?.itemName || it?.q || '').slice(0, 50),
    value: it?.kind === 'stock'
      ? (it.available ? `TEM${it.price ? ` R$ ${it.price}` : ''}` : 'NÃO TEM')
      : String(it?.a || '').slice(0, 70)
  }));

  const rawIgnored = Array.isArray(ws?.ignoredPhones) ? ws.ignoredPhones : [];
  const ignoredPhones = rawIgnored.slice(0, 20).map(it => (
    typeof it === 'string'
      ? { id: '', phone: it, label: '' }
      : { id: it?.id || '', phone: it?.phone || '', label: String(it?.label || it?.name || '').slice(0, 30) }
  ));

  const convs = (ws?.conversations || []).slice(0, 12).map(c => {
    const freshPending = isFreshAwaitingOwnerCheck(c.crm?.pendingStockCheck);
    return {
      id: c.id,
      name: c.customerName || `+${c.customerPhone}`,
      phone: c.customerPhone || '',
      leadStatus: c.leadStatus || 'novo',
      unreadCount: Number(c.unreadCount || 0),
      aiPaused: Boolean(c.aiPaused),
      isOpenInScreen: Boolean(activeChatId && c.id === activeChatId),
      hasPending: freshPending,
      pendingItem: freshPending ? c.crm.pendingStockCheck.itemName : '',
      lastMessages: (c.messages || []).slice(-2).map(m => `${m.sender === 'customer' ? 'Cliente' : 'Loja'}: ${String(m.text || '').slice(0, 80)}`)
    };
  });

  const sortedOrders = [...(ws?.orders || [])].filter(Boolean)
    .sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));
  const recentOrders = sortedOrders.slice(0, 8).map(o => ({
    id: o.id || '',
    num: o.orderNumber,
    customer: String(o.customerName || 'Cliente').slice(0, 40),
    phone: o.customerPhone || '',
    total: Number(o.total || 0),
    payment: o.paymentMethod || 'A combinar',
    status: o.status || 'novo',
    pricePending: Boolean(o.pricePending),
    items: (o.items || []).map(it => `${it.qty || 1}x ${String(it.product || '').slice(0, 35)}`).join(', ').slice(0, 90)
  }));

  return {
    businessName: ws?.business?.name || 'seu negócio',
    botPaused: Boolean(ws?.botPaused),
    wa,
    productsCount: activeProducts.length,
    productsSummary: {
      activeCount: activeProducts.length,
      inactiveCount: allProducts.length - activeProducts.length,
      unpricedCount,
      soldOutCount,
      lowStockCount,
      sample: activeProducts.slice(0, 10).map(p => ({
        id: p.id,
        name: String(p.name || '').slice(0, 40),
        price: p.price || '',
        pixPrice: p.pixPrice || '',
        availability: p.availability || 'disponivel'
      }))
    },
    clientsCount: allClients.length,
    clientsSummary: {
      total: allClients.length,
      convenioActiveCount,
      convenioInactiveCount,
      totalDebt,
      topDebtors
    },
    ordersCount: sortedOrders.length,
    learnedFaqCount: rawFaq.length,
    learnedFaq,
    ignoredPhonesCount: rawIgnored.length,
    ignoredPhones,
    pendingChecks: pending,
    conversations: convs,
    recentOrders
  };
}

function buildLiveStatusReport(ws, userId, targetCandidates = [], productCandidates = [], pendingChecks = []) {
  const snap = buildWorkspaceSnapshot(ws, userId);
  const lines = [
    `WhatsApp: ${snap.wa.ready ? `conectado (${snap.wa.qrConnected ? 'QR Code' : 'Meta API'}${snap.wa.phoneNumber ? ` • +${snap.wa.phoneNumber}` : ''})` : 'desconectado'}.`,
    `Bot global: ${snap.botPaused ? 'PAUSADO' : 'ATIVO'}.`,
    `Catálogo: ${snap.productsSummary.activeCount} ativo(s), ${snap.productsSummary.inactiveCount} pausado(s), ${snap.productsSummary.unpricedCount} sem preço${snap.productsSummary.soldOutCount ? `, ${snap.productsSummary.soldOutCount} esgotado(s)` : ''}.`,
    `Clientes/Convênio: ${snap.clientsSummary.total} cliente(s) (${snap.clientsSummary.convenioActiveCount} ativos, ${snap.clientsSummary.convenioInactiveCount} inativos)${snap.clientsSummary.totalDebt > 0 ? ` • R$ ${formatBrMoneyShort(snap.clientsSummary.totalDebt)} em aberto` : ''}.`,
    `Pedidos: ${snap.ordersCount} | Memória aprendida: ${snap.learnedFaqCount} | Ignorados: ${snap.ignoredPhonesCount} | Pendências (<12h): ${pendingChecks.length}.`
  ];
  if (targetCandidates.length > 0) {
    lines.push(`Contato(s) encontrado(s): ${targetCandidates.slice(0, 4).map(t => `${t.name} (${t.phone || 'sem tel'}${t.aiPaused ? ', IA pausada' : ''})`).join('; ')}.`);
  }
  if (productCandidates.length > 0) {
    lines.push(`Produto(s): ${productCandidates.slice(0, 4).map(p => `${p.name} (R$ ${p.price || 'sob consulta'})`).join('; ')}.`);
  }
  return lines.join('\n');
}

function sanitizeHistory(history = []) {
  if (!Array.isArray(history)) return [];
  return history
    .slice(-12)
    .filter(m => m && m.text)
    .map(m => ({
      role: m.role === 'assistant' ? 'assistant' : 'user',
      content: String(m.text).slice(0, 700)
    }));
}

async function runBotReviewAndExecute({
  userId,
  ws,
  ownerMessage,
  claraMessageToBot,
  directive,
  activeChatId,
  pendingState,
  history
}) {
  const wa = isWhatsAppReady(ws, userId);
  const action = String(directive?.action || 'inspect_status').trim();

  // Routing safety (P0): when directive specifies a new targetQuery, explicit convId, or activeChat,
  // DISCARD stale pendingState.targetConvId so we never act on João when the owner asked about Maria.
  const explicitTargetQuery = String(directive?.targetQuery || '').trim();
  const explicitTargetConvId = String(directive?.targetConvId || '').trim();
  const useActiveChat = Boolean(directive?.useActiveChat && activeChatId);
  const inheritsPendingTarget = !explicitTargetQuery && !explicitTargetConvId && !useActiveChat;
  const effectiveTargetConvId = explicitTargetQuery
    ? explicitTargetConvId
    : (explicitTargetConvId || (inheritsPendingTarget ? (pendingState?.targetConvId || '') : ''));

  const targetCandidates = findTargetCandidates(ws, {
    targetConvId: effectiveTargetConvId,
    targetQuery: explicitTargetQuery,
    useActiveChat,
    activeChatId
  });
  const productQuery = String(directive?.productQuery || '').trim();
  const productCandidates = action === 'update_product_price'
    ? (directive?.productId || productQuery
      ? findProductCandidates(ws, directive?.productId || productQuery, { includeInactive: true })
      : [])
    : (productQuery ? findProductCandidates(ws, productQuery) : []);
  const pendingChecks = buildPendingChecksList(ws);

  // Fast path 1: inspect_status is strictly read-only, deterministic (0 extra LLM calls), and NEVER sets pendingState!
  if (action === 'inspect_status') {
    return {
      decision: 'executed',
      replyToClara: buildLiveStatusReport(ws, userId, targetCandidates, productCandidates, pendingChecks),
      executedActions: [],
      pendingStateUpdate: null,
      skipSynthesis: true
    };
  }

  // Fast path 2: explicit boolean toggle_bot_pause skips the extra Bot Executor LLM call
  if (action === 'toggle_bot_pause' && typeof directive?.paused === 'boolean') {
    const desired = directive.paused;
    const db = loadDB();
    const freshWs = db.workspaces?.[userId];
    if (!freshWs) throw new Error('Conta não encontrada.');
    freshWs.botPaused = desired;
    freshWs.updatedAt = new Date().toISOString();
    addActivityLog(
      freshWs,
      desired ? 'pause-circle' : 'play-circle',
      desired ? 'Bot pausado via Clara' : 'Bot retomado via Clara',
      'Alterado diretamente pelo chat da Clara.'
    );
    saveDB(db);
    return {
      decision: 'executed',
      replyToClara: desired
        ? 'Pronto! Pausei minhas respostas automáticas no WhatsApp.'
        : 'Pronto! Voltei a atender automaticamente no WhatsApp.',
      executedActions: [{ type: 'toggle_bot_pause', paused: desired, ok: true }],
      pendingStateUpdate: null,
      skipSynthesis: true
    };
  }

  // Extra candidate lists for new actions
  const orderCandidates = action === 'update_order_status'
    ? findOrderCandidates(ws, {
      orderId: directive?.orderId || '',
      orderNumber: directive?.orderNumber ?? null,
      targetQuery: explicitTargetQuery
    })
    : [];
  const clientCandidates = action === 'toggle_client_convenio'
    ? findClientCandidates(ws, {
      clientId: directive?.clientId || '',
      targetQuery: explicitTargetQuery
    })
    : [];
  const memoryCandidates = action === 'forget_memory'
    ? findMemoryCandidates(ws, {
      memoryIndex: directive?.memoryIndex ?? null,
      memoryId: directive?.memoryId || '',
      memoryQuery: directive?.memoryQuery || directive?.learnedItem || directive?.learnedQuestion || explicitTargetQuery
    })
    : [];

  const botSystemPrompt = `Você é o **Bot Executor de Atendimento** do sistema Eternity Arcana IA, conversando DIRETAMENTE com a **Clara** (operadora do dono do negócio "${ws.business?.name || 'Loja'}").
Analise o pedido contra os dados REAIS abaixo.
- Se estiver 100% claro, seguro e sem ambiguidade, retorne "decision": "execute".
- Se houver QUALQUER ambiguidade (0 ou >1 match), falta de informação, WhatsApp desconectado ao disparar, ou risco, retorne "decision": "discuss" com as opções reais!
- NUNCA invente IDs, telefones, pedidos ou preços!

ESTADO REAL AGORA:
- WhatsApp conectado: ${wa.ready ? `SIM (${wa.qrConnected ? 'QR Code' : 'Meta API'}${wa.phoneNumber ? ` • +${wa.phoneNumber}` : ''})` : 'NÃO (desconectado)'}
- Bot global pausado: ${ws.botPaused ? 'SIM' : 'NÃO'}
- Ação solicitada: "${action}"
- Mensagem da Clara: "${claraMessageToBot}"
- Diretiva: ${JSON.stringify(directive || {})}
- Candidatos de contato/conversa (${targetCandidates.length}):
${targetCandidates.length > 0
  ? targetCandidates.map((t, i) => `  ${i + 1}. [convId: ${t.convId || 'sem_conv'}] ${t.name} | Tel: ${t.phone || 'sem_tel'} | IA pausada: ${t.aiPaused ? 'SIM' : 'NÃO'}${t.pendingStockCheck ? ` | PENDÊNCIA: #${t.pendingStockCheck.code || ''} (${t.pendingStockCheck.kind}) "${t.pendingStockCheck.itemName}"` : ''}${t.lastMessages.length ? `\n     Últimas: ${t.lastMessages.join(' / ')}` : ''}`).join('\n')
  : '  (Nenhum.)'}
- Candidatos de produto (${productCandidates.length}):
${productCandidates.length > 0
  ? productCandidates.map((p, i) => `  ${i + 1}. [productId: ${p.id}] ${p.name} | R$ ${p.price || 'Sob consulta'}${p.pixPrice ? ` | Pix: R$ ${p.pixPrice}` : ''} | ${p.active === false ? 'PAUSADO' : (p.availability || 'disponivel')}${(p.description && !isInternalCodeOnlyDesc(p.description)) ? ` | ${String(p.description).slice(0, 80)}` : ''}`).join('\n')
  : '  (Nenhum.)'}
- Pendências awaiting_owner (<12h) (${pendingChecks.length}):
${pendingChecks.length > 0
  ? pendingChecks.map((pc, i) => `  ${i + 1}. [convId: ${pc.convId}] #${pc.code} (${pc.kind}) ${pc.customerName} (${pc.customerPhone}): "${pc.itemName}"`).join('\n')
  : '  (Nenhuma.)'}${orderCandidates.length ? `\n- Candidatos de pedido (${orderCandidates.length}):\n${orderCandidates.map((o, i) => `  ${i + 1}. [orderId: ${o.id}] #${String(o.orderNumber || 1).padStart(3, '0')} ${o.customerName} | R$ ${formatBrMoneyShort(o.total)} | ${o.status}`).join('\n')}` : ''}${clientCandidates.length ? `\n- Candidatos de cliente/Convênio (${clientCandidates.length}):\n${clientCandidates.map((c, i) => `  ${i + 1}. [clientId: ${c.id}] ${c.names?.[0] || 'Cliente'} | Tel: ${c.phones?.[0] || 'sem_tel'} | Convênio: ${isClientConvenioActive(c) ? 'ATIVO' : 'INATIVO'} | Débito: R$ ${formatBrMoneyShort(c.debtBalance)}`).join('\n')}` : ''}${memoryCandidates.length ? `\n- Candidatos de memória (${memoryCandidates.length}):\n${memoryCandidates.map(m => `  #${m.index} [${m.entry.id || ''}] ${m.entry.itemName || m.entry.q} -> ${m.entry.kind === 'stock' ? (m.entry.available ? 'TEM' : 'NÃO TEM') : String(m.entry.a || '').slice(0, 60)}`).join('\n')}` : ''}

REGRAS POR AÇÃO:
- "send_message": exige 1 contato válido, texto real ("finalMessage") e WA conectado. Se houver >1 contato, pergunte!
- "send_product": exige 1 contato válido, 1 produto exato ("resolvedProductId") e WA conectado.
- "resolve_pending": exige 1 pendência aberta (<12h), "pendingDecision" ("available"|"unavailable"|"faq_answer"), e opcionalmente "pendingPrice", "pendingAnswerText", "pendingCreateOrder", "pendingQty", "pendingPaymentMethod".
- "toggle_bot_pause": "botPaused" booleano claro.
- "toggle_chat_ai": 1 conversa e "chatAiPaused" booleano claro.
- "teach_memory": pergunta/item e resposta clara ou disponibilidade.
- "forget_memory": 1 entrada exata ("memoryIndex" 1-based ou "memoryId").
- "update_order_status": 1 pedido exato ("orderId"/"orderNumber") e "orderStatus" em [novo, preparando, saiu_entrega, concluido, cancelado].
- "toggle_client_convenio": 1 cliente exato ("clientId") e "convenioActive" booleano.
- "update_product_price": 1 produto exato ("resolvedProductId") e "newPrice" e/ou "newPixPrice" positivos.

RETORNE ESTRITAMENTE UM JSON VÁLIDO:
{
  "reasoning": "Análise curta",
  "decision": "execute" | "discuss",
  "replyToClara": "Mensagem objetiva para a Clara",
  "resolvedConvId": "",
  "resolvedPhone": "",
  "resolvedProductId": "",
  "finalMessage": "",
  "pendingDecision": "",
  "pendingPrice": "",
  "pendingAnswerText": "",
  "pendingCreateOrder": null,
  "pendingQty": null,
  "pendingPaymentMethod": "",
  "botPaused": null,
  "chatAiPaused": null,
  "learned": null,
  "orderId": "",
  "orderNumber": null,
  "orderStatus": "",
  "notifyWhatsApp": false,
  "memoryIndex": null,
  "memoryId": "",
  "clientId": "",
  "convenioActive": null,
  "newPrice": "",
  "newPixPrice": ""
}`;

  const draftFallbackState = (extra = {}) => ({
    action,
    directive: {
      ...directive,
      ...(extra.draftMessage ? { messageText: extra.draftMessage } : {})
    },
    ...(extra.draftMessage ? { draftMessage: extra.draftMessage } : {}),
    targetConvId: extra.targetConvId !== undefined
      ? extra.targetConvId
      : (targetCandidates.length === 1 ? targetCandidates[0].convId : ''),
    targetCandidates: extra.targetCandidates || targetCandidates.map(t => ({ convId: t.convId, name: t.name, phone: t.phone })),
    productCandidates: extra.productCandidates || productCandidates.map(p => ({ id: p.id, name: p.name, price: p.price })),
    ...(extra.awaitingSendConfirm ? { awaitingSendConfirm: true } : {}),
    ...(extra.lastError ? { lastError: extra.lastError } : {})
  });

  let botPlan;
  try {
    const botRes = await callGroqChat({
      apiKey: ws.apiKeys?.groqKey,
      messages: [
        { role: 'system', content: botSystemPrompt },
        ...sanitizeHistory(history).slice(-4),
        { role: 'user', content: `Pedido original do dono: "${ownerMessage}"` }
      ],
      temperature: 0.25,
      maxTokens: 1200,
      jsonMode: true
    });
    botPlan = extractSafeJsonObject(botRes.text);
  } catch (err) {
    const draftMsg = String(directive?.messageText || (inheritsPendingTarget ? pendingState?.draftMessage : '') || '').trim();
    return {
      decision: 'discuss',
      replyToClara: `Tive uma falha rápida ao analisar o pedido (${err.message}). Pode confirmar para quem e exatamente o que devo fazer?`,
      executedActions: [],
      pendingStateUpdate: draftFallbackState({ draftMessage: draftMsg, lastError: err.message }),
      skipSynthesis: true
    };
  }

  const replyToClara = String(botPlan.replyToClara || '').trim();
  const wantsExecute = botPlan.decision === 'execute';
  const executedActions = [];

  if (!wantsExecute) {
    const draftMsg = String(botPlan.finalMessage || directive?.messageText || '').trim();
    return {
      decision: 'discuss',
      replyToClara: replyToClara || 'Preciso de mais um detalhe antes de executar. Pode confirmar o contato e a ação exata?',
      executedActions: [],
      pendingStateUpdate: {
        ...draftFallbackState({ draftMessage: draftMsg }),
        lastBotQuestion: replyToClara
      },
      skipSynthesis: !replyToClara
    };
  }

  const isSamePendingSendConfirm = Boolean(
    inheritsPendingTarget &&
    pendingState?.awaitingSendConfirm &&
    pendingState?.action === 'send_message' &&
    isAffirmativeConfirmation(ownerMessage)
  );

  // Guard: never allow the LLM to guess one candidate out of >1 ambiguous matches!
  const getSafeTarget = () => resolveUnambiguousTarget(targetCandidates, {
    explicitConvId: explicitTargetConvId,
    explicitQuery: explicitTargetQuery
  });

  try {
    if (action === 'toggle_bot_pause') {
      const desired = typeof botPlan.botPaused === 'boolean'
        ? botPlan.botPaused
        : (typeof directive?.paused === 'boolean' ? directive.paused : !ws.botPaused);
      const db = loadDB();
      const freshWs = db.workspaces?.[userId];
      if (!freshWs) throw new Error('Conta não encontrada.');
      freshWs.botPaused = desired;
      freshWs.updatedAt = new Date().toISOString();
      addActivityLog(
        freshWs,
        desired ? 'pause-circle' : 'play-circle',
        desired ? 'Bot pausado via Clara' : 'Bot retomado via Clara',
        'Alterado diretamente pelo chat da Clara.'
      );
      saveDB(db);
      executedActions.push({ type: 'toggle_bot_pause', paused: desired, ok: true });
      return {
        decision: 'executed',
        replyToClara: desired ? 'Pronto! Pausei minhas respostas automáticas no WhatsApp.' : 'Pronto! Voltei a atender automaticamente no WhatsApp.',
        executedActions,
        pendingStateUpdate: null,
        skipSynthesis: true
      };
    }

    if (action === 'toggle_chat_ai') {
      const target = getSafeTarget();
      if (!target || !target.convId) {
        const msg = targetCandidates.length > 1
          ? `Encontrei ${targetCandidates.length} contatos parecidos: ${targetCandidates.map(t => `${t.name} (${t.phone || 'sem tel'})`).join(', ')}. Em qual conversa devo alterar a IA?`
          : 'Não consegui confirmar qual conversa você quer pausar/reativar. Me diz o nome ou número com DDD?';
        return {
          decision: 'discuss',
          replyToClara: msg,
          executedActions: [],
          pendingStateUpdate: draftFallbackState({ targetConvId: '' }),
          skipSynthesis: true
        };
      }
      const desired = typeof botPlan.chatAiPaused === 'boolean'
        ? botPlan.chatAiPaused
        : (typeof directive?.aiPaused === 'boolean' ? directive.aiPaused : !target.aiPaused);
      const db = loadDB();
      const freshWs = db.workspaces?.[userId];
      const conv = freshWs?.conversations?.find(c => c.id === target.convId);
      if (!conv) throw new Error('Conversa não encontrada.');
      conv.aiPaused = desired;
      addActivityLog(
        freshWs,
        desired ? 'user-check' : 'bot',
        desired ? `IA pausada para ${target.name} (via Clara)` : `IA reativada para ${target.name} (via Clara)`,
        desired ? 'Modo manual ativado.' : 'Atendimento automático reativado.'
      );
      saveDB(db);
      executedActions.push({ type: 'toggle_chat_ai', convId: target.convId, targetName: target.name, aiPaused: desired, ok: true });
      return {
        decision: 'executed',
        replyToClara: `Feito! ${desired ? 'Pausei' : 'Reativei'} a IA na conversa de ${target.name}.`,
        executedActions,
        pendingStateUpdate: null,
        skipSynthesis: true
      };
    }

    if (action === 'teach_memory') {
      const l = botPlan.learned || {};
      const kind = (l.kind || directive?.learnedKind) === 'stock' ? 'stock' : 'faq';
      const q = String(l.q || directive?.learnedQuestion || directive?.learnedItem || '').trim();
      const a = String(l.a || directive?.learnedAnswer || directive?.answerText || '').trim();
      const itemName = String(l.itemName || directive?.learnedItem || '').trim();
      const available = typeof l.available === 'boolean'
        ? l.available
        : (typeof directive?.learnedAvailable === 'boolean' ? directive.learnedAvailable : null);
      const price = String(l.price || directive?.price || '').trim();
      if (!a && available === null) {
        return {
          decision: 'discuss',
          replyToClara: 'Qual exatamente é a resposta oficial ou status de estoque que você quer que eu aprenda?',
          executedActions: [],
          pendingStateUpdate: draftFallbackState(),
          skipSynthesis: true
        };
      }
      const db = loadDB();
      const freshWs = db.workspaces?.[userId];
      if (!freshWs) throw new Error('Conta não encontrada.');
      const saved = saveLearnedKnowledge(freshWs, { kind, q, a, itemName, available, price });
      if (!saved) throw new Error('Dados insuficientes para salvar na memória.');
      addActivityLog(freshWs, 'brain', 'Memória ensinada via Clara', `${q || itemName} -> ${a || (available ? 'Disponível' : 'Indisponível')}`);
      saveDB(db);
      executedActions.push({ type: 'teach_memory', entry: saved.entry, index: saved.index, ok: true });
      return {
        decision: 'executed',
        replyToClara: `Aprendido! Registrei "${q || itemName}" na memória (#${saved.index}) e já vou usar nas próximas conversas.`,
        executedActions,
        pendingStateUpdate: null,
        skipSynthesis: true
      };
    }

    if (action === 'forget_memory') {
      const rawFaq = Array.isArray(ws?.business?.learnedFaq) ? ws.business.learnedFaq : [];
      if (rawFaq.length === 0) {
        return {
          decision: 'discuss',
          replyToClara: 'Sua memória aprendida está vazia — não há nada para esquecer agora.',
          executedActions: [],
          pendingStateUpdate: null,
          skipSynthesis: true
        };
      }
      const matches = findMemoryCandidates(ws, {
        memoryIndex: botPlan.memoryIndex ?? directive?.memoryIndex ?? null,
        memoryId: botPlan.memoryId || directive?.memoryId || '',
        memoryQuery: directive?.memoryQuery || directive?.learnedItem || directive?.learnedQuestion || explicitTargetQuery
      });
      if (matches.length !== 1) {
        const msg = matches.length > 1
          ? `Encontrei ${matches.length} memórias parecidas: ${matches.map(m => `#${m.index} "${m.entry.itemName || m.entry.q}"`).join(', ')}. Qual número você quer esquecer?`
          : `Não encontrei essa memória. Atualmente há ${rawFaq.length} item(ns) salvo(s) (ex.: ${rawFaq.slice(-5).map((it, i) => `#${Math.max(0, rawFaq.length - 5) + i + 1} ${it.itemName || it.q}`).join(', ')}). Qual número ou tema devo remover?`;
        return {
          decision: 'discuss',
          replyToClara: msg,
          executedActions: [],
          pendingStateUpdate: draftFallbackState({ targetConvId: '' }),
          skipSynthesis: true
        };
      }
      const chosen = matches[0];
      const db = loadDB();
      const freshWs = db.workspaces?.[userId];
      if (!freshWs || !Array.isArray(freshWs.business?.learnedFaq)) {
        throw new Error('Memória não encontrada.');
      }
      let rmIdx = -1;
      if (chosen.entry.id) {
        rmIdx = freshWs.business.learnedFaq.findIndex(it => it && it.id === chosen.entry.id);
      }
      if (rmIdx < 0) {
        const candidateIdx = chosen.index - 1;
        const candidateEntry = freshWs.business.learnedFaq[candidateIdx];
        if (candidateEntry && (candidateEntry.q === chosen.entry.q) && (candidateEntry.itemName === chosen.entry.itemName)) {
          rmIdx = candidateIdx;
        }
      }
      if (rmIdx < 0) {
        return {
          decision: 'discuss',
          replyToClara: 'Essa memória já foi removida ou alterada. Pode conferir e tentar novamente?',
          executedActions: [],
          pendingStateUpdate: null,
          skipSynthesis: true
        };
      }
      const [removed] = freshWs.business.learnedFaq.splice(rmIdx, 1);
      const removedLabel = removed.itemName || removed.q || `#${rmIdx + 1}`;
      addActivityLog(freshWs, 'trash-2', 'Memória esquecida via Clara', `Removido #${rmIdx + 1}: ${removedLabel}`);
      saveDB(db);
      executedActions.push({
        type: 'forget_memory',
        removedId: removed.id || '',
        removedLabel,
        index: rmIdx + 1,
        ok: true
      });
      return {
        decision: 'executed',
        replyToClara: `Pronto! Esqueci a memória #${rmIdx + 1} ("${removedLabel}"). Da próxima vez eu te pergunto de novo.`,
        executedActions,
        pendingStateUpdate: null,
        skipSynthesis: true
      };
    }

    if (action === 'toggle_client_convenio') {
      const cMatches = clientCandidates.length > 0
        ? clientCandidates
        : findClientCandidates(ws, { clientId: botPlan.clientId || directive?.clientId || '', targetQuery: explicitTargetQuery });
      let chosenClient = null;
      if (cMatches.length === 1) {
        chosenClient = cMatches[0];
      } else if (cMatches.length > 1) {
        const explicitCId = String(directive?.clientId || '').trim();
        const byId = explicitCId ? cMatches.filter(c => c.id === explicitCId) : [];
        const qNorm = normalizeSearchText(explicitTargetQuery);
        const byExact = qNorm ? cMatches.filter(c => (c.names || []).some(n => normalizeSearchText(n) === qNorm)) : [];
        const byPhone = explicitTargetQuery.replace(/\D/g, '').length >= 10
          ? cMatches.filter(c => (c.phones || []).some(p => phonesMatchBR(p, explicitTargetQuery)))
          : [];
        if (byId.length === 1) chosenClient = byId[0];
        else if (byExact.length === 1) chosenClient = byExact[0];
        else if (byPhone.length === 1) chosenClient = byPhone[0];
      }
      if (!chosenClient) {
        const msg = cMatches.length > 1
          ? `Encontrei ${cMatches.length} clientes parecidos: ${cMatches.map(c => `${c.names?.[0] || 'Cliente'} (${c.phones?.[0] || 'sem tel'} • ${isClientConvenioActive(c) ? 'ativo' : 'inativo'})`).join(', ')}. Qual deles?`
          : 'Não encontrei esse cliente no cadastro (CL). Pode confirmar o nome completo ou telefone com DDD?';
        return {
          decision: 'discuss',
          replyToClara: msg,
          executedActions: [],
          pendingStateUpdate: draftFallbackState({ targetConvId: '' }),
          skipSynthesis: true
        };
      }
      const nextActive = typeof botPlan.convenioActive === 'boolean'
        ? botPlan.convenioActive
        : (typeof directive?.convenioActive === 'boolean' ? directive.convenioActive : null);
      if (typeof nextActive !== 'boolean') {
        const cName = chosenClient.names?.[0] || 'Cliente';
        return {
          decision: 'discuss',
          replyToClara: `Encontrei ${cName} (convênio atualmente ${isClientConvenioActive(chosenClient) ? 'ATIVO' : 'INATIVO'}). Você quer **ativar** ou **desativar** o convênio?`,
          executedActions: [],
          pendingStateUpdate: { action, directive: { ...directive, clientId: chosenClient.id } },
          skipSynthesis: true
        };
      }
      const db = loadDB();
      const freshWs = db.workspaces?.[userId];
      const cl = (freshWs?.clients || []).find(c => c && c.id === chosenClient.id);
      if (!cl) throw new Error('Cliente não encontrado.');
      cl.convenioActive = nextActive;
      cl.updatedAt = new Date().toISOString();
      syncInactiveConvenioIds(freshWs);
      const clientName = cl.names?.[0] || 'Cliente';
      addActivityLog(
        freshWs,
        nextActive ? 'check-circle-2' : 'ban',
        `${nextActive ? 'Convênio ativado' : 'Convênio desativado'} via Clara: ${clientName}`,
        nextActive ? 'Cliente liberado para marcar pedidos.' : 'Novos lançamentos de convênio bloqueados.'
      );
      saveDB(db);
      executedActions.push({ type: 'toggle_client_convenio', clientId: cl.id, clientName, convenioActive: nextActive, ok: true });
      return {
        decision: 'executed',
        replyToClara: `Pronto! Convênio de **${clientName}** ${nextActive ? 'ATIVADO' : 'DESATIVADO'}.`,
        executedActions,
        pendingStateUpdate: null,
        skipSynthesis: true
      };
    }

    if (action === 'update_product_price') {
      const explicitProdId = String(directive?.productId || '').trim();
      const prodPool = productCandidates.length > 0
        ? productCandidates
        : (explicitProdId || botPlan.resolvedProductId || productQuery
          ? findProductCandidates(ws, explicitProdId || botPlan.resolvedProductId || productQuery, { includeInactive: true })
          : []);
      const prod = resolveUnambiguousProduct(prodPool, {
        explicitProductId: explicitProdId,
        explicitQuery: productQuery
      });
      if (!prod) {
        const msg = prodPool.length > 1
          ? `Encontrei ${prodPool.length} produtos parecidos: ${prodPool.slice(0, 6).map(p => `${p.name} (R$ ${p.price || 'sob consulta'})`).join(', ')}. Qual deles devo atualizar?`
          : 'Não encontrei esse produto no catálogo. Qual o nome exato do produto?';
        return {
          decision: 'discuss',
          replyToClara: msg,
          executedActions: [],
          pendingStateUpdate: draftFallbackState({ productCandidates: prodPool.map(p => ({ id: p.id, name: p.name, price: p.price })) }),
          skipSynthesis: true
        };
      }
      const rawNewPrice = botPlan.newPrice || directive?.newPrice || directive?.price || '';
      const rawNewPix = botPlan.newPixPrice || directive?.newPixPrice || directive?.pixPrice || '';
      const parsedPrice = rawNewPrice ? parsePositiveBrPrice(rawNewPrice) : null;
      const parsedPix = rawNewPix ? parsePositiveBrPrice(rawNewPix) : null;
      if ((rawNewPrice && !parsedPrice) || (rawNewPix && !parsedPix)) {
        return {
          decision: 'discuss',
          replyToClara: `O preço informado para *${prod.name}* parece inválido (precisa ser maior que zero). Qual o valor correto?`,
          executedActions: [],
          pendingStateUpdate: { action, directive: { ...directive, productId: prod.id }, productCandidates: [{ id: prod.id, name: prod.name, price: prod.price }] },
          skipSynthesis: true
        };
      }
      if (!parsedPrice && !parsedPix) {
        return {
          decision: 'discuss',
          replyToClara: `Achei *${prod.name}* (atual: R$ ${prod.price || 'sob consulta'}${prod.pixPrice ? `, Pix R$ ${prod.pixPrice}` : ''}). Qual novo preço (ou preço no Pix) devo aplicar?`,
          executedActions: [],
          pendingStateUpdate: { action, directive: { ...directive, productId: prod.id }, productCandidates: [{ id: prod.id, name: prod.name, price: prod.price }] },
          skipSynthesis: true
        };
      }
      const effRegular = parsedPrice ? parsedPrice.value : parseMoneyVal(prod.price);
      if (parsedPix && effRegular > 0 && parsedPix.value > effRegular) {
        return {
          decision: 'discuss',
          replyToClara: `Atenção: o preço no Pix (R$ ${parsedPix.formatted}) ficou maior que o preço normal (R$ ${formatBrMoneyShort(effRegular)}) em *${prod.name}*. Confirma os valores?`,
          executedActions: [],
          pendingStateUpdate: { action, directive: { ...directive, productId: prod.id, newPrice: rawNewPrice, newPixPrice: rawNewPix } },
          skipSynthesis: true
        };
      }
      const db = loadDB();
      const freshWs = db.workspaces?.[userId];
      const freshProd = (freshWs?.products || []).find(p => p && p.id === prod.id);
      if (!freshProd) throw new Error('Produto não encontrado.');
      const oldPrice = freshProd.price || '';
      const oldPixPrice = freshProd.pixPrice || '';
      if (parsedPrice) freshProd.price = parsedPrice.formatted;
      if (parsedPix) freshProd.pixPrice = parsedPix.formatted;
      freshProd.updatedAt = new Date().toISOString();
      addActivityLog(
        freshWs,
        'tag',
        `Preço atualizado via Clara: ${freshProd.name}`,
        `${parsedPrice ? `R$ ${oldPrice || 'sob consulta'} → R$ ${freshProd.price}` : ''}${parsedPrice && parsedPix ? ' • ' : ''}${parsedPix ? `Pix: R$ ${oldPixPrice || '-'} → R$ ${freshProd.pixPrice}` : ''}`
      );
      saveDB(db);
      executedActions.push({
        type: 'update_product_price',
        productId: freshProd.id,
        productName: freshProd.name,
        oldPrice,
        price: freshProd.price,
        oldPixPrice,
        pixPrice: freshProd.pixPrice,
        ok: true
      });
      const pausedNote = freshProd.active === false ? ' (obs.: este produto está pausado no catálogo)' : '';
      return {
        decision: 'executed',
        replyToClara: `Atualizei *${freshProd.name}*${parsedPrice ? ` para R$ ${freshProd.price}` : ''}${parsedPix ? ` (Pix: R$ ${freshProd.pixPrice})` : ''}!${pausedNote}`,
        executedActions,
        pendingStateUpdate: null,
        skipSynthesis: true
      };
    }

    if (action === 'update_order_status') {
      const oMatches = orderCandidates.length > 0
        ? orderCandidates
        : findOrderCandidates(ws, {
          orderId: botPlan.orderId || directive?.orderId || '',
          orderNumber: botPlan.orderNumber ?? directive?.orderNumber ?? null,
          targetQuery: explicitTargetQuery
        });
      let targetOrder = null;
      if (oMatches.length === 1) {
        targetOrder = oMatches[0];
      } else if (oMatches.length > 1) {
        const expId = String(directive?.orderId || '').trim();
        const expNum = directive?.orderNumber !== null && directive?.orderNumber !== undefined
          ? parseInt(String(directive.orderNumber).replace(/[^\d]/g, ''), 10)
          : NaN;
        if (expId) {
          const byId = oMatches.filter(o => o.id === expId);
          if (byId.length === 1) targetOrder = byId[0];
        } else if (Number.isFinite(expNum) && expNum > 0) {
          const byNum = oMatches.filter(o => Number(o.orderNumber) === expNum);
          if (byNum.length === 1) targetOrder = byNum[0];
        }
      }
      if (!targetOrder) {
        const msg = oMatches.length > 1
          ? `Encontrei ${oMatches.length} pedidos parecidos: ${oMatches.slice(0, 6).map(o => `#${String(o.orderNumber || 1).padStart(3, '0')} ${o.customerName} (R$ ${formatBrMoneyShort(o.total)}, ${o.status})`).join(', ')}. Qual número?`
          : 'Não encontrei esse pedido. Pode me informar o número (#) ou o nome do cliente?';
        return {
          decision: 'discuss',
          replyToClara: msg,
          executedActions: [],
          pendingStateUpdate: draftFallbackState({ targetConvId: '' }),
          skipSynthesis: true
        };
      }
      const nextStatus = normalizeOrderStatus(botPlan.orderStatus || directive?.orderStatus || directive?.status || '');
      if (!nextStatus) {
        return {
          decision: 'discuss',
          replyToClara: `Achei o pedido #${String(targetOrder.orderNumber || 1).padStart(3, '0')} de ${targetOrder.customerName} (status atual: ${targetOrder.status}). Para qual status deseja mudar? (novo, preparando, saiu_entrega, concluido ou cancelado)`,
          executedActions: [],
          pendingStateUpdate: { action, directive: { ...directive, orderId: targetOrder.id, orderNumber: targetOrder.orderNumber } },
          skipSynthesis: true
        };
      }
      const previousStatus = targetOrder.status || 'novo';
      const notifyWhatsApp = Boolean(botPlan.notifyWhatsApp || directive?.notifyWhatsApp);
      let waSent = false;
      let waReason = '';
      if (notifyWhatsApp && targetOrder.customerPhone) {
        if (!wa.ready) {
          waReason = 'WhatsApp desconectado';
        } else {
          const statusMsg = buildOrderStatusWhatsAppMessage(ws, { ...targetOrder, status: nextStatus });
          try {
            const sr = await sendWhatsAppMessage(userId, targetOrder.customerPhone, statusMsg, { recordInChat: true });
            waSent = Boolean(sr?.sent);
            if (!waSent) waReason = sr?.reason || 'falha no envio';
          } catch (sendErr) {
            waReason = sendErr.message;
          }
        }
      }
      const db = loadDB();
      const freshWs = db.workspaces?.[userId];
      const freshOrd = (freshWs?.orders || []).find(o => o && o.id === targetOrder.id);
      if (!freshOrd) throw new Error('Pedido não encontrado.');
      freshOrd.status = nextStatus;
      freshOrd.updatedAt = new Date().toISOString();
      syncOrderConvenioDebt(freshWs, freshOrd);
      const numStr = `#${String(freshOrd.orderNumber || 1).padStart(3, '0')}`;
      const label = ORDER_STATUS_LABELS[nextStatus] || nextStatus;
      addActivityLog(
        freshWs,
        'shopping-bag',
        `Pedido ${numStr} → ${label} (via Clara)`,
        `${freshOrd.customerName} • R$ ${formatBrMoneyShort(freshOrd.total)}`
      );
      saveDB(db);
      executedActions.push({
        type: 'update_order_status',
        orderId: freshOrd.id,
        orderNumber: freshOrd.orderNumber,
        customerName: freshOrd.customerName,
        previousStatus,
        status: nextStatus,
        notifyWhatsApp: Boolean(notifyWhatsApp),
        waSent,
        ok: true
      });
      const waNote = notifyWhatsApp
        ? (!targetOrder.customerPhone
          ? ' (Cliente sem telefone cadastrado para avisar no WhatsApp.)'
          : (waSent ? ' Já avisei o cliente no WhatsApp!' : ` Porém NÃO consegui avisar no WhatsApp (${waReason}).`))
        : '';
      return {
        decision: 'executed',
        replyToClara: `Pedido *${numStr}* (${freshOrd.customerName}) atualizado de *${ORDER_STATUS_LABELS[previousStatus] || previousStatus}* para *${label}*!${waNote}`,
        executedActions,
        pendingStateUpdate: null,
        skipSynthesis: true
      };
    }

    if (action === 'send_message') {
      const target = getSafeTarget();
      if (!target || (!target.phone && !target.jid)) {
        const listTxt = targetCandidates.length > 1
          ? `Encontrei ${targetCandidates.length} contatos parecidos: ${targetCandidates.map(t => `${t.name} (${t.phone || 'sem tel'})`).join(', ')}. Qual deles?`
          : 'Não encontrei esse contato nas conversas nem nos contatos salvos. Pode me passar o nome completo ou número com DDD?';
        return {
          decision: 'discuss',
          replyToClara: listTxt,
          executedActions: [],
          pendingStateUpdate: draftFallbackState({
            targetConvId: '',
            draftMessage: String(botPlan.finalMessage || directive?.messageText || '').trim()
          }),
          skipSynthesis: true
        };
      }
      const finalMessage = String(
        botPlan.finalMessage ||
        directive?.messageText ||
        (isSamePendingSendConfirm ? pendingState?.draftMessage : '') ||
        ''
      ).trim();
      if (!finalMessage) {
        return {
          decision: 'discuss',
          replyToClara: `Encontrei ${target.name} (${target.phone}). Qual mensagem exatamente você quer que eu envie?`,
          executedActions: [],
          pendingStateUpdate: draftFallbackState({ targetConvId: target.convId, targetCandidates: [target] }),
          skipSynthesis: true
        };
      }
      // Require explicit owner confirmation when message is long or sensitive
      if (isLongOrSensitiveMessage(finalMessage) && !isSamePendingSendConfirm) {
        return {
          decision: 'discuss',
          replyToClara: `Antes de enviar esta mensagem longa/sensível para *${target.name}* (${target.phone}), pode confirmar se o texto está certo?\n\n"${finalMessage}"\n\nResponda *sim* para enviar ou me diga o que ajustar.`,
          executedActions: [],
          pendingStateUpdate: draftFallbackState({
            draftMessage: finalMessage,
            targetConvId: target.convId,
            targetCandidates: [target],
            awaitingSendConfirm: true
          }),
          skipSynthesis: true
        };
      }
      if (!wa.ready) {
        return {
          decision: 'discuss',
          replyToClara: `Encontrei ${target.name} (${target.phone}), e deixei o rascunho pronto: "${finalMessage}". Porém o WhatsApp está desconectado agora — conecte via QR Code ou Meta API para disparar ao vivo!`,
          executedActions: [],
          pendingStateUpdate: draftFallbackState({
            draftMessage: finalMessage,
            targetConvId: target.convId,
            targetCandidates: [target]
          }),
          skipSynthesis: true
        };
      }
      let sendRes;
      try {
        sendRes = await sendWhatsAppMessage(userId, target.jid || target.phone, finalMessage, { recordInChat: true });
      } catch (sendErr) {
        return {
          decision: 'discuss',
          replyToClara: `Não consegui disparar no WhatsApp agora (${sendErr.message}). Deixei o rascunho salvo para tentar novamente.`,
          executedActions: [],
          pendingStateUpdate: draftFallbackState({
            draftMessage: finalMessage,
            targetConvId: target.convId,
            targetCandidates: [target],
            lastError: sendErr.message
          }),
          skipSynthesis: true
        };
      }
      if (!sendRes?.sent) {
        return {
          decision: 'discuss',
          replyToClara: `Não consegui disparar no WhatsApp agora: ${sendRes?.reason || 'verifique a conexão.'} Deixei o rascunho salvo.`,
          executedActions: [],
          pendingStateUpdate: draftFallbackState({
            draftMessage: finalMessage,
            targetConvId: target.convId,
            targetCandidates: [target],
            lastError: sendRes?.reason || 'send_failed'
          }),
          skipSynthesis: true
        };
      }
      executedActions.push({
        type: 'send_message',
        targetName: target.name,
        phone: sendRes.phone || target.phone,
        text: finalMessage,
        ok: true
      });
      return {
        decision: 'executed',
        replyToClara: `Mensagem enviada no WhatsApp para ${target.name} (${sendRes.phone || target.phone}): "${finalMessage}"`,
        executedActions,
        pendingStateUpdate: null,
        skipSynthesis: true
      };
    }

    if (action === 'send_product') {
      const target = getSafeTarget();
      if (!target || (!target.phone && !target.jid)) {
        const listTxt = targetCandidates.length > 1
          ? `Encontrei mais de um contato: ${targetCandidates.map(t => `${t.name} (${t.phone || 'sem tel'})`).join(', ')}. Para qual envio?`
          : 'Não encontrei o cliente para enviar o produto. Pode passar o nome ou número com DDD?';
        return {
          decision: 'discuss',
          replyToClara: listTxt,
          executedActions: [],
          pendingStateUpdate: draftFallbackState({ targetConvId: '' }),
          skipSynthesis: true
        };
      }
      const prod = resolveUnambiguousProduct(productCandidates, {
        explicitProductId: String(directive?.productId || '').trim(),
        explicitQuery: productQuery
      });
      if (!prod) {
        const listProd = productCandidates.length > 1
          ? `Temos mais de uma opção parecida: ${productCandidates.slice(0, 5).map(p => `${p.name} (R$ ${p.price || 'sob consulta'})`).join(', ')}. Qual delas envio?`
          : 'Não achei esse produto no catálogo ativo. Qual o nome exato do produto?';
        return {
          decision: 'discuss',
          replyToClara: listProd,
          executedActions: [],
          pendingStateUpdate: draftFallbackState({ targetConvId: target.convId, targetCandidates: [target] }),
          skipSynthesis: true
        };
      }
      if (!wa.ready) {
        return {
          decision: 'discuss',
          replyToClara: `Achei *${prod.name}* (R$ ${prod.price || 'sob consulta'}) para enviar a ${target.name}, mas o WhatsApp está desconectado agora. Conecte o QR Code primeiro — deixei tudo pronto!`,
          executedActions: [],
          pendingStateUpdate: draftFallbackState({
            targetConvId: target.convId,
            targetCandidates: [target],
            productCandidates: [prod]
          }),
          skipSynthesis: true
        };
      }
      let sendRes;
      try {
        sendRes = await sendWhatsAppProductCard(userId, target.jid || target.phone, prod);
      } catch (sendErr) {
        return {
          decision: 'discuss',
          replyToClara: `Não consegui enviar o produto no WhatsApp agora (${sendErr.message}). Deixei o rascunho de *${prod.name}* para ${target.name} salvo.`,
          executedActions: [],
          pendingStateUpdate: draftFallbackState({
            targetConvId: target.convId,
            targetCandidates: [target],
            productCandidates: [prod],
            lastError: sendErr.message
          }),
          skipSynthesis: true
        };
      }
      if (!sendRes?.sent) {
        return {
          decision: 'discuss',
          replyToClara: `Não consegui enviar o produto no WhatsApp agora: ${sendRes?.reason || 'verifique a conexão.'} Deixei o rascunho de *${prod.name}* para ${target.name} salvo.`,
          executedActions: [],
          pendingStateUpdate: draftFallbackState({
            targetConvId: target.convId,
            targetCandidates: [target],
            productCandidates: [prod],
            lastError: sendRes?.reason || 'send_failed'
          }),
          skipSynthesis: true
        };
      }
      executedActions.push({
        type: 'send_product',
        targetName: target.name,
        phone: sendRes.phone || target.phone,
        productName: prod.name,
        ok: true
      });
      return {
        decision: 'executed',
        replyToClara: `Enviei o card de *${prod.name}* (R$ ${prod.price || 'sob consulta'}) para ${target.name}!`,
        executedActions,
        pendingStateUpdate: null,
        skipSynthesis: true
      };
    }

    if (action === 'resolve_pending') {
      const pendingTarget = getSafeTarget();
      const hasExplicitSelector = Boolean(explicitTargetQuery || explicitTargetConvId || useActiveChat);
      const candidateConvId = pendingTarget?.convId || (!hasExplicitSelector && pendingChecks.length === 1 ? pendingChecks[0].convId : '');
      const matchingCheck = candidateConvId ? pendingChecks.find(pc => pc.convId === candidateConvId) : null;
      if (!matchingCheck) {
        const listTxt = pendingChecks.length > 1
          ? `Tenho ${pendingChecks.length} pendências abertas (<12h): ${pendingChecks.map(pc => `#${pc.code} ${pc.customerName} ("${pc.itemName}")`).join(', ')}. Qual delas você quer responder?`
          : (hasExplicitSelector && pendingChecks.length === 1
            ? `Não encontrei pendência aberta (<12h) para "${explicitTargetQuery || explicitTargetConvId}". A única pendência aberta é #${pendingChecks[0].code} (${pendingChecks[0].customerName}: "${pendingChecks[0].itemName}").`
            : 'Não há nenhuma pendência aberta nas últimas 12 horas aguardando sua resposta.');
        return {
          decision: 'discuss',
          replyToClara: listTxt,
          executedActions: [],
          pendingStateUpdate: { action, directive, targetCandidates: pendingChecks },
          skipSynthesis: true
        };
      }
      const allowedDecisions = new Set(['available', 'unavailable', 'faq_answer', 'auto']);
      const rawDec = String(botPlan.pendingDecision || directive?.decision || 'auto').trim();
      const dec = allowedDecisions.has(rawDec) ? rawDec : 'auto';
      const price = String(botPlan.pendingPrice || directive?.price || '').trim();
      const ownerText = String(botPlan.pendingAnswerText || directive?.answerText || '').trim();
      const createOrder = typeof botPlan.pendingCreateOrder === 'boolean'
        ? botPlan.pendingCreateOrder
        : Boolean(directive?.createOrder);
      const rawQty = botPlan.pendingQty ?? directive?.qty;
      const parsedQty = rawQty !== null && rawQty !== undefined && rawQty !== ''
        ? Math.max(1, Math.min(999, parseInt(rawQty, 10) || 1))
        : null;
      const paymentMethod = String(botPlan.pendingPaymentMethod || directive?.paymentMethod || '').trim();

      const res = await resolvePendingStockCheck({
        userId,
        convId: matchingCheck.convId,
        decision: dec,
        ownerText,
        price,
        ...(createOrder ? { createOrder: true } : {}),
        ...(parsedQty !== null ? { qty: parsedQty } : {}),
        ...(paymentMethod ? { paymentMethod } : {})
      });
      const waSent = Boolean(res?.sendRes?.sent);
      const orderNum = res?.createdOrder?.orderNumber || null;
      executedActions.push({
        type: 'resolve_pending',
        convId: matchingCheck.convId,
        decision: dec,
        customerReply: res?.customerReply || '',
        ...(createOrder ? { createOrder: true, orderNumber: orderNum } : {}),
        ...(parsedQty !== null ? { qty: parsedQty } : {}),
        ...(paymentMethod ? { paymentMethod } : {}),
        waSent,
        ok: true
      });
      const orderNote = orderNum ? ` e abri o pedido *#${String(orderNum).padStart(3, '0')}*` : '';
      return {
        decision: 'executed',
        replyToClara: `Pendência #${matchingCheck.code} (${matchingCheck.customerName}) resolvida${orderNote}! ${waSent ? 'Já avisei o cliente no WhatsApp' : 'Registrei no histórico e na memória (WhatsApp desconectado ou envio não concluído)'}.`,
        executedActions,
        pendingStateUpdate: null,
        skipSynthesis: true
      };
    }

    return {
      decision: 'executed',
      replyToClara: replyToClara || 'Consulta verificada, sem ação pendente para executar.',
      executedActions: [],
      pendingStateUpdate: null,
      skipSynthesis: true
    };
  } catch (execErr) {
    const isDraftAction = ['send_message', 'send_product', 'resolve_pending'].includes(action);
    return {
      decision: 'discuss',
      replyToClara: `Tentei executar, mas ocorreu um bloqueio: ${execErr.message}`,
      executedActions: [],
      pendingStateUpdate: isDraftAction
        ? draftFallbackState({
          draftMessage: String(botPlan?.finalMessage || directive?.messageText || '').trim(),
          lastError: execErr.message
        })
        : null,
      skipSynthesis: true
    };
  }
}

async function runClaraCoordinator({
  userId,
  question,
  currentTab = 'home',
  history = [],
  activeChatId = ''
}) {
  const db = loadDB();
  const ws = db.workspaces?.[userId];
  if (!ws) {
    throw new Error('Workspace não encontrado.');
  }

  const snapshot = buildWorkspaceSnapshot(ws, userId, activeChatId);
  const pendingState = getPendingState(userId);
  const dialogTrace = [];
  let executedActions = [];

  const claraSystemPrompt = `Você é a **Clara**, assistente inteligente e **operadora oficial do bot** na plataforma Eternity Arcana IA (app.eternityarcana.com).
Você CONVERSA COM O BOT EXECUTOR e OPERA o sistema pelo dono!

AÇÕES DISPONÍVEIS ("delegate_to_bot"):
1. "send_message" — enviar mensagem no WhatsApp (use "useActiveChat": true se o dono disser "ela"/"ele"/"esse cliente").
2. "send_product" — enviar card/foto de produto do catálogo.
3. "resolve_pending" — resolver pendência (<12h) ("decision": "available"|"unavailable"|"faq_answer", e opcional "createOrder", "qty", "paymentMethod", "price", "answerText").
4. "toggle_bot_pause" — pausar ou retomar o bot global ("paused": true/false).
5. "toggle_chat_ai" — pausar ou reativar a IA em uma conversa específica ("aiPaused": true/false).
6. "teach_memory" — ensinar regra/preço/FAQ permanente.
7. "forget_memory" — remover item da memória aprendida por "memoryIndex" (1-based), "memoryId" ou "memoryQuery".
8. "update_order_status" — mudar status de pedido ("orderId"/"orderNumber"/"targetQuery", "orderStatus": novo|preparando|saiu_entrega|concluido|cancelado, opcional "notifyWhatsApp": true).
9. "toggle_client_convenio" — ativar/desativar convênio de um cliente ("clientId"/"targetQuery", "convenioActive": true/false).
10. "update_product_price" — atualizar preço/pixPrice de produto ("productId"/"productQuery", "newPrice", "newPixPrice").
11. "inspect_status" — consultar status real ao vivo (não cria pendência).

REGRAS CRÍTICAS:
- Se o dono citar um NOVO nome ou telefone diferente do contexto pendente, coloque em "targetQuery" e deixe "targetConvId": "" (NUNCA reaproveite targetConvId antigo!).
- Para perguntas informativas simples já respondíveis pelos dados abaixo, use "mode": "direct_answer".
- Para qualquer ordem/ação ou resposta a dúvida pendente do bot, use "mode": "delegate_to_bot".
- Português do Brasil natural, direto e honesto. Nunca invente dados.

ESTADO REAL DO PAINEL:
- Empresa: "${snapshot.businessName}" | Aba: "${currentTab}"
- WhatsApp: ${snapshot.wa.ready ? `CONECTADO (${snapshot.wa.qrConnected ? 'QR' : 'Meta'}${snapshot.wa.phoneNumber ? ` +${snapshot.wa.phoneNumber}` : ''})` : 'DESCONECTADO'} | Bot pausado: ${snapshot.botPaused ? 'SIM' : 'NÃO'}
- Produtos: ${snapshot.productsSummary.activeCount} ativos, ${snapshot.productsSummary.inactiveCount} pausados, ${snapshot.productsSummary.unpricedCount} sem preço, ${snapshot.productsSummary.soldOutCount} esgotados, ${snapshot.productsSummary.lowStockCount} últimas un.${snapshot.productsSummary.sample.length ? ` | Amostra: ${snapshot.productsSummary.sample.map(p => `${p.name}(R$${p.price || '?'})`).join(', ')}` : ''}
- Clientes/Convênio: ${snapshot.clientsSummary.total} (${snapshot.clientsSummary.convenioActiveCount} ativos, ${snapshot.clientsSummary.convenioInactiveCount} inativos) | Dívida aberta: R$ ${formatBrMoneyShort(snapshot.clientsSummary.totalDebt)}${snapshot.clientsSummary.topDebtors.length ? ` | Maiores: ${snapshot.clientsSummary.topDebtors.map(d => `${d.name}(R$${formatBrMoneyShort(d.debtBalance)}${d.convenioActive ? '' : ',INATIVO'})`).join(', ')}` : ''}
- Memória aprendida (${snapshot.learnedFaqCount}): ${snapshot.learnedFaq.length ? snapshot.learnedFaq.map(m => `#${m.index} ${m.label}->${m.value}`).join(' | ') : '(vazia)'}
- Ignorados (${snapshot.ignoredPhonesCount}): ${snapshot.ignoredPhones.length ? snapshot.ignoredPhones.map(i => `${i.phone}${i.label ? `(${i.label})` : ''}`).join(', ') : '(nenhum)'}
- Pendências <12h (${snapshot.pendingChecks.length}): ${snapshot.pendingChecks.length ? snapshot.pendingChecks.map(p => `#${p.code}[${p.convId}] ${p.customerName}(${p.customerPhone}):"${p.itemName}"`).join(' | ') : '(nenhuma)'}
- Conversas (${snapshot.conversations.length}):
${snapshot.conversations.length ? snapshot.conversations.map(c => `  • [${c.id}]${c.isOpenInScreen ? '[ABERTA]' : ''} ${c.name}(${c.phone}) ${c.leadStatus}${c.aiPaused ? ' [IA pausada]' : ''}${c.unreadCount ? ` [${c.unreadCount} nl]` : ''}${c.hasPending ? ` [PEND:${c.pendingItem}]` : ''}`).join('\n') : '  (nenhuma)'}
- Pedidos recentes (${snapshot.ordersCount} total):
${snapshot.recentOrders.length ? snapshot.recentOrders.map(o => `  • #${String(o.num || 1).padStart(3, '0')} ${o.customer} R$${formatBrMoneyShort(o.total)} (${o.payment}) [${o.status}]${o.pricePending ? ' [PREÇO PEND.]' : ''}${o.items ? ` — ${o.items}` : ''}`).join('\n') : '  (nenhum)'}${pendingState ? `\n- CONTEXTO PENDENTE COM O BOT: ${JSON.stringify(pendingState)}` : ''}

RETORNE ESTRITAMENTE UM JSON VÁLIDO:
{
  "analysis": "Raciocínio curto",
  "mode": "direct_answer" | "delegate_to_bot",
  "answer": "Resposta para o dono (quando direct_answer)",
  "claraMessageToBot": "Instrução clara ao bot (quando delegate_to_bot)",
  "botDirective": null ou {
    "action": "send_message" | "send_product" | "resolve_pending" | "toggle_bot_pause" | "toggle_chat_ai" | "teach_memory" | "forget_memory" | "update_order_status" | "toggle_client_convenio" | "update_product_price" | "inspect_status",
    "targetConvId": "",
    "targetQuery": "",
    "useActiveChat": false,
    "messageText": "",
    "productId": "",
    "productQuery": "",
    "newPrice": "",
    "newPixPrice": "",
    "decision": "",
    "price": "",
    "answerText": "",
    "createOrder": false,
    "qty": null,
    "paymentMethod": "",
    "paused": null,
    "aiPaused": null,
    "learnedKind": "faq",
    "learnedQuestion": "",
    "learnedAnswer": "",
    "learnedItem": "",
    "learnedAvailable": null,
    "memoryIndex": null,
    "memoryId": "",
    "memoryQuery": "",
    "orderId": "",
    "orderNumber": null,
    "orderStatus": "",
    "notifyWhatsApp": false,
    "clientId": "",
    "convenioActive": null
  }
}`;

  let claraPlan;
  try {
    const res = await callGroqChat({
      apiKey: ws.apiKeys?.groqKey,
      messages: [
        { role: 'system', content: claraSystemPrompt },
        ...sanitizeHistory(history),
        { role: 'user', content: String(question).trim() }
      ],
      temperature: 0.3,
      maxTokens: 1600,
      jsonMode: true
    });
    claraPlan = extractSafeJsonObject(res.text);
  } catch (err) {
    // Minimal deterministic fallback for simple direct operational commands even if LLM is down
    const qNorm = normalizeSearchText(question);
    const hasNegation = /\bnao\b/.test(qNorm);
    if (!hasNegation && /\b(pausa|pausar)\s+(o\s+)?bot\b/.test(qNorm)) {
      const freshDb = loadDB();
      const freshWs = freshDb.workspaces?.[userId];
      if (!freshWs) throw new Error('Workspace não encontrado.');
      freshWs.botPaused = true;
      freshWs.updatedAt = new Date().toISOString();
      addActivityLog(
        freshWs,
        'pause-circle',
        'Bot pausado via Clara (modo offline)',
        'Alterado pelo chat da Clara durante indisponibilidade da IA.'
      );
      saveDB(freshDb);
      return {
        answer: 'Pausei o bot agora mesmo! Quando quiser voltar a atender automaticamente, só me dizer "retomar o bot".',
        dialogTrace: [
          { speaker: 'clara', text: 'Bot, pausa o atendimento automático.' },
          { speaker: 'bot', text: 'Pausado!', decision: 'executed' }
        ],
        executedActions: [{ type: 'toggle_bot_pause', paused: true, ok: true }],
        pendingClarification: false,
        workspace: loadDB().workspaces?.[userId] || freshWs
      };
    }
    if (!hasNegation && /\b(retoma|retomar|ativa|ativar|volta|ligar)\s+(o\s+)?bot\b/.test(qNorm)) {
      const freshDb = loadDB();
      const freshWs = freshDb.workspaces?.[userId];
      if (!freshWs) throw new Error('Workspace não encontrado.');
      freshWs.botPaused = false;
      freshWs.updatedAt = new Date().toISOString();
      addActivityLog(
        freshWs,
        'play-circle',
        'Bot retomado via Clara (modo offline)',
        'Alterado pelo chat da Clara durante indisponibilidade da IA.'
      );
      saveDB(freshDb);
      return {
        answer: 'Reativei o bot! Ele já voltou a responder os clientes automaticamente.',
        dialogTrace: [
          { speaker: 'clara', text: 'Bot, pode retomar o atendimento.' },
          { speaker: 'bot', text: 'Atendimento retomado!', decision: 'executed' }
        ],
        executedActions: [{ type: 'toggle_bot_pause', paused: false, ok: true }],
        pendingClarification: false,
        workspace: loadDB().workspaces?.[userId] || freshWs
      };
    }
    return {
      answer: 'Oi! Eu sou a Clara 😊 Consigo tirar dúvidas **e operar o bot** direto por aqui (enviar mensagens, mandar produtos, responder pendências, alterar status de pedidos, preços, convênio, memória e pausar/retomar). Só tive uma instabilidade rápida na IA — pode repetir o pedido?',
      dialogTrace: [],
      executedActions: [],
      pendingClarification: false,
      workspace: loadDB().workspaces?.[userId] || null
    };
  }

  if (claraPlan.mode !== 'delegate_to_bot' || !claraPlan.botDirective) {
    return {
      answer: String(claraPlan.answer || 'Estou aqui! Pode me perguntar ou me pedir para operar o bot direto por aqui. 😊').trim(),
      dialogTrace: [],
      executedActions: [],
      pendingClarification: Boolean(getPendingState(userId)),
      workspace: loadDB().workspaces?.[userId] || null
    };
  }

  const claraToBot = String(claraPlan.claraMessageToBot || `Verifique e execute: ${question}`).trim();
  dialogTrace.push({ speaker: 'clara', text: claraToBot });

  // Step 2: Bot review, hard guards, or execution
  const currentWs = loadDB().workspaces?.[userId];
  if (!currentWs) throw new Error('Workspace não encontrado.');
  const botOutcome = await runBotReviewAndExecute({
    userId,
    ws: currentWs,
    ownerMessage: question,
    claraMessageToBot: claraToBot,
    directive: claraPlan.botDirective,
    activeChatId,
    pendingState,
    history
  });

  dialogTrace.push({ speaker: 'bot', text: botOutcome.replyToClara, decision: botOutcome.decision });
  executedActions = botOutcome.executedActions || [];
  setPendingState(userId, botOutcome.pendingStateUpdate || null);

  // Step 3: Skip 3rd synthesis LLM call when output is already clear/deterministic (saves latency & Groq 429s)
  let finalAnswer = botOutcome.replyToClara;
  if (!botOutcome.skipSynthesis) {
    try {
      const synthRes = await callGroqChat({
        apiKey: ws.apiKeys?.groqKey,
        messages: [
          {
            role: 'system',
            content: `Você é a Clara respondendo diretamente ao dono do negócio após conversar com o Bot Executor.
REGRAS:
- Fale em português natural, curto e objetivo (2 a 4 frases, sem inventar nada).
- Se o Bot EXECUTOU a ação, confirme com precisão (nome, telefone, texto/produto ou status).
- Se o Bot NÃO executou ("discuss"), repasse a dúvida com clareza ao dono com as opções reais.
- NUNCA diga que enviou no WhatsApp se "executedActions" estiver vazio ou não confirmar envio!`
          },
          {
            role: 'user',
            content: `Pedido do dono: "${question}"
O que você pediu ao bot: "${claraToBot}"
Resposta real do bot (${botOutcome.decision}): "${botOutcome.replyToClara}"
Ações executadas: ${JSON.stringify(executedActions)}`
          }
        ],
        temperature: 0.3,
        maxTokens: 600
      });
      finalAnswer = String(synthRes.text || '').trim() || botOutcome.replyToClara;
    } catch (_) {
      finalAnswer = botOutcome.replyToClara;
    }
  }

  return {
    answer: finalAnswer || botOutcome.replyToClara,
    dialogTrace,
    executedActions,
    pendingClarification: botOutcome.decision === 'discuss',
    workspace: loadDB().workspaces?.[userId] || null
  };
}

module.exports = {
  runClaraCoordinator,
  findTargetCandidates,
  findProductCandidates,
  buildWorkspaceSnapshot,
  buildPendingChecksList,
  phonesMatchBR,
  isFreshAwaitingOwnerCheck,
  isLongOrSensitiveMessage
};
