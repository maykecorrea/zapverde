/**
 * Helpers centralizados de Convênio / Marcar (Débito do Cliente)
 * Mantém o saldo devedor (`debtBalance`) e o extrato (`debtHistory`) em `ws.clients`
 * 100% sincronizados de forma idempotente com pedidos em "Convênio (Marcar)".
 */

function normalizeSimple(str = '') {
  return String(str || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function parseMoneyVal(val = '') {
  if (typeof val === 'number') return Number.isFinite(val) ? val : 0;
  const cleaned = String(val || '')
    .replace(/[^\d,.-]/g, '')
    .replace(/\.(?=\d{3}(?:[,.]|$))/g, '')
    .replace(',', '.');
  const num = parseFloat(cleaned);
  return Number.isFinite(num) ? num : 0;
}

function isConvenioPayment(paymentMethod = '') {
  const n = normalizeSimple(paymentMethod);
  if (!n) return false;
  return (
    n.includes('convenio') ||
    n.includes('marcar') ||
    n.includes('fiado') ||
    n.includes('na conta') ||
    n.includes('pendura') ||
    n.includes('prazo') ||
    n.includes('no nome') ||
    n.includes('depois pago') ||
    n.includes('acerto depois')
  );
}

function canonicalizePaymentMethod(paymentMethod = '') {
  const raw = String(paymentMethod || '').trim();
  if (!raw) return 'A combinar';
  if (isConvenioPayment(raw)) return 'Convênio (Marcar)';
  const n = normalizeSimple(raw);
  if (n.includes('pix')) return 'Pix';
  if (n.includes('dinheiro') || n.includes('especie') || n.includes('cash')) return 'Dinheiro';
  if (n.includes('cartao') || n.includes('credito') || n.includes('debito')) return 'Cartão';
  if (n.includes('combinar')) return 'A combinar';
  return raw;
}

function recalculateClientDebt(client) {
  if (!client) return 0;
  if (!Array.isArray(client.debtHistory)) client.debtHistory = [];
  const totalDebit = client.debtHistory
    .filter(e => e && e.type !== 'pagamento')
    .reduce((sum, e) => sum + Number(e.amount || 0), 0);
  const totalPaid = client.debtHistory
    .filter(e => e && e.type === 'pagamento')
    .reduce((sum, e) => sum + Number(e.amount || 0), 0);
  const balance = Math.max(0, Number((totalDebit - totalPaid).toFixed(2)));
  client.debtBalance = balance;
  return balance;
}

function getTodayBrStr() {
  return new Date().toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' });
}

function findMatchingClientForOrder(ws, { customerPhone = '', customerName = '' } = {}) {
  const clients = Array.isArray(ws?.clients) ? ws.clients : [];
  const phoneTail = String(customerPhone || '').replace(/\D/g, '').slice(-8);

  if (phoneTail.length >= 8) {
    const byPhone = clients.find(cl =>
      (cl.phones || []).some(ph => String(ph || '').replace(/\D/g, '').slice(-8) === phoneTail)
    );
    if (byPhone) return byPhone;
  }

  const normName = normalizeSimple(customerName);
  if (normName.length >= 3 && !normName.startsWith('cliente ') && normName !== 'cliente') {
    const byName = clients.find(cl =>
      (cl.names || []).some(n => normalizeSimple(n) === normName)
    );
    if (byName) return byName;
  }

  return null;
}

function formatBrPhoneShort(raw = '') {
  const d = String(raw || '').replace(/\D/g, '');
  let local = d;
  if ((local.length === 12 || local.length === 13) && local.startsWith('55')) local = local.slice(2);
  if (local.length === 11) return `(${local.slice(0, 2)}) ${local.slice(2, 7)}-${local.slice(7)}`;
  if (local.length === 10) return `(${local.slice(0, 2)}) ${local.slice(2, 6)}-${local.slice(6)}`;
  return String(raw || '').trim();
}

/**
 * Remove qualquer lançamento de débito/item vinculado a um pedido específico em todos os clientes.
 */
function removeOrderConvenioDebt(ws, orderId) {
  if (!ws || !Array.isArray(ws.clients) || !orderId) return { affectedClients: [] };
  const affected = [];

  for (const cl of ws.clients) {
    let changed = false;
    if (Array.isArray(cl.debtHistory)) {
      const before = cl.debtHistory.length;
      cl.debtHistory = cl.debtHistory.filter(e => e?.orderId !== orderId);
      if (cl.debtHistory.length !== before) changed = true;
    }
    if (Array.isArray(cl.items)) {
      const beforeItems = cl.items.length;
      cl.items = cl.items.filter(it => it?.orderId !== orderId);
      if (cl.items.length !== beforeItems) {
        cl.totalSpent = Number(
          cl.items.reduce((sum, it) => sum + parseMoneyVal(it.price), 0).toFixed(2)
        );
        changed = true;
      }
    }
    if (changed) {
      recalculateClientDebt(cl);
      cl.updatedAt = new Date().toISOString();
      affected.push(cl);
    }
  }

  return { affectedClients: affected };
}

/**
 * Sincroniza de forma 100% idempotente um pedido com a ficha do cliente (CL):
 * - Se for "Convênio (Marcar)" e não estiver cancelado -> cria/atualiza o débito e os itens na ficha do cliente.
 * - Se mudou para Pix/Dinheiro/Cartão ou foi cancelado -> remove o débito desse pedido automaticamente.
 */
function syncOrderConvenioDebt(ws, order) {
  if (!ws || !order || !order.id) return { client: null, charged: false, removed: false };
  if (!Array.isArray(ws.clients)) ws.clients = [];

  const isConv = isConvenioPayment(order.paymentMethod) && order.status !== 'cancelado';
  const orderTotal = Number(order.total || 0);

  if (!isConv || orderTotal <= 0) {
    const res = removeOrderConvenioDebt(ws, order.id);
    return { client: res.affectedClients[0] || null, charged: false, removed: res.affectedClients.length > 0 };
  }

  // First clear stale entry from any OTHER client (in case customer phone/name was edited on the order)
  let targetClient = findMatchingClientForOrder(ws, {
    customerPhone: order.customerPhone,
    customerName: order.customerName
  });

  const nowIso = new Date().toISOString();
  const todayBr = getTodayBrStr();

  if (!targetClient) {
    const cleanPhone = order.customerPhone ? formatBrPhoneShort(order.customerPhone) : '';
    targetClient = {
      id: `cl_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      code: '',
      names: [String(order.customerName || 'Cliente').trim()],
      phones: cleanPhone ? [cleanPhone] : [],
      cpfCnpj: '',
      address: String(order.deliveryAddress || '').trim(),
      email: '',
      notes: 'Ficha criada automaticamente pelo Convênio (Marcar)',
      items: [],
      totalSpent: 0,
      coupons: [],
      debtBalance: 0,
      debtHistory: [],
      createdAt: nowIso,
      updatedAt: nowIso
    };
    ws.clients.unshift(targetClient);
  } else if (order.deliveryAddress && !targetClient.address) {
    targetClient.address = String(order.deliveryAddress).trim();
  }

  // Ensure no other client holds this same orderId debit
  for (const cl of ws.clients) {
    if (cl.id === targetClient.id) continue;
    let moved = false;
    if (Array.isArray(cl.debtHistory)) {
      const len = cl.debtHistory.length;
      cl.debtHistory = cl.debtHistory.filter(e => e?.orderId !== order.id);
      if (cl.debtHistory.length !== len) moved = true;
    }
    if (Array.isArray(cl.items)) {
      const len = cl.items.length;
      cl.items = cl.items.filter(it => it?.orderId !== order.id);
      if (cl.items.length !== len) {
        cl.totalSpent = Number(cl.items.reduce((sum, it) => sum + parseMoneyVal(it.price), 0).toFixed(2));
        moved = true;
      }
    }
    if (moved) {
      recalculateClientDebt(cl);
      cl.updatedAt = nowIso;
    }
  }

  const numStr = `#${String(order.orderNumber || 1).padStart(3, '0')}`;
  const itemsSummary = (order.items || [])
    .map(it => `${it.qty || 1}x ${it.product}`)
    .join(', ');

  // Idempotent upsert into debtHistory
  if (!Array.isArray(targetClient.debtHistory)) targetClient.debtHistory = [];
  const existingEntry = targetClient.debtHistory.find(e => e?.orderId === order.id && e?.type === 'debito');
  if (existingEntry) {
    existingEntry.amount = Number(orderTotal.toFixed(2));
    existingEntry.description = `Pedido ${numStr} — Convênio (Marcar)`;
    existingEntry.itemsSummary = itemsSummary;
    existingEntry.updatedAt = nowIso;
  } else {
    targetClient.debtHistory.unshift({
      id: `deb_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      orderId: order.id,
      orderNumber: Number(order.orderNumber || 1),
      type: 'debito',
      amount: Number(orderTotal.toFixed(2)),
      description: `Pedido ${numStr} — Convênio (Marcar)`,
      itemsSummary,
      date: todayBr,
      createdAt: nowIso
    });
  }

  // Idempotent sync into client items[] (Products • R$ • Data)
  if (!Array.isArray(targetClient.items)) targetClient.items = [];
  targetClient.items = targetClient.items.filter(it => it?.orderId !== order.id);
  const newItems = (order.items || []).map(it => {
    const lineTotal = Number(it.subtotal || parseMoneyVal(it.unitPrice) * Number(it.qty || 1));
    return {
      orderId: order.id,
      product: `${Number(it.qty || 1) > 1 ? `${it.qty}x ` : ''}${it.product} (Convênio ${numStr})`,
      price: lineTotal.toFixed(2).replace('.', ','),
      date: todayBr,
      convenio: true
    };
  });
  targetClient.items = [...newItems, ...targetClient.items];
  targetClient.totalSpent = Number(
    targetClient.items.reduce((sum, it) => sum + parseMoneyVal(it.price), 0).toFixed(2)
  );

  const newBalance = recalculateClientDebt(targetClient);
  targetClient.updatedAt = nowIso;

  return { client: targetClient, charged: true, removed: false, balance: newBalance };
}

module.exports = {
  isConvenioPayment,
  canonicalizePaymentMethod,
  recalculateClientDebt,
  findMatchingClientForOrder,
  syncOrderConvenioDebt,
  removeOrderConvenioDebt,
  getTodayBrStr
};
