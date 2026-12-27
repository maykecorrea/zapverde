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
const {
  splitGluedTokens,
  weightedEditDistance,
  damerauLevenshtein: tmDamerauLevenshtein,
  brPhoneticKey,
  SHORT_SAFE_ALIASES,
  fuzzyTokenMatch,
  phonesMatchBR,
  hasEmojiForbidden
} = require('./textMatcher');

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

function readPositiveIntEnv(name, fallback, min = 1, max = 100) {
  const raw = process.env[name];
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const parsed = parseInt(String(raw).trim(), 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, parsed));
}

function getClaraContextLimits() {
  return {
    convLimit: readPositiveIntEnv('CLARA_CONV_LIMIT', 25, 1, 100),
    orderLimit: readPositiveIntEnv('CLARA_ORDER_LIMIT', 20, 1, 100),
    faqLimit: readPositiveIntEnv('CLARA_FAQ_LIMIT', 40, 1, 200),
    productSample: readPositiveIntEnv('CLARA_PRODUCT_SAMPLE', 25, 1, 100),
    historyLimit: readPositiveIntEnv('CLARA_HISTORY_LIMIT', 16, 2, 60),
    botHistoryLimit: readPositiveIntEnv('CLARA_BOT_HISTORY_LIMIT', 10, 2, 40)
  };
}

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

