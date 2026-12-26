const fs = require('fs');
const path = require('path');
const QRCode = require('qrcode');
const pino = require('pino');

const { DATA_DIR, MAX_ACTIVE_CONV_MESSAGES, MAX_LEARNED_FAQ, pruneEphemeralData, loadDB, saveDB, addActivityLog } = require('./db');
const { transcribeAudioBuffer, generateAssistantReply, formatProductCardCaption } = require('./aiEngine');
const { isSuspiciousStockItemLabel } = require('./catalogSearch');
const { dispatchN8nEvent } = require('./n8nBridge');
const { canonicalizePaymentMethod, isConvenioPayment, syncOrderConvenioDebt } = require('./convenioHelper');
const { computeAccessStatus } = require('./accessControl');

const SESSIONS_DIR = path.join(DATA_DIR, 'wa_sessions');
if (!fs.existsSync(SESSIONS_DIR)) {
  fs.mkdirSync(SESSIONS_DIR, { recursive: true });
}

// Dynamic ESM loader for @whiskeysockets/baileys v7+
let _baileysMod = null;
async function getBaileys() {
  if (!_baileysMod) {
    _baileysMod = await import('@whiskeysockets/baileys');
  }
  return _baileysMod;
}

// Active Baileys sockets per userId
const activeSessions = new Map();

// Recent bot-sent WhatsApp message IDs (waMsgId -> expiry ms) to suppress Baileys fromMe echoes
const SENT_WA_ID_TTL_MS = 5 * 60 * 1000;
const recentlySentWaIds = new Map();

// In-memory Baileys LID (@lid) -> Phone Number JID (@s.whatsapp.net) map
const lidToPnMap = new Map();

function pruneExpiredSentWaIds(now = Date.now()) {
  for (const [id, exp] of recentlySentWaIds.entries()) {
    if (exp <= now) {
      recentlySentWaIds.delete(id);
    }
  }
}

function rememberSentWaId(id) {
  const clean = String(id || '').trim();
  if (!clean) return;
  const now = Date.now();
  pruneExpiredSentWaIds(now);
  recentlySentWaIds.set(clean, now + SENT_WA_ID_TTL_MS);
}

function wasRecentlySentByBot(id) {
  const clean = String(id || '').trim();
  if (!clean) return false;
  const now = Date.now();
  const exp = recentlySentWaIds.get(clean);
  if (!exp) return false;
  if (exp <= now) {
    recentlySentWaIds.delete(clean);
    return false;
  }
  return true;
}

function normalizeLid(raw = '') {
  const str = String(raw || '').trim();
  if (!str) return '';
  if (str.includes('@') && !str.toLowerCase().endsWith('@lid')) return '';
  const withoutDomain = str.includes('@') ? str.split('@')[0].split(':')[0] : str.split(':')[0];
  const digits = withoutDomain.replace(/\D/g, '');
  if (!digits) return '';
  return `${digits}@lid`;
}

function registerLidMapping(lid, pnJidOrPhone) {
  const cleanLid = normalizeLid(lid);
  if (!cleanLid) return '';
  const rawPn = String(pnJidOrPhone || '').trim();
  if (!rawPn) return '';
  const lowerPn = rawPn.toLowerCase();
  if (lowerPn.endsWith('@lid') || lowerPn.endsWith('@g.us') || lowerPn.endsWith('@newsletter') || lowerPn === 'status@broadcast') {
    return '';
  }
  const cleanPn = normalizePhone(rawPn);
  if (!cleanPn) return '';
  const lidDigits = cleanLid.split('@')[0];
  if (cleanPn === lidDigits) return '';
  const pnJid = `${cleanPn}@s.whatsapp.net`;
  lidToPnMap.set(cleanLid, pnJid);
  return pnJid;
}

function resolveLidToPn(lid, ws = null) {
  const cleanLid = normalizeLid(lid);
  if (!cleanLid) return '';
  const cached = lidToPnMap.get(cleanLid);
  if (cached) return cached;
  if (ws) {
    const lidDigits = cleanLid.split('@')[0];
    const convMatch = (ws.conversations || []).find(c => {
      if (!c || !c.lid || normalizeLid(c.lid) !== cleanLid) return false;
      const jidIsPn = c.jid && String(c.jid).endsWith('@s.whatsapp.net');
      const phoneDigits = normalizePhone(c.customerPhone);
      return jidIsPn || (phoneDigits && phoneDigits !== lidDigits);
    });
    if (convMatch) {
      const pnRaw = (convMatch.jid && String(convMatch.jid).endsWith('@s.whatsapp.net'))
        ? convMatch.jid
        : convMatch.customerPhone;
      const registered = registerLidMapping(cleanLid, pnRaw);
      if (registered) return registered;
    }
    const contactMatch = (ws.waContacts || []).find(c =>
      c && c.lid && normalizeLid(c.lid) === cleanLid && c.jid && String(c.jid).endsWith('@s.whatsapp.net')
    );
    if (contactMatch) {
      const registered = registerLidMapping(cleanLid, contactMatch.jid);
      if (registered) return registered;
    }
  }
  return '';
}

function resolvePnToLids(pnJidOrPhone) {
  const candidates = buildBrazilPhoneCandidates(pnJidOrPhone);
  if (candidates.length === 0) return [];
  const matches = [];
  for (const [mappedLid, mappedPn] of lidToPnMap.entries()) {
    const mappedDigits = normalizePhone(mappedPn);
    if (mappedDigits && candidates.includes(mappedDigits)) {
      matches.push(mappedLid);
    }
  }
  return matches;
}

const MEDIA_SUPPRESSED_INTENTS = new Set(['order', 'stock_check', 'ask_owner', 'store_info', 'greeting', 'payment_info']);

function normalizePhone(raw = '') {
  const str = String(raw || '').trim();
  if (!str) return '';
  const withoutDomain = str.includes('@') ? str.split('@')[0].split(':')[0] : str;
  const digits = withoutDomain.replace(/\D/g, '');
  if (!digits) return '';
  if (digits.length === 10 || digits.length === 11) {
    return `55${digits}`;
  }
  return digits;
}

function buildBrazilPhoneCandidates(raw = '') {
  const digits = normalizePhone(raw);
  if (!digits) return [];
  const candidates = new Set([digits]);
  // Brazilian mobile numbers can exist on WhatsApp with OR without the 9th digit
  if (digits.startsWith('55') && digits.length === 13 && digits[4] === '9') {
    candidates.add(digits.slice(0, 4) + digits.slice(5)); // 12-digit variant
  } else if (digits.startsWith('55') && digits.length === 12) {
    candidates.add(digits.slice(0, 4) + '9' + digits.slice(4)); // 13-digit variant
  }
  return Array.from(candidates);
}

function isPhoneIgnored(ws, rawPhoneOrJid = '') {
  const list = Array.isArray(ws?.ignoredPhones) ? ws.ignoredPhones : [];
  if (list.length === 0) return false;
  const raw = String(rawPhoneOrJid || '').trim();
  if (!raw) return false;

  // Resolve @lid -> real phone JID so ignored numbers can NEVER slip past via WhatsApp LID!
  const candidateStrings = new Set([raw]);
  if (raw.endsWith('@lid')) {
    const mappedPn = resolveLidToPn(raw, ws);
    if (mappedPn) candidateStrings.add(mappedPn);
  }
  const allIncomingDigits = [];
  for (const s of candidateStrings) {
    if (s.endsWith('@lid')) continue;
    for (const c of buildBrazilPhoneCandidates(s)) {
      allIncomingDigits.push(c);
    }
  }
  if (allIncomingDigits.length === 0) return false;
  const incomingTails = new Set(allIncomingDigits.map(d => d.slice(-8)).filter(t => t.length === 8));

  return list.some(item => {
    const storedPhone = typeof item === 'string' ? item : (item?.phone || '');
    const storedCandidates = buildBrazilPhoneCandidates(storedPhone);
    if (storedCandidates.some(sc => allIncomingDigits.includes(sc))) return true;
    const storedTail = storedCandidates[0]?.slice(-8) || '';
    if (storedTail.length === 8 && incomingTails.has(storedTail)) return true;
    return false;
  });
}

function extractMessageText(messageObj) {
  if (!messageObj) return '';
  if (messageObj.conversation) return messageObj.conversation;
  if (messageObj.extendedTextMessage?.text) return messageObj.extendedTextMessage.text;
  if (messageObj.imageMessage?.caption) return messageObj.imageMessage.caption || '📷 Imagem';
  if (messageObj.imageMessage) return '📷 Foto';
  if (messageObj.videoMessage?.caption) return messageObj.videoMessage.caption || '🎥 Vídeo';
  if (messageObj.videoMessage) return '🎥 Vídeo';
  if (messageObj.documentMessage?.fileName) return `📄 ${messageObj.documentMessage.fileName}`;
  if (messageObj.audioMessage) return '🎙️ Áudio';
  if (messageObj.stickerMessage) return '✨ Figurinha';
  if (messageObj.ephemeralMessage?.message) return extractMessageText(messageObj.ephemeralMessage.message);
  if (messageObj.viewOnceMessage?.message) return extractMessageText(messageObj.viewOnceMessage.message);
  return '';
}

function upsertContactInWorkspace(ws, { jid = '', phone = '', name = '', notify = '', verifiedName = '', avatarUrl = '', lid = '' }) {
  // Keep @lid <-> PN mapping strictly in RAM for deduplication; DO NOT dump phonebook contacts into DB (near-zero cost!)
  const cleanLid = normalizeLid(lid || (String(jid || '').endsWith('@lid') ? jid : ''));
  if (cleanLid && String(jid || '').endsWith('@s.whatsapp.net')) {
    registerLidMapping(cleanLid, jid);
  } else if (cleanLid && phone) {
    registerLidMapping(cleanLid, phone);
  }
  return null;
}

function getNextPendingOwnerCode(ws) {
  const used = new Set(
    (ws.conversations || [])
      .filter(c => c.crm?.pendingStockCheck?.status === 'awaiting_owner' && c.crm?.pendingStockCheck?.code)
      .map(c => Number(c.crm.pendingStockCheck.code))
  );
  let code = 1;
  while (used.has(code)) code++;
  return code;
}

