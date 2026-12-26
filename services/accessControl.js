const { getStripeConfig } = require('./stripeBilling');

const BETA_TRIAL_DAYS = Math.max(1, parseInt(process.env.BETA_TRIAL_DAYS || '7', 10) || 7);
const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const PLAN_PRICE_BRL = 39.90;

function getExemptEmailsSet() {
  const raw = String(process.env.SUBSCRIPTION_EXEMPT_EMAILS || '').trim();
  if (!raw) return new Set();
  return new Set(
    raw
      .split(',')
      .map(s => s.trim().toLowerCase())
      .filter(Boolean)
  );
}

function buildInitialBetaSubscription(startIso = new Date().toISOString()) {
  const startMs = Date.parse(startIso);
  const safeStartMs = Number.isFinite(startMs) ? startMs : Date.now();
  const safeStartIso = new Date(safeStartMs).toISOString();
  const endsIso = new Date(safeStartMs + BETA_TRIAL_DAYS * DAY_MS).toISOString();
  return {
    plan: 'beta_trial_7d',
    status: 'beta_trial',
    trialDays: BETA_TRIAL_DAYS,
    trialStartedAt: safeStartIso,
    trialEndsAt: endsIso,
    priceBrl: PLAN_PRICE_BRL,
    currency: 'BRL',
    interval: 'month',
    stripeCustomerId: '',
    stripeSubscriptionId: '',
    currentPeriodEnd: null,
    cancelAtPeriodEnd: false,
    updatedAt: safeStartIso
  };
}

/**
 * Garante que o workspace tenha trialStartedAt e trialEndsAt persistidos (inclusive para contas antigas).
 * Retorna true se houve alteração para persistência.
 */
function ensureBetaTrialFields(workspace, user = null) {
  if (!workspace) return false;
  let dirty = false;

  if (!workspace.subscription || typeof workspace.subscription !== 'object') {
    workspace.subscription = buildInitialBetaSubscription(workspace.createdAt || user?.createdAt);
    return true;
  }

  const sub = workspace.subscription;
  const hasPaidStripe =
    Boolean(sub.stripeSubscriptionId) ||
    sub.status === 'active' ||
    sub.status === 'past_due';

  if (!sub.trialStartedAt || !sub.trialEndsAt) {
    const baseIso = sub.trialStartedAt || workspace.createdAt || user?.createdAt || new Date().toISOString();
    const baseMs = Date.parse(baseIso);
    const safeStartMs = Number.isFinite(baseMs) ? baseMs : Date.now();
    if (!sub.trialStartedAt) {
      sub.trialStartedAt = new Date(safeStartMs).toISOString();
      dirty = true;
    }
    if (!sub.trialEndsAt) {
      sub.trialEndsAt = new Date(safeStartMs + BETA_TRIAL_DAYS * DAY_MS).toISOString();
      dirty = true;
    }
    if (!sub.trialDays) {
      sub.trialDays = BETA_TRIAL_DAYS;
      dirty = true;
    }
  }

  if (!hasPaidStripe && (!sub.status || sub.status === 'inactive' || sub.plan === 'free_trial')) {
    const endMs = Date.parse(sub.trialEndsAt);
    const expectedStatus = Number.isFinite(endMs) && endMs > Date.now() ? 'beta_trial' : 'expired';
    if (sub.status !== expectedStatus) {
      sub.status = expectedStatus;
      dirty = true;
    }
    if (sub.plan !== 'beta_trial_7d') {
      sub.plan = 'beta_trial_7d';
      dirty = true;
    }
  }

  return dirty;
}

/**
 * Calcula de forma autoritativa (server-side) se a conta está:
 * - 'paid'        -> Assinatura paga ativa na Stripe (liberado)
 * - 'beta_active' -> Dentro do período Beta grátis de 7 dias (liberado com contagem regressiva)
 * - 'expired'     -> Beta de 7 dias terminou e sem pagamento ativo (BLOQUEADO — HTTP 402 + paywall + bot pausado)
 */
