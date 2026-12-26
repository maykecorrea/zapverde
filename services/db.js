const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const {
  getSupabaseConfig,
  getSupabaseStatus,
  loadAllFromSupabase,
  syncAllToSupabase
} = require('./supabaseStore');
const { buildInitialBetaSubscription, ensureBetaTrialFields } = require('./accessControl');

const DATA_DIR = path.join(__dirname, '..', 'data');
const DB_PATH = path.join(DATA_DIR, 'db.json');
const PRODUCT_UPLOADS_DIR = path.join(DATA_DIR, 'uploads', 'products');
const COUPON_UPLOADS_DIR = path.join(DATA_DIR, 'uploads', 'coupons');
const SUPPLIER_UPLOADS_DIR = path.join(DATA_DIR, 'uploads', 'suppliers');

let dbCache = null;
let pendingSyncTimer = null;
let isSyncing = false;
let syncQueuedAgain = false;
let activeSyncPromise = null;
let supabaseLoadState = 'idle'; // 'idle' | 'ok' | 'failed'
let warnedBlockedSync = false;

function canSyncToSupabase() {
  return Boolean(getSupabaseConfig().enabled && supabaseLoadState === 'ok');
}

function setSupabaseLoadOk(ok) {
  supabaseLoadState = ok ? 'ok' : 'failed';
  if (ok) warnedBlockedSync = false;
}

function ensureDataDir() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  if (!fs.existsSync(PRODUCT_UPLOADS_DIR)) fs.mkdirSync(PRODUCT_UPLOADS_DIR, { recursive: true });
  if (!fs.existsSync(COUPON_UPLOADS_DIR)) fs.mkdirSync(COUPON_UPLOADS_DIR, { recursive: true });
  if (!fs.existsSync(SUPPLIER_UPLOADS_DIR)) fs.mkdirSync(SUPPLIER_UPLOADS_DIR, { recursive: true });
}

function getDefaultDB() {
  return {
    users: [],
    workspaces: {},
    createdAt: new Date().toISOString()
  };
}

function readLocalJson() {
  ensureDataDir();
  if (!fs.existsSync(DB_PATH)) {
    const initial = getDefaultDB();
    fs.writeFileSync(DB_PATH, JSON.stringify(initial, null, 2), 'utf8');
    return initial;
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(DB_PATH, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Estrutura JSON inválida em db.json');
    }
    if (!Array.isArray(parsed.users)) parsed.users = [];
    if (!parsed.workspaces || typeof parsed.workspaces !== 'object' || Array.isArray(parsed.workspaces)) {
      parsed.workspaces = {};
    }
    return parsed;
  } catch (err) {
    const backupPath = `${DB_PATH}.corrupt.${Date.now()}`;
    try {
      fs.copyFileSync(DB_PATH, backupPath);
      console.error(`[DB Load Error]: ${err.message} — backup salvo em ${backupPath}`);
    } catch (copyErr) {
      console.error(`[DB Load Error]: ${err.message} — falha ao criar backup (${copyErr.message})`);
    }
    return getDefaultDB();
  }
}

