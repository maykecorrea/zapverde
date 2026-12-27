require('dotenv').config();
const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const multer = require('multer');

const {
  DATA_DIR,
  PRODUCT_UPLOADS_DIR,
  COUPON_UPLOADS_DIR,
  SUPPLIER_UPLOADS_DIR,
  initDB,
  loadDB,
  saveDB,
  getSupabaseStatus,
  getOrCreateWorkspace,
  addActivityLog,
  canSyncToSupabase,
  flushSupabaseSync
} = require('./services/db');
const {
  transcribeAudioBuffer,
  extractEntitiesFromMultimodal,
  findOrderItemCatalogMatch,
  getPublicProviderSummary,
  hasEmojiForbidden
} = require('./services/aiEngine');
const { runClaraCoordinator } = require('./services/claraAgent');
const { checkN8nHealth, dispatchN8nEvent, validateWebhookUrl } = require('./services/n8nBridge');
const {
  isConvenioPayment,
  isClientConvenioActive,
  extractConvenioAccountName,
  canonicalizePaymentMethod,
  recalculateClientDebt,
  syncOrderConvenioDebt,
  removeOrderConvenioDebt,
  getTodayBrStr
} = require('./services/convenioHelper');
const { BETA_TRIAL_DAYS, computeAccessStatus } = require('./services/accessControl');
const {
  VALID_LEAD_STATUSES,
  normalizeSimple,
  normalizeLeadStatus,
  clampTemperature,
  parseBoolFlag,
  parseMoneyVal,
  phonesMatchBR,
  generatePersonalApiKey,
  sanitizeApiKeyEntry,
  findUserByApiKey,
  summarizeConversationForApi,
  appendBotTagToNotes,
  parseClientsCsvText,
  normalizeBatchClientRow
} = require('./services/crmHelper');
const {
  getStripeConfig,
  extractSubscriptionSnapshot,
  createCheckoutSession,
  verifyCheckoutSession,
  createBillingPortalSession,
  constructWebhookEvent
} = require('./services/stripeBilling');
const {
  normalizePhone,
  buildBrazilPhoneCandidates,
  getSessionState,
  startQrSession,
  disconnectQrSession,
  sendWhatsAppMessage,
  sendWhatsAppProductCard,
  processIncomingMessage,
  resolvePendingStockCheck,
  markChatReadOnWhatsApp,
  verifyAndResolvePhoneForUser,
  fetchContactAvatar,
  findOrCreateConversation,
  upsertContactInWorkspace,
  restoreSavedSessionsOnBoot,
  startAutomationScheduler
} = require('./services/whatsappManager');

// Prevent transient Baileys signal/retry rejections from crashing Node
process.on('unhandledRejection', (reason) => {
  console.warn('[Unhandled Rejection Guard]:', reason?.message || reason);
});
process.on('uncaughtException', (err) => {
  console.error('[Uncaught Exception Guard]:', err?.message || err);
});

const app = express();
app.set('trust proxy', 1);
const PORT = process.env.PORT || 3090;

const configuredJwtSecret = String(process.env.JWT_SECRET || '').trim();
if (!configuredJwtSecret || configuredJwtSecret.length < 16) {
  console.warn('⚠️  [SECURITY WARNING] JWT_SECRET não definido (ou menor que 16 caracteres) no .env! Um segredo aleatório temporário foi gerado — todas as sessões serão invalidadas a cada reinício. Defina JWT_SECRET em produção!');
}
const JWT_SECRET = configuredJwtSecret && configuredJwtSecret.length >= 16
  ? configuredJwtSecret
  : crypto.randomBytes(32).toString('hex');

const MEDIA_COOKIE_NAME = 'ea_media_token';

/* =========================================================================
   HELPERS DE SEGURANÇA (URL, SECRETS, RATE LIMIT, COOKIES, UPLOADS, TIMING-SAFE)
   ========================================================================= */
function safeStringEqual(a = '', b = '') {
  const bufA = Buffer.from(String(a || ''), 'utf8');
  const bufB = Buffer.from(String(b || ''), 'utf8');
  if (bufA.length === 0 || bufA.length !== bufB.length) return false;
  try {
    return crypto.timingSafeEqual(bufA, bufB);
  } catch (_) {
    return false;
  }
}

function sanitizeMediaUrl(raw = '') {
  const str = String(raw || '').trim();
  if (!str) return '';
  if (str.startsWith('/')) {
    // Allow only clean relative /uploads/ paths (reject protocol-relative //, backslash, or traversal)
    if (str.startsWith('//') || str.includes('\\') || str.includes('..') || !str.startsWith('/uploads/')) {
      return '';
    }
    return str;
  }
  try {
    const parsed = new URL(str);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    if (parsed.username || parsed.password) return '';
    return parsed.toString();
  } catch (_) {
    return '';
  }
}

function maskSecretHint(secret = '') {
  const clean = String(secret || '').trim();
  if (!clean) return '';
  if (clean.length <= 4) return '••••';
  return `••••${clean.slice(-4)}`;
}

function isMaskedOrBlankSecret(val) {
  if (val === undefined || val === null) return true;
  const clean = String(val).trim();
  if (!clean) return true;
  return clean.includes('••••') || clean.includes('***');
}

function sanitizeWorkspaceForClient(ws) {
  if (!ws || typeof ws !== 'object') return ws;
  const rawApiKeys = (ws.apiKeys && typeof ws.apiKeys === 'object') ? ws.apiKeys : {};
  const rawWa = (ws.whatsapp && typeof ws.whatsapp === 'object') ? ws.whatsapp : {};
  const rawAutos = (ws.automations && typeof ws.automations === 'object') ? ws.automations : {};
  const rawSalesRec = (rawAutos.salesRecovery && typeof rawAutos.salesRecovery === 'object') ? rawAutos.salesRecovery : {};

  const safeApiKeys = {
    ...rawApiKeys,
    hasGroqKey: Boolean(rawApiKeys.groqKey && String(rawApiKeys.groqKey).trim()),
    groqKeyHint: maskSecretHint(rawApiKeys.groqKey),
    hasGeminiKey: Boolean(rawApiKeys.geminiKey && String(rawApiKeys.geminiKey).trim()),
    geminiKeyHint: maskSecretHint(rawApiKeys.geminiKey),
    hasOpenaiKey: Boolean(rawApiKeys.openaiKey && String(rawApiKeys.openaiKey).trim()),
    openaiKeyHint: maskSecretHint(rawApiKeys.openaiKey),
    personalApiKeys: Array.isArray(rawApiKeys.personalApiKeys)
      ? rawApiKeys.personalApiKeys.map(sanitizeApiKeyEntry).filter(Boolean)
      : []
  };
  delete safeApiKeys.groqKey;
  delete safeApiKeys.geminiKey;
  delete safeApiKeys.openaiKey;

  const safeWa = {
    ...rawWa,
    hasMetaAccessToken: Boolean(rawWa.metaAccessToken && String(rawWa.metaAccessToken).trim()),
    metaAccessTokenHint: maskSecretHint(rawWa.metaAccessToken),
    hasMetaVerifyToken: Boolean(rawWa.metaVerifyToken && String(rawWa.metaVerifyToken).trim()),
    metaVerifyTokenHint: maskSecretHint(rawWa.metaVerifyToken)
  };
  delete safeWa.metaAccessToken;
  delete safeWa.metaVerifyToken;

  const safeSalesRec = {
    ...rawSalesRec,
    hasWebhookSecret: Boolean(rawSalesRec.webhookSecret && String(rawSalesRec.webhookSecret).trim()),
    webhookSecretHint: maskSecretHint(rawSalesRec.webhookSecret)
  };
  delete safeSalesRec.webhookSecret;

  return {
    ...ws,
    apiKeys: safeApiKeys,
    whatsapp: safeWa,
    automations: {
      ...rawAutos,
      salesRecovery: safeSalesRec
    }
  };
}

function isPendingConversation(conv) {
  if (!conv || typeof conv !== 'object') return false;
  if (conv.crm?.pendingStockCheck?.status === 'awaiting_owner') return true;
  if (Array.isArray(conv.crm?.pendingChecks)) {
    return conv.crm.pendingChecks.some(c => c && c.status === 'awaiting_owner');
  }
  return false;
}

function parseCookies(cookieHeader = '') {
  const out = {};
  const raw = String(cookieHeader || '');
  if (!raw) return out;
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (!key) continue;
    try {
      out[key] = decodeURIComponent(val);
    } catch (_) {
      out[key] = val;
    }
  }
  return out;
}

function setMediaAuthCookie(req, res, token) {
  if (!token) return;
  const isSecure = Boolean(req.secure || String(req.headers['x-forwarded-proto'] || '').includes('https'));
  const parts = [
    `${MEDIA_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/uploads',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${30 * 24 * 60 * 60}`
  ];
  if (isSecure) parts.push('Secure');
  res.append('Set-Cookie', parts.join('; '));
}

function clearMediaAuthCookie(req, res) {
  const isSecure = Boolean(req?.secure || String(req?.headers?.['x-forwarded-proto'] || '').includes('https'));
  const parts = [
    `${MEDIA_COOKIE_NAME}=`,
    'Path=/uploads',
    'HttpOnly',
    'SameSite=Lax',
    'Max-Age=0'
  ];
  if (isSecure) parts.push('Secure');
  res.append('Set-Cookie', parts.join('; '));
}

// Tracks uncommitted AI-register uploads (filename -> userId) so owner can preview before commit without exposing to other tenants
const pendingAiUploads = new Map();
const MAX_PENDING_AI_UPLOADS = 1000;

function trackPendingAiUpload(filename, userId) {
  if (!filename || !userId) return;
  if (pendingAiUploads.size >= MAX_PENDING_AI_UPLOADS) {
    const oldest = pendingAiUploads.keys().next().value;
    if (oldest) pendingAiUploads.delete(oldest);
  }
  pendingAiUploads.set(filename, userId);
}

function getUploadOwnerId(db, safeFilename, bucket) {
  const targetUrl = `/uploads/${bucket}/${safeFilename}`;
  for (const ws of Object.values(db?.workspaces || {})) {
    if (bucket === 'coupons') {
      if ((ws.clients || []).some(cl => Array.isArray(cl.coupons) && cl.coupons.includes(targetUrl))) {
        return ws.userId;
      }
    } else if (bucket === 'suppliers') {
      if ((ws.suppliers || []).some(sp => sp?.documentImageUrl === targetUrl)) {
        return ws.userId;
      }
    }
  }
  return pendingAiUploads.get(safeFilename) || null;
}

const ALLOWED_UPLOAD_EXTS = new Set([
  '.jpg', '.jpeg', '.png', '.webp', '.gif',
  '.webm', '.ogg', '.mp3', '.wav', '.m4a', '.mp4', '.aac',
  '.csv', '.tsv', '.txt'
]);

const ALLOWED_UPLOAD_MIMES = new Set([
  'image/jpeg', 'image/png', 'image/webp', 'image/gif',
  'audio/webm', 'audio/ogg', 'audio/mpeg', 'audio/mp3', 'audio/wav', 'audio/x-wav', 'audio/mp4', 'audio/aac', 'audio/x-m4a',
  'video/webm', 'video/mp4', 'application/ogg',
  'text/csv', 'text/plain', 'text/tab-separated-values', 'application/vnd.ms-excel'
]);

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 15 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const rawMime = String(file?.mimetype || '').split(';')[0].trim().toLowerCase();
    const ext = path.extname(String(file?.originalname || '')).toLowerCase();
    if (rawMime === 'image/svg+xml' || ext === '.svg' || ext === '.html' || ext === '.htm' || ext === '.js') {
      const err = new Error('Tipo de arquivo não permitido por segurança.');
      err.code = 'INVALID_FILE_TYPE';
      return cb(err, false);
    }
    const mimeOk = ALLOWED_UPLOAD_MIMES.has(rawMime) || rawMime.startsWith('audio/');
    const extOk = ext ? ALLOWED_UPLOAD_EXTS.has(ext) : mimeOk;
    if (mimeOk && extOk) return cb(null, true);
    const err = new Error(`Formato de arquivo não suportado (${rawMime || ext || 'desconhecido'}). Use imagens, áudios ou CSV/TXT.`);
    err.code = 'INVALID_FILE_TYPE';
    return cb(err, false);
  }
});

// Lightweight bounded in-memory rate limiter
function createRateLimiter({ windowMs = 60000, max = 30, keyPrefix = 'rl' } = {}) {
  const hits = new Map();
  const cleanup = setInterval(() => {
    const now = Date.now();
    for (const [k, entry] of hits.entries()) {
      if (now >= entry.resetAt) hits.delete(k);
    }
  }, Math.max(30000, windowMs));
  cleanup.unref();

  return (req, res, next) => {
    const now = Date.now();
    const ip = String(req.ip || req.socket?.remoteAddress || 'unknown');
    const key = `${keyPrefix}:${ip}`;
    let entry = hits.get(key);
    if (!entry || now >= entry.resetAt) {
      if (hits.size > 10000) hits.clear();
      entry = { count: 0, resetAt: now + windowMs };
      hits.set(key, entry);
    }
    entry.count += 1;
    if (entry.count > max) {
      const retrySec = Math.max(1, Math.ceil((entry.resetAt - now) / 1000));
      res.set('Retry-After', String(retrySec));
      return res.status(429).json({
        error: 'Muitas tentativas em pouco tempo. Aguarde alguns instantes e tente novamente.',
        retryAfterSeconds: retrySec
      });
    }
    next();
  };
}

const authRateLimiter = createRateLimiter({ windowMs: 10 * 60 * 1000, max: 30, keyPrefix: 'auth' });
const checkoutRateLimiter = createRateLimiter({ windowMs: 10 * 60 * 1000, max: 20, keyPrefix: 'checkout' });
const webhookRateLimiter = createRateLimiter({ windowMs: 60 * 1000, max: 120, keyPrefix: 'webhook' });

app.use(cors());

// Bounded idempotency cache for Stripe webhook event.id
const processedStripeEvents = new Set();
const MAX_PROCESSED_STRIPE_EVENTS = 2000;

function markStripeEventProcessed(eventId) {
  if (!eventId) return;
  if (processedStripeEvents.size >= MAX_PROCESSED_STRIPE_EVENTS) {
    const oldest = processedStripeEvents.values().next().value;
    if (oldest) processedStripeEvents.delete(oldest);
  }
  processedStripeEvents.add(eventId);
}

// Stripe Webhook MUST receive raw Buffer BEFORE express.json() for HMAC signature verification!
function findWorkspaceForStripe(db, { userId = '', email = '', stripeCustomerId = '', stripeSubscriptionId = '' }) {
  const workspaces = Object.values(db.workspaces || {});
  if (userId && db.workspaces?.[userId]) return db.workspaces[userId];
  if (stripeSubscriptionId) {
    const bySub = workspaces.find(w => w.subscription?.stripeSubscriptionId === stripeSubscriptionId);
    if (bySub) return bySub;
  }
  if (stripeCustomerId) {
    const byCus = workspaces.find(w => w.subscription?.stripeCustomerId === stripeCustomerId);
    if (byCus) return byCus;
  }
  if (email) {
    const cleanEmail = String(email).trim().toLowerCase();
    const user = (db.users || []).find(u => String(u.email || '').trim().toLowerCase() === cleanEmail);
    if (user && db.workspaces?.[user.id]) return db.workspaces[user.id];
  }
  return null;
}

app.post('/api/webhook/stripe', webhookRateLimiter, express.raw({ type: 'application/json' }), async (req, res) => {
  try {
    const sig = req.headers['stripe-signature'] || '';
    const event = constructWebhookEvent(req.body, sig);

    if (event?.id && processedStripeEvents.has(event.id)) {
      return res.json({ received: true, duplicate: true, type: event.type });
    }

    const db = loadDB();
    const obj = event?.data?.object || {};

    if (event.type === 'checkout.session.completed') {
      const ws = findWorkspaceForStripe(db, {
        userId: obj.metadata?.userId,
        email: obj.customer_details?.email || obj.customer_email || obj.metadata?.email,
        stripeCustomerId: typeof obj.customer === 'string' ? obj.customer : obj.customer?.id,
        stripeSubscriptionId: typeof obj.subscription === 'string' ? obj.subscription : obj.subscription?.id
      });
      if (ws) {
        const subObj = typeof obj.subscription === 'object' && obj.subscription ? obj.subscription : null;
        const periodUnix =
          subObj?.current_period_end ||
          subObj?.items?.data?.[0]?.current_period_end ||
          obj.current_period_end ||
          obj.lines?.data?.[0]?.period?.end ||
          null;
        ws.subscription = {
          ...(ws.subscription || {}),
          plan: 'pro_monthly_3990',
          status: 'active',
          priceBrl: 39.90,
          currency: 'BRL',
          interval: 'month',
          stripeCustomerId: typeof obj.customer === 'string' ? obj.customer : (obj.customer?.id || ws.subscription?.stripeCustomerId || ''),
          stripeSubscriptionId: typeof obj.subscription === 'string' ? obj.subscription : (obj.subscription?.id || ws.subscription?.stripeSubscriptionId || ''),
          currentPeriodEnd: periodUnix ? new Date(periodUnix * 1000).toISOString() : (ws.subscription?.currentPeriodEnd || null),
          cancelAtPeriodEnd: false,
          updatedAt: new Date().toISOString()
        };
        addActivityLog(ws, 'badge-check', 'Assinatura Ativa via Stripe! 🎉', 'Plano Eternity Arcana IA (R$ 39,90/mês) confirmado.');
        saveDB(db);
        dispatchN8nEvent(ws, 'billing.subscription_active', ws.subscription);
      }
    } else if (event.type === 'customer.subscription.updated' || event.type === 'customer.subscription.deleted') {
      const snap = extractSubscriptionSnapshot(obj);
      const ws = findWorkspaceForStripe(db, {
        userId: obj.metadata?.userId,
        email: obj.metadata?.email,
        stripeCustomerId: snap?.stripeCustomerId,
        stripeSubscriptionId: snap?.stripeSubscriptionId
      });
      if (ws && snap) {
        const prev = ws.subscription || {};
        ws.subscription = {
          ...prev,
          ...snap,
          ...(prev.trialStartedAt ? { trialStartedAt: prev.trialStartedAt } : {}),
          ...(prev.trialEndsAt ? { trialEndsAt: prev.trialEndsAt } : {}),
          ...(prev.trialDays !== undefined ? { trialDays: prev.trialDays } : {})
        };
        addActivityLog(
          ws,
          snap.status === 'active' ? 'badge-check' : 'alert-circle',
          `Assinatura Stripe: ${snap.status}`,
          snap.cancelAtPeriodEnd ? 'Cancelamento agendado para o fim do período atual.' : 'Status atualizado automaticamente pela Stripe.'
        );
        saveDB(db);
        dispatchN8nEvent(ws, `billing.subscription_${snap.status}`, ws.subscription);
      }
    } else if (event.type === 'invoice.paid') {
      const ws = findWorkspaceForStripe(db, {
        email: obj.customer_email,
        stripeCustomerId: typeof obj.customer === 'string' ? obj.customer : obj.customer?.id,
        stripeSubscriptionId: typeof obj.subscription === 'string' ? obj.subscription : obj.subscription?.id
      });
      if (ws) {
        const periodUnix = obj.lines?.data?.[0]?.period?.end || obj.period_end || null;
        ws.subscription = {
          ...(ws.subscription || {}),
          plan: 'pro_monthly_3990',
          status: 'active',
          priceBrl: 39.90,
          stripeCustomerId: typeof obj.customer === 'string' ? obj.customer : (obj.customer?.id || ws.subscription?.stripeCustomerId || ''),
          stripeSubscriptionId: typeof obj.subscription === 'string' ? obj.subscription : (obj.subscription?.id || ws.subscription?.stripeSubscriptionId || ''),
          currentPeriodEnd: periodUnix ? new Date(periodUnix * 1000).toISOString() : (ws.subscription?.currentPeriodEnd || null),
          updatedAt: new Date().toISOString()
        };
        addActivityLog(ws, 'badge-check', 'Mensalidade paga (R$ 39,90)', 'Fatura confirmada automaticamente via Stripe.');
        saveDB(db);
      }
    } else if (event.type === 'invoice.payment_failed') {
      const ws = findWorkspaceForStripe(db, {
        email: obj.customer_email,
        stripeCustomerId: typeof obj.customer === 'string' ? obj.customer : obj.customer?.id,
        stripeSubscriptionId: typeof obj.subscription === 'string' ? obj.subscription : obj.subscription?.id
      });
      if (ws) {
        ws.subscription = {
          ...(ws.subscription || {}),
          status: 'past_due',
          updatedAt: new Date().toISOString()
        };
        addActivityLog(ws, 'alert-triangle', 'Falha na renovação da Stripe', 'Atualize seu método de pagamento no portal de assinatura.');
        saveDB(db);
        dispatchN8nEvent(ws, 'billing.payment_failed', ws.subscription);
      }
    }

    if (event?.id) markStripeEventProcessed(event.id);
    res.json({ received: true, type: event.type });
  } catch (err) {
    console.error('[Stripe Webhook Error]:', err.message);
    if (err?.code === 'STRIPE_WEBHOOK_SECRET_MISSING') {
      return res.status(500).json({ error: err.message, code: err.code });
    }
    res.status(400).send(`Webhook Error: ${err.message}`);
  }
});

app.use(express.json({
  limit: '15mb',
  verify: (req, res, buf) => {
    if (req.originalUrl && req.originalUrl.startsWith('/api/webhook/meta/')) {
      req.rawBody = buf;
    }
  }
}));
app.use(express.urlencoded({ extended: true, limit: '15mb' }));
app.use(express.static(path.join(__dirname, 'public'), { index: false }));

// Product catalog photos stay publicly accessible (sent via WhatsApp & storefront)
app.use('/uploads/products', express.static(path.join(DATA_DIR, 'uploads', 'products'), { dotfiles: 'ignore' }));

