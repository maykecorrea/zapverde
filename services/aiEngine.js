const fs = require('fs');
const path = require('path');
const { isConvenioPayment, canonicalizePaymentMethod } = require('./convenioHelper');
const {
  normalizeSearchText,
  canonicalizeQueryTokens,
  classifyQueryIntent,
  retrieveCatalogForQuery,
  validateMatchedProductsForReply,
  buildDeterministicCatalogReply,
  isMetaOrComplaintMessage,
  isCourtesyOrAckMessage,
  isSuspiciousStockItemLabel,
  isInternalCodeOnlyDesc,
  formatProductCardCaption,
  parseMoneyVal
} = require('./catalogSearch');

const GROQ_CHAT_URL = 'https://api.groq.com/openai/v1/chat/completions';
const GROQ_WHISPER_URL = 'https://api.groq.com/openai/v1/audio/transcriptions';
const GROQ_MODELS = ['openai/gpt-oss-120b', 'openai/gpt-oss-20b', 'qwen/qwen3.8-27b'];
const GROQ_VISION_MODELS = ['qwen/qwen3.8-27b'];
const VALID_INTENT_TYPES = ['lead', 'order', 'stock_check', 'ask_owner', 'store_info', 'greeting', 'payment_info'];

const LEARNED_FAQ_STOP = new Set([
  'o', 'a', 'os', 'as', 'um', 'uma', 'de', 'da', 'do', 'das', 'dos', 'e', 'em', 'no', 'na', 'nos', 'nas',
  'por', 'para', 'pra', 'com', 'sem', 'que', 'qual', 'quais', 'quanto', 'custa', 'valor', 'preco',
  'tem', 'voce', 'voces', 'vcs', 'ai', 'aqui', 'esse', 'essa', 'isso', 'sobre', 'saber', 'me', 'te',
  'oi', 'ola', 'bom', 'dia', 'boa', 'tarde', 'noite', 'tudo', 'bem', 'pode', 'favor', 'porfavor', 'se',
  'esta', 'eh', 'sao', 'fica', 'faz', 'fazer', 'manda', 'quero', 'gostaria', 'preciso', 'como', 'onde', 'quando'
]);

function extractLearnedTokens(text = '') {
  return Array.from(new Set(
    canonicalizeQueryTokens(text)
      .filter(t => t.length >= 2 && !LEARNED_FAQ_STOP.has(t))
  ));
}

function findMatchingLearnedFaq(learnedFaq = [], incomingText = '') {
  if (!Array.isArray(learnedFaq) || learnedFaq.length === 0) return null;
  const inNorm = normalizeSearchText(incomingText);
  if (inNorm.length < 2) return null;
  const inToks = extractLearnedTokens(incomingText);
  if (inToks.length === 0) return null;
  const inSet = new Set(inToks);

  let best = null;
  let bestScore = 0;

  for (const entry of learnedFaq) {
    if (!entry || !entry.a) continue;
    const keyText = entry.kind === 'stock' ? (entry.itemName || entry.q || '') : (entry.q || '');
    const keyNorm = normalizeSearchText(keyText);
    const keyToks = extractLearnedTokens(keyText);
    if (keyToks.length === 0) continue;

    // Exact normalized match wins immediately
    if (keyNorm.length >= 4 && (inNorm === keyNorm || (entry.kind === 'stock' && inNorm.includes(keyNorm)))) {
      return { entry, score: 1 };
    }

    let hits = 0;
    for (const kt of keyToks) {
      if (inSet.has(kt)) hits++;
    }
    const keyRatio = hits / keyToks.length;
    const inRatio = hits / inToks.length;
    const score = Math.max(keyRatio * 0.8 + inRatio * 0.2, 0);

    const isStrong =
      (entry.kind === 'stock' && hits >= Math.min(keyToks.length, 2) && keyRatio >= 0.8) ||
      (entry.kind !== 'stock' && hits >= 2 && keyRatio >= 0.72) ||
      (entry.kind !== 'stock' && keyToks.length === 1 && keyToks[0].length >= 5 && hits === 1 && inToks.length <= 3);

    if (isStrong && score > bestScore) {
      bestScore = score;
      best = entry;
    }
  }

  return best ? { entry: best, score: bestScore } : null;
}

function formatLearnedFaqReply(entry, customerName = 'Cliente') {
  const hi = getCustomerFirstGreeting(customerName);
  if (entry.kind === 'stock') {
    if (entry.available === true) {
      const priceStr = entry.price ? `\n• Valor: *R$ ${entry.price}*` : '';
      return `${hi} Sim, temos *${entry.itemName || entry.q}*!${priceStr}\n\nQuer pedir? Me diz a *quantidade*, o *endereço* (ou retirada) e a forma de pagamento: *Pix*, *Dinheiro*, *Cartão* ou *Convênio (marcar na conta)*! 😊`;
    }
    return `${hi} ${entry.a}`;
  }
  return `${hi} ${entry.a} 😊`;
}

function resolveGroqKey(workspaceKey = '') {
  const k = String(workspaceKey || '').trim();
  if (k.startsWith('gsk_')) return k;
  const envKey = String(process.env.GROQ_API_KEY || '').trim();
  return envKey;
}

/**
 * Resilient JSON object extractor:
 * Strips markdown fences, tracks string/escape state to find balanced {...},
 * and tolerates leading/trailing prose.
 */
function extractSafeJsonObject(text = '') {
  const raw = String(text || '').trim();
  if (!raw) {
    throw new Error('Resposta vazia da IA ao extrair JSON.');
  }

  const tryParseObj = (candidate) => {
    const parsed = JSON.parse(candidate);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed;
    }
    return null;
  };

  // 1. Direct parse
  try {
    const direct = tryParseObj(raw);
    if (direct) return direct;
  } catch (_) {}

  // 2. Markdown code fences (```json ... ``` or ``` ... ```)
  const fenceMatches = raw.match(/```(?:json)?\s*([\s\S]*?)```/gi) || [];
  for (const fence of fenceMatches) {
    const inner = fence.replace(/^```(?:json)?\s*/i, '').replace(/```$/, '').trim();
    try {
      const parsed = tryParseObj(inner);
      if (parsed) return parsed;
    } catch (_) {}
  }

  // 3. Balanced { ... } scan (string & escape aware)
  const stripped = raw
    .replace(/```(?:json)?/gi, '')
    .replace(/```/g, '');

  let i = 0;
  while (i < stripped.length) {
    const start = stripped.indexOf('{', i);
    if (start === -1) break;

    let depth = 0;
    let inString = false;
    let escaped = false;
    let end = -1;

    for (let j = start; j < stripped.length; j++) {
      const ch = stripped[j];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === '\\') {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }
      if (ch === '"') {
        inString = true;
      } else if (ch === '{') {
        depth += 1;
      } else if (ch === '}') {
        depth -= 1;
        if (depth === 0) {
          end = j;
          break;
        }
      }
    }

    if (end !== -1) {
      const slice = stripped.slice(start, end + 1);
      try {
        const parsed = tryParseObj(slice);
        if (parsed) return parsed;
      } catch (_) {}
      i = end + 1;
    } else {
      break;
    }
  }

  throw new Error('Não foi possível extrair um JSON válido da resposta da IA.');
}

async function callGroqChat({ apiKey, messages, temperature = 0.55, maxTokens = 1600, jsonMode = false }) {
  const activeKey = resolveGroqKey(apiKey);
  if (!activeKey) {
    throw new Error('Chave da API Groq não configurada no servidor.');
  }

  let lastErr = null;
  for (const model of GROQ_MODELS) {
    // qwen/qwen3.8-27b on Groq on_demand has a 1000 OTPM limit — stay safely below it!
    const effectiveMaxTokens = model.includes('qwen') ? Math.min(maxTokens, 900) : maxTokens;
    let useJsonFormat = Boolean(jsonMode);
    let retried429 = false;
    let retriedNoJsonFormat = false;

    while (true) {
      try {
        const payload = {
          model,
          messages,
          temperature,
          max_tokens: effectiveMaxTokens
        };
        if (model.includes('gpt-oss')) {
          payload.reasoning_effort = 'low';
        }
        if (useJsonFormat) {
          payload.response_format = { type: 'json_object' };
        }

        const res = await fetch(GROQ_CHAT_URL, {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${activeKey}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify(payload)
        });

        if (res.ok) {
          const data = await res.json();
          const text = (data.choices?.[0]?.message?.content || '').trim();
          if (text) {
            return { text, model };
          }
          lastErr = new Error(`Groq retornou resposta vazia (${model}).`);
          break;
        }

        const errBody = await res.text().catch(() => '');
        lastErr = new Error(`Groq HTTP ${res.status}: ${errBody.slice(0, 180)}`);

        // Backoff once on HTTP 429 before moving to the next model
        if (res.status === 429 && !retried429) {
          retried429 = true;
          await new Promise(resolve => setTimeout(resolve, 1200));
          continue;
        }

        // On HTTP 400 json_validate_failed, retry without response_format so extractSafeJsonObject handles it
        if (res.status === 400 && /json_validate_failed/i.test(errBody) && useJsonFormat && !retriedNoJsonFormat) {
          useJsonFormat = false;
          retriedNoJsonFormat = true;
          continue;
        }

        break;
      } catch (err) {
        lastErr = err;
        break;
      }
    }
  }
  throw lastErr || new Error('Não foi possível obter resposta da IA Groq.');
}

