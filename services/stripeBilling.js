const Stripe = require('stripe');

const PLAN_PRICE_CENTS = 3990; // R$ 39,90/mês
const PLAN_PRICE_BRL = 39.90;
const PLAN_NAME = 'Eternity Arcana IA — Plano Completo';
const PLAN_DESCRIPTION =
  'Automação de WhatsApp 24h com IA, Cadastro Automático por Texto/Foto/Áudio, Catálogo de Produtos, Clientes (CL), Fornecedores, Agenda, Recuperação de Pix e motor n8n.';

let stripeInstance = null;
let lastKeyUsed = '';

function getStripeConfig() {
  const secretKey = String(process.env.STRIPE_SECRET_KEY || '').trim();
  const publishableKey = String(process.env.STRIPE_PUBLISHABLE_KEY || '').trim();
  const webhookSecret = String(process.env.STRIPE_WEBHOOK_SECRET || '').trim();
  const priceId = String(process.env.STRIPE_PRICE_ID || '').trim();
  const configuredBaseUrl = String(
    process.env.APP_URL ||
    process.env.APP_BASE_URL ||
    'https://app.eternityarcana.com'
  ).replace(/\/+$/, '');

  return {
    configured: Boolean(secretKey && (secretKey.startsWith('sk_') || secretKey.startsWith('rk_'))),
    secretKey,
    publishableKey,
    webhookSecret,
    priceId,
    baseUrl: configuredBaseUrl,
    mode: secretKey.startsWith('sk_live_') || secretKey.startsWith('rk_live_') ? 'live' : (secretKey ? 'test' : 'unconfigured'),
    plan: {
      id: 'pro_monthly_3990',
      name: PLAN_NAME,
      description: PLAN_DESCRIPTION,
      priceCents: PLAN_PRICE_CENTS,
      priceBrl: PLAN_PRICE_BRL,
      priceFormatted: 'R$ 39,90',
      currency: 'BRL',
      interval: 'month'
    }
  };
}

function getStripeClient() {
  const cfg = getStripeConfig();
  if (!cfg.configured) return null;
  if (!stripeInstance || lastKeyUsed !== cfg.secretKey) {
    stripeInstance = new Stripe(cfg.secretKey);
    lastKeyUsed = cfg.secretKey;
  }
  return stripeInstance;
}

const DEFAULT_ALLOWED_ORIGIN = 'https://app.eternityarcana.com';

function parseHttpOrigin(rawUrl = '') {
  const str = String(rawUrl || '').trim();
  if (!str) return null;
  try {
    const parsed = new URL(str);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (parsed.username || parsed.password) return null;
    return parsed;
  } catch (_) {
    return null;
  }
}

function getAllowedOrigins() {
  const allowed = new Set([DEFAULT_ALLOWED_ORIGIN]);
  const candidates = [
    process.env.APP_URL,
    process.env.APP_BASE_URL,
    ...String(process.env.ALLOWED_ORIGINS || '').split(',')
  ];
  for (const item of candidates) {
    const parsed = parseHttpOrigin(item);
    if (parsed) allowed.add(parsed.origin);
  }
  return allowed;
}

function isDevLoopbackOrigin(parsedUrl) {
  if (!parsedUrl || parsedUrl.protocol !== 'http:') return false;
  const isProd = String(process.env.NODE_ENV || '').trim().toLowerCase() === 'production';
  if (isProd) return false;
  return parsedUrl.hostname === 'localhost' || parsedUrl.hostname === '127.0.0.1';
}

function normalizeBaseUrl(reqOrigin = '') {
  const cfg = getStripeConfig();
  const parsedFallback = parseHttpOrigin(cfg.baseUrl);
  const safeFallback = parsedFallback ? parsedFallback.origin : DEFAULT_ALLOWED_ORIGIN;

  const parsedCandidate = parseHttpOrigin(reqOrigin);
  if (!parsedCandidate) return safeFallback;

  const allowedOrigins = getAllowedOrigins();
  if (allowedOrigins.has(parsedCandidate.origin) || isDevLoopbackOrigin(parsedCandidate)) {
    return parsedCandidate.origin;
  }
  return safeFallback;
}

function extractSubscriptionSnapshot(stripeSub, fallbackCustomerId = '') {
  if (!stripeSub) return null;
  const periodEndUnix = stripeSub.current_period_end || stripeSub.items?.data?.[0]?.current_period_end || null;
  return {
    plan: 'pro_monthly_3990',
    status: String(stripeSub.status || 'active'),
    priceBrl: PLAN_PRICE_BRL,
    currency: 'BRL',
    interval: 'month',
    stripeCustomerId: typeof stripeSub.customer === 'string' ? stripeSub.customer : (stripeSub.customer?.id || fallbackCustomerId || ''),
    stripeSubscriptionId: stripeSub.id || '',
    currentPeriodEnd: periodEndUnix ? new Date(periodEndUnix * 1000).toISOString() : null,
    cancelAtPeriodEnd: Boolean(stripeSub.cancel_at_period_end),
    updatedAt: new Date().toISOString()
  };
}

