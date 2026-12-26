const net = require('net');

const N8N_INTERNAL_BASE = String(process.env.N8N_INTERNAL_URL || 'http://127.0.0.1:5678').replace(/\/+$/, '');
const HEALTH_CACHE_TTL_MS = 30 * 1000;

let healthCache = {
  value: null,
  expiresAt: 0
};

function getAllowedLocalN8nTarget() {
  try {
    const u = new URL(N8N_INTERNAL_BASE);
    const port = u.port || (u.protocol === 'https:' ? '443' : '80');
    return {
      origin: u.origin,
      host: u.hostname.toLowerCase().replace(/^\[|\]$/g, ''),
      port,
      protocol: u.protocol
    };
  } catch (_) {
    return {
      origin: 'http://127.0.0.1:5678',
      host: '127.0.0.1',
      port: '5678',
      protocol: 'http:'
    };
  }
}

function isPrivateOrDisallowedIpv4(ip) {
  const parts = ip.split('.').map(n => parseInt(n, 10));
  if (parts.length !== 4 || parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true; // link-local & cloud metadata (169.254.169.254)
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  if (a >= 224) return true; // multicast / reserved
  return false;
}

function isPrivateOrDisallowedIpv6(rawHost) {
  const host = rawHost.toLowerCase().replace(/^\[|\]$/g, '');
  if (host === '::1' || host === '::' || host === '0:0:0:0:0:0:0:1' || host === '0:0:0:0:0:0:0:0') return true;
  // IPv4-mapped IPv6 in dotted form (::ffff:127.0.0.1) or hex form (::ffff:7f00:1)
  if (host.startsWith('::ffff:')) {
    const tail = host.slice(7);
    if (net.isIPv4(tail)) return isPrivateOrDisallowedIpv4(tail);
    const hexParts = tail.split(':');
    if (hexParts.length === 2) {
      const hi = parseInt(hexParts[0], 16);
      const lo = parseInt(hexParts[1], 16);
      if (Number.isFinite(hi) && Number.isFinite(lo)) {
        const ipv4 = `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`;
        return isPrivateOrDisallowedIpv4(ipv4);
      }
    }
    return true;
  }
  if (host.startsWith('fc') || host.startsWith('fd')) return true; // ULA fc00::/7
  if (/^fe[89ab]/.test(host)) return true; // link-local fe80::/10
  if (host.startsWith('ff')) return true; // multicast
  return false;
}

function validateWebhookUrl(rawUrl = '') {
  const clean = String(rawUrl || '').trim();
  if (!clean) return { valid: false, reason: 'URL do webhook vazia.' };

  let parsed;
  try {
    parsed = new URL(clean);
  } catch (_) {
    return { valid: false, reason: 'URL do webhook inválida.' };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { valid: false, reason: 'Apenas URLs http:// ou https:// são permitidas.' };
  }
  if (parsed.username || parsed.password) {
    return { valid: false, reason: 'URL do webhook não pode conter credenciais embutidas.' };
  }

  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const port = parsed.port || (parsed.protocol === 'https:' ? '443' : '80');
  const allowedLocal = getAllowedLocalN8nTarget();
  const allowLocalFlag = String(process.env.ALLOW_LOCAL_N8N || '').trim().toLowerCase() === 'true';

  // Always block cloud metadata endpoint even if local n8n is enabled
  if (hostname === '169.254.169.254' || hostname === 'metadata.google.internal' || hostname === 'metadata.goog') {
    return { valid: false, reason: 'Endereço de metadados bloqueado por segurança.' };
  }

  // Allow VPS local n8n container strictly on the configured N8N_INTERNAL_URL host:port (or 127.0.0.1/localhost on port 5678 / configured port)
  const isLocalN8nAlias =
    (hostname === '127.0.0.1' || hostname === 'localhost') &&
    port === allowedLocal.port &&
    (allowedLocal.host === '127.0.0.1' || allowedLocal.host === 'localhost' || allowLocalFlag);
  const matchesConfiguredOrigin = parsed.origin === allowedLocal.origin;

  if (matchesConfiguredOrigin || (isLocalN8nAlias && parsed.protocol === 'http:')) {
    return { valid: true, url: parsed.toString(), isLocalN8n: true };
  }

  if (hostname === 'localhost' || hostname.endsWith('.localhost') || hostname.endsWith('.local') || hostname.endsWith('.internal')) {
    return { valid: false, reason: 'Endereços locais ou internos não são permitidos no webhook.' };
  }

  const ipVersion = net.isIP(hostname);
  if (ipVersion === 4 && isPrivateOrDisallowedIpv4(hostname)) {
    return { valid: false, reason: 'IP privado, loopback ou link-local bloqueado por segurança.' };
  }
  if (ipVersion === 6 && isPrivateOrDisallowedIpv6(hostname)) {
    return { valid: false, reason: 'IPv6 privado, loopback ou link-local bloqueado por segurança.' };
  }

  return { valid: true, url: parsed.toString(), isLocalN8n: false };
}

async function checkN8nHealth({ force = false } = {}) {
  const now = Date.now();
  if (!force && healthCache.value && now < healthCache.expiresAt) {
    return healthCache.value;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3500);
  let result;
  try {
    const res = await fetch(`${N8N_INTERNAL_BASE}/healthz`, {
      signal: controller.signal,
      redirect: 'manual'
    });
    if (res.ok) {
      result = {
        online: true,
        status: 'connected',
        url: N8N_INTERNAL_BASE,
        publicUrl: '/n8n/',
        message: 'Motor de automações n8n ativo e pronto na VPS'
      };
    } else {
      result = {
        online: false,
        status: 'starting',
        url: N8N_INTERNAL_BASE,
        publicUrl: '/n8n/',
        message: `n8n respondeu HTTP ${res.status}`
      };
    }
  } catch (_) {
    result = {
      online: false,
      status: 'offline',
      url: N8N_INTERNAL_BASE,
      publicUrl: '/n8n/',
      message: 'n8n iniciando ou indisponível no momento (modo nativo segue operando normalmente)'
    };
  } finally {
    clearTimeout(timer);
  }

  healthCache = {
    value: result,
    expiresAt: Date.now() + HEALTH_CACHE_TTL_MS
  };
  return result;
}

async function performN8nPost(workspace, eventType, targetUrl, payload = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4500);

  try {
    const body = {
      source: 'eternityarcana-ia',
      event: eventType,
      workspaceId: workspace.id,
      businessName: workspace.business?.name || '',
      timestamp: new Date().toISOString(),
      data: payload
    };

    const res = await fetch(targetUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: controller.signal,
      redirect: 'manual'
    });

    workspace.n8n.lastDispatchedAt = new Date().toISOString();
    if (res.ok) {
      workspace.n8n.totalDispatched = Number(workspace.n8n.totalDispatched || 0) + 1;
      workspace.n8n.lastStatus = 'ok';
    } else {
      workspace.n8n.lastStatus = `http_${res.status}`;
    }

    return {
      dispatched: res.ok,
      ok: res.ok,
      httpStatus: res.status
    };
  } catch (err) {
    workspace.n8n.lastDispatchedAt = new Date().toISOString();
    workspace.n8n.lastStatus = 'standby';
    console.warn(`[n8n Dispatch Warning] (${eventType}):`, err.message);
    return {
      dispatched: false,
      ok: false,
      reason: err.message
    };
  } finally {
    clearTimeout(timer);
  }
}