function computeAccessStatus(workspace, user = null, nowMs = Date.now()) {
  const stripeCfg = getStripeConfig();
  const sub = workspace?.subscription || {};
  const userEmail = String(user?.email || '').trim().toLowerCase();

  // Optional env-controlled exemption (empty by default: everyone gets 7-day beta then paywall)
  if (userEmail && getExemptEmailsSet().has(userEmail)) {
    return {
      state: 'paid',
      allowed: true,
      blocked: false,
      isPaid: true,
      isExempt: true,
      inBeta: false,
      trialDays: BETA_TRIAL_DAYS,
      trialStartedAt: sub.trialStartedAt || null,
      trialEndsAt: sub.trialEndsAt || null,
      msRemaining: null,
      daysRemaining: null,
      hoursRemaining: null,
      priceBrl: PLAN_PRICE_BRL,
      stripeConfigured: stripeCfg.configured,
      reason: 'Acesso liberado'
    };
  }

  // Check active paid subscription
  const isStripeTrialing = sub.status === 'trialing' && Boolean(sub.stripeSubscriptionId);
  const hasPaidStatus = sub.status === 'active' || isStripeTrialing;
  let paidStillValid = false;
  if (hasPaidStatus) {
    if (sub.currentPeriodEnd) {
      const endMs = Date.parse(sub.currentPeriodEnd);
      // 24h grace window for Stripe renewal webhook latency
      paidStillValid = Number.isFinite(endMs) ? nowMs <= endMs + DAY_MS : true;
    } else {
      paidStillValid = true;
    }
  }

  if (paidStillValid) {
    return {
      state: 'paid',
      allowed: true,
      blocked: false,
      isPaid: true,
      inBeta: false,
      trialDays: Number(sub.trialDays || BETA_TRIAL_DAYS),
      trialStartedAt: sub.trialStartedAt || null,
      trialEndsAt: sub.trialEndsAt || null,
      currentPeriodEnd: sub.currentPeriodEnd || null,
      msRemaining: null,
      daysRemaining: null,
      hoursRemaining: null,
      priceBrl: PLAN_PRICE_BRL,
      stripeConfigured: stripeCfg.configured,
      reason: 'Assinatura Pro ativa'
    };
  }

  // Evaluate 7-day Beta Trial window
  const baseIso = sub.trialStartedAt || workspace?.createdAt || user?.createdAt || new Date(nowMs).toISOString();
  const baseMs = Date.parse(baseIso);
  const safeStartMs = Number.isFinite(baseMs) ? baseMs : nowMs;
  const startIso = new Date(safeStartMs).toISOString();
  const parsedEndMs = sub.trialEndsAt ? Date.parse(sub.trialEndsAt) : NaN;
  const endMs = Number.isFinite(parsedEndMs) ? parsedEndMs : safeStartMs + BETA_TRIAL_DAYS * DAY_MS;
  const endsIso = new Date(endMs).toISOString();
  const msRemaining = Math.max(0, endMs - nowMs);
  const inBeta = msRemaining > 0;
  const daysRemaining = inBeta ? Math.ceil(msRemaining / DAY_MS) : 0;
  const hoursRemaining = inBeta ? Math.ceil(msRemaining / HOUR_MS) : 0;

  if (inBeta) {
    return {
      state: 'beta_active',
      allowed: true,
      blocked: false,
      isPaid: false,
      inBeta: true,
      trialDays: Number(sub.trialDays || BETA_TRIAL_DAYS),
      trialStartedAt: startIso,
      trialEndsAt: endsIso,
      msRemaining,
      daysRemaining,
      hoursRemaining,
      priceBrl: PLAN_PRICE_BRL,
      stripeConfigured: stripeCfg.configured,
      reason: `Beta Test grátis: ${daysRemaining === 1 ? `${hoursRemaining}h restantes` : `${daysRemaining} dias restantes`}`
    };
  }

  const isPaymentFailed = sub.status === 'past_due' || sub.status === 'unpaid' || sub.status === 'canceled';
  return {
    state: 'expired',
    allowed: false,
    blocked: true,
    isPaid: false,
    inBeta: false,
    trialDays: Number(sub.trialDays || BETA_TRIAL_DAYS),
    trialStartedAt: startIso,
    trialEndsAt: endsIso,
    msRemaining: 0,
    daysRemaining: 0,
    hoursRemaining: 0,
    priceBrl: PLAN_PRICE_BRL,
    stripeConfigured: stripeCfg.configured,
    reason: isPaymentFailed
      ? 'Sua assinatura está pendente ou cancelada. Regularize o pagamento de R$ 39,90/mês para reativar sua conta e seu robô.'
      : 'Seu período Beta grátis de 7 dias terminou! Assine o plano de R$ 39,90/mês para desbloquear sua conta e reativar seu robô de WhatsApp.'
  };
}

module.exports = {
  BETA_TRIAL_DAYS,
  PLAN_PRICE_BRL,
  buildInitialBetaSubscription,
  ensureBetaTrialFields,
  computeAccessStatus
};