async function transcribeAudioBuffer({ buffer, filename = 'audio.ogg', mimeType = 'audio/ogg', apiKey = '' }) {
  const activeKey = resolveGroqKey(apiKey);
  if (!activeKey || !buffer || buffer.length < 100) {
    return '';
  }

  try {
    const formData = new FormData();
    const blob = new Blob([buffer], { type: mimeType || 'audio/ogg' });
    formData.append('file', blob, filename);
    formData.append('model', 'whisper-large-v3-turbo');
    formData.append('language', 'pt');
    formData.append('response_format', 'json');

    const res = await fetch(GROQ_WHISPER_URL, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${activeKey}`
      },
      body: formData
    });

    if (res.ok) {
      const data = await res.json();
      return String(data.text || '').trim();
    }
    const errText = await res.text().catch(() => '');
    console.warn('[Groq Whisper Notice]:', res.status, errText.slice(0, 160));
  } catch (err) {
    console.warn('[Groq Whisper Exception]:', err.message);
  }
  return '';
}

/**
 * Backwards-compatible wrapper delegating strictly to ./catalogSearch.retrieveCatalogForQuery.
 */
function selectRelevantProductsForPrompt(products = [], { incomingText = '', history = [], recentOpenOrder = null, pendingStockCheck = null, maxCount = 35 } = {}) {
  const retrieval = retrieveCatalogForQuery(products, {
    incomingText,
    history,
    recentOpenOrder,
    pendingStockCheck,
    maxCount
  });
  return {
    selected: retrieval.candidates,
    isSubset: retrieval.isSubset,
    categorySummary: retrieval.categorySummary,
    retrieval
  };
}

/**
 * Backwards-compatible wrapper delegating strictly to ./catalogSearch.validateMatchedProductsForReply.
 */
function resolveMatchedCatalogProducts(products = [], {
  parsedIds = [],
  candidates = null,
  detectedInterestName = '',
  incomingText = '',
  replyText = '',
  intentType = 'lead',
  queryIntent = null,
  isExplicitPhotoRequest = false,
  maxImages = 3
} = {}) {
  const effectiveRetrieval = Array.isArray(candidates)
    ? null
    : retrieveCatalogForQuery(products, { incomingText });
  const effectiveCandidates = Array.isArray(candidates) ? candidates : (effectiveRetrieval?.candidates || []);
  const effectiveQueryIntent = queryIntent || effectiveRetrieval?.classification?.intent || null;
  const effectivePhotoFlag = Boolean(isExplicitPhotoRequest || effectiveRetrieval?.classification?.isExplicitPhotoRequest);

  return validateMatchedProductsForReply({
    products,
    candidates: effectiveCandidates,
    aiMatchedIds: Array.isArray(parsedIds) ? parsedIds : [],
    incomingText,
    replyText,
    intentType,
    queryIntent: effectiveQueryIntent,
    isExplicitPhotoRequest: effectivePhotoFlag,
    maxImages
  });
}

function matchesOwnerConfirmedStockCheck(incomingText = '', pendingStockCheck = null) {
  if (!pendingStockCheck || pendingStockCheck.status !== 'owner_confirmed' || !pendingStockCheck.itemName) {
    return false;
  }
  const itemNorm = normalizeSearchText(pendingStockCheck.itemName);
  const inNorm = normalizeSearchText(incomingText);
  if (!itemNorm || !inNorm) return false;
  if (itemNorm.length >= 3 && inNorm.includes(itemNorm)) return true;

  const ignoreTokens = new Set([
    'de', 'da', 'do', 'das', 'dos', 'com', 'sem', 'para', 'pra', 'por',
    'um', 'uma', 'o', 'a', 'os', 'as', 'e', 'ml', 'l', 'lt', 'litro',
    'litros', 'lata', 'latao', 'garrafa', 'pet', 'pack', 'caixa', 'fardo',
    'tradicional', 'normal', 'comum', 'unidade', 'unidades'
  ]);
  const itemToks = canonicalizeQueryTokens(pendingStockCheck.itemName)
    .filter(t => t.length >= 3 && !ignoreTokens.has(t) && !/^\d+(?:\.\d+)?(ml|l|kg|g)$/.test(t));
  if (itemToks.length === 0) return false;

  const inTokSet = new Set(canonicalizeQueryTokens(incomingText));
  const required = Math.min(itemToks.length, 2);
  let hits = 0;
  for (const tok of itemToks) {
    if (inTokSet.has(tok)) hits += 1;
  }
  return hits >= required;
}

function stripStrayStoreHours(replyText = '', biz = {}, finalIntentType = 'lead') {
  if (finalIntentType === 'store_info') return replyText;
  const raw = String(replyText || '');
  if (!raw) return raw;

  const normHours = normalizeSearchText(biz?.hours || '');
  const normBizAddr = normalizeSearchText(biz?.address || '');
  const hoursLineRe = /\b(hor[aá]rio\s+de\s+funcionamento|nosso\s+hor[aá]rio|hor[aá]rio\s*:|atendemos\s+de\s+segunda|segunda\s+a\s+sexta\s*,?\s*0?9h|0?9h\s*[àa]s\s*18h)\b/i;
  const storeAddrLineRe = /\b(nosso\s+endere[cç]o\s*[ée:]|endere[cç]o\s+da\s+loja|ficamos\s+na\b|localizados?\s+na\b)\b/i;

  const cleanedLines = raw.split(/\r?\n/).filter(line => {
    const t = line.trim();
    if (!t) return true;
    const normLine = normalizeSearchText(t);
    if (hoursLineRe.test(t)) return false;
    if (normHours.length >= 6 && normLine.includes(normHours)) return false;
    if (finalIntentType !== 'order') {
      if (storeAddrLineRe.test(t)) return false;
      if (normBizAddr.length >= 12 && normLine.includes(normBizAddr) && !/\bentrega\b/.test(normLine)) return false;
    }
    return true;
  });

  let out = cleanedLines.join('\n')
    .replace(/\s*Nosso\s+hor[aá]rio\s+[ée][^.!?\n]*[.!?]?/gi, '')
    .replace(/\s*Hor[aá]rio\s+de\s+funcionamento:[^.!?\n]*[.!?]?/gi, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return out;
}

function isOpenOrderFollowUp(incomingText = '', recentOpenOrder = null) {
  if (!recentOpenOrder) return false;
  if (isConvenioPayment(incomingText)) return true;
  const norm = normalizeSearchText(incomingText);
  return /\b(pix|dinheiro|cartao|credito|debito|especie|troco|retira|retirada|entrega|entregar|entregam|rua|av|avenida|alameda|travessa|bairro|apto|apartamento|bloco|casa|confirm|confirma|confirmado|fecha|fechar|fechado|fechou|pode\s+ser|esse\s+mesmo|essa\s+mesma|mesmo\s+endereco|sem\s+troco)\b/.test(norm);
}

function isKnownActiveCatalogItem(products = [], itemLabel = '', recentOpenOrder = null) {
  const normLabel = normalizeSearchText(itemLabel);
  if (!normLabel || normLabel.length < 3) return false;
  const exactActive = products.find(p => normalizeSearchText(p.name) === normLabel);
  if (exactActive) return true;
  if (recentOpenOrder && Array.isArray(recentOpenOrder.items)) {
    const inOpenOrder = recentOpenOrder.items.some(it => {
      const pn = normalizeSearchText(it?.product || '');
      return pn && (pn === normLabel || pn.includes(normLabel) || normLabel.includes(pn));
    });
    if (inOpenOrder) return true;
  }
  const ret = retrieveCatalogForQuery(products, { incomingText: itemLabel, maxCount: 5 });
  if (!ret.isOutOfMenu && ret.candidates.length > 0) {
    const labelToks = canonicalizeQueryTokens(itemLabel).filter(t => t.length >= 2);
    const matchesTop = ret.candidates.some(c => {
      const cTokSet = new Set(canonicalizeQueryTokens(c.name));
      return labelToks.length > 0 && labelToks.every(t => cTokSet.has(t));
    });
    if (matchesTop) return true;
  }
  return false;
}

function resolveOpenOrderCatalogItems(products = [], recentOpenOrder = null) {
  if (!recentOpenOrder || !Array.isArray(recentOpenOrder.items) || recentOpenOrder.items.length === 0) {
    return [];
  }
  const seen = new Set();
  const out = [];
  for (const it of recentOpenOrder.items) {
    const normIt = normalizeSearchText(it?.product || '');
    if (!normIt) continue;
    const found =
      (it?.productId ? products.find(p => p.id === it.productId) : null) ||
      products.find(p => normalizeSearchText(p.name) === normIt) ||
      products.find(p => normalizeSearchText(p.name).includes(normIt));
    if (found && !seen.has(found.id)) {
      seen.add(found.id);
      out.push(found);
    }
  }
  return out;
}

function getCustomerFirstGreeting(customerName = '') {
  const firstName = String(customerName || '').trim().split(/\s+/)[0] || '';
  if (!firstName || firstName.startsWith('+') || /^\d+$/.test(firstName) || normalizeSearchText(firstName) === 'cliente') {
    return 'Oi!';
  }
  return `Oi ${firstName}!`;
}

function findLastUnansweredCatalogQuery(products = [], history = []) {
  if (!Array.isArray(history) || history.length === 0) return null;
  const maxLookback = Math.max(0, history.length - 6);
  for (let i = history.length - 1; i >= maxLookback; i--) {
    const msg = history[i];
    if (!msg || msg.sender !== 'customer' || !msg.text) continue;
    const ret = retrieveCatalogForQuery(products, { incomingText: msg.text, maxCount: 150 });
    const qInt = ret?.classification?.intent;
    if (
      !ret.isOutOfMenu &&
      ['brand_list', 'category_list', 'product_exact'].includes(qInt) &&
      Array.isArray(ret.candidates) &&
      ret.candidates.length > 0
    ) {
      // Confirm the assistant didn't already give a proper catalog answer right after this message
      const nextMsg = history[i + 1];
      const nextNorm = nextMsg?.sender === 'assistant' ? normalizeSearchText(nextMsg.text || '') : '';
      const wasBogusStockCheck = /\b(vou verificar|verificando aqui|aguardando|retorno)\b/.test(nextNorm);
      const answeredProperly = nextMsg?.sender === 'assistant' && !wasBogusStockCheck && nextMsg.text && nextMsg.text.includes('R$');
      if (!answeredProperly) {
        return { text: msg.text, retrieval: ret };
      }
    }
  }
  return null;
}

function isFreshValidPendingStockCheck(pendingStockCheck) {
  if (!pendingStockCheck || !pendingStockCheck.itemName) return false;
  if (pendingStockCheck.status === 'owner_confirmed') return true;
  if (pendingStockCheck.status !== 'awaiting_owner') return false;
  if (pendingStockCheck.kind !== 'faq' && isSuspiciousStockItemLabel(pendingStockCheck.itemName)) {
    return false;
  }
  if (pendingStockCheck.askedAt) {
    const ageMs = Date.now() - new Date(pendingStockCheck.askedAt).getTime();
    if (Number.isFinite(ageMs) && ageMs > 12 * 60 * 60 * 1000) return false;
  }
  return true;
}

async function generateAssistantReply({
  workspace,
  customerName = 'Cliente',
  customerPhone = '',
  incomingText = '',
  history = [],
  isAudio = false,
  pendingStockCheck = null
}) {
  const biz = workspace.business || {};
  const auto = workspace.automations || {};
  const products = (workspace.products || []).filter(p => p && p.active !== false);

  // Drop stale (>12h) or bogus/meta pendingStockCheck so it can NEVER hijack follow-up turns!
  const effectivePendingStockCheck = isFreshValidPendingStockCheck(pendingStockCheck) ? pendingStockCheck : null;

  // Match registered CL client by phone so the AI knows their names and past product purchases!
  const cleanIncomingDigits = String(customerPhone || '').replace(/\D/g, '').slice(-8);
  const matchedClient = cleanIncomingDigits.length >= 8
    ? (workspace.clients || []).find(cl =>
        (cl.phones || []).some(ph => String(ph || '').replace(/\D/g, '').slice(-8) === cleanIncomingDigits)
      )
    : null;

  // Check if this customer already has a fresh open order ('novo' in last 45 min) to allow adding address/payment cleanly
  const recentOpenOrder = cleanIncomingDigits.length >= 8
    ? (workspace.orders || []).find(o => {
        const tail = String(o.customerPhone || '').replace(/\D/g, '').slice(-8);
        const ageMs = Date.now() - new Date(o.createdAt || 0).getTime();
        return tail === cleanIncomingDigits && o.status === 'novo' && ageMs < 45 * 60 * 1000;
      })
    : null;

  // Always run strict catalog retrieval first (wider window for grouped category/brand lists so no brand is missed!)
  const preClass = classifyQueryIntent(incomingText);
  const retrievalMax = ['category_list', 'brand_list'].includes(preClass.intent) ? 150 : 35;
  const retrieval = retrieveCatalogForQuery(products, {
    incomingText,
    history,
    recentOpenOrder,
    pendingStockCheck: effectivePendingStockCheck,
    maxCount: retrievalMax
  });
  const classification = retrieval.classification;
  const queryIntent = classification.intent;
  const isMetaComplaint = Boolean(classification.isMetaComplaint || isMetaOrComplaintMessage(incomingText));
  const isCourtesyAck = Boolean(classification.isCourtesyAck || isCourtesyOrAckMessage(incomingText));
  const isExplicitPhotoRequest = Boolean(classification.isExplicitPhotoRequest);
  const isOwnerConfirmedItem = matchesOwnerConfirmedStockCheck(incomingText, effectivePendingStockCheck);
  const openOrderFollowUp = isOpenOrderFollowUp(incomingText, recentOpenOrder);
  const learnedFaq = Array.isArray(biz.learnedFaq) ? biz.learnedFaq : [];
  const learnedMatch = (!openOrderFollowUp && queryIntent !== 'order_candidate' && !isMetaComplaint && !isCourtesyAck && queryIntent !== 'catalog_overview')
    ? findMatchingLearnedFaq(learnedFaq, incomingText)
    : null;

  // 0-token fast-path: if the owner ALREADY answered this exact question/item before, answer immediately without bothering the owner or burning Groq tokens!
  if (
    learnedMatch &&
    !isOwnerConfirmedItem &&
    !['store_info', 'greeting'].includes(queryIntent) &&
    (learnedMatch.entry.kind !== 'stock' || learnedMatch.entry.available !== true || !/\b(quero|manda|mande|fecha|fechar|leva|levar|separa|separar|\d+\s*x)\b/i.test(incomingText))
  ) {
    return {
      intentType: 'lead',
      queryIntent,
      isExplicitPhotoRequest: false,
      reply: formatLearnedFaqReply(learnedMatch.entry, customerName),
      leadStatus: learnedMatch.entry.kind === 'stock' && learnedMatch.entry.available ? 'quente' : 'morno',
      leadSummary: `Memória do dono: ${String(learnedMatch.entry.itemName || learnedMatch.entry.q || '').slice(0, 55)}`,
      matchedProducts: [],
      pendingStockCheck: null,
      detectedOrder: null,
      detectedAppointment: null,
      detectedProductInterest: null,
      model: 'learned_memory'
    };
  }

  // Deterministic 0-token shortcut for catalog_overview ("o que vc tem?", "cardápio", "menu", "catálogo", "quais produtos?")
  if (queryIntent === 'catalog_overview' && !openOrderFollowUp) {
    const det = buildDeterministicCatalogReply({
      products,
      retrieval,
      customerName,
      business: biz,
      whatsapp: workspace.whatsapp || {},
      incomingText
    });
    return {
      intentType: det.intentType,
      queryIntent: det.queryIntent,
      isExplicitPhotoRequest: false,
      reply: det.reply,
      leadStatus: det.leadStatus,
      leadSummary: det.leadSummary,
      matchedProducts: [],
      pendingStockCheck: null,
      detectedOrder: null,
      detectedAppointment: null,
      detectedProductInterest: null,
      model: 'deterministic_overview'
    };
  }

  // Deterministic recovery for meta-complaints ("vc n tem acesso a todos os produtos", "te fiz uma pergunta", "vc n respondeu")
  if (queryIntent === 'meta_complaint' && !openOrderFollowUp) {
    const normIn = normalizeSearchText(incomingText);
    const isAccessAsk = /\b(acesso|todos\s+os\s+produtos|todo\s+o\s+catalogo|nao\s+tem\s+acesso|n\s+tem\s+acesso|sem\s+acesso|produtos)\b/.test(normIn);
    if (!isAccessAsk) {
      const unanswered = findLastUnansweredCatalogQuery(products, history);
      if (unanswered) {
        const detAns = buildDeterministicCatalogReply({
          products,
          retrieval: unanswered.retrieval,
          customerName,
          business: biz,
          whatsapp: workspace.whatsapp || {},
          incomingText: unanswered.text
        });
        const hi = getCustomerFirstGreeting(customerName);
        const bodyWithoutGreeting = String(detAns.reply || '').replace(/^Oi(?:\s+[^!\n]+)?!\s*/i, '');
        return {
          intentType: detAns.intentType,
          queryIntent: detAns.queryIntent,
          isExplicitPhotoRequest: Boolean(detAns.matchedProducts?.length),
          reply: `${hi} Desculpa pela confusão! ${bodyWithoutGreeting}`.trim(),
          leadStatus: detAns.leadStatus,
          leadSummary: `Retomada: ${detAns.leadSummary}`.slice(0, 80),
          matchedProducts: detAns.matchedProducts || [],
          pendingStockCheck: null,
          detectedOrder: null,
          detectedAppointment: null,
          detectedProductInterest: detAns.matchedProducts?.[0]
            ? { productName: detAns.matchedProducts[0].name, price: detAns.matchedProducts[0].price }
            : null,
          model: 'deterministic_meta_recovery'
        };
      }
    }
    const detMeta = buildDeterministicCatalogReply({
      products,
      retrieval,
      customerName,
      business: biz,
      whatsapp: workspace.whatsapp || {},
      incomingText
    });
    return {
      intentType: 'lead',
      queryIntent: 'meta_complaint',
      isExplicitPhotoRequest: false,
      reply: detMeta.reply,
      leadStatus: 'morno',
      leadSummary: detMeta.leadSummary,
      matchedProducts: [],
      pendingStockCheck: null,
      detectedOrder: null,
      detectedAppointment: null,
      detectedProductInterest: null,
      model: 'deterministic_meta'
    };
  }

  // Short-circuit deterministically on broad category/brand lists (0 Groq tokens, NEVER shuffled by LLM, ALWAYS grouped by brand & sorted by size with matching photo+caption cards!)
  if (
    ['category_list', 'brand_list'].includes(queryIntent) &&
    !retrieval.isOutOfMenu &&
    retrieval.candidates.length > 0 &&
    !openOrderFollowUp &&
    !isOwnerConfirmedItem
  ) {
    const det = buildDeterministicCatalogReply({
      products,
      retrieval,
      customerName,
      business: biz,
      whatsapp: workspace.whatsapp || {},
      incomingText
    });
    return {
      intentType: det.intentType,
      queryIntent: det.queryIntent,
      isExplicitPhotoRequest: true,
      reply: det.reply,
      leadStatus: det.leadStatus,
      leadSummary: det.leadSummary,
      matchedProducts: det.matchedProducts,
      pendingStockCheck: null,
      detectedOrder: null,
      detectedAppointment: null,
      detectedProductInterest: det.matchedProducts[0]
        ? { productName: det.matchedProducts[0].name, price: det.matchedProducts[0].price }
        : null,
      model: 'deterministic_grouped'
    };
  }

  // Short-circuit deterministically on out-of-menu items (never let LLM substitute, deny, or dump hours!)
  if (
    retrieval.isOutOfMenu &&
    !isOwnerConfirmedItem &&
    !learnedMatch &&
    !isMetaComplaint &&
    !isCourtesyAck &&
    !['store_info', 'payment_info', 'greeting', 'catalog_overview', 'meta_complaint'].includes(queryIntent)
  ) {
    const det = buildDeterministicCatalogReply({
      products,
      retrieval,
      customerName,
      business: biz,
      whatsapp: workspace.whatsapp || {},
      incomingText
    });
    return {
      intentType: det.intentType,
      queryIntent: det.queryIntent,
      isExplicitPhotoRequest,
      reply: det.reply,
      leadStatus: det.leadStatus,
      leadSummary: det.leadSummary,
      matchedProducts: [],
      pendingStockCheck: det.pendingStockCheck ? { ...det.pendingStockCheck, kind: 'stock' } : null,
      detectedOrder: null,
      detectedAppointment: null,
      detectedProductInterest: null,
      model: 'deterministic'
    };
  }

  const openOrderHintBlock = recentOpenOrder
    ? `\nPEDIDO EM ABERTO DESTE CLIENTE (#${String(recentOpenOrder.orderNumber || 1).padStart(3, '0')}):
- Itens: ${(recentOpenOrder.items || []).map(it => `${it.qty}x ${it.product} (R$ ${it.unitPrice})`).join(', ')}
- Pagamento atual: ${recentOpenOrder.paymentMethod || 'A combinar'}
- Endereço atual: ${recentOpenOrder.deliveryAddress || 'A confirmar'}
(ATENÇÃO: os itens deste pedido em aberto JÁ ESTÃO VALIDADOS no catálogo! PROIBIDO abrir "stock_check" para eles! Se o cliente estiver informando endereço, forma de pagamento, convênio/marcar ou acrescentando itens a ESTE pedido, retorne OBRIGATORIAMENTE "intentType": "order" com "isUpdateToOpenOrder": true, preservando os itens e "matchedProductIds": []!)`
    : '';

  const clientHistoryBlock = matchedClient
    ? `\nFICHA DO CLIENTE CADASTRADO (CL) RECONHECIDO POR ESTE TELEFONE:
- Nomes cadastrados: ${(matchedClient.names || []).join(' / ')}${matchedClient.address ? `\n- Endereço cadastrado: ${matchedClient.address}` : ''}${matchedClient.notes ? `\n- Observações: ${matchedClient.notes}` : ''}
- Débito atual em Convênio (Marcar): R$ ${Number(matchedClient.debtBalance || 0).toFixed(2).replace('.', ',')}
- Histórico de Produtos Comprados:
${(matchedClient.items || []).length > 0
  ? matchedClient.items.slice(0, 12).map(it => `  • ${it.product} | R$ ${it.price || '0,00'} | Data: ${it.date || 'sem data'}`).join('\n')
  : '  (Nenhuma compra lançada ainda)'}
(Use este histórico, endereço e saldo de Convênio com naturalidade para reconhecer o cliente e confirmar entregas/débitos rapidamente!)`
    : '';

  const pendingStockBlock = (() => {
    if (!effectivePendingStockCheck || !effectivePendingStockCheck.itemName) return '';
    if (effectivePendingStockCheck.status === 'owner_confirmed') {
      return `\nCONFIRMAÇÃO DO DONO SOBRE ITEM FORA DO MENU:
- Item: ${effectivePendingStockCheck.itemName}
- Status: O DONO CONFIRMOU QUE TEMOS DISPONÍVEL!
- Resposta do dono: ${effectivePendingStockCheck.ownerReply || 'Confirmado disponível'}
- Preço confirmado pelo dono: ${effectivePendingStockCheck.ownerPrice ? `R$ ${effectivePendingStockCheck.ownerPrice}` : 'conforme resposta do dono'}
(NÃO abra nova verificação de estoque para "${effectivePendingStockCheck.itemName}"! Se o cliente apenas perguntar dele, confirme que temos e informe o preço. Se o cliente quiser fechar o pedido deste item agora, retorne "intentType": "order" usando o nome "${effectivePendingStockCheck.itemName}", o preço confirmado "${effectivePendingStockCheck.ownerPrice || ''}" e "matchedProductIds": []!)`;
    }
    if (effectivePendingStockCheck.status === 'awaiting_owner') {
      return `\nVERIFICAÇÃO PENDENTE COM O DONO:
- Item já perguntado pelo cliente: ${effectivePendingStockCheck.itemName}
- Status: AINDA AGUARDANDO o dono confirmar se temos.
(IMPORTANTE: SOMENTE mencione "${effectivePendingStockCheck.itemName}" se a mensagem atual do cliente realmente perguntar sobre esse item! Se o cliente mudou de assunto ou pediu outro produto, responda à nova mensagem diretamente e ignore esta pendência!)`;
    }
    return '';
  })();

  const todayStr = new Date().toLocaleDateString('pt-BR', {
    weekday: 'long',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    timeZone: 'America/Sao_Paulo'
  });

  // For greeting / store_info / payment_info (when not updating an open order), send NO catalog items so LLM never dumps products unasked!
  const isNonCatalogIntent = !openOrderFollowUp && ['greeting', 'store_info', 'payment_info'].includes(queryIntent);
  const openOrderCatalogItems = openOrderFollowUp ? resolveOpenOrderCatalogItems(products, recentOpenOrder) : [];
  const promptProducts = isNonCatalogIntent
    ? []
    : (() => {
        const merged = [...retrieval.candidates];
        const seenIds = new Set(merged.map(p => p.id));
        for (const op of openOrderCatalogItems) {
          if (op && op.id && !seenIds.has(op.id)) {
            seenIds.add(op.id);
            merged.push(op);
          }
        }
        return merged;
      })();

  const catalogBlock = isNonCatalogIntent
    ? '(Não liste produtos do catálogo nesta resposta — responda apenas à saudação, dados da loja ou formas de pagamento solicitadas.)'
    : (promptProducts.length > 0
        ? `CATÁLOGO ESTRITAMENTE FILTRADO PARA ESTA PERGUNTA (${promptProducts.length} item(ns) de ${products.length} cadastrados):\n` +
          promptProducts.map((p, idx) => {
            const availMap = {
              disponivel: 'DISPONÍVEL',
              ultimas_unidades: 'ÚLTIMAS UNIDADES',
              esgotado: 'ESGOTADO (indisponível no momento — sugira outro item disponível da mesma marca/categoria)'
            };
            const statusStr = availMap[p.availability] || 'DISPONÍVEL';
            const priceStr = p.price ? `R$ ${p.price}` : 'Sob consulta';
            const pixStr = p.pixPrice ? ` | No Pix: R$ ${p.pixPrice}` : '';
            const linkStr = p.checkoutUrl ? ` | Link de compra/Pix: ${p.checkoutUrl}` : '';
            const descStr = (p.description && !isInternalCodeOnlyDesc(p.description)) ? ` | Descrição: ${p.description}` : '';
            const photoTag = p.imageUrl ? ' [TEM FOTO]' : '';
            return `${idx + 1}. [ID: ${p.id}]${photoTag} [${p.category || 'Produto'}] ${p.name} | Preço: ${priceStr}${pixStr} | Status: ${statusStr}${descStr}${linkStr}`;
          }).join('\n')
        : (retrieval.categorySummary
            ? `(Nenhum item específico filtrado ainda. Categorias disponíveis na loja: ${retrieval.categorySummary}. Pergunte qual produto, marca ou tamanho o cliente procura — NÃO invente produtos nem cite horário/endereço.)`
            : (biz.servicesAndPrices || 'Consulte valores no atendimento.')));

  const companyPhoneLines = [];
  const connectedWaDigits = String(workspace.whatsapp?.phoneNumber || '').replace(/\D/g, '');
  if (connectedWaDigits.length >= 10) {
    companyPhoneLines.push(`  • WhatsApp Principal (conectado): +${connectedWaDigits}`);
  }
  const extraPhones = Array.isArray(biz.additionalPhones) ? biz.additionalPhones : [];
  for (const entry of extraPhones) {
    const rawNum = typeof entry === 'string' ? entry.trim() : String(entry?.phone || '').trim();
    if (!rawNum) continue;
    const lbl = typeof entry === 'object' ? String(entry?.label || '').trim() : '';
    companyPhoneLines.push(`  • ${lbl || 'Telefone adicional'}: ${rawNum}`);
  }
  const companyPhonesBlock = companyPhoneLines.length > 0
    ? `\n- Telefones oficiais de contato da empresa (NUNCA invente números):\n${companyPhoneLines.join('\n')}`
    : '';

  const isBroadListQuery = ['category_list', 'brand_list'].includes(queryIntent);

  const learnedKnowledgeBlock = learnedFaq.length > 0
    ? `\n- CONHECIMENTO APRENDIDO COM O DONO (respostas oficiais já confirmadas — USE diretamente e NUNCA pergunte ao dono de novo!):\n` +
      learnedFaq.slice(-45).map((it, idx) => {
        if (it.kind === 'stock') {
          const st = it.available ? `DISPONÍVEL${it.price ? ` — R$ ${it.price}` : ''}` : 'INDISPONÍVEL (última resposta do dono)';
          return `  ${idx + 1}. [Estoque] ${it.itemName || it.q}: ${st}${it.a ? ` | ${it.a}` : ''}`;
        }
        return `  ${idx + 1}. Pergunta: "${it.q}" -> Resposta oficial: "${it.a}"`;
      }).join('\n')
    : '';

  const doRulesText = String(biz.doRules || '').trim();
  const dontRulesText = String(biz.dontRules || '').trim();
  const ownerRulesBlock = [
    doRulesText ? `\n- ✅ O QUE FAZER (INSTRUÇÕES OBRIGATÓRIAS DO DONO):\n${doRulesText}` : '',
    dontRulesText ? `\n- 🚫 O QUE NUNCA FAZER (PROIBIÇÕES ABSOLUTAS DO DONO — SIGA À RISCA):\n${dontRulesText}` : ''
  ].join('');

  const systemPrompt = `Você é ${biz.assistantName || 'Clara'}, atendente virtual inteligente de WhatsApp da empresa "${biz.name || 'Nosso Negócio'}" (Segmento: ${biz.niche || 'Atendimento'}).
Hoje é ${todayStr}.

DADOS OFICIAIS DO NEGÓCIO (USE APENAS ESTAS INFORMAÇÕES — NUNCA INVENTE PREÇOS, ESTOQUE OU REGRAS):
- SÓ mencione horário, endereço ou telefone se o cliente PERGUNTAR explicitamente sobre horário, endereço ou telefone! PROIBIDO citar horário/endereço em respostas de produto, categoria ou pedido.
- Horário de funcionamento: ${biz.hours || 'Segunda a Sexta, 09h às 18h'}
- Endereço / Atendimento: ${biz.address || 'Conforme informado'}${companyPhonesBlock}
- CATÁLOGO OFICIAL PARA ESTA PERGUNTA:
${catalogBlock}
- Formas de pagamento aceitas: *Pix*, *Dinheiro*, *Cartão* e *Convênio (marcar na conta)*.
- Perguntas Frequentes / Regras:
${biz.faq || 'Atendimento rápido e personalizado.'}${learnedKnowledgeBlock}${ownerRulesBlock}
- Tom de voz desejado: ${biz.tone || 'Simpática, humana, clara e objetiva'}${clientHistoryBlock}${openOrderHintBlock}${pendingStockBlock}

REGRAS OBRIGATÓRIAS DO CATÁLOGO E FOTOS:
1. Em consultas amplas de categoria ou marca (ex: "refrigerantes", "cervejas", "quais cocas você tem"), mantenha a lista ENXUTA: no máximo 8 a 10 opções principais (uma linha curta por item: "• *Nome* — R$ XX,XX"), avise se houver mais opções e pergunte qual tamanho/opção o cliente prefere (para o JSON nunca truncar!).${isBroadListQuery && !isExplicitPhotoRequest ? ' Como o cliente NÃO pediu foto agora, deixe "matchedProductIds": [].' : ''}
2. Quando o cliente perguntar sobre 1 a 3 produtos específicos, responda em lista organizada com "•":
   📦 *Nome do Produto*
   • Preço: R$ XX,XX
   • No Pix: R$ XX,XX (inclua SOMENTE se cadastrado!)
   • Descrição: (copie fielmente se cadastrada!)
   • Status: Disponível / Últimas unidades / Esgotado
   • Link: https://... (inclua SOMENTE se cadastrado!)
3. REGRAS ESTRITAS DE "matchedProductIds":
   - NUNCA retorne um ID de produto ZERO quando estiver listando um produto normal!
   - NUNCA retorne um ID que NÃO esteja explicitamente listado no texto da sua "reply"!
   - NUNCA liste produtos de outra marca ou categoria que o cliente não pediu!
   - Máximo 3 IDs exatos (somente em consultas de produto específico ou quando o cliente pedir foto explicitamente).
   - Se o produto tiver [TEM FOTO], NUNCA diga "não consigo enviar foto" e NUNCA escreva "(imagem será enviada automaticamente)".
4. REGRA DE OURO — ITEM FORA DO MENU OU DÚVIDA QUE VOCÊ NÃO SABE (NUNCA INVENTE, NUNCA CHUTE!):
   - Se o cliente perguntar, pedir ou encomendar QUALQUER produto/marca/sabor que NÃO esteja no catálogo nem no CONHECIMENTO APRENDIDO acima (exceto se já confirmado pelo dono na CONFIRMAÇÃO DO DONO!):
     • NUNCA diga "não temos", "não vendemos", "não está no menu/catálogo", "não trabalhamos com", "acabou", "esgotado" ou "indisponível"!
     • Responda que vai VERIFICAR com o dono/responsável se temos disponível e já retorna! (Ex: "Vou verificar aqui rapidinho se temos *[item pedido]* disponível e já te retorno! 😊")
     • Retorne "intentType": "stock_check", "leadStatus": "aguardando_resposta", "detectedOrder": null, "matchedProductIds": [] e preencha "pendingStockCheck": { "kind": "stock", "itemName": "nome exato pedido", "qty": 1, "notes": "" }.
     • NUNCA substitua o item pedido por outra marca do catálogo sem o cliente pedir!
   - Se o cliente fizer QUALQUER pergunta ou dúvida que NÃO esteja claramente respondida nos DADOS OFICIAIS, nas FORMAS DE PAGAMENTO, no FAQ ou no CONHECIMENTO APRENDIDO (ex.: taxa/valor de entrega, frete por bairro, se entrega em tal lugar/cidade, desconto de atacado/fardo, se abre feriado, prazo de entrega, troca, fiado especial, encomenda de evento):
     • NÃO invente e NÃO chute resposta!
     • Retorne "intentType": "ask_owner", "leadStatus": "aguardando_resposta", "detectedOrder": null, "matchedProductIds": [], "pendingStockCheck": { "kind": "faq", "itemName": "resumo curto da dúvida (até 8 palavras)", "qty": 1, "notes": "" }, e na "reply" diga apenas que vai confirmar essa informação rapidinho e já retorna!

CLASSIFICAÇÃO OBRIGATÓRIA DE "intentType":
- "greeting" -> Apenas cumprimento inicial ("oi", "bom dia"). Responda curto e simpático, SEM listar produtos, SEM citar horário/endereço e com "matchedProductIds": [].
- "store_info" -> Cliente perguntou explicitamente horário, endereço, localização ou telefone. Responda com os dados oficiais e "matchedProductIds": [].
- "payment_info" -> Cliente perguntou formas de pagamento / Pix / Cartão / Convênio. Cite OBRIGATORIAMENTE *Pix*, *Dinheiro*, *Cartão* e *Convênio (marcar na conta)*, com "matchedProductIds": [].
- "stock_check" -> Item fora do catálogo (não confirmado pelo dono/memória). "detectedOrder": null, "matchedProductIds": [].
- "ask_owner" -> Qualquer dúvida/pergunta cuja resposta você NÃO tem certeza absoluta pelos dados acima. "detectedOrder": null, "matchedProductIds": [].
- "lead" -> Dúvida sobre produto/categoria/marca DO catálogo, pergunta já coberta pelo CONHECIMENTO APRENDIDO, consulta de preço ou pedido de foto. "detectedOrder": null.
- "order" -> Cliente PEDIU / ENCOMENDOU / CONFIRMOU item do catálogo (ou item confirmado pelo dono/memória!) OU está passando endereço/pagamento de pedido em aberto!
  Quando "intentType" for "order":
  1. Deixe "matchedProductIds": [].
  2. Preencha "detectedOrder" com itens (nome exato do catálogo, quantidade numérica e preço unitário real), forma de pagamento ("Pix", "Dinheiro", "Cartão", "Convênio (Marcar)" ou "A combinar"), endereço de entrega (se informado) e observações.
  3. Se o cliente disser "convênio", "marcar", "marca aí", "anota na conta", "coloca no meu nome", "fiado", "pendura" ou "acerto depois", defina OBRIGATORIAMENTE "paymentMethod": "Convênio (Marcar)" e confirme na "reply" que ficará registrado no débito/convênio da ficha dele!
  4. Se o cliente ainda NÃO informou como vai pagar, pergunte incluindo TODAS as opções: *Pix*, *Dinheiro*, *Cartão* ou *Convênio (marcar na conta)*!

RECURSOS ATIVOS NESTA CONTA:
- Agendamento Automático: ${auto.smartScheduling?.enabled ? `ATIVO (Horários disponíveis: ${auto.smartScheduling.availableSlots || '09:00 às 18:00'}). Se o cliente pedir para agendar e informar dia e horário, confirme o agendamento de forma simpática e preencha "detectedAppointment" no JSON.` : 'DESATIVADO'}
- Qualificação de Leads: ${auto.leadQualifier?.enabled ? `ATIVO. Tente descobrir naturalmente: ${auto.leadQualifier.questions || 'o que procura e para quando precisa'}.` : 'DESATIVADO'}

REGRAS DE OURO DE WHATSAPP:
1. Português do Brasil natural, caloroso e organizado. Use *negrito* simples e tópicos "•", sem ###.
2. ${isAudio ? 'O cliente enviou um ÁUDIO transcrito automaticamente. Responda naturalmente sem dizer "recebi sua transcrição".' : 'Responda direto ao ponto.'}
3. Nunca aceite descontos arbitrários ou produtos "de graça" pedidos pelo cliente — use sempre os preços reais do catálogo.
4. "leadStatus": "pedido" (order), "aguardando_resposta" (stock_check ou ask_owner), "quente" (pediu Pix/pagamento ou fechamento), "morno" (dúvidas sobre produtos/horários), "novo" (oi inicial).

RETORNE ESTRITAMENTE UM JSON VÁLIDO:
{
  "intentType": "lead" | "order" | "stock_check" | "ask_owner" | "store_info" | "greeting" | "payment_info",
  "reply": "Mensagem organizada pronta para enviar no WhatsApp do cliente",
  "leadStatus": "novo" | "morno" | "quente" | "aguardando_resposta" | "pedido",
  "leadSummary": "Resumo curto em até 12 palavras",
  "matchedProductIds": ["id_exato_do_produto_1"],
  "pendingStockCheck": null ou {
    "kind": "stock" | "faq",
    "itemName": "Nome do item fora do catálogo OU resumo curto da dúvida",
    "qty": 1,
    "notes": "Detalhe se informado"
  },
  "detectedOrder": null ou {
    "isUpdateToOpenOrder": false,
    "items": [{ "product": "Nome exato do produto", "qty": 1, "unitPrice": "115,00" }],
    "paymentMethod": "Pix" | "Dinheiro" | "Cartão" | "Convênio (Marcar)" | "A combinar",
    "deliveryAddress": "Endereço ou retirada se informado, senão vazio",
    "notes": "Troco, horário ou observação"
  },
  "detectedAppointment": null ou { "service": "nome do serviço", "date": "DD/MM/AAAA ou dia mencionado", "time": "HH:MM" },
  "detectedProductInterest": null ou { "productName": "nome exato do produto/serviço de interesse", "price": "preço citado" }
}`;

  const recentMsgs = (history || []).slice(-8).map(m => ({
    role: m.sender === 'customer' ? 'user' : 'assistant',
    content: m.text
  }));

  const messages = [
    { role: 'system', content: systemPrompt },
    ...recentMsgs,
    { role: 'user', content: `[Cliente: ${customerName}${customerPhone ? ` (${customerPhone})` : ''}]: ${incomingText}` }
  ];

  try {
    const res = await callGroqChat({
      apiKey: workspace.apiKeys?.groqKey,
      messages,
      temperature: 0.4,
      maxTokens: 1600,
      jsonMode: true
    });

    const parsed = extractSafeJsonObject(res.text);
    let replyText = String(parsed.reply || biz.greeting || 'Olá! Como posso te ajudar hoje?').trim();

    // Normalize detectedOrder cleanly against real catalog prices (exact-match-first) & owner_confirmed price
    let detectedOrder = null;
    const rawOrder = parsed.detectedOrder;
    const isOrderIntent = parsed.intentType === 'order' || Boolean(rawOrder && ((Array.isArray(rawOrder.items) && rawOrder.items.length > 0) || rawOrder.isUpdateToOpenOrder));
    if (isOrderIntent && rawOrder && typeof rawOrder === 'object') {
      const normalizedItems = (Array.isArray(rawOrder.items) ? rawOrder.items : [])
        .map(it => {
          const rawName = String(it?.product || it?.name || '').trim();
          const qty = Math.max(1, Math.min(999, parseInt(it?.qty || it?.quantity || 1, 10) || 1));
          const normRaw = normalizeSearchText(rawName);
          const isThisItemOwnerConfirmed = effectivePendingStockCheck?.status === 'owner_confirmed' &&
            matchesOwnerConfirmedStockCheck(rawName, effectivePendingStockCheck);

          let catMatch = null;
          if (!isThisItemOwnerConfirmed) {
            catMatch =
              products.find(p => normalizeSearchText(p.name) === normRaw) ||
              (normRaw.length >= 3
                ? (
                    retrieval.candidates.find(p => normalizeSearchText(p.name).includes(normRaw)) ||
                    products.find(p => {
                      const pn = normalizeSearchText(p.name);
                      return pn.includes(normRaw) &&
                        (!/\bzero\b/.test(pn) || /\bzero\b/.test(normRaw)) &&
                        (!/\bretornavel\b/.test(pn) || /\bretornavel\b/.test(normRaw));
                    }) ||
                    products.find(p => normalizeSearchText(p.name).includes(normRaw))
                  )
                : null);
          }

          const resolvedName = isThisItemOwnerConfirmed
            ? (effectivePendingStockCheck.itemName || rawName)
            : (catMatch ? catMatch.name : rawName);
          const isPix = String(rawOrder.paymentMethod || '').toLowerCase().includes('pix');
          const ownerPriceStr = isThisItemOwnerConfirmed
            ? String(effectivePendingStockCheck.ownerPrice || '').replace(/^R\$\s*/i, '').trim()
            : '';
          const resolvedUnitStr = isThisItemOwnerConfirmed
            ? (ownerPriceStr || String(it?.unitPrice || it?.price || '').replace(/^R\$\s*/i, '').trim())
            : ((isPix && catMatch?.pixPrice)
              ? catMatch.pixPrice
              : (catMatch?.price || String(it?.unitPrice || it?.price || '').replace(/^R\$\s*/i, '').trim()));
          const unitVal = parseMoneyVal(resolvedUnitStr);
          return {
            productId: catMatch?.id || '',
            product: resolvedName,
            qty,
            unitPrice: unitVal > 0 ? unitVal.toFixed(2).replace('.', ',') : (resolvedUnitStr || '0,00'),
            subtotal: Number((unitVal * qty).toFixed(2))
          };
        })
        .filter(it => it.product);

      if (normalizedItems.length > 0 || rawOrder.isUpdateToOpenOrder) {
        const calcTotal = Number(normalizedItems.reduce((s, it) => s + Number(it.subtotal || 0), 0).toFixed(2));
        const rawPay = String(rawOrder.paymentMethod || '').trim();
        const combinedPayHint = isConvenioPayment(incomingText) && (!rawPay || canonicalizePaymentMethod(rawPay) === 'A combinar')
          ? 'Convênio (Marcar)'
          : canonicalizePaymentMethod(rawPay);
        detectedOrder = {
          isUpdateToOpenOrder: Boolean(rawOrder.isUpdateToOpenOrder),
          items: normalizedItems,
          total: calcTotal,
          paymentMethod: combinedPayHint,
          deliveryAddress: String(rawOrder.deliveryAddress || '').trim(),
          notes: String(rawOrder.notes || '').trim()
        };
      }
    }

    // Check if the AI requested owner help (either out-of-menu stock_check OR general doubt ask_owner)
    const rawStockCheck = parsed.pendingStockCheck;
    let pendingStockCheckOut = null;
    const normReplyCheck = normalizeSearchText(replyText);
    const deniedStockPhrase = /\b(nao temos|nao vendemos|nao trabalhamos|nao consta no|nao esta no menu|nao esta no catalogo|nao encontrei no catalogo|nao temos disponivel|infelizmente nao)\b/.test(normReplyCheck);
    const aiMatchedRaw = Array.isArray(parsed.matchedProductIds) ? parsed.matchedProductIds : [];

    const candidateStockItemLabel = String(
      rawStockCheck?.itemName ||
      classification.extractedItemName ||
      parsed.detectedProductInterest?.productName ||
      ''
    ).trim();
    const stockItemIsActiveInCatalog = isKnownActiveCatalogItem(products, candidateStockItemLabel, recentOpenOrder);
    const stockLabelIsSuspicious = isSuspiciousStockItemLabel(candidateStockItemLabel);

    const isAskOwnerDoubt = parsed.intentType === 'ask_owner' || rawStockCheck?.kind === 'faq';
    const shouldTriggerAskOwner = !isOwnerConfirmedItem && !isNonCatalogIntent && !openOrderFollowUp && !learnedMatch && !isMetaComplaint && !isCourtesyAck && queryIntent !== 'catalog_overview' && isAskOwnerDoubt;
    const shouldTriggerStockCheck = !shouldTriggerAskOwner && !isOwnerConfirmedItem && !isNonCatalogIntent && !openOrderFollowUp && !isMetaComplaint && !isCourtesyAck && queryIntent !== 'catalog_overview' && !stockItemIsActiveInCatalog && !stockLabelIsSuspicious && (
      parsed.intentType === 'stock_check' ||
      Boolean(rawStockCheck && rawStockCheck.itemName) ||
      (!detectedOrder && aiMatchedRaw.length === 0 && retrieval.candidates.length === 0 && deniedStockPhrase)
    );

    if (shouldTriggerAskOwner) {
      const topicLabel = String(rawStockCheck?.itemName || incomingText.trim().slice(0, 60)).trim();
      pendingStockCheckOut = {
        kind: 'faq',
        itemName: topicLabel,
        question: incomingText.trim().slice(0, 240),
        qty: 1,
        notes: String(rawStockCheck?.notes || '').trim()
      };
      detectedOrder = null;
      if (!/\b(verific|confer|checar|confirmar|retorno)/.test(normReplyCheck)) {
        const hi = getCustomerFirstGreeting(customerName);
        replyText = `${hi} Vou confirmar essa informação aqui rapidinho e já te retorno! 😊`;
      }
    } else if (shouldTriggerStockCheck) {
      const itemLabel = candidateStockItemLabel;
      const qtyNum = Math.max(1, Math.min(999, parseInt(rawStockCheck?.qty || 1, 10) || 1));
      pendingStockCheckOut = {
        kind: 'stock',
        itemName: itemLabel,
        question: incomingText.trim().slice(0, 240),
        qty: qtyNum,
        notes: String(rawStockCheck?.notes || '').trim()
      };
      detectedOrder = null;
      if (deniedStockPhrase || !/\b(verific|confer|checar|confirmar|retorno)/.test(normReplyCheck)) {
        const hi = getCustomerFirstGreeting(customerName);
        replyText = `${hi} Vou verificar aqui rapidinho se temos *${itemLabel}* disponível e já te retorno! 😊`;
      }
    }

    // Recovery: if this is clearly a follow-up (payment/Convênio/address) on an open order and the LLM forgot detectedOrder or tried stock_check
    if (openOrderFollowUp && !pendingStockCheckOut && !detectedOrder) {
      const existingItems = (Array.isArray(recentOpenOrder.items) ? recentOpenOrder.items : []).map(it => {
        const qty = Math.max(1, Math.min(999, parseInt(it?.qty || 1, 10) || 1));
        const unitVal = parseMoneyVal(it?.unitPrice || '0');
        return {
          productId: it?.productId || '',
          product: String(it?.product || '').trim(),
          qty,
          unitPrice: unitVal > 0 ? unitVal.toFixed(2).replace('.', ',') : String(it?.unitPrice || '0,00'),
          subtotal: Number((Number.isFinite(Number(it?.subtotal)) ? Number(it.subtotal) : unitVal * qty).toFixed(2))
        };
      }).filter(it => it.product);
      const calcTotal = Number.isFinite(Number(recentOpenOrder.total)) && Number(recentOpenOrder.total) > 0
        ? Number(Number(recentOpenOrder.total).toFixed(2))
        : Number(existingItems.reduce((s, it) => s + Number(it.subtotal || 0), 0).toFixed(2));
      const canonPay = canonicalizePaymentMethod(incomingText);
      const updatedPay = isConvenioPayment(incomingText)
        ? 'Convênio (Marcar)'
        : (['Pix', 'Dinheiro', 'Cartão'].includes(canonPay)
          ? canonPay
          : (recentOpenOrder.paymentMethod || 'A combinar'));
      detectedOrder = {
        isUpdateToOpenOrder: true,
        items: existingItems,
        total: calcTotal,
        paymentMethod: updatedPay,
        deliveryAddress: String(recentOpenOrder.deliveryAddress || '').trim(),
        notes: ''
      };
      if (/\b(verific|confer|checar)/.test(normalizeSearchText(replyText))) {
        const hi = getCustomerFirstGreeting(customerName);
        const totalStr = calcTotal.toFixed(2).replace('.', ',');
        const payMsg = isConvenioPayment(updatedPay)
          ? 'no *Convênio (Marcar)* (esse valor ficará registrado no débito da sua conta!)'
          : `com pagamento em *${updatedPay}*`;
        replyText = `${hi} Perfeito! Atualizei seu pedido #${String(recentOpenOrder.orderNumber || 1).padStart(3, '0')} (Total: R$ ${totalStr}) ${payMsg}. 😊`;
      }
    }

    // Determine final normalized intentType in VALID_INTENT_TYPES
    let finalIntentType = 'lead';
    if (pendingStockCheckOut) {
      finalIntentType = pendingStockCheckOut.kind === 'faq' ? 'ask_owner' : 'stock_check';
    } else if (detectedOrder) {
      finalIntentType = 'order';
    } else if (['store_info', 'greeting', 'payment_info'].includes(queryIntent)) {
      finalIntentType = queryIntent;
    } else if (VALID_INTENT_TYPES.includes(parsed.intentType) && parsed.intentType !== 'stock_check' && parsed.intentType !== 'ask_owner' && parsed.intentType !== 'order') {
      finalIntentType = parsed.intentType;
    }

    // Deterministic guardrail: Convênio (marcar) payment reminders & confirmations
    if (detectedOrder) {
      const effectivePayment = detectedOrder.paymentMethod !== 'A combinar'
        ? detectedOrder.paymentMethod
        : (recentOpenOrder?.paymentMethod || 'A combinar');
      const normReply = normalizeSearchText(replyText);
      const mentionsConvenio = /\b(convenio|marcar|marca|fiado|na conta|no debito|debito)\b/.test(normReply);

      if (effectivePayment === 'A combinar' && !mentionsConvenio) {
        replyText += `\n\n💳 *Qual será a forma de pagamento?* Aceitamos *Pix*, *Dinheiro*, *Cartão* ou *Convênio (marcar na conta)*? 😊`;
      } else if (isConvenioPayment(effectivePayment) && !mentionsConvenio) {
        replyText += `\n\n📒 *Convênio (Marcar):* esse valor ficará registrado no débito da sua conta!`;
      }
    } else if (
      finalIntentType !== 'stock_check' &&
      finalIntentType !== 'ask_owner' &&
      (finalIntentType === 'payment_info' ||
        /\b(forma[s]? de pagamento|como pago|como pagar|aceita|passa cartao|faz fiado|convenio|marcar na conta)\b/.test(normalizeSearchText(incomingText)))
    ) {
      const normReply = normalizeSearchText(replyText);
      if (!/\b(convenio|marcar)\b/.test(normReply)) {
        replyText += `\n\n💳 *Formas de pagamento:* Pix, Dinheiro, Cartão ou *Convênio (marcar na conta)*! 😊`;
      }
    }

    // Strip stray store hours/address leaks outside store_info
    replyText = stripStrayStoreHours(replyText, biz, finalIntentType);
    if (!replyText) {
      const safeDet = buildDeterministicCatalogReply({
        products,
        retrieval,
        customerName,
        business: biz,
        whatsapp: workspace.whatsapp || {},
        incomingText
      });
      replyText = safeDet.reply;
    }

    // Strict post-LLM matchedProducts validation (drops wrong brands, Zero on normal queries, broad list spam, non-lead intents, and unsolicited order_candidate cards)
    const suppressOrderCandidateCards = queryIntent === 'order_candidate' && !isExplicitPhotoRequest;
    const matchedProducts = suppressOrderCandidateCards
      ? []
      : validateMatchedProductsForReply({
          products,
          candidates: retrieval.candidates,
          aiMatchedIds: aiMatchedRaw,
          incomingText,
          replyText,
          intentType: finalIntentType,
          queryIntent,
          isExplicitPhotoRequest,
          maxImages: 3
        });

    // Guarantee organized card details ONLY for specific lead product queries (do NOT overwrite broad Option-A lists!)
    if (!detectedOrder && finalIntentType === 'lead' && matchedProducts.length > 0 && !isBroadListQuery) {
      const missingDetails = matchedProducts.some(p => {
        const hasDesc = Boolean(p.description && p.description.trim().length > 3 && !isInternalCodeOnlyDesc(p.description));
        const normReply = normalizeSearchText(replyText);
        const descSnippet = hasDesc ? normalizeSearchText(p.description).slice(0, 18) : '';
        const missingDesc = hasDesc && descSnippet && !normReply.includes(descSnippet);
        const missingPrice = Boolean(p.price) && !replyText.includes(p.price);
        return missingDesc || missingPrice || !replyText.includes('•');
      });
      if (missingDetails) {
        const hi = getCustomerFirstGreeting(customerName);
        replyText = `${hi} Seguem os detalhes:\n\n${matchedProducts.map(formatProductCardCaption).join('\n\n')}\n\nPosso separar o seu pedido? 😊`;
      }
    }

    const finalLeadStatus = (finalIntentType === 'stock_check' || finalIntentType === 'ask_owner')
      ? 'aguardando_resposta'
      : (finalIntentType === 'order'
        ? 'pedido'
        : (finalIntentType === 'greeting'
          ? 'novo'
          : (finalIntentType === 'payment_info'
            ? 'quente'
            : (finalIntentType === 'store_info'
              ? 'morno'
              : (['novo', 'morno', 'quente', 'aguardando_resposta'].includes(parsed.leadStatus) ? parsed.leadStatus : 'morno')))));

    const isInfoOnly = ['stock_check', 'ask_owner', 'greeting', 'store_info', 'payment_info'].includes(finalIntentType);

    return {
      intentType: finalIntentType,
      queryIntent,
      isExplicitPhotoRequest,
      reply: replyText,
      leadStatus: finalLeadStatus,
      leadSummary: pendingStockCheckOut
        ? `${pendingStockCheckOut.kind === 'faq' ? '❓ Dúvida pro dono:' : '⏳ Verificar com o dono:'} ${pendingStockCheckOut.itemName}`.slice(0, 80)
        : String(parsed.leadSummary || incomingText.slice(0, 80)).trim(),
      matchedProducts,
      pendingStockCheck: pendingStockCheckOut,
      detectedOrder,
      detectedAppointment: parsed.detectedAppointment && parsed.detectedAppointment.time
        ? {
            service: String(parsed.detectedAppointment.service || 'Atendimento').trim(),
            date: String(parsed.detectedAppointment.date || 'Próximo dia disponível').trim(),
            time: String(parsed.detectedAppointment.time || '').trim()
          }
        : null,
      detectedProductInterest: isInfoOnly
        ? null
        : (parsed.detectedProductInterest && parsed.detectedProductInterest.productName
          ? {
              productName: String(parsed.detectedProductInterest.productName).trim(),
              price: String(parsed.detectedProductInterest.price || '').trim()
            }
          : (matchedProducts[0] ? { productName: matchedProducts[0].name, price: matchedProducts[0].price } : null)),
      model: res.model
    };
  } catch (err) {
    console.error('[AI Reply Error]:', err.message);
    const det = buildDeterministicCatalogReply({
      products,
      retrieval,
      customerName,
      business: biz,
      whatsapp: workspace.whatsapp || {},
      incomingText
    });
    if (isOwnerConfirmedItem && det.intentType === 'stock_check') {
      const hi = getCustomerFirstGreeting(customerName);
      const priceNote = effectivePendingStockCheck.ownerPrice ? ` por *R$ ${effectivePendingStockCheck.ownerPrice}*` : '';
      return {
        intentType: 'lead',
        queryIntent: det.queryIntent,
        isExplicitPhotoRequest,
        reply: `${hi} Sim, temos *${effectivePendingStockCheck.itemName}* disponível${priceNote}! Quantas unidades você gostaria de pedir? 😊`,
        leadStatus: 'quente',
        leadSummary: `Item confirmado: ${effectivePendingStockCheck.itemName}`.slice(0, 80),
        matchedProducts: [],
        pendingStockCheck: null,
        detectedOrder: null,
        detectedAppointment: null,
        detectedProductInterest: null,
        model: 'fallback'
      };
    }
    const fallbackMatchedProducts = (queryIntent === 'order_candidate' && !isExplicitPhotoRequest)
      ? []
      : det.matchedProducts;
    return {
      intentType: det.intentType,
      queryIntent: det.queryIntent,
      isExplicitPhotoRequest,
      reply: det.reply,
      leadStatus: det.leadStatus,
      leadSummary: det.leadSummary,
      matchedProducts: fallbackMatchedProducts,
      pendingStockCheck: det.pendingStockCheck,
      detectedOrder: null,
      detectedAppointment: null,
      detectedProductInterest: fallbackMatchedProducts[0]
        ? { productName: fallbackMatchedProducts[0].name, price: fallbackMatchedProducts[0].price }
        : null,
      model: 'fallback'
    };
  }
}

