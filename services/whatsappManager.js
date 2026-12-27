const fs = require('fs');
const path = require('path');
const { AsyncLocalStorage } = require('async_hooks');
const QRCode = require('qrcode');
const pino = require('pino');

const { DATA_DIR, MAX_ACTIVE_CONV_MESSAGES, MAX_LEARNED_FAQ, pruneEphemeralData, loadDB, saveDB, addActivityLog } = require('./db');
const { transcribeAudioBuffer, generateAssistantReply, formatProductCardCaption, findOrderItemCatalogMatch } = require('./aiEngine');
const catalogSearch = require('./catalogSearch');
const {
  isSuspiciousStockItemLabel,
  parseMoneyVal,
  canonicalizeQueryTokens,
  getDistinctiveQueryTokens
} = catalogSearch;
const {
  hasEmojiForbidden,
  phonesMatchBR,
  GROUPED_PHOTO_PROMISE_RE,
  stripEmojisPreserveLines,
  normalizeSearchText,
  fuzzyTokenMatch
} = require('./textMatcher');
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

// Per-conversation async mutex queues to serialize concurrent bursts from the same chat
const conversationQueues = new Map();
const heldQueueKeysAls = new AsyncLocalStorage();
const MAX_STORED_PRODUCT_CARDS = 12;

// Burst coalescing & human-grade UX pacing defaults (configurable via env)
const DEFAULT_BURST_DEBOUNCE_MS = 1800;
const DEFAULT_BURST_MAX_WAIT_MS = 5000;
const DEFAULT_PHOTO_PACING_MS = 550;
const DEFAULT_TYPING_REFRESH_MS = 8000;

function readNonNegativeIntEnv(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return Math.floor(n);
}

