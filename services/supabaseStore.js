const { createClient } = require('@supabase/supabase-js');

const MAX_ACTIVE_CONV_MESSAGES = 60;
const CONV_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const CONV_CRM_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

const OPTIONAL_TABLE_COLUMNS = {
  ea_orders: ['convenio_client_name', 'convenio_client_id'],
  ea_clients: ['convenio_active']
};

let supabaseClient = null;
let supabaseReady = false;
let lastSupabaseError = '';
// Diff-sync cache: Map<tableName, Map<rowId, serializedJson>> so unchanged 2,500+ row tables skip network I/O
const lastSyncedRowMaps = new Map();
// Tracks columns absent on unmigrated production DBs so fallback strips them cleanly without repeated errors
const unsupportedColumnsByTable = new Map();

function getSupabaseConfig() {
  const url = String(process.env.SUPABASE_URL || '').trim();
  const key = String(
    process.env.SUPABASE_SECRET_KEY ||
    process.env.SUPABASE_SERVICE_ROLE_KEY ||
    process.env.SUPABASE_ANON_KEY ||
    ''
  ).trim();
  return { url, key, enabled: Boolean(url && key) };
}

function getClient() {
  if (supabaseClient) return supabaseClient;
  const { url, key, enabled } = getSupabaseConfig();
  if (!enabled) return null;
  const opts = {
    auth: { persistSession: false, autoRefreshToken: false }
  };
  // Node.js 20 on VPS lacks native WebSocket; @supabase/supabase-js requires `ws` transport when absent
  if (typeof globalThis.WebSocket === 'undefined') {
    try {
      opts.realtime = { transport: require('ws') };
    } catch (_) {}
  }
  supabaseClient = createClient(url, key, opts);
  return supabaseClient;
}

function getSupabaseStatus() {
  const { enabled, url } = getSupabaseConfig();
  return {
    configured: enabled,
    connected: supabaseReady,
    url: url ? url.replace(/^(https?:\/\/[^.]+)\..*/, '$1.supabase.co') : '',
    lastError: lastSupabaseError
  };
}

function safeIso(val, fallbackNow = true) {
  if (val === undefined || val === null || val === '' || val === 0) {
    return fallbackNow ? new Date().toISOString() : null;
  }
  const d = new Date(val);
  if (Number.isNaN(d.getTime())) return fallbackNow ? new Date().toISOString() : null;
  return d.toISOString();
}

function dedupeByColumn(rows, col = 'id') {
  const map = new Map();
  for (const r of rows) {
    const k = r?.[col];
    if (k !== undefined && k !== null && k !== '') {
      map.set(k, r);
    }
  }
  return Array.from(map.values());
}

/**
 * Paginated fetch to bypass PostgREST default 1,000-row limit
 */
async function fetchAllRows(client, table, selectCols = '*', orderBy = null) {
  const pageSize = 1000;
  let from = 0;
  const all = [];

  while (true) {
    let q = client.from(table).select(selectCols).range(from, from + pageSize - 1);
    if (orderBy) {
      q = q.order(orderBy.column, { ascending: Boolean(orderBy.ascending) });
    }
    const { data, error } = await q;
    if (error) throw new Error(`${table} select: ${error.message}`);
    const batch = data || [];
    all.push(...batch);
    if (batch.length < pageSize) break;
    from += pageSize;
  }

  return all;
}

