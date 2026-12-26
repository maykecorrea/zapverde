require('dotenv').config();
const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const multer = require('multer');

const { DATA_DIR, PRODUCT_UPLOADS_DIR, COUPON_UPLOADS_DIR, SUPPLIER_UPLOADS_DIR, initDB, loadDB, saveDB, getSupabaseStatus, getOrCreateWorkspace, addActivityLog } = require('./services/db');
const { transcribeAudioBuffer, extractEntitiesFromMultimodal, askClaraGuide } = require('./services/aiEngine');
const { checkN8nHealth, dispatchN8nEvent } = require('./services/n8nBridge');
const {
  isConvenioPayment,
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
  phoneTail8,
  formatBrPhoneClean,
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
const PORT = process.env.PORT || 3090;
const JWT_SECRET = process.env.JWT_SECRET || require('crypto').randomBytes(32).toString('hex'); // Defina JWT_SECRET no .env em produção

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 15 * 1024 * 1024 }
});

app.use(cors());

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
    const user = (db.users || []).find(u => String(u.email || '').toLowerCase() === cleanEmail);
    if (user && db.workspaces?.[user.id]) return db.workspaces[user.id];
  }
  return null;
}

app.post('/api/webhook/stripe', express.raw({ type: 'application/json' }), async (req, res) => {
  try {
    const sig = req.headers['stripe-signature'] || '';
    const event = constructWebhookEvent(req.body, sig);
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
        ws.subscription = {
          ...(ws.subscription || {}),
          plan: 'pro_monthly_3990',
          status: 'active',
          priceBrl: 39.90,
          currency: 'BRL',
          interval: 'month',
          stripeCustomerId: typeof obj.customer === 'string' ? obj.customer : (obj.customer?.id || ws.subscription?.stripeCustomerId || ''),
          stripeSubscriptionId: typeof obj.subscription === 'string' ? obj.subscription : (obj.subscription?.id || ws.subscription?.stripeSubscriptionId || ''),
          cancelAtPeriodEnd: false,
          updatedAt: new Date().toISOString()
        };
        addActivityLog(ws, 'badge-check', 'Assinatura Ativa via Stripe! 🎉', 'Plano Eternity Arcana IA (R$ 39,90/mês) confirmado.');
        await dispatchN8nEvent(ws, 'billing.subscription_active', ws.subscription);
        saveDB(db);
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
        ws.subscription = snap;
        addActivityLog(
          ws,
          snap.status === 'active' ? 'badge-check' : 'alert-circle',
          `Assinatura Stripe: ${snap.status}`,
          snap.cancelAtPeriodEnd ? 'Cancelamento agendado para o fim do período atual.' : 'Status atualizado automaticamente pela Stripe.'
        );
        await dispatchN8nEvent(ws, `billing.subscription_${snap.status}`, snap);
        saveDB(db);
      }
    } else if (event.type === 'invoice.paid') {
      const ws = findWorkspaceForStripe(db, {
        email: obj.customer_email,
        stripeCustomerId: typeof obj.customer === 'string' ? obj.customer : obj.customer?.id,
        stripeSubscriptionId: typeof obj.subscription === 'string' ? obj.subscription : obj.subscription?.id
      });
      if (ws) {
        ws.subscription = {
          ...(ws.subscription || {}),
          plan: 'pro_monthly_3990',
          status: 'active',
          priceBrl: 39.90,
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
        await dispatchN8nEvent(ws, 'billing.payment_failed', ws.subscription);
        saveDB(db);
      }
    }

    res.json({ received: true, type: event.type });
  } catch (err) {
    console.error('[Stripe Webhook Error]:', err.message);
    res.status(400).send(`Webhook Error: ${err.message}`);
  }
});

app.use(express.json({ limit: '15mb' }));
app.use(express.urlencoded({ extended: true, limit: '15mb' }));
app.use(express.static(path.join(__dirname, 'public'), { index: false }));
app.use('/uploads', express.static(path.join(DATA_DIR, 'uploads')));