function dispatchN8nEvent(workspace, eventType, payload = {}, options = {}) {
  if (!workspace?.n8n?.enabled) {
    return Promise.resolve({ dispatched: false, reason: 'disabled' });
  }

  const rawTargetUrl = String(workspace.n8n.webhookUrl || `${N8N_INTERNAL_BASE}/webhook/zapverde-events`).trim();
  if (!rawTargetUrl) {
    return Promise.resolve({ dispatched: false, reason: 'no_url' });
  }

  const check = validateWebhookUrl(rawTargetUrl);
  if (!check.valid) {
    workspace.n8n.lastStatus = 'blocked_url';
    console.warn(`[n8n SSRF Blocked] (${eventType}): ${check.reason}`);
    return Promise.resolve({ dispatched: false, blocked: true, reason: check.reason });
  }

  if (options && options.awaitResult === true) {
    return performN8nPost(workspace, eventType, check.url, payload);
  }

  // Fire-and-forget so slow/offline n8n never blocks API requests or WhatsApp handling
  performN8nPost(workspace, eventType, check.url, payload).catch((err) => {
    console.warn(`[n8n Dispatch Unhandled] (${eventType}):`, err?.message || err);
  });
  return Promise.resolve({ dispatched: true, queued: true });
}

module.exports = {
  N8N_INTERNAL_BASE,
  validateWebhookUrl,
  checkN8nHealth,
  dispatchN8nEvent
};