function resolveMsOption(val, fallback) {
  const raw = typeof val === 'function' ? val() : val;
  if (raw === undefined || raw === null || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return Math.floor(n);
}

function shouldBypassBurstDebounce({ details = null, text = '', isFromOwner = false, isSimulation = false, debounceMs = DEFAULT_BURST_DEBOUNCE_MS } = {}) {
  if (resolveMsOption(debounceMs, DEFAULT_BURST_DEBOUNCE_MS) === 0) return true;
  if (isSimulation || isFromOwner) return true;
  if (details && details.kind && details.kind !== 'text') return true;
  const trimmed = String(text || details?.rawCaption || details?.text || '').trim();
  if (!trimmed) return true;
  if (/^#\s*\d+\b/.test(trimmed)) return true;
  if (/^(?:resp|responder|responda)\b(?:\s*#\s*\d+\b)?/i.test(trimmed)) return true;
  if (/^r\s*#\s*\d+\b/i.test(trimmed)) return true;
  return false;
}

function createBurstCoalescer({
  debounceMs = DEFAULT_BURST_DEBOUNCE_MS,
  maxWaitMs = DEFAULT_BURST_MAX_WAIT_MS,
  onFlush,
  now = () => Date.now()
} = {}) {
  if (typeof onFlush !== 'function') {
    throw new TypeError('createBurstCoalescer requires an onFlush callback');
  }
  const pending = new Map();

  const flush = (rawKey) => {
    const key = String(rawKey || 'default');
    const entry = pending.get(key);
    if (!entry) return Promise.resolve(null);
    pending.delete(key);
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    let promise;
    try {
      promise = Promise.resolve(onFlush(key, entry.items));
    } catch (err) {
      promise = Promise.reject(err);
    }
    promise.then(
      (res) => { for (const w of entry.waiters) w.resolve(res); },
      (err) => { for (const w of entry.waiters) w.reject(err); }
    );
    return promise;
  };

  const enqueue = (rawKey, item) => {
    const key = String(rawKey || 'default');
    const effDebounce = resolveMsOption(debounceMs, DEFAULT_BURST_DEBOUNCE_MS);
    const effMaxWait = resolveMsOption(maxWaitMs, DEFAULT_BURST_MAX_WAIT_MS);

    if (effDebounce === 0) {
      const existing = pending.get(key);
      if (existing) {
        existing.items.push(item);
        return flush(key);
      }
      try {
        return Promise.resolve(onFlush(key, [item]));
      } catch (err) {
        return Promise.reject(err);
      }
    }

    const ts = now();
    let entry = pending.get(key);
    if (!entry) {
      entry = {
        items: [],
        firstAt: ts,
        timer: null,
        waiters: []
      };
      pending.set(key, entry);
    } else if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }

    entry.items.push(item);

    const waiterPromise = new Promise((resolve, reject) => {
      entry.waiters.push({ resolve, reject });
    });

    const elapsed = Math.max(0, ts - entry.firstAt);
    if (effMaxWait > 0 && elapsed >= effMaxWait) {
      flush(key);
      return waiterPromise;
    }

    const waitMs = effMaxWait > 0
      ? Math.min(effDebounce, Math.max(0, effMaxWait - elapsed))
      : effDebounce;

    entry.timer = setTimeout(() => {
      flush(key);
    }, waitMs);

    return waiterPromise;
  };

  const flushAll = () => {
    const keys = Array.from(pending.keys());
    return Promise.allSettled(keys.map(k => flush(k)));
  };

  const cancel = (rawKey) => {
    const key = String(rawKey || 'default');
    const entry = pending.get(key);
    if (!entry) return false;
    pending.delete(key);
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    for (const w of entry.waiters) w.resolve(null);
    return true;
  };

  return {
    enqueue,
    flush,
    flushAll,
    cancel,
    hasPending: (rawKey) => pending.has(String(rawKey || 'default')),
    pendingSize: () => pending.size
  };
}

async function safeSendPresenceUpdate(sock, state, remoteJid) {
  if (!sock || typeof sock.sendPresenceUpdate !== 'function' || !remoteJid) return false;
  try {
    await sock.sendPresenceUpdate(state, remoteJid);
    return true;
  } catch (_) {
    return false;
  }
}

async function withTypingPresence(sock, remoteJid, workFn, { refreshMs = DEFAULT_TYPING_REFRESH_MS } = {}) {
  const canSend = Boolean(sock && typeof sock.sendPresenceUpdate === 'function' && remoteJid);
  if (!canSend) {
    return workFn();
  }
  await safeSendPresenceUpdate(sock, 'composing', remoteJid);
  let interval = null;
  if (refreshMs > 0) {
    interval = setInterval(() => {
      safeSendPresenceUpdate(sock, 'composing', remoteJid).catch(() => {});
    }, refreshMs);
    if (typeof interval.unref === 'function') interval.unref();
  }
  try {
    return await workFn();
  } finally {
    if (interval) {
      clearInterval(interval);
      interval = null;
    }
    await safeSendPresenceUpdate(sock, 'paused', remoteJid);
  }
}

const incomingBurstCoalescer = createBurstCoalescer({
  debounceMs: () => readNonNegativeIntEnv('WA_BURST_DEBOUNCE_MS', DEFAULT_BURST_DEBOUNCE_MS),
  maxWaitMs: () => readNonNegativeIntEnv('WA_BURST_MAX_WAIT_MS', DEFAULT_BURST_MAX_WAIT_MS),
  onFlush: (burstKey, items) => enqueueConversationTask(burstKey, () => flushCustomerTextBurst(items))
});

// Recent bot-sent WhatsApp message IDs (waMsgId -> expiry ms) to suppress Baileys fromMe echoes
const SENT_WA_ID_TTL_MS = 5 * 60 * 1000;
const recentlySentWaIds = new Map();

// Bounded in-memory caches for Baileys retries & getMessage support
const MAX_RECENT_WA_MESSAGES = 300;
const recentWaMessages = new Map();

// Bounded Baileys LID (@lid) -> Phone Number JID (@s.whatsapp.net) LRU map
const MAX_LID_MAP_ENTRIES = 500;
const MAX_MEM_LID_MAP_ENTRIES = 2000;
const lidToPnMap = new Map();

// Debounced per-workspace lidMap persistence queues (multi-tenant safe)
const pendingLidPersistQueues = new Map();
const pendingLidPersistTimers = new Map();

// Pending owner check TTL (12 hours for both awaiting_owner and owner_confirmed)
const PENDING_CHECK_TTL_MS = 12 * 60 * 60 * 1000;
const MAX_RESOLVED_CHECK_HISTORY = 10;

// Meta Cloud API fetch timeout
const META_TIMEOUT_MS = 20000;

// Baileys reconnect limits (exponential backoff + jitter)
const MAX_RECONNECT_ATTEMPTS = 8;
const RECONNECT_BASE_MS = 2000;
const RECONNECT_MAX_MS = 60000;

// Scheduler guard (prevents overlapping ticks & duplicate intervals)
let schedulerTimer = null;
let isSchedulerRunning = false;

function setLruEntry(map, key, value, maxEntries) {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > maxEntries) {
    const oldestKey = map.keys().next().value;
    if (oldestKey === undefined) break;
    map.delete(oldestKey);
  }
}

function getLruEntry(map, key) {
  if (!map.has(key)) return undefined;
  const val = map.get(key);
  map.delete(key);
  map.set(key, val);
  return val;
}

function createBoundedRetryCache(maxEntries = 1000) {
  const store = new Map();
  return {
    get(key) {
      return getLruEntry(store, String(key));
    },
    set(key, value) {
      setLruEntry(store, String(key), value, maxEntries);
    },
    del(key) {
      store.delete(String(key));
    },
    flushAll() {
      store.clear();
    }
  };
}

function rememberSentMessageProto(sentInfo) {
  const id = String(sentInfo?.key?.id || '').trim();
  const message = sentInfo?.message;
  if (!id || !message) return;
  setLruEntry(recentWaMessages, id, message, MAX_RECENT_WA_MESSAGES);
}

function enqueueConversationTask(key, taskFn) {
  const lockKey = String(key || 'default');
  const held = heldQueueKeysAls.getStore();
  if (held && held.has(lockKey)) {
    return Promise.resolve().then(taskFn);
  }
  const prev = conversationQueues.get(lockKey) || Promise.resolve();
  const runTask = () => {
    const nextHeld = new Set(held || []);
    nextHeld.add(lockKey);
    return heldQueueKeysAls.run(nextHeld, taskFn);
  };
  const next = prev.then(runTask, runTask);
  const cleanup = next.then(() => {}, () => {}).then(() => {
    if (conversationQueues.get(lockKey) === cleanup) {
      conversationQueues.delete(lockKey);
    }
  });
  conversationQueues.set(lockKey, cleanup);
  return next;
}

function getCanonicalBrPhoneKey(raw = '') {
  const candidates = buildBrazilPhoneCandidates(raw);
  if (candidates.length === 0) return '';
  return candidates.sort((a, b) => a.length - b.length || a.localeCompare(b))[0];
}

function getConversationQueueKey(userId, { jid = '', lid = '', phone = '', ws = null } = {}) {
  const rawJid = String(jid || '').trim();
  const cleanLid = normalizeLid(lid || (rawJid.endsWith('@lid') ? rawJid : ''));
  let preferredPn = '';
  if (phone && !String(phone).toLowerCase().endsWith('@lid')) {
    preferredPn = String(phone);
  } else if (rawJid && rawJid.endsWith('@s.whatsapp.net')) {
    preferredPn = rawJid;
  } else if (cleanLid) {
    preferredPn = resolveLidToPn(cleanLid, ws) || '';
  } else if (rawJid && !rawJid.toLowerCase().endsWith('@lid')) {
    preferredPn = rawJid;
  }
  const canonPhone = preferredPn ? getCanonicalBrPhoneKey(preferredPn) : '';
  return `${userId}::${canonPhone || cleanLid || rawJid || 'default'}`;
}

function compactProductCard(p) {
  if (!p || typeof p !== 'object') return null;
  const id = p.id !== undefined && p.id !== null ? String(p.id).trim().slice(0, 120) : '';
  const name = p.name !== undefined && p.name !== null ? String(p.name).trim().slice(0, 200) : '';
  if (!id && !name) return null;
  const card = {
    id,
    name,
    price: p.price !== undefined && p.price !== null ? String(p.price).trim().slice(0, 60) : ''
  };
  const category = p.category !== undefined && p.category !== null ? String(p.category).trim().slice(0, 80) : '';
  if (category) card.category = category;
  const imageUrl = p.imageUrl !== undefined && p.imageUrl !== null ? String(p.imageUrl).trim().slice(0, 500) : '';
  if (imageUrl) card.imageUrl = imageUrl;
  return card;
}

function compactProductCards(list) {
  if (!Array.isArray(list) || list.length === 0) return [];
  const out = [];
  const seen = new Set();
  for (const raw of list) {
    const card = compactProductCard(raw);
    if (!card) continue;
    const key = card.id || normalizeSearchText(card.name);
    if (key && seen.has(key)) continue;
    if (key) seen.add(key);
    out.push(card);
    if (out.length >= MAX_STORED_PRODUCT_CARDS) break;
  }
  return out;
}

function pruneWorkspaceKeepingProductCards(ws, nowMs = Date.now()) {
  if (!ws || !Array.isArray(ws.conversations)) {
    return pruneEphemeralData(ws, nowMs);
  }
  // Defensively snapshot compact productCards across the active tail and re-attach after pruning
  // in case a mocked or legacy pruneEphemeralData omits productCards.
  const cardsByConvId = new Map();
  for (const conv of ws.conversations) {
    if (!conv || !Array.isArray(conv.messages)) continue;
    const tail = conv.messages.length > MAX_ACTIVE_CONV_MESSAGES
      ? conv.messages.slice(-MAX_ACTIVE_CONV_MESSAGES)
      : conv.messages;
    const entries = tail.map(m => {
      const cards = compactProductCards(m?.productCards);
      if (cards.length === 0) return null;
      return {
        sender: m.sender,
        text: String(m.text || '').slice(0, 2000),
        cards
      };
    });
    if (entries.some(Boolean)) {
      cardsByConvId.set(conv.id, entries);
    }
  }
  const changed = pruneEphemeralData(ws, nowMs);
  if (cardsByConvId.size > 0) {
    for (const conv of ws.conversations) {
      const entries = cardsByConvId.get(conv?.id);
      if (!entries || !Array.isArray(conv.messages)) continue;
      const offset = entries.length - conv.messages.length;
      if (offset < 0) continue;
      for (let i = 0; i < conv.messages.length; i++) {
        const entry = entries[i + offset];
        const msg = conv.messages[i];
        if (!entry || !msg || msg.sender !== entry.sender || String(msg.text || '').slice(0, 2000) !== entry.text) continue;
        if (!Array.isArray(msg.productCards) || msg.productCards.length === 0) {
          msg.productCards = entry.cards;
        }
      }
    }
  }
  return changed;
}

function isConfusionReactionMsg(raw = '') {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return false;
  if (typeof catalogSearch.isConfusionOrClarificationCue === 'function' && catalogSearch.isConfusionOrClarificationCue(trimmed)) {
    return true;
  }
  if (/^\?+$/.test(trimmed) || /^oi\s*\?+$/i.test(trimmed)) return true;
  const norm = normalizeSearchText(trimmed);
  if (!norm) return false;
  return /^(?:qu[eê]+|o\s*qu[eê]+|o\s*q|oq+|qq+|q|hein+|h[aã]n+|ahn+|hm+|como\s+assim|cm\s+assim|n(?:ao)?\s+entendi(?:\s+nada)?|nao\s+compreendi)$/.test(norm);
}

function isLaughterOrEmojiOnlyMsg(raw = '') {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return false;
  const norm = normalizeSearchText(trimmed);
  if (!norm) return true;
  if (typeof catalogSearch.isCourtesyOrAckMessage === 'function' && catalogSearch.isCourtesyOrAckMessage(trimmed)) {
    return true;
  }
  return /^(?:k{2,}|(?:ha){2,}|(?:he){2,}|(?:hi){2,}|(?:rs)+|(?:ks){2,}|(?:hua)+)(?:\s+(?:k{2,}|(?:ha){2,}|(?:he){2,}|(?:hi){2,}|(?:rs)+|(?:ks){2,}|(?:hua)+|blz|beleza|vlw|valeu|obg|obrigad[ao]|show|top|ok|tmj|flw))*$/.test(norm);
}

function isOrderCorrectionOrCancelMsg(raw = '') {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return false;
  const norm = normalizeSearchText(trimmed);
  if (!norm) return false;
  if (/\b(?:tira\s+(?:a\s+)?duvida|tira\s+gosto)\b/.test(norm) && !/\b(?:cancela|cancelar|deixa\s+quieto|mudei\s+de\s+ideia|na\s+verdade|na\s+vdd)\b/.test(norm)) {
    return false;
  }
  if (/\b(?:nao|n|num|nn|naum)\s+esquece\b/.test(norm) && !/\b(?:cancela|cancelar|deixa\s+quieto|mudei\s+de\s+ideia)\b/.test(norm)) {
    return false;
  }
  if (typeof catalogSearch.isOrderCorrectionOrCancelCue === 'function' && catalogSearch.isOrderCorrectionOrCancelCue(trimmed)) {
    return true;
  }
  if (/\b(?:deixa\s+quieto|deixa\s+pra\s+la|deixa\s+estar|mudei\s+de\s+ideia|cancela|cancelar|nao\s+quero\s+mais|n\s+quero\s+mais|desisti|desisto)\b/.test(norm)) {
    return true;
  }
  if (/(?<!nao\s)(?<!n\s)(?<!num\s)(?<!nn\s)(?<!naum\s)\besquece\b|(?<!nao\s)(?<!n\s)(?<!num\s)(?<!nn\s)(?<!naum\s)\besqueca\b/.test(norm)) {
    return true;
  }
  if (/\b(?:na\s+verdade|na\s+vdd|remove\s+(?:a|o|as|os|isso|essa|esse)|troca\s+(?:por|pela|pelo|a|o)|muda\s+(?:pra|para|a|o)|bota\s+so|poe\s+so|coloca\s+so|deixa\s+so)\b/.test(norm)) {
    return true;
  }
  if (/\btira\s+(?!duvida\b)(?:a|o|as|os|isso|essa|esse|um|uma|aquele|aquela)\b/.test(norm)) {
    return true;
  }
  if (/^(?:(?:quero|manda|bota|poe|coloca|deixa)\s+)?so\s+\d+(?:\s|$)/.test(norm)) {
    return true;
  }
  return false;
}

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

function persistLidMappingOnWorkspace(ws, cleanLid, pnJid) {
  if (!ws || !cleanLid || !pnJid) return false;
  if (!ws.whatsapp || typeof ws.whatsapp !== 'object') ws.whatsapp = {};
  if (!ws.whatsapp.lidMap || typeof ws.whatsapp.lidMap !== 'object' || Array.isArray(ws.whatsapp.lidMap)) {
    ws.whatsapp.lidMap = {};
  }
  const existingKeys = Object.keys(ws.whatsapp.lidMap);
  const alreadyLatest = ws.whatsapp.lidMap[cleanLid] === pnJid && existingKeys[existingKeys.length - 1] === cleanLid;
  if (alreadyLatest && existingKeys.length <= MAX_LID_MAP_ENTRIES) return false;

  const changedValue = ws.whatsapp.lidMap[cleanLid] !== pnJid;
  if (Object.prototype.hasOwnProperty.call(ws.whatsapp.lidMap, cleanLid)) {
    delete ws.whatsapp.lidMap[cleanLid];
  }
  ws.whatsapp.lidMap[cleanLid] = pnJid;

  const keysAfter = Object.keys(ws.whatsapp.lidMap);
  if (keysAfter.length > MAX_LID_MAP_ENTRIES) {
    const excess = keysAfter.length - MAX_LID_MAP_ENTRIES;
    for (let i = 0; i < excess; i++) {
      delete ws.whatsapp.lidMap[keysAfter[i]];
    }
  }
  return changedValue || keysAfter.length > MAX_LID_MAP_ENTRIES;
}

function queueLidPersist(userId, lid, pnJidOrPhone) {
  const uid = String(userId || '').trim();
  const cleanLid = normalizeLid(lid);
  const rawPn = String(pnJidOrPhone || '').trim();
  if (!uid || !cleanLid || !rawPn) return;
  const lowerPn = rawPn.toLowerCase();
  if (lowerPn.endsWith('@lid') || lowerPn.endsWith('@g.us') || lowerPn.endsWith('@newsletter') || lowerPn === 'status@broadcast') return;
  const cleanPn = normalizePhone(rawPn);
  if (!cleanPn || cleanPn === cleanLid.split('@')[0]) return;
  const pnJid = `${cleanPn}@s.whatsapp.net`;

  let q = pendingLidPersistQueues.get(uid);
  if (!q) {
    q = new Map();
    pendingLidPersistQueues.set(uid, q);
  }
  setLruEntry(q, cleanLid, pnJid, MAX_LID_MAP_ENTRIES);

  if (pendingLidPersistTimers.has(uid)) return;
  const timer = setTimeout(() => {
    pendingLidPersistTimers.delete(uid);
    const batch = pendingLidPersistQueues.get(uid);
    pendingLidPersistQueues.delete(uid);
    if (!batch || batch.size === 0) return;
    try {
      const db = loadDB();
      const ws = db.workspaces?.[uid];
      if (!ws) return;
      let changed = false;
      for (const [bLid, bPn] of batch.entries()) {
        if (persistLidMappingOnWorkspace(ws, bLid, bPn)) changed = true;
      }
      if (changed) saveDB(db);
    } catch (_) {}
  }, 2000);
  if (typeof timer.unref === 'function') timer.unref();
  pendingLidPersistTimers.set(uid, timer);
}

function registerLidMapping(lid, pnJidOrPhone, ws = null) {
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
  setLruEntry(lidToPnMap, cleanLid, pnJid, MAX_MEM_LID_MAP_ENTRIES);
  if (ws) {
    persistLidMappingOnWorkspace(ws, cleanLid, pnJid);
  }
  return pnJid;
}

function resolveLidToPn(lid, ws = null) {
  const cleanLid = normalizeLid(lid);
  if (!cleanLid) return '';

  // Prefer workspace-persisted lidMap first (survives restarts & isolates tenants)
  if (ws?.whatsapp?.lidMap && typeof ws.whatsapp.lidMap === 'object' && !Array.isArray(ws.whatsapp.lidMap)) {
    const persisted = ws.whatsapp.lidMap[cleanLid];
    if (persisted && typeof persisted === 'string' && persisted.endsWith('@s.whatsapp.net')) {
      setLruEntry(lidToPnMap, cleanLid, persisted, MAX_MEM_LID_MAP_ENTRIES);
      return persisted;
    }
  }

  const cached = getLruEntry(lidToPnMap, cleanLid);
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
      const registered = registerLidMapping(cleanLid, pnRaw, ws);
      if (registered) return registered;
    }
    const contactMatch = (ws.waContacts || []).find(c =>
      c && c.lid && normalizeLid(c.lid) === cleanLid && c.jid && String(c.jid).endsWith('@s.whatsapp.net')
    );
    if (contactMatch) {
      const registered = registerLidMapping(cleanLid, contactMatch.jid, ws);
      if (registered) return registered;
    }
  }
  return '';
}

function resolvePnToLids(pnJidOrPhone, ws = null) {
  const candidates = buildBrazilPhoneCandidates(pnJidOrPhone);
  if (candidates.length === 0) return [];
  const matches = new Set();
  for (const [mappedLid, mappedPn] of lidToPnMap.entries()) {
    const mappedDigits = normalizePhone(mappedPn);
    if (mappedDigits && candidates.includes(mappedDigits)) {
      matches.add(mappedLid);
    }
  }
  if (ws?.whatsapp?.lidMap && typeof ws.whatsapp.lidMap === 'object' && !Array.isArray(ws.whatsapp.lidMap)) {
    for (const [mappedLid, mappedPn] of Object.entries(ws.whatsapp.lidMap)) {
      const mappedDigits = normalizePhone(mappedPn);
      if (mappedDigits && candidates.includes(mappedDigits)) {
        matches.add(normalizeLid(mappedLid));
      }
    }
  }
  return Array.from(matches).filter(Boolean);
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
  if (raw.toLowerCase().endsWith('@lid')) {
    const mappedPn = resolveLidToPn(raw, ws);
    if (mappedPn) candidateStrings.add(mappedPn);
  }
  const resolvedRefs = Array.from(candidateStrings).filter(s => !s.toLowerCase().endsWith('@lid'));
  if (resolvedRefs.length === 0) return false;

  return list.some(item => {
    const storedPhone = typeof item === 'string' ? item : (item?.phone || '');
    if (!storedPhone) return false;
    return resolvedRefs.some(ref => phonesMatchBR(storedPhone, ref));
  });
}

function messageTimestampToIso(ts) {
  return new Date(toUnixSecondsTimestamp(ts) * 1000).toISOString();
}

function unwrapMessageContent(messageObj, maxDepth = 5) {
  let cur = messageObj;
  let depth = 0;
  while (cur && typeof cur === 'object' && depth < maxDepth) {
    if (cur.ephemeralMessage?.message) {
      cur = cur.ephemeralMessage.message;
    } else if (cur.viewOnceMessage?.message) {
      cur = cur.viewOnceMessage.message;
    } else if (cur.viewOnceMessageV2?.message) {
      cur = cur.viewOnceMessageV2.message;
    } else if (cur.viewOnceMessageV2Extension?.message) {
      cur = cur.viewOnceMessageV2Extension.message;
    } else if (cur.documentWithCaptionMessage?.message) {
      cur = cur.documentWithCaptionMessage.message;
    } else if (cur.editedMessage?.message?.protocolMessage?.editedMessage) {
      cur = cur.editedMessage.message.protocolMessage.editedMessage;
    } else {
      break;
    }
    depth++;
  }
  return cur || null;
}

function extractQuotedStanzaId(msg) {
  if (!msg || typeof msg !== 'object') return '';
  const holders = [
    msg.extendedTextMessage,
    msg.imageMessage,
    msg.videoMessage,
    msg.documentMessage,
    msg.audioMessage,
    msg.stickerMessage,
    msg.locationMessage,
    msg.contactMessage
  ];
  for (const h of holders) {
    if (h?.contextInfo?.stanzaId) return String(h.contextInfo.stanzaId);
  }
  return '';
}

function extractMessageDetails(messageObj) {
  const m = unwrapMessageContent(messageObj);
  if (!m || typeof m !== 'object') {
    return { kind: 'other', text: '', rawCaption: '', hasRealText: false, audioMessage: null, quotedStanzaId: '' };
  }
  const quotedStanzaId = extractQuotedStanzaId(m);

  if (typeof m.conversation === 'string' && m.conversation.trim()) {
    const txt = m.conversation.trim();
    return { kind: 'text', text: m.conversation, rawCaption: txt, hasRealText: true, audioMessage: null, quotedStanzaId };
  }
  if (m.extendedTextMessage?.text !== undefined && String(m.extendedTextMessage.text).trim()) {
    const txt = String(m.extendedTextMessage.text);
    return { kind: 'text', text: txt, rawCaption: txt.trim(), hasRealText: true, audioMessage: null, quotedStanzaId };
  }
  if (m.audioMessage) {
    return { kind: 'audio', text: 'Áudio recebido', rawCaption: '', hasRealText: false, audioMessage: m.audioMessage, quotedStanzaId };
  }
  if (m.imageMessage) {
    const caption = String(m.imageMessage.caption || '').trim();
    return {
      kind: 'image',
      text: caption || 'Imagem recebida',
      rawCaption: caption,
      hasRealText: Boolean(caption),
      audioMessage: null,
      quotedStanzaId
    };
  }
  if (m.videoMessage) {
    const caption = String(m.videoMessage.caption || '').trim();
    return {
      kind: 'video',
      text: caption || 'Vídeo recebido',
      rawCaption: caption,
      hasRealText: Boolean(caption),
      audioMessage: null,
      quotedStanzaId
    };
  }
  if (m.documentMessage) {
    const caption = String(m.documentMessage.caption || '').trim();
    const fileName = String(m.documentMessage.fileName || '').trim();
    return {
      kind: 'document',
      text: caption || (fileName ? `Documento: ${fileName}` : 'Documento recebido'),
      rawCaption: caption,
      hasRealText: Boolean(caption),
      audioMessage: null,
      quotedStanzaId
    };
  }
  if (m.stickerMessage) {
    return { kind: 'sticker', text: 'Figurinha recebida', rawCaption: '', hasRealText: false, audioMessage: null, quotedStanzaId };
  }
  if (m.locationMessage || m.liveLocationMessage) {
    const loc = m.locationMessage || m.liveLocationMessage;
    const label = [loc.name, loc.address].filter(Boolean).join(' — ');
    const coords = (typeof loc.degreesLatitude === 'number' && typeof loc.degreesLongitude === 'number')
      ? `${loc.degreesLatitude.toFixed(5)}, ${loc.degreesLongitude.toFixed(5)}`
      : '';
    const locText = label
      ? `Localização recebida: ${label}`
      : (coords ? `Localização recebida (${coords})` : 'Localização recebida');
    return { kind: 'location', text: locText, rawCaption: '', hasRealText: false, audioMessage: null, quotedStanzaId };
  }
  if (m.contactMessage) {
    const displayName = String(m.contactMessage.displayName || '').trim();
    return {
      kind: 'contact',
      text: displayName ? `Contato recebido: ${displayName}` : 'Contato recebido',
      rawCaption: '',
      hasRealText: false,
      audioMessage: null,
      quotedStanzaId
    };
  }
  if (m.contactsArrayMessage) {
    const names = (Array.isArray(m.contactsArrayMessage.contacts) ? m.contactsArrayMessage.contacts : [])
      .map(c => String(c?.displayName || '').trim())
      .filter(Boolean)
      .slice(0, 5);
    return {
      kind: 'contact',
      text: names.length > 0 ? `Contatos recebidos: ${names.join(', ')}` : 'Contatos recebidos',
      rawCaption: '',
      hasRealText: false,
      audioMessage: null,
      quotedStanzaId
    };
  }

  return { kind: 'other', text: '', rawCaption: '', hasRealText: false, audioMessage: null, quotedStanzaId };
}

function extractMessageText(messageObj) {
  return extractMessageDetails(messageObj).text;
}

function upsertContactInWorkspace(ws, { jid = '', phone = '', name = '', notify = '', verifiedName = '', avatarUrl = '', lid = '' }) {
  // Keep @lid <-> PN mapping bounded in RAM + ws.whatsapp.lidMap (max 500 entries); DO NOT dump phonebook contacts into DB
  const cleanLid = normalizeLid(lid || (String(jid || '').endsWith('@lid') ? jid : ''));
  if (cleanLid && String(jid || '').endsWith('@s.whatsapp.net')) {
    registerLidMapping(cleanLid, jid, ws);
  } else if (cleanLid && phone) {
    registerLidMapping(cleanLid, phone, ws);
  }
  return null;
}

function isPendingCheckExpired(check, nowMs = Date.now()) {
  if (!check || typeof check !== 'object') return false;
  if (check.status !== 'awaiting_owner' && check.status !== 'owner_confirmed') return false;
  const tsStr = check.status === 'owner_confirmed'
    ? (check.resolvedAt || check.askedAt)
    : check.askedAt;
  if (!tsStr) return false;
  const tsMs = new Date(tsStr).getTime();
  if (!Number.isFinite(tsMs) || tsMs <= 0) return false;
  return (nowMs - tsMs) > PENDING_CHECK_TTL_MS;
}

function getPendingCheckIdentity(check) {
  if (!check || typeof check !== 'object') return '';
  if (check.code !== undefined && check.code !== null && check.code !== '') {
    return `code:${Number(check.code)}`;
  }
  return `legacy:${check.kind || 'stock'}:${normalizeSearchText(check.itemName || '')}:${check.askedAt || ''}`;
}

function getConvPendingChecks(conv) {
  const crm = conv?.crm;
  if (!crm || typeof crm !== 'object') return [];
  const seen = new Set();
  const list = [];
  if (Array.isArray(crm.pendingChecks)) {
    for (const item of crm.pendingChecks) {
      if (!item || typeof item !== 'object') continue;
      const key = getPendingCheckIdentity(item);
      if (seen.has(key)) continue;
      seen.add(key);
      list.push(item);
    }
  }
  if (crm.pendingStockCheck && typeof crm.pendingStockCheck === 'object') {
    const key = getPendingCheckIdentity(crm.pendingStockCheck);
    if (!seen.has(key)) {
      list.push(crm.pendingStockCheck);
    }
  }
  return list;
}

function syncConvPendingStockCheckMirror(conv) {
  if (!conv) return;
  if (!conv.crm || typeof conv.crm !== 'object') conv.crm = {};
  const allChecks = getConvPendingChecks(conv);
  const activeAwaiting = allChecks
    .filter(c => c.status === 'awaiting_owner')
    .sort((a, b) => new Date(b.askedAt || 0).getTime() - new Date(a.askedAt || 0).getTime());
  const activeConfirmed = allChecks
    .filter(c => c.status === 'owner_confirmed')
    .sort((a, b) => new Date(b.resolvedAt || b.askedAt || 0).getTime() - new Date(a.resolvedAt || a.askedAt || 0).getTime());
  const resolvedHistory = allChecks
    .filter(c => c.status !== 'awaiting_owner' && c.status !== 'owner_confirmed' && c.status !== 'answered')
    .sort((a, b) => new Date(b.orderedAt || b.resolvedAt || b.askedAt || 0).getTime() - new Date(a.orderedAt || a.resolvedAt || a.askedAt || 0).getTime())
    .slice(0, MAX_RESOLVED_CHECK_HISTORY);

  const nextChecks = [...activeAwaiting, ...activeConfirmed, ...resolvedHistory];
  if (nextChecks.length > 0) {
    conv.crm.pendingChecks = nextChecks;
  } else {
    delete conv.crm.pendingChecks;
  }

  // Mirror latest active check into conv.crm.pendingStockCheck for existing UI / callers
  if (activeAwaiting.length > 0) {
    conv.crm.pendingStockCheck = activeAwaiting[0];
  } else if (activeConfirmed.length > 0) {
    conv.crm.pendingStockCheck = activeConfirmed[0];
  } else if (resolvedHistory.length > 0) {
    conv.crm.pendingStockCheck = resolvedHistory[0];
  } else {
    delete conv.crm.pendingStockCheck;
  }
}

function hasAwaitingOwnerCheck(conv) {
  return getConvPendingChecks(conv).some(c => c.status === 'awaiting_owner');
}

function pruneExpiredPendingChecksForConv(conv, nowMs = Date.now()) {
  if (!conv?.crm || typeof conv.crm !== 'object') return false;
  const beforeChecks = getConvPendingChecks(conv);
  if (beforeChecks.length === 0) return false;
  const kept = beforeChecks.filter(c => !isPendingCheckExpired(c, nowMs));
  const changed = kept.length !== beforeChecks.length;
  if (!changed) return false;
  if (kept.length > 0) {
    conv.crm.pendingChecks = kept;
  } else {
    delete conv.crm.pendingChecks;
  }
  delete conv.crm.pendingStockCheck;
  syncConvPendingStockCheckMirror(conv);
  if (conv.leadStatus === 'aguardando_resposta' && !hasAwaitingOwnerCheck(conv)) {
    conv.leadStatus = 'morno';
  }
  return true;
}

function pruneExpiredPendingChecksForWorkspace(ws, nowMs = Date.now()) {
  if (!ws || !Array.isArray(ws.conversations)) return false;
  let changed = false;
  for (const conv of ws.conversations) {
    if (pruneExpiredPendingChecksForConv(conv, nowMs)) {
      changed = true;
    }
  }
  return changed;
}

function getNextPendingOwnerCode(ws) {
  if (!ws.business || typeof ws.business !== 'object') ws.business = {};
  const used = new Set();
  let maxUsed = 0;
  for (const c of (ws.conversations || [])) {
    for (const chk of getConvPendingChecks(c)) {
      const codeNum = Number(chk?.code);
      if (Number.isInteger(codeNum) && codeNum > 0) {
        used.add(codeNum);
        if (codeNum > maxUsed) maxUsed = codeNum;
      }
    }
  }
  const storedNext = parseInt(ws.business.nextOwnerCheckCode || 0, 10) || 0;
  let code = Math.max(1, storedNext, maxUsed + 1);
  while (used.has(code)) code++;
  ws.business.nextOwnerCheckCode = code + 1;
  return code;
}

function orderMatchesPendingCheck(order, check) {
  if (!order || !check || check.kind === 'faq') return false;
  if (check.status !== 'awaiting_owner' && check.status !== 'owner_confirmed') return false;
  const checkNorm = normalizeSearchText(check.itemName || '');
  if (!checkNorm) return false;
  const checkToks = Array.from(new Set(getDistinctiveQueryTokens(canonicalizeQueryTokens(check.itemName || ''))));
  const items = Array.isArray(order.items) ? order.items : [];
  for (const it of items) {
    const prodName = String(it?.product || '').trim();
    const prodNorm = normalizeSearchText(prodName);
    if (!prodNorm) continue;
    if (prodNorm === checkNorm) return true;
    if (checkNorm.length >= 4 && (prodNorm.includes(checkNorm) || checkNorm.includes(prodNorm))) {
      // Ensure we don't match on a completely different distinctive token
      const prodToks = new Set(getDistinctiveQueryTokens(canonicalizeQueryTokens(prodName)));
      if (checkToks.length === 0 || checkToks.every(t => prodToks.has(t))) return true;
    }
    if (checkToks.length > 0) {
      const prodToks = new Set(getDistinctiveQueryTokens(canonicalizeQueryTokens(prodName)));
      const hits = checkToks.filter(t => prodToks.has(t)).length;
      if (checkToks.length <= 2 && hits === checkToks.length) return true;
      if (checkToks.length >= 3 && hits >= 2 && (hits / checkToks.length) >= 0.7) return true;
    }
  }
  return false;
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

const LEARNED_STOPWORDS = new Set([
  'o', 'a', 'os', 'as', 'um', 'uma', 'uns', 'umas', 'de', 'da', 'do', 'das', 'dos',
  'em', 'no', 'na', 'nos', 'nas', 'e', 'ou', 'se', 'que', 'vc', 'vcs', 'voce', 'voces',
  'me', 'te', 'por', 'pra', 'pro', 'para', 'ao', 'aos', 'com', 'sem', 'eh', 'ta', 'tem'
]);

function isMediaPlaceholderAnswer(raw = '') {
  const s = String(raw || '').trim();
  if (!s) return true;
  const stripped = stripEmojisPreserveLines(s).replace(/^[\[\(\s]+|[\]\)\s]+$/g, '').trim();
  if (!stripped) return true;
  const norm = normalizeLearnedKey(stripped);
  if (!norm) return true;
  if (/^(?:audio|foto|imagem|video|figurinha|sticker|documento|midia|mensagem\s+de\s+(?:voz|audio|midia)|voice\s+note)$/.test(norm)) {
    return true;
  }
  if (/^(?:audio|foto|imagem|video|figurinha|sticker|documento)\s+(?:recebid[oa]|enviad[oa])(?:\s+nao\s+transcrit[oa].*)?$/.test(norm)) {
    return true;
  }
  return false;
}

function getLearnedContentTokens(normKey = '') {
  return Array.from(new Set(
    String(normKey || '')
      .split(' ')
      .filter(t => t.length >= 3 && !LEARNED_STOPWORDS.has(t))
  ));
}

function areLearnedKeysEquivalent(keyA = '', keyB = '') {
  if (!keyA || !keyB) return false;
  if (keyA === keyB) return true;
  const toksA = getLearnedContentTokens(keyA);
  const toksB = getLearnedContentTokens(keyB);
  if (toksA.length === 0 || toksB.length === 0) return false;
  if (toksA.length !== toksB.length) return false;

  const used = new Set();
  for (const ta of toksA) {
    let matchedIdx = -1;
    for (let i = 0; i < toksB.length; i++) {
      if (used.has(i)) continue;
      if (ta === toksB[i] || fuzzyTokenMatch(ta, toksB[i])) {
        matchedIdx = i;
        break;
      }
    }
    if (matchedIdx < 0) return false;
    used.add(matchedIdx);
  }
  return true;
}

function saveLearnedKnowledge(ws, { kind = 'faq', q = '', a = '', itemName = '', available = null, price = '' }) {
  if (!ws.business || typeof ws.business !== 'object') ws.business = {};
  if (!Array.isArray(ws.business.learnedFaq)) ws.business.learnedFaq = [];
  const answer = String(a || '').trim().slice(0, 600);
  const question = String(q || itemName || '').trim().slice(0, 240);
  const cleanItem = String(itemName || '').trim().slice(0, 120);
  if (!answer && available === null) return null;
  if (kind !== 'stock' && isMediaPlaceholderAnswer(answer)) return null;
  if (kind === 'stock' && answer && isMediaPlaceholderAnswer(answer)) return null;

  const keyNorm = normalizeLearnedKey(kind === 'stock' ? (cleanItem || question) : question);
  if (!keyNorm) return null;

  let existingIdx = ws.business.learnedFaq.findIndex(it =>
    it && it.kind === kind && normalizeLearnedKey(kind === 'stock' ? (it.itemName || it.q) : it.q) === keyNorm
  );
  if (existingIdx < 0) {
    existingIdx = ws.business.learnedFaq.findIndex(it =>
      it && it.kind === kind && areLearnedKeysEquivalent(
        normalizeLearnedKey(kind === 'stock' ? (it.itemName || it.q) : it.q),
        keyNorm
      )
    );
  }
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
    registerLidMapping(cleanLid, pnJid, ws);
  }

  const cleanPhone = pnJid
    ? normalizePhone(pnJid)
    : (explicitPhone && explicitPhone !== lidDigits ? explicitPhone : (rawJid && !rawJid.endsWith('@lid') ? normalizePhone(rawJid) : ''));
  const phoneCandidates = cleanPhone ? buildBrazilPhoneCandidates(cleanPhone) : [];
  const cleanJid = pnJid || (rawJid && rawJid.includes('@') ? rawJid : (cleanPhone ? `${cleanPhone}@s.whatsapp.net` : cleanLid));

  // Reverse lookup: when called with PN only (no lid param), match any @lid mapped to this PN (incl. BR 9th-digit variants)
  const mappedLids = cleanLid
    ? [cleanLid]
    : (phoneCandidates.length > 0 ? resolvePnToLids(cleanPhone, ws) : []);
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

async function processIncomingMessage(params = {}) {
  if (params._alreadyQueued) {
    return runProcessIncomingMessage(params);
  }
  const userId = params.userId;
  const rawJid = String(params.customerJid || '').trim();
  const rawLid = String(params.customerLid || '').trim();
  const rawPhone = String(params.customerPhone || '').trim();
  const needsLidLookup = Boolean((rawLid || rawJid.endsWith('@lid')) && (!rawPhone || rawPhone.toLowerCase().endsWith('@lid')));
  let wsHint = null;
  if (needsLidLookup && userId) {
    try {
      wsHint = loadDB().workspaces?.[userId] || null;
    } catch (_) {}
  }
  const queueKey = getConversationQueueKey(userId, {
    jid: rawJid,
    lid: rawLid,
    phone: rawPhone,
    ws: wsHint
  });
  return enqueueConversationTask(queueKey, () => runProcessIncomingMessage(params));
}

async function runProcessIncomingMessage({
  userId,
  customerJid = '',
  customerLid = '',
  customerPhone,
  customerName,
  text,
  kind = '',
  isAudio = false,
  transcribed = undefined,
  audioTranscript = '',
  timestamp = '',
  skipAi = false,
  msgId = '',
  isSimulation = false,
  skipCustomerAppend = false,
  burstMsgIds = null,
  burstCount = 0,
  onPersistResult = null,
  presenceSock = null,
  presenceJid = '',
  replyCallback,
  markUnreadCallback = null
}) {
  const db = loadDB();
  const ws = db.workspaces[userId];
  if (!ws) return null;
  if (!ws.stats || typeof ws.stats !== 'object') ws.stats = {};

  const cleanLid = normalizeLid(customerLid || (String(customerJid || '').endsWith('@lid') ? customerJid : ''));
  const cleanPhone = normalizePhone(customerPhone || (String(customerJid || '').endsWith('@lid') ? '' : customerJid));
  upsertContactInWorkspace(ws, { jid: customerJid, phone: cleanPhone, notify: customerName, lid: cleanLid });
  const conv = findOrCreateConversation(ws, { jid: customerJid, phone: cleanPhone, customerName, lid: cleanLid });

  // Deduplicate by msgId if present (skip when messages were already persisted during burst coalescing)
  if (!skipCustomerAppend && msgId && conv.messages.some(m => m.waMsgId === msgId || (Array.isArray(m.extraWaMsgIds) && m.extraWaMsgIds.includes(msgId)))) {
    if (typeof onPersistResult === 'function') {
      onPersistResult({ persisted: false, duplicate: true, aiBlocked: false, convId: conv.id });
    }
    return null;
  }

  const msgIsoTs = timestamp ? messageTimestampToIso(timestamp) : new Date().toISOString();
  const effectiveKind = kind || (isAudio ? 'audio' : 'text');
  const cleanTranscript = isAudio ? String(audioTranscript || '').trim() : '';
  const effectiveTranscribed = typeof transcribed === 'boolean'
    ? (isAudio && transcribed && Boolean(cleanTranscript))
    : Boolean(isAudio && cleanTranscript);
  const rawAudioText = isAudio ? String(text || '').replace(/^🎙️\s*/u, '').trim() : '';
  const isPlaceholderAudioText = !rawAudioText || /^audio\s+recebido(?:\s*\(.*\))?$/.test(normalizeSearchText(rawAudioText));
  const storedText = isAudio
    ? (effectiveTranscribed
        ? (isPlaceholderAudioText ? cleanTranscript : rawAudioText)
        : (rawAudioText || 'Áudio recebido (não transcrito)'))
    : (String(text || '').trim() || (effectiveKind !== 'text' ? 'Mídia recebida' : ''));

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
  const untranscribedAudio = Boolean(isAudio && !effectiveTranscribed);
  const aiPolicyBlocked = Boolean(
    untranscribedAudio ||
    trialBlocked ||
    phoneIsIgnored ||
    (!isSimulation && ws.botPaused) ||
    !ws.automations?.aiAttendant?.enabled ||
    conv.aiPaused
  );
  const aiBlocked = Boolean(skipAi || aiPolicyBlocked);

  if (!skipCustomerAppend) {
    conv.lastMessageAt = msgIsoTs;
    if (!isSimulation) {
      conv.unreadCount = Number(conv.unreadCount || 0) + 1;
    }

    conv.messages.push({
      sender: 'customer',
      kind: effectiveKind,
      text: storedText,
      isAudio: Boolean(isAudio),
      transcribed: Boolean(isAudio && effectiveTranscribed),
      audioTranscript: (isAudio && effectiveTranscribed) ? cleanTranscript : '',
      waMsgId: msgId || undefined,
      timestamp: msgIsoTs
    });
    if (conv.messages.length > MAX_ACTIVE_CONV_MESSAGES) {
      conv.messages = conv.messages.slice(-MAX_ACTIVE_CONV_MESSAGES);
    }

    // Move conversation to top of inbox (like WhatsApp Web)
    ws.conversations = [conv, ...ws.conversations.filter(c => c.id !== conv.id)];

    if (!isSimulation && isAudio && effectiveTranscribed && !aiBlocked) {
      ws.stats.audiosTranscribed = Number(ws.stats.audiosTranscribed || 0) + 1;
    }
  }

  if (aiBlocked) {
    if (!skipCustomerAppend) {
      pruneExpiredPendingChecksForConv(conv);
      pruneWorkspaceKeepingProductCards(ws);
      saveDB(db);
    }
    if (typeof onPersistResult === 'function') {
      onPersistResult({ persisted: !skipCustomerAppend, duplicate: false, aiBlocked: aiPolicyBlocked, convId: conv.id });
    }
    return null;
  }

  if (typeof onPersistResult === 'function') {
    onPersistResult({ persisted: !skipCustomerAppend, duplicate: false, aiBlocked: false, convId: conv.id });
  }

  if (!conv.crm || typeof conv.crm !== 'object') conv.crm = {};
  // Prune expired (>12h) awaiting_owner / owner_confirmed checks BEFORE calling AI
  pruneExpiredPendingChecksForConv(conv);
  // Self-heal any stale/bogus awaiting_owner stock check left over from before the intent-guard fix
  {
    const existingChecks = getConvPendingChecks(conv);
    const cleanedChecks = existingChecks.filter(c => !(
      c?.status === 'awaiting_owner' &&
      c.kind !== 'faq' &&
      (isSuspiciousStockItemLabel(c.itemName) || isConfusionReactionMsg(c.itemName) || isLaughterOrEmojiOnlyMsg(c.itemName))
    ));
    if (cleanedChecks.length !== existingChecks.length) {
      if (cleanedChecks.length > 0) conv.crm.pendingChecks = cleanedChecks;
      else delete conv.crm.pendingChecks;
      delete conv.crm.pendingStockCheck;
      syncConvPendingStockCheckMirror(conv);
    }
  }

  let historySlice;
  if (skipCustomerAppend) {
    const idSet = new Set((Array.isArray(burstMsgIds) ? burstMsgIds : []).filter(Boolean));
    if (idSet.size > 0) {
      const missingIdsCount = Math.max(0, Number(burstCount || 0) - idSet.size);
      let filtered = conv.messages.filter(m => !(m.sender === 'customer' && m.waMsgId && idSet.has(m.waMsgId)));
      if (missingIdsCount > 0) {
        filtered = filtered.slice(0, Math.max(0, filtered.length - missingIdsCount));
      }
      historySlice = filtered;
    } else {
      historySlice = conv.messages.slice(0, Math.max(0, conv.messages.length - Math.max(0, Number(burstCount || 0))));
    }
  } else {
    historySlice = conv.messages.slice(0, -1);
  }

  const activePresenceSock = isSimulation ? null : presenceSock;
  const activePresenceJid = presenceJid || customerJid || conv.jid || '';
  const aiResult = await withTypingPresence(
    activePresenceSock,
    activePresenceJid,
    () => generateAssistantReply({
      workspace: ws,
      customerName: conv.customerName,
      customerPhone: conv.customerPhone,
      incomingText: storedText,
      history: historySlice,
      isAudio,
      pendingStockCheck: conv.crm?.pendingStockCheck || null,
      pendingChecks: conv.crm?.pendingChecks || []
    })
  );

  let stockCheckAlertToOwner = null;

  const scCandidate = aiResult.pendingStockCheck;
  const scIsFaq = aiResult.intentType === 'ask_owner' || scCandidate?.kind === 'faq';
  const blockNewPendingCheck = isConfusionReactionMsg(storedText) || isLaughterOrEmojiOnlyMsg(storedText) || isOrderCorrectionOrCancelMsg(storedText);
  const scIsValid = Boolean(
    !blockNewPendingCheck &&
    scCandidate &&
    (scIsFaq || scCandidate.isMultiItem || !isSuspiciousStockItemLabel(scCandidate.itemName))
  );

  if ((aiResult.intentType === 'stock_check' || aiResult.intentType === 'ask_owner') && scIsValid) {
    const sc = scCandidate;
    const isFaq = scIsFaq;
    const kindTag = isFaq ? 'faq' : 'stock';
    const itemKeyNorm = normalizeSearchText(sc.itemName || sc.question || '');
    const currentChecks = getConvPendingChecks(conv);
    const dupIdx = currentChecks.findIndex(c =>
      c &&
      c.status === 'awaiting_owner' &&
      (c.kind || 'stock') === kindTag &&
      normalizeSearchText(c.itemName || c.question || '') === itemKeyNorm
    );

    let activeCheck;
    let qCode;
    if (dupIdx >= 0) {
      qCode = Number(currentChecks[dupIdx].code || getNextPendingOwnerCode(ws));
      activeCheck = {
        ...currentChecks[dupIdx],
        code: qCode,
        qty: Number(sc.qty || currentChecks[dupIdx].qty || 1),
        notes: sc.notes || currentChecks[dupIdx].notes || '',
        question: String(sc.question || storedText || currentChecks[dupIdx].question || '').slice(0, 240),
        requestedText: String(storedText || '').slice(0, 240),
        askedAt: new Date().toISOString()
      };
      currentChecks[dupIdx] = activeCheck;
    } else {
      qCode = getNextPendingOwnerCode(ws);
      activeCheck = {
        status: 'awaiting_owner',
        code: qCode,
        kind: kindTag,
        itemName: sc.itemName,
        question: String(sc.question || storedText || '').slice(0, 240),
        qty: Number(sc.qty || 1),
        notes: sc.notes || '',
        requestedText: String(storedText || '').slice(0, 240),
        askedAt: new Date().toISOString(),
        ownerAlertWaMsgId: ''
      };
      currentChecks.push(activeCheck);
    }
    conv.crm.pendingChecks = currentChecks;
    syncConvPendingStockCheckMirror(conv);

    conv.leadStatus = 'aguardando_resposta';
    conv.leadSummary = aiResult.leadSummary;
    conv.lastMessageAt = new Date().toISOString();
    if (!isSimulation) {
      conv.unreadCount = Math.max(1, Number(conv.unreadCount || 0));
    }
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
      pendingStockCheck: activeCheck
    });
    const ownerRaw = String(ws.business?.ownerWhatsapp || '').trim();
    const ownerDigits = normalizePhone(ownerRaw);
    if (!isSimulation && ownerDigits.length >= 10 && !phonesMatchBR(ownerRaw, conv.customerPhone || customerPhone || '')) {
      const alertText = isFaq
        ? `❓ *DÚVIDA #${qCode}*\n\nCliente: *${conv.customerName}*\nPerguntou: "${String(storedText || '').slice(0, 200)}"\n\nResponda *#${qCode} sua resposta* *(ou responda esta msg)* para enviar ao cliente e *registrar na memória*!`
        : `⏳ *ESTOQUE #${qCode}*\n\nCliente: *${conv.customerName}*\nPediu: *${activeCheck.qty}x ${sc.itemName}*${sc.notes ? `\nObs: ${sc.notes}` : ''}\nMensagem: "${String(storedText || '').slice(0, 160)}"\n\nResponda:\n• *#${qCode} SIM 10,00* (ou *SIM*) se tiver disponível\n• *#${qCode} NÃO* se estiver indisponível\n_(Vou avisar o cliente e registrar na memória!)_`;
      stockCheckAlertToOwner = {
        ownerDigits,
        convId: conv.id,
        checkCode: qCode,
        text: alertText
      };
    }
  } else {
    const stillAwaitingOwner = hasAwaitingOwnerCheck(conv);
    if (stillAwaitingOwner) {
      conv.leadStatus = 'aguardando_resposta';
      conv.leadSummary = aiResult.leadSummary;
    } else if (aiResult.leadStatus === 'aguardando_resposta') {
      conv.leadStatus = (conv.leadStatus && conv.leadStatus !== 'aguardando_resposta') ? conv.leadStatus : 'morno';
      const rawSummary = String(aiResult.leadSummary || '').trim();
      const isEscalationSummary = /verificar com o dono|duvida pro dono|dúvida pro dono/i.test(rawSummary);
      if (!isEscalationSummary && rawSummary) {
        conv.leadSummary = rawSummary;
      } else if (!conv.leadSummary) {
        conv.leadSummary = String(storedText || '').slice(0, 80);
      }
    } else {
      conv.leadStatus = aiResult.leadStatus;
      conv.leadSummary = aiResult.leadSummary;
    }
    conv.lastMessageAt = new Date().toISOString();
  }
  const isLeadIntent = aiResult.intentType === 'lead';
  // Keep stored message metadata compact ({ id, name, price, imageUrl? }, no description blobs)
  const matchedCards = (isLeadIntent && Array.isArray(aiResult.matchedProducts))
    ? compactProductCards(aiResult.matchedProducts)
    : [];

  const assistantMsgEntry = {
    sender: 'assistant',
    by: 'ai',
    kind: 'text',
    text: aiResult.reply,
    productCard: (isLeadIntent && matchedCards.length === 1) ? matchedCards[0] : undefined,
    productCards: (isLeadIntent && matchedCards.length > 0) ? matchedCards : undefined,
    timestamp: new Date().toISOString()
  };
  conv.messages.push(assistantMsgEntry);

  if (conv.messages.length > MAX_ACTIVE_CONV_MESSAGES) {
    conv.messages = conv.messages.slice(-MAX_ACTIVE_CONV_MESSAGES);
  }
  pruneWorkspaceKeepingProductCards(ws);

  if (!isSimulation) {
    ws.stats.messagesAnswered = Number(ws.stats.messagesAnswered || 0) + 1;
  }
  if (aiResult.leadStatus === 'quente') {
    if (!isSimulation) {
      ws.stats.hotLeadsDetected = Number(ws.stats.hotLeadsDetected || 0) + 1;
    }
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
    const recentOpen = conv.customerPhone
      ? ws.orders.find(o => {
          if (!phonesMatchBR(o.customerPhone, conv.customerPhone)) return false;
          const ageMs = Date.now() - new Date(o.createdAt || 0).getTime();
          return o.status === 'novo' && ageMs < 45 * 60 * 1000;
        })
      : null;

    if (recentOpen && (det.isUpdateToOpenOrder || det.items.length === 0)) {
      if (det.items.length > 0) {
        if (det.replaceItems === true) {
          recentOpen.items = det.items.map(it => {
            const nextQty = Number(it.qty || 1);
            const unitVal = parseMoneyVal(it.unitPrice);
            const subtotal = unitVal > 0
              ? Number((unitVal * nextQty).toFixed(2))
              : Number(it.subtotal || 0);
            return { ...it, qty: nextQty, subtotal };
          });
        } else {
          if (!Array.isArray(recentOpen.items)) recentOpen.items = [];
          for (const it of det.items) {
            const itNormName = normalizeSearchText(it.product || '');
            const existingIt = recentOpen.items.find(x =>
              (it.productId && x.productId && x.productId === it.productId) ||
              (itNormName && normalizeSearchText(x.product || '') === itNormName)
            );
            if (existingIt) {
              const nextQty = Number(it.qty || existingIt.qty || 1);
              const existingUnitVal = parseMoneyVal(existingIt.unitPrice);
              const incomingUnitVal = parseMoneyVal(it.unitPrice);
              existingIt.qty = nextQty;
              if (it.productId && !existingIt.productId) existingIt.productId = it.productId;
              if (incomingUnitVal > 0) {
                existingIt.unitPrice = it.unitPrice;
                existingIt.pricePending = false;
                existingIt.subtotal = Number((incomingUnitVal * nextQty).toFixed(2));
              } else if (existingUnitVal > 0) {
                // NEVER overwrite a real unitPrice with '0,00'
                existingIt.subtotal = Number((existingUnitVal * nextQty).toFixed(2));
              } else {
                existingIt.subtotal = Number(it.subtotal || existingIt.subtotal || 0);
                if (it.pricePending) existingIt.pricePending = true;
              }
            } else {
              recentOpen.items.push(it);
            }
          }
        }
        recentOpen.total = Number(
          recentOpen.items.reduce((sum, x) => sum + Number(x.subtotal || 0), 0).toFixed(2)
        );
        recentOpen.pricePending = recentOpen.items.some(x => x.pricePending || parseMoneyVal(x.unitPrice) <= 0);
      }
      if (det.paymentMethod && det.paymentMethod !== 'A combinar') recentOpen.paymentMethod = canonicalizePaymentMethod(det.paymentMethod);
      if (det.deliveryAddress) recentOpen.deliveryAddress = det.deliveryAddress;
      if (det.notes) recentOpen.notes = recentOpen.notes ? `${recentOpen.notes} • ${det.notes}` : det.notes;
      recentOpen.updatedAt = new Date().toISOString();
      createdOrUpdatedOrder = recentOpen;
      const debtSync = syncOrderConvenioDebt(ws, recentOpen);
      const debtNote = debtSync.blockedInactive
        ? ` • ⛔ Convênio INATIVO de ${debtSync.client?.names?.[0] || recentOpen.convenioClientName || conv.customerName} — não debitado`
        : (debtSync.charged
          ? ` • 📒 Débito Convênio de ${debtSync.client?.names?.[0] || conv.customerName}: R$ ${Number(debtSync.balance || 0).toFixed(2).replace('.', ',')}`
          : '');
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
      const hasPricePending = Boolean(det.pricePending) || det.items.some(x => x.pricePending || parseMoneyVal(x.unitPrice) <= 0);
      const newOrder = {
        id: `ord_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`,
        orderNumber: orderNum,
        customerName: conv.customerName || 'Cliente',
        customerPhone: conv.customerPhone || '',
        items: det.items,
        total: Number(det.total || 0),
        ...(hasPricePending ? { pricePending: true } : {}),
        paymentMethod: canonicalizePaymentMethod(det.paymentMethod || 'A combinar'),
        deliveryAddress: det.deliveryAddress || '',
        notes: det.notes || '',
        status: 'novo',
        source: isSimulation ? 'simulador' : 'whatsapp_ia',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
      };
      ws.orders.unshift(newOrder);
      if (!isSimulation) {
        ws.stats.ordersCreated = Number(ws.stats.ordersCreated || 0) + 1;
      }
      createdOrUpdatedOrder = newOrder;
      const debtSync = syncOrderConvenioDebt(ws, newOrder);
      const itemsSummary = newOrder.items.map(it => `${it.qty}x ${it.product}`).join(', ');
      const debtNote = debtSync.blockedInactive
        ? ` • ⛔ Convênio INATIVO de ${debtSync.client?.names?.[0] || newOrder.convenioClientName || newOrder.customerName} — não debitado`
        : (debtSync.charged
          ? ` • 📒 Marcado no débito de ${debtSync.client?.names?.[0] || newOrder.convenioClientName} (Saldo: R$ ${Number(debtSync.balance || 0).toFixed(2).replace('.', ',')})`
          : '');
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
      // Only mark a pending check as 'ordered' if the ordered items ACTUALLY match that pending check!
      const currentChecks = getConvPendingChecks(conv);
      let checksChanged = false;
      const nextChecks = currentChecks.map(chk => {
        if (orderMatchesPendingCheck(createdOrUpdatedOrder, chk)) {
          checksChanged = true;
          return {
            ...chk,
            status: 'ordered',
            orderNumber: createdOrUpdatedOrder.orderNumber,
            orderedAt: new Date().toISOString()
          };
        }
        return chk;
      });
      if (checksChanged) {
        conv.crm.pendingChecks = nextChecks;
        syncConvPendingStockCheckMirror(conv);
      }
      const orderSummaryObj = {
        id: createdOrUpdatedOrder.id,
        orderNumber: createdOrUpdatedOrder.orderNumber,
        total: createdOrUpdatedOrder.total,
        status: createdOrUpdatedOrder.status,
        paymentMethod: createdOrUpdatedOrder.paymentMethod
      };
      assistantMsgEntry.orderSummary = orderSummaryObj;
      const lastStoredAsst = conv.messages[conv.messages.length - 1];
      if (lastStoredAsst && lastStoredAsst !== assistantMsgEntry && lastStoredAsst.sender === 'assistant') {
        lastStoredAsst.orderSummary = orderSummaryObj;
      }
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
    if (!isSimulation) {
      ws.stats.appointmentsBooked = Number(ws.stats.appointmentsBooked || 0) + 1;
    }
    addActivityLog(ws, 'calendar-check', `Novo Agendamento: ${conv.customerName}`, `${appt.service} em ${appt.date} às ${appt.time}`);
    await dispatchN8nEvent(ws, 'appointment.created', appt);
  }

  // Track product interest automatically for all matched products
  const interestTargets = matchedCards.length > 0
    ? matchedCards
    : (aiResult.detectedProductInterest?.productName ? [{ name: aiResult.detectedProductInterest.productName }] : []);

  if (interestTargets.length > 0) {
    for (const target of interestTargets) {
      const normTargetName = normalizeSearchText(target.name || '');
      const matchedProd = (ws.products || []).find(
        p => (target.id && p.id === target.id) || (p.name && normTargetName && normalizeSearchText(p.name).includes(normTargetName))
      );
      if (matchedProd && !isSimulation) {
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
    incomingText: storedText,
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

  // Keep conversation explicitly UNREAD on WhatsApp & panel while awaiting the owner's answer
  if (!isSimulation) {
    const postDb = loadDB();
    const postConv = postDb.workspaces[userId]?.conversations?.find(c => c.id === conv.id);
    if (postConv && hasAwaitingOwnerCheck(postConv)) {
      const prevUnread = Number(postConv.unreadCount || 0);
      if (prevUnread < 1) {
        postConv.unreadCount = 1;
        saveDB(postDb);
      }
      if (typeof markUnreadCallback === 'function') {
        try {
          const unreadRes = await markUnreadCallback(postConv.id);
          if (unreadRes?.ok) {
            const markDb = loadDB();
            const markConv = markDb.workspaces[userId]?.conversations?.find(c => c.id === conv.id);
            if (markConv && hasAwaitingOwnerCheck(markConv)) {
              markConv.unreadCount = Math.max(1, Number(markConv.unreadCount || 0));
              const nowIso = new Date().toISOString();
              const checks = getConvPendingChecks(markConv).map(c =>
                c.status === 'awaiting_owner'
                  ? { ...c, markedUnreadOnWa: true, unreadMarkedAt: nowIso }
                  : c
              );
              markConv.crm.pendingChecks = checks;
              syncConvPendingStockCheckMirror(markConv);
              saveDB(markDb);
            }
          }
        } catch (unreadErr) {
          console.warn('[WhatsApp Mark Unread Warning]:', unreadErr.message);
        }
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
        if (freshConv) {
          const checks = getConvPendingChecks(freshConv).map(c =>
            Number(c.code) === Number(stockCheckAlertToOwner.checkCode)
              ? { ...c, ownerAlertWaMsgId: alertRes.waMsgId }
              : c
          );
          if (!freshConv.crm || typeof freshConv.crm !== 'object') freshConv.crm = {};
          freshConv.crm.pendingChecks = checks;
          syncConvPendingStockCheckMirror(freshConv);
          saveDB(freshDb);
        }
      }
    } catch (ownerAlertErr) {
      console.warn('[Owner Alert Warning]:', ownerAlertErr.message);
    }
  }

  return aiResult;
}

async function sendAiReplyWithProductMedia(sock, remoteJid, replyText, aiResult, { onLastSent, noEmoji = false, photoPacingMs } = {}) {
  const sentIds = [];
  const notifyLastSent = (info) => {
    if (info?.key?.id && typeof onLastSent === 'function') {
      onLastSent(info);
    }
  };
  const effectiveNoEmoji = Boolean(noEmoji || aiResult?.noEmoji);
  const safeReplyText = effectiveNoEmoji ? stripEmojisPreserveLines(replyText) : replyText;
  const isSuppressedIntent = MEDIA_SUPPRESSED_INTENTS.has(aiResult?.intentType) || Boolean(aiResult?.createdOrder);
  const matched = Array.isArray(aiResult?.matchedProducts) ? aiResult.matchedProducts : [];

  // Suppress media on non-lead intents, orders, or empty matches
  if (isSuppressedIntent || matched.length === 0) {
    const textInfo = await sock.sendMessage(remoteJid, { text: safeReplyText });
    if (textInfo?.key?.id) {
      rememberSentWaId(textInfo.key.id);
      rememberSentMessageProto(textInfo);
      sentIds.push(textInfo.key.id);
      notifyLastSent(textInfo);
    }
    return sentIds;
  }

  // Keep exact aiResult.matchedProducts order and skip duplicate imageUrl / filePath entries
  const seenImageKeys = new Set();
  const withExistingFiles = [];
  for (const p of matched) {
    const imgUrl = typeof p?.imageUrl === 'string' ? p.imageUrl.trim() : '';
    if (!imgUrl || !imgUrl.startsWith('/uploads/products/')) continue;
    const filePath = path.join(DATA_DIR, 'uploads', 'products', path.basename(imgUrl));
    if (seenImageKeys.has(imgUrl) || seenImageKeys.has(filePath)) continue;
    if (!fs.existsSync(filePath)) continue;
    seenImageKeys.add(imgUrl);
    seenImageKeys.add(filePath);
    withExistingFiles.push({ product: p, filePath });
  }

  const rawRequestedCap = aiResult?.maxMediaCount;
  const hasExplicitCap =
    rawRequestedCap !== undefined &&
    rawRequestedCap !== null &&
    rawRequestedCap !== '' &&
    Number.isFinite(Number(rawRequestedCap)) &&
    Number(rawRequestedCap) > 0;
  const explicitCap = hasExplicitCap
    ? Math.min(10, Math.max(1, Math.floor(Number(rawRequestedCap))))
    : null;

  const uniqueCount = withExistingFiles.length;
  const isGroupedList =
    aiResult?.isGroupedList === true ||
    ['category_list', 'brand_list'].includes(aiResult?.queryIntent) ||
    (explicitCap !== null && explicitCap > 3) ||
    (uniqueCount >= 4 && GROUPED_PHOTO_PROMISE_RE.test(String(replyText || '')));
  const maxMediaCount = explicitCap !== null
    ? explicitCap
    : (isGroupedList ? 10 : 3);

  const effectivePhotoPacingMs = (
    photoPacingMs !== undefined &&
    photoPacingMs !== null &&
    Number.isFinite(Number(photoPacingMs)) &&
    Number(photoPacingMs) >= 0
  )
    ? Math.floor(Number(photoPacingMs))
    : readNonNegativeIntEnv('WA_PHOTO_PACING_MS', DEFAULT_PHOTO_PACING_MS);

  // Case 1: Single matched product with image -> send ONE crisp WhatsApp image with the full organized reply as caption!
  if (matched.length === 1 && withExistingFiles.length === 1) {
    try {
      const info = await sock.sendMessage(remoteJid, {
        image: fs.readFileSync(withExistingFiles[0].filePath),
        caption: safeReplyText
      });
      if (info?.key?.id) {
        rememberSentWaId(info.key.id);
        rememberSentMessageProto(info);
        sentIds.push(info.key.id);
        notifyLastSent(info);
      }
      return sentIds;
    } catch (imgErr) {
      console.warn('[AI Auto Product Image Fallback to Text]:', imgErr.message);
    }
  }

  // Case 2: Multiple / grouped products -> send the grouped text summary first...
  const textInfo = await sock.sendMessage(remoteJid, { text: safeReplyText });
  if (textInfo?.key?.id) {
    rememberSentWaId(textInfo.key.id);
    rememberSentMessageProto(textInfo);
    sentIds.push(textInfo.key.id);
    notifyLastSent(textInfo);
  }

  // ...then send each unique product photo + caption underneath strictly in matchedProducts order!
  for (const item of withExistingFiles.slice(0, maxMediaCount)) {
    try {
      if (effectivePhotoPacingMs > 0) {
        await new Promise(r => setTimeout(r, effectivePhotoPacingMs));
      }
      const rawCaption = formatProductCardCaption(item.product, { noEmoji: effectiveNoEmoji });
      const caption = effectiveNoEmoji ? stripEmojisPreserveLines(rawCaption) : rawCaption;
      const imgInfo = await sock.sendMessage(remoteJid, {
        image: fs.readFileSync(item.filePath),
        caption
      });
      if (imgInfo?.key?.id) {
        rememberSentWaId(imgInfo.key.id);
        rememberSentMessageProto(imgInfo);
        sentIds.push(imgInfo.key.id);
        notifyLastSent(imgInfo);
      }
    } catch (imgErr) {
      console.warn('[AI Auto Multi Product Image Notice]:', imgErr.message);
    }
  }

  return sentIds;
}

async function flushCustomerTextBurst(items) {
  const valid = (Array.isArray(items) ? items : []).filter(it => it && String(it.text || '').trim());
  if (valid.length === 0) return null;
  const latest = valid[valid.length - 1];
  const combinedText = valid.map(it => String(it.text || '').trim()).join('\n');
  const burstMsgIds = valid.map(it => it.waId).filter(Boolean);
  const { userId, sock, remoteJid, convTargetJid, rawLid, resolvedPhone, pushName, msgIsoTs, waId, waMsg, kind } = latest;
  const liveSession = activeSessions.get(userId);
  const activeSock = (liveSession?.status === 'connected' && liveSession?.sock) ? liveSession.sock : sock;
  const fallbackWs = loadDB().workspaces?.[userId] || null;
  let lastSentTextReply = null;
  return processIncomingMessage({
    userId,
    customerJid: convTargetJid,
    customerLid: rawLid,
    customerPhone: resolvedPhone,
    customerName: pushName || (resolvedPhone ? `+${resolvedPhone}` : ''),
    text: combinedText,
    kind: kind || 'text',
    isAudio: false,
    transcribed: false,
    timestamp: msgIsoTs,
    msgId: waId,
    _alreadyQueued: true,
    skipCustomerAppend: true,
    burstMsgIds,
    burstCount: valid.length,
    presenceSock: activeSock,
    presenceJid: remoteJid,
    replyCallback: async (replyText, aiResult) => {
      const latestWs = loadDB().workspaces?.[userId] || fallbackWs;
      return sendAiReplyWithProductMedia(
        activeSock,
        remoteJid,
        replyText,
        aiResult,
        {
          onLastSent: (info) => { lastSentTextReply = info; },
          noEmoji: hasEmojiForbidden(latestWs?.business?.dontRules)
        }
      );
    },
    markUnreadCallback: async (targetConvId) => {
      if (lastSentTextReply) await new Promise(r => setTimeout(r, 500));
      const latestDb = loadDB();
      const latestConv = latestDb.workspaces[userId]?.conversations?.find(c => c.id === targetConvId);
      if (!latestConv || !hasAwaitingOwnerCheck(latestConv)) {
        return { ok: false, reason: 'resolved_before_mark_unread' };
      }
      return markChatUnreadOnWhatsApp(activeSock, remoteJid, lastSentTextReply || { key: waMsg.key, messageTimestamp: waMsg.messageTimestamp });
    }
  });
}

async function startQrSession(userId, forceReset = false, { reconnectAttempt = 0 } = {}) {
  const {
    default: makeWASocket,
    useMultiFileAuthState,
    DisconnectReason,
    downloadMediaMessage,
    fetchLatestBaileysVersion,
    Browsers
  } = await getBaileys();

  const sessionFolder = path.join(SESSIONS_DIR, String(userId));

  // Close existing socket & cancel pending reconnect timer if open
  const existing = activeSessions.get(userId);
  if (existing) {
    if (existing.reconnectTimer) {
      clearTimeout(existing.reconnectTimer);
      existing.reconnectTimer = null;
    }
    if (existing.sock) {
      try {
        existing.manualClose = true;
        existing.sock.end();
      } catch (_) {}
    }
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
    manualClose: false,
    reconnectAttempts: reconnectAttempt,
    reconnectTimer: null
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

    const msgRetryCounterCache = createBoundedRetryCache(1000);

    const sock = makeWASocket({
      version,
      auth: state,
      logger: pino({ level: 'silent' }),
      printQRInTerminal: false,
      browser: browserTuple,
      syncFullHistory: false,
      shouldSyncHistoryMessage: () => false,
      markOnlineOnConnect: false,
      generateHighQualityLinkPreview: false,
      msgRetryCounterCache,
      getMessage: async (key) => {
        const msgId = String(key?.id || '').trim();
        if (!msgId) return undefined;
        return getLruEntry(recentWaMessages, msgId) || undefined;
      }
    });

    sessionObj.sock = sock;

    sock.ev.on('creds.update', saveCreds);

    // 1. Minimal history hook: capture bounded @lid <-> PN mappings (RAM + debounced ws.whatsapp.lidMap, ZERO contact bloat!)
    const handleContactsBatch = (contacts = []) => {
      try {
        for (const c of contacts) {
          if (!c?.id) continue;
          if (c.id.endsWith('@lid') && c.phoneNumber) {
            if (registerLidMapping(c.id, c.phoneNumber)) {
              queueLidPersist(userId, c.id, c.phoneNumber);
            }
          } else if (c.lid && (c.phoneNumber || c.id.endsWith('@s.whatsapp.net'))) {
            const targetPn = c.phoneNumber || c.id;
            if (registerLidMapping(c.lid, targetPn)) {
              queueLidPersist(userId, c.lid, targetPn);
            }
          }
        }
      } catch (_) {}
    };
    sock.ev.on('messaging-history.set', ({ contacts = [] }) => handleContactsBatch(contacts));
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
              (cleanPhone && phonesMatchBR(c.customerPhone, cleanPhone))
          );
          const nextUnread = Math.max(0, up.unreadCount);
          const isAwaitingOwner = hasAwaitingOwnerCheck(conv);
          const effectiveUnread = isAwaitingOwner ? Math.max(1, nextUnread) : nextUnread;
          if (conv && conv.unreadCount !== effectiveUnread) {
            conv.unreadCount = effectiveUnread;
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
        sessionObj.reconnectAttempts = 0;
        if (sessionObj.reconnectTimer) {
          clearTimeout(sessionObj.reconnectTimer);
          sessionObj.reconnectTimer = null;
        }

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
        if (sessionObj.reconnectTimer) {
          clearTimeout(sessionObj.reconnectTimer);
          sessionObj.reconnectTimer = null;
        }
        if (sessionObj.manualClose) return;

        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const loggedOut = statusCode === DisconnectReason.loggedOut;
        const connectionReplaced = statusCode === 440 || (DisconnectReason.connectionReplaced !== undefined && statusCode === DisconnectReason.connectionReplaced);
        const badSession = DisconnectReason.badSession !== undefined && statusCode === DisconnectReason.badSession;
        const forbidden = statusCode === 403 || (DisconnectReason.forbidden !== undefined && statusCode === DisconnectReason.forbidden);

        const markDbDisconnected = (clearPhone = false) => {
          const db = loadDB();
          const ws = db.workspaces[userId];
          if (ws?.whatsapp) {
            ws.whatsapp.status = 'disconnected';
            if (clearPhone) {
              ws.whatsapp.phoneNumber = '';
              ws.whatsapp.connectedAt = null;
            }
            saveDB(db);
          }
        };

        if (loggedOut) {
          sessionObj.status = 'disconnected';
          sessionObj.qrDataUrl = null;
          sessionObj.phoneNumber = '';
          sessionObj.sock = null;
          sessionObj.lastError = 'Sessão desconectada no WhatsApp (loggedOut).';
          if (activeSessions.get(userId) === sessionObj) {
            activeSessions.delete(userId);
          }
          if (fs.existsSync(sessionFolder)) {
            fs.rmSync(sessionFolder, { recursive: true, force: true });
          }
          markDbDisconnected(true);
        } else if (connectionReplaced || badSession || forbidden) {
          sessionObj.status = 'disconnected';
          sessionObj.qrDataUrl = null;
          sessionObj.sock = null;
          sessionObj.lastError = connectionReplaced
            ? 'Conexão substituída por outra sessão ativa (440).'
            : (badSession ? 'Sessão inválida (badSession). Desconecte e gere um novo QR Code.' : 'Acesso recusado pelo WhatsApp (403).');
          markDbDisconnected(false);
          console.warn(`[EternityArcana WA Stopped] user=${userId} statusCode=${statusCode} reason=${sessionObj.lastError}`);
        } else if (sessionObj.reconnectAttempts >= MAX_RECONNECT_ATTEMPTS) {
          sessionObj.status = 'disconnected';
          sessionObj.sock = null;
          sessionObj.lastError = 'Limite de tentativas de reconexão atingido. Reconecte pelo painel.';
          markDbDisconnected(false);
          console.warn(`[EternityArcana WA Max Retries] user=${userId} statusCode=${statusCode}`);
        } else {
          const nextAttempt = sessionObj.reconnectAttempts + 1;
          const expDelay = Math.min(RECONNECT_MAX_MS, RECONNECT_BASE_MS * Math.pow(2, nextAttempt - 1));
          const jitter = Math.floor(Math.random() * 1000);
          const delayMs = expDelay + jitter;
          sessionObj.status = 'connecting';
          sessionObj.sock = null;
          sessionObj.reconnectAttempts = nextAttempt;
          markDbDisconnected(false);
          sessionObj.reconnectTimer = setTimeout(() => {
            sessionObj.reconnectTimer = null;
            if (!sessionObj.manualClose && activeSessions.get(userId) === sessionObj) {
              startQrSession(userId, false, { reconnectAttempt: nextAttempt }).catch(() => {});
            }
          }, delayMs);
        }
      }
    });

    // 5. REAL-TIME MESSAGES (BOTH INCOMING CUSTOMER + OUTGOING PHONE MESSAGES)
    sock.ev.on('messages.upsert', async ({ messages, type }) => {
      const batchPromises = [];
      for (const msg of (messages || [])) {
        if (!msg?.message) continue;
        const remoteJid = msg.key?.remoteJid || '';
        if (!remoteJid || remoteJid.endsWith('@g.us') || remoteJid === 'status@broadcast' || remoteJid.endsWith('@newsletter')) continue;

        const rawLid = remoteJid.endsWith('@lid')
          ? normalizeLid(remoteJid)
          : (msg.key?.remoteJidAlt && msg.key.remoteJidAlt.endsWith('@lid') ? normalizeLid(msg.key.remoteJidAlt) : '');

        // Resolve actual phone JID when Baileys v7 includes remoteJidAlt (LID -> PN mapping)
        let preferredJid = remoteJid;
        if (msg.key?.remoteJidAlt && msg.key.remoteJidAlt.endsWith('@s.whatsapp.net')) {
          preferredJid = msg.key.remoteJidAlt;
          if (remoteJid.endsWith('@lid')) {
            registerLidMapping(remoteJid, preferredJid);
            queueLidPersist(userId, remoteJid, preferredJid);
          }
        } else if (remoteJid.endsWith('@lid')) {
          const checkDbLid = loadDB();
          const mappedPn = resolveLidToPn(remoteJid, checkDbLid.workspaces?.[userId] || null);
          if (mappedPn) {
            preferredJid = mappedPn;
          }
        }

        const lockPhone = preferredJid.endsWith('@lid') ? '' : normalizePhone(preferredJid);
        const queueKey = getConversationQueueKey(userId, { jid: preferredJid, lid: rawLid, phone: lockPhone });

        const task = enqueueConversationTask(queueKey, async () => {
          try {
            const details = extractMessageDetails(msg.message);
            const msgIsoTs = messageTimestampToIso(msg.messageTimestamp);
            const pushName = msg.pushName || '';
            const waId = msg.key?.id || '';

            // Outgoing message sent from the phone itself -> mirror into WhatsApp Web view without triggering AI!
            if (msg.key?.fromMe) {
              if (waId && wasRecentlySentByBot(waId)) return;
              const textBody = details.text;
              if (!textBody) return;
              // Skip automated bot alerts sent to owner
              if (
                textBody.includes('VERIFICAÇÃO DE ESTOQUE') ||
                textBody.includes('*DÚVIDA #') ||
                textBody.includes('*ESTOQUE #') ||
                textBody.includes('registrado na memória')
              ) return;
              const db = loadDB();
              const ws = db.workspaces[userId];
              if (!ws) return;
              let convTargetJid = preferredJid;
              if (remoteJid.endsWith('@lid') && !convTargetJid.endsWith('@s.whatsapp.net')) {
                const dbMappedPn = resolveLidToPn(remoteJid, ws);
                if (dbMappedPn) convTargetJid = dbMappedPn;
              }
              const resolvedPhone = convTargetJid.endsWith('@lid') ? '' : normalizePhone(convTargetJid);
              upsertContactInWorkspace(ws, { jid: convTargetJid, phone: resolvedPhone, lid: rawLid });
              const existingConv = (ws.conversations || []).find(c =>
                (convTargetJid.endsWith('@s.whatsapp.net') && c.jid === convTargetJid) ||
                (rawLid && c.lid && normalizeLid(c.lid) === rawLid) ||
                (resolvedPhone && phonesMatchBR(c.customerPhone, resolvedPhone))
              );
              // If conversation isn't actively tracked, don't bloat DB with random personal phone chats!
              if (!existingConv) return;
              const conv = existingConv;
              if (waId && conv.messages.some(x => x.waMsgId === waId || (Array.isArray(x.extraWaMsgIds) && x.extraWaMsgIds.includes(waId)))) return;
              conv.messages.push({
                sender: 'assistant',
                by: 'human',
                kind: details.kind,
                text: textBody,
                waMsgId: waId || undefined,
                timestamp: msgIsoTs
              });
              if (conv.messages.length > MAX_ACTIVE_CONV_MESSAGES) {
                conv.messages = conv.messages.slice(-MAX_ACTIVE_CONV_MESSAGES);
              }
              pruneExpiredPendingChecksForConv(conv);
              const pendingSc = conv.crm?.pendingStockCheck?.status === 'awaiting_owner' ? conv.crm.pendingStockCheck : null;
              conv.unreadCount = pendingSc ? Math.max(1, Number(conv.unreadCount || 0)) : 0;
              conv.lastMessageAt = msgIsoTs;
              ws.conversations = [conv, ...ws.conversations.filter(c => c.id !== conv.id)];
              saveDB(db);
              // Only real text/captions from the owner can manually resolve a pending check (never stickers/media-only!)
              if (pendingSc && details.hasRealText) {
                if (pendingSc.kind === 'faq') {
                  await resolvePendingStockCheck({
                    userId,
                    convId: conv.id,
                    checkCode: pendingSc.code,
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
                      checkCode: pendingSc.code,
                      decision: parsedOwner.decision,
                      ownerText: textBody.trim(),
                      price: parsedOwner.price || '',
                      fromMeDirect: true
                    }).catch(() => {});
                  }
                }
              }
              return;
            }

            // Ignore historical 'append' messages completely (keep DB near zero cost!)
            if (type !== 'notify') {
              return;
            }

            const db = loadDB();
            const ws = db.workspaces[userId];
            if (!ws) return;

            let convTargetJid = preferredJid;
            if (remoteJid.endsWith('@lid') && !convTargetJid.endsWith('@s.whatsapp.net')) {
              const dbMappedPn = resolveLidToPn(remoteJid, ws);
              if (dbMappedPn) convTargetJid = dbMappedPn;
            }
            const resolvedPhone = convTargetJid.endsWith('@lid') ? '' : normalizePhone(convTargetJid);
            const existingConv = (ws.conversations || []).find(c =>
              (convTargetJid.endsWith('@s.whatsapp.net') && c.jid === convTargetJid) ||
              (rawLid && c.lid && normalizeLid(c.lid) === rawLid) ||
              (resolvedPhone && phonesMatchBR(c.customerPhone, resolvedPhone))
            );

            // 1. AUDIO MESSAGES
            if (details.kind === 'audio' && details.audioMessage) {
              if (incomingBurstCoalescer.hasPending(queueKey)) {
                await incomingBurstCoalescer.flush(queueKey);
              }
              const accessUser = (db.users || []).find(u => u.id === userId) || null;
              const trialBlocked = computeAccessStatus(ws, accessUser).blocked;
              const phoneIsIgnored = [
                resolvedPhone,
                convTargetJid,
                rawLid,
                existingConv?.customerPhone,
                existingConv?.jid,
                existingConv?.lid
              ].some(ref => ref && isPhoneIgnored(ws, ref));

              let skipReason = '';
              if (phoneIsIgnored) skipReason = 'telefone ignorado';
              else if (trialBlocked) skipReason = 'acesso bloqueado';
              else if (ws.botPaused) skipReason = 'bot pausado';
              else if (existingConv?.aiPaused) skipReason = 'IA pausada neste chat';
              else if (!ws.automations?.aiAttendant?.enabled) skipReason = 'atendente IA desativado';
              else if (!ws.automations?.audioSecretary?.enabled) skipReason = 'secretária de áudio desativada';

              if (skipReason) {
                await processIncomingMessage({
                  userId,
                  customerJid: convTargetJid,
                  customerLid: rawLid,
                  customerPhone: resolvedPhone,
                  customerName: pushName || (resolvedPhone ? `+${resolvedPhone}` : ''),
                  text: `Áudio recebido (não transcrito — ${skipReason})`,
                  kind: 'audio',
                  isAudio: true,
                  transcribed: false,
                  audioTranscript: '',
                  timestamp: msgIsoTs,
                  skipAi: true,
                  msgId: waId,
                  _alreadyQueued: true
                });
                return;
              }

              let transcript = '';
              try {
                const audioBuffer = await downloadMediaMessage(
                  msg,
                  'buffer',
                  {},
                  { logger: pino({ level: 'silent' }), reuploadRequest: sock.updateMediaMessage }
                );
                transcript = String(await transcribeAudioBuffer({
                  buffer: audioBuffer,
                  filename: `wa_${Date.now()}.ogg`,
                  mimeType: details.audioMessage.mimetype || 'audio/ogg',
                  apiKey: ws.apiKeys?.groqKey,
                  products: ws.products,
                  businessName: ws.business?.name
                }) || '').trim();
              } catch (audioErr) {
                console.warn('[Audio Transcribe Error]:', audioErr.message);
                transcript = '';
              }

              if (!transcript) {
                await processIncomingMessage({
                  userId,
                  customerJid: convTargetJid,
                  customerLid: rawLid,
                  customerPhone: resolvedPhone,
                  customerName: pushName || (resolvedPhone ? `+${resolvedPhone}` : ''),
                  text: 'Áudio recebido (não transcrito)',
                  kind: 'audio',
                  isAudio: true,
                  transcribed: false,
                  audioTranscript: '',
                  timestamp: msgIsoTs,
                  skipAi: true,
                  msgId: waId,
                  _alreadyQueued: true
                });
                return;
              }

              let lastSentAudioReply = null;
              await processIncomingMessage({
                userId,
                customerJid: convTargetJid,
                customerLid: rawLid,
                customerPhone: resolvedPhone,
                customerName: pushName || (resolvedPhone ? `+${resolvedPhone}` : ''),
                text: transcript,
                kind: 'audio',
                isAudio: true,
                transcribed: true,
                audioTranscript: transcript,
                timestamp: msgIsoTs,
                msgId: waId,
                _alreadyQueued: true,
                presenceSock: sock,
                presenceJid: remoteJid,
                replyCallback: async (replyText, aiResult) => {
                  const latestWs = loadDB().workspaces?.[userId] || ws;
                  return sendAiReplyWithProductMedia(
                    sock,
                    remoteJid,
                    replyText,
                    aiResult,
                    {
                      onLastSent: (info) => { lastSentAudioReply = info; },
                      noEmoji: hasEmojiForbidden(latestWs?.business?.dontRules)
                    }
                  );
                },
                markUnreadCallback: async (targetConvId) => {
                  if (lastSentAudioReply) await new Promise(r => setTimeout(r, 500));
                  const latestDb = loadDB();
                  const latestConv = latestDb.workspaces[userId]?.conversations?.find(c => c.id === targetConvId);
                  if (!latestConv || !hasAwaitingOwnerCheck(latestConv)) {
                    return { ok: false, reason: 'resolved_before_mark_unread' };
                  }
                  return markChatUnreadOnWhatsApp(sock, remoteJid, lastSentAudioReply || { key: msg.key, messageTimestamp: msg.messageTimestamp });
                }
              });
              return;
            }

            // 2. TEXT OR MEDIA WITH REAL CAPTION
            if (details.hasRealText) {
              const trimmedIncoming = details.rawCaption || details.text.trim();
              const ownerRaw = String(ws.business?.ownerWhatsapp || '').trim();
              const ownerDigits = normalizePhone(ownerRaw);
              const isFromOwner = ownerDigits.length >= 10 && phonesMatchBR(resolvedPhone || convTargetJid, ownerRaw);
              if (isFromOwner) {
                const ownerOutcome = await handleOwnerWhatsAppMessage({
                  userId,
                  text: trimmedIncoming,
                  quotedMsgId: details.quotedStanzaId
                });
                if (ownerOutcome?.handled && ownerOutcome.ackText) {
                  const ackInfo = await sock.sendMessage(remoteJid, { text: ownerOutcome.ackText });
                  if (ackInfo?.key?.id) {
                    rememberSentWaId(ackInfo.key.id);
                    rememberSentMessageProto(ackInfo);
                  }
                  return;
                }
              }

              const bypassBurst = shouldBypassBurstDebounce({
                details,
                text: trimmedIncoming,
                isFromOwner,
                isSimulation: false,
                debounceMs: readNonNegativeIntEnv('WA_BURST_DEBOUNCE_MS', DEFAULT_BURST_DEBOUNCE_MS)
              });

              if (!bypassBurst) {
                let persistMeta = { persisted: false, duplicate: false, aiBlocked: false, convId: '' };
                await processIncomingMessage({
                  userId,
                  customerJid: convTargetJid,
                  customerLid: rawLid,
                  customerPhone: resolvedPhone,
                  customerName: pushName || (resolvedPhone ? `+${resolvedPhone}` : ''),
                  text: trimmedIncoming,
                  kind: details.kind,
                  isAudio: false,
                  transcribed: false,
                  timestamp: msgIsoTs,
                  skipAi: true,
                  msgId: waId,
                  _alreadyQueued: true,
                  onPersistResult: (info) => { persistMeta = info; }
                });
                if (!persistMeta.persisted || persistMeta.duplicate || persistMeta.aiBlocked) {
                  return;
                }
                const flushPromise = incomingBurstCoalescer.enqueue(queueKey, {
                  userId,
                  sock,
                  remoteJid,
                  convTargetJid,
                  rawLid,
                  resolvedPhone,
                  pushName,
                  text: trimmedIncoming,
                  kind: details.kind,
                  msgIsoTs,
                  waId,
                  waMsg: msg
                });
                flushPromise.catch((burstErr) => {
                  console.error('[EternityArcana Burst Flush Error]:', burstErr?.message || burstErr);
                });
                return;
              }

              if (!isFromOwner && incomingBurstCoalescer.hasPending(queueKey)) {
                await incomingBurstCoalescer.flush(queueKey);
              }

              let lastSentTextReply = null;
              await processIncomingMessage({
                userId,
                customerJid: convTargetJid,
                customerLid: rawLid,
                customerPhone: resolvedPhone,
                customerName: pushName || (resolvedPhone ? `+${resolvedPhone}` : ''),
                text: trimmedIncoming,
                kind: details.kind,
                isAudio: false,
                transcribed: false,
                timestamp: msgIsoTs,
                msgId: waId,
                _alreadyQueued: true,
                presenceSock: sock,
                presenceJid: remoteJid,
                replyCallback: async (replyText, aiResult) => {
                  const latestWs = loadDB().workspaces?.[userId] || ws;
                  return sendAiReplyWithProductMedia(
                    sock,
                    remoteJid,
                    replyText,
                    aiResult,
                    {
                      onLastSent: (info) => { lastSentTextReply = info; },
                      noEmoji: hasEmojiForbidden(latestWs?.business?.dontRules)
                    }
                  );
                },
                markUnreadCallback: async (targetConvId) => {
                  if (lastSentTextReply) await new Promise(r => setTimeout(r, 500));
                  const latestDb = loadDB();
                  const latestConv = latestDb.workspaces[userId]?.conversations?.find(c => c.id === targetConvId);
                  if (!latestConv || !hasAwaitingOwnerCheck(latestConv)) {
                    return { ok: false, reason: 'resolved_before_mark_unread' };
                  }
                  return markChatUnreadOnWhatsApp(sock, remoteJid, lastSentTextReply || { key: msg.key, messageTimestamp: msg.messageTimestamp });
                }
              });
              return;
            }

            // 3. MEDIA WITHOUT CAPTION (stickers, photos, videos, docs, locations, contacts) -> save visibly for human inbox WITHOUT invoking AI!
            if (details.text) {
              if (incomingBurstCoalescer.hasPending(queueKey)) {
                await incomingBurstCoalescer.flush(queueKey);
              }
              await processIncomingMessage({
                userId,
                customerJid: convTargetJid,
                customerLid: rawLid,
                customerPhone: resolvedPhone,
                customerName: pushName || (resolvedPhone ? `+${resolvedPhone}` : ''),
                text: details.text,
                kind: details.kind,
                isAudio: false,
                transcribed: false,
                timestamp: msgIsoTs,
                skipAi: true,
                msgId: waId,
                _alreadyQueued: true
              });
            }
          } catch (err) {
            console.error('[EternityArcana Incoming Message Error]:', err.message);
          }
        });
        batchPromises.push(task);
      }
      await Promise.allSettled(batchPromises);
    });

    // Wait up to 4.5s for QR or Open state so UI receives QR immediately
    for (let i = 0; i < 15; i++) {
      if (sessionObj.status === 'qr_ready' || sessionObj.status === 'connected') break;
      await new Promise(r => setTimeout(r, 300));
    }

    return getSessionState(userId);
  } catch (err) {
    sessionObj.status = 'disconnected';
    sessionObj.sock = null;
    sessionObj.lastError = err.message;
    try {
      const db = loadDB();
      if (db.workspaces[userId]?.whatsapp) {
        db.workspaces[userId].whatsapp.status = 'disconnected';
        saveDB(db);
      }
    } catch (_) {}
    return getSessionState(userId);
  }
}