function normalizeLearnedKey(str = '') {
  return String(str || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function saveLearnedKnowledge(ws, { kind = 'faq', q = '', a = '', itemName = '', available = null, price = '' }) {
  if (!ws.business || typeof ws.business !== 'object') ws.business = {};
  if (!Array.isArray(ws.business.learnedFaq)) ws.business.learnedFaq = [];
  const answer = String(a || '').trim().slice(0, 600);
  const question = String(q || itemName || '').trim().slice(0, 240);
  const cleanItem = String(itemName || '').trim().slice(0, 120);
  if (!answer && available === null) return null;

  const keyNorm = normalizeLearnedKey(kind === 'stock' ? (cleanItem || question) : question);
  if (!keyNorm) return null;

  const existingIdx = ws.business.learnedFaq.findIndex(it =>
    it && it.kind === kind && normalizeLearnedKey(kind === 'stock' ? (it.itemName || it.q) : it.q) === keyNorm
  );
  const entry = {
    id: existingIdx >= 0 ? ws.business.learnedFaq[existingIdx].id : `lrn_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`,
    kind,
    q: question,
    a: answer,
    ...(kind === 'stock' ? { itemName: cleanItem || question, available: Boolean(available), price: String(price || '').trim() } : {}),
    updatedAt: new Date().toISOString()
  };

  if (existingIdx >= 0) {
    ws.business.learnedFaq[existingIdx] = entry;
  } else {
    ws.business.learnedFaq.push(entry);
    if (ws.business.learnedFaq.length > MAX_LEARNED_FAQ) {
      ws.business.learnedFaq = ws.business.learnedFaq.slice(-MAX_LEARNED_FAQ);
    }
  }
  return { entry, index: ws.business.learnedFaq.indexOf(entry) + 1 };
}

function findOrCreateConversation(ws, { jid = '', phone = '', customerName = '', lid = '' }) {
  if (!Array.isArray(ws.conversations)) ws.conversations = [];
  const rawJid = String(jid || '').trim();
  let cleanLid = normalizeLid(lid || (rawJid.endsWith('@lid') ? rawJid : ''));

  let pnJid = '';
  if (rawJid.endsWith('@s.whatsapp.net')) {
    const pn = normalizePhone(rawJid);
    pnJid = pn ? `${pn}@s.whatsapp.net` : rawJid;
  } else if (cleanLid) {
    const mapped = resolveLidToPn(cleanLid, ws);
    if (mapped) pnJid = mapped;
  }

  const explicitPhone = phone ? normalizePhone(phone) : '';
  const lidDigits = cleanLid ? cleanLid.split('@')[0] : '';
  if (!pnJid && explicitPhone && explicitPhone !== lidDigits) {
    pnJid = `${explicitPhone}@s.whatsapp.net`;
  }

  if (cleanLid && pnJid) {
    registerLidMapping(cleanLid, pnJid);
  }

  const cleanPhone = pnJid
    ? normalizePhone(pnJid)
    : (explicitPhone && explicitPhone !== lidDigits ? explicitPhone : (rawJid && !rawJid.endsWith('@lid') ? normalizePhone(rawJid) : ''));
  const phoneCandidates = cleanPhone ? buildBrazilPhoneCandidates(cleanPhone) : [];
  const cleanJid = pnJid || (rawJid && rawJid.includes('@') ? rawJid : (cleanPhone ? `${cleanPhone}@s.whatsapp.net` : cleanLid));

  // Reverse lookup: when called with PN only (no lid param), match any @lid mapped to this PN (incl. BR 9th-digit variants)
  const mappedLids = cleanLid
    ? [cleanLid]
    : (phoneCandidates.length > 0 ? resolvePnToLids(cleanPhone) : []);
  if (!cleanLid && mappedLids.length === 1) {
    cleanLid = mappedLids[0];
  }
  const effectiveLidDigits = cleanLid ? cleanLid.split('@')[0] : '';

  const entryMatchesLids = (c) =>
    mappedLids.length > 0 && mappedLids.some(l =>
      (c.lid && normalizeLid(c.lid) === l) ||
      (c.jid && String(c.jid).endsWith('@lid') && normalizeLid(c.jid) === l)
    );

  let conv =
    (mappedLids.length > 0 && ws.conversations.find(c => c.jid && String(c.jid).endsWith('@s.whatsapp.net') && entryMatchesLids(c))) ||
    (cleanJid && cleanJid.endsWith('@s.whatsapp.net') && ws.conversations.find(c => c.jid && c.jid === cleanJid)) ||
    (phoneCandidates.length > 0 && ws.conversations.find(c => c.customerPhone && phoneCandidates.includes(normalizePhone(c.customerPhone)))) ||
    (mappedLids.length > 0 && ws.conversations.find(c => entryMatchesLids(c))) ||
    (cleanJid && ws.conversations.find(c => c.jid && c.jid === cleanJid));

  // Look up better saved name from contacts if available
  const contactMatch = (ws.waContacts || []).find(c =>
    (cleanJid && cleanJid.endsWith('@s.whatsapp.net') && c.jid === cleanJid) ||
    (cleanPhone && c.phone && normalizePhone(c.phone) === cleanPhone) ||
    entryMatchesLids(c)
  );

  if (!conv) {
    const displayPhone = cleanPhone || effectiveLidDigits;
    const resolvedName =
      (contactMatch?.name && !contactMatch.name.startsWith('+') ? contactMatch.name : '') ||
      (customerName && customerName !== 'Cliente' ? customerName : '') ||
      (displayPhone ? `+${displayPhone}` : 'Contato WhatsApp');

    conv = {
      id: `conv_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      jid: cleanJid,
      lid: cleanLid || undefined,
      customerName: resolvedName,
      customerPhone: displayPhone,
      avatarUrl: contactMatch?.avatarUrl || '',
      leadStatus: 'novo',
      leadSummary: '',
      aiPaused: false,
      unreadCount: 0,
      lastMessageAt: new Date().toISOString(),
      messages: []
    };
    ws.conversations.unshift(conv);
  } else {
    const matchedConvLidDigits = (conv.lid ? normalizeLid(conv.lid) : (String(conv.jid || '').endsWith('@lid') ? normalizeLid(conv.jid) : '')).split('@')[0];
    if (cleanLid && (!conv.lid || normalizeLid(conv.lid) !== cleanLid)) {
      conv.lid = cleanLid;
    }
    if (cleanJid && (!conv.jid || (cleanJid.endsWith('@s.whatsapp.net') && conv.jid !== cleanJid))) {
      conv.jid = cleanJid;
    }
    const convPhoneDigits = normalizePhone(conv.customerPhone);
    if (cleanPhone && (!conv.customerPhone || (matchedConvLidDigits && convPhoneDigits === matchedConvLidDigits) || (effectiveLidDigits && convPhoneDigits === effectiveLidDigits))) {
      conv.customerPhone = cleanPhone;
    }
    const curName = String(conv.customerName || '');
    const isLidPlaceholder = Boolean((matchedConvLidDigits && curName === `+${matchedConvLidDigits}`) || (effectiveLidDigits && curName === `+${effectiveLidDigits}`));
    const isPlaceholderName = curName.startsWith('+') || curName.startsWith('Cliente ') || isLidPlaceholder;
    if (contactMatch?.name && !contactMatch.name.startsWith('+') && isPlaceholderName) {
      conv.customerName = contactMatch.name;
    } else if (customerName && customerName !== 'Cliente' && isPlaceholderName) {
      conv.customerName = customerName;
    } else if (cleanPhone && isLidPlaceholder) {
      conv.customerName = `+${cleanPhone}`;
    }
    if (contactMatch?.avatarUrl && !conv.avatarUrl) {
      conv.avatarUrl = contactMatch.avatarUrl;
    }
  }

  return conv;
}

function getSessionState(userId) {
  const mem = activeSessions.get(userId);
  if (mem) {
    return {
      status: mem.status,
      qrDataUrl: mem.qrDataUrl || null,
      phoneNumber: mem.phoneNumber || '',
      lastError: mem.lastError || '',
      syncedContactsCount: mem.syncedContactsCount || 0
    };
  }
  return {
    status: 'disconnected',
    qrDataUrl: null,
    phoneNumber: '',
    lastError: '',
    syncedContactsCount: 0
  };
}

/**
 * Resolve JID oficial no servidor do WhatsApp (verifica se o número realmente existe e corrige 9º dígito BR)
 */
async function resolveWhatsAppJid(sock, rawPhoneOrJid, ws = null) {
  const input = String(rawPhoneOrJid || '').trim();
  if (!input) {
    throw new Error('Informe o número de WhatsApp com DDD.');
  }

  // @lid JIDs (WhatsApp internal linked IDs) cannot be queried by phone digits via onWhatsApp
  if (input.endsWith('@lid')) {
    return { jid: input, phone: normalizePhone(input), verified: true };
  }

  const candidates = buildBrazilPhoneCandidates(input);
  if (candidates.length === 0 || candidates[0].length < 10) {
    throw new Error('Número de WhatsApp inválido. Digite DDD + número completo (ex: 11999990000).');
  }

  // Always verify directly against WhatsApp servers via onWhatsApp (tests 12- and 13-digit BR variants!)
  if (sock && typeof sock.onWhatsApp === 'function') {
    const results = await sock.onWhatsApp(...candidates);
    if (Array.isArray(results)) {
      const found = results.find(r => r && r.exists && r.jid);
      if (found) {
        return { jid: found.jid, phone: normalizePhone(found.jid), verified: true };
      }
      throw new Error(
        `O número "+${candidates[0]}" não foi encontrado no WhatsApp. Confira se o DDD e os 9 dígitos estão corretos (ex: 11999990000).`
      );
    }
  }

  // Fallback only if sock.onWhatsApp is unavailable
  if (ws) {
    const knownContact = (ws.waContacts || []).find(c => candidates.includes(normalizePhone(c.phone || c.jid)));
    if (knownContact?.jid && (knownContact.jid.endsWith('@s.whatsapp.net') || knownContact.jid.endsWith('@lid'))) {
      return { jid: knownContact.jid, phone: normalizePhone(knownContact.phone || knownContact.jid), verified: false };
    }
  }

  return { jid: `${candidates[0]}@s.whatsapp.net`, phone: candidates[0], verified: false };
}

async function verifyAndResolvePhoneForUser(userId, rawPhoneOrJid) {
  const mem = activeSessions.get(userId);
  const db = loadDB();
  const ws = db.workspaces[userId] || null;
  if (mem && mem.status === 'connected' && mem.sock) {
    return await resolveWhatsAppJid(mem.sock, rawPhoneOrJid, ws);
  }
  const clean = normalizePhone(rawPhoneOrJid);
  if (!clean || clean.length < 12) {
    throw new Error('Número de WhatsApp inválido. Digite DDD + número completo (ex: 11999990000).');
  }
  return { jid: `${clean}@s.whatsapp.net`, phone: clean, verified: false, offline: true };
}

async function processIncomingMessage({
  userId,
  customerJid = '',
  customerLid = '',
  customerPhone,
  customerName,
  text,
  isAudio = false,
  audioTranscript = '',
  msgId = '',
  isSimulation = false,
  replyCallback
}) {
  const db = loadDB();
  const ws = db.workspaces[userId];
  if (!ws) return null;

  const cleanLid = normalizeLid(customerLid || (String(customerJid || '').endsWith('@lid') ? customerJid : ''));
  const cleanPhone = normalizePhone(customerPhone || (String(customerJid || '').endsWith('@lid') ? '' : customerJid));
  upsertContactInWorkspace(ws, { jid: customerJid, phone: cleanPhone, notify: customerName, lid: cleanLid });
  const conv = findOrCreateConversation(ws, { jid: customerJid, phone: cleanPhone, customerName, lid: cleanLid });

  // Deduplicate by msgId if present
  if (msgId && conv.messages.some(m => m.waMsgId === msgId)) {
    return null;
  }

  conv.lastMessageAt = new Date().toISOString();
  if (!isSimulation) {
    conv.unreadCount = Number(conv.unreadCount || 0) + 1;
  }

  conv.messages.push({
    sender: 'customer',
    text: text || '(Áudio)',
    isAudio,
    audioTranscript: isAudio ? audioTranscript : '',
    waMsgId: msgId || undefined,
    timestamp: new Date().toISOString()
  });

  // Move conversation to top of inbox (like WhatsApp Web)
  ws.conversations = [conv, ...ws.conversations.filter(c => c.id !== conv.id)];

  if (isAudio) {
    ws.stats.audiosTranscribed = Number(ws.stats.audiosTranscribed || 0) + 1;
  }

  // Only auto-reply if Beta/Subscription is active, NOT ignored, bot is NOT globally paused, global AI Attendant is enabled, AND this chat is NOT manually paused
  const accessUser = (db.users || []).find(u => u.id === userId) || null;
  const trialBlocked = !isSimulation && computeAccessStatus(ws, accessUser).blocked;
  const phoneIsIgnored = !isSimulation && [
    conv.customerPhone,
    customerPhone,
    conv.jid,
    customerJid,
    conv.lid,
    customerLid
  ].some(ref => ref && isPhoneIgnored(ws, ref));
  if (trialBlocked || phoneIsIgnored || (!isSimulation && ws.botPaused) || !ws.automations?.aiAttendant?.enabled || conv.aiPaused) {
    saveDB(db);
    return null;
  }

  const aiResult = await generateAssistantReply({
    workspace: ws,
    customerName: conv.customerName,
    customerPhone: conv.customerPhone,
    incomingText: text,
    history: conv.messages.slice(0, -1),
    isAudio,
    pendingStockCheck: conv.crm?.pendingStockCheck || null
  });

  if (!conv.crm || typeof conv.crm !== 'object') conv.crm = {};
  // Self-heal any stale/bogus pendingStockCheck left over from before the intent-guard fix
  if (
    conv.crm.pendingStockCheck?.status === 'awaiting_owner' &&
    conv.crm.pendingStockCheck.kind !== 'faq' &&
    isSuspiciousStockItemLabel(conv.crm.pendingStockCheck.itemName)
  ) {
    delete conv.crm.pendingStockCheck;
  }
  let stockCheckAlertToOwner = null;

  const scCandidate = aiResult.pendingStockCheck;
  const scIsFaq = aiResult.intentType === 'ask_owner' || scCandidate?.kind === 'faq';
  const scIsValid = Boolean(scCandidate && (scIsFaq || !isSuspiciousStockItemLabel(scCandidate.itemName)));

  if ((aiResult.intentType === 'stock_check' || aiResult.intentType === 'ask_owner') && scIsValid) {
    const sc = scCandidate;
    const isFaq = scIsFaq;
    const qCode = getNextPendingOwnerCode(ws);
    conv.crm.pendingStockCheck = {
      status: 'awaiting_owner',
      code: qCode,
      kind: isFaq ? 'faq' : 'stock',
      itemName: sc.itemName,
      question: String(sc.question || text || '').slice(0, 240),
      qty: Number(sc.qty || 1),
      notes: sc.notes || '',
      requestedText: String(text || '').slice(0, 240),
      askedAt: new Date().toISOString(),
      ownerAlertWaMsgId: ''
    };
    conv.leadStatus = 'aguardando_resposta';
    conv.leadSummary = aiResult.leadSummary;
    conv.lastMessageAt = new Date().toISOString();
    addActivityLog(
      ws,
      'clock',
      `${isFaq ? '❓ Dúvida' : '⏳ Estoque'} #${qCode} p/ dono: ${sc.itemName} (${conv.customerName})`,
      'Aguardando sua resposta no WhatsApp para responder o cliente e aprender.'
    );
    await dispatchN8nEvent(ws, isFaq ? 'owner_question.requested' : 'stock_check.requested', {
      convId: conv.id,
      customerName: conv.customerName,
      customerPhone: conv.customerPhone,
      pendingStockCheck: conv.crm.pendingStockCheck
    });
    const ownerRaw = String(ws.business?.ownerWhatsapp || '').trim();
    const ownerDigits = normalizePhone(ownerRaw);
    const custDigits = normalizePhone(conv.customerPhone || customerPhone || '');
    if (!isSimulation && ownerDigits.length >= 10 && ownerDigits.slice(-8) !== custDigits.slice(-8)) {
      const alertText = isFaq
        ? `❓ *DÚVIDA #${qCode}*\n\nCliente: *${conv.customerName}*\nPerguntou: "${String(text || '').slice(0, 200)}"\n\nResponda aqui *(ou responda esta msg)* com a resposta pro cliente. Vou enviar pra ele e *registrar na memória* pra não te perguntar de novo!`
        : `⏳ *ESTOQUE #${qCode}*\n\nCliente: *${conv.customerName}*\nPediu: *${sc.qty}x ${sc.itemName}*${sc.notes ? `\nObs: ${sc.notes}` : ''}\nMensagem: "${String(text || '').slice(0, 160)}"\n\nResponda:\n• *SIM 10,00* (ou *SIM*) se tiver disponível\n• *NÃO* se estiver indisponível\n_(Vou avisar o cliente e registrar na memória!)_`;
      stockCheckAlertToOwner = {
        ownerDigits,
        convId: conv.id,
        text: alertText
      };
    }
  } else {
    conv.leadStatus = aiResult.leadStatus;
    conv.leadSummary = aiResult.leadSummary;
    conv.lastMessageAt = new Date().toISOString();
  }
  const isLeadIntent = aiResult.intentType === 'lead';
  // Keep stored message metadata ultra-compact (no duplicated description/imageUrl blobs inside chat history!)
  const matchedCards = (isLeadIntent && Array.isArray(aiResult.matchedProducts))
    ? aiResult.matchedProducts.map(p => ({
        id: p.id,
        name: p.name,
        price: p.price || ''
      }))
    : [];

  const assistantMsgEntry = {
    sender: 'assistant',
    by: 'ai',
    text: aiResult.reply,
    productCard: (isLeadIntent && matchedCards.length === 1) ? matchedCards[0] : undefined,
    timestamp: new Date().toISOString()
  };
  conv.messages.push(assistantMsgEntry);

  if (conv.messages.length > MAX_ACTIVE_CONV_MESSAGES) {
    conv.messages = conv.messages.slice(-MAX_ACTIVE_CONV_MESSAGES);
  }
  pruneEphemeralData(ws);

  ws.stats.messagesAnswered = Number(ws.stats.messagesAnswered || 0) + 1;
  if (aiResult.leadStatus === 'quente') {
    ws.stats.hotLeadsDetected = Number(ws.stats.hotLeadsDetected || 0) + 1;
    addActivityLog(ws, 'flame', `Lead Quente detectado: ${conv.customerName}`, aiResult.leadSummary);
  } else {
    addActivityLog(
      ws,
      isAudio ? 'mic' : 'message-circle',
      isAudio ? `Áudio ouvido e respondido (${conv.customerName})` : `Atendimento automático (${conv.customerName})`,
      aiResult.leadSummary
    );
  }

  // Auto-save OR update real ORDER (strictly separated from Leads!)
  let createdOrUpdatedOrder = null;
  if (aiResult.intentType === 'order' && aiResult.detectedOrder) {
    if (!Array.isArray(ws.orders)) ws.orders = [];
    const det = aiResult.detectedOrder;
    const phoneTail = String(conv.customerPhone || '').replace(/\D/g, '').slice(-8);
    const recentOpen = phoneTail.length >= 8
      ? ws.orders.find(o => {
          const oTail = String(o.customerPhone || '').replace(/\D/g, '').slice(-8);
          const ageMs = Date.now() - new Date(o.createdAt || 0).getTime();
          return oTail === phoneTail && o.status === 'novo' && ageMs < 45 * 60 * 1000;
        })
      : null;

    if (recentOpen && (det.isUpdateToOpenOrder || det.items.length === 0)) {
      if (det.items.length > 0) {
        for (const it of det.items) {
          const existingIt = (recentOpen.items || []).find(
            x => String(x.product || '').toLowerCase() === String(it.product || '').toLowerCase()
          );
          if (existingIt) {
            existingIt.qty = Number(it.qty || existingIt.qty || 1);
            existingIt.unitPrice = it.unitPrice || existingIt.unitPrice;
            existingIt.subtotal = Number(it.subtotal || existingIt.subtotal || 0);
          } else {
            recentOpen.items.push(it);
          }
        }
        recentOpen.total = Number(
          recentOpen.items.reduce((sum, x) => sum + Number(x.subtotal || 0), 0).toFixed(2)
        );
      }
      if (det.paymentMethod && det.paymentMethod !== 'A combinar') recentOpen.paymentMethod = canonicalizePaymentMethod(det.paymentMethod);
      if (det.deliveryAddress) recentOpen.deliveryAddress = det.deliveryAddress;
      if (det.notes) recentOpen.notes = recentOpen.notes ? `${recentOpen.notes} • ${det.notes}` : det.notes;
      recentOpen.updatedAt = new Date().toISOString();
      createdOrUpdatedOrder = recentOpen;
      const debtSync = syncOrderConvenioDebt(ws, recentOpen);
      const debtNote = debtSync.charged
        ? ` • 📒 Débito Convênio de ${debtSync.client?.names?.[0] || conv.customerName}: R$ ${Number(debtSync.balance || 0).toFixed(2).replace('.', ',')}`
        : '';
      addActivityLog(
        ws,
        debtSync.charged ? 'book-open' : 'shopping-bag',
        `Pedido #${String(recentOpen.orderNumber).padStart(3, '0')} atualizado (${conv.customerName})`,
        `${recentOpen.deliveryAddress || 'Entrega a confirmar'} • ${recentOpen.paymentMethod}${debtNote}`
      );
      await dispatchN8nEvent(ws, 'order.updated', recentOpen);
    } else if (det.items.length > 0) {
      const maxNum = ws.orders.reduce((m, o) => Math.max(m, Number(o.orderNumber || 0)), 0);
      const orderNum = maxNum + 1;
      const newOrder = {
        id: `ord_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`,
        orderNumber: orderNum,
        customerName: conv.customerName || 'Cliente',
        customerPhone: conv.customerPhone || '',
        items: det.items,
        total: Number(det.total || 0),
        paymentMethod: canonicalizePaymentMethod(det.paymentMethod || 'A combinar'),
        deliveryAddress: det.deliveryAddress || '',
        notes: det.notes || '',
        status: 'novo',
        source: isSimulation ? 'simulador' : 'whatsapp_ia',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
      };
      ws.orders.unshift(newOrder);
      ws.stats.ordersCreated = Number(ws.stats.ordersCreated || 0) + 1;
      createdOrUpdatedOrder = newOrder;
      const debtSync = syncOrderConvenioDebt(ws, newOrder);
      const itemsSummary = newOrder.items.map(it => `${it.qty}x ${it.product}`).join(', ');
      const debtNote = debtSync.charged
        ? ` • 📒 Marcado no débito (Saldo: R$ ${Number(debtSync.balance || 0).toFixed(2).replace('.', ',')})`
        : '';
      addActivityLog(
        ws,
        debtSync.charged ? 'book-open' : 'shopping-bag',
        `${debtSync.charged ? '📒' : '🛍️'} Novo Pedido #${String(orderNum).padStart(3, '0')} — ${newOrder.customerName}`,
        `${itemsSummary} • Total R$ ${Number(newOrder.total || 0).toFixed(2).replace('.', ',')} (${newOrder.paymentMethod})${debtNote}`
      );
      await dispatchN8nEvent(ws, 'order.created', newOrder);
    }

    if (createdOrUpdatedOrder) {
      conv.leadStatus = 'pedido';
      if (conv.crm?.pendingStockCheck && ['owner_confirmed', 'awaiting_owner'].includes(conv.crm.pendingStockCheck.status)) {
        conv.crm.pendingStockCheck = {
          ...conv.crm.pendingStockCheck,
          status: 'ordered',
          orderNumber: createdOrUpdatedOrder.orderNumber,
          orderedAt: new Date().toISOString()
        };
      }
      assistantMsgEntry.orderSummary = {
        id: createdOrUpdatedOrder.id,
        orderNumber: createdOrUpdatedOrder.orderNumber,
        total: createdOrUpdatedOrder.total,
        status: createdOrUpdatedOrder.status,
        paymentMethod: createdOrUpdatedOrder.paymentMethod
      };
      aiResult.createdOrder = createdOrUpdatedOrder;
      if (isConvenioPayment(createdOrUpdatedOrder.paymentMethod)) {
        const matched = (ws.clients || []).find(cl =>
          (cl.debtHistory || []).some(e => e?.orderId === createdOrUpdatedOrder.id)
        );
        if (matched) {
          aiResult.convenioDebt = {
            clientId: matched.id,
            clientName: matched.names?.[0] || createdOrUpdatedOrder.customerName,
            debtBalance: Number(matched.debtBalance || 0)
          };
        }
      }
    }
  }

  // Auto-book appointment if detected
  if (ws.automations?.smartScheduling?.enabled && aiResult.detectedAppointment) {
    const appt = {
      id: `appt_${Date.now()}`,
      customerName: conv.customerName,
      customerPhone: conv.customerPhone,
      service: aiResult.detectedAppointment.service,
      date: aiResult.detectedAppointment.date,
      time: aiResult.detectedAppointment.time,
      status: 'confirmado',
      reminderSent: false,
      createdAt: new Date().toISOString()
    };
    ws.appointments.unshift(appt);
    ws.stats.appointmentsBooked = Number(ws.stats.appointmentsBooked || 0) + 1;
    addActivityLog(ws, 'calendar-check', `Novo Agendamento: ${conv.customerName}`, `${appt.service} em ${appt.date} às ${appt.time}`);
    await dispatchN8nEvent(ws, 'appointment.created', appt);
  }

  // Track product interest automatically for all matched products
  const interestTargets = matchedCards.length > 0
    ? matchedCards
    : (aiResult.detectedProductInterest?.productName ? [{ name: aiResult.detectedProductInterest.productName }] : []);

  if (interestTargets.length > 0) {
    for (const target of interestTargets) {
      const matchedProd = (ws.products || []).find(
        p => (target.id && p.id === target.id) || (p.name && target.name && p.name.toLowerCase().includes(target.name.toLowerCase()))
      );
      if (matchedProd) {
        matchedProd.interestCount = Number(matchedProd.interestCount || 0) + 1;
      }
    }
    const primaryName = interestTargets[0].name;
    addActivityLog(
      ws,
      'package',
      `Interesse em Produto: ${primaryName}`,
      `Cliente ${conv.customerName} consultou ${interestTargets.map(t => t.name).join(', ')} (${aiResult.leadStatus}).`
    );
    await dispatchN8nEvent(ws, 'product.interest', {
      customerName: conv.customerName,
      customerPhone: conv.customerPhone,
      products: interestTargets
    });
  }

  await dispatchN8nEvent(ws, 'message.processed', {
    customerName: conv.customerName,
    customerPhone: conv.customerPhone,
    incomingText: text,
    isAudio,
    reply: aiResult.reply,
    leadStatus: aiResult.leadStatus,
    matchedProducts: matchedCards,
    detectedProductInterest: aiResult.detectedProductInterest || null
  });

  ws.updatedAt = new Date().toISOString();
  saveDB(db);

  if (typeof replyCallback === 'function' && aiResult.reply) {
    const sentIds = await replyCallback(aiResult.reply, aiResult);
    if (Array.isArray(sentIds) && sentIds.length > 0) {
      const freshDb = loadDB();
      const freshWs = freshDb.workspaces[userId];
      const freshConv = freshWs?.conversations?.find(c => c.id === conv.id);
      const lastAssist = freshConv?.messages?.slice().reverse().find(m => m.sender === 'assistant' && !m.waMsgId);
      if (lastAssist) {
        lastAssist.waMsgId = sentIds[0];
        if (sentIds.length > 1) lastAssist.extraWaMsgIds = sentIds.slice(1);
        saveDB(freshDb);
      }
    }
  }

  // Send instant WhatsApp alert to owner if item is outside menu or AI has a doubt & ownerWhatsapp is configured
  if (stockCheckAlertToOwner) {
    try {
      const alertRes = await sendWhatsAppMessage(userId, stockCheckAlertToOwner.ownerDigits, stockCheckAlertToOwner.text, { recordInChat: false });
      if (alertRes?.waMsgId) {
        const freshDb = loadDB();
        const freshConv = freshDb.workspaces[userId]?.conversations?.find(c => c.id === stockCheckAlertToOwner.convId);
        if (freshConv?.crm?.pendingStockCheck) {
          freshConv.crm.pendingStockCheck.ownerAlertWaMsgId = alertRes.waMsgId;
          saveDB(freshDb);
        }
      }
    } catch (ownerAlertErr) {
      console.warn('[Owner Alert Warning]:', ownerAlertErr.message);
    }
  }

  return aiResult;
}

async function sendAiReplyWithProductMedia(sock, remoteJid, replyText, aiResult) {
  const sentIds = [];
  const isSuppressedIntent = MEDIA_SUPPRESSED_INTENTS.has(aiResult?.intentType) || Boolean(aiResult?.createdOrder);
  const matched = Array.isArray(aiResult?.matchedProducts) ? aiResult.matchedProducts : [];
  const isGroupedList = aiResult?.queryIntent === 'category_list' || aiResult?.queryIntent === 'brand_list';
  const maxMediaCount = isGroupedList ? 10 : 3;

  // Suppress media on non-lead intents, orders, or empty matches
  if (isSuppressedIntent || matched.length === 0) {
    const textInfo = await sock.sendMessage(remoteJid, { text: replyText });
    if (textInfo?.key?.id) {
      rememberSentWaId(textInfo.key.id);
      sentIds.push(textInfo.key.id);
    }
    return sentIds;
  }

  const withExistingFiles = matched
    .map(p => {
      if (!p?.imageUrl || !p.imageUrl.startsWith('/uploads/products/')) return null;
      const filePath = path.join(DATA_DIR, 'uploads', 'products', path.basename(p.imageUrl));
      return fs.existsSync(filePath) ? { product: p, filePath } : null;
    })
    .filter(Boolean);

  // Case 1: Single matched product with image -> send ONE crisp WhatsApp image with the full organized reply as caption!
  if (matched.length === 1 && withExistingFiles.length === 1) {
    try {
      const info = await sock.sendMessage(remoteJid, {
        image: fs.readFileSync(withExistingFiles[0].filePath),
        caption: replyText
      });
      if (info?.key?.id) {
        rememberSentWaId(info.key.id);
        sentIds.push(info.key.id);
      }
      return sentIds;
    } catch (imgErr) {
      console.warn('[AI Auto Product Image Fallback to Text]:', imgErr.message);
    }
  }

  // Case 2: Multiple / grouped products -> send the grouped text summary first...
  const textInfo = await sock.sendMessage(remoteJid, { text: replyText });
  if (textInfo?.key?.id) {
    rememberSentWaId(textInfo.key.id);
    sentIds.push(textInfo.key.id);
  }

  // ...then send each product's photo + caption underneath strictly in grouped brand/size order!
  for (const item of withExistingFiles.slice(0, maxMediaCount)) {
    try {
      await new Promise(r => setTimeout(r, 300));
      const imgInfo = await sock.sendMessage(remoteJid, {
        image: fs.readFileSync(item.filePath),
        caption: formatProductCardCaption(item.product)
      });
      if (imgInfo?.key?.id) {
        rememberSentWaId(imgInfo.key.id);
        sentIds.push(imgInfo.key.id);
      }
    } catch (imgErr) {
      console.warn('[AI Auto Multi Product Image Notice]:', imgErr.message);
    }
  }

  return sentIds;
}

async function startQrSession(userId, forceReset = false) {
  const {
    default: makeWASocket,
    useMultiFileAuthState,
    DisconnectReason,
    downloadMediaMessage,
    fetchLatestBaileysVersion,
    Browsers
  } = await getBaileys();

  const sessionFolder = path.join(SESSIONS_DIR, String(userId));

  // Close existing socket if open
  const existing = activeSessions.get(userId);
  if (existing?.sock) {
    try {
      existing.manualClose = true;
      existing.sock.end();
    } catch (_) {}
    activeSessions.delete(userId);
  }

  if (forceReset && fs.existsSync(sessionFolder)) {
    fs.rmSync(sessionFolder, { recursive: true, force: true });
  }
  if (!fs.existsSync(sessionFolder)) {
    fs.mkdirSync(sessionFolder, { recursive: true });
  }

  const sessionObj = {
    status: 'connecting',
    qrDataUrl: null,
    phoneNumber: '',
    lastError: '',
    syncedContactsCount: 0,
    sock: null,
    manualClose: false
  };
  activeSessions.set(userId, sessionObj);

  try {
    const { state, saveCreds } = await useMultiFileAuthState(sessionFolder);
    let version;
    try {
      const latest = await fetchLatestBaileysVersion();
      version = latest.version;
    } catch (_) {
      version = [2, 3000, 1020608496];
    }

    const browserTuple = Browsers?.ubuntu
      ? Browsers.ubuntu('Eternity Arcana IA')
      : ['Eternity Arcana IA', 'Chrome', '126.0.0'];

    const sock = makeWASocket({
      version,
      auth: state,
      logger: pino({ level: 'silent' }),
      printQRInTerminal: false,
      browser: browserTuple,
      syncFullHistory: false,
      shouldSyncHistoryMessage: () => false,
      markOnlineOnConnect: true,
      generateHighQualityLinkPreview: false
    });

    sessionObj.sock = sock;

    sock.ev.on('creds.update', saveCreds);

    // 1. Minimal history hook: capture ONLY in-memory @lid <-> PN mappings (ZERO DB bloat!)
    sock.ev.on('messaging-history.set', ({ contacts = [] }) => {
      try {
        for (const c of contacts) {
          if (!c?.id) continue;
          if (c.id.endsWith('@lid') && c.phoneNumber) {
            registerLidMapping(c.id, c.phoneNumber);
          } else if (c.lid && (c.phoneNumber || c.id.endsWith('@s.whatsapp.net'))) {
            registerLidMapping(c.lid, c.phoneNumber || c.id);
          }
        }
      } catch (_) {}
    });

    // 2. Contacts upsert/update: ONLY maintain in-memory @lid <-> PN map (ZERO DB writes!)
    const handleContactsBatch = (contacts = []) => {
      try {
        for (const c of contacts) {
          if (!c?.id) continue;
          if (c.id.endsWith('@lid') && c.phoneNumber) {
            registerLidMapping(c.id, c.phoneNumber);
          } else if (c.lid && (c.phoneNumber || c.id.endsWith('@s.whatsapp.net'))) {
            registerLidMapping(c.lid, c.phoneNumber || c.id);
          }
        }
      } catch (_) {}
    };
    sock.ev.on('contacts.upsert', handleContactsBatch);
    sock.ev.on('contacts.update', handleContactsBatch);

    // 3. Chats update: do NOT dump unopened chats into DB; only clear unreadCount on active tracked chats
    sock.ev.on('chats.update', (updates = []) => {
      try {
        const db = loadDB();
        const ws = db.workspaces[userId];
        if (!ws) return;
        let touched = false;
        for (const up of updates) {
          if (!up?.id || typeof up.unreadCount !== 'number') continue;
          const upLid = up.id.endsWith('@lid') ? normalizeLid(up.id) : '';
          const resolvedUpJid = upLid ? (resolveLidToPn(upLid, ws) || up.id) : up.id;
          const cleanPhone = resolvedUpJid.endsWith('@lid') ? '' : normalizePhone(resolvedUpJid);
          const conv = (ws.conversations || []).find(
            c =>
              c.jid === resolvedUpJid ||
              c.jid === up.id ||
              (upLid && c.lid && normalizeLid(c.lid) === upLid) ||
              (cleanPhone && normalizePhone(c.customerPhone) === cleanPhone)
          );
          if (conv && conv.unreadCount !== up.unreadCount) {
            conv.unreadCount = Math.max(0, up.unreadCount);
            touched = true;
          }
        }
        if (touched) saveDB(db);
      } catch (_) {}
    });

    // 4. CONNECTION UPDATES & QR CODE
    sock.ev.on('connection.update', async (update) => {
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        try {
          sessionObj.qrDataUrl = await QRCode.toDataURL(qr, {
            width: 300,
            margin: 2,
            color: { dark: '#064e3b', light: '#ffffff' }
          });
          sessionObj.status = 'qr_ready';
          sessionObj.lastError = '';
        } catch (err) {
          sessionObj.lastError = err.message;
        }
      }

      if (connection === 'open') {
        const rawId = sock.user?.id || '';
        const connectedPhone = rawId.split(':')[0].split('@')[0];
        sessionObj.status = 'connected';
        sessionObj.qrDataUrl = null;
        sessionObj.phoneNumber = connectedPhone;
        sessionObj.lastError = '';

        const db = loadDB();
        const ws = db.workspaces[userId];
        if (ws) {
          ws.whatsapp.mode = 'qrcode';
          ws.whatsapp.status = 'connected';
          ws.whatsapp.phoneNumber = connectedPhone;
          ws.whatsapp.connectedAt = new Date().toISOString();
          sessionObj.syncedContactsCount = (ws.waContacts || []).length;
          addActivityLog(ws, 'smartphone', 'WhatsApp Conectado via QR Code!', `Número ativo: +${connectedPhone}`);
          saveDB(db);
        }
        console.log(`[EternityArcana WA Connected] user=${userId} phone=${connectedPhone}`);
      }

      if (connection === 'close') {
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const loggedOut = statusCode === DisconnectReason.loggedOut;

        if (sessionObj.manualClose) return;

        if (loggedOut) {
          sessionObj.status = 'disconnected';
          sessionObj.qrDataUrl = null;
          sessionObj.phoneNumber = '';
          if (fs.existsSync(sessionFolder)) {
            fs.rmSync(sessionFolder, { recursive: true, force: true });
          }
          const db = loadDB();
          if (db.workspaces[userId]) {
            db.workspaces[userId].whatsapp.status = 'disconnected';
            saveDB(db);
          }
        } else {
          sessionObj.status = 'connecting';
          setTimeout(() => {
            if (!sessionObj.manualClose) {
              startQrSession(userId, false).catch(() => {});
            }
          }, 4000);
        }
      }
    });

    // 5. REAL-TIME MESSAGES (BOTH INCOMING CUSTOMER + OUTGOING PHONE MESSAGES)
    sock.ev.on('messages.upsert', async ({ messages, type }) => {
      for (const msg of messages) {
        try {
          if (!msg.message) continue;
          const remoteJid = msg.key.remoteJid || '';
          if (!remoteJid || remoteJid.endsWith('@g.us') || remoteJid === 'status@broadcast' || remoteJid.endsWith('@newsletter')) continue;

          const rawLid = remoteJid.endsWith('@lid')
            ? normalizeLid(remoteJid)
            : (msg.key.remoteJidAlt && msg.key.remoteJidAlt.endsWith('@lid') ? normalizeLid(msg.key.remoteJidAlt) : '');

          // Resolve actual phone JID when Baileys v7 includes remoteJidAlt (LID -> PN mapping)
          let preferredJid = remoteJid;
          if (msg.key.remoteJidAlt && msg.key.remoteJidAlt.endsWith('@s.whatsapp.net')) {
            preferredJid = msg.key.remoteJidAlt;
            if (remoteJid.endsWith('@lid')) {
              registerLidMapping(remoteJid, preferredJid);
            }
          } else if (remoteJid.endsWith('@lid')) {
            const mappedPn = resolveLidToPn(remoteJid);
            if (mappedPn) {
              preferredJid = mappedPn;
            }
          }

          const phone = preferredJid.endsWith('@lid') ? '' : normalizePhone(preferredJid);
          const pushName = msg.pushName || '';
          const waId = msg.key.id || '';

          // Outgoing message sent from the phone itself -> mirror into WhatsApp Web view without triggering AI!
          if (msg.key.fromMe) {
            if (waId && wasRecentlySentByBot(waId)) continue;
            const textBody = extractMessageText(msg.message);
            if (!textBody) continue;
            // Skip automated bot alerts sent to owner
            if (
              textBody.includes('VERIFICAÇÃO DE ESTOQUE') ||
              textBody.includes('*DÚVIDA #') ||
              textBody.includes('*ESTOQUE #') ||
              textBody.includes('registrado na memória')
            ) continue;
            const db = loadDB();
            const ws = db.workspaces[userId];
            if (!ws) continue;
            if (remoteJid.endsWith('@lid') && !preferredJid.endsWith('@s.whatsapp.net')) {
              const dbMappedPn = resolveLidToPn(remoteJid, ws);
              if (dbMappedPn) preferredJid = dbMappedPn;
            }
            const resolvedPhone = preferredJid.endsWith('@lid') ? '' : normalizePhone(preferredJid);
            upsertContactInWorkspace(ws, { jid: preferredJid, phone: resolvedPhone, lid: rawLid });
            const existingConv = (ws.conversations || []).find(c =>
              (preferredJid.endsWith('@s.whatsapp.net') && c.jid === preferredJid) ||
              (rawLid && c.lid && normalizeLid(c.lid) === rawLid) ||
              (resolvedPhone && normalizePhone(c.customerPhone) === resolvedPhone)
            );
            // If conversation isn't actively tracked, don't bloat DB with random personal phone chats!
            if (!existingConv) continue;
            const conv = existingConv;
            if (waId && conv.messages.some(x => x.waMsgId === waId || (Array.isArray(x.extraWaMsgIds) && x.extraWaMsgIds.includes(waId)))) continue;
            conv.messages.push({
              sender: 'assistant',
              by: 'human',
              text: textBody,
              waMsgId: waId || undefined,
              timestamp: new Date().toISOString()
            });
            if (conv.messages.length > MAX_ACTIVE_CONV_MESSAGES) {
              conv.messages = conv.messages.slice(-MAX_ACTIVE_CONV_MESSAGES);
            }
            conv.unreadCount = 0;
            conv.lastMessageAt = new Date().toISOString();
            ws.conversations = [conv, ...ws.conversations.filter(c => c.id !== conv.id)];
            const pendingSc = conv.crm?.pendingStockCheck?.status === 'awaiting_owner' ? conv.crm.pendingStockCheck : null;
            saveDB(db);
            // If owner replied manually inside this customer's chat while awaiting answer, learn & resolve!
            if (pendingSc) {
              if (pendingSc.kind === 'faq') {
                await resolvePendingStockCheck({
                  userId,
                  convId: conv.id,
                  decision: 'faq_answer',
                  ownerText: textBody.trim(),
                  fromMeDirect: true
                }).catch(() => {});
              } else {
                const parsedOwner = parseOwnerStockReply(textBody);
                if (parsedOwner.decision === 'available' || parsedOwner.decision === 'unavailable') {
                  await resolvePendingStockCheck({
                    userId,
                    convId: conv.id,
                    decision: parsedOwner.decision,
                    ownerText: textBody.trim(),
                    price: parsedOwner.price || '',
                    fromMeDirect: true
                  }).catch(() => {});
                }
              }
            }
            continue;
          }

          // Ignore historical 'append' messages completely (keep DB near zero cost!)
          if (type !== 'notify') {
            continue;
          }

          const audioMsg = msg.message.audioMessage;
          const textBody = extractMessageText(msg.message);

          if (audioMsg) {
            const db = loadDB();
            const ws = db.workspaces[userId];
            if (remoteJid.endsWith('@lid') && !preferredJid.endsWith('@s.whatsapp.net') && ws) {
              const dbMappedPn = resolveLidToPn(remoteJid, ws);
              if (dbMappedPn) preferredJid = dbMappedPn;
            }
            const resolvedPhone = preferredJid.endsWith('@lid') ? '' : normalizePhone(preferredJid);
            if (ws?.botPaused || isPhoneIgnored(ws, resolvedPhone || preferredJid)) {
              await processIncomingMessage({
                userId,
                customerJid: preferredJid,
                customerLid: rawLid,
                customerPhone: resolvedPhone,
                customerName: pushName || (resolvedPhone ? `+${resolvedPhone}` : ''),
                text: isPhoneIgnored(ws, resolvedPhone || preferredJid) ? '🎙️ Áudio recebido (Telefone ignorado pelo Bot)' : '🎙️ Áudio recebido (Bot pausado)',
                isAudio: true,
                msgId: waId
              });
              continue;
            }
            if (!ws?.automations?.audioSecretary?.enabled) continue;

            const audioBuffer = await downloadMediaMessage(
              msg,
              'buffer',
              {},
              { logger: pino({ level: 'silent' }), reuploadRequest: sock.updateMediaMessage }
            );
            const transcript = await transcribeAudioBuffer({
              buffer: audioBuffer,
              filename: `wa_${Date.now()}.ogg`,
              mimeType: audioMsg.mimetype || 'audio/ogg',
              apiKey: ws.apiKeys?.groqKey
            });
            if (transcript) {
              await processIncomingMessage({
                userId,
                customerJid: preferredJid,
                customerLid: rawLid,
                customerPhone: resolvedPhone,
                customerName: pushName || (resolvedPhone ? `+${resolvedPhone}` : ''),
                text: transcript,
                isAudio: true,
                audioTranscript: transcript,
                msgId: waId,
                replyCallback: async (replyText, aiResult) => sendAiReplyWithProductMedia(sock, remoteJid, replyText, aiResult)
              });
            }
          } else if (textBody && textBody.trim()) {
            // Check if the sender is the OWNER managing the bot or answering a pending doubt via WhatsApp!
            const trimmedIncoming = textBody.trim();
            const quotedStanzaId = msg.message?.extendedTextMessage?.contextInfo?.stanzaId || '';
            const checkDb = loadDB();
            const checkWs = checkDb.workspaces[userId];
            if (remoteJid.endsWith('@lid') && !preferredJid.endsWith('@s.whatsapp.net') && checkWs) {
              const dbMappedPn = resolveLidToPn(remoteJid, checkWs);
              if (dbMappedPn) preferredJid = dbMappedPn;
            }
            const resolvedPhone = preferredJid.endsWith('@lid') ? '' : normalizePhone(preferredJid);
            const ownerDigits = normalizePhone(checkWs?.business?.ownerWhatsapp || '');
            const senderDigits = normalizePhone(resolvedPhone || preferredJid);
            const isFromOwner = ownerDigits.length >= 10 && senderDigits.slice(-8) === ownerDigits.slice(-8);
            if (isFromOwner) {
              const ownerOutcome = await handleOwnerWhatsAppMessage({
                userId,
                text: trimmedIncoming,
                quotedMsgId: quotedStanzaId
              });
              if (ownerOutcome?.handled && ownerOutcome.ackText) {
                const ackInfo = await sock.sendMessage(remoteJid, { text: ownerOutcome.ackText });
                if (ackInfo?.key?.id) rememberSentWaId(ackInfo.key.id);
                continue;
              }
            }

            await processIncomingMessage({
              userId,
              customerJid: preferredJid,
              customerLid: rawLid,
              customerPhone: resolvedPhone,
              customerName: pushName || (resolvedPhone ? `+${resolvedPhone}` : ''),
              text: trimmedIncoming,
              isAudio: false,
              msgId: waId,
              replyCallback: async (replyText, aiResult) => sendAiReplyWithProductMedia(sock, remoteJid, replyText, aiResult)
            });
          }
        } catch (err) {
          console.error('[EternityArcana Incoming Message Error]:', err.message);
        }
      }
    });

    // Wait up to 4.5s for QR or Open state so UI receives QR immediately
    for (let i = 0; i < 15; i++) {
      if (sessionObj.status === 'qr_ready' || sessionObj.status === 'connected') break;
      await new Promise(r => setTimeout(r, 300));
    }

    return getSessionState(userId);
  } catch (err) {
    sessionObj.status = 'disconnected';
    sessionObj.lastError = err.message;
    return getSessionState(userId);
  }
}

async function disconnectQrSession(userId) {
  const existing = activeSessions.get(userId);
  if (existing) {
    existing.manualClose = true;
    // Hard 2.5s timeout on sock.logout() so disconnect NEVER hangs if the socket is stale
    if (existing.sock) {
      try {
        await Promise.race([
          existing.sock.logout().catch(() => {}),
          new Promise(r => setTimeout(r, 2500))
        ]);
      } catch (_) {}
      try { existing.sock.ws?.close?.(); } catch (_) {}
      try { existing.sock.end?.(); } catch (_) {}
    }
    activeSessions.delete(userId);
  }
  const sessionFolder = path.join(SESSIONS_DIR, String(userId));
  if (fs.existsSync(sessionFolder)) {
    fs.rmSync(sessionFolder, { recursive: true, force: true });
  }
  const db = loadDB();
  if (db.workspaces[userId]) {
    db.workspaces[userId].whatsapp.status = 'disconnected';
    db.workspaces[userId].whatsapp.phoneNumber = '';
    db.workspaces[userId].whatsapp.connectedAt = null;
    addActivityLog(db.workspaces[userId], 'unplug', 'WhatsApp desconectado', 'Você pode gerar um novo QR Code quando quiser.');
    saveDB(db);
  }
  return { status: 'disconnected', qrDataUrl: null, phoneNumber: '' };
}

async function sendMetaCloudMessage({ phoneNumberId, accessToken, to, text }) {
  const cleanTo = normalizePhone(to);
  const res = await fetch(`https://graph.facebook.com/v20.0/${phoneNumberId}/messages`, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${accessToken}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      messaging_product: 'whatsapp',
      to: cleanTo,
      type: 'text',
      text: { body: text }
    })
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data?.error?.message || `Meta API HTTP ${res.status}`);
  }
  return { sent: true, provider: 'meta_cloud', data };
}