// Routes allowed even when the 7-day beta trial has expired
const TRIAL_EXPIRED_ALLOWLIST = new Set([
  '/api/auth/me',
  '/api/auth/logout',
  '/api/billing/status',
  '/api/billing/verify-session',
  '/api/billing/portal',
  '/api/billing/create-checkout-session',
  '/api/whatsapp/qr/disconnect'
]);

function normalizeReqPath(p = '') {
  const clean = String(p || '/').replace(/\/+$/, '');
  return clean || '/';
}

function isAllowedWhenTrialExpired(req) {
  const normPath = normalizeReqPath(req.path);
  if (TRIAL_EXPIRED_ALLOWLIST.has(normPath)) return true;
  if (req.method === 'GET' && normPath === '/api/keys') return true;
  if (req.method === 'DELETE' && /^\/api\/keys\/[^/]+$/.test(normPath)) return true;
  return false;
}

// Auth middleware (accepts browser JWT OR personal API key ea_live_... via Bearer or X-API-Key)
// + hard 7-day Beta Trial / Paywall gate
function authMiddleware(req, res, next) {
  const authHeader = req.headers.authorization || '';
  const xApiKey = String(req.headers['x-api-key'] || '').trim();
  const bearerToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  const rawApiKey = xApiKey.startsWith('ea_live_')
    ? xApiKey
    : (bearerToken.startsWith('ea_live_') ? bearerToken : '');

  if (rawApiKey) {
    const db = loadDB();
    const hit = findUserByApiKey(db, rawApiKey);
    if (!hit) {
      return res.status(401).json({ error: 'Chave de API inválida ou revogada.' });
    }
    req.user = hit.user;
    req.authType = 'api_key';
    req.apiKeyEntry = hit.keyEntry;

    // Update lastUsedAt softly (only write if > 5 minutes since last stamp)
    const lastMs = hit.keyEntry.lastUsedAt ? Date.parse(hit.keyEntry.lastUsedAt) : 0;
    if (!lastMs || Date.now() - lastMs > 5 * 60 * 1000) {
      hit.keyEntry.lastUsedAt = new Date().toISOString();
      saveDB(db);
    }

    if (!isAllowedWhenTrialExpired(req)) {
      const access = computeAccessStatus(hit.workspace, hit.user);
      if (access.blocked) {
        return res.status(402).json({
          error: access.reason,
          code: 'TRIAL_EXPIRED',
          access
        });
      }
    }
    return next();
  }

  const token = bearerToken;
  if (!token) {
    return res.status(401).json({ error: 'Sessão expirada ou chave de API ausente. Faça login ou informe X-API-Key.' });
  }
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    const db = loadDB();
    const user = db.users.find(u => u.id === decoded.id);
    if (!user) {
      return res.status(401).json({ error: 'Conta não encontrada.' });
    }
    req.user = user;
    req.authType = 'jwt';
    req.jwtToken = token;

    if (!isAllowedWhenTrialExpired(req)) {
      const ws = getOrCreateWorkspace(db, user);
      const access = computeAccessStatus(ws, user);
      if (access.blocked) {
        return res.status(402).json({
          error: access.reason,
          code: 'TRIAL_EXPIRED',
          access
        });
      }
    }

    next();
  } catch (_) {
    return res.status(401).json({ error: 'Token inválido. Faça login novamente.' });
  }
}

function uploadsAuthMiddleware(req, res, next) {
  const authHeader = req.headers.authorization || '';
  const xApiKey = String(req.headers['x-api-key'] || '').trim();
  const bearerToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  const queryToken = typeof req.query?.token === 'string' ? req.query.token.trim() : '';
  const cookies = parseCookies(req.headers.cookie || '');
  const cookieToken = cookies[MEDIA_COOKIE_NAME] || '';

  const rawApiKey = xApiKey.startsWith('ea_live_')
    ? xApiKey
    : (bearerToken.startsWith('ea_live_') ? bearerToken : '');

  if (rawApiKey) {
    const db = loadDB();
    const hit = findUserByApiKey(db, rawApiKey);
    if (!hit) return res.status(401).json({ error: 'Não autorizado.' });
    req.user = hit.user;
    req.authType = 'api_key';
    return next();
  }

  const jwtToken = bearerToken || queryToken || cookieToken;
  if (!jwtToken) {
    return res.status(401).json({ error: 'Autenticação necessária para acessar este arquivo.' });
  }
  try {
    const decoded = jwt.verify(jwtToken, JWT_SECRET);
    const db = loadDB();
    const user = db.users.find(u => u.id === decoded.id);
    if (!user) return res.status(401).json({ error: 'Conta não encontrada.' });
    req.user = user;
    req.authType = 'jwt';
    return next();
  } catch (_) {
    return res.status(401).json({ error: 'Sessão inválida para acessar este arquivo.' });
  }
}

function serveProtectedUpload(bucket, baseDir) {
  return (req, res) => {
    const rawName = String(req.params.filename || '');
    const safeName = path.basename(rawName);
    if (!safeName || safeName !== rawName || safeName.includes('..') || safeName.includes('\0')) {
      return res.status(400).json({ error: 'Nome de arquivo inválido.' });
    }
    const db = loadDB();
    const ownerId = getUploadOwnerId(db, safeName, bucket);
    if (!ownerId) {
      return res.status(404).json({ error: 'Arquivo não encontrado.' });
    }
    if (ownerId !== req.user.id) {
      return res.status(403).json({ error: 'Acesso negado a este arquivo.' });
    }
    const resolvedBase = path.resolve(baseDir);
    const resolvedFile = path.resolve(resolvedBase, safeName);
    if (!resolvedFile.startsWith(resolvedBase + path.sep) || !fs.existsSync(resolvedFile)) {
      return res.status(404).json({ error: 'Arquivo não encontrado.' });
    }
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('Cache-Control', 'private, max-age=3600');
    return res.sendFile(resolvedFile);
  };
}

app.get('/uploads/coupons/:filename', uploadsAuthMiddleware, serveProtectedUpload('coupons', COUPON_UPLOADS_DIR));
app.get('/uploads/suppliers/:filename', uploadsAuthMiddleware, serveProtectedUpload('suppliers', SUPPLIER_UPLOADS_DIR));

function requireJwtSession(req, res, next) {
  if (req.authType !== 'jwt') {
    return res.status(403).json({ error: 'Esta ação exige login no navegador (não pode ser feita via chave de API).' });
  }
  next();
}

function sanitizeUser(u) {
  return {
    id: u.id,
    name: u.name,
    email: u.email,
    businessName: u.businessName || '',
    createdAt: u.createdAt
  };
}

// Health check
app.get('/api/health', async (req, res) => {
  const n8n = await checkN8nHealth();
  const supa = getSupabaseStatus();
  const stripeCfg = getStripeConfig();
  res.json({
    ok: true,
    app: 'Eternity Arcana IA',
    database: supa.connected ? 'supabase' : 'local_json',
    supabase: supa,
    stripe: {
      configured: stripeCfg.configured,
      mode: stripeCfg.mode,
      priceBrl: stripeCfg.plan.priceBrl,
      webhookEndpoint: `${stripeCfg.baseUrl}/api/webhook/stripe`
    },
    n8nOnline: n8n.online,
    aiProviders: getPublicProviderSummary(),
    timestamp: new Date().toISOString()
  });
});

/* =========================================================================
   0.5. ASSINATURA & PAGAMENTO STRIPE (PLANO ÚNICO R$ 39,90/MÊS)
   ========================================================================= */
function tryGetOptionalUser(req) {
  try {
    const authHeader = req.headers.authorization || '';
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    if (!token || token.startsWith('ea_live_')) return null;
    const decoded = jwt.verify(token, JWT_SECRET);
    const db = loadDB();
    return db.users.find(u => u.id === decoded.id) || null;
  } catch (_) {
    return null;
  }
}

app.get('/api/billing/config', (req, res) => {
  const cfg = getStripeConfig();
  res.json({
    configured: cfg.configured,
    mode: cfg.mode,
    publishableKey: cfg.publishableKey,
    webhookUrl: `${cfg.baseUrl}/api/webhook/stripe`,
    plan: cfg.plan
  });
});

app.get('/api/billing/status', authMiddleware, (req, res) => {
  const db = loadDB();
  const ws = getOrCreateWorkspace(db, req.user);
  const cfg = getStripeConfig();
  const access = computeAccessStatus(ws, req.user);
  res.json({
    stripeConfigured: cfg.configured,
    trialDays: BETA_TRIAL_DAYS,
    plan: cfg.plan,
    access,
    subscription: ws.subscription
  });
});

app.post('/api/billing/create-checkout-session', checkoutRateLimiter, async (req, res) => {
  try {
    const authHeader = req.headers.authorization || '';
    const xApiKey = String(req.headers['x-api-key'] || '').trim();
    if (xApiKey.startsWith('ea_live_') || authHeader.startsWith('Bearer ea_live_')) {
      return res.status(403).json({ error: 'Checkout exige login no navegador (não pode ser iniciado via chave de API).' });
    }
    const user = tryGetOptionalUser(req);
    const db = loadDB();
    const ws = user ? getOrCreateWorkspace(db, user) : null;
    const customerEmail = String(req.body?.email || user?.email || '').trim().toLowerCase();
    const origin = `${req.headers['x-forwarded-proto'] || req.protocol}://${req.headers['x-forwarded-host'] || req.get('host')}`;

    const session = await createCheckoutSession({
      user,
      workspace: ws,
      customerEmail,
      origin
    });
    res.json({ success: true, ...session });
  } catch (err) {
    const status = err.code === 'STRIPE_NOT_CONFIGURED' ? 503 : 400;
    res.status(status).json({ error: err.message, code: err.code || 'BILLING_ERROR' });
  }
});