async function disconnectQrSession(userId) {
  const existing = activeSessions.get(userId);
  if (existing) {
    existing.manualClose = true;
    if (existing.reconnectTimer) {
      clearTimeout(existing.reconnectTimer);
      existing.reconnectTimer = null;
    }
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
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), META_TIMEOUT_MS);
  try {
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
      }),
      signal: controller.signal
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data?.error?.message || `Meta API HTTP ${res.status}`);
    }
    return { sent: true, provider: 'meta_cloud', data };
  } finally {
    clearTimeout(timer);
  }
}

function recordOutgoingChatMessage(userId, { jid = '', phone = '', text = '', productCard = null, waMsgId = '', kind = '' }) {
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
    kind: kind || (productCard?.imageUrl ? 'image' : 'text'),
    text,
    productCard: productCard || undefined,
    waMsgId: waMsgId || undefined,
    timestamp: new Date().toISOString()
  });
  if (conv.messages.length > MAX_ACTIVE_CONV_MESSAGES) {
    conv.messages = conv.messages.slice(-MAX_ACTIVE_CONV_MESSAGES);
  }
  const isAwaitingOwner = hasAwaitingOwnerCheck(conv);
  conv.unreadCount = isAwaitingOwner ? Math.max(1, Number(conv.unreadCount || 0)) : 0;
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
      if (waMsgId) {
        rememberSentWaId(waMsgId);
        rememberSentMessageProto(sentInfo);
      }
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
            if (sentInfo?.key?.id) {
              rememberSentWaId(sentInfo.key.id);
              rememberSentMessageProto(sentInfo);
            }
            provider = 'qrcode_free_image';
          } catch (imgErr) {
            console.warn('[Product Image Send Fallback to Text]:', imgErr.message);
          }
        }
      }

      if (!sentInfo) {
        sentInfo = await mem.sock.sendMessage(resolved.jid, { text: caption });
        if (sentInfo?.key?.id) {
          rememberSentWaId(sentInfo.key.id);
          rememberSentMessageProto(sentInfo);
        }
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

function toUnixSecondsTimestamp(val) {
  if (val === undefined || val === null || val === '' || typeof val === 'boolean') {
    return Math.floor(Date.now() / 1000);
  }
  if (typeof val === 'object' && typeof val.toNumber === 'function') {
    const n = val.toNumber();
    return Number.isFinite(n) && n > 0 ? Math.floor(n > 1e12 ? n / 1000 : n) : Math.floor(Date.now() / 1000);
  }
  const num = Number(val);
  if (Number.isFinite(num) && num > 0) {
    return Math.floor(num > 1e12 ? num / 1000 : num);
  }
  const parsed = new Date(val).getTime();
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed / 1000) : Math.floor(Date.now() / 1000);
}