async function createCheckoutSession({ user = null, workspace = null, customerEmail = '', origin = '' }) {
  const cfg = getStripeConfig();
  const stripe = getStripeClient();
  if (!stripe) {
    const err = new Error('API da Stripe ainda não ativada neste servidor. Adicione STRIPE_SECRET_KEY no .env da VPS para liberar o checkout de R$ 39,90/mês.');
    err.code = 'STRIPE_NOT_CONFIGURED';
    throw err;
  }

  const baseUrl = normalizeBaseUrl(origin);
  const lineItem = cfg.priceId
    ? { price: cfg.priceId, quantity: 1 }
    : {
        price_data: {
          currency: 'brl',
          unit_amount: PLAN_PRICE_CENTS,
          recurring: { interval: 'month' },
          product_data: {
            name: PLAN_NAME,
            description: PLAN_DESCRIPTION
          }
        },
        quantity: 1
      };

  const metadata = {
    plan: 'pro_monthly_3990',
    userId: user?.id || '',
    workspaceId: workspace?.id || '',
    email: user?.email || customerEmail || ''
  };

  const params = {
    mode: 'subscription',
    locale: 'pt-BR',
    line_items: [lineItem],
    allow_promotion_codes: true,
    billing_address_collection: 'auto',
    success_url: `${baseUrl}/app?billing=success&session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${baseUrl}/#preco`,
    metadata,
    subscription_data: {
      metadata
    }
  };

  const existingCustomerId = workspace?.subscription?.stripeCustomerId || '';
  if (existingCustomerId) {
    params.customer = existingCustomerId;
  } else if (user?.email || customerEmail) {
    params.customer_email = String(user?.email || customerEmail).trim().toLowerCase();
  }

  const session = await stripe.checkout.sessions.create(params);
  return {
    checkoutUrl: session.url,
    sessionId: session.id,
    mode: cfg.mode
  };
}

async function verifyCheckoutSession(sessionId) {
  const stripe = getStripeClient();
  if (!stripe) {
    throw new Error('Stripe não configurada no servidor.');
  }
  const session = await stripe.checkout.sessions.retrieve(sessionId, {
    expand: ['subscription']
  });

  const subObj = typeof session.subscription === 'object' ? session.subscription : null;
  const isPaid = session.payment_status === 'paid' || session.payment_status === 'no_payment_required';

  const snapshot = subObj
    ? extractSubscriptionSnapshot(subObj, typeof session.customer === 'string' ? session.customer : session.customer?.id)
    : {
        plan: 'pro_monthly_3990',
        status: isPaid ? 'active' : String(session.payment_status || session.status || 'pending'),
        priceBrl: PLAN_PRICE_BRL,
        currency: 'BRL',
        interval: 'month',
        stripeCustomerId: typeof session.customer === 'string' ? session.customer : (session.customer?.id || ''),
        stripeSubscriptionId: typeof session.subscription === 'string' ? session.subscription : '',
        currentPeriodEnd: null,
        cancelAtPeriodEnd: false,
        updatedAt: new Date().toISOString()
      };

  return {
    paid: isPaid,
    email: session.customer_details?.email || session.customer_email || session.metadata?.email || '',
    userId: session.metadata?.userId || '',
    snapshot
  };
}

async function createBillingPortalSession({ stripeCustomerId, origin = '' }) {
  const stripe = getStripeClient();
  if (!stripe) {
    throw new Error('Stripe não configurada no servidor.');
  }
  if (!stripeCustomerId) {
    throw new Error('Nenhuma assinatura ativa na Stripe foi encontrada para esta conta ainda.');
  }
  const baseUrl = normalizeBaseUrl(origin);
  const portal = await stripe.billingPortal.sessions.create({
    customer: stripeCustomerId,
    return_url: `${baseUrl}/app`
  });
  return { portalUrl: portal.url };
}

function constructWebhookEvent(rawBodyBuffer, stripeSignatureHeader) {
  const cfg = getStripeConfig();
  if (!cfg.webhookSecret) {
    const err = new Error('STRIPE_WEBHOOK_SECRET não configurado; webhook recusado por segurança.');
    err.code = 'STRIPE_WEBHOOK_SECRET_MISSING';
    throw err;
  }
  const stripe = getStripeClient();
  if (!stripe) {
    throw new Error('Stripe não configurada.');
  }
  return stripe.webhooks.constructEvent(rawBodyBuffer, stripeSignatureHeader, cfg.webhookSecret);
}

module.exports = {
  PLAN_PRICE_CENTS,
  PLAN_PRICE_BRL,
  PLAN_NAME,
  getStripeConfig,
  getStripeClient,
  normalizeBaseUrl,
  getAllowedOrigins,
  extractSubscriptionSnapshot,
  createCheckoutSession,
  verifyCheckoutSession,
  createBillingPortalSession,
  constructWebhookEvent
};