function recordOutgoingChatMessage(userId, { jid = '', phone = '', text = '', productCard = null, waMsgId = '' }) {
  const db = loadDB();
  const ws = db.workspaces[userId];
  if (!ws) return;
  const cleanLid = String(jid || '').endsWith('@lid') ? normalizeLid(jid) : '';
  const cleanPhone = String(jid || '').endsWith('@lid') ? '' : normalizePhone(phone || jid);
  upsertContactInWorkspace(ws, { jid, phone: cleanPhone, lid: cleanLid });
  const conv = findOrCreateConversation(ws, { jid, phone: cleanPhone, lid: cleanLid });
  if (waMsgId && conv.messages.some(m => m.waMsgId === waMsgId)) return;
  conv.messages.push({
    sender: 'assistant',
    by: 'human',
    text,
    productCard: productCard || undefined,
    waMsgId: waMsgId || undefined,
    timestamp: new Date().toISOString()
  });
  conv.unreadCount = 0;
  conv.lastMessageAt = new Date().toISOString();
  ws.conversations = [conv, ...ws.conversations.filter(c => c.id !== conv.id)];
  saveDB(db);
}

async function sendWhatsAppMessage(userId, phoneOrJid, text, { recordInChat = true } = {}) {
  const db = loadDB();
  const ws = db.workspaces[userId];
  if (!ws) throw new Error('Conta não encontrada.');

  // Mode 1: Connected Baileys QR session
  const mem = activeSessions.get(userId);
  if (mem && mem.status === 'connected' && mem.sock) {
    const resolved = await resolveWhatsAppJid(mem.sock, phoneOrJid, ws);
    try {
      const sentInfo = await mem.sock.sendMessage(resolved.jid, { text });
      const waMsgId = sentInfo?.key?.id || '';
      if (waMsgId) rememberSentWaId(waMsgId);
      if (recordInChat) {
        recordOutgoingChatMessage(userId, {
          jid: resolved.jid,
          phone: resolved.phone,
          text,
          waMsgId
        });
      }
      return { sent: true, provider: 'qrcode_free', jid: resolved.jid, phone: resolved.phone, waMsgId };
    } catch (err) {
      const msg = String(err?.message || err);
      if (msg.includes('bad-request')) {
        throw new Error('O WhatsApp recusou o envio para essa sessão antiga (bad-request). Clique em "Conectar WhatsApp" → "Desconectar" e gere um novo QR Code para atualizar a sessão.');
      }
      throw new Error(`Falha ao enviar no WhatsApp: ${msg}`);
    }
  }

  // Mode 2: Official Meta Cloud API
  const cleanPhone = normalizePhone(phoneOrJid);
  if (!cleanPhone) throw new Error('Número de WhatsApp inválido.');
  if (ws.whatsapp?.metaPhoneNumberId && ws.whatsapp?.metaAccessToken) {
    const res = await sendMetaCloudMessage({
      phoneNumberId: ws.whatsapp.metaPhoneNumberId,
      accessToken: ws.whatsapp.metaAccessToken,
      to: cleanPhone,
      text
    });
    if (recordInChat) {
      recordOutgoingChatMessage(userId, { phone: cleanPhone, text });
    }
    return res;
  }

  return {
    sent: false,
    simulated: true,
    reason: 'WhatsApp ainda não está conectado. Conecte via QR Code (Grátis) ou Meta API para envio real.'
  };
}