async function markChatUnreadOnWhatsApp(sockOrUserId, chatJid, lastMsgRef = null) {
  let sock = sockOrUserId;
  if (typeof sockOrUserId === 'string') {
    const mem = activeSessions.get(sockOrUserId);
    if (!mem || mem.status !== 'connected' || !mem.sock) return { ok: false, reason: 'not_connected' };
    sock = mem.sock;
  }
  if (!sock || typeof sock.chatModify !== 'function' || !chatJid) {
    return { ok: false, reason: 'unsupported' };
  }
  if (String(chatJid).endsWith('@g.us')) {
    return { ok: false, reason: 'group_ignored' };
  }
  const key = lastMsgRef?.key;
  if (!key?.id) {
    return { ok: false, reason: 'missing_last_msg_key' };
  }
  const lastMsgEntry = {
    key: {
      remoteJid: key.remoteJid || chatJid,
      id: key.id,
      fromMe: Boolean(key.fromMe)
    },
    messageTimestamp: toUnixSecondsTimestamp(lastMsgRef.messageTimestamp)
  };
  try {
    await sock.chatModify({ markRead: false, lastMessages: [lastMsgEntry] }, chatJid);
    return { ok: true, jid: chatJid, msgId: key.id };
  } catch (err) {
    console.warn('[WhatsApp Mark Unread Warning]:', err.message);
    return { ok: false, reason: err.message };
  }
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
  let healedCount = 0;
  for (const ws of Object.values(db.workspaces || {})) {
    for (const conv of (ws.conversations || [])) {
      if (!conv?.crm) continue;
      let convChanged = false;
      if (Array.isArray(conv.crm.pendingChecks)) {
        const before = conv.crm.pendingChecks.length;
        conv.crm.pendingChecks = conv.crm.pendingChecks.filter(ch =>
          !(ch?.status === 'awaiting_owner' && ch.kind !== 'faq' && !ch.isMultiItem && isSuspiciousStockItemLabel(ch.itemName))
        );
        if (conv.crm.pendingChecks.length !== before) {
          healedCount += (before - conv.crm.pendingChecks.length);
          convChanged = true;
        }
      }
      if (
        conv.crm.pendingStockCheck?.status === 'awaiting_owner' &&
        conv.crm.pendingStockCheck.kind !== 'faq' &&
        !conv.crm.pendingStockCheck.isMultiItem &&
        isSuspiciousStockItemLabel(conv.crm.pendingStockCheck.itemName)
      ) {
        delete conv.crm.pendingStockCheck;
        healedCount += 1;
        convChanged = true;
      }
      if (convChanged) {
        const nextActive = Array.isArray(conv.crm.pendingChecks)
          ? conv.crm.pendingChecks.find(ch => ch?.status === 'awaiting_owner')
          : null;
        if (nextActive) conv.crm.pendingStockCheck = nextActive;
        else if (conv.leadStatus === 'aguardando_resposta') conv.leadStatus = 'morno';
      }
    }
  }
  if (healedCount > 0) {
    console.log(`[EternityArcana Boot] ${healedCount} pendência(s) inválida(s) antiga(s) removida(s) automaticamente.`);
    saveDB(db);
  }
  const candidates = Object.values(db.workspaces || {}).filter(ws => {
    const folder = path.join(SESSIONS_DIR, String(ws.userId));
    return ws.whatsapp?.mode === 'qrcode' && fs.existsSync(path.join(folder, 'creds.json'));
  });
  candidates.forEach((ws, idx) => {
    const delayMs = idx * 2500;
    const bootTask = () => {
      console.log(`[EternityArcana Boot] Restaurando sessão WhatsApp de ${ws.userId}...`);
      startQrSession(ws.userId, false).catch(() => {});
    };
    if (delayMs === 0) bootTask();
    else setTimeout(bootTask, delayMs);
  });
}

