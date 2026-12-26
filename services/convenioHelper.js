const crypto = require('crypto');
const { normalizeSimple, parseMoneyVal, formatBrPhoneClean, phonesMatchBR } = require('./crmHelper');

/**
 * Helpers centralizados de Convênio / Marcar (Débito do Cliente)
 * Mantém o saldo devedor (`debtBalance`) e o extrato (`debtHistory`) em `ws.clients`
 * 100% sincronizados de forma idempotente com pedidos em "Convênio (Marcar)".
 */

const NAME_STOPWORDS = new Set(['de', 'da', 'do', 'dos', 'das', 'e']);

const INVALID_ACCOUNT_NAMES = new Set([
  'dele', 'dela', 'mim', 'meu', 'minha', 'cliente', 'mesmo', 'mesma',
  'conta', 'empresa', 'loja', 'luz', 'agua', 'gas', 'mes', 'marcar',
  'fiado', 'entrega', 'pedido', 'pagamento', 'dinheiro', 'pix', 'cartao',
  'credito', 'debito', 'convenio', 'depois', 'prazo', 'nenhum', 'ninguem',
  'nao', 'sim', 'ok', 'combinar', 'pendente', 'aberto', 'pago', 'pagar',
  'retirada', 'balcao', 'portao', 'casa', 'servico', 'produto', 'compra'
]);

const NON_NAME_LEADING_WORDS = new Set([
  'entregar', 'entrega', 'levar', 'deixar', 'mandar', 'enviar', 'buscar',
  'retirar', 'pagar', 'pago', 'acertar', 'fechar', 'confirmar', 'aguardando',
  'combinar', 'nao', 'sim', 'marcar', 'fiado', 'ver', 'ligar', 'avisar',
  'sem', 'com', 'na', 'no', 'em', 'para', 'pra', 'ate', 'por', 'favor',
  'pix', 'dinheiro', 'cartao', 'debito', 'credito', 'troco', 'r', 'rs',
  'obs', 'nota', 'via', 'hoje', 'amanha', 'depois', 'semanal', 'mensal', 'quinzenal'
]);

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

function isClientConvenioActive(client) {
  return client ? client.convenioActive !== false : true;
}

function extractConvenioAccountName(notes = '') {
  const raw = String(notes || '').replace(/\r/g, ' ').replace(/\s+/g, ' ').trim();
  if (!raw) return '';
  const patterns = [
    /(?:marcar|anotar|colocar|lancar|lançar|botar|pendurar|debitar)\s+(?:na\s+conta|no\s+conv[eê]nio|no\s+nome|em\s+nome)\s+d[eoa]s?\s+([^•|;\n,]+)/i,
    /\bconv[eê]nio\s*(?::|-|–|\bd[eoa]s?\b)\s*([^•|;\n,]+)/i,
    /(?:na\s+conta|no\s+nome|\bconta)\s+d[eoa]s?\s+([^•|;\n,]+)/i
  ];
  for (const pat of patterns) {
    const m = raw.match(pat);
    if (!m || !m[1]) continue;
    let cleaned = m[1]
      .replace(/\s*\((?:marcar|conv[eê]nio|fiado)[^)]*\)/gi, '')
      .replace(/\s+(?:por\s+favor|pfv|obrigad[oa]|ok|pix|dinheiro|cart[aã]o|cr[eé]dito|d[eé]bito|entrega(?:r)?|retirada|troco|rua|av\.?|avenida|obs\.?|valor|total|pagar|pago|marcar|fiado|combinar|hoje|amanh[aã]|depois|semanal|mensal)\b.*$/i, '')
      .replace(/\s+(?:d[eoa]s?|e)$/i, '')
      .replace(/[.,;:!?()]+$/g, '')
      .replace(/^[.,;:!?\-–\s]+/, '')
      .trim();

    if (cleaned.length < 2) continue;
    if (/^r\$\s*\d/i.test(cleaned) || /^\d[\d\s.,/-]*$/.test(cleaned)) continue;

    const normCleaned = normalizeSimple(cleaned);
    if (!normCleaned || normCleaned.length < 2) continue;
    if (INVALID_ACCOUNT_NAMES.has(normCleaned)) continue;

    const tokens = normCleaned.split(' ').filter(Boolean);
    if (tokens.length === 0 || tokens.length > 6) continue;
    if (NON_NAME_LEADING_WORDS.has(tokens[0])) continue;
    // Reject if every token is just a stopword/generic term
    const meaningful = tokens.filter(t => !NAME_STOPWORDS.has(t));
    if (meaningful.length === 0 || meaningful.every(t => INVALID_ACCOUNT_NAMES.has(t))) continue;

    return cleaned.slice(0, 80);
  }
  return '';
}