async function sendWhatsAppProductCard(userId, phoneOrJid, product) {
  const db = loadDB();
  const ws = db.workspaces[userId];
  if (!ws) throw new Error('Conta não encontrada.');

  const lines = [
    `*${product.name}*`,
    product.price ? `💰 Valor: *R$ ${product.price}*` : '',
    product.pixPrice ? `⚡ No Pix: *R$ ${product.pixPrice}*` : '',
    product.description ? `\n${product.description}` : '',
    product.checkoutUrl ? `\n🔗 Link para finalizar: ${product.checkoutUrl}` : ''
  ].filter(Boolean);
  const caption = lines.join('\n');

  const productCardMeta = {
    id: product.id,
    name: product.name,
    price: product.price,
    pixPrice: product.pixPrice,
    imageUrl: product.imageUrl || ''
  };

  // Mode 1: Connected Baileys QR session
  const mem = activeSessions.get(userId);
  if (mem && mem.status === 'connected' && mem.sock) {
    const resolved = await resolveWhatsAppJid(mem.sock, phoneOrJid, ws);
    let sentInfo = null;
    let provider = 'qrcode_free';

    try {
      if (product.imageUrl && product.imageUrl.startsWith('/uploads/products/')) {
        const imgFile = path.join(DATA_DIR, 'uploads', 'products', path.basename(product.imageUrl));
        if (fs.existsSync(imgFile)) {
          try {
            sentInfo = await mem.sock.sendMessage(resolved.jid, {
              image: fs.readFileSync(imgFile),
              caption
            });
            if (sentInfo?.key?.id) rememberSentWaId(sentInfo.key.id);
            provider = 'qrcode_free_image';
          } catch (imgErr) {
            console.warn('[Product Image Send Fallback to Text]:', imgErr.message);
          }
        }
      }

      if (!sentInfo) {
        sentInfo = await mem.sock.sendMessage(resolved.jid, { text: caption });
        if (sentInfo?.key?.id) rememberSentWaId(sentInfo.key.id);
      }
    } catch (err) {
      const msg = String(err?.message || err);
      if (msg.includes('bad-request')) {
        throw new Error('O WhatsApp recusou o envio nessa sessão (bad-request). Vá em "Conectar WhatsApp", clique em "Desconectar" e escaneie o novo QR Code uma vez para atualizar o pareamento.');
      }
      throw new Error(`Falha ao enviar produto no WhatsApp: ${msg}`);
    }

    recordOutgoingChatMessage(userId, {
      jid: resolved.jid,
      phone: resolved.phone,
      text: caption,
      productCard: productCardMeta,
      waMsgId: sentInfo?.key?.id || ''
    });

    return { sent: true, provider, jid: resolved.jid, phone: resolved.phone };
  }

  // Mode 2: Official Meta Cloud API
  const cleanPhone = normalizePhone(phoneOrJid);
  if (!cleanPhone) throw new Error('Número de WhatsApp inválido.');
  if (ws.whatsapp?.metaPhoneNumberId && ws.whatsapp?.metaAccessToken) {
    const res = await sendMetaCloudMessage({
      phoneNumberId: ws.whatsapp.metaPhoneNumberId,
      accessToken: ws.whatsapp.metaAccessToken,
      to: cleanPhone,
      text: caption
    });
    recordOutgoingChatMessage(userId, { phone: cleanPhone, text: caption, productCard: productCardMeta });
    return res;
  }

  return {
    sent: false,
    simulated: true,
    caption,
    reason: 'WhatsApp ainda não conectado. Conecte via QR Code (Grátis) ou Meta API para enviar no celular real.'
  };
}