function getCanonicalBrPhoneKey(raw = '') {
  const digits = normalizePhone(raw);
  if (!digits) return '';
  if (digits.startsWith('55') && digits.length === 13 && digits[4] === '9') {
    return digits.slice(0, 4) + digits.slice(5);
  }
  return digits;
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

const TARGET_FILLER_STOPWORDS = new Set([
  'o', 'a', 'os', 'as', 'um', 'uma', 'uns', 'umas',
  'de', 'da', 'do', 'das', 'dos', 'pro', 'pra', 'para', 'por', 'com', 'sem', 'sobre',
  'no', 'na', 'nos', 'nas', 'ao', 'aos', 'em', 'pelo', 'pela', 'que', 'qual', 'quem',
  'cara', 'mano', 'cliente', 'contato', 'pessoa', 'moca', 'moco', 'rapaz', 'homem', 'mulher',
  'senhor', 'senhora', 'sr', 'sra', 'dona', 'seu', 'alguem', 'fulano', 'ciclano',
  'pediu', 'quer', 'queria', 'mandou', 'falou', 'perguntou', 'comprou', 'precisa',
  'aguarda', 'aguardando', 'espera', 'esperando', 'chamou', 'chama', 'disse',
  'msg', 'mensagem', 'zap', 'whatsapp', 'wpp', 'resposta', 'responder', 'responde',
  'manda', 'mandar', 'envia', 'enviar', 'avisa', 'avisar', 'fala', 'falar', 'numero', 'tel',
  'esse', 'essa', 'este', 'esta', 'aquele', 'aquela', 'aquilo', 'isso', 'isto',
  'ele', 'ela', 'eles', 'elas', 'tudo', 'coisa', 'negocio', 'la', 'aqui', 'ai'
]);

const PRODUCT_NOISE_WORDS = new Set([
  'o', 'a', 'os', 'as', 'um', 'uma', 'de', 'da', 'do', 'das', 'dos',
  'pro', 'pra', 'para', 'por', 'no', 'na', 'preco', 'valor', 'custo',
  'troca', 'trocar', 'muda', 'mudar', 'altera', 'alterar', 'atualiza', 'atualizar',
  'coloca', 'bota', 'poe', 'card', 'foto', 'imagem', 'produto', 'item', 'unidade', 'un'
]);

const TOPIC_SYNONYM_GROUPS = {
  agua: ['agua', 'aquavita', 'acqua', 'acua', 'aquatuba', 'acuatuba', 'vanagua', 'ibira', 'levity', 'galao', 'mineral', 'crystal', 'bonafont', 'levissima'],
  cerveja: ['cerveja', 'heineken', 'skol', 'brahma', 'amstel', 'kaiser', 'antarctica', 'ecobier', 'bavaria', 'budweiser', 'corona', 'spaten', 'sub', 'stella', 'bohemia', 'itaipava', 'lata', 'long'],
  refrigerante: ['refrigerante', 'refri', 'coca', 'guarana', 'fanta', 'pepsi', 'sprite', 'soda', 'kuat'],
  gas: ['gas', 'botijao', 'p13', 'p20', 'p45', 'liquigas', 'ultragaz', 'copagas', 'consigaz']
};

const MATCH_TYPE_BY_TIER = {
  0: 'exact',
  1: 'word',
  2: 'prefix',
  3: 'fuzzy',
  4: 'topic'
};

function phoneticKey(raw = '') {
  return brPhoneticKey(raw);
}

function damerauLevenshtein(a = '', b = '') {
  return tmDamerauLevenshtein(String(a || ''), String(b || ''), 3);
}

function isTokenFuzzyMatch(rawA = '', rawB = '', opts = {}) {
  const a = normalizeSearchText(rawA).replace(/\s+/g, '');
  const b = normalizeSearchText(rawB).replace(/\s+/g, '');
  if (!a || !b) return false;
  if (a === b) return true;
  // Never fuzzy-match numbers/sizes (prevents 269 vs 260, 10 vs 20, 001 vs 002)
  if (/\d/.test(a) || /\d/.test(b)) return false;
  if (a.length < 4 || b.length < 4) return false;
  // Allow 1st-char deletion/substitution when dist === 1 (e.g. hiovanna/iovanna/afael)
  // while avoiding wild 1st-char drift when edit distance > 1
  if (a[0] !== b[0] && tmDamerauLevenshtein(a, b, 1) > 1) return false;
  return fuzzyTokenMatch(a, b, {
    allowFirstCharMismatch: true,
    allowLen3Alias: false,
    protectExact: opts.protectExact !== undefined ? opts.protectExact : true
  });
}

function cleanEntityQuery(raw = '') {
  const norm = normalizeSearchText(raw);
  if (!norm) return { qNorm: '', qToks: [] };
  const allToks = canonicalizeQueryTokens(raw).filter(t => t.length >= 2);
  const stripped = allToks.filter(t => !TARGET_FILLER_STOPWORDS.has(t));
  const qToks = stripped.length > 0 ? stripped : allToks;
  const qNorm = stripped.length > 0 ? stripped.join(' ') : norm;
  return { qNorm, qToks };
}

function scoreNameMatch(nameRaw = '', qNorm = '', qToks = []) {
  if (!qNorm || qNorm.length < 2) return { tier: -1, matchType: '' };
  const nameNorm = normalizeSearchText(nameRaw);
  if (!nameNorm) return { tier: -1, matchType: '' };
  if (nameNorm === qNorm) return { tier: 0, matchType: 'exact' };

  const words = nameNorm.split(/\s+/).filter(Boolean);
  const tokens = qToks.length > 0 ? qToks : qNorm.split(/\s+/).filter(t => t.length >= 2);
  const cleanedTokens = tokens.filter(t => !TARGET_FILLER_STOPWORDS.has(t));
  const effTokens = cleanedTokens.length > 0 ? cleanedTokens : tokens;
  if (effTokens.length === 0) return { tier: -1, matchType: '' };

  if (new RegExp(`(?:^|\\s)${escapeRegex(qNorm)}(?:\\s|$)`).test(nameNorm)) {
    return { tier: 1, matchType: 'word' };
  }

  let worstTier = 1;
  let usedPhonetic = false;
  for (const t of effTokens) {
    let bestTokTier = -1;
    let tokPhonetic = false;
    for (const w of words) {
      if (w === t) {
        bestTokTier = 1;
        tokPhonetic = false;
        break;
      }
      if (t.length >= 4 && w.length >= 4 && phoneticKey(w) === phoneticKey(t)) {
        if (bestTokTier === -1 || bestTokTier > 1) {
          bestTokTier = 1;
          tokPhonetic = true;
        }
        continue;
      }
      if (t.length >= 3 && w.startsWith(t)) {
        if (bestTokTier === -1 || bestTokTier > 2) bestTokTier = 2;
        continue;
      }
      if (isTokenFuzzyMatch(t, w, { protectExact: false })) {
        if (bestTokTier === -1 || bestTokTier > 3) bestTokTier = 3;
      }
    }
    if (bestTokTier === -1) return { tier: -1, matchType: '' };
    if (bestTokTier > worstTier) worstTier = bestTokTier;
    if (tokPhonetic) usedPhonetic = true;
  }

  if (worstTier === 1 && usedPhonetic) return { tier: 1, matchType: 'phonetic' };
  return { tier: worstTier, matchType: MATCH_TYPE_BY_TIER[worstTier] || 'fuzzy' };
}

function nameMatchesQuery(nameRaw = '', qNorm = '', qToks = []) {
  return scoreNameMatch(nameRaw, qNorm, qToks).tier >= 0;
}

function extractTopicTokens(raw = '') {
  const toks = canonicalizeQueryTokens(raw);
  const out = [];
  for (const t of toks) {
    if (!t || TARGET_FILLER_STOPWORDS.has(t)) continue;
    if (t.length >= 3 || /^\d+(?:l|ml|lt|kg)?$/.test(t)) out.push(t);
  }
  return Array.from(new Set(out));
}

function getTopicExpandedTerms(tok = '') {
  const group = TOPIC_SYNONYM_GROUPS[tok];
  return group ? group : [tok];
}

function findTopicMatchInConv(conv, ordersForConv = [], topicTokens = []) {
  if (!conv || !Array.isArray(topicTokens) || topicTokens.length === 0) return null;
  const snippets = [];
  const pending = isFreshAwaitingOwnerCheck(conv.crm?.pendingStockCheck) ? conv.crm.pendingStockCheck : null;
  if (pending) {
    snippets.push(`Pendência: ${pending.itemName || pending.question || ''}`.trim());
  }
  const recentMsgs = (conv.messages || []).slice(-10);
  for (let i = recentMsgs.length - 1; i >= 0; i--) {
    const txt = String(recentMsgs[i]?.text || '').trim();
    if (txt) snippets.push(txt);
  }
  for (const ord of (ordersForConv || []).slice(0, 3)) {
    const itemsTxt = (ord.items || []).map(it => it?.product || '').filter(Boolean).join(', ');
    if (itemsTxt) snippets.push(`Pedido #${String(ord.orderNumber || 1).padStart(3, '0')}: ${itemsTxt}`);
  }
  if (snippets.length === 0) return null;

  const matchedSnippets = [];
  const allToksNorm = snippets.map(s => ({ raw: s, toks: canonicalizeQueryTokens(s) }));
  const allMatched = topicTokens.every(qt => {
    const expanded = getTopicExpandedTerms(qt);
    return allToksNorm.some(entry => {
      const hit = entry.toks.some(mt => expanded.some(et => (
        mt === et || (et.length >= 4 && mt.length >= 4 && phoneticKey(mt) === phoneticKey(et)) || isTokenFuzzyMatch(et, mt)
      )));
      if (hit && matchedSnippets.length < 2) matchedSnippets.push(entry.raw.slice(0, 90));
      return hit;
    });
  });
  if (!allMatched) return null;
  return matchedSnippets[0] || '';
}

function extractVagueTargetTopicFromOwnerMessage(ownerMessage = '') {
  const n = normalizeSearchText(ownerMessage);
  if (!n) return '';
  const m = n.match(/\b(?:(?:(?:o|a|pro|pra|para\s+o|para\s+a|ao)\s+)?(?:cara|mano|cliente|pessoa|moca|moco|rapaz|homem|mulher|senhor|senhora|quem)\s+(?:(?:da|do|de|das|dos)\s+([a-z0-9\s]{3,32})|(?:que\s+(?:pediu|quer|queria|mandou|falou|perguntou|comprou|chamou|(?:ta|esta)\s+(?:pedindo|esperando|aguardando)|espera|esperando|aguarda|aguardando|perguntou\s+sobre))\s+([a-z0-9\s]{3,32}))|(?:pro|pra|para\s+o|para\s+a|ao)\s+(?:da|do|das|dos)\s+([a-z0-9\s]{3,32}))/);
  if (!m) return '';
  const tail = String(m[1] || m[2] || m[3] || '')
    .replace(/\b(?:avisando|dizendo|falando|que|sobre|q|pra|pro|para|se|ja|chegou|tem|nao|n|ta|esta|ainda|qndo|quando)\b.*$/i, '')
    .trim();
  const toks = extractTopicTokens(tail);
  return toks.join(' ');
}

function isTargetMentionedInOwnerMessage(ownerMessage = '', ws = null, { targetConvId = '', targetQuery = '', topicPhrase = '' } = {}) {
  const ownerNorm = normalizeSearchText(ownerMessage);
  if (!ownerNorm) return false;
  const ownerWords = ownerNorm.split(/\s+/).filter(Boolean);
  const ownerDigits = String(ownerMessage || '').replace(/\D/g, '');
  const topicWordSet = new Set(extractTopicTokens(topicPhrase || ''));
  const namesToCheck = [];
  const phonesToCheck = [];
  if (targetConvId && Array.isArray(ws?.conversations)) {
    const conv = ws.conversations.find(c => c && c.id === targetConvId);
    if (conv) {
      if (conv.customerName) namesToCheck.push(conv.customerName);
      if (conv.customerPhone) phonesToCheck.push(conv.customerPhone);
    }
  } else if (targetQuery) {
    namesToCheck.push(targetQuery);
    const qDigits = String(targetQuery).replace(/\D/g, '');
    if (qDigits.length >= 4) phonesToCheck.push(qDigits);
  }
  if (ownerDigits.length >= 4 && phonesToCheck.some(ph => phoneMatchesQueryDigits(ph, ownerDigits))) {
    return true;
  }
  for (const rawName of namesToCheck) {
    const words = normalizeSearchText(rawName)
      .split(/\s+/)
      .filter(w => w.length >= 3 && !TARGET_FILLER_STOPWORDS.has(w) && !topicWordSet.has(w));
    if (words.some(w => ownerWords.some(ow => ow === w || (w.length >= 4 && ow.length >= 4 && phoneticKey(ow) === phoneticKey(w)) || isTokenFuzzyMatch(ow, w, { protectExact: false })))) {
      return true;
    }
  }
  return false;
}

function findTopicConversationCandidates(ws, topicPhrase = '') {
  const convs = Array.isArray(ws?.conversations) ? ws.conversations : [];
  const orders = Array.isArray(ws?.orders) ? ws.orders : [];
  const topicTokens = extractTopicTokens(topicPhrase);
  if (topicTokens.length === 0) return { candidates: [], totalCount: 0 };
  const allMatches = [];
  const seenKeys = new Set();
  for (const c of convs) {
    if (!c) continue;
    const ordersForConv = orders.filter(o => o && c.customerPhone && o.customerPhone && phonesMatchBR(o.customerPhone, c.customerPhone));
    const snippet = findTopicMatchInConv(c, ordersForConv, topicTokens);
    if (snippet === null) continue;
    const cand = formatConvCandidate(c, 'conversation_topic', { matchType: 'topic', topicSnippet: snippet });
    const brKey = getCanonicalBrPhoneKey(cand.phone || cand.jid || '');
    const key = cand.convId || brKey || normalizeSearchText(cand.name);
    if (!key || seenKeys.has(key) || (brKey && brKey.length >= 10 && seenKeys.has(brKey))) continue;
    if (brKey && brKey.length >= 10) seenKeys.add(brKey);
    seenKeys.add(key);
    allMatches.push(cand);
  }
  return { candidates: allMatches.slice(0, 8), totalCount: allMatches.length };
}

function isCancelDraftCue(text = '') {
  const n = normalizeSearchText(text);
  if (!n) return false;
  if (/\b(?:pedido|peddo|pdd)\b|\b#\s*\d/.test(n) || /\b\d{1,5}\b/.test(n)) return false;
  return /^(?:pode\s+)?(?:(?:cancel[ae]r?|cancl[ae]?r?)(?:\s+(?:isso|aquilo|tudo|esse|essa|o\s+envio|a\s+mensage[nm]?|a\s+msg|por\s+agora))?|(?:esquece|esqce)(?:\s+(?:isso|aquilo))?|deixa\s+(?:quieto|pra\s+la|para\s+la|assim)|deixa|aborta|abortar|mudei\s+de\s+ideia|(?:nao|n|nn|num)\s+(?:manda|envia|faz|precisa)(?:\s+mais)?|para\s+com\s+isso)\b/.test(n);
}

function isVaguePauseAllCommand(text = '') {
  const n = normalizeSearchText(text);
  if (!n) return false;
  if (/\b(bot|ia|robo|automatico|automatica|conversa|chat)\b/.test(n)) return false;
  return /\b(pausa+|pausar|para|parar|desliga|desligar|trava|travar)\s+(tudo|td|tdo|geral|todo\s+o\s+sistema|todas?\s+as?\s+coisas)\b/.test(n);
}

function extractOwnerProductTokens(raw = '', extraVocab = null) {
  const withoutMoney = String(raw || '')
    .replace(/\br\$\s*\d+(?:[.,]\d{1,2})?/gi, ' ')
    .replace(/\b(?:pra|pro|para|por)\s+\d+[.,]\d{1,2}\b/gi, ' ');
  const splitInput = splitGluedTokens(withoutMoney, extraVocab);
  const toks = canonicalizeQueryTokens(splitInput || withoutMoney);
  const filtered = toks.filter(t => t && !PRODUCT_NOISE_WORDS.has(t));
  return filtered.length > 0 ? filtered : toks.filter(Boolean);
}

function parseNumericSizeFromToken(tok = '') {
  const m = String(tok || '').match(/^(\d+(?:\.\d+)?)(ml|l|lt|litro|litros|kg|g)?$/i);
  if (!m) return null;
  return { num: m[1], unit: (m[2] || '').toLowerCase() };
}

function normalizeUnit(u = '') {
  if (!u) return '';
  if (u === 'lt' || u === 'litro' || u === 'litros' || u === 'l') return 'l';
  return u;
}

function productTokenMatches(qTok, prodTokSet, prodTokList, prodName, allSizeTokens) {
  if (qTok === '0' || qTok === '00' || qTok === 'zero') {
    if (/(?:^|\s)(?:0|00|zero)(?:\s|$)/i.test(normalizeSearchText(prodName)) || prodTokSet.has('zero') || prodTokSet.has('0') || prodTokSet.has('00')) {
      return true;
    }
    return false;
  }
  const qSize = parseNumericSizeFromToken(qTok);
  if (qSize) {
    const qUnit = normalizeUnit(qSize.unit);
    for (const pt of allSizeTokens) {
      const pSize = parseNumericSizeFromToken(pt);
      if (pSize && pSize.num === qSize.num) {
        const pUnit = normalizeUnit(pSize.unit);
        if (!qUnit || !pUnit || qUnit === pUnit) return true;
      }
    }
    if (prodTokSet.has(qTok)) return true;
    // Allow p13 / 13 for gas cylinders
    if (!qUnit && prodTokList.some(pt => pt === `p${qSize.num}`)) return true;
    return false;
  }
  if (prodTokSet.has(qTok)) return true;
  if (qTok.length >= 4 && prodTokList.some(pt => pt.length >= 4 && phoneticKey(pt) === phoneticKey(qTok))) return true;
  if (qTok.length >= 3 && prodTokList.some(pt => !/\d/.test(pt) && pt.startsWith(qTok))) return true;
  return false;
}

function expandTypoTokensAgainstPool(qToks = [], poolVocab = []) {
  const vocabSet = new Set(poolVocab);
  return qToks.map(t => {
    if (/\d/.test(t) || vocabSet.has(t)) return t;
    const aliasTarget = SHORT_SAFE_ALIASES[t];
    if (aliasTarget && vocabSet.has(aliasTarget)) return aliasTarget;
    if (t.length < 4) return t;
    const tPhon = phoneticKey(t);
    const scored = [];
    for (const v of poolVocab) {
      if (!v || /\d/.test(v) || v.length < 4) continue;
      const samePhon = phoneticKey(v) === tPhon;
      const fuzzy = isTokenFuzzyMatch(t, v, { protectExact: true });
      if (!samePhon && !fuzzy) continue;
      const rawW = weightedEditDistance(t, v, 3.0);
      const w = Number.isFinite(rawW) ? rawW : 99;
      const d = tmDamerauLevenshtein(t, v, 3);
      scored.push({ v, samePhon, w, d });
    }
    if (scored.length === 0) return t;
    scored.sort((a, b) => {
      if (Math.abs(a.w - b.w) > 1e-9) return a.w - b.w;
      if (a.samePhon !== b.samePhon) return a.samePhon ? -1 : 1;
      if (a.d !== b.d) return a.d - b.d;
      return Math.abs(a.v.length - t.length) - Math.abs(b.v.length - t.length);
    });
    // Keep raw token on ambiguous phonetic ties so productTokenMatches returns all matching candidates
    if (scored.length > 1 && scored[0].samePhon && scored[1].samePhon && scored[1].w - scored[0].w < 0.15) {
      return t;
    }
    return scored[0].v;
  });
}

function ownerExplicitlyExcludesZero(text = '') {
  const n = normalizeSearchText(text);
  if (/\b(zero|00|sem alcool|sem acucar)\b/.test(n) || /(?:^|\s)0(?:\s|$)/.test(n)) return false;
  return /\b(normal|tradicional|com alcool|com acucar|original|regular)\b/.test(n);
}

function ownerExplicitlyWantsZero(text = '') {
  const n = normalizeSearchText(text);
  return /\b(zero|00|sem alcool|sem acucar)\b/.test(n) || /(?:^|\s)0(?:\s|$)/.test(n);
}

function isTargetIdGrounded(candidates, { explicitConvId = '', explicitQuery = '', ownerMessage = '', inheritsPendingTarget = false } = {}) {
  if (!explicitConvId) return false;
  const chosen = (candidates || []).find(c => c.convId === explicitConvId);
  if (!chosen) return false;
  if (candidates.length === 1 && chosen.matchType !== 'topic' && chosen.matchType !== 'fuzzy' && chosen.matchType !== 'phonetic') return true;
  if (inheritsPendingTarget) return true;
  const rawQ = String(explicitQuery || '').trim();
  if (!rawQ) return true;
  const qNorm = normalizeSearchText(rawQ);
  if (qNorm && normalizeSearchText(chosen.name || '') === qNorm) return true;
  const qDigits = rawQ.replace(/\D/g, '');
  if (qDigits.length >= 10 && phonesMatchBR(chosen.phone || chosen.jid || '', qDigits)) return true;

  // Check if ownerMessage contains a unique distinguishing word or phone suffix for chosen
  const others = candidates.filter(c => c.convId !== explicitConvId);
  const ownerNorm = normalizeSearchText(ownerMessage);
  const ownerDigits = String(ownerMessage || '').replace(/\D/g, '');
  if (ownerDigits.length >= 4 && phoneMatchesQueryDigits(chosen.phone || '', ownerDigits)) {
    if (!others.some(o => phoneMatchesQueryDigits(o.phone || '', ownerDigits))) return true;
  }
  const ownerWords = new Set(ownerNorm.split(/\s+/).filter(Boolean));
  const chosenWords = normalizeSearchText(chosen.name || '').split(/\s+/).filter(w => w.length >= 3 && !TARGET_FILLER_STOPWORDS.has(w));
  return chosenWords.some(cw => ownerWords.has(cw) && !others.some(o => {
    const oWords = normalizeSearchText(o.name || '').split(/\s+/).filter(Boolean);
    return oWords.some(ow => ow === cw || (ow.length >= 4 && cw.length >= 4 && phoneticKey(ow) === phoneticKey(cw)));
  }));
}

function isProductIdGrounded(candidates, { explicitProductId = '', explicitQuery = '', ownerMessage = '' } = {}) {
  if (!explicitProductId) return false;
  const chosen = (candidates || []).find(p => p.id === explicitProductId);
  if (!chosen) return false;
  if (candidates.length === 1) return true;
  const rawQ = String(explicitQuery || '').trim();
  if (!rawQ) return true;
  if (normalizeSearchText(chosen.name || '') === normalizeSearchText(rawQ)) return true;

  const others = candidates.filter(p => p.id !== explicitProductId);
  const msgNorm = normalizeSearchText(ownerMessage || '');
  const msgToks = new Set(extractOwnerProductTokens(ownerMessage || ''));
  const chosenIsZero = /\b(?:0|00|zero|sem\s+alcool|sem\s+acucar)\b/i.test(normalizeSearchText(chosen.name || ''));

  if (ownerExplicitlyExcludesZero(msgNorm) && !chosenIsZero && others.every(o => /\b(?:0|00|zero|sem\s+alcool|sem\s+acucar)\b/i.test(normalizeSearchText(o.name || '')))) {
    return true;
  }
  if (ownerExplicitlyWantsZero(msgNorm) && chosenIsZero && others.every(o => !/\b(?:0|00|zero|sem\s+alcool|sem\s+acucar)\b/i.test(normalizeSearchText(o.name || '')))) {
    return true;
  }

  const chosenToks = canonicalizeQueryTokens(chosen.name || '');
  const otherTokSets = others.map(o => new Set(canonicalizeQueryTokens(o.name || '')));
  return chosenToks.some(ct => {
    if (msgToks.has(ct) && !otherTokSets.some(s => s.has(ct))) return true;
    const sz = parseNumericSizeFromToken(ct);
    if (sz && msgToks.has(sz.num)) {
      const shared = others.some(o => canonicalizeQueryTokens(o.name || '').some(ot => {
        const osz = parseNumericSizeFromToken(ot);
        return osz && osz.num === sz.num;
      }));
      if (!shared) return true;
    }
    return false;
  });
}

function isEntityIdGrounded(candidates, { idKey = 'id', explicitId = '', explicitQuery = '', ownerMessage = '', getName = (x) => x?.name || '', getPhones = () => [] } = {}) {
  if (!explicitId) return false;
  const chosen = (candidates || []).find(x => x && x[idKey] === explicitId);
  if (!chosen) return false;
  if (candidates.length === 1) return true;
  const rawQ = String(explicitQuery || '').trim();
  if (!rawQ) return true;
  const qNorm = normalizeSearchText(rawQ);
  if (qNorm && normalizeSearchText(getName(chosen)) === qNorm) return true;
  const others = candidates.filter(x => x && x[idKey] !== explicitId);
  const ownerDigits = String(ownerMessage || '').replace(/\D/g, '');
  if (ownerDigits.length >= 4 && getPhones(chosen).some(p => phoneMatchesQueryDigits(p, ownerDigits))) {
    if (!others.some(o => getPhones(o).some(p => phoneMatchesQueryDigits(p, ownerDigits)))) return true;
  }
  const ownerWords = new Set(normalizeSearchText(ownerMessage || '').split(/\s+/).filter(Boolean));
  const chosenWords = normalizeSearchText(getName(chosen)).split(/\s+/).filter(w => w.length >= 3 && !TARGET_FILLER_STOPWORDS.has(w));
  return chosenWords.some(cw => ownerWords.has(cw) && !others.some(o => normalizeSearchText(getName(o)).split(/\s+/).includes(cw)));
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

const CLARA_NEGATION_RE = /\b(nao|n|nn|num|naum|nunca|negativo|jamas|jamais)\b/;

function isAffirmativeConfirmation(text = '') {
  const n = normalizeSearchText(text);
  if (!n) return false;
  if (CLARA_NEGATION_RE.test(n) || /\b(espera|calma|cancela|para|troca|muda|outro|outra|errado|errada|mas)\b/.test(n)) {
    return false;
  }
  return /^(sim+|s|ss|sm|pode|pode enviar|pode mandar|pd|envia|envia sim|enviar|manda|manda sim|mande|mnda|confirmo|confirma|confirmado|confimo|ok+|isso|isso mesmo|perfeito|bora+|vai|claro|positivo)\b/.test(n);
}

function normalizeOrderStatus(raw = '') {
  const n = normalizeSearchText(raw).replace(/\s+/g, '_');
  if (VALID_ORDER_STATUSES.includes(n)) return n;
  if (/\b(novo|recebid|abert|pendent)/.test(n)) return 'novo';
  if (/\b(prepar|prepr|produ[cç]|fazendo|separa)/.test(n)) return 'preparando';
  if (/\b(saiu|entr[e]?ga|motoboy|rota|enviad|caminho)/.test(n)) return 'saiu_entrega';
  if (/\b(conclu|entregu|finaliz|fializ|pront)/.test(n)) return 'concluido';
  if (/\b(cancel|cancl)/.test(n)) return 'cancelado';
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

function buildOrderStatusWhatsAppMessage(ws, ord, opts = {}) {
  const noEmoji = opts && typeof opts.noEmoji === 'boolean'
    ? opts.noEmoji
    : hasEmojiForbidden(ws?.business?.dontRules);
  const e = (icon) => (noEmoji ? '' : `${icon} `);
  const numStr = `#${String(ord.orderNumber || 1).padStart(3, '0')}`;
  const bizName = ws.business?.name || 'nosso atendimento';
  const itemsText = (ord.items || []).map(it => `• ${it.qty || 1}x *${it.product}* — R$ ${it.unitPrice || '0,00'}`).join('\n');
  const totalStr = formatBrMoneyShort(ord.total);

  const statusHeadlines = {
    novo: `Oi *${ord.customerName}*! ${e('✅')}Recebemos o seu pedido *${numStr}* na *${bizName}*!`,
    preparando: `Oi *${ord.customerName}*! ${e('🍳')}Seu pedido *${numStr}* já está sendo *preparado* aqui na *${bizName}*!`,
    saiu_entrega: `Oi *${ord.customerName}*! ${e('🛵')}Boa notícia: seu pedido *${numStr}* acabou de *sair para entrega*!`,
    concluido: `Oi *${ord.customerName}*! ${e('💚')}Seu pedido *${numStr}* foi *concluído*! Muito obrigado pela preferência na *${bizName}*!`,
    cancelado: `Oi *${ord.customerName}*! Informamos que o pedido *${numStr}* na *${bizName}* foi cancelado. Se precisar de algo, estamos à disposição!`
  };

  const lines = [statusHeadlines[ord.status] || statusHeadlines.novo];
  if (itemsText) lines.push('', itemsText);
  lines.push('', `${e('💰')}*Total:* R$ ${totalStr} (${ord.paymentMethod || 'A combinar'})`);
  if (isConvenioPayment(ord.paymentMethod)) {
    const holder = ord.convenioClientName || extractConvenioAccountName(ord.notes || '') || ord.customerName;
    lines.push(`${e('📒')}*Convênio (Marcar):* registrado no débito da conta de *${holder}*.`);
  }
  if (ord.deliveryAddress) lines.push(`${e('📍')}*Entrega:* ${ord.deliveryAddress}`);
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

function formatConvCandidate(conv, source = 'conversation', extra = {}) {
  return {
    source,
    convId: conv.id,
    jid: conv.jid || '',
    phone: conv.customerPhone || '',
    name: conv.customerName || `+${conv.customerPhone}`,
    aiPaused: Boolean(conv.aiPaused),
    pendingStockCheck: isFreshAwaitingOwnerCheck(conv.crm?.pendingStockCheck) ? conv.crm.pendingStockCheck : null,
    lastMessages: (conv.messages || []).slice(-4).map(m => `${m.sender === 'customer' ? 'Cliente' : 'Loja'}: ${String(m.text || '').slice(0, 140)}`),
    ...(extra.matchType ? { matchType: extra.matchType } : {}),
    ...(extra.topicSnippet ? { topicSnippet: extra.topicSnippet } : {})
  };
}

function getConvNameScore(conv, rawQ = '') {
  const digits = String(rawQ || '').replace(/\D/g, '');
  if (digits.length >= 4 && phoneMatchesQueryDigits(conv?.customerPhone || conv?.jid || '', digits)) {
    return { tier: digits.length >= 10 ? 0 : 1, matchType: 'phone' };
  }
  const { qNorm, qToks } = cleanEntityQuery(rawQ);
  return scoreNameMatch(conv?.customerName || '', qNorm, qToks);
}

function doesTargetQueryMatchConv(conv, targetQuery = '') {
  const rawQ = String(targetQuery || '').trim();
  if (!rawQ) return true;
  if (!conv) return false;
  return getConvNameScore(conv, rawQ).tier >= 0;
}

function findTargetCandidates(ws, { targetConvId = '', targetQuery = '', useActiveChat = false, activeChatId = '' } = {}) {
  const convs = Array.isArray(ws?.conversations) ? ws.conversations : [];
  const clients = Array.isArray(ws?.clients) ? ws.clients : [];
  const contacts = Array.isArray(ws?.waContacts) ? ws.waContacts : [];
  const orders = Array.isArray(ws?.orders) ? ws.orders : [];
  const rawQ = String(targetQuery || '').trim();

  const isExactConvMatch = (conv) => {
    if (!rawQ) return true;
    const digits = rawQ.replace(/\D/g, '');
    if (digits.length >= 10 && phonesMatchBR(conv.customerPhone || conv.jid || '', digits)) return true;
    const { qNorm } = cleanEntityQuery(rawQ);
    return Boolean(qNorm && normalizeSearchText(conv.customerName || '') === qNorm);
  };

  let pinnedConv = null;
  let pinnedSource = 'conversation';

  // 1. Exact convId match — ONLY when targetQuery is empty OR actually matches this conversation!
  if (targetConvId) {
    const exact = convs.find(c => c.id === targetConvId);
    if (exact && (!rawQ || doesTargetQueryMatchConv(exact, rawQ))) {
      if (isExactConvMatch(exact)) return [formatConvCandidate(exact, 'conversation', { matchType: 'exact' })];
      pinnedConv = exact;
      pinnedSource = 'conversation';
    }
  }

  // 2. Active open chat pronoun reference — do NOT override a non-empty mismatched targetQuery
  if (!pinnedConv && useActiveChat && activeChatId) {
    const active = convs.find(c => c.id === activeChatId);
    if (active && (!rawQ || doesTargetQueryMatchConv(active, rawQ))) {
      if (isExactConvMatch(active)) return [formatConvCandidate(active, 'active_conversation', { matchType: 'exact' })];
      pinnedConv = active;
      pinnedSource = 'active_conversation';
    }
  }

  if (!rawQ) return [];

  const digits = rawQ.replace(/\D/g, '');
  const { qNorm, qToks } = cleanEntityQuery(rawQ);
  const scored = [];
  const addScored = (entry, tier) => {
    scored.push({ entry, tier });
  };

  // Match conversations first (highest signal!)
  for (const c of convs) {
    const phoneHit = digits.length >= 4 && phoneMatchesQueryDigits(c.customerPhone || c.jid || '', digits);
    const nameScore = scoreNameMatch(c.customerName || '', qNorm, qToks);
    if (phoneHit || nameScore.tier >= 0) {
      const tier = phoneHit ? (digits.length >= 10 ? 0 : 1) : nameScore.tier;
      const matchType = phoneHit ? 'phone' : nameScore.matchType;
      const src = (pinnedConv && c.id === pinnedConv.id) ? pinnedSource : 'conversation';
      addScored(formatConvCandidate(c, src, { matchType }), tier);
    }
  }

  // Match registered clients (CL)
  for (const cl of clients) {
    const names = Array.isArray(cl.names) ? cl.names : [];
    const phones = Array.isArray(cl.phones) ? cl.phones : [];
    let bestName = { tier: -1, matchType: '' };
    for (const n of names) {
      const s = scoreNameMatch(n, qNorm, qToks);
      if (s.tier >= 0 && (bestName.tier === -1 || s.tier < bestName.tier)) bestName = s;
    }
    const phoneHit = digits.length >= 4 && phones.some(ph => phoneMatchesQueryDigits(ph, digits));
    if (phoneHit || bestName.tier >= 0) {
      const ph = phones[0] || '';
      const linkedConv = ph ? convs.find(c => phonesMatchBR(c.customerPhone || c.jid || '', ph)) : null;
      const tier = phoneHit ? (digits.length >= 10 ? 0 : 1) : bestName.tier;
      const matchType = phoneHit ? 'phone' : bestName.matchType;
      addScored({
        source: 'client',
        clientId: cl.id || '',
        convId: linkedConv?.id || '',
        jid: linkedConv?.jid || '',
        phone: linkedConv?.customerPhone || ph,
        name: names[0] || linkedConv?.customerName || ph,
        aiPaused: Boolean(linkedConv?.aiPaused),
        pendingStockCheck: isFreshAwaitingOwnerCheck(linkedConv?.crm?.pendingStockCheck) ? linkedConv.crm.pendingStockCheck : null,
        lastMessages: linkedConv ? (linkedConv.messages || []).slice(-4).map(m => `${m.sender === 'customer' ? 'Cliente' : 'Loja'}: ${String(m.text || '').slice(0, 140)}`) : [],
        matchType
      }, tier);
    }
  }

  // Match synced WA contacts (if present)
  for (const ct of contacts) {
    const nm = `${ct.name || ''} ${ct.notify || ''}`.trim();
    const ph = ct.phone || '';
    const phoneHit = digits.length >= 4 && phoneMatchesQueryDigits(ph, digits);
    const nameScore = scoreNameMatch(nm, qNorm, qToks);
    if (phoneHit || nameScore.tier >= 0) {
      const linkedConv = ph ? convs.find(c => phonesMatchBR(c.customerPhone || c.jid || '', ph)) : null;
      const tier = phoneHit ? (digits.length >= 10 ? 0 : 1) : nameScore.tier;
      const matchType = phoneHit ? 'phone' : nameScore.matchType;
      addScored({
        source: 'contact',
        convId: linkedConv?.id || '',
        jid: linkedConv?.jid || ct.jid || '',
        phone: linkedConv?.customerPhone || ph,
        name: ct.name || ct.notify || `+${normalizePhone(ph)}`,
        aiPaused: Boolean(linkedConv?.aiPaused),
        pendingStockCheck: isFreshAwaitingOwnerCheck(linkedConv?.crm?.pendingStockCheck) ? linkedConv.crm.pendingStockCheck : null,
        lastMessages: linkedConv ? (linkedConv.messages || []).slice(-4).map(m => `${m.sender === 'customer' ? 'Cliente' : 'Loja'}: ${String(m.text || '').slice(0, 140)}`) : [],
        matchType
      }, tier);
    }
  }

  let kept = [];
  if (scored.length > 0) {
    const bestTier = Math.min(...scored.map(s => s.tier));
    // Keep exact + word/phonetic together so "Giovana" vs "Giovanna" and "Maria" vs "Maria Souza" disambiguate;
    // exclude weaker prefix/fuzzy matches when stronger matches exist.
    const maxKeptTier = bestTier <= 1 ? 1 : bestTier;
    kept = scored
      .filter(s => s.tier <= maxKeptTier)
      .sort((a, b) => {
        if (pinnedConv) {
          const ap = a.entry.convId === pinnedConv.id ? 0 : 1;
          const bp = b.entry.convId === pinnedConv.id ? 0 : 1;
          if (ap !== bp) return ap - bp;
        }
        const srcRank = { active_conversation: 0, conversation: 1, client: 2, contact: 3 };
        const sa = srcRank[a.entry.source] ?? 4;
        const sb = srcRank[b.entry.source] ?? 4;
        if (sa !== sb) return sa - sb;
        return a.tier - b.tier;
      })
      .map(s => s.entry);
  }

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
  for (const entry of kept) pushUnique(entry);

  // If no name/phone match exists, try conversation-topic fallback (e.g. "cara da agua", "quem pediu cerveja")
  if (out.length === 0 && !/[0-9]{10,}/.test(digits)) {
    const topicTokens = extractTopicTokens(rawQ);
    if (topicTokens.length > 0) {
      for (const c of convs) {
        const ordersForConv = orders.filter(o => o && c.customerPhone && o.customerPhone && phonesMatchBR(o.customerPhone, c.customerPhone));
        const snippet = findTopicMatchInConv(c, ordersForConv, topicTokens);
        if (snippet !== null) {
          pushUnique(formatConvCandidate(c, 'conversation_topic', { matchType: 'topic', topicSnippet: snippet }));
        }
      }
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
        lastMessages: [],
        matchType: 'exact'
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
  if (exactName.length > 0) return exactName;

  // Owner-safe inclusive token+size match: preserves ALL variants (e.g. Heineken lata 269ml, 350ml, 00 350ml)
  // so price edits or card sends never silently drop a sibling SKU.
  let rawToks = [];
  if (pool.length > 0) {
    const poolMeta = pool.map(p => {
      const nameToks = canonicalizeQueryTokens(p.name || '');
      const catToks = canonicalizeQueryTokens(p.category || '');
      const descToks = (p.description && !isInternalCodeOnlyDesc(p.description)) ? canonicalizeQueryTokens(p.description) : [];
      const searchToks = Array.from(new Set([...nameToks, ...catToks, ...descToks]));
      const sizeToks = searchToks.filter(t => /^\d+(?:\.\d+)?(?:ml|l|lt|litro|litros|kg|g)?$/i.test(t));
      const isZero = /\b(?:0|00|zero|sem\s+alcool|sem\s+acucar)\b/i.test(normalizeSearchText(p.name || ''));
      return {
        p,
        nameTokSet: new Set(nameToks),
        prodTokSet: new Set(searchToks),
        searchToks,
        sizeToks,
        isZero
      };
    });
    const poolVocab = Array.from(new Set(poolMeta.flatMap(m => m.searchToks)));
    const splitVocab = new Set(poolVocab);
    for (const [alias, target] of Object.entries(SHORT_SAFE_ALIASES || {})) {
      if (splitVocab.has(target)) splitVocab.add(alias);
    }
    rawToks = extractOwnerProductTokens(q, splitVocab);
    const excludesZero = ownerExplicitlyExcludesZero(q);
    let effToks = rawToks.filter(t => !(excludesZero && ['normal', 'tradicional', 'regular', 'com', 'alcool', 'acucar'].includes(t)));
    if (excludesZero && effToks.includes('original') && !poolVocab.includes('original')) {
      effToks = effToks.filter(t => t !== 'original');
    }
    effToks = expandTypoTokensAgainstPool(effToks, poolVocab);
    if (effToks.length > 0) {
      let strictHits = poolMeta.filter(m => effToks.every(qt => {
        if (productTokenMatches(qt, m.prodTokSet, m.searchToks, m.p.name, m.sizeToks)) return true;
        if (qt === 'agua' && ['aquavita', 'acqua', 'aquatuba', 'acuatuba', 'vanagua', 'ibira', 'levity', 'crystal', 'galao', 'mineral'].some(w => m.prodTokSet.has(w))) return true;
        return false;
      }));
      if (excludesZero) {
        const nonZeroHits = strictHits.filter(m => !m.isZero);
        if (nonZeroHits.length > 0) strictHits = nonZeroHits;
      }
      if (strictHits.length > 0) {
        strictHits.sort((a, b) => {
          const aNameHits = effToks.filter(t => a.nameTokSet.has(t)).length;
          const bNameHits = effToks.filter(t => b.nameTokSet.has(t)).length;
          if (aNameHits !== bNameHits) return bNameHits - aNameHits;
          return (a.p.name || '').length - (b.p.name || '').length;
        });
        return strictHits.slice(0, 8).map(m => m.p);
      }
    }
  } else {
    rawToks = extractOwnerProductTokens(q);
  }

  const explicitSizes = rawToks.map(t => parseNumericSizeFromToken(t)).filter(Boolean);
  const filterByExplicitSize = (list) => {
    if (explicitSizes.length === 0 || list.length <= 1) return list;
    const sizeMatches = list.filter(p => {
      const pToks = canonicalizeQueryTokens(p.name || '');
      return explicitSizes.every(qs => pToks.some(pt => {
        const ps = parseNumericSizeFromToken(pt);
        return ps && ps.num === qs.num && (!qs.unit || !ps.unit || normalizeUnit(qs.unit) === normalizeUnit(ps.unit));
      }));
    });
    return sizeMatches.length > 0 ? sizeMatches : list;
  };

  const ret = retrieveCatalogForQuery(pool, { incomingText: q, maxCount: 8 });
  if (!ret.isOutOfMenu && ret.candidates.length > 0) return filterByExplicitSize(ret.candidates).slice(0, 8);
  const multi = analyzeRequestedItemsAgainstCatalog(pool, { incomingText: q, history: [] });
  if (multi.allCandidates.length > 0) return filterByExplicitSize(multi.allCandidates).slice(0, 8);
  return pool
    .filter(p => normalizeSearchText(`${p.name || ''} ${p.category || ''}`).includes(qNorm))
    .slice(0, 8);
}

function findClientCandidates(ws, { clientId = '', targetQuery = '' } = {}) {
  const clients = Array.isArray(ws?.clients) ? ws.clients : [];
  if (clientId) {
    const exact = clients.find(c => c && c.id === clientId);
    if (exact && !String(targetQuery || '').trim()) return [exact];
  }
  const rawQ = String(targetQuery || '').trim();
  if (!rawQ) return [];
  const digits = rawQ.replace(/\D/g, '');
  const { qNorm, qToks } = cleanEntityQuery(rawQ);
  const scored = [];
  for (const cl of clients) {
    if (!cl) continue;
    const names = Array.isArray(cl.names) ? cl.names : [];
    const phones = Array.isArray(cl.phones) ? cl.phones : [];
    let bestTier = -1;
    for (const n of names) {
      const s = scoreNameMatch(n, qNorm, qToks);
      if (s.tier >= 0 && (bestTier === -1 || s.tier < bestTier)) bestTier = s.tier;
    }
    const phoneHit = digits.length >= 4 && phones.some(ph => phoneMatchesQueryDigits(ph, digits));
    if (phoneHit) bestTier = digits.length >= 10 ? 0 : (bestTier === -1 ? 1 : Math.min(bestTier, 1));
    if (bestTier >= 0) scored.push({ cl, tier: bestTier });
  }
  if (scored.length === 0) return [];
  const best = Math.min(...scored.map(s => s.tier));
  const maxTier = best <= 1 ? 1 : best;
  return scored
    .filter(s => s.tier <= maxTier)
    .sort((a, b) => a.tier - b.tier)
    .slice(0, 8)
    .map(s => s.cl);
}

function findOrderCandidates(ws, { orderId = '', orderNumber = null, targetQuery = '' } = {}) {
  const orders = [...(ws?.orders || [])].filter(Boolean)
    .sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));
  const rawQ = String(targetQuery || '').trim();
  if (orderId) {
    const exact = orders.find(o => o.id === orderId);
    if (exact && !rawQ) return [exact];
  }
  const rawNum = orderNumber !== null && orderNumber !== undefined ? String(orderNumber).replace(/[^\d]/g, '') : '';
  if (rawNum) {
    const num = parseInt(rawNum, 10);
    if (Number.isFinite(num) && num > 0) {
      const byNum = orders.filter(o => Number(o.orderNumber) === num);
      if (byNum.length > 0) return byNum;
    }
  }
  if (!rawQ) return [];
  const numInQuery = rawQ.match(/^(?:pedido|peddo|pedid|ped|pdd|ord|n[º°o.]?)?\s*#?\s*(\d{1,5})$/i);
  if (numInQuery) {
    const num = parseInt(numInQuery[1], 10);
    const byNum = orders.filter(o => Number(o.orderNumber) === num);
    if (byNum.length > 0) return byNum;
  }
  const digits = rawQ.replace(/\D/g, '');
  const { qNorm, qToks } = cleanEntityQuery(rawQ);
  const scored = [];
  for (const o of orders) {
    const phoneHit = digits.length >= 4 && phoneMatchesQueryDigits(o.customerPhone || '', digits);
    const nameScore = scoreNameMatch(o.customerName || '', qNorm, qToks);
    const tier = phoneHit ? (digits.length >= 10 ? 0 : 1) : nameScore.tier;
    if (tier >= 0) scored.push({ o, tier });
  }
  if (scored.length === 0) return [];
  const best = Math.min(...scored.map(s => s.tier));
  const maxTier = best <= 1 ? 1 : best;
  return scored
    .filter(s => s.tier <= maxTier)
    .slice(0, 8)
    .map(s => s.o);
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
  const { qNorm, qToks } = cleanEntityQuery(rawQ);
  const matches = [];
  list.forEach((it, idx) => {
    if (!it) return;
    const hay = `${it.itemName || ''} ${it.q || ''} ${it.a || ''}`.trim();
    if (nameMatchesQuery(hay, qNorm, qToks) || (qNorm && normalizeSearchText(hay).includes(qNorm))) {
      matches.push({ index: idx + 1, entry: it });
    }
  });
  return matches.slice(0, 8);
}

function resolveUnambiguousTarget(candidates, { explicitConvId = '', explicitQuery = '', ownerMessage = '', inheritsPendingTarget = false } = {}) {
  if (!Array.isArray(candidates) || candidates.length === 0) return null;
  if (candidates.length === 1) {
    const only = candidates[0];
    // Never auto-execute on conversation-topic guesses, fuzzy typos, or phonetic matches without confirmation!
    if (!inheritsPendingTarget && (only.matchType === 'topic' || only.matchType === 'fuzzy' || only.matchType === 'phonetic')) {
      return null;
    }
    return only;
  }
  if (explicitConvId && isTargetIdGrounded(candidates, { explicitConvId, explicitQuery, ownerMessage, inheritsPendingTarget })) {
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
    const { qNorm } = cleanEntityQuery(rawQ);
    if (qNorm.length >= 2) {
      const exactName = candidates.filter(c => normalizeSearchText(c.name || '') === qNorm);
      if (exactName.length === 1) return exactName[0];
    }
  }
  return null;
}

function resolveUnambiguousProduct(candidates, { explicitProductId = '', explicitQuery = '', ownerMessage = '' } = {}) {
  if (!Array.isArray(candidates) || candidates.length === 0) return null;
  if (candidates.length === 1) return candidates[0];
  if (explicitProductId && isProductIdGrounded(candidates, { explicitProductId, explicitQuery, ownerMessage })) {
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
  const limits = getClaraContextLimits();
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
  const faqOffset = Math.max(0, rawFaq.length - limits.faqLimit);
  const learnedFaq = rawFaq.slice(-limits.faqLimit).map((it, i) => ({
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

  const convs = (ws?.conversations || []).slice(0, limits.convLimit).map(c => {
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
  const recentOrders = sortedOrders.slice(0, limits.orderLimit).map(o => ({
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

  const botPaused = Boolean(ws?.botPaused);
  const aiAttendantEnabled = ws?.aiAttendant?.enabled !== false;
  const botStatusLabel = botPaused
    ? 'GLOBAL_PAUSADO'
    : (aiAttendantEnabled ? 'GLOBAL_ATIVO' : 'ATENDENTE_IA_DESATIVADO');

  return {
    businessName: ws?.business?.name || 'seu negócio',
    botPaused,
    aiAttendantEnabled,
    botStatusLabel,
    wa,
    productsCount: activeProducts.length,
    productsSummary: {
      activeCount: activeProducts.length,
      inactiveCount: allProducts.length - activeProducts.length,
      unpricedCount,
      soldOutCount,
      lowStockCount,
      sample: activeProducts.slice(0, limits.productSample).map(p => ({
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
    `Bot global: ${snap.botPaused ? 'PAUSADO' : (snap.aiAttendantEnabled ? 'ATIVO' : 'ATENDENTE IA DESATIVADO')}.`,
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

function sanitizeHistory(history = [], limit = getClaraContextLimits().historyLimit) {
  if (!Array.isArray(history)) return [];
  const cap = Math.max(1, Number(limit) || 16);
  return history
    .slice(-cap)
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
  const confirmedTargetFallback = (
    inheritsPendingTarget &&
    !pendingState?.targetConvId &&
    pendingState?.awaitingTargetConfirm &&
    pendingState?.confirmedTargetQuery &&
    isAffirmativeConfirmation(ownerMessage)
  ) ? String(pendingState.confirmedTargetQuery).trim() : '';

  // F1 safety guard: if owner used a vague descriptor ("cara da agua", "quem pediu cerveja")
  // and did NOT actually mention the chosen contact's name or phone, ignore any LLM-guessed
  // targetConvId / useActiveChat / contact name and scan ALL conversations by topic instead!
  const targetActions = new Set(['send_message', 'send_product', 'toggle_chat_ai', 'resolve_pending']);
  const ownerTopicPhrase = targetActions.has(action)
    ? extractVagueTargetTopicFromOwnerMessage(ownerMessage)
    : '';
  const convIdGroundedForTopic = Boolean(
    ownerTopicPhrase &&
    (explicitTargetConvId || (useActiveChat ? activeChatId : '')) &&
    isTargetMentionedInOwnerMessage(ownerMessage, ws, {
      targetConvId: explicitTargetConvId || activeChatId,
      topicPhrase: ownerTopicPhrase
    })
  );
  const queryGroundedForTopic = Boolean(
    ownerTopicPhrase &&
    !explicitTargetConvId &&
    !useActiveChat &&
    explicitTargetQuery &&
    isTargetMentionedInOwnerMessage(ownerMessage, ws, {
      targetQuery: explicitTargetQuery,
      topicPhrase: ownerTopicPhrase
    })
  );
  const forceTopicSearch = Boolean(ownerTopicPhrase && !convIdGroundedForTopic && !queryGroundedForTopic);

  const effectiveTargetQuery = forceTopicSearch
    ? ownerTopicPhrase
    : (explicitTargetQuery || confirmedTargetFallback);
  const effectiveTargetConvId = forceTopicSearch
    ? ''
    : (explicitTargetQuery
      ? explicitTargetConvId
      : (explicitTargetConvId || (inheritsPendingTarget ? (pendingState?.targetConvId || '') : '')));

  let totalTopicCount = 0;
  let targetCandidates = [];
  if (forceTopicSearch) {
    const topicRes = findTopicConversationCandidates(ws, ownerTopicPhrase);
    targetCandidates = topicRes.candidates;
    totalTopicCount = topicRes.totalCount;
  } else {
    targetCandidates = findTargetCandidates(ws, {
      targetConvId: effectiveTargetConvId,
      targetQuery: effectiveTargetQuery,
      useActiveChat,
      activeChatId
    });
    if (targetCandidates.length > 0 && targetCandidates.every(t => t.matchType === 'topic')) {
      totalTopicCount = findTopicConversationCandidates(ws, effectiveTargetQuery).totalCount || targetCandidates.length;
    }
  }
  const productQuery = String(directive?.productQuery || '').trim();
  const explicitProdId = String(directive?.productId || '').trim();
  // Search productQuery FIRST so an LLM-guessed productId never hides sibling SKUs (e.g. Heineken lata 269/350/00)
  let productCandidates = [];
  if (action === 'update_product_price') {
    if (productQuery) {
      productCandidates = findProductCandidates(ws, productQuery, { includeInactive: true });
      if (productCandidates.length === 0 && explicitProdId) {
        productCandidates = findProductCandidates(ws, explicitProdId, { includeInactive: true });
      }
    } else if (explicitProdId) {
      productCandidates = findProductCandidates(ws, explicitProdId, { includeInactive: true });
    }
  } else if (productQuery) {
    productCandidates = findProductCandidates(ws, productQuery);
  } else if (action === 'send_product' && explicitProdId) {
    productCandidates = findProductCandidates(ws, explicitProdId);
  }
  const pendingChecks = buildPendingChecksList(ws);

  const isSamePendingPauseConfirm = Boolean(
    pendingState?.awaitingPauseConfirm &&
    pendingState?.action === 'toggle_bot_pause' &&
    isAffirmativeConfirmation(ownerMessage)
  );
  const isSamePendingTargetConfirm = Boolean(
    inheritsPendingTarget &&
    pendingState?.awaitingTargetConfirm &&
    isAffirmativeConfirmation(ownerMessage)
  );
  const effectiveInherits = inheritsPendingTarget && (isSamePendingTargetConfirm || !explicitTargetQuery);

  // Fast path 0: cancel_pending clears an active draft/confirmation safely without guessing any order
  if (action === 'cancel_pending') {
    if (pendingState) {
      return {
        action: 'cancel_pending',
        decision: 'executed',
        replyToClara: 'Beleza! Cancelei a ação pendente — nenhuma mensagem foi enviada e nada foi alterado.',
        executedActions: [{ type: 'cancel_pending', ok: true }],
        pendingStateUpdate: null,
        skipSynthesis: false
      };
    }
    return {
      action: 'cancel_pending',
      decision: 'discuss',
      replyToClara: 'Não há nenhuma ação em rascunho para cancelar agora. Se quiser cancelar um pedido, me informe o número (#) ou o nome do cliente.',
      executedActions: [],
      pendingStateUpdate: null,
      skipSynthesis: false
    };
  }

  // Fast path 1: inspect_status is strictly read-only, keeps deterministic report as grounding/fallback, and NEVER sets pendingState!
  if (action === 'inspect_status') {
    return {
      action: 'inspect_status',
      decision: 'executed',
      replyToClara: buildLiveStatusReport(ws, userId, targetCandidates, productCandidates, pendingChecks),
      executedActions: [],
      pendingStateUpdate: null,
      inspectMeta: {
        targetCandidates: targetCandidates.slice(0, 4).map(t => ({ name: t.name, phone: t.phone })),
        productCandidates: productCandidates.slice(0, 4).map(p => ({ name: p.name, price: p.price })),
        pendingChecksCount: pendingChecks.length
      },
      skipSynthesis: false
    };
  }

  // Safety guard: vague "pausa tudo" confirms scope before pausing global bot
  if (action === 'toggle_bot_pause' && isVaguePauseAllCommand(ownerMessage) && !isSamePendingPauseConfirm) {
    return {
      action: 'toggle_bot_pause',
      decision: 'discuss',
      replyToClara: 'Quer que eu pause as respostas automáticas do *bot global* no WhatsApp? A conexão e seus pedidos continuam normais. Responda *sim* para pausar ou me diga se é só em uma conversa específica.',
      executedActions: [],
      pendingStateUpdate: {
        action: 'toggle_bot_pause',
        directive: { ...directive, paused: true },
        awaitingPauseConfirm: true
      },
      skipSynthesis: true
    };
  }

  // Fast path 2: explicit boolean toggle_bot_pause (or confirmed vague pause) skips the extra Bot Executor LLM call, then synthesizes naturally
  if (action === 'toggle_bot_pause' && (typeof directive?.paused === 'boolean' || isSamePendingPauseConfirm)) {
    const desired = isSamePendingPauseConfirm ? true : directive.paused;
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
      action: 'toggle_bot_pause',
      decision: 'executed',
      replyToClara: desired
        ? 'Pronto! Pausei minhas respostas automáticas no WhatsApp.'
        : 'Pronto! Voltei a atender automaticamente no WhatsApp.',
      executedActions: [{ type: 'toggle_bot_pause', paused: desired, ok: true }],
      pendingStateUpdate: null,
      skipSynthesis: false
    };
  }

  // Extra candidate lists for domain actions
  const rawDirectiveOrderNum = directive?.orderNumber !== null && directive?.orderNumber !== undefined
    ? parseInt(String(directive.orderNumber).replace(/[^\d]/g, ''), 10)
    : NaN;
  const ownerMentionsDirectiveOrderNum = Number.isFinite(rawDirectiveOrderNum) && rawDirectiveOrderNum > 0
    && new RegExp(`(?:#|\\b(?:pedido|peddo|pedid|ped|pdd)\\b|^|\\s)0*${rawDirectiveOrderNum}(?:\\b|$)`, 'i').test(String(ownerMessage || ''));
  const orderCandidates = action === 'update_order_status'
    ? findOrderCandidates(ws, {
      orderId: explicitTargetQuery ? '' : (directive?.orderId || ''),
      orderNumber: (ownerMentionsDirectiveOrderNum || !explicitTargetQuery) ? (directive?.orderNumber ?? null) : null,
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

  const getSafeTarget = () => resolveUnambiguousTarget(targetCandidates, {
    explicitConvId: forceTopicSearch ? '' : explicitTargetConvId,
    explicitQuery: effectiveTargetQuery,
    ownerMessage,
    inheritsPendingTarget: forceTopicSearch ? false : effectiveInherits
  });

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
    ...(extra.confirmedTargetQuery ? { confirmedTargetQuery: extra.confirmedTargetQuery } : {}),
    targetCandidates: extra.targetCandidates || targetCandidates.map(t => ({ convId: t.convId, name: t.name, phone: t.phone })),
    productCandidates: extra.productCandidates || productCandidates.map(p => ({ id: p.id, name: p.name, price: p.price })),
    ...(extra.awaitingSendConfirm ? { awaitingSendConfirm: true } : {}),
    ...(extra.awaitingTargetConfirm ? { awaitingTargetConfirm: true } : {}),
    ...(extra.lastError ? { lastError: extra.lastError } : {})
  });

  const buildTargetClarification = (verb = 'enviar') => {
    const queryLabel = forceTopicSearch
      ? ownerTopicPhrase
      : (explicitTargetQuery || effectiveTargetQuery || 'esse contato');
    if (targetCandidates.length === 1) {
      const only = targetCandidates[0];
      const reason = only.matchType === 'topic'
        ? `Não tenho um contato chamado "${queryLabel}", mas encontrei *${only.name}* (${only.phone || 'sem tel'})${only.topicSnippet ? ` — "${only.topicSnippet}"` : ''}. É para essa pessoa que devo ${verb}? Responda *sim* para confirmar.`
        : `Não achei exatamente "${queryLabel}", mas encontrei *${only.name}* (${only.phone || 'sem tel'}). Você quis dizer essa pessoa para ${verb}? Responda *sim* para confirmar.`;
      return {
        reply: reason,
        pending: draftFallbackState({
          targetConvId: only.convId || '',
          confirmedTargetQuery: only.convId ? '' : (only.phone || only.name || ''),
          targetCandidates: [only],
          draftMessage: String(directive?.messageText || (inheritsPendingTarget ? pendingState?.draftMessage : '') || '').trim(),
          awaitingTargetConfirm: true
        })
      };
    }
    if (targetCandidates.length > 1) {
      const isTopic = targetCandidates.every(t => t.matchType === 'topic');
      const shown = targetCandidates.slice(0, 6);
      const count = isTopic ? Math.max(totalTopicCount, targetCandidates.length) : targetCandidates.length;
      const list = shown.map(t => (
        `${t.name} (${t.phone || 'sem tel'}${t.topicSnippet ? ` — "${t.topicSnippet.slice(0, 45)}"` : ''})`
      )).join(', ');
      return {
        reply: isTopic
          ? `Não encontrei um contato chamado "${queryLabel}", mas achei ${count} conversas recentes sobre "${queryLabel}"${count > shown.length ? ` (mostrando ${shown.length})` : ''}: ${list}. Para qual delas devo ${verb}?`
          : `Encontrei ${count} contatos parecidos: ${list}. Para qual deles devo ${verb}?`,
        pending: draftFallbackState({
          targetConvId: '',
          draftMessage: String(directive?.messageText || (inheritsPendingTarget ? pendingState?.draftMessage : '') || '').trim()
        })
      };
    }
    return {
      reply: 'Não encontrei esse contato nas conversas nem nos contatos salvos. Pode me passar o nome completo ou número com DDD?',
      pending: draftFallbackState({
        targetConvId: '',
        draftMessage: String(directive?.messageText || (inheritsPendingTarget ? pendingState?.draftMessage : '') || '').trim()
      })
    };
  };

  // Pre-LLM hard guards: save Groq TPM tokens and guarantee zero silent wrong-target/wrong-SKU mutations
  if (['send_message', 'send_product', 'toggle_chat_ai'].includes(action)) {
    const preTarget = getSafeTarget();
    const needsConvId = action === 'toggle_chat_ai';
    if (!preTarget || (needsConvId ? !preTarget.convId : (!preTarget.phone && !preTarget.jid))) {
      const verb = action === 'send_product' ? 'enviar o produto' : (action === 'toggle_chat_ai' ? 'alterar a IA' : 'enviar');
      const clar = buildTargetClarification(verb);
      return {
        decision: 'discuss',
        replyToClara: clar.reply,
        executedActions: [],
        pendingStateUpdate: clar.pending,
        skipSynthesis: true
      };
    }
  }

  if (action === 'send_product') {
    const preProd = resolveUnambiguousProduct(productCandidates, {
      explicitProductId: explicitProdId,
      explicitQuery: productQuery,
      ownerMessage
    });
    if (!preProd) {
      const preTarget = getSafeTarget();
      const listProd = productCandidates.length > 1
        ? `Temos mais de uma opção parecida: ${productCandidates.slice(0, 6).map(p => `${p.name} (R$ ${p.price || 'sob consulta'})`).join(', ')}. Qual delas envio?`
        : 'Não achei esse produto no catálogo ativo. Qual o nome exato do produto?';
      return {
        decision: 'discuss',
        replyToClara: listProd,
        executedActions: [],
        pendingStateUpdate: draftFallbackState({ targetConvId: preTarget?.convId || '', targetCandidates: preTarget ? [preTarget] : [] }),
        skipSynthesis: true
      };
    }
  }

  if (action === 'update_product_price') {
    const preProd = resolveUnambiguousProduct(productCandidates, {
      explicitProductId: explicitProdId,
      explicitQuery: productQuery,
      ownerMessage
    });
    if (!preProd) {
      const msg = productCandidates.length > 1
        ? `Encontrei ${productCandidates.length} produtos parecidos: ${productCandidates.slice(0, 6).map(p => `${p.name} (R$ ${p.price || 'sob consulta'})`).join(', ')}. Qual deles devo atualizar?`
        : 'Não encontrei esse produto no catálogo. Qual o nome exato do produto?';
      return {
        decision: 'discuss',
        replyToClara: msg,
        executedActions: [],
        pendingStateUpdate: draftFallbackState({ productCandidates: productCandidates.map(p => ({ id: p.id, name: p.name, price: p.price })) }),
        skipSynthesis: true
      };
    }
  }

  if (action === 'toggle_client_convenio') {
    const expClientId = String(directive?.clientId || '').trim();
    const groundedClient = clientCandidates.length === 1
      ? clientCandidates[0]
      : (isEntityIdGrounded(clientCandidates, {
        idKey: 'id',
        explicitId: expClientId,
        explicitQuery: explicitTargetQuery,
        ownerMessage,
        getName: c => c.names?.[0] || '',
        getPhones: c => Array.isArray(c.phones) ? c.phones : []
      }) ? clientCandidates.find(c => c.id === expClientId) : null);
    if (!groundedClient) {
      const msg = clientCandidates.length > 1
        ? `Encontrei ${clientCandidates.length} clientes parecidos: ${clientCandidates.map(c => `${c.names?.[0] || 'Cliente'} (${c.phones?.[0] || 'sem tel'} • ${isClientConvenioActive(c) ? 'ativo' : 'inativo'})`).join(', ')}. Qual deles?`
        : 'Não encontrei esse cliente no cadastro (CL). Pode confirmar o nome completo ou telefone com DDD?';
      return {
        decision: 'discuss',
        replyToClara: msg,
        executedActions: [],
        pendingStateUpdate: draftFallbackState({ targetConvId: '' }),
        skipSynthesis: true
      };
    }
  }

  if (action === 'update_order_status') {
    const expOrderId = String(directive?.orderId || '').trim();
    const expOrderNum = directive?.orderNumber !== null && directive?.orderNumber !== undefined
      ? parseInt(String(directive.orderNumber).replace(/[^\d]/g, ''), 10)
      : NaN;
    const ownerHasOrderNum = Number.isFinite(expOrderNum) && expOrderNum > 0
      && new RegExp(`(?:#|\\b(?:pedido|peddo|pedid|ped|pdd)\\b|^|\\s)0*${expOrderNum}(?:\\b|$)`, 'i').test(String(ownerMessage || ''));
    const groundedOrder = orderCandidates.length === 1
      ? orderCandidates[0]
      : (expOrderId && isEntityIdGrounded(orderCandidates, {
        idKey: 'id',
        explicitId: expOrderId,
        explicitQuery: explicitTargetQuery,
        ownerMessage,
        getName: o => o.customerName || '',
        getPhones: o => o.customerPhone ? [o.customerPhone] : []
      }) ? orderCandidates.find(o => o.id === expOrderId)
        : (ownerHasOrderNum ? (orderCandidates.filter(o => Number(o.orderNumber) === expOrderNum).length === 1 ? orderCandidates.find(o => Number(o.orderNumber) === expOrderNum) : null) : null));
    if (!groundedOrder) {
      const msg = orderCandidates.length > 1
        ? `Encontrei ${orderCandidates.length} pedidos parecidos: ${orderCandidates.slice(0, 6).map(o => `#${String(o.orderNumber || 1).padStart(3, '0')} ${o.customerName} (R$ ${formatBrMoneyShort(o.total)}, ${o.status})`).join(', ')}. Qual número?`
        : 'Não encontrei esse pedido. Pode me informar o número (#) ou o nome do cliente?';
      return {
        decision: 'discuss',
        replyToClara: msg,
        executedActions: [],
        pendingStateUpdate: draftFallbackState({ targetConvId: '' }),
        skipSynthesis: true
      };
    }
  }

  if (action === 'resolve_pending') {
    const hasExplicitSelector = Boolean(effectiveTargetQuery || explicitTargetConvId || useActiveChat);
    const preTarget = getSafeTarget();
    if (hasExplicitSelector && !preTarget) {
      const clar = targetCandidates.length > 0
        ? buildTargetClarification('responder a pendência')
        : {
          reply: pendingChecks.length > 1
            ? `Tenho ${pendingChecks.length} pendências abertas (<12h): ${pendingChecks.map(pc => `#${pc.code} ${pc.customerName} ("${pc.itemName}")`).join(', ')}. Qual delas?`
            : 'Não encontrei pendência aberta (<12h) para esse contato. Pode confirmar o nome ou número?',
          pending: { action, directive, targetCandidates: pendingChecks }
        };
      return {
        decision: 'discuss',
        replyToClara: clar.reply,
        executedActions: [],
        pendingStateUpdate: clar.pending,
        skipSynthesis: true
      };
    }
  }

  const compactDirective = {};
  for (const [k, v] of Object.entries(directive || {})) {
    if (v === '' || v === null || v === undefined) continue;
    if (v === false && !['paused', 'aiPaused', 'convenioActive', 'learnedAvailable'].includes(k)) continue;
    compactDirective[k] = v;
  }

  const botGlobalStatus = ws.botPaused
    ? 'PAUSADO'
    : (ws.aiAttendant?.enabled === false ? 'IA_DESATIVADA' : 'ATIVO');

  const botSystemPrompt = `Você é o Bot Executor ("${ws.business?.name || 'Loja'}") falando com a Clara (operadora do dono).
Retorne "decision":"execute" só se 100% claro, seguro e sem ambiguidade; senão "discuss" com as opções reais. Nunca invente IDs, telefones, pedidos ou preços.
ESTADO: WA=${wa.ready ? `SIM(${wa.qrConnected ? 'QR' : 'Meta'})` : 'NÃO'} | BotGlobal=${botGlobalStatus} | Ação="${action}"
(send_message/send_product funcionam mesmo com BotGlobal=PAUSADO ou IA_CHAT_PAUSADA; nunca diga que o bot está pausado se BotGlobal=ATIVO.)
Clara: "${claraMessageToBot}" | Diretiva: ${JSON.stringify(compactDirective)}
Contatos(${targetCandidates.length}): ${targetCandidates.length ? targetCandidates.map((t, i) => `${i + 1}.[${t.convId || 'sem_conv'}] ${t.name}|${t.phone || '-'}${t.matchType && t.matchType !== 'exact' && t.matchType !== 'word' ? `|match:${t.matchType}` : ''}${t.aiPaused ? '|IA_CHAT_PAUSADA' : ''}${t.pendingStockCheck ? `|PEND:#${t.pendingStockCheck.code}"${t.pendingStockCheck.itemName}"` : ''}${t.lastMessages.length ? ` (${t.lastMessages.slice(-2).join(' / ')})` : ''}`).join(' ; ') : 'nenhum'}
Produtos(${productCandidates.length}): ${productCandidates.length ? productCandidates.map((p, i) => `${i + 1}.[${p.id}] ${p.name}|R$${p.price || '?'}${p.pixPrice ? `|Pix:${p.pixPrice}` : ''}${p.active === false ? '|PAUSADO' : ''}`).join(' ; ') : 'nenhum'}
Pendências<12h(${pendingChecks.length}): ${pendingChecks.length ? pendingChecks.map(pc => `#${pc.code}[${pc.convId}] ${pc.customerName}:"${pc.itemName}"`).join(' ; ') : 'nenhuma'}${orderCandidates.length ? `\nPedidos(${orderCandidates.length}): ${orderCandidates.map(o => `[${o.id}] #${String(o.orderNumber || 1).padStart(3, '0')} ${o.customerName} R$${formatBrMoneyShort(o.total)} ${o.status}`).join(' ; ')}` : ''}${clientCandidates.length ? `\nClientes(${clientCandidates.length}): ${clientCandidates.map(c => `[${c.id}] ${c.names?.[0] || 'Cliente'} ${c.phones?.[0] || '-'} Conv:${isClientConvenioActive(c) ? 'ATIVO' : 'INATIVO'} Deb:R$${formatBrMoneyShort(c.debtBalance)}`).join(' ; ')}` : ''}${memoryCandidates.length ? `\nMemórias(${memoryCandidates.length}): ${memoryCandidates.map(m => `#${m.index}[${m.entry.id || ''}] ${m.entry.itemName || m.entry.q}`).join(' ; ')}` : ''}
REGRAS: send_message(1 contato, finalMessage, WA on); send_product(1 contato, 1 resolvedProductId, WA on); resolve_pending(1 pendência<12h, pendingDecision=available|unavailable|faq_answer); toggle_bot_pause(botPaused bool); toggle_chat_ai(1 conv, chatAiPaused bool); teach_memory(learned); forget_memory(1 memoryIndex/memoryId); update_order_status(1 pedido, orderStatus=novo|preparando|saiu_entrega|concluido|cancelado); toggle_client_convenio(1 clientId, convenioActive bool); update_product_price(1 resolvedProductId, newPrice/newPixPrice>0).
JSON EXATO (omita campos vazios):
{"reasoning":"","decision":"execute|discuss","replyToClara":"","resolvedConvId":"","resolvedPhone":"","resolvedProductId":"","finalMessage":"","pendingDecision":"","pendingPrice":"","pendingAnswerText":"","pendingCreateOrder":null,"pendingQty":null,"pendingPaymentMethod":"","botPaused":null,"chatAiPaused":null,"learned":null,"orderId":"","orderNumber":null,"orderStatus":"","notifyWhatsApp":false,"memoryIndex":null,"memoryId":"","clientId":"","convenioActive":null,"newPrice":"","newPixPrice":""}`;

  let botPlan;
  try {
    const botRes = await callGroqChat({
      apiKey: ws.apiKeys?.groqKey,
      messages: [
        { role: 'system', content: botSystemPrompt },
        ...sanitizeHistory(history, getClaraContextLimits().botHistoryLimit),
        { role: 'user', content: `Pedido original do dono: "${ownerMessage}"` }
      ],
      temperature: 0.25,
      maxTokens: 600,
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
        action: 'toggle_bot_pause',
        decision: 'executed',
        replyToClara: desired ? 'Pronto! Pausei minhas respostas automáticas no WhatsApp.' : 'Pronto! Voltei a atender automaticamente no WhatsApp.',
        executedActions,
        pendingStateUpdate: null,
        skipSynthesis: false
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
        action: 'toggle_chat_ai',
        decision: 'executed',
        replyToClara: `Feito! ${desired ? 'Pausei' : 'Reativei'} a IA na conversa de ${target.name}.`,
        executedActions,
        pendingStateUpdate: null,
        skipSynthesis: false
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
        action: 'teach_memory',
        decision: 'executed',
        replyToClara: `Aprendido! Registrei "${q || itemName}" na memória (#${saved.index}) e já vou usar nas próximas conversas.`,
        executedActions,
        pendingStateUpdate: null,
        skipSynthesis: false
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
        action: 'forget_memory',
        decision: 'executed',
        replyToClara: `Pronto! Esqueci a memória #${rmIdx + 1} ("${removedLabel}"). Da próxima vez eu te pergunto de novo.`,
        executedActions,
        pendingStateUpdate: null,
        skipSynthesis: false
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
        const byId = explicitCId && isEntityIdGrounded(cMatches, {
          idKey: 'id',
          explicitId: explicitCId,
          explicitQuery: explicitTargetQuery,
          ownerMessage,
          getName: c => c.names?.[0] || '',
          getPhones: c => Array.isArray(c.phones) ? c.phones : []
        }) ? cMatches.filter(c => c.id === explicitCId) : [];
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
        action: 'toggle_client_convenio',
        decision: 'executed',
        replyToClara: `Pronto! Convênio de **${clientName}** ${nextActive ? 'ATIVADO' : 'DESATIVADO'}.`,
        executedActions,
        pendingStateUpdate: null,
        skipSynthesis: false
      };
    }

    if (action === 'update_product_price') {
      const prodPool = productCandidates.length > 0
        ? productCandidates
        : (productQuery || explicitProdId || botPlan.resolvedProductId
          ? findProductCandidates(ws, productQuery || explicitProdId || botPlan.resolvedProductId, { includeInactive: true })
          : []);
      const prod = resolveUnambiguousProduct(prodPool, {
        explicitProductId: explicitProdId,
        explicitQuery: productQuery,
        ownerMessage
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
        ...(freshProd.active === false ? { paused: true } : {}),
        ok: true
      });
      const pausedNote = freshProd.active === false ? ' (obs.: este produto está pausado no catálogo)' : '';
      return {
        action: 'update_product_price',
        decision: 'executed',
        replyToClara: `Atualizei *${freshProd.name}*${parsedPrice ? ` para R$ ${freshProd.price}` : ''}${parsedPix ? ` (Pix: R$ ${freshProd.pixPrice})` : ''}!${pausedNote}`,
        executedActions,
        pendingStateUpdate: null,
        skipSynthesis: false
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
        const ownerHasOrderNum = Number.isFinite(expNum) && expNum > 0
          && new RegExp(`(?:#|\\b(?:pedido|peddo|pedid|ped|pdd)\\b|^|\\s)0*${expNum}(?:\\b|$)`, 'i').test(String(ownerMessage || ''));
        if (expId && isEntityIdGrounded(oMatches, {
          idKey: 'id',
          explicitId: expId,
          explicitQuery: explicitTargetQuery,
          ownerMessage,
          getName: o => o.customerName || '',
          getPhones: o => o.customerPhone ? [o.customerPhone] : []
        })) {
          const byId = oMatches.filter(o => o.id === expId);
          if (byId.length === 1) targetOrder = byId[0];
        } else if (ownerHasOrderNum) {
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
          const statusMsg = buildOrderStatusWhatsAppMessage(ws, { ...targetOrder, status: nextStatus }, {
            noEmoji: hasEmojiForbidden(ws?.business?.dontRules)
          });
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
        ...(notifyWhatsApp && !waSent && waReason ? { waReason } : {}),
        ok: true
      });
      const waNote = notifyWhatsApp
        ? (!targetOrder.customerPhone
          ? ' (Cliente sem telefone cadastrado para avisar no WhatsApp.)'
          : (waSent ? ' Já avisei o cliente no WhatsApp!' : ` Porém NÃO consegui avisar no WhatsApp (${waReason}).`))
        : '';
      return {
        action: 'update_order_status',
        decision: 'executed',
        replyToClara: `Pedido *${numStr}* (${freshOrd.customerName}) atualizado de *${ORDER_STATUS_LABELS[previousStatus] || previousStatus}* para *${label}*!${waNote}`,
        executedActions,
        pendingStateUpdate: null,
        skipSynthesis: false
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
        action: 'send_message',
        decision: 'executed',
        replyToClara: `Mensagem enviada no WhatsApp para ${target.name} (${sendRes.phone || target.phone}): "${finalMessage}"`,
        executedActions,
        pendingStateUpdate: null,
        skipSynthesis: false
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
        explicitProductId: explicitProdId,
        explicitQuery: productQuery,
        ownerMessage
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
        action: 'send_product',
        decision: 'executed',
        replyToClara: `Enviei o card de *${prod.name}* (R$ ${prod.price || 'sob consulta'}) para ${target.name}!`,
        executedActions,
        pendingStateUpdate: null,
        skipSynthesis: false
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
      const waReason = !waSent ? String(res?.sendRes?.reason || '').trim() : '';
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
        ...(waReason ? { waReason } : {}),
        ok: true
      });
      const orderNote = orderNum ? ` e abri o pedido *#${String(orderNum).padStart(3, '0')}*` : '';
      return {
        action: 'resolve_pending',
        decision: 'executed',
        replyToClara: `Pendência #${matchingCheck.code} (${matchingCheck.customerName}) resolvida${orderNote}! ${waSent ? 'Já avisei o cliente no WhatsApp' : `Registrei no histórico e na memória, mas NÃO consegui avisar no WhatsApp (${waReason || 'WhatsApp desconectado ou envio não concluído'})`}.`,
        executedActions,
        pendingStateUpdate: null,
        skipSynthesis: false
      };
    }

    return {
      action,
      decision: 'executed',
      replyToClara: replyToClara || 'Consulta verificada, sem ação pendente para executar.',
      executedActions: [],
      pendingStateUpdate: null,
      skipSynthesis: false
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

function looksLikeRawJson(text = '') {
  const trimmed = String(text || '').trim();
  if (!trimmed) return false;
  if (/^```(?:json)?\s*[\[{]/i.test(trimmed)) return true;
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      JSON.parse(trimmed);
      return true;
    } catch (_) {
      if (/^\{\s*"(?:analysis|mode|decision|reasoning|botDirective|replyToClara)"\s*:/i.test(trimmed)) {
        return true;
      }
    }
  }
  return false;
}

function stripEmojisIfNeeded(text = '', noEmoji = false) {
  const str = String(text || '');
  if (!noEmoji) return str;
  return str
    .replace(/\p{Extended_Pictographic}/gu, '')
    .replace(/[\uFE0F\u200D]/g, '')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/^ +| +$/gm, '')
    .trim();
}

function hasPrecedingNegation(clause = '', matchIndex = 0) {
  const prefix = clause.slice(Math.max(0, matchIndex - 32), matchIndex);
  return /\b(?:nao|n|nem|nunca|sem|nenhum|nenhuma|nada|ninguem|impossivel|falh\w*)\b/.test(prefix);
}

function isHistoricalOrHypotheticalClause(clause = '') {
  return /\b(?:antes|estava|deixou\s+de|ao\s+inves|em\s+vez|se\s+quiser|quando\s+quiser|caso\s+queira|agora\s+nao\s+esta\s+mais)\b/.test(clause);
}

function isSynthesisFactuallySafe(rawCandidate, { botOutcome = {}, executedActions = [], ws = null } = {}) {
  const candidate = String(rawCandidate || '').trim();
  if (!candidate) return false;
  if (looksLikeRawJson(candidate)) return false;

  const fallback = String(botOutcome?.replyToClara || '');
  if (fallback.length <= 1000 && candidate.length > 1500) return false;

  const norm = normalizeSearchText(candidate);
  const clauses = norm.split(/[.;!\n—]+/).map(c => c.trim()).filter(Boolean);
  const actions = Array.isArray(executedActions) ? executedActions : [];

  // 1. Honesty guard: when WhatsApp send/notification failed, NEVER hide it or claim it was sent!
  const failedWaOrder = actions.find(a => a && a.type === 'update_order_status' && a.notifyWhatsApp && a.waSent === false);
  const failedWaPending = actions.find(a => a && a.type === 'resolve_pending' && a.waSent === false);
  if (failedWaOrder || failedWaPending) {
    const mentionsFailure = /\b(?:nao\s+(?:consegui|foi\s+(?:possivel|enviad\w*|avisad\w*|notificad\w*)|avisei|enviei|mandei|notifiquei)|desconectad\w*|falh\w*|sem\s+(?:envio|telefone|whatsapp|conexao)|nao\s+concluid\w*|pendente\s+de\s+envio|avise\s+(?:manualmente|por\s+fora)|avisar\s+manualmente|depois\s+que\s+conectar)\b/.test(norm);
    if (!mentionsFailure) return false;
    const posSendRe = /\b(?:ja\s+(?:avisei|enviei|mandei|notifiquei)|cliente\s+(?:ja\s+)?foi\s+(?:avisad\w*|notificad\w*)|avisei\s+(?:o|a)\s+cliente|mensagem\s+(?:foi\s+)?enviada|enviado\s+no\s+whatsapp)\b/g;
    for (const clause of clauses) {
      let m;
      posSendRe.lastIndex = 0;
      while ((m = posSendRe.exec(clause)) !== null) {
        if (!hasPrecedingNegation(clause, m.index)) return false;
      }
    }
  }

  // 2. Empty executedActions guard: never claim a WhatsApp send, order cancel, or mutation happened!
  if (actions.length === 0) {
    const falseClaimRe = /\b(?:ja\s+(?:avisei|enviei|mandei|notifiquei)|mensagem\s+(?:foi\s+)?enviada|(?:enviei|mandei|disparei)\s+(?:a\s+mensagem|o\s+card|no\s+whatsapp|pro\s+cliente|para\s+o\s+cliente)|cancelei\s+(?:o\s+)?pedido|alterei\s+(?:o\s+)?preco|atualizei\s+(?:o\s+)?pedido)\b/g;
    for (const clause of clauses) {
      let m;
      falseClaimRe.lastIndex = 0;
      while ((m = falseClaimRe.exec(clause)) !== null) {
        if (!hasPrecedingNegation(clause, m.index)) return false;
      }
    }
  }

  // 3. Global bot status consistency (keep BotGlobal separate from per-chat IA status!)
  const pauseAct = actions.find(a => a && a.type === 'toggle_bot_pause');
  if (ws && (pauseAct || botOutcome?.action === 'inspect_status')) {
    const globalPaused = pauseAct ? Boolean(pauseAct.paused) : Boolean(ws.botPaused);
    const aiEnabled = ws.aiAttendant?.enabled !== false;
    if (pauseAct) {
      if (globalPaused && !/\b(?:paus\w*|par(?:ei|ad\w*)|deslig\w*|desativ\w*|manual|sem\s+respostas?\s+automaticas?)\b/.test(norm)) {
        return false;
      }
      if (!globalPaused && !/\b(?:ativ\w*|reativ\w*|retom\w*|despaus\w*|volt\w*|ligad\w*|normal)\b/.test(norm)) {
        return false;
      }
    }
    const activeClaimRe = /\b(?:global_ativo|bot(?:\s+global)?\s+(?:ja\s+|esta\s+|segue\s+|continua\s+|ficou\s+)?(?:ativ\w*|ligad\w*|retomad\w*|normal|respondendo\s+automaticamente|atendendo\s+automaticamente))\b/g;
    const pausedClaimRe = /\b(?:global_pausado|bot(?:\s+global)?\s+(?:ja\s+|esta\s+|segue\s+|continua\s+|ficou\s+)?(?:pausad\w*|desligad\w*|desativad\w*))\b/g;
    for (const clause of clauses) {
      if (isHistoricalOrHypotheticalClause(clause)) continue;
      if (globalPaused) {
        let m;
        activeClaimRe.lastIndex = 0;
        while ((m = activeClaimRe.exec(clause)) !== null) {
          if (!hasPrecedingNegation(clause, m.index)) return false;
        }
      } else if (aiEnabled) {
        let m;
        pausedClaimRe.lastIndex = 0;
        while ((m = pausedClaimRe.exec(clause)) !== null) {
          if (!hasPrecedingNegation(clause, m.index)) return false;
        }
      }
    }
  }

  // 4. Preserve exact order numbers, prices, paused-SKU warnings, and target names
  for (const a of actions) {
    if (!a) continue;
    if (a.type === 'update_order_status' && a.orderNumber) {
      const num = parseInt(String(a.orderNumber), 10);
      if (Number.isFinite(num) && num > 0) {
        const orderNumRe = new RegExp(`(?:#|pedido\\s*#?\\s*|n[º°o.]?\\s*)0*${num}(?!\\d)|\\b0*${num}\\b`, 'i');
        if (!orderNumRe.test(candidate)) return false;
      }
    }
    if (a.type === 'update_product_price') {
      if (a.price && fallback.includes(a.price)) {
        const dot = a.price.replace(',', '.');
        if (!candidate.includes(a.price) && !candidate.includes(dot)) return false;
      }
      if (a.pixPrice && fallback.includes(a.pixPrice)) {
        const dot = a.pixPrice.replace(',', '.');
        if (!candidate.includes(a.pixPrice) && !candidate.includes(dot)) return false;
      }
      if (a.paused && !/\b(?:pausad\w*|inativ\w*|ocult\w*|desativad\w*)\b/.test(norm)) {
        return false;
      }
    }
    if (['send_message', 'send_product', 'toggle_chat_ai'].includes(a.type) && a.targetName) {
      const words = normalizeSearchText(a.targetName).split(/\s+/).filter(w => w.length >= 3 && !TARGET_FILLER_STOPWORDS.has(w));
      const digits = String(a.phone || '').replace(/\D/g, '');
      const hasName = words.length > 0 && words.some(w => norm.includes(w));
      const hasDigits = digits.length >= 4 && candidate.replace(/\D/g, '').includes(digits.slice(-4));
      if ((words.length > 0 || digits.length >= 4) && !hasName && !hasDigits) return false;
    }
  }

  // 5. Preserve matched target names on inspect_status
  const inspectedTargets = botOutcome?.inspectMeta?.targetCandidates;
  if (botOutcome?.action === 'inspect_status' && Array.isArray(inspectedTargets) && inspectedTargets.length > 0) {
    const mentionsAny = inspectedTargets.some(t => {
      const words = normalizeSearchText(t?.name || '').split(/\s+/).filter(w => w.length >= 3 && !TARGET_FILLER_STOPWORDS.has(w));
      const digits = String(t?.phone || '').replace(/\D/g, '');
      return words.some(w => norm.includes(w)) || (digits.length >= 4 && candidate.replace(/\D/g, '').includes(digits.slice(-4)));
    });
    if (!mentionsAny) return false;
  }

  return true;
}

async function runClaraSynthesis({ apiKey, question, botOutcome, executedActions = [], ws = null, userId = '' }) {
  const fallback = String(botOutcome?.replyToClara || '').trim();
  const wa = ws ? isWhatsAppReady(ws, userId) : { ready: false, qrConnected: false, metaReady: false };
  const botGlobalNow = ws
    ? (ws.botPaused ? 'PAUSADO' : (ws.aiAttendant?.enabled === false ? 'IA_DESATIVADA' : 'ATIVO'))
    : 'DESCONHECIDO';
  const noEmoji = hasEmojiForbidden(ws?.business?.dontRules);

  try {
    const synthRes = await callGroqChat({
      apiKey,
      messages: [
        {
          role: 'system',
          content: [
            'Você é a Clara, assistente de confiança do dono no painel Eternity Arcana IA.',
            'Responda em português do Brasil natural, direto e acolhedor (1 a 3 frases curtas, ou tópicos enxutos apenas se houver vários dados de status). Sem tom robótico e NUNCA retorne JSON.',
            'REGRAS DE VERDADE ABSOLUTA:',
            '- Use SOMENTE fatos reais do resultado verificado e das ações executadas; nunca invente IDs, telefones, preços, estoque ou prazos.',
            '- Diferencie claramente BotGlobal (respostas automáticas gerais) de IA pausada em uma conversa específica.',
            '- Preserve exatamente números de pedido (#N), valores em R$, contagens e nomes de contato/produto.',
            '- Se notifyWhatsApp/resolve_pending tiver waSent:false, avise claramente que o WhatsApp NÃO foi notificado e diga o motivo.',
            '- Se executedActions estiver vazio, nunca diga que enviou mensagem, cancelou pedido ou alterou algo.',
            noEmoji ? '- NÃO use emojis.' : ''
          ].filter(Boolean).join('\n')
        },
        {
          role: 'user',
          content: `Pedido do dono: "${question}"\nEstado real agora: BotGlobal=${botGlobalNow} | WhatsApp=${wa.ready ? (wa.qrConnected ? 'conectado (QR)' : 'conectado (Meta)') : 'desconectado'}\nResultado (${botOutcome.decision}): ${fallback}\nAções executadas: ${JSON.stringify(executedActions)}`
        }
      ],
      temperature: 0.35,
      maxTokens: 380
    });
    const cleaned = stripEmojisIfNeeded(String(synthRes?.text || '').trim(), noEmoji);
    if (!isSynthesisFactuallySafe(cleaned, { botOutcome, executedActions, ws })) {
      return fallback;
    }
    return cleaned;
  } catch (_) {
    return fallback;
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

  const limits = getClaraContextLimits();
  const snapshot = buildWorkspaceSnapshot(ws, userId, activeChatId);
  const pendingState = getPendingState(userId);
  const dialogTrace = [];
  let executedActions = [];

  const compactPending = pendingState ? {
    action: pendingState.action || '',
    targetConvId: pendingState.targetConvId || '',
    draftMessage: pendingState.draftMessage ? String(pendingState.draftMessage).slice(0, 120) : '',
    awaitingSendConfirm: Boolean(pendingState.awaitingSendConfirm),
    awaitingTargetConfirm: Boolean(pendingState.awaitingTargetConfirm),
    awaitingPauseConfirm: Boolean(pendingState.awaitingPauseConfirm),
    candidates: (pendingState.targetCandidates || []).slice(0, 4).map(c => c.name || c.customerName || c.convId),
    products: (pendingState.productCandidates || []).slice(0, 4).map(p => p.name || p.id)
  } : null;

  const claraSystemPrompt = `Você é a Clara, assistente e operadora do bot no painel Eternity Arcana IA ("${snapshot.businessName}", aba "${currentTab}").
Converse com o Bot Executor via "mode":"delegate_to_bot" para ações/confirmações, ou use "mode":"direct_answer" para dúvidas já respondíveis abaixo.
AÇÕES ("botDirective.action"):
- send_message(targetQuery|targetConvId|useActiveChat, messageText) — "useActiveChat":true para "ele"/"ela"/"esse cliente"
- send_product(targetQuery|targetConvId|useActiveChat, productQuery|productId)
- resolve_pending(targetQuery|targetConvId, decision=available|unavailable|faq_answer, price?, answerText?, createOrder?, qty?, paymentMethod?)
- toggle_bot_pause(paused:bool) | toggle_chat_ai(targetQuery|targetConvId|useActiveChat, aiPaused:bool)
- teach_memory(learnedKind=faq|stock, learnedQuestion|learnedItem, learnedAnswer|learnedAvailable, price?) | forget_memory(memoryIndex|memoryId|memoryQuery)
- update_order_status(orderNumber|orderId|targetQuery, orderStatus=novo|preparando|saiu_entrega|concluido|cancelado, notifyWhatsApp?)
- toggle_client_convenio(clientId|targetQuery, convenioActive:bool) | update_product_price(productQuery|productId, newPrice?, newPixPrice?)
- cancel_pending (cancela rascunho/confirmação pendente) | inspect_status (consulta ao vivo, sem criar pendência)

REGRAS CRÍTICAS:
- Novo nome/telefone ≠ contexto pendente: preencha "targetQuery" e deixe "targetConvId":"" (NUNCA reaproveite targetConvId antigo!).
- Entenda erros/abreviações do dono ("convenho"=convênio, "piks"=pix, "msg"/"zap"=mensagem, "tnho"/"n tenho", "vlor"/"prço", "peddo"/"ped", "esqecer", "pausa o bot"/"retoma"/"despausa", "heinekn", "skoll", "brama", "giovana", "eli").
- Se houver ambiguidade ou descrição vaga (ex.: "joao" com >1 contato, "heineken lata" com várias versões, "cara da agua", "quem pediu cerveja"), deixe "targetConvId":"", "useActiveChat":false e IDs vazios; ponha só o termo em "targetQuery"/"productQuery" para o Bot confirmar!
- "cancela aquilo"/"esquece"/"deixa quieto": se houver CONTEXTO PENDENTE use "cancel_pending" (ou "clearPending":true); senão pergunte qual pedido (#). Nunca chute o último pedido!
- "pausa tudo"/"para tudo": esclareça o escopo (se é só pausar o bot global no WhatsApp) antes de agir; "pausa o bot" pode pausar direto.
- Português do Brasil natural, curto e honesto. Nunca invente dados.

ESTADO: WA=${snapshot.wa.ready ? `ON(${snapshot.wa.qrConnected ? 'QR' : 'Meta'}${snapshot.wa.phoneNumber ? ` +${snapshot.wa.phoneNumber}` : ''})` : 'OFF'} | BotGlobal=${snapshot.botPaused ? 'PAUSADO' : (snapshot.aiAttendantEnabled ? 'ATIVO' : 'IA_DESATIVADA')} (send_message funciona mesmo pausado)
Produtos: ${snapshot.productsSummary.activeCount} ativos, ${snapshot.productsSummary.inactiveCount} paus., ${snapshot.productsSummary.unpricedCount} s/preço, ${snapshot.productsSummary.soldOutCount} esgot.${snapshot.productsSummary.sample.length ? ` | Ex: ${snapshot.productsSummary.sample.slice(0, limits.productSample).map(p => `${p.name}(R$${p.price || '?'})`).join(', ')}` : ''}
Clientes/Convênio: ${snapshot.clientsSummary.total}(${snapshot.clientsSummary.convenioActiveCount} at., ${snapshot.clientsSummary.convenioInactiveCount} inat.) | Dív:R$${formatBrMoneyShort(snapshot.clientsSummary.totalDebt)}${snapshot.clientsSummary.topDebtors.length ? ` | Top: ${snapshot.clientsSummary.topDebtors.slice(0, 4).map(d => `${d.name}(R$${formatBrMoneyShort(d.debtBalance)}${d.convenioActive ? '' : ',INAT'})`).join(', ')}` : ''}
Memória(${snapshot.learnedFaqCount}): ${snapshot.learnedFaq.length ? snapshot.learnedFaq.slice(-limits.faqLimit).map(m => `#${m.index} ${m.label}->${m.value}`).join(' | ') : '(vazia)'}
Ignorados(${snapshot.ignoredPhonesCount}): ${snapshot.ignoredPhones.length ? snapshot.ignoredPhones.slice(0, 10).map(i => `${i.phone}${i.label ? `(${i.label})` : ''}`).join(', ') : '(nenhum)'}
Pendências<12h(${snapshot.pendingChecks.length}): ${snapshot.pendingChecks.length ? snapshot.pendingChecks.map(p => `#${p.code}[${p.convId}] ${p.customerName}(${p.customerPhone}):"${p.itemName}"`).join(' | ') : '(nenhuma)'}
Conversas(${snapshot.conversations.length}): ${snapshot.conversations.length ? snapshot.conversations.slice(0, limits.convLimit).map(c => `[${c.id}]${c.isOpenInScreen ? '[ABERTA]' : ''} ${c.name}(${c.phone}) ${c.leadStatus}${c.aiPaused ? '[IA_CHAT_OFF]' : ''}${c.unreadCount ? `[${c.unreadCount}nl]` : ''}${c.hasPending ? `[PEND:${c.pendingItem}]` : ''}`).join(' ; ') : '(nenhuma)'}
Pedidos(${snapshot.ordersCount}): ${snapshot.recentOrders.length ? snapshot.recentOrders.slice(0, limits.orderLimit).map(o => `#${String(o.num || 1).padStart(3, '0')} ${o.customer} R$${formatBrMoneyShort(o.total)}(${o.payment})[${o.status}]`).join(' ; ') : '(nenhum)'}${compactPending ? `\nPENDENTE: ${JSON.stringify(compactPending)}` : ''}

JSON EXATO:
{"analysis":"","mode":"direct_answer|delegate_to_bot","answer":"","clearPending":false,"claraMessageToBot":"","botDirective":null|{"action":"","targetConvId":"","targetQuery":"","useActiveChat":false,"messageText":"","productId":"","productQuery":"","newPrice":"","newPixPrice":"","decision":"","price":"","answerText":"","createOrder":false,"qty":null,"paymentMethod":"","paused":null,"aiPaused":null,"learnedKind":"faq","learnedQuestion":"","learnedAnswer":"","learnedItem":"","learnedAvailable":null,"memoryIndex":null,"memoryId":"","memoryQuery":"","orderId":"","orderNumber":null,"orderStatus":"","notifyWhatsApp":false,"clientId":"","convenioActive":null}}`;

  let claraPlan;
  try {
    const res = await callGroqChat({
      apiKey: ws.apiKeys?.groqKey,
      messages: [
        { role: 'system', content: claraSystemPrompt },
        ...sanitizeHistory(history, limits.historyLimit),
        { role: 'user', content: String(question).trim() }
      ],
      temperature: 0.3,
      maxTokens: 700,
      jsonMode: true
    });
    claraPlan = extractSafeJsonObject(res.text);
  } catch (err) {
    // Minimal deterministic fallback for simple direct operational commands even if LLM is down
    const qNorm = normalizeSearchText(question);
    const hasNegation = CLARA_NEGATION_RE.test(qNorm);
    const isOfflinePause = /\b(pausa+|pausar|desliga|desligar)\s+(o\s+)?bot\b/.test(qNorm)
      || /^(?:(?:pode|pfv|pf)\s+)?(?:para|parar)\s+(o\s+)?bot\b/.test(qNorm)
      || /^(?:pausa+|pausar)$/.test(qNorm);
    const isOfflineResume = /\b(retoma+|retomar|despausa+|despausar|ativa+|ativar|volta|voltar|liga|ligar|reativa+|reativar)\s+(o\s+)?bot\b/.test(qNorm)
      || /^(?:despausa+|despausar|retoma+|retomar|ativa+|ativar)$/.test(qNorm);
    if (pendingState && isCancelDraftCue(question)) {
      setPendingState(userId, null);
      return {
        answer: 'Beleza! Cancelei a ação pendente — nada foi enviado nem alterado.',
        dialogTrace: [
          { speaker: 'clara', text: 'Bot, cancela a ação pendente.' },
          { speaker: 'bot', text: 'Cancelado!', decision: 'executed' }
        ],
        executedActions: [{ type: 'cancel_pending', ok: true }],
        pendingClarification: false,
        workspace: loadDB().workspaces?.[userId] || null
      };
    }
    if (!hasNegation && isOfflinePause) {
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
    if (!hasNegation && isOfflineResume) {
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
      answer: 'Oi! Eu sou a Clara. Consigo tirar dúvidas e operar o bot direto por aqui (enviar mensagens, mandar produtos, responder pendências, alterar status de pedidos, preços, convênio, memória e pausar/retomar). Só tive uma instabilidade rápida na IA — pode repetir o pedido?',
      dialogTrace: [],
      executedActions: [],
      pendingClarification: false,
      workspace: loadDB().workspaces?.[userId] || null
    };
  }

  if (claraPlan.mode !== 'delegate_to_bot' || !claraPlan.botDirective) {
    if (claraPlan.clearPending || (pendingState && isCancelDraftCue(question))) {
      setPendingState(userId, null);
    }
    return {
      answer: String(claraPlan.answer || 'Estou aqui! Pode me perguntar ou me pedir para operar o bot direto por aqui.').trim(),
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

  // Step 3: Natural LLM synthesis with exact facts grounded & deterministic fallback on error/fact-drop
  let finalAnswer = botOutcome.replyToClara;
  if (!botOutcome.skipSynthesis) {
    const freshWs = loadDB().workspaces?.[userId] || currentWs;
    finalAnswer = await runClaraSynthesis({
      apiKey: ws.apiKeys?.groqKey,
      question,
      botOutcome,
      executedActions,
      ws: freshWs,
      userId
    });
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
  buildOrderStatusWhatsAppMessage,
  getClaraContextLimits,
  isSynthesisFactuallySafe,
  phonesMatchBR,
  isFreshAwaitingOwnerCheck,
  isLongOrSensitiveMessage
};