function writeLocalJson(db) {
  ensureDataDir();
  const tmpPath = `${DB_PATH}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(db, null, 2), 'utf8');
    fs.renameSync(tmpPath, DB_PATH);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch (_) {}
    throw err;
  }
}

function logBlockedSyncWarning() {
  if (warnedBlockedSync) return;
  warnedBlockedSync = true;
  console.warn(`[Supabase Sync Blocked]: sync remoto bloqueado (supabaseLoadState=${supabaseLoadState}) para evitar apagar dados remotos. Operando em modo local degradado até novo carregamento bem-sucedido.`);
}

async function flushSupabaseSync() {
  if (pendingSyncTimer) {
    clearTimeout(pendingSyncTimer);
    pendingSyncTimer = null;
  }
  if (!getSupabaseConfig().enabled || !dbCache) return false;
  if (!canSyncToSupabase()) {
    logBlockedSyncWarning();
    return false;
  }
  if (isSyncing) {
    syncQueuedAgain = true;
    return activeSyncPromise || false;
  }
  isSyncing = true;
  const run = (async () => {
    let lastResult = false;
    try {
      do {
        syncQueuedAgain = false;
        let snapshot;
        try {
          snapshot = JSON.parse(JSON.stringify(dbCache));
        } catch (cloneErr) {
          console.warn('[Supabase Sync Clone Warning]:', cloneErr?.message || cloneErr);
          return false;
        }
        lastResult = await syncAllToSupabase(snapshot);
      } while (syncQueuedAgain && getSupabaseConfig().enabled && dbCache && canSyncToSupabase());
      return lastResult;
    } finally {
      isSyncing = false;
      activeSyncPromise = null;
    }
  })();
  activeSyncPromise = run;
  return run;
}

function scheduleSupabaseSync() {
  if (!getSupabaseConfig().enabled) return;
  if (!canSyncToSupabase()) {
    logBlockedSyncWarning();
    return;
  }
  if (pendingSyncTimer) {
    clearTimeout(pendingSyncTimer);
  }
  pendingSyncTimer = setTimeout(() => {
    pendingSyncTimer = null;
    flushSupabaseSync().catch(() => {});
  }, 1200);
}

/**
 * Inicializa o banco de dados no boot do servidor:
 * - Se SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY estiverem configurados, carrega do Supabase.
 * - Se o Supabase ainda estiver vazio mas houver dados locais em data/db.json, migra automaticamente!
 * - Se o carregamento do Supabase falhar, bloqueia syncs remotos até novo carregamento bem-sucedido.
 */
async function initDB() {
  ensureDataDir();
  const localData = readLocalJson();

  if (getSupabaseConfig().enabled) {
    let remoteData = null;
    try {
      remoteData = await loadAllFromSupabase();
    } catch (err) {
      remoteData = null;
      console.warn('[Supabase Boot Warning]: erro ao carregar Supabase:', err.message);
    }

    if (remoteData) {
      setSupabaseLoadOk(true);
      if (remoteData.users.length === 0 && localData.users.length > 0) {
        console.log(`[Supabase Boot] Migrando automaticamente ${localData.users.length} usuário(s) locais para o Supabase...`);
        dbCache = localData;
        await syncAllToSupabase(localData);
      } else {
        // Preserve local activityLogs when Supabase returns empty logs (activity_logs is transient/local)
        for (const [userId, remoteWs] of Object.entries(remoteData.workspaces || {})) {
          if (!remoteWs || (Array.isArray(remoteWs.activityLogs) && remoteWs.activityLogs.length > 0)) continue;
          const localWs = localData.workspaces?.[userId];
          if (
            localWs &&
            (!remoteWs.id || !localWs.id || localWs.id === remoteWs.id) &&
            Array.isArray(localWs.activityLogs) &&
            localWs.activityLogs.length > 0
          ) {
            remoteWs.activityLogs = localWs.activityLogs.slice(0, 10);
          }
        }
        dbCache = remoteData;
        writeLocalJson(remoteData);
        console.log(`[Supabase Boot] Conectado ao Supabase! (${remoteData.users.length} usuários carregados)`);
      }
      return dbCache;
    }

    setSupabaseLoadOk(false);
    logBlockedSyncWarning();
  } else {
    supabaseLoadState = 'idle';
    warnedBlockedSync = false;
  }

  dbCache = localData;
  return dbCache;
}

function loadDB() {
  if (!dbCache) {
    dbCache = readLocalJson();
  }
  return dbCache;
}

function saveDB(db) {
  dbCache = db;
  writeLocalJson(db);
  scheduleSupabaseSync();
}

const DEFAULT_DO_RULES = [
  '- Responder com educação, clareza e rapidez, como uma pessoa real no WhatsApp.',
  '- Ao apresentar produtos, enviar sempre em sequência organizada por marca/tamanho: imagem, nome, preço e descrição de cada produto.',
  '- Confirmar todos os detalhes do pedido ou agendamento (item, quantidade, endereço ou horário) antes de finalizar.',
  '- Informar sempre as formas de pagamento aceitas antes de concluir.',
  '- Quando não tiver certeza de uma informação, avisar que vai confirmar com o responsável e retornar.',
  '- Agradecer o contato e se colocar à disposição ao final do atendimento.'
].join('\n');

const DEFAULT_DONT_RULES = [
  '- Nunca inventar preços, prazos, disponibilidade de estoque ou informações que não estejam cadastradas.',
  '- Nunca conceder descontos, brindes ou condições especiais sem autorização do responsável.',
  '- Nunca falar mal de concorrentes ou de outras marcas.',
  '- Nunca dizer "não temos" para um item sem antes confirmar com o responsável.',
  '- Nunca discutir com o cliente ou enviar mensagens confusas ou longas demais.'
].join('\n');

function createDefaultWorkspace(user) {
  const secretToken = crypto.randomBytes(12).toString('hex');
  return {
    id: `ws_${user.id}`,
    userId: user.id,
    botPaused: false,
    ignoredPhones: [],
    subscription: buildInitialBetaSubscription(user.createdAt || new Date().toISOString()),
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    business: {
      name: user.businessName || `Negócio de ${user.name.split(' ')[0]}`,
      niche: 'Atendimento Geral',
      assistantName: 'Clara',
      hours: 'Segunda a Sexta, das 09h às 18h',
      address: 'Atendimento Online / Presencial',
      servicesAndPrices: 'Consultoria / Atendimento Padrão — R$ 150,00\nPacote Completo — R$ 390,00',
      faq: 'Aceitamos Pix, Dinheiro, cartão de crédito/débito e Convênio (marcar na conta).\nPara agendar, basta informar o melhor dia e horário.',
      tone: 'Simpática, acolhedora, clara e direta (como uma pessoa real no WhatsApp)',
      doRules: DEFAULT_DO_RULES,
      dontRules: DEFAULT_DONT_RULES,
      greeting: 'Olá! Tudo bem? Eu sou a assistente virtual aqui do atendimento. Como posso te ajudar hoje?',
      ownerWhatsapp: '',
      learnedFaq: []
    },
    whatsapp: {
      mode: 'qrcode',
      status: 'disconnected',
      phoneNumber: '',
      connectedAt: null,
      metaPhoneNumberId: '',
      metaAccessToken: '',
      metaVerifyToken: `eternityarcana_${secretToken.slice(0, 10)}`
    },
    automations: {
      aiAttendant: { enabled: true, label: 'Atendente IA 24h' },
      audioSecretary: { enabled: true, transcribeIncoming: true, label: 'Secretária de Áudios' },
      smartScheduling: {
        enabled: true,
        reminderHoursBefore: 2,
        availableSlots: '09:00, 10:00, 11:00, 14:00, 15:00, 16:00, 17:00',
        label: 'Agendamento + Lembrete'
      },
      salesRecovery: {
        enabled: true,
        delayMinutes: 10,
        messageTemplate: 'Oi {{nome}}! Tudo bem? Vi que seu pedido de {{produto}} ficou quase pronto. Se quiser finalizar no Pix ou tirar alguma dúvida, estou por aqui para te ajudar! {{link}}',
        webhookSecret: secretToken,
        label: 'Recuperar Pix / Carrinho'
      },
      leadQualifier: {
        enabled: true,
        questions: '1. O que você procura hoje?\n2. Para quando precisa?\n3. Prefere atendimento presencial ou online?',
        label: 'Qualificador de Leads'
      },
      autoFollowUp: {
        enabled: false,
        inactivityHours: 24,
        messageTemplate: 'Oi {{nome}}, tudo certinho? Passando rapidinho só para saber se ainda precisa de ajuda com o que conversamos!',
        label: 'Follow-up Automático'
      }
    },
    n8n: {
      enabled: true,
      webhookUrl: process.env.N8N_WEBHOOK_URL || 'http://127.0.0.1:5678/webhook/zapverde-events',
      totalDispatched: 0,
      lastDispatchedAt: null,
      lastStatus: 'ready'
    },
    apiKeys: { groqKey: '' },
    stats: {
      messagesAnswered: 0,
      audiosTranscribed: 0,
      appointmentsBooked: 0,
      hotLeadsDetected: 0,
      recoveriesSent: 0
    },
    conversations: [],
    waContacts: [],
    clients: [],
    suppliers: [],
    orders: [],
    appointments: [],
    recoveries: [],
    products: [],
    activityLogs: [
      {
        id: `log_${Date.now()}`,
        icon: 'sparkles',
        title: 'Conta criada com sucesso!',
        detail: 'A Clara preparou seu painel verde e branco. Siga os 3 passos fáceis no topo para ativar seu WhatsApp.',
        timestamp: new Date().toISOString()
      }
    ]
  };
}

function getOrCreateWorkspace(db, user) {
  if (!db.workspaces[user.id]) {
    db.workspaces[user.id] = createDefaultWorkspace(user);
    saveDB(db);
  } else {
    let dirty = false;
    if (!Array.isArray(db.workspaces[user.id].products)) {
      db.workspaces[user.id].products = [];
      dirty = true;
    }
    if (!Array.isArray(db.workspaces[user.id].waContacts)) {
      db.workspaces[user.id].waContacts = [];
      dirty = true;
    }
    if (!Array.isArray(db.workspaces[user.id].clients)) {
      db.workspaces[user.id].clients = [];
      dirty = true;
    }
    if (!Array.isArray(db.workspaces[user.id].suppliers)) {
      db.workspaces[user.id].suppliers = [];
      dirty = true;
    }
    if (!Array.isArray(db.workspaces[user.id].ignoredPhones)) {
      db.workspaces[user.id].ignoredPhones = [];
      dirty = true;
    }
    if (!Array.isArray(db.workspaces[user.id].orders)) {
      db.workspaces[user.id].orders = [];
      dirty = true;
    }
    if (!db.workspaces[user.id].business || typeof db.workspaces[user.id].business !== 'object') {
      db.workspaces[user.id].business = {};
      dirty = true;
    }
    if (!Array.isArray(db.workspaces[user.id].business.learnedFaq)) {
      db.workspaces[user.id].business.learnedFaq = [];
      dirty = true;
    }
    if (db.workspaces[user.id].business.doRules === undefined) {
      db.workspaces[user.id].business.doRules = DEFAULT_DO_RULES;
      dirty = true;
    }
    if (db.workspaces[user.id].business.dontRules === undefined) {
      db.workspaces[user.id].business.dontRules = DEFAULT_DONT_RULES;
      dirty = true;
    }
    if (ensureBetaTrialFields(db.workspaces[user.id], user)) {
      dirty = true;
    }
    if (dirty) saveDB(db);
  }
  return db.workspaces[user.id];
}

function addActivityLog(workspace, icon, title, detail) {
  if (!workspace.activityLogs) workspace.activityLogs = [];
  workspace.activityLogs.unshift({
    id: `log_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    icon: icon || 'check-circle',
    title,
    detail,
    timestamp: new Date().toISOString()
  });
  // Near-zero operational footprint: keep only last 10 transient items in memory/local JSON (not synced to DB)
  if (workspace.activityLogs.length > 10) {
    workspace.activityLogs = workspace.activityLogs.slice(0, 10);
  }
}