async function markChatReadOnWhatsApp(userId, conv) {
  const mem = activeSessions.get(userId);
  if (!mem || mem.status !== 'connected' || !mem.sock || !conv?.jid) return;
  try {
    const unreadKeys = (conv.messages || [])
      .filter(m => m.sender === 'customer' && m.waMsgId)
      .slice(-5)
      .map(m => ({ remoteJid: conv.jid, id: m.waMsgId, fromMe: false }));
    if (unreadKeys.length > 0 && typeof mem.sock.readMessages === 'function') {
      await mem.sock.readMessages(unreadKeys);
    }
  } catch (_) {}
}

async function fetchContactAvatar(userId, jid) {
  const mem = activeSessions.get(userId);
  if (!mem || mem.status !== 'connected' || !mem.sock || !jid) return '';
  try {
    const url = await mem.sock.profilePictureUrl(jid, 'image');
    return url || '';
  } catch (_) {
    return '';
  }
}

function restoreSavedSessionsOnBoot() {
  const db = loadDB();
  Object.values(db.workspaces || {}).forEach(ws => {
    const folder = path.join(SESSIONS_DIR, String(ws.userId));
    if (ws.whatsapp?.mode === 'qrcode' && fs.existsSync(path.join(folder, 'creds.json'))) {
      console.log(`[EternityArcana Boot] Restaurando sessão WhatsApp de ${ws.userId}...`);
      startQrSession(ws.userId, false).catch(() => {});
    }
  });
}