// Background automation scheduler (runs every 60s for scheduled Pix/Cart recoveries & TTL cleanup)
function startAutomationScheduler() {
  if (schedulerTimer) return schedulerTimer;
  schedulerTimer = setInterval(async () => {
    if (isSchedulerRunning) return;
    isSchedulerRunning = true;
    try {
      const db = loadDB();
      let pruneChanged = false;
      const now = Date.now();
      const dueItems = [];

      for (const ws of Object.values(db.workspaces || {})) {
        if (pruneExpiredPendingChecksForWorkspace(ws, now)) pruneChanged = true;
        if (pruneWorkspaceKeepingProductCards(ws, now)) pruneChanged = true;
        const wsUser = (db.users || []).find(u => u.id === ws.userId) || null;
        if (computeAccessStatus(ws, wsUser).blocked) continue;
        if (ws.botPaused) continue;
        if (!ws.automations?.salesRecovery?.enabled) continue;
        for (const rec of (ws.recoveries || [])) {
          if (isPhoneIgnored(ws, rec.customerPhone)) continue;
          if (rec.status === 'agendado' && rec.scheduledFor && new Date(rec.scheduledFor).getTime() <= now) {
            dueItems.push({
              userId: ws.userId,
              recoveryId: rec.id,
              customerPhone: rec.customerPhone,
              customerName: rec.customerName || 'amigo(a)',
              product: rec.product || 'seu pedido',
              checkoutUrl: rec.checkoutUrl || '',
              value: rec.value || 'valor a confirmar',
              template: ws.automations.salesRecovery.messageTemplate || 'Oi {{nome}}, seu pedido de {{produto}} está te esperando! {{link}}'
            });
          }
        }
      }

      if (pruneChanged) saveDB(db);

      for (const item of dueItems) {
        // Re-check fresh DB state before sending
        const preDb = loadDB();
        const preWs = preDb.workspaces?.[item.userId];
        if (!preWs || preWs.botPaused || !preWs.automations?.salesRecovery?.enabled) continue;
        const preUser = (preDb.users || []).find(u => u.id === item.userId) || null;
        if (computeAccessStatus(preWs, preUser).blocked) continue;
        const preRec = (preWs.recoveries || []).find(r => r.id === item.recoveryId);
        if (!preRec || preRec.status !== 'agendado' || isPhoneIgnored(preWs, preRec.customerPhone)) continue;

        const msg = item.template
          .replace(/\{\{nome\}\}/gi, item.customerName)
          .replace(/\{\{produto\}\}/gi, item.product)
          .replace(/\{\{link\}\}/gi, item.checkoutUrl);

        const sendRes = await sendWhatsAppMessage(item.userId, item.customerPhone, msg.trim())
          .catch(err => ({ sent: false, error: err.message }));

        // Always reload fresh DB after await so concurrent messages/orders are NEVER overwritten!
        if (sendRes?.sent === true) {
          const freshDb = loadDB();
          const freshWs = freshDb.workspaces?.[item.userId];
          const freshRec = (freshWs?.recoveries || []).find(r => r.id === item.recoveryId);
          if (freshWs && freshRec && freshRec.status === 'agendado') {
            if (!freshWs.stats || typeof freshWs.stats !== 'object') freshWs.stats = {};
            freshRec.status = 'enviado';
            freshRec.sentAt = new Date().toISOString();
            freshRec.deliveryMode = sendRes.provider || 'whatsapp';
            freshWs.stats.recoveriesSent = Number(freshWs.stats.recoveriesSent || 0) + 1;
            addActivityLog(
              freshWs,
              'banknote',
              `Recuperação de Pix/Carrinho enviada: ${freshRec.customerName || item.customerName}`,
              `Produto: ${freshRec.product || item.product} (${freshRec.value || item.value})`
            );
            saveDB(freshDb);
            await dispatchN8nEvent(freshWs, 'sale.recovery_sent', freshRec);
          }
        }
      }
    } catch (err) {
      console.warn('[Scheduler Notice]:', err.message);
    } finally {
      isSchedulerRunning = false;
    }
  }, 60000);
  if (typeof schedulerTimer.unref === 'function') schedulerTimer.unref();
  return schedulerTimer;
}

