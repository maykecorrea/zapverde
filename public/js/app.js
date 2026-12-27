/* =========================================================================
   Eternity Arcana IA — Frontend Ultra-Simples (Verde & Branco + Guia Clara)
   ========================================================================= */

let authToken = localStorage.getItem('eternityarcana_token') || localStorage.getItem('zapverde_token') || '';
let currentUser = null;
let currentWorkspace = null;
let currentAccess = null;
let currentTab = 'home';
let qrPollTimer = null;
let inboxPollTimer = null;
let ordersPollTimer = null;
let ordersFilterStatus = 'all';
let simRecorder = null;
let simChunks = [];
let simSending = false;
let activeChatId = null;
let lastRenderedChatId = null;
let lastRenderedMsgSignature = '';
let lastRenderedStockBannerSig = '';
let lastRenderedOrdersSig = '';
let lastRenderedOrdersBannerSig = '';
let forceChatScrollToBottom = false;
let inboxPollSeq = 0;
let inboxPollInFlight = false;
let waScrollAnchoredToBottom = true;
let waPendingNewMsgCount = 0;
let waLastMsgCount = 0;
let claraBannerUserExpanded = null;
let appLayoutResizeObserver = null;
let claraHistory = [];
let claraInFlight = false;
let claraMsgSeq = 0;
let waSidebarMode = 'chats';
let inboxContacts = [];
let inboxConversations = [];
let editingClientKeptCoupons = [];
let pendingClientCouponFiles = [];
let productsFilterMode = 'all';
const SUPPLIERS_PAGE_SIZE = 40;
const ORDERS_PAGE_SIZE = 30;
let suppliersVisibleLimit = SUPPLIERS_PAGE_SIZE;
let ordersVisibleLimit = ORDERS_PAGE_SIZE;
let prodPreviewBlobUrl = '';
let supDocBlobUrl = '';
let aiRegImageBlobUrl = '';
let aiRegAudioBlobUrl = '';
let clPendingCouponBlobUrls = [];
let aiRegDiscardRecording = false;
let kpiSearchDebounceTimer = null;
let lastKpiCaretStart = null;
let lastKpiCaretEnd = null;
let cachedWebhookCreds = null;
let metaVerifyRevealed = false;
let recWebhookRevealed = false;
const dirtyForms = { business: false, meta: false, n8n: false };

const TAB_PARENT_MAP = {
  home: 'home',
  chat: 'chat',
  orders: 'orders',
  catalog: 'catalog',
  products: 'catalog',
  clients: 'catalog',
  suppliers: 'catalog',
  airegister: 'catalog',
  crm: 'crm',
  ai: 'ai',
  settings: 'settings',
  whatsapp: 'settings',
  recovery: 'settings'
};
const VALID_TABS = new Set(Object.keys(TAB_PARENT_MAP));
const TAB_DEFAULT_CHILD = {
  catalog: 'products',
  settings: 'settings'
};

function resolveCanonicalTab(raw = '') {
  const key = String(raw || '').trim().toLowerCase();
  if (key === 'catalog') return TAB_DEFAULT_CHILD.catalog;
  if (VALID_TABS.has(key)) return key;
  return 'home';
}

function isFocusedInside(containerId) {
  const container = document.getElementById(containerId);
  const active = document.activeElement;
  return Boolean(container && active && container.contains(active));
}

function isMaskedOrBlankSecretClient(val = '') {
  const s = String(val || '').trim();
  if (!s) return true;
  if (/^[•*·.…]+$/.test(s)) return true;
  if (/(\*{3,}|•{2,}|\.{3,})/.test(s)) return true;
  return false;
}

function getResWaSent(res) {
  if (!res || typeof res !== 'object') return false;
  if (typeof res.waSent === 'boolean') return res.waSent;
  if (res.sendRes && typeof res.sendRes.sent === 'boolean') return res.sendRes.sent;
  if (res.result && typeof res.result.sent === 'boolean') return res.result.sent;
  return undefined;
}

function extractBrPhoneParts(raw = '') {
  let d = String(raw || '').replace(/\D/g, '');
  if (!d) return { ddd: '', core8: '' };
  if (d.startsWith('55') && d.length >= 12) d = d.slice(2);
  if (d.length >= 10) {
    const ddd = d.slice(0, 2);
    const local = d.slice(2);
    return { ddd, core8: local.slice(-8) };
  }
  return { ddd: '', core8: d.slice(-8) };
}

function phonesMatchBR(a = '', b = '') {
  const pa = extractBrPhoneParts(a);
  const pb = extractBrPhoneParts(b);
  if (pa.core8.length < 8 || pb.core8.length < 8) return false;
  if (pa.core8 !== pb.core8) return false;
  if (pa.ddd && pb.ddd && pa.ddd !== pb.ddd) return false;
  return true;
}

function pickSupportedAudioMimeType() {
  if (typeof MediaRecorder === 'undefined' || typeof MediaRecorder.isTypeSupported !== 'function') return '';
  const candidates = [
    'audio/webm;codecs=opus',
    'audio/webm',
    'audio/mp4',
    'audio/ogg;codecs=opus',
    'audio/ogg'
  ];
  return candidates.find(m => MediaRecorder.isTypeSupported(m)) || '';
}

function extractAudioExt(mime = '') {
  const m = String(mime || '').toLowerCase();
  if (m.includes('mp4') || m.includes('m4a') || m.includes('aac')) return 'mp4';
  if (m.includes('ogg')) return 'ogg';
  return 'webm';
}

function copyTextToClipboard(text = '', okMsg = 'Copiado!') {
  const str = String(text || '');
  if (!str) return;
  const fallback = () => {
    try {
      const ta = document.createElement('textarea');
      ta.value = str;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.top = '-9999px';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      ta.remove();
      if (ok) showToast(okMsg);
      else showToast('Não foi possível copiar automaticamente. Selecione e copie manualmente.', 'warning');
    } catch (_) {
      showToast('Não foi possível copiar automaticamente. Selecione e copie manualmente.', 'warning');
    }
  };
  if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    navigator.clipboard.writeText(str).then(() => showToast(okMsg)).catch(fallback);
  } else {
    fallback();
  }
}

const NICHE_PRESETS = {
  clinica: {
    niche: 'Clínica / Saúde / Odontologia',
    assistantName: 'Clara',
    hours: 'Segunda a Sexta, 08h às 19h • Sábado, 08h às 13h',
    address: 'Atendimento na clínica com hora marcada',
    servicesAndPrices: 'Avaliação Inicial — R$ 120,00\nLimpeza / Profilaxia — R$ 190,00\nClareamento Dental — R$ 650,00 (parcelamos em 3x)',
    faq: 'Aceitamos Pix, cartão de crédito/débito e emissão de recibo para reembolso.\nPara agendar, basta informar seu nome, procedimento e o melhor dia/horário.',
    tone: 'Muito acolhedora, educada, clara e atenciosa com pacientes'
  },
  barbearia: {
    niche: 'Barbearia / Salão de Beleza',
    assistantName: 'Clara',
    hours: 'Terça a Sábado, das 09h às 20h',
    address: 'Atendimento presencial com hora marcada',
    servicesAndPrices: 'Corte Masculino — R$ 45,00\nBarba Completa — R$ 35,00\nCombo Corte + Barba — R$ 70,00\nSobrancelha — R$ 20,00',
    faq: 'Aceitamos Pix, dinheiro e cartão.\nTrabalhamos com horário marcado para você não pegar fila!',
    tone: 'Simpática, descontraída, ágil e amigável'
  },
  loja: {
    niche: 'Loja / E-commerce',
    assistantName: 'Clara',
    hours: 'Atendimento 24h pelo WhatsApp • Envios de Seg a Sex',
    address: 'Enviamos para todo o Brasil via Correios e Motoboy local',
    servicesAndPrices: 'Produto Destaque — R$ 149,90 (5% de desconto no Pix)\nKit Promocional 2 Unidades — R$ 259,90 (Frete Grátis)',
    faq: 'Pagamentos via Pix (aprovação na hora) ou cartão em até 6x sem juros.\nTroca garantida em até 7 dias sem burocracia.',
    tone: 'Empolgada, prestativa, consultiva e focada em ajudar o cliente a escolher'
  },
  imobiliaria: {
    niche: 'Imobiliária / Corretor de Imóveis',
    assistantName: 'Clara',
    hours: 'Segunda a Sábado, das 08h30 às 18h30',
    address: 'Visitas agendadas diretamente no imóvel',
    servicesAndPrices: 'Apartamentos 2 e 3 quartos — a partir de R$ 320.000\nCasas em condomínio — a partir de R$ 580.000\nLocações residenciais — a partir de R$ 1.800/mês',
    faq: 'Trabalhamos com financiamento bancário (Caixa, Itaú, Santander) e uso de FGTS.\nAgendamos visita rápida no dia que for melhor para você.',
    tone: 'Profissional, cordial, confiante e objetiva'
  },
  infoproduto: {
    niche: 'Infoprodutor / Curso Online / Mentoria',
    assistantName: 'Clara',
    hours: 'Atendimento automático 24h • Suporte humano em horário comercial',
    address: '100% Online com acesso imediato após aprovação',
    servicesAndPrices: 'Treinamento Completo Online — R$ 297,00 à vista no Pix ou 12x de R$ 29,70\nMentoria VIP Individual — R$ 997,00',
    faq: 'Acesso vitalício liberado na hora no e-mail após o pagamento.\nGarantia incondicional de 7 dias.',
    tone: 'Inspiradora, clara, amigável e focada em tirar objeções para ajudar a fechar'
  },
  delivery: {
    niche: 'Restaurante / Delivery / Lanchonete',
    assistantName: 'Clara',
    hours: 'Todos os dias, das 18h às 23h30',
    address: 'Retirada no balcão ou entrega rápida em até 35 min',
    servicesAndPrices: 'Combo Especial + Bebida — R$ 39,90\nPorção Família — R$ 68,00\nRefrigerante Lata — R$ 7,00',
    faq: 'Aceitamos Pix, cartão na entrega e vale-refeição.\nInforme seu endereço completo e ponto de referência para calcular a entrega!',
    tone: 'Alegre, rápida, cordial e objetiva'
  }
};

function escapeHtml(str = '') {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function escAttr(str = '') {
  return escapeHtml(str).replace(/'/g, '&#39;');
}

function escJsAttr(val = '') {
  const jsEscaped = String(val ?? '')
    .replace(/\\/g, '\\\\')
    .replace(/'/g, "\\'")
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
  return escAttr(jsEscaped);
}

function sanitizeQrDataUrl(url = '') {
  const clean = String(url || '').trim();
  return /^data:image\/(?:png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=\s]+$/i.test(clean) ? clean : '';
}

function stripLeadingCurrency(val = '') {
  return String(val ?? '').trim().replace(/^(?:R\$\s*)+/i, '').trim();
}

function formatBrPriceLabel(val = '', fallback = 'Sob consulta') {
  const clean = stripLeadingCurrency(val);
  if (!clean) return fallback;
  return `R$ ${clean}`;
}

function simpleTextHash(str = '') {
  const s = String(str ?? '');
  let h = 5381;
  for (let i = 0; i < s.length; i += 1) {
    h = ((h << 5) + h + s.charCodeAt(i)) | 0;
  }
  return `${s.length}:${(h >>> 0).toString(36)}`;
}

function getLocalDayStartMs(dt) {
  return new Date(dt.getFullYear(), dt.getMonth(), dt.getDate()).getTime();
}

function formatChatListDateBr(iso = '', nowRef = null) {
  if (!iso) return '';
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return '';
  const now = nowRef instanceof Date ? nowRef : new Date();
  const diffDays = Math.round((getLocalDayStartMs(now) - getLocalDayStartMs(dt)) / 86400000);
  if (diffDays === 0) {
    return `${String(dt.getHours()).padStart(2, '0')}:${String(dt.getMinutes()).padStart(2, '0')}`;
  }
  if (diffDays === 1) return 'Ontem';
  if (diffDays >= 2 && diffDays <= 6) {
    const weekdays = ['Dom', 'Seg', 'Ter', 'Qua', 'Qui', 'Sex', 'Sáb'];
    return weekdays[dt.getDay()] || '';
  }
  const dd = String(dt.getDate()).padStart(2, '0');
  const mm = String(dt.getMonth() + 1).padStart(2, '0');
  const yy = String(dt.getFullYear()).slice(-2);
  return `${dd}/${mm}/${yy}`;
}

function formatChatDaySeparatorBr(iso = '', nowRef = null) {
  if (!iso) return '';
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return '';
  const now = nowRef instanceof Date ? nowRef : new Date();
  const diffDays = Math.round((getLocalDayStartMs(now) - getLocalDayStartMs(dt)) / 86400000);
  if (diffDays === 0) return 'Hoje';
  if (diffDays === 1) return 'Ontem';
  const dd = String(dt.getDate()).padStart(2, '0');
  const mm = String(dt.getMonth() + 1).padStart(2, '0');
  const yyyy = dt.getFullYear();
  return `${dd}/${mm}/${yyyy}`;
}

function formatFullDateTimeBr(iso = '') {
  if (!iso) return '';
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return '';
  const dd = String(dt.getDate()).padStart(2, '0');
  const mm = String(dt.getMonth() + 1).padStart(2, '0');
  const yyyy = dt.getFullYear();
  const hh = String(dt.getHours()).padStart(2, '0');
  const min = String(dt.getMinutes()).padStart(2, '0');
  return `${dd}/${mm}/${yyyy} às ${hh}:${min}`;
}

function stripWaMarkdown(text = '', maxCodePoints = 0) {
  let clean = String(text ?? '')
    .replace(/\r?\n+/g, ' ')
    .replace(/\*\*([^*\n]+)\*\*/g, '$1')
    .replace(/\*([^*\n]+)\*/g, '$1')
    .replace(/~~([^~\n]+)~~/g, '$1')
    .replace(/~([^~\n]+)~/g, '$1')
    .replace(/(^|[\s([{"'])_([^_\n]+)_(?=$|[\s.,!?;:)\]}"'])/g, '$1$2')
    .replace(/[*~]+/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
  if (maxCodePoints > 0) {
    const chars = Array.from(clean);
    if (chars.length > maxCodePoints) {
      clean = `${chars.slice(0, maxCodePoints).join('').trimEnd()}…`;
    }
  }
  return clean;
}

function normalizeSearch(str = '') {
  return String(str ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function matchesSearchTokens(haystack, query, phoneFields = null) {
  const normQuery = normalizeSearch(query);
  if (!normQuery) return true;
  const hayList = (Array.isArray(haystack) ? haystack : [haystack])
    .map(v => normalizeSearch(v))
    .filter(Boolean);
  const tokens = normQuery.split(' ').filter(Boolean);
  if (tokens.every(tok => hayList.some(h => h.includes(tok)))) return true;

  // Digits-only fallback for phone/CPF/CNPJ fields when query/token has >= 3 digits
  const phoneList = (phoneFields !== null
    ? (Array.isArray(phoneFields) ? phoneFields : [phoneFields])
    : (Array.isArray(haystack) ? haystack : [haystack])
  ).map(v => String(v ?? '').replace(/\D/g, '')).filter(Boolean);

  if (phoneList.length) {
    const matchesDigits = (qd) => {
      if (qd.length < 3) return false;
      const qdNo55 = (qd.startsWith('55') && qd.length >= 12) ? qd.slice(2) : '';
      return phoneList.some(pd => pd.includes(qd) || (qdNo55 && pd.includes(qdNo55)));
    };
    const tokenMatch = tokens.every(tok => {
      if (hayList.some(h => h.includes(tok))) return true;
      const tokDigits = tok.replace(/\D/g, '');
      return !/[a-z]/.test(tok) && matchesDigits(tokDigits);
    });
    if (tokenMatch) return true;
    // Handle formatted multi-token phone queries like "(17) 98185-8726" where "(17)" has < 3 digits
    if (!/[a-z]/.test(normQuery)) {
      const queryDigits = normQuery.replace(/\D/g, '');
      if (matchesDigits(queryDigits)) return true;
    }
  }
  return false;
}

function formatWaBubbleText(text = '') {
  // 1. Escape raw HTML first so user/customer messages can never inject markup
  let safe = escapeHtml(String(text ?? ''));
  // 2. Stash safe https:// URLs before applying markdown so underscores/tildes in URLs stay intact
  const urls = [];
  safe = safe.replace(/https:\/\/[^\s<>"']+/gi, (match) => {
    let url = match;
    let trailing = '';
    while (/[.,;:!?)]$/.test(url)) {
      trailing = url.slice(-1) + trailing;
      url = url.slice(0, -1);
    }
    if (!url || url === 'https://') return match;
    const token = `\u0000URL${urls.length}\u0000`;
    urls.push(url);
    return `${token}${trailing}`;
  });
  // 3. Apply WhatsApp-style bold, italic, and strikethrough
  safe = safe
    .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
    .replace(/\*([^*\n]+)\*/g, '<strong>$1</strong>')
    .replace(/(^|[\s([{"'])(_([^_\n]+)_)(?=$|[\s.,!?;:)\]}"'])/g, '$1<em>$3</em>')
    .replace(/~~([^~\n]+)~~/g, '<del>$1</del>')
    .replace(/~([^~\n]+)~/g, '<del>$1</del>');
  // 4. Restore safe https:// anchors
  safe = safe.replace(/\u0000URL(\d+)\u0000/g, (_, idxStr) => {
    const u = urls[Number(idxStr)] || '';
    return `<a href="${u}" target="_blank" rel="noopener noreferrer" class="underline text-emerald-800 hover:text-emerald-950 break-all">${u}</a>`;
  });
  return safe;
}

function isAudioTranscribed(m) {
  if (!m) return false;
  if (typeof m.audioTranscript === 'string' && m.audioTranscript.trim().length > 0) return true;
  return m.transcribed === true;
}

function cleanAudioDisplayText(text = '') {
  return String(text ?? '').replace(/^(?:🎙️|🎤)\s*/u, '').trim();
}

function syncWaSubtabUI() {
  const activeCls = 'py-1.5 px-1 rounded-lg text-[11px] font-extrabold bg-emerald-600 text-white cursor-pointer transition whitespace-nowrap truncate';
  const idleCls = 'py-1.5 px-1 rounded-lg text-[11px] font-bold text-slate-600 hover:bg-emerald-50 cursor-pointer transition whitespace-nowrap truncate';
  const subChats = document.getElementById('wa-subtab-chats');
  const subAll = document.getElementById('wa-subtab-all');
  const subContacts = document.getElementById('wa-subtab-contacts');
  if (subChats) subChats.className = waSidebarMode === 'chats' ? activeCls : idleCls;
  if (subAll) subAll.className = waSidebarMode === 'all' ? activeCls : idleCls;
  if (subContacts) subContacts.className = waSidebarMode === 'contacts' ? activeCls : idleCls;
  document.getElementById('wa-chats-list')?.classList.toggle('hidden', waSidebarMode === 'contacts');
  document.getElementById('wa-contacts-list')?.classList.toggle('hidden', waSidebarMode !== 'contacts');
}

function setWaSidebarMode(mode = 'chats', shouldRender = true) {
  waSidebarMode = mode === 'all' || mode === 'contacts' ? mode : 'chats';
  syncWaSubtabUI();
  if (shouldRender) renderWhatsAppInboxUI();
}

function syncWaMobilePane() {
  const sidebar = document.getElementById('wa-web-sidebar');
  const pane = document.getElementById('wa-web-chat-pane');
  if (!sidebar || !pane) return;
  const isMobile = window.innerWidth < 1024;
  const hasActive = Boolean(activeChatId && inboxConversations.some(c => c.id === activeChatId));
  if (isMobile) {
    sidebar.classList.toggle('hidden', hasActive);
    sidebar.classList.toggle('flex', !hasActive);
    pane.classList.toggle('hidden', !hasActive);
    pane.classList.toggle('flex', hasActive);
  } else {
    sidebar.classList.remove('hidden');
    sidebar.classList.add('flex');
    pane.classList.remove('hidden');
    pane.classList.add('flex');
  }
}

function updateChatShellHeight() {
  const header = document.getElementById('app-header');
  const shell = document.getElementById('wa-web-shell');
  let offset = header ? Math.ceil(header.getBoundingClientRect().height) : 112;
  if (currentTab === 'chat' && shell) {
    const beta = document.getElementById('global-beta-banner');
    const paused = document.getElementById('global-bot-paused-banner');
    if (beta && !beta.classList.contains('hidden')) offset += Math.ceil(beta.getBoundingClientRect().height) + 8;
    if (paused && !paused.classList.contains('hidden')) offset += Math.ceil(paused.getBoundingClientRect().height) + 8;
    offset += 24;
  }
  document.documentElement.style.setProperty('--app-header-h', `${Math.max(72, offset)}px`);
}

function initChatViewportLayoutObservers() {
  updateChatShellHeight();
  const handleResize = () => {
    updateChatShellHeight();
    if (currentTab === 'chat') syncWaMobilePane();
  };
  window.addEventListener('resize', handleResize, { passive: true });
  if (typeof ResizeObserver === 'function') {
    if (appLayoutResizeObserver) appLayoutResizeObserver.disconnect();
    appLayoutResizeObserver = new ResizeObserver(() => updateChatShellHeight());
    ['app-header', 'global-beta-banner', 'global-bot-paused-banner'].forEach(id => {
      const el = document.getElementById(id);
      if (el) appLayoutResizeObserver.observe(el);
    });
  }
}

function syncClaraBannerCollapse(allDone) {
  const stepsEl = document.getElementById('clara-onboarding-steps');
  const labelEl = document.getElementById('clara-banner-toggle-label');
  const iconEl = document.getElementById('clara-banner-toggle-icon');
  if (!stepsEl) return;
  const shouldExpand = claraBannerUserExpanded !== null ? claraBannerUserExpanded : !allDone;
  stepsEl.classList.toggle('hidden', !shouldExpand);
  if (labelEl) labelEl.textContent = shouldExpand ? 'Ocultar passos' : 'Mostrar passos';
  if (iconEl) iconEl.setAttribute('data-lucide', shouldExpand ? 'chevron-up' : 'chevron-down');
}

window.toggleClaraBannerSteps = function () {
  const stepsEl = document.getElementById('clara-onboarding-steps');
  if (!stepsEl) return;
  const currentlyHidden = stepsEl.classList.contains('hidden');
  claraBannerUserExpanded = currentlyHidden;
  stepsEl.classList.toggle('hidden', !currentlyHidden);
  const labelEl = document.getElementById('clara-banner-toggle-label');
  const iconEl = document.getElementById('clara-banner-toggle-icon');
  if (labelEl) labelEl.textContent = currentlyHidden ? 'Ocultar passos' : 'Mostrar passos';
  if (iconEl) iconEl.setAttribute('data-lucide', currentlyHidden ? 'chevron-up' : 'chevron-down');
  refreshIcons();
};

function updateWaScrollBottomBtn() {
  const btn = document.getElementById('btn-wa-scroll-bottom');
  const lbl = document.getElementById('wa-scroll-bottom-label');
  const box = document.getElementById('wa-active-messages');
  if (!btn || !box || !activeChatId) {
    btn?.classList.add('hidden');
    return;
  }
  const dist = box.scrollHeight - box.scrollTop - box.clientHeight;
  const show = dist > 140;
  btn.classList.toggle('hidden', !show);
  if (lbl) {
    lbl.textContent = waPendingNewMsgCount > 0
      ? `${waPendingNewMsgCount} nova(s) mensagem(ns)`
      : 'Ir para o fim';
  }
}

function autoResizeWaInput(el) {
  if (!el) return;
  el.style.height = 'auto';
  el.style.height = `${Math.min(el.scrollHeight, 128)}px`;
}

function refreshIcons() {
  if (window.lucide) {
    window.lucide.createIcons();
  }
}

let toastTimer = null;
function showToast(msg, typeOrDuration = 'auto', durationArg = 4200) {
  const el = document.getElementById('toast');
  const txt = document.getElementById('toast-msg');
  const iconWrap = document.getElementById('toast-icon-wrap');
  if (!el || !txt) return;

  let type = 'auto';
  let duration = 4200;
  if (typeof typeOrDuration === 'number') {
    duration = typeOrDuration;
  } else {
    type = String(typeOrDuration || 'auto');
    if (typeof durationArg === 'number') duration = durationArg;
  }

  const msgStr = String(msg ?? '');
  if (type === 'auto') {
    if (/^(?:❌|⛔|🚫|erro\b|falha\b)/i.test(msgStr) || /não foi possível|inválid|expirad|bloquead|error/i.test(msgStr)) {
      type = 'error';
    } else if (/^(?:⚠️|⏸️|⏳|atenção|não há\b)/i.test(msgStr)) {
      type = 'warning';
    } else if (/^(?:🔄|✏️|🧹|ℹ️)/.test(msgStr)) {
      type = 'info';
    } else {
      type = 'success';
    }
  }

  const styles = {
    success: { border: 'border-emerald-500/40', icon: 'check-circle-2', iconCls: 'text-emerald-400' },
    error: { border: 'border-rose-500/60', icon: 'x-circle', iconCls: 'text-rose-400' },
    warning: { border: 'border-amber-400/60', icon: 'alert-triangle', iconCls: 'text-amber-400' },
    info: { border: 'border-sky-400/50', icon: 'info', iconCls: 'text-sky-400' }
  };
  const cfg = styles[type] || styles.success;
  el.className = `fixed top-5 right-5 z-[110] bg-slate-900 text-white px-4 py-3 rounded-2xl shadow-2xl border ${cfg.border} text-xs sm:text-sm font-bold flex items-center gap-2.5 max-w-sm animate-fadeIn`;
  if (iconWrap) {
    iconWrap.innerHTML = `<i data-lucide="${cfg.icon}" class="w-4 h-4 ${cfg.iconCls} shrink-0"></i>`;
  }
  txt.textContent = msgStr;
  el.classList.remove('hidden');
  refreshIcons();
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), duration);
}

function setFormEditAlert({ formId, alertId, alertNameId, itemName, saveBtnId, editing, defaultBtnHtml, editBtnHtml, focusId = '' }) {
  const form = document.getElementById(formId);
  const alertEl = document.getElementById(alertId);
  const nameEl = document.getElementById(alertNameId);
  const saveBtn = document.getElementById(saveBtnId);

  if (editing) {
    if (nameEl) nameEl.textContent = itemName || '';
    alertEl?.classList.remove('hidden');
    form?.classList.add('ring-4', 'ring-amber-400', 'border-amber-400');
    if (saveBtn && editBtnHtml) saveBtn.innerHTML = editBtnHtml;
    form?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    if (focusId) {
      setTimeout(() => {
        const inp = document.getElementById(focusId);
        if (inp) {
          inp.focus();
          inp.select?.();
        }
      }, 280);
    }
    const whereText = window.innerWidth >= 1024 ? 'ali no formulário do lado esquerdo' : 'no formulário acima';
    showToast(`✏️ "${itemName}" está ${whereText}! Edite e clique em "Salvar Alterações".`, 6000);
  } else {
    alertEl?.classList.add('hidden');
    form?.classList.remove('ring-4', 'ring-amber-400', 'border-amber-400');
    if (saveBtn && defaultBtnHtml) saveBtn.innerHTML = defaultBtnHtml;
  }
}

async function apiFetch(url, options = {}) {
  const headers = { ...(options.headers || {}) };
  if (authToken) headers['Authorization'] = `Bearer ${authToken}`;
  if (!(options.body instanceof FormData) && !headers['Content-Type']) {
    headers['Content-Type'] = 'application/json';
  }
  const res = await fetch(url, { ...options, headers });
  const data = await res.json().catch(() => ({}));
  if (res.status === 402 && data.code === 'TRIAL_EXPIRED') {
    if (data.access) {
      currentAccess = data.access;
      renderBetaAccessUI();
    }
    throw new Error(data.error || 'Seu período Beta grátis de 7 dias terminou! Assine R$ 39,90/mês para desbloquear.');
  }
  if (!res.ok) {
    throw new Error(data.error || `Erro HTTP ${res.status}`);
  }
  return data;
}

/* =========================================================================
   1. AUTENTICAÇÃO
   ========================================================================= */
function showScreen(name) {
  document.getElementById('auth-screen')?.classList.toggle('hidden', name !== 'auth');
  document.getElementById('app-screen')?.classList.toggle('hidden', name !== 'app');
  refreshIcons();
}

function setupAuthHandlers() {
  const tabReg = document.getElementById('tab-register-btn');
  const tabLog = document.getElementById('tab-login-btn');
  const regForm = document.getElementById('register-form');
  const logForm = document.getElementById('login-form');

  tabReg?.addEventListener('click', () => {
    regForm?.classList.remove('hidden');
    logForm?.classList.add('hidden');
    tabReg.className = 'flex-1 py-2.5 text-sm font-extrabold rounded-xl bg-emerald-600 text-white shadow-sm transition cursor-pointer';
    tabLog.className = 'flex-1 py-2.5 text-sm font-bold rounded-xl text-emerald-800 hover:bg-emerald-100/70 transition cursor-pointer';
  });

  tabLog?.addEventListener('click', () => {
    logForm?.classList.remove('hidden');
    regForm?.classList.add('hidden');
    tabLog.className = 'flex-1 py-2.5 text-sm font-extrabold rounded-xl bg-emerald-600 text-white shadow-sm transition cursor-pointer';
    tabReg.className = 'flex-1 py-2.5 text-sm font-bold rounded-xl text-emerald-800 hover:bg-emerald-100/70 transition cursor-pointer';
  });

  regForm?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = document.getElementById('reg-submit-btn');
    try {
      btn.disabled = true;
      const data = await apiFetch('/api/auth/register', {
        method: 'POST',
        body: JSON.stringify({
          name: document.getElementById('reg-name').value.trim(),
          businessName: document.getElementById('reg-business').value.trim(),
          email: document.getElementById('reg-email').value.trim(),
          password: document.getElementById('reg-password').value
        })
      });
      authToken = data.token;
      localStorage.setItem('eternityarcana_token', authToken);
      currentUser = data.user;
      currentWorkspace = data.workspace;
      currentAccess = data.access || null;
      showToast(`Bem-vindo(a), ${currentUser.name.split(' ')[0]}! Você ganhou 7 dias de Beta Test grátis 🎉`);
      await enterApp();
    } catch (err) {
      showToast(err.message);
    } finally {
      btn.disabled = false;
    }
  });

  logForm?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = document.getElementById('login-submit-btn');
    try {
      btn.disabled = true;
      const data = await apiFetch('/api/auth/login', {
        method: 'POST',
        body: JSON.stringify({
          email: document.getElementById('login-email').value.trim(),
          password: document.getElementById('login-password').value
        })
      });
      authToken = data.token;
      localStorage.setItem('eternityarcana_token', authToken);
      currentUser = data.user;
      currentWorkspace = data.workspace;
      showToast(`Olá de volta, ${currentUser.name.split(' ')[0]}!`);
      await enterApp();
    } catch (err) {
      showToast(err.message);
    } finally {
      btn.disabled = false;
    }
  });

  document.getElementById('logout-btn')?.addEventListener('click', () => {
    fetch('/api/auth/logout', { method: 'POST', credentials: 'same-origin' }).catch(() => {});
    clearInterval(qrPollTimer);
    clearInterval(inboxPollTimer);
    clearInterval(ordersPollTimer);
    clearTimeout(prodSearchDebounceTimer);
    clearTimeout(clSearchDebounceTimer);
    clearTimeout(kpiSearchDebounceTimer);
    stopAiRegisterMicIfActive(true);
    if (simRecorder && simRecorder.state !== 'inactive') {
      try { simRecorder.stop(); } catch (_) {}
    }
    if (prodPreviewBlobUrl) {
      try { URL.revokeObjectURL(prodPreviewBlobUrl); } catch (_) {}
      prodPreviewBlobUrl = '';
    }
    if (supDocBlobUrl) {
      try { URL.revokeObjectURL(supDocBlobUrl); } catch (_) {}
      supDocBlobUrl = '';
    }
    if (aiRegImageBlobUrl) {
      try { URL.revokeObjectURL(aiRegImageBlobUrl); } catch (_) {}
      aiRegImageBlobUrl = '';
    }
    if (aiRegAudioBlobUrl) {
      try { URL.revokeObjectURL(aiRegAudioBlobUrl); } catch (_) {}
      aiRegAudioBlobUrl = '';
    }
    while (clPendingCouponBlobUrls.length) {
      try { URL.revokeObjectURL(clPendingCouponBlobUrls.pop()); } catch (_) {}
    }
    inboxPollSeq += 1;
    inboxPollInFlight = false;
    closeKpiModal();
    closeOrderModal();
    closeClientDebtModal();
    closeClientsImportModal();
    closeApiKeysModal();
    closeIgnoredPhonesModal();
    closeSendProductModal();
    closeCouponLightbox();
    closeClaraChat();
    authToken = '';
    localStorage.removeItem('eternityarcana_token');
    localStorage.removeItem('zapverde_token');
    currentUser = null;
    currentWorkspace = null;
    currentAccess = null;
    currentTab = 'home';
    ordersFilterStatus = 'all';
    clientsFilterMode = 'all';
    productsFilterMode = 'all';
    dirtyForms.business = false;
    dirtyForms.meta = false;
    dirtyForms.n8n = false;
    cachedWebhookCreds = null;
    metaVerifyRevealed = false;
    recWebhookRevealed = false;
    claraInFlight = false;
    simSending = false;
    simRecorder = null;
    simChunks = [];
    activeChatId = null;
    lastRenderedChatId = null;
    lastRenderedMsgSignature = '';
    lastRenderedStockBannerSig = '';
    lastRenderedOrdersSig = '';
    lastRenderedOrdersBannerSig = '';
    forceChatScrollToBottom = false;
    waScrollAnchoredToBottom = true;
    waPendingNewMsgCount = 0;
    waLastMsgCount = 0;
    claraHistory = [];
    claraBannerUserExpanded = null;
    waSidebarMode = 'chats';
    inboxContacts = [];
    inboxConversations = [];
    editingClientKeptCoupons = [];
    pendingClientCouponFiles = [];
    aiRegTargetType = 'auto';
    aiRegImageFile = null;
    aiRegAudioBlob = null;
    aiRegAudioFilename = 'cadastro_audio.webm';
    aiRegRecorder = null;
    aiRegRecChunks = [];
    aiRegRecInterval = null;
    aiRegRecSeconds = 0;
    aiRegLastDraft = null;
    aiRegDiscardRecording = false;
    productsVisibleLimit = PRODUCTS_PAGE_SIZE;
    clientsVisibleLimit = CLIENTS_PAGE_SIZE;
    suppliersVisibleLimit = SUPPLIERS_PAGE_SIZE;
    ordersVisibleLimit = ORDERS_PAGE_SIZE;
    activeKpiModalType = null;
    kpiLeadsFilter = 'quente';
    kpiModalSearch = '';
    kpiQuickReplyOpenId = null;
    kpiApptFormOpen = false;
    lastKpiCaretStart = null;
    lastKpiCaretEnd = null;
    try { window.history.replaceState(null, '', window.location.pathname + window.location.search); } catch (_) {}

    const claraBox = document.getElementById('clara-chat-messages');
    if (claraBox) {
      claraBox.innerHTML = `<div class="bg-white border border-emerald-100 rounded-2xl rounded-tl-sm p-3 text-slate-700 leading-relaxed shadow-sm">Oi! Eu sou a <strong>Clara</strong> 😊 Além de tirar dúvidas, eu <strong>converso direto com o bot</strong> para responder clientes, enviar produtos, resolver pendências, pausar/retomar ou ensinar regras. Pode pedir!</div>`;
    }
    const simBox = document.getElementById('sim-messages');
    if (simBox) {
      simBox.innerHTML = `<div class="flex items-start gap-2 max-w-[85%]"><div class="bg-white border border-emerald-100 rounded-2xl rounded-tl-sm px-4 py-2.5 shadow-sm text-xs sm:text-sm text-slate-800">Oi! Finja que você é um cliente mandando mensagem ou <strong>grave um áudio no microfone</strong> aqui embaixo para ver como eu respondo e agendo horários! 😊</div></div>`;
    }
    ['wa-chats-list', 'wa-contacts-list', 'wa-active-messages', 'wa-stock-check-banner', 'wa-chat-product-options', 'aireg-results-panel'].forEach(id => {
      const el = document.getElementById(id);
      if (el) el.innerHTML = '';
    });
    ['wa-inbox-search', 'wa-chat-input', 'wa-chat-product-search', 'prod-search-input', 'cl-search-input', 'sup-search-input', 'orders-search-input', 'aireg-text', 'clara-chat-input', 'meta-access-token'].forEach(id => {
      const el = document.getElementById(id);
      if (el) el.value = '';
    });
    const prodCat = document.getElementById('prod-category-filter');
    if (prodCat) prodCat.value = '';
    document.getElementById('wa-chat-product-drawer')?.classList.add('hidden');
    document.getElementById('wa-inbox-actions-menu')?.classList.add('hidden');
    document.getElementById('wa-stock-check-banner')?.classList.add('hidden');
    document.getElementById('btn-wa-scroll-bottom')?.classList.add('hidden');
    document.getElementById('aireg-image-preview-wrap')?.classList.add('hidden');
    document.getElementById('aireg-image-empty')?.classList.remove('hidden');
    document.getElementById('aireg-audio-preview-wrap')?.classList.add('hidden');
    document.getElementById('app-screen')?.classList.remove('chat-tab-active');
    document.getElementById('clara-floating-widget')?.classList.remove('clara-open');
    document.getElementById('beta-paywall-overlay')?.classList.add('hidden');
    document.getElementById('global-beta-banner')?.classList.add('hidden');
    document.getElementById('global-bot-paused-banner')?.classList.add('hidden');
    document.body.style.overflow = '';
    syncWaSubtabUI();
    showScreen('auth');
    showToast('Você saiu da conta com segurança.', 'info');
  });
}

async function enterApp() {
  try {
    const data = await apiFetch('/api/auth/me');
    currentUser = data.user;
    currentWorkspace = data.workspace;
    currentAccess = data.access || null;
    dirtyForms.business = false;
    dirtyForms.meta = false;
    dirtyForms.n8n = false;
    cachedWebhookCreds = null;
    metaVerifyRevealed = false;
    recWebhookRevealed = false;
    showScreen('app');
    renderAll(data.whatsappLive, data.n8n, { forceForms: true });
    if (!currentAccess?.blocked) {
      const rawHash = window.location.hash.replace(/^#/, '').trim().toLowerCase();
      const restoredTab = (rawHash && VALID_TABS.has(rawHash)) ? rawHash : 'home';
      switchTab(restoredTab, { skipHash: !rawHash });
    } else {
      clearInterval(qrPollTimer);
      clearInterval(inboxPollTimer);
      clearInterval(ordersPollTimer);
    }
    await checkStripeReturnQuery();
  } catch (err) {
    authToken = '';
    localStorage.removeItem('eternityarcana_token');
    localStorage.removeItem('zapverde_token');
    showScreen('auth');
  }
}

/* =========================================================================
   2. NAVEGAÇÃO & RENDERIZAÇÃO GLOBAL
   ========================================================================= */
window.handleHeaderWaPillClick = function () {
  const isConnected = currentWorkspace?.whatsapp?.status === 'connected'
    || (currentWorkspace?.whatsapp?.mode === 'meta_cloud' && Boolean(currentWorkspace?.whatsapp?.hasMetaAccessToken));
  switchTab(isConnected ? 'chat' : 'whatsapp');
};

window.switchTab = function (requestedTab, opts = {}) {
  const prevTab = currentTab;
  const tabName = resolveCanonicalTab(requestedTab);
  const parentTab = TAB_PARENT_MAP[tabName] || 'home';

  if (prevTab === 'airegister' && tabName !== 'airegister') {
    stopAiRegisterMicIfActive(true);
  }

  currentTab = tabName;
  document.querySelectorAll('.tab-panel').forEach(p => p.classList.add('hidden'));
  document.getElementById(`tab-${tabName}`)?.classList.remove('hidden');

  const appScreen = document.getElementById('app-screen');
  if (appScreen) {
    appScreen.classList.toggle('chat-tab-active', tabName === 'chat');
  }
  if (tabName !== 'chat') {
    document.getElementById('wa-inbox-actions-menu')?.classList.add('hidden');
    document.getElementById('btn-wa-clear-unread')?.setAttribute('aria-expanded', 'false');
  }

  // Highlight top-level 7-tab bar
  document.querySelectorAll('.nav-tab-btn').forEach(btn => {
    const active = btn.getAttribute('data-tab') === parentTab;
    if (active) {
      btn.className = 'nav-tab-btn px-3 py-1.5 rounded-xl text-xs font-extrabold flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer transition bg-emerald-600 text-white shadow-sm';
      if (window.innerWidth < 768) {
        btn.scrollIntoView({ behavior: 'smooth', inline: 'center', block: 'nearest' });
      }
    } else {
      btn.className = 'nav-tab-btn px-3 py-1.5 rounded-xl text-xs font-bold flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer transition text-slate-600 hover:bg-emerald-50 hover:text-emerald-700';
    }
  });

  // Sub-nav visibility & active pills
  const catSubnav = document.getElementById('catalog-subnav');
  if (catSubnav) {
    catSubnav.classList.toggle('hidden', parentTab !== 'catalog');
    catSubnav.querySelectorAll('.catalog-subtab-btn').forEach(btn => {
      const act = btn.getAttribute('data-subtab') === tabName;
      btn.className = act
        ? 'catalog-subtab-btn px-3.5 py-2 rounded-xl text-xs font-extrabold flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer transition bg-emerald-600 text-white shadow-sm'
        : 'catalog-subtab-btn px-3.5 py-2 rounded-xl text-xs font-bold flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer transition text-slate-600 hover:bg-emerald-50 hover:text-emerald-700';
    });
  }

  const setSubnav = document.getElementById('settings-subnav');
  if (setSubnav) {
    setSubnav.classList.toggle('hidden', parentTab !== 'settings');
    setSubnav.querySelectorAll('.settings-subtab-btn').forEach(btn => {
      const act = btn.getAttribute('data-subtab') === tabName;
      btn.className = act
        ? 'settings-subtab-btn px-3.5 py-2 rounded-xl text-xs font-extrabold flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer transition bg-emerald-600 text-white shadow-sm'
        : 'settings-subtab-btn px-3.5 py-2 rounded-xl text-xs font-bold flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer transition text-slate-600 hover:bg-emerald-50 hover:text-emerald-700';
    });
  }

  if (!opts.skipHash && authToken && currentWorkspace) {
    try {
      const nextHash = `#${tabName}`;
      if (window.location.hash !== nextHash) {
        window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}${nextHash}`);
      }
    } catch (_) {}
  }

  updateClaraBanner();
  if (tabName === 'chat') {
    requestAnimationFrame(() => {
      updateChatShellHeight();
      syncWaMobilePane();
    });
    refreshWhatsAppInbox(true);
    startInboxPolling();
  } else {
    clearInterval(inboxPollTimer);
  }
  if (tabName === 'orders') {
    refreshOrdersLive(true);
    startOrdersPolling();
  } else {
    clearInterval(ordersPollTimer);
  }
  refreshIcons();
};

function updateClaraBanner() {
  const msgEl = document.getElementById('clara-banner-msg');
  if (!msgEl || !currentWorkspace) return;
  const firstName = (currentUser?.name || '').split(' ')[0] || 'amigo(a)';
  const waConnected = currentWorkspace.whatsapp?.status === 'connected';
  const isPaused = Boolean(currentWorkspace.botPaused);

  const msgs = {
    home: isPaused
      ? `Oi ${firstName}! Seu WhatsApp segue conectado, mas o Bot está em PAUSA. Clique em "Retomar Bot" quando quiser que a IA volte a responder sozinha!`
      : (waConnected
        ? `Tudo verdinho, ${firstName}! Seu WhatsApp está conectado e seus robôs ligados já estão atendendo sozinhos 🌿`
        : `Oi ${firstName}! Vamos começar? Escolha um modelo pronto em "Minha IA" ou conecte seu WhatsApp grátis pelo QR Code em "Configurações"!`),
    airegister: `Aqui é a mágica do Cadastro Automático! Só digitar, mandar uma foto (de produto, tabela, nota, cupom ou cartão) ou gravar um áudio falando — eu leio tudo e preparo Produtos, Clientes e Fornecedores para você revisar!`,
    chat: `Aqui é o seu WhatsApp ao vivo! Alterne entre Não Lidas, Todas e Contatos ou clique em "📦 Produto" para enviar direto no chat!`,
    orders: `Central de Pedidos ao vivo! Tudo que o cliente pedir no WhatsApp cai automaticamente aqui separado dos Leads — clique nos botões para avançar preparo, entrega e avisar o cliente em 1 clique!`,
    settings: `Aqui você gerencia sua Assinatura Stripe, conecta seu WhatsApp, protege números pessoais em Ignorar Telefones e acessa as opções avançadas (Pix, n8n e API Keys)!`,
    whatsapp: waConnected
      ? (isPaused
        ? `Seu número continua conectado normalmente, ${firstName}, mas o Bot está pausado! Clique em "Bot Pausado" lá no topo para religar o atendimento.`
        : `Perfeito, ${firstName}! Seu número está conectado e o Bot está ativo. Para pausar sem desconectar, clique em "Bot Ativo" lá no topo!`)
      : `É super simples: clique em "Gerar QR Code Agora" e aponte a câmera do seu WhatsApp — igualzinho ao WhatsApp Web!`,
    products: `Cadastre seus produtos ou serviços com foto, preço e link do Pix — ou use o filtro "Sem preço" para definir valores rapidamente!`,
    clients: `Aqui na ficha Clientes / Convênio você guarda nomes, telefones, débitos e baixa de convênio — ou importa planilhas CSV em lote!`,
    suppliers: `Organize todos os seus fornecedores com vendedor, WhatsApp, CNPJ, prazo e foto do cartão — ou cadastre pelo Cadastro IA!`,
    ai: `Dica da Clara: clique em um dos botões de segmento aqui em cima (ex: Clínica, Loja, Barbearia) que eu já preencho tudo para você e você testa aqui do lado!`,
    crm: `Aqui aparecem todos os horários que a IA marcou sozinha em ordem cronológica e os clientes marcados como 🔥 Lead Quente!`,
    recovery: `Configure seu Webhook de Recuperação (Kiwify/Hotmart) ou chame manualmente um cliente com Pix pendente — além da sincronia com n8n!`
  };

  msgEl.textContent = msgs[currentTab] || msgs.home;
}

async function loadWebhookCredentials(showErrorToast = false) {
  try {
    const creds = await apiFetch('/api/workspace/webhook-credentials');
    cachedWebhookCreds = creds || null;
    return cachedWebhookCreds;
  } catch (err) {
    if (showErrorToast) showToast(err.message || 'Erro ao buscar credenciais de webhook.', 'error');
    return null;
  }
}

function syncHeaderAndStats() {
  if (!currentWorkspace) return;
  const ws = currentWorkspace;
  const biz = ws.business || {};
  const stats = ws.stats || {};

  const headerBiz = document.getElementById('header-business-name');
  if (headerBiz) headerBiz.textContent = biz.name || 'Meu Negócio';

  const setTxt = (id, val) => { const el = document.getElementById(id); if (el) el.textContent = val; };
  setTxt('stat-messages', stats.messagesAnswered || 0);
  setTxt('stat-audios', stats.audiosTranscribed || 0);
  setTxt('stat-appointments', (ws.appointments || []).length);
  setTxt('stat-leads', (ws.conversations || []).filter(c => c.leadStatus === 'quente').length);
  setTxt('stat-orders', (ws.orders || []).filter(o => o.status !== 'cancelado').length);
  setTxt('stat-recoveries', stats.recoveriesSent || 0);

  const prodCount = (ws.products || []).length;
  const clientCount = (ws.clients || []).length;
  const supCount = (ws.suppliers || []).length;
  setTxt('nav-products-badge', prodCount);
  setTxt('nav-clients-badge', clientCount);
  setTxt('nav-suppliers-badge', supCount);

  const openOrdersCount = (ws.orders || []).filter(o => ['novo', 'preparando', 'saiu_entrega'].includes(o.status)).length;
  const ordBadge = document.getElementById('nav-orders-badge');
  if (ordBadge) {
    ordBadge.textContent = openOrdersCount;
    ordBadge.classList.toggle('hidden', openOrdersCount === 0);
  }

  const unreadChatCount = (ws.conversations || []).filter(c => Number(c.unreadCount || 0) > 0 || c.crm?.pendingStockCheck?.status === 'awaiting_owner').length;
  const chatBadge = document.getElementById('nav-chat-badge');
  if (chatBadge) {
    chatBadge.textContent = unreadChatCount;
    chatBadge.classList.toggle('hidden', unreadChatCount === 0);
  }

  const step1Done = Boolean(prodCount > 0 || (biz.servicesAndPrices && !biz.servicesAndPrices.includes('Consultoria / Atendimento Padrão')));
  const step2Done = Boolean(ws.whatsapp?.status === 'connected' || (ws.whatsapp?.mode === 'meta_cloud' && Boolean(ws.whatsapp?.hasMetaAccessToken)));
  const step3Done = Boolean((ws.recoveries || []).length > 0 || (ws.orders || []).length > 0 || ws.n8n?.enabled);
  const s1El = document.getElementById('step1-icon');
  const s2El = document.getElementById('step2-icon');
  const s3El = document.getElementById('step3-icon');
  if (s1El) s1El.textContent = step1Done ? '✓' : '1';
  if (s2El) s2El.textContent = step2Done ? '✓' : '2';
  if (s3El) s3El.textContent = step3Done ? '✓' : '3';
  const doneCount = [step1Done, step2Done, step3Done].filter(Boolean).length;
  const bannerEl = document.getElementById('clara-onboarding-banner');
  if (bannerEl) {
    bannerEl.classList.toggle('hidden', doneCount === 3);
  }
  const stepBadge = document.getElementById('clara-step-badge');
  if (stepBadge) {
    stepBadge.textContent = doneCount === 3 ? '✅ Tudo pronto e configurado!' : `${doneCount}/3 passos concluídos`;
  }
  syncClaraBannerCollapse(doneCount === 3);

  const quickOrdBtn = document.getElementById('sim-quick-order-btn');
  if (quickOrdBtn) {
    const firstActiveProd = (ws.products || []).find(p => p && p.active !== false);
    quickOrdBtn.textContent = firstActiveProd
      ? `Quero pedir 1 ${firstActiveProd.name}, entrega na Rua Brasil 100, pago no Pix`
      : 'Quero pedir 1 unidade, entrega na Rua Brasil 100, pago no Pix';
  }
}

function syncBusinessFormFromWorkspace(force = false) {
  if (!currentWorkspace) return;
  if (!force && (dirtyForms.business || isFocusedInside('business-form'))) return;
  const biz = currentWorkspace.business || {};
  const setVal = (id, v) => { const el = document.getElementById(id); if (el) el.value = v; };
  setVal('biz-name', biz.name || '');
  setVal('biz-assistant-name', biz.assistantName || 'Clara');
  setVal('biz-hours', biz.hours || '');
  setVal('biz-address', biz.address || '');
  setVal('biz-services', biz.servicesAndPrices || '');
  setVal('biz-faq', biz.faq || '');
  setVal('biz-tone', biz.tone || '');
  const DEFAULT_DO_RULES_UI = [
    '- Responder com educação, clareza e rapidez, como uma pessoa real no WhatsApp.',
    '- Ao apresentar produtos, enviar sempre em sequência organizada por marca/tamanho: imagem, nome, preço e descrição de cada produto.',
    '- Confirmar todos os detalhes do pedido ou agendamento (item, quantidade, endereço ou horário) antes de finalizar.',
    '- Informar sempre as formas de pagamento aceitas antes de concluir.',
    '- Quando não tiver certeza de uma informação, avisar que vai confirmar com o responsável e retornar.',
    '- Agradecer o contato e se colocar à disposição ao final do atendimento.'
  ].join('\n');
  const DEFAULT_DONT_RULES_UI = [
    '- Nunca inventar preços, prazos, disponibilidade de estoque ou informações que não estejam cadastradas.',
    '- Nunca conceder descontos, brindes ou condições especiais sem autorização do responsável.',
    '- Nunca falar mal de concorrentes ou de outras marcas.',
    '- Nunca dizer "não temos" para um item sem antes confirmar com o responsável.',
    '- Nunca discutir com o cliente ou enviar mensagens confusas ou longas demais.'
  ].join('\n');
  setVal('biz-do-rules', biz.doRules !== undefined ? biz.doRules : DEFAULT_DO_RULES_UI);
  setVal('biz-dont-rules', biz.dontRules !== undefined ? biz.dontRules : DEFAULT_DONT_RULES_UI);
  setVal('biz-owner-whatsapp', biz.ownerWhatsapp ? (formatBrPhoneMask(biz.ownerWhatsapp) || biz.ownerWhatsapp) : '');
  renderBusinessConnectedWa(currentWorkspace.whatsapp?.phoneNumber || '', currentWorkspace.whatsapp?.status === 'connected');
  renderBusinessExtraPhones(biz.additionalPhones || []);
  const simHeader = document.getElementById('sim-header-name');
  if (simHeader) simHeader.textContent = `${biz.assistantName || 'Clara'} • ${biz.name || 'Simulador'}`;
}

function syncIntegrationsFormFromWorkspace(force = false) {
  if (!currentWorkspace) return;
  const ws = currentWorkspace;
  const wa = ws.whatsapp || {};
  const apiKeys = ws.apiKeys || {};
  const salesRec = ws.automations?.salesRecovery || {};
  const origin = window.location.origin;

  const metaWebhookEl = document.getElementById('meta-webhook-url');
  if (metaWebhookEl) metaWebhookEl.textContent = `${origin}/api/webhook/meta/${ws.id}`;

  const metaTokenEl = document.getElementById('meta-verify-token-display');
  const metaRevealBtn = document.getElementById('btn-reveal-meta-verify');
  if (metaTokenEl) {
    if (metaVerifyRevealed && cachedWebhookCreds?.metaVerifyToken) {
      metaTokenEl.textContent = cachedWebhookCreds.metaVerifyToken;
    } else {
      metaTokenEl.textContent = wa.hasMetaVerifyToken
        ? (wa.metaVerifyTokenHint || '•••••••• (salvo)')
        : 'Não configurado';
    }
  }
  if (metaRevealBtn) metaRevealBtn.textContent = metaVerifyRevealed ? 'Ocultar' : 'Revelar';

  const recWebhookEl = document.getElementById('recovery-webhook-url');
  const recRevealBtn = document.getElementById('reveal-recovery-webhook-btn');
  if (recWebhookEl) {
    if (recWebhookRevealed && cachedWebhookCreds?.recoveryWebhookSecret) {
      recWebhookEl.textContent = `${origin}/api/webhook/recovery/${cachedWebhookCreds.recoveryWebhookSecret}`;
    } else {
      const hint = salesRec.hasWebhookSecret ? (salesRec.webhookSecretHint || '••••••••') : 'nao-configurado';
      recWebhookEl.textContent = `${origin}/api/webhook/recovery/${hint}`;
    }
  }
  if (recRevealBtn) recRevealBtn.textContent = recWebhookRevealed ? 'Ocultar' : 'Revelar';

  if (force || (!dirtyForms.meta && !isFocusedInside('wa-panel-meta'))) {
    const phoneIdEl = document.getElementById('meta-phone-id');
    if (phoneIdEl) phoneIdEl.value = wa.metaPhoneNumberId || '';
    const tokenEl = document.getElementById('meta-access-token');
    const tokenHintEl = document.getElementById('meta-access-token-hint');
    if (tokenEl) {
      if (force) tokenEl.value = '';
      tokenEl.placeholder = wa.hasMetaAccessToken
        ? `Token salvo (${wa.metaAccessTokenHint || '••••'}) — deixe em branco para manter`
        : 'Cole seu token da Meta Cloud API';
    }
    if (tokenHintEl) {
      if (wa.hasMetaAccessToken) {
        tokenHintEl.textContent = `✓ Configurado (${wa.metaAccessTokenHint || 'salvo com segurança'}). Deixe vazio para manter o token atual.`;
        tokenHintEl.classList.remove('hidden');
      } else {
        tokenHintEl.textContent = '';
        tokenHintEl.classList.add('hidden');
      }
    }
  }

  const n8nCountEl = document.getElementById('n8n-events-count');
  if (n8nCountEl) n8nCountEl.textContent = ws.n8n?.totalDispatched || 0;
  if (force || (!dirtyForms.n8n && document.activeElement?.id !== 'n8n-webhook-input')) {
    const n8nInp = document.getElementById('n8n-webhook-input');
    if (n8nInp) n8nInp.value = ws.n8n?.webhookUrl || 'http://127.0.0.1:5678/webhook/zapverde-events';
  }

  // Settings -> Avançado credential hints
  const setStatus = (id, text) => { const el = document.getElementById(id); if (el) el.textContent = text; };
  setStatus('cred-status-groq', apiKeys.hasGroqKey ? `Configurada (${apiKeys.groqKeyHint || '••••'})` : 'Chave padrão do servidor');
  setStatus('cred-status-meta-token', wa.hasMetaAccessToken ? `Configurado (${wa.metaAccessTokenHint || '••••'})` : 'Não configurado');
  setStatus('cred-status-meta-verify', metaVerifyRevealed && cachedWebhookCreds?.metaVerifyToken
    ? cachedWebhookCreds.metaVerifyToken
    : (wa.hasMetaVerifyToken ? (wa.metaVerifyTokenHint || 'Configurado') : 'Não configurado'));
  setStatus('cred-status-rec-webhook', recWebhookRevealed && cachedWebhookCreds?.recoveryWebhookSecret
    ? cachedWebhookCreds.recoveryWebhookSecret
    : (salesRec.hasWebhookSecret ? (salesRec.webhookSecretHint || 'Configurado') : 'Não configurado'));
}

function renderAll(waLive = null, n8nInfo = null, opts = {}) {
  if (!currentWorkspace) return;
  const ws = currentWorkspace;
  const forceForms = Boolean(opts.forceForms);

  syncHeaderAndStats();

  // Toggles
  document.querySelectorAll('.auto-toggle').forEach(chk => {
    const key = chk.getAttribute('data-auto');
    chk.checked = Boolean(ws.automations?.[key]?.enabled);
  });
  const homeN8nToggle = document.getElementById('home-n8n-toggle');
  if (homeN8nToggle) homeN8nToggle.checked = Boolean(ws.n8n?.enabled);

  syncBusinessFormFromWorkspace(forceForms);
  syncIntegrationsFormFromWorkspace(forceForms);

  if (n8nInfo) {
    renderN8nStatus(n8nInfo);
  }
  if (waLive) {
    renderWhatsAppLive(waLive);
  } else {
    renderWhatsAppLive({
      status: ws.whatsapp?.status || 'disconnected',
      phoneNumber: ws.whatsapp?.phoneNumber || ''
    });
  }

  renderActivityFeed();
  renderBotPauseState();
  renderIgnoredPhonesUI();
  renderBillingButton();
  renderOrders();
  renderProducts();
  renderClients();
  renderSuppliers();
  syncInboxFromWorkspace();
  renderWhatsAppInboxUI();
  renderAppointments();
  renderLeads();
  renderRecoveries();
  if (activeKpiModalType) renderKpiModalContent();
  updateClaraBanner();
  refreshIcons();
}

function syncInboxFromWorkspace() {
  if (!currentWorkspace) return;
  inboxConversations = [...(currentWorkspace.conversations || [])].sort(
    (a, b) => new Date(b.lastMessageAt || 0) - new Date(a.lastMessageAt || 0)
  );
  const map = new Map();
  for (const c of (currentWorkspace.waContacts || [])) {
    const k = c.phone || c.jid;
    if (k) map.set(k, c);
  }
  for (const conv of inboxConversations) {
    const k = conv.customerPhone || conv.jid;
    if (k && !map.has(k)) {
      map.set(k, {
        jid: conv.jid || (conv.customerPhone ? `${conv.customerPhone}@s.whatsapp.net` : ''),
        phone: conv.customerPhone || '',
        name: conv.customerName || `+${conv.customerPhone}`,
        avatarUrl: conv.avatarUrl || ''
      });
    }
  }
  inboxContacts = Array.from(map.values()).sort((a, b) =>
    String(a.name || '').localeCompare(String(b.name || ''), 'pt-BR')
  );
}

async function refreshWhatsAppInbox(silent = false) {
  if (silent && document.hidden) return;
  if (silent && inboxPollInFlight) return;
  const seq = ++inboxPollSeq;
  inboxPollInFlight = true;
  try {
    const data = await apiFetch('/api/whatsapp/inbox');
    // Guard against stale polling responses overwriting fresher local sends/state
    if (seq !== inboxPollSeq) return;
    inboxContacts = data.contacts || [];
    inboxConversations = data.conversations || [];
    if (currentWorkspace) {
      currentWorkspace.waContacts = inboxContacts;
      currentWorkspace.conversations = inboxConversations;
    }
    if (data.live) renderWhatsAppLive(data.live);
    renderWhatsAppInboxUI();
    if (!silent) showToast(`🔄 ${inboxConversations.length} conversa(s) e ${inboxContacts.length} contato(s) atualizados!`, 'info');
  } catch (err) {
    if (!silent) showToast(err?.message || 'Erro ao atualizar conversas do WhatsApp.', 'error');
  } finally {
    if (seq === inboxPollSeq || inboxPollInFlight) {
      inboxPollInFlight = false;
    }
  }
}

function startInboxPolling() {
  clearInterval(inboxPollTimer);
  inboxPollTimer = setInterval(() => {
    if (currentTab === 'chat' && authToken && !document.hidden) {
      refreshWhatsAppInbox(true);
    }
  }, 4000);
}

function getInitials(name = '') {
  const parts = String(name || 'C').replace(/[^a-zA-ZÀ-ÿ0-9\s]/g, '').trim().split(/\s+/);
  if (!parts[0]) return 'C';
  return ((parts[0][0] || '') + (parts[1]?.[0] || '')).toUpperCase();
}

function buildAvatarHtml(avatarUrl, name, sizeClasses = 'w-11 h-11 text-xs', extraWrapClasses = 'bg-emerald-100 text-emerald-800 border border-emerald-200') {
  const initials = escapeHtml(getInitials(name));
  if (avatarUrl) {
    return `<div class="${sizeClasses} rounded-full ${extraWrapClasses} font-extrabold flex items-center justify-center shrink-0 overflow-hidden"><img src="${escapeHtml(avatarUrl)}" alt="" class="w-full h-full object-cover" onerror="this.style.display='none';if(this.nextElementSibling)this.nextElementSibling.classList.remove('hidden');"><span class="hidden">${initials}</span></div>`;
  }
  return `<div class="${sizeClasses} rounded-full ${extraWrapClasses} font-extrabold flex items-center justify-center shrink-0 overflow-hidden"><span>${initials}</span></div>`;
}

function renderWhatsAppInboxUI() {
  // Apenas conversas em aberto (mensagens não lidas ou aguardando verificação com o dono)
  const unreadConversations = inboxConversations.filter(
    c => Number(c.unreadCount || 0) > 0 || c.crm?.pendingStockCheck?.status === 'awaiting_owner'
  );

  const navBadge = document.getElementById('nav-chat-badge');
  if (navBadge) {
    navBadge.textContent = unreadConversations.length;
    navBadge.classList.toggle('hidden', unreadConversations.length === 0);
  }

  const chatsCountEl = document.getElementById('wa-chats-count');
  const allCountEl = document.getElementById('wa-all-count');
  const contactsCountEl = document.getElementById('wa-contacts-count');
  if (chatsCountEl) chatsCountEl.textContent = unreadConversations.length;
  if (allCountEl) allCountEl.textContent = inboxConversations.length;
  if (contactsCountEl) contactsCountEl.textContent = inboxContacts.length;

  syncWaSubtabUI();

  const query = normalizeSearch(document.getElementById('wa-inbox-search')?.value || '');

  // Render Unread ('chats') or All ('all') conversations
  const chatsBox = document.getElementById('wa-chats-list');
  if (chatsBox) {
    let baseList = waSidebarMode === 'all' ? inboxConversations : unreadConversations;
    // If user manually opened a read contact while on 'Não Lidas', keep it pinned while active
    if (waSidebarMode === 'chats' && activeChatId && !baseList.some(c => c.id === activeChatId)) {
      const currentActive = inboxConversations.find(c => c.id === activeChatId);
      if (currentActive) baseList = [currentActive, ...baseList];
    }

    const filteredChats = query
      ? inboxConversations.filter(c => matchesSearchTokens([c.customerName, c.customerPhone], query, [c.customerPhone]))
      : baseList;

    if (!filteredChats.length) {
      const isAllMode = waSidebarMode === 'all';
      chatsBox.innerHTML = `
        <div class="p-6 text-center space-y-2.5">
          <div class="w-11 h-11 rounded-full bg-emerald-50 border border-emerald-200 text-emerald-600 flex items-center justify-center mx-auto">
            <i data-lucide="check-check" class="w-5 h-5"></i>
          </div>
          <p class="text-xs font-extrabold text-slate-800">${query ? 'Nenhuma conversa encontrada.' : (isAllMode ? 'Nenhuma conversa registrada ainda.' : 'Tudo em dia! Nenhuma mensagem não lida.')}</p>
          <p class="text-[11px] text-slate-500">${isAllMode
            ? `Assim que seus clientes mandarem mensagem (ou você iniciar em <strong>Contatos</strong>), elas aparecem aqui.`
            : `Para rever conversas já lidas, toque em <strong>Todas (${inboxConversations.length})</strong>. Para iniciar uma nova conversa, abra <strong>Contatos (${inboxContacts.length})</strong>.`}</p>
        </div>
      `;
    } else {
      chatsBox.innerHTML = filteredChats.map(c => {
        const isActive = c.id === activeChatId;
        const lastMsg = (c.messages || []).slice(-1)[0];
        let previewRaw = 'Toque para abrir a conversa';
        if (lastMsg) {
          if (lastMsg.isAudio) {
            const cleanBody = cleanAudioDisplayText(lastMsg.audioTranscript || lastMsg.text || '');
            const label = isAudioTranscribed(lastMsg)
              ? (cleanBody || 'Áudio transcrito')
              : 'Áudio recebido (não transcrito)';
            previewRaw = `🎙️ ${label}`;
          } else {
            previewRaw = stripWaMarkdown(lastMsg.text || '', 52) || 'Toque para abrir a conversa';
          }
        }
        const preview = lastMsg && !lastMsg.isAudio ? previewRaw : stripWaMarkdown(previewRaw, 52);
        const timeStr = formatChatListDateBr(c.lastMessageAt);
        const fullTimeTip = formatFullDateTimeBr(c.lastMessageAt);
        const avatarHtml = buildAvatarHtml(c.avatarUrl, c.customerName);
        const isAwaitingOwner = c.crm?.pendingStockCheck?.status === 'awaiting_owner';
        const unreadDisplay = isAwaitingOwner ? Math.max(1, Number(c.unreadCount || 0)) : Number(c.unreadCount || 0);
        const leadDot = isAwaitingOwner || c.leadStatus === 'aguardando_resposta'
          ? '⏳ '
          : (c.leadStatus === 'quente' ? '🔥 ' : (c.leadStatus === 'morno' ? '🟡 ' : ''));
        const jsChatId = escJsAttr(c.id);
        const jsChatName = escJsAttr(c.customerName || c.customerPhone || 'esta conversa');
        return `
          <div onclick="selectWhatsAppChat('${jsChatId}')" class="w-full text-left px-3.5 py-3 flex items-center gap-2.5 cursor-pointer transition ${isActive ? 'bg-emerald-50 border-l-4 border-l-emerald-600' : 'hover:bg-slate-50'}">
            ${avatarHtml}
            <div class="min-w-0 flex-1">
              <div class="flex items-center justify-between gap-2">
                <span class="text-xs sm:text-sm font-extrabold text-slate-900 truncate">${leadDot}${escapeHtml(c.customerName)}</span>
                <span class="text-[10px] font-bold text-slate-400 shrink-0" title="${escapeHtml(fullTimeTip)}">${escapeHtml(timeStr)}</span>
              </div>
              <div class="flex items-center justify-between gap-2 mt-0.5">
                <span class="text-[11px] text-slate-500 truncate">${escapeHtml(preview)}</span>
                ${unreadDisplay > 0 ? `<span class="text-[10px] font-extrabold ${isAwaitingOwner ? 'bg-amber-500' : 'bg-emerald-600'} text-white px-1.5 py-0.5 rounded-full shrink-0" title="${isAwaitingOwner ? 'Mantida como não lida até o dono responder' : 'Mensagens não lidas'}">${unreadDisplay}</span>` : ''}
              </div>
            </div>
            <button type="button" onclick="event.stopPropagation(); deleteWhatsAppChat('${jsChatId}', '${jsChatName}')" title="Apagar conversa" class="p-1.5 rounded-lg text-slate-400 hover:text-rose-600 hover:bg-rose-50 shrink-0 cursor-pointer transition">
              <i data-lucide="trash-2" class="w-4 h-4"></i>
            </button>
          </div>
        `;
      }).join('');
    }
  }

  // Render Contacts List (Pulled from WhatsApp API)
  const contactsBox = document.getElementById('wa-contacts-list');
  if (contactsBox) {
    const filteredContacts = query
      ? inboxContacts.filter(c => matchesSearchTokens([c.name, c.phone], query, [c.phone]))
      : inboxContacts;

    if (!filteredContacts.length) {
      contactsBox.innerHTML = `
        <div class="p-6 text-center space-y-3">
          <p class="text-xs font-extrabold text-slate-700">Nenhum contato sincronizado ainda.</p>
          <p class="text-[11px] text-slate-500">Para puxar todos os contatos e conversas direto do seu celular pela API do WhatsApp, clique abaixo para gerar um novo pareamento com sincronização completa:</p>
          <button type="button" onclick="forceResyncWhatsAppContacts()" class="zv-btn-primary px-4 py-2 text-xs">🔄 Puxar Contatos via QR Code</button>
        </div>
      `;
    } else {
      contactsBox.innerHTML = filteredContacts.map(c => {
        const safePhone = escapeHtml(c.phone || '');
        const jsPhone = escJsAttr(c.phone || '');
        const jsJid = escJsAttr(c.jid || '');
        const safeName = escapeHtml(c.name || `+${c.phone}`);
        const jsName = escJsAttr(c.name || `+${c.phone}`);
        return `
          <div class="px-3.5 py-2.5 flex items-center justify-between gap-2.5 hover:bg-emerald-50/50 transition">
            <div class="flex items-center gap-2.5 min-w-0 cursor-pointer flex-1" onclick="openChatWithContact('${jsPhone}', '${jsName}', '${jsJid}')">
              ${buildAvatarHtml(c.avatarUrl, c.name, 'w-9 h-9 text-xs', 'bg-emerald-100 text-emerald-800')}
              <div class="min-w-0">
                <span class="text-xs font-extrabold text-slate-900 block truncate">${safeName}</span>
                <span class="text-[11px] text-slate-500 block truncate">+${safePhone}</span>
              </div>
            </div>
            <button type="button" onclick="openChatWithContact('${jsPhone}', '${jsName}', '${jsJid}')" class="zv-btn-soft px-2.5 py-1 text-[11px] shrink-0">
              Conversar
            </button>
          </div>
        `;
      }).join('');
    }
  }

  syncWaMobilePane();
  renderActiveWhatsAppChat();
  refreshIcons();
}

function renderActiveWhatsAppChat() {
  const emptyEl = document.getElementById('wa-chat-empty-state');
  const activeEl = document.getElementById('wa-chat-active-container');
  const conv = inboxConversations.find(c => c.id === activeChatId);

  if (!conv) {
    lastRenderedChatId = null;
    lastRenderedMsgSignature = '';
    lastRenderedStockBannerSig = '';
    forceChatScrollToBottom = false;
    waPendingNewMsgCount = 0;
    waLastMsgCount = 0;
    emptyEl?.classList.remove('hidden');
    activeEl?.classList.add('hidden');
    updateWaScrollBottomBtn();
    return;
  }

  emptyEl?.classList.add('hidden');
  activeEl?.classList.remove('hidden');

  const avEl = document.getElementById('wa-active-avatar');
  if (avEl) {
    const initials = escapeHtml(getInitials(conv.customerName));
    const nextAvatarHtml = conv.avatarUrl
      ? `<img src="${escapeHtml(conv.avatarUrl)}" alt="" class="w-full h-full object-cover" onerror="this.style.display='none';if(this.nextElementSibling)this.nextElementSibling.classList.remove('hidden');"><span class="hidden">${initials}</span>`
      : `<span>${initials}</span>`;
    if (avEl.innerHTML !== nextAvatarHtml) avEl.innerHTML = nextAvatarHtml;
  }
  document.getElementById('wa-active-name').textContent = conv.customerName || `+${conv.customerPhone}`;
  document.getElementById('wa-active-phone').textContent = conv.customerPhone ? `+${conv.customerPhone}` : '';
  document.getElementById('wa-active-lead-badge').textContent =
    conv.crm?.pendingStockCheck?.status === 'awaiting_owner' || conv.leadStatus === 'aguardando_resposta'
      ? '⏳ Verificando c/ dono'
      : (conv.leadStatus === 'pedido'
        ? '🛍️ Pedido'
        : (conv.leadStatus === 'quente' ? '🔥 Lead Quente' : (conv.leadStatus === 'morno' ? '🟡 Morno' : '🟢 Novo')));

  let domChanged = false;
  const scBanner = document.getElementById('wa-stock-check-banner');
  if (scBanner) {
    const sc = conv.crm?.pendingStockCheck;
    const bannerSig = sc
      ? `${conv.id}|${sc.status || ''}|${sc.itemName || ''}|${sc.qty || ''}|${sc.notes || ''}|${sc.ownerPrice || ''}`
      : `${conv.id}|none`;
    if (bannerSig !== lastRenderedStockBannerSig) {
      lastRenderedStockBannerSig = bannerSig;
      domChanged = true;
      if (sc && sc.status === 'awaiting_owner') {
        const jsConvId = escJsAttr(conv.id);
        scBanner.className = 'px-4 py-2.5 bg-amber-50 border-b border-amber-200 shrink-0';
        scBanner.innerHTML = `
          <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
            <div class="min-w-0">
              <p class="text-xs font-extrabold text-amber-950 break-words">⏳ Confirmar estoque com o dono: <span class="underline">${escapeHtml(sc.itemName)}</span>${Number(sc.qty || 1) > 1 ? ` (${Number(sc.qty)}x)` : ''}</p>
              <p class="text-[11px] text-amber-800 whitespace-normal break-words leading-snug">Cliente pediu item fora do menu${sc.notes ? ` • ${escapeHtml(sc.notes)}` : ''}. Informe o valor (opcional) e clique para avisar o cliente:</p>
            </div>
            <div class="flex flex-wrap items-center gap-1.5 shrink-0">
              <input type="text" id="wa-stock-check-price" placeholder="R$ 0,00" class="w-24 px-2.5 py-1.5 rounded-lg border border-amber-300 bg-white text-xs font-bold text-slate-800 focus:outline-none focus:border-emerald-500">
              <button type="button" onclick="resolveStockCheckFromUI('${jsConvId}', 'available')" class="px-2.5 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-[11px] font-extrabold cursor-pointer transition whitespace-nowrap">✅ Tem! Avisar Cliente</button>
              <button type="button" onclick="resolveStockCheckFromUI('${jsConvId}', 'unavailable')" class="px-2.5 py-1.5 rounded-lg bg-rose-600 hover:bg-rose-700 text-white text-[11px] font-extrabold cursor-pointer transition whitespace-nowrap">❌ Não tem</button>
            </div>
          </div>
        `;
      } else if (sc && sc.status === 'owner_confirmed') {
        const cleanOwnerPrice = stripLeadingCurrency(sc.ownerPrice);
        scBanner.className = 'px-4 py-2 bg-emerald-50 border-b border-emerald-200 shrink-0';
        scBanner.innerHTML = `<p class="text-[11px] font-extrabold text-emerald-900 break-words">✅ Dono confirmou <strong>${escapeHtml(sc.itemName)}</strong>${cleanOwnerPrice ? ` por <strong>R$ ${escapeHtml(cleanOwnerPrice)}</strong>` : ''} — aguardando cliente fechar o pedido.</p>`;
      } else if (sc && sc.status === 'owner_unavailable') {
        scBanner.className = 'px-4 py-2 bg-rose-50 border-b border-rose-200 shrink-0';
        scBanner.innerHTML = `<p class="text-[11px] font-extrabold text-rose-800 break-words">❌ Marcado como indisponível: <strong>${escapeHtml(sc.itemName)}</strong> — cliente já foi avisado.</p>`;
      } else {
        scBanner.className = 'hidden';
        scBanner.innerHTML = '';
      }
    }
  }

  const aiLabel = document.getElementById('wa-chat-ai-label');
  if (aiLabel) aiLabel.textContent = conv.aiPaused ? 'IA Pausada (Manual)' : 'IA Ativa';

  const msgBox = document.getElementById('wa-active-messages');
  if (msgBox) {
    const msgs = conv.messages || [];
    const msgSig = `${conv.id}|${msgs.length}|` + msgs.map(m => {
      const cards = Array.isArray(m.productCards) ? m.productCards : (m.productCard ? [m.productCard] : []);
      const cardSig = cards.map(pc => `${pc?.id || ''}:${pc?.imageUrl || ''}:${pc?.price || ''}`).join(';');
      const sentState = m.sent === false ? 'fail' : (m.sentStatus || (m.simulated ? 'sim' : 'ok'));
      const txFlag = isAudioTranscribed(m) ? 1 : 0;
      return `${m.sender || ''}:${m.by || ''}:${m.waMsgId || ''}:${m.timestamp || ''}:${simpleTextHash(m.text)}:${m.isAudio ? 1 : 0}:${txFlag}:${sentState}:${cardSig}:${m.orderSummary ? 1 : 0}`;
    }).join('|');
    const isChatSwitched = conv.id !== lastRenderedChatId;
    const hasMessagesChanged = isChatSwitched || msgSig !== lastRenderedMsgSignature;

    if (hasMessagesChanged) {
      const prevScrollTop = msgBox.scrollTop;
      const distFromBottom = msgBox.scrollHeight - msgBox.scrollTop - msgBox.clientHeight;
      const wasNearBottom = distFromBottom <= 80;
      const shouldScrollBottom = isChatSwitched || forceChatScrollToBottom || wasNearBottom;
      const addedCount = !isChatSwitched && msgs.length > waLastMsgCount ? (msgs.length - waLastMsgCount) : 0;

      lastRenderedChatId = conv.id;
      lastRenderedMsgSignature = msgSig;
      waLastMsgCount = msgs.length;
      forceChatScrollToBottom = false;
      waScrollAnchoredToBottom = shouldScrollBottom;
      if (shouldScrollBottom) {
        waPendingNewMsgCount = 0;
      } else if (addedCount > 0) {
        waPendingNewMsgCount += addedCount;
      }
      domChanged = true;

      if (!msgs.length) {
        msgBox.innerHTML = `<div class="text-center py-8"><span class="text-xs font-bold bg-white/90 text-slate-600 px-4 py-2 rounded-full border border-emerald-100 shadow-sm">Envie uma mensagem ou um produto abaixo para iniciar a conversa!</span></div>`;
      } else {
        let prevDayKey = '';
        msgBox.innerHTML = msgs.map(m => {
          const dt = m.timestamp ? new Date(m.timestamp) : null;
          const validDt = dt && !Number.isNaN(dt.getTime()) ? dt : null;
          const dayKey = validDt
            ? `${validDt.getFullYear()}-${String(validDt.getMonth() + 1).padStart(2, '0')}-${String(validDt.getDate()).padStart(2, '0')}`
            : '';
          let daySepHtml = '';
          if (dayKey && dayKey !== prevDayKey) {
            prevDayKey = dayKey;
            const sepLabel = formatChatDaySeparatorBr(m.timestamp);
            if (sepLabel) {
              daySepHtml = `
                <div class="wa-date-separator flex justify-center my-2">
                  <span class="px-3 py-1 rounded-full bg-white/95 border border-emerald-200 shadow-xs text-[11px] font-extrabold text-emerald-900">${escapeHtml(sepLabel)}</span>
                </div>
              `;
            }
          }

          const t = validDt ? validDt.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' }) : '';
          const fullTip = formatFullDateTimeBr(m.timestamp);
          const isOut = m.sender !== 'customer';
          const cards = Array.isArray(m.productCards) && m.productCards.length > 0
            ? m.productCards
            : (m.productCard ? [m.productCard] : []);
          const msgTextNorm = String(m.text || '').toLowerCase();
          const prodHtml = cards.length > 0 ? `
            <div class="mt-2 ${cards.length > 1 ? 'grid grid-cols-2 gap-1.5' : 'space-y-1.5 w-44 sm:w-56 max-w-full'}">
              ${cards.map(pc => {
                const nameLower = String(pc.name || '').trim().toLowerCase();
                const alreadyInText = Boolean(pc.imageUrl && nameLower && msgTextNorm.includes(nameLower));
                const pcPriceLbl = formatBrPriceLabel(pc.price, '');
                const pcPixLbl = stripLeadingCurrency(pc.pixPrice);
                const tip = `${pc.name || ''}${pcPriceLbl ? ` — ${pcPriceLbl}` : ''}`;
                if (alreadyInText) {
                  return `
                    <button type="button" onclick="openCouponLightbox('${escJsAttr(pc.imageUrl)}')" title="${escapeHtml(tip)}" class="relative block w-full min-w-0 aspect-square rounded-xl bg-white border border-emerald-200 overflow-hidden cursor-pointer hover:border-emerald-400 transition shadow-xs">
                      <img src="${escapeHtml(pc.imageUrl)}" alt="${escapeHtml(pc.name || 'Produto')}" loading="lazy" class="absolute inset-0 w-full h-full object-contain p-1.5 transition-transform duration-200 hover:scale-105">
                    </button>
                  `;
                }
                return `
                  <div class="rounded-xl bg-white/95 border border-emerald-200 overflow-hidden text-slate-800 shadow-xs min-w-0">
                    ${pc.imageUrl ? `<button type="button" onclick="openCouponLightbox('${escJsAttr(pc.imageUrl)}')" title="${escapeHtml(tip)}" class="relative block w-full aspect-[4/3] bg-white overflow-hidden border-b border-emerald-100 cursor-pointer"><img src="${escapeHtml(pc.imageUrl)}" alt="${escapeHtml(pc.name || 'Produto')}" loading="lazy" class="absolute inset-0 w-full h-full object-contain p-1.5 transition-transform duration-200 hover:scale-105"></button>` : ''}
                    <div class="p-2 flex items-center gap-2">
                      ${!pc.imageUrl ? `<div class="w-8 h-8 rounded-lg bg-emerald-100 text-emerald-700 flex items-center justify-center shrink-0"><i data-lucide="package" class="w-4 h-4"></i></div>` : ''}
                      <div class="min-w-0">
                        <strong class="text-xs block truncate">${escapeHtml(pc.name)}</strong>
                        <span class="text-[11px] font-bold text-emerald-700">${formatBrPriceLabel(pc.price)}${pcPixLbl ? ` • Pix ${formatBrPriceLabel(pc.pixPrice, '')}` : ''}</span>
                      </div>
                    </div>
                  </div>
                `;
              }).join('')}
            </div>
          ` : '';

          const orderTagHtml = m.orderSummary ? `
            <div class="mb-2 px-2.5 py-2 rounded-xl bg-emerald-700 text-white text-[11px] font-extrabold flex items-center justify-between gap-2">
              <span>🛍️ Pedido #${String(m.orderSummary.orderNumber || 1).padStart(3, '0')} salvo em Pedidos!</span>
              <button type="button" onclick="switchTab('orders')" class="underline text-lime-200 cursor-pointer shrink-0">Ver →</button>
            </div>
          ` : '';

          if (isOut) {
            const isFailed = m.sent === false || m.sentStatus === 'failed' || m.sentStatus === 'error';
            const isSim = !isFailed && (m.simulated === true || m.sentStatus === 'simulated' || m.sentStatus === 'local');
            const tickHtml = isFailed
              ? `<span class="text-rose-600 font-extrabold" title="Falha ao enviar no WhatsApp">⚠ Não enviado</span>`
              : (isSim
                ? `<span class="text-slate-500" title="Salvo apenas localmente / simulação">🕒 Local</span>`
                : `<span title="Enviado">✓✓</span>`);
            return `${daySepHtml}
              <div class="flex justify-end">
                <div title="${escapeHtml(fullTip)}" class="bg-[#dcfce7] border border-emerald-200 text-slate-900 rounded-2xl rounded-tr-sm px-3.5 py-2.5 shadow-sm ${cards.length > 1 ? 'w-full max-w-[92%] sm:max-w-[82%]' : 'max-w-[88%] sm:max-w-[82%]'} min-w-0 text-xs sm:text-sm">
                  ${orderTagHtml}
                  <div class="whitespace-pre-line leading-relaxed break-words">${formatWaBubbleText(m.text)}</div>
                  ${prodHtml}
                  <div class="flex items-center justify-end gap-1.5 mt-1 text-[10px] font-bold text-emerald-700 flex-wrap">
                    <span>${m.by === 'ai' ? '🤖 IA' : '👤 Você'}</span>
                    <span title="${escapeHtml(fullTip)}">${t}</span>
                    ${tickHtml}
                  </div>
                </div>
              </div>
            `;
          }

          const hasAudioTx = isAudioTranscribed(m);
          const audioHeaderHtml = m.isAudio
            ? (hasAudioTx
              ? `<span class="block text-[10px] font-extrabold text-emerald-600 mb-0.5">🎙️ Áudio transcrito pelo Whisper:</span>`
              : `<span class="block text-[10px] font-extrabold text-amber-700 mb-0.5">🎙️ Áudio recebido (não transcrito)</span>`)
            : '';
          const rawIncomingText = m.isAudio
            ? cleanAudioDisplayText(hasAudioTx ? (m.audioTranscript || m.text || '') : (m.text || ''))
            : (m.text || '');
          // If untranscribed audio text is just a redundant "Áudio recebido..." label, avoid repeating the header verbatim
          const suppressBody = m.isAudio && !hasAudioTx && /^áudio recebido\b/i.test(rawIncomingText.trim()) && rawIncomingText.trim().length <= 45;
          const bodyHtml = suppressBody
            ? `<div class="text-[11px] text-slate-500 italic">${escapeHtml(rawIncomingText)}</div>`
            : `<div class="whitespace-pre-line leading-relaxed break-words">${formatWaBubbleText(rawIncomingText)}</div>`;

          return `${daySepHtml}
            <div class="flex justify-start">
              <div title="${escapeHtml(fullTip)}" class="bg-white border border-emerald-100 text-slate-800 rounded-2xl rounded-tl-sm px-3.5 py-2.5 shadow-sm max-w-[85%] sm:max-w-[82%] min-w-0 text-xs sm:text-sm break-words">
                ${audioHeaderHtml}
                ${bodyHtml}
                <div class="text-right mt-1 text-[10px] font-semibold text-slate-400" title="${escapeHtml(fullTip)}">${t}</div>
              </div>
            </div>
          `;
        }).join('');

        // Re-anchor scroll to bottom once lazy images finish loading when anchored at bottom
        if (shouldScrollBottom) {
          msgBox.scrollTop = msgBox.scrollHeight;
          msgBox.querySelectorAll('img').forEach(img => {
            if (!img.complete) {
              img.addEventListener('load', () => {
                if (waScrollAnchoredToBottom) msgBox.scrollTop = msgBox.scrollHeight;
              }, { once: true });
            }
          });
        } else {
          msgBox.scrollTop = prevScrollTop;
        }
        updateWaScrollBottomBtn();
      }
    } else if (forceChatScrollToBottom) {
      msgBox.scrollTop = msgBox.scrollHeight;
      forceChatScrollToBottom = false;
      waScrollAnchoredToBottom = true;
      waPendingNewMsgCount = 0;
      updateWaScrollBottomBtn();
    }
  }
  if (domChanged) refreshIcons();
}

window.selectWhatsAppChat = async function (chatId) {
  if (chatId !== activeChatId) {
    forceChatScrollToBottom = true;
    document.getElementById('wa-chat-product-drawer')?.classList.add('hidden');
  }
  activeChatId = chatId;
  const conv = inboxConversations.find(c => c.id === chatId);
  if (conv && conv.unreadCount > 0 && conv.crm?.pendingStockCheck?.status !== 'awaiting_owner') {
    conv.unreadCount = 0;
    inboxPollSeq += 1;
    apiFetch(`/api/whatsapp/chats/${encodeURIComponent(chatId)}/read`, { method: 'POST' }).catch(() => {});
  }
  renderWhatsAppInboxUI();
};

window.deleteWhatsAppChat = async function (chatId, name = '') {
  const label = name || 'esta conversa';
  if (!confirm(`Deseja apagar a conversa de "${label}" do painel?\n(O contato continua salvo na aba Contatos.)`)) return;
  try {
    inboxPollSeq += 1;
    const res = await apiFetch(`/api/whatsapp/chats/${encodeURIComponent(chatId)}`, { method: 'DELETE' });
    if (activeChatId === chatId) {
      activeChatId = null;
      document.getElementById('wa-chat-product-drawer')?.classList.add('hidden');
    }
    if (res.workspace) {
      currentWorkspace = res.workspace;
      syncInboxFromWorkspace();
      syncHeaderAndStats();
      renderWhatsAppInboxUI();
      renderLeads();
      renderActivityFeed();
      if (activeKpiModalType) renderKpiModalContent();
    } else {
      inboxConversations = inboxConversations.filter(c => c.id !== chatId);
      renderWhatsAppInboxUI();
    }
    showToast(`🗑️ Conversa de "${label}" apagada com sucesso!`);
  } catch (err) {
    showToast(err.message, 'error');
  }
};

window.openChatWithContact = async function (phone, name, jid, initialMessage = '') {
  try {
    inboxPollSeq += 1;
    const res = await apiFetch('/api/whatsapp/chats/start', {
      method: 'POST',
      body: JSON.stringify({ phone, name, jid, initialMessage })
    });
    inboxPollSeq += 1;
    currentWorkspace = res.workspace;
    syncInboxFromWorkspace();
    activeChatId = res.conversation.id;
    forceChatScrollToBottom = true;
    document.getElementById('wa-chat-product-drawer')?.classList.add('hidden');
    setWaSidebarMode('chats', false);
    renderWhatsAppInboxUI();
    const sent = getResWaSent(res);
    if (initialMessage && sent === false) {
      showToast(res.sendRes?.reason || '⚠️ Conversa criada, mas a mensagem inicial não foi enviada (verifique conexão do WhatsApp).', 'warning');
    } else if (sent) {
      showToast(`✅ Conversa iniciada e mensagem enviada no WhatsApp (+${res.conversation.customerPhone})!`);
    } else if (res.verified) {
      showToast(`✅ Número verificado no WhatsApp (+${res.conversation.customerPhone})! Envie sua mensagem abaixo.`, 'info');
    }
    return true;
  } catch (err) {
    showToast(err.message, 'error', 6000);
    return false;
  }
};

window.forceResyncWhatsAppContacts = async function () {
  switchTab('whatsapp');
  showToast('Gerando novo QR Code com sincronização completa de contatos e conversas...');
  try {
    renderWhatsAppLive({ status: 'connecting' });
    const data = await apiFetch('/api/whatsapp/qr/start', {
      method: 'POST',
      body: JSON.stringify({ forceReset: true })
    });
    renderWhatsAppLive(data.live);
    startQrPolling();
  } catch (err) {
    showToast(err.message);
  }
};

const PRODUCTS_PAGE_SIZE = 60;
const CLIENTS_PAGE_SIZE = 60;
let productsVisibleLimit = PRODUCTS_PAGE_SIZE;
let clientsVisibleLimit = CLIENTS_PAGE_SIZE;
let prodSearchDebounceTimer = null;
let clSearchDebounceTimer = null;

function isProductPriceMissing(p) {
  return parseBrMoney(p?.price || '') <= 0;
}

function formatProductPriceDisplay(val = '') {
  const num = parseBrMoney(val);
  if (!Number.isFinite(num) || num <= 0) return 'Sob consulta';
  return formatBrPriceLabel(val, 'Sob consulta');
}

function renderProducts() {
  const products = currentWorkspace?.products || [];
  const activeCount = products.filter(p => p.active !== false).length;
  const noPriceCount = products.filter(isProductPriceMissing).length;
  const noPhotoCount = products.filter(p => !p.imageUrl).length;
  const pausedCount = products.filter(p => p.active === false).length;

  const badge = document.getElementById('nav-products-badge');
  if (badge) badge.textContent = products.length;

  const sumLabel = document.getElementById('products-summary-label');
  if (sumLabel) {
    sumLabel.textContent = `${products.length.toLocaleString('pt-BR')} cadastrado(s) • ${activeCount.toLocaleString('pt-BR')} ativo(s) no cérebro da IA`;
  }

  const cntAll = document.getElementById('prod-cnt-all');
  const cntNoPrice = document.getElementById('prod-cnt-noprice');
  const cntNoPhoto = document.getElementById('prod-cnt-nophoto');
  const cntPaused = document.getElementById('prod-cnt-paused');
  if (cntAll) cntAll.textContent = products.length;
  if (cntNoPrice) cntNoPrice.textContent = noPriceCount;
  if (cntNoPhoto) cntNoPhoto.textContent = noPhotoCount;
  if (cntPaused) cntPaused.textContent = pausedCount;

  document.querySelectorAll('.prod-filter-btn').forEach(btn => {
    const f = btn.getAttribute('data-filter');
    const active = f === productsFilterMode;
    if (active) {
      btn.className = f === 'noprice'
        ? 'prod-filter-btn px-3 py-1.5 rounded-xl text-xs font-extrabold bg-amber-600 text-white shadow-sm whitespace-nowrap shrink-0 cursor-pointer transition'
        : 'prod-filter-btn px-3 py-1.5 rounded-xl text-xs font-extrabold bg-emerald-600 text-white shadow-sm whitespace-nowrap shrink-0 cursor-pointer transition';
    } else if (f === 'noprice') {
      btn.className = 'prod-filter-btn px-3 py-1.5 rounded-xl text-xs font-bold bg-amber-50 text-amber-800 hover:bg-amber-100 whitespace-nowrap shrink-0 cursor-pointer transition';
    } else if (f === 'nophoto') {
      btn.className = 'prod-filter-btn px-3 py-1.5 rounded-xl text-xs font-bold bg-sky-50 text-sky-800 hover:bg-sky-100 whitespace-nowrap shrink-0 cursor-pointer transition';
    } else {
      btn.className = 'prod-filter-btn px-3 py-1.5 rounded-xl text-xs font-bold bg-slate-100 text-slate-700 hover:bg-slate-200 whitespace-nowrap shrink-0 cursor-pointer transition';
    }
  });

  // Sync Category Filter Dropdown with live item counts
  const catFilter = document.getElementById('prod-category-filter');
  if (catFilter) {
    const prevCat = catFilter.value;
    const catMap = new Map();
    for (const p of products) {
      const c = p.category || 'Produto';
      catMap.set(c, (catMap.get(c) || 0) + 1);
    }
    const sortedCats = Array.from(catMap.entries()).sort((a, b) => b[1] - a[1]);
    catFilter.innerHTML = `<option value="">Todas as categorias (${products.length.toLocaleString('pt-BR')})</option>` +
      sortedCats.map(([c, count]) => `<option value="${escapeHtml(c)}">${escapeHtml(c)} (${count.toLocaleString('pt-BR')})</option>`).join('');
    if (prevCat && catMap.has(prevCat)) catFilter.value = prevCat;
  }

  // Only active items appear in Recovery Picker & Order/Appointment Datalists
  const activePrioritized = products
    .filter(p => p && p.active !== false)
    .sort((a, b) => (b.imageUrl ? 1 : 0) - (a.imageUrl ? 1 : 0) || Number(b.interestCount || 0) - Number(a.interestCount || 0))
    .slice(0, 200);

  const recSelect = document.getElementById('rec-product-select');
  if (recSelect) {
    const prev = recSelect.value;
    recSelect.innerHTML = `<option value="">📦 Puxar do Catálogo de Produtos...</option>` +
      activePrioritized.map(p => `<option value="${escapeHtml(p.id)}">${escapeHtml(p.name)}${!isProductPriceMissing(p) ? ` — ${formatBrPriceLabel(p.price, '')}` : ''}</option>`).join('');
    if (prev && activePrioritized.some(p => p.id === prev)) recSelect.value = prev;
  }

  const datalist = document.getElementById('products-datalist');
  if (datalist) {
    datalist.innerHTML = activePrioritized.map(p => `<option value="${escapeHtml(p.name)}"></option>`).join('');
  }

  const grid = document.getElementById('products-grid');
  const pagBar = document.getElementById('products-pagination-bar');
  const pagInfo = document.getElementById('products-pagination-info');
  if (!grid) return;

  const query = normalizeSearch(document.getElementById('prod-search-input')?.value || '');
  const selectedCat = document.getElementById('prod-category-filter')?.value || '';

  const filtered = products.filter(p => {
    if (productsFilterMode === 'noprice' && !isProductPriceMissing(p)) return false;
    if (productsFilterMode === 'nophoto' && Boolean(p.imageUrl)) return false;
    if (productsFilterMode === 'paused' && p.active !== false) return false;
    if (selectedCat && (p.category || 'Produto') !== selectedCat) return false;
    if (!query) return true;
    return matchesSearchTokens([p.name, p.category, p.description, p.price], query, []);
  });

  if (!filtered.length) {
    pagBar?.classList.add('hidden');
    grid.innerHTML = `
      <div class="sm:col-span-2 text-center py-10 px-4 rounded-2xl bg-emerald-50/40 border border-dashed border-emerald-200 space-y-2">
        <div class="w-12 h-12 rounded-2xl bg-white border border-emerald-200 text-emerald-600 flex items-center justify-center mx-auto">
          <i data-lucide="package" class="w-6 h-6"></i>
        </div>
        <p class="text-sm font-extrabold text-slate-800">${(query || selectedCat || productsFilterMode !== 'all') ? 'Nenhum produto encontrado nesse filtro.' : 'Seu catálogo está vazio!'}</p>
        <p class="text-xs text-slate-500 max-w-sm mx-auto">${(query || selectedCat || productsFilterMode !== 'all') ? 'Tente outro filtro ou termo de busca.' : 'Cadastre seu primeiro produto ao lado ou clique em <strong>"Carregar 3 Exemplos Prontos"</strong> lá em cima para ver a IA vendendo na hora.'}</p>
      </div>
    `;
    refreshIcons();
    return;
  }

  const visibleSlice = filtered.slice(0, productsVisibleLimit);
  if (pagBar && pagInfo) {
    if (filtered.length > visibleSlice.length) {
      pagBar.classList.remove('hidden');
      pagInfo.textContent = `Mostrando ${visibleSlice.length.toLocaleString('pt-BR')} de ${filtered.length.toLocaleString('pt-BR')} produto(s)`;
      document.getElementById('btn-products-load-more')?.classList.remove('hidden');
    } else if (filtered.length > PRODUCTS_PAGE_SIZE) {
      pagBar.classList.remove('hidden');
      pagInfo.textContent = `Todos os ${filtered.length.toLocaleString('pt-BR')} produto(s) exibidos`;
      document.getElementById('btn-products-load-more')?.classList.add('hidden');
    } else {
      pagBar.classList.add('hidden');
    }
  }

  grid.innerHTML = visibleSlice.map(p => {
    const availPill = p.availability === 'esgotado'
      ? '<span class="text-[10px] font-extrabold bg-rose-100 text-rose-700 px-2 py-0.5 rounded-full">🔴 Esgotado</span>'
      : (p.availability === 'ultimas_unidades'
        ? '<span class="text-[10px] font-extrabold bg-amber-100 text-amber-800 px-2 py-0.5 rounded-full">🟡 Últimas unid.</span>'
        : '<span class="text-[10px] font-extrabold bg-emerald-100 text-emerald-800 px-2 py-0.5 rounded-full">🟢 Disponível</span>');

    const imgHtml = p.imageUrl
      ? `<div class="relative w-full aspect-[4/3] bg-white overflow-hidden border-b border-emerald-100">
           <img src="${escapeHtml(p.imageUrl)}" alt="${escapeHtml(p.name)}" loading="lazy" onclick="openCouponLightbox('${escJsAttr(p.imageUrl)}')" title="Clique para ampliar a foto" class="absolute inset-0 w-full h-full object-contain p-2.5 cursor-pointer transition-transform duration-200 hover:scale-105">
         </div>`
      : `<div class="w-full aspect-[4/3] bg-gradient-to-br from-emerald-50 to-green-100 flex flex-col items-center justify-center text-emerald-600 border-b border-emerald-100">
           <i data-lucide="package" class="w-9 h-9 opacity-80"></i>
           <span class="text-[10px] font-bold text-emerald-700 mt-1">${escapeHtml(p.category || 'Produto')}</span>
         </div>`;

    const missingPrice = isProductPriceMissing(p);
    const priceHtml = missingPrice
      ? `<div class="flex items-center gap-2 flex-wrap">
           <span class="text-sm font-extrabold text-amber-800">Sob consulta</span>
           <button type="button" onclick="quickEditProductPrice('${escJsAttr(p.id)}')" class="text-[10px] font-extrabold bg-amber-100 hover:bg-amber-200 text-amber-900 border border-amber-300 px-2 py-0.5 rounded-full cursor-pointer transition">⚠️ Definir preço</button>
         </div>`
      : `<div class="flex items-baseline gap-2 flex-wrap">
           <button type="button" onclick="quickEditProductPrice('${escJsAttr(p.id)}')" title="Clique para editar preço rápido" class="text-base font-extrabold text-slate-900 hover:text-emerald-700 cursor-pointer transition">${formatBrPriceLabel(p.price)}</button>
           ${parseBrMoney(p.pixPrice) > 0 ? `<span class="text-[11px] font-extrabold text-emerald-700 bg-emerald-50 border border-emerald-200 px-2 py-0.5 rounded-full">Pix ${formatBrPriceLabel(p.pixPrice, '')}</span>` : ''}
         </div>`;

    return `
      <div class="rounded-2xl bg-white border ${p.active === false ? 'border-slate-200 opacity-70' : (missingPrice ? 'border-amber-300' : 'border-emerald-200')} overflow-hidden shadow-sm flex flex-col justify-between transition hover:shadow-md">
        <div>
          <div class="px-3 py-2 bg-emerald-50/40 border-b border-emerald-100 flex items-center justify-between gap-2">
            <div class="flex items-center gap-1.5 min-w-0">${availPill}</div>
            <button type="button" onclick="toggleProductActive('${escJsAttr(p.id)}')" title="${p.active === false ? 'Ativar na IA' : 'Pausar na IA'}" class="text-[10px] font-extrabold px-2.5 py-0.5 rounded-full cursor-pointer shadow-sm shrink-0 ${p.active === false ? 'bg-slate-700 text-white' : 'bg-emerald-600 text-white'}">
              ${p.active === false ? 'Pausado' : 'Ativo na IA'}
            </button>
          </div>
          ${imgHtml}

          <div class="p-3.5 space-y-1.5">
            <span class="text-[10px] font-bold uppercase tracking-wider text-emerald-600">${escapeHtml(p.category || 'Produto')}</span>
            <h4 class="font-extrabold text-slate-900 text-sm leading-snug">${escapeHtml(p.name)}</h4>
            ${priceHtml}
            ${p.description ? `<p class="text-[11px] text-slate-500 line-clamp-2 leading-relaxed">${escapeHtml(p.description)}</p>` : ''}
            <div class="flex items-center justify-between text-[10px] font-bold text-slate-400 pt-1">
              <span>👀 ${p.interestCount || 0} interessado(s) na IA</span>
              ${p.checkoutUrl ? `<span class="text-emerald-600">🔗 Link Pix ativo</span>` : ''}
            </div>
          </div>
        </div>

        <div class="px-3.5 pb-3.5 pt-2 border-t border-slate-100 flex items-center justify-between gap-1.5">
          <button type="button" onclick="openSendProductModal('${escJsAttr(p.id)}')" class="zv-btn-soft flex-1 py-1.5 px-2 text-[11px] flex items-center justify-center gap-1">
            <i data-lucide="send" class="w-3 h-3"></i> Enviar no Whats
          </button>
          <button type="button" onclick="editProduct('${escJsAttr(p.id)}')" title="Editar" class="p-1.5 rounded-lg bg-slate-100 hover:bg-emerald-50 text-slate-600 hover:text-emerald-700 cursor-pointer">
            <i data-lucide="pencil" class="w-3.5 h-3.5"></i>
          </button>
          <button type="button" onclick="deleteProduct('${escJsAttr(p.id)}')" title="Excluir" class="p-1.5 rounded-lg bg-slate-100 hover:bg-rose-50 text-slate-500 hover:text-rose-600 cursor-pointer">
            <i data-lucide="trash-2" class="w-3.5 h-3.5"></i>
          </button>
        </div>
      </div>
    `;
  }).join('');
  refreshIcons();
}

function renderN8nStatus(n8nInfo) {
  const badge = document.getElementById('n8n-status-badge');
  const hLabel = document.getElementById('header-n8n-label');
  const hDot = document.getElementById('header-n8n-dot');
  if (n8nInfo.online) {
    if (badge) {
      badge.className = 'px-3 py-1 rounded-full text-xs font-extrabold bg-emerald-100 text-emerald-800 border border-emerald-200';
      badge.textContent = '🟢 Online na VPS';
    }
    if (hLabel) hLabel.textContent = 'n8n Online';
    if (hDot) hDot.className = 'w-2 h-2 rounded-full bg-emerald-500 animate-pulse';
  } else {
    if (badge) {
      badge.className = 'px-3 py-1 rounded-full text-xs font-extrabold bg-amber-100 text-amber-800 border border-amber-200';
      badge.textContent = '🟡 Iniciando / Standby';
    }
    if (hLabel) hLabel.textContent = 'n8n Standby';
    if (hDot) hDot.className = 'w-2 h-2 rounded-full bg-amber-500';
  }
}

function renderBotPauseState() {
  const isPaused = Boolean(currentWorkspace?.botPaused);

  // 1. Header quick pill (replace innerHTML so Lucide re-renders the SVG cleanly every toggle)
  const headerBtn = document.getElementById('header-bot-pause-btn');
  if (headerBtn) {
    headerBtn.className = isPaused
      ? 'inline-flex items-center gap-1.5 px-2.5 sm:px-3 py-1.5 rounded-full text-xs font-extrabold bg-amber-100 text-amber-900 border border-amber-300 hover:bg-emerald-50 hover:text-emerald-800 hover:border-emerald-300 transition cursor-pointer shadow-sm whitespace-nowrap shrink-0'
      : 'inline-flex items-center gap-1.5 px-2.5 sm:px-3 py-1.5 rounded-full text-xs font-extrabold bg-emerald-50 text-emerald-700 border border-emerald-200 hover:bg-amber-50 hover:text-amber-800 hover:border-amber-300 transition cursor-pointer whitespace-nowrap shrink-0';
    headerBtn.innerHTML = isPaused
      ? `<i data-lucide="play-circle" class="w-3.5 h-3.5 shrink-0"></i><span>Bot Pausado</span>`
      : `<i data-lucide="pause-circle" class="w-3.5 h-3.5 shrink-0"></i><span>Bot Ativo</span>`;
  }

  // 2. Global amber warning banner
  const banner = document.getElementById('global-bot-paused-banner');
  if (banner) banner.classList.toggle('hidden', !isPaused);

  // 3. Connect WhatsApp screen button (next to Gerar QR Code / Desconectar Celular)
  const waBtn = document.getElementById('btn-toggle-bot-pause');
  if (waBtn) {
    waBtn.className = isPaused
      ? 'px-5 py-3.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white border-2 border-emerald-600 text-sm font-extrabold flex items-center gap-2 cursor-pointer transition shadow-sm'
      : 'px-5 py-3.5 rounded-xl bg-amber-50 hover:bg-amber-100 text-amber-800 border-2 border-amber-300 text-sm font-extrabold flex items-center gap-2 cursor-pointer transition';
    waBtn.innerHTML = isPaused
      ? `<i data-lucide="play-circle" class="w-4 h-4"></i><span>Retomar Bot</span>`
      : `<i data-lucide="pause-circle" class="w-4 h-4"></i><span>Pausar Bot</span>`;
  }

  // 4. Reflect pause status in WhatsApp connected badge & hint if connected
  const isConnected = currentWorkspace?.whatsapp?.status === 'connected';
  const phone = currentWorkspace?.whatsapp?.phoneNumber || '';
  const bigBadge = document.getElementById('wa-big-status-badge');
  const qrText = document.getElementById('qr-status-text');
  if (isConnected) {
    if (bigBadge) {
      bigBadge.className = isPaused
        ? 'px-4 py-2 rounded-2xl bg-amber-100 border border-amber-300 text-amber-900 text-xs font-extrabold flex items-center gap-2 shrink-0'
        : 'px-4 py-2 rounded-2xl bg-emerald-100 border border-emerald-300 text-emerald-800 text-xs font-extrabold flex items-center gap-2 shrink-0';
      bigBadge.innerHTML = isPaused
        ? `<span class="w-2.5 h-2.5 rounded-full bg-amber-500"></span><span>Conectado ${phone ? `(+${escapeHtml(phone)})` : ''} • Bot Pausado</span>`
        : `<span class="w-2.5 h-2.5 rounded-full bg-emerald-600 animate-pulse"></span><span>Conectado ${phone ? `(+${escapeHtml(phone)})` : 'e Ativo!'}</span>`;
    }
    if (qrText) {
      qrText.textContent = isPaused
        ? '⏸️ Celular continua conectado, mas o Bot está PAUSADO (não responde sozinho).'
        : '🎉 Celular pareado! A IA já está respondendo automaticamente.';
    }
  }

  refreshIcons();
}

async function toggleGlobalBotPause(targetPaused = null) {
  const nextPaused = targetPaused === null ? !Boolean(currentWorkspace?.botPaused) : Boolean(targetPaused);
  const btns = [
    document.getElementById('header-bot-pause-btn'),
    document.getElementById('btn-toggle-bot-pause'),
    document.getElementById('btn-banner-resume-bot')
  ];
  try {
    btns.forEach(b => { if (b) b.disabled = true; });
    const res = await apiFetch('/api/workspace/bot-pause', {
      method: 'POST',
      body: JSON.stringify({ paused: nextPaused })
    });
    currentWorkspace = res.workspace;
    renderBotPauseState();
    renderActivityFeed();
    if (activeKpiModalType) renderKpiModalContent();
    updateClaraBanner();
    showToast(
      res.botPaused
        ? '⏸️ Bot pausado! Seu WhatsApp continua conectado normalmente, só o robô parou de responder.'
        : '▶️ Bot retomado! Sua IA voltou a atender automaticamente.'
    );
  } catch (err) {
    showToast(err.message);
  } finally {
    btns.forEach(b => { if (b) b.disabled = false; });
  }
}

function renderWhatsAppLive(live) {
  const status = live?.status || 'disconnected';
  const phone = live?.phoneNumber || currentWorkspace?.whatsapp?.phoneNumber || '';
  const isConnected = status === 'connected' || (currentWorkspace?.whatsapp?.mode === 'meta_cloud' && Boolean(currentWorkspace?.whatsapp?.hasMetaAccessToken));
  const isPaused = Boolean(currentWorkspace?.botPaused);

  const pill = document.getElementById('header-wa-pill');
  const dot = document.getElementById('header-wa-dot');
  const label = document.getElementById('header-wa-label');
  const bigBadge = document.getElementById('wa-big-status-badge');
  const qrBox = document.getElementById('qr-box-container');
  const qrText = document.getElementById('qr-status-text');
  const disBtn = document.getElementById('btn-disconnect-qr');
  const step2Icon = document.getElementById('step2-icon');

  if (isConnected) {
    renderBusinessConnectedWa(phone, true);
    if (pill) {
      pill.className = 'inline-flex items-center gap-1.5 px-2 sm:px-3 py-1.5 rounded-full text-xs font-bold bg-emerald-50 text-emerald-700 border border-emerald-200 hover:bg-emerald-100 transition cursor-pointer whitespace-nowrap max-w-[155px] sm:max-w-[205px] min-w-0 shrink-0';
      pill.title = 'WhatsApp conectado — clique para abrir o WhatsApp Web ao vivo';
    }
    if (dot) dot.className = 'w-2 h-2 rounded-full bg-emerald-500 animate-pulse shrink-0';
    if (label) {
      label.textContent = phone ? `WhatsApp +${phone}` : 'WhatsApp Conectado';
      label.title = label.textContent;
    }
    if (bigBadge) {
      bigBadge.className = isPaused
        ? 'px-4 py-2 rounded-2xl bg-amber-100 border border-amber-300 text-amber-900 text-xs font-extrabold flex items-center gap-2 shrink-0'
        : 'px-4 py-2 rounded-2xl bg-emerald-100 border border-emerald-300 text-emerald-800 text-xs font-extrabold flex items-center gap-2 shrink-0';
      bigBadge.innerHTML = isPaused
        ? `<span class="w-2.5 h-2.5 rounded-full bg-amber-500"></span><span>Conectado ${phone ? `(+${escapeHtml(phone)})` : ''} • Bot Pausado</span>`
        : `<span class="w-2.5 h-2.5 rounded-full bg-emerald-600 animate-pulse"></span><span>Conectado ${phone ? `(+${escapeHtml(phone)})` : 'e Ativo!'}</span>`;
    }
    if (qrBox) {
      qrBox.innerHTML = `
        <div class="w-16 h-16 rounded-full bg-emerald-100 text-emerald-600 flex items-center justify-center mb-3">
          <i data-lucide="check-circle-2" class="w-10 h-10"></i>
        </div>
        <span class="text-sm font-extrabold text-emerald-900">WhatsApp Conectado!</span>
        <span class="text-xs text-emerald-700 mt-1">${phone ? `+${escapeHtml(phone)}` : 'Pronto para atender'}</span>
      `;
    }
    if (qrText) {
      qrText.textContent = isPaused
        ? '⏸️ Celular continua conectado, mas o Bot está PAUSADO (não responde sozinho).'
        : '🎉 Celular pareado! A IA já está respondendo automaticamente.';
    }
    disBtn?.classList.remove('hidden');
    if (step2Icon) step2Icon.textContent = '✓';
    clearInterval(qrPollTimer);
  } else if (status === 'qr_ready' && live.qrDataUrl) {
    const safeQrUrl = sanitizeQrDataUrl(live.qrDataUrl);
    if (qrBox) {
      qrBox.innerHTML = safeQrUrl
        ? `<img src="${escapeHtml(safeQrUrl)}" alt="QR Code WhatsApp" class="w-full h-full object-contain rounded-xl">`
        : `<span class="text-xs font-bold text-rose-700">QR Code inválido recebido do servidor. Clique em gerar novamente.</span>`;
    }
    if (qrText) qrText.textContent = safeQrUrl
      ? '📱 Escaneie agora no seu WhatsApp (Aparelhos conectados → Conectar)'
      : 'Erro ao validar imagem do QR Code.';
    disBtn?.classList.add('hidden');
  } else if (status === 'connecting') {
    if (qrBox) {
      qrBox.innerHTML = `
        <div class="w-10 h-10 border-4 border-emerald-200 border-t-emerald-600 rounded-full animate-spin mb-3"></div>
        <span class="text-xs font-bold text-emerald-800">Gerando QR Code seguro...</span>
      `;
    }
    if (qrText) qrText.textContent = 'Aguarde 3 segundos...';
  } else {
    renderBusinessConnectedWa(phone, false);
    if (pill) {
      pill.className = 'inline-flex items-center gap-1.5 px-2 sm:px-3 py-1.5 rounded-full text-xs font-bold bg-amber-50 text-amber-700 border border-amber-200 hover:bg-amber-100 transition cursor-pointer whitespace-nowrap max-w-[155px] sm:max-w-[205px] min-w-0 shrink-0';
      pill.title = 'WhatsApp desconectado — clique para conectar via QR Code';
    }
    if (dot) dot.className = 'w-2 h-2 rounded-full bg-amber-500 shrink-0';
    if (label) {
      label.textContent = 'WhatsApp Desconectado';
      label.title = label.textContent;
    }
    if (bigBadge) {
      bigBadge.className = 'px-4 py-2 rounded-2xl bg-amber-50 border border-amber-200 text-amber-800 text-xs font-extrabold flex items-center gap-2 shrink-0';
      bigBadge.innerHTML = `<span class="w-2.5 h-2.5 rounded-full bg-amber-500"></span><span>Aguardando Conexão</span>`;
    }
    if (qrBox) {
      qrBox.innerHTML = `
        <i data-lucide="qr-code" class="w-14 h-14 text-emerald-300 mb-2"></i>
        <span class="text-xs font-bold text-slate-600">Clique no botão verde ao lado para gerar seu QR Code</span>
      `;
    }
    if (qrText) qrText.textContent = 'Pronto para gerar QR Code';
    if (step2Icon) step2Icon.textContent = '2';
    disBtn?.classList.add('hidden');
  }
  refreshIcons();
}

function renderActivityFeed() {
  const box = document.getElementById('activity-feed-list');
  if (!box) return;
  const logs = currentWorkspace?.activityLogs || [];
  if (!logs.length) {
    box.innerHTML = `<p class="text-xs text-slate-500">Nenhuma atividade ainda. Teste a IA na aba "Minha IA & Teste"!</p>`;
    return;
  }
  box.innerHTML = logs.slice(0, 10).map(l => {
    const dt = formatRelativeTimeBr(l.timestamp);
    return `
      <div class="flex items-start gap-3 p-3 rounded-xl bg-emerald-50/50 border border-emerald-100">
        <div class="w-8 h-8 rounded-lg bg-white border border-emerald-200 text-emerald-600 flex items-center justify-center shrink-0">
          <i data-lucide="${escapeHtml(l.icon || 'check-circle')}" class="w-4 h-4"></i>
        </div>
        <div class="min-w-0 flex-1">
          <div class="flex items-center justify-between gap-2">
            <span class="text-xs font-extrabold text-slate-900 truncate">${escapeHtml(l.title)}</span>
            <span class="text-[10px] font-bold text-slate-400 shrink-0">${dt}</span>
          </div>
          <p class="text-xs text-slate-600 mt-0.5">${escapeHtml(l.detail)}</p>
        </div>
      </div>
    `;
  }).join('');
}

function sortAppointmentsChronologically(list = []) {
  return [...list].sort((a, b) => {
    const ka = `${a?.date || '9999-99-99'}T${a?.time || '99:99'}`;
    const kb = `${b?.date || '9999-99-99'}T${b?.time || '99:99'}`;
    return ka.localeCompare(kb);
  });
}

function renderAppointments() {
  const box = document.getElementById('appointments-list');
  if (!box) return;
  const list = sortAppointmentsChronologically(currentWorkspace?.appointments || []);
  if (!list.length) {
    box.innerHTML = `
      <div class="text-center py-6 px-4 rounded-2xl bg-slate-50 border border-dashed border-slate-200">
        <p class="text-xs font-bold text-slate-600">Nenhum agendamento ainda.</p>
        <p class="text-[11px] text-slate-400 mt-1">Teste no Simulador dizendo "Quero agendar amanhã às 15:00" para ver a mágica!</p>
      </div>
    `;
    return;
  }
  box.innerHTML = list.map(a => {
    const phoneFmt = formatBrPhoneMask(a.customerPhone || '') || a.customerPhone || '';
    return `
    <div class="p-3.5 rounded-2xl bg-white border border-emerald-200 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
      <div class="min-w-0">
        <div class="flex items-center gap-2 flex-wrap">
          <span class="text-sm font-extrabold text-slate-900">${escapeHtml(a.customerName)}</span>
          <span class="text-[10px] font-extrabold px-2 py-0.5 rounded-full ${a.reminderSent ? 'bg-emerald-100 text-emerald-700' : 'bg-amber-100 text-amber-700'}">
            ${a.reminderSent ? '✓ Lembrete Enviado' : 'Confirmado'}
          </span>
        </div>
        <p class="text-xs text-slate-600 mt-0.5">${escapeHtml(a.service || 'Atendimento')} • <strong>${escapeHtml(formatDateBr(a.date))} às ${escapeHtml(a.time || '--:--')}</strong></p>
        ${phoneFmt ? `<span class="text-[11px] text-emerald-700 font-semibold">📱 ${escapeHtml(phoneFmt)}</span>` : ''}
      </div>
      <div class="flex items-center gap-2 shrink-0">
        <button type="button" onclick="sendAppointmentReminder('${escJsAttr(a.id)}', this)" class="zv-btn-soft px-3 py-1.5 text-[11px] flex items-center gap-1">
          <i data-lucide="bell-ring" class="w-3.5 h-3.5"></i> Lembrar no Whats
        </button>
        <button type="button" onclick="deleteAppointment('${escJsAttr(a.id)}')" class="p-1.5 rounded-lg text-slate-400 hover:text-rose-600 hover:bg-rose-50 cursor-pointer">
          <i data-lucide="trash-2" class="w-4 h-4"></i>
        </button>
      </div>
    </div>
  `;
  }).join('');
  refreshIcons();
}

function renderLeads() {
  const box = document.getElementById('leads-list');
  if (!box) return;
  // Apenas LEADS (quem ainda NÃO converteu em Pedido confirmado!)
  const list = (currentWorkspace?.conversations || [])
    .filter(c => c.leadStatus !== 'pedido' && c.leadStatus !== 'perdido')
    .sort((a, b) => {
      const rank = { quente: 0, morno: 1, novo: 2 };
      const ra = rank[a.leadStatus] ?? 3;
      const rb = rank[b.leadStatus] ?? 3;
      if (ra !== rb) return ra - rb;
      return new Date(b.lastMessageAt || 0) - new Date(a.lastMessageAt || 0);
    });
  if (!list.length) {
    box.innerHTML = `
      <div class="text-center py-8 px-4 rounded-2xl bg-slate-50 border border-dashed border-slate-200">
        <p class="text-xs font-bold text-slate-600">Nenhum Lead em negociação pendente.</p>
        <p class="text-[11px] text-slate-400 mt-1">Quem perguntar preços ou tirar dúvidas aparece aqui. Quem fechar pedido vai direto para a aba <strong>Pedidos</strong>!</p>
      </div>
    `;
    return;
  }
  box.innerHTML = list.slice(0, 12).map(c => {
    const badge = c.leadStatus === 'quente'
      ? '<span class="text-[10px] font-extrabold bg-orange-100 text-orange-700 border border-orange-200 px-2.5 py-0.5 rounded-full">🔥 Quente</span>'
      : (c.leadStatus === 'morno'
        ? '<span class="text-[10px] font-extrabold bg-amber-100 text-amber-800 border border-amber-200 px-2.5 py-0.5 rounded-full">🟡 Morno</span>'
        : (c.leadStatus === 'aguardando_resposta'
          ? '<span class="text-[10px] font-extrabold bg-amber-100 text-amber-900 border border-amber-300 px-2.5 py-0.5 rounded-full">⏳ Verificando c/ dono</span>'
          : (c.leadStatus === 'novo'
            ? '<span class="text-[10px] font-extrabold bg-emerald-100 text-emerald-700 border border-emerald-200 px-2.5 py-0.5 rounded-full">🟢 Novo</span>'
            : `<span class="text-[10px] font-extrabold bg-sky-100 text-sky-800 border border-sky-200 px-2.5 py-0.5 rounded-full">${escapeHtml(String(c.leadStatus || 'novo').replace(/_/g, ' '))}</span>`)));
    const crm = c.crm || {};
    const crmBadges = [];
    if (crm.temperature !== undefined && crm.temperature !== null) {
      crmBadges.push(`<span class="text-[10px] font-extrabold bg-orange-50 text-orange-800 border border-orange-200 px-2 py-0.5 rounded-full">🌡️ ${escapeHtml(String(crm.temperature))}/10</span>`);
    }
    if (crm.hasBot === true) {
      crmBadges.push(`<span class="text-[10px] font-extrabold bg-purple-100 text-purple-800 border border-purple-200 px-2 py-0.5 rounded-full">🤖 (possui bot)</span>`);
    }
    if (crm.answeredBy) {
      crmBadges.push(`<span class="text-[10px] font-bold bg-slate-100 text-slate-700 px-2 py-0.5 rounded-full">💬 ${escapeHtml(crm.answeredBy)}</span>`);
    }
    const crmLineHtml = crmBadges.length || crm.nextStep || crm.contactResult
      ? `<div class="space-y-1">
          ${crmBadges.length ? `<div class="flex flex-wrap gap-1">${crmBadges.join('')}</div>` : ''}
          ${crm.contactResult ? `<p class="text-[11px] text-slate-600"><strong>Resultado:</strong> ${escapeHtml(crm.contactResult)}</p>` : ''}
          ${crm.nextStep ? `<p class="text-[11px] text-emerald-800"><strong>Próximo passo:</strong> ${escapeHtml(crm.nextStep)}</p>` : ''}
        </div>`
      : '';
    const rawLastMsg = (c.messages || []).slice(-1)[0]?.text || '';
    const lastMsg = stripWaMarkdown(rawLastMsg, 120);
    const phoneFormatted = formatBrPhoneMask(c.customerPhone || '') || c.customerPhone || '';
    return `
      <div class="p-4 rounded-2xl bg-white border ${c.leadStatus === 'quente' ? 'border-orange-200 bg-gradient-to-br from-white to-orange-50/30' : 'border-emerald-100'} space-y-2 transition hover:shadow-sm">
        <div class="flex items-center justify-between gap-2">
          <div class="flex items-center gap-2 min-w-0">
            <div class="w-8 h-8 rounded-full ${c.leadStatus === 'quente' ? 'bg-orange-100 text-orange-700' : 'bg-emerald-100 text-emerald-700'} text-xs font-extrabold flex items-center justify-center shrink-0">
              ${escapeHtml(getInitials(c.customerName))}
            </div>
            <div class="min-w-0">
              <span class="text-sm font-extrabold text-slate-900 block truncate">${escapeHtml(c.customerName || 'Cliente')}</span>
              ${phoneFormatted ? `<span class="text-[11px] font-semibold text-emerald-700">📱 ${escapeHtml(phoneFormatted)}</span>` : ''}
            </div>
          </div>
          <div class="flex items-center gap-1.5 shrink-0">
            ${badge}
            <button type="button" onclick="deleteWhatsAppChat('${escJsAttr(c.id)}', '${escJsAttr(c.customerName || '')}')" title="Apagar conversa" class="p-1 rounded-lg text-slate-400 hover:text-rose-600 hover:bg-rose-50 cursor-pointer"><i data-lucide="trash-2" class="w-3.5 h-3.5"></i></button>
          </div>
        </div>
        <p class="text-xs text-emerald-900 bg-emerald-50/60 border border-emerald-100 rounded-xl px-2.5 py-1.5 font-semibold">✨ ${escapeHtml(c.leadSummary || 'Em atendimento')}</p>
        ${crmLineHtml}
        ${lastMsg ? `<p class="text-[11px] text-slate-500 line-clamp-2 italic">"${escapeHtml(lastMsg)}"</p>` : ''}
        <div class="flex flex-wrap items-center justify-between gap-2 pt-1.5 border-t border-slate-100">
          <span class="text-[10px] font-bold text-slate-400">${(c.messages || []).length} msg • ${formatRelativeTimeBr(c.lastMessageAt)}</span>
          <div class="flex items-center gap-1.5">
            <button type="button" onclick="openConversationFromModal('${escJsAttr(c.id)}')" class="px-2.5 py-1 rounded-lg bg-slate-100 hover:bg-emerald-50 text-slate-700 hover:text-emerald-800 text-[11px] font-bold cursor-pointer transition">💬 Chat</button>
            <button type="button" onclick="convertLeadToOrder('${escJsAttr(c.id)}')" class="px-2.5 py-1 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-[11px] font-extrabold cursor-pointer transition">🛍️ Virar Pedido</button>
          </div>
        </div>
      </div>
    `;
  }).join('');
  refreshIcons();
}

function renderRecoveries() {
  const box = document.getElementById('recoveries-list');
  if (!box) return;
  const list = [...(currentWorkspace?.recoveries || [])].sort(
    (a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0)
  );
  if (!list.length) {
    box.innerHTML = `<p class="text-xs text-slate-500 text-center py-3">Nenhuma recuperação disparada ainda. Teste preenchendo o formulário acima!</p>`;
    return;
  }
  box.innerHTML = list.map(r => {
    const phoneFmt = formatBrPhoneMask(r.customerPhone || '') || r.customerPhone || '';
    const badge = r.status === 'recuperado'
      ? '<span class="text-[10px] font-extrabold bg-emerald-600 text-white px-2.5 py-0.5 rounded-full">💰 Recuperado!</span>'
      : (r.status === 'enviado'
        ? '<span class="text-[10px] font-extrabold bg-emerald-100 text-emerald-800 px-2.5 py-0.5 rounded-full">✓ Enviado</span>'
        : (r.status === 'falha_envio'
          ? '<span class="text-[10px] font-extrabold bg-rose-100 text-rose-800 px-2.5 py-0.5 rounded-full">⚠ Falha no envio</span>'
          : '<span class="text-[10px] font-extrabold bg-amber-100 text-amber-800 px-2.5 py-0.5 rounded-full">⏳ Agendado</span>'));
    return `
      <div class="p-3.5 rounded-2xl bg-white border border-emerald-100 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
        <div class="min-w-0">
          <div class="flex items-center gap-2 flex-wrap">
            <span class="text-xs sm:text-sm font-extrabold text-slate-900">${escapeHtml(r.customerName)}</span>
            ${badge}
          </div>
          <p class="text-xs text-slate-600">${escapeHtml(r.product)} ${r.value ? `• <strong>${escapeHtml(formatBrPriceLabel(r.value, r.value))}</strong>` : ''} • 📱 ${escapeHtml(phoneFmt)}</p>
        </div>
        <div class="flex items-center gap-1.5 shrink-0">
          ${r.status !== 'recuperado' ? `
            <button type="button" onclick="markRecovered('${escJsAttr(r.id)}')" class="zv-btn-soft px-3 py-1.5 text-[11px]">
              Marcar Pago ✓
            </button>
          ` : ''}
          <button type="button" onclick="deleteRecovery('${escJsAttr(r.id)}')" title="Excluir recuperação" class="p-1.5 rounded-lg text-slate-400 hover:text-rose-600 hover:bg-rose-50 cursor-pointer">
            <i data-lucide="trash-2" class="w-4 h-4"></i>
          </button>
        </div>
      </div>
    `;
  }).join('');
  refreshIcons();
}

/* =========================================================================
   3. HANDLERS DE AUTOMAÇÕES, WHATSAPP, SIMULADOR, AGENDA, PIX & CLARA
   ========================================================================= */
function setupAppHandlers() {
  // Nav tabs
  document.querySelectorAll('.nav-tab-btn').forEach(btn => {
    btn.addEventListener('click', () => switchTab(btn.getAttribute('data-tab')));
  });

  // Auto toggles (1-click save)
  document.querySelectorAll('.auto-toggle').forEach(chk => {
    chk.addEventListener('change', async () => {
      const key = chk.getAttribute('data-auto');
      try {
        const res = await apiFetch('/api/workspace/automations', {
          method: 'POST',
          body: JSON.stringify({ [key]: { enabled: chk.checked } })
        });
        currentWorkspace = res.workspace;
        showToast(chk.checked ? '✅ Robô ligado com sucesso!' : '⏸️ Robô pausado.');
        renderActivityFeed();
      } catch (err) {
        chk.checked = !chk.checked;
        showToast(err.message);
      }
    });
  });

  document.getElementById('home-n8n-toggle')?.addEventListener('change', async (e) => {
    const chk = e.target;
    try {
      const res = await apiFetch('/api/workspace/n8n', {
        method: 'POST',
        body: JSON.stringify({ enabled: chk.checked })
      });
      currentWorkspace = res.workspace;
      syncHeaderAndStats();
      showToast(chk.checked ? '✅ Sincronia com n8n ativada!' : '⏸️ Sincronia com n8n pausada.');
    } catch (err) {
      chk.checked = !chk.checked;
      showToast(err.message, 'error');
    }
  });

  // WhatsApp Mode Switcher (QR Free vs Meta Cloud Free)
  const modeQrBtn = document.getElementById('wa-mode-qr-btn');
  const modeMetaBtn = document.getElementById('wa-mode-meta-btn');
  const panelQr = document.getElementById('wa-panel-qr');
  const panelMeta = document.getElementById('wa-panel-meta');

  modeQrBtn?.addEventListener('click', () => {
    panelQr?.classList.remove('hidden');
    panelMeta?.classList.add('hidden');
    modeQrBtn.className = 'text-left p-5 rounded-2xl border-2 border-emerald-500 bg-emerald-50/70 transition cursor-pointer';
    modeMetaBtn.className = 'text-left p-5 rounded-2xl border-2 border-slate-200 bg-white hover:border-emerald-300 transition cursor-pointer';
  });

  modeMetaBtn?.addEventListener('click', () => {
    panelMeta?.classList.remove('hidden');
    panelQr?.classList.add('hidden');
    modeMetaBtn.className = 'text-left p-5 rounded-2xl border-2 border-emerald-500 bg-emerald-50/70 transition cursor-pointer';
    modeQrBtn.className = 'text-left p-5 rounded-2xl border-2 border-slate-200 bg-white hover:border-emerald-300 transition cursor-pointer';
  });

  // Global Bot Pause / Resume (keeps WhatsApp connected!)
  document.getElementById('header-bot-pause-btn')?.addEventListener('click', () => toggleGlobalBotPause());
  document.getElementById('btn-toggle-bot-pause')?.addEventListener('click', () => toggleGlobalBotPause());
  document.getElementById('btn-banner-resume-bot')?.addEventListener('click', () => toggleGlobalBotPause(false));

  // Generate QR Code (Baileys Free)
  document.getElementById('btn-generate-qr')?.addEventListener('click', async () => {
    const btn = document.getElementById('btn-generate-qr');
    try {
      btn.disabled = true;
      renderWhatsAppLive({ status: 'connecting' });
      const data = await apiFetch('/api/whatsapp/qr/start', {
        method: 'POST',
        body: JSON.stringify({ forceReset: false })
      });
      renderWhatsAppLive(data.live);
      startQrPolling();
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      btn.disabled = false;
    }
  });

  document.getElementById('btn-disconnect-qr')?.addEventListener('click', async () => {
    const btn = document.getElementById('btn-disconnect-qr');
    try {
      clearInterval(qrPollTimer);
      if (btn) btn.disabled = true;
      const data = await apiFetch('/api/whatsapp/qr/disconnect', { method: 'POST' });
      if (data.workspace) {
        currentWorkspace = data.workspace;
      } else if (currentWorkspace?.whatsapp) {
        currentWorkspace.whatsapp.status = 'disconnected';
        currentWorkspace.whatsapp.phoneNumber = '';
      }
      renderWhatsAppLive({ status: 'disconnected', qrDataUrl: null, phoneNumber: '' });
      renderActivityFeed();
      updateClaraBanner();
      showToast('✅ WhatsApp desconectado com sucesso! Pode gerar um novo QR Code se quiser.');
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      if (btn) btn.disabled = false;
    }
  });

  document.getElementById('meta-phone-id')?.addEventListener('input', () => { dirtyForms.meta = true; });
  document.getElementById('meta-access-token')?.addEventListener('input', () => { dirtyForms.meta = true; });

  document.getElementById('btn-save-meta')?.addEventListener('click', async () => {
    const btn = document.getElementById('btn-save-meta');
    if (btn?.disabled) return;
    try {
      if (btn) btn.disabled = true;
      const phoneId = document.getElementById('meta-phone-id').value.trim();
      const rawToken = document.getElementById('meta-access-token').value.trim();
      const payload = { metaPhoneNumberId: phoneId };
      if (!isMaskedOrBlankSecretClient(rawToken)) {
        payload.metaAccessToken = rawToken;
      }
      const res = await apiFetch('/api/whatsapp/meta', {
        method: 'POST',
        body: JSON.stringify(payload)
      });
      currentWorkspace = res.workspace;
      dirtyForms.meta = false;
      const tokEl = document.getElementById('meta-access-token');
      if (tokEl) tokEl.value = '';
      syncIntegrationsFormFromWorkspace(true);
      syncHeaderAndStats();
      renderWhatsAppLive({ status: currentWorkspace?.whatsapp?.status || 'disconnected', phoneNumber: currentWorkspace?.whatsapp?.phoneNumber || '' });
      renderActivityFeed();
      showToast('✅ API Oficial da Meta salva com sucesso!');
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      if (btn) btn.disabled = false;
    }
  });

  document.getElementById('copy-meta-webhook-btn')?.addEventListener('click', () => {
    copyTextToClipboard(document.getElementById('meta-webhook-url')?.textContent || '', 'URL do Webhook Meta copiada!');
  });

  document.getElementById('btn-reveal-meta-verify')?.addEventListener('click', async () => {
    if (metaVerifyRevealed) {
      metaVerifyRevealed = false;
      syncIntegrationsFormFromWorkspace(false);
      return;
    }
    const creds = await loadWebhookCredentials(true);
    if (creds) {
      metaVerifyRevealed = true;
      syncIntegrationsFormFromWorkspace(false);
    }
  });

  document.getElementById('btn-copy-meta-verify')?.addEventListener('click', async () => {
    const creds = cachedWebhookCreds || await loadWebhookCredentials(true);
    if (creds?.metaVerifyToken) {
      copyTextToClipboard(creds.metaVerifyToken, 'Token de Verificação Meta copiado!');
    } else {
      showToast('Token de Verificação ainda não disponível.', 'warning');
    }
  });

  document.getElementById('reveal-recovery-webhook-btn')?.addEventListener('click', async () => {
    if (recWebhookRevealed) {
      recWebhookRevealed = false;
      syncIntegrationsFormFromWorkspace(false);
      return;
    }
    const creds = await loadWebhookCredentials(true);
    if (creds) {
      recWebhookRevealed = true;
      syncIntegrationsFormFromWorkspace(false);
    }
  });

  document.getElementById('copy-recovery-webhook-btn')?.addEventListener('click', async () => {
    const creds = cachedWebhookCreds || await loadWebhookCredentials(true);
    if (creds?.recoveryWebhookSecret) {
      const fullUrl = `${window.location.origin}/api/webhook/recovery/${creds.recoveryWebhookSecret}`;
      copyTextToClipboard(fullUrl, 'Link do Webhook de Recuperação copiado!');
    } else {
      showToast('Não foi possível obter o link completo do Webhook.', 'warning');
    }
  });

  document.getElementById('btn-settings-reveal-creds')?.addEventListener('click', async () => {
    const creds = await loadWebhookCredentials(true);
    if (creds) {
      metaVerifyRevealed = true;
      recWebhookRevealed = true;
      syncIntegrationsFormFromWorkspace(false);
      showToast('🔐 Tokens atualizados com segurança (somente nesta sessão).', 'info');
    }
  });

  document.getElementById('btn-send-wa-test')?.addEventListener('click', async () => {
    const btn = document.getElementById('btn-send-wa-test');
    const phone = document.getElementById('wa-test-phone').value.trim();
    const message = document.getElementById('wa-test-msg').value.trim();
    if (!phone || !message) {
      showToast('Preencha o telefone e a mensagem de teste.', 'warning');
      return;
    }
    try {
      if (btn) btn.disabled = true;
      const res = await apiFetch('/api/whatsapp/send-test', {
        method: 'POST',
        body: JSON.stringify({ phone, message })
      });
      const sent = getResWaSent(res);
      if (sent) {
        showToast('✅ Mensagem enviada direto no seu WhatsApp!');
      } else {
        showToast(res.result?.reason || '⚠️ Conecte o WhatsApp primeiro para envio real.', 'warning');
      }
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      if (btn) btn.disabled = false;
    }
  });

  // Track unsaved edits in #business-form so polls never wipe them
  document.getElementById('business-form')?.addEventListener('input', () => {
    dirtyForms.business = true;
  });

  // Niche Presets (1-click fill)
  document.querySelectorAll('.niche-preset-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const p = NICHE_PRESETS[btn.getAttribute('data-niche')];
      if (!p) return;
      document.getElementById('biz-assistant-name').value = p.assistantName;
      document.getElementById('biz-hours').value = p.hours;
      document.getElementById('biz-address').value = p.address;
      document.getElementById('biz-services').value = p.servicesAndPrices;
      document.getElementById('biz-faq').value = p.faq;
      document.getElementById('biz-tone').value = p.tone;
      dirtyForms.business = true;
      showToast(`✨ Modelo de ${p.niche} aplicado! Clique em "Salvar e Treinar Minha IA" para confirmar.`, 'info');
    });
  });

  // Business Extra Phones
  document.getElementById('btn-add-biz-phone')?.addEventListener('click', () => {
    dirtyForms.business = true;
    const row = addBusinessPhoneRow({ label: '', phone: '' });
    row?.querySelector('.biz-extra-phone-number')?.focus();
  });

  // Save Business
  document.getElementById('business-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = document.getElementById('btn-save-business');
    if (btn?.disabled) return;
    try {
      btn.disabled = true;
      const res = await apiFetch('/api/workspace/business', {
        method: 'POST',
        body: JSON.stringify({
          name: document.getElementById('biz-name').value.trim(),
          assistantName: document.getElementById('biz-assistant-name').value.trim(),
          hours: document.getElementById('biz-hours').value.trim(),
          address: document.getElementById('biz-address').value.trim(),
          servicesAndPrices: document.getElementById('biz-services').value.trim(),
          faq: document.getElementById('biz-faq').value.trim(),
          tone: document.getElementById('biz-tone').value.trim(),
          doRules: (document.getElementById('biz-do-rules')?.value || '').trim(),
          dontRules: (document.getElementById('biz-dont-rules')?.value || '').trim(),
          ownerWhatsapp: (document.getElementById('biz-owner-whatsapp')?.value || '').trim(),
          additionalPhones: collectBusinessExtraPhones()
        })
      });
      currentWorkspace = res.workspace;
      dirtyForms.business = false;
      syncBusinessFormFromWorkspace(true);
      syncHeaderAndStats();
      renderActivityFeed();
      const s1 = document.getElementById('step1-icon');
      if (s1) s1.textContent = '✓';
      showToast('✅ IA treinada com os dados do seu negócio! Teste no simulador ao lado.');
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      btn.disabled = false;
    }
  });

  // Simulator Text
  document.getElementById('sim-send-btn')?.addEventListener('click', sendSimulatorMessage);
  document.getElementById('sim-reset-btn')?.addEventListener('click', resetSimulatorChat);
  document.getElementById('sim-input')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      sendSimulatorMessage();
    }
  });
  document.querySelectorAll('.sim-quick-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      document.getElementById('sim-input').value = btn.textContent;
      sendSimulatorMessage();
    });
  });

  // Simulator Audio Mic (Groq Whisper)
  document.getElementById('sim-mic-btn')?.addEventListener('click', toggleSimulatorAudioRecording);

  // Product Image Preview
  document.getElementById('prod-image-file')?.addEventListener('change', (e) => {
    const file = e.target.files?.[0];
    const prev = document.getElementById('prod-image-preview');
    const ph = document.getElementById('prod-image-placeholder');
    const fn = document.getElementById('prod-image-filename');
    if (prodPreviewBlobUrl) {
      try { URL.revokeObjectURL(prodPreviewBlobUrl); } catch (_) {}
      prodPreviewBlobUrl = '';
    }
    if (file) {
      prodPreviewBlobUrl = URL.createObjectURL(file);
      prev.src = prodPreviewBlobUrl;
      prev.classList.remove('hidden');
      ph?.classList.add('hidden');
      if (fn) {
        fn.textContent = `✓ ${file.name}`;
        fn.classList.remove('hidden');
      }
    }
  });

  // Save / Update Product Form
  document.getElementById('product-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = document.getElementById('btn-save-product');
    if (btn?.disabled) return;
    try {
      btn.disabled = true;
      const fd = new FormData();
      const id = document.getElementById('prod-id').value.trim();
      if (id) fd.append('id', id);
      fd.append('name', document.getElementById('prod-name').value.trim());
      fd.append('category', document.getElementById('prod-category').value);
      fd.append('availability', document.getElementById('prod-availability').value);
      fd.append('price', document.getElementById('prod-price').value.trim());
      fd.append('pixPrice', document.getElementById('prod-pix-price').value.trim());
      fd.append('description', document.getElementById('prod-description').value.trim());
      fd.append('checkoutUrl', document.getElementById('prod-checkout-url').value.trim());
      fd.append('active', document.getElementById('prod-active').checked ? 'true' : 'false');

      const imgFile = document.getElementById('prod-image-file')?.files?.[0];
      if (imgFile) fd.append('image', imgFile);

      const res = await apiFetch('/api/products', { method: 'POST', body: fd });
      currentWorkspace = res.workspace;
      resetProductForm();
      syncHeaderAndStats();
      renderProducts();
      renderActivityFeed();
      showToast(id ? '✅ Produto atualizado e sincronizado com a IA!' : '🎉 Produto cadastrado! A IA já sabe vender este item no WhatsApp!');
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      btn.disabled = false;
    }
  });

  document.getElementById('btn-cancel-prod-edit')?.addEventListener('click', resetProductForm);
  document.getElementById('prod-search-input')?.addEventListener('input', () => {
    clearTimeout(prodSearchDebounceTimer);
    prodSearchDebounceTimer = setTimeout(() => {
      productsVisibleLimit = PRODUCTS_PAGE_SIZE;
      renderProducts();
    }, 150);
  });
  document.getElementById('prod-category-filter')?.addEventListener('change', () => {
    productsVisibleLimit = PRODUCTS_PAGE_SIZE;
    renderProducts();
  });
  document.querySelectorAll('.prod-filter-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      productsFilterMode = btn.getAttribute('data-filter') || 'all';
      productsVisibleLimit = PRODUCTS_PAGE_SIZE;
      renderProducts();
    });
  });
  document.getElementById('btn-products-load-more')?.addEventListener('click', () => {
    productsVisibleLimit += PRODUCTS_PAGE_SIZE;
    renderProducts();
  });

  document.getElementById('btn-seed-products')?.addEventListener('click', async () => {
    const btn = document.getElementById('btn-seed-products');
    if (btn?.disabled) return;
    try {
      if (btn) btn.disabled = true;
      const res = await apiFetch('/api/products/seed-examples', { method: 'POST' });
      currentWorkspace = res.workspace;
      syncHeaderAndStats();
      renderProducts();
      renderActivityFeed();
      showToast('✨ 3 Produtos de exemplo criados! Agora você pode editar ou testar na IA.');
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      if (btn) btn.disabled = false;
    }
  });

  // Send Product Modal Confirm (uses verified JID from contact picker OR manual phone)
  document.getElementById('btn-confirm-send-product')?.addEventListener('click', async () => {
    const id = document.getElementById('send-product-id').value;
    const phone = document.getElementById('send-product-phone').value.trim();
    const jid = document.getElementById('send-product-jid')?.value.trim() || '';
    if (!phone && !jid) {
      showToast('Selecione um contato do WhatsApp ou digite o número com DDD.', 'warning');
      return;
    }
    const btn = document.getElementById('btn-confirm-send-product');
    if (btn?.disabled) return;
    try {
      btn.disabled = true;
      const res = await apiFetch(`/api/products/${encodeURIComponent(id)}/send-whatsapp`, {
        method: 'POST',
        body: JSON.stringify({ phone, jid: jid || undefined })
      });
      currentWorkspace = res.workspace;
      closeSendProductModal();
      syncInboxFromWorkspace();
      syncHeaderAndStats();
      renderProducts();
      renderActivityFeed();
      const sent = getResWaSent(res);
      showToast(
        sent ? '✅ Produto enviado com sucesso no WhatsApp!' : (res.sendRes?.reason || '⚠️ Produto salvo no histórico, mas WhatsApp não enviou.'),
        sent ? 'success' : 'warning'
      );
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      btn.disabled = false;
    }
  });

  document.getElementById('send-product-phone')?.addEventListener('input', () => {
    const jidInput = document.getElementById('send-product-jid');
    if (jidInput) jidInput.value = '';
  });
  document.getElementById('send-product-contact-search')?.addEventListener('input', renderSendProductContactsPicker);

  // WhatsApp Web Tab Handlers (Não Lidas | Todas | Contatos)
  document.getElementById('wa-subtab-chats')?.addEventListener('click', () => setWaSidebarMode('chats'));
  document.getElementById('wa-subtab-all')?.addEventListener('click', () => setWaSidebarMode('all'));
  document.getElementById('wa-subtab-contacts')?.addEventListener('click', () => setWaSidebarMode('contacts'));

  // Mobile back button (list <-> active chat pane on <lg)
  document.getElementById('btn-wa-mobile-back')?.addEventListener('click', () => {
    activeChatId = null;
    document.getElementById('wa-chat-product-drawer')?.classList.add('hidden');
    renderWhatsAppInboxUI();
  });

  // Floating scroll-to-bottom button & scroll listener
  const waMsgBox = document.getElementById('wa-active-messages');
  waMsgBox?.addEventListener('scroll', () => {
    const dist = waMsgBox.scrollHeight - waMsgBox.scrollTop - waMsgBox.clientHeight;
    if (dist <= 80) {
      waScrollAnchoredToBottom = true;
      waPendingNewMsgCount = 0;
    } else if (dist > 120) {
      waScrollAnchoredToBottom = false;
    }
    updateWaScrollBottomBtn();
  }, { passive: true });
  document.getElementById('btn-wa-scroll-bottom')?.addEventListener('click', () => {
    const box = document.getElementById('wa-active-messages');
    if (box) {
      box.scrollTop = box.scrollHeight;
      waScrollAnchoredToBottom = true;
      waPendingNewMsgCount = 0;
      updateWaScrollBottomBtn();
    }
  });

  document.getElementById('wa-inbox-search')?.addEventListener('input', renderWhatsAppInboxUI);
  document.getElementById('btn-wa-refresh-inbox')?.addEventListener('click', () => refreshWhatsAppInbox(false));
  document.getElementById('btn-wa-resync-qr')?.addEventListener('click', () => window.forceResyncWhatsAppContacts());

  document.getElementById('btn-wa-new-chat')?.addEventListener('click', () => {
    document.getElementById('wa-new-chat-form')?.classList.toggle('hidden');
    document.getElementById('wa-new-chat-phone')?.focus();
  });

  document.getElementById('wa-new-chat-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const phone = document.getElementById('wa-new-chat-phone').value.trim();
    const name = document.getElementById('wa-new-chat-name').value.trim();
    const initialMessage = document.getElementById('wa-new-chat-first-msg')?.value.trim() || '';
    if (!phone) return;
    const btn = document.getElementById('btn-wa-new-chat-submit');
    try {
      if (btn) btn.disabled = true;
      const ok = await window.openChatWithContact(phone, name, '', initialMessage);
      if (ok) {
        e.target.reset();
        e.target.classList.add('hidden');
        document.getElementById('wa-chat-input')?.focus();
      }
    } finally {
      if (btn) btn.disabled = false;
    }
  });

  document.getElementById('btn-wa-mark-read-close')?.addEventListener('click', async () => {
    if (!activeChatId) return;
    const targetId = activeChatId;
    const conv = inboxConversations.find(c => c.id === targetId);
    const isAwaiting = conv?.crm?.pendingStockCheck?.status === 'awaiting_owner';
    let keptUnread = isAwaiting;
    inboxPollSeq += 1;
    try {
      const res = await apiFetch(`/api/whatsapp/chats/${encodeURIComponent(targetId)}/read`, { method: 'POST' });
      if (res && typeof res.keptUnread === 'boolean') keptUnread = res.keptUnread;
      if (conv) {
        if (keptUnread) conv.unreadCount = Math.max(1, Number(res?.unreadCount || conv.unreadCount || 0));
        else conv.unreadCount = 0;
      }
    } catch (err) {
      showToast(err.message || 'Erro ao marcar conversa como lida.', 'error');
      return;
    }
    if (keptUnread) {
      renderWhatsAppInboxUI();
      showToast('⏳ Esta conversa segue como NÃO LIDA até você responder à dúvida pendente!', 'warning');
      return;
    }
    if (waSidebarMode === 'chats') {
      activeChatId = null;
      document.getElementById('wa-chat-product-drawer')?.classList.add('hidden');
    }
    renderWhatsAppInboxUI();
    showToast('✓ Conversa marcada como lida!');
  });

  document.getElementById('btn-wa-delete-chat')?.addEventListener('click', () => {
    if (!activeChatId) return;
    const conv = inboxConversations.find(c => c.id === activeChatId);
    window.deleteWhatsAppChat(activeChatId, conv?.customerName || conv?.customerPhone || '');
  });

  document.getElementById('btn-wa-ignore-active-phone')?.addEventListener('click', async () => {
    if (!activeChatId) return;
    const conv = inboxConversations.find(c => c.id === activeChatId);
    if (!conv) return;
    const phone = conv.customerPhone || conv.jid || '';
    if (!phone) {
      showToast('Este contato não tem número visível para ignorar.', 'warning');
      return;
    }
    await window.addIgnoredPhoneQuick(phone, conv.customerName || '');
  });

  // Safe queue actions menu (Marcar todas como lidas / Apagar não lidas)
  const actionsBtn = document.getElementById('btn-wa-clear-unread');
  const actionsMenu = document.getElementById('wa-inbox-actions-menu');
  const closeWaActionsMenu = () => {
    actionsMenu?.classList.add('hidden');
    actionsBtn?.setAttribute('aria-expanded', 'false');
  };
  actionsBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    const isHidden = actionsMenu?.classList.contains('hidden');
    actionsMenu?.classList.toggle('hidden', !isHidden);
    actionsBtn?.setAttribute('aria-expanded', isHidden ? 'true' : 'false');
    refreshIcons();
  });
  document.addEventListener('click', (e) => {
    if (!actionsMenu || actionsMenu.classList.contains('hidden')) return;
    if (!actionsMenu.contains(e.target) && !actionsBtn?.contains(e.target)) {
      closeWaActionsMenu();
    }
  });

  document.getElementById('btn-wa-mark-all-read')?.addEventListener('click', async () => {
    closeWaActionsMenu();
    const unreadNonPending = inboxConversations.filter(
      c => Number(c.unreadCount || 0) > 0 && c.crm?.pendingStockCheck?.status !== 'awaiting_owner'
    );
    const pendingCount = inboxConversations.filter(
      c => c.crm?.pendingStockCheck?.status === 'awaiting_owner'
    ).length;
    if (unreadNonPending.length === 0) {
      showToast(
        pendingCount > 0
          ? `⏳ Apenas ${pendingCount} conversa(s) pendente(s) com o dono permanecem como não lidas.`
          : 'Não há nenhuma conversa não lida para marcar!',
        'warning'
      );
      return;
    }
    inboxPollSeq += 1;
    try {
      let marked = unreadNonPending.length;
      try {
        const res = await apiFetch('/api/whatsapp/chats/mark-all-read', { method: 'POST' });
        if (typeof res?.updated === 'number') marked = res.updated;
        else if (typeof res?.markedCount === 'number') marked = res.markedCount;
        const serverKeptPending = typeof res?.keptPending === 'number' ? res.keptPending : pendingCount;
        if (res?.workspace) {
          currentWorkspace = res.workspace;
          syncInboxFromWorkspace();
        } else {
          unreadNonPending.forEach(c => { c.unreadCount = 0; });
        }
        renderWhatsAppInboxUI();
        syncHeaderAndStats();
        showToast(
          serverKeptPending > 0
            ? `✓ ${marked} conversa(s) marcada(s) como lida(s). (${serverKeptPending} pendência(s) mantida(s) aberta(s))`
            : `✓ Todas as ${marked} conversa(s) foram marcadas como lidas!`
        );
        return;
      } catch (apiErr) {
        const msg = String(apiErr?.message || '');
        if (/404|405|cannot post|not found/i.test(msg)) {
          await Promise.allSettled(
            unreadNonPending.map(c => apiFetch(`/api/whatsapp/chats/${encodeURIComponent(c.id)}/read`, { method: 'POST' }))
          );
          unreadNonPending.forEach(c => { c.unreadCount = 0; });
        } else {
          throw apiErr;
        }
      }
      renderWhatsAppInboxUI();
      syncHeaderAndStats();
      showToast(
        pendingCount > 0
          ? `✓ ${marked} conversa(s) marcada(s) como lida(s). (${pendingCount} pendência(s) mantida(s) aberta(s))`
          : `✓ Todas as ${marked} conversa(s) foram marcadas como lidas!`
      );
    } catch (err) {
      showToast(err.message || 'Erro ao marcar conversas como lidas.', 'error');
    }
  });

  document.getElementById('btn-wa-delete-unread')?.addEventListener('click', async () => {
    closeWaActionsMenu();
    const unreadNonPending = inboxConversations.filter(
      c => Number(c.unreadCount || 0) > 0 && c.crm?.pendingStockCheck?.status !== 'awaiting_owner'
    );
    const pendingCount = inboxConversations.filter(
      c => c.crm?.pendingStockCheck?.status === 'awaiting_owner'
    ).length;
    if (unreadNonPending.length === 0) {
      showToast(
        pendingCount > 0
          ? `⚠️ ${pendingCount} conversa(s) aguardando resposta do dono são protegidas contra exclusão em lote.`
          : 'Não há nenhuma conversa não lida para apagar!',
        'warning'
      );
      return;
    }
    const warningExtra = pendingCount > 0
      ? `\n\n(${pendingCount} conversa(s) aguardando resposta do dono NÃO serão apagadas por segurança.)`
      : '';
    if (!confirm(`⚠️ AÇÃO IRREVERSÍVEL!\nDeseja apagar ${unreadNonPending.length} conversa(s) em aberto (Não Lidas) do painel?\n\nDica: Se quiser apenas limpar a fila sem perder o histórico, prefira "Marcar todas como lidas".${warningExtra}\n(Seus contatos continuam salvos na aba Contatos.)`)) return;
    inboxPollSeq += 1;
    try {
      const res = await apiFetch('/api/whatsapp/chats?scope=unread', { method: 'DELETE' });
      if (activeChatId && unreadNonPending.some(c => c.id === activeChatId)) {
        activeChatId = null;
        document.getElementById('wa-chat-product-drawer')?.classList.add('hidden');
      }
      if (res.workspace) {
        currentWorkspace = res.workspace;
        syncInboxFromWorkspace();
        syncHeaderAndStats();
        renderWhatsAppInboxUI();
        renderLeads();
        renderActivityFeed();
        if (activeKpiModalType) renderKpiModalContent();
      } else {
        await refreshWhatsAppInbox(true);
      }
      showToast(`🗑️ ${res.removedCount ?? unreadNonPending.length} conversa(s) apagada(s)!`);
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  document.getElementById('btn-wa-toggle-chat-ai')?.addEventListener('click', async () => {
    if (!activeChatId) return;
    try {
      inboxPollSeq += 1;
      const res = await apiFetch(`/api/whatsapp/chats/${encodeURIComponent(activeChatId)}/ai-toggle`, { method: 'PATCH' });
      currentWorkspace = res.workspace;
      syncInboxFromWorkspace();
      renderWhatsAppInboxUI();
      showToast(res.aiPaused ? '👤 IA pausada nesta conversa (modo manual).' : '🤖 IA reativada nesta conversa!');
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  function renderWaChatProductOptions() {
    const opts = document.getElementById('wa-chat-product-options');
    if (!opts) return;
    const rawQ = (document.getElementById('wa-chat-product-search')?.value || '').trim();
    const q = normalizeSearch(rawQ);
    const prods = (currentWorkspace?.products || []).filter(p => p.active !== false);
    const matches = q
      ? prods.filter(p => matchesSearchTokens([p.name, p.category, p.description], q, []))
      : prods;
    if (!prods.length) {
      opts.innerHTML = `<p class="text-xs text-slate-500 col-span-2">Cadastre produtos na aba "Produtos" primeiro!</p>`;
    } else if (!matches.length) {
      opts.innerHTML = `<p class="text-xs text-slate-500 col-span-2">Nenhum produto encontrado para "${escapeHtml(rawQ)}".</p>`;
    } else {
      const slice = matches.slice(0, 30);
      opts.innerHTML = slice.map(p => `
        <button type="button" onclick="sendProductInsideActiveChat('${escJsAttr(p.id)}')" class="text-left p-2.5 rounded-xl bg-white hover:bg-emerald-100 border border-emerald-200 transition cursor-pointer flex items-center justify-between gap-2">
          <div class="min-w-0">
            <strong class="text-xs text-slate-900 block truncate">${escapeHtml(p.name)}</strong>
            <span class="text-[11px] font-bold text-emerald-700">${formatBrPriceLabel(p.price)}${stripLeadingCurrency(p.pixPrice) ? ` • Pix ${formatBrPriceLabel(p.pixPrice, '')}` : ''}</span>
          </div>
          <i data-lucide="send" class="w-3.5 h-3.5 text-emerald-600 shrink-0"></i>
        </button>
      `).join('') + (matches.length > 30 ? `<p class="text-[11px] text-emerald-800 font-semibold col-span-2 text-center pt-1">Mostrando 30 de ${matches.length.toLocaleString('pt-BR')} — digite na busca acima para filtrar.</p>` : '');
    }
    refreshIcons();
  }

  document.getElementById('btn-wa-chat-open-products')?.addEventListener('click', () => {
    const drawer = document.getElementById('wa-chat-product-drawer');
    if (!drawer) return;
    drawer.classList.toggle('hidden');
    if (!drawer.classList.contains('hidden')) {
      renderWaChatProductOptions();
      document.getElementById('wa-chat-product-search')?.focus();
    }
  });
  document.getElementById('wa-chat-product-search')?.addEventListener('input', renderWaChatProductOptions);

  // Auto-resizing textarea: Enter sends, Shift+Enter adds newline
  const waInputEl = document.getElementById('wa-chat-input');
  waInputEl?.addEventListener('input', () => autoResizeWaInput(waInputEl));
  waInputEl?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      document.getElementById('wa-chat-send-form')?.requestSubmit();
    }
  });

  document.getElementById('wa-chat-send-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!activeChatId) return;
    const input = document.getElementById('wa-chat-input');
    const text = (input?.value || '').trim();
    if (!text) return;
    const btn = document.getElementById('btn-wa-chat-send');
    try {
      btn.disabled = true;
      input.value = '';
      autoResizeWaInput(input);
      inboxPollSeq += 1;
      const res = await apiFetch(`/api/whatsapp/chats/${encodeURIComponent(activeChatId)}/send`, {
        method: 'POST',
        body: JSON.stringify({ text })
      });
      inboxPollSeq += 1;
      currentWorkspace = res.workspace;
      syncInboxFromWorkspace();
      forceChatScrollToBottom = true;
      renderWhatsAppInboxUI();
      if (getResWaSent(res) === false) {
        showToast(res.sendRes?.reason || 'Mensagem salva no histórico local (WhatsApp não enviou).', 'warning');
      }
    } catch (err) {
      input.value = text;
      autoResizeWaInput(input);
      showToast(err.message, 'error');
    } finally {
      btn.disabled = false;
      input?.focus();
    }
  });

  // Recovery Product Auto-Fill Picker
  document.getElementById('rec-product-select')?.addEventListener('change', (e) => {
    const prod = (currentWorkspace?.products || []).find(p => p.id === e.target.value);
    if (!prod) return;
    document.getElementById('rec-product').value = prod.name || '';
    const bestPrice = stripLeadingCurrency(prod.pixPrice || prod.price);
    document.getElementById('rec-value').value = bestPrice && parseBrMoney(bestPrice) > 0 ? `R$ ${bestPrice}` : '';
    document.getElementById('rec-link').value = prod.checkoutUrl || '';
    showToast(`📦 Dados de "${prod.name}" preenchidos automaticamente!`, 'info');
  });

  // Appointments Form
  document.getElementById('new-appt-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = e.target.querySelector('button[type="submit"]');
    if (btn?.disabled) return;
    try {
      if (btn) btn.disabled = true;
      const res = await apiFetch('/api/appointments', {
        method: 'POST',
        body: JSON.stringify({
          customerName: document.getElementById('appt-name').value.trim(),
          customerPhone: document.getElementById('appt-phone').value.trim(),
          service: document.getElementById('appt-service').value.trim() || 'Atendimento',
          date: document.getElementById('appt-date').value,
          time: document.getElementById('appt-time').value
        })
      });
      currentWorkspace = res.workspace;
      e.target.reset();
      const apptDateEl = document.getElementById('appt-date');
      const apptTimeEl = document.getElementById('appt-time');
      if (apptDateEl) apptDateEl.value = getTodayIsoDate();
      if (apptTimeEl) apptTimeEl.value = '14:00';
      syncHeaderAndStats();
      renderAppointments();
      renderActivityFeed();
      if (activeKpiModalType) renderKpiModalContent();
      showToast('📅 Agendamento adicionado!');
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      if (btn) btn.disabled = false;
    }
  });

  // Sales Recovery Form
  let recoveryInFlight = false;
  async function submitRecovery(sendNow) {
    if (recoveryInFlight) return;
    const customerName = document.getElementById('rec-name').value.trim();
    const customerPhone = document.getElementById('rec-phone').value.trim();
    const product = document.getElementById('rec-product').value.trim();
    const value = document.getElementById('rec-value').value.trim();
    const checkoutUrl = document.getElementById('rec-link').value.trim();
    if (!customerName || !customerPhone || !product) {
      showToast('Preencha nome, WhatsApp e o produto/serviço para recuperação.', 'warning');
      return;
    }
    const nowBtn = document.querySelector('#recovery-form button[type="submit"]');
    const schedBtn = document.getElementById('btn-schedule-recovery');
    recoveryInFlight = true;
    if (nowBtn) nowBtn.disabled = true;
    if (schedBtn) schedBtn.disabled = true;
    try {
      const res = await apiFetch('/api/recoveries', {
        method: 'POST',
        body: JSON.stringify({ customerName, customerPhone, product, value, checkoutUrl, sendNow })
      });
      currentWorkspace = res.workspace;
      document.getElementById('recovery-form').reset();
      syncHeaderAndStats();
      renderRecoveries();
      renderActivityFeed();
      if (activeKpiModalType) renderKpiModalContent();
      if (sendNow) {
        const sent = getResWaSent(res);
        showToast(
          sent ? '💰 Mensagem de recuperação enviada no WhatsApp!' : (res.sendRes?.reason || '⚠️ Registrado como falha de envio — conecte o WhatsApp para disparar de verdade.'),
          sent ? 'success' : 'warning'
        );
      } else {
        showToast('⏳ Recuperação agendada para disparo automático em 10 minutos!');
      }
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      recoveryInFlight = false;
      if (nowBtn) nowBtn.disabled = false;
      if (schedBtn) schedBtn.disabled = false;
    }
  }

  document.getElementById('recovery-form')?.addEventListener('submit', (e) => {
    e.preventDefault();
    submitRecovery(true);
  });
  document.getElementById('btn-schedule-recovery')?.addEventListener('click', () => submitRecovery(false));

  // n8n buttons
  document.getElementById('n8n-webhook-input')?.addEventListener('input', () => {
    dirtyForms.n8n = true;
  });

  document.getElementById('btn-save-n8n')?.addEventListener('click', async () => {
    const btn = document.getElementById('btn-save-n8n');
    if (btn?.disabled) return;
    try {
      if (btn) btn.disabled = true;
      const res = await apiFetch('/api/workspace/n8n', {
        method: 'POST',
        body: JSON.stringify({
          webhookUrl: document.getElementById('n8n-webhook-input').value.trim()
        })
      });
      currentWorkspace = res.workspace;
      dirtyForms.n8n = false;
      syncIntegrationsFormFromWorkspace(true);
      showToast('✅ URL do n8n salva!');
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      if (btn) btn.disabled = false;
    }
  });

  document.getElementById('btn-test-n8n')?.addEventListener('click', async () => {
    const btn = document.getElementById('btn-test-n8n');
    if (btn?.disabled) return;
    try {
      if (btn) btn.disabled = true;
      const res = await apiFetch('/api/n8n/test', { method: 'POST' });
      currentWorkspace = res.workspace;
      const cntEl = document.getElementById('n8n-events-count');
      if (cntEl) cntEl.textContent = currentWorkspace?.n8n?.totalDispatched || 0;
      if (res.health) renderN8nStatus(res.health);
      syncHeaderAndStats();
      renderActivityFeed();
      const s3 = document.getElementById('step3-icon');
      if (s3 && res.health?.online) s3.textContent = '✓';
      showToast(
        res.health?.online ? '⚡ Motor n8n conectado e respondendo online na VPS!' : 'n8n ainda inicializando ou offline na VPS.',
        res.health?.online ? 'success' : 'warning'
      );
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      if (btn) btn.disabled = false;
    }
  });

  // Clara Guide Chat
  document.getElementById('clara-chat-form')?.addEventListener('submit', (e) => {
    e.preventDefault();
    const input = document.getElementById('clara-chat-input');
    const q = input.value.trim();
    if (!q || claraInFlight) return;
    input.value = '';
    askClara(q);
  });

  document.querySelectorAll('.clara-quick-q').forEach(btn => {
    btn.addEventListener('click', () => askClara(btn.textContent));
  });
}

function startQrPolling() {
  clearInterval(qrPollTimer);
  qrPollTimer = setInterval(async () => {
    try {
      const data = await apiFetch('/api/whatsapp/status');
      renderWhatsAppLive(data.live);
      if (data.live?.status === 'connected') {
        showToast('🎉 WhatsApp conectado com sucesso! Seu robô já está ativo!');
        clearInterval(qrPollTimer);
      }
    } catch (_) {}
  }, 3000);
}

function appendSimBubble(sender, text, meta = '', productCards = []) {
  const box = document.getElementById('sim-messages');
  if (!box) return;
  const div = document.createElement('div');
  if (sender === 'customer') {
    div.className = 'flex justify-end';
    div.innerHTML = `
      <div class="bg-emerald-600 text-white rounded-2xl rounded-tr-sm px-4 py-2.5 shadow-sm text-xs sm:text-sm max-w-[85%]">
        ${meta ? `<span class="block text-[10px] text-emerald-100 font-bold mb-0.5">${escapeHtml(meta)}</span>` : ''}
        <div class="whitespace-pre-line leading-relaxed">${escapeHtml(text)}</div>
      </div>
    `;
  } else {
    const cardsWithImg = Array.isArray(productCards) ? productCards.filter(p => p && p.imageUrl) : [];
    const cardsHtml = cardsWithImg.length > 0
      ? (cardsWithImg.length === 1
          ? (() => {
              const p = cardsWithImg[0];
              const priceLbl = formatBrPriceLabel(p.price, '');
              const tip = `${p.name || ''}${priceLbl ? ` — ${priceLbl}` : ''}`;
              return `<div class="mt-2.5 w-44 sm:w-56 max-w-full">
                <button type="button" onclick="openCouponLightbox('${escJsAttr(p.imageUrl)}')" title="${escapeHtml(tip)}" class="relative block w-full aspect-square bg-white rounded-xl border border-emerald-200 overflow-hidden cursor-pointer hover:border-emerald-400 transition shadow-xs">
                  <img src="${escapeHtml(p.imageUrl)}" alt="${escapeHtml(p.name || 'Produto')}" loading="lazy" class="absolute inset-0 w-full h-full object-contain p-2 transition-transform duration-200 hover:scale-105">
                </button>
              </div>`;
            })()
          : `<div class="mt-2.5 grid grid-cols-2 sm:grid-cols-3 gap-2 w-full">${cardsWithImg.map(p => {
              const priceLbl = formatBrPriceLabel(p.price, '');
              const tip = `${p.name || ''}${priceLbl ? ` — ${priceLbl}` : ''}`;
              return `<button type="button" onclick="openCouponLightbox('${escJsAttr(p.imageUrl)}')" title="${escapeHtml(tip)}" class="relative block w-full min-w-0 aspect-square bg-white rounded-xl border border-emerald-200 overflow-hidden cursor-pointer hover:border-emerald-400 transition shadow-xs">
                <img src="${escapeHtml(p.imageUrl)}" alt="${escapeHtml(p.name || 'Produto')}" loading="lazy" class="absolute inset-0 w-full h-full object-contain p-1.5 transition-transform duration-200 hover:scale-105">
              </button>`;
            }).join('')}</div>`)
      : '';

    div.className = 'flex justify-start';
    div.innerHTML = `
      <div class="bg-white border border-emerald-100 text-slate-800 rounded-2xl rounded-tl-sm px-4 py-2.5 shadow-sm text-xs sm:text-sm ${cardsWithImg.length > 1 ? 'w-full max-w-[92%] sm:max-w-[85%]' : 'max-w-[85%]'} min-w-0">
        <div class="whitespace-pre-line leading-relaxed break-words">${escapeHtml(text)}</div>
        ${cardsHtml}
        ${meta ? `<span class="block text-[10px] text-emerald-600 font-bold mt-1.5">${escapeHtml(meta)}</span>` : ''}
      </div>
    `;
  }
  box.appendChild(div);
  box.scrollTop = box.scrollHeight;
}

async function resetSimulatorChat() {
  try {
    const res = await apiFetch('/api/simulator/reset', { method: 'POST' });
    if (res.workspace) currentWorkspace = res.workspace;
    const box = document.getElementById('sim-messages');
    if (box) {
      box.innerHTML = `<div class="flex items-start gap-2 max-w-[85%]"><div class="bg-white border border-emerald-100 rounded-2xl rounded-tl-sm px-4 py-2.5 shadow-sm text-xs sm:text-sm text-slate-800">Conversa de teste limpa! Pode mandar uma nova mensagem ou gravar um áudio para testar. 😊</div></div>`;
    }
    showToast('🧹 Simulador limpo!');
  } catch (err) {
    showToast(err.message);
  }
}

async function sendSimulatorMessage() {
  if (simSending) return;
  const input = document.getElementById('sim-input');
  const sendBtn = document.getElementById('sim-send-btn');
  const text = input?.value.trim();
  if (!text) return;
  simSending = true;
  if (sendBtn) sendBtn.disabled = true;
  input.value = '';
  appendSimBubble('customer', text);

  try {
    const res = await apiFetch('/api/simulator/message', {
      method: 'POST',
      body: JSON.stringify({ text })
    });
    currentWorkspace = res.workspace;
    const ai = res.aiResult;
    const metaParts = [];
    if (ai?.createdOrder) {
      metaParts.push(`🛍️ Pedido #${String(ai.createdOrder.orderNumber || 1).padStart(3, '0')} salvo na aba Pedidos!`);
    } else if (!ai?.matchedProducts?.length && ai?.detectedProductInterest?.productName) {
      metaParts.push(`🛍️ Produto: ${ai.detectedProductInterest.productName}`);
    }
    if (ai?.detectedAppointment) {
      metaParts.push(`📅 Agendado: ${ai.detectedAppointment.date} às ${ai.detectedAppointment.time}`);
    }
    metaParts.push(ai?.createdOrder ? 'PEDIDO CONFIRMADO' : `Lead ${ai?.leadStatus || 'morno'}`);
    appendSimBubble('assistant', ai?.reply || 'Respondido!', metaParts.join(' • '), ai?.matchedProducts || []);
    // Scoped update: never overwrite unsaved edits in #business-form!
    syncHeaderAndStats();
    renderOrders();
    renderAppointments();
    renderLeads();
    renderClients();
    renderActivityFeed();
    syncInboxFromWorkspace();
    if (ai?.createdOrder) {
      const debtMsg = ai?.convenioDebt
        ? ` • 📒 Marcado no Convênio de ${ai.convenioDebt.clientName} (Débito: ${formatBrMoney(ai.convenioDebt.debtBalance)})`
        : '';
      showToast(`🛍️ Pedido #${String(ai.createdOrder.orderNumber || 1).padStart(3, '0')} criado automaticamente na aba Pedidos${debtMsg}!`, 'success', 6000);
    }
  } catch (err) {
    appendSimBubble('assistant', `Ops: ${err.message}`);
  } finally {
    simSending = false;
    if (sendBtn) sendBtn.disabled = false;
  }
}

async function toggleSimulatorAudioRecording() {
  const btn = document.getElementById('sim-mic-btn');
  if (simRecorder && simRecorder.state === 'recording') {
    simRecorder.stop();
    if (btn) btn.className = 'w-11 h-11 rounded-xl bg-emerald-50 hover:bg-emerald-100 border border-emerald-200 text-emerald-700 flex items-center justify-center shrink-0 cursor-pointer transition';
    return;
  }

  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    simChunks = [];
    const chosenMime = pickSupportedAudioMimeType();
    simRecorder = chosenMime
      ? new MediaRecorder(stream, { mimeType: chosenMime })
      : new MediaRecorder(stream);
    simRecorder.ondataavailable = (e) => { if (e.data && e.data.size > 0) simChunks.push(e.data); };
    simRecorder.onstop = async () => {
      stream.getTracks().forEach(t => t.stop());
      const recordedMime = simRecorder?.mimeType || chosenMime || 'audio/webm';
      const chunks = simChunks;
      simChunks = [];
      simRecorder = null;
      if (!chunks.length) {
        showToast('Nenhum áudio captado. Tente novamente.', 'warning');
        return;
      }
      const ext = extractAudioExt(recordedMime);
      const blob = new Blob(chunks, { type: recordedMime });
      const box = document.getElementById('sim-messages');
      const placeholder = document.createElement('div');
      placeholder.className = 'flex justify-end';
      placeholder.innerHTML = `<div class="bg-emerald-600/80 text-white rounded-2xl rounded-tr-sm px-4 py-2.5 shadow-sm text-xs italic">🎙️ Enviando áudio para transcrição...</div>`;
      if (box) {
        box.appendChild(placeholder);
        box.scrollTop = box.scrollHeight;
      }
      try {
        const fd = new FormData();
        fd.append('audio', blob, `teste.${ext}`);
        const res = await apiFetch('/api/simulator/audio', { method: 'POST', body: fd });
        placeholder.remove();
        currentWorkspace = res.workspace;
        appendSimBubble('customer', res.transcript || '(áudio)', '🎙️ Áudio transcrito automaticamente:');
        appendSimBubble('assistant', res.aiResult?.reply || 'Respondido!', `Lead: ${res.aiResult?.leadStatus || 'morno'}`, res.aiResult?.matchedProducts || []);
        syncHeaderAndStats();
        renderOrders();
        renderAppointments();
        renderLeads();
        renderActivityFeed();
        syncInboxFromWorkspace();
      } catch (err) {
        placeholder.remove();
        appendSimBubble('assistant', `Ops, não foi possível processar o áudio: ${err.message}`);
        showToast(err.message, 'error');
      }
    };
    simRecorder.start();
    if (btn) btn.className = 'w-11 h-11 rounded-xl bg-rose-500 text-white animate-pulse flex items-center justify-center shrink-0 cursor-pointer shadow-md';
    showToast('🎙️ Gravando... fale sua mensagem e clique no microfone de novo para enviar!', 'info');
  } catch (err) {
    showToast('Permita o uso do microfone no navegador para testar áudio.', 'warning');
  }
}

function resetProductForm() {
  document.getElementById('product-form')?.reset();
  document.getElementById('prod-id').value = '';
  document.getElementById('prod-active').checked = true;
  if (prodPreviewBlobUrl) {
    try { URL.revokeObjectURL(prodPreviewBlobUrl); } catch (_) {}
    prodPreviewBlobUrl = '';
  }
  const fileEl = document.getElementById('prod-image-file');
  if (fileEl) fileEl.value = '';
  const prev = document.getElementById('prod-image-preview');
  const ph = document.getElementById('prod-image-placeholder');
  const fn = document.getElementById('prod-image-filename');
  if (prev) { prev.src = ''; prev.classList.add('hidden'); }
  ph?.classList.remove('hidden');
  if (fn) { fn.textContent = ''; fn.classList.add('hidden'); }
  const title = document.getElementById('prod-form-title');
  if (title) title.innerHTML = `<i data-lucide="plus-circle" class="w-5 h-5 text-emerald-600"></i><span>Cadastrar Novo Produto / Serviço</span>`;
  document.getElementById('btn-cancel-prod-edit')?.classList.add('hidden');
  setFormEditAlert({
    formId: 'product-form',
    alertId: 'prod-edit-alert',
    alertNameId: 'prod-edit-alert-name',
    saveBtnId: 'btn-save-product',
    editing: false,
    defaultBtnHtml: `<i data-lucide="check-circle-2" class="w-4 h-4"></i><span>Salvar Produto & Integrar à IA</span>`
  });
  refreshIcons();
}

window.editProduct = function (id) {
  const prod = (currentWorkspace?.products || []).find(p => p.id === id);
  if (!prod) return;
  if (prodPreviewBlobUrl) {
    try { URL.revokeObjectURL(prodPreviewBlobUrl); } catch (_) {}
    prodPreviewBlobUrl = '';
  }
  const fileEl = document.getElementById('prod-image-file');
  if (fileEl) fileEl.value = '';
  const fn = document.getElementById('prod-image-filename');
  if (fn) { fn.textContent = ''; fn.classList.add('hidden'); }

  document.getElementById('prod-id').value = prod.id;
  document.getElementById('prod-name').value = prod.name || '';
  const catSel = document.getElementById('prod-category');
  const catVal = prod.category || 'Produto';
  if (catSel) {
    if (!Array.from(catSel.options).some(o => o.value === catVal)) {
      const opt = document.createElement('option');
      opt.value = catVal;
      opt.textContent = catVal;
      catSel.appendChild(opt);
    }
    catSel.value = catVal;
  }
  document.getElementById('prod-availability').value = prod.availability || 'disponivel';
  document.getElementById('prod-price').value = prod.price || '';
  document.getElementById('prod-pix-price').value = prod.pixPrice || '';
  document.getElementById('prod-description').value = prod.description || '';
  document.getElementById('prod-checkout-url').value = prod.checkoutUrl || '';
  document.getElementById('prod-active').checked = prod.active !== false;

  const prev = document.getElementById('prod-image-preview');
  const ph = document.getElementById('prod-image-placeholder');
  if (prod.imageUrl && prev) {
    prev.src = prod.imageUrl;
    prev.classList.remove('hidden');
    ph?.classList.add('hidden');
  } else if (prev) {
    prev.src = '';
    prev.classList.add('hidden');
    ph?.classList.remove('hidden');
  }

  const title = document.getElementById('prod-form-title');
  if (title) title.innerHTML = `<i data-lucide="pencil" class="w-5 h-5 text-amber-600"></i><span>Editando: ${escapeHtml(prod.name)}</span>`;
  document.getElementById('btn-cancel-prod-edit')?.classList.remove('hidden');
  setFormEditAlert({
    formId: 'product-form',
    alertId: 'prod-edit-alert',
    alertNameId: 'prod-edit-alert-name',
    itemName: prod.name,
    saveBtnId: 'btn-save-product',
    editing: true,
    editBtnHtml: `<i data-lucide="save" class="w-4 h-4"></i><span>Salvar Alterações do Produto</span>`,
    focusId: 'prod-name'
  });
  refreshIcons();
};

window.quickEditProductPrice = async function (id) {
  const prod = (currentWorkspace?.products || []).find(p => p.id === id);
  if (!prod) return;
  const currentClean = stripLeadingCurrency(prod.price || '');
  const entered = prompt(`Definir novo preço (R$) para "${prod.name}":\n(Ex: 14,90 ou 1.250,00)`, currentClean);
  if (entered === null) return;
  const clean = stripLeadingCurrency(entered);
  const num = parseBrMoney(clean);
  if (!Number.isFinite(num) || num <= 0) {
    showToast('Digite um preço válido maior que zero (ex: 19,90).', 'warning');
    return;
  }
  const formatted = num.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  try {
    const res = await apiFetch('/api/products', {
      method: 'POST',
      body: JSON.stringify({
        id: prod.id,
        name: prod.name,
        category: prod.category || 'Produto',
        availability: prod.availability || 'disponivel',
        price: formatted,
        pixPrice: prod.pixPrice || '',
        description: prod.description || '',
        checkoutUrl: prod.checkoutUrl || '',
        active: prod.active !== false
      })
    });
    currentWorkspace = res.workspace;
    syncHeaderAndStats();
    renderProducts();
    renderActivityFeed();
    showToast(`✅ Preço de "${prod.name}" atualizado para R$ ${formatted}!`);
  } catch (err) {
    showToast(err.message, 'error');
  }
};

window.toggleProductActive = async function (id) {
  try {
    const res = await apiFetch(`/api/products/${encodeURIComponent(id)}/toggle`, { method: 'PATCH' });
    currentWorkspace = res.workspace;
    syncHeaderAndStats();
    renderProducts();
    renderActivityFeed();
    showToast(res.product?.active ? '🟢 Produto ativado no catálogo da IA!' : '⏸️ Produto pausado na IA.');
  } catch (err) {
    showToast(err.message, 'error');
  }
};

window.deleteProduct = async function (id) {
  if (!confirm('Deseja excluir este produto do catálogo?')) return;
  try {
    const res = await apiFetch(`/api/products/${encodeURIComponent(id)}`, { method: 'DELETE' });
    if (document.getElementById('prod-id')?.value === id) {
      resetProductForm();
    }
    currentWorkspace = res.workspace;
    syncHeaderAndStats();
    renderProducts();
    renderActivityFeed();
    showToast('Produto removido do catálogo.');
  } catch (err) {
    showToast(err.message, 'error');
  }
};

function renderSendProductContactsPicker() {
  const box = document.getElementById('send-product-contacts-list');
  if (!box) return;
  const q = normalizeSearch(document.getElementById('send-product-contact-search')?.value || '');
  const list = q
    ? inboxContacts.filter(c => matchesSearchTokens([c.name, c.phone], q, [c.phone]))
    : inboxContacts;

  if (!list.length) {
    box.innerHTML = `<div class="p-3 text-[11px] text-slate-500 text-center">Nenhum contato puxado ainda — digite o número abaixo ou reconecte o QR Code na aba WhatsApp Web.</div>`;
    return;
  }

  box.innerHTML = list.slice(0, 60).map(c => {
    const safePhone = escapeHtml(formatBrPhoneMask(c.phone || '') || (c.phone ? `+${c.phone}` : ''));
    const jsPhone = escJsAttr(c.phone || '');
    const jsJid = escJsAttr(c.jid || '');
    const safeName = escapeHtml(c.name || `+${c.phone}`);
    const jsName = escJsAttr(c.name || `+${c.phone}`);
    return `
      <button type="button" onclick="pickContactForProduct('${jsPhone}', '${jsJid}', '${jsName}')" class="w-full text-left px-3 py-2 hover:bg-emerald-50 flex items-center justify-between gap-2 cursor-pointer transition">
        <div class="min-w-0">
          <span class="text-xs font-extrabold text-slate-900 block truncate">${safeName}</span>
          <span class="text-[10px] text-slate-500">${safePhone}</span>
        </div>
        <span class="text-[10px] font-bold text-emerald-700 bg-emerald-100 px-2 py-0.5 rounded-full shrink-0">Selecionar</span>
      </button>
    `;
  }).join('');
}

window.pickContactForProduct = function (phone, jid, name) {
  document.getElementById('send-product-phone').value = formatBrPhoneMask(phone) || phone;
  document.getElementById('send-product-jid').value = jid;
  showToast(`✓ Contato selecionado: ${name}`, 'info');
};

window.sendProductInsideActiveChat = async function (productId) {
  const conv = inboxConversations.find(c => c.id === activeChatId);
  if (!conv) return;
  document.getElementById('wa-chat-product-drawer')?.classList.add('hidden');
  try {
    const res = await apiFetch(`/api/products/${encodeURIComponent(productId)}/send-whatsapp`, {
      method: 'POST',
      body: JSON.stringify({ phone: conv.customerPhone, jid: conv.jid || undefined })
    });
    inboxPollSeq += 1;
    currentWorkspace = res.workspace;
    syncInboxFromWorkspace();
    forceChatScrollToBottom = true;
    renderWhatsAppInboxUI();
    const sent = getResWaSent(res);
    showToast(
      sent ? '📦 Produto enviado no WhatsApp!' : (res.sendRes?.reason || '⚠️ Produto salvo no histórico, mas WhatsApp não enviou.'),
      sent ? 'success' : 'warning'
    );
  } catch (err) {
    showToast(err.message, 'error');
  }
};

window.openSendProductModal = function (id) {
  const prod = (currentWorkspace?.products || []).find(p => p.id === id);
  if (!prod) return;
  document.getElementById('send-product-id').value = prod.id;
  document.getElementById('send-product-phone').value = '';
  if (document.getElementById('send-product-jid')) document.getElementById('send-product-jid').value = '';
  if (document.getElementById('send-product-contact-search')) document.getElementById('send-product-contact-search').value = '';
  document.getElementById('send-product-preview-box').innerHTML = `
    <strong class="block text-sm">${escapeHtml(prod.name)}</strong>
    <span>${formatProductPriceDisplay(prod.price)}${stripLeadingCurrency(prod.pixPrice) && parseBrMoney(prod.pixPrice) > 0 ? ` • Pix: ${formatBrPriceLabel(prod.pixPrice, '')}` : ''}</span>
  `;
  renderSendProductContactsPicker();
  document.getElementById('send-product-modal')?.classList.remove('hidden');
  refreshIcons();
};

window.closeSendProductModal = function () {
  document.getElementById('send-product-modal')?.classList.add('hidden');
};

window.sendAppointmentReminder = async function (id, btnEl = null) {
  if (btnEl?.dataset?.busy === '1') return;
  try {
    if (btnEl) { btnEl.dataset.busy = '1'; btnEl.disabled = true; }
    const res = await apiFetch(`/api/appointments/${encodeURIComponent(id)}/remind`, { method: 'POST' });
    currentWorkspace = res.workspace;
    syncHeaderAndStats();
    renderAppointments();
    renderActivityFeed();
    if (activeKpiModalType) renderKpiModalContent();
    const sent = getResWaSent(res);
    showToast(
      sent ? '✅ Lembrete enviado no WhatsApp do cliente!' : (res.error || res.sendRes?.reason || '⚠️ WhatsApp desconectado. Lembrete não foi enviado.'),
      sent ? 'success' : 'warning'
    );
  } catch (err) {
    showToast(err.message, 'error');
  } finally {
    if (btnEl) { delete btnEl.dataset.busy; btnEl.disabled = false; }
  }
};

window.deleteAppointment = async function (id) {
  if (!confirm('Deseja remover este agendamento da agenda?')) return;
  try {
    const res = await apiFetch(`/api/appointments/${encodeURIComponent(id)}`, { method: 'DELETE' });
    currentWorkspace = res.workspace;
    syncHeaderAndStats();
    renderAppointments();
    renderActivityFeed();
    if (activeKpiModalType) renderKpiModalContent();
    showToast('Agendamento removido.');
  } catch (err) {
    showToast(err.message, 'error');
  }
};

window.markRecovered = async function (id) {
  try {
    const res = await apiFetch(`/api/recoveries/${encodeURIComponent(id)}/mark-recovered`, { method: 'POST' });
    currentWorkspace = res.workspace;
    syncHeaderAndStats();
    renderRecoveries();
    renderActivityFeed();
    if (activeKpiModalType) renderKpiModalContent();
    showToast('🎉 Venda marcada como recuperada!');
  } catch (err) {
    showToast(err.message, 'error');
  }
};

window.deleteRecovery = async function (id) {
  if (!confirm('Deseja excluir este registro de recuperação?')) return;
  try {
    const res = await apiFetch(`/api/recoveries/${encodeURIComponent(id)}`, { method: 'DELETE' });
    if (res.workspace) currentWorkspace = res.workspace;
    syncHeaderAndStats();
    renderRecoveries();
    renderActivityFeed();
    if (activeKpiModalType) renderKpiModalContent();
    showToast('🗑️ Recuperação removida.');
  } catch (err) {
    showToast(err.message, 'error');
  }
};

window.openClaraChat = function () {
  document.getElementById('clara-floating-widget')?.classList.add('clara-open');
  document.getElementById('clara-chat-drawer')?.classList.remove('hidden');
  document.getElementById('clara-chat-input')?.focus();
  refreshIcons();
};
window.closeClaraChat = function () {
  document.getElementById('clara-chat-drawer')?.classList.add('hidden');
  document.getElementById('clara-floating-widget')?.classList.remove('clara-open');
};
window.toggleClaraChat = function () {
  const d = document.getElementById('clara-chat-drawer');
  if (d?.classList.contains('hidden')) openClaraChat();
  else closeClaraChat();
};

function formatClaraText(raw = '') {
  return escapeHtml(String(raw || ''))
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/\*([^*\n]+)\*/g, '<strong>$1</strong>')
    .replace(/\n/g, '<br>');
}

function appendClaraDomHtml(box, html) {
  const wrap = document.createElement('div');
  wrap.innerHTML = html;
  while (wrap.firstChild) box.appendChild(wrap.firstChild);
  box.scrollTop = box.scrollHeight;
}

async function askClara(question) {
  const box = document.getElementById('clara-chat-messages');
  if (!box || claraInFlight) return;
  const cleanQ = String(question || '').trim();
  if (!cleanQ) return;

  claraInFlight = true;
  const submitBtn = document.querySelector('#clara-chat-form button[type="submit"]');
  if (submitBtn) submitBtn.disabled = true;

  appendClaraDomHtml(box, `
    <div class="flex justify-end">
      <div class="bg-emerald-600 text-white rounded-2xl rounded-tr-sm px-3 py-2 max-w-[85%] font-medium break-words">${escapeHtml(cleanQ)}</div>
    </div>
  `);
  const loadingId = `clara-loading-${++claraMsgSeq}`;
  appendClaraDomHtml(box, `
    <div id="${loadingId}" class="flex justify-start">
      <div class="bg-white border border-emerald-100 rounded-2xl rounded-tl-sm px-3 py-2 text-slate-500 italic shadow-sm">
        Analisando e checando com o bot...
      </div>
    </div>
  `);

  const historySnapshot = claraHistory.slice(-10);
  claraHistory.push({ role: 'user', text: cleanQ });

  try {
    const res = await apiFetch('/api/clara/help', {
      method: 'POST',
      body: JSON.stringify({
        question: cleanQ,
        currentTab,
        history: historySnapshot,
        activeChatId: activeChatId || ''
      })
    });
    document.getElementById(loadingId)?.remove();

    if (Array.isArray(res.dialogTrace) && res.dialogTrace.length > 0) {
      const traceHtml = res.dialogTrace.map(step => {
        if (step.speaker === 'bot') {
          const isExec = step.decision === 'executed';
          const badgeClass = isExec
            ? 'bg-emerald-100 text-emerald-800 border-emerald-200'
            : 'bg-amber-50 text-amber-900 border-amber-200';
          const badgeLabel = isExec ? '🤖 Bot • Executado' : '🤖 Bot • Conversando com a Clara';
          return `
            <div class="rounded-xl border ${badgeClass} px-2.5 py-1.5 text-[11px] leading-snug">
              <strong class="block text-[10px] mb-0.5">${badgeLabel}</strong>
              <div>${formatClaraText(step.text)}</div>
            </div>
          `;
        }
        return `
          <div class="rounded-xl bg-slate-100/90 border border-slate-200 px-2.5 py-1.5 text-[11px] text-slate-700 leading-snug">
            <strong class="block text-[10px] text-slate-500 mb-0.5">👩‍💼 Clara → Bot</strong>
            <div>${formatClaraText(step.text)}</div>
          </div>
        `;
      }).join('');
      appendClaraDomHtml(box, `<div class="space-y-1.5 pl-1 border-l-2 border-emerald-300">${traceHtml}</div>`);
    }

    const answerText = String(res.answer || '').trim();
    claraHistory.push({ role: 'assistant', text: answerText });
    if (claraHistory.length > 16) claraHistory = claraHistory.slice(-16);

    appendClaraDomHtml(box, `
      <div class="bg-white border border-emerald-100 rounded-2xl rounded-tl-sm p-3 text-slate-700 leading-relaxed shadow-sm break-words">
        ${formatClaraText(answerText)}
      </div>
    `);

    if (res.workspace) {
      currentWorkspace = res.workspace;
      syncInboxFromWorkspace();
      if (Array.isArray(res.executedActions) && res.executedActions.length > 0) {
        const sentMsg = res.executedActions.some(a => a.type === 'send_message' || a.type === 'send_product' || a.type === 'resolve_pending');
        if (sentMsg) forceChatScrollToBottom = true;
        // Scoped refresh: never wipe unsaved forms!
        syncHeaderAndStats();
        renderBotPauseState();
        renderActivityFeed();
        renderOrders();
        renderProducts();
        renderClients();
        renderLeads();
        renderWhatsAppInboxUI();
        renderAppointments();
        renderRecoveries();
        if (activeKpiModalType) renderKpiModalContent();

        const firstAct = res.executedActions[0];
        if (firstAct.type === 'toggle_bot_pause') {
          showToast(firstAct.paused ? '⏸️ Bot pausado pela Clara!' : '▶️ Bot retomado pela Clara!');
        } else if (firstAct.type === 'send_message') {
          showToast(`📨 Clara/Bot enviou mensagem para ${firstAct.targetName || 'cliente'}!`);
        } else if (firstAct.type === 'send_product') {
          showToast(`📦 Clara/Bot enviou ${firstAct.productName || 'produto'} para ${firstAct.targetName || 'cliente'}!`);
        } else if (firstAct.type === 'resolve_pending') {
          const waFailed = firstAct.waSent === false;
          showToast(
            waFailed
              ? '⚠️ Pendência resolvida pela Clara, mas WhatsApp não enviou a resposta ao cliente.'
              : '✅ Pendência resolvida pela Clara/Bot!',
            waFailed ? 'warning' : 'success'
          );
        } else if (firstAct.type === 'teach_memory') {
          showToast('🧠 Nova regra ensinada ao bot pela Clara!');
        } else if (firstAct.type === 'forget_memory') {
          showToast('🧹 Regra removida da memória do bot pela Clara!');
        } else if (firstAct.type === 'update_order_status') {
          const stLabel = ORDER_STATUS_META[firstAct.status]?.label || firstAct.status || '';
          const notifyMissed = firstAct.notifyWhatsApp && firstAct.waSent === false;
          showToast(
            notifyMissed
              ? `⚠️ Pedido #${firstAct.orderNumber || ''} atualizado para "${stLabel}", mas WhatsApp não enviou o aviso.`
              : `🛍️ Pedido #${firstAct.orderNumber || ''} atualizado para "${stLabel}" pela Clara!`,
            notifyMissed ? 'warning' : 'success'
          );
        } else if (firstAct.type === 'toggle_client_convenio') {
          showToast(firstAct.convenioActive
            ? `✅ Convênio de ${firstAct.clientName || 'cliente'} ATIVADO pela Clara!`
            : `⛔ Convênio de ${firstAct.clientName || 'cliente'} DESATIVADO pela Clara!`);
        } else if (firstAct.type === 'update_product_price') {
          showToast(`💰 Preço de ${firstAct.productName || 'produto'} atualizado pela Clara!`);
        }
      }
    }
  } catch (err) {
    document.getElementById(loadingId)?.remove();
    appendClaraDomHtml(box, `<div class="bg-rose-50 text-rose-700 rounded-xl p-2.5">${escapeHtml(err.message)}</div>`);
  } finally {
    claraInFlight = false;
    if (submitBtn) submitBtn.disabled = false;
  }
}

/* =========================================================================
   3.5. CLIENTES (CL) — FICHA COM MÚLTIPLOS NOMES, TELEFONES, PRODUTOS/R$/DATA E CUPOM IMG
   ========================================================================= */
function parseBrMoney(val = '') {
  const cleaned = String(val || '')
    .replace(/[^\d,.-]/g, '')
    .replace(/\.(?=\d{3}(?:[,.]|$))/g, '')
    .replace(',', '.');
  const n = parseFloat(cleaned);
  return Number.isFinite(n) ? n : 0;
}

function formatBrMoney(num = 0) {
  const n = Number(num);
  return new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' }).format(Number.isFinite(n) ? n : 0);
}

function getTodayIsoDate() {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function formatDateBr(iso = '') {
  if (!iso) return '-';
  if (/^\d{4}-\d{2}-\d{2}$/.test(iso)) {
    const [y, m, d] = iso.split('-');
    return `${d}/${m}/${y}`;
  }
  return iso;
}

function addClientNameRow(value = '') {
  const box = document.getElementById('cl-names-container');
  if (!box) return;
  const idx = box.children.length + 1;
  const row = document.createElement('div');
  row.className = 'flex items-center gap-2';
  row.innerHTML = `
    <span class="text-[11px] font-extrabold text-slate-500 w-12 shrink-0">NOME</span>
    <input type="text" class="cl-name-input zv-input py-2 text-xs flex-1" placeholder="${idx === 1 ? 'Nome principal do cliente *' : 'Outro nome / responsável (opcional)'}" value="${escapeHtml(value)}">
    ${idx > 1 ? `<button type="button" onclick="this.parentElement.remove()" class="p-1.5 rounded-lg text-slate-400 hover:text-rose-600 hover:bg-rose-50 cursor-pointer" title="Remover">×</button>` : `<span class="w-6"></span>`}
  `;
  box.appendChild(row);
}

function addClientPhoneRow(value = '') {
  const box = document.getElementById('cl-phones-container');
  if (!box) return;
  const idx = box.children.length + 1;
  const formattedVal = value ? formatBrPhoneMask(value) : '';
  const row = document.createElement('div');
  row.className = 'flex items-center gap-2';
  row.innerHTML = `
    <span class="text-[11px] font-extrabold text-slate-500 w-12 shrink-0">TEL ( )</span>
    <input type="tel" inputmode="tel" maxlength="15" class="cl-phone-input zv-input py-2 text-xs flex-1" placeholder="${idx === 1 ? '(11) 99999-0000' : '(DDD) Outro telefone (opcional)'}" value="${escapeHtml(formattedVal)}">
    ${idx > 1 ? `<button type="button" onclick="this.parentElement.remove()" class="p-1.5 rounded-lg text-slate-400 hover:text-rose-600 hover:bg-rose-50 cursor-pointer" title="Remover">×</button>` : `<span class="w-6"></span>`}
  `;
  box.appendChild(row);
}

function updateClientTotalPreview() {
  const prices = Array.from(document.querySelectorAll('.cl-item-price')).map(el => parseBrMoney(el.value));
  const sum = prices.reduce((a, b) => a + b, 0);
  const el = document.getElementById('cl-total-preview');
  if (el) el.textContent = formatBrMoney(sum);
}

function addClientItemRow(item = {}) {
  const box = document.getElementById('cl-items-container');
  if (!box) return;
  const row = document.createElement('div');
  row.className = 'cl-item-row grid grid-cols-12 gap-1.5 items-center';
  row.innerHTML = `
    <input type="text" list="products-datalist" class="cl-item-product zv-input py-2 px-2.5 text-xs col-span-5" placeholder="Produto" value="${escapeHtml(item.product || '')}">
    <input type="text" class="cl-item-price zv-input py-2 px-2 text-xs col-span-3" placeholder="0,00" value="${escapeHtml(item.price || '')}">
    <div class="col-span-4 flex items-center gap-1">
      <input type="date" class="cl-item-date zv-input py-2 px-1.5 text-[11px] flex-1 min-w-0" value="${escapeHtml(item.date || '')}">
      <button type="button" onclick="this.closest('.cl-item-row').remove(); updateClientTotalPreview();" class="p-1 text-slate-400 hover:text-rose-600 cursor-pointer shrink-0" title="Remover linha">×</button>
    </div>
  `;

  // Auto-fill R$ and today's date when selecting a product from the catalog!
  const prodInput = row.querySelector('.cl-item-product');
  const priceInput = row.querySelector('.cl-item-price');
  const dateInput = row.querySelector('.cl-item-date');

  prodInput?.addEventListener('change', () => {
    const val = prodInput.value.trim().toLowerCase();
    const match = (currentWorkspace?.products || []).find(p => (p.name || '').toLowerCase() === val);
    if (match && !priceInput.value.trim()) {
      priceInput.value = match.pixPrice || match.price || '';
    }
    if (prodInput.value.trim() && !dateInput.value) {
      dateInput.value = getTodayIsoDate();
    }
    updateClientTotalPreview();
  });

  priceInput?.addEventListener('input', updateClientTotalPreview);
  box.appendChild(row);
  updateClientTotalPreview();
}

function renderClientCouponsPreview() {
  const box = document.getElementById('cl-coupons-preview');
  if (!box) return;
  while (clPendingCouponBlobUrls.length) {
    try { URL.revokeObjectURL(clPendingCouponBlobUrls.pop()); } catch (_) {}
  }
  const cards = [];

  editingClientKeptCoupons.forEach((url, idx) => {
    cards.push(`
      <div class="relative rounded-xl overflow-hidden border border-emerald-200 bg-white aspect-square group">
        <img src="${escapeHtml(url)}" onclick="openCouponLightbox('${escJsAttr(url)}')" class="w-full h-full object-cover cursor-pointer">
        <button type="button" onclick="removeKeptClientCoupon(${idx})" class="absolute top-1 right-1 w-6 h-6 rounded-full bg-rose-600 text-white text-xs font-bold flex items-center justify-center shadow cursor-pointer">×</button>
      </div>
    `);
  });

  pendingClientCouponFiles.forEach((file, idx) => {
    const objUrl = URL.createObjectURL(file);
    clPendingCouponBlobUrls.push(objUrl);
    cards.push(`
      <div class="relative rounded-xl overflow-hidden border-2 border-emerald-400 bg-white aspect-square">
        <img src="${objUrl}" class="w-full h-full object-cover">
        <span class="absolute bottom-1 left-1 text-[9px] font-extrabold bg-emerald-600 text-white px-1.5 py-0.5 rounded">Novo</span>
        <button type="button" onclick="removePendingClientCoupon(${idx})" class="absolute top-1 right-1 w-6 h-6 rounded-full bg-rose-600 text-white text-xs font-bold flex items-center justify-center shadow cursor-pointer">×</button>
      </div>
    `);
  });

  box.innerHTML = cards.join('');
}

window.removeKeptClientCoupon = function (idx) {
  editingClientKeptCoupons.splice(idx, 1);
  renderClientCouponsPreview();
};
window.removePendingClientCoupon = function (idx) {
  pendingClientCouponFiles.splice(idx, 1);
  renderClientCouponsPreview();
};

function resetClientForm() {
  document.getElementById('cl-id').value = '';
  if (document.getElementById('cl-code')) document.getElementById('cl-code').value = '';
  if (document.getElementById('cl-address')) document.getElementById('cl-address').value = '';
  if (document.getElementById('cl-city')) document.getElementById('cl-city').value = '';
  if (document.getElementById('cl-category')) document.getElementById('cl-category').value = '';
  if (document.getElementById('cl-cpf')) document.getElementById('cl-cpf').value = '';
  if (document.getElementById('cl-email')) document.getElementById('cl-email').value = '';
  if (document.getElementById('cl-notes')) document.getElementById('cl-notes').value = '';
  document.getElementById('cl-names-container').innerHTML = '';
  document.getElementById('cl-phones-container').innerHTML = '';
  document.getElementById('cl-items-container').innerHTML = '';
  editingClientKeptCoupons = [];
  pendingClientCouponFiles = [];
  const fileIn = document.getElementById('cl-coupons-input');
  if (fileIn) fileIn.value = '';

  // Match the paper sketch: 2 Name fields, 2 Tel fields, 3 Product/R$/Date rows!
  addClientNameRow('');
  addClientNameRow('');
  addClientPhoneRow('');
  addClientPhoneRow('');
  addClientItemRow({});
  addClientItemRow({});
  addClientItemRow({});
  renderClientCouponsPreview();
  updateClientTotalPreview();

  const title = document.getElementById('cl-form-title');
  if (title) title.textContent = 'Clientes';
  document.getElementById('btn-cancel-cl-edit')?.classList.add('hidden');
  setFormEditAlert({
    formId: 'client-form',
    alertId: 'cl-edit-alert',
    alertNameId: 'cl-edit-alert-name',
    saveBtnId: 'btn-save-client',
    editing: false,
    defaultBtnHtml: `<i data-lucide="check-circle-2" class="w-4 h-4"></i><span>Salvar Cliente (CL)</span>`
  });
  refreshIcons();
}

let clientsFilterMode = 'all';

function isConvenioPay(str = '') {
  const n = String(str || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  if (n.includes('convenio') || n.includes('marcar') || n.includes('fiado')) return true;
  if (n.includes('na conta') && !/\b(pix|transferencia|deposito|ted|doc|cartao|credito|debito)\s+na\s+conta\b/.test(n)) {
    return true;
  }
  return false;
}

function isClientConvenioActive(client) {
  return client ? client.convenioActive !== false : true;
}

function extractConvenioAccountNameClient(notes = '') {
  const raw = String(notes || '').replace(/\r/g, ' ').replace(/\s+/g, ' ').trim();
  if (!raw) return '';
  const patterns = [
    /(?:marcar|anotar|colocar|lancar|lançar|botar|pendurar|debitar)\s+(?:na\s+conta|no\s+conv[eê]nio|no\s+nome|em\s+nome)\s+d[eoa]s?\s+([^•|;\n,]+)/i,
    /conv[eê]nio\s*(?::|-|d[eoa]s?)\s*([^•|;\n,]+)/i,
    /(?:na\s+conta|no\s+nome|conta)\s+d[eoa]s?\s+([^•|;\n,]+)/i
  ];
  for (const pat of patterns) {
    const m = raw.match(pat);
    if (!m || !m[1]) continue;
    const cleaned = m[1]
      .replace(/\s*\((?:marcar|conv[eê]nio|fiado)[^)]*\)/gi, '')
      .replace(/\s+(?:por\s+favor|pfv|obrigad[oa]|ok|pix|dinheiro|cart[aã]o).*$/i, '')
      .replace(/[.,;:!?]+$/, '')
      .trim();
    if (cleaned.length >= 2 && !/^(?:dele|dela|mim|meu|minha|cliente|mesmo|conta)$/i.test(cleaned)) {
      return cleaned.slice(0, 80);
    }
  }
  return '';
}

function normalizeConvStr(str = '') {
  return String(str || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function getOrderConvenioLabel(order) {
  const explicit = String(order?.convenioClientName || '').trim() || extractConvenioAccountNameClient(order?.notes || '');
  return explicit || String(order?.customerName || 'Cliente').trim();
}

function findOrderConvenioClient(order, label = '') {
  const clients = currentWorkspace?.clients || [];
  if (order?.convenioClientId) {
    const byId = clients.find(c => c.id === order.convenioClientId);
    if (byId) return byId;
  }
  const explicitName = String(order?.convenioClientName || '').trim() || extractConvenioAccountNameClient(order?.notes || '');
  const targetName = normalizeConvStr(label || explicitName || order?.customerName || '');
  if (targetName.length >= 3) {
    const exact = clients.find(c => (c.names || []).some(n => normalizeConvStr(n) === targetName));
    if (exact) return exact;
    const toks = targetName.split(' ').filter(t => t.length >= 2);
    if (toks.length >= 2) {
      const partial = clients.find(c => (c.names || []).some(n => {
        const words = normalizeConvStr(n).split(' ');
        return toks.every(t => words.includes(t));
      }));
      if (partial) return partial;
    }
  }
  if (!explicitName && order?.customerPhone) {
    const byPhone = clients.find(c => (c.phones || []).some(p => phonesMatchBR(p, order.customerPhone)));
    if (byPhone) return byPhone;
  }
  return null;
}

const inFlightConvenioIds = new Set();
window.toggleClientConvenio = async function (id) {
  if (inFlightConvenioIds.has(id)) return;
  const cl = (currentWorkspace?.clients || []).find(c => c.id === id);
  if (!cl) return;
  const name = (cl.names || ['Cliente'])[0];
  const isCurrentlyActive = isClientConvenioActive(cl);
  if (isCurrentlyActive && !confirm(`Desativar o convênio de "${name}"?\nNovos pedidos marcados no convênio ficarão bloqueados até reativar.`)) {
    return;
  }
  inFlightConvenioIds.add(id);
  try {
    const res = await apiFetch(`/api/clients/${encodeURIComponent(id)}/convenio-toggle`, { method: 'PATCH' });
    currentWorkspace = res.workspace;
    syncHeaderAndStats();
    renderClients();
    renderOrders();
    renderActivityFeed();
    showToast(res.convenioActive
      ? `✅ Convênio de ${name} ATIVADO!`
      : `⛔ Convênio de ${name} DESATIVADO!`);
  } catch (err) {
    showToast(err.message, 'error');
  } finally {
    inFlightConvenioIds.delete(id);
  }
};

function renderClients() {
  const clients = currentWorkspace?.clients || [];
  const badge = document.getElementById('nav-clients-badge');
  if (badge) badge.textContent = clients.length;

  const debtClients = clients.filter(c => Number(c.debtBalance || 0) > 0);
  const totalDebt = debtClients.reduce((sum, c) => sum + Number(c.debtBalance || 0), 0);
  const withPhone = clients.filter(c => (c.phones || []).length > 0).length;
  const convActiveCount = clients.filter(isClientConvenioActive).length;
  const convInactiveCount = clients.length - convActiveCount;

  const cntAll = document.getElementById('cl-cnt-all');
  const cntConvActive = document.getElementById('cl-cnt-conv-active');
  const cntConvInactive = document.getElementById('cl-cnt-conv-inactive');
  const cntDebt = document.getElementById('cl-cnt-debt');
  const cntPhone = document.getElementById('cl-cnt-phone');
  if (cntAll) cntAll.textContent = clients.length;
  if (cntConvActive) cntConvActive.textContent = convActiveCount;
  if (cntConvInactive) cntConvInactive.textContent = convInactiveCount;
  if (cntDebt) cntDebt.textContent = debtClients.length;
  if (cntPhone) cntPhone.textContent = withPhone;

  const kpiTotal = document.getElementById('clients-kpi-total');
  const kpiActive = document.getElementById('clients-kpi-active');
  const kpiDebt = document.getElementById('clients-kpi-debt');
  if (kpiTotal) kpiTotal.textContent = clients.length.toLocaleString('pt-BR');
  if (kpiActive) kpiActive.textContent = convActiveCount.toLocaleString('pt-BR');
  if (kpiDebt) kpiDebt.textContent = formatBrMoney(totalDebt);

  document.querySelectorAll('.cl-filter-btn').forEach(btn => {
    const f = btn.getAttribute('data-filter');
    const active = f === clientsFilterMode;
    if (active) {
      btn.className = f === 'conv_inactive'
        ? 'cl-filter-btn px-3 py-1.5 rounded-xl text-xs font-extrabold bg-rose-600 text-white shadow-sm whitespace-nowrap shrink-0 cursor-pointer transition'
        : 'cl-filter-btn px-3 py-1.5 rounded-xl text-xs font-extrabold bg-emerald-600 text-white shadow-sm whitespace-nowrap shrink-0 cursor-pointer transition';
    } else if (f === 'conv_active') {
      btn.className = 'cl-filter-btn px-3 py-1.5 rounded-xl text-xs font-bold bg-emerald-50 text-emerald-800 hover:bg-emerald-100 whitespace-nowrap shrink-0 cursor-pointer transition';
    } else if (f === 'conv_inactive') {
      btn.className = 'cl-filter-btn px-3 py-1.5 rounded-xl text-xs font-bold bg-rose-50 text-rose-700 hover:bg-rose-100 whitespace-nowrap shrink-0 cursor-pointer transition';
    } else if (f === 'debt') {
      btn.className = 'cl-filter-btn px-3 py-1.5 rounded-xl text-xs font-bold bg-amber-50 text-amber-800 hover:bg-amber-100 whitespace-nowrap shrink-0 cursor-pointer transition';
    } else {
      btn.className = 'cl-filter-btn px-3 py-1.5 rounded-xl text-xs font-bold bg-slate-100 text-slate-700 hover:bg-emerald-50 whitespace-nowrap shrink-0 cursor-pointer transition';
    }
  });

  const summary = document.getElementById('clients-summary-label');
  if (summary) {
    const inactiveInfo = convInactiveCount > 0 ? ` • ⛔ ${convInactiveCount} inativo(s)` : '';
    summary.textContent = `${clients.length.toLocaleString('pt-BR')} cliente(s) • ${withPhone} com telefone${inactiveInfo}`;
  }

  const listBox = document.getElementById('clients-list');
  const pagBar = document.getElementById('clients-pagination-bar');
  const pagInfo = document.getElementById('clients-pagination-info');
  if (!listBox) return;

  const q = normalizeSearch(document.getElementById('cl-search-input')?.value || '');
  const filtered = clients.filter(c => {
    if (clientsFilterMode === 'conv_active' && !isClientConvenioActive(c)) return false;
    if (clientsFilterMode === 'conv_inactive' && isClientConvenioActive(c)) return false;
    if (clientsFilterMode === 'debt' && Number(c.debtBalance || 0) <= 0) return false;
    if (clientsFilterMode === 'phone' && (c.phones || []).length === 0) return false;
    if (!q) return true;
    return matchesSearchTokens([
      ...(c.names || []),
      ...(c.phones || []),
      c.address,
      c.city,
      c.category,
      c.cpfCnpj,
      c.code,
      c.email,
      c.notes,
      ...(c.items || []).map(it => it?.product)
    ], q, [...(c.phones || []), c.cpfCnpj]);
  });

  if (!filtered.length) {
    pagBar?.classList.add('hidden');
    const emptyHint = clientsFilterMode === 'debt'
      ? 'Nenhum cliente possui débito em aberto no Convênio (Marcar) agora!'
      : (clientsFilterMode === 'conv_inactive'
        ? 'Nenhum cliente com convênio inativo! Todos estão ativos de fábrica.'
        : 'Preencha os Nomes, Telefones, Endereço, Produtos (R$ + Data) e anexe a foto do Cupom IMG ao lado!');
    listBox.innerHTML = `
      <div class="text-center py-10 px-4 rounded-2xl bg-emerald-50/40 border border-dashed border-emerald-200 space-y-2">
        <span class="inline-block px-3 py-1 rounded-xl bg-emerald-600 text-white font-extrabold text-xs tracking-widest">CL</span>
        <p class="text-sm font-extrabold text-slate-800">${(q || clientsFilterMode !== 'all') ? 'Nenhum cliente encontrado nesse filtro.' : 'Nenhuma ficha de cliente cadastrada ainda.'}</p>
        <p class="text-xs text-slate-500 max-w-sm mx-auto">${emptyHint}</p>
      </div>
    `;
    return;
  }

  const visibleSlice = filtered.slice(0, clientsVisibleLimit);
  if (pagBar && pagInfo) {
    if (filtered.length > visibleSlice.length) {
      pagBar.classList.remove('hidden');
      pagInfo.textContent = `Mostrando ${visibleSlice.length.toLocaleString('pt-BR')} de ${filtered.length.toLocaleString('pt-BR')} cliente(s)`;
      document.getElementById('btn-clients-load-more')?.classList.remove('hidden');
    } else if (filtered.length > CLIENTS_PAGE_SIZE) {
      pagBar.classList.remove('hidden');
      pagInfo.textContent = `Todos os ${filtered.length.toLocaleString('pt-BR')} cliente(s) exibidos`;
      document.getElementById('btn-clients-load-more')?.classList.add('hidden');
    } else {
      pagBar.classList.add('hidden');
    }
  }

  listBox.innerHTML = visibleSlice.map(cl => {
    const names = cl.names || [];
    const phones = cl.phones || [];
    const items = cl.items || [];
    const coupons = cl.coupons || [];
    const primaryPhone = phones[0] || '';
    const primaryName = names[0] || 'Cliente';
    const convActive = isClientConvenioActive(cl);

    const detailsBits = [];
    if (cl.category || cl.city) {
      const tags = [];
      if (cl.category) tags.push(`<span class="text-[10px] font-extrabold bg-emerald-100 text-emerald-800 px-2 py-0.5 rounded-full">🏷️ ${escapeHtml(cl.category)}</span>`);
      if (cl.city) tags.push(`<span class="text-[10px] font-bold bg-sky-50 text-sky-800 border border-sky-200 px-2 py-0.5 rounded-full">🏙️ ${escapeHtml(cl.city)}</span>`);
      detailsBits.push(`<div class="flex flex-wrap gap-1">${tags.join('')}</div>`);
    }
    if (cl.address) detailsBits.push(`<p class="text-xs text-slate-600 flex items-start gap-1.5"><span class="shrink-0">📍</span><span>${escapeHtml(cl.address)}</span></p>`);
    if (cl.cpfCnpj || cl.email) {
      const subParts = [];
      if (cl.cpfCnpj) subParts.push(`🪪 ${escapeHtml(cl.cpfCnpj)}`);
      if (cl.email) subParts.push(`✉️ ${escapeHtml(cl.email)}`);
      detailsBits.push(`<p class="text-[11px] font-semibold text-slate-500">${subParts.join(' • ')}</p>`);
    }
    if (cl.notes) detailsBits.push(`<p class="text-[11px] text-slate-500 italic">📝 ${escapeHtml(cl.notes)}</p>`);
    const detailsHtml = detailsBits.length
      ? `<div class="p-2.5 rounded-xl bg-slate-50 border border-slate-100 space-y-1">${detailsBits.join('')}</div>`
      : '';

    const itemsRowsHtml = items.length
      ? `<div class="rounded-xl border border-emerald-100 overflow-hidden bg-slate-50/50">
          <div class="grid grid-cols-12 gap-2 px-3 py-1.5 bg-emerald-50 text-[10px] font-extrabold uppercase tracking-wider text-emerald-900">
            <span class="col-span-6">Produto</span>
            <span class="col-span-3">R$</span>
            <span class="col-span-3 text-right">Data</span>
          </div>
          <div class="divide-y divide-slate-100">
            ${items.map(it => `
              <div class="grid grid-cols-12 gap-2 px-3 py-2 text-xs">
                <span class="col-span-6 font-bold text-slate-800 truncate">${escapeHtml(it.product || '-')}</span>
                <span class="col-span-3 font-extrabold text-emerald-700">${formatBrPriceLabel(it.price, '-')}</span>
                <span class="col-span-3 text-right text-slate-500 font-semibold">${escapeHtml(formatDateBr(it.date))}</span>
              </div>
            `).join('')}
          </div>
        </div>`
      : '';

    const couponsHtml = coupons.length
      ? `<div class="space-y-1.5">
          <span class="text-[10px] font-extrabold uppercase tracking-wider text-slate-500 block">Cupom IMG (${coupons.length})</span>
          <div class="flex flex-wrap gap-2">
            ${coupons.map(url => `
              <button type="button" onclick="openCouponLightbox('${escJsAttr(url)}')" class="w-16 h-16 rounded-xl overflow-hidden border-2 border-emerald-200 hover:border-emerald-500 transition cursor-pointer shadow-sm">
                <img src="${escapeHtml(url)}" alt="Cupom IMG" class="w-full h-full object-cover">
              </button>
            `).join('')}
          </div>
        </div>`
      : '';

    const debtBal = Number(cl.debtBalance || 0);
    const totalSpent = Number(cl.totalSpent || 0);
    const debtBannerHtml = debtBal > 0
      ? `<div class="p-3 rounded-xl bg-amber-50 border-2 border-amber-300 flex flex-wrap items-center justify-between gap-2">
          <div>
            <span class="text-[10px] font-extrabold uppercase tracking-wider text-amber-800 block">📒 Débito em Aberto (Convênio / Marcar)</span>
            <span class="text-base font-extrabold text-amber-900">${formatBrMoney(debtBal)}</span>
          </div>
          <button type="button" onclick="openClientDebtModal('${escJsAttr(cl.id)}', 'settle')" class="px-3 py-1.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-extrabold cursor-pointer shadow-sm transition">
            💰 Dar Baixa / Extrato
          </button>
        </div>`
      : '';

    const convBadgeHtml = convActive
      ? `<span class="inline-flex items-center gap-1 text-[10px] font-extrabold bg-emerald-100 text-emerald-800 border border-emerald-200 px-2 py-0.5 rounded-full">✅ Convênio Ativo</span>`
      : `<span class="inline-flex items-center gap-1 text-[10px] font-extrabold bg-rose-100 text-rose-800 border border-rose-300 px-2 py-0.5 rounded-full">⛔ Convênio Inativo</span>`;

    return `
      <div class="p-4 sm:p-5 rounded-2xl border shadow-sm space-y-3 ${!convActive ? 'bg-rose-50/30 border-rose-300' : (debtBal > 0 ? 'bg-white border-amber-300' : 'bg-white border-emerald-200')}">
        <div class="flex items-start justify-between gap-3">
          <div class="flex items-start gap-2.5 min-w-0">
            <span class="px-2 py-1 rounded-lg bg-emerald-100 text-emerald-800 font-extrabold text-[11px] tracking-wider shrink-0">${cl.code ? `#${escapeHtml(cl.code)}` : 'CL'}</span>
            <div class="min-w-0">
              <div class="flex flex-wrap items-center gap-1.5">
                <h4 class="text-sm sm:text-base font-extrabold text-slate-900 leading-snug">${names.map(escapeHtml).join(' <span class="text-emerald-500">•</span> ')}</h4>
                ${convBadgeHtml}
              </div>
              <div class="flex flex-wrap gap-1.5 mt-1">
                ${phones.length
                  ? phones.map(ph => `<span class="inline-flex items-center gap-1 text-[11px] font-bold bg-emerald-50 text-emerald-800 border border-emerald-200 px-2 py-0.5 rounded-full">📱 ${escapeHtml(formatBrPhoneMask(ph) || ph)}</span>`).join('')
                  : `<span class="text-[11px] text-slate-400">Sem telefone cadastrado</span>`
                }
              </div>
            </div>
          </div>

          <div class="text-right shrink-0 space-y-0.5">
            <span class="text-[10px] font-bold uppercase text-slate-400 block">Total Comprado</span>
            <span class="text-sm sm:text-base font-extrabold text-emerald-700">${formatBrMoney(totalSpent)}</span>
          </div>
        </div>

        ${debtBannerHtml}
        ${detailsHtml}
        ${itemsRowsHtml}
        ${couponsHtml}

        <div class="pt-2 border-t border-slate-100 flex items-center justify-between gap-2">
          <div class="flex items-center gap-2 flex-wrap">
            ${primaryPhone ? `
              <button type="button" onclick="openClientInWhatsApp('${escJsAttr(primaryPhone)}', '${escJsAttr(primaryName)}')" class="zv-btn-soft px-3 py-1.5 text-xs flex items-center gap-1.5">
                <i data-lucide="message-circle" class="w-3.5 h-3.5"></i> WhatsApp
              </button>
            ` : ''}
            <button type="button" onclick="openClientDebtModal('${escJsAttr(cl.id)}', '${debtBal > 0 ? 'settle' : 'add'}')" class="px-3 py-1.5 rounded-xl bg-amber-50 hover:bg-amber-100 text-amber-900 border border-amber-200 text-xs font-extrabold flex items-center gap-1.5 cursor-pointer transition">
              <i data-lucide="book-open" class="w-3.5 h-3.5"></i> ${debtBal > 0 ? 'Convênio' : '+ Convênio'}
            </button>
          </div>
          <details class="cl-more-menu relative shrink-0">
            <summary class="px-2.5 py-1.5 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-extrabold flex items-center gap-1 cursor-pointer select-none">
              <i data-lucide="more-horizontal" class="w-4 h-4"></i>
              <span class="hidden sm:inline">Mais</span>
            </summary>
            <div class="absolute right-0 bottom-full mb-1.5 w-48 rounded-xl bg-white border border-emerald-200 shadow-xl py-1.5 z-20 space-y-0.5">
              ${primaryPhone ? `
                <button type="button" onclick="this.closest('details').open=false; sendClientSummaryWhatsApp('${escJsAttr(cl.id)}')" class="w-full text-left px-3 py-2 text-xs font-bold text-slate-700 hover:bg-emerald-50 hover:text-emerald-800 flex items-center gap-2 cursor-pointer">
                  <i data-lucide="receipt" class="w-3.5 h-3.5 text-emerald-600"></i> Enviar Resumo
                </button>
              ` : ''}
              <button type="button" onclick="this.closest('details').open=false; editClient('${escJsAttr(cl.id)}')" class="w-full text-left px-3 py-2 text-xs font-bold text-slate-700 hover:bg-emerald-50 hover:text-emerald-800 flex items-center gap-2 cursor-pointer">
                <i data-lucide="pencil" class="w-3.5 h-3.5 text-slate-500"></i> Editar / + Compra
              </button>
              <button type="button" onclick="this.closest('details').open=false; toggleClientConvenio('${escJsAttr(cl.id)}')" class="w-full text-left px-3 py-2 text-xs font-bold ${convActive ? 'text-rose-700 hover:bg-rose-50' : 'text-emerald-800 hover:bg-emerald-50'} flex items-center gap-2 cursor-pointer">
                <i data-lucide="${convActive ? 'ban' : 'check-circle-2'}" class="w-3.5 h-3.5"></i> ${convActive ? 'Desativar Conv.' : 'Ativar Conv.'}
              </button>
              <div class="my-1 border-t border-slate-100"></div>
              <button type="button" onclick="this.closest('details').open=false; deleteClient('${escJsAttr(cl.id)}')" class="w-full text-left px-3 py-2 text-xs font-bold text-rose-600 hover:bg-rose-50 flex items-center gap-2 cursor-pointer">
                <i data-lucide="trash-2" class="w-3.5 h-3.5"></i> Excluir Cliente
              </button>
            </div>
          </details>
        </div>
      </div>
    `;
  }).join('');
  refreshIcons();
}

window.editClient = function (id) {
  const cl = (currentWorkspace?.clients || []).find(c => c.id === id);
  if (!cl) return;
  document.getElementById('cl-id').value = cl.id;
  if (document.getElementById('cl-code')) document.getElementById('cl-code').value = cl.code || '';
  if (document.getElementById('cl-address')) document.getElementById('cl-address').value = cl.address || '';
  if (document.getElementById('cl-city')) document.getElementById('cl-city').value = cl.city || '';
  if (document.getElementById('cl-category')) document.getElementById('cl-category').value = cl.category || '';
  if (document.getElementById('cl-cpf')) document.getElementById('cl-cpf').value = cl.cpfCnpj || '';
  if (document.getElementById('cl-email')) document.getElementById('cl-email').value = cl.email || '';
  if (document.getElementById('cl-notes')) document.getElementById('cl-notes').value = cl.notes || '';
  document.getElementById('cl-names-container').innerHTML = '';
  document.getElementById('cl-phones-container').innerHTML = '';
  document.getElementById('cl-items-container').innerHTML = '';

  const names = (cl.names && cl.names.length) ? cl.names : [''];
  names.forEach(n => addClientNameRow(n));
  if (names.length < 2) addClientNameRow('');

  const phones = (cl.phones && cl.phones.length) ? cl.phones : [''];
  phones.forEach(p => addClientPhoneRow(p));
  if (phones.length < 2) addClientPhoneRow('');

  const items = (cl.items && cl.items.length) ? cl.items : [];
  items.forEach(it => addClientItemRow(it));
  addClientItemRow({});

  editingClientKeptCoupons = [...(cl.coupons || [])];
  pendingClientCouponFiles = [];
  renderClientCouponsPreview();
  updateClientTotalPreview();

  const title = document.getElementById('cl-form-title');
  if (title) title.textContent = `Editando: ${cl.names?.[0] || 'Cliente'}`;
  document.getElementById('btn-cancel-cl-edit')?.classList.remove('hidden');
  setFormEditAlert({
    formId: 'client-form',
    alertId: 'cl-edit-alert',
    alertNameId: 'cl-edit-alert-name',
    itemName: cl.names?.[0] || 'Cliente',
    saveBtnId: 'btn-save-client',
    editing: true,
    editBtnHtml: `<i data-lucide="save" class="w-4 h-4"></i><span>Salvar Alterações do Cliente</span>`
  });
  refreshIcons();
};

window.deleteClient = async function (id) {
  if (!confirm('Deseja excluir esta ficha de cliente (CL)?')) return;
  try {
    const res = await apiFetch(`/api/clients/${encodeURIComponent(id)}`, { method: 'DELETE' });
    if (document.getElementById('cl-id')?.value === id) {
      resetClientForm();
    }
    currentWorkspace = res.workspace;
    syncHeaderAndStats();
    renderClients();
    renderOrders();
    renderActivityFeed();
    showToast('Ficha de cliente removida.');
  } catch (err) {
    showToast(err.message, 'error');
  }
};

window.openClientInWhatsApp = async function (phone, name) {
  switchTab('chat');
  await window.openChatWithContact(phone, name, '');
};

window.sendClientSummaryWhatsApp = async function (id) {
  try {
    const res = await apiFetch(`/api/clients/${encodeURIComponent(id)}/send-summary`, { method: 'POST', body: '{}' });
    currentWorkspace = res.workspace;
    renderActivityFeed();
    const sent = getResWaSent(res);
    showToast(
      sent ? '✅ Resumo enviado no WhatsApp do cliente!' : (res.sendRes?.reason || '⚠️ WhatsApp desconectado. Resumo não enviado.'),
      sent ? 'success' : 'warning'
    );
  } catch (err) {
    showToast(err.message, 'error');
  }
};

window.openCouponLightbox = function (url) {
  const lb = document.getElementById('coupon-lightbox');
  const img = document.getElementById('coupon-lightbox-img');
  if (img) img.src = url;
  lb?.classList.remove('hidden');
  refreshIcons();
};

window.deleteClientDebtEntry = async function (clientId, entryId) {
  if (!confirm('Remover este lançamento do extrato do convênio? O saldo devedor será recalculado automaticamente.')) return;
  try {
    const res = await apiFetch(`/api/clients/${encodeURIComponent(clientId)}/debt/${encodeURIComponent(entryId)}`, { method: 'DELETE' });
    if (res.workspace) currentWorkspace = res.workspace;
    syncHeaderAndStats();
    renderClients();
    renderActivityFeed();
    window.openClientDebtModal(clientId, res.debtBalance > 0 ? 'settle' : 'add');
    showToast(`🗑️ Lançamento removido. Novo saldo: ${formatBrMoney(res.debtBalance)}`);
  } catch (err) {
    showToast(err.message, 'error');
  }
};

window.openClientDebtModal = function (clientId, mode = 'settle') {
  const cl = (currentWorkspace?.clients || []).find(c => c.id === clientId);
  if (!cl) return;
  document.getElementById('debt-modal-client-id').value = cl.id;
  document.getElementById('debt-modal-client-name').textContent = (cl.names || ['Cliente'])[0];
  const bal = Number(cl.debtBalance || 0);
  document.getElementById('debt-modal-balance').textContent = formatBrMoney(bal);
  const settleInput = document.getElementById('debt-settle-amount');
  if (settleInput) settleInput.value = bal > 0 ? (formatBrPriceOnBlur(bal.toFixed(2)) || bal.toFixed(2).replace('.', ',')) : '';
  const dateInput = document.getElementById('debt-add-date');
  if (dateInput && !dateInput.value) dateInput.value = getTodayIsoDate();

  const histBox = document.getElementById('debt-modal-history');
  const hist = Array.isArray(cl.debtHistory) ? cl.debtHistory : [];
  if (histBox) {
    if (!hist.length) {
      histBox.innerHTML = `<p class="text-xs text-slate-500 text-center py-4 bg-slate-50 rounded-xl border border-dashed border-slate-200">Nenhum lançamento de convênio ainda nesta ficha.</p>`;
    } else {
      histBox.innerHTML = hist.map(h => {
        const isPay = h.type === 'pagamento' || h.type === 'estorno';
        const badgeIcon = h.type === 'estorno' ? '↩️' : (h.type === 'pagamento' ? '✅' : '📒');
        return `
          <div class="p-3 rounded-xl border ${isPay ? 'bg-emerald-50/70 border-emerald-200' : 'bg-amber-50/60 border-amber-200'} flex items-start justify-between gap-2 text-xs">
            <div class="min-w-0">
              <strong class="block ${isPay ? 'text-emerald-900' : 'text-amber-950'}">${badgeIcon} ${escapeHtml(h.description || (isPay ? 'Pagamento' : 'Débito'))}</strong>
              ${h.itemsSummary ? `<span class="text-[11px] text-slate-600 block">${escapeHtml(h.itemsSummary)}</span>` : ''}
              <span class="text-[10px] font-bold text-slate-400">${escapeHtml(formatDateBr(h.date || ''))}</span>
            </div>
            <div class="flex items-center gap-2 shrink-0">
              <span class="font-extrabold ${isPay ? 'text-emerald-700' : 'text-amber-800'}">${isPay ? '-' : '+'} ${formatBrMoney(h.amount)}</span>
              ${h.id ? `<button type="button" onclick="deleteClientDebtEntry('${escJsAttr(cl.id)}', '${escJsAttr(h.id)}')" title="Excluir lançamento" class="p-1 rounded-lg text-slate-400 hover:text-rose-600 hover:bg-rose-50 cursor-pointer"><i data-lucide="trash-2" class="w-3.5 h-3.5"></i></button>` : ''}
            </div>
          </div>
        `;
      }).join('');
    }
  }

  window.switchClientDebtTab(bal > 0 ? mode : 'add');
  document.getElementById('client-debt-modal')?.classList.remove('hidden');
  refreshIcons();
};

window.switchClientDebtTab = function (mode = 'settle') {
  const isSettle = mode === 'settle';
  document.getElementById('debt-settle-form')?.classList.toggle('hidden', !isSettle);
  document.getElementById('debt-add-form')?.classList.toggle('hidden', isSettle);
  const tSettle = document.getElementById('debt-tab-settle');
  const tAdd = document.getElementById('debt-tab-add');
  if (tSettle) {
    tSettle.className = isSettle
      ? 'py-2 rounded-xl text-xs font-extrabold bg-emerald-600 text-white cursor-pointer transition'
      : 'py-2 rounded-xl text-xs font-bold bg-slate-100 text-slate-700 hover:bg-emerald-50 cursor-pointer transition';
  }
  if (tAdd) {
    tAdd.className = !isSettle
      ? 'py-2 rounded-xl text-xs font-extrabold bg-amber-600 text-white cursor-pointer transition'
      : 'py-2 rounded-xl text-xs font-bold bg-slate-100 text-slate-700 hover:bg-amber-50 cursor-pointer transition';
  }
};

window.closeClientDebtModal = function () {
  document.getElementById('client-debt-modal')?.classList.add('hidden');
};

window.closeCouponLightbox = function () {
  const img = document.getElementById('coupon-lightbox-img');
  if (img) img.src = '';
  document.getElementById('coupon-lightbox')?.classList.add('hidden');
};

function setupClientsHandlers() {
  resetClientForm();

  document.getElementById('btn-cl-add-name')?.addEventListener('click', () => addClientNameRow(''));
  document.getElementById('btn-cl-add-phone')?.addEventListener('click', () => addClientPhoneRow(''));
  document.getElementById('btn-cl-add-item')?.addEventListener('click', () => addClientItemRow({ date: getTodayIsoDate() }));
  document.getElementById('btn-cancel-cl-edit')?.addEventListener('click', resetClientForm);
  document.getElementById('cl-search-input')?.addEventListener('input', () => {
    clearTimeout(clSearchDebounceTimer);
    clSearchDebounceTimer = setTimeout(() => {
      clientsVisibleLimit = CLIENTS_PAGE_SIZE;
      renderClients();
    }, 150);
  });
  document.getElementById('btn-clients-load-more')?.addEventListener('click', () => {
    clientsVisibleLimit += CLIENTS_PAGE_SIZE;
    renderClients();
  });
  document.querySelectorAll('.cl-filter-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      clientsFilterMode = btn.getAttribute('data-filter') || 'all';
      clientsVisibleLimit = CLIENTS_PAGE_SIZE;
      renderClients();
    });
  });

  document.getElementById('debt-settle-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const id = document.getElementById('debt-modal-client-id')?.value;
    if (!id) return;
    const rawAmount = document.getElementById('debt-settle-amount')?.value.trim() || '';
    const amountNum = parseBrMoney(rawAmount);
    if (!Number.isFinite(amountNum) || amountNum <= 0) {
      showToast('Informe um valor recebido maior que zero (ex: 50,00).', 'warning');
      document.getElementById('debt-settle-amount')?.focus();
      return;
    }
    const btn = document.getElementById('btn-debt-settle-submit');
    if (btn?.disabled) return;
    const notifyWhatsApp = Boolean(document.getElementById('debt-settle-notify')?.checked);
    try {
      if (btn) btn.disabled = true;
      const res = await apiFetch(`/api/clients/${encodeURIComponent(id)}/settle-debt`, {
        method: 'POST',
        body: JSON.stringify({
          amount: rawAmount,
          method: document.getElementById('debt-settle-method')?.value || 'Pix',
          note: document.getElementById('debt-settle-note')?.value.trim() || '',
          notifyWhatsApp
        })
      });
      currentWorkspace = res.workspace;
      const noteEl = document.getElementById('debt-settle-note');
      if (noteEl) noteEl.value = '';
      const methodEl = document.getElementById('debt-settle-method');
      if (methodEl) methodEl.value = 'Pix';
      syncHeaderAndStats();
      renderClients();
      renderActivityFeed();
      window.openClientDebtModal(id, res.debtBalance > 0 ? 'settle' : 'add');
      const sent = notifyWhatsApp ? getResWaSent(res) : null;
      if (notifyWhatsApp && sent === false) {
        showToast(`⚠️ Baixa de ${formatBrMoney(res.paidAmount)} registrada, mas comprovante não enviado no WhatsApp.`, 'warning');
      } else {
        const waNote = notifyWhatsApp && sent ? ' e comprovante enviado no WhatsApp!' : '!';
        showToast(`✅ Baixa de ${formatBrMoney(res.paidAmount)} registrada${waNote}`);
      }
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      if (btn) btn.disabled = false;
    }
  });

  document.getElementById('debt-add-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const id = document.getElementById('debt-modal-client-id')?.value;
    if (!id) return;
    const rawAmount = document.getElementById('debt-add-amount')?.value.trim() || '';
    const amountNum = parseBrMoney(rawAmount);
    if (!Number.isFinite(amountNum) || amountNum <= 0) {
      showToast('Informe um valor de débito maior que zero (ex: 45,00).', 'warning');
      document.getElementById('debt-add-amount')?.focus();
      return;
    }
    const btn = document.getElementById('btn-debt-add-submit');
    if (btn?.disabled) return;
    try {
      if (btn) btn.disabled = true;
      const res = await apiFetch(`/api/clients/${encodeURIComponent(id)}/add-debt`, {
        method: 'POST',
        body: JSON.stringify({
          amount: rawAmount,
          description: document.getElementById('debt-add-desc')?.value.trim(),
          date: document.getElementById('debt-add-date')?.value || ''
        })
      });
      currentWorkspace = res.workspace;
      document.getElementById('debt-add-form')?.reset();
      syncHeaderAndStats();
      renderClients();
      renderActivityFeed();
      window.openClientDebtModal(id, 'settle');
      showToast(`📒 Débito lançado no convênio! Saldo atual: ${formatBrMoney(res.debtBalance)}`);
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      if (btn) btn.disabled = false;
    }
  });

  document.getElementById('cl-coupons-input')?.addEventListener('change', (e) => {
    const files = Array.from(e.target.files || []);
    if (files.length) {
      const next = [...pendingClientCouponFiles, ...files];
      if (next.length > 10) {
        showToast('Máximo de 10 fotos de cupom por cliente.', 'warning');
      }
      pendingClientCouponFiles = next.slice(0, 10);
      renderClientCouponsPreview();
    }
    e.target.value = '';
  });

  document.getElementById('client-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const names = Array.from(document.querySelectorAll('.cl-name-input')).map(el => el.value.trim()).filter(Boolean);
    const phones = Array.from(document.querySelectorAll('.cl-phone-input')).map(el => el.value.trim()).filter(Boolean);
    const items = Array.from(document.querySelectorAll('.cl-item-row')).map(row => ({
      product: row.querySelector('.cl-item-product')?.value.trim() || '',
      price: row.querySelector('.cl-item-price')?.value.trim() || '',
      date: row.querySelector('.cl-item-date')?.value.trim() || ''
    })).filter(it => it.product || it.price || it.date);

    if (!names.length) {
      showToast('Digite pelo menos um Nome na ficha do cliente.', 'warning');
      return;
    }

    const btn = document.getElementById('btn-save-client');
    if (btn?.disabled) return;
    try {
      btn.disabled = true;
      const fd = new FormData();
      const id = document.getElementById('cl-id').value.trim();
      if (id) fd.append('id', id);
      fd.append('code', document.getElementById('cl-code')?.value.trim() || '');
      fd.append('address', document.getElementById('cl-address')?.value.trim() || '');
      fd.append('city', document.getElementById('cl-city')?.value.trim() || '');
      fd.append('category', document.getElementById('cl-category')?.value.trim() || '');
      fd.append('cpfCnpj', document.getElementById('cl-cpf')?.value.trim() || '');
      fd.append('email', document.getElementById('cl-email')?.value.trim() || '');
      fd.append('notes', document.getElementById('cl-notes')?.value.trim() || '');
      fd.append('names', JSON.stringify(names));
      fd.append('phones', JSON.stringify(phones));
      fd.append('items', JSON.stringify(items));
      fd.append('keptCoupons', JSON.stringify(editingClientKeptCoupons));
      for (const f of pendingClientCouponFiles) {
        fd.append('coupons', f);
      }

      const res = await apiFetch('/api/clients', { method: 'POST', body: fd });
      currentWorkspace = res.workspace;
      resetClientForm();
      syncHeaderAndStats();
      renderClients();
      renderOrders();
      renderActivityFeed();
      showToast(id ? '✅ Ficha do cliente atualizada!' : '🎉 Cliente (CL) salvo e integrado à IA e WhatsApp!');
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      btn.disabled = false;
    }
  });
}

/* =========================================================================
   3.6. CADASTRO DE FORNECEDORES
   ========================================================================= */
function resetSupplierForm() {
  const form = document.getElementById('supplier-form');
  if (form) form.reset();
  const idEl = document.getElementById('sup-id');
  if (idEl) idEl.value = '';
  const fileEl = document.getElementById('sup-doc-file');
  if (fileEl) fileEl.value = '';
  if (supDocBlobUrl) {
    try { URL.revokeObjectURL(supDocBlobUrl); } catch (_) {}
    supDocBlobUrl = '';
  }
  const prevWrap = document.getElementById('sup-doc-preview-wrap');
  const prevImg = document.getElementById('sup-doc-preview');
  if (prevImg) { prevImg.src = ''; prevImg.onclick = null; }
  prevWrap?.classList.add('hidden');
  const titleEl = document.getElementById('sup-form-title');
  if (titleEl) titleEl.innerHTML = `<i data-lucide="plus-circle" class="w-5 h-5 text-emerald-600"></i><span>Novo Fornecedor</span>`;
  document.getElementById('btn-cancel-sup-edit')?.classList.add('hidden');
  const fnEl = document.getElementById('sup-doc-filename');
  if (fnEl) fnEl.textContent = 'Toque para anexar foto do cartão ou nota';
  setFormEditAlert({
    formId: 'supplier-form',
    alertId: 'sup-edit-alert',
    alertNameId: 'sup-edit-alert-name',
    saveBtnId: 'btn-save-supplier',
    editing: false,
    defaultBtnHtml: `<i data-lucide="check-circle-2" class="w-4 h-4"></i><span>Salvar Fornecedor</span>`
  });
  refreshIcons();
}

function renderSuppliers() {
  const list = currentWorkspace?.suppliers || [];
  const badge = document.getElementById('nav-suppliers-badge');
  if (badge) badge.textContent = list.length;

  const summaryEl = document.getElementById('suppliers-summary-label');
  if (summaryEl) summaryEl.textContent = `${list.length.toLocaleString('pt-BR')} fornecedor(es) cadastrados`;

  const box = document.getElementById('suppliers-list');
  const pagBar = document.getElementById('suppliers-pagination-bar');
  const pagInfo = document.getElementById('suppliers-pagination-info');
  if (!box) return;

  const q = normalizeSearch(document.getElementById('sup-search-input')?.value || '');
  const filtered = q
    ? list.filter(s => matchesSearchTokens([
        s.name,
        s.contactName,
        s.phone,
        s.category,
        s.productsSupplied,
        s.cnpj,
        s.paymentTerms,
        s.notes
      ], q, [s.phone, s.cnpj]))
    : list;

  if (!filtered.length) {
    pagBar?.classList.add('hidden');
    box.innerHTML = `
      <div class="text-center py-10 px-4 rounded-2xl bg-emerald-50/40 border border-dashed border-emerald-200 space-y-2">
        <div class="w-12 h-12 rounded-2xl bg-white border border-emerald-200 text-emerald-600 flex items-center justify-center mx-auto">
          <i data-lucide="truck" class="w-6 h-6"></i>
        </div>
        <p class="text-sm font-extrabold text-slate-800">${q ? 'Nenhum fornecedor encontrado.' : 'Nenhum fornecedor cadastrado ainda!'}</p>
        <p class="text-xs text-slate-500 max-w-sm mx-auto">Cadastre ao lado ou clique em <strong>"Cadastrar Fornecedor por IA"</strong> para enviar a foto de um cartão, nota ou gravar um áudio.</p>
      </div>
    `;
    refreshIcons();
    return;
  }

  const visibleSlice = filtered.slice(0, suppliersVisibleLimit);
  if (pagBar && pagInfo) {
    if (filtered.length > visibleSlice.length) {
      pagBar.classList.remove('hidden');
      pagInfo.textContent = `Mostrando ${visibleSlice.length.toLocaleString('pt-BR')} de ${filtered.length.toLocaleString('pt-BR')} fornecedor(es)`;
      document.getElementById('btn-suppliers-load-more')?.classList.remove('hidden');
    } else if (filtered.length > SUPPLIERS_PAGE_SIZE) {
      pagBar.classList.remove('hidden');
      pagInfo.textContent = `Todos os ${filtered.length.toLocaleString('pt-BR')} fornecedor(es) exibidos`;
      document.getElementById('btn-suppliers-load-more')?.classList.add('hidden');
    } else {
      pagBar.classList.add('hidden');
    }
  }

  box.innerHTML = visibleSlice.map(s => {
    const formattedPhone = formatBrPhoneMask(s.phone || '') || s.phone || '';
    const safePhone = escapeHtml(formattedPhone);
    const safeName = escapeHtml(s.name || 'Fornecedor');
    return `
      <div class="rounded-2xl bg-white border border-emerald-200 p-4 shadow-sm space-y-2.5">
        <div class="flex items-start justify-between gap-2">
          <div class="min-w-0">
            <div class="flex items-center gap-2 flex-wrap">
              <span class="text-sm font-extrabold text-slate-900">${safeName}</span>
              <span class="text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-800">${escapeHtml(s.category || 'Fornecedor')}</span>
            </div>
            ${s.contactName ? `<p class="text-xs text-slate-600 mt-0.5">👤 Contato/Vendedor: <strong>${escapeHtml(s.contactName)}</strong></p>` : ''}
            ${s.phone ? `<p class="text-xs text-emerald-700 font-bold mt-0.5">📱 ${safePhone}</p>` : ''}
            ${s.cnpj ? `<p class="text-[11px] text-slate-500">CNPJ/CPF: ${escapeHtml(s.cnpj)}</p>` : ''}
          </div>
          <div class="flex items-center gap-1 shrink-0">
            ${s.documentImageUrl ? `<button type="button" onclick="openCouponLightbox('${escJsAttr(s.documentImageUrl)}')" title="Ver foto do cartão/nota" class="p-1.5 rounded-lg bg-emerald-50 hover:bg-emerald-100 text-emerald-700 cursor-pointer"><i data-lucide="image" class="w-4 h-4"></i></button>` : ''}
            <button type="button" onclick="editSupplier('${escJsAttr(s.id)}')" title="Editar" class="p-1.5 rounded-lg bg-slate-100 hover:bg-emerald-100 text-slate-600 hover:text-emerald-700 cursor-pointer"><i data-lucide="pencil" class="w-4 h-4"></i></button>
            <button type="button" onclick="deleteSupplier('${escJsAttr(s.id)}')" title="Excluir" class="p-1.5 rounded-lg bg-slate-100 hover:bg-rose-100 text-slate-500 hover:text-rose-600 cursor-pointer"><i data-lucide="trash-2" class="w-4 h-4"></i></button>
          </div>
        </div>

        ${s.productsSupplied ? `<div class="p-2.5 rounded-xl bg-emerald-50/60 border border-emerald-100 text-xs text-slate-700"><strong class="text-emerald-900">📦 Fornece:</strong> ${escapeHtml(s.productsSupplied)}</div>` : ''}
        <div class="flex flex-wrap items-center justify-between gap-2 pt-1 text-xs">
          <div class="text-slate-600 space-y-0.5">
            ${s.paymentTerms ? `<span class="inline-block bg-slate-100 px-2 py-0.5 rounded-lg font-bold text-[11px]">💳 ${escapeHtml(s.paymentTerms)}</span>` : ''}
            ${s.notes ? `<p class="text-[11px] text-slate-500 mt-1">${escapeHtml(s.notes)}</p>` : ''}
          </div>
          ${s.phone ? `<button type="button" onclick="openClientInWhatsApp('${escJsAttr(s.phone || '')}', '${escJsAttr(s.name || 'Fornecedor')}')" class="zv-btn-soft px-3 py-1.5 text-[11px] flex items-center gap-1 shrink-0"><i data-lucide="message-circle" class="w-3.5 h-3.5"></i> Chamar no Whats</button>` : ''}
        </div>
      </div>
    `;
  }).join('');

  refreshIcons();
}

window.editSupplier = function (id) {
  const s = (currentWorkspace?.suppliers || []).find(x => x.id === id);
  if (!s) return;
  document.getElementById('sup-id').value = s.id;
  document.getElementById('sup-name').value = s.name || '';
  document.getElementById('sup-contact').value = s.contactName || '';
  document.getElementById('sup-phone').value = s.phone ? (formatBrPhoneMask(s.phone) || s.phone) : '';
  document.getElementById('sup-category').value = s.category || '';
  document.getElementById('sup-cnpj').value = s.cnpj || '';
  document.getElementById('sup-products').value = s.productsSupplied || '';
  document.getElementById('sup-payment').value = s.paymentTerms || '';
  document.getElementById('sup-notes').value = s.notes || '';

  const fileEl = document.getElementById('sup-doc-file');
  if (fileEl) fileEl.value = '';
  const fnEl = document.getElementById('sup-doc-filename');
  if (fnEl) fnEl.textContent = s.documentImageUrl ? 'Toque para trocar a foto do cartão/nota' : 'Toque para anexar foto do cartão ou nota';
  if (supDocBlobUrl) {
    try { URL.revokeObjectURL(supDocBlobUrl); } catch (_) {}
    supDocBlobUrl = '';
  }
  const prevWrap = document.getElementById('sup-doc-preview-wrap');
  const prevImg = document.getElementById('sup-doc-preview');
  if (s.documentImageUrl && prevImg && prevWrap) {
    prevImg.src = s.documentImageUrl;
    prevImg.onclick = () => window.openCouponLightbox(s.documentImageUrl);
    prevWrap.classList.remove('hidden');
  } else {
    if (prevImg) { prevImg.src = ''; prevImg.onclick = null; }
    prevWrap?.classList.add('hidden');
  }

  const titleEl = document.getElementById('sup-form-title');
  if (titleEl) titleEl.innerHTML = `<i data-lucide="pencil" class="w-5 h-5 text-amber-600"></i><span>Editando: ${escapeHtml(s.name)}</span>`;
  document.getElementById('btn-cancel-sup-edit')?.classList.remove('hidden');
  setFormEditAlert({
    formId: 'supplier-form',
    alertId: 'sup-edit-alert',
    alertNameId: 'sup-edit-alert-name',
    itemName: s.name,
    saveBtnId: 'btn-save-supplier',
    editing: true,
    editBtnHtml: `<i data-lucide="save" class="w-4 h-4"></i><span>Salvar Alterações do Fornecedor</span>`,
    focusId: 'sup-name'
  });
  refreshIcons();
};

window.deleteSupplier = async function (id) {
  if (!confirm('Deseja excluir este fornecedor?')) return;
  try {
    const res = await apiFetch(`/api/suppliers/${encodeURIComponent(id)}`, { method: 'DELETE' });
    if (document.getElementById('sup-id')?.value === id) {
      resetSupplierForm();
    }
    currentWorkspace = res.workspace;
    syncHeaderAndStats();
    renderSuppliers();
    renderActivityFeed();
    showToast('Fornecedor removido.');
  } catch (err) {
    showToast(err.message, 'error');
  }
};

function setupSuppliersHandlers() {
  document.getElementById('btn-cancel-sup-edit')?.addEventListener('click', resetSupplierForm);
  document.getElementById('sup-search-input')?.addEventListener('input', () => {
    suppliersVisibleLimit = SUPPLIERS_PAGE_SIZE;
    renderSuppliers();
  });
  document.getElementById('btn-suppliers-load-more')?.addEventListener('click', () => {
    suppliersVisibleLimit += SUPPLIERS_PAGE_SIZE;
    renderSuppliers();
  });
  document.getElementById('sup-doc-file')?.addEventListener('change', (e) => {
    const f = e.target.files?.[0];
    const fnEl = document.getElementById('sup-doc-filename');
    const prevWrap = document.getElementById('sup-doc-preview-wrap');
    const prevImg = document.getElementById('sup-doc-preview');
    if (supDocBlobUrl) {
      try { URL.revokeObjectURL(supDocBlobUrl); } catch (_) {}
      supDocBlobUrl = '';
    }
    if (f) {
      if (fnEl) fnEl.textContent = `✓ ${f.name}`;
      if (prevImg && prevWrap) {
        supDocBlobUrl = URL.createObjectURL(f);
        prevImg.src = supDocBlobUrl;
        prevImg.onclick = () => window.openCouponLightbox(supDocBlobUrl);
        prevWrap.classList.remove('hidden');
      }
    } else {
      if (fnEl) fnEl.textContent = 'Toque para anexar foto do cartão ou nota';
      if (prevImg) { prevImg.src = ''; prevImg.onclick = null; }
      prevWrap?.classList.add('hidden');
    }
  });

  document.getElementById('supplier-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = document.getElementById('btn-save-supplier');
    if (btn?.disabled) return;
    try {
      btn.disabled = true;
      const fd = new FormData();
      const id = document.getElementById('sup-id').value.trim();
      if (id) fd.append('id', id);
      fd.append('name', document.getElementById('sup-name').value.trim());
      fd.append('contactName', document.getElementById('sup-contact').value.trim());
      fd.append('phone', document.getElementById('sup-phone').value.trim());
      fd.append('category', document.getElementById('sup-category').value.trim() || 'Fornecedor');
      fd.append('cnpj', document.getElementById('sup-cnpj').value.trim());
      fd.append('productsSupplied', document.getElementById('sup-products').value.trim());
      fd.append('paymentTerms', document.getElementById('sup-payment').value.trim());
      fd.append('notes', document.getElementById('sup-notes').value.trim());
      const docFile = document.getElementById('sup-doc-file')?.files?.[0];
      if (docFile) fd.append('document', docFile);

      const res = await apiFetch('/api/suppliers', { method: 'POST', body: fd });
      currentWorkspace = res.workspace;
      resetSupplierForm();
      syncHeaderAndStats();
      renderSuppliers();
      renderActivityFeed();
      showToast(id ? '✅ Fornecedor atualizado!' : '🎉 Fornecedor salvo com sucesso!');
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      btn.disabled = false;
    }
  });
}

/* =========================================================================
   3.7. CADASTRO AUTOMÁTICO POR IA (TEXTO + FOTO + ÁUDIO -> PRODUTOS, CLIENTES, FORNECEDORES)
   ========================================================================= */
let aiRegTargetType = 'auto';
let aiRegImageFile = null;
let aiRegAudioBlob = null;
let aiRegAudioFilename = 'cadastro_audio.webm';
let aiRegRecorder = null;
let aiRegRecChunks = [];
let aiRegRecInterval = null;
let aiRegRecSeconds = 0;
let aiRegLastDraft = null;

window.openAiRegister = function (target = 'auto') {
  setAiRegisterTarget(target);
  switchTab('airegister');
};

function setAiRegisterTarget(target = 'auto') {
  aiRegTargetType = ['auto', 'products', 'clients', 'suppliers'].includes(target) ? target : 'auto';
  document.querySelectorAll('.aireg-target-btn').forEach(btn => {
    const active = btn.getAttribute('data-target') === aiRegTargetType;
    btn.className = active
      ? 'aireg-target-btn py-2 px-2.5 rounded-xl text-xs font-extrabold border-2 border-emerald-600 bg-emerald-600 text-white cursor-pointer transition'
      : 'aireg-target-btn py-2 px-2.5 rounded-xl text-xs font-bold border-2 border-emerald-200 bg-white text-slate-700 hover:border-emerald-400 cursor-pointer transition';
  });
}

function clearAiRegisterImage() {
  aiRegImageFile = null;
  if (aiRegImageBlobUrl) {
    try { URL.revokeObjectURL(aiRegImageBlobUrl); } catch (_) {}
    aiRegImageBlobUrl = '';
  }
  const prev = document.getElementById('aireg-image-preview');
  if (prev) prev.src = '';
  const inp = document.getElementById('aireg-image-input');
  if (inp) inp.value = '';
  document.getElementById('aireg-image-empty')?.classList.remove('hidden');
  document.getElementById('aireg-image-preview-wrap')?.classList.add('hidden');
}

function clearAiRegisterAudio() {
  aiRegAudioBlob = null;
  if (aiRegAudioBlobUrl) {
    try { URL.revokeObjectURL(aiRegAudioBlobUrl); } catch (_) {}
    aiRegAudioBlobUrl = '';
  }
  const inp = document.getElementById('aireg-audio-file');
  if (inp) inp.value = '';
  const player = document.getElementById('aireg-audio-player');
  if (player) player.src = '';
  document.getElementById('aireg-audio-preview-wrap')?.classList.add('hidden');
}

function setAiRegisterAudioPreview(blob, filename) {
  if (aiRegAudioBlobUrl) {
    try { URL.revokeObjectURL(aiRegAudioBlobUrl); } catch (_) {}
    aiRegAudioBlobUrl = '';
  }
  aiRegAudioBlob = blob;
  aiRegAudioFilename = filename || `cadastro_audio.${extractAudioExt(blob?.type || '')}`;
  aiRegAudioBlobUrl = URL.createObjectURL(blob);
  const player = document.getElementById('aireg-audio-player');
  const nameEl = document.getElementById('aireg-audio-name');
  if (player) player.src = aiRegAudioBlobUrl;
  if (nameEl) nameEl.textContent = `🎙️ ${aiRegAudioFilename}`;
  document.getElementById('aireg-audio-preview-wrap')?.classList.remove('hidden');
}

function stopAiRegisterMicIfActive(discard = false) {
  clearInterval(aiRegRecInterval);
  aiRegRecInterval = null;
  const btn = document.getElementById('aireg-mic-btn');
  const label = document.getElementById('aireg-mic-label');
  if (btn) btn.className = 'px-4 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-extrabold flex items-center gap-2 cursor-pointer transition shadow-sm';
  if (label) label.textContent = 'Gravar Áudio Agora';
  if (aiRegRecorder && aiRegRecorder.state !== 'inactive') {
    aiRegDiscardRecording = discard;
    try { aiRegRecorder.stop(); } catch (_) {}
  } else if (discard) {
    aiRegDiscardRecording = false;
    aiRegRecChunks = [];
  }
}

async function toggleAiRegisterMicRecording() {
  if (aiRegRecorder && aiRegRecorder.state === 'recording') {
    stopAiRegisterMicIfActive(false);
    return;
  }

  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    aiRegRecChunks = [];
    aiRegRecSeconds = 0;
    aiRegDiscardRecording = false;
    const chosenMime = pickSupportedAudioMimeType();
    aiRegRecorder = chosenMime
      ? new MediaRecorder(stream, { mimeType: chosenMime })
      : new MediaRecorder(stream);

    aiRegRecorder.ondataavailable = (ev) => {
      if (ev.data && ev.data.size > 0) aiRegRecChunks.push(ev.data);
    };
    aiRegRecorder.onstop = () => {
      stream.getTracks().forEach(t => t.stop());
      const wasDiscarded = aiRegDiscardRecording;
      aiRegDiscardRecording = false;
      const recordedMime = aiRegRecorder?.mimeType || chosenMime || 'audio/webm';
      const chunks = aiRegRecChunks;
      aiRegRecChunks = [];
      aiRegRecorder = null;
      if (wasDiscarded || chunks.length === 0) return;
      const blob = new Blob(chunks, { type: recordedMime });
      const ext = extractAudioExt(recordedMime);
      setAiRegisterAudioPreview(blob, `audio_gravado_${aiRegRecSeconds}s.${ext}`);
      showToast('🎙️ Áudio gravado! Clique em "Ler e Cadastrar Agora com IA".');
    };

    aiRegRecorder.start();
    const btn = document.getElementById('aireg-mic-btn');
    const label = document.getElementById('aireg-mic-label');
    if (btn) btn.className = 'px-4 py-2.5 rounded-xl bg-rose-600 hover:bg-rose-700 text-white text-xs font-extrabold flex items-center gap-2 cursor-pointer transition shadow-sm animate-pulse';
    if (label) label.textContent = '⏹️ Parar (00:00)';
    aiRegRecInterval = setInterval(() => {
      aiRegRecSeconds += 1;
      const mm = String(Math.floor(aiRegRecSeconds / 60)).padStart(2, '0');
      const ss = String(aiRegRecSeconds % 60).padStart(2, '0');
      if (label) label.textContent = `⏹️ Parar (${mm}:${ss})`;
    }, 1000);
  } catch (err) {
    showToast('Não foi possível acessar o microfone. Libere a permissão no navegador ou envie um arquivo de áudio.', 'warning');
  }
}

function renderAiRegisterResult(res) {
  const panel = document.getElementById('aireg-results-panel');
  const pill = document.getElementById('aireg-status-pill');
  if (!panel) return;

  const ext = res.extraction || {};
  const prods = ext.products || [];
  const clients = ext.clients || [];
  const suppliers = ext.suppliers || [];
  const total = prods.length + clients.length + suppliers.length;

  if (total === 0) {
    if (pill) {
      pill.textContent = 'Nada detectado';
      pill.className = 'text-[11px] font-extrabold px-2.5 py-1 rounded-full bg-amber-100 text-amber-800 border border-amber-300';
    }
    panel.innerHTML = `
      <div class="p-5 rounded-2xl bg-amber-50 border border-amber-200 space-y-2 text-center">
        <p class="text-sm font-extrabold text-amber-900">Não encontrei produtos, clientes ou fornecedores claros nessa entrada.</p>
        <p class="text-xs text-amber-800">${escapeHtml(ext.summary || 'Tente enviar uma foto mais nítida, falar o nome/preço no áudio ou digitar mais detalhes.')}</p>
        ${res.transcript ? `<div class="p-2.5 rounded-xl bg-white border border-amber-200 text-left text-xs text-slate-700"><strong>🎙️ O que ouvi no áudio:</strong> "${escapeHtml(res.transcript)}"</div>` : ''}
      </div>
    `;
    refreshIcons();
    return;
  }

  aiRegLastDraft = {
    products: JSON.parse(JSON.stringify(prods)),
    clients: JSON.parse(JSON.stringify(clients)),
    suppliers: JSON.parse(JSON.stringify(suppliers)),
    savedMediaUrl: res.savedMediaUrl || '',
    photoRole: ext.photoRole || 'none',
    summary: ext.summary || '',
    transcript: res.transcript || ''
  };

  const isSaved = Boolean(res.autoSaved);
  if (pill) {
    pill.textContent = isSaved ? `✅ ${total} Salvo(s)!` : `👀 ${total} Detectado(s) — Revisar`;
    pill.className = isSaved
      ? 'text-[11px] font-extrabold px-2.5 py-1 rounded-full bg-emerald-600 text-white'
      : 'text-[11px] font-extrabold px-2.5 py-1 rounded-full bg-amber-100 text-amber-900 border border-amber-300';
  }

  const partsHtml = [];

  partsHtml.push(`
    <div class="p-4 rounded-2xl ${isSaved ? 'bg-emerald-50 border-2 border-emerald-300' : 'bg-amber-50 border-2 border-amber-300'} space-y-2">
      <div class="flex items-start justify-between gap-2">
        <div>
          <p class="text-xs font-extrabold ${isSaved ? 'text-emerald-900' : 'text-amber-900'}">
            ${isSaved ? '🎉 Cadastro concluído com sucesso!' : '👀 Confira e edite abaixo antes de confirmar:'}
          </p>
          <p class="text-xs ${isSaved ? 'text-emerald-800' : 'text-amber-800'} mt-0.5">${escapeHtml(ext.summary || '')}</p>
        </div>
        ${res.savedMediaUrl ? `<img src="${escapeHtml(res.savedMediaUrl)}" onclick="openCouponLightbox('${escJsAttr(res.savedMediaUrl)}')" class="w-12 h-12 rounded-xl object-cover border border-emerald-300 cursor-pointer shrink-0" title="Foto anexada automaticamente">` : ''}
      </div>
      ${res.transcript ? `<div class="p-2.5 rounded-xl bg-white/90 border border-emerald-200 text-xs text-slate-700"><strong>🎙️ Transcrição do áudio:</strong> "${escapeHtml(res.transcript)}"</div>` : ''}
    </div>
  `);

  if (prods.length > 0) {
    partsHtml.push(`
      <div class="space-y-2">
        <div class="flex items-center justify-between">
          <h4 class="text-xs font-extrabold uppercase tracking-wider text-emerald-900">📦 Produtos / Serviços (${prods.length})</h4>
          ${isSaved ? `<button type="button" onclick="switchTab('products')" class="text-xs font-extrabold text-emerald-700 hover:underline cursor-pointer">Abrir Produtos →</button>` : ''}
        </div>
        ${prods.map((p, idx) => isSaved ? `
          <div class="p-3 rounded-xl bg-white border border-emerald-200 flex items-center justify-between gap-2">
            <div class="min-w-0">
              <strong class="text-xs sm:text-sm text-slate-900 block truncate">${escapeHtml(p.name)}</strong>
              <span class="text-[11px] font-bold text-emerald-700">${formatBrPriceLabel(p.price)}${stripLeadingCurrency(p.pixPrice) ? ` • Pix ${formatBrPriceLabel(p.pixPrice, '')}` : ''} • ${escapeHtml(p.category || 'Produto')}</span>
              ${p.description ? `<p class="text-[11px] text-slate-500 mt-0.5">${escapeHtml(p.description)}</p>` : ''}
            </div>
            <span class="text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-800 shrink-0">✓ Salvo</span>
          </div>
        ` : `
          <div class="p-3 rounded-xl bg-white border border-emerald-200 space-y-2 aireg-draft-prod" data-idx="${idx}">
            <div class="flex items-center justify-between gap-2">
              <label class="flex items-center gap-2 text-xs font-extrabold text-emerald-900 cursor-pointer">
                <input type="checkbox" class="aireg-prod-keep w-4 h-4 accent-emerald-600" checked>
                <span>Incluir Produto #${idx + 1}</span>
              </label>
              <select class="aireg-prod-availability text-[10px] font-bold bg-emerald-50 border border-emerald-200 rounded-lg px-2 py-0.5 outline-none">
                <option value="disponivel" ${(p.availability || 'disponivel') === 'disponivel' ? 'selected' : ''}>🟢 Disponível</option>
                <option value="ultimas_unidades" ${p.availability === 'ultimas_unidades' ? 'selected' : ''}>🟡 Últimas unid.</option>
                <option value="esgotado" ${p.availability === 'esgotado' ? 'selected' : ''}>🔴 Esgotado</option>
              </select>
            </div>
            <div class="grid grid-cols-1 sm:grid-cols-2 gap-2">
              <input type="text" class="aireg-prod-name zv-input py-1.5 text-xs" value="${escapeHtml(p.name)}" placeholder="Nome">
              <input type="text" class="aireg-prod-category zv-input py-1.5 text-xs" value="${escapeHtml(p.category || 'Produto')}" placeholder="Categoria">
              <input type="text" class="aireg-prod-price zv-input py-1.5 text-xs" value="${escapeHtml(p.price)}" placeholder="Preço (ex: 19,90)">
              <input type="text" class="aireg-prod-pix zv-input py-1.5 text-xs" value="${escapeHtml(p.pixPrice)}" placeholder="Pix (opcional)">
            </div>
            <input type="text" class="aireg-prod-desc zv-input py-1.5 text-xs" value="${escapeHtml(p.description)}" placeholder="Descrição curta">
          </div>
        `).join('')}
      </div>
    `);
  }

  if (clients.length > 0) {
    partsHtml.push(`
      <div class="space-y-2">
        <div class="flex items-center justify-between">
          <h4 class="text-xs font-extrabold uppercase tracking-wider text-emerald-900">👤 Clientes (CL) (${clients.length})</h4>
          ${isSaved ? `<button type="button" onclick="switchTab('clients')" class="text-xs font-extrabold text-emerald-700 hover:underline cursor-pointer">Abrir Clientes →</button>` : ''}
        </div>
        ${clients.map((c, idx) => {
          const namesJoined = (c.names || []).join(' | ');
          return isSaved ? `
          <div class="p-3 rounded-xl bg-white border border-emerald-200 space-y-1">
            <div class="flex items-center justify-between gap-2">
              <strong class="text-xs sm:text-sm text-slate-900">${escapeHtml((c.names || []).join(' / ') || 'Cliente')}</strong>
              <span class="text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-800">✓ Salvo</span>
            </div>
            ${(c.phones || []).length ? `<p class="text-[11px] font-bold text-emerald-700">📱 ${escapeHtml(c.phones.join(' • '))}</p>` : ''}
            ${(c.items || []).length ? `<p class="text-[11px] text-slate-600">${c.items.map(it => `${escapeHtml(it.product)} (${formatBrPriceLabel(it.price, 'Sob consulta')}${it.date ? ` • ${escapeHtml(it.date)}` : ''})`).join(' | ')}</p>` : ''}
          </div>
        ` : `
          <div class="p-3 rounded-xl bg-white border border-emerald-200 space-y-2 aireg-draft-client" data-idx="${idx}">
            <label class="flex items-center gap-2 text-xs font-extrabold text-emerald-900 cursor-pointer">
              <input type="checkbox" class="aireg-cl-keep w-4 h-4 accent-emerald-600" checked>
              <span>Incluir Cliente #${idx + 1}</span>
            </label>
            <div class="grid grid-cols-1 sm:grid-cols-2 gap-2">
              <input type="text" class="aireg-cl-names zv-input py-1.5 text-xs" value="${escapeHtml(namesJoined)}" placeholder="Nomes (use | para separar vários)">
              <input type="text" class="aireg-cl-phones zv-input py-1.5 text-xs" value="${escapeHtml((c.phones || []).join(', '))}" placeholder="Telefones com DDD">
              <input type="text" class="aireg-cl-address zv-input py-1.5 text-xs sm:col-span-2" value="${escapeHtml(c.address || '')}" placeholder="Endereço completo (opcional)">
              <input type="text" class="aireg-cl-city zv-input py-1.5 text-xs" value="${escapeHtml(c.city || '')}" placeholder="Cidade/UF (opcional)">
              <input type="text" class="aireg-cl-category zv-input py-1.5 text-xs" value="${escapeHtml(c.category || '')}" placeholder="Categoria/Segmento (opcional)">
              <input type="text" class="aireg-cl-notes zv-input py-1.5 text-xs sm:col-span-2" value="${escapeHtml(c.notes || '')}" placeholder="Observações (opcional)">
            </div>
            ${(c.items || []).length ? `<p class="text-[11px] text-slate-600 bg-emerald-50/70 px-2.5 py-1.5 rounded-lg"><strong>Itens detectados:</strong> ${c.items.map(it => `${escapeHtml(it.product)} — ${formatBrPriceLabel(it.price, 'Sob consulta')} (${escapeHtml(it.date || '-')})`).join(' • ')}</p>` : ''}
          </div>
        `;
        }).join('')}
      </div>
    `);
  }

  if (suppliers.length > 0) {
    partsHtml.push(`
      <div class="space-y-2">
        <div class="flex items-center justify-between">
          <h4 class="text-xs font-extrabold uppercase tracking-wider text-emerald-900">🚚 Fornecedores (${suppliers.length})</h4>
          ${isSaved ? `<button type="button" onclick="switchTab('suppliers')" class="text-xs font-extrabold text-emerald-700 hover:underline cursor-pointer">Abrir Fornecedores →</button>` : ''}
        </div>
        ${suppliers.map((s, idx) => isSaved ? `
          <div class="p-3 rounded-xl bg-white border border-emerald-200 space-y-1">
            <div class="flex items-center justify-between gap-2">
              <strong class="text-xs sm:text-sm text-slate-900">${escapeHtml(s.name)}</strong>
              <span class="text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-800">✓ Salvo</span>
            </div>
            <p class="text-[11px] text-emerald-700 font-bold">${s.contactName ? `👤 ${escapeHtml(s.contactName)} • ` : ''}${s.phone ? `📱 ${escapeHtml(formatBrPhoneMask(s.phone) || s.phone)}` : ''}</p>
            ${s.productsSupplied ? `<p class="text-[11px] text-slate-600">📦 ${escapeHtml(s.productsSupplied)}</p>` : ''}
          </div>
        ` : `
          <div class="p-3 rounded-xl bg-white border border-emerald-200 space-y-2 aireg-draft-sup" data-idx="${idx}">
            <label class="flex items-center gap-2 text-xs font-extrabold text-emerald-900 cursor-pointer">
              <input type="checkbox" class="aireg-sup-keep w-4 h-4 accent-emerald-600" checked>
              <span>Incluir Fornecedor #${idx + 1}</span>
            </label>
            <div class="grid grid-cols-1 sm:grid-cols-2 gap-2">
              <input type="text" class="aireg-sup-name zv-input py-1.5 text-xs" value="${escapeHtml(s.name)}" placeholder="Empresa / Fornecedor">
              <input type="text" class="aireg-sup-contact zv-input py-1.5 text-xs" value="${escapeHtml(s.contactName)}" placeholder="Vendedor / Contato">
              <input type="text" class="aireg-sup-phone zv-input py-1.5 text-xs" value="${escapeHtml(s.phone)}" placeholder="WhatsApp / Telefone">
              <input type="text" class="aireg-sup-cnpj zv-input py-1.5 text-xs" value="${escapeHtml(s.cnpj || '')}" placeholder="CNPJ / CPF (opcional)">
              <input type="text" class="aireg-sup-products zv-input py-1.5 text-xs" value="${escapeHtml(s.productsSupplied)}" placeholder="Produtos fornecidos">
              <input type="text" class="aireg-sup-payment zv-input py-1.5 text-xs" value="${escapeHtml(s.paymentTerms || '')}" placeholder="Prazo / Pagamento (opcional)">
              <input type="text" class="aireg-sup-notes zv-input py-1.5 text-xs sm:col-span-2" value="${escapeHtml(s.notes || '')}" placeholder="Observações (opcional)">
            </div>
          </div>
        `).join('')}
      </div>
    `);
  }

  if (!isSaved) {
    partsHtml.push(`
      <button type="button" id="btn-aireg-confirm-commit" class="zv-btn-primary w-full py-3.5 text-sm flex items-center justify-center gap-2 shadow-md">
        <i data-lucide="check-circle-2" class="w-5 h-5"></i>
        <span>Confirmar e Salvar Selecionados</span>
      </button>
    `);
  }

  panel.innerHTML = partsHtml.join('');

  if (!isSaved) {
    document.getElementById('btn-aireg-confirm-commit')?.addEventListener('click', commitReviewedAiRegister);
  }
  refreshIcons();
}

async function commitReviewedAiRegister() {
  if (!aiRegLastDraft) return;
  const btn = document.getElementById('btn-aireg-confirm-commit');
  if (btn?.disabled) return;

  const products = [];
  document.querySelectorAll('.aireg-draft-prod').forEach(card => {
    if (!card.querySelector('.aireg-prod-keep')?.checked) return;
    const idx = Number(card.getAttribute('data-idx'));
    const orig = aiRegLastDraft.products[idx] || {};
    products.push({
      ...orig,
      name: card.querySelector('.aireg-prod-name')?.value.trim() || orig.name,
      category: card.querySelector('.aireg-prod-category')?.value.trim() || orig.category || 'Produto',
      availability: card.querySelector('.aireg-prod-availability')?.value || orig.availability || 'disponivel',
      price: card.querySelector('.aireg-prod-price')?.value.trim() || '',
      pixPrice: card.querySelector('.aireg-prod-pix')?.value.trim() || '',
      description: card.querySelector('.aireg-prod-desc')?.value.trim() || ''
    });
  });

  const clients = [];
  document.querySelectorAll('.aireg-draft-client').forEach(card => {
    if (!card.querySelector('.aireg-cl-keep')?.checked) return;
    const idx = Number(card.getAttribute('data-idx'));
    const orig = aiRegLastDraft.clients[idx] || {};
    const namesStr = card.querySelector('.aireg-cl-names')?.value || '';
    const phonesStr = card.querySelector('.aireg-cl-phones')?.value || '';
    const splitNames = namesStr.includes('|')
      ? namesStr.split('|')
      : (namesStr.includes(';') ? namesStr.split(';') : [namesStr]);
    clients.push({
      ...orig,
      names: splitNames.map(s => s.trim()).filter(Boolean),
      phones: phonesStr.split(/[,;|]+/).map(s => s.trim()).filter(Boolean),
      address: card.querySelector('.aireg-cl-address')?.value.trim() || '',
      city: card.querySelector('.aireg-cl-city')?.value.trim() || '',
      category: card.querySelector('.aireg-cl-category')?.value.trim() || '',
      notes: card.querySelector('.aireg-cl-notes')?.value.trim() || ''
    });
  });

  const suppliers = [];
  document.querySelectorAll('.aireg-draft-sup').forEach(card => {
    if (!card.querySelector('.aireg-sup-keep')?.checked) return;
    const idx = Number(card.getAttribute('data-idx'));
    const orig = aiRegLastDraft.suppliers[idx] || {};
    suppliers.push({
      ...orig,
      name: card.querySelector('.aireg-sup-name')?.value.trim() || orig.name,
      contactName: card.querySelector('.aireg-sup-contact')?.value.trim() || '',
      phone: card.querySelector('.aireg-sup-phone')?.value.trim() || '',
      cnpj: card.querySelector('.aireg-sup-cnpj')?.value.trim() || '',
      productsSupplied: card.querySelector('.aireg-sup-products')?.value.trim() || '',
      paymentTerms: card.querySelector('.aireg-sup-payment')?.value.trim() || '',
      notes: card.querySelector('.aireg-sup-notes')?.value.trim() || ''
    });
  });

  if (products.length + clients.length + suppliers.length === 0) {
    showToast('Selecione pelo menos 1 item para salvar.', 'warning');
    return;
  }

  try {
    if (btn) btn.disabled = true;
    const draftSnap = aiRegLastDraft;
    const res = await apiFetch('/api/ai-register/commit', {
      method: 'POST',
      body: JSON.stringify({
        products,
        clients,
        suppliers,
        savedMediaUrl: draftSnap.savedMediaUrl,
        photoRole: draftSnap.photoRole,
        attachPhoto: document.getElementById('aireg-attach-photo')?.checked !== false,
        summary: draftSnap.summary
      })
    });
    currentWorkspace = res.workspace;
    syncHeaderAndStats();
    renderProducts();
    renderClients();
    renderSuppliers();
    renderActivityFeed();
    renderAiRegisterResult({
      autoSaved: true,
      transcript: draftSnap.transcript || '',
      savedMediaUrl: draftSnap.savedMediaUrl,
      extraction: {
        summary: draftSnap.summary,
        photoRole: draftSnap.photoRole,
        products,
        clients,
        suppliers
      }
    });
    const ta = document.getElementById('aireg-text');
    if (ta) ta.value = '';
    clearAiRegisterImage();
    clearAiRegisterAudio();
    aiRegLastDraft = null;
    showToast(`🎉 ${res.totalSaved} cadastro(s) salvo(s) no sistema!`);
  } catch (err) {
    showToast(err.message, 'error');
  } finally {
    if (btn) btn.disabled = false;
  }
}

function setupAiRegisterHandlers() {
  document.querySelectorAll('.aireg-target-btn').forEach(btn => {
    btn.addEventListener('click', () => setAiRegisterTarget(btn.getAttribute('data-target')));
  });

  document.getElementById('aireg-clear-btn')?.addEventListener('click', () => {
    stopAiRegisterMicIfActive(true);
    const ta = document.getElementById('aireg-text');
    if (ta) ta.value = '';
    clearAiRegisterImage();
    clearAiRegisterAudio();
    aiRegLastDraft = null;
    showToast('Campos limpos!', 'info');
  });

  document.getElementById('aireg-image-input')?.addEventListener('change', (e) => {
    const f = e.target.files?.[0];
    if (!f) return;
    if (aiRegImageBlobUrl) {
      try { URL.revokeObjectURL(aiRegImageBlobUrl); } catch (_) {}
      aiRegImageBlobUrl = '';
    }
    aiRegImageFile = f;
    aiRegImageBlobUrl = URL.createObjectURL(f);
    const prev = document.getElementById('aireg-image-preview');
    const nameEl = document.getElementById('aireg-image-name');
    if (prev) prev.src = aiRegImageBlobUrl;
    if (nameEl) nameEl.textContent = f.name;
    document.getElementById('aireg-image-empty')?.classList.add('hidden');
    document.getElementById('aireg-image-preview-wrap')?.classList.remove('hidden');
  });

  document.getElementById('aireg-image-remove')?.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    clearAiRegisterImage();
  });

  document.getElementById('aireg-mic-btn')?.addEventListener('click', toggleAiRegisterMicRecording);

  document.getElementById('aireg-audio-file')?.addEventListener('change', (e) => {
    const f = e.target.files?.[0];
    if (!f) return;
    setAiRegisterAudioPreview(f, f.name);
  });

  document.getElementById('aireg-audio-remove')?.addEventListener('click', () => {
    stopAiRegisterMicIfActive(true);
    clearAiRegisterAudio();
  });

  document.getElementById('aireg-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const text = document.getElementById('aireg-text')?.value.trim() || '';
    if (!text && !aiRegImageFile && !aiRegAudioBlob) {
      showToast('Digite um texto, escolha uma foto ou grave um áudio primeiro!', 'warning');
      return;
    }

    const btn = document.getElementById('btn-aireg-submit');
    const panel = document.getElementById('aireg-results-panel');
    const pill = document.getElementById('aireg-status-pill');
    if (btn?.disabled) return;

    try {
      if (btn) btn.disabled = true;
      if (pill) {
        pill.textContent = 'Analisando com IA...';
        pill.className = 'text-[11px] font-extrabold px-2.5 py-1 rounded-full bg-emerald-100 text-emerald-800 animate-pulse';
      }
      if (panel) {
        panel.innerHTML = `
          <div class="p-8 text-center space-y-3">
            <div class="w-10 h-10 border-4 border-emerald-200 border-t-emerald-600 rounded-full animate-spin mx-auto"></div>
            <p class="text-sm font-extrabold text-emerald-900">A IA está lendo tudo para você...</p>
            <p class="text-xs text-slate-500">Processando ${[text ? 'texto' : '', aiRegImageFile ? 'imagem (Visão IA)' : '', aiRegAudioBlob ? 'áudio (Whisper)' : ''].filter(Boolean).join(' + ')}...</p>
          </div>
        `;
      }

      const fd = new FormData();
      if (text) fd.append('text', text);
      if (aiRegImageFile) fd.append('image', aiRegImageFile);
      if (aiRegAudioBlob) fd.append('audio', aiRegAudioBlob, aiRegAudioFilename);
      fd.append('targetType', aiRegTargetType);
      fd.append('autoSave', String(Boolean(document.getElementById('aireg-autosave-toggle')?.checked)));
      fd.append('attachPhoto', String(Boolean(document.getElementById('aireg-attach-photo')?.checked)));

      const res = await apiFetch('/api/ai-register/process', { method: 'POST', body: fd });
      if (res.workspace) {
        currentWorkspace = res.workspace;
        if (res.access) currentAccess = res.access;
        syncHeaderAndStats();
        renderProducts();
        renderClients();
        renderSuppliers();
        renderActivityFeed();
      }
      renderAiRegisterResult(res);

      if (res.autoSaved) {
        const ta = document.getElementById('aireg-text');
        if (ta) ta.value = '';
        clearAiRegisterImage();
        clearAiRegisterAudio();
        showToast(`🎉 ${res.totalDetected} cadastro(s) feito(s) automaticamente pela IA!`);
      } else if (res.totalDetected > 0) {
        showToast(`✨ ${res.totalDetected} cadastro(s) detectado(s)! Revise ao lado e clique em Confirmar.`, 'info');
      }
    } catch (err) {
      if (pill) {
        pill.textContent = 'Erro na leitura';
        pill.className = 'text-[11px] font-extrabold px-2.5 py-1 rounded-full bg-rose-100 text-rose-700';
      }
      if (panel) {
        panel.innerHTML = `<div class="p-4 rounded-2xl bg-rose-50 border border-rose-200 text-xs font-bold text-rose-700">${escapeHtml(err.message)}</div>`;
      }
      showToast(err.message, 'error');
    } finally {
      if (btn) btn.disabled = false;
    }
  });
}

function renderBetaAccessUI() {
  const access = currentAccess;
  const banner = document.getElementById('global-beta-banner');
  const overlay = document.getElementById('beta-paywall-overlay');
  const btn = document.getElementById('header-billing-btn');
  const sPill = document.getElementById('settings-billing-pill');
  const sDesc = document.getElementById('settings-billing-desc');
  const sBtn = document.getElementById('settings-billing-btn');
  const isBlocked = Boolean(access?.blocked);

  // 1. Header Billing / Beta Countdown Pill (now visible on mobile <lg too!)
  if (btn) {
    if (access?.state === 'paid') {
      btn.className = 'inline-flex items-center gap-1.5 px-2.5 sm:px-3 py-1.5 rounded-full text-xs font-extrabold bg-emerald-50 text-emerald-800 border border-emerald-300 hover:bg-emerald-100 transition cursor-pointer whitespace-nowrap shrink-0';
      btn.innerHTML = `<i data-lucide="badge-check" class="w-3.5 h-3.5 text-emerald-600 shrink-0"></i><span class="hidden lg:inline">Pro Ativo</span><span class="lg:hidden">Pro</span>`;
    } else if (access?.state === 'beta_active') {
      const days = Number(access.daysRemaining || 0);
      const urgent = days <= 2;
      const fullLabel = days <= 1 ? `Beta: ${Number(access.hoursRemaining || 1)}h` : `Beta: ${days}d grátis`;
      const shortLabel = days <= 1 ? `${Number(access.hoursRemaining || 1)}h` : `${days}d`;
      btn.className = urgent
        ? 'inline-flex items-center gap-1.5 px-2.5 sm:px-3 py-1.5 rounded-full text-xs font-extrabold bg-amber-500 text-white hover:bg-amber-600 transition cursor-pointer shadow-sm whitespace-nowrap shrink-0 animate-pulse'
        : 'inline-flex items-center gap-1.5 px-2.5 sm:px-3 py-1.5 rounded-full text-xs font-extrabold bg-emerald-600 text-white hover:bg-emerald-700 transition cursor-pointer shadow-sm whitespace-nowrap shrink-0';
      btn.innerHTML = `<i data-lucide="${urgent ? 'clock' : 'gift'}" class="w-3.5 h-3.5 shrink-0"></i><span class="hidden lg:inline">${fullLabel}</span><span class="lg:hidden">${shortLabel}</span>`;
    } else if (isBlocked) {
      btn.className = 'inline-flex items-center gap-1.5 px-2.5 sm:px-3 py-1.5 rounded-full text-xs font-extrabold bg-rose-600 text-white hover:bg-rose-700 transition cursor-pointer shadow-sm whitespace-nowrap shrink-0';
      btn.innerHTML = `<i data-lucide="lock" class="w-3.5 h-3.5 shrink-0"></i><span class="hidden lg:inline">Beta Expirado</span><span class="lg:hidden">Ativar</span>`;
    } else {
      btn.className = 'inline-flex items-center gap-1.5 px-2.5 sm:px-3 py-1.5 rounded-full text-xs font-extrabold bg-emerald-600 text-white hover:bg-emerald-700 transition cursor-pointer shadow-sm whitespace-nowrap shrink-0';
      btn.innerHTML = `<i data-lucide="credit-card" class="w-3.5 h-3.5 shrink-0"></i><span class="hidden lg:inline">Assinar R$ 39,90</span><span class="lg:hidden">Plano</span>`;
    }
  }

  // 1b. Settings -> Assinatura Stripe Card (always accessible on mobile!)
  if (sPill && sDesc && sBtn) {
    if (access?.state === 'paid') {
      sPill.className = 'text-[11px] font-extrabold px-2.5 py-0.5 rounded-full bg-emerald-100 text-emerald-800';
      sPill.textContent = '✅ Pro Ativo';
      sDesc.textContent = 'Sua assinatura de R$ 39,90/mês está ativa. Abra o portal seguro da Stripe para ver recibos, trocar cartão ou cancelar quando quiser.';
      sBtn.innerHTML = `<i data-lucide="external-link" class="w-4 h-4"></i><span>Gerenciar Assinatura na Stripe</span>`;
    } else if (access?.state === 'beta_active') {
      const days = Number(access.daysRemaining || 0);
      const urgent = days <= 2;
      sPill.className = urgent
        ? 'text-[11px] font-extrabold px-2.5 py-0.5 rounded-full bg-amber-100 text-amber-900'
        : 'text-[11px] font-extrabold px-2.5 py-0.5 rounded-full bg-emerald-100 text-emerald-800';
      sPill.textContent = days <= 1 ? `Beta: ${Number(access.hoursRemaining || 1)}h restantes` : `Beta: ${days}d grátis`;
      sDesc.textContent = 'Você está no período de teste grátis de 7 dias com tudo liberado. Ative o plano de R$ 39,90/mês quando quiser para não pausar seu robô.';
      sBtn.innerHTML = `<i data-lucide="credit-card" class="w-4 h-4"></i><span>Ativar Plano — R$ 39,90/mês</span>`;
    } else if (isBlocked) {
      sPill.className = 'text-[11px] font-extrabold px-2.5 py-0.5 rounded-full bg-rose-100 text-rose-800';
      sPill.textContent = '⛔ Expirado';
      sDesc.textContent = access?.reason || 'Seu período Beta expirou. Ative o plano de R$ 39,90/mês para reativar seu painel e robô.';
      sBtn.innerHTML = `<i data-lucide="lock-open" class="w-4 h-4"></i><span>Desbloquear — R$ 39,90/mês</span>`;
    } else {
      sPill.className = 'text-[11px] font-extrabold px-2.5 py-0.5 rounded-full bg-slate-100 text-slate-700';
      sPill.textContent = 'Plano Completo';
      sDesc.textContent = 'Plano completo por R$ 39,90/mês, sem fidelidade. Gerencie pagamento ou cancelamento direto pela Stripe.';
      sBtn.innerHTML = `<i data-lucide="credit-card" class="w-4 h-4"></i><span>Assinar / Gerenciar Plano</span>`;
    }
  }

  // 2. Beta Countdown Banner (shown during the 7-day trial)
  if (banner) {
    if (access?.state === 'beta_active') {
      const days = Number(access.daysRemaining || 0);
      const hours = Number(access.hoursRemaining || 0);
      const urgent = days <= 2;
      const endDateStr = access.trialEndsAt
        ? new Date(access.trialEndsAt).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' })
        : '';
      banner.className = urgent
        ? 'rounded-2xl bg-gradient-to-r from-amber-50 via-orange-50 to-amber-50 border-2 border-amber-300 px-4 py-3 shadow-sm flex flex-col sm:flex-row sm:items-center justify-between gap-3 shrink-0'
        : 'rounded-2xl bg-gradient-to-r from-emerald-50 via-teal-50 to-emerald-50 border-2 border-emerald-200 px-4 py-3 shadow-sm flex flex-col sm:flex-row sm:items-center justify-between gap-3 shrink-0';
      const iconWrap = document.getElementById('global-beta-icon-wrap');
      if (iconWrap) {
        iconWrap.className = urgent
          ? 'w-10 h-10 rounded-xl bg-amber-500 text-white flex items-center justify-center shrink-0 shadow-sm'
          : 'w-10 h-10 rounded-xl bg-emerald-600 text-white flex items-center justify-center shrink-0 shadow-sm';
        iconWrap.innerHTML = `<i data-lucide="${urgent ? 'clock' : 'gift'}" class="w-5 h-5"></i>`;
      }
      const titleEl = document.getElementById('global-beta-title');
      if (titleEl) {
        titleEl.className = urgent ? 'text-xs sm:text-sm font-extrabold text-amber-950' : 'text-xs sm:text-sm font-extrabold text-emerald-950';
        titleEl.textContent = days <= 1
          ? `⏳ Seu Beta Test grátis termina em ${hours} hora(s)!`
          : `🎁 Beta Test Grátis: restam ${days} dia(s) para testar tudo liberado`;
      }
      const subEl = document.getElementById('global-beta-subtitle');
      if (subEl) {
        subEl.className = urgent ? 'text-[11px] sm:text-xs text-amber-800' : 'text-[11px] sm:text-xs text-emerald-800';
        subEl.textContent = `Expira em ${endDateStr}. Depois o painel e o robô são bloqueados até ativar o plano de R$ 39,90/mês.`;
      }
    } else {
      banner.classList.add('hidden');
    }
  }

  // 3. Hard Full-Screen Paywall Overlay (when 7-day beta has expired!)
  if (overlay) {
    if (isBlocked) {
      clearInterval(qrPollTimer);
      clearInterval(inboxPollTimer);
      clearInterval(ordersPollTimer);
      document.getElementById('paywall-reason-text').textContent = access.reason || 'Seu período Beta grátis de 7 dias terminou.';
      document.getElementById('paywall-stat-products').textContent = (currentWorkspace?.products || []).length.toLocaleString('pt-BR');
      document.getElementById('paywall-stat-clients').textContent = (currentWorkspace?.clients || []).length.toLocaleString('pt-BR');
      document.getElementById('paywall-stat-orders').textContent = (currentWorkspace?.orders || []).filter(o => o.status !== 'cancelado').length.toLocaleString('pt-BR');
      document.getElementById('paywall-user-email').textContent = currentUser?.email || '';
      document.getElementById('paywall-stripe-warning')?.classList.toggle('hidden', Boolean(access.stripeConfigured));
      overlay.classList.remove('hidden');
      document.body.style.overflow = 'hidden';
    } else {
      overlay.classList.add('hidden');
      if (!activeKpiModalType) document.body.style.overflow = '';
    }
  }

  refreshIcons();
}

function renderBillingButton() {
  renderBetaAccessUI();
}

window.recheckBetaAccess = async function () {
  const btn = document.getElementById('paywall-recheck-btn');
  try {
    if (btn) btn.disabled = true;
    const data = await apiFetch('/api/auth/me');
    currentUser = data.user;
    currentWorkspace = data.workspace;
    currentAccess = data.access || null;
    renderAll(data.whatsappLive, data.n8n);
    if (!currentAccess?.blocked) {
      showToast('🎉 Conta liberada com sucesso! Bem-vindo(a) de volta!', 'success', 5000);
      switchTab('home');
    } else {
      showToast('Pagamento ainda não confirmado. Conclua o checkout para liberar seu acesso.', 'warning', 4500);
    }
  } catch (err) {
    showToast(err.message, 'error');
  } finally {
    if (btn) btn.disabled = false;
  }
};

let billingActionInFlight = false;
async function handleBillingButtonClick() {
  if (billingActionInFlight) return;
  billingActionInFlight = true;
  const billingBtns = [
    document.getElementById('header-billing-btn'),
    document.getElementById('paywall-checkout-btn'),
    document.getElementById('btn-banner-subscribe'),
    document.getElementById('settings-billing-btn')
  ].filter(Boolean);
  const sub = currentWorkspace?.subscription || {};
  const isActive = (sub.status === 'active' || sub.status === 'trialing') && sub.stripeCustomerId;
  try {
    billingBtns.forEach(b => { b.disabled = true; });
    if (isActive) {
      const res = await apiFetch('/api/billing/portal', { method: 'POST', body: '{}' });
      if (res.portalUrl) {
        window.location.href = res.portalUrl;
        return;
      }
    } else {
      const res = await apiFetch('/api/billing/create-checkout-session', {
        method: 'POST',
        body: JSON.stringify({ email: currentUser?.email || '' })
      });
      if (res.checkoutUrl) {
        window.location.href = res.checkoutUrl;
        return;
      }
    }
  } catch (err) {
    showToast(err.message, 'error', 5500);
  } finally {
    billingActionInFlight = false;
    billingBtns.forEach(b => { b.disabled = false; });
  }
}

async function checkStripeReturnQuery() {
  const params = new URLSearchParams(window.location.search);
  const billingStatus = params.get('billing');
  const sessionId = params.get('session_id');
  if (billingStatus === 'success' && sessionId) {
    try {
      const res = await apiFetch('/api/billing/verify-session', {
        method: 'POST',
        body: JSON.stringify({ sessionId })
      });
      if (res.workspace) {
        currentWorkspace = res.workspace;
        if (res.access) currentAccess = res.access;
        syncHeaderAndStats();
        renderBillingButton();
      }
      if (res.paid) {
        showToast('🎉 Assinatura Eternity Arcana IA (R$ 39,90/mês) ativada com sucesso!', 'success', 6000);
      } else {
        showToast('⏳ Pagamento ainda está em processamento na Stripe. Aguarde alguns instantes e clique em "Já paguei" se necessário.', 'warning', 6000);
      }
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      window.history.replaceState({}, document.title, window.location.pathname + window.location.hash);
    }
  } else if (billingStatus === 'cancel') {
    showToast('Checkout cancelado. Seus dados continuam salvos.', 'info', 4000);
    window.history.replaceState({}, document.title, window.location.pathname + window.location.hash);
  }
}

/* =========================================================================
   3.8. IGNORAR TELEFONES (NÚMEROS QUE NÃO SÃO DE CLIENTES — O BOT NUNCA RESPONDE)
   ========================================================================= */
function isPhoneInIgnoredList(rawPhone = '') {
  return (currentWorkspace?.ignoredPhones || []).some(item => phonesMatchBR(item?.phone, rawPhone));
}

function renderIgnoredPhonesUI() {
  const list = currentWorkspace?.ignoredPhones || [];
  const headerBadge = document.getElementById('header-ignored-count');
  const waCount = document.getElementById('wa-ignored-count');
  const settingsCount = document.getElementById('settings-ignored-count');
  const modalCount = document.getElementById('ign-list-count');

  if (headerBadge) {
    headerBadge.textContent = list.length;
    headerBadge.classList.toggle('hidden', list.length === 0);
  }
  if (waCount) waCount.textContent = list.length;
  if (settingsCount) settingsCount.textContent = list.length;
  if (modalCount) modalCount.textContent = list.length;

  const box = document.getElementById('ignored-phones-list');
  if (box) {
    if (!list.length) {
      box.innerHTML = `
        <div class="p-4 rounded-xl bg-slate-50 border border-dashed border-slate-200 text-center text-xs text-slate-500">
          Nenhum telefone na lista de ignorados ainda. Adicione números pessoais acima ou escolha um contato do WhatsApp!
        </div>
      `;
    } else {
      box.innerHTML = list.map(item => {
        const cleanDigits = String(item.phone || '').replace(/\D/g, '');
        const dispPhone = formatBrPhoneMask(cleanDigits) || (cleanDigits ? `+${cleanDigits}` : String(item.phone || ''));
        return `
        <div class="p-3 rounded-xl bg-white border border-rose-200 flex items-center justify-between gap-2 shadow-sm">
          <div class="min-w-0">
            <div class="flex items-center gap-2">
              <span class="text-xs font-extrabold text-slate-900 truncate">${escapeHtml(item.name || 'Contato Ignorado')}</span>
              <span class="text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-rose-100 text-rose-700 shrink-0">🚫 Bot Ignora</span>
            </div>
            <span class="text-[11px] font-bold text-slate-500 block mt-0.5">📱 ${escapeHtml(dispPhone)}</span>
          </div>
          <button type="button" onclick="removeIgnoredPhone('${escJsAttr(item.id)}')" class="px-2.5 py-1.5 rounded-lg bg-slate-100 hover:bg-emerald-100 text-slate-600 hover:text-emerald-800 text-[11px] font-bold shrink-0 cursor-pointer transition">
            Remover
          </button>
        </div>
      `;
      }).join('');
    }
  }

  renderIgnoredContactsPicker();
}

function renderIgnoredContactsPicker() {
  const box = document.getElementById('ign-contacts-picker');
  if (!box) return;
  const q = normalizeSearch(document.getElementById('ign-contact-search')?.value || '');
  const filtered = q
    ? inboxContacts.filter(c => matchesSearchTokens([c.name, c.phone], q, [c.phone]))
    : inboxContacts;

  if (!filtered.length) {
    box.innerHTML = `<p class="p-3 text-[11px] text-slate-500 text-center">${q ? 'Nenhum contato encontrado.' : 'Conecte o WhatsApp para escolher contatos da sua agenda.'}</p>`;
    return;
  }

  box.innerHTML = filtered.slice(0, 40).map(c => {
    const safePhone = escapeHtml(c.phone || '');
    const jsPhone = escJsAttr(c.phone || '');
    const jsName = escJsAttr(c.name || `+${c.phone}`);
    const alreadyIgnored = isPhoneInIgnoredList(c.phone);
    return `
      <div class="px-3 py-2 flex items-center justify-between gap-2 text-xs hover:bg-emerald-50/70 transition">
        <div class="min-w-0">
          <strong class="text-slate-800 block truncate">${escapeHtml(c.name || `+${c.phone}`)}</strong>
          <span class="text-[11px] text-slate-500">+${safePhone}</span>
        </div>
        ${alreadyIgnored
          ? `<span class="text-[10px] font-extrabold px-2 py-1 rounded-lg bg-rose-100 text-rose-700 shrink-0">✓ Ignorado</span>`
          : `<button type="button" onclick="addIgnoredPhoneQuick('${jsPhone}', '${jsName}')" class="px-2.5 py-1 rounded-lg bg-rose-50 hover:bg-rose-600 text-rose-700 hover:text-white border border-rose-200 text-[11px] font-extrabold shrink-0 cursor-pointer transition">🚫 Ignorar</button>`
        }
      </div>
    `;
  }).join('');
}

window.openIgnoredPhonesModal = function () {
  renderIgnoredPhonesUI();
  document.getElementById('ignored-phones-modal')?.classList.remove('hidden');
  refreshIcons();
};

window.closeIgnoredPhonesModal = function () {
  document.getElementById('ignored-phones-modal')?.classList.add('hidden');
};

window.addIgnoredPhoneQuick = async function (phone, name = '') {
  try {
    const res = await apiFetch('/api/workspace/ignored-phones', {
      method: 'POST',
      body: JSON.stringify({ phone, name })
    });
    if (res.workspace) currentWorkspace = res.workspace;
    renderIgnoredPhonesUI();
    renderActivityFeed();
    showToast(
      res.alreadyExists
        ? `🚫 "${name || phone}" já está na lista de Ignorar Telefones!`
        : `🚫 "${name || phone}" adicionado! O bot nunca vai conversar com esse número.`
    );
  } catch (err) {
    showToast(err.message);
  }
};

window.removeIgnoredPhone = async function (id) {
  try {
    const res = await apiFetch(`/api/workspace/ignored-phones/${id}`, { method: 'DELETE' });
    if (res.workspace) currentWorkspace = res.workspace;
    renderIgnoredPhonesUI();
    renderActivityFeed();
    showToast('✅ Telefone removido da lista de ignorados!');
  } catch (err) {
    showToast(err.message);
  }
};

function setupIgnoredPhonesHandlers() {
  document.getElementById('ign-contact-search')?.addEventListener('input', renderIgnoredContactsPicker);
  document.getElementById('ignored-phone-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const phoneEl = document.getElementById('ign-phone-input');
    const nameEl = document.getElementById('ign-name-input');
    const btn = document.getElementById('btn-add-ignored-phone');
    const phone = phoneEl?.value.trim() || '';
    const name = nameEl?.value.trim() || '';
    if (!phone) return;
    try {
      if (btn) btn.disabled = true;
      await window.addIgnoredPhoneQuick(phone, name);
      if (phoneEl) phoneEl.value = '';
      if (nameEl) nameEl.value = '';
    } finally {
      if (btn) btn.disabled = false;
    }
  });
}

/* =========================================================================
   3.9. MÁSCARAS AUTOMÁTICAS BR (TELEFONE DDD, PREÇO R$, CPF/CNPJ)
   ========================================================================= */
function formatBrPhoneMask(raw = '') {
  let d = String(raw || '').replace(/\D/g, '');
  if (d.length >= 12 && d.length <= 13 && d.startsWith('55')) {
    d = d.slice(2);
  }
  d = d.slice(0, 11);
  if (!d) return '';
  if (d.length <= 2) return `(${d}`;
  if (d.length <= 6) return `(${d.slice(0, 2)}) ${d.slice(2)}`;
  if (d.length <= 10) return `(${d.slice(0, 2)}) ${d.slice(2, 6)}-${d.slice(6)}`;
  return `(${d.slice(0, 2)}) ${d.slice(2, 7)}-${d.slice(7, 11)}`;
}

function formatBrCpfCnpjMask(raw = '') {
  const d = String(raw || '').replace(/\D/g, '').slice(0, 14);
  if (!d) return '';
  if (d.length <= 11) {
    if (d.length <= 3) return d;
    if (d.length <= 6) return `${d.slice(0, 3)}.${d.slice(3)}`;
    if (d.length <= 9) return `${d.slice(0, 3)}.${d.slice(3, 6)}.${d.slice(6)}`;
    return `${d.slice(0, 3)}.${d.slice(3, 6)}.${d.slice(6, 9)}-${d.slice(9, 11)}`;
  }
  if (d.length <= 12) return `${d.slice(0, 2)}.${d.slice(2, 5)}.${d.slice(5, 8)}/${d.slice(8)}`;
  return `${d.slice(0, 2)}.${d.slice(2, 5)}.${d.slice(5, 8)}/${d.slice(8, 12)}-${d.slice(12, 14)}`;
}

function sanitizeBrPriceWhileTyping(raw = '') {
  let s = String(raw || '').replace(/[^\d.,]/g, '');
  if (!s) return '';
  if (s.includes(',')) {
    const firstComma = s.indexOf(',');
    const rawInt = s.slice(0, firstComma).replace(/,/g, '').replace(/\.{2,}/g, '.').replace(/^\.+/, '');
    const intDigits = rawInt.replace(/\D/g, '').slice(0, 8);
    // Keep dots if the integer part has <= 8 digits; otherwise trim cleanly
    const intPart = rawInt.replace(/\D/g, '').length > 8 ? intDigits : rawInt;
    const decPart = s.slice(firstComma + 1).replace(/[^\d]/g, '').slice(0, 2);
    return `${intPart},${decPart}`;
  }
  if (s.includes('.')) {
    const clean = s.replace(/\.{2,}/g, '.').replace(/^\.+/, '');
    // Preserve BR thousands format while typing (e.g. "1.250" or "12.345.678")
    if (/^\d{1,3}(?:\.\d{3})+$/.test(clean) || (clean.match(/\./g) || []).length > 1) {
      return clean.slice(0, 11);
    }
    // Single dot followed by 0-2 digits (e.g. "19.90", "12.5", "12.") -> decimal comma
    const dotIdx = clean.indexOf('.');
    const intPart = clean.slice(0, dotIdx).slice(0, 8);
    const decPart = clean.slice(dotIdx + 1).slice(0, 2);
    return `${intPart},${decPart}`;
  }
  return s.slice(0, 8);
}

function formatBrPriceOnBlur(raw = '') {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return '';
  const num = parseBrMoney(trimmed);
  if (!Number.isFinite(num) || num <= 0) return '';
  return num.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

const PHONE_INPUT_IDS = new Set([
  'sup-phone',
  'wa-new-chat-phone',
  'ign-phone-input',
  'send-product-phone',
  'wa-test-phone',
  'appt-phone',
  'kpi-appt-phone',
  'rec-phone',
  'order-phone',
  'biz-owner-whatsapp'
]);
const PRICE_INPUT_IDS = new Set(['prod-price', 'prod-pix-price', 'debt-settle-amount', 'debt-add-amount']);

function setupInputMasks() {
  document.addEventListener('input', (e) => {
    const el = e.target;
    if (!el || el.tagName !== 'INPUT') return;

    if (el.classList.contains('cl-phone-input') || el.classList.contains('biz-extra-phone-number') || PHONE_INPUT_IDS.has(el.id)) {
      const formatted = formatBrPhoneMask(el.value);
      if (el.value !== formatted) el.value = formatted;
      return;
    }

    if (el.id === 'sup-cnpj') {
      const formatted = formatBrCpfCnpjMask(el.value);
      if (el.value !== formatted) el.value = formatted;
      return;
    }

    if (el.classList.contains('cl-item-price') || el.classList.contains('ord-item-price') || PRICE_INPUT_IDS.has(el.id)) {
      const sanitized = sanitizeBrPriceWhileTyping(el.value);
      if (el.value !== sanitized) el.value = sanitized;
      if (el.classList.contains('cl-item-price')) updateClientTotalPreview();
      if (el.classList.contains('ord-item-price')) updateOrderModalTotal();
    }
  });

  document.addEventListener('blur', (e) => {
    const el = e.target;
    if (!el || el.tagName !== 'INPUT') return;

    if (el.classList.contains('cl-item-price') || el.classList.contains('ord-item-price') || PRICE_INPUT_IDS.has(el.id)) {
      const formatted = formatBrPriceOnBlur(el.value);
      if (formatted && el.value !== formatted) {
        el.value = formatted;
        if (el.classList.contains('cl-item-price')) updateClientTotalPreview();
        if (el.classList.contains('ord-item-price')) updateOrderModalTotal();
      }
    }
  }, true);
}

/* =========================================================================
   3.10. CENTRAL DE PEDIDOS (SEPARADO DE LEADS — TEMPO REAL + COMANDAS)
   ========================================================================= */
const ORDER_STATUS_META = {
  novo: {
    label: 'Novo Pedido',
    badgeClass: 'bg-amber-100 text-amber-900 border border-amber-300',
    headerClass: 'bg-amber-50/90 border-b border-amber-200',
    nextStatus: 'preparando',
    nextLabel: '🍳 Iniciar Preparo →'
  },
  preparando: {
    label: 'Em Preparo',
    badgeClass: 'bg-sky-100 text-sky-900 border border-sky-300',
    headerClass: 'bg-sky-50/80 border-b border-sky-200',
    nextStatus: 'saiu_entrega',
    nextLabel: '🛵 Saiu p/ Entrega →'
  },
  saiu_entrega: {
    label: 'Saiu p/ Entrega',
    badgeClass: 'bg-indigo-100 text-indigo-900 border border-indigo-300',
    headerClass: 'bg-indigo-50/80 border-b border-indigo-200',
    nextStatus: 'concluido',
    nextLabel: '✅ Marcar Concluído'
  },
  concluido: {
    label: 'Concluído',
    badgeClass: 'bg-emerald-100 text-emerald-900 border border-emerald-300',
    headerClass: 'bg-emerald-50/80 border-b border-emerald-200',
    nextStatus: null,
    nextLabel: ''
  },
  cancelado: {
    label: 'Cancelado',
    badgeClass: 'bg-rose-100 text-rose-800 border border-rose-300',
    headerClass: 'bg-rose-50/70 border-b border-rose-200',
    nextStatus: 'novo',
    nextLabel: '↩️ Reabrir Pedido'
  }
};

function orderHasPendingPrice(o) {
  if (!o) return false;
  if (o.pricePending === true) return true;
  return (o.items || []).some(it => it?.pricePending === true || parseBrMoney(it?.unitPrice) <= 0);
}

function toggleOrderConvenioField() {
  const payVal = document.getElementById('order-payment')?.value || '';
  const wrap = document.getElementById('order-convenio-wrap');
  if (wrap) wrap.classList.toggle('hidden', !isConvenioPay(payVal));
}

function syncClientsDatalist() {
  const dl = document.getElementById('clients-datalist');
  if (!dl) return;
  const names = new Set();
  for (const cl of (currentWorkspace?.clients || [])) {
    for (const n of (cl.names || [])) {
      const clean = String(n || '').trim();
      if (clean) names.add(clean);
    }
  }
  dl.innerHTML = Array.from(names).slice(0, 300).map(n => `<option value="${escapeHtml(n)}"></option>`).join('');
}

function startOrdersPolling() {
  clearInterval(ordersPollTimer);
  ordersPollTimer = setInterval(() => {
    if (currentTab === 'orders' && authToken && !document.hidden) {
      refreshOrdersLive(true);
    }
  }, 5000);
}

async function refreshOrdersLive(silent = false) {
  if (silent && document.hidden) return;
  try {
    const [ordersRes, pendingRes] = await Promise.all([
      apiFetch('/api/orders'),
      apiFetch('/api/whatsapp/inbox?filter=pending').catch(() => null)
    ]);
    if (currentWorkspace) {
      currentWorkspace.orders = ordersRes.orders || [];
      if (pendingRes && Array.isArray(pendingRes.conversations)) {
        const pendingById = new Map(pendingRes.conversations.map(c => [c.id, c]));
        const existingConvs = Array.isArray(currentWorkspace.conversations) ? [...currentWorkspace.conversations] : [];
        const updatedConvs = existingConvs.map(c => {
          const fresh = pendingById.get(c.id);
          if (fresh) {
            pendingById.delete(c.id);
            return fresh;
          }
          if (c.crm?.pendingStockCheck?.status === 'awaiting_owner') {
            return { ...c, crm: { ...c.crm, pendingStockCheck: { ...c.crm.pendingStockCheck, status: 'resolved' } } };
          }
          return c;
        });
        for (const extra of pendingById.values()) updatedConvs.push(extra);
        currentWorkspace.conversations = updatedConvs;
        syncInboxFromWorkspace();
      }
      renderOrders({ skipIfUnchanged: silent });
    }
    if (!silent) showToast(`🔄 ${(ordersRes.orders || []).length} pedido(s) atualizados!`, 'info');
  } catch (err) {
    if (!silent) showToast(err?.message || 'Erro ao atualizar pedidos.', 'error');
  }
}

function renderOrders(opts = {}) {
  const pendingBanner = document.getElementById('pending-stock-checks-banner');
  if (pendingBanner) {
    const pendingList = (currentWorkspace?.conversations || [])
      .filter(c => c.crm?.pendingStockCheck?.status === 'awaiting_owner')
      .sort((a, b) => new Date(b.crm.pendingStockCheck.askedAt || 0) - new Date(a.crm.pendingStockCheck.askedAt || 0));
    const bannerSig = pendingList.map(c => `${c.id}:${c.crm?.pendingStockCheck?.itemName || ''}:${c.crm?.pendingStockCheck?.qty || 1}:${c.crm?.pendingStockCheck?.notes || ''}`).join('|');
    if (bannerSig !== lastRenderedOrdersBannerSig) {
      lastRenderedOrdersBannerSig = bannerSig;
      if (pendingList.length > 0) {
        pendingBanner.classList.remove('hidden');
        pendingBanner.innerHTML = `
          <div class="flex items-center justify-between gap-2 flex-wrap">
            <p class="text-xs sm:text-sm font-extrabold text-amber-950">⏳ ${pendingList.length} verificação(ões) de estoque aguardando resposta do dono</p>
            <span class="text-[11px] font-bold text-amber-800">Itens fora do catálogo</span>
          </div>
          <div class="grid grid-cols-1 md:grid-cols-2 gap-2">
            ${pendingList.map(c => {
              const sc = c.crm.pendingStockCheck;
              return `
                <div class="flex items-center justify-between gap-2 p-2.5 rounded-xl bg-white border border-amber-200">
                  <div class="min-w-0">
                    <p class="text-xs font-extrabold text-slate-900 truncate">${escapeHtml(c.customerName || c.customerPhone || 'Cliente')} — ${escapeHtml(sc.itemName)}</p>
                    <p class="text-[11px] text-amber-800 break-words">Qtd: ${Number(sc.qty || 1)}${sc.notes ? ` • ${escapeHtml(sc.notes)}` : ''}</p>
                  </div>
                  <button type="button" onclick="openPendingStockCheckChat('${escJsAttr(c.id)}')" class="px-2.5 py-1.5 rounded-lg bg-amber-500 hover:bg-amber-600 text-white text-[11px] font-extrabold shrink-0 cursor-pointer transition">Abrir Chat →</button>
                </div>
              `;
            }).join('')}
          </div>
        `;
      } else {
        pendingBanner.classList.add('hidden');
        pendingBanner.innerHTML = '';
      }
    }
  }

  const allOrders = [...(currentWorkspace?.orders || [])].sort(
    (a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0)
  );

  const countBy = {
    all: allOrders.length,
    novo: allOrders.filter(o => o.status === 'novo').length,
    preparando: allOrders.filter(o => o.status === 'preparando').length,
    saiu_entrega: allOrders.filter(o => o.status === 'saiu_entrega').length,
    concluido: allOrders.filter(o => o.status === 'concluido').length,
    convenio: allOrders.filter(o => o.status !== 'cancelado' && isConvenioPay(o.paymentMethod)).length,
    price_pending: allOrders.filter(o => o.status !== 'cancelado' && orderHasPendingPrice(o)).length,
    cancelado: allOrders.filter(o => o.status === 'cancelado').length
  };

  const openOrdersCount = countBy.novo + countBy.preparando + countBy.saiu_entrega;
  const navBadge = document.getElementById('nav-orders-badge');
  if (navBadge) {
    navBadge.textContent = openOrdersCount;
    navBadge.classList.toggle('hidden', openOrdersCount === 0);
  }

  const kpiNew = document.getElementById('orders-kpi-new');
  const kpiActive = document.getElementById('orders-kpi-active');
  const kpiDone = document.getElementById('orders-kpi-done');
  const kpiConv = document.getElementById('orders-kpi-convenio');
  const kpiRev = document.getElementById('orders-kpi-revenue');
  const totalRevenue = allOrders
    .filter(o => o.status !== 'cancelado')
    .reduce((sum, o) => sum + Number(o.total || 0), 0);
  const totalConvenio = allOrders
    .filter(o => o.status !== 'cancelado' && isConvenioPay(o.paymentMethod))
    .reduce((sum, o) => sum + Number(o.total || 0), 0);

  if (kpiNew) kpiNew.textContent = countBy.novo;
  if (kpiActive) kpiActive.textContent = countBy.preparando + countBy.saiu_entrega;
  if (kpiDone) kpiDone.textContent = countBy.concluido;
  if (kpiConv) kpiConv.textContent = formatBrMoney(totalConvenio);
  if (kpiRev) kpiRev.textContent = formatBrMoney(totalRevenue);

  Object.entries(countBy).forEach(([k, v]) => {
    const el = document.getElementById(`ord-cnt-${k}`);
    if (el) el.textContent = v;
  });

  document.querySelectorAll('.ord-filter-btn').forEach(btn => {
    const st = btn.getAttribute('data-status');
    const active = st === ordersFilterStatus;
    if (active) {
      btn.className = st === 'price_pending'
        ? 'ord-filter-btn px-3 py-1.5 rounded-xl text-xs font-extrabold bg-amber-600 text-white shadow-sm whitespace-nowrap shrink-0 cursor-pointer transition'
        : 'ord-filter-btn px-3 py-1.5 rounded-xl text-xs font-extrabold bg-emerald-600 text-white shadow-sm whitespace-nowrap shrink-0 cursor-pointer transition';
    } else if (st === 'price_pending') {
      btn.className = 'ord-filter-btn px-3 py-1.5 rounded-xl text-xs font-bold bg-amber-50 text-orange-800 hover:bg-orange-100 whitespace-nowrap shrink-0 cursor-pointer transition';
    } else {
      btn.className = 'ord-filter-btn px-3 py-1.5 rounded-xl text-xs font-bold bg-slate-100 text-slate-700 hover:bg-emerald-50 hover:text-emerald-800 whitespace-nowrap shrink-0 cursor-pointer transition';
    }
  });

  const grid = document.getElementById('orders-grid');
  const pagBar = document.getElementById('orders-pagination-bar');
  const pagInfo = document.getElementById('orders-pagination-info');
  if (!grid) return;

  const q = normalizeSearch(document.getElementById('orders-search-input')?.value || '');
  const filtered = allOrders.filter(o => {
    if (ordersFilterStatus === 'convenio') {
      if (o.status === 'cancelado' || !isConvenioPay(o.paymentMethod)) return false;
    } else if (ordersFilterStatus === 'price_pending') {
      if (o.status === 'cancelado' || !orderHasPendingPrice(o)) return false;
    } else if (ordersFilterStatus !== 'all' && o.status !== ordersFilterStatus) {
      return false;
    }
    if (!q) return true;
    const numStr = `#${String(o.orderNumber || 1).padStart(3, '0')}`;
    const convSearchName = isConvenioPay(o.paymentMethod) ? getOrderConvenioLabel(o) : '';
    return matchesSearchTokens([
      numStr,
      o.customerName,
      o.customerPhone,
      o.deliveryAddress,
      convSearchName,
      ...(o.items || []).map(it => it?.product)
    ], q, [o.customerPhone]);
  });

  const visibleSlice = filtered.slice(0, ordersVisibleLimit);
  const gridSig = `${ordersFilterStatus}|${q}|${ordersVisibleLimit}|${filtered.length}|` + visibleSlice.map(o => `${o.id}:${o.status}:${o.updatedAt || o.createdAt}:${o.total}:${o.paymentMethod}:${o.convenioClientName || ''}:${orderHasPendingPrice(o) ? 1 : 0}:${simpleTextHash(JSON.stringify(o.items || []))}`).join('|');
  if (opts.skipIfUnchanged && gridSig === lastRenderedOrdersSig) {
    return;
  }
  lastRenderedOrdersSig = gridSig;

  if (pagBar && pagInfo) {
    if (filtered.length > visibleSlice.length) {
      pagBar.classList.remove('hidden');
      pagInfo.textContent = `Mostrando ${visibleSlice.length.toLocaleString('pt-BR')} de ${filtered.length.toLocaleString('pt-BR')} pedido(s)`;
      document.getElementById('btn-orders-load-more')?.classList.remove('hidden');
    } else if (filtered.length > ORDERS_PAGE_SIZE) {
      pagBar.classList.remove('hidden');
      pagInfo.textContent = `Todos os ${filtered.length.toLocaleString('pt-BR')} pedido(s) exibidos`;
      document.getElementById('btn-orders-load-more')?.classList.add('hidden');
    } else {
      pagBar.classList.add('hidden');
    }
  }

  if (!filtered.length) {
    grid.innerHTML = `
      <div class="lg:col-span-2 zv-card p-10 text-center space-y-3">
        <div class="w-14 h-14 rounded-2xl bg-emerald-50 border border-emerald-200 text-emerald-600 flex items-center justify-center mx-auto">
          <i data-lucide="shopping-bag" class="w-7 h-7"></i>
        </div>
        <h3 class="text-base font-extrabold text-slate-900">${q || ordersFilterStatus !== 'all' ? 'Nenhum pedido nesse filtro.' : 'Nenhum pedido recebido ainda!'}</h3>
        <p class="text-xs text-slate-500 max-w-md mx-auto">
          Assim que um cliente pedir um produto no WhatsApp (ou no Simulador dizendo <em>"Quero 1 gás prata no Pix"</em>), o pedido aparece aqui automaticamente separado dos Leads!
        </p>
        <div class="flex flex-wrap items-center justify-center gap-2 pt-1">
          <button type="button" onclick="openOrderModal()" class="zv-btn-primary px-4 py-2 text-xs">+ Lançar Pedido Manual</button>
          <button type="button" onclick="switchTab('ai')" class="zv-btn-soft px-4 py-2 text-xs">🧪 Testar Pedido no Simulador</button>
        </div>
      </div>
    `;
    refreshIcons();
    return;
  }

  const stepsOrder = [
    { key: 'novo', icon: '🔔', label: 'Novo' },
    { key: 'preparando', icon: '🍳', label: 'Preparo' },
    { key: 'saiu_entrega', icon: '🛵', label: 'Entrega' },
    { key: 'concluido', icon: '✅', label: 'Entregue' }
  ];
  const stepIndexMap = { novo: 0, preparando: 1, saiu_entrega: 2, concluido: 3, cancelado: -1 };

  grid.innerHTML = visibleSlice.map(o => {
    const meta = ORDER_STATUS_META[o.status] || ORDER_STATUS_META.novo;
    const numStr = `#${String(o.orderNumber || 1).padStart(3, '0')}`;
    const timeStr = o.createdAt
      ? new Date(o.createdAt).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })
      : '';
    const sourceBadge = o.source === 'manual'
      ? '<span class="text-[10px] font-bold px-2 py-0.5 rounded-full bg-slate-100 text-slate-600">👤 Manual</span>'
      : (o.source === 'simulador'
        ? '<span class="text-[10px] font-bold px-2 py-0.5 rounded-full bg-purple-100 text-purple-700">🧪 Simulador</span>'
        : '<span class="text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-800">🤖 WhatsApp IA</span>');

    const curIdx = stepIndexMap[o.status] ?? 0;
    const isConvOrder = isConvenioPay(o.paymentMethod);
    const convLabel = isConvOrder ? getOrderConvenioLabel(o) : '';
    const convClient = isConvOrder ? findOrderConvenioClient(o, convLabel) : null;
    const convInactive = convClient ? !isClientConvenioActive(convClient) : false;
    const hasPricePending = orderHasPendingPrice(o);

    return `
      <div class="zv-card overflow-hidden flex flex-col justify-between transition hover:shadow-md ${hasPricePending && o.status !== 'cancelado' ? 'border-amber-300' : ''} ${o.status === 'cancelado' ? 'opacity-75' : ''}">
        <div>
          <div class="px-4 py-3 ${meta.headerClass} flex items-center justify-between gap-2">
            <div class="flex items-center gap-2 flex-wrap">
              <span class="text-base font-extrabold text-slate-900 tracking-tight">${numStr}</span>
              <span class="text-[10px] font-extrabold px-2.5 py-0.5 rounded-full ${meta.badgeClass}">${meta.label}</span>
              ${hasPricePending && o.status !== 'cancelado' ? '<span class="text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-amber-200 text-amber-950">⚠️ Pendente preço</span>' : ''}
              ${sourceBadge}
            </div>
            <div class="flex items-center gap-1 shrink-0">
              <span class="text-[11px] font-bold text-slate-500 mr-1">${timeStr}</span>
              <button type="button" onclick="editOrder('${escJsAttr(o.id)}')" title="Editar pedido" class="p-1.5 rounded-lg bg-white/80 hover:bg-white text-slate-600 hover:text-emerald-700 cursor-pointer"><i data-lucide="pencil" class="w-3.5 h-3.5"></i></button>
              <button type="button" onclick="deleteOrder('${escJsAttr(o.id)}')" title="Apagar pedido" class="p-1.5 rounded-lg bg-white/80 hover:bg-rose-50 text-slate-500 hover:text-rose-600 cursor-pointer"><i data-lucide="trash-2" class="w-3.5 h-3.5"></i></button>
            </div>
          </div>

          <div class="p-4 space-y-3">
            <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
              <div class="min-w-0">
                <h4 class="text-sm sm:text-base font-extrabold text-slate-900 truncate">${escapeHtml(o.customerName || 'Cliente')}</h4>
                ${o.customerPhone ? `<span class="text-xs font-bold text-emerald-700">📱 ${escapeHtml(formatBrPhoneMask(o.customerPhone) || o.customerPhone)}</span>` : ''}
              </div>
              ${isConvOrder ? `
                <span class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-xl ${convInactive ? 'bg-rose-50 border border-rose-300 text-rose-900' : 'bg-amber-50 border border-amber-300 text-amber-900'} text-xs font-extrabold self-start max-w-full sm:max-w-[62%]" title="${escapeHtml(`Convênio (Marcar): ${convLabel}${convInactive ? ' — INATIVO' : ''}`)}">
                  <span class="shrink-0">${convInactive ? '⛔' : '📒'}</span>
                  <span class="truncate">Convênio: ${escapeHtml(convLabel)}</span>
                  ${convInactive ? '<span class="shrink-0 text-[9px] font-extrabold px-1.5 py-0.5 rounded-full bg-rose-600 text-white uppercase">Inativo</span>' : ''}
                </span>
              ` : `
                <span class="inline-flex items-center gap-1 px-2.5 py-1 rounded-xl bg-emerald-50 border border-emerald-200 text-emerald-900 text-xs font-extrabold self-start">
                  💳 ${escapeHtml(o.paymentMethod || 'A combinar')}
                </span>
              `}
            </div>

            ${o.deliveryAddress ? `
              <div class="px-3 py-2 rounded-xl bg-slate-50 border border-slate-200 text-xs text-slate-700 flex items-start gap-2">
                <i data-lucide="map-pin" class="w-4 h-4 text-emerald-600 shrink-0 mt-0.5"></i>
                <span><strong>Entrega:</strong> ${escapeHtml(o.deliveryAddress)}</span>
              </div>
            ` : ''}

            ${o.notes ? `
              <div class="px-3 py-2 rounded-xl bg-amber-50/70 border border-amber-200 text-xs text-amber-900">
                <strong>📝 Obs.:</strong> ${escapeHtml(o.notes)}
              </div>
            ` : ''}

            <div class="rounded-2xl bg-emerald-50/40 border border-emerald-100 overflow-hidden">
              <div class="divide-y divide-emerald-100">
                ${(o.items || []).map(it => {
                  const itemVal = Number(it.subtotal || parseBrMoney(it.unitPrice) * (it.qty || 1));
                  const itemPending = it?.pricePending === true || itemVal <= 0;
                  return `
                  <div class="px-3.5 py-2 flex items-center justify-between gap-2 text-xs">
                    <span class="font-bold text-slate-800"><span class="inline-block px-1.5 py-0.5 rounded-md bg-emerald-600 text-white text-[10px] font-extrabold mr-1.5">${it.qty || 1}x</span>${escapeHtml(it.product)}</span>
                    <span class="font-extrabold shrink-0 ${itemPending ? 'text-amber-700' : 'text-slate-900'}">${itemPending ? `<button type="button" onclick="editOrder('${escJsAttr(o.id)}')" class="px-2 py-0.5 rounded-full bg-amber-100 hover:bg-amber-200 text-amber-900 text-[10px] font-extrabold cursor-pointer">⚠️ Definir preço</button>` : formatBrMoney(itemVal)}</span>
                  </div>
                `;
                }).join('')}
              </div>
              <div class="px-3.5 py-2.5 bg-emerald-100/70 flex items-center justify-between">
                <span class="text-xs font-extrabold uppercase tracking-wider text-emerald-900">Total do Pedido</span>
                <span class="text-base sm:text-lg font-extrabold text-emerald-800">${formatBrMoney(o.total)}</span>
              </div>
            </div>

            <div class="grid grid-cols-4 gap-1.5 pt-1">
              ${stepsOrder.map((st, idx) => {
                const isDone = curIdx >= idx && curIdx >= 0;
                const isCur = o.status === st.key;
                return `
                  <button type="button" onclick="updateOrderStatus('${escJsAttr(o.id)}', '${escJsAttr(st.key)}', this)" class="py-1.5 px-1 rounded-xl text-[10px] sm:text-[11px] font-extrabold text-center cursor-pointer transition border ${isCur ? 'bg-emerald-600 text-white border-emerald-600 shadow-sm' : (isDone ? 'bg-emerald-50 text-emerald-800 border-emerald-200' : 'bg-white text-slate-500 border-slate-200 hover:border-emerald-300')}">
                    ${st.icon} ${st.label}
                  </button>
                `;
              }).join('')}
            </div>
          </div>
        </div>

        <div class="px-4 py-3 bg-slate-50/90 border-t border-emerald-100 flex flex-wrap items-center justify-between gap-2">
          <div class="flex items-center gap-1.5 flex-wrap">
            ${meta.nextStatus ? `
              <button type="button" onclick="updateOrderStatus('${escJsAttr(o.id)}', '${escJsAttr(meta.nextStatus)}', this)" class="zv-btn-primary px-3.5 py-2 text-xs">
                ${meta.nextLabel}
              </button>
            ` : ''}
            ${o.status !== 'cancelado' && o.status !== 'concluido' ? `
              <button type="button" onclick="updateOrderStatus('${escJsAttr(o.id)}', 'cancelado', this)" class="px-2.5 py-2 rounded-xl bg-rose-50 hover:bg-rose-100 text-rose-700 text-xs font-bold cursor-pointer transition">
                Cancelar
              </button>
            ` : ''}
          </div>
          <div class="flex items-center gap-1.5">
            ${o.customerPhone ? `
              <button type="button" onclick="notifyOrderWhatsApp('${escJsAttr(o.id)}', this)" title="Enviar status deste pedido no WhatsApp do cliente" class="zv-btn-soft px-3 py-2 text-xs flex items-center gap-1">
                <i data-lucide="send" class="w-3.5 h-3.5"></i> Avisar Whats
              </button>
              <button type="button" onclick="openClientInWhatsApp('${escJsAttr(o.customerPhone || '')}', '${escJsAttr(o.customerName || 'Cliente')}')" title="Abrir conversa no WhatsApp Web" class="p-2 rounded-xl bg-white border border-emerald-200 hover:bg-emerald-50 text-emerald-700 cursor-pointer">
                <i data-lucide="message-circle" class="w-4 h-4"></i>
              </button>
            ` : ''}
          </div>
        </div>
      </div>
    `;
  }).join('');

  refreshIcons();
}

const inFlightOrderIds = new Set();
window.updateOrderStatus = async function (id, nextStatus, btnEl = null) {
  if (inFlightOrderIds.has(id)) return;
  inFlightOrderIds.add(id);
  const notifyWhatsApp = Boolean(document.getElementById('orders-auto-notify-wa')?.checked);
  try {
    if (btnEl) btnEl.disabled = true;
    const res = await apiFetch(`/api/orders/${encodeURIComponent(id)}/status`, {
      method: 'PATCH',
      body: JSON.stringify({ status: nextStatus, notifyWhatsApp })
    });
    if (res.workspace) {
      currentWorkspace = res.workspace;
      syncHeaderAndStats();
      renderOrders();
      renderClients();
      renderActivityFeed();
      if (activeKpiModalType) renderKpiModalContent();
    }
    const label = ORDER_STATUS_META[nextStatus]?.label || nextStatus;
    const sent = notifyWhatsApp ? getResWaSent(res) : null;
    if (res.convenioBlocked) {
      showToast(`⚠️ Pedido atualizado para "${label}". Convênio de ${res.convenioBlocked.clientName || 'cliente'} está INATIVO — não debitado!`, 'warning');
    } else if (notifyWhatsApp && sent === false) {
      showToast(`⚠️ Pedido atualizado para "${label}", mas WhatsApp não enviou o aviso (verifique conexão).`, 'warning');
    } else {
      const waNote = notifyWhatsApp && sent ? ' e cliente avisado no WhatsApp!' : '!';
      showToast(`✅ Pedido atualizado para "${label}"${waNote}`);
    }
  } catch (err) {
    showToast(err.message, 'error');
  } finally {
    inFlightOrderIds.delete(id);
    if (btnEl) btnEl.disabled = false;
  }
};

window.notifyOrderWhatsApp = async function (id, btnEl = null) {
  if (btnEl?.dataset?.busy === '1') return;
  try {
    if (btnEl) { btnEl.dataset.busy = '1'; btnEl.disabled = true; }
    const res = await apiFetch(`/api/orders/${encodeURIComponent(id)}/notify`, { method: 'POST', body: '{}' });
    if (res.workspace) {
      currentWorkspace = res.workspace;
      renderActivityFeed();
    }
    const sent = getResWaSent(res);
    showToast(
      sent ? '✅ Cliente avisado no WhatsApp com o resumo do pedido!' : (res.sendRes?.reason || '⚠️ WhatsApp desconectado. Aviso não enviado.'),
      sent ? 'success' : 'warning'
    );
  } catch (err) {
    showToast(err.message, 'error');
  } finally {
    if (btnEl) { delete btnEl.dataset.busy; btnEl.disabled = false; }
  }
};

window.deleteOrder = async function (id) {
  if (!confirm('Deseja excluir este pedido?')) return;
  try {
    const res = await apiFetch(`/api/orders/${encodeURIComponent(id)}`, { method: 'DELETE' });
    if (document.getElementById('order-id')?.value === id) {
      closeOrderModal();
    }
    if (res.workspace) {
      currentWorkspace = res.workspace;
      syncHeaderAndStats();
      renderOrders();
      renderClients();
      renderActivityFeed();
      if (activeKpiModalType) renderKpiModalContent();
    }
    showToast('🗑️ Pedido removido.');
  } catch (err) {
    showToast(err.message, 'error');
  }
};

function updateOrderModalTotal() {
  let total = 0;
  document.querySelectorAll('.ord-item-row').forEach(row => {
    const qty = Math.max(1, parseInt(row.querySelector('.ord-item-qty')?.value || '1', 10) || 1);
    const price = parseBrMoney(row.querySelector('.ord-item-price')?.value || '0');
    total += qty * price;
  });
  const el = document.getElementById('order-modal-total');
  if (el) el.textContent = formatBrMoney(total);
}

function addOrderItemRow(item = {}) {
  const box = document.getElementById('order-items-container');
  if (!box) return;
  const formattedPrice = item.unitPrice ? (formatBrPriceOnBlur(item.unitPrice) || String(item.unitPrice)) : '';
  const row = document.createElement('div');
  row.className = 'ord-item-row grid grid-cols-12 gap-1.5 items-center';
  row.innerHTML = `
    <input type="number" min="1" value="${item.qty || 1}" class="ord-item-qty zv-input py-2 px-2 text-xs col-span-2 text-center">
    <input type="text" list="products-datalist" value="${escapeHtml(item.product || '')}" placeholder="Produto do catálogo..." class="ord-item-product zv-input py-2 px-2.5 text-xs col-span-6">
    <input type="text" value="${escapeHtml(formattedPrice)}" placeholder="0,00" class="ord-item-price zv-input py-2 px-2 text-xs col-span-3">
    <button type="button" onclick="this.closest('.ord-item-row').remove(); updateOrderModalTotal();" class="col-span-1 text-slate-400 hover:text-rose-600 font-bold text-base cursor-pointer text-center" title="Remover">×</button>
  `;
  const qtyEl = row.querySelector('.ord-item-qty');
  const prodEl = row.querySelector('.ord-item-product');
  const priceEl = row.querySelector('.ord-item-price');
  priceEl.dataset.lastAutoPrice = '';
  qtyEl?.addEventListener('input', updateOrderModalTotal);
  prodEl?.addEventListener('change', () => {
    const match = (currentWorkspace?.products || []).find(
      p => p.name && p.name.toLowerCase() === prodEl.value.trim().toLowerCase()
    );
    if (match) {
      const nextPrice = formatBrPriceOnBlur(match.price || match.pixPrice || '') || stripLeadingCurrency(match.price || match.pixPrice || '');
      if (!priceEl.value || priceEl.value === priceEl.dataset.lastAutoPrice || parseBrMoney(priceEl.value) === 0) {
        priceEl.value = nextPrice;
        priceEl.dataset.lastAutoPrice = nextPrice;
        updateOrderModalTotal();
      }
    }
  });
  box.appendChild(row);
  updateOrderModalTotal();
}

window.openOrderModal = function (orderToEdit = null) {
  syncClientsDatalist();
  const form = document.getElementById('order-modal-form');
  form?.reset();
  const isLeadConversion = Boolean(orderToEdit && orderToEdit._isLeadConversion);
  const isEditing = Boolean(orderToEdit && orderToEdit.id && !isLeadConversion);
  document.getElementById('order-id').value = isEditing ? orderToEdit.id : '';
  const fromConvEl = document.getElementById('order-from-conv-id');
  if (fromConvEl) fromConvEl.value = isLeadConversion ? (orderToEdit.fromConversationId || '') : '';
  document.getElementById('order-modal-title').textContent = isEditing
    ? `Editando Pedido #${String(orderToEdit.orderNumber || 1).padStart(3, '0')}`
    : (isLeadConversion ? '🛍️ Transformar Lead em Pedido' : 'Novo Pedido Manual');
  document.getElementById('order-name').value = orderToEdit?.customerName || '';
  document.getElementById('order-phone').value = orderToEdit?.customerPhone ? formatBrPhoneMask(orderToEdit.customerPhone) : '';
  const payEl = document.getElementById('order-payment');
  const rawPay = String(orderToEdit?.paymentMethod || 'Pix').trim();
  if (payEl) {
    const normalizedPay = isConvenioPay(rawPay) ? 'Convênio (Marcar)' : rawPay;
    const hasOption = Array.from(payEl.options).some(opt => opt.value === normalizedPay);
    if (!hasOption && normalizedPay) {
      const customOpt = document.createElement('option');
      customOpt.value = normalizedPay;
      customOpt.textContent = normalizedPay;
      payEl.appendChild(customOpt);
    }
    payEl.value = normalizedPay || 'A combinar';
  }
  const convNameEl = document.getElementById('order-convenio-name');
  if (convNameEl) convNameEl.value = orderToEdit?.convenioClientName || '';
  toggleOrderConvenioField();

  const statusEl = document.getElementById('order-status');
  if (statusEl) {
    const stVal = orderToEdit?.status || 'novo';
    statusEl.value = Array.from(statusEl.options).some(o => o.value === stVal) ? stVal : 'novo';
  }
  document.getElementById('order-address').value = orderToEdit?.deliveryAddress || '';
  document.getElementById('order-notes').value = orderToEdit?.notes || '';

  const box = document.getElementById('order-items-container');
  if (box) box.innerHTML = '';
  if (orderToEdit?.items?.length) {
    orderToEdit.items.forEach(it => addOrderItemRow(it));
  } else {
    addOrderItemRow({ qty: 1 });
  }
  updateOrderModalTotal();
  document.getElementById('order-modal')?.classList.remove('hidden');
  refreshIcons();
};

window.closeOrderModal = function () {
  document.getElementById('order-modal')?.classList.add('hidden');
};

window.editOrder = function (id) {
  const ord = (currentWorkspace?.orders || []).find(o => o.id === id);
  if (ord) window.openOrderModal(ord);
};

function setupOrdersHandlers() {
  document.querySelectorAll('.ord-filter-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      ordersFilterStatus = btn.getAttribute('data-status') || 'all';
      ordersVisibleLimit = ORDERS_PAGE_SIZE;
      renderOrders();
    });
  });
  document.getElementById('orders-search-input')?.addEventListener('input', () => {
    ordersVisibleLimit = ORDERS_PAGE_SIZE;
    renderOrders();
  });
  document.getElementById('btn-orders-load-more')?.addEventListener('click', () => {
    ordersVisibleLimit += ORDERS_PAGE_SIZE;
    renderOrders();
  });
  document.getElementById('order-payment')?.addEventListener('change', toggleOrderConvenioField);
  document.getElementById('btn-refresh-orders')?.addEventListener('click', () => refreshOrdersLive(false));
  document.getElementById('btn-order-add-item')?.addEventListener('click', () => addOrderItemRow({ qty: 1 }));

  document.getElementById('order-modal-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const items = Array.from(document.querySelectorAll('.ord-item-row')).map(row => ({
      qty: Math.max(1, parseInt(row.querySelector('.ord-item-qty')?.value || '1', 10) || 1),
      product: row.querySelector('.ord-item-product')?.value.trim() || '',
      unitPrice: row.querySelector('.ord-item-price')?.value.trim() || '0,00'
    })).filter(it => it.product);

    if (!items.length) {
      showToast('Adicione pelo menos 1 item ao pedido.', 'warning');
      return;
    }

    const btn = document.getElementById('btn-save-order-modal');
    if (btn?.disabled) return;
    try {
      if (btn) btn.disabled = true;
      const id = document.getElementById('order-id').value.trim();
      const fromConversationId = document.getElementById('order-from-conv-id')?.value.trim() || '';
      const paymentMethod = document.getElementById('order-payment').value;
      const convClientName = isConvenioPay(paymentMethod)
        ? (document.getElementById('order-convenio-name')?.value.trim() || '')
        : '';
      const res = await apiFetch('/api/orders', {
        method: 'POST',
        body: JSON.stringify({
          id: id || undefined,
          fromConversationId: fromConversationId || undefined,
          customerName: document.getElementById('order-name').value.trim(),
          customerPhone: document.getElementById('order-phone').value.trim(),
          paymentMethod,
          convenioClientName: convClientName,
          status: document.getElementById('order-status').value,
          deliveryAddress: document.getElementById('order-address').value.trim(),
          notes: document.getElementById('order-notes').value.trim(),
          items
        })
      });
      if (res.workspace) {
        currentWorkspace = res.workspace;
        if (res.access) currentAccess = res.access;
        syncHeaderAndStats();
        renderOrders();
        renderClients();
        renderLeads();
        renderActivityFeed();
        if (activeKpiModalType) renderKpiModalContent();
      }
      closeOrderModal();
      if (fromConversationId) {
        switchTab('orders');
        showToast(res.convenioBlocked
          ? `⚠️ Lead convertido no Pedido #${String(res.order?.orderNumber || 1).padStart(3, '0')}, mas o convênio de ${res.convenioBlocked.clientName || 'cliente'} está INATIVO (não debitado)!`
          : `🎉 Lead convertido no Pedido #${String(res.order?.orderNumber || 1).padStart(3, '0')}!`,
          res.convenioBlocked ? 'warning' : 'success');
      } else if (res.convenioBlocked) {
        showToast(`⚠️ Pedido salvo, mas o convênio de ${res.convenioBlocked.clientName || 'cliente'} está INATIVO — não debitado!`, 'warning');
      } else {
        showToast(id ? '✅ Pedido atualizado!' : `🛍️ Pedido #${String(res.order?.orderNumber || 1).padStart(3, '0')} salvo com sucesso!`);
      }
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      if (btn) btn.disabled = false;
    }
  });
}

/* =========================================================================
   3.11. MODAIS INTERATIVOS DOS 5 CARTÕES DE MÉTRICAS (INCLUINDO CENTRAL DE LEADS)
   ========================================================================= */
let activeKpiModalType = null;
let kpiLeadsFilter = 'quente';
let kpiModalSearch = '';
let kpiQuickReplyOpenId = null;
let kpiApptFormOpen = false;

function formatRelativeTimeBr(iso = '') {
  if (!iso) return 'Recente';
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return 'Recente';
  const diffMin = Math.floor((Date.now() - dt.getTime()) / 60000);
  if (diffMin < 1) return 'Agora mesmo';
  if (diffMin < 60) return `há ${diffMin} min`;
  const diffH = Math.floor(diffMin / 60);
  if (diffH < 24) return `há ${diffH}h`;
  return dt.toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
}

window.openKpiModal = function (type) {
  if (!currentWorkspace) return;
  activeKpiModalType = type;
  kpiModalSearch = '';
  kpiQuickReplyOpenId = null;
  kpiApptFormOpen = false;

  if (type === 'leads') {
    const allLeads = (currentWorkspace.conversations || []).filter(c => c.leadStatus !== 'pedido');
    const hotCount = allLeads.filter(c => c.leadStatus === 'quente').length;
    kpiLeadsFilter = hotCount > 0 ? 'quente' : 'all';
  }

  renderKpiModalContent();
  document.getElementById('kpi-detail-modal')?.classList.remove('hidden');
  document.body.style.overflow = 'hidden';
  refreshIcons();
};

window.closeKpiModal = function () {
  clearTimeout(kpiSearchDebounceTimer);
  activeKpiModalType = null;
  kpiQuickReplyOpenId = null;
  kpiApptFormOpen = false;
  lastKpiCaretStart = null;
  lastKpiCaretEnd = null;
  document.getElementById('kpi-detail-modal')?.classList.add('hidden');
  document.body.style.overflow = '';
};

window.openConversationFromModal = function (chatId) {
  closeKpiModal();
  switchTab('chat');
  if (chatId) {
    const conv = inboxConversations.find(c => c.id === chatId)
      || (currentWorkspace?.conversations || []).find(c => c.id === chatId);
    const isUnreadOrPending = conv && (Number(conv.unreadCount || 0) > 0 || conv.crm?.pendingStockCheck?.status === 'awaiting_owner');
    setWaSidebarMode(isUnreadOrPending ? 'chats' : 'all', false);
    selectWhatsAppChat(chatId);
  }
};

window.setKpiLeadsFilter = function (status) {
  kpiLeadsFilter = status || 'all';
  kpiQuickReplyOpenId = null;
  renderKpiModalContent();
};

window.setKpiModalSearch = function (val) {
  kpiModalSearch = String(val || '');
  const sEl = document.getElementById('kpi-modal-search-input');
  if (sEl) {
    lastKpiCaretStart = sEl.selectionStart;
    lastKpiCaretEnd = sEl.selectionEnd;
  }
  clearTimeout(kpiSearchDebounceTimer);
  kpiSearchDebounceTimer = setTimeout(() => {
    renderKpiModalContent(true);
  }, 180);
};

window.toggleLeadQuickReply = function (convId) {
  kpiQuickReplyOpenId = kpiQuickReplyOpenId === convId ? null : convId;
  renderKpiModalContent();
  if (kpiQuickReplyOpenId) {
    setTimeout(() => document.getElementById(`lead-qr-input-${convId}`)?.focus(), 40);
  }
};

window.fillLeadQuickReply = function (convId, text) {
  const inp = document.getElementById(`lead-qr-input-${convId}`);
  if (inp) {
    inp.value = text;
    inp.focus();
  }
};

window.sendLeadQuickReply = async function (convId, e) {
  if (e) e.preventDefault();
  const inp = document.getElementById(`lead-qr-input-${convId}`);
  const text = (inp?.value || '').trim();
  if (!text) return;
  const btn = document.getElementById(`lead-qr-btn-${convId}`);
  if (btn?.disabled) return;
  try {
    if (btn) btn.disabled = true;
    const res = await apiFetch(`/api/whatsapp/chats/${encodeURIComponent(convId)}/send`, {
      method: 'POST',
      body: JSON.stringify({ text })
    });
    if (res.workspace) {
      currentWorkspace = res.workspace;
      syncInboxFromWorkspace();
    }
    kpiQuickReplyOpenId = null;
    syncHeaderAndStats();
    renderLeads();
    renderWhatsAppInboxUI();
    if (activeKpiModalType) renderKpiModalContent();
    const sent = getResWaSent(res);
    if (sent === false) {
      showToast(res.sendRes?.reason || '⚠️ Mensagem salva localmente, mas WhatsApp não enviou (verifique conexão).', 'warning');
    } else {
      showToast('✅ Mensagem enviada direto no WhatsApp do Lead!');
    }
  } catch (err) {
    showToast(err.message, 'error');
  } finally {
    if (btn) btn.disabled = false;
  }
};

function renderBusinessConnectedWa(phone = '', connected = false) {
  const box = document.getElementById('biz-connected-wa-display');
  if (!box) return;
  const clean = String(phone || '').replace(/\D/g, '');
  if (connected && clean) {
    box.innerHTML = `<span class="w-2.5 h-2.5 rounded-full bg-emerald-500 animate-pulse shrink-0"></span><span class="truncate">WhatsApp conectado (principal): <strong>+${escapeHtml(clean)}</strong></span>`;
  } else if (clean) {
    box.innerHTML = `<span class="w-2.5 h-2.5 rounded-full bg-amber-400 shrink-0"></span><span class="truncate">Último WhatsApp salvo: <strong>+${escapeHtml(clean)}</strong> (desconectado)</span>`;
  } else {
    box.innerHTML = `<span class="w-2.5 h-2.5 rounded-full bg-slate-300 shrink-0"></span><span>WhatsApp conectado: nenhum no momento</span>`;
  }
}

function addBusinessPhoneRow(item = { label: '', phone: '' }) {
  const list = document.getElementById('biz-extra-phones-list');
  if (!list) return null;
  const emptyHint = list.querySelector('.biz-extra-phones-empty');
  if (emptyHint) emptyHint.remove();

  const labelVal = typeof item === 'object' ? String(item?.label || '') : '';
  const phoneVal = typeof item === 'string' ? item : String(item?.phone || '');
  const row = document.createElement('div');
  row.className = 'biz-extra-phone-row flex flex-col sm:flex-row items-stretch sm:items-center gap-2';
  row.innerHTML = `
    <input type="text" class="biz-extra-phone-label zv-input bg-white py-2 text-xs sm:w-40 shrink-0" placeholder="Ex: Fixo, Entregas..." value="${escapeHtml(labelVal)}" maxlength="40">
    <div class="flex items-center gap-1.5 flex-1">
      <input type="tel" class="biz-extra-phone-number zv-input bg-white py-2 text-xs flex-1" placeholder="Ex: (17) 99999-9999 ou fixo" value="${escapeHtml(phoneVal)}" maxlength="40">
      <button type="button" class="w-9 h-9 rounded-xl bg-white border border-rose-200 text-rose-600 hover:bg-rose-50 flex items-center justify-center shrink-0 cursor-pointer transition" title="Remover telefone" onclick="removeBusinessPhoneRow(this)">
        <i data-lucide="x" class="w-4 h-4"></i>
      </button>
    </div>
  `;
  list.appendChild(row);
  refreshIcons();
  return row;
}

window.removeBusinessPhoneRow = function (btn) {
  const row = btn?.closest('.biz-extra-phone-row');
  row?.remove();
  const list = document.getElementById('biz-extra-phones-list');
  if (list && !list.querySelector('.biz-extra-phone-row')) {
    list.innerHTML = `<p class="biz-extra-phones-empty text-[11px] text-emerald-800/75 italic px-1">Nenhum telefone extra cadastrado ainda. Clique em "Adicionar Telefone" para incluir fixo, entregas ou outro WhatsApp.</p>`;
  }
};

function renderBusinessExtraPhones(phones = []) {
  const list = document.getElementById('biz-extra-phones-list');
  if (!list) return;
  list.innerHTML = '';
  const items = Array.isArray(phones) ? phones : [];
  if (items.length === 0) {
    list.innerHTML = `<p class="biz-extra-phones-empty text-[11px] text-emerald-800/75 italic px-1">Nenhum telefone extra cadastrado ainda. Clique em "Adicionar Telefone" para incluir fixo, entregas ou outro WhatsApp.</p>`;
    return;
  }
  items.forEach(item => addBusinessPhoneRow(item));
}

function collectBusinessExtraPhones() {
  const rows = Array.from(document.querySelectorAll('#biz-extra-phones-list .biz-extra-phone-row'));
  return rows
    .map(row => ({
      label: (row.querySelector('.biz-extra-phone-label')?.value || '').trim(),
      phone: (row.querySelector('.biz-extra-phone-number')?.value || '').trim()
    }))
    .filter(item => item.phone.replace(/\D/g, '').length >= 8);
}

window.openPendingStockCheckChat = function (convId) {
  activeChatId = convId;
  forceChatScrollToBottom = true;
  document.getElementById('wa-chat-product-drawer')?.classList.add('hidden');
  switchTab('chat');
  setWaSidebarMode('chats', false);
  renderWhatsAppInboxUI();
};

window.resolveStockCheckFromUI = async function (convId, decision, btnEl = null) {
  const priceInput = document.getElementById('wa-stock-check-price');
  const rawPrice = (priceInput?.value || '').trim();
  const cleanPriceLabel = stripLeadingCurrency(rawPrice);
  if (decision === 'unavailable' && !confirm('Confirmar que este item está INDISPONÍVEL e avisar o cliente oferecendo as marcas ativas?')) {
    return;
  }
  const btn = btnEl || null;
  if (btn?.dataset?.busy === '1') return;
  try {
    if (btn) { btn.dataset.busy = '1'; btn.disabled = true; }
    const res = await apiFetch(`/api/leads/${encodeURIComponent(convId)}/stock-check/resolve`, {
      method: 'POST',
      body: JSON.stringify({
        decision,
        price: cleanPriceLabel
      })
    });
    inboxPollSeq += 1;
    if (res.workspace) {
      currentWorkspace = res.workspace;
      syncInboxFromWorkspace();
      syncHeaderAndStats();
      renderWhatsAppInboxUI();
      renderOrders();
      renderActivityFeed();
      if (activeKpiModalType) renderKpiModalContent();
    }
    const sent = getResWaSent(res);
    if (sent === false) {
      showToast('⚠️ Resposta registrada no painel, mas WhatsApp não enviou (verifique conexão).', 'warning');
    } else {
      showToast(
        decision === 'available'
          ? `✅ Cliente avisado que temos disponível${cleanPriceLabel ? ` (R$ ${cleanPriceLabel})` : ''}!`
          : '❌ Cliente avisado que está indisponível com sugestões do catálogo.'
      );
    }
  } catch (err) {
    showToast(err.message, 'error');
  } finally {
    if (btn) { delete btn.dataset.busy; btn.disabled = false; }
  }
};

window.updateLeadStatus = async function (convId, nextStatus, btnEl = null) {
  const btn = btnEl || null;
  if (btn?.dataset?.busy === '1') return;
  try {
    if (btn) { btn.dataset.busy = '1'; btn.disabled = true; }
    const res = await apiFetch(`/api/whatsapp/chats/${encodeURIComponent(convId)}/lead-status`, {
      method: 'PATCH',
      body: JSON.stringify({ leadStatus: nextStatus })
    });
    if (res.workspace) {
      currentWorkspace = res.workspace;
      syncInboxFromWorkspace();
      syncHeaderAndStats();
      renderLeads();
      renderWhatsAppInboxUI();
      if (activeKpiModalType) renderKpiModalContent();
    }
    const labels = {
      quente: '🔥 Lead Quente',
      morno: '🟡 Morno',
      novo: '🟢 Novo',
      perdido: '❄️ Desistiu'
    };
    showToast(`✅ Lead classificado como ${labels[nextStatus] || nextStatus}!`);
  } catch (err) {
    showToast(err.message, 'error');
  } finally {
    if (btn) { delete btn.dataset.busy; btn.disabled = false; }
  }
};

window.convertLeadToOrder = function (convId) {
  const conv = (currentWorkspace?.conversations || []).find(c => c.id === convId);
  if (!conv) return;
  closeKpiModal();
  openOrderModal({
    _isLeadConversion: true,
    fromConversationId: conv.id,
    customerName: conv.customerName || '',
    customerPhone: conv.customerPhone || '',
    notes: conv.leadSummary || ''
  });
};

window.toggleKpiApptForm = function () {
  kpiApptFormOpen = !kpiApptFormOpen;
  renderKpiModalContent();
};

window.submitKpiQuickAppointment = async function (e) {
  e.preventDefault();
  const btn = document.getElementById('kpi-appt-submit-btn');
  if (btn?.disabled) return;
  const customerName = document.getElementById('kpi-appt-name')?.value.trim();
  const customerPhone = document.getElementById('kpi-appt-phone')?.value.trim();
  const service = document.getElementById('kpi-appt-service')?.value.trim() || 'Atendimento';
  const date = document.getElementById('kpi-appt-date')?.value;
  const time = document.getElementById('kpi-appt-time')?.value;
  if (!customerName || !date || !time) return;
  try {
    if (btn) btn.disabled = true;
    const res = await apiFetch('/api/appointments', {
      method: 'POST',
      body: JSON.stringify({ customerName, customerPhone, service, date, time })
    });
    currentWorkspace = res.workspace;
    kpiApptFormOpen = false;
    syncHeaderAndStats();
    renderAppointments();
    renderActivityFeed();
    if (activeKpiModalType) renderKpiModalContent();
    showToast('📅 Agendamento adicionado na agenda!');
  } catch (err) {
    showToast(err.message, 'error');
  } finally {
    if (btn) btn.disabled = false;
  }
};

function renderKpiModalContent(preserveSearchFocus = false) {
  if (!activeKpiModalType || !currentWorkspace) return;
  const ws = currentWorkspace;
  const header = document.getElementById('kpi-modal-header');
  const iconWrap = document.getElementById('kpi-modal-icon-wrap');
  const titleEl = document.getElementById('kpi-modal-title');
  const badgeEl = document.getElementById('kpi-modal-badge');
  const subEl = document.getElementById('kpi-modal-subtitle');
  const body = document.getElementById('kpi-modal-body');
  const footer = document.getElementById('kpi-modal-footer');
  if (!body || !header) return;

  const q = normalizeSearch(kpiModalSearch);

  // -------------------------------------------------------------------------
  // 1. CENTRAL INTELIGENTE DE LEADS (MODO PRINCIPAL SUPER INTUITIVO!)
  // -------------------------------------------------------------------------
  if (activeKpiModalType === 'leads') {
    const allLeads = (ws.conversations || [])
      .filter(c => c.leadStatus !== 'pedido')
      .sort((a, b) => {
        const rank = { aguardando_resposta: 0, quente: 1, morno: 2, novo: 3, perdido: 4 };
        const ra = rank[a.leadStatus] ?? 3;
        const rb = rank[b.leadStatus] ?? 3;
        if (ra !== rb) return ra - rb;
        return new Date(b.lastMessageAt || 0) - new Date(a.lastMessageAt || 0);
      });

    const counts = {
      quente: allLeads.filter(c => c.leadStatus === 'quente').length,
      morno: allLeads.filter(c => c.leadStatus === 'morno').length,
      novo: allLeads.filter(c => !c.leadStatus || c.leadStatus === 'novo').length,
      aguardando_resposta: allLeads.filter(c => c.leadStatus === 'aguardando_resposta').length,
      perdido: allLeads.filter(c => c.leadStatus === 'perdido').length,
      all: allLeads.filter(c => c.leadStatus !== 'perdido').length
    };
    const ordersCount = (ws.orders || []).filter(o => o.status !== 'cancelado').length;

    header.className = 'px-5 sm:px-6 py-4 sm:py-5 bg-gradient-to-r from-orange-500 via-amber-500 to-emerald-600 text-white flex items-center justify-between gap-3 shrink-0';
    iconWrap.innerHTML = '<i data-lucide="flame" class="w-6 h-6 text-white"></i>';
    titleEl.textContent = 'Central Inteligente de Leads';
    badgeEl.textContent = `${counts.quente} Quente(s) • ${counts.all} Em aberto`;
    subEl.textContent = 'Quem perguntou preço ou demonstrou interesse aparece aqui. Feche a venda em 1 clique ou transforme em Pedido!';

    const filtered = allLeads.filter(c => {
      const st = c.leadStatus || 'novo';
      if (kpiLeadsFilter === 'all' && st === 'perdido') return false;
      if (kpiLeadsFilter !== 'all' && st !== kpiLeadsFilter) return false;
      if (!q) return true;
      return matchesSearchTokens([
        c.customerName,
        c.customerPhone,
        c.leadSummary,
        ...(c.messages || []).map(m => m?.text)
      ], q, [c.customerPhone]);
    });

    const funnelTabs = [
      { key: 'quente', icon: '🔥', title: 'Quentes', sub: 'Prontos p/ fechar', count: counts.quente, activeCls: 'bg-orange-500 text-white border-orange-500 shadow-md', idleCls: 'bg-white text-slate-800 border-orange-200 hover:bg-orange-50' },
      { key: 'morno', icon: '🟡', title: 'Mornos', sub: 'Tirando dúvidas', count: counts.morno, activeCls: 'bg-amber-500 text-white border-amber-500 shadow-md', idleCls: 'bg-white text-slate-800 border-amber-200 hover:bg-amber-50' },
      { key: 'novo', icon: '🟢', title: 'Novos', sub: 'Primeiro oi', count: counts.novo, activeCls: 'bg-emerald-600 text-white border-emerald-600 shadow-md', idleCls: 'bg-white text-slate-800 border-emerald-200 hover:bg-emerald-50' },
      { key: 'aguardando_resposta', icon: '⏳', title: 'Aguardando', sub: 'Aguardando resp.', count: counts.aguardando_resposta, activeCls: 'bg-amber-600 text-white border-amber-600 shadow-md', idleCls: 'bg-white text-slate-800 border-amber-300 hover:bg-amber-50' },
      { key: 'all', icon: '📋', title: 'Todos', sub: 'Em negociação', count: counts.all, activeCls: 'bg-slate-800 text-white border-slate-800 shadow-md', idleCls: 'bg-white text-slate-800 border-slate-200 hover:bg-slate-100' },
      { key: 'perdido', icon: '❄️', title: 'Desistiram', sub: 'Arquivados', count: counts.perdido, activeCls: 'bg-rose-600 text-white border-rose-600 shadow-md', idleCls: 'bg-white text-slate-700 border-slate-200 hover:bg-rose-50' }
    ];

    const listHtml = filtered.length === 0
      ? `
        <div class="bg-white rounded-2xl border border-dashed border-emerald-200 p-8 text-center space-y-3">
          <div class="w-14 h-14 rounded-2xl bg-orange-50 border border-orange-200 text-orange-500 flex items-center justify-center mx-auto">
            <i data-lucide="flame" class="w-7 h-7"></i>
          </div>
          <h4 class="text-base font-extrabold text-slate-900">${q ? 'Nenhum lead encontrado nessa busca.' : 'Nenhum lead nesta etapa ainda!'}</h4>
          <p class="text-xs text-slate-500 max-w-md mx-auto leading-relaxed">
            A IA analisa cada mensagem automaticamente: quem perguntar preço, Pix ou tirar dúvidas entra aqui como <strong>Lead</strong>. Quem já confirmar compra vai direto para <strong>Pedidos</strong>!
          </p>
          <div class="flex flex-wrap items-center justify-center gap-2 pt-1">
            ${kpiLeadsFilter !== 'all' && counts.all > 0 ? `<button type="button" onclick="setKpiLeadsFilter('all')" class="zv-btn-soft px-4 py-2 text-xs">Ver Todos os ${counts.all} Leads</button>` : ''}
            <button type="button" onclick="closeKpiModal(); switchTab('ai');" class="zv-btn-primary px-4 py-2 text-xs">🧪 Simular Lead na IA</button>
          </div>
        </div>
      `
      : filtered.map(c => {
          const st = c.leadStatus || 'novo';
          const phoneFormatted = formatBrPhoneMask(c.customerPhone || '') || c.customerPhone || 'Sem número';
          const lastTwo = (c.messages || []).slice(-2);
          const avatarBg = st === 'quente'
            ? 'bg-gradient-to-br from-orange-500 to-amber-500 text-white ring-2 ring-orange-200'
            : (st === 'morno' || st === 'aguardando_resposta'
              ? 'bg-gradient-to-br from-amber-400 to-yellow-500 text-white ring-2 ring-amber-200'
              : (st === 'perdido' ? 'bg-slate-200 text-slate-600' : 'bg-gradient-to-br from-emerald-500 to-green-600 text-white ring-2 ring-emerald-200'));
          const cardBorder = st === 'quente' ? 'border-orange-200 shadow-sm' : (st === 'aguardando_resposta' ? 'border-amber-300 shadow-sm' : 'border-emerald-100');
          const leadInitials = escapeHtml(getInitials(c.customerName));
          const avatarHtml = c.avatarUrl
            ? `<div class="w-11 h-11 rounded-full ${avatarBg} text-sm font-extrabold flex items-center justify-center overflow-hidden ring-2 ${st === 'quente' ? 'ring-orange-300' : 'ring-emerald-200'} shrink-0"><img src="${escapeHtml(c.avatarUrl)}" alt="" class="w-full h-full object-cover" onerror="this.style.display='none';if(this.nextElementSibling)this.nextElementSibling.classList.remove('hidden');"><span class="hidden">${leadInitials}</span></div>`
            : `<div class="w-11 h-11 rounded-full ${avatarBg} text-sm font-extrabold flex items-center justify-center shrink-0">${leadInitials}</div>`;
          const isQuickOpen = kpiQuickReplyOpenId === c.id;
          const firstName = String(c.customerName || '').split(' ')[0] || 'cliente';
          const safeNameArg = escJsAttr(c.customerName || '');
          const safeConvId = escJsAttr(c.id);

          return `
            <div class="bg-white rounded-2xl border ${cardBorder} overflow-hidden transition hover:shadow-md">
              <div class="p-4 sm:p-5 space-y-3">
                <div class="flex items-start justify-between gap-3">
                  <div class="flex items-center gap-3 min-w-0">
                    ${avatarHtml}
                    <div class="min-w-0">
                      <div class="flex items-center gap-2 flex-wrap">
                        <h4 class="text-sm sm:text-base font-extrabold text-slate-900 truncate">${escapeHtml(c.customerName || 'Cliente')}</h4>
                        <span class="text-[11px] font-bold text-slate-400">• ${formatRelativeTimeBr(c.lastMessageAt)}</span>
                      </div>
                      <div class="flex items-center gap-2 flex-wrap mt-0.5">
                        <span class="text-xs font-bold text-emerald-700">📱 ${escapeHtml(phoneFormatted)}</span>
                        <span class="text-[11px] text-slate-400">• ${(c.messages || []).length} mensagen(s)</span>
                      </div>
                    </div>
                  </div>
                  <button type="button" onclick="deleteWhatsAppChat('${safeConvId}', '${safeNameArg}')" title="Apagar lead/conversa" class="p-1.5 rounded-lg text-slate-400 hover:text-rose-600 hover:bg-rose-50 cursor-pointer shrink-0">
                    <i data-lucide="trash-2" class="w-4 h-4"></i>
                  </button>
                </div>

                <div class="px-3.5 py-2.5 rounded-xl ${st === 'quente' ? 'bg-orange-50/80 border border-orange-200/80 text-orange-950' : (st === 'aguardando_resposta' ? 'bg-amber-50 border border-amber-300 text-amber-950' : 'bg-emerald-50/70 border border-emerald-100 text-emerald-950')} text-xs flex items-start gap-2">
                  <span class="text-sm leading-none mt-0.5">${st === 'aguardando_resposta' ? '⏳' : '✨'}</span>
                  <div class="min-w-0">
                    <span class="font-extrabold uppercase tracking-wider text-[10px] ${st === 'quente' ? 'text-orange-700' : (st === 'aguardando_resposta' ? 'text-amber-800' : 'text-emerald-700')} block">${st === 'aguardando_resposta' ? 'Aguardando resposta' : 'Resumo da IA sobre este Lead'}</span>
                    <p class="font-semibold mt-0.5 leading-snug">${escapeHtml(c.leadSummary || 'Cliente em atendimento inicial no WhatsApp.')}</p>
                  </div>
                </div>

                ${lastTwo.length > 0 ? `
                  <div class="rounded-xl bg-slate-50 border border-slate-100 p-3 space-y-2">
                    ${lastTwo.map(m => m.sender === 'customer'
                      ? `<div class="flex items-start gap-2 text-xs">
                           <span class="px-1.5 py-0.5 rounded-md bg-slate-200 text-slate-700 text-[10px] font-extrabold shrink-0">Cliente</span>
                           <p class="text-slate-700 leading-snug line-clamp-2 min-w-0 break-words">${m.isAudio ? '🎙️ ' : ''}${escapeHtml(m.isAudio ? cleanAudioDisplayText(m.text || '') : (m.text || ''))}</p>
                         </div>`
                      : `<div class="flex items-start gap-2 text-xs">
                           <span class="px-1.5 py-0.5 rounded-md bg-emerald-100 text-emerald-800 text-[10px] font-extrabold shrink-0">${m.by === 'ai' ? '🤖 IA' : '👤 Você'}</span>
                           <p class="text-slate-600 leading-snug line-clamp-2 min-w-0 break-words">${escapeHtml(m.text || '')}</p>
                         </div>`
                    ).join('')}
                  </div>
                ` : ''}

                <div class="flex flex-wrap items-center gap-1.5 pt-0.5">
                  <span class="text-[10px] font-extrabold uppercase tracking-wider text-slate-400 mr-1">Etapa:</span>
                  ${[
                    { k: 'quente', lbl: '🔥 Quente', act: 'bg-orange-500 text-white border-orange-500' },
                    { k: 'morno', lbl: '🟡 Morno', act: 'bg-amber-500 text-white border-amber-500' },
                    { k: 'novo', lbl: '🟢 Novo', act: 'bg-emerald-600 text-white border-emerald-600' },
                    { k: 'perdido', lbl: '❄️ Desistiu', act: 'bg-rose-500 text-white border-rose-500' }
                  ].map(opt => `
                    <button type="button" onclick="updateLeadStatus('${safeConvId}', '${opt.k}')" class="px-2.5 py-1 rounded-lg text-[11px] font-extrabold border cursor-pointer transition ${st === opt.k ? opt.act + ' shadow-sm' : 'bg-white text-slate-600 border-slate-200 hover:border-emerald-300'}">${opt.lbl}</button>
                  `).join('')}
                </div>

                ${isQuickOpen ? `
                  <form onsubmit="sendLeadQuickReply('${safeConvId}', event)" class="p-3 rounded-xl bg-emerald-50/80 border border-emerald-200 space-y-2 animate-fadeIn">
                    <div class="flex flex-wrap gap-1.5">
                      <button type="button" onclick="fillLeadQuickReply('${safeConvId}', 'Oi ${escJsAttr(firstName)}! 😊 Ficou alguma dúvida? Posso te ajudar a escolher?')" class="px-2.5 py-1 rounded-full bg-white border border-emerald-200 hover:bg-emerald-100 text-[11px] font-bold text-emerald-800 cursor-pointer transition">💬 Ficou dúvida?</button>
                      <button type="button" onclick="fillLeadQuickReply('${safeConvId}', 'Oi ${escJsAttr(firstName)}! Posso já separar o seu pedido para entrega hoje? 🛵')" class="px-2.5 py-1 rounded-full bg-white border border-emerald-200 hover:bg-emerald-100 text-[11px] font-bold text-emerald-800 cursor-pointer transition">🛍️ Fechar pedido?</button>
                      <button type="button" onclick="fillLeadQuickReply('${safeConvId}', 'Oi ${escJsAttr(firstName)}! Quer que eu te envie a chave Pix para agilizar? ⚡')" class="px-2.5 py-1 rounded-full bg-white border border-emerald-200 hover:bg-emerald-100 text-[11px] font-bold text-emerald-800 cursor-pointer transition">⚡ Mandar Pix</button>
                    </div>
                    <div class="flex gap-2">
                      <input type="text" id="lead-qr-input-${escapeHtml(c.id)}" required placeholder="Digite uma mensagem para enviar direto no WhatsApp..." class="zv-input py-2 text-xs bg-white flex-1">
                      <button type="submit" id="lead-qr-btn-${escapeHtml(c.id)}" class="zv-btn-primary px-4 py-2 text-xs shrink-0 flex items-center gap-1">
                        <i data-lucide="send" class="w-3.5 h-3.5"></i> Enviar
                      </button>
                    </div>
                  </form>
                ` : ''}
              </div>

              <div class="px-4 py-3 bg-slate-50 border-t border-slate-100 flex flex-wrap items-center justify-between gap-2">
                <button type="button" onclick="convertLeadToOrder('${safeConvId}')" class="zv-btn-primary px-3.5 py-2 text-xs flex items-center gap-1.5">
                  <i data-lucide="shopping-bag" class="w-3.5 h-3.5"></i>
                  <span>Virar Pedido!</span>
                </button>
                <div class="flex items-center gap-1.5 flex-wrap">
                  <button type="button" onclick="toggleLeadQuickReply('${safeConvId}')" class="zv-btn-soft px-3 py-2 text-xs flex items-center gap-1">
                    <i data-lucide="zap" class="w-3.5 h-3.5"></i>
                    <span>${isQuickOpen ? 'Fechar Envio' : 'Mensagem Rápida'}</span>
                  </button>
                  <button type="button" onclick="openConversationFromModal('${safeConvId}')" class="px-3 py-2 rounded-xl bg-white border border-emerald-200 hover:bg-emerald-50 text-emerald-800 text-xs font-extrabold flex items-center gap-1 cursor-pointer transition">
                    <i data-lucide="message-circle" class="w-3.5 h-3.5"></i>
                    <span>Abrir Chat</span>
                  </button>
                </div>
              </div>
            </div>
          `;
        }).join('');

    body.innerHTML = `
      <div class="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2">
        ${funnelTabs.map(t => {
          const isAct = kpiLeadsFilter === t.key;
          return `
            <button type="button" onclick="setKpiLeadsFilter('${t.key}')" class="p-2.5 rounded-2xl border text-left cursor-pointer transition ${isAct ? t.activeCls : t.idleCls}">
              <div class="flex items-center justify-between gap-1">
                <span class="text-[11px] font-extrabold truncate">${t.icon} ${t.title}</span>
                <span class="text-sm font-extrabold shrink-0">${t.count}</span>
              </div>
              <span class="text-[10px] ${isAct ? 'text-white/90' : 'text-slate-500'} font-semibold block mt-0.5 truncate">${t.sub}</span>
            </button>
          `;
        }).join('')}
      </div>

      <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
        <div class="relative flex-1">
          <i data-lucide="search" class="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2"></i>
          <input type="text" id="kpi-modal-search-input" value="${escapeHtml(kpiModalSearch)}" oninput="setKpiModalSearch(this.value)" placeholder="Buscar lead por nome, WhatsApp ou assunto..." class="zv-input py-2.5 pl-9 text-xs bg-white">
        </div>
        <button type="button" onclick="closeKpiModal(); switchTab('orders');" class="px-3.5 py-2.5 rounded-xl bg-emerald-50 hover:bg-emerald-100 border border-emerald-200 text-emerald-800 text-xs font-extrabold flex items-center justify-center gap-1.5 shrink-0 cursor-pointer transition">
          <i data-lucide="shopping-bag" class="w-4 h-4"></i>
          <span>Pedidos Fechados (${ordersCount})</span>
        </button>
      </div>

      <div id="kpi-modal-results-list" class="space-y-3">${listHtml}</div>
    `;

    footer.innerHTML = `
      <span class="text-[11px] font-semibold text-slate-500">💡 Dica: clique em <strong>Virar Pedido!</strong> para mover o cliente direto para a aba Pedidos.</span>
      <div class="flex items-center gap-2">
        <button type="button" onclick="closeKpiModal(); switchTab('crm');" class="zv-btn-soft px-3.5 py-2 text-xs">Ver Agenda & Leads</button>
        <button type="button" onclick="closeKpiModal()" class="px-4 py-2 rounded-xl bg-slate-900 text-white text-xs font-extrabold cursor-pointer">Fechar</button>
      </div>
    `;
  }

  // -------------------------------------------------------------------------
  // 2. MENSAGENS RESPONDIDAS (SEPARANDO IA VS HUMANO)
  // -------------------------------------------------------------------------
  else if (activeKpiModalType === 'messages') {
    const aiConvs = (ws.conversations || [])
      .filter(c => (c.messages || []).some(m => m.sender === 'assistant'))
      .sort((a, b) => new Date(b.lastMessageAt || 0) - new Date(a.lastMessageAt || 0));

    let totalAiReplies = 0;
    let totalHumanReplies = 0;
    for (const c of aiConvs) {
      for (const m of (c.messages || [])) {
        if (m.sender !== 'assistant') continue;
        if (m.by === 'human' || m.by === 'owner' || m.by === 'manual') totalHumanReplies += 1;
        else totalAiReplies += 1;
      }
    }
    const totalAnswered = Number(ws.stats?.messagesAnswered || 0);
    const botPaused = Boolean(ws.botPaused);

    header.className = 'px-5 sm:px-6 py-4 sm:py-5 bg-gradient-to-r from-emerald-600 via-emerald-600 to-green-600 text-white flex items-center justify-between gap-3 shrink-0';
    iconWrap.innerHTML = '<i data-lucide="message-square-check" class="w-6 h-6 text-white"></i>';
    titleEl.textContent = 'Atendimentos Respondidos';
    badgeEl.textContent = `${totalAiReplies} IA • ${totalHumanReplies} Humano`;
    subEl.textContent = 'Acompanhe o que a IA respondeu automaticamente e o que você respondeu manualmente.';

    const filtered = aiConvs.filter(c => {
      if (!q) return true;
      return matchesSearchTokens([
        c.customerName,
        c.customerPhone,
        ...(c.messages || []).map(m => m?.text)
      ], q, [c.customerPhone]);
    });

    const cardsHtml = filtered.length === 0
      ? `
        <div class="bg-white rounded-2xl border border-dashed border-emerald-200 p-8 text-center space-y-2.5">
          <p class="text-sm font-extrabold text-slate-800">${q ? 'Nenhuma conversa encontrada.' : 'Nenhuma conversa respondida ainda.'}</p>
          <p class="text-xs text-slate-500">Assim que um cliente chamar no WhatsApp (ou no Simulador), cada pergunta e resposta aparece aqui!</p>
          <button type="button" onclick="closeKpiModal(); switchTab('ai');" class="zv-btn-primary px-4 py-2 text-xs mt-1">🧪 Testar IA Agora</button>
        </div>
      `
      : filtered.slice(0, 50).map(c => {
          const msgs = c.messages || [];
          const lastAiIdx = [...msgs].reverse().findIndex(m => m.sender === 'assistant');
          const aiMsg = lastAiIdx >= 0 ? msgs[msgs.length - 1 - lastAiIdx] : null;
          const prevCustomerMsg = lastAiIdx >= 0
            ? msgs.slice(0, msgs.length - 1 - lastAiIdx).reverse().find(m => m.sender === 'customer')
            : msgs.find(m => m.sender === 'customer');
          const aiCount = msgs.filter(m => m.sender === 'assistant' && !(m.by === 'human' || m.by === 'owner' || m.by === 'manual')).length;
          const humanCount = msgs.filter(m => m.sender === 'assistant' && (m.by === 'human' || m.by === 'owner' || m.by === 'manual')).length;
          const phoneFormatted = formatBrPhoneMask(c.customerPhone || '') || c.customerPhone || '';
          const statusTag = c.leadStatus === 'pedido'
            ? '<span class="text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-800">🛍️ Pedido</span>'
            : (c.leadStatus === 'quente'
              ? '<span class="text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-orange-100 text-orange-700">🔥 Quente</span>'
              : '<span class="text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-slate-100 text-slate-600">💬 Lead</span>');
          const prodThumb = aiMsg?.productCards?.[0]?.imageUrl || aiMsg?.productCard?.imageUrl || '';
          const replyBreakdown = [aiCount ? `${aiCount} IA` : '', humanCount ? `${humanCount} Humano` : ''].filter(Boolean).join(' + ') || '0';

          return `
            <div class="bg-white rounded-2xl border border-emerald-100 p-4 space-y-2.5 hover:shadow-sm transition">
              <div class="flex items-center justify-between gap-2">
                <div class="flex items-center gap-2.5 min-w-0">
                  <div class="w-9 h-9 rounded-full bg-emerald-100 text-emerald-800 text-xs font-extrabold flex items-center justify-center shrink-0">${escapeHtml(getInitials(c.customerName))}</div>
                  <div class="min-w-0">
                    <div class="flex items-center gap-1.5 flex-wrap">
                      <span class="text-sm font-extrabold text-slate-900 truncate">${escapeHtml(c.customerName || 'Cliente')}</span>
                      ${statusTag}
                    </div>
                    <span class="text-[11px] text-slate-500 font-semibold">${phoneFormatted ? `📱 ${escapeHtml(phoneFormatted)} • ` : ''}${replyBreakdown} • ${formatRelativeTimeBr(c.lastMessageAt)}</span>
                  </div>
                </div>
                <button type="button" onclick="openConversationFromModal('${escJsAttr(c.id)}')" class="zv-btn-soft px-3 py-1.5 text-xs shrink-0 flex items-center gap-1">
                  <i data-lucide="message-circle" class="w-3.5 h-3.5"></i> Abrir
                </button>
              </div>
              <div class="space-y-2 text-xs">
                ${prevCustomerMsg ? `
                  <div class="p-2.5 rounded-xl bg-slate-50 border border-slate-200/80 text-slate-700">
                    <span class="text-[10px] font-extrabold uppercase text-slate-400 block mb-0.5">Cliente perguntou:</span>
                    <p class="line-clamp-2">${prevCustomerMsg.isAudio ? '🎙️ ' : ''}${escapeHtml(prevCustomerMsg.isAudio ? cleanAudioDisplayText(prevCustomerMsg.text || '') : (prevCustomerMsg.text || ''))}</p>
                  </div>
                ` : ''}
                ${aiMsg ? `
                  <div class="p-2.5 rounded-xl bg-emerald-50/70 border border-emerald-200/70 text-emerald-950 flex items-start gap-2.5">
                    ${prodThumb ? `<img src="${escapeHtml(prodThumb)}" class="w-11 h-11 rounded-lg object-contain bg-white border border-emerald-200 shrink-0">` : ''}
                    <div class="min-w-0 flex-1">
                      <span class="text-[10px] font-extrabold uppercase text-emerald-700 block mb-0.5">${(aiMsg.by === 'human' || aiMsg.by === 'owner' || aiMsg.by === 'manual') ? '👤 Você respondeu:' : '🤖 IA respondeu:'}</span>
                      <p class="whitespace-pre-line line-clamp-3 leading-snug">${escapeHtml(aiMsg.text || '')}</p>
                    </div>
                  </div>
                ` : ''}
              </div>
            </div>
          `;
        }).join('');

    body.innerHTML = `
      <div class="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
        <div class="bg-white rounded-2xl border border-emerald-100 p-3">
          <span class="text-[10px] font-bold uppercase text-slate-500">Histórico Total</span>
          <p class="text-2xl font-extrabold text-emerald-700 mt-0.5">${totalAnswered}</p>
          <span class="text-[10px] font-semibold text-slate-400 block">Acumulado</span>
        </div>
        <div class="bg-white rounded-2xl border border-emerald-100 p-3">
          <span class="text-[10px] font-bold uppercase text-emerald-700">🤖 IA (ativos)</span>
          <p class="text-2xl font-extrabold text-emerald-800 mt-0.5">${totalAiReplies}</p>
          <span class="text-[10px] font-semibold text-slate-400 block">Chats abertos</span>
        </div>
        <div class="bg-white rounded-2xl border border-slate-200 p-3">
          <span class="text-[10px] font-bold uppercase text-slate-500">👤 Humano (ativos)</span>
          <p class="text-2xl font-extrabold text-slate-800 mt-0.5">${totalHumanReplies}</p>
          <span class="text-[10px] font-semibold text-slate-400 block">Chats abertos</span>
        </div>
        <div class="rounded-2xl border ${botPaused ? 'border-amber-300 bg-amber-50/70' : 'border-emerald-200 bg-emerald-50/50'} p-3 flex items-center justify-between gap-2">
          <div>
            <span class="text-[10px] font-bold uppercase text-slate-500">Robô</span>
            <p class="text-xs font-extrabold ${botPaused ? 'text-amber-800' : 'text-emerald-700'} mt-0.5">${botPaused ? '⏸️ Pausado' : '🟢 Ativo'}</p>
          </div>
          <button type="button" onclick="toggleGlobalBotPause()" class="px-2 py-1 rounded-lg ${botPaused ? 'bg-emerald-600 text-white' : 'bg-amber-100 text-amber-900'} text-[10px] font-extrabold cursor-pointer">${botPaused ? 'Retomar' : 'Pausar'}</button>
        </div>
      </div>

      <div class="relative">
        <i data-lucide="search" class="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2"></i>
        <input type="text" id="kpi-modal-search-input" value="${escapeHtml(kpiModalSearch)}" oninput="setKpiModalSearch(this.value)" placeholder="Buscar por cliente ou texto da resposta..." class="zv-input py-2.5 pl-9 text-xs bg-white">
      </div>

      <div class="space-y-3">${cardsHtml}</div>
    `;

    footer.innerHTML = `
      <span class="text-[11px] font-semibold text-slate-500">${filtered.length > 50 ? `Mostrando 50 de ${filtered.length} conversas.` : `Mostrando ${filtered.length} conversa(s).`}</span>
      <div class="flex items-center gap-2">
        <button type="button" onclick="closeKpiModal(); switchTab('chat');" class="zv-btn-soft px-3.5 py-2 text-xs">Abrir WhatsApp Web</button>
        <button type="button" onclick="closeKpiModal()" class="px-4 py-2 rounded-xl bg-slate-900 text-white text-xs font-extrabold cursor-pointer">Fechar</button>
      </div>
    `;
  }

  // -------------------------------------------------------------------------
  // 3. ÁUDIOS LIDOS (GROQ WHISPER)
  // -------------------------------------------------------------------------
  else if (activeKpiModalType === 'audios') {
    const audioEntries = [];
    let untranscribedCount = 0;
    for (const c of (ws.conversations || [])) {
      const msgs = c.messages || [];
      msgs.forEach((m, idx) => {
        if (m.isAudio && !isAudioTranscribed(m)) {
          untranscribedCount += 1;
          return;
        }
        if (isAudioTranscribed(m)) {
          const nextReply = msgs.slice(idx + 1).find(x => x.sender === 'assistant');
          const rawTranscript = m.audioTranscript || m.text || '(Áudio transcrito)';
          audioEntries.push({
            convId: c.id,
            customerName: c.customerName || 'Cliente',
            customerPhone: c.customerPhone || '',
            transcript: cleanAudioDisplayText(rawTranscript),
            reply: nextReply?.text || '',
            timestamp: m.timestamp || c.lastMessageAt
          });
        }
      });
    }
    audioEntries.sort((a, b) => new Date(b.timestamp || 0) - new Date(a.timestamp || 0));

    const rawStatAudios = Number(ws.stats?.audiosTranscribed || 0);
    const totalAudios = untranscribedCount > 0 ? audioEntries.length : Math.max(rawStatAudios, audioEntries.length);
    const audioEnabled = Boolean(ws.automations?.audioSecretary?.enabled);

    header.className = 'px-5 sm:px-6 py-4 sm:py-5 bg-gradient-to-r from-teal-600 via-emerald-600 to-green-600 text-white flex items-center justify-between gap-3 shrink-0';
    iconWrap.innerHTML = '<i data-lucide="mic" class="w-6 h-6 text-white"></i>';
    titleEl.textContent = 'Áudios Ouvidos & Transcritos';
    badgeEl.textContent = rawStatAudios !== audioEntries.length
      ? `${audioEntries.length} ativos • ${rawStatAudios} histórico`
      : `${audioEntries.length} áudio(s) transcrito(s)`;
    subEl.textContent = 'Veja exatamente o que seus clientes falaram por áudio e como a IA respondeu na hora.';

    const filtered = audioEntries.filter(a => {
      if (!q) return true;
      return matchesSearchTokens([
        a.customerName,
        a.customerPhone,
        a.transcript
      ], q, [a.customerPhone]);
    });

    const listHtml = filtered.length === 0
      ? `
        <div class="bg-white rounded-2xl border border-dashed border-emerald-200 p-8 text-center space-y-3">
          <div class="w-14 h-14 rounded-2xl bg-emerald-50 border border-emerald-200 text-emerald-600 flex items-center justify-center mx-auto">
            <i data-lucide="mic" class="w-7 h-7"></i>
          </div>
          <h4 class="text-base font-extrabold text-slate-900">${q ? 'Nenhum áudio encontrado nessa busca.' : 'Nenhuma transcrição salva nas conversas ativas.'}</h4>
          <p class="text-xs text-slate-500 max-w-md mx-auto">
            Quando um cliente mandar áudio no WhatsApp, a Secretária IA transcreve automaticamente para texto e responde na hora!${untranscribedCount > 0 ? ` (${untranscribedCount} áudio(s) recebido(s) sem transcrição não são contabilizados aqui.)` : ''}
          </p>
          <button type="button" onclick="closeKpiModal(); switchTab('ai');" class="zv-btn-primary px-4 py-2 text-xs">🎙️ Testar Áudio no Simulador</button>
        </div>
      `
      : filtered.map(a => {
          const phoneFormatted = formatBrPhoneMask(a.customerPhone || '') || a.customerPhone || '';
          return `
            <div class="bg-white rounded-2xl border border-emerald-100 p-4 space-y-2.5">
              <div class="flex items-center justify-between gap-2">
                <div class="flex items-center gap-2.5 min-w-0">
                  <div class="w-9 h-9 rounded-xl bg-teal-50 border border-teal-200 text-teal-700 flex items-center justify-center shrink-0">
                    <i data-lucide="audio-lines" class="w-4 h-4"></i>
                  </div>
                  <div class="min-w-0">
                    <span class="text-sm font-extrabold text-slate-900 block truncate">${escapeHtml(a.customerName)}</span>
                    <span class="text-[11px] text-slate-500 font-semibold">${phoneFormatted ? `📱 ${escapeHtml(phoneFormatted)} • ` : ''}${formatRelativeTimeBr(a.timestamp)}</span>
                  </div>
                </div>
                <button type="button" onclick="openConversationFromModal('${escJsAttr(a.convId)}')" class="zv-btn-soft px-3 py-1.5 text-xs shrink-0">Abrir Chat</button>
              </div>
              <div class="p-3 rounded-xl bg-teal-50/70 border border-teal-200/70 text-xs text-teal-950">
                <span class="text-[10px] font-extrabold uppercase tracking-wider text-teal-700 block mb-0.5">🎙️ Transcrição do Áudio do Cliente:</span>
                <p class="font-semibold italic leading-relaxed">"${escapeHtml(a.transcript)}"</p>
              </div>
              ${a.reply ? `
                <div class="p-3 rounded-xl bg-emerald-50/60 border border-emerald-100 text-xs text-slate-700">
                  <span class="text-[10px] font-extrabold uppercase tracking-wider text-emerald-700 block mb-0.5">🤖 Resposta da IA:</span>
                  <p class="whitespace-pre-line line-clamp-3 leading-snug">${escapeHtml(a.reply)}</p>
                </div>
              ` : ''}
            </div>
          `;
        }).join('');

    body.innerHTML = `
      <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <div class="bg-white rounded-2xl border border-emerald-100 p-3.5">
          <span class="text-[11px] font-bold text-slate-500">Nas conversas abertas</span>
          <p class="text-2xl font-extrabold text-teal-700 mt-0.5">${audioEntries.length}</p>
          ${rawStatAudios !== audioEntries.length ? `<span class="text-[10px] font-semibold text-slate-500 block">Histórico acumulado: ${rawStatAudios}</span>` : ''}
          ${untranscribedCount > 0 ? `<span class="text-[10px] font-semibold text-slate-400 block">${untranscribedCount} áudio(s) sem transcrição excluído(s)</span>` : ''}
        </div>
        <div class="bg-white rounded-2xl border border-emerald-100 p-3.5 flex items-center justify-between gap-2">
          <div>
            <span class="text-[11px] font-bold text-slate-500">Secretária de Áudios</span>
            <p class="text-sm font-extrabold ${audioEnabled ? 'text-emerald-700' : 'text-amber-700'} mt-0.5">${audioEnabled ? '🟢 Ligada e ouvindo' : '⏸️ Desligada'}</p>
          </div>
          <span class="px-2.5 py-1 rounded-full text-[10px] font-extrabold bg-emerald-50 text-emerald-700 border border-emerald-200">Português BR</span>
        </div>
      </div>

      ${audioEntries.length > 0 ? `
        <div class="relative">
          <i data-lucide="search" class="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2"></i>
          <input type="text" id="kpi-modal-search-input" value="${escapeHtml(kpiModalSearch)}" oninput="setKpiModalSearch(this.value)" placeholder="Buscar por cliente ou palavra falada no áudio..." class="zv-input py-2.5 pl-9 text-xs bg-white">
        </div>
      ` : ''}

      <div class="space-y-3">${listHtml}</div>
    `;

    footer.innerHTML = `
      <span class="text-[11px] font-semibold text-slate-500">Transcrição automática em português ativa.</span>
      <div class="flex items-center gap-2">
        <button type="button" onclick="closeKpiModal(); switchTab('ai');" class="zv-btn-soft px-3.5 py-2 text-xs">Testar Microfone</button>
        <button type="button" onclick="closeKpiModal()" class="px-4 py-2 rounded-xl bg-slate-900 text-white text-xs font-extrabold cursor-pointer">Fechar</button>
      </div>
    `;
  }

  // -------------------------------------------------------------------------
  // 4. AGENDAMENTOS NA AGENDA (ORDEM CRONOLÓGICA)
  // -------------------------------------------------------------------------
  else if (activeKpiModalType === 'appointments') {
    const list = sortAppointmentsChronologically(ws.appointments || []);
    const remindedCount = list.filter(a => a.reminderSent).length;
    const pendingCount = list.length - remindedCount;

    header.className = 'px-5 sm:px-6 py-4 sm:py-5 bg-gradient-to-r from-emerald-600 via-teal-600 to-emerald-700 text-white flex items-center justify-between gap-3 shrink-0';
    iconWrap.innerHTML = '<i data-lucide="calendar-check" class="w-6 h-6 text-white"></i>';
    titleEl.textContent = 'Agenda de Horários';
    badgeEl.textContent = `${list.length} horário(s)`;
    subEl.textContent = 'Agendamentos em ordem cronológica — envie lembretes com 1 clique!';

    const listHtml = list.length === 0
      ? `
        <div class="bg-white rounded-2xl border border-dashed border-emerald-200 p-8 text-center space-y-2.5">
          <div class="w-14 h-14 rounded-2xl bg-emerald-50 border border-emerald-200 text-emerald-600 flex items-center justify-center mx-auto">
            <i data-lucide="calendar-plus" class="w-7 h-7"></i>
          </div>
          <h4 class="text-base font-extrabold text-slate-900">Sua agenda está livre!</h4>
          <p class="text-xs text-slate-500 max-w-md mx-auto">Clique em <strong>+ Novo Horário Rápido</strong> acima ou peça à IA no WhatsApp para agendar um atendimento.</p>
        </div>
      `
      : list.map(a => {
          const phoneFormatted = formatBrPhoneMask(a.customerPhone || '') || a.customerPhone || '';
          return `
            <div class="bg-white rounded-2xl border border-emerald-100 p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 hover:shadow-sm transition">
              <div class="flex items-start gap-3 min-w-0">
                <div class="px-3 py-2 rounded-xl bg-emerald-50 border border-emerald-200 text-center shrink-0 min-w-[76px]">
                  <span class="block text-[10px] font-extrabold text-emerald-700 uppercase">${escapeHtml(formatDateBr(a.date))}</span>
                  <span class="block text-base font-extrabold text-emerald-900 leading-tight">${escapeHtml(a.time || '--:--')}</span>
                </div>
                <div class="min-w-0">
                  <div class="flex items-center gap-2 flex-wrap">
                    <span class="text-sm sm:text-base font-extrabold text-slate-900 truncate">${escapeHtml(a.customerName)}</span>
                    <span class="text-[10px] font-extrabold px-2.5 py-0.5 rounded-full ${a.reminderSent ? 'bg-emerald-100 text-emerald-800' : 'bg-amber-100 text-amber-800'}">
                      ${a.reminderSent ? '✓ Lembrado no Whats' : 'Confirmado'}
                    </span>
                  </div>
                  <p class="text-xs text-slate-600 font-semibold mt-0.5">${escapeHtml(a.service || 'Atendimento')}</p>
                  ${phoneFormatted ? `<span class="text-[11px] font-bold text-emerald-700">📱 ${escapeHtml(phoneFormatted)}</span>` : ''}
                </div>
              </div>
              <div class="flex items-center gap-1.5 shrink-0">
                <button type="button" onclick="sendAppointmentReminder('${escJsAttr(a.id)}', this)" class="zv-btn-soft px-3 py-2 text-xs flex items-center gap-1">
                  <i data-lucide="bell-ring" class="w-3.5 h-3.5"></i> Lembrar
                </button>
                <button type="button" onclick="deleteAppointment('${escJsAttr(a.id)}')" title="Remover agendamento" class="p-2 rounded-xl text-slate-400 hover:text-rose-600 hover:bg-rose-50 cursor-pointer">
                  <i data-lucide="trash-2" class="w-4 h-4"></i>
                </button>
              </div>
            </div>
          `;
        }).join('');

    body.innerHTML = `
      <div class="grid grid-cols-3 gap-2.5 sm:gap-3">
        <div class="bg-white rounded-2xl border border-emerald-100 p-3">
          <span class="text-[11px] font-bold text-slate-500">Total</span>
          <p class="text-xl sm:text-2xl font-extrabold text-slate-900">${list.length}</p>
        </div>
        <div class="bg-white rounded-2xl border border-amber-200 p-3">
          <span class="text-[11px] font-bold text-amber-700">Aguardando Lembrete</span>
          <p class="text-xl sm:text-2xl font-extrabold text-amber-600">${pendingCount}</p>
        </div>
        <div class="bg-white rounded-2xl border border-emerald-200 p-3">
          <span class="text-[11px] font-bold text-emerald-700">Já Lembrados</span>
          <p class="text-xl sm:text-2xl font-extrabold text-emerald-700">${remindedCount}</p>
        </div>
      </div>

      <div class="flex justify-end">
        <button type="button" onclick="toggleKpiApptForm()" class="zv-btn-primary px-4 py-2 text-xs flex items-center gap-1.5">
          <i data-lucide="${kpiApptFormOpen ? 'minus' : 'plus'}" class="w-4 h-4"></i>
          <span>${kpiApptFormOpen ? 'Fechar Formulário' : 'Novo Horário Rápido'}</span>
        </button>
      </div>

      ${kpiApptFormOpen ? `
        <form onsubmit="submitKpiQuickAppointment(event)" class="bg-white rounded-2xl border-2 border-emerald-200 p-4 space-y-2.5 animate-fadeIn">
          <span class="text-xs font-extrabold text-emerald-900 block">📅 Agendar Novo Horário</span>
          <div class="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
            <input type="text" id="kpi-appt-name" required placeholder="Nome do cliente *" class="zv-input py-2 text-xs">
            <input type="tel" id="kpi-appt-phone" maxlength="20" placeholder="WhatsApp com DDD" class="zv-input py-2 text-xs">
          </div>
          <div class="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
            <input type="text" id="kpi-appt-service" list="products-datalist" placeholder="Serviço / Produto" class="zv-input py-2 text-xs">
            <input type="date" id="kpi-appt-date" required value="${getTodayIsoDate()}" class="zv-input py-2 text-xs">
            <input type="time" id="kpi-appt-time" required value="14:00" class="zv-input py-2 text-xs">
          </div>
          <button type="submit" id="kpi-appt-submit-btn" class="zv-btn-primary w-full py-2.5 text-xs">Salvar na Agenda ✓</button>
        </form>
      ` : ''}

      <div class="space-y-2.5">${listHtml}</div>
    `;

    footer.innerHTML = `
      <span class="text-[11px] font-semibold text-slate-500">Lembretes automáticos reduzem faltas em até 60%.</span>
      <div class="flex items-center gap-2">
        <button type="button" onclick="closeKpiModal(); switchTab('crm');" class="zv-btn-soft px-3.5 py-2 text-xs">Ir para Agenda Completa</button>
        <button type="button" onclick="closeKpiModal()" class="px-4 py-2 rounded-xl bg-slate-900 text-white text-xs font-extrabold cursor-pointer">Fechar</button>
      </div>
    `;
  }

  // -------------------------------------------------------------------------
  // 5. PIX RECUPERADOS / CARRINHO ABANDONADO
  // -------------------------------------------------------------------------
  else if (activeKpiModalType === 'recoveries') {
    const list = [...(ws.recoveries || [])].sort(
      (a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0)
    );
    const totalSent = Number(ws.stats?.recoveriesSent || 0);
    const recoveredCount = list.filter(r => r.status === 'recuperado').length;
    const waitingCount = list.filter(r => r.status !== 'recuperado').length;

    header.className = 'px-5 sm:px-6 py-4 sm:py-5 bg-gradient-to-r from-emerald-700 via-emerald-600 to-lime-600 text-white flex items-center justify-between gap-3 shrink-0';
    iconWrap.innerHTML = '<i data-lucide="banknote" class="w-6 h-6 text-white"></i>';
    titleEl.textContent = 'Pix & Vendas Recuperadas';
    badgeEl.textContent = `${totalSent} disparo(s)`;
    subEl.textContent = 'Acompanhe clientes com Pix pendente ou carrinho abandonado que o robô chamou no WhatsApp.';

    const listHtml = list.length === 0
      ? `
        <div class="bg-white rounded-2xl border border-dashed border-emerald-200 p-8 text-center space-y-3">
          <div class="w-14 h-14 rounded-2xl bg-emerald-50 border border-emerald-200 text-emerald-600 flex items-center justify-center mx-auto">
            <i data-lucide="banknote" class="w-7 h-7"></i>
          </div>
          <h4 class="text-base font-extrabold text-slate-900">Nenhuma recuperação disparada ainda!</h4>
          <p class="text-xs text-slate-500 max-w-md mx-auto">
            Conecte seu Webhook da Kiwify/Hotmart ou lance um Pix pendente manualmente na aba <strong>Pix & n8n</strong> para trazer vendas de volta automaticamente.
          </p>
          <button type="button" onclick="closeKpiModal(); switchTab('recovery');" class="zv-btn-primary px-4 py-2 text-xs">💵 Abrir Recuperador de Pix</button>
        </div>
      `
      : list.map(r => {
          const phoneFormatted = formatBrPhoneMask(r.customerPhone || '') || r.customerPhone || '';
          const badge = r.status === 'recuperado'
            ? '<span class="text-[10px] font-extrabold bg-emerald-600 text-white px-2.5 py-0.5 rounded-full">💰 Pago / Recuperado!</span>'
            : (r.status === 'enviado'
              ? '<span class="text-[10px] font-extrabold bg-emerald-100 text-emerald-800 px-2.5 py-0.5 rounded-full">✓ Mensagem Enviada</span>'
              : (r.status === 'falha_envio'
                ? '<span class="text-[10px] font-extrabold bg-rose-100 text-rose-800 px-2.5 py-0.5 rounded-full">⚠ Falha no envio</span>'
                : '<span class="text-[10px] font-extrabold bg-amber-100 text-amber-800 px-2.5 py-0.5 rounded-full">⏳ Agendado</span>'));
          return `
            <div class="bg-white rounded-2xl border border-emerald-100 p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div class="space-y-1 min-w-0">
                <div class="flex items-center gap-2 flex-wrap">
                  <span class="text-sm font-extrabold text-slate-900">${escapeHtml(r.customerName)}</span>
                  ${badge}
                  <span class="text-[10px] font-bold text-slate-400">${escapeHtml(r.platform || 'Painel')}</span>
                </div>
                <p class="text-xs text-slate-700 font-semibold">${escapeHtml(r.product || 'Pedido')}${r.value ? ` • <strong class="text-emerald-700">${escapeHtml(formatBrPriceLabel(r.value, r.value))}</strong>` : ''}</p>
                <span class="text-[11px] text-emerald-700 font-bold block">📱 ${escapeHtml(phoneFormatted)} • ${formatRelativeTimeBr(r.createdAt)}</span>
              </div>
              <div class="flex items-center gap-1.5 shrink-0">
                ${r.status !== 'recuperado' ? `
                  <button type="button" onclick="markRecovered('${escJsAttr(r.id)}')" class="zv-btn-primary px-3.5 py-2 text-xs">Marcar Pago ✓</button>
                ` : '<span class="text-xs font-extrabold text-emerald-600">✅ Concluído</span>'}
                <button type="button" onclick="deleteRecovery('${escJsAttr(r.id)}')" title="Excluir recuperação" class="p-2 rounded-xl text-slate-400 hover:text-rose-600 hover:bg-rose-50 cursor-pointer">
                  <i data-lucide="trash-2" class="w-4 h-4"></i>
                </button>
              </div>
            </div>
          `;
        }).join('');

    body.innerHTML = `
      <div class="grid grid-cols-3 gap-2.5 sm:gap-3">
        <div class="bg-white rounded-2xl border border-emerald-100 p-3">
          <span class="text-[11px] font-bold text-slate-500">Disparos Feitos</span>
          <p class="text-xl sm:text-2xl font-extrabold text-slate-900">${totalSent}</p>
        </div>
        <div class="bg-white rounded-2xl border border-emerald-200 p-3">
          <span class="text-[11px] font-bold text-emerald-700">Recuperados 💰</span>
          <p class="text-xl sm:text-2xl font-extrabold text-emerald-700">${recoveredCount}</p>
        </div>
        <div class="bg-white rounded-2xl border border-amber-200 p-3">
          <span class="text-[11px] font-bold text-amber-700">Aguardando</span>
          <p class="text-xl sm:text-2xl font-extrabold text-amber-600">${waitingCount}</p>
        </div>
      </div>

      <div class="space-y-2.5">${listHtml}</div>
    `;

    footer.innerHTML = `
      <span class="text-[11px] font-semibold text-slate-500">Compatível com Kiwify, Hotmart, Kirvano, Shopify e disparos manuais.</span>
      <div class="flex items-center gap-2">
        <button type="button" onclick="closeKpiModal(); switchTab('recovery');" class="zv-btn-soft px-3.5 py-2 text-xs">Novo Disparo / Webhook</button>
        <button type="button" onclick="closeKpiModal()" class="px-4 py-2 rounded-xl bg-slate-900 text-white text-xs font-extrabold cursor-pointer">Fechar</button>
      </div>
    `;
  }

  // -------------------------------------------------------------------------
  // 6. PEDIDOS (RESUMO RÁPIDO COM 1 CLIQUE PARA AVANÇAR FILA)
  // -------------------------------------------------------------------------
  else if (activeKpiModalType === 'orders') {
    const allOrders = [...(ws.orders || [])].sort(
      (a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0)
    );
    const activeOrders = allOrders.filter(o => ['novo', 'preparando', 'saiu_entrega'].includes(o.status));
    const doneOrders = allOrders.filter(o => o.status === 'concluido');
    const totalRev = allOrders.filter(o => o.status !== 'cancelado').reduce((s, o) => s + Number(o.total || 0), 0);
    const autoNotify = Boolean(document.getElementById('orders-auto-notify-wa')?.checked);

    header.className = 'px-5 sm:px-6 py-4 sm:py-5 bg-gradient-to-r from-emerald-600 via-emerald-600 to-green-700 text-white flex items-center justify-between gap-3 shrink-0';
    iconWrap.innerHTML = '<i data-lucide="shopping-bag" class="w-6 h-6 text-white"></i>';
    titleEl.textContent = 'Resumo Rápido de Pedidos';
    badgeEl.textContent = `${activeOrders.length} em andamento`;
    subEl.textContent = `Aviso automático no WhatsApp: ${autoNotify ? 'LIGADO' : 'DESLIGADO'} • Avance a etapa ou abra a Central Completa.`;

    const listHtml = allOrders.length === 0
      ? `
        <div class="bg-white rounded-2xl border border-dashed border-emerald-200 p-8 text-center space-y-3">
          <div class="w-14 h-14 rounded-2xl bg-emerald-50 border border-emerald-200 text-emerald-600 flex items-center justify-center mx-auto">
            <i data-lucide="shopping-bag" class="w-7 h-7"></i>
          </div>
          <h4 class="text-base font-extrabold text-slate-900">Nenhum pedido registrado ainda!</h4>
          <p class="text-xs text-slate-500 max-w-md mx-auto">
            Quando um cliente pedir algo no WhatsApp (ou no Simulador), a comanda aparece automaticamente aqui separada dos Leads!
          </p>
          <div class="flex flex-wrap items-center justify-center gap-2 pt-1">
            <button type="button" onclick="closeKpiModal(); openOrderModal();" class="zv-btn-primary px-4 py-2 text-xs">+ Novo Pedido Manual</button>
            <button type="button" onclick="closeKpiModal(); switchTab('ai');" class="zv-btn-soft px-4 py-2 text-xs">🧪 Testar Pedido na IA</button>
          </div>
        </div>
      `
      : allOrders.slice(0, 25).map(o => {
          const meta = ORDER_STATUS_META[o.status] || ORDER_STATUS_META.novo;
          const numStr = `#${String(o.orderNumber || 1).padStart(3, '0')}`;
          const itemsStr = (o.items || []).map(it => `${it.qty || 1}x ${it.product}`).join(', ');
          const phoneFmt = formatBrPhoneMask(o.customerPhone || '') || o.customerPhone || '';
          const hasPricePending = orderHasPendingPrice(o);
          return `
            <div class="bg-white rounded-2xl border ${hasPricePending ? 'border-amber-300' : 'border-emerald-100'} p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 hover:shadow-sm transition">
              <div class="space-y-1 min-w-0">
                <div class="flex items-center gap-2 flex-wrap">
                  <span class="text-sm font-extrabold text-slate-900">${numStr}</span>
                  <span class="text-[10px] font-extrabold px-2.5 py-0.5 rounded-full ${meta.badgeClass}">${meta.label}</span>
                  ${hasPricePending ? '<span class="text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-amber-100 text-amber-900">⚠️ Pendente preço</span>' : ''}
                  <span class="text-sm font-extrabold text-slate-800 truncate">${escapeHtml(o.customerName || 'Cliente')}</span>
                </div>
                <p class="text-xs text-slate-600 font-semibold">${escapeHtml(itemsStr)} • <strong class="text-emerald-700">${formatBrMoney(o.total)}</strong> (${escapeHtml(o.paymentMethod || 'A combinar')})</p>
                <div class="text-[11px] text-slate-500 flex items-center gap-2 flex-wrap">
                  ${phoneFmt ? `<span class="text-emerald-700 font-bold">📱 ${escapeHtml(phoneFmt)}</span>` : ''}
                  ${o.deliveryAddress ? `<span>📍 ${escapeHtml(o.deliveryAddress)}</span>` : ''}
                  <span>• ${formatRelativeTimeBr(o.createdAt)}</span>
                </div>
              </div>
              <div class="flex items-center gap-1.5 shrink-0 flex-wrap">
                ${meta.nextStatus ? `
                  <button type="button" onclick="updateOrderStatus('${escJsAttr(o.id)}', '${escJsAttr(meta.nextStatus)}', this)" class="zv-btn-primary px-3 py-2 text-xs">${meta.nextLabel}</button>
                ` : ''}
                ${o.customerPhone ? `
                  <button type="button" onclick="notifyOrderWhatsApp('${escJsAttr(o.id)}', this)" title="Avisar no WhatsApp" class="zv-btn-soft px-2.5 py-2 text-xs"><i data-lucide="send" class="w-3.5 h-3.5"></i></button>
                ` : ''}
              </div>
            </div>
          `;
        }).join('');

    body.innerHTML = `
      <div class="grid grid-cols-3 gap-2.5 sm:gap-3">
        <div class="bg-white rounded-2xl border border-amber-200 p-3">
          <span class="text-[11px] font-bold text-amber-700">Em Andamento</span>
          <p class="text-xl sm:text-2xl font-extrabold text-amber-600">${activeOrders.length}</p>
        </div>
        <div class="bg-white rounded-2xl border border-emerald-200 p-3">
          <span class="text-[11px] font-bold text-emerald-700">Concluídos</span>
          <p class="text-xl sm:text-2xl font-extrabold text-emerald-700">${doneOrders.length}</p>
        </div>
        <div class="rounded-2xl border border-emerald-200 bg-emerald-50/40 p-3">
          <span class="text-[11px] font-bold text-emerald-800">Total Vendas</span>
          <p class="text-lg sm:text-xl font-extrabold text-emerald-800">${formatBrMoney(totalRev)}</p>
        </div>
      </div>

      <div class="space-y-2.5">${listHtml}</div>
    `;

    footer.innerHTML = `
      <button type="button" onclick="closeKpiModal(); openOrderModal();" class="zv-btn-soft px-3.5 py-2 text-xs">+ Novo Pedido Manual</button>
      <div class="flex items-center gap-2">
        <button type="button" onclick="closeKpiModal(); switchTab('orders');" class="zv-btn-primary px-4 py-2 text-xs">Abrir Central de Pedidos</button>
        <button type="button" onclick="closeKpiModal()" class="px-4 py-2 rounded-xl bg-slate-900 text-white text-xs font-extrabold cursor-pointer">Fechar</button>
      </div>
    `;
  }

  refreshIcons();
  if (preserveSearchFocus) {
    const sEl = document.getElementById('kpi-modal-search-input');
    if (sEl) {
      sEl.focus();
      const start = Math.min(lastKpiCaretStart ?? sEl.value.length, sEl.value.length);
      const end = Math.min(lastKpiCaretEnd ?? start, sEl.value.length);
      try { sEl.setSelectionRange(start, end); } catch (_) {}
    }
  }
}

document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  if (!document.getElementById('coupon-lightbox')?.classList.contains('hidden')) return closeCouponLightbox();
  if (!document.getElementById('order-modal')?.classList.contains('hidden')) return closeOrderModal();
  if (!document.getElementById('client-debt-modal')?.classList.contains('hidden')) return closeClientDebtModal();
  if (!document.getElementById('clients-import-modal')?.classList.contains('hidden')) return closeClientsImportModal();
  if (!document.getElementById('api-keys-modal')?.classList.contains('hidden')) return closeApiKeysModal();
  if (!document.getElementById('ignored-phones-modal')?.classList.contains('hidden')) return closeIgnoredPhonesModal();
  if (!document.getElementById('send-product-modal')?.classList.contains('hidden')) return closeSendProductModal();
  if (activeKpiModalType) return closeKpiModal();
  if (!document.getElementById('wa-inbox-actions-menu')?.classList.contains('hidden')) {
    document.getElementById('wa-inbox-actions-menu')?.classList.add('hidden');
    document.getElementById('btn-wa-clear-unread')?.setAttribute('aria-expanded', 'false');
    return;
  }
  if (!document.getElementById('clara-chat-drawer')?.classList.contains('hidden')) return closeClaraChat();
});

function countCsvDataRowsPreview(text = '') {
  const clean = String(text || '').replace(/^\uFEFF/, '').trim();
  if (!clean) return { rows: 0, hasHeader: false };
  const lines = clean.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  if (!lines.length) return { rows: 0, hasHeader: false };
  const first = lines[0].toLowerCase();
  const hasHeader = /\b(nome|name|telefone|phone|whatsapp|celular|endereco|cidade|categoria)\b/.test(first);
  const dataCount = Math.max(0, lines.length - (hasHeader ? 1 : 0));
  return { rows: dataCount, hasHeader };
}

function updateCsvImportPreviewFromText(text = '', label = '') {
  const prevEl = document.getElementById('cl-import-preview');
  if (!prevEl) return;
  const trimmed = String(text || '').trim();
  if (!trimmed) {
    prevEl.classList.add('hidden');
    prevEl.textContent = '';
    return;
  }
  const { rows, hasHeader } = countCsvDataRowsPreview(trimmed);
  const capped = rows > 2000 ? ' (limite: 2.000 por vez)' : '';
  prevEl.className = 'p-2.5 rounded-xl bg-sky-50 border border-sky-200 text-xs font-bold text-sky-900';
  prevEl.textContent = `📊 Prévia${label ? ` (${label})` : ''}: ${rows.toLocaleString('pt-BR')} linha(s) de cliente detectada(s)${hasHeader ? ' + cabeçalho' : ''}${capped}.`;
  prevEl.classList.remove('hidden');
}

function setupBillingHandlers() {
  document.getElementById('header-billing-btn')?.addEventListener('click', handleBillingButtonClick);

  document.getElementById('btn-cl-import-template')?.addEventListener('click', () => {
    const csv = [
      'nome;telefone;endereco;cidade;categoria;observacoes',
      'Bar do João;17999990001;Rua Brasil 10;General Salgado/SP;Bar;Atendimento rápido',
      'Restaurante Sol;17999990002;Av Central 200;Auriflama/SP;Restaurante;Cliente VIP'
    ].join('\n');
    const blob = new Blob([`\uFEFF${csv}`], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'modelo_clientes_eternity_arcana.csv';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    showToast('📥 Modelo .csv baixado!');
  });

  document.getElementById('cl-import-csv-text')?.addEventListener('input', (e) => {
    const fileInput = document.getElementById('cl-import-file');
    if (fileInput?.files?.length) return;
    updateCsvImportPreviewFromText(e.target.value, 'texto colado');
  });

  document.getElementById('cl-import-file')?.addEventListener('change', (e) => {
    const file = e.target.files?.[0];
    if (!file) {
      updateCsvImportPreviewFromText(document.getElementById('cl-import-csv-text')?.value || '', 'texto colado');
      return;
    }
    const reader = new FileReader();
    reader.onload = () => updateCsvImportPreviewFromText(String(reader.result || ''), file.name);
    reader.readAsText(file, 'utf-8');
  });

  document.getElementById('clients-import-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = document.getElementById('btn-cl-import-submit');
    const resultEl = document.getElementById('cl-import-result');
    const fileInput = document.getElementById('cl-import-file');
    const csvTextEl = document.getElementById('cl-import-csv-text');
    const csvText = csvTextEl?.value.trim() || '';
    const file = fileInput?.files?.[0] || null;
    if (!file && !csvText) {
      showToast('Selecione um arquivo CSV/TXT ou cole a lista de clientes.', 'warning');
      return;
    }
    if (file && csvText) {
      showToast(`Usando o arquivo "${file.name}" (o texto colado será ignorado).`, 'info');
    }
    try {
      if (btn) btn.disabled = true;
      let res;
      if (file) {
        const fd = new FormData();
        fd.append('file', file);
        res = await apiFetch('/api/clients/import', { method: 'POST', body: fd });
      } else {
        res = await apiFetch('/api/clients/import', {
          method: 'POST',
          body: JSON.stringify({ csv: csvText })
        });
      }
      if (res.workspace) {
        currentWorkspace = res.workspace;
        syncHeaderAndStats();
        renderClients();
        renderActivityFeed();
      }
      if (resultEl) {
        resultEl.className = 'p-3 rounded-xl text-xs font-bold bg-emerald-50 border border-emerald-200 text-emerald-900';
        resultEl.textContent = `✅ Importação concluída! ${res.summary.created} criado(s), ${res.summary.updated} atualizado(s), ${res.summary.skipped} ignorado(s).`;
        resultEl.classList.remove('hidden');
      }
      if (fileInput) fileInput.value = '';
      if (csvTextEl) csvTextEl.value = '';
      updateCsvImportPreviewFromText('');
      showToast(`✅ ${res.summary.created} criados e ${res.summary.updated} atualizados!`);
    } catch (err) {
      if (resultEl) {
        resultEl.className = 'p-3 rounded-xl text-xs font-bold bg-rose-50 border border-rose-200 text-rose-800';
        resultEl.textContent = err.message;
        resultEl.classList.remove('hidden');
      }
    } finally {
      if (btn) btn.disabled = false;
    }
  });

  document.getElementById('api-key-create-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = document.getElementById('btn-api-key-create');
    const label = document.getElementById('api-key-label-input')?.value.trim() || 'Minha Chave API';
    try {
      if (btn) btn.disabled = true;
      const res = await apiFetch('/api/keys', {
        method: 'POST',
        body: JSON.stringify({ label })
      });
      document.getElementById('api-key-created-value').textContent = res.apiKey;
      document.getElementById('api-key-created-box')?.classList.remove('hidden');
      document.getElementById('api-key-label-input').value = '';
      await loadApiKeysList();
      showToast('🔑 Chave de API gerada! Copie e guarde em local seguro.');
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      if (btn) btn.disabled = false;
    }
  });
}

window.openClientsImportModal = function () {
  const resultEl = document.getElementById('cl-import-result');
  if (resultEl) resultEl.classList.add('hidden');
  const prevEl = document.getElementById('cl-import-preview');
  const fileEl = document.getElementById('cl-import-file');
  if (fileEl?.files?.length) {
    const r = new FileReader();
    r.onload = () => updateCsvImportPreviewFromText(String(r.result || ''), fileEl.files[0].name);
    r.readAsText(fileEl.files[0], 'utf-8');
  } else {
    updateCsvImportPreviewFromText(document.getElementById('cl-import-csv-text')?.value || '', 'texto colado');
  }
  if (!fileEl?.files?.length && !(document.getElementById('cl-import-csv-text')?.value || '').trim()) {
    prevEl?.classList.add('hidden');
  }
  document.getElementById('clients-import-modal')?.classList.remove('hidden');
  refreshIcons();
};
window.closeClientsImportModal = function () {
  document.getElementById('clients-import-modal')?.classList.add('hidden');
};

window.openApiKeysModal = async function () {
  document.getElementById('api-key-created-box')?.classList.add('hidden');
  document.getElementById('api-keys-modal')?.classList.remove('hidden');
  await loadApiKeysList();
  refreshIcons();
};
window.closeApiKeysModal = function () {
  document.getElementById('api-keys-modal')?.classList.add('hidden');
};
window.copyCreatedApiKey = function () {
  const val = document.getElementById('api-key-created-value')?.textContent || '';
  if (!val) return;
  copyTextToClipboard(val, '🔑 Chave API copiada!');
};
async function loadApiKeysList() {
  const box = document.getElementById('api-keys-list');
  if (!box) return;
  try {
    const res = await apiFetch('/api/keys');
    const keys = res.keys || [];
    if (!keys.length) {
      box.innerHTML = `<p class="text-xs text-slate-500 text-center py-4 bg-slate-50 rounded-xl border border-dashed border-slate-200">Nenhuma chave criada ainda. Gere uma acima!</p>`;
      return;
    }
    box.innerHTML = keys.map(k => `
      <div class="p-3 rounded-xl bg-white border border-slate-200 flex items-center justify-between gap-2 text-xs">
        <div class="min-w-0">
          <strong class="text-slate-900 block truncate">${escapeHtml(k.label)}</strong>
          <code class="text-[11px] text-emerald-700 font-mono">${escapeHtml(k.prefix)}</code>
          <span class="text-[10px] text-slate-400 block">${k.lastUsedAt ? `Último uso: ${formatRelativeTimeBr(k.lastUsedAt)}` : 'Nunca usada'}</span>
        </div>
        <button type="button" onclick="revokeApiKey('${escJsAttr(k.id)}')" class="px-2.5 py-1.5 rounded-lg bg-rose-50 hover:bg-rose-100 text-rose-700 font-bold text-[11px] cursor-pointer shrink-0">Revogar</button>
      </div>
    `).join('');
  } catch (err) {
    box.innerHTML = `<p class="text-xs text-rose-600">${escapeHtml(err.message)}</p>`;
  }
}
window.revokeApiKey = async function (id) {
  if (!confirm('Revogar esta chave de API? Scripts usando ela vão parar na hora.')) return;
  try {
    await apiFetch(`/api/keys/${encodeURIComponent(id)}`, { method: 'DELETE' });
    await loadApiKeysList();
    showToast('Chave revogada com sucesso.');
  } catch (err) {
    showToast(err.message, 'error');
  }
};

/* =========================================================================
   4. BOOT
   ========================================================================= */
document.addEventListener('DOMContentLoaded', () => {
  setupAuthHandlers();
  setupAppHandlers();
  setupClientsHandlers();
  setupSuppliersHandlers();
  setupAiRegisterHandlers();
  setupIgnoredPhonesHandlers();
  setupOrdersHandlers();
  setupInputMasks();
  setupBillingHandlers();
  initChatViewportLayoutObservers();

  const apptDateEl = document.getElementById('appt-date');
  const apptTimeEl = document.getElementById('appt-time');
  if (apptDateEl && !apptDateEl.value) apptDateEl.value = getTodayIsoDate();
  if (apptTimeEl && !apptTimeEl.value) apptTimeEl.value = '14:00';

  window.addEventListener('hashchange', () => {
    if (!authToken || !currentWorkspace || currentAccess?.blocked) return;
    const rawHash = window.location.hash.replace(/^#/, '').trim().toLowerCase();
    if (rawHash && VALID_TABS.has(rawHash) && rawHash !== currentTab) {
      switchTab(rawHash, { skipHash: true });
    }
  });

  refreshIcons();

  const urlParams = new URLSearchParams(window.location.search);
  if (urlParams.get('mode') === 'login' || window.location.pathname === '/login') {
    document.getElementById('tab-login-btn')?.click();
  }

  if (authToken) {
    enterApp();
  } else {
    showScreen('auth');
  }
});