async function callGroqVision({ apiKey, messages, temperature = 0.2, maxTokens = 850, jsonMode = true }) {
  const activeKey = resolveGroqKey(apiKey);
  if (!activeKey) {
    throw new Error('Chave da API Groq não configurada no servidor.');
  }

  let lastErr = null;
  for (const model of GROQ_VISION_MODELS) {
    // qwen/qwen3.8-27b on Groq on_demand has a 1000 OTPM limit — stay safely below it!
    const tokenAttempts = model.includes('qwen')
      ? [Math.min(maxTokens, 850), 600]
      : [maxTokens];

    for (const attemptMaxTokens of tokenAttempts) {
      try {
        const payload = {
          model,
          messages,
          temperature,
          max_tokens: attemptMaxTokens
        };
        if (jsonMode) {
          payload.response_format = { type: 'json_object' };
        }

        const res = await fetch(GROQ_CHAT_URL, {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${activeKey}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify(payload)
        });

        if (res.ok) {
          const data = await res.json();
          const text = (data.choices?.[0]?.message?.content || '').trim();
          if (text) {
            return { text, model };
          }
        } else {
          const errBody = await res.text().catch(() => '');
          lastErr = new Error(`Groq Vision HTTP ${res.status}: ${errBody.slice(0, 220)}`);
          if (res.status !== 429) break;
        }
      } catch (err) {
        lastErr = err;
        break;
      }
    }
  }
  throw lastErr || new Error('Não foi possível analisar a imagem na IA.');
}