function parseOwnerStockReply(rawText = '') {
  const txt = String(rawText || '').trim();
  const norm = txt
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!norm) return { decision: 'unknown', price: '' };

  // Deferral / uncertainty guard FIRST (prevents "não sei" / "n sei" / "vou ver" from becoming available/unavailable)
  const isUncertainOrDeferred = /\b((?:nao|n|num|nn|naum)\s+sei|(?:nao|n|num|nn|naum)\s+tenho\s+certeza|ainda\s+(?:nao|n|num|nn|naum)\s+(?:vi|sei|olhei|conferi)|vou\s+(?:ver|checar|conferir|olhar)|deixa\s+eu\s+ver|ja\s+(?:vejo|olho|confiro|te\s+falo|retorno)|depois\s+(?:vejo|olho|confiro|te\s+falo)|espera|aguarda|um\s+momento|talvez|acho\s+que)\b/.test(norm);
  if (isUncertainOrDeferred) return { decision: 'unknown', price: '' };

  // Negation check BEFORE positive check (prevents "n tenho" / "num tenho" / "tenho n" from inverting to available!)
  const isNegative = /^(?:nao|n|num|nn|naum)[.!?,\s]*$|\b(?:nao|n|num|nn|naum)\s+(?:tenho|temos|tnho|tenhu|temo|tn|tem|ta|esta|trabalh\w*|vendo|vendemos|sobrou|disponiv\w*|mais|achei|encontrei|vai\s+ter|teremos)\b|\b(?:nao|naum)\b(?!\s+(?:sei|pausa\w*|para\w*|deslig\w*|manda\w*|envi\w*|esquec\w*|liga\w*|ativ\w*|retom\w*|despaus\w*|quero\s+pausar)\b)|\b(?:tenho|temos|tnho|tenhu|temo|tem)\s+(?:nao|n|num|nn|naum)\b|\b(?:sem\s+estoque|s\/\s*estoque|acabou|acabo|esgotado|esgotdo|esgotou|em\s+falta|falta|faltando|indisponivel|indisponivl|negativo|zerado|zero\s+estoque)\b/.test(norm);
  if (isNegative) return { decision: 'unavailable', price: '' };

  // Mask out volumes, weights, dimensions, clock times, durations, and unit quantities before price parsing
  const priceScanTxt = txt
    .replace(/\b\d{1,2}:\d{2}\b/g, ' ')
    .replace(/\b\d{1,2}h\d{0,2}\b/gi, ' ')
    .replace(/\b\d+(?:[.,]\d+)?\s*(?:ml|lt|lts|litros?|l|gr|kgs?|kg|mg|g|cm|mm|mts?|m2|m3|m|oz|cl)\b/gi, ' ')
    .replace(/\b\d+(?:[.,]\d+)?\s*(?:mins?|minutos?|hrs?|horas?|segs?|segundos?|dias?|semanas?|sem|mes(?:es)?|h)\b/gi, ' ')
    .replace(/\b\d+(?:[.,]\d+)?\s*(?:un(?:ds?|idd?s?|idades?)?|cxs?|caix(?:a|inha)s?|fds?|fard(?:o|inho)s?|frds?|pcts?|pacot(?:e|inho)s?|packs?|pcks?|garraf(?:a|inha)s?|lat(?:a|inha)s?|latao|lat[oõ]es|gal[aã]o|gal[oõ]es|botij[aã]o|botij[oõ]es|pe[cç]as?|pares?|kits?|combos?|x)\b/gi, ' ')
    .replace(/\bx\s*\d+\b/gi, ' ');
  const priceScanNorm = priceScanTxt
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');

  let price = '';
  let hasCurrencyPrice = false;
  const assignPrice = (rawCandidate, isCurrency) => {
    const val = parseMoneyVal(rawCandidate);
    if (val > 0) {
      price = val.toFixed(2).replace('.', ',');
      if (isCurrency) hasCurrencyPrice = true;
      return true;
    }
    return false;
  };

  // 1. Explicit R$ (or typo "R2,50" / "R 15")
  const rMatch = priceScanTxt.match(/\br\$?\s*(\d{1,3}(?:\.\d{3})*(?:,\d{1,2})?|\d+(?:[.,]\d{1,2})?)(?=$|[^\d.,a-zA-Z])/i);
  if (rMatch) {
    assignPrice(rMatch[1], true);
  }
  // 2. Explicit "reais" / "real"
  if (!price) {
    const reaisMatch = priceScanNorm.match(/(\d{1,3}(?:\.\d{3})*(?:,\d{1,2})?|\d+(?:[.,]\d{1,2})?)\s*rea(?:l|is)\b/);
    if (reaisMatch) assignPrice(reaisMatch[1], true);
  }
  // 3. Formatted BRL decimals / thousands ("1.250,00", "15,50", "15.50") not attached to letters
  if (!price) {
    const brlDecMatch = priceScanTxt.match(/(?:^|[^\d.,a-zA-Z])(\d{1,3}(?:\.\d{3})+,\d{1,2}|\d{1,6},\d{1,2}|\d{1,6}\.\d{2})(?=$|[^\d.,a-zA-Z])/);
    if (brlDecMatch) assignPrice(brlDecMatch[1], true);
  }
  // 4. Price keywords + number ("por 15", "por prço 15", "por vlor 12", "tá 15", "fica 15", "é 15", "p/ 15", "a 15")
  if (!price) {
    const kwMatch = priceScanNorm.match(/(?:\b(?:por|sai|valor|vlor|vlr|custa|preco|precos|prco|fica|ta|e|a)\s+|\bp\/\s*)(?:a\s+|de\s+|por\s+|uns?\s+|(?:valor|vlor|vlr|preco|prco)\s+)?(\d{1,3}(?:\.\d{3})*(?:,\d{1,2})?|\d+(?:[.,]\d{1,2})?)(?=$|[^\d.,a-zA-Z])/);
    if (kwMatch) {
      const strongPriceCue = /\b(?:ta|fica|e|custa|sai|valor|vlor|vlr|preco|precos|prco)\s+(?:a\s+|de\s+|por\s+|uns?\s+)?\d|\bp\/\s*\d/.test(priceScanNorm);
      assignPrice(kwMatch[1], strongPriceCue);
    }
  }
  // 5. Affirmative word followed by space/comma/colon/dash and bare integer price ("SIM 15", "sim, 15", "tenhu 12")
  if (!price) {
    const simNumMatch = priceScanNorm.match(/\b(?:simm?|s|tem\s+sim|tem|temos?|tenh[ou]|tnho|tn|disponivel|disponivl)[\s,:;\-]+(\d{1,3}(?:\.\d{3})*|\d{1,5})(?=$|[^\d.,a-zA-Z])/);
    if (simNumMatch) assignPrice(simNumMatch[1], false);
  }

  const isPositive = /\b(?:simm?|temos?|tenho|tenhu|tnho|temo|tn|tem|disponivel|disponivl|tem\s+sim|pode\s+vender|pode\s+fechar|pode\s+mandar)\b|(?<!\w)s(?!\/|\w)/.test(norm);

  if (isPositive || (hasCurrencyPrice && norm.length <= 28)) return { decision: 'available', price };
  return { decision: 'unknown', price: '' };
}