// Background automation scheduler (runs every 60s for scheduled Pix/Cart recoveries)
function startAutomationScheduler() {
  setInterval(async () => {
    try {
      const db = loadDB();
      let changed = false;
      const now = Date.now();

      for (const ws of Object.values(db.workspaces || {})) {
        if (pruneEphemeralData(ws)) changed = true;
        const wsUser = (db.users || []).find(u => u.id === ws.userId) || null;
        if (computeAccessStatus(ws, wsUser).blocked) continue;
        if (ws.botPaused) continue;
        if (!ws.automations?.salesRecovery?.enabled) continue;
        for (const rec of (ws.recoveries || [])) {
          if (isPhoneIgnored(ws, rec.customerPhone)) continue;
          if (rec.status === 'agendado' && rec.scheduledFor && new Date(rec.scheduledFor).getTime() <= now) {
            const msg = (ws.automations.salesRecovery.messageTemplate || 'Oi {{nome}}, seu pedido de {{produto}} está te esperando! {{link}}')
              .replace(/\{\{nome\}\}/gi, rec.customerName || 'amigo(a)')
              .replace(/\{\{produto\}\}/gi, rec.product || 'seu pedido')
              .replace(/\{\{link\}\}/gi, rec.checkoutUrl || '');

            const sendRes = await sendWhatsAppMessage(ws.userId, rec.customerPhone, msg.trim()).catch(() => ({ sent: false }));
            rec.status = 'enviado';
            rec.sentAt = new Date().toISOString();
            rec.deliveryMode = sendRes.sent ? sendRes.provider : 'fila_simulada';
            ws.stats.recoveriesSent = Number(ws.stats.recoveriesSent || 0) + 1;
            addActivityLog(ws, 'banknote', `Recuperação de Pix/Carrinho enviada: ${rec.customerName}`, `Produto: ${rec.product} (${rec.value || 'valor a confirmar'})`);
            await dispatchN8nEvent(ws, 'sale.recovery_sent', rec);
            changed = true;
          }
        }
      }

      if (changed) saveDB(db);
    } catch (err) {
      console.warn('[Scheduler Notice]:', err.message);
    }
  }, 60000);
}