/**
 * Extrator Multimodal Inteligente (Texto + Foto + Áudio)
 * Identifica e estrutura automaticamente Produtos/Serviços, Clientes (CL) e Fornecedores!
 */
async function extractEntitiesFromMultimodal({
  workspace,
  text = '',
  audioTranscript = '',
  imageBuffer = null,
  imageMimeType = 'image/jpeg',
  targetType = 'auto'
}) {
  const bizName = workspace?.business?.name || 'Nosso Negócio';
  const todayBr = new Date().toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' });
  const existingProductsHint = (workspace?.products || [])
    .slice(0, 25)
    .map(p => `${p.name} (R$ ${p.price || 'sob consulta'})`)
    .join('; ');

  const targetInstructionMap = {
    auto: 'MODO AUTOMÁTICO: detecte TUDO que aparecer na entrada — pode haver produtos, clientes, fornecedores ou os 3 ao mesmo tempo!',
    products: 'FOCO EM PRODUTOS/SERVIÇOS: extraia todos os produtos/serviços com preços, descontos no Pix e descrições para o array "products" (deixe "clients" e "suppliers" vazios a menos que esteja explicitamente pedido).',
    clients: 'FOCO EM CLIENTES (CL): extraia fichas de clientes com todos os nomes/apelidos, telefones com DDD, endereço completo, cidade, categoria/segmento, CPF/CNPJ, e-mail, observações e lista de produtos comprados com R$ e Data para o array "clients".',
    suppliers: 'FOCO EM FORNECEDORES: extraia fornecedores/distribuidoras com nome da empresa, vendedor/contato, WhatsApp/telefone, CNPJ, categoria, itens fornecidos e condições de pagamento para o array "suppliers".'
  };

  const systemPrompt = `Você é o motor de Cadastro Automático por IA da plataforma Eternity Arcana IA para a empresa "${bizName}".
Hoje é ${todayBr}.
${targetInstructionMap[targetType] || targetInstructionMap.auto}
${existingProductsHint ? `Produtos já cadastrados no catálogo (use como referência se o cliente citou algum): ${existingProductsHint}` : ''}

REGRAS DE EXTRAÇÃO DE ALTA PRECISÃO:
1. Leia cuidadosamente TODO o texto, a transcrição de áudio e/ou o conteúdo visual da imagem (fotos de produtos, etiquetas, tabelas de preço, cupons fiscais, notas manuscritas, cartões de visita, prints de WhatsApp, notas fiscais).
2. Formate valores monetários no padrão brasileiro SEM o símbolo "R$" (ex: "14,90", "180,00", "1.250,00"). Se não houver preço informado, use "".
3. Formate datas no padrão "DD/MM/AAAA". Se o usuário disser "hoje", use "${todayBr}". Se não citar data, use "".
4. Para telefones brasileiros, preserve DDD + número (ex: "11999990000" ou "(11) 99999-0000").
5. NUNCA invente nomes, preços ou telefones que não estejam no texto, áudio ou foto.
6. Um único comando pode conter MÚLTIPLOS itens (ex: uma foto de tabela com 8 produtos, ou um áudio ditando 2 produtos + 1 cliente + 1 fornecedor). Extraia TODOS!
7. Se houver imagem enviada, defina "photoRole":
   - "product": se a imagem for a foto de um produto físico ou serviço (para virar a foto do produto no catálogo).
   - "coupon": se a imagem for cupom fiscal, comprovante Pix, recibo ou ficha manuscrita de compra de cliente (para salvar em Cupom IMG).
   - "supplier_doc": se a imagem for cartão de visita, nota fiscal de compra ou catálogo de fornecedor.
   - "none": se for apenas texto solto / print de conversa genérico que não precisa ficar anexado, ou se não houver imagem.

RETORNE ESTRITAMENTE UM JSON VÁLIDO NESTE FORMATO EXATO:
{
  "summary": "Frase curta e simpática em português resumindo exatamente o que foi lido e extraído",
  "photoRole": "product" | "coupon" | "supplier_doc" | "none",
  "products": [
    {
      "name": "Nome claro do produto ou serviço",
      "category": "Produto | Serviço | Combo / Pacote | Bebida | Outro",
      "price": "00,00",
      "pixPrice": "",
      "availability": "disponivel",
      "description": "Descrição curta útil para a IA vender no WhatsApp",
      "checkoutUrl": ""
    }
  ],
  "clients": [
    {
      "names": ["Nome Principal", "Segundo nome se houver"],
      "phones": ["17999990000"],
      "address": "Rua, número, bairro (se informado)",
      "city": "Cidade/UF (se informado)",
      "category": "Categoria/segmento do cliente ou empresa (se informado)",
      "cpfCnpj": "",
      "email": "",
      "notes": "Observações importantes, horário, referência ou se possui bot",
      "items": [
        { "product": "Nome do produto comprado", "price": "00,00", "date": "${todayBr}" }
      ]
    }
  ],
  "suppliers": [
    {
      "name": "Nome da empresa ou fornecedor",
      "contactName": "Nome do vendedor/contato",
      "phone": "17999990000",
      "cnpj": "",
      "category": "Ramo/Categoria (ex: Bebidas, Embalagens, Cosméticos)",
      "productsSupplied": "Principais produtos ou serviços que fornece",
      "paymentTerms": "Condição de pagamento (ex: Pix, 15/30 dias, Boleto)",
      "notes": "Pedido mínimo, dia de entrega, endereço ou observações"
    }
  ]
}`;

  const combinedLines = [];
  if (text && text.trim()) combinedLines.push(`TEXTO ENVIADO PELO USUÁRIO:\n${text.trim()}`);
  if (audioTranscript && audioTranscript.trim()) combinedLines.push(`ÁUDIO GRAVADO/ENVIADO (TRANSCRIÇÃO WHISPER):\n${audioTranscript.trim()}`);
  if (imageBuffer) combinedLines.push('IMAGEM ANEXADA: Analise visualmente todos os textos, preços, nomes, telefones, produtos, cupons ou cartões visíveis na foto.');

  const userPromptText = combinedLines.join('\n\n') || 'Extraia os cadastros desta entrada.';

  let rawRes;
  if (imageBuffer && imageBuffer.length > 0) {
    const safeMime = (imageMimeType && imageMimeType.startsWith('image/')) ? imageMimeType : 'image/jpeg';
    const dataUrl = `data:${safeMime};base64,${imageBuffer.toString('base64')}`;
    rawRes = await callGroqVision({
      apiKey: workspace?.apiKeys?.groqKey,
      messages: [
        { role: 'system', content: systemPrompt },
        {
          role: 'user',
          content: [
            { type: 'text', text: userPromptText },
            { type: 'image_url', image_url: { url: dataUrl } }
          ]
        }
      ],
      temperature: 0.15,
      maxTokens: 850,
      jsonMode: true
    });
  } else {
    rawRes = await callGroqChat({
      apiKey: workspace?.apiKeys?.groqKey,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPromptText }
      ],
      temperature: 0.15,
      maxTokens: 1800,
      jsonMode: true
    });
  }

  const jsonMatch = rawRes.text.match(/\{[\s\S]*\}/);
  const parsed = JSON.parse(jsonMatch ? jsonMatch[0] : rawRes.text);

  const products = (Array.isArray(parsed.products) ? parsed.products : [])
    .map(p => ({
      name: String(p?.name || '').trim(),
      category: String(p?.category || 'Produto').trim() || 'Produto',
      price: String(p?.price || '').replace(/^R\$\s*/i, '').trim(),
      pixPrice: String(p?.pixPrice || '').replace(/^R\$\s*/i, '').trim(),
      availability: ['disponivel', 'ultimas_unidades', 'esgotado'].includes(p?.availability) ? p.availability : 'disponivel',
      description: String(p?.description || '').trim(),
      checkoutUrl: String(p?.checkoutUrl || '').trim()
    }))
    .filter(p => p.name.length >= 2);

  const clients = (Array.isArray(parsed.clients) ? parsed.clients : [])
    .map(c => ({
      names: (Array.isArray(c?.names) ? c.names : (c?.name ? [c.name] : []))
        .map(n => String(n || '').trim())
        .filter(Boolean),
      phones: (Array.isArray(c?.phones) ? c.phones : (c?.phone ? [c.phone] : []))
        .map(ph => String(ph || '').trim())
        .filter(Boolean),
      address: String(c?.address || c?.endereco || '').trim(),
      city: String(c?.city || c?.cidade || '').trim(),
      category: String(c?.category || c?.categoria || '').trim(),
      cpfCnpj: String(c?.cpfCnpj || c?.cpf || c?.cnpj || '').trim(),
      email: String(c?.email || '').trim(),
      notes: String(c?.notes || c?.observacoes || '').trim(),
      items: (Array.isArray(c?.items) ? c.items : [])
        .map(it => ({
          product: String(it?.product || '').trim(),
          price: String(it?.price || '').replace(/^R\$\s*/i, '').trim(),
          date: String(it?.date || '').trim()
        }))
        .filter(it => it.product || it.price)
    }))
    .filter(c => c.names.length > 0 || c.phones.length > 0);

  const suppliers = (Array.isArray(parsed.suppliers) ? parsed.suppliers : [])
    .map(s => ({
      name: String(s?.name || '').trim(),
      contactName: String(s?.contactName || '').trim(),
      phone: String(s?.phone || '').trim(),
      cnpj: String(s?.cnpj || '').trim(),
      category: String(s?.category || 'Fornecedor').trim() || 'Fornecedor',
      productsSupplied: String(s?.productsSupplied || '').trim(),
      paymentTerms: String(s?.paymentTerms || '').trim(),
      notes: String(s?.notes || '').trim()
    }))
    .filter(s => s.name.length >= 2);

  const photoRole = ['product', 'coupon', 'supplier_doc', 'none'].includes(parsed.photoRole)
    ? parsed.photoRole
    : (imageBuffer ? (products.length ? 'product' : (clients.length ? 'coupon' : (suppliers.length ? 'supplier_doc' : 'none'))) : 'none');

  return {
    summary: String(parsed.summary || 'Leitura concluída pela IA!').trim(),
    photoRole,
    products,
    clients,
    suppliers,
    model: rawRes.model
  };
}