const MAX_ACTIVE_CONV_MESSAGES = 60;
const CONV_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const CONV_CRM_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_LEARNED_FAQ = 100;

function isConversationActivelyNeeded(conv, nowMs = Date.now()) {
  if (!conv || !conv.id) return false;
  const crm = (conv.crm && typeof conv.crm === 'object') ? conv.crm : {};
  const scStatus = crm.pendingStockCheck?.status || '';
  if (scStatus === 'awaiting_owner' || scStatus === 'owner_confirmed') return true;
  if (conv.leadStatus === 'aguardando_resposta') return true;
  if (Number(conv.unreadCount || 0) > 0) return true;
  const hasCrmContext =
    Boolean(crm.notes && String(crm.notes).trim()) ||
    Boolean(crm.status && String(crm.status).trim()) ||
    Boolean(scStatus) ||
    Boolean(Array.isArray(crm.orders) && crm.orders.length > 0) ||
    Boolean(crm.lastOrderId || crm.openOrder) ||
    Boolean(Array.isArray(conv.orders) && conv.orders.length > 0) ||
    conv.leadStatus === 'pedido' ||
    Boolean(Array.isArray(conv.messages) && conv.messages.some(m => m?.orderSummary));
  const retentionMs = hasCrmContext ? CONV_CRM_RETENTION_MS : CONV_RETENTION_MS;
  const lastMs = new Date(conv.lastMessageAt || 0).getTime();
  return Number.isFinite(lastMs) && (nowMs - lastMs) <= retentionMs;
}

