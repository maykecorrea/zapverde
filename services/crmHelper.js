const crypto = require('crypto');

const VALID_LEAD_STATUSES = [
  'novo',
  'em_contato',
  'aguardando_resposta',
  'morno',
  'quente',
  'qualificado',
  'reuniao',
  'proposta',
  'negociacao',
  'pedido',
  'fechado',
  'perdido',
  'sem_interesse',
  'bloqueado'
];

const LEAD_STATUS_ALIASES = {
  new: 'novo',
  contacted: 'em_contato',
  contatado: 'em_contato',
  em_atendimento: 'em_contato',
  aguardando: 'aguardando_resposta',
  waiting: 'aguardando_resposta',
  warm: 'morno',
  hot: 'quente',
  qualified: 'qualificado',
  meeting: 'reuniao',
  proposal: 'proposta',
  negotiation: 'negociacao',
  order: 'pedido',
  won: 'fechado',
  ganho: 'fechado',
  lost: 'perdido',
  desistiu: 'perdido',
  no_interest: 'sem_interesse',
  blocked: 'bloqueado'
};

function normalizeSimple(str = '') {
  return String(str || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeLeadStatus(raw = '') {
  const s = String(raw || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  if (!s) return '';
  if (VALID_LEAD_STATUSES.includes(s)) return s;
  if (LEAD_STATUS_ALIASES[s]) return LEAD_STATUS_ALIASES[s];
  return '';
}

function clampTemperature(val) {
  if (val === undefined || val === null || val === '') return null;
  const num = Number(String(val).replace(',', '.'));
  if (!Number.isFinite(num)) return null;
  return Math.max(0, Math.min(10, Math.round(num * 10) / 10));
}

function parseBoolFlag(val) {
  if (typeof val === 'boolean') return val;
  if (val === undefined || val === null || val === '') return null;
  const n = normalizeSimple(val);
  if (['true', '1', 'sim', 's', 'yes', 'y', 'possui', 'possui bot', 'bot'].includes(n)) return true;
  if (['false', '0', 'nao', 'n', 'no'].includes(n)) return false;
  return null;
}

function phoneTail8(raw = '') {
  const d = String(raw || '').replace(/\D/g, '');
  return d.length >= 8 ? d.slice(-8) : d;
}

function formatBrPhoneClean(raw = '') {
  const d = String(raw || '').replace(/\D/g, '');
  if (!d) return '';
  let local = d;
  if ((local.length === 12 || local.length === 13) && local.startsWith('55')) {
    local = local.slice(2);
  }
  if (local.length === 11) return `(${local.slice(0, 2)}) ${local.slice(2, 7)}-${local.slice(7)}`;
  if (local.length === 10) return `(${local.slice(0, 2)}) ${local.slice(2, 6)}-${local.slice(6)}`;
  return String(raw || '').trim();
}

/* =========================================================================
   PERSONAL API KEYS (ea_live_...) — armazenadas com SHA-256 (nunca plaintext)
   ========================================================================= */
function hashApiKey(rawKey = '') {
  return crypto.createHash('sha256').update(String(rawKey || '')).digest('hex');
}

function generatePersonalApiKey(label = 'Minha Chave API') {
  const raw = `ea_live_${crypto.randomBytes(24).toString('hex')}`;
  const entry = {
    id: `key_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
    label: String(label || 'Minha Chave API').trim().slice(0, 80) || 'Minha Chave API',
    prefix: `${raw.slice(0, 14)}...${raw.slice(-4)}`,
    hash: hashApiKey(raw),
    createdAt: new Date().toISOString(),
    lastUsedAt: null,
    revokedAt: null
  };
  return { rawKey: raw, entry };
}

function sanitizeApiKeyEntry(entry) {
  if (!entry) return null;
  return {
    id: entry.id,
    label: entry.label || 'Chave API',
    prefix: entry.prefix || 'ea_live_...',
    createdAt: entry.createdAt || null,
    lastUsedAt: entry.lastUsedAt || null,
    revokedAt: entry.revokedAt || null
  };
}

function findUserByApiKey(db, rawKey) {
  const clean = String(rawKey || '').trim();
  if (!clean.startsWith('ea_live_') || clean.length < 24) return null;
  const targetHash = hashApiKey(clean);
  for (const ws of Object.values(db?.workspaces || {})) {
    const keys = ws?.apiKeys?.personalApiKeys;
    if (!Array.isArray(keys)) continue;
    const match = keys.find(k => k && !k.revokedAt && k.hash === targetHash);
    if (match) {
      const user = (db.users || []).find(u => u.id === ws.userId);
      if (user) return { user, workspace: ws, keyEntry: match };
    }
  }
  return null;
}

/* =========================================================================
   DETECÇÃO DE BOT EM MENSAGENS RECEBIDAS DO LEAD
   ========================================================================= */
const BOT_PATTERNS = [
  { label: 'menu_numerado', re: /\b(digite|escolha|tecle|envie|mande)\s+(a\s+)?(op[cç][aã]o\s+)?\d\b/i },
  { label: 'atendimento_automatico', re: /\b(atendimento autom[aá]tico|mensagem autom[aá]tica|resposta autom[aá]tica)\b/i },
  { label: 'assistente_virtual', re: /\b(assistente virtual|atendente virtual|sou um[a]?\s+(rob[oô]|bot|ia))\b/i },
  { label: 'menu_principal', re: /\b(menu principal|voltar ao menu|falar com (um\s+)?(atendente|humano)|encerrar atendimento)\b/i },
  { label: 'protocolo', re: /\bprotocolo\s*(de atendimento|n[º°o\.]?)?:?\s*\d{4,}/i },
  { label: 'lista_opcoes', re: /(?:^|\n)\s*[12345]\s*[-–\)\.\*]\s*.+(?:\n\s*[12345]\s*[-–\)\.\*]\s*.+){1,}/ }
];

function detectSuspectedBot(messages = []) {
  const incoming = (Array.isArray(messages) ? messages : []).filter(m => m && m.sender === 'customer');
  const hints = new Set();
  for (const m of incoming) {
    const txt = String(m.text || m.audioTranscript || '');
    if (!txt) continue;
    for (const pat of BOT_PATTERNS) {
      if (pat.re.test(txt)) hints.add(pat.label);
    }
  }
  return {
    suspectedBot: hints.size > 0,
    botHints: Array.from(hints)
  };
}

function summarizeConversationForApi(conv, matchedClient = null, { includeMessages = false, msgLimit = 50 } = {}) {
  const allMsgs = Array.isArray(conv?.messages) ? conv.messages : [];
  const customerMsgs = allMsgs.filter(m => m && m.sender === 'customer');
  const outgoingMsgs = allMsgs.filter(m => m && m.sender !== 'customer');
  const lastMsg = allMsgs.length > 0 ? allMsgs[allMsgs.length - 1] : null;
  const lastCust = customerMsgs.length > 0 ? customerMsgs[customerMsgs.length - 1] : null;
  const botCheck = detectSuspectedBot(allMsgs);
  const crm = (conv?.crm && typeof conv.crm === 'object') ? conv.crm : {};

  const hasBotExplicit = typeof crm.hasBot === 'boolean' ? crm.hasBot : null;
  const hasBotEffective = hasBotExplicit !== null ? hasBotExplicit : botCheck.suspectedBot;

  const limitNum = Math.max(0, Math.min(200, parseInt(msgLimit, 10) || 50));
  const messagesOut = includeMessages === 'full' || includeMessages === true || includeMessages === 'true'
    ? allMsgs.slice(-limitNum)
    : (includeMessages === 'summary' ? allMsgs.slice(-5) : undefined);

  const clientObj = matchedClient
    ? {
        id: matchedClient.id,
        code: matchedClient.code || '',
        names: matchedClient.names || [],
        phones: matchedClient.phones || [],
        address: matchedClient.address || '',
        city: matchedClient.city || '',
        category: matchedClient.category || '',
        cpfCnpj: matchedClient.cpfCnpj || '',
        email: matchedClient.email || '',
        notes: matchedClient.notes || '',
        debtBalance: Number(matchedClient.debtBalance || 0)
      }
    : null;

  return {
    id: conv.id,
    jid: conv.jid || '',
    customerName: conv.customerName || '',
    customerPhone: conv.customerPhone || '',
    leadStatus: conv.leadStatus || 'novo',
    leadSummary: conv.leadSummary || '',
    aiPaused: Boolean(conv.aiPaused),
    unreadCount: Number(conv.unreadCount || 0),
    lastMessageAt: conv.lastMessageAt || null,
    crm: {
      status: crm.status || conv.leadStatus || 'novo',
      contactResult: crm.contactResult || '',
      temperature: crm.temperature !== undefined && crm.temperature !== null ? Number(crm.temperature) : null,
      hasBot: hasBotExplicit,
      hasBotEffective,
      answeredBy: crm.answeredBy || '',
      nextStep: crm.nextStep || '',
      notes: crm.notes || '',
      updatedAt: crm.updatedAt || null
    },
    conversationStats: {
      totalMessages: allMsgs.length,
      customerMessages: customerMsgs.length,
      outgoingMessages: outgoingMsgs.length,
      customerResponded: customerMsgs.length > 0,
      lastMessageSender: lastMsg?.sender || null,
      lastMessageText: lastMsg?.text || '',
      lastMessageAt: lastMsg?.timestamp || conv.lastMessageAt || null,
      lastCustomerMessageText: lastCust?.text || '',
      lastCustomerMessageAt: lastCust?.timestamp || null,
      suspectedBot: botCheck.suspectedBot,
      botHints: botCheck.botHints
    },
    client: clientObj,
    ...(messagesOut !== undefined ? { messages: messagesOut } : {})
  };
}

function appendBotTagToNotes(notes = '', hasBot = false) {
  const clean = String(notes || '').trim();
  const tag = '(possui bot)';
  const hasTag = /\(possui bot\)/i.test(clean);
  if (hasBot && !hasTag) {
    return clean ? `${clean} ${tag}` : tag;
  }
  if (!hasBot && hasTag) {
    return clean.replace(/\s*\(possui bot\)\s*/gi, ' ').replace(/\s+/g, ' ').trim();
  }
  return clean;
}

/* =========================================================================
   PARSER DE PLANILHA CSV / TSV / TXT EM LOTE (PT-BR E EN)
   ========================================================================= */
function splitCsvLine(line, delimiter = ';') {
  const out = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === delimiter && !inQuotes) {
      out.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  out.push(cur.trim());
  return out;
}

const CSV_HEADER_MAP = {
  nome: 'name',
  name: 'name',
  razao_social: 'name',
  empresa: 'name',
  cliente: 'name',
  lead: 'name',
  apelido: 'nickname',
  nome_fantasia: 'nickname',
  fantasia: 'nickname',
  telefone: 'phone',
  tel: 'phone',
  fone: 'phone',
  celular: 'phone',
  whatsapp: 'phone',
  whats: 'phone',
  phone: 'phone',
  numero: 'phone',
  endereco: 'address',
  rua: 'address',
  logradouro: 'address',
  address: 'address',
  bairro: 'neighborhood',
  cidade: 'city',
  municipio: 'city',
  city: 'city',
  estado: 'state',
  uf: 'state',
  categoria: 'category',
  segmento: 'category',
  nicho: 'category',
  ramo: 'category',
  category: 'category',
  observacoes: 'notes',
  observacao: 'notes',
  obs: 'notes',
  notas: 'notes',
  notes: 'notes',
  cpf: 'cpfCnpj',
  cnpj: 'cpfCnpj',
  cpf_cnpj: 'cpfCnpj',
  documento: 'cpfCnpj',
  email: 'email',
  e_mail: 'email',
  codigo: 'code',
  cod: 'code',
  code: 'code'
};

function parseClientsCsvText(rawText = '') {
  const cleanText = String(rawText || '').replace(/^\uFEFF/, '');
  const lines = cleanText.split(/\r?\n/).filter(l => l.trim().length > 0);
  if (lines.length === 0) return [];

  const first = lines[0];
  const counts = {
    ';': (first.match(/;/g) || []).length,
    '\t': (first.match(/\t/g) || []).length,
    ',': (first.match(/,/g) || []).length
  };
  const delimiter = counts[';'] >= counts[','] && counts[';'] >= counts['\t']
    ? ';'
    : (counts['\t'] >= counts[','] ? '\t' : ',');

  const rawHeaders = splitCsvLine(first, delimiter);
  const mappedHeaders = rawHeaders.map(h => {
    const key = normalizeSimple(h).replace(/\s+/g, '_');
    return CSV_HEADER_MAP[key] || '';
  });

  const hasRecognizedHeader = mappedHeaders.some(Boolean);
  const startIdx = hasRecognizedHeader ? 1 : 0;
  const fallbackCols = ['name', 'phone', 'address', 'city', 'category', 'notes'];
  const cols = hasRecognizedHeader ? mappedHeaders : fallbackCols;

  const rows = [];
  for (let i = startIdx; i < lines.length; i++) {
    const values = splitCsvLine(lines[i], delimiter);
    const obj = {};
    cols.forEach((field, idx) => {
      if (!field) return;
      const v = String(values[idx] || '').trim();
      if (!v) return;
      if (field === 'phone') {
        obj.phone = obj.phone ? `${obj.phone} / ${v}` : v;
      } else {
        obj[field] = v;
      }
    });
    if (obj.neighborhood) {
      obj.address = obj.address ? `${obj.address} - Bairro ${obj.neighborhood}` : `Bairro ${obj.neighborhood}`;
    }
    if (obj.state && obj.city && !obj.city.includes('/')) {
      obj.city = `${obj.city}/${obj.state}`;
    }
    if (obj.name || obj.phone) rows.push(obj);
  }
  return rows;
}

function normalizeBatchClientRow(raw = {}) {
  const names = [];
  if (Array.isArray(raw.names)) {
    raw.names.forEach(n => { const s = String(n || '').trim(); if (s && !names.includes(s)) names.push(s); });
  }
  const singleName = String(raw.name || raw.nome || raw.empresa || raw.cliente || '').trim();
  if (singleName && !names.some(n => normalizeSimple(n) === normalizeSimple(singleName))) names.unshift(singleName);
  const nickname = String(raw.nickname || raw.apelido || raw.nomeFantasia || '').trim();
  if (nickname && !names.some(n => normalizeSimple(n) === normalizeSimple(nickname))) names.push(nickname);

  const rawPhones = [];
  if (Array.isArray(raw.phones)) raw.phones.forEach(p => rawPhones.push(String(p || '')));
  const singlePh = raw.phone || raw.telefone || raw.whatsapp || raw.celular || raw.fone || '';
  if (singlePh) rawPhones.push(String(singlePh));

  const phones = [];
  for (const entry of rawPhones) {
    for (const part of String(entry).split(/[/;,]+/)) {
      const clean = formatBrPhoneClean(part);
      const digits = clean.replace(/\D/g, '');
      if (digits.length >= 8 && !phones.some(p => phoneTail8(p) === phoneTail8(clean))) {
        phones.push(clean);
      }
    }
  }

  return {
    code: String(raw.code || raw.codigo || '').trim(),
    names: names.length > 0 ? names : (phones.length > 0 ? [`Lead ${phones[0]}`] : []),
    phones,
    address: String(raw.address || raw.endereco || '').trim(),
    city: String(raw.city || raw.cidade || '').trim(),
    category: String(raw.category || raw.categoria || raw.segmento || '').trim(),
    cpfCnpj: String(raw.cpfCnpj || raw.cpf || raw.cnpj || '').trim(),
    email: String(raw.email || '').trim(),
    notes: String(raw.notes || raw.observacoes || raw.observacao || raw.obs || '').trim()
  };
}

module.exports = {
  VALID_LEAD_STATUSES,
  normalizeSimple,
  normalizeLeadStatus,
  clampTemperature,
  parseBoolFlag,
  phoneTail8,
  formatBrPhoneClean,
  hashApiKey,
  generatePersonalApiKey,
  sanitizeApiKeyEntry,
  findUserByApiKey,
  detectSuspectedBot,
  summarizeConversationForApi,
  appendBotTagToNotes,
  parseClientsCsvText,
  normalizeBatchClientRow
};