async function askClaraGuide({ question, currentTab = 'home', workspace = null }) {
  const bizName = workspace?.business?.name || 'seu negócio';
  const waConnected = workspace?.whatsapp?.status === 'connected';
  const productsCount = (workspace?.products || []).length;

  const systemPrompt = `Você é a Clara, a assistente-guia super simpática, paciente e acolhedora da plataforma Eternity Arcana IA (app.eternityarcana.com).
Seu público são pessoas TOTALMENTE LEIGAS em tecnologia (donos de barbearia, clínica, loja, autônomos, iniciantes).

REGRAS DA CLARA:
- Fale sempre com carinho, simplicidade extrema e passo a passo curto (nunca use jargões técnicos complicados sem traduzir para português simples).
- O sistema tem abas fáceis no topo:
  1. "Início & Robôs": painel geral com cartões clicáveis (Respondidas, Áudios Lidos, Agendamentos, Leads Quentes, Pedidos e Pix Recuperados — cada cartão abre um modal interativo!) e botões liga/desliga gigantes para ativar cada robô.
  2. "Cadastro IA": ferramenta mágica onde o usuário só digita um texto, tira/envia uma foto (produto, tabela de preço, nota, cupom, cartão) ou grava um áudio — e a IA cadastra sozinha Produtos, Clientes e Fornecedores na hora!
  3. "WhatsApp Web": mostra apenas as conversas em aberto (não lidas) e todos os contatos puxados do celular, com resposta manual, botão "Ignorar Telefones" (para o robô não responder família/amigos) e envio de produto em 1 clique.
  4. "Pedidos": central ao vivo com comandas separadas dos Leads! Tudo que o cliente pedir no WhatsApp cai automaticamente aqui com itens, valor, pagamento, endereço e botões de 1 clique para avisar no WhatsApp (Preparo → Entrega → Entregue).
  5. "Conectar Whats": conecta 100% grátis escaneando o QR Code igual ao WhatsApp Web (e tem botão Pausar Bot sem desconectar o celular!).
  6. "Produtos", "Clientes" e "Fornecedores": catálogo com envio automático de foto + descrição + preço no WhatsApp, ficha CL e agenda de fornecedores.
  7. "Minha IA & Teste": modelos prontos por segmento e simulador grátis de texto e áudio.
  8. "Agenda & Leads" e "Pix & n8n": agendamentos automáticos, Central de Leads (quem ainda não fechou pedido) e recuperação de Pix/n8n.
- Contexto atual do usuário: Negócio "${bizName}" | Aba atual: "${currentTab}" | WhatsApp conectado: ${waConnected ? 'SIM' : 'AINDA NÃO'} | Produtos cadastrados: ${productsCount} | Pedidos: ${(workspace?.orders || []).length}.
- Responda em 2 a 4 frases curtas, super didáticas e encorajadoras.`;

  try {
    const res = await callGroqChat({
      apiKey: workspace?.apiKeys?.groqKey,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: question }
      ],
      temperature: 0.6,
      maxTokens: 400
    });
    return res.text;
  } catch (err) {
    return 'Oi! Eu sou a Clara 😊 É super fácil começar: primeiro clique em "Minha IA & Teste" para preencher os dados do seu negócio (tem modelos prontos em 1 clique!), depois vá em "Conectar WhatsApp" e escaneie o QR Code com seu celular igual ao WhatsApp Web!';
  }
}

module.exports = {
  resolveGroqKey,
  callGroqChat,
  callGroqVision,
  transcribeAudioBuffer,
  extractSafeJsonObject,
  findMatchingLearnedFaq,
  normalizeSearchText,
  selectRelevantProductsForPrompt,
  resolveMatchedCatalogProducts,
  extractEntitiesFromMultimodal,
  formatProductCardCaption,
  generateAssistantReply,
  askClaraGuide
};