function normalizeMessageTimestamp(ts) {
  if (ts !== undefined && ts !== null && ts !== '' && ts !== 0) {
    const parsed = new Date(ts);
    if (Number.isFinite(parsed.getTime())) {
      return parsed.toISOString();
    }
  }
  return new Date().toISOString();
}

const MAX_STORED_PRODUCT_CARDS = 12;

function compactProductCardsForStorage(list) {
  if (!Array.isArray(list) || list.length === 0) return [];
  const out = [];
  for (const c of list) {
    if (!c || typeof c !== 'object') continue;
    const id = c.id !== undefined && c.id !== null ? String(c.id).trim().slice(0, 120) : '';
    const name = c.name !== undefined && c.name !== null ? String(c.name).trim().slice(0, 200) : '';
    if (!id && !name) continue;
    const entry = {
      id,
      name,
      price: c.price !== undefined && c.price !== null ? String(c.price).trim().slice(0, 60) : ''
    };
    const category = c.category !== undefined && c.category !== null ? String(c.category).trim().slice(0, 80) : '';
    if (category) entry.category = category;
    const imageUrl = c.imageUrl !== undefined && c.imageUrl !== null ? String(c.imageUrl).trim().slice(0, 500) : '';
    if (imageUrl) entry.imageUrl = imageUrl;
    out.push(entry);
    if (out.length >= MAX_STORED_PRODUCT_CARDS) break;
  }
  return out;
}