function parseOwnerStockReply(rawText = '') {
  const txt = String(rawText || '').trim();
  const norm = txt
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim();
  if (!norm) return { decision: 'unknown', price: '' };

  let price = '';
  const decMatch = txt.match(/(?:r\$\s*)?(\d{1,4}[.,]\d{1,2})/i);
  if (decMatch) {
    const num = parseFloat(decMatch[1].replace(',', '.'));
    if (Number.isFinite(num) && num > 0) price = num.toFixed(2).replace('.', ',');
  } else {
    const intMatch = txt.match(/(?:r\$\s*|por\s+|a\s+|sai\s+|valor\s+|custa\s+)(\d{1,4})(?!\d)/i) || txt.match(/(\d{1,4})\s*rea(?:l|is)/i);
    if (intMatch) {
      const num = parseFloat(intMatch[1]);
      if (Number.isFinite(num) && num > 0) price = num.toFixed(2).replace('.', ',');
    }
  }

  const isNegative = /\b(nao|n\s+tem|nao\s+tem|nao\s+temos|sem\s+estoque|acabou|esgotado|esgotou|em\s+falta|indisponivel|negativo|nao\s+trabalha|nao\s+trabalho|nao\s+vendo|infelizmente)\b/.test(norm);
  const isPositive = /\b(sim|tem|temos|tenho|disponivel|chegou|pode\s+vender|pode\s+fechar|pode\s+mandar|ta\s+aqui|tem\s+sim|ok|beleza|blz|fechado)\b/.test(norm);

  if (isNegative) return { decision: 'unavailable', price: '' };
  if (isPositive || (price && norm.length <= 28)) return { decision: 'available', price };
  return { decision: 'unknown', price };
}

function summarizeActiveCatalogBrands(ws, maxBrands = 8) {
  const knownBrands = [
    'Skol', 'Antarctica', 'Brahma', 'Heineken', 'Amstel',
    'Coca-Cola', 'Fanta', 'Ecobier', 'Kaiser', 'Guaraná Antarctica'
  ];
  const activeNames = (ws.products || [])
    .filter(p => p && p.active !== false)
    .map(p => String(p.name || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, ''));

  const found = knownBrands.filter(b => {
    const key = b.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace('antarctica', 'antart').replace('coca-cola', 'coca').replace('guarana antart', 'guarana');
    return activeNames.some(n => n.includes(key) || (key === 'antart' && n.includes('antarct')));
  });
  if (found.length > 0) return found.slice(0, maxBrands).join(', ');

  const sample = (ws.products || [])
    .filter(p => p && p.active !== false)
    .slice(0, 5)
    .map(p => p.name);
  return sample.join(', ');
}

function formatBrPriceStr(raw = '') {
  const cleaned = String(raw || '')
    .replace(/[^\d,.-]/g, '')
    .replace(/\.(?=\d{3}(?:[,.]|$))/g, '')
    .replace(',', '.');
  const num = parseFloat(cleaned);
  return (Number.isFinite(num) && num > 0) ? num.toFixed(2).replace('.', ',') : '';
}

async function resolvePendingStockCheck({
  userId,
  convId,
  decision = 'auto',
  ownerText = '',
  price = '',
  note = '',
  createOrder = false,
  qty = null,
  paymentMethod = 'A combinar',
  fromMeDirect = false
}) {
  const db = loadDB();
  const ws = db.workspaces[userId];
  if (!ws) throw new Error('Conta não encontrada.');

  const conv = (ws.conversations || []).find(c => c.id === convId);
  if (!conv) throw new Error('Conversa não encontrada.');
  if (!conv.crm || typeof conv.crm !== 'object') conv.crm = {};

  const pending = conv.crm.pendingStockCheck;
  if (!pending || !pending.itemName) {
    throw new Error('Nenhuma verificação de estoque pendente para esta conversa.');
  }

  let resolvedDecision = decision;
  const isFaqKind = pending.kind === 'faq' || decision === 'faq_answer';
  const parsed = isFaqKind ? { decision: 'faq_answer', price: '' } : parseOwnerStockReply(ownerText || note);
  if (resolvedDecision === 'auto') {
    if (isFaqKind) {
      resolvedDecision = 'faq_answer';
    } else if (parsed.decision === 'available' || parsed.decision === 'unavailable') {
      resolvedDecision = parsed.decision;
    } else {
      throw new Error('Não consegui entender a resposta. Informe "available" ou "unavailable" (ou responda SIM / NÃO).');
    }
  }
  const isFaqAnswer = resolvedDecision === 'faq_answer';
  const isAvail = !isFaqAnswer && resolvedDecision === 'available';
  const cleanPrice = isAvail ? (formatBrPriceStr(price) || parsed.price || '') : '';
  const noteClean = String(note || '').trim();
  const firstName = String(conv.customerName || '').split(' ')[0];
  const hi = firstName && !firstName.startsWith('+') ? `Oi ${firstName}! ` : 'Oi! ';

  const updatedPending = {
    ...pending,
    status: isFaqAnswer ? 'answered' : (isAvail ? 'owner_confirmed' : 'owner_unavailable'),
    ownerReply: String(ownerText || noteClean || (isAvail ? `Confirmado disponível${cleanPrice ? ` - R$ ${cleanPrice}` : ''}` : 'Indisponível no momento')).trim(),
    ownerPrice: cleanPrice,
    resolvedAt: new Date().toISOString()
  };

  let createdOrder = null;
  let customerReply = '';
  let learnedEntry = null;

  if (isFaqAnswer) {
    const cleanAnswer = String(ownerText || noteClean).trim();
    if (!cleanAnswer) {
      throw new Error('Informe a resposta para enviar ao cliente.');
    }
    conv.leadStatus = 'morno';
    conv.leadSummary = `✅ Respondido e aprendido: ${pending.itemName}`.slice(0, 80);
    customerReply = `${hi}Confirmei aqui: ${cleanAnswer} 😊\nPosso ajudar em mais alguma coisa?`;
    learnedEntry = saveLearnedKnowledge(ws, {
      kind: 'faq',
      q: pending.question || pending.itemName,
      a: cleanAnswer
    });
    // Clear pending object immediately once learned so chat stays lightweight
    delete conv.crm.pendingStockCheck;
  } else if (isAvail) {
    const useQty = Math.max(1, Math.min(999, parseInt(qty || pending.qty || 1, 10) || 1));
    if (createOrder) {
      if (!Array.isArray(ws.orders)) ws.orders = [];
      const unitVal = parseFloat((cleanPrice || '0').replace(',', '.')) || 0;
      const maxNum = ws.orders.reduce((m, o) => Math.max(m, Number(o.orderNumber || 0)), 0);
      const orderNum = maxNum + 1;
      const canonPay = canonicalizePaymentMethod(paymentMethod || 'A combinar');
      createdOrder = {
        id: `ord_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`,
        orderNumber: orderNum,
        customerName: conv.customerName || 'Cliente',
        customerPhone: conv.customerPhone || '',
        items: [{
          productId: '',
          product: pending.itemName,
          qty: useQty,
          unitPrice: unitVal > 0 ? unitVal.toFixed(2).replace('.', ',') : (cleanPrice || '0,00'),
          subtotal: Number((unitVal * useQty).toFixed(2))
        }],
        total: Number((unitVal * useQty).toFixed(2)),
        paymentMethod: canonPay,
        deliveryAddress: '',
        notes: noteClean || 'Confirmado pelo dono (item fora do catálogo)',
        status: 'novo',
        source: 'verificacao_dono',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
      };
      ws.orders.unshift(createdOrder);
      ws.stats.ordersCreated = Number(ws.stats.ordersCreated || 0) + 1;
      syncOrderConvenioDebt(ws, createdOrder);
      updatedPending.status = 'ordered';
      updatedPending.orderNumber = orderNum;
      conv.leadStatus = 'pedido';
      conv.leadSummary = `🛍️ Pedido #${String(orderNum).padStart(3, '0')} (${pending.itemName})`.slice(0, 80);
      customerReply = `${hi}Confirmei aqui e *temos ${pending.itemName} disponível* sim! 😊\nJá abri seu pedido *#${String(orderNum).padStart(3, '0')}* (${useQty}x ${pending.itemName}${cleanPrice ? ` — R$ ${cleanPrice} cada` : ''}).\n\nMe confirma o *endereço* (ou retirada) e se o pagamento será *Pix*, *Dinheiro*, *Cartão* ou *Convênio (marcar na conta)*! 🙌`;
      await dispatchN8nEvent(ws, 'order.created', createdOrder);
    } else {
      conv.leadStatus = 'quente';
      conv.leadSummary = `✅ Dono confirmou: ${pending.itemName}${cleanPrice ? ` (R$ ${cleanPrice})` : ''}`.slice(0, 80);
      customerReply = `${hi}Acabei de confirmar aqui e *temos ${pending.itemName} disponível* sim! 😊${cleanPrice ? `\n• Valor: *R$ ${cleanPrice}*` : ''}${noteClean ? `\n• Obs: ${noteClean}` : ''}\n\nQuer que eu já separe o seu pedido? Me diga a *quantidade*, o *endereço* (ou retirada) e a forma de pagamento: *Pix*, *Dinheiro*, *Cartão* ou *Convênio (marcar na conta)*! 🙌`;
    }
    addActivityLog(
      ws,
      'check-circle-2',
      `✅ Dono confirmou estoque: ${pending.itemName}`,
      `Cliente: ${conv.customerName}${cleanPrice ? ` • Valor R$ ${cleanPrice}` : ''}${createdOrder ? ` • Pedido #${String(createdOrder.orderNumber).padStart(3, '0')}` : ''}`
    );
    learnedEntry = saveLearnedKnowledge(ws, {
      kind: 'stock',
      itemName: pending.itemName,
      q: pending.question || pending.itemName,
      a: cleanPrice ? `Temos disponível por R$ ${cleanPrice}.` : 'Temos disponível (confirmar valor se necessário).',
      available: true,
      price: cleanPrice
    });
  } else {
    const brandHint = summarizeActiveCatalogBrands(ws);
    conv.leadStatus = 'morno';
    conv.leadSummary = `❌ Indisponível: ${pending.itemName}`.slice(0, 80);
    customerReply = `${hi}Verifiquei aqui com o responsável e, no momento, *${pending.itemName}* não está disponível. 😕\n\n${brandHint ? `Se quiser, temos ótimas opções saindo agora: *${brandHint}*. ` : ''}Qual você prefere? 😊`;
    addActivityLog(
      ws,
      'x-circle',
      `❌ Item indisponível confirmado: ${pending.itemName}`,
      `Cliente ${conv.customerName} avisado${brandHint ? ' com sugestões do catálogo' : ''}.`
    );
    learnedEntry = saveLearnedKnowledge(ws, {
      kind: 'stock',
      itemName: pending.itemName,
      q: pending.question || pending.itemName,
      a: `Na última confirmação não estava disponível.${brandHint ? ` Oferecer: ${brandHint}.` : ''}`,
      available: false,
      price: ''
    });
  }

  if (!isFaqAnswer) {
    conv.crm.pendingStockCheck = updatedPending;
  }
  conv.lastMessageAt = new Date().toISOString();
  ws.updatedAt = new Date().toISOString();
  saveDB(db);

  await dispatchN8nEvent(ws, isFaqAnswer ? 'owner_question.resolved' : 'stock_check.resolved', {
    convId: conv.id,
    customerName: conv.customerName,
    customerPhone: conv.customerPhone,
    decision: resolvedDecision,
    pendingStockCheck: updatedPending,
    learnedEntry: learnedEntry?.entry || null,
    createdOrder
  });

  let sendRes = null;
  if (!fromMeDirect && customerReply) {
    try {
      sendRes = await sendWhatsAppMessage(userId, conv.jid || conv.customerPhone, customerReply, { recordInChat: true });
    } catch (sendErr) {
      sendRes = { sent: false, error: sendErr.message };
    }
  }

  const freshDb = loadDB();
  return {
    success: true,
    decision: resolvedDecision,
    pendingStockCheck: updatedPending,
    learnedEntry: learnedEntry?.entry || null,
    learnedIndex: learnedEntry?.index || null,
    customerReply,
    sendRes,
    createdOrder,
    workspace: freshDb.workspaces[userId] || ws
  };
}