// Routes allowed even when the 7-day beta trial has expired (status check & payment only)
const TRIAL_EXPIRED_ALLOWLIST = new Set([
  '/api/auth/me',
  '/api/billing/status',
  '/api/billing/verify-session',
  '/api/billing/portal',
  '/api/billing/create-checkout-session'
]);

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

    if (!TRIAL_EXPIRED_ALLOWLIST.has(req.path)) {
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

    if (!TRIAL_EXPIRED_ALLOWLIST.has(req.path)) {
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
    if (!token) return null;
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

app.post('/api/billing/create-checkout-session', async (req, res) => {
  try {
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

app.post('/api/billing/verify-session', authMiddleware, async (req, res) => {
  try {
    const sessionId = String(req.body?.sessionId || '').trim();
    if (!sessionId) return res.status(400).json({ error: 'sessionId obrigatório.' });

    const result = await verifyCheckoutSession(sessionId);
    const db = loadDB();
    const ws = getOrCreateWorkspace(db, req.user);

    if (result.paid) {
      ws.subscription = {
        ...(ws.subscription || {}),
        ...result.snapshot
      };
      addActivityLog(ws, 'badge-check', 'Assinatura R$ 39,90/mês ativada! 🎉', 'Pagamento confirmado pela Stripe.');
      saveDB(db);
    }

    const access = computeAccessStatus(ws, req.user);
    res.json({ success: true, paid: result.paid, subscription: ws.subscription, access, workspace: ws });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/billing/portal', authMiddleware, async (req, res) => {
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
app.post('/api/auth/register', async (req, res) => {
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
    if (db.users.some(u => u.email === cleanEmail)) {
      return res.status(400).json({ error: 'Já existe uma conta com este e-mail. Clique em "Entrar".' });
    }

    const passwordHash = await bcrypt.hash(cleanPass, 10);
    const user = {
      id: `usr_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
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
    res.json({ token, user: sanitizeUser(user), workspace, access });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/auth/login', async (req, res) => {
  try {
    const { email, password } = req.body || {};
    const cleanEmail = String(email || '').trim().toLowerCase();
    const cleanPass = String(password || '').trim();

    const db = loadDB();
    const user = db.users.find(u => u.email === cleanEmail);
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
    res.json({ token, user: sanitizeUser(user), workspace, access });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/auth/me', authMiddleware, async (req, res) => {
  const db = loadDB();
  const workspace = getOrCreateWorkspace(db, req.user);
  const access = computeAccessStatus(workspace, req.user);
  const waLive = getSessionState(req.user.id);
  const n8n = await checkN8nHealth();
  res.json({
    user: sanitizeUser(req.user),
    workspace,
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
  res.json({ workspace, access, whatsappLive: waLive, n8n });
});

app.post('/api/workspace/business', authMiddleware, (req, res) => {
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
  res.json({ success: true, workspace: ws });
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

app.post('/api/workspace/automations', authMiddleware, (req, res) => {
  const db = loadDB();
  const ws = getOrCreateWorkspace(db, req.user);
  const incoming = req.body || {};

  for (const key of ['aiAttendant', 'audioSecretary', 'smartScheduling', 'salesRecovery', 'leadQualifier', 'autoFollowUp']) {
    if (incoming[key] && typeof incoming[key] === 'object') {
      ws.automations[key] = {
        ...ws.automations[key],
        ...incoming[key]
      };
    }
  }
  ws.updatedAt = new Date().toISOString();
  addActivityLog(ws, 'zap', 'Automações atualizadas', 'Os botões de robôs automáticos foram salvos com sucesso.');
  saveDB(db);
  res.json({ success: true, workspace: ws });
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
  await dispatchN8nEvent(ws, paused ? 'bot.paused' : 'bot.resumed', { botPaused: paused });
  saveDB(db);
  res.json({ success: true, botPaused: ws.botPaused, workspace: ws });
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
  const incomingTail = normalized.slice(-8);
  const already = ws.ignoredPhones.find(item => {
    const cands = buildBrazilPhoneCandidates(item.phone);
    return cands.some(c => incomingCandidates.includes(c)) || (incomingTail.length === 8 && cands[0]?.slice(-8) === incomingTail);
  });

  if (already) {
    if (name && !already.name) {
      already.name = name;
      saveDB(db);
    }
    return res.json({ success: true, alreadyExists: true, item: already, ignoredPhones: ws.ignoredPhones, workspace: ws });
  }

  const item = {
    id: `ign_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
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
  res.json({ success: true, item, ignoredPhones: ws.ignoredPhones, workspace: ws });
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
  res.json({ success: true, ignoredPhones: ws.ignoredPhones, workspace: ws });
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

app.post('/api/whatsapp/qr/start', authMiddleware, async (req, res) => {
  try {
    const forceReset = Boolean(req.body?.forceReset);
    const state = await startQrSession(req.user.id, forceReset);
    res.json({ success: true, live: state });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/whatsapp/qr/disconnect', authMiddleware, async (req, res) => {
  try {
    const state = await disconnectQrSession(req.user.id);
    const db = loadDB();
    const workspace = getOrCreateWorkspace(db, req.user);
    res.json({ success: true, live: state, workspace });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/whatsapp/meta', authMiddleware, (req, res) => {
  const db = loadDB();
  const ws = getOrCreateWorkspace(db, req.user);
  const { metaPhoneNumberId, metaAccessToken, metaVerifyToken } = req.body || {};

  ws.whatsapp.mode = 'meta_cloud';
  ws.whatsapp.metaPhoneNumberId = String(metaPhoneNumberId || '').trim();
  ws.whatsapp.metaAccessToken = String(metaAccessToken || '').trim();
  if (metaVerifyToken && String(metaVerifyToken).trim()) {
    ws.whatsapp.metaVerifyToken = String(metaVerifyToken).trim();
  }
  ws.whatsapp.status = (ws.whatsapp.metaPhoneNumberId && ws.whatsapp.metaAccessToken) ? 'connected' : 'disconnected';
  addActivityLog(ws, 'shield-check', 'API Oficial da Meta configurada', 'Plano gratuito de até 1.000 conversas/mês pronto para uso.');
  saveDB(db);
  res.json({ success: true, workspace: ws });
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
    res.json({ success: true, result, workspace });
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
  const conversations = [...(ws.conversations || [])].sort(
    (a, b) => new Date(b.lastMessageAt || 0) - new Date(a.lastMessageAt || 0)
  );
  const contactsMap = new Map();
  for (const c of (ws.waContacts || [])) {
    const key = c.phone || c.jid;
    if (key) contactsMap.set(key, c);
  }
  for (const conv of conversations) {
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
    res.json({ success: true, verified: Boolean(resolved.verified), sendRes, conversation: freshConv, workspace: freshWs });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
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
    res.json({ success: true, sendRes, conversation: updatedConv, workspace: updatedWs });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/whatsapp/chats/:id/read', authMiddleware, (req, res) => {
  const db = loadDB();
  const ws = getOrCreateWorkspace(db, req.user);
  const conv = (ws.conversations || []).find(c => c.id === req.params.id);
  if (conv) {
    conv.unreadCount = 0;
    saveDB(db);
    markChatReadOnWhatsApp(req.user.id, conv).catch(() => {});
  }
  res.json({ success: true });
});

app.patch('/api/whatsapp/chats/:id/ai-toggle', authMiddleware, (req, res) => {
  const db = loadDB();
  const ws = getOrCreateWorkspace(db, req.user);
  const conv = (ws.conversations || []).find(c => c.id === req.params.id);
  if (!conv) return res.status(404).json({ error: 'Conversa não encontrada.' });

  conv.aiPaused = !conv.aiPaused;
  saveDB(db);
  res.json({ success: true, aiPaused: conv.aiPaused, conversation: conv, workspace: ws });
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
  res.json({ success: true, conversation: conv, workspace: ws });
});

/* =========================================================================
   3.6. CHAVES DE API PRÓPRIAS (ea_live_...) + LEADS & CONVERSAS API
   ========================================================================= */
function findClientByPhoneOrName(ws, { phone = '', name = '' } = {}) {
  const clients = Array.isArray(ws?.clients) ? ws.clients : [];
  const tail = phoneTail8(phone);
  if (tail.length >= 8) {
    const byPhone = clients.find(cl => (cl.phones || []).some(p => phoneTail8(p) === tail));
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
  const tail = phoneTail8(rawPhone);
  if (tail.length < 8) {
    return res.status(400).json({ error: 'Informe um telefone válido com DDD (mínimo 8 dígitos).' });
  }

  const normalizedPhone = normalizePhone(rawPhone);
  let conv = (ws.conversations || []).find(c =>
    phoneTail8(c.customerPhone) === tail || phoneTail8(c.jid) === tail
  );

  const matchedClient = findClientByPhoneOrName(ws, { phone: rawPhone, name: b.name || b.nome || '' });
  const createIfMissing = b.createIfMissing !== false;

  if (!conv) {
    if (!createIfMissing) {
      return res.status(404).json({ error: 'Nenhum lead/conversa encontrado para este telefone.' });
    }
    const leadName = String(b.name || b.nome || matchedClient?.names?.[0] || `+${normalizedPhone}`).trim();
    conv = {
      id: `conv_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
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
  const phoneFilter = phoneTail8(req.query.phone || '');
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

  if (phoneFilter.length >= 8) {
    list = list.filter(c => phoneTail8(c.customerPhone) === phoneFilter || phoneTail8(c.jid) === phoneFilter);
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
  const tail = phoneTail8(req.params.phone || '');
  if (tail.length < 8) return res.status(400).json({ error: 'Informe um telefone válido com DDD.' });

  const conv = (ws.conversations || []).find(c => phoneTail8(c.customerPhone) === tail || phoneTail8(c.jid) === tail);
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
  res.json({ success: true, deletedId: req.params.id, workspace: ws });
});

app.delete('/api/whatsapp/chats', authMiddleware, (req, res) => {
  const db = loadDB();
  const ws = getOrCreateWorkspace(db, req.user);
  const scope = String(req.query?.scope || req.body?.scope || 'unread');
  const before = (ws.conversations || []).length;

  if (scope === 'all') {
    ws.conversations = [];
  } else {
    ws.conversations = (ws.conversations || []).filter(c => Number(c.unreadCount || 0) <= 0);
  }

  const removedCount = before - ws.conversations.length;
  if (removedCount > 0) {
    addActivityLog(
      ws,
      'trash-2',
      scope === 'all' ? `${removedCount} conversa(s) apagada(s)` : `${removedCount} conversa(s) em aberto apagada(s)`,
      'Lista de conversas limpa no painel e no Supabase.'
    );
    ws.updatedAt = new Date().toISOString();
    saveDB(db);
  }
  res.json({ success: true, removedCount, workspace: ws });
});

// Meta Official Cloud API Webhook (GET verification + POST incoming messages)
app.get('/api/webhook/meta/:workspaceId', (req, res) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];
  const db = loadDB();
  const ws = Object.values(db.workspaces || {}).find(w => w.id === req.params.workspaceId);

  if (mode === 'subscribe' && ws && token === ws.whatsapp?.metaVerifyToken) {
    return res.status(200).send(challenge);
  }
  return res.sendStatus(403);
});

app.post('/api/webhook/meta/:workspaceId', async (req, res) => {
  res.sendStatus(200);
  try {
    const db = loadDB();
    const ws = Object.values(db.workspaces || {}).find(w => w.id === req.params.workspaceId);
    if (!ws) return;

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
    res.json({ success: true, workspace: ws });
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
    res.json({ success: true, aiResult, workspace });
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
      apiKey: ws.apiKeys?.groqKey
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
    res.json({ success: true, transcript, aiResult, workspace });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/* =========================================================================
   5. CLARA — AVATAR GUIA SIMPÁTICA PARA LEIGOS
   ========================================================================= */
app.post('/api/clara/help', authMiddleware, async (req, res) => {
  try {
    const { question, currentTab } = req.body || {};
    if (!question || !String(question).trim()) {
      return res.status(400).json({ error: 'Escreva sua dúvida para a Clara.' });
    }
    const db = loadDB();
    const ws = getOrCreateWorkspace(db, req.user);
    const answer = await askClaraGuide({
      question: String(question).trim(),
      currentTab: currentTab || 'home',
      workspace: ws
    });
    res.json({ success: true, answer });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/* =========================================================================
   6. AGENDA & LEMBRETES AUTOMÁTICOS
   ========================================================================= */
app.post('/api/appointments', authMiddleware, async (req, res) => {
  const db = loadDB();
  const ws = getOrCreateWorkspace(db, req.user);
  const { customerName, customerPhone, service, date, time } = req.body || {};

  if (!customerName || !date || !time) {
    return res.status(400).json({ error: 'Preencha nome do cliente, data e horário.' });
  }

  const appt = {
    id: `appt_${Date.now()}`,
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
  await dispatchN8nEvent(ws, 'appointment.created', appt);
  saveDB(db);
  res.json({ success: true, appointment: appt, workspace: ws });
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
      : { sent: false, simulated: true, reason: 'Agendamento sem número de WhatsApp cadastrado.' };

    appt.reminderSent = true;
    appt.status = 'lembrado';
    addActivityLog(ws, 'bell-ring', `Lembrete enviado para ${appt.customerName}`, sendRes.sent ? 'Entregue direto no WhatsApp!' : 'Registrado no painel (conecte o WhatsApp para envio real).');
    await dispatchN8nEvent(ws, 'appointment.reminded', appt);
    saveDB(db);
    res.json({ success: true, sendRes, workspace: ws });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.delete('/api/appointments/:id', authMiddleware, (req, res) => {
  const db = loadDB();
  const ws = getOrCreateWorkspace(db, req.user);
  ws.appointments = (ws.appointments || []).filter(a => a.id !== req.params.id);
  saveDB(db);
  res.json({ success: true, workspace: ws });
});

/* =========================================================================
   7. RECUPERADOR DE PIX / CARRINHO ABANDONADO + WEBHOOK PÚBLICO
   ========================================================================= */
app.post('/api/recoveries', authMiddleware, async (req, res) => {
  const db = loadDB();
  const ws = getOrCreateWorkspace(db, req.user);
  const { customerName, customerPhone, product, value, checkoutUrl, sendNow } = req.body || {};

  if (!customerName || !customerPhone) {
    return res.status(400).json({ error: 'Informe o nome e o WhatsApp do cliente.' });
  }

  const delayMin = Number(ws.automations?.salesRecovery?.delayMinutes || 10);
  const rec = {
    id: `rec_${Date.now()}`,
    customerName: String(customerName).trim(),
    customerPhone: String(customerPhone).trim(),
    product: String(product || 'Pedido / Serviço').trim(),
    value: String(value || '').trim(),
    checkoutUrl: String(checkoutUrl || '').trim(),
    platform: 'Manual / Painel',
    status: sendNow ? 'enviado' : 'agendado',
    scheduledFor: new Date(Date.now() + (sendNow ? 0 : delayMin * 60000)).toISOString(),
    sentAt: sendNow ? new Date().toISOString() : null,
    createdAt: new Date().toISOString()
  };

  let sendRes = null;
  if (sendNow) {
    const msg = (ws.automations?.salesRecovery?.messageTemplate || 'Oi {{nome}}, seu pedido de {{produto}} está te esperando! {{link}}')
      .replace(/\{\{nome\}\}/gi, rec.customerName)
      .replace(/\{\{produto\}\}/gi, rec.product)
      .replace(/\{\{link\}\}/gi, rec.checkoutUrl);
    sendRes = await sendWhatsAppMessage(req.user.id, rec.customerPhone, msg.trim()).catch(e => ({ sent: false, reason: e.message }));
    ws.stats.recoveriesSent = Number(ws.stats.recoveriesSent || 0) + 1;
    addActivityLog(ws, 'banknote', `Recuperação de Pix enviada: ${rec.customerName}`, `${rec.product} ${rec.value ? `(${rec.value})` : ''}`);
    await dispatchN8nEvent(ws, 'sale.recovery_sent', rec);
  } else {
    addActivityLog(ws, 'clock', `Recuperação agendada (${delayMin} min): ${rec.customerName}`, `Produto: ${rec.product}`);
  }

  ws.recoveries.unshift(rec);
  saveDB(db);
  res.json({ success: true, recovery: rec, sendRes, workspace: ws });
});

app.post('/api/recoveries/:id/mark-recovered', authMiddleware, (req, res) => {
  const db = loadDB();
  const ws = getOrCreateWorkspace(db, req.user);
  const rec = (ws.recoveries || []).find(r => r.id === req.params.id);
  if (!rec) return res.status(404).json({ error: 'Registro não encontrado.' });
  rec.status = 'recuperado';
  addActivityLog(ws, 'badge-check', `Venda Recuperada! 🎉`, `${rec.customerName} concluiu ${rec.product}`);
  saveDB(db);
  res.json({ success: true, workspace: ws });
});

// Public webhook for Hotmart, Kiwify, Kirvano, Shopify, Eduzz
app.post('/api/webhook/recovery/:secret', async (req, res) => {
  try {
    const db = loadDB();
    const ws = Object.values(db.workspaces || {}).find(w => w.automations?.salesRecovery?.webhookSecret === req.params.secret);
    if (!ws) return res.status(404).json({ error: 'Webhook não encontrado.' });

    const body = req.body || {};
    const customerName = body.customer?.name || body.Customer?.full_name || body.name || body.nome || 'Cliente';
    const customerPhone = body.customer?.phone || body.Customer?.mobile || body.phone || body.whatsapp || body.telefone || '';
    const product = body.product?.name || body.Product?.product_name || body.product || body.produto || 'seu pedido';
    const value = body.value || body.price || body.valor || '';
    const checkoutUrl = body.checkout_url || body.pix_url || body.link || '';

    if (!customerPhone) {
      return res.status(400).json({ error: 'Payload sem número de telefone/WhatsApp.' });
    }

    const delayMin = Number(ws.automations?.salesRecovery?.delayMinutes || 10);
    const rec = {
      id: `rec_${Date.now()}`,
      customerName: String(customerName).trim(),
      customerPhone: String(customerPhone).trim(),
      product: String(product).trim(),
      value: String(value).trim(),
      checkoutUrl: String(checkoutUrl).trim(),
      platform: body.platform || 'Webhook Checkout',
      status: 'agendado',
      scheduledFor: new Date(Date.now() + delayMin * 60000).toISOString(),
      createdAt: new Date().toISOString()
    };

    ws.recoveries.unshift(rec);
    addActivityLog(ws, 'shopping-cart', `Carrinho/Pix recebido via Webhook: ${rec.customerName}`, `Envio automático em ${delayMin} min para ${rec.product}`);
    await dispatchN8nEvent(ws, 'sale.recovery_queued', rec);
    saveDB(db);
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
      const filename = `prod_${Date.now()}_${Math.random().toString(36).slice(2, 6)}${ext}`;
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
      existing.checkoutUrl = String(b.checkoutUrl || '').trim();
      existing.active = activeVal;
      if (uploadedImageUrl) existing.imageUrl = uploadedImageUrl;
      existing.updatedAt = new Date().toISOString();

      addActivityLog(ws, 'package', `Produto atualizado: ${existing.name}`, `A IA já aprendeu o novo preço/descrição (${existing.price ? 'R$ ' + existing.price : 'Sob consulta'}).`);
      await dispatchN8nEvent(ws, 'product.updated', existing);
      saveDB(db);
      return res.json({ success: true, product: existing, workspace: ws });
    }

    const product = {
      id: `prod_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`,
      name,
      category: String(b.category || 'Produto').trim(),
      price: String(b.price || '').trim(),
      pixPrice: String(b.pixPrice || '').trim(),
      availability,
      description: String(b.description || '').trim(),
      checkoutUrl: String(b.checkoutUrl || '').trim(),
      imageUrl: uploadedImageUrl || String(b.imageUrl || '').trim(),
      active: activeVal,
      interestCount: 0,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };

    ws.products.unshift(product);
    addActivityLog(ws, 'package-plus', `Novo produto cadastrado: ${product.name}`, `${product.price ? 'R$ ' + product.price : 'Sob consulta'} — já ativo no cérebro da IA!`);
    await dispatchN8nEvent(ws, 'product.created', product);
    saveDB(db);
    res.json({ success: true, product, workspace: ws });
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
  res.json({ success: true, product: prod, workspace: ws });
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
  res.json({ success: true, workspace: ws });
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
  res.json({ success: true, workspace: ws });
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

    // Reload fresh DB so we preserve the outgoing product message just recorded in conversations!
    const freshDb = loadDB();
    const freshWs = getOrCreateWorkspace(freshDb, req.user);
    addActivityLog(
      freshWs,
      'send',
      `Produto enviado no WhatsApp: ${prod.name}`,
      sendRes.sent ? `Enviado para ${sendRes.phone || target}` : `Simulado para ${target} (conecte o WhatsApp para envio real).`
    );
    await dispatchN8nEvent(freshWs, 'product.sent_whatsapp', { target, product: prod, sendRes });
    saveDB(freshDb);
    res.json({ success: true, sendRes, workspace: freshWs });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

/* =========================================================================
   7.6. CADASTRO DE CLIENTES (CL) — MÚLTIPLOS NOMES, TELEFONES, PRODUTOS/R$/DATA E CUPOM IMG
   ========================================================================= */
function parseMoneyNumber(val = '') {
  const cleaned = String(val || '')
    .replace(/[^\d,.-]/g, '')
    .replace(/\.(?=\d{3}(?:[,.]|$))/g, '')
    .replace(',', '.');
  const num = parseFloat(cleaned);
  return Number.isFinite(num) ? num : 0;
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

      const phoneTailSet = new Set(row.phones.map(phoneTail8).filter(t => t.length >= 8));
      const existing = ws.clients.find(cl => {
        const matchPhone = phoneTailSet.size > 0 && (cl.phones || []).some(p => phoneTailSet.has(phoneTail8(p)));
        const matchName = phoneTailSet.size === 0 && (cl.names || []).some(n =>
          row.names.some(rn => normalizeSimple(rn) === normalizeSimple(n))
        );
        return matchPhone || matchName;
      });

      if (existing) {
        for (const n of row.names) {
          if (!existing.names.some(en => normalizeSimple(en) === normalizeSimple(n))) existing.names.push(n);
        }
        for (const ph of row.phones) {
          if (!existing.phones.some(ep => phoneTail8(ep) === phoneTail8(ph))) existing.phones.push(ph);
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
        existing.updatedAt = nowIso;
        for (const ph of row.phones) upsertContactInWorkspace(ws, { phone: ph, name: existing.names[0] });
        updated++;
        savedClients.push(existing);
      } else {
        const client = {
          id: `cl_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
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
          createdAt: nowIso,
          updatedAt: nowIso
        };
        ws.clients.unshift(client);
        for (const ph of row.phones) upsertContactInWorkspace(ws, { phone: ph, name: row.names[0] });
        created++;
        savedClients.push(client);
      }
    }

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
      workspace: req.authType === 'jwt' ? ws : undefined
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

    names = names.map(n => String(n || '').trim()).filter(Boolean);
    phones = phones.map(p => String(p || '').trim()).filter(Boolean);
    items = items
      .map(it => ({
        product: String(it?.product || '').trim(),
        price: String(it?.price || '').trim(),
        date: String(it?.date || '').trim()
      }))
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
        const filename = `cupom_${Date.now()}_${Math.random().toString(36).slice(2, 6)}${ext}`;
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

    const totalSpent = items.reduce((sum, it) => sum + parseMoneyNumber(it.price), 0);
    const existingId = String(b.id || '').trim();
    const existing = existingId ? ws.clients.find(c => c.id === existingId) : null;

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
      const baseCoupons = Array.isArray(keptCoupons) ? keptCoupons.filter(Boolean) : (existing.coupons || []);
      existing.coupons = [...baseCoupons, ...newCouponUrls];
      existing.updatedAt = new Date().toISOString();

      // Sync phone contacts into waContacts so they appear in WhatsApp Web & Send Product picker
      for (const ph of phones) {
        upsertContactInWorkspace(ws, { phone: ph, name: names[0] });
      }

      addActivityLog(ws, 'user-check', `Ficha CL atualizada: ${names[0]}`, `${items.length} item(ns) • Total R$ ${totalSpent.toFixed(2).replace('.', ',')}`);
      await dispatchN8nEvent(ws, 'client.updated', existing);
      saveDB(db);
      return res.json({ success: true, client: existing, workspace: ws });
    }

    const client = {
      id: `cl_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`,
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
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };

    ws.clients.unshift(client);
    for (const ph of phones) {
      upsertContactInWorkspace(ws, { phone: ph, name: names[0] });
    }

    addActivityLog(ws, 'user-plus', `Novo Cliente (CL): ${names[0]}`, `${phones[0] || 'Sem tel'} • ${items.length} produto(s) • Total R$ ${totalSpent.toFixed(2).replace('.', ',')}`);
    await dispatchN8nEvent(ws, 'client.created', client);
    saveDB(db);
    res.json({ success: true, client, workspace: ws });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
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
  saveDB(db);
  res.json({ success: true, workspace: ws });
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
    const freshDb = loadDB();
    const freshWs = getOrCreateWorkspace(freshDb, req.user);
    addActivityLog(freshWs, 'send', `Resumo da ficha CL enviado: ${cl.names[0]}`, sendRes.sent ? `Entregue no WhatsApp (${phone})` : 'Conecte o WhatsApp para envio real.');
    saveDB(freshDb);
    res.json({ success: true, sendRes, workspace: freshWs });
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

    const amount = Number(parseMoneyNumber(req.body?.amount || 0).toFixed(2));
    if (!Number.isFinite(amount) || amount <= 0) {
      return res.status(400).json({ error: 'Informe um valor maior que R$ 0,00 para lançar no convênio.' });
    }
    const description = String(req.body?.description || 'Lançamento manual — Convênio (Marcar)').trim();
    const dateStr = String(req.body?.date || getTodayBrStr()).trim();
    const nowIso = new Date().toISOString();

    if (!Array.isArray(cl.debtHistory)) cl.debtHistory = [];
    cl.debtHistory.unshift({
      id: `deb_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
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
    await dispatchN8nEvent(ws, 'client.debt_added', { clientId: cl.id, name: cl.names?.[0], amount, balance, description });
    saveDB(db);
    res.json({ success: true, client: cl, debtBalance: balance, workspace: ws });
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
      ? parseMoneyNumber(req.body.amount)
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

    if (!Array.isArray(cl.debtHistory)) cl.debtHistory = [];
    cl.debtHistory.unshift({
      id: `pag_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      orderId: '',
      type: 'pagamento',
      amount: paidAmount,
      description: `Baixa / Pagamento via ${method}${note ? ` (${note})` : ''}`,
      itemsSummary: '',
      date: todayBr,
      createdAt: nowIso
    });
    const newBalance = recalculateClientDebt(cl);
    cl.updatedAt = nowIso;

    let sendRes = null;
    const phone = (cl.phones || [])[0] || '';
    if (notifyWhatsApp && phone) {
      const receiptMsg = [
        `Oi *${cl.names?.[0] || 'Cliente'}*! ✅`,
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
    if (freshCl) {
      freshCl.debtHistory = cl.debtHistory;
      freshCl.debtBalance = newBalance;
      freshCl.updatedAt = nowIso;
    }
    addActivityLog(
      freshWs,
      'badge-check',
      `💰 Baixa de Convênio: ${cl.names?.[0] || 'Cliente'}`,
      `Pago R$ ${paidAmount.toFixed(2).replace('.', ',')} (${method}) • Saldo restante: R$ ${newBalance.toFixed(2).replace('.', ',')}`
    );
    await dispatchN8nEvent(freshWs, 'client.debt_paid', { clientId: cl.id, name: cl.names?.[0], paidAmount, method, remainingBalance: newBalance });
    saveDB(freshDb);
    res.json({ success: true, client: freshCl || cl, paidAmount, debtBalance: newBalance, sendRes, workspace: freshWs });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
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
      const filename = `forn_${Date.now()}_${Math.random().toString(36).slice(2, 6)}${ext}`;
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
      existing.updatedAt = new Date().toISOString();

      if (phone) upsertContactInWorkspace(ws, { phone, name: `${name}${existing.contactName ? ` (${existing.contactName})` : ''}` });
      addActivityLog(ws, 'truck', `Fornecedor atualizado: ${existing.name}`, existing.productsSupplied || existing.category);
      await dispatchN8nEvent(ws, 'supplier.updated', existing);
      saveDB(db);
      return res.json({ success: true, supplier: existing, workspace: ws });
    }

    const supplier = {
      id: `forn_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`,
      name,
      contactName: String(b.contactName || '').trim(),
      phone,
      cnpj: String(b.cnpj || '').trim(),
      category: String(b.category || 'Fornecedor').trim() || 'Fornecedor',
      productsSupplied: String(b.productsSupplied || '').trim(),
      paymentTerms: String(b.paymentTerms || '').trim(),
      notes: String(b.notes || '').trim(),
      documentImageUrl: uploadedDocUrl || String(b.documentImageUrl || '').trim(),
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };

    ws.suppliers.unshift(supplier);
    if (phone) upsertContactInWorkspace(ws, { phone, name: `${name}${supplier.contactName ? ` (${supplier.contactName})` : ''}` });
    addActivityLog(ws, 'truck', `Novo Fornecedor cadastrado: ${supplier.name}`, `${supplier.category}${supplier.phone ? ` • ${supplier.phone}` : ''}`);
    await dispatchN8nEvent(ws, 'supplier.created', supplier);
    saveDB(db);
    res.json({ success: true, supplier, workspace: ws });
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
  res.json({ success: true, workspace: ws });
});

/* =========================================================================
   7.8. CADASTRO AUTOMÁTICO POR IA (TEXTO, FOTO OU ÁUDIO -> PRODUTOS, CLIENTES, FORNECEDORES)
   ========================================================================= */
function saveUploadedImageForRole(file, role = 'product') {
  if (!file || !file.buffer || file.buffer.length === 0) return '';
  const extMatch = (file.originalname || '').match(/\.(png|jpe?g|webp|gif)$/i);
  const ext = extMatch ? extMatch[0].toLowerCase() : '.jpg';
  const rand = Math.random().toString(36).slice(2, 6);

  if (role === 'coupon') {
    if (!fs.existsSync(COUPON_UPLOADS_DIR)) fs.mkdirSync(COUPON_UPLOADS_DIR, { recursive: true });
    const filename = `cupom_ai_${Date.now()}_${rand}${ext}`;
    fs.writeFileSync(path.join(COUPON_UPLOADS_DIR, filename), file.buffer);
    return `/uploads/coupons/${filename}`;
  }
  if (role === 'supplier_doc') {
    if (!fs.existsSync(SUPPLIER_UPLOADS_DIR)) fs.mkdirSync(SUPPLIER_UPLOADS_DIR, { recursive: true });
    const filename = `forn_ai_${Date.now()}_${rand}${ext}`;
    fs.writeFileSync(path.join(SUPPLIER_UPLOADS_DIR, filename), file.buffer);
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
    const usePhoto = attachPhoto && savedMediaUrl && (photoRole === 'product' || savedMediaUrl.startsWith('/uploads/products/'));

    if (existing) {
      if (raw.category) existing.category = String(raw.category).trim();
      if (raw.price) existing.price = String(raw.price).replace(/^R\$\s*/i, '').trim();
      if (raw.pixPrice) existing.pixPrice = String(raw.pixPrice).replace(/^R\$\s*/i, '').trim();
      if (['disponivel', 'ultimas_unidades', 'esgotado'].includes(raw.availability)) existing.availability = raw.availability;
      if (raw.description) existing.description = String(raw.description).trim();
      if (raw.checkoutUrl) existing.checkoutUrl = String(raw.checkoutUrl).trim();
      if (usePhoto && !existing.imageUrl) existing.imageUrl = savedMediaUrl;
      existing.updatedAt = nowIso;
      committed.products.push({ ...existing, _action: 'atualizado' });
    } else {
      const created = {
        id: `prod_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        name,
        category: String(raw.category || 'Produto').trim() || 'Produto',
        price: String(raw.price || '').replace(/^R\$\s*/i, '').trim(),
        pixPrice: String(raw.pixPrice || '').replace(/^R\$\s*/i, '').trim(),
        availability: ['disponivel', 'ultimas_unidades', 'esgotado'].includes(raw.availability) ? raw.availability : 'disponivel',
        description: String(raw.description || '').trim(),
        checkoutUrl: String(raw.checkoutUrl || '').trim(),
        imageUrl: String(raw.imageUrl || (usePhoto ? savedMediaUrl : '')).trim(),
        active: true,
        interestCount: 0,
        createdAt: nowIso,
        updatedAt: nowIso
      };
      ws.products.unshift(created);
      committed.products.push({ ...created, _action: 'criado' });
    }
  }

  // 2. Commit Clients (CL) — smart merge by phone (last 8 digits) or exact name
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
    const useCoupon = attachPhoto && savedMediaUrl && (photoRole === 'coupon' || savedMediaUrl.startsWith('/uploads/coupons/'));

    const phoneTailSet = new Set(
      phones.map(ph => ph.replace(/\D/g, '').slice(-8)).filter(t => t.length >= 8)
    );

    const existing = ws.clients.find(cl => {
      const matchPhone = (cl.phones || []).some(ph => phoneTailSet.has(String(ph || '').replace(/\D/g, '').slice(-8)));
      const matchName = (cl.names || []).some(n => finalNames.some(fn => fn.toLowerCase() === String(n || '').trim().toLowerCase()));
      return matchPhone || matchName;
    });

    if (existing) {
      for (const n of finalNames) {
        if (!existing.names.some(en => en.toLowerCase() === n.toLowerCase())) existing.names.push(n);
      }
      for (const ph of phones) {
        const tail = ph.replace(/\D/g, '').slice(-8);
        if (!existing.phones.some(ep => ep.replace(/\D/g, '').slice(-8) === tail)) existing.phones.push(ph);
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
        (existing.items || []).reduce((sum, it) => sum + parseMoneyNumber(it.price), 0).toFixed(2)
      );
      if (useCoupon && !(existing.coupons || []).includes(savedMediaUrl)) {
        existing.coupons = [...(existing.coupons || []), savedMediaUrl];
      }
      existing.updatedAt = nowIso;
      for (const ph of phones) upsertContactInWorkspace(ws, { phone: ph, name: existing.names[0] });
      committed.clients.push({ ...existing, _action: 'atualizado' });
    } else {
      const totalSpent = Number(items.reduce((sum, it) => sum + parseMoneyNumber(it.price), 0).toFixed(2));
      const created = {
        id: `cl_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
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
        coupons: useCoupon ? [savedMediaUrl] : [],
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
    const useDoc = attachPhoto && savedMediaUrl && (photoRole === 'supplier_doc' || savedMediaUrl.startsWith('/uploads/suppliers/'));

    if (existing) {
      if (raw.contactName) existing.contactName = String(raw.contactName).trim();
      if (raw.phone) existing.phone = String(raw.phone).trim();
      if (raw.cnpj) existing.cnpj = String(raw.cnpj).trim();
      if (raw.category) existing.category = String(raw.category).trim();
      if (raw.productsSupplied) existing.productsSupplied = String(raw.productsSupplied).trim();
      if (raw.paymentTerms) existing.paymentTerms = String(raw.paymentTerms).trim();
      if (raw.notes) existing.notes = String(raw.notes).trim();
      if (useDoc && !existing.documentImageUrl) existing.documentImageUrl = savedMediaUrl;
      existing.updatedAt = nowIso;
      if (existing.phone) upsertContactInWorkspace(ws, { phone: existing.phone, name: `${existing.name}${existing.contactName ? ` (${existing.contactName})` : ''}` });
      committed.suppliers.push({ ...existing, _action: 'atualizado' });
    } else {
      const phone = String(raw.phone || '').trim();
      const created = {
        id: `forn_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        name,
        contactName: String(raw.contactName || '').trim(),
        phone,
        cnpj: String(raw.cnpj || '').trim(),
        category: String(raw.category || 'Fornecedor').trim() || 'Fornecedor',
        productsSupplied: String(raw.productsSupplied || '').trim(),
        paymentTerms: String(raw.paymentTerms || '').trim(),
        notes: String(raw.notes || '').trim(),
        documentImageUrl: String(raw.documentImageUrl || (useDoc ? savedMediaUrl : '')).trim(),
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
        apiKey: ws.apiKeys?.groqKey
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
      savedMediaUrl = saveUploadedImageForRole(imageFile, effectiveRole);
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
      await dispatchN8nEvent(ws, 'ai_register.committed', {
        source: sourceTag,
        summary: extraction.summary,
        counts: {
          products: committed.products.length,
          clients: committed.clients.length,
          suppliers: committed.suppliers.length
        }
      });
      saveDB(db);
    }

    res.json({
      success: true,
      autoSaved: Boolean(autoSave && totalDetected > 0),
      totalDetected,
      transcript: audioTranscript,
      savedMediaUrl,
      extraction,
      committed,
      workspace: ws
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

    const committed = commitExtractedEntities(ws, {
      products,
      clients,
      suppliers,
      savedMediaUrl,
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
    await dispatchN8nEvent(ws, 'ai_register.committed', {
      source: 'review_confirmed',
      summary,
      counts: {
        products: committed.products.length,
        clients: committed.clients.length,
        suppliers: committed.suppliers.length
      }
    });
    saveDB(db);

    res.json({ success: true, totalSaved, committed, workspace: ws });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/* =========================================================================
   7.9. GESTÃO DE PEDIDOS (SEPARADO DE LEADS — AUTOMÁTICO PELA IA + MANUAL)
   ========================================================================= */
const VALID_ORDER_STATUSES = ['novo', 'preparando', 'saiu_entrega', 'concluido', 'cancelado'];

function buildOrderStatusWhatsAppMessage(ws, ord) {
  const numStr = `#${String(ord.orderNumber || 1).padStart(3, '0')}`;
  const bizName = ws.business?.name || 'nosso atendimento';
  const itemsText = (ord.items || []).map(it => `• ${it.qty || 1}x *${it.product}* — R$ ${it.unitPrice || '0,00'}`).join('\n');
  const totalStr = Number(ord.total || 0).toFixed(2).replace('.', ',');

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
    lines.push('📒 *Convênio (Marcar):* registrado no débito da sua conta.');
  }
  if (ord.deliveryAddress) lines.push(`📍 *Entrega:* ${ord.deliveryAddress}`);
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
    const customerName = String(b.customerName || '').trim();
    const customerPhone = String(b.customerPhone || '').trim();
    const rawItems = Array.isArray(b.items) ? b.items : [];
    const items = rawItems
      .map(it => {
        const product = String(it?.product || '').trim();
        const qty = Math.max(1, parseInt(it?.qty || 1, 10) || 1);
        const unitVal = parseMoneyNumber(it?.unitPrice || it?.price || '0');
        return {
          productId: String(it?.productId || '').trim(),
          product,
          qty,
          unitPrice: unitVal.toFixed(2).replace('.', ','),
          subtotal: Number((unitVal * qty).toFixed(2))
        };
      })
      .filter(it => it.product);

    if (!customerName) {
      return res.status(400).json({ error: 'Informe o nome do cliente no pedido.' });
    }
    if (items.length === 0) {
      return res.status(400).json({ error: 'Adicione pelo menos 1 produto/item ao pedido.' });
    }

    const total = Number(items.reduce((s, it) => s + Number(it.subtotal || 0), 0).toFixed(2));
    const status = VALID_ORDER_STATUSES.includes(b.status) ? b.status : 'novo';
    const existingId = String(b.id || '').trim();
    const existing = existingId ? ws.orders.find(o => o.id === existingId) : null;

    const normalizedPayment = canonicalizePaymentMethod(b.paymentMethod || 'A combinar');

    if (existing) {
      existing.customerName = customerName;
      existing.customerPhone = customerPhone;
      existing.items = items;
      existing.total = total;
      existing.paymentMethod = normalizedPayment;
      existing.deliveryAddress = String(b.deliveryAddress || '').trim();
      existing.notes = String(b.notes || '').trim();
      existing.status = status;
      existing.updatedAt = new Date().toISOString();
      if (customerPhone) upsertContactInWorkspace(ws, { phone: customerPhone, name: customerName });
      const debtSync = syncOrderConvenioDebt(ws, existing);
      const debtNote = debtSync.charged ? ` • 📒 Débito Convênio: R$ ${Number(debtSync.balance || 0).toFixed(2).replace('.', ',')}` : '';
      addActivityLog(ws, debtSync.charged ? 'book-open' : 'shopping-bag', `Pedido #${String(existing.orderNumber).padStart(3, '0')} atualizado`, `${customerName} • R$ ${total.toFixed(2).replace('.', ',')}${debtNote}`);
      await dispatchN8nEvent(ws, 'order.updated', existing);
      saveDB(db);
      return res.json({ success: true, order: existing, workspace: ws });
    }

    const maxNum = ws.orders.reduce((m, o) => Math.max(m, Number(o.orderNumber || 0)), 0);
    const order = {
      id: `ord_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`,
      orderNumber: maxNum + 1,
      customerName,
      customerPhone,
      items,
      total,
      paymentMethod: normalizedPayment,
      deliveryAddress: String(b.deliveryAddress || '').trim(),
      notes: String(b.notes || '').trim(),
      status,
      source: 'manual',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };

    ws.orders.unshift(order);
    ws.stats.ordersCreated = Number(ws.stats.ordersCreated || 0) + 1;
    if (customerPhone) upsertContactInWorkspace(ws, { phone: customerPhone, name: customerName });
    const debtSync = syncOrderConvenioDebt(ws, order);

    // Se veio de um Lead (botão "Virar Pedido!"), promove a conversa para 'pedido' automaticamente
    const fromConvId = String(b.fromConversationId || '').trim();
    if (fromConvId) {
      const leadConv = (ws.conversations || []).find(c => c.id === fromConvId);
      if (leadConv) {
        leadConv.leadStatus = 'pedido';
        leadConv.leadSummary = `Pedido #${String(order.orderNumber).padStart(3, '0')} • R$ ${total.toFixed(2).replace('.', ',')}`;
      }
    }

    const debtNote = debtSync.charged ? ` • 📒 Marcado no débito de ${debtSync.client?.names?.[0] || customerName}` : '';
    addActivityLog(ws, debtSync.charged ? 'book-open' : 'shopping-bag', `Novo Pedido #${String(order.orderNumber).padStart(3, '0')} (Manual)`, `${customerName} • R$ ${total.toFixed(2).replace('.', ',')}${debtNote}`);
    await dispatchN8nEvent(ws, 'order.created', order);
    saveDB(db);
    res.json({ success: true, order, workspace: ws });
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

    let sendRes = null;
    if (req.body?.notifyWhatsApp && ord.customerPhone) {
      const msg = buildOrderStatusWhatsAppMessage(ws, ord);
      sendRes = await sendWhatsAppMessage(req.user.id, ord.customerPhone, msg).catch(e => ({ sent: false, reason: e.message }));
    }

    const freshDb = loadDB();
    const freshWs = getOrCreateWorkspace(freshDb, req.user);
    const freshOrd = (freshWs.orders || []).find(o => o.id === req.params.id);
    if (freshOrd) {
      freshOrd.status = nextStatus;
      freshOrd.updatedAt = ord.updatedAt;
      syncOrderConvenioDebt(freshWs, freshOrd);
    }
    addActivityLog(freshWs, 'shopping-bag', `Pedido #${String(ord.orderNumber).padStart(3, '0')} → ${nextStatus.replace('_', ' ')}`, `${ord.customerName} • R$ ${Number(ord.total || 0).toFixed(2).replace('.', ',')}`);
    await dispatchN8nEvent(freshWs, 'order.status_updated', freshOrd || ord);
    saveDB(freshDb);
    res.json({ success: true, order: freshOrd || ord, sendRes, workspace: freshWs });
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
    const freshDb = loadDB();
    const freshWs = getOrCreateWorkspace(freshDb, req.user);
    addActivityLog(freshWs, 'send', `Aviso do Pedido #${String(ord.orderNumber).padStart(3, '0')} enviado`, sendRes.sent ? `Entregue no WhatsApp (${ord.customerPhone})` : 'Conecte o WhatsApp para envio real.');
    saveDB(freshDb);
    res.json({ success: true, sendRes, workspace: freshWs });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.delete('/api/orders/:id', authMiddleware, (req, res) => {
  const db = loadDB();
  const ws = getOrCreateWorkspace(db, req.user);
  removeOrderConvenioDebt(ws, req.params.id);
  ws.orders = (ws.orders || []).filter(o => o.id !== req.params.id);
  saveDB(db);
  res.json({ success: true, workspace: ws });
});

/* =========================================================================
   8. INTEGRAÇÃO MOTOR n8n NA VPS
   ========================================================================= */
app.get('/api/n8n/status', authMiddleware, async (req, res) => {
  const n8n = await checkN8nHealth();
  res.json(n8n);
});

app.post('/api/workspace/n8n', authMiddleware, (req, res) => {
  const db = loadDB();
  const ws = getOrCreateWorkspace(db, req.user);
  const { enabled, webhookUrl } = req.body || {};
  ws.n8n.enabled = enabled !== undefined ? Boolean(enabled) : ws.n8n.enabled;
  if (webhookUrl !== undefined) {
    ws.n8n.webhookUrl = String(webhookUrl).trim();
  }
  saveDB(db);
  res.json({ success: true, workspace: ws });
});

app.post('/api/n8n/test', authMiddleware, async (req, res) => {
  const db = loadDB();
  const ws = getOrCreateWorkspace(db, req.user);
  const health = await checkN8nHealth();
  const dispatch = await dispatchN8nEvent(ws, 'system.ping', {
    message: 'Teste de conexão enviado pela Eternity Arcana IA!'
  });
  addActivityLog(ws, 'workflow', 'Teste de conexão com n8n', health.online ? 'Motor n8n respondeu online na VPS!' : 'n8n em modo standby.');
  saveDB(db);
  res.json({ success: true, health, dispatch, workspace: ws });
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
  if (err instanceof URIError || err?.status === 400) {
    return res.status(400).send('Bad Request');
  }
  console.error('[Express Error]:', err?.message || err);
  if (req.path.startsWith('/api/')) {
    return res.status(err?.status || 500).json({ error: err?.message || 'Erro interno no servidor.' });
  }
  return res.status(500).send('Internal Server Error');
});

// Start server after DB (Supabase or local JSON) is initialized
initDB()
  .then(() => {
    app.listen(PORT, '0.0.0.0', () => {
      const supa = getSupabaseStatus();
      console.log(`🌿 Eternity Arcana IA rodando em http://0.0.0.0:${PORT} (DB: ${supa.connected ? 'Supabase PostgreSQL' : 'Local JSON'})`);
      restoreSavedSessionsOnBoot();
      startAutomationScheduler();
    });
  })
  .catch((err) => {
    console.error('[Boot DB Error]:', err.message);
    app.listen(PORT, '0.0.0.0', () => {
      console.log(`🌿 Eternity Arcana IA rodando em http://0.0.0.0:${PORT}`);
      restoreSavedSessionsOnBoot();
      startAutomationScheduler();
    });
  });