function isConversationActivelyNeeded(cv, nowMs = Date.now()) {
  if (!cv || !cv.id) return false;
  const crm = (cv.crm && typeof cv.crm === 'object') ? cv.crm : {};
  const scStatus = crm.pendingStockCheck?.status || '';
  if (scStatus === 'awaiting_owner' || scStatus === 'owner_confirmed') return true;
  if (cv.leadStatus === 'aguardando_resposta') return true;
  if (Number(cv.unreadCount || 0) > 0) return true;
  const hasCrmContext =
    Boolean(crm.notes && String(crm.notes).trim()) ||
    Boolean(crm.status && String(crm.status).trim()) ||
    Boolean(scStatus) ||
    Boolean(Array.isArray(crm.orders) && crm.orders.length > 0) ||
    Boolean(crm.lastOrderId || crm.openOrder) ||
    Boolean(Array.isArray(cv.orders) && cv.orders.length > 0) ||
    cv.leadStatus === 'pedido' ||
    Boolean(Array.isArray(cv.messages) && cv.messages.some(m => m?.orderSummary));
  const retentionMs = hasCrmContext ? CONV_CRM_RETENTION_MS : CONV_RETENTION_MS;
  const lastMs = new Date(cv.lastMessageAt || 0).getTime();
  return Number.isFinite(lastMs) && (nowMs - lastMs) <= retentionMs;
}

const MAX_STORED_PRODUCT_CARDS = 12;