async function handleOwnerWhatsAppMessage({ userId, text = '', quotedMsgId = '' }) {
  const raw = String(text || '').trim();
  if (!raw) return { handled: false };
  const norm = normalizeLearnedKey(raw);
  const db = loadDB();
  const ws = db.workspaces[userId];
  if (!ws) return { handled: false };
  if (!ws.business || typeof ws.business !== 'object') ws.business = {};
  if (!Array.isArray(ws.business.learnedFaq)) ws.business.learnedFaq = [];

  // 1. Owner commands directly via WhatsApp (zero panel needed!)
  if (['pausar', 'pausar bot', 'pause'].includes(norm)) {
    ws.botPaused = true;
    saveDB(db);
    return { handled: true, command: 'pause', ackText: '⏸️ Bot *PAUSADO*! As mensagens não serão respondidas automaticamente até você enviar *retomar*.' };
  }
  if (['retomar', 'ativar bot', 'ativar', 'despausar', 'voltar'].includes(norm)) {
    ws.botPaused = false;
    saveDB(db);
    return { handled: true, command: 'resume', ackText: '▶️ Bot *ATIVO* novamente! Já estou atendendo os clientes.' };
  }
  if (['memoria', 'ver memoria', 'aprendidos', 'listar memoria', 'faq'].includes(norm)) {
    const items = ws.business.learnedFaq;
    if (items.length === 0) {
      return { handled: true, command: 'list_memory', ackText: '🧠 Sua memória aprendida ainda está vazia.\nQuando você responder dúvidas que eu te enviar (ou mandar *aprender: pergunta = resposta*), salvo aqui!' };
    }
    const lines = items.slice(-25).map((it, idx) => {
      const realIdx = items.length > 25 ? (items.length - 25 + idx + 1) : (idx + 1);
      if (it.kind === 'stock') {
        return `*#${realIdx}* [Estoque] ${it.itemName || it.q} → ${it.available ? `TEM${it.price ? ` (R$ ${it.price})` : ''}` : 'NÃO TEM'}`;
      }
      return `*#${realIdx}* ${it.q} → ${it.a}`;
    });
    return { handled: true, command: 'list_memory', ackText: `🧠 *Memória aprendida (${items.length}):*\n\n${lines.join('\n')}\n\nPara remover: *esquecer 1*` };
  }
  const forgetMatch = raw.match(/^(?:esquecer|apagar|remover)\s+#?(\d+)$/i);
  if (forgetMatch) {
    const idx = parseInt(forgetMatch[1], 10) - 1;
    if (idx < 0 || idx >= ws.business.learnedFaq.length) {
      return { handled: true, command: 'forget', ackText: `⚠️ Item #${forgetMatch[1]} não encontrado. Envie *memoria* para ver a lista.` };
    }
    const [removed] = ws.business.learnedFaq.splice(idx, 1);
    saveDB(db);
    return { handled: true, command: 'forget', ackText: `🗑️ Esqueci *${removed.itemName || removed.q}*! Da próxima vez te pergunto de novo.` };
  }
  const learnMatch = raw.match(/^(?:aprender|salvar|lembrar)\s*[:=]\s*([\s\S]+)$/i);
  if (learnMatch) {
    const body = learnMatch[1].trim();
    const eqSplit = body.split(/\s*(?:=|->|=>)\s*/);
    const q = eqSplit.length >= 2 ? eqSplit[0].trim() : body;
    const a = eqSplit.length >= 2 ? eqSplit.slice(1).join(' = ').trim() : body;
    const saved = saveLearnedKnowledge(ws, { kind: 'faq', q, a });
    saveDB(db);
    return { handled: true, command: 'learn', ackText: `✅ Salvo na memória *#${saved?.index || 1}*!\n• *Pergunta:* ${q}\n• *Resposta:* ${a}` };
  }

  // 2. Route reply to exact pending conversation: (a) explicit #N prefix, (b) quoted message ID, (c) newest pending
  const pendingConvs = (ws.conversations || [])
    .filter(c => c.crm?.pendingStockCheck?.status === 'awaiting_owner')
    .sort((a, b) => new Date(b.crm.pendingStockCheck.askedAt || 0) - new Date(a.crm.pendingStockCheck.askedAt || 0));

  if (pendingConvs.length === 0) {
    return { handled: false };
  }

  let targetConv = null;
  let answerBody = raw;
  const codeMatch = raw.match(/^#(\d+)\s+([\s\S]+)$/);
  if (codeMatch) {
    const wantCode = Number(codeMatch[1]);
    targetConv = pendingConvs.find(c => Number(c.crm?.pendingStockCheck?.code) === wantCode) || null;
    if (targetConv) answerBody = codeMatch[2].trim();
  }
  if (!targetConv && quotedMsgId) {
    targetConv = pendingConvs.find(c => c.crm?.pendingStockCheck?.ownerAlertWaMsgId === quotedMsgId) || null;
  }
  if (!targetConv) {
    targetConv = pendingConvs[0];
  }

  const pending = targetConv.crm.pendingStockCheck;
  if (pending.kind === 'faq') {
    const resolved = await resolvePendingStockCheck({
      userId,
      convId: targetConv.id,
      decision: 'faq_answer',
      ownerText: answerBody
    });
    return {
      handled: true,
      command: 'faq_answer',
      convId: targetConv.id,
      resolved,
      ackText: `✅ Respondido para *${targetConv.customerName}* e *registrado na memória (#${resolved.learnedIndex || 1})*! Da próxima vez respondo sozinho sem te perguntar.`
    };
  }

  const parsedReply = parseOwnerStockReply(answerBody);
  if (parsedReply.decision === 'available' || parsedReply.decision === 'unavailable') {
    const resolved = await resolvePendingStockCheck({
      userId,
      convId: targetConv.id,
      decision: 'auto',
      ownerText: answerBody,
      price: parsedReply.price || ''
    });
    const ackText = resolved.decision === 'available'
      ? `✅ Avisado *${targetConv.customerName}* que temos *${resolved.pendingStockCheck.itemName}*${resolved.pendingStockCheck.ownerPrice ? ` por *R$ ${resolved.pendingStockCheck.ownerPrice}*` : ''} e *registrado na memória (#${resolved.learnedIndex || 1})*!`
      : `❌ Avisado *${targetConv.customerName}* que *${resolved.pendingStockCheck.itemName}* está indisponível e *registrado na memória (#${resolved.learnedIndex || 1})*! *(Se voltar depois, use *esquecer ${resolved.learnedIndex || 1}*)*`;
    return { handled: true, command: 'stock_answer', convId: targetConv.id, resolved, ackText };
  }

  return { handled: false };
}

module.exports = {
  normalizePhone,
  buildBrazilPhoneCandidates,
  isPhoneIgnored,
  rememberSentWaId,
  wasRecentlySentByBot,
  registerLidMapping,
  resolveLidToPn,
  getSessionState,
  startQrSession,
  disconnectQrSession,
  sendWhatsAppMessage,
  sendWhatsAppProductCard,
  sendMetaCloudMessage,
  sendAiReplyWithProductMedia,
  processIncomingMessage,
  resolvePendingStockCheck,
  handleOwnerWhatsAppMessage,
  saveLearnedKnowledge,
  parseOwnerStockReply,
  markChatReadOnWhatsApp,
  verifyAndResolvePhoneForUser,
  fetchContactAvatar,
  findOrCreateConversation,
  upsertContactInWorkspace,
  restoreSavedSessionsOnBoot,
  startAutomationScheduler
};
