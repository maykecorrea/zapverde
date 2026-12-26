const N8N_INTERNAL_BASE = process.env.N8N_INTERNAL_URL || 'http://127.0.0.1:5678';

async function checkN8nHealth() {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3500);
    const res = await fetch(`${N8N_INTERNAL_BASE}/healthz`, { signal: controller.signal });
    clearTimeout(timer);
    if (res.ok) {
      return {
        online: true,
        status: 'connected',
        url: N8N_INTERNAL_BASE,
        publicUrl: '/n8n/',
        message: 'Motor de automações n8n ativo e pronto na VPS'
      };
    }
    return {
      online: false,
      status: 'starting',
      url: N8N_INTERNAL_BASE,
      publicUrl: '/n8n/',
      message: `n8n respondeu HTTP ${res.status}`
    };
  } catch (err) {
    return {
      online: false,
      status: 'offline',
      url: N8N_INTERNAL_BASE,
      publicUrl: '/n8n/',
      message: 'n8n iniciando ou indisponível no momento (modo nativo segue operando normalmente)'
    };
  }
}

async function dispatchN8nEvent(workspace, eventType, payload = {}) {
  if (!workspace?.n8n?.enabled) {
    return { dispatched: false, reason: 'disabled' };
  }

  const targetUrl = String(workspace.n8n.webhookUrl || `${N8N_INTERNAL_BASE}/webhook/zapverde-events`).trim();
  if (!targetUrl) {
    return { dispatched: false, reason: 'no_url' };
  }

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4500);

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
      signal: controller.signal
    });
    clearTimeout(timer);

    workspace.n8n.totalDispatched = Number(workspace.n8n.totalDispatched || 0) + 1;
    workspace.n8n.lastDispatchedAt = new Date().toISOString();
    workspace.n8n.lastStatus = res.ok ? 'ok' : `http_${res.status}`;

    return {
      dispatched: true,
      ok: res.ok,
      httpStatus: res.status
    };
  } catch (err) {
    workspace.n8n.lastDispatchedAt = new Date().toISOString();
    workspace.n8n.lastStatus = 'standby';
    return {
      dispatched: false,
      reason: err.message
    };
  }
}

module.exports = {
  checkN8nHealth,
  dispatchN8nEvent
};