function findMatchingClientForOrder(ws, { customerPhone = '', customerName = '', notes = '', convenioAccountName = '' } = {}) {
  const clients = Array.isArray(ws?.clients) ? ws.clients : [];

  // 1. If the order explicitly marks on another person's account, match that account holder FIRST
  const explicitAccountName = String(convenioAccountName || extractConvenioAccountName(notes)).trim();
  const normAccount = normalizeSimple(explicitAccountName);
  if (normAccount.length >= 3) {
    const exactAccount = clients.find(cl =>
      (cl.names || []).some(n => normalizeSimple(n) === normAccount)
    );
    if (exactAccount) return exactAccount;

    const accToks = Array.from(new Set(
      normAccount.split(' ').filter(t => t.length >= 2 && !NAME_STOPWORDS.has(t))
    ));
    if (accToks.length >= 2) {
      // Exact word-token match (never substring: "Silva" must NOT match "Silveira")
      const partialAccount = clients.find(cl =>
        (cl.names || []).some(n => {
          const nameToks = new Set(normalizeSimple(n).split(' ').filter(Boolean));
          return accToks.every(t => nameToks.has(t));
        })
      );
      if (partialAccount) return partialAccount;
    }
  }

  if (customerPhone) {
    const byPhone = clients.find(cl =>
      (cl.phones || []).some(ph => phonesMatchBR(ph, customerPhone))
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

/**
 * Remove qualquer lançamento de débito/item vinculado a um pedido específico em todos os clientes.
 * Se o pedido removido/cancelado já havia sido pago (totalPaid > totalDebit restante),
 * cria um registro auditável `type: 'estorno'` (`refundPending: true`) para impedir que o
 * pagamento do pedido cancelado vire crédito fantasma para pedidos futuros.
 */
function removeOrderConvenioDebt(ws, orderId) {
  if (!ws || !Array.isArray(ws.clients) || !orderId) return { affectedClients: [], refundAdjustments: [] };
  const affected = [];
  const refundAdjustments = [];
  const nowIso = new Date().toISOString();
  const todayBr = getTodayBrStr();

  for (const cl of ws.clients) {
    let changed = false;
    let removedDebitAmount = 0;
    let removedDesc = '';

    if (Array.isArray(cl.debtHistory)) {
      const kept = [];
      for (const e of cl.debtHistory) {
        if (e?.orderId === orderId) {
          changed = true;
          if (e.type !== 'pagamento') {
            removedDebitAmount += Number(e.amount || 0);
            if (!removedDesc && e.description) removedDesc = String(e.description);
          }
          continue;
        }
        kept.push(e);
      }
      if (kept.length !== cl.debtHistory.length) {
        cl.debtHistory = kept;
      }

      if (removedDebitAmount > 0) {
        const totalDebitAfter = cl.debtHistory
          .filter(e => e && e.type !== 'pagamento')
          .reduce((sum, e) => sum + Number(e.amount || 0), 0);
        const totalPaid = cl.debtHistory
          .filter(e => e && e.type === 'pagamento')
          .reduce((sum, e) => sum + Number(e.amount || 0), 0);
        const overpaid = Number((totalPaid - totalDebitAfter).toFixed(2));
        if (overpaid > 0) {
          const adjustmentAmount = Number(Math.min(removedDebitAmount, overpaid).toFixed(2));
          if (adjustmentAmount > 0) {
            const label = removedDesc ? removedDesc.replace(/\s*—\s*Convênio.*$/i, '') : `Pedido ${orderId}`;
            const estornoEntry = {
              id: `est_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
              orderId: '',
              reversedOrderId: orderId,
              type: 'estorno',
              amount: adjustmentAmount,
              description: `Estorno/ajuste: ${label} cancelado/removido após pagamento (verificar reembolso)`,
              itemsSummary: '',
              refundPending: true,
              date: todayBr,
              createdAt: nowIso
            };
            cl.debtHistory.unshift(estornoEntry);
            refundAdjustments.push({ clientId: cl.id, clientName: cl.names?.[0] || 'Cliente', amount: adjustmentAmount, entry: estornoEntry });
          }
        }
      }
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
      cl.updatedAt = nowIso;
      affected.push(cl);
    }
  }

  return { affectedClients: affected, refundAdjustments };
}

/**
 * Sincroniza de forma 100% idempotente um pedido com a ficha do cliente (CL):
 * - Se for "Convênio (Marcar)" e não estiver cancelado -> cria/atualiza o débito e os itens na ficha do cliente.
 * - Se mudou para Pix/Dinheiro/Cartão ou foi cancelado -> remove o débito desse pedido automaticamente (com estorno se já pago).
 */
function syncOrderConvenioDebt(ws, order, options = {}) {
  if (!ws || !order || !order.id) return { client: null, charged: false, removed: false, blockedInactive: false };
  if (!Array.isArray(ws.clients)) ws.clients = [];

  const isConv = isConvenioPayment(order.paymentMethod) && order.status !== 'cancelado';
  const orderTotal = Number(order.total || 0);

  if (!isConv) {
    delete order.convenioClientId;
    delete order.convenioClientName;
    const res = removeOrderConvenioDebt(ws, order.id);
    return {
      client: res.affectedClients[0] || null,
      charged: false,
      removed: res.affectedClients.length > 0,
      blockedInactive: false,
      refundAdjustments: res.refundAdjustments
    };
  }

  // Prefer explicit convenioClientName override when provided (or when recomputeFromNotes === false);
  // otherwise extract from current order.notes so edits never stick to stale convenioClientName.
  const fromNotes = extractConvenioAccountName(order.notes || '');
  const optExplicitName = String(options?.explicitConvenioClientName || '').trim();
  const orderConvenioName = String(order.convenioClientName || '').trim();
  const explicitAccountName =
    optExplicitName ||
    (options?.recomputeFromNotes === false && orderConvenioName ? orderConvenioName : '') ||
    fromNotes ||
    (options?.recomputeFromNotes ? '' : orderConvenioName);

  let targetClient = findMatchingClientForOrder(ws, {
    customerPhone: order.customerPhone,
    customerName: order.customerName,
    notes: order.notes || '',
    convenioAccountName: explicitAccountName
  });

  // Always stamp the billed account name on the order so the badge renders the right person even when total is R$ 0,00
  const resolvedHolderName = explicitAccountName || targetClient?.names?.[0] || String(order.customerName || 'Cliente').trim();
  order.convenioClientName = resolvedHolderName;
  if (targetClient?.id) order.convenioClientId = targetClient.id;
  else delete order.convenioClientId;

  if (orderTotal <= 0) {
    const res = removeOrderConvenioDebt(ws, order.id);
    return {
      client: targetClient || res.affectedClients[0] || null,
      charged: false,
      removed: res.affectedClients.length > 0,
      blockedInactive: targetClient ? !isClientConvenioActive(targetClient) : false,
      refundAdjustments: res.refundAdjustments
    };
  }

  // Respect inactive convenio status (do not create new debt if owner deactivated client's convenio)
  if (targetClient && !isClientConvenioActive(targetClient)) {
    const res = removeOrderConvenioDebt(ws, order.id);
    return {
      client: targetClient,
      charged: false,
      removed: res.affectedClients.length > 0,
      blockedInactive: true,
      balance: Number(targetClient.debtBalance || 0),
      refundAdjustments: res.refundAdjustments
    };
  }

  const nowIso = new Date().toISOString();
  const todayBr = getTodayBrStr();

  if (!targetClient) {
    const cleanPhone = !explicitAccountName && order.customerPhone ? formatBrPhoneClean(order.customerPhone) : '';
    targetClient = {
      id: `cl_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
      code: '',
      names: [resolvedHolderName],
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
      convenioActive: true,
      createdAt: nowIso,
      updatedAt: nowIso
    };
    ws.clients.unshift(targetClient);
    order.convenioClientId = targetClient.id;
  } else if (order.deliveryAddress && !targetClient.address && !explicitAccountName) {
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

  // Idempotent upsert into debtHistory (and clear any prior cancellation estorno if order is reactivated)
  if (!Array.isArray(targetClient.debtHistory)) targetClient.debtHistory = [];
  targetClient.debtHistory = targetClient.debtHistory.filter(e => !(e?.type === 'estorno' && e?.reversedOrderId === order.id));
  const existingEntry = targetClient.debtHistory.find(e => e?.orderId === order.id && e?.type === 'debito');
  if (existingEntry) {
    existingEntry.amount = Number(orderTotal.toFixed(2));
    existingEntry.description = `Pedido ${numStr} — Convênio (Marcar)`;
    existingEntry.itemsSummary = itemsSummary;
    existingEntry.updatedAt = nowIso;
  } else {
    targetClient.debtHistory.unshift({
      id: `deb_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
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

  return { client: targetClient, charged: true, removed: false, blockedInactive: false, balance: newBalance };
}

module.exports = {
  isConvenioPayment,
  isClientConvenioActive,
  extractConvenioAccountName,
  canonicalizePaymentMethod,
  recalculateClientDebt,
  findMatchingClientForOrder,
  syncOrderConvenioDebt,
  removeOrderConvenioDebt,
  getTodayBrStr
};