function compactMessageForStorage(m) {
  if (!m || typeof m !== 'object') return m;
  const out = {
    sender: m.sender,
    text: String(m.text || '').slice(0, 2000),
    timestamp: normalizeMessageTimestamp(m.timestamp)
  };
  if (m.by) out.by = m.by;
  if (m.isAudio) out.isAudio = true;
  if (typeof m.audioTranscript === 'string' && m.audioTranscript.length > 0) {
    out.audioTranscript = m.audioTranscript.slice(0, 2000);
  }
  if (m.kind) out.kind = String(m.kind).slice(0, 80);
  if (typeof m.transcribed === 'boolean') out.transcribed = m.transcribed;
  if (m.imageUrl) out.imageUrl = String(m.imageUrl);
  if (m.mediaType) out.mediaType = String(m.mediaType).slice(0, 80);
  if (typeof m.sent === 'boolean') out.sent = m.sent;
  if (m.waMsgId) out.waMsgId = m.waMsgId;
  if (Array.isArray(m.extraWaMsgIds) && m.extraWaMsgIds.length > 0) {
    out.extraWaMsgIds = m.extraWaMsgIds.filter(Boolean).map(String).slice(0, 50);
  }
  if (m.orderSummary) out.orderSummary = m.orderSummary;
  if (m.productCard?.id || m.productCard?.name) {
    out.productCard = {
      id: m.productCard.id || '',
      name: m.productCard.name || '',
      price: m.productCard.price || ''
    };
    if (m.productCard.imageUrl) out.productCard.imageUrl = String(m.productCard.imageUrl);
  }
  if (Array.isArray(m.productCards) && m.productCards.length > 0) {
    const compactedCards = compactProductCardsForStorage(m.productCards);
    if (compactedCards.length > 0) {
      out.productCards = compactedCards;
    }
  }
  return out;
}

function pruneEphemeralData(workspace, nowMs = Date.now()) {
  if (!workspace || typeof workspace !== 'object') return false;
  let changed = false;

  // Never keep bulk WhatsApp phonebook dumps in DB
  if (Array.isArray(workspace.waContacts) && workspace.waContacts.length > 0) {
    workspace.waContacts = [];
    changed = true;
  }

  // Keep recent conversations (30d with CRM/order/pending checks, 7d idle) and cap to last 60 compact msgs
  if (Array.isArray(workspace.conversations)) {
    const beforeLen = workspace.conversations.length;
    const kept = [];
    for (const conv of workspace.conversations) {
      if (!isConversationActivelyNeeded(conv, nowMs)) {
        changed = true;
        continue;
      }
      if (Array.isArray(conv.messages)) {
        if (conv.messages.length > MAX_ACTIVE_CONV_MESSAGES) {
          conv.messages = conv.messages.slice(-MAX_ACTIVE_CONV_MESSAGES);
          changed = true;
        }
        conv.messages = conv.messages.map(compactMessageForStorage);
      }
      kept.push(conv);
    }
    if (kept.length !== beforeLen) {
      workspace.conversations = kept;
      changed = true;
    }
  }

  // Keep learned FAQ compact (max 100 entries)
  if (workspace.business && Array.isArray(workspace.business.learnedFaq) && workspace.business.learnedFaq.length > MAX_LEARNED_FAQ) {
    workspace.business.learnedFaq = workspace.business.learnedFaq.slice(-MAX_LEARNED_FAQ);
    changed = true;
  }

  return changed;
}

module.exports = {
  DATA_DIR,
  DB_PATH,
  PRODUCT_UPLOADS_DIR,
  COUPON_UPLOADS_DIR,
  SUPPLIER_UPLOADS_DIR,
  MAX_ACTIVE_CONV_MESSAGES,
  CONV_RETENTION_MS,
  CONV_CRM_RETENTION_MS,
  MAX_LEARNED_FAQ,
  DEFAULT_DO_RULES,
  DEFAULT_DONT_RULES,
  isConversationActivelyNeeded,
  compactMessageForStorage,
  pruneEphemeralData,
  canSyncToSupabase,
  setSupabaseLoadOk,
  initDB,
  loadDB,
  saveDB,
  flushSupabaseSync,
  getSupabaseStatus,
  createDefaultWorkspace,
  getOrCreateWorkspace,
  addActivityLog
};