const GENERIC_BRAND_SKIP_RE = /^(?:outros?|agua|cerveja|refrigerante|refri|gas|energetico|suco|kit|combo|pack|fardo|caixa|garrafa|lata|latao|litrao)$/i;

function summarizeActiveCatalogBrands(ws, maxBrands = 8) {
  const activeProducts = (ws.products || []).filter(p => p && p.active !== false);
  if (activeProducts.length === 0) return '';

  const counts = new Map();
  if (typeof catalogSearch.detectDisplayBrand === 'function') {
    for (const p of activeProducts) {
      const brand = String(catalogSearch.detectDisplayBrand(p) || '').trim();
      const brandNorm = normalizeSearchText(brand);
      if (!brand || GENERIC_BRAND_SKIP_RE.test(brandNorm)) continue;
      counts.set(brand, (counts.get(brand) || 0) + 1);
    }
  }

  if (counts.size > 0) {
    return Array.from(counts.entries())
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'pt-BR'))
      .slice(0, maxBrands)
      .map(([brand]) => brand)
      .join(', ');
  }

  return activeProducts
    .slice(0, 5)
    .map(p => String(p.name || '').trim())
    .filter(Boolean)
    .join(', ');
}

function formatBrPriceStr(raw = '') {
  const num = parseMoneyVal(raw);
  return num > 0 ? num.toFixed(2).replace('.', ',') : '';
}