app.post('/api/billing/verify-session', authMiddleware, requireJwtSession, async (req, res) => {
  try {
    const sessionId = String(req.body?.sessionId || '').trim();
    if (!sessionId) return res.status(400).json({ error: 'sessionId obrigatório.' });

    const result = await verifyCheckoutSession(sessionId);
    const reqEmail = String(req.user.email || '').trim().toLowerCase();
    const resEmail = String(result.email || '').trim().toLowerCase();

    // Strict ownership verification: session metadata userId must match, or verified email if userId absent
    if (result.userId) {
      if (result.userId !== req.user.id) {
        return res.status(403).json({ error: 'Esta sessão de pagamento pertence a outra conta.' });
      }
    } else if (!resEmail || !reqEmail || resEmail !== reqEmail) {
      return res.status(403).json({ error: 'Esta sessão de pagamento não corresponde ao e-mail desta conta.' });
    }

    const db = loadDB();
    const ws = getOrCreateWorkspace(db, req.user);

    const incomingSubId = result.snapshot?.stripeSubscriptionId || '';
    if (incomingSubId) {
      const boundElsewhere = Object.values(db.workspaces || {}).find(
        w => w && w.userId !== req.user.id && w.subscription?.stripeSubscriptionId === incomingSubId
      );
      if (boundElsewhere) {
        return res.status(409).json({ error: 'Esta assinatura Stripe já está vinculada a outra conta.' });
      }
    }

    if (result.paid) {
      const prev = ws.subscription || {};
      ws.subscription = {
        ...prev,
        ...result.snapshot,
        ...(prev.trialStartedAt ? { trialStartedAt: prev.trialStartedAt } : {}),
        ...(prev.trialEndsAt ? { trialEndsAt: prev.trialEndsAt } : {}),
        ...(prev.trialDays !== undefined ? { trialDays: prev.trialDays } : {})
      };
      addActivityLog(ws, 'badge-check', 'Assinatura R$ 39,90/mês ativada! 🎉', 'Pagamento confirmado pela Stripe.');
      saveDB(db);
    }

    const access = computeAccessStatus(ws, req.user);
    res.json({ success: true, paid: result.paid, subscription: ws.subscription, access, workspace: sanitizeWorkspaceForClient(ws) });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/billing/portal', authMiddleware, requireJwtSession, async (req, res) => {
  try {
    const db = loadDB();
    const ws = getOrCreateWorkspace(db, req.user);
    const customerId = ws.subscription?.stripeCustomerId || '';
    const origin = `${req.headers['x-forwarded-proto'] || req.protocol}://${req.headers['x-forwarded-host'] || req.get('host')}`;
    const portal = await createBillingPortalSession({ stripeCustomerId: customerId, origin });
    res.json({ success: true, ...portal });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

/* =========================================================================
   1. AUTENTICAÇÃO SIMPLES (CADASTRO & LOGIN)
   ========================================================================= */
app.post('/api/auth/register', authRateLimiter, async (req, res) => {
  try {
    const { name, email, password, businessName } = req.body || {};
    const cleanName = String(name || '').trim();
    const cleanEmail = String(email || '').trim().toLowerCase();
    const cleanPass = String(password || '').trim();

    if (!cleanName || cleanName.length < 2) {
      return res.status(400).json({ error: 'Digite seu nome para criar a conta.' });
    }
    if (!cleanEmail || !cleanEmail.includes('@')) {
      return res.status(400).json({ error: 'Digite um e-mail válido.' });
    }
    if (!cleanPass || cleanPass.length < 6) {
      return res.status(400).json({ error: 'A senha precisa ter pelo menos 6 caracteres.' });
    }

    const db = loadDB();
    if (db.users.some(u => String(u.email || '').trim().toLowerCase() === cleanEmail)) {
      return res.status(400).json({ error: 'Já existe uma conta com este e-mail. Clique em "Entrar".' });
    }

    const passwordHash = await bcrypt.hash(cleanPass, 10);
    const user = {
      id: `usr_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
      name: cleanName,
      email: cleanEmail,
      businessName: String(businessName || '').trim() || `Negócio de ${cleanName.split(' ')[0]}`,
      passwordHash,
      createdAt: new Date().toISOString()
    };

    db.users.push(user);
    const workspace = getOrCreateWorkspace(db, user);
    addActivityLog(workspace, 'gift', `Beta Test Grátis de ${BETA_TRIAL_DAYS} dias ativado!`, `Você tem ${BETA_TRIAL_DAYS} dias para testar tudo grátis. Depois o plano completo custa R$ 39,90/mês.`);
    saveDB(db);

    const access = computeAccessStatus(workspace, user);
    const token = jwt.sign({ id: user.id, email: user.email }, JWT_SECRET, { expiresIn: '30d' });
    setMediaAuthCookie(req, res, token);
    res.json({ token, user: sanitizeUser(user), workspace: sanitizeWorkspaceForClient(workspace), access });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/auth/login', authRateLimiter, async (req, res) => {
  try {
    const { email, password } = req.body || {};
    const cleanEmail = String(email || '').trim().toLowerCase();
    const cleanPass = String(password || '').trim();

    const db = loadDB();
    const user = db.users.find(u => String(u.email || '').trim().toLowerCase() === cleanEmail);
    if (!user) {
      return res.status(401).json({ error: 'E-mail ou senha incorretos.' });
    }

    const valid = await bcrypt.compare(cleanPass, user.passwordHash);
    if (!valid) {
      return res.status(401).json({ error: 'E-mail ou senha incorretos.' });
    }

    const workspace = getOrCreateWorkspace(db, user);
    const access = computeAccessStatus(workspace, user);
    const token = jwt.sign({ id: user.id, email: user.email }, JWT_SECRET, { expiresIn: '30d' });
    setMediaAuthCookie(req, res, token);
    res.json({ token, user: sanitizeUser(user), workspace: sanitizeWorkspaceForClient(workspace), access });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/auth/logout', (req, res) => {
  clearMediaAuthCookie(req, res);
  res.json({ success: true });
});

app.get('/api/auth/me', authMiddleware, async (req, res) => {
  if (req.authType === 'jwt' && req.jwtToken) {
    setMediaAuthCookie(req, res, req.jwtToken);
  }
  const db = loadDB();
  const workspace = getOrCreateWorkspace(db, req.user);
  const access = computeAccessStatus(workspace, req.user);
  const waLive = getSessionState(req.user.id);
  const n8n = await checkN8nHealth();
  res.json({
    user: sanitizeUser(req.user),
    workspace: sanitizeWorkspaceForClient(workspace),
    access,
    whatsappLive: waLive,
    n8n
  });
});

/* =========================================================================
   2. WORKSPACE, NEGÓCIO & BOTÕES DE AUTOMAÇÃO (1 CLIQUE)
   ========================================================================= */
app.get('/api/workspace', authMiddleware, async (req, res) => {
  const db = loadDB();
  const workspace = getOrCreateWorkspace(db, req.user);
  const access = computeAccessStatus(workspace, req.user);
  const waLive = getSessionState(req.user.id);
  const n8n = await checkN8nHealth();
  res.json({ workspace: sanitizeWorkspaceForClient(workspace), access, whatsappLive: waLive, n8n });
});

// JWT-only endpoint for browser UI to display/copy Meta verify token & recovery webhook secret on demand
app.get('/api/workspace/webhook-credentials', authMiddleware, requireJwtSession, (req, res) => {
  const db = loadDB();
  const ws = getOrCreateWorkspace(db, req.user);
  res.set('Cache-Control', 'no-store');
  res.json({
    metaVerifyToken: ws.whatsapp?.metaVerifyToken || '',
    recoveryWebhookSecret: ws.automations?.salesRecovery?.webhookSecret || '',
    hasGroqKey: Boolean(ws.apiKeys?.groqKey && String(ws.apiKeys.groqKey).trim()),
    hasMetaAccessToken: Boolean(ws.whatsapp?.metaAccessToken && String(ws.whatsapp.metaAccessToken).trim())
  });
});

app.post('/api/workspace/business', authMiddleware, requireJwtSession, (req, res) => {
  const db = loadDB();
  const ws = getOrCreateWorkspace(db, req.user);
  const b = req.body || {};

  let nextAdditionalPhones = Array.isArray(ws.business.additionalPhones) ? ws.business.additionalPhones : [];
  if (Array.isArray(b.additionalPhones)) {
    nextAdditionalPhones = b.additionalPhones
      .map(item => {
        if (typeof item === 'string') {
          return { label: '', phone: item.trim() };
        }
        return {
          label: String(item?.label || '').trim().slice(0, 40),
          phone: String(item?.phone || '').trim().slice(0, 40)
        };
      })
      .filter(item => item.phone.replace(/\D/g, '').length >= 8)
      .slice(0, 20);
  }

  ws.business = {
    ...ws.business,
    name: String(b.name ?? ws.business.name).trim(),
    niche: String(b.niche ?? ws.business.niche).trim(),
    assistantName: String(b.assistantName ?? ws.business.assistantName ?? 'Clara').trim(),
    hours: String(b.hours ?? ws.business.hours).trim(),
    address: String(b.address ?? ws.business.address).trim(),
    servicesAndPrices: String(b.servicesAndPrices ?? ws.business.servicesAndPrices).trim(),
    faq: String(b.faq ?? ws.business.faq).trim(),
    tone: String(b.tone ?? ws.business.tone).trim(),
    doRules: String(b.doRules ?? ws.business.doRules ?? '').trim().slice(0, 2000),
    dontRules: String(b.dontRules ?? ws.business.dontRules ?? '').trim().slice(0, 2000),
    greeting: String(b.greeting ?? ws.business.greeting).trim(),
    ownerWhatsapp: String(b.ownerWhatsapp ?? ws.business.ownerWhatsapp).trim(),
    additionalPhones: nextAdditionalPhones,
    learnedFaq: Array.isArray(ws.business.learnedFaq) ? ws.business.learnedFaq : []
  };
  ws.updatedAt = new Date().toISOString();
  addActivityLog(ws, 'sparkles', 'Dados do negócio salvos', `A IA já aprendeu tudo sobre "${ws.business.name}".`);
  saveDB(db);
  res.json({ success: true, workspace: sanitizeWorkspaceForClient(ws) });
});

app.delete('/api/workspace/learned-faq/:id', authMiddleware, (req, res) => {
  const db = loadDB();
  const ws = getOrCreateWorkspace(db, req.user);
  if (!ws.business || !Array.isArray(ws.business.learnedFaq)) {
    return res.json({ success: true, learnedFaq: [] });
  }
  ws.business.learnedFaq = ws.business.learnedFaq.filter(it => it && it.id !== req.params.id);
  ws.updatedAt = new Date().toISOString();
  saveDB(db);
  res.json({ success: true, learnedFaq: ws.business.learnedFaq });
});

const AUTOMATION_BLOCKED_KEYS = new Set(['__proto__', 'constructor', 'prototype', 'hasWebhookSecret', 'webhookSecretHint']);

app.post('/api/workspace/automations', authMiddleware, requireJwtSession, (req, res) => {
  const db = loadDB();
  const ws = getOrCreateWorkspace(db, req.user);
  const incoming = req.body || {};

  for (const key of ['aiAttendant', 'audioSecretary', 'smartScheduling', 'salesRecovery', 'leadQualifier', 'autoFollowUp']) {
    if (incoming[key] && typeof incoming[key] === 'object' && !Array.isArray(incoming[key])) {
      const prevObj = (ws.automations[key] && typeof ws.automations[key] === 'object') ? ws.automations[key] : {};
      const nextObj = { ...prevObj };
      for (const [field, val] of Object.entries(incoming[key])) {
        if (AUTOMATION_BLOCKED_KEYS.has(field)) continue;
        if (key === 'salesRecovery' && field === 'webhookSecret') {
          // Never overwrite webhookSecret with blank, masked, or short values
          if (!isMaskedOrBlankSecret(val) && String(val).trim().length >= 16) {
            nextObj.webhookSecret = String(val).trim();
          }
          continue;
        }
        nextObj[field] = val;
      }
      ws.automations[key] = nextObj;
    }
  }
  ws.updatedAt = new Date().toISOString();
  addActivityLog(ws, 'zap', 'Automações atualizadas', 'Os botões de robôs automáticos foram salvos com sucesso.');
  saveDB(db);
  res.json({ success: true, workspace: sanitizeWorkspaceForClient(ws) });
});

app.post('/api/workspace/bot-pause', authMiddleware, async (req, res) => {
  const db = loadDB();
  const ws = getOrCreateWorkspace(db, req.user);
  const paused = req.body?.paused !== undefined ? Boolean(req.body.paused) : !Boolean(ws.botPaused);
  ws.botPaused = paused;
  ws.updatedAt = new Date().toISOString();
  addActivityLog(
    ws,
    paused ? 'pause-circle' : 'play-circle',
    paused ? 'Bot Pausado (WhatsApp mantido conectado)' : 'Bot Retomado (Atendimento automático ativo)',
    paused
      ? 'As mensagens continuam chegando no WhatsApp Web, mas o robô não responde sozinho até você retomar.'
      : 'Seu robô voltou a responder clientes e rodar automações normalmente!'
  );
  saveDB(db);
  dispatchN8nEvent(ws, paused ? 'bot.paused' : 'bot.resumed', { botPaused: paused });
  res.json({ success: true, botPaused: ws.botPaused, workspace: sanitizeWorkspaceForClient(ws) });
});

/* =========================================================================
   2.5. LISTA "IGNORAR TELEFONES" (NÚMEROS QUE NÃO SÃO DE CLIENTES — O BOT NUNCA RESPONDE)
   ========================================================================= */
app.get('/api/workspace/ignored-phones', authMiddleware, (req, res) => {
  const db = loadDB();
  const ws = getOrCreateWorkspace(db, req.user);
  res.json({ ignoredPhones: ws.ignoredPhones || [] });
});

app.post('/api/workspace/ignored-phones', authMiddleware, (req, res) => {
  const db = loadDB();
  const ws = getOrCreateWorkspace(db, req.user);
  if (!Array.isArray(ws.ignoredPhones)) ws.ignoredPhones = [];

  const rawPhone = String(req.body?.phone || '').trim();
  const name = String(req.body?.name || '').trim();
  const normalized = normalizePhone(rawPhone);

  if (!normalized || normalized.length < 10) {
    return res.status(400).json({ error: 'Digite um telefone válido com DDD (ex: 11999990000).' });
  }

  const incomingCandidates = buildBrazilPhoneCandidates(normalized);
  const already = ws.ignoredPhones.find(item => {
    const cands = buildBrazilPhoneCandidates(item.phone);
    return cands.some(c => incomingCandidates.includes(c)) || phonesMatchBR(item.phone, normalized);
  });

  if (already) {
    if (name && !already.name) {
      already.name = name;
      saveDB(db);
    }
    return res.json({ success: true, alreadyExists: true, item: already, ignoredPhones: ws.ignoredPhones, workspace: sanitizeWorkspaceForClient(ws) });
  }

  const item = {
    id: `ign_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
    phone: normalized,
    displayPhone: rawPhone || `+${normalized}`,
    name: name || '',
    createdAt: new Date().toISOString()
  };

  ws.ignoredPhones.unshift(item);
  ws.updatedAt = new Date().toISOString();
  addActivityLog(
    ws,
    'phone-off',
    `Telefone ignorado pelo Bot: ${item.name || item.displayPhone}`,
    `Número +${item.phone} adicionado à lista de ignorados — o robô nunca vai responder.`
  );
  saveDB(db);
  res.json({ success: true, item, ignoredPhones: ws.ignoredPhones, workspace: sanitizeWorkspaceForClient(ws) });
});

app.delete('/api/workspace/ignored-phones/:id', authMiddleware, (req, res) => {
  const db = loadDB();
  const ws = getOrCreateWorkspace(db, req.user);
  if (!Array.isArray(ws.ignoredPhones)) ws.ignoredPhones = [];

  const existing = ws.ignoredPhones.find(i => i.id === req.params.id);
  ws.ignoredPhones = ws.ignoredPhones.filter(i => i.id !== req.params.id);
  ws.updatedAt = new Date().toISOString();
  if (existing) {
    addActivityLog(ws, 'phone', `Telefone liberado para o Bot: ${existing.name || existing.displayPhone}`, `Número +${existing.phone} removido da lista de ignorados.`);
  }
  saveDB(db);
  res.json({ success: true, ignoredPhones: ws.ignoredPhones, workspace: sanitizeWorkspaceForClient(ws) });
});

/* =========================================================================
   3. WHATSAPP GRÁTIS (QR CODE BAILEYS NATIVO + API OFICIAL META GRÁTIS)
   ========================================================================= */
app.get('/api/whatsapp/status', authMiddleware, (req, res) => {
  const db = loadDB();
  const ws = getOrCreateWorkspace(db, req.user);
  const live = getSessionState(req.user.id);
  const metaConfigured = Boolean(ws.whatsapp?.metaPhoneNumberId && ws.whatsapp?.metaAccessToken);
  res.json({
    mode: ws.whatsapp?.mode || 'qrcode',
    live,
    metaConfigured,
    savedStatus: ws.whatsapp?.status || 'disconnected',
    phoneNumber: live.phoneNumber || ws.whatsapp?.phoneNumber || ''
  });
});

app.post('/api/whatsapp/qr/start', authMiddleware, requireJwtSession, async (req, res) => {
  try {
    const forceReset = Boolean(req.body?.forceReset);
    const state = await startQrSession(req.user.id, forceReset);
    res.json({ success: true, live: state });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/whatsapp/qr/disconnect', authMiddleware, requireJwtSession, async (req, res) => {
  try {
    const state = await disconnectQrSession(req.user.id);
    const db = loadDB();
    const workspace = getOrCreateWorkspace(db, req.user);
    res.json({ success: true, live: state, workspace: sanitizeWorkspaceForClient(workspace) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/whatsapp/meta', authMiddleware, requireJwtSession, (req, res) => {
  const db = loadDB();
  const ws = getOrCreateWorkspace(db, req.user);
  const { metaPhoneNumberId, metaAccessToken, metaVerifyToken, clearMetaAccessToken } = req.body || {};

  ws.whatsapp.mode = 'meta_cloud';
  if (metaPhoneNumberId !== undefined) {
    ws.whatsapp.metaPhoneNumberId = String(metaPhoneNumberId || '').trim();
  }
  if (clearMetaAccessToken === true) {
    ws.whatsapp.metaAccessToken = '';
  } else if (!isMaskedOrBlankSecret(metaAccessToken)) {
    ws.whatsapp.metaAccessToken = String(metaAccessToken).trim();
  }
  if (!isMaskedOrBlankSecret(metaVerifyToken)) {
    ws.whatsapp.metaVerifyToken = String(metaVerifyToken).trim();
  }
  ws.whatsapp.status = (ws.whatsapp.metaPhoneNumberId && ws.whatsapp.metaAccessToken) ? 'connected' : 'disconnected';
  addActivityLog(ws, 'shield-check', 'API Oficial da Meta configurada', 'Plano gratuito de até 1.000 conversas/mês pronto para uso.');
  saveDB(db);
  res.json({ success: true, workspace: sanitizeWorkspaceForClient(ws) });
});

app.post('/api/whatsapp/send-test', authMiddleware, async (req, res) => {
  try {
    const { phone, message } = req.body || {};
    if (!phone || !message) {
      return res.status(400).json({ error: 'Informe o número com DDD e a mensagem de teste.' });
    }
    const result = await sendWhatsAppMessage(req.user.id, phone, message);
    const db = loadDB();
    const workspace = getOrCreateWorkspace(db, req.user);
    res.json({ success: Boolean(result?.sent), waSent: Boolean(result?.sent), result, workspace: sanitizeWorkspaceForClient(workspace) });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

/* =========================================================================
   3.5. CONTATOS & CONVERSAS ESTILO WHATSAPP WEB (API REAL)
   ========================================================================= */
app.get('/api/whatsapp/inbox', authMiddleware, (req, res) => {
  const db = loadDB();
  const ws = getOrCreateWorkspace(db, req.user);
  const live = getSessionState(req.user.id);
  const filter = String(req.query.filter || 'all').trim().toLowerCase();

  const allConversations = [...(ws.conversations || [])].sort(
    (a, b) => new Date(b.lastMessageAt || 0) - new Date(a.lastMessageAt || 0)
  );
  const unreadCount = allConversations.filter(c => Number(c.unreadCount || 0) > 0).length;
  const pendingCount = allConversations.filter(isPendingConversation).length;

  let filtered = allConversations;
  if (filter === 'unread') {
    filtered = allConversations.filter(c => Number(c.unreadCount || 0) > 0);
  } else if (filter === 'pending') {
    filtered = allConversations.filter(isPendingConversation);
  }

  const hasLimit = req.query.limit !== undefined && String(req.query.limit).trim() !== '';
  const limitNum = hasLimit ? Math.max(1, Math.min(500, parseInt(req.query.limit, 10) || 100)) : null;
  const offsetNum = Math.max(0, parseInt(req.query.offset || '0', 10) || 0);
  const conversations = hasLimit ? filtered.slice(offsetNum, offsetNum + limitNum) : filtered;

  const contactsMap = new Map();
  for (const c of (ws.waContacts || [])) {
    const key = c.phone || c.jid;
    if (key) contactsMap.set(key, c);
  }
  for (const conv of allConversations) {
    const key = conv.customerPhone || conv.jid;
    if (key && !contactsMap.has(key)) {
      contactsMap.set(key, {
        jid: conv.jid || (conv.customerPhone ? `${conv.customerPhone}@s.whatsapp.net` : ''),
        phone: conv.customerPhone || '',
        name: conv.customerName || `+${conv.customerPhone}`,
        avatarUrl: conv.avatarUrl || '',
        updatedAt: conv.lastMessageAt
      });
    }
  }
  const contacts = Array.from(contactsMap.values()).sort((a, b) =>
    String(a.name || '').localeCompare(String(b.name || ''), 'pt-BR')
  );
  res.json({
    live,
    contacts,
    total: filtered.length,
    unreadCount,
    pendingCount,
    limit: limitNum,
    offset: offsetNum,
    conversations
  });
});

app.post('/api/whatsapp/chats/start', authMiddleware, async (req, res) => {
  try {
    const { phone, name = '', jid = '', initialMessage = '' } = req.body || {};
    if (!phone && !jid) {
      return res.status(400).json({ error: 'Informe o número com DDD ou selecione um contato.' });
    }

    // Verify number exists on WhatsApp and get the official JID (with exact BR 9th-digit variant!)
    const resolved = await verifyAndResolvePhoneForUser(req.user.id, jid || phone);

    const db = loadDB();
    const ws = getOrCreateWorkspace(db, req.user);
    upsertContactInWorkspace(ws, { jid: resolved.jid, phone: resolved.phone, name });
    const conv = findOrCreateConversation(ws, { jid: resolved.jid, phone: resolved.phone, customerName: name });
    conv.jid = resolved.jid;
    conv.customerPhone = resolved.phone;
    if (conv.jid && !conv.avatarUrl) {
      const pic = await fetchContactAvatar(req.user.id, conv.jid);
      if (pic) conv.avatarUrl = pic;
    }
    saveDB(db);

    let sendRes = null;
    const cleanInitMsg = String(initialMessage || '').trim();
    if (cleanInitMsg) {
      sendRes = await sendWhatsAppMessage(req.user.id, resolved.jid, cleanInitMsg, { recordInChat: true });
      if (!sendRes.sent) {
        return res.status(400).json({ error: sendRes.reason || 'Conecte o WhatsApp primeiro para enviar mensagens reais.' });
      }
    }

    const freshDb = loadDB();
    const freshWs = getOrCreateWorkspace(freshDb, req.user);
    const freshConv = (freshWs.conversations || []).find(c => c.id === conv.id) || conv;
    res.json({ success: true, verified: Boolean(resolved.verified), waSent: cleanInitMsg ? Boolean(sendRes?.sent) : undefined, sendRes, conversation: freshConv, workspace: sanitizeWorkspaceForClient(freshWs) });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/whatsapp/chats/mark-all-read', authMiddleware, (req, res) => {
  const db = loadDB();
  const ws = getOrCreateWorkspace(db, req.user);
  let updated = 0;
  let keptPending = 0;

  for (const conv of (ws.conversations || [])) {
    if (isPendingConversation(conv)) {
      if (Number(conv.unreadCount || 0) > 0) keptPending++;
      continue;
    }
    if (Number(conv.unreadCount || 0) > 0) {
      conv.unreadCount = 0;
      updated++;
      markChatReadOnWhatsApp(req.user.id, conv).catch(() => {});
    }
  }

  if (updated > 0) {
    ws.updatedAt = new Date().toISOString();
    addActivityLog(
      ws,
      'check-check',
      `${updated} conversa(s) marcada(s) como lida(s)`,
      keptPending > 0 ? `${keptPending} conversa(s) pendente(s) do dono mantida(s) em aberto.` : 'Caixa de entrada atualizada.'
    );
    saveDB(db);
  }

  res.json({ success: true, updated, keptPending, workspace: sanitizeWorkspaceForClient(ws) });
});

app.post('/api/whatsapp/chats/:id/send', authMiddleware, async (req, res) => {
  try {
    const { text } = req.body || {};
    if (!text || !String(text).trim()) {
      return res.status(400).json({ error: 'Digite uma mensagem para enviar.' });
    }
    const db = loadDB();
    const ws = getOrCreateWorkspace(db, req.user);
    const conv = (ws.conversations || []).find(c => c.id === req.params.id);
    if (!conv) return res.status(404).json({ error: 'Conversa não encontrada.' });

    const target = conv.jid || conv.customerPhone;
    const sendRes = await sendWhatsAppMessage(req.user.id, target, String(text).trim(), { recordInChat: true });

    if (!sendRes.sent) {
      return res.status(400).json({
        error: sendRes.reason || 'Seu WhatsApp está desconectado! Vá na aba "Conectar WhatsApp" e escaneie o QR Code para enviar mensagens reais.'
      });
    }

    const updatedDb = loadDB();
    const updatedWs = getOrCreateWorkspace(updatedDb, req.user);
    const updatedConv = (updatedWs.conversations || []).find(
      c => c.id === req.params.id || (sendRes.jid && c.jid === sendRes.jid)
    );
    if (updatedConv && sendRes.jid) {
      updatedConv.jid = sendRes.jid;
      updatedConv.customerPhone = sendRes.phone || updatedConv.customerPhone;
      saveDB(updatedDb);
    }
    res.json({ success: true, waSent: true, sendRes, conversation: updatedConv, workspace: sanitizeWorkspaceForClient(updatedWs) });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/whatsapp/chats/:id/read', authMiddleware, (req, res) => {
  const db = loadDB();
  const ws = getOrCreateWorkspace(db, req.user);
  const conv = (ws.conversations || []).find(c => c.id === req.params.id);
  if (conv) {
    if (isPendingConversation(conv)) {
      conv.unreadCount = Math.max(1, Number(conv.unreadCount || 0));
      saveDB(db);
      return res.json({ success: true, keptUnread: true, unreadCount: conv.unreadCount });
    }
    conv.unreadCount = 0;
    saveDB(db);
    markChatReadOnWhatsApp(req.user.id, conv).catch(() => {});
  }
  res.json({ success: true, keptUnread: false });
});

app.patch('/api/whatsapp/chats/:id/ai-toggle', authMiddleware, (req, res) => {
  const db = loadDB();
  const ws = getOrCreateWorkspace(db, req.user);
  const conv = (ws.conversations || []).find(c => c.id === req.params.id);
  if (!conv) return res.status(404).json({ error: 'Conversa não encontrada.' });

  conv.aiPaused = !conv.aiPaused;
  saveDB(db);
  res.json({ success: true, aiPaused: conv.aiPaused, conversation: conv, workspace: sanitizeWorkspaceForClient(ws) });
});

app.patch('/api/whatsapp/chats/:id/lead-status', authMiddleware, (req, res) => {
  const db = loadDB();
  const ws = getOrCreateWorkspace(db, req.user);
  const conv = (ws.conversations || []).find(c => c.id === req.params.id);
  if (!conv) return res.status(404).json({ error: 'Lead / conversa não encontrado.' });

  const b = req.body || {};
  const rawStatus = b.leadStatus ?? b.status;
  const nextStatus = rawStatus !== undefined ? normalizeLeadStatus(rawStatus) : '';
  if (rawStatus !== undefined && !nextStatus) {
    return res.status(400).json({ error: `Status de lead inválido. Use um de: ${VALID_LEAD_STATUSES.join(', ')}.` });
  }

  if (nextStatus) conv.leadStatus = nextStatus;
  if (b.leadSummary !== undefined || b.summary !== undefined) {
    conv.leadSummary = String(b.leadSummary ?? b.summary ?? '').trim();
  }
  if (!conv.crm || typeof conv.crm !== 'object') conv.crm = {};
  if (nextStatus) conv.crm.status = nextStatus;
  if (b.contactResult !== undefined || b.resultadoContato !== undefined) {
    conv.crm.contactResult = String(b.contactResult ?? b.resultadoContato ?? '').trim();
  }
  const temp = clampTemperature(b.temperature ?? b.temperatura);
  if (temp !== null) conv.crm.temperature = temp;
  const botFlag = parseBoolFlag(b.hasBot ?? b.possuiBot);
  if (botFlag !== null) {
    conv.crm.hasBot = botFlag;
    conv.crm.notes = appendBotTagToNotes(conv.crm.notes || '', botFlag);
  }
  if (b.answeredBy !== undefined || b.quemRespondeu !== undefined) {
    conv.crm.answeredBy = String(b.answeredBy ?? b.quemRespondeu ?? '').trim();
  }
  if (b.nextStep !== undefined || b.proximoPasso !== undefined) {
    conv.crm.nextStep = String(b.nextStep ?? b.proximoPasso ?? '').trim();
  }
  if (b.notes !== undefined || b.observacoes !== undefined) {
    const incomingNotes = String(b.notes ?? b.observacoes ?? '').trim();
    conv.crm.notes = botFlag !== null ? appendBotTagToNotes(incomingNotes, botFlag) : incomingNotes;
  }
  conv.crm.updatedAt = new Date().toISOString();

  const labels = {
    quente: '🔥 Lead Quente',
    morno: '🟡 Lead Morno',
    novo: '🟢 Lead Novo',
    em_contato: '📞 Em Contato',
    aguardando_resposta: '⏳ Aguardando Resposta',
    qualificado: '⭐ Qualificado',
    reuniao: '📅 Reunião',
    proposta: '📄 Proposta',
    negociacao: '🤝 Negociação',
    fechado: '✅ Fechado',
    perdido: '❄️ Desistiu',
    sem_interesse: '🚫 Sem Interesse',
    bloqueado: '⛔ Bloqueado',
    pedido: '🛍️ Virou Pedido'
  };
  addActivityLog(
    ws,
    nextStatus === 'quente' ? 'flame' : 'tag',
    `Lead atualizado: ${conv.customerName || conv.customerPhone}`,
    `Classificado como ${labels[conv.leadStatus] || conv.leadStatus}${conv.crm.hasBot ? ' (possui bot)' : ''}`
  );
  saveDB(db);
  res.json({ success: true, conversation: conv, workspace: sanitizeWorkspaceForClient(ws) });
});

/* =========================================================================
   3.6. CHAVES DE API PRÓPRIAS (ea_live_...) + LEADS & CONVERSAS API
   ========================================================================= */
function findClientByPhoneOrName(ws, { phone = '', name = '' } = {}) {
  const clients = Array.isArray(ws?.clients) ? ws.clients : [];
  if (String(phone || '').replace(/\D/g, '').length >= 8) {
    const byPhone = clients.find(cl => (cl.phones || []).some(p => phonesMatchBR(p, phone)));
    if (byPhone) return byPhone;
  }
  const normN = normalizeSimple(name);
  if (normN.length >= 3 && normN !== 'cliente' && !normN.startsWith('lead ')) {
    const byName = clients.find(cl => (cl.names || []).some(n => normalizeSimple(n) === normN));
    if (byName) return byName;
  }
  return null;
}

app.get('/api/keys', authMiddleware, requireJwtSession, (req, res) => {
  const db = loadDB();
  const ws = getOrCreateWorkspace(db, req.user);
  const keys = Array.isArray(ws.apiKeys?.personalApiKeys)
    ? ws.apiKeys.personalApiKeys.filter(k => k && !k.revokedAt).map(sanitizeApiKeyEntry)
    : [];
  res.json({ keys });
});

app.post('/api/keys', authMiddleware, requireJwtSession, (req, res) => {
  const db = loadDB();
  const ws = getOrCreateWorkspace(db, req.user);
  if (!ws.apiKeys || typeof ws.apiKeys !== 'object') ws.apiKeys = {};
  if (!Array.isArray(ws.apiKeys.personalApiKeys)) ws.apiKeys.personalApiKeys = [];

  const activeCount = ws.apiKeys.personalApiKeys.filter(k => k && !k.revokedAt).length;
  if (activeCount >= 10) {
    return res.status(400).json({ error: 'Limite de 10 chaves ativas atingido. Revogue uma chave antiga antes de criar outra.' });
  }

  const label = String(req.body?.label || 'Chave API').trim();
  const { rawKey, entry } = generatePersonalApiKey(label);
  ws.apiKeys.personalApiKeys.unshift(entry);
  addActivityLog(ws, 'key-round', `Nova chave de API criada: ${entry.label}`, `Prefixo ${entry.prefix} — guarde em local seguro.`);
  saveDB(db);
  res.json({ success: true, apiKey: rawKey, key: sanitizeApiKeyEntry(entry) });
});

app.delete('/api/keys/:id', authMiddleware, requireJwtSession, (req, res) => {
  const db = loadDB();
  const ws = getOrCreateWorkspace(db, req.user);
  const list = ws.apiKeys?.personalApiKeys;
  if (!Array.isArray(list)) return res.status(404).json({ error: 'Chave não encontrada.' });
  const target = list.find(k => k && k.id === req.params.id && !k.revokedAt);
  if (!target) return res.status(404).json({ error: 'Chave não encontrada ou já revogada.' });
  target.revokedAt = new Date().toISOString();
  addActivityLog(ws, 'key-round', `Chave de API revogada: ${target.label}`, `Prefixo ${target.prefix} não funciona mais.`);
  saveDB(db);
  res.json({ success: true, revokedId: target.id });
});

// Read Leads (with matched CL client, CRM metadata, response & suspectedBot stats)
app.get('/api/leads', authMiddleware, (req, res) => {
  const db = loadDB();
  const ws = getOrCreateWorkspace(db, req.user);
  const q = normalizeSimple(req.query.q || '');
  const statusFilter = normalizeLeadStatus(req.query.status || '');
  const hasBotFilter = parseBoolFlag(req.query.hasBot);
  const respondedFilter = parseBoolFlag(req.query.responded);
  const answeredByFilter = normalizeSimple(req.query.answeredBy || '');
  const cityFilter = normalizeSimple(req.query.city || '');
  const catFilter = normalizeSimple(req.query.category || '');
  const minTemp = clampTemperature(req.query.minTemp);
  const maxTemp = clampTemperature(req.query.maxTemp);
  const includeMessages = req.query.includeMessages || 'summary';
  const msgLimit = req.query.msgLimit || 50;
  const limit = Math.max(1, Math.min(500, parseInt(req.query.limit || '100', 10) || 100));
  const offset = Math.max(0, parseInt(req.query.offset || '0', 10) || 0);

  const enriched = (ws.conversations || [])
    .map(conv => {
      const cl = findClientByPhoneOrName(ws, { phone: conv.customerPhone, name: conv.customerName });
      return summarizeConversationForApi(conv, cl, { includeMessages, msgLimit });
    })
    .sort((a, b) => new Date(b.lastMessageAt || 0) - new Date(a.lastMessageAt || 0));

  const filtered = enriched.filter(item => {
    if (statusFilter && item.crm.status !== statusFilter && item.leadStatus !== statusFilter) return false;
    if (hasBotFilter !== null && item.crm.hasBotEffective !== hasBotFilter) return false;
    if (respondedFilter !== null && item.conversationStats.customerResponded !== respondedFilter) return false;
    if (answeredByFilter && !normalizeSimple(item.crm.answeredBy).includes(answeredByFilter)) return false;
    if (cityFilter && !normalizeSimple(item.client?.city || '').includes(cityFilter)) return false;
    if (catFilter && !normalizeSimple(item.client?.category || '').includes(catFilter)) return false;
    if (minTemp !== null && (item.crm.temperature === null || item.crm.temperature < minTemp)) return false;
    if (maxTemp !== null && (item.crm.temperature === null || item.crm.temperature > maxTemp)) return false;
    if (q) {
      const hay = normalizeSimple([
        item.customerName,
        item.customerPhone,
        item.leadSummary,
        item.crm.notes,
        item.crm.nextStep,
        item.crm.contactResult,
        item.client?.address,
        item.client?.city,
        item.client?.category
      ].join(' '));
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  const byStatus = {};
  let respondedCount = 0;
  let suspectedBots = 0;
  let confirmedBots = 0;
  for (const item of filtered) {
    const st = item.crm.status || item.leadStatus || 'novo';
    byStatus[st] = (byStatus[st] || 0) + 1;
    if (item.conversationStats.customerResponded) respondedCount++;
    if (item.conversationStats.suspectedBot) suspectedBots++;
    if (item.crm.hasBot === true) confirmedBots++;
  }

  res.json({
    total: filtered.length,
    limit,
    offset,
    stats: {
      total: filtered.length,
      responded: respondedCount,
      suspectedBots,
      confirmedBots,
      byStatus
    },
    leads: filtered.slice(offset, offset + limit)
  });
});

// Update (or create) Lead CRM fields by phone number
function handleUpdateLeadByPhone(req, res, phoneOverride = '') {
  const db = loadDB();
  const ws = getOrCreateWorkspace(db, req.user);
  const b = req.body || {};

  const rawPhone = String(phoneOverride || b.phone || b.telefone || b.whatsapp || '').trim();
  if (rawPhone.replace(/\D/g, '').length < 8) {
    return res.status(400).json({ error: 'Informe um telefone válido com DDD (mínimo 8 dígitos).' });
  }

  const normalizedPhone = normalizePhone(rawPhone);
  let conv = (ws.conversations || []).find(c =>
    phonesMatchBR(c.customerPhone, rawPhone) || phonesMatchBR(c.jid, rawPhone)
  );

  const matchedClient = findClientByPhoneOrName(ws, { phone: rawPhone, name: b.name || b.nome || '' });
  const createIfMissing = b.createIfMissing !== false;

  if (!conv) {
    if (!createIfMissing) {
      return res.status(404).json({ error: 'Nenhum lead/conversa encontrado para este telefone.' });
    }
    const leadName = String(b.name || b.nome || matchedClient?.names?.[0] || `+${normalizedPhone}`).trim();
    conv = {
      id: `conv_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
      jid: `${normalizedPhone}@s.whatsapp.net`,
      customerName: leadName,
      customerPhone: normalizedPhone,
      avatarUrl: '',
      leadStatus: 'novo',
      leadSummary: '',
      crm: {},
      aiPaused: false,
      unreadCount: 0,
      messages: [],
      lastMessageAt: new Date().toISOString()
    };
    if (!Array.isArray(ws.conversations)) ws.conversations = [];
    ws.conversations.unshift(conv);
  }

  if (b.name || b.nome) conv.customerName = String(b.name || b.nome).trim();
  if (!conv.crm || typeof conv.crm !== 'object') conv.crm = {};

  const rawStatus = b.status ?? b.leadStatus;
  if (rawStatus !== undefined && String(rawStatus).trim() !== '') {
    const cleanStatus = normalizeLeadStatus(rawStatus);
    if (!cleanStatus) {
      return res.status(400).json({ error: `Status inválido. Use um de: ${VALID_LEAD_STATUSES.join(', ')}.` });
    }
    conv.leadStatus = cleanStatus;
    conv.crm.status = cleanStatus;
  }

  if (b.summary !== undefined || b.leadSummary !== undefined) {
    conv.leadSummary = String(b.summary ?? b.leadSummary ?? '').trim();
  }
  if (b.contactResult !== undefined || b.resultadoContato !== undefined) {
    conv.crm.contactResult = String(b.contactResult ?? b.resultadoContato ?? '').trim();
  }
  if (b.temperature !== undefined || b.temperatura !== undefined) {
    const t = clampTemperature(b.temperature ?? b.temperatura);
    if (t === null && String(b.temperature ?? b.temperatura ?? '').trim() !== '') {
      return res.status(400).json({ error: 'Temperatura deve ser um número entre 0 e 10.' });
    }
    conv.crm.temperature = t;
  }

  const rawBot = b.hasBot ?? b.possuiBot;
  const botFlag = parseBoolFlag(rawBot);
  if (botFlag !== null) {
    conv.crm.hasBot = botFlag;
    conv.crm.notes = appendBotTagToNotes(conv.crm.notes || '', botFlag);
  }

  if (b.answeredBy !== undefined || b.quemRespondeu !== undefined) {
    conv.crm.answeredBy = String(b.answeredBy ?? b.quemRespondeu ?? '').trim();
  }
  if (b.nextStep !== undefined || b.proximoPasso !== undefined) {
    conv.crm.nextStep = String(b.nextStep ?? b.proximoPasso ?? '').trim();
  }
  if (b.notes !== undefined || b.observacoes !== undefined) {
    const incomingNotes = String(b.notes ?? b.observacoes ?? '').trim();
    conv.crm.notes = botFlag !== null
      ? appendBotTagToNotes(incomingNotes, botFlag)
      : (conv.crm.hasBot === true ? appendBotTagToNotes(incomingNotes, true) : incomingNotes);
  }
  if (b.aiPaused !== undefined) conv.aiPaused = Boolean(b.aiPaused);
  conv.crm.updatedAt = new Date().toISOString();

  // Sync useful fields back onto the matched CL client card (preserving existing data!)
  if (matchedClient) {
    if (botFlag !== null) {
      matchedClient.notes = appendBotTagToNotes(matchedClient.notes || '', botFlag);
    }
    if (b.city !== undefined || b.cidade !== undefined) matchedClient.city = String(b.city ?? b.cidade ?? '').trim();
    if (b.category !== undefined || b.categoria !== undefined) matchedClient.category = String(b.category ?? b.categoria ?? '').trim();
    if (b.address !== undefined || b.endereco !== undefined) matchedClient.address = String(b.address ?? b.endereco ?? '').trim();
    if (b.clientNotes !== undefined) matchedClient.notes = String(b.clientNotes || '').trim();
    matchedClient.updatedAt = new Date().toISOString();
  }

  addActivityLog(
    ws,
    conv.crm.hasBot ? 'bot' : 'tag',
    `Lead atualizado via API: ${conv.customerName}`,
    `Status: ${conv.crm.status || conv.leadStatus}${conv.crm.temperature !== undefined && conv.crm.temperature !== null ? ` • Temp: ${conv.crm.temperature}/10` : ''}${conv.crm.hasBot ? ' • (possui bot)' : ''}`
  );
  saveDB(db);

  return res.json({
    success: true,
    lead: summarizeConversationForApi(conv, matchedClient, { includeMessages: 'summary' })
  });
}

app.post('/api/leads/:id/stock-check/resolve', authMiddleware, async (req, res) => {
  try {
    const { decision = 'available', price = '', note = '', createOrder = false, qty = null, paymentMethod = 'A combinar' } = req.body || {};
    if (!['available', 'unavailable'].includes(decision)) {
      return res.status(400).json({ error: 'Informe decision: "available" ou "unavailable".' });
    }
    const result = await resolvePendingStockCheck({
      userId: req.user.id,
      convId: req.params.id,
      decision,
      price,
      note,
      createOrder: Boolean(createOrder),
      qty,
      paymentMethod
    });
    if (result && result.workspace) {
      result.workspace = sanitizeWorkspaceForClient(result.workspace);
    }
    res.json(result);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.patch('/api/leads/by-phone', authMiddleware, (req, res) => handleUpdateLeadByPhone(req, res));
app.patch('/api/leads/:phone', authMiddleware, (req, res) => handleUpdateLeadByPhone(req, res, req.params.phone));

// Read Conversations (structured for scripts/agents without opening each chat in the browser)
app.get('/api/conversations', authMiddleware, (req, res) => {
  const db = loadDB();
  const ws = getOrCreateWorkspace(db, req.user);
  const rawPhoneFilter = String(req.query.phone || '').trim();
  const unreadOnly = parseBoolFlag(req.query.unreadOnly) === true;
  const respondedFilter = parseBoolFlag(req.query.responded);
  const hasBotFilter = parseBoolFlag(req.query.hasBot);
  const includeMessages = req.query.includeMessages !== undefined ? req.query.includeMessages : 'summary';
  const msgLimit = req.query.msgLimit || 50;
  const limit = Math.max(1, Math.min(500, parseInt(req.query.limit || '100', 10) || 100));
  const offset = Math.max(0, parseInt(req.query.offset || '0', 10) || 0);

  let list = (ws.conversations || [])
    .map(conv => {
      const cl = findClientByPhoneOrName(ws, { phone: conv.customerPhone, name: conv.customerName });
      return summarizeConversationForApi(conv, cl, { includeMessages, msgLimit });
    })
    .sort((a, b) => new Date(b.lastMessageAt || 0) - new Date(a.lastMessageAt || 0));

  if (rawPhoneFilter.replace(/\D/g, '').length >= 8) {
    list = list.filter(c => phonesMatchBR(c.customerPhone, rawPhoneFilter) || phonesMatchBR(c.jid, rawPhoneFilter));
  }
  if (unreadOnly) list = list.filter(c => c.unreadCount > 0);
  if (respondedFilter !== null) list = list.filter(c => c.conversationStats.customerResponded === respondedFilter);
  if (hasBotFilter !== null) list = list.filter(c => c.crm.hasBotEffective === hasBotFilter);

  res.json({
    total: list.length,
    limit,
    offset,
    conversations: list.slice(offset, offset + limit)
  });
});

app.get('/api/conversations/by-phone/:phone', authMiddleware, (req, res) => {
  const db = loadDB();
  const ws = getOrCreateWorkspace(db, req.user);
  const rawPhone = String(req.params.phone || '').trim();
  if (rawPhone.replace(/\D/g, '').length < 8) return res.status(400).json({ error: 'Informe um telefone válido com DDD.' });

  const conv = (ws.conversations || []).find(c => phonesMatchBR(c.customerPhone, rawPhone) || phonesMatchBR(c.jid, rawPhone));
  if (!conv) return res.status(404).json({ error: 'Conversa não encontrada para este telefone.' });

  const cl = findClientByPhoneOrName(ws, { phone: conv.customerPhone, name: conv.customerName });
  const msgLimit = req.query.msgLimit || 200;
  res.json({
    conversation: summarizeConversationForApi(conv, cl, { includeMessages: 'full', msgLimit })
  });
});

app.delete('/api/whatsapp/chats/:id', authMiddleware, (req, res) => {
  const db = loadDB();
  const ws = getOrCreateWorkspace(db, req.user);
  const existing = (ws.conversations || []).find(c => c.id === req.params.id);
  if (!existing) return res.status(404).json({ error: 'Conversa não encontrada.' });

  ws.conversations = (ws.conversations || []).filter(c => c.id !== req.params.id);
  addActivityLog(ws, 'trash-2', `Conversa apagada: ${existing.customerName || existing.customerPhone}`, 'Conversa removida do painel (seu contato continua salvo na aba Contatos).');
  ws.updatedAt = new Date().toISOString();
  saveDB(db);
  res.json({ success: true, deletedId: req.params.id, workspace: sanitizeWorkspaceForClient(ws) });
});

app.delete('/api/whatsapp/chats', authMiddleware, requireJwtSession, (req, res) => {
  const db = loadDB();
  const ws = getOrCreateWorkspace(db, req.user);
  const scope = String(req.query?.scope || req.body?.scope || 'unread');
  const includePending =
    req.query?.includePending === 'true' ||
    req.body?.includePending === true ||
    req.body?.includePending === 'true';
  const before = (ws.conversations || []).length;
  let keptPending = 0;

  if (scope === 'all') {
    ws.conversations = [];
  } else {
    ws.conversations = (ws.conversations || []).filter(c => {
      const isUnread = Number(c.unreadCount || 0) > 0;
      if (!isUnread) return true;
      if (!includePending && isPendingConversation(c)) {
        keptPending++;
        return true;
      }
      return false;
    });
  }

  const removedCount = before - ws.conversations.length;
  if (removedCount > 0) {
    addActivityLog(
      ws,
      'trash-2',
      scope === 'all' ? `${removedCount} conversa(s) apagada(s)` : `${removedCount} conversa(s) em aberto apagada(s)`,
      keptPending > 0
        ? `Lista limpa (${keptPending} pendência(s) do dono preservada(s)).`
        : 'Lista de conversas limpa no painel e no Supabase.'
    );
    ws.updatedAt = new Date().toISOString();
    saveDB(db);
  }
  res.json({ success: true, removedCount, keptPending, workspace: sanitizeWorkspaceForClient(ws) });
});

// Meta Official Cloud API Webhook (GET verification + POST incoming messages)
app.get('/api/webhook/meta/:workspaceId', webhookRateLimiter, (req, res) => {
  const mode = req.query['hub.mode'];
  const token = String(req.query['hub.verify_token'] || '');
  const challenge = req.query['hub.challenge'];
  const db = loadDB();
  const ws = Object.values(db.workspaces || {}).find(w => w.id === req.params.workspaceId);
  const expected = String(ws?.whatsapp?.metaVerifyToken || '');

  if (mode === 'subscribe' && ws && expected && safeStringEqual(token, expected)) {
    return res.status(200).send(challenge);
  }
  return res.sendStatus(403);
});

app.post('/api/webhook/meta/:workspaceId', webhookRateLimiter, async (req, res) => {
  const metaAppSecret = String(process.env.META_APP_SECRET || '').trim();
  if (metaAppSecret) {
    const sigHeader = String(req.headers['x-hub-signature-256'] || '').trim();
    const rawBuf = req.rawBody;
    if (!sigHeader.startsWith('sha256=') || !Buffer.isBuffer(rawBuf)) {
      return res.sendStatus(403);
    }
    const expectedSig = 'sha256=' + crypto.createHmac('sha256', metaAppSecret).update(rawBuf).digest('hex');
    if (!safeStringEqual(sigHeader, expectedSig)) {
      return res.sendStatus(403);
    }
  }

  res.sendStatus(200);
  try {
    const db = loadDB();
    const ws = Object.values(db.workspaces || {}).find(w => w.id === req.params.workspaceId);
    if (!ws) return;

    const ownerUser = (db.users || []).find(u => u.id === ws.userId) || null;
    const access = computeAccessStatus(ws, ownerUser);
    if (access.blocked) {
      return;
    }

    const entry = req.body?.entry?.[0]?.changes?.[0]?.value;
    const msg = entry?.messages?.[0];
    if (!msg) return;

    const from = msg.from;
    const contactName = entry?.contacts?.[0]?.profile?.name || `Cliente ${String(from).slice(-4)}`;
    const text = msg.text?.body || '';
    if (!text) return;

    await processIncomingMessage({
      userId: ws.userId,
      customerPhone: from,
      customerName: contactName,
      text,
      isAudio: false,
      replyCallback: async (replyText) => {
        await sendWhatsAppMessage(ws.userId, from, replyText);
      }
    });
  } catch (err) {
    console.error('[Meta Webhook Error]:', err.message);
  }
});

/* =========================================================================
   4. SIMULADOR DE WHATSAPP AO VIVO (TEXTO + GRAVAÇÃO DE ÁUDIO)
   ========================================================================= */
app.post('/api/simulator/reset', authMiddleware, (req, res) => {
  try {
    const db = loadDB();
    const ws = getOrCreateWorkspace(db, req.user);
    const simTail = '999990000';
    ws.conversations = (ws.conversations || []).filter(c => {
      const ph = String(c.customerPhone || '').replace(/\D/g, '');
      return !ph.endsWith(simTail);
    });
    saveDB(db);
    res.json({ success: true, workspace: sanitizeWorkspaceForClient(ws) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/simulator/message', authMiddleware, async (req, res) => {
  try {
    const { text, customerName = 'Cliente Teste', customerPhone = '5511999990000' } = req.body || {};
    if (!text || !String(text).trim()) {
      return res.status(400).json({ error: 'Digite uma mensagem para testar a IA.' });
    }
    const aiResult = await processIncomingMessage({
      userId: req.user.id,
      customerPhone,
      customerName,
      text: String(text).trim(),
      isAudio: false,
      isSimulation: true
    });
    const db = loadDB();
    const workspace = getOrCreateWorkspace(db, req.user);
    res.json({ success: true, aiResult, workspace: sanitizeWorkspaceForClient(workspace) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/simulator/audio', authMiddleware, upload.single('audio'), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: 'Nenhum áudio recebido para transcrição.' });
    }
    const db = loadDB();
    const ws = getOrCreateWorkspace(db, req.user);
    const transcript = await transcribeAudioBuffer({
      buffer: req.file.buffer,
      filename: req.file.originalname || 'audio.webm',
      mimeType: req.file.mimetype || 'audio/webm',
      apiKey: ws.apiKeys?.groqKey,
      products: ws.products,
      businessName: ws.business?.name
    });

    if (!transcript) {
      return res.status(400).json({ error: 'Não consegui ouvir fala clara nesse áudio. Tente falar um pouco mais perto do microfone.' });
    }

    const aiResult = await processIncomingMessage({
      userId: req.user.id,
      customerPhone: '5511999990000',
      customerName: 'Cliente Teste (Áudio)',
      text: transcript,
      isAudio: true,
      audioTranscript: transcript,
      isSimulation: true
    });

    const updatedDb = loadDB();
    const workspace = getOrCreateWorkspace(updatedDb, req.user);
    res.json({ success: true, transcript, aiResult, workspace: sanitizeWorkspaceForClient(workspace) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/* =========================================================================
   5. CLARA — AVATAR GUIA SIMPÁTICA PARA LEIGOS
   ========================================================================= */
app.post('/api/clara/help', authMiddleware, async (req, res) => {
  try {
    const { question, currentTab, history = [], activeChatId = '' } = req.body || {};
    if (!question || !String(question).trim()) {
      return res.status(400).json({ error: 'Escreva sua dúvida ou comando para a Clara.' });
    }
    const db = loadDB();
    getOrCreateWorkspace(db, req.user);
    const result = await runClaraCoordinator({
      userId: req.user.id,
      question: String(question).trim(),
      currentTab: currentTab || 'home',
      history: Array.isArray(history) ? history : [],
      activeChatId: String(activeChatId || '').trim()
    });
    res.json({
      success: true,
      answer: result.answer,
      dialogTrace: result.dialogTrace || [],
      executedActions: result.executedActions || [],
      pendingClarification: Boolean(result.pendingClarification),
      workspace: sanitizeWorkspaceForClient(result.workspace)
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/* =========================================================================
   6. AGENDA & LEMBRETES AUTOMÁTICOS
   ========================================================================= */
app.get('/api/appointments', authMiddleware, (req, res) => {
  const db = loadDB();
  const ws = getOrCreateWorkspace(db, req.user);
  const appointments = [...(ws.appointments || [])].sort(
    (a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0)
  );
  res.json({ appointments });
});

app.post('/api/appointments', authMiddleware, async (req, res) => {
  const db = loadDB();
  const ws = getOrCreateWorkspace(db, req.user);
  if (!Array.isArray(ws.appointments)) ws.appointments = [];
  const { customerName, customerPhone, service, date, time } = req.body || {};

  if (!customerName || !date || !time) {
    return res.status(400).json({ error: 'Preencha nome do cliente, data e horário.' });
  }

  const appt = {
    id: `appt_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
    customerName: String(customerName).trim(),
    customerPhone: String(customerPhone || '').trim(),
    service: String(service || 'Atendimento').trim(),
    date: String(date).trim(),
    time: String(time).trim(),
    status: 'confirmado',
    reminderSent: false,
    createdAt: new Date().toISOString()
  };
  ws.appointments.unshift(appt);
  ws.stats.appointmentsBooked = Number(ws.stats.appointmentsBooked || 0) + 1;
  addActivityLog(ws, 'calendar-check', `Agendamento criado: ${appt.customerName}`, `${appt.service} • ${appt.date} às ${appt.time}`);
  saveDB(db);
  dispatchN8nEvent(ws, 'appointment.created', appt);
  res.json({ success: true, appointment: appt, workspace: sanitizeWorkspaceForClient(ws) });
});

app.patch('/api/appointments/:id', authMiddleware, (req, res) => {
  const db = loadDB();
  const ws = getOrCreateWorkspace(db, req.user);
  const appt = (ws.appointments || []).find(a => a.id === req.params.id);
  if (!appt) return res.status(404).json({ error: 'Agendamento não encontrado.' });

  const b = req.body || {};
  if (b.customerName !== undefined) {
    const clean = String(b.customerName || '').trim();
    if (!clean) return res.status(400).json({ error: 'Nome do cliente não pode ficar vazio.' });
    appt.customerName = clean;
  }
  if (b.customerPhone !== undefined) appt.customerPhone = String(b.customerPhone || '').trim();
  if (b.service !== undefined) appt.service = String(b.service || 'Atendimento').trim() || 'Atendimento';
  if (b.date !== undefined) {
    const cleanDate = String(b.date || '').trim();
    if (!cleanDate) return res.status(400).json({ error: 'Data não pode ficar vazia.' });
    appt.date = cleanDate;
  }
  if (b.time !== undefined) {
    const cleanTime = String(b.time || '').trim();
    if (!cleanTime) return res.status(400).json({ error: 'Horário não pode ficar vazio.' });
    appt.time = cleanTime;
  }
  if (b.status !== undefined) {
    const validStatuses = ['confirmado', 'lembrado', 'concluido', 'cancelado', 'pendente'];
    const st = String(b.status || '').trim();
    if (!validStatuses.includes(st)) {
      return res.status(400).json({ error: `Status inválido. Use: ${validStatuses.join(', ')}.` });
    }
    appt.status = st;
  }
  if (typeof b.reminderSent === 'boolean') appt.reminderSent = b.reminderSent;
  appt.updatedAt = new Date().toISOString();

  saveDB(db);
  res.json({ success: true, appointment: appt, workspace: sanitizeWorkspaceForClient(ws) });
});

app.post('/api/appointments/:id/remind', authMiddleware, async (req, res) => {
  try {
    const db = loadDB();
    const ws = getOrCreateWorkspace(db, req.user);
    const appt = (ws.appointments || []).find(a => a.id === req.params.id);
    if (!appt) return res.status(404).json({ error: 'Agendamento não encontrado.' });

    const msg = `Oi ${appt.customerName}! Passando para lembrar do seu agendamento de *${appt.service}* na *${ws.business.name}* no dia *${appt.date}* às *${appt.time}*. Te esperamos lá! 😊`;
    const sendRes = appt.customerPhone
      ? await sendWhatsAppMessage(req.user.id, appt.customerPhone, msg)
      : { sent: false, simulated: false, reason: 'Agendamento sem número de WhatsApp cadastrado.' };
    const waSent = Boolean(sendRes?.sent);

    const freshDb = loadDB();
    const freshWs = getOrCreateWorkspace(freshDb, req.user);
    const freshAppt = (freshWs.appointments || []).find(a => a.id === req.params.id) || appt;
    if (waSent) {
      freshAppt.reminderSent = true;
      freshAppt.status = 'lembrado';
      freshAppt.remindedAt = new Date().toISOString();
    }
    addActivityLog(
      freshWs,
      'bell-ring',
      waSent ? `Lembrete enviado para ${freshAppt.customerName}` : `Lembrete NÃO enviado para ${freshAppt.customerName}`,
      waSent ? 'Entregue direto no WhatsApp!' : (sendRes?.reason || 'Conecte o WhatsApp para envio real.')
    );
    saveDB(freshDb);
    if (waSent) dispatchN8nEvent(freshWs, 'appointment.reminded', freshAppt);
    res.json({
      success: waSent,
      waSent,
      error: waSent ? undefined : (sendRes?.reason || 'WhatsApp desconectado. Lembrete não foi enviado.'),
      appointment: freshAppt,
      sendRes,
      workspace: sanitizeWorkspaceForClient(freshWs)
    });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.delete('/api/appointments/:id', authMiddleware, (req, res) => {
  const db = loadDB();
  const ws = getOrCreateWorkspace(db, req.user);
  ws.appointments = (ws.appointments || []).filter(a => a.id !== req.params.id);
  saveDB(db);
  res.json({ success: true, workspace: sanitizeWorkspaceForClient(ws) });
});

/* =========================================================================
   7. RECUPERADOR DE PIX / CARRINHO ABANDONADO + WEBHOOK PÚBLICO
   ========================================================================= */
app.get('/api/recoveries', authMiddleware, (req, res) => {
  const db = loadDB();
  const ws = getOrCreateWorkspace(db, req.user);
  const recoveries = [...(ws.recoveries || [])].sort(
    (a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0)
  );
  res.json({ recoveries });
});

app.post('/api/recoveries', authMiddleware, async (req, res) => {
  const db = loadDB();
  const ws = getOrCreateWorkspace(db, req.user);
  if (!Array.isArray(ws.recoveries)) ws.recoveries = [];
  const { customerName, customerPhone, product, value, checkoutUrl, sendNow } = req.body || {};

  if (!customerName || !customerPhone) {
    return res.status(400).json({ error: 'Informe o nome e o WhatsApp do cliente.' });
  }

  const delayMin = Number(ws.automations?.salesRecovery?.delayMinutes || 10);
  const nowIso = new Date().toISOString();
  const rec = {
    id: `rec_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
    customerName: String(customerName).trim(),
    customerPhone: String(customerPhone).trim(),
    product: String(product || 'Pedido / Serviço').trim(),
    value: String(value || '').trim(),
    checkoutUrl: sanitizeMediaUrl(checkoutUrl || ''),
    platform: 'Manual / Painel',
    status: 'agendado',
    scheduledFor: new Date(Date.now() + (sendNow ? 0 : delayMin * 60000)).toISOString(),
    sentAt: null,
    createdAt: nowIso
  };

  let sendRes = null;
  let waSent = false;
  if (sendNow) {
    const msg = (ws.automations?.salesRecovery?.messageTemplate || 'Oi {{nome}}, seu pedido de {{produto}} está te esperando! {{link}}')
      .replace(/\{\{nome\}\}/gi, rec.customerName)
      .replace(/\{\{produto\}\}/gi, rec.product)
      .replace(/\{\{link\}\}/gi, rec.checkoutUrl);
    sendRes = await sendWhatsAppMessage(req.user.id, rec.customerPhone, msg.trim()).catch(e => ({ sent: false, reason: e.message }));
    waSent = Boolean(sendRes?.sent);
    const freshDb = loadDB();
    const freshWs = getOrCreateWorkspace(freshDb, req.user);
    if (!Array.isArray(freshWs.recoveries)) freshWs.recoveries = [];
    if (waSent) {
      rec.status = 'enviado';
      rec.sentAt = new Date().toISOString();
      freshWs.stats.recoveriesSent = Number(freshWs.stats.recoveriesSent || 0) + 1;
      addActivityLog(freshWs, 'banknote', `Recuperação de Pix enviada: ${rec.customerName}`, `${rec.product} ${rec.value ? `(${rec.value})` : ''}`);
    } else {
      rec.status = 'falha_envio';
      rec.sentAt = null;
      rec.lastError = sendRes?.reason || 'WhatsApp desconectado.';
      addActivityLog(freshWs, 'alert-circle', `Recuperação de Pix NÃO entregue: ${rec.customerName}`, rec.lastError);
    }
    freshWs.recoveries.unshift(rec);
    saveDB(freshDb);
    if (waSent) dispatchN8nEvent(freshWs, 'sale.recovery_sent', rec);
    return res.json({ success: waSent, waSent, recovery: rec, sendRes, workspace: sanitizeWorkspaceForClient(freshWs) });
  }

  addActivityLog(ws, 'clock', `Recuperação agendada (${delayMin} min): ${rec.customerName}`, `Produto: ${rec.product}`);
  ws.recoveries.unshift(rec);
  saveDB(db);
  res.json({ success: true, waSent: false, recovery: rec, sendRes, workspace: sanitizeWorkspaceForClient(ws) });
});

app.post('/api/recoveries/:id/mark-recovered', authMiddleware, (req, res) => {
  const db = loadDB();
  const ws = getOrCreateWorkspace(db, req.user);
  const rec = (ws.recoveries || []).find(r => r.id === req.params.id);
  if (!rec) return res.status(404).json({ error: 'Registro não encontrado.' });
  rec.status = 'recuperado';
  addActivityLog(ws, 'badge-check', `Venda Recuperada! 🎉`, `${rec.customerName} concluiu ${rec.product}`);
  saveDB(db);
  res.json({ success: true, recovery: rec, workspace: sanitizeWorkspaceForClient(ws) });
});

app.delete('/api/recoveries/:id', authMiddleware, (req, res) => {
  const db = loadDB();
  const ws = getOrCreateWorkspace(db, req.user);
  const before = (ws.recoveries || []).length;
  ws.recoveries = (ws.recoveries || []).filter(r => r.id !== req.params.id);
  if (ws.recoveries.length === before) {
    return res.status(404).json({ error: 'Recuperação não encontrada.' });
  }
  saveDB(db);
  res.json({ success: true, deletedId: req.params.id, workspace: sanitizeWorkspaceForClient(ws) });
});

// Public webhook for Hotmart, Kiwify, Kirvano, Shopify, Eduzz
app.post('/api/webhook/recovery/:secret', webhookRateLimiter, async (req, res) => {
  try {
    const db = loadDB();
    const provided = String(req.params.secret || '');
    const ws = Object.values(db.workspaces || {}).find(w => {
      const sec = String(w.automations?.salesRecovery?.webhookSecret || '');
      return sec.length > 0 && safeStringEqual(provided, sec);
    });
    if (!ws) return res.status(404).json({ error: 'Webhook não encontrado.' });

    const ownerUser = (db.users || []).find(u => u.id === ws.userId) || null;
    const access = computeAccessStatus(ws, ownerUser);
    if (access.blocked) {
      return res.status(402).json({ error: access.reason, code: 'TRIAL_EXPIRED' });
    }

    const body = req.body || {};
    const customerName = body.customer?.name || body.Customer?.full_name || body.name || body.nome || 'Cliente';
    const customerPhone = body.customer?.phone || body.Customer?.mobile || body.phone || body.whatsapp || body.telefone || '';
    const product = body.product?.name || body.Product?.product_name || body.product || body.produto || 'seu pedido';
    const value = body.value || body.price || body.valor || '';
    const checkoutUrl = sanitizeMediaUrl(body.checkout_url || body.pix_url || body.link || '');

    if (!customerPhone) {
      return res.status(400).json({ error: 'Payload sem número de telefone/WhatsApp.' });
    }

    const delayMin = Number(ws.automations?.salesRecovery?.delayMinutes || 10);
    const rec = {
      id: `rec_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
      customerName: String(customerName).trim(),
      customerPhone: String(customerPhone).trim(),
      product: String(product).trim(),
      value: String(value).trim(),
      checkoutUrl,
      platform: body.platform || 'Webhook Checkout',
      status: 'agendado',
      scheduledFor: new Date(Date.now() + delayMin * 60000).toISOString(),
      createdAt: new Date().toISOString()
    };

    if (!Array.isArray(ws.recoveries)) ws.recoveries = [];
    ws.recoveries.unshift(rec);
    addActivityLog(ws, 'shopping-cart', `Carrinho/Pix recebido via Webhook: ${rec.customerName}`, `Envio automático em ${delayMin} min para ${rec.product}`);
    saveDB(db);
    dispatchN8nEvent(ws, 'sale.recovery_queued', rec);
    res.json({ ok: true, scheduledInMinutes: delayMin, recoveryId: rec.id });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/* =========================================================================
   7.5. CATÁLOGO DE PRODUTOS & SERVIÇOS (INTEGRADO À IA, WHATSAPP, PIX & n8n)
   ========================================================================= */
app.get('/api/products', authMiddleware, (req, res) => {
  const db = loadDB();
  const ws = getOrCreateWorkspace(db, req.user);
  res.json({ products: ws.products || [] });
});

app.post('/api/products', authMiddleware, upload.single('image'), async (req, res) => {
  try {
    const db = loadDB();
    const ws = getOrCreateWorkspace(db, req.user);
    if (!Array.isArray(ws.products)) ws.products = [];

    const b = req.body || {};
    const name = String(b.name || '').trim();
    if (!name || name.length < 2) {
      return res.status(400).json({ error: 'Digite o nome do produto ou serviço.' });
    }

    let uploadedImageUrl = '';
    if (req.file && req.file.buffer && req.file.buffer.length > 0) {
      if (!fs.existsSync(PRODUCT_UPLOADS_DIR)) {
        fs.mkdirSync(PRODUCT_UPLOADS_DIR, { recursive: true });
      }
      const extMatch = (req.file.originalname || '').match(/\.(png|jpe?g|webp|gif)$/i);
      const ext = extMatch ? extMatch[0].toLowerCase() : '.jpg';
      const filename = `prod_${Date.now()}_${crypto.randomBytes(3).toString('hex')}${ext}`;
      fs.writeFileSync(path.join(PRODUCT_UPLOADS_DIR, filename), req.file.buffer);
      uploadedImageUrl = `/uploads/products/${filename}`;
    }

    const existingId = String(b.id || '').trim();
    const existing = existingId ? ws.products.find(p => p.id === existingId) : null;
    const availability = ['disponivel', 'ultimas_unidades', 'esgotado'].includes(b.availability)
      ? b.availability
      : 'disponivel';
    const activeVal = b.active === undefined ? true : (b.active === true || b.active === 'true' || b.active === 'on');

    if (existing) {
      existing.name = name;
      existing.category = String(b.category || 'Produto').trim();
      existing.price = String(b.price || '').trim();
      existing.pixPrice = String(b.pixPrice || '').trim();
      existing.availability = availability;
      existing.description = String(b.description || '').trim();
      existing.checkoutUrl = sanitizeMediaUrl(b.checkoutUrl || '');
      existing.active = activeVal;
      if (uploadedImageUrl) existing.imageUrl = uploadedImageUrl;
      else if (b.imageUrl !== undefined) {
        const cleanImg = sanitizeMediaUrl(b.imageUrl);
        if (cleanImg || !String(b.imageUrl || '').trim()) existing.imageUrl = cleanImg;
      }
      existing.updatedAt = new Date().toISOString();

      addActivityLog(ws, 'package', `Produto atualizado: ${existing.name}`, `A IA já aprendeu o novo preço/descrição (${existing.price ? 'R$ ' + existing.price : 'Sob consulta'}).`);
      saveDB(db);
      dispatchN8nEvent(ws, 'product.updated', existing);
      return res.json({ success: true, product: existing, workspace: sanitizeWorkspaceForClient(ws) });
    }

    const product = {
      id: `prod_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
      name,
      category: String(b.category || 'Produto').trim(),
      price: String(b.price || '').trim(),
      pixPrice: String(b.pixPrice || '').trim(),
      availability,
      description: String(b.description || '').trim(),
      checkoutUrl: sanitizeMediaUrl(b.checkoutUrl || ''),
      imageUrl: uploadedImageUrl || sanitizeMediaUrl(b.imageUrl || ''),
      active: activeVal,
      interestCount: 0,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };

    ws.products.unshift(product);
    addActivityLog(ws, 'package-plus', `Novo produto cadastrado: ${product.name}`, `${product.price ? 'R$ ' + product.price : 'Sob consulta'} — já ativo no cérebro da IA!`);
    saveDB(db);
    dispatchN8nEvent(ws, 'product.created', product);
    res.json({ success: true, product, workspace: sanitizeWorkspaceForClient(ws) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.patch('/api/products/:id/toggle', authMiddleware, (req, res) => {
  const db = loadDB();
  const ws = getOrCreateWorkspace(db, req.user);
  const prod = (ws.products || []).find(p => p.id === req.params.id);
  if (!prod) return res.status(404).json({ error: 'Produto não encontrado.' });

  prod.active = !prod.active;
  prod.updatedAt = new Date().toISOString();
  addActivityLog(ws, 'package', `Produto ${prod.active ? 'ativado' : 'pausado'} na IA: ${prod.name}`, prod.active ? 'A IA voltou a oferecer este item no WhatsApp.' : 'A IA não vai oferecer este item enquanto pausado.');
  saveDB(db);
  res.json({ success: true, product: prod, workspace: sanitizeWorkspaceForClient(ws) });
});

app.delete('/api/products/:id', authMiddleware, (req, res) => {
  const db = loadDB();
  const ws = getOrCreateWorkspace(db, req.user);
  const prod = (ws.products || []).find(p => p.id === req.params.id);
  if (prod?.imageUrl && prod.imageUrl.startsWith('/uploads/products/')) {
    const fp = path.join(PRODUCT_UPLOADS_DIR, path.basename(prod.imageUrl));
    if (fs.existsSync(fp)) {
      try { fs.unlinkSync(fp); } catch (_) {}
    }
  }
  ws.products = (ws.products || []).filter(p => p.id !== req.params.id);
  saveDB(db);
  res.json({ success: true, workspace: sanitizeWorkspaceForClient(ws) });
});

app.post('/api/products/seed-examples', authMiddleware, async (req, res) => {
  const db = loadDB();
  const ws = getOrCreateWorkspace(db, req.user);
  if (!Array.isArray(ws.products)) ws.products = [];

  const samples = [
    {
      id: `prod_${Date.now()}_1`,
      name: 'Pacote Destaque (Mais Vendido)',
      category: 'Combo / Pacote',
      price: '197,00',
      pixPrice: '179,00',
      availability: 'disponivel',
      description: 'Nosso pacote completo mais escolhido pelos clientes, com garantia e atendimento prioritário.',
      checkoutUrl: 'https://app.eternityarcana.com/',
      imageUrl: '',
      active: true,
      interestCount: 0,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    },
    {
      id: `prod_${Date.now()}_2`,
      name: 'Atendimento / Serviço Padrão',
      category: 'Serviço',
      price: '89,90',
      pixPrice: '80,00',
      availability: 'disponivel',
      description: 'Opção rápida e acessível para quem está começando ou quer experimentar hoje.',
      checkoutUrl: '',
      imageUrl: '',
      active: true,
      interestCount: 0,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    },
    {
      id: `prod_${Date.now()}_3`,
      name: 'Edição Limitada VIP',
      category: 'Produto',
      price: '349,00',
      pixPrice: '319,00',
      availability: 'ultimas_unidades',
      description: 'Versão premium com bônus exclusivo e poucas vagas/unidades restantes nesta semana.',
      checkoutUrl: '',
      imageUrl: '',
      active: true,
      interestCount: 0,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    }
  ];

  ws.products = [...samples, ...ws.products];
  addActivityLog(ws, 'sparkles', '3 Produtos de exemplo adicionados', 'Edite os nomes e valores na aba Produtos & Serviços.');
  saveDB(db);
  res.json({ success: true, workspace: sanitizeWorkspaceForClient(ws) });
});

app.post('/api/products/:id/send-whatsapp', authMiddleware, async (req, res) => {
  try {
    const db = loadDB();
    const ws = getOrCreateWorkspace(db, req.user);
    const prod = (ws.products || []).find(p => p.id === req.params.id);
    if (!prod) return res.status(404).json({ error: 'Produto não encontrado.' });

    const target = String(req.body?.jid || req.body?.phone || '').trim();
    if (!target) return res.status(400).json({ error: 'Informe o número de WhatsApp com DDD ou selecione um contato.' });

    const sendRes = await sendWhatsAppProductCard(req.user.id, target, prod);
    const waSent = Boolean(sendRes?.sent);

    // Reload fresh DB so we preserve the outgoing product message just recorded in conversations!
    const freshDb = loadDB();
    const freshWs = getOrCreateWorkspace(freshDb, req.user);
    addActivityLog(
      freshWs,
      'send',
      `Produto ${waSent ? 'enviado' : 'não entregue'} no WhatsApp: ${prod.name}`,
      waSent ? `Enviado para ${sendRes.phone || target}` : (sendRes?.reason || 'Conecte o WhatsApp para envio real.')
    );
    saveDB(freshDb);
    if (waSent) dispatchN8nEvent(freshWs, 'product.sent_whatsapp', { target, product: prod, sendRes });
    res.json({ success: waSent, waSent, sendRes, workspace: sanitizeWorkspaceForClient(freshWs) });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

/* =========================================================================
   7.6. CADASTRO DE CLIENTES (CL) — MÚLTIPLOS NOMES, TELEFONES, PRODUTOS/R$/DATA E CUPOM IMG
   ========================================================================= */
function syncInactiveConvenioIds(ws) {
  if (!ws) return;
  if (!ws.business || typeof ws.business !== 'object') ws.business = {};
  const inactiveIds = (ws.clients || [])
    .filter(c => c && c.id && c.convenioActive === false)
    .map(c => c.id);
  if (inactiveIds.length > 0) ws.business.inactiveConvenioClientIds = inactiveIds;
  else delete ws.business.inactiveConvenioClientIds;
}

app.get('/api/clients', authMiddleware, (req, res) => {
  const db = loadDB();
  const ws = getOrCreateWorkspace(db, req.user);
  res.json({ clients: ws.clients || [] });
});

// Batch import clients via JSON array ({ clients: [...] }), raw CSV text ({ csv: "..." }), or multipart CSV/TXT file upload
app.post('/api/clients/import', authMiddleware, upload.single('file'), (req, res) => {
  try {
    const db = loadDB();
    const ws = getOrCreateWorkspace(db, req.user);
    if (!Array.isArray(ws.clients)) ws.clients = [];

    let rawList = [];
    if (req.file && req.file.buffer && req.file.buffer.length > 0) {
      rawList = parseClientsCsvText(req.file.buffer.toString('utf8'));
    } else if (typeof req.body?.csv === 'string' && req.body.csv.trim()) {
      rawList = parseClientsCsvText(req.body.csv);
    } else if (Array.isArray(req.body?.clients)) {
      rawList = req.body.clients;
    } else if (Array.isArray(req.body)) {
      rawList = req.body;
    }

    if (!rawList.length) {
      return res.status(400).json({
        error: 'Envie uma lista JSON { "clients": [...] }, campo "csv" ou um arquivo .csv/.tsv com cabeçalhos (nome, telefone, endereco, cidade, categoria, observacoes).'
      });
    }

    if (rawList.length > 2000) {
      return res.status(400).json({ error: 'Limite de 2.000 clientes por importação. Divida em lotes menores.' });
    }

    const nowIso = new Date().toISOString();
    let created = 0;
    let updated = 0;
    let skipped = 0;
    const savedClients = [];

    for (const rawItem of rawList) {
      const row = normalizeBatchClientRow(rawItem);
      if (row.names.length === 0 && row.phones.length === 0) {
        skipped++;
        continue;
      }

      const incomingHasPhones = row.phones.length > 0;
      const existing = ws.clients.find(cl => {
        const existingPhones = Array.isArray(cl.phones) ? cl.phones.filter(Boolean) : [];
        const matchPhone = incomingHasPhones && existingPhones.some(ep => row.phones.some(rp => phonesMatchBR(ep, rp)));
        if (matchPhone) return true;
        if (incomingHasPhones && existingPhones.length > 0) return false;
        return (cl.names || []).some(n =>
          row.names.some(rn => normalizeSimple(rn) === normalizeSimple(n))
        );
      });

      if (existing) {
        for (const n of row.names) {
          if (!existing.names.some(en => normalizeSimple(en) === normalizeSimple(n))) existing.names.push(n);
        }
        for (const ph of row.phones) {
          if (!existing.phones.some(ep => phonesMatchBR(ep, ph))) existing.phones.push(ph);
        }
        if (row.code && !existing.code) existing.code = row.code;
        if (row.address) existing.address = row.address;
        if (row.city) existing.city = row.city;
        if (row.category) existing.category = row.category;
        if (row.cpfCnpj && !existing.cpfCnpj) existing.cpfCnpj = row.cpfCnpj;
        if (row.email && !existing.email) existing.email = row.email;
        if (row.notes) {
          if (!existing.notes) existing.notes = row.notes;
          else if (!existing.notes.includes(row.notes)) existing.notes = `${existing.notes} | ${row.notes}`;
        }
        existing.convenioActive = existing.convenioActive !== false;
        existing.updatedAt = nowIso;
        for (const ph of row.phones) upsertContactInWorkspace(ws, { phone: ph, name: existing.names[0] });
        updated++;
        savedClients.push(existing);
      } else {
        const client = {
          id: `cl_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
          code: row.code,
          names: row.names,
          phones: row.phones,
          cpfCnpj: row.cpfCnpj,
          address: row.address,
          city: row.city,
          category: row.category,
          email: row.email,
          notes: row.notes,
          items: [],
          totalSpent: 0,
          debtBalance: 0,
          debtHistory: [],
          coupons: [],
          convenioActive: true,
          createdAt: nowIso,
          updatedAt: nowIso
        };
        ws.clients.unshift(client);
        for (const ph of row.phones) upsertContactInWorkspace(ws, { phone: ph, name: row.names[0] });
        created++;
        savedClients.push(client);
      }
    }
    syncInactiveConvenioIds(ws);

    addActivityLog(
      ws,
      'upload',
      `Importação em lote de clientes concluída`,
      `${created} criado(s), ${updated} atualizado(s), ${skipped} ignorado(s) de ${rawList.length} linha(s).`
    );
    ws.updatedAt = nowIso;
    saveDB(db);

    res.json({
      success: true,
      summary: { received: rawList.length, created, updated, skipped },
      clients: savedClients.slice(0, 50),
      workspace: req.authType === 'jwt' ? sanitizeWorkspaceForClient(ws) : undefined
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/clients', authMiddleware, upload.array('coupons', 10), async (req, res) => {
  try {
    const db = loadDB();
    const ws = getOrCreateWorkspace(db, req.user);
    if (!Array.isArray(ws.clients)) ws.clients = [];

    const b = req.body || {};
    let names = [];
    let phones = [];
    let items = [];
    let keptCoupons = [];

    try { names = typeof b.names === 'string' ? JSON.parse(b.names) : (Array.isArray(b.names) ? b.names : []); } catch (_) {}
    try { phones = typeof b.phones === 'string' ? JSON.parse(b.phones) : (Array.isArray(b.phones) ? b.phones : []); } catch (_) {}
    try { items = typeof b.items === 'string' ? JSON.parse(b.items) : (Array.isArray(b.items) ? b.items : []); } catch (_) {}
    try { keptCoupons = typeof b.keptCoupons === 'string' ? JSON.parse(b.keptCoupons) : (Array.isArray(b.keptCoupons) ? b.keptCoupons : []); } catch (_) {}

    const existingId = String(b.id || '').trim();
    const existing = existingId ? ws.clients.find(c => c.id === existingId) : null;
    const prevItems = Array.isArray(existing?.items) ? existing.items : [];
    const consumedPrevIdx = new Set();

    names = names.map(n => String(n || '').trim()).filter(Boolean);
    phones = phones.map(p => String(p || '').trim()).filter(Boolean);
    items = items
      .map(it => {
        const cleanItem = {
          product: String(it?.product || '').trim(),
          price: String(it?.price || '').trim(),
          date: String(it?.date || '').trim()
        };
        if (it?.orderId) cleanItem.orderId = String(it.orderId).trim();
        if (it?.convenio === true || it?.convenio === 'true') cleanItem.convenio = true;

        // Preserve orderId/convenio links from existing client items when UI form strips metadata
        if (!cleanItem.orderId && existing && prevItems.length > 0) {
          const matchIdx = prevItems.findIndex((prev, idx) =>
            !consumedPrevIdx.has(idx) &&
            prev &&
            String(prev.product || '').trim() === cleanItem.product &&
            String(prev.price || '').trim() === cleanItem.price &&
            String(prev.date || '').trim() === cleanItem.date &&
            (prev.orderId || prev.convenio)
          );
          if (matchIdx !== -1) {
            consumedPrevIdx.add(matchIdx);
            if (prevItems[matchIdx].orderId) cleanItem.orderId = String(prevItems[matchIdx].orderId);
            if (prevItems[matchIdx].convenio === true) cleanItem.convenio = true;
          }
        }
        return cleanItem;
      })
      .filter(it => it.product || it.price || it.date);

    if (names.length === 0) {
      return res.status(400).json({ error: 'Digite pelo menos um Nome na ficha do cliente (CL).' });
    }

    const newCouponUrls = [];
    if (Array.isArray(req.files) && req.files.length > 0) {
      if (!fs.existsSync(COUPON_UPLOADS_DIR)) {
        fs.mkdirSync(COUPON_UPLOADS_DIR, { recursive: true });
      }
      for (const file of req.files) {
        if (!file.buffer || file.buffer.length === 0) continue;
        const extMatch = (file.originalname || '').match(/\.(png|jpe?g|webp|gif)$/i);
        const ext = extMatch ? extMatch[0].toLowerCase() : '.jpg';
        const filename = `cupom_${Date.now()}_${crypto.randomBytes(3).toString('hex')}${ext}`;
        fs.writeFileSync(path.join(COUPON_UPLOADS_DIR, filename), file.buffer);
        newCouponUrls.push(`/uploads/coupons/${filename}`);
      }
    }

    const code = String(b.code || '').trim();
    const cpfCnpj = String(b.cpfCnpj || '').trim();
    const address = String(b.address || '').trim();
    const city = String(b.city || '').trim();
    const category = String(b.category || '').trim();
    const email = String(b.email || '').trim();
    const notes = String(b.notes || '').trim();

    const totalSpent = items.reduce((sum, it) => sum + parseMoneyVal(it.price), 0);

    if (existing) {
      existing.code = code || existing.code || '';
      existing.names = names;
      existing.phones = phones;
      existing.cpfCnpj = cpfCnpj;
      existing.address = address;
      existing.city = city;
      existing.category = category;
      existing.email = email;
      existing.notes = notes;
      existing.items = items;
      existing.totalSpent = Number(totalSpent.toFixed(2));
      if (b.convenioActive !== undefined && b.convenioActive !== '') {
        existing.convenioActive = !(b.convenioActive === false || b.convenioActive === 'false' || b.convenioActive === '0');
      } else {
        existing.convenioActive = existing.convenioActive !== false;
      }
      const existingCouponSet = new Set(Array.isArray(existing.coupons) ? existing.coupons : []);
      const baseCoupons = Array.isArray(keptCoupons)
        ? keptCoupons.map(u => sanitizeMediaUrl(u)).filter(u => u && (existingCouponSet.has(u) || !u.startsWith('/uploads/coupons/')))
        : (existing.coupons || []);
      existing.coupons = [...baseCoupons, ...newCouponUrls];
      existing.updatedAt = new Date().toISOString();
      syncInactiveConvenioIds(ws);

      // Sync phone contacts into waContacts so they appear in WhatsApp Web & Send Product picker
      for (const ph of phones) {
        upsertContactInWorkspace(ws, { phone: ph, name: names[0] });
      }

      addActivityLog(ws, 'user-check', `Ficha CL atualizada: ${names[0]}`, `${items.length} item(ns) • Total R$ ${totalSpent.toFixed(2).replace('.', ',')}`);
      saveDB(db);
      dispatchN8nEvent(ws, 'client.updated', existing);
      return res.json({ success: true, client: existing, workspace: sanitizeWorkspaceForClient(ws) });
    }

    const client = {
      id: `cl_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
      code,
      names,
      phones,
      cpfCnpj,
      address,
      city,
      category,
      email,
      notes,
      items,
      totalSpent: Number(totalSpent.toFixed(2)),
      debtBalance: 0,
      debtHistory: [],
      coupons: newCouponUrls,
      convenioActive: !(b.convenioActive === false || b.convenioActive === 'false' || b.convenioActive === '0'),
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };

    ws.clients.unshift(client);
    syncInactiveConvenioIds(ws);
    for (const ph of phones) {
      upsertContactInWorkspace(ws, { phone: ph, name: names[0] });
    }

    addActivityLog(ws, 'user-plus', `Novo Cliente (CL): ${names[0]}`, `${phones[0] || 'Sem tel'} • ${items.length} produto(s) • Total R$ ${totalSpent.toFixed(2).replace('.', ',')}`);
    saveDB(db);
    dispatchN8nEvent(ws, 'client.created', client);
    res.json({ success: true, client, workspace: sanitizeWorkspaceForClient(ws) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.patch('/api/clients/:id/convenio-toggle', authMiddleware, (req, res) => {
  const db = loadDB();
  const ws = getOrCreateWorkspace(db, req.user);
  const cl = (ws.clients || []).find(c => c.id === req.params.id);
  if (!cl) return res.status(404).json({ error: 'Cliente não encontrado.' });

  const hasExplicit = typeof req.body?.active === 'boolean';
  const nextActive = hasExplicit ? req.body.active : !isClientConvenioActive(cl);
  cl.convenioActive = nextActive;
  cl.updatedAt = new Date().toISOString();
  syncInactiveConvenioIds(ws);

  const clientName = cl.names?.[0] || 'Cliente';
  addActivityLog(
    ws,
    nextActive ? 'check-circle-2' : 'ban',
    `${nextActive ? '✅ Convênio ativado' : '⛔ Convênio desativado'}: ${clientName}`,
    nextActive
      ? 'Cliente liberado para marcar pedidos na conta.'
      : 'Novos lançamentos de convênio bloqueados até reativação.'
  );
  saveDB(db);
  res.json({ success: true, client: cl, convenioActive: nextActive, workspace: sanitizeWorkspaceForClient(ws) });
});

app.delete('/api/clients/:id', authMiddleware, (req, res) => {
  const db = loadDB();
  const ws = getOrCreateWorkspace(db, req.user);
  const cl = (ws.clients || []).find(c => c.id === req.params.id);
  if (cl && Array.isArray(cl.coupons)) {
    for (const url of cl.coupons) {
      if (url.startsWith('/uploads/coupons/')) {
        const fp = path.join(COUPON_UPLOADS_DIR, path.basename(url));
        if (fs.existsSync(fp)) {
          try { fs.unlinkSync(fp); } catch (_) {}
        }
      }
    }
  }
  ws.clients = (ws.clients || []).filter(c => c.id !== req.params.id);
  syncInactiveConvenioIds(ws);
  saveDB(db);
  res.json({ success: true, workspace: sanitizeWorkspaceForClient(ws) });
});

app.post('/api/clients/:id/send-summary', authMiddleware, async (req, res) => {
  try {
    const db = loadDB();
    const ws = getOrCreateWorkspace(db, req.user);
    const cl = (ws.clients || []).find(c => c.id === req.params.id);
    if (!cl) return res.status(404).json({ error: 'Ficha de cliente não encontrada.' });

    const phone = String(req.body?.phone || (cl.phones || [])[0] || '').trim();
    if (!phone) return res.status(400).json({ error: 'Este cliente não possui telefone cadastrado.' });

    const lines = [
      `Olá *${(cl.names || ['Cliente'])[0]}*! 😊`,
      `Segue o resumo da sua ficha em *${ws.business?.name || 'nosso atendimento'}*:`,
      ''
    ];
    if ((cl.items || []).length > 0) {
      cl.items.slice(0, 20).forEach((it, idx) => {
        lines.push(`${idx + 1}. *${it.product || 'Produto'}* — R$ ${it.price || '0,00'}${it.date ? ` (${it.date})` : ''}`);
      });
      lines.push('');
      lines.push(`💰 *Total movimentado:* R$ ${Number(cl.totalSpent || 0).toFixed(2).replace('.', ',')}`);
    } else {
      lines.push('Cadastro confirmado! Estamos à disposição sempre que precisar.');
    }
    if (Number(cl.debtBalance || 0) > 0) {
      lines.push(`📒 *Débito em aberto (Convênio / Marcar):* R$ ${Number(cl.debtBalance || 0).toFixed(2).replace('.', ',')}`);
    }

    const sendRes = await sendWhatsAppMessage(req.user.id, phone, lines.join('\n'));
    const waSent = Boolean(sendRes?.sent);
    const freshDb = loadDB();
    const freshWs = getOrCreateWorkspace(freshDb, req.user);
    addActivityLog(freshWs, 'send', `Resumo da ficha CL ${waSent ? 'enviado' : 'não entregue'}: ${cl.names[0]}`, waSent ? `Entregue no WhatsApp (${phone})` : (sendRes?.reason || 'Conecte o WhatsApp para envio real.'));
    saveDB(freshDb);
    res.json({ success: waSent, waSent, sendRes, workspace: sanitizeWorkspaceForClient(freshWs) });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/clients/:id/add-debt', authMiddleware, async (req, res) => {
  try {
    const db = loadDB();
    const ws = getOrCreateWorkspace(db, req.user);
    const cl = (ws.clients || []).find(c => c.id === req.params.id);
    if (!cl) return res.status(404).json({ error: 'Cliente não encontrado.' });

    if (!isClientConvenioActive(cl) && req.body?.force !== true) {
      return res.status(400).json({
        error: 'O convênio deste cliente está INATIVO. Ative o convênio na ficha do cliente antes de lançar novos débitos.'
      });
    }

    const amount = Number(parseMoneyVal(req.body?.amount || 0).toFixed(2));
    if (!Number.isFinite(amount) || amount <= 0) {
      return res.status(400).json({ error: 'Informe um valor maior que R$ 0,00 para lançar no convênio.' });
    }
    const description = String(req.body?.description || 'Lançamento manual — Convênio (Marcar)').trim();
    const dateStr = String(req.body?.date || getTodayBrStr()).trim();
    const nowIso = new Date().toISOString();

    if (!Array.isArray(cl.debtHistory)) cl.debtHistory = [];
    cl.debtHistory.unshift({
      id: `deb_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
      orderId: '',
      type: 'debito',
      amount,
      description,
      itemsSummary: description,
      date: dateStr,
      createdAt: nowIso
    });
    const balance = recalculateClientDebt(cl);
    cl.updatedAt = nowIso;

    addActivityLog(
      ws,
      'book-open',
      `📒 Débito lançado: ${cl.names?.[0] || 'Cliente'}`,
      `+ R$ ${amount.toFixed(2).replace('.', ',')} (${description}) • Saldo devedor: R$ ${balance.toFixed(2).replace('.', ',')}`
    );
    saveDB(db);
    dispatchN8nEvent(ws, 'client.debt_added', { clientId: cl.id, name: cl.names?.[0], amount, balance, description });
    res.json({ success: true, client: cl, debtBalance: balance, workspace: sanitizeWorkspaceForClient(ws) });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/clients/:id/settle-debt', authMiddleware, async (req, res) => {
  try {
    const db = loadDB();
    const ws = getOrCreateWorkspace(db, req.user);
    const cl = (ws.clients || []).find(c => c.id === req.params.id);
    if (!cl) return res.status(404).json({ error: 'Cliente não encontrado.' });

    const currentBalance = recalculateClientDebt(cl);
    if (currentBalance <= 0) {
      return res.status(400).json({ error: 'Este cliente não possui débito em aberto no convênio.' });
    }

    const rawAmount = req.body?.amount !== undefined && String(req.body.amount).trim() !== ''
      ? parseMoneyVal(req.body.amount)
      : currentBalance;
    const paidAmount = Number(Math.min(rawAmount, currentBalance).toFixed(2));
    if (!Number.isFinite(paidAmount) || paidAmount <= 0) {
      return res.status(400).json({ error: 'Informe um valor válido para dar baixa.' });
    }

    const method = canonicalizePaymentMethod(req.body?.method || 'Pix');
    const note = String(req.body?.note || '').trim();
    const notifyWhatsApp = Boolean(req.body?.notifyWhatsApp);
    const nowIso = new Date().toISOString();
    const todayBr = getTodayBrStr();

    const paymentEntry = {
      id: `pag_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
      orderId: '',
      type: 'pagamento',
      amount: paidAmount,
      description: `Baixa / Pagamento via ${method}${note ? ` (${note})` : ''}`,
      itemsSummary: '',
      date: todayBr,
      createdAt: nowIso
    };

    // Persist payment BEFORE any async WhatsApp send so concurrent settle/debit calls cannot double-pay or overwrite history
    if (!Array.isArray(cl.debtHistory)) cl.debtHistory = [];
    cl.debtHistory.unshift(paymentEntry);
    const newBalance = recalculateClientDebt(cl);
    cl.updatedAt = nowIso;
    saveDB(db);

    let sendRes = null;
    const phone = (cl.phones || [])[0] || '';
    const clientName = cl.names?.[0] || 'Cliente';
    if (notifyWhatsApp && phone) {
      const receiptMsg = [
        `Oi *${clientName}*! ✅`,
        `Confirmamos o recebimento de *R$ ${paidAmount.toFixed(2).replace('.', ',')}* (${method}) referente ao seu *Convênio* em *${ws.business?.name || 'nosso atendimento'}*!`,
        '',
        newBalance > 0
          ? `📒 *Saldo restante em aberto:* R$ ${newBalance.toFixed(2).replace('.', ',')}`
          : `💚 *Seu débito no convênio está 100% quitado!* Muito obrigado pela confiança!`
      ].join('\n');
      sendRes = await sendWhatsAppMessage(req.user.id, phone, receiptMsg).catch(e => ({ sent: false, reason: e.message }));
    }

    const freshDb = loadDB();
    const freshWs = getOrCreateWorkspace(freshDb, req.user);
    const freshCl = (freshWs.clients || []).find(c => c.id === req.params.id);
    let finalBalance = newBalance;
    if (freshCl) {
      if (!Array.isArray(freshCl.debtHistory)) freshCl.debtHistory = [];
      if (!freshCl.debtHistory.some(e => e?.id === paymentEntry.id)) {
        freshCl.debtHistory.unshift(paymentEntry);
      }
      finalBalance = recalculateClientDebt(freshCl);
      freshCl.updatedAt = nowIso;
    }
    addActivityLog(
      freshWs,
      'badge-check',
      `💰 Baixa de Convênio: ${clientName}`,
      `Pago R$ ${paidAmount.toFixed(2).replace('.', ',')} (${method}) • Saldo restante: R$ ${finalBalance.toFixed(2).replace('.', ',')}`
    );
    saveDB(freshDb);
    dispatchN8nEvent(freshWs, 'client.debt_paid', { clientId: req.params.id, name: clientName, paidAmount, method, remainingBalance: finalBalance });
    res.json({
      success: true,
      waSent: notifyWhatsApp ? Boolean(sendRes?.sent) : undefined,
      client: freshCl || cl,
      paidAmount,
      debtBalance: finalBalance,
      sendRes,
      workspace: sanitizeWorkspaceForClient(freshWs)
    });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.delete('/api/clients/:id/debt/:entryId', authMiddleware, (req, res) => {
  const db = loadDB();
  const ws = getOrCreateWorkspace(db, req.user);
  const cl = (ws.clients || []).find(c => c.id === req.params.id);
  if (!cl) return res.status(404).json({ error: 'Cliente não encontrado.' });

  if (!Array.isArray(cl.debtHistory)) cl.debtHistory = [];
  const target = cl.debtHistory.find(e => e && e.id === req.params.entryId);
  if (!target) return res.status(404).json({ error: 'Lançamento não encontrado no extrato do cliente.' });

  cl.debtHistory = cl.debtHistory.filter(e => e && e.id !== req.params.entryId);
  const debtBalance = recalculateClientDebt(cl);
  cl.updatedAt = new Date().toISOString();

  addActivityLog(
    ws,
    'trash-2',
    `Lançamento removido do convênio: ${cl.names?.[0] || 'Cliente'}`,
    `${target.description || target.type} (R$ ${Number(target.amount || 0).toFixed(2).replace('.', ',')}) • Novo saldo: R$ ${debtBalance.toFixed(2).replace('.', ',')}`
  );
  saveDB(db);
  res.json({ success: true, removedId: req.params.entryId, client: cl, debtBalance, workspace: sanitizeWorkspaceForClient(ws) });
});

/* =========================================================================
   7.7. CADASTRO DE FORNECEDORES (INTEGRADO COM IA, WHATSAPP & SUPABASE)
   ========================================================================= */
app.get('/api/suppliers', authMiddleware, (req, res) => {
  const db = loadDB();
  const ws = getOrCreateWorkspace(db, req.user);
  res.json({ suppliers: ws.suppliers || [] });
});

app.post('/api/suppliers', authMiddleware, upload.single('document'), async (req, res) => {
  try {
    const db = loadDB();
    const ws = getOrCreateWorkspace(db, req.user);
    if (!Array.isArray(ws.suppliers)) ws.suppliers = [];

    const b = req.body || {};
    const name = String(b.name || '').trim();
    if (!name || name.length < 2) {
      return res.status(400).json({ error: 'Digite o nome da empresa ou fornecedor.' });
    }

    let uploadedDocUrl = '';
    if (req.file && req.file.buffer && req.file.buffer.length > 0) {
      if (!fs.existsSync(SUPPLIER_UPLOADS_DIR)) {
        fs.mkdirSync(SUPPLIER_UPLOADS_DIR, { recursive: true });
      }
      const extMatch = (req.file.originalname || '').match(/\.(png|jpe?g|webp|gif)$/i);
      const ext = extMatch ? extMatch[0].toLowerCase() : '.jpg';
      const filename = `forn_${Date.now()}_${crypto.randomBytes(3).toString('hex')}${ext}`;
      fs.writeFileSync(path.join(SUPPLIER_UPLOADS_DIR, filename), req.file.buffer);
      uploadedDocUrl = `/uploads/suppliers/${filename}`;
    }

    const phone = String(b.phone || '').trim();
    const existingId = String(b.id || '').trim();
    const existing = existingId ? ws.suppliers.find(s => s.id === existingId) : null;

    if (existing) {
      existing.name = name;
      existing.contactName = String(b.contactName || '').trim();
      existing.phone = phone;
      existing.cnpj = String(b.cnpj || '').trim();
      existing.category = String(b.category || 'Fornecedor').trim() || 'Fornecedor';
      existing.productsSupplied = String(b.productsSupplied || '').trim();
      existing.paymentTerms = String(b.paymentTerms || '').trim();
      existing.notes = String(b.notes || '').trim();
      if (uploadedDocUrl) existing.documentImageUrl = uploadedDocUrl;
      else if (b.documentImageUrl !== undefined) {
        const cleanDoc = sanitizeMediaUrl(b.documentImageUrl);
        if (cleanDoc || !String(b.documentImageUrl || '').trim()) existing.documentImageUrl = cleanDoc;
      }
      existing.updatedAt = new Date().toISOString();

      if (phone) upsertContactInWorkspace(ws, { phone, name: `${name}${existing.contactName ? ` (${existing.contactName})` : ''}` });
      addActivityLog(ws, 'truck', `Fornecedor atualizado: ${existing.name}`, existing.productsSupplied || existing.category);
      saveDB(db);
      dispatchN8nEvent(ws, 'supplier.updated', existing);
      return res.json({ success: true, supplier: existing, workspace: sanitizeWorkspaceForClient(ws) });
    }

    const supplier = {
      id: `forn_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
      name,
      contactName: String(b.contactName || '').trim(),
      phone,
      cnpj: String(b.cnpj || '').trim(),
      category: String(b.category || 'Fornecedor').trim() || 'Fornecedor',
      productsSupplied: String(b.productsSupplied || '').trim(),
      paymentTerms: String(b.paymentTerms || '').trim(),
      notes: String(b.notes || '').trim(),
      documentImageUrl: uploadedDocUrl || sanitizeMediaUrl(b.documentImageUrl || ''),
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };

    ws.suppliers.unshift(supplier);
    if (phone) upsertContactInWorkspace(ws, { phone, name: `${name}${supplier.contactName ? ` (${supplier.contactName})` : ''}` });
    addActivityLog(ws, 'truck', `Novo Fornecedor cadastrado: ${supplier.name}`, `${supplier.category}${supplier.phone ? ` • ${supplier.phone}` : ''}`);
    saveDB(db);
    dispatchN8nEvent(ws, 'supplier.created', supplier);
    res.json({ success: true, supplier, workspace: sanitizeWorkspaceForClient(ws) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/suppliers/:id', authMiddleware, (req, res) => {
  const db = loadDB();
  const ws = getOrCreateWorkspace(db, req.user);
  const sp = (ws.suppliers || []).find(s => s.id === req.params.id);
  if (sp?.documentImageUrl && sp.documentImageUrl.startsWith('/uploads/suppliers/')) {
    const fp = path.join(SUPPLIER_UPLOADS_DIR, path.basename(sp.documentImageUrl));
    if (fs.existsSync(fp)) {
      try { fs.unlinkSync(fp); } catch (_) {}
    }
  }
  ws.suppliers = (ws.suppliers || []).filter(s => s.id !== req.params.id);
  saveDB(db);
  res.json({ success: true, workspace: sanitizeWorkspaceForClient(ws) });
});

/* =========================================================================
   7.8. CADASTRO AUTOMÁTICO POR IA (TEXTO, FOTO OU ÁUDIO -> PRODUTOS, CLIENTES, FORNECEDORES)
   ========================================================================= */
function saveUploadedImageForRole(file, role = 'product', userId = '') {
  if (!file || !file.buffer || file.buffer.length === 0) return '';
  const extMatch = (file.originalname || '').match(/\.(png|jpe?g|webp|gif)$/i);
  const ext = extMatch ? extMatch[0].toLowerCase() : '.jpg';
  const rand = crypto.randomBytes(3).toString('hex');

  if (role === 'coupon') {
    if (!fs.existsSync(COUPON_UPLOADS_DIR)) fs.mkdirSync(COUPON_UPLOADS_DIR, { recursive: true });
    const filename = `cupom_ai_${Date.now()}_${rand}${ext}`;
    fs.writeFileSync(path.join(COUPON_UPLOADS_DIR, filename), file.buffer);
    if (userId) trackPendingAiUpload(filename, userId);
    return `/uploads/coupons/${filename}`;
  }
  if (role === 'supplier_doc') {
    if (!fs.existsSync(SUPPLIER_UPLOADS_DIR)) fs.mkdirSync(SUPPLIER_UPLOADS_DIR, { recursive: true });
    const filename = `forn_ai_${Date.now()}_${rand}${ext}`;
    fs.writeFileSync(path.join(SUPPLIER_UPLOADS_DIR, filename), file.buffer);
    if (userId) trackPendingAiUpload(filename, userId);
    return `/uploads/suppliers/${filename}`;
  }
  if (!fs.existsSync(PRODUCT_UPLOADS_DIR)) fs.mkdirSync(PRODUCT_UPLOADS_DIR, { recursive: true });
  const filename = `prod_ai_${Date.now()}_${rand}${ext}`;
  fs.writeFileSync(path.join(PRODUCT_UPLOADS_DIR, filename), file.buffer);
  return `/uploads/products/${filename}`;
}

function commitExtractedEntities(ws, { products = [], clients = [], suppliers = [], savedMediaUrl = '', photoRole = 'none', attachPhoto = true }) {
  if (!Array.isArray(ws.products)) ws.products = [];
  if (!Array.isArray(ws.clients)) ws.clients = [];
  if (!Array.isArray(ws.suppliers)) ws.suppliers = [];

  const safeSavedMediaUrl = sanitizeMediaUrl(savedMediaUrl);
  const committed = {
    products: [],
    clients: [],
    suppliers: []
  };

  const nowIso = new Date().toISOString();

  // 1. Commit Products (smart upsert by exact name)
  for (const raw of (products || [])) {
    const name = String(raw?.name || '').trim();
    if (!name || name.length < 2) continue;

    const existing = ws.products.find(p => String(p.name || '').trim().toLowerCase() === name.toLowerCase());
    const usePhoto = attachPhoto && safeSavedMediaUrl && (photoRole === 'product' || safeSavedMediaUrl.startsWith('/uploads/products/'));

    if (existing) {
      if (raw.category) existing.category = String(raw.category).trim();
      if (raw.price) existing.price = String(raw.price).replace(/^R\$\s*/i, '').trim();
      if (raw.pixPrice) existing.pixPrice = String(raw.pixPrice).replace(/^R\$\s*/i, '').trim();
      if (['disponivel', 'ultimas_unidades', 'esgotado'].includes(raw.availability)) existing.availability = raw.availability;
      if (raw.description) existing.description = String(raw.description).trim();
      if (raw.checkoutUrl) {
        const cleanCheckout = sanitizeMediaUrl(raw.checkoutUrl);
        if (cleanCheckout) existing.checkoutUrl = cleanCheckout;
      }
      if (usePhoto && !existing.imageUrl) existing.imageUrl = safeSavedMediaUrl;
      existing.updatedAt = nowIso;
      committed.products.push({ ...existing, _action: 'atualizado' });
    } else {
      const created = {
        id: `prod_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
        name,
        category: String(raw.category || 'Produto').trim() || 'Produto',
        price: String(raw.price || '').replace(/^R\$\s*/i, '').trim(),
        pixPrice: String(raw.pixPrice || '').replace(/^R\$\s*/i, '').trim(),
        availability: ['disponivel', 'ultimas_unidades', 'esgotado'].includes(raw.availability) ? raw.availability : 'disponivel',
        description: String(raw.description || '').trim(),
        checkoutUrl: sanitizeMediaUrl(raw.checkoutUrl || ''),
        imageUrl: sanitizeMediaUrl(raw.imageUrl || '') || (usePhoto ? safeSavedMediaUrl : ''),
        active: true,
        interestCount: 0,
        createdAt: nowIso,
        updatedAt: nowIso
      };
      ws.products.unshift(created);
      committed.products.push({ ...created, _action: 'criado' });
    }
  }

  // 2. Commit Clients (CL) — DDD-aware phone matching; never merge distinct phones by name
  for (const raw of (clients || [])) {
    const names = (Array.isArray(raw?.names) ? raw.names : [])
      .map(n => String(n || '').trim())
      .filter(Boolean);
    const phones = (Array.isArray(raw?.phones) ? raw.phones : [])
      .map(ph => String(ph || '').trim())
      .filter(Boolean);
    const items = (Array.isArray(raw?.items) ? raw.items : [])
      .map(it => ({
        product: String(it?.product || '').trim(),
        price: String(it?.price || '').replace(/^R\$\s*/i, '').trim(),
        date: String(it?.date || '').trim()
      }))
      .filter(it => it.product || it.price || it.date);

    if (names.length === 0 && phones.length === 0) continue;
    const finalNames = names.length > 0 ? names : [`Cliente ${phones[0]}`];
    const useCoupon = attachPhoto && safeSavedMediaUrl && (photoRole === 'coupon' || safeSavedMediaUrl.startsWith('/uploads/coupons/'));
    const incomingHasPhones = phones.length > 0;

    const existing = ws.clients.find(cl => {
      const existingPhones = Array.isArray(cl.phones) ? cl.phones.filter(Boolean) : [];
      const matchPhone = incomingHasPhones && existingPhones.some(ep => phones.some(ip => phonesMatchBR(ep, ip)));
      if (matchPhone) return true;
      // Never merge two clients that both have distinct phone numbers just because their names match!
      if (incomingHasPhones && existingPhones.length > 0) return false;
      return (cl.names || []).some(n => finalNames.some(fn => normalizeSimple(fn) === normalizeSimple(n)));
    });

    if (existing) {
      for (const n of finalNames) {
        if (!existing.names.some(en => normalizeSimple(en) === normalizeSimple(n))) existing.names.push(n);
      }
      for (const ph of phones) {
        if (!existing.phones.some(ep => phonesMatchBR(ep, ph))) existing.phones.push(ph);
      }
      if (raw.address && !existing.address) existing.address = String(raw.address).trim();
      if (raw.city && !existing.city) existing.city = String(raw.city).trim();
      if (raw.category && !existing.category) existing.category = String(raw.category).trim();
      if (raw.cpfCnpj && !existing.cpfCnpj) existing.cpfCnpj = String(raw.cpfCnpj).trim();
      if (raw.email && !existing.email) existing.email = String(raw.email).trim();
      if (raw.notes) {
        const cleanNotes = String(raw.notes).trim();
        if (!existing.notes) existing.notes = cleanNotes;
        else if (!existing.notes.includes(cleanNotes)) existing.notes = `${existing.notes} | ${cleanNotes}`;
      }
      if (items.length > 0) {
        existing.items = [...(existing.items || []), ...items];
      }
      existing.totalSpent = Number(
        (existing.items || []).reduce((sum, it) => sum + parseMoneyVal(it.price), 0).toFixed(2)
      );
      if (useCoupon && !(existing.coupons || []).includes(safeSavedMediaUrl)) {
        existing.coupons = [...(existing.coupons || []), safeSavedMediaUrl];
      }
      existing.updatedAt = nowIso;
      for (const ph of phones) upsertContactInWorkspace(ws, { phone: ph, name: existing.names[0] });
      committed.clients.push({ ...existing, _action: 'atualizado' });
    } else {
      const totalSpent = Number(items.reduce((sum, it) => sum + parseMoneyVal(it.price), 0).toFixed(2));
      const created = {
        id: `cl_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
        code: String(raw.code || '').trim(),
        names: finalNames,
        phones,
        cpfCnpj: String(raw.cpfCnpj || '').trim(),
        address: String(raw.address || '').trim(),
        city: String(raw.city || '').trim(),
        category: String(raw.category || '').trim(),
        email: String(raw.email || '').trim(),
        notes: String(raw.notes || '').trim(),
        items,
        totalSpent,
        debtBalance: 0,
        debtHistory: [],
        coupons: useCoupon ? [safeSavedMediaUrl] : [],
        convenioActive: true,
        createdAt: nowIso,
        updatedAt: nowIso
      };
      ws.clients.unshift(created);
      for (const ph of phones) upsertContactInWorkspace(ws, { phone: ph, name: finalNames[0] });
      committed.clients.push({ ...created, _action: 'criado' });
    }
  }

  // 3. Commit Suppliers — smart upsert by name or CNPJ
  for (const raw of (suppliers || [])) {
    const name = String(raw?.name || '').trim();
    if (!name || name.length < 2) continue;

    const cleanCnpj = String(raw?.cnpj || '').replace(/\D/g, '');
    const existing = ws.suppliers.find(s =>
      String(s.name || '').trim().toLowerCase() === name.toLowerCase() ||
      (cleanCnpj.length >= 11 && String(s.cnpj || '').replace(/\D/g, '') === cleanCnpj)
    );
    const useDoc = attachPhoto && safeSavedMediaUrl && (photoRole === 'supplier_doc' || safeSavedMediaUrl.startsWith('/uploads/suppliers/'));

    if (existing) {
      if (raw.contactName) existing.contactName = String(raw.contactName).trim();
      if (raw.phone) existing.phone = String(raw.phone).trim();
      if (raw.cnpj) existing.cnpj = String(raw.cnpj).trim();
      if (raw.category) existing.category = String(raw.category).trim();
      if (raw.productsSupplied) existing.productsSupplied = String(raw.productsSupplied).trim();
      if (raw.paymentTerms) existing.paymentTerms = String(raw.paymentTerms).trim();
      if (raw.notes) existing.notes = String(raw.notes).trim();
      if (useDoc && !existing.documentImageUrl) existing.documentImageUrl = safeSavedMediaUrl;
      existing.updatedAt = nowIso;
      if (existing.phone) upsertContactInWorkspace(ws, { phone: existing.phone, name: `${existing.name}${existing.contactName ? ` (${existing.contactName})` : ''}` });
      committed.suppliers.push({ ...existing, _action: 'atualizado' });
    } else {
      const phone = String(raw.phone || '').trim();
      const created = {
        id: `forn_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
        name,
        contactName: String(raw.contactName || '').trim(),
        phone,
        cnpj: String(raw.cnpj || '').trim(),
        category: String(raw.category || 'Fornecedor').trim() || 'Fornecedor',
        productsSupplied: String(raw.productsSupplied || '').trim(),
        paymentTerms: String(raw.paymentTerms || '').trim(),
        notes: String(raw.notes || '').trim(),
        documentImageUrl: sanitizeMediaUrl(raw.documentImageUrl || '') || (useDoc ? safeSavedMediaUrl : ''),
        createdAt: nowIso,
        updatedAt: nowIso
      };
      ws.suppliers.unshift(created);
      if (phone) upsertContactInWorkspace(ws, { phone, name: `${created.name}${created.contactName ? ` (${created.contactName})` : ''}` });
      committed.suppliers.push({ ...created, _action: 'criado' });
    }
  }

  return committed;
}

const aiRegisterUpload = upload.fields([
  { name: 'image', maxCount: 1 },
  { name: 'audio', maxCount: 1 }
]);

app.post('/api/ai-register/process', authMiddleware, aiRegisterUpload, async (req, res) => {
  try {
    const db = loadDB();
    const ws = getOrCreateWorkspace(db, req.user);

    const text = String(req.body?.text || '').trim();
    const targetType = ['auto', 'products', 'clients', 'suppliers'].includes(req.body?.targetType)
      ? req.body.targetType
      : 'auto';
    const autoSave = req.body?.autoSave === true || req.body?.autoSave === 'true' || req.body?.autoSave === '1';
    const attachPhoto = req.body?.attachPhoto !== 'false' && req.body?.attachPhoto !== false;

    const imageFile = req.files?.image?.[0] || null;
    const audioFile = req.files?.audio?.[0] || null;

    if (!text && !imageFile && !audioFile) {
      return res.status(400).json({ error: 'Envie um texto, uma foto ou grave/anexe um áudio para a IA cadastrar!' });
    }

    let audioTranscript = '';
    if (audioFile && audioFile.buffer && audioFile.buffer.length > 0) {
      audioTranscript = await transcribeAudioBuffer({
        buffer: audioFile.buffer,
        filename: audioFile.originalname || 'cadastro_audio.webm',
        mimeType: audioFile.mimetype || 'audio/webm',
        apiKey: ws.apiKeys?.groqKey,
        products: ws.products,
        businessName: ws.business?.name
      });
      if (!audioTranscript && !text && !imageFile) {
        return res.status(400).json({ error: 'Não consegui ouvir fala clara nesse áudio. Tente gravar um pouco mais perto do microfone!' });
      }
      if (audioTranscript) {
        ws.stats.audiosTranscribed = Number(ws.stats.audiosTranscribed || 0) + 1;
      }
    }

    const extraction = await extractEntitiesFromMultimodal({
      workspace: ws,
      text,
      audioTranscript,
      imageBuffer: imageFile?.buffer || null,
      imageMimeType: imageFile?.mimetype || 'image/jpeg',
      targetType
    });

    const totalDetected =
      (extraction.products?.length || 0) +
      (extraction.clients?.length || 0) +
      (extraction.suppliers?.length || 0);

    let savedMediaUrl = '';
    if (imageFile && attachPhoto && totalDetected > 0) {
      const effectiveRole = extraction.photoRole !== 'none'
        ? extraction.photoRole
        : (extraction.products.length ? 'product' : (extraction.clients.length ? 'coupon' : 'supplier_doc'));
      savedMediaUrl = saveUploadedImageForRole(imageFile, effectiveRole, req.user.id);
    }

    let committed = null;
    if (autoSave && totalDetected > 0) {
      committed = commitExtractedEntities(ws, {
        products: extraction.products,
        clients: extraction.clients,
        suppliers: extraction.suppliers,
        savedMediaUrl,
        photoRole: extraction.photoRole,
        attachPhoto
      });

      const parts = [];
      if (committed.products.length) parts.push(`${committed.products.length} produto(s)`);
      if (committed.clients.length) parts.push(`${committed.clients.length} cliente(s)`);
      if (committed.suppliers.length) parts.push(`${committed.suppliers.length} fornecedor(es)`);

      const sourceTag = [
        text ? 'texto' : '',
        imageFile ? 'foto' : '',
        audioFile ? 'áudio' : ''
      ].filter(Boolean).join(' + ');

      addActivityLog(
        ws,
        'sparkles',
        `Cadastro Automático por IA (${sourceTag})`,
        `Salvo automaticamente: ${parts.join(', ')}. ${extraction.summary}`
      );
      ws.updatedAt = new Date().toISOString();
      saveDB(db);
      dispatchN8nEvent(ws, 'ai_register.committed', {
        source: sourceTag,
        summary: extraction.summary,
        counts: {
          products: committed.products.length,
          clients: committed.clients.length,
          suppliers: committed.suppliers.length
        }
      });
    }

    res.json({
      success: true,
      autoSaved: Boolean(autoSave && totalDetected > 0),
      totalDetected,
      transcript: audioTranscript,
      savedMediaUrl,
      extraction,
      committed,
      workspace: sanitizeWorkspaceForClient(ws)
    });
  } catch (err) {
    console.error('[AI Register Process Error]:', err.message);
    res.status(500).json({ error: `Erro ao analisar com IA: ${err.message}` });
  }
});

app.post('/api/ai-register/commit', authMiddleware, async (req, res) => {
  try {
    const db = loadDB();
    const ws = getOrCreateWorkspace(db, req.user);
    const {
      products = [],
      clients = [],
      suppliers = [],
      savedMediaUrl = '',
      photoRole = 'none',
      attachPhoto = true,
      summary = ''
    } = req.body || {};

    const cleanMediaUrl = sanitizeMediaUrl(savedMediaUrl);
    if (cleanMediaUrl && (cleanMediaUrl.startsWith('/uploads/coupons/') || cleanMediaUrl.startsWith('/uploads/suppliers/'))) {
      const fname = path.basename(cleanMediaUrl);
      const ownerId = getUploadOwnerId(db, fname, cleanMediaUrl.startsWith('/uploads/coupons/') ? 'coupons' : 'suppliers');
      if (ownerId && ownerId !== req.user.id) {
        return res.status(403).json({ error: 'Mídia não pertence a esta conta.' });
      }
    }

    const committed = commitExtractedEntities(ws, {
      products,
      clients,
      suppliers,
      savedMediaUrl: cleanMediaUrl,
      photoRole,
      attachPhoto
    });

    const totalSaved = committed.products.length + committed.clients.length + committed.suppliers.length;
    if (totalSaved === 0) {
      return res.status(400).json({ error: 'Selecione pelo menos 1 item válido para salvar.' });
    }

    const parts = [];
    if (committed.products.length) parts.push(`${committed.products.length} produto(s)`);
    if (committed.clients.length) parts.push(`${committed.clients.length} cliente(s)`);
    if (committed.suppliers.length) parts.push(`${committed.suppliers.length} fornecedor(es)`);

    addActivityLog(
      ws,
      'sparkles',
      'Cadastro por IA confirmado e salvo!',
      `${parts.join(', ')}${summary ? ` — ${summary}` : ''}`
    );
    ws.updatedAt = new Date().toISOString();
    saveDB(db);
    dispatchN8nEvent(ws, 'ai_register.committed', {
      source: 'review_confirmed',
      summary,
      counts: {
        products: committed.products.length,
        clients: committed.clients.length,
        suppliers: committed.suppliers.length
      }
    });

    res.json({ success: true, totalSaved, committed, workspace: sanitizeWorkspaceForClient(ws) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/* =========================================================================
   7.9. GESTÃO DE PEDIDOS (SEPARADO DE LEADS — AUTOMÁTICO PELA IA + MANUAL)
   ========================================================================= */
const VALID_ORDER_STATUSES = ['novo', 'preparando', 'saiu_entrega', 'concluido', 'cancelado'];

function buildOrderStatusWhatsAppMessage(ws, ord, opts = {}) {
  const noEmoji = opts && typeof opts.noEmoji === 'boolean'
    ? opts.noEmoji
    : hasEmojiForbidden(ws?.business?.dontRules);
  const e = (icon) => (noEmoji ? '' : `${icon} `);
  const numStr = `#${String(ord.orderNumber || 1).padStart(3, '0')}`;
  const bizName = ws.business?.name || 'nosso atendimento';
  const itemsText = (ord.items || []).map(it => {
    const priceLabel = it.pricePending ? 'Valor a confirmar' : `R$ ${it.unitPrice || '0,00'}`;
    return `• ${it.qty || 1}x *${it.product}* — ${priceLabel}`;
  }).join('\n');
  const totalStr = Number(ord.total || 0).toFixed(2).replace('.', ',');

  const statusHeadlines = {
    novo: `Oi *${ord.customerName}*! ${e('✅')}Recebemos o seu pedido *${numStr}* na *${bizName}*!`,
    preparando: `Oi *${ord.customerName}*! ${e('🍳')}Seu pedido *${numStr}* já está sendo *preparado* aqui na *${bizName}*!`,
    saiu_entrega: `Oi *${ord.customerName}*! ${e('🛵')}Boa notícia: seu pedido *${numStr}* acabou de *sair para entrega*!`,
    concluido: `Oi *${ord.customerName}*! ${e('💚')}Seu pedido *${numStr}* foi *concluído*! Muito obrigado pela preferência na *${bizName}*!`,
    cancelado: `Oi *${ord.customerName}*! Informamos que o pedido *${numStr}* na *${bizName}* foi cancelado. Se precisar de algo, estamos à disposição!`
  };

  const lines = [statusHeadlines[ord.status] || statusHeadlines.novo];
  if (itemsText) lines.push('', itemsText);
  lines.push('', `${e('💰')}*Total:* ${ord.pricePending && Number(ord.total || 0) <= 0 ? 'Valor a confirmar' : `R$ ${totalStr}`} (${ord.paymentMethod || 'A combinar'})`);
  if (isConvenioPayment(ord.paymentMethod)) {
    const holder = ord.convenioClientName || extractConvenioAccountName(ord.notes || '') || ord.customerName;
    lines.push(`${e('📒')}*Convênio (Marcar):* registrado no débito da conta de *${holder}*.`);
  }
  if (ord.deliveryAddress) lines.push(`${e('📍')}*Entrega:* ${ord.deliveryAddress}`);
  return lines.join('\n');
}

app.get('/api/orders', authMiddleware, (req, res) => {
  const db = loadDB();
  const ws = getOrCreateWorkspace(db, req.user);
  const orders = [...(ws.orders || [])].sort(
    (a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0)
  );
  res.json({ orders });
});

app.post('/api/orders', authMiddleware, async (req, res) => {
  try {
    const db = loadDB();
    const ws = getOrCreateWorkspace(db, req.user);
    if (!Array.isArray(ws.orders)) ws.orders = [];

    const b = req.body || {};
    const existingId = String(b.id || '').trim();
    const existing = existingId ? ws.orders.find(o => o.id === existingId) : null;

    const customerName = String(b.customerName ?? existing?.customerName ?? '').trim();
    const customerPhone = String(b.customerPhone ?? existing?.customerPhone ?? '').trim();
    const rawItems = Array.isArray(b.items) ? b.items : [];

    // Preserve existing paymentMethod when omitted/blank on edit
    const normalizedPayment =
      b.paymentMethod !== undefined && String(b.paymentMethod).trim() !== ''
        ? canonicalizePaymentMethod(b.paymentMethod)
        : (existing?.paymentMethod || 'A combinar');
    const isPixPayment = normalizeSimple(normalizedPayment).includes('pix');

    const items = [];
    for (const it of rawItems) {
      const product = String(it?.product || '').trim();
      if (!product) continue;
      const qty = Math.max(1, parseInt(it?.qty || 1, 10) || 1);
      const rawUnit = it?.unitPrice ?? it?.price;
      let unitVal = rawUnit !== undefined && rawUnit !== null && String(rawUnit).trim() !== ''
        ? parseMoneyVal(rawUnit)
        : 0;
      if (unitVal < 0) {
        return res.status(400).json({ error: `Preço unitário inválido (negativo) para "${product}".` });
      }
      let productId = String(it?.productId || '').trim();
      let pricePending = false;

      if (unitVal === 0) {
        const matched = findOrderItemCatalogMatch(ws.products || [], [], {
          productId,
          rawName: product
        });
        if (matched) {
          if (!productId && matched.id) productId = matched.id;
          const pixVal = parseMoneyVal(matched.pixPrice);
          const regVal = parseMoneyVal(matched.price);
          const picked = isPixPayment && pixVal > 0 ? pixVal : (regVal > 0 ? regVal : pixVal);
          if (picked > 0) unitVal = picked;
        }
      }
      if (unitVal <= 0) {
        unitVal = 0;
        pricePending = true;
      }

      const itemObj = {
        productId,
        product,
        qty,
        unitPrice: unitVal.toFixed(2).replace('.', ','),
        subtotal: Number((unitVal * qty).toFixed(2))
      };
      if (pricePending) itemObj.pricePending = true;
      items.push(itemObj);
    }

    if (!customerName) {
      return res.status(400).json({ error: 'Informe o nome do cliente no pedido.' });
    }
    if (items.length === 0) {
      return res.status(400).json({ error: 'Adicione pelo menos 1 produto/item ao pedido.' });
    }

    const total = Number(items.reduce((s, it) => s + Number(it.subtotal || 0), 0).toFixed(2));
    const hasPricePending = items.some(it => it.pricePending === true);
    const status = VALID_ORDER_STATUSES.includes(b.status) ? b.status : (existing?.status || 'novo');

    if (existing) {
      const prevNotes = String(existing.notes || '').trim();
      const nextNotes = b.notes !== undefined ? String(b.notes || '').trim() : prevNotes;
      const notesChanged = nextNotes !== prevNotes;
      const prevConvName = String(existing.convenioClientName || '').trim();
      const prevFromNotes = extractConvenioAccountName(prevNotes);
      const explicitConvName = b.convenioClientName !== undefined ? String(b.convenioClientName || '').trim() : null;
      const convNameUnchangedFromNotes = Boolean(
        explicitConvName &&
        explicitConvName === prevConvName &&
        prevFromNotes &&
        normalizeSimple(prevConvName) === normalizeSimple(prevFromNotes)
      );
      const shouldRecomputeFromNotes = notesChanged && (
        explicitConvName === null ||
        explicitConvName === '' ||
        convNameUnchangedFromNotes
      );
      const explicitOverrideName = (explicitConvName && !shouldRecomputeFromNotes) ? explicitConvName : '';

      existing.customerName = customerName;
      existing.customerPhone = customerPhone;
      existing.items = items;
      existing.total = total;
      existing.pricePending = hasPricePending;
      existing.paymentMethod = normalizedPayment;
      existing.deliveryAddress = b.deliveryAddress !== undefined ? String(b.deliveryAddress || '').trim() : (existing.deliveryAddress || '');
      existing.notes = nextNotes;
      existing.status = status;
      existing.updatedAt = new Date().toISOString();

      if (shouldRecomputeFromNotes) {
        delete existing.convenioClientName;
        delete existing.convenioClientId;
      } else if (explicitConvName !== null) {
        if (explicitConvName) existing.convenioClientName = explicitConvName;
        else delete existing.convenioClientName;
        delete existing.convenioClientId;
      }

      if (customerPhone) upsertContactInWorkspace(ws, { phone: customerPhone, name: customerName });
      const debtSync = syncOrderConvenioDebt(ws, existing, {
        recomputeFromNotes: shouldRecomputeFromNotes,
        ...(explicitOverrideName ? { explicitConvenioClientName: explicitOverrideName } : {})
      });
      const debtNote = debtSync.blockedInactive
        ? ` • ⛔ Convênio INATIVO de ${debtSync.client?.names?.[0] || existing.convenioClientName || customerName} — não debitado`
        : (debtSync.charged
          ? ` • 📒 Débito Convênio (${debtSync.client?.names?.[0] || existing.convenioClientName}): R$ ${Number(debtSync.balance || 0).toFixed(2).replace('.', ',')}`
          : '');
      addActivityLog(ws, debtSync.charged ? 'book-open' : 'shopping-bag', `Pedido #${String(existing.orderNumber).padStart(3, '0')} atualizado`, `${customerName} • R$ ${total.toFixed(2).replace('.', ',')}${debtNote}`);
      saveDB(db);
      dispatchN8nEvent(ws, 'order.updated', existing);
      return res.json({
        success: true,
        order: existing,
        convenioBlocked: debtSync.blockedInactive ? { clientName: debtSync.client?.names?.[0] || existing.convenioClientName } : null,
        workspace: sanitizeWorkspaceForClient(ws)
      });
    }

    const maxNum = ws.orders.reduce((m, o) => Math.max(m, Number(o.orderNumber || 0)), 0);
    const order = {
      id: `ord_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
      orderNumber: maxNum + 1,
      customerName,
      customerPhone,
      items,
      total,
      pricePending: hasPricePending,
      paymentMethod: normalizedPayment,
      deliveryAddress: String(b.deliveryAddress || '').trim(),
      notes: String(b.notes || '').trim(),
      status,
      source: 'manual',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };
    const explicitNewConvName = b.convenioClientName !== undefined ? String(b.convenioClientName || '').trim() : '';
    if (explicitNewConvName) {
      order.convenioClientName = explicitNewConvName;
    }

    ws.orders.unshift(order);
    ws.stats.ordersCreated = Number(ws.stats.ordersCreated || 0) + 1;
    if (customerPhone) upsertContactInWorkspace(ws, { phone: customerPhone, name: customerName });
    const debtSync = syncOrderConvenioDebt(
      ws,
      order,
      explicitNewConvName ? { explicitConvenioClientName: explicitNewConvName } : {}
    );

    // Se veio de um Lead (botão "Virar Pedido!"), promove a conversa para 'pedido' automaticamente
    const fromConvId = String(b.fromConversationId || '').trim();
    if (fromConvId) {
      const leadConv = (ws.conversations || []).find(c => c.id === fromConvId);
      if (leadConv) {
        leadConv.leadStatus = 'pedido';
        leadConv.leadSummary = `Pedido #${String(order.orderNumber).padStart(3, '0')} • R$ ${total.toFixed(2).replace('.', ',')}`;
      }
    }

    const debtNote = debtSync.blockedInactive
      ? ` • ⛔ Convênio INATIVO de ${debtSync.client?.names?.[0] || order.convenioClientName || customerName} — não debitado`
      : (debtSync.charged ? ` • 📒 Marcado no débito de ${debtSync.client?.names?.[0] || customerName}` : '');
    addActivityLog(ws, debtSync.charged ? 'book-open' : 'shopping-bag', `Novo Pedido #${String(order.orderNumber).padStart(3, '0')} (Manual)`, `${customerName} • R$ ${total.toFixed(2).replace('.', ',')}${debtNote}`);
    saveDB(db);
    dispatchN8nEvent(ws, 'order.created', order);
    res.json({
      success: true,
      order,
      convenioBlocked: debtSync.blockedInactive ? { clientName: debtSync.client?.names?.[0] || order.convenioClientName } : null,
      workspace: sanitizeWorkspaceForClient(ws)
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.patch('/api/orders/:id/status', authMiddleware, async (req, res) => {
  try {
    const db = loadDB();
    const ws = getOrCreateWorkspace(db, req.user);
    const ord = (ws.orders || []).find(o => o.id === req.params.id);
    if (!ord) return res.status(404).json({ error: 'Pedido não encontrado.' });

    const nextStatus = String(req.body?.status || '').trim();
    if (!VALID_ORDER_STATUSES.includes(nextStatus)) {
      return res.status(400).json({ error: 'Status de pedido inválido.' });
    }

    ord.status = nextStatus;
    ord.updatedAt = new Date().toISOString();
    const dsEarly = syncOrderConvenioDebt(ws, ord);
    saveDB(db);

    let sendRes = null;
    if (req.body?.notifyWhatsApp && ord.customerPhone) {
      const msg = buildOrderStatusWhatsAppMessage(ws, ord);
      sendRes = await sendWhatsAppMessage(req.user.id, ord.customerPhone, msg).catch(e => ({ sent: false, reason: e.message }));
    }

    const freshDb = loadDB();
    const freshWs = getOrCreateWorkspace(freshDb, req.user);
    const freshOrd = (freshWs.orders || []).find(o => o.id === req.params.id);
    const blockedInfo = dsEarly.blockedInactive
      ? { clientName: dsEarly.client?.names?.[0] || (freshOrd || ord).convenioClientName }
      : null;
    const blockedNote = blockedInfo ? ` • ⛔ Convênio INATIVO de ${blockedInfo.clientName} — não debitado` : '';
    addActivityLog(freshWs, 'shopping-bag', `Pedido #${String(ord.orderNumber).padStart(3, '0')} → ${nextStatus.replace('_', ' ')}`, `${ord.customerName} • R$ ${Number(ord.total || 0).toFixed(2).replace('.', ',')}${blockedNote}`);
    saveDB(freshDb);
    dispatchN8nEvent(freshWs, 'order.status_updated', freshOrd || ord);
    res.json({
      success: true,
      waSent: Boolean(sendRes?.sent),
      order: freshOrd || ord,
      sendRes,
      convenioBlocked: blockedInfo,
      workspace: sanitizeWorkspaceForClient(freshWs)
    });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/orders/:id/notify', authMiddleware, async (req, res) => {
  try {
    const db = loadDB();
    const ws = getOrCreateWorkspace(db, req.user);
    const ord = (ws.orders || []).find(o => o.id === req.params.id);
    if (!ord) return res.status(404).json({ error: 'Pedido não encontrado.' });
    if (!ord.customerPhone) {
      return res.status(400).json({ error: 'Este pedido não possui número de WhatsApp cadastrado.' });
    }

    const msg = buildOrderStatusWhatsAppMessage(ws, ord);
    const sendRes = await sendWhatsAppMessage(req.user.id, ord.customerPhone, msg);
    const waSent = Boolean(sendRes?.sent);
    const freshDb = loadDB();
    const freshWs = getOrCreateWorkspace(freshDb, req.user);
    addActivityLog(freshWs, 'send', `Aviso do Pedido #${String(ord.orderNumber).padStart(3, '0')} ${waSent ? 'enviado' : 'não entregue'}`, waSent ? `Entregue no WhatsApp (${ord.customerPhone})` : (sendRes?.reason || 'Conecte o WhatsApp para envio real.'));
    saveDB(freshDb);
    res.json({ success: waSent, waSent, sendRes, workspace: sanitizeWorkspaceForClient(freshWs) });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.delete('/api/orders/:id', authMiddleware, (req, res) => {
  const db = loadDB();
  const ws = getOrCreateWorkspace(db, req.user);
  const removedInfo = removeOrderConvenioDebt(ws, req.params.id);
  ws.orders = (ws.orders || []).filter(o => o.id !== req.params.id);
  saveDB(db);
  res.json({ success: true, refundAdjustments: removedInfo.refundAdjustments || [], workspace: sanitizeWorkspaceForClient(ws) });
});

/* =========================================================================
   8. INTEGRAÇÃO MOTOR n8n NA VPS
   ========================================================================= */
app.get('/api/n8n/status', authMiddleware, async (req, res) => {
  const n8n = await checkN8nHealth();
  res.json(n8n);
});

app.post('/api/workspace/n8n', authMiddleware, requireJwtSession, (req, res) => {
  const db = loadDB();
  const ws = getOrCreateWorkspace(db, req.user);
  const { enabled, webhookUrl } = req.body || {};
  if (webhookUrl !== undefined) {
    const cleanUrl = String(webhookUrl || '').trim();
    if (cleanUrl) {
      const check = validateWebhookUrl(cleanUrl);
      if (!check.valid) {
        return res.status(400).json({ error: `URL de webhook n8n rejeitada: ${check.reason}` });
      }
      ws.n8n.webhookUrl = check.url;
    } else {
      ws.n8n.webhookUrl = '';
    }
  }
  if (enabled !== undefined) {
    ws.n8n.enabled = Boolean(enabled);
  }
  ws.updatedAt = new Date().toISOString();
  saveDB(db);
  res.json({ success: true, workspace: sanitizeWorkspaceForClient(ws) });
});

app.post('/api/n8n/test', authMiddleware, requireJwtSession, async (req, res) => {
  const db = loadDB();
  const ws = getOrCreateWorkspace(db, req.user);
  const health = await checkN8nHealth({ force: true });
  const dispatch = await dispatchN8nEvent(
    ws,
    'system.ping',
    { message: 'Teste de conexão enviado pela Eternity Arcana IA!' },
    { awaitResult: true }
  );
  addActivityLog(ws, 'workflow', 'Teste de conexão com n8n', health.online ? 'Motor n8n respondeu online na VPS!' : 'n8n em modo standby.');
  saveDB(db);
  res.json({ success: true, health, dispatch, workspace: sanitizeWorkspaceForClient(ws) });
});

app.get('/api/n8n/workflow-template', (req, res) => {
  const wfPath = path.join(__dirname, 'n8n-workflows', 'zapverde-master-workflow.json');
  res.download(wfPath, 'eternityarcana-master-workflow.json');
});

// Public SEO Home Page (/) vs App Dashboard (/app, /login, /cadastro, /painel)
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'home.html'));
});

app.get(['/app', '/app/*', '/login', '/cadastro', '/painel'], (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// Fallback SPA
app.get('*', (req, res) => {
  if (req.path.startsWith('/api/')) {
    return res.status(404).json({ error: 'Rota de API não encontrada.' });
  }
  res.sendFile(path.join(__dirname, 'public', 'home.html'));
});

// Global error handler (silently catches bot-probed malformed URIs like /%c0/ and JSON parse errors)
app.use((err, req, res, next) => {
  if (err?.code === 'LIMIT_FILE_SIZE') {
    return res.status(413).json({ error: 'Arquivo muito grande (limite máximo de 15 MB).' });
  }
  if (err?.code === 'INVALID_FILE_TYPE') {
    return res.status(400).json({ error: err.message });
  }
  if (err instanceof URIError || err?.status === 400) {
    return res.status(400).send('Bad Request');
  }
  console.error('[Express Error]:', err?.message || err);
  if (req.path.startsWith('/api/')) {
    return res.status(err?.status || 500).json({ error: err?.message || 'Erro interno no servidor.' });
  }
  return res.status(500).send('Internal Server Error');
});

let httpServer = null;
let isShuttingDown = false;

async function gracefulShutdown(signal) {
  if (isShuttingDown) return;
  isShuttingDown = true;
  console.log(`[Shutdown] Recebido ${signal} — salvando estado e encerrando...`);
  try {
    if (httpServer) {
      await new Promise(resolve => {
        httpServer.close(() => resolve());
        setTimeout(resolve, 2000).unref();
      });
    }
    if (canSyncToSupabase()) {
      const flushed = await Promise.race([
        flushSupabaseSync(),
        new Promise(resolve => setTimeout(() => resolve('timeout'), 5000).unref())
      ]);
      if (flushed === 'timeout') {
        console.warn('[Shutdown Warning]: timeout no flush final para Supabase.');
      } else {
        console.log('[Shutdown] Flush final para Supabase concluído.');
      }
    }
  } catch (err) {
    console.warn('[Shutdown Warning]:', err?.message || err);
  } finally {
    process.exit(0);
  }
}

process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));

// Start server after DB (Supabase or local JSON) is initialized
initDB()
  .then(() => {
    httpServer = app.listen(PORT, '0.0.0.0', () => {
      const supa = getSupabaseStatus();
      console.log(`🌿 Eternity Arcana IA rodando em http://0.0.0.0:${PORT} (DB: ${supa.connected ? 'Supabase PostgreSQL' : 'Local JSON'})`);
      restoreSavedSessionsOnBoot();
      startAutomationScheduler();
    });
  })
  .catch((err) => {
    console.error('[Boot DB Error]:', err.message);
    httpServer = app.listen(PORT, '0.0.0.0', () => {
      console.log(`🌿 Eternity Arcana IA rodando em http://0.0.0.0:${PORT}`);
      restoreSavedSessionsOnBoot();
      startAutomationScheduler();
    });
  });
