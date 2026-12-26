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
    if (!parsed.users) parsed.users = [];
    if (!parsed.workspaces) parsed.workspaces = {};
    return parsed;
  } catch (err) {
    console.error('[DB Load Error]:', err.message);
    return getDefaultDB();
  }
}

function writeLocalJson(db) {
  ensureDataDir();
  const tmpPath = `${DB_PATH}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(db, null, 2), 'utf8');
  fs.renameSync(tmpPath, DB_PATH);
}

async function flushSupabaseSync() {
  if (!getSupabaseConfig().enabled || !dbCache) return;
  if (isSyncing) {
    syncQueuedAgain = true;
    return;
  }
  isSyncing = true;
  try {
    const snapshot = JSON.parse(JSON.stringify(dbCache));
    await syncAllToSupabase(snapshot);
  } finally {
    isSyncing = false;
    if (syncQueuedAgain) {
      syncQueuedAgain = false;
      setTimeout(flushSupabaseSync, 400);
    }
  }
}

function scheduleSupabaseSync() {
  if (!getSupabaseConfig().enabled) return;
  clearTimeout(pendingSyncTimer);
  pendingSyncTimer = setTimeout(() => {
    flushSupabaseSync().catch(() => {});
  }, 1200);
}

/**
 * Inicializa o banco de dados no boot do servidor:
 * - Se SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY estiverem configurados, carrega do Supabase.
 * - Se o Supabase ainda estiver vazio mas houver dados locais em data/db.json, migra automaticamente!
 */
async function initDB() {
  ensureDataDir();
  const localData = readLocalJson();

  if (getSupabaseConfig().enabled) {
    const remoteData = await loadAllFromSupabase();
    if (remoteData) {
      if (remoteData.users.length === 0 && localData.users.length > 0) {
        console.log(`[Supabase Boot] Migrando automaticamente ${localData.users.length} usuário(s) locais para o Supabase...`);
        dbCache = localData;
        await syncAllToSupabase(localData);
      } else {
        dbCache = remoteData;
        writeLocalJson(remoteData);
        console.log(`[Supabase Boot] Conectado ao Supabase! (${remoteData.users.length} usuários carregados)`);
      }
      return dbCache;
    }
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

const MAX_ACTIVE_CONV_MESSAGES = 12;
const CONV_RETENTION_MS = 24 * 60 * 60 * 1000;
const MAX_LEARNED_FAQ = 100;

function isConversationActivelyNeeded(conv, nowMs = Date.now()) {
  if (!conv || !conv.id) return false;
  const scStatus = conv.crm?.pendingStockCheck?.status || '';
  if (scStatus === 'awaiting_owner' || scStatus === 'owner_confirmed') return true;
  if (conv.leadStatus === 'aguardando_resposta') return true;
  if (Number(conv.unreadCount || 0) > 0) return true;
  const lastMs = new Date(conv.lastMessageAt || 0).getTime();
  return Number.isFinite(lastMs) && (nowMs - lastMs) <= CONV_RETENTION_MS;
}

function compactMessageForStorage(m) {
  if (!m || typeof m !== 'object') return m;
  const out = {
    sender: m.sender,
    text: String(m.text || '').slice(0, 2000),
    timestamp: m.timestamp
  };
  if (m.by) out.by = m.by;
  if (m.isAudio) out.isAudio = true;
  if (m.waMsgId) out.waMsgId = m.waMsgId;
  if (m.orderSummary) out.orderSummary = m.orderSummary;
  if (m.productCard?.id || m.productCard?.name) {
    out.productCard = { id: m.productCard.id || '', name: m.productCard.name || '', price: m.productCard.price || '' };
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

  // Keep only active/recent conversations (<24h, unread, or awaiting owner) and cap to last 12 compact msgs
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
  MAX_LEARNED_FAQ,
  DEFAULT_DO_RULES,
  DEFAULT_DONT_RULES,
  isConversationActivelyNeeded,
  compactMessageForStorage,
  pruneEphemeralData,
  initDB,
  loadDB,
  saveDB,
  getSupabaseStatus,
  createDefaultWorkspace,
  getOrCreateWorkspace,
  addActivityLog
};