function compactProductCardsForSync(list) {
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

function compactMessageForSync(m) {
  if (!m || typeof m !== 'object') return m;
  const out = {
    sender: m.sender,
    text: String(m.text || '').slice(0, 2000),
    timestamp: safeIso(m.timestamp, true)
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
    const compactedCards = compactProductCardsForSync(m.productCards);
    if (compactedCards.length > 0) {
      out.productCards = compactedCards;
    }
  }
  return out;
}

function stripColumns(rows, colsToStrip = []) {
  if (!colsToStrip.length) return rows;
  return rows.map(r => {
    const copy = { ...r };
    for (const c of colsToStrip) delete copy[c];
    return copy;
  });
}

function isMissingColumnError(errMsg = '', optionalCols = []) {
  const msg = String(errMsg || '').toLowerCase();
  if (!msg) return false;
  const mentionsMissing =
    msg.includes('could not find') ||
    msg.includes('does not exist') ||
    msg.includes('pgrst204') ||
    msg.includes('schema cache');
  if (!mentionsMissing) return false;
  return optionalCols.some(col => msg.includes(col.toLowerCase()));
}

async function upsertWithColumnFallback(client, table, slice, idColumn) {
  const optionalCols = OPTIONAL_TABLE_COLUMNS[table] || [];
  const knownUnsupported = unsupportedColumnsByTable.get(table);
  const effectiveSlice = knownUnsupported && knownUnsupported.length > 0
    ? stripColumns(slice, knownUnsupported)
    : slice;

  const { error } = await client.from(table).upsert(effectiveSlice, { onConflict: idColumn });
  if (!error) return;

  if (
    optionalCols.length > 0 &&
    (!knownUnsupported || knownUnsupported.length === 0) &&
    isMissingColumnError(error.message, optionalCols)
  ) {
    console.warn(`[Supabase Schema Fallback] ${table}: coluna opcional ausente (${error.message}). Reenviando sem [${optionalCols.join(', ')}] — execute supabase/schema.sql para habilitar.`);
    unsupportedColumnsByTable.set(table, optionalCols);
    const fallbackSlice = stripColumns(slice, optionalCols);
    const { error: retryErr } = await client.from(table).upsert(fallbackSlice, { onConflict: idColumn });
    if (retryErr) throw new Error(`${table} upsert (fallback): ${retryErr.message}`);
    return;
  }

  throw new Error(`${table} upsert: ${error.message}`);
}

async function loadAllFromSupabase() {
  const client = getClient();
  if (!client) return null;

  try {
    // ea_wa_contacts intentionally omitted to avoid dead table load and cost
    const [uData, wData, pData, clData, spData, cvData, apData, ordData, rcData] = await Promise.all([
      fetchAllRows(client, 'ea_users', '*'),
      fetchAllRows(client, 'ea_workspaces', '*'),
      fetchAllRows(client, 'ea_products', '*', { column: 'created_at', ascending: false }),
      fetchAllRows(client, 'ea_clients', '*', { column: 'created_at', ascending: false }),
      fetchAllRows(client, 'ea_suppliers', '*', { column: 'created_at', ascending: false }),
      fetchAllRows(client, 'ea_conversations', '*', { column: 'last_message_at', ascending: false }),
      fetchAllRows(client, 'ea_appointments', '*', { column: 'created_at', ascending: false }),
      fetchAllRows(client, 'ea_orders', '*', { column: 'created_at', ascending: false }),
      fetchAllRows(client, 'ea_recoveries', '*', { column: 'created_at', ascending: false })
    ]);

    const users = uData.map(u => ({
      id: u.id,
      name: u.name,
      email: u.email,
      businessName: u.business_name || '',
      passwordHash: u.password_hash,
      createdAt: u.created_at
    }));

    const workspaces = {};
    for (const w of wData) {
      workspaces[w.user_id] = {
        id: w.workspace_id,
        userId: w.user_id,
        botPaused: Boolean(w.bot_paused),
        ignoredPhones: Array.isArray(w.ignored_phones) ? w.ignored_phones : [],
        subscription: w.subscription || { plan: 'free_trial', status: 'inactive', priceBrl: 39.90 },
        createdAt: w.created_at,
        updatedAt: w.updated_at,
        business: w.business || {},
        whatsapp: w.whatsapp || {},
        automations: w.automations || {},
        n8n: w.n8n || {},
        apiKeys: w.api_keys || {},
        stats: w.stats || {},
        activityLogs: Array.isArray(w.activity_logs) ? w.activity_logs : [],
        products: [],
        clients: [],
        suppliers: [],
        waContacts: [],
        conversations: [],
        orders: [],
        appointments: [],
        recoveries: []
      };
    }

    for (const p of pData) {
      if (!workspaces[p.user_id]) continue;
      workspaces[p.user_id].products.push({
        id: p.id,
        name: p.name,
        category: p.category || 'Produto',
        price: p.price || '',
        pixPrice: p.pix_price || '',
        availability: p.availability || 'disponivel',
        description: p.description || '',
        checkoutUrl: p.checkout_url || '',
        imageUrl: p.image_url || '',
        active: p.active !== false,
        interestCount: Number(p.interest_count || 0),
        createdAt: p.created_at,
        updatedAt: p.updated_at
      });
    }

    for (const cl of clData) {
      if (!workspaces[cl.user_id]) continue;
      const bizInactiveIds = Array.isArray(workspaces[cl.user_id].business?.inactiveConvenioClientIds)
        ? workspaces[cl.user_id].business.inactiveConvenioClientIds
        : [];
      const isInactiveByMeta = bizInactiveIds.includes(cl.id);
      workspaces[cl.user_id].clients.push({
        id: cl.id,
        code: cl.code || '',
        names: Array.isArray(cl.names) ? cl.names : [],
        phones: Array.isArray(cl.phones) ? cl.phones : [],
        cpfCnpj: cl.cpf_cnpj || '',
        address: cl.address || '',
        city: cl.city || '',
        category: cl.category || '',
        email: cl.email || '',
        notes: cl.notes || '',
        items: Array.isArray(cl.items) ? cl.items : [],
        totalSpent: Number(cl.total_spent || 0),
        debtBalance: Number(cl.debt_balance || 0),
        debtHistory: Array.isArray(cl.debt_history) ? cl.debt_history : [],
        coupons: Array.isArray(cl.coupons) ? cl.coupons : [],
        convenioActive: cl.convenio_active !== false && !isInactiveByMeta,
        createdAt: cl.created_at,
        updatedAt: cl.updated_at
      });
    }

    for (const sp of spData) {
      if (!workspaces[sp.user_id]) continue;
      workspaces[sp.user_id].suppliers.push({
        id: sp.id,
        name: sp.name || '',
        contactName: sp.contact_name || '',
        phone: sp.phone || '',
        cnpj: sp.cnpj || '',
        category: sp.category || 'Fornecedor',
        productsSupplied: sp.products_supplied || '',
        paymentTerms: sp.payment_terms || '',
        notes: sp.notes || '',
        documentImageUrl: sp.document_image_url || '',
        createdAt: sp.created_at,
        updatedAt: sp.updated_at
      });
    }

    for (const cv of cvData) {
      if (!workspaces[cv.user_id]) continue;
      workspaces[cv.user_id].conversations.push({
        id: cv.id,
        jid: cv.jid || '',
        customerName: cv.customer_name || '',
        customerPhone: cv.customer_phone || '',
        avatarUrl: cv.avatar_url || '',
        leadStatus: cv.lead_status || 'novo',
        leadSummary: cv.lead_summary || '',
        crm: (cv.crm && typeof cv.crm === 'object') ? cv.crm : {},
        aiPaused: Boolean(cv.ai_paused),
        unreadCount: Number(cv.unread_count || 0),
        messages: Array.isArray(cv.messages) ? cv.messages : [],
        lastMessageAt: cv.last_message_at
      });
    }

    for (const ap of apData) {
      if (!workspaces[ap.user_id]) continue;
      workspaces[ap.user_id].appointments.push({
        id: ap.id,
        customerName: ap.customer_name,
        customerPhone: ap.customer_phone || '',
        service: ap.service || 'Atendimento',
        date: ap.date || '',
        time: ap.time || '',
        status: ap.status || 'confirmado',
        reminderSent: Boolean(ap.reminder_sent),
        createdAt: ap.created_at
      });
    }

    for (const ord of ordData) {
      if (!workspaces[ord.user_id]) continue;
      const mapped = {
        id: ord.id,
        orderNumber: Number(ord.order_number || 1),
        customerName: ord.customer_name || 'Cliente',
        customerPhone: ord.customer_phone || '',
        items: Array.isArray(ord.items) ? ord.items : [],
        total: Number(ord.total || 0),
        paymentMethod: ord.payment_method || 'A combinar',
        deliveryAddress: ord.delivery_address || '',
        notes: ord.notes || '',
        status: ord.status || 'novo',
        source: ord.source || 'whatsapp_ia',
        createdAt: ord.created_at,
        updatedAt: ord.updated_at
      };
      if (ord.convenio_client_name) mapped.convenioClientName = ord.convenio_client_name;
      if (ord.convenio_client_id) mapped.convenioClientId = ord.convenio_client_id;
      workspaces[ord.user_id].orders.push(mapped);
    }

    for (const rc of rcData) {
      if (!workspaces[rc.user_id]) continue;
      workspaces[rc.user_id].recoveries.push({
        id: rc.id,
        customerName: rc.customer_name,
        customerPhone: rc.customer_phone || '',
        product: rc.product || '',
        value: rc.value || '',
        checkoutUrl: rc.checkout_url || '',
        platform: rc.platform || '',
        status: rc.status || 'agendado',
        deliveryMode: rc.delivery_mode || '',
        scheduledFor: rc.scheduled_for,
        sentAt: rc.sent_at,
        createdAt: rc.created_at
      });
    }

    supabaseReady = true;
    lastSupabaseError = '';
    const loadedDb = { users, workspaces, createdAt: new Date().toISOString() };
    // Prime diff-sync cache only if Supabase already had users (avoid skipping local->remote initial migration)
    if (users.length > 0) {
      primeDiffSyncCache(loadedDb);
    }
    return loadedDb;
  } catch (err) {
    supabaseReady = false;
    lastSupabaseError = err.message;
    console.warn('[Supabase Load Warning]:', err.message);
    return null;
  }
}

function buildTablePayloads(db) {
  const validUserIds = new Set((db.users || []).map(u => u.id));
  const userRows = (db.users || []).map(u => ({
    id: u.id,
    name: u.name || 'Usuário',
    email: u.email,
    business_name: u.businessName || '',
    password_hash: u.passwordHash,
    created_at: safeIso(u.createdAt, true)
  }));

  const wsRows = [];
  const prodRows = [];
  const clientRows = [];
  const supplierRows = [];
  const convRows = [];
  const orderRows = [];
  const apptRows = [];
  const recRows = [];

  const nowMs = Date.now();

  for (const ws of Object.values(db.workspaces || {})) {
    if (!ws?.userId || !validUserIds.has(ws.userId)) continue;
    const inactiveConvenioIds = (ws.clients || [])
      .filter(c => c && c.id && c.convenioActive === false)
      .map(c => c.id);
    const businessPayload = { ...(ws.business || {}) };
    if (inactiveConvenioIds.length > 0) {
      businessPayload.inactiveConvenioClientIds = inactiveConvenioIds;
    } else {
      delete businessPayload.inactiveConvenioClientIds;
    }
    wsRows.push({
      user_id: ws.userId,
      workspace_id: ws.id || `ws_${ws.userId}`,
      bot_paused: Boolean(ws.botPaused),
      ignored_phones: Array.isArray(ws.ignoredPhones) ? ws.ignoredPhones : [],
      subscription: ws.subscription || { plan: 'free_trial', status: 'inactive', priceBrl: 39.90 },
      business: businessPayload,
      whatsapp: ws.whatsapp || {},
      automations: ws.automations || {},
      n8n: ws.n8n || {},
      api_keys: ws.apiKeys || {},
      stats: ws.stats || {},
      // Zero operational log bloat in DB: activity logs stay transient in memory only
      activity_logs: [],
      created_at: safeIso(ws.createdAt, true),
      updated_at: safeIso(ws.updatedAt, true)
    });

    for (const p of (ws.products || [])) {
      if (!p?.id) continue;
      prodRows.push({
        id: p.id,
        user_id: ws.userId,
        name: p.name || 'Produto',
        category: p.category || 'Produto',
        price: p.price || '',
        pix_price: p.pixPrice || '',
        availability: p.availability || 'disponivel',
        description: p.description || '',
        checkout_url: p.checkoutUrl || '',
        image_url: p.imageUrl || '',
        active: p.active !== false,
        interest_count: Number(p.interestCount || 0),
        created_at: safeIso(p.createdAt, true),
        updated_at: safeIso(p.updatedAt, true)
      });
    }

    for (const cl of (ws.clients || [])) {
      if (!cl?.id) continue;
      clientRows.push({
        id: cl.id,
        user_id: ws.userId,
        code: String(cl.code || ''),
        names: cl.names || [],
        phones: cl.phones || [],
        cpf_cnpj: String(cl.cpfCnpj || ''),
        address: String(cl.address || ''),
        city: String(cl.city || ''),
        category: String(cl.category || ''),
        email: String(cl.email || ''),
        notes: String(cl.notes || ''),
        items: cl.items || [],
        total_spent: Number(cl.totalSpent || 0),
        debt_balance: Number(cl.debtBalance || 0),
        debt_history: Array.isArray(cl.debtHistory) ? cl.debtHistory : [],
        coupons: cl.coupons || [],
        convenio_active: cl.convenioActive !== false,
        created_at: safeIso(cl.createdAt, true),
        updated_at: safeIso(cl.updatedAt, true)
      });
    }

    for (const sp of (ws.suppliers || [])) {
      if (!sp?.id) continue;
      supplierRows.push({
        id: sp.id,
        user_id: ws.userId,
        name: sp.name || 'Fornecedor',
        contact_name: sp.contactName || '',
        phone: sp.phone || '',
        cnpj: sp.cnpj || '',
        category: sp.category || 'Fornecedor',
        products_supplied: sp.productsSupplied || '',
        payment_terms: sp.paymentTerms || '',
        notes: sp.notes || '',
        document_image_url: sp.documentImageUrl || '',
        created_at: safeIso(sp.createdAt, true),
        updated_at: safeIso(sp.updatedAt, true)
      });
    }

    for (const cv of (ws.conversations || [])) {
      if (!isConversationActivelyNeeded(cv, nowMs)) continue;
      const compactMsgs = (Array.isArray(cv.messages) ? cv.messages.slice(-MAX_ACTIVE_CONV_MESSAGES) : [])
        .map(compactMessageForSync);
      convRows.push({
        id: cv.id,
        user_id: ws.userId,
        jid: cv.jid || '',
        customer_name: cv.customerName || '',
        customer_phone: cv.customerPhone || '',
        avatar_url: cv.avatarUrl || '',
        lead_status: cv.leadStatus || 'novo',
        lead_summary: cv.leadSummary || '',
        crm: (cv.crm && typeof cv.crm === 'object') ? cv.crm : {},
        ai_paused: Boolean(cv.aiPaused),
        unread_count: Number(cv.unreadCount || 0),
        messages: compactMsgs,
        last_message_at: safeIso(cv.lastMessageAt, true)
      });
    }

    for (const ap of (ws.appointments || [])) {
      if (!ap?.id) continue;
      apptRows.push({
        id: ap.id,
        user_id: ws.userId,
        customer_name: ap.customerName || 'Cliente',
        customer_phone: ap.customerPhone || '',
        service: ap.service || 'Atendimento',
        date: ap.date || '',
        time: ap.time || '',
        status: ap.status || 'confirmado',
        reminder_sent: Boolean(ap.reminderSent),
        created_at: safeIso(ap.createdAt, true)
      });
    }

    for (const ord of (ws.orders || [])) {
      if (!ord?.id) continue;
      orderRows.push({
        id: ord.id,
        user_id: ws.userId,
        order_number: Number(ord.orderNumber || 1),
        customer_name: ord.customerName || 'Cliente',
        customer_phone: ord.customerPhone || '',
        convenio_client_name: String(ord.convenioClientName || ''),
        convenio_client_id: String(ord.convenioClientId || ''),
        items: Array.isArray(ord.items) ? ord.items : [],
        total: Number(ord.total || 0),
        payment_method: ord.paymentMethod || 'A combinar',
        delivery_address: ord.deliveryAddress || '',
        notes: ord.notes || '',
        status: ord.status || 'novo',
        source: ord.source || 'whatsapp_ia',
        created_at: safeIso(ord.createdAt, true),
        updated_at: safeIso(ord.updatedAt, true)
      });
    }

    for (const rc of (ws.recoveries || [])) {
      if (!rc?.id) continue;
      recRows.push({
        id: rc.id,
        user_id: ws.userId,
        customer_name: rc.customerName || 'Cliente',
        customer_phone: rc.customerPhone || '',
        product: rc.product || '',
        value: rc.value || '',
        checkout_url: rc.checkoutUrl || '',
        platform: rc.platform || '',
        status: rc.status || 'agendado',
        delivery_mode: rc.deliveryMode || '',
        scheduled_for: safeIso(rc.scheduledFor, false),
        sent_at: safeIso(rc.sentAt, false),
        created_at: safeIso(rc.createdAt, true)
      });
    }
  }

  return [
    { table: 'ea_users', rows: userRows, idColumn: 'id' },
    { table: 'ea_workspaces', rows: wsRows, idColumn: 'user_id' },
    { table: 'ea_products', rows: prodRows, idColumn: 'id' },
    { table: 'ea_clients', rows: clientRows, idColumn: 'id' },
    { table: 'ea_suppliers', rows: supplierRows, idColumn: 'id' },
    { table: 'ea_conversations', rows: convRows, idColumn: 'id' },
    { table: 'ea_orders', rows: orderRows, idColumn: 'id' },
    { table: 'ea_appointments', rows: apptRows, idColumn: 'id' },
    { table: 'ea_recoveries', rows: recRows, idColumn: 'id' }
  ];
}

function buildRowSnapshotMap(rawRows, idColumn = 'id') {
  const rows = dedupeByColumn(rawRows, idColumn);
  const map = new Map();
  for (const r of rows) {
    map.set(r[idColumn], JSON.stringify(r));
  }
  return { rows, map };
}

function primeDiffSyncCache(db) {
  const payloads = buildTablePayloads(db);
  for (const { table, rows, idColumn } of payloads) {
    const { map } = buildRowSnapshotMap(rows, idColumn);
    lastSyncedRowMaps.set(table, map);
  }
}

async function syncTableRows(client, table, rawRows, idColumn = 'id') {
  const { rows, map: currentMap } = buildRowSnapshotMap(rawRows, idColumn);
  const prevMap = lastSyncedRowMaps.get(table);

  if (prevMap) {
    // Fast diff sync: only send rows that were added/modified, and delete rows removed locally
    const toUpsert = [];
    for (const r of rows) {
      const id = r[idColumn];
      if (prevMap.get(id) !== currentMap.get(id)) {
        toUpsert.push(r);
      }
    }
    const toDelete = [];
    for (const prevId of prevMap.keys()) {
      if (!currentMap.has(prevId)) {
        toDelete.push(prevId);
      }
    }

    if (toUpsert.length === 0 && toDelete.length === 0) {
      return;
    }

    if (toUpsert.length > 0) {
      const chunkSize = 250;
      for (let i = 0; i < toUpsert.length; i += chunkSize) {
        const slice = toUpsert.slice(i, i + chunkSize);
        await upsertWithColumnFallback(client, table, slice, idColumn);
      }
    }

    if (toDelete.length > 0) {
      for (let i = 0; i < toDelete.length; i += 200) {
        const { error: delErr } = await client.from(table).delete().in(idColumn, toDelete.slice(i, i + 200));
        if (delErr) throw new Error(`${table} delete: ${delErr.message}`);
      }
    }

    lastSyncedRowMaps.set(table, currentMap);
    return;
  }

  // First full sync (no baseline cache yet)
  if (rows.length > 0) {
    const chunkSize = 250;
    for (let i = 0; i < rows.length; i += chunkSize) {
      const slice = rows.slice(i, i + chunkSize);
      await upsertWithColumnFallback(client, table, slice, idColumn);
    }
  }

  // Delete rows that were removed in the application (paginated fetch handles >1,000 rows)
  const existingRows = await fetchAllRows(client, table, idColumn);
  const keepSet = new Set(rows.map(r => r[idColumn]));
  const toDelete = existingRows.map(r => r[idColumn]).filter(id => !keepSet.has(id));
  if (toDelete.length > 0) {
    for (let i = 0; i < toDelete.length; i += 200) {
      const { error: delErr } = await client.from(table).delete().in(idColumn, toDelete.slice(i, i + 200));
      if (delErr) throw new Error(`${table} delete: ${delErr.message}`);
    }
  }

  lastSyncedRowMaps.set(table, currentMap);
}

async function syncAllToSupabase(db) {
  const client = getClient();
  if (!client || !db) return false;

  try {
    const payloads = buildTablePayloads(db);
    const byName = Object.fromEntries(payloads.map(p => [p.table, p]));

    // Upsert parents first, then children, respecting FK order
    await syncTableRows(client, 'ea_users', byName.ea_users.rows, 'id');
    await syncTableRows(client, 'ea_workspaces', byName.ea_workspaces.rows, 'user_id');
    await Promise.all([
      syncTableRows(client, 'ea_products', byName.ea_products.rows, 'id'),
      syncTableRows(client, 'ea_clients', byName.ea_clients.rows, 'id'),
      syncTableRows(client, 'ea_suppliers', byName.ea_suppliers.rows, 'id'),
      syncTableRows(client, 'ea_conversations', byName.ea_conversations.rows, 'id'),
      syncTableRows(client, 'ea_orders', byName.ea_orders.rows, 'id'),
      syncTableRows(client, 'ea_appointments', byName.ea_appointments.rows, 'id'),
      syncTableRows(client, 'ea_recoveries', byName.ea_recoveries.rows, 'id')
    ]);

    supabaseReady = true;
    lastSupabaseError = '';
    return true;
  } catch (err) {
    supabaseReady = false;
    lastSupabaseError = err.message;
    console.warn('[Supabase Sync Warning]:', err.message);
    return false;
  }
}

module.exports = {
  getSupabaseConfig,
  getSupabaseStatus,
  loadAllFromSupabase,
  syncAllToSupabase,
  compactMessageForSync,
  isConversationActivelyNeeded,
  isMissingColumnError
};