async function resolvePendingStockCheck({
  userId,
  convId,
  checkCode = null,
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

  pruneExpiredPendingChecksForConv(conv);
  const allChecks = getConvPendingChecks(conv);

  let pending = null;
  if (checkCode !== null && checkCode !== undefined && checkCode !== '') {
    pending = allChecks.find(c => Number(c.code) === Number(checkCode)) || null;
  } else {
    pending = allChecks.find(c => c.status === 'awaiting_owner') || conv.crm.pendingStockCheck || null;
  }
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
  } else if (isAvail) {
    const useQty = Math.max(1, Math.min(999, parseInt(qty || pending.qty || 1, 10) || 1));
    if (createOrder) {
      if (!Array.isArray(ws.orders)) ws.orders = [];
      let unitVal = parseMoneyVal(cleanPrice);
      let matchedProductId = '';
      let effectivePriceStr = cleanPrice;
      if (unitVal <= 0) {
        const catMatch = findOrderItemCatalogMatch(ws.products || [], [], { rawName: pending.itemName });
        if (catMatch) {
          const catPriceVal = parseMoneyVal(catMatch.price);
          if (catPriceVal > 0) {
            unitVal = catPriceVal;
            matchedProductId = catMatch.id || '';
            effectivePriceStr = catPriceVal.toFixed(2).replace('.', ',');
          }
        }
      }
      const isPricePending = unitVal <= 0;
      const maxNum = ws.orders.reduce((m, o) => Math.max(m, Number(o.orderNumber || 0)), 0);
      const orderNum = maxNum + 1;
      const canonPay = canonicalizePaymentMethod(paymentMethod || 'A combinar');
      const unitPriceFormatted = unitVal > 0 ? unitVal.toFixed(2).replace('.', ',') : '0,00';
      const orderTotal = Number((unitVal * useQty).toFixed(2));
      createdOrder = {
        id: `ord_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`,
        orderNumber: orderNum,
        customerName: conv.customerName || 'Cliente',
        customerPhone: conv.customerPhone || '',
        items: [{
          productId: matchedProductId,
          product: pending.itemName,
          qty: useQty,
          unitPrice: unitPriceFormatted,
          subtotal: orderTotal,
          ...(isPricePending ? { pricePending: true } : {})
        }],
        total: orderTotal,
        ...(isPricePending ? { pricePending: true } : {}),
        paymentMethod: canonPay,
        deliveryAddress: '',
        notes: noteClean || (isPricePending ? 'Confirmado pelo dono (valor a confirmar)' : 'Confirmado pelo dono (item fora do catálogo)'),
        status: 'novo',
        source: 'verificacao_dono',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
      };
      ws.orders.unshift(createdOrder);
      if (!ws.stats || typeof ws.stats !== 'object') ws.stats = {};
      ws.stats.ordersCreated = Number(ws.stats.ordersCreated || 0) + 1;
      syncOrderConvenioDebt(ws, createdOrder);
      updatedPending.status = 'ordered';
      updatedPending.orderNumber = orderNum;
      if (!updatedPending.ownerPrice && effectivePriceStr) updatedPending.ownerPrice = effectivePriceStr;
      conv.leadStatus = 'pedido';
      conv.leadSummary = `🛍️ Pedido #${String(orderNum).padStart(3, '0')} (${pending.itemName})`.slice(0, 80);
      customerReply = `${hi}Confirmei aqui e *temos ${pending.itemName} disponível* sim! 😊\nJá abri seu pedido *#${String(orderNum).padStart(3, '0')}* (${useQty}x ${pending.itemName}${effectivePriceStr ? ` — R$ ${effectivePriceStr} cada` : ' — valor a confirmar'}).\n\nMe confirma o *endereço* (ou retirada) e se o pagamento será *Pix*, *Dinheiro*, *Cartão* ou *Convênio (marcar na conta)*! 🙌`;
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

  // Update or remove ONLY the targeted check inside pendingChecks[] and keep pendingStockCheck mirrored
  const targetIdentity = getPendingCheckIdentity(pending);
  let nextChecks;
  if (isFaqAnswer) {
    nextChecks = allChecks.filter(c => getPendingCheckIdentity(c) !== targetIdentity);
  } else {
    let replaced = false;
    nextChecks = allChecks.map(c => {
      if (getPendingCheckIdentity(c) === targetIdentity) {
        replaced = true;
        return updatedPending;
      }
      return c;
    });
    if (!replaced) nextChecks.push(updatedPending);
  }
  if (nextChecks.length > 0) conv.crm.pendingChecks = nextChecks;
  else delete conv.crm.pendingChecks;
  delete conv.crm.pendingStockCheck;
  syncConvPendingStockCheckMirror(conv);

  conv.unreadCount = hasAwaitingOwnerCheck(conv) ? Math.max(1, Number(conv.unreadCount || 0)) : 0;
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
  const PAUSE_COMMANDS = new Set([
    'pausar', 'pausar bot', 'pausar o bot', 'pause', 'pausa', 'pausaa',
    'pausa bot', 'pausa o bot', 'paus', 'para o bot', 'parar o bot',
    'desliga o bot', 'desligar o bot'
  ]);
  const RESUME_COMMANDS = new Set([
    'retomar', 'retoma', 'retomar bot', 'retomar o bot', 'retoma bot', 'retoma o bot',
    'ativar bot', 'ativar o bot', 'ativar', 'ativa', 'ativa o bot',
    'despausar', 'despausa', 'despausar bot', 'despausar o bot', 'despausa bot', 'despausa o bot',
    'voltar', 'volta', 'volta o bot', 'liga', 'ligar', 'liga bot', 'liga o bot', 'ligar o bot',
    'resume'
  ]);
  const MEMORY_COMMANDS = new Set([
    'memoria', 'memorias', 'memora', 'memoras',
    'ver memoria', 'ver memorias', 'aprendidos',
    'listar memoria', 'listar memorias', 'faq'
  ]);

  if (/^(?:nao|n|num|nn|naum)\s+(?:pausa\w*|para\w*|deslig\w*|retom\w*|ativ\w*|despaus\w*|lig\w*)(?:\s+(?:o\s+)?bot)?$/.test(norm)) {
    return { handled: true, command: 'bot_command_negated', ackText: '👍 Beleza, mantive o status atual do bot sem alterações.' };
  }
  if (PAUSE_COMMANDS.has(norm)) {
    ws.botPaused = true;
    saveDB(db);
    return { handled: true, command: 'pause', ackText: '⏸️ Bot *PAUSADO*! As mensagens não serão respondidas automaticamente até você enviar *retomar*.' };
  }
  if (RESUME_COMMANDS.has(norm)) {
    ws.botPaused = false;
    saveDB(db);
    return { handled: true, command: 'resume', ackText: '▶️ Bot *ATIVO* novamente! Já estou atendendo os clientes.' };
  }
  if (MEMORY_COMMANDS.has(norm)) {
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
  const forgetMatch = raw.match(/^(?:esquecer|esquec|esqecer|esqueser|esqueci|apagar|apaga|remover|remove|rm|deletar|deleta)\s+#?\s*(\d+)$/i);
  if (forgetMatch) {
    const idx = parseInt(forgetMatch[1], 10) - 1;
    if (idx < 0 || idx >= ws.business.learnedFaq.length) {
      return { handled: true, command: 'forget', ackText: `⚠️ Item #${forgetMatch[1]} não encontrado. Envie *memoria* para ver a lista.` };
    }
    const [removed] = ws.business.learnedFaq.splice(idx, 1);
    saveDB(db);
    return { handled: true, command: 'forget', ackText: `🗑️ Esqueci *${removed.itemName || removed.q}*! Da próxima vez te pergunto de novo.` };
  }
  const learnMatch =
    raw.match(/^(?:aprender|aprend|aprende|salvar|salva|lembrar|lembra)\s*[:=]\s*([\s\S]+)$/i) ||
    raw.match(/^(?:aprender|aprend|aprende|salvar|salva|lembrar|lembra)\s+([\s\S]+?(?:=|->|=>)[\s\S]+)$/i);
  if (learnMatch) {
    const body = learnMatch[1].trim();
    const eqSplit = body.split(/\s*(?:=|->|=>)\s*/);
    const q = eqSplit.length >= 2 ? eqSplit[0].trim() : body;
    const a = eqSplit.length >= 2 ? eqSplit.slice(1).join(' = ').trim() : body;
    const saved = saveLearnedKnowledge(ws, { kind: 'faq', q, a });
    if (!saved) {
      return { handled: true, command: 'learn_rejected', ackText: '⚠️ Não salvei na memória porque a resposta está vazia ou é apenas mídia.' };
    }
    saveDB(db);
    return { handled: true, command: 'learn', ackText: `✅ Salvo na memória *#${saved.index}*!\n• *Pergunta:* ${q}\n• *Resposta:* ${a}` };
  }

  // 2. Prune expired (>12h) checks first and gather ALL active awaiting_owner checks across pendingChecks[] + legacy mirror
  if (pruneExpiredPendingChecksForWorkspace(ws)) {
    saveDB(db);
  }
  const activeEntries = [];
  for (const conv of (ws.conversations || [])) {
    for (const check of getConvPendingChecks(conv)) {
      if (check?.status === 'awaiting_owner') {
        activeEntries.push({ conv, check });
      }
    }
  }
  activeEntries.sort((a, b) => new Date(b.check.askedAt || 0).getTime() - new Date(a.check.askedAt || 0).getTime());

  let targetEntry = null;
  let answerBody = raw;
  let matchedExplicitly = false;

  // (a) Explicit #N prefix (allows "# 1 sim") — NEVER fall back to pendingConvs[0] on mismatch!
  const codeMatch = raw.match(/^#\s*(\d+)\b([\s\S]*)$/);
  if (codeMatch) {
    const wantCode = Number(codeMatch[1]);
    const bodyAfter = String(codeMatch[2] || '').replace(/^[:\-\s]+/, '').trim();
    targetEntry = activeEntries.find(e => Number(e.check.code) === wantCode) || null;
    if (!targetEntry) {
      return {
        handled: true,
        command: 'check_not_found',
        ackText: `⚠️ A pendência *#${wantCode}* já foi respondida, não existe ou expirou (12h). Nada foi enviado ao cliente.`
      };
    }
    if (!bodyAfter) {
      return {
        handled: true,
        command: 'missing_reply_body',
        ackText: `⚠️ Envie a resposta após *#${wantCode}* (ex: *#${wantCode} SIM 10,00* ou *#${wantCode} NÃO*).`
      };
    }
    answerBody = bodyAfter;
    matchedExplicitly = true;
  }

  // (b) Quoted reply to owner alert message
  if (!targetEntry && quotedMsgId) {
    const quotedMatch = activeEntries.find(e => e.check.ownerAlertWaMsgId && e.check.ownerAlertWaMsgId === quotedMsgId) || null;
    if (quotedMatch) {
      targetEntry = quotedMatch;
      matchedExplicitly = true;
    }
  }

  // (b2) Bare leading active check code ("1 sim", "1 nao") — only when matching an active check and not a unit/currency
  if (!targetEntry && activeEntries.length > 0) {
    const bareCodeMatch = raw.match(/^(\d{1,4})(?:\s*[:\-]\s*|\s+)([\s\S]+)$/);
    if (bareCodeMatch) {
      const wantCode = Number(bareCodeMatch[1]);
      const bodyAfter = String(bareCodeMatch[2] || '').trim();
      const startsWithUnitOrMoney = /^(?:un(?:ds?|idd?s?|idades?)?|cxs?|caix(?:a|inha)s?|fds?|fard(?:o|inho)s?|pcts?|pacot(?:e|inho)s?|packs?|l|lt|lts|litros?|ml|kg|kgs|g|gr|reais|real|h|hrs?|horas?|mins?|minutos?|dias?|x)\b/i.test(bodyAfter);
      const matchedActive = !startsWithUnitOrMoney
        ? activeEntries.find(e => Number(e.check.code) === wantCode) || null
        : null;
      if (matchedActive && bodyAfter) {
        targetEntry = matchedActive;
        answerBody = bodyAfter;
        matchedExplicitly = true;
      }
    }
  }

  // (c) Explicit "resp" / "responder" / "responda" / "r #N" prefix (require "#" after bare "r" so "R$ 15" never matches!)
  if (!targetEntry) {
    const respMatch = raw.match(/^(?:(?:resp|responder|responda)\b\s*(?:#\s*(\d+)\b)?|r\s*#\s*(\d+)\b)\s*[:\-]?\s*([\s\S]+)$/i);
    if (respMatch) {
      const wantCodeStr = respMatch[1] || respMatch[2];
      const wantCode = wantCodeStr ? Number(wantCodeStr) : null;
      const bodyAfter = String(respMatch[3] || '').trim();
      if (wantCode !== null) {
        targetEntry = activeEntries.find(e => Number(e.check.code) === wantCode) || null;
        if (!targetEntry) {
          return {
            handled: true,
            command: 'check_not_found',
            ackText: `⚠️ A pendência *#${wantCode}* já foi respondida, não existe ou expirou (12h). Nada foi enviado ao cliente.`
          };
        }
      } else if (activeEntries.length > 0) {
        targetEntry = activeEntries[0];
      }
      if (targetEntry && bodyAfter) {
        answerBody = bodyAfter;
        matchedExplicitly = true;
      }
    }
  }

  if (activeEntries.length === 0) {
    return { handled: false };
  }

  if (!targetEntry) {
    targetEntry = activeEntries[0];
  }

  const { conv: targetConv, check: pending } = targetEntry;

  // FAQ replies MUST be explicit (quoted alert, #N code, or resp/responder prefix) so casual chats never poison learnedFaq!
  if (pending.kind === 'faq') {
    if (!matchedExplicitly) {
      return { handled: false };
    }
    const resolved = await resolvePendingStockCheck({
      userId,
      convId: targetConv.id,
      checkCode: pending.code,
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
      checkCode: pending.code,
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
  phonesMatchBR,
  isPhoneIgnored,
  rememberSentWaId,
  wasRecentlySentByBot,
  registerLidMapping,
  resolveLidToPn,
  extractMessageDetails,
  extractMessageText,
  messageTimestampToIso,
  isPendingCheckExpired,
  pruneExpiredPendingChecksForWorkspace,
  enqueueConversationTask,
  createBurstCoalescer,
  shouldBypassBurstDebounce,
  flushCustomerTextBurst,
  withTypingPresence,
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
  markChatUnreadOnWhatsApp,
  toUnixSecondsTimestamp,
  verifyAndResolvePhoneForUser,
  fetchContactAvatar,
  findOrCreateConversation,
  upsertContactInWorkspace,
  restoreSavedSessionsOnBoot,
  startAutomationScheduler
};
