'use strict';

/**
 * Pure, zero-network tool registry & executor for ZapVerde Option B agentic loop.
 * Reuses catalogSearch.js, textMatcher.js, and convenioHelper.js without duplicating matching logic.
 */

const {
  fuzzyTokenMatch,
  hasEmojiForbidden
} = require('./textMatcher');
const {
  isConvenioPayment,
  canonicalizePaymentMethod
} = require('./convenioHelper');
const catalogSearch = require('./catalogSearch');
const {
  normalizeSearchText,
  canonicalizeQueryTokens,
  getDistinctiveQueryTokens,
  productSatisfiesQueryConstraints,
  hasStrictCatalogCandidate,
  splitMultiItemQuery,
  analyzeRequestedItemsAgainstCatalog,
  classifyQueryIntent,
  retrieveCatalogForQuery,
  isMetaOrComplaintMessage,
  isConfusionOrClarificationCue,
  isSuspiciousStockItemLabel,
  deduplicateIdenticalSkus,
  detectDisplayBrand,
  selectOrderedShowcaseProducts,
  extractSortableSizeMl,
  extractSizes,
  hasZeroFlag,
  hasRetornavelFlag,
  hasComGasFlag,
  hasSemGasFlag,
  hasLataOnlyFlag,
  hasLongNeckFlag,
  hasLitraoFlag,
  hasGarrafaFlag,
  hasVidroFlag,
  isInternalCodeOnlyDesc,
  parseMoneyVal
} = catalogSearch;

const MAX_ATTACHED_PHOTOS = 10;
const MAX_MULTI_QUERIES = 10;
const MAX_SEARCH_LIMIT = 30;
const DEFAULT_SEARCH_LIMIT = 12;

const POISONED_MEDIA_ANSWER_RE = /^[\s]*(?:[\p{Extended_Pictographic}\uFE0F\u200D]+\s*)?(?:áudio|audio|foto|imagem|vídeo|video|figurinha|sticker|documento|arquivo)(?:\s+(?:recebido|enviado|de\s+voz))?[\s.!?]*$/iu;

const LEARNED_FAQ_STOP = new Set([
  'o', 'a', 'os', 'as', 'um', 'uma', 'de', 'da', 'do', 'das', 'dos', 'e', 'em', 'no', 'na', 'nos', 'nas',
  'por', 'para', 'pra', 'com', 'sem', 'que', 'qual', 'quais', 'quanto', 'custa', 'valor', 'preco',
  'tem', 'voce', 'voces', 'vcs', 'ai', 'aqui', 'esse', 'essa', 'isso', 'sobre', 'saber', 'me', 'te',
  'oi', 'ola', 'bom', 'dia', 'boa', 'tarde', 'noite', 'tudo', 'bem', 'pode', 'favor', 'porfavor', 'se',
  'esta', 'eh', 'sao', 'fica', 'faz', 'fazer', 'manda', 'quero', 'gostaria', 'preciso', 'como', 'onde', 'quando'
]);

const ZERO_HIT_ACTION_DIRECTIVE = 'NÃO diga "não temos"/"não vendemos"/"esgotado". Se o cliente pediu este item, chame escalate_to_owner (kind="stock", itemName=<item sem qtd>, qty=<qtd>) para confirmar com o responsável. NUNCA sugira marca, sabor ou versão zero alternativa que não tenha sido retornada por search_catalog.';

const CATEGORY_GROUNDING_RULE = 'COPIE APENAS nomes, tamanhos e preços R$ EXATOS listados. NUNCA agrupe preços distintos nem invente volumes (Garrafa 600ml ≠ Long Neck 269–355ml). Se houver omittedCount, cite só priceRange ou chame search_catalog.';

const ALL_CATEGORIES_GROUNDING_RULE = 'COPIE APENAS categorias, contagens e faixas priceRange (R$) EXATAS retornadas acima. Para listar produtos e preços individuais de uma categoria, chame get_category_overview com category ou search_catalog.';

const LEADING_QTY_UNIT_BLOCK_RE = /^(?:l|lt|lts|litro|litros|ml|mls|mililitros?|kg|kgs|kilo|kilos|quilo|quilos|g|gr|grs|grama|gramas|cm|mm|m|mt|mts|metro|metros|oz|lb|pol|real|reais|r\$|anos?|h|hs|hrs?|horas?|min|mins|minutos?|dias?|vez|vezes)\b/i;

const AI_TOOL_DEFINITIONS = Object.freeze([
  {
    type: 'function',
    function: {
      name: 'search_catalog',
      description: 'Busca produtos ativos no catálogo. Para mensagens com vários itens (ex.: "2 coca 2l, 1 gas p13 e 2 budweiser"), envie TODOS em UMA ÚNICA chamada via `queries: ["coca 2l", "gas p13", "budweiser"]` (nunca 1 rodada por item).',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Termo de busca único (ex.: "coca 2l", "heineken zero", "gas p13").' },
          queries: {
            type: 'array',
            items: { type: 'string' },
            description: 'Lista obrigatória para busca simultânea de vários itens em 1 chamada (ex.: ["coca 2l", "gas p13", "budweiser"]).'
          },
          category: { type: 'string', description: 'Filtro opcional de categoria (Cerveja, Refrigerante, Água, Gás, etc.).' },
          brand: { type: 'string', description: 'Filtro opcional de marca.' },
          size: { type: 'string', description: 'Filtro opcional de tamanho (ex.: "2l", "350ml", "20l", "13kg").' },
          flags: {
            type: 'array',
            items: { type: 'string' },
            description: 'Filtros: zero, retornavel, descartavel, com_gas, sem_gas, lata, latao, long_neck, litrao, garrafa, vidro, pack.'
          },
          limit: { type: 'integer', description: 'Máximo de resultados (padrão 12, máx 30).' }
        }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'get_category_overview',
      description: 'Resumo grounded do catálogo ou de uma categoria (formatos distintos, faixas priceRange em R$, marcas e amostras com nome, tamanho e preço R$ exatos). Use search_catalog para listar todos os SKUs de um formato/marca.',
      parameters: {
        type: 'object',
        properties: {
          category: { type: 'string', description: 'Categoria específica (ex.: "Cerveja", "Refrigerante", "Água", "Gás"). Omita para visão geral.' }
        }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'get_product_details',
      description: 'Detalhes completos e variações irmãs da mesma marca para IDs ou nomes de produtos.',
      parameters: {
        type: 'object',
        properties: {
          productIds: { type: 'array', items: { type: 'string' }, description: 'IDs exatos de produtos.' },
          names: { type: 'array', items: { type: 'string' }, description: 'Nomes de produtos para localizar.' }
        }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'check_price_extreme',
      description: 'Encontra o produto mais barato ou mais caro em uma categoria, marca, lista de IDs ou contexto recente.',
      parameters: {
        type: 'object',
        required: ['mode'],
        properties: {
          mode: { type: 'string', enum: ['cheapest', 'most_expensive'] },
          category: { type: 'string' },
          brand: { type: 'string' },
          size: { type: 'string' },
          productIds: { type: 'array', items: { type: 'string' } },
          flags: { type: 'array', items: { type: 'string' } }
        }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'manage_open_order',
      description: 'Orça, cria, atualiza, substitui item ou trata solicitação de cancelamento do pedido com preços exatos do catálogo.',
      parameters: {
        type: 'object',
        required: ['action'],
        properties: {
          action: { type: 'string', enum: ['quote', 'create', 'update', 'replace_item', 'request_cancel'] },
          items: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                productId: { type: 'string' },
                name: { type: 'string' },
                qty: { type: 'integer' }
              }
            }
          },
          replaceOldProduct: { type: 'string', description: 'Para replace_item: item atual a remover.' },
          replaceNewProduct: { type: 'string', description: 'Para replace_item: novo produto ou ID.' },
          newQty: { type: 'integer', description: 'Para replace_item: opcional; omita para manter a qtd anterior.' },
          paymentMethod: { type: 'string', description: 'Pix, Dinheiro, Cartão ou Convênio (Marcar).' },
          deliveryAddress: { type: 'string' },
          notes: { type: 'string' }
        }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'escalate_to_owner',
      description: 'Consulta o responsável apenas para item realmente ausente no catálogo ou dúvida não coberta pela loja/FAQ.',
      parameters: {
        type: 'object',
        required: ['kind', 'itemName'],
        properties: {
          kind: { type: 'string', enum: ['stock', 'faq'] },
          itemName: { type: 'string', description: 'Nome do produto ausente sem quantidade no início (ex.: "budweiser" com qty: 2) ou dúvida objetiva.' },
          qty: { type: 'integer', description: 'Quantidade solicitada (ex.: para "2 budweiser", passe itemName: "budweiser" e qty: 2).' },
          notes: { type: 'string' }
        }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'search_learned_faq',
      description: 'Busca respostas já aprendidas pelo responsável (FAQ e consultas anteriores de estoque).',
      parameters: {
        type: 'object',
        required: ['query'],
        properties: {
          query: { type: 'string' }
        }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'get_store_info',
      description: 'Retorna dados oficiais da loja: horário, endereço, telefones, pagamento, FAQ, regras e agendamento.',
      parameters: {
        type: 'object',
        properties: {
          topic: {
            type: 'string',
            enum: ['hours', 'address', 'phones', 'payment', 'faq', 'rules', 'all']
          }
        }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'attach_product_photos',
      description: 'Seleciona fotos oficiais de produtos (máx. 10, na ordem desejada) para enviar junto da resposta.',
      parameters: {
        type: 'object',
        required: ['productIds'],
        properties: {
          productIds: { type: 'array', items: { type: 'string' } },
          grouped: { type: 'boolean', description: 'True para envio em grade/múltiplas fotos.' }
        }
      }
    }
  }
]);

function formatMoneyPtBr(val) {
  const num = Number(val);
  if (!Number.isFinite(num) || num <= 0) return '0,00';
  return num.toFixed(2).replace('.', ',');
}

function getCleanDescription(product) {
  const raw = String(product?.description || '').trim();
  if (!raw || isInternalCodeOnlyDesc(raw)) return '';
  return raw;
}

function hasPhotoUrl(product) {
  return Boolean(product && typeof product.imageUrl === 'string' && product.imageUrl.trim());
}

function extractDisplaySize(name = '') {
  const sizes = extractSizes(name);
  if (sizes.length > 0) {
    return sizes[0].replace(/^(\d+(?:\.\d+)?)l$/i, (_, n) => `${n.replace('.', ',')}L`);
  }
  return '';
}

function toOverviewSample(p, { includeId = true, includeRawPrice = false, includeHasPhoto = false } = {}) {
  const priceVal = parseMoneyVal(p?.price || '');
  const pixVal = parseMoneyVal(p?.pixPrice || '');
  const size = extractDisplaySize(p?.name || '');
  const out = {};
  if (includeId) out.id = String(p.id);
  out.name = String(p.name || '');
  if (size) out.size = size;
  out.priceFormatted = priceVal > 0 ? `R$ ${formatMoneyPtBr(priceVal)}` : 'Sob consulta';
  if (includeRawPrice) out.price = String(p.price || '');
  if (pixVal > 0 && Math.abs(pixVal - priceVal) >= 0.009) {
    out.pixFormatted = `R$ ${formatMoneyPtBr(pixVal)}`;
  }
  if (p.availability && p.availability !== 'disponivel') {
    out.availability = String(p.availability);
  }
  if (includeHasPhoto) out.hasPhoto = hasPhotoUrl(p);
  return out;
}

function splitLeadingStockQty(rawName = '', parsedQty = null) {
  const cleanName = String(rawName || '').trim();
  const baseQty = parsedQty && parsedQty > 0 ? Math.min(999, parsedQty) : null;
  if (!cleanName || (baseQty !== null && baseQty !== 1)) {
    return { itemName: cleanName, qty: baseQty };
  }

  // Explicit multiplier/unit prefix: "3x skoll", "3 x skoll", "3× skoll", "2 un budweiser", "12 unid. skol"
  const explicitMatch = cleanName.match(/^(\d{1,3})\s*(?:([x×])\s+|\s+(?:un|und|unid|unidade|unidades)\.?\s+)(.+)$/i);
  if (explicitMatch) {
    const leadQty = parseInt(explicitMatch[1], 10);
    const rest = explicitMatch[3].trim();
    if (leadQty >= 1 && leadQty <= 999 && rest.length >= 2) {
      return { itemName: rest, qty: leadQty };
    }
  }

  // Bare leading integer qty: "2 budweiser", "12 corona"
  // Protect size tokens ("20l agua", "2l coca", "600ml cerveja", "13kg gas", "2 l coca", "13 kg gas", "51 ice", "600 brahma")
  const bareMatch = cleanName.match(/^(\d{1,2})\s+(.+)$/);
  if (bareMatch) {
    const leadQty = parseInt(bareMatch[1], 10);
    const rest = bareMatch[2].trim();
    const restNorm = normalizeSearchText(rest);
    if (
      leadQty >= 1 &&
      leadQty <= 99 &&
      rest.length >= 2 &&
      !LEADING_QTY_UNIT_BLOCK_RE.test(restNorm) &&
      !(leadQty === 51 && /^(?:ice|gold|limao|mel|assinatura|reserva|cachaca)\b/.test(restNorm))
    ) {
      return { itemName: rest, qty: leadQty };
    }
  }

  return { itemName: cleanName, qty: baseQty };
}

function toCompactToolProduct(p) {
  const desc = getCleanDescription(p);
  const priceVal = parseMoneyVal(p?.price || '');
  const pixVal = parseMoneyVal(p?.pixPrice || '');
  const size = extractDisplaySize(p?.name || '');
  const out = {
    id: String(p.id),
    name: String(p.name || ''),
    category: String(p.category || 'Produto'),
    price: String(p.price || ''),
    priceFormatted: priceVal > 0 ? `R$ ${formatMoneyPtBr(priceVal)}` : 'Sob consulta',
    pixPrice: String(p.pixPrice || ''),
    availability: String(p.availability || 'disponivel'),
    hasPhoto: hasPhotoUrl(p)
  };
  if (size) out.size = size;
  if (pixVal > 0 && Math.abs(pixVal - priceVal) >= 0.009) {
    out.pixFormatted = `R$ ${formatMoneyPtBr(pixVal)}`;
  }
  if (desc) out.description = desc;
  if (p.checkoutUrl && String(p.checkoutUrl).trim()) {
    out.checkoutUrl = String(p.checkoutUrl).trim();
  }
  return out;
}

function toProductCard(p) {
  return {
    id: p.id,
    name: p.name,
    category: p.category || 'Produto',
    price: p.price || '',
    pixPrice: p.pixPrice || '',
    availability: p.availability || 'disponivel',
    description: p.description || '',
    checkoutUrl: p.checkoutUrl || '',
    imageUrl: p.imageUrl || ''
  };
}

function hasPackFlagLocal(str = '') {
  const raw = String(str || '');
  const norm = normalizeSearchText(raw);
  const tokSet = new Set(canonicalizeQueryTokens(raw));
  return tokSet.has('pack') || tokSet.has('fardo') || tokSet.has('caixa') || tokSet.has('cx') || tokSet.has('engradado') ||
    /\bc\s*\/\s*\d+\b/i.test(raw) ||
    /\bcom\s+\d+\s+(?:latas?|garrafas?|unid|unidades?)\b/.test(norm);
}

function hasLataoFlagLocal(str = '') {
  const toks = canonicalizeQueryTokens(str);
  return toks.includes('latao') || toks.includes('473ml') || toks.includes('550ml');
}

function productMatchesCategoryLocal(product, targetCategory) {
  if (!targetCategory) return true;
  const targetNorm = normalizeSearchText(targetCategory);
  const pCatNorm = normalizeSearchText(product?.category || '');
  const pCatTokens = new Set(canonicalizeQueryTokens(product?.category || ''));

  if (targetNorm === 'refrigerante') {
    return pCatTokens.has('refrigerante') || pCatNorm.includes('refri') || pCatNorm.includes('soda');
  }
  if (targetNorm === 'cerveja') {
    return pCatTokens.has('cerveja') || pCatNorm.includes('chopp') || pCatNorm.includes('beer');
  }
  if (targetNorm === 'agua') {
    return pCatTokens.has('agua') || pCatTokens.has('galao') || pCatNorm.includes('mineral');
  }
  if (targetNorm === 'gas') {
    return pCatTokens.has('gas') || pCatNorm.includes('botijao') || pCatNorm.includes('glp');
  }
  if (pCatNorm === targetNorm) return true;
  const targetToks = canonicalizeQueryTokens(targetCategory).filter(t => t.length >= 3);
  return targetToks.length > 0 && targetToks.every(t => pCatTokens.has(t) || pCatNorm.includes(t));
}

function normalizeFlagList(flags) {
  if (!flags) return [];
  const raw = Array.isArray(flags) ? flags : (typeof flags === 'string' ? flags.split(/[,\s]+/) : []);
  const out = [];
  const seen = new Set();
  for (const f of raw) {
    const k = normalizeSearchText(f).replace(/\s+/g, '_');
    if (k && !seen.has(k)) {
      seen.add(k);
      out.push(k);
    }
  }
  return out;
}

function productMatchesFlags(product, flagList = []) {
  if (!flagList.length) return true;
  const name = String(product?.name || '');
  for (const flag of flagList) {
    if (flag === 'zero' || flag === 'sem_acucar' || flag === 'sem_alcool') {
      if (!hasZeroFlag(name)) return false;
    } else if (flag === 'retornavel') {
      if (!hasRetornavelFlag(name)) return false;
    } else if (flag === 'descartavel') {
      if (hasRetornavelFlag(name)) return false;
    } else if (flag === 'com_gas') {
      if (!hasComGasFlag(name)) return false;
    } else if (flag === 'sem_gas') {
      if (!hasSemGasFlag(name)) return false;
    } else if (flag === 'lata') {
      if (!hasLataOnlyFlag(name)) return false;
    } else if (flag === 'latao') {
      if (!hasLataoFlagLocal(name)) return false;
    } else if (flag === 'long_neck' || flag === 'longneck') {
      if (!hasLongNeckFlag(name)) return false;
    } else if (flag === 'litrao') {
      if (!hasLitraoFlag(name)) return false;
    } else if (flag === 'garrafa') {
      if (!hasGarrafaFlag(name)) return false;
    } else if (flag === 'vidro') {
      if (!hasVidroFlag(name)) return false;
    } else if (flag === 'pack' || flag === 'fardo' || flag === 'caixa') {
      if (!hasPackFlagLocal(name)) return false;
    }
  }
  return true;
}

function productMatchesBrandFilter(product, brand = '') {
  const b = String(brand || '').trim();
  if (!b) return true;
  const bToks = canonicalizeQueryTokens(b).filter(t => t.length >= 2);
  if (bToks.length === 0) return true;
  const pToks = canonicalizeQueryTokens(product?.name || '');
  const pSet = new Set(pToks);
  const displayNorm = normalizeSearchText(detectDisplayBrand(product) || '');
  if (displayNorm && displayNorm === normalizeSearchText(b)) return true;
  return bToks.every(bt => pSet.has(bt) || pToks.some(pt => fuzzyTokenMatch(bt, pt, { protectExact: true })));
}

function productMatchesSizeFilter(product, size = '') {
  const s = String(size || '').trim();
  if (!s) return true;
  const reqSizes = extractSizes(s);
  const target = reqSizes.length > 0 ? reqSizes : [normalizeSearchText(s).replace(/\s+/g, '')];
  const pSizes = extractSizes(product?.name || '');
  if (pSizes.length === 0) return false;
  return target.some(sz => pSizes.includes(sz));
}

function flagToQueryHint(flag = '') {
  const map = {
    zero: 'zero',
    sem_acucar: 'sem acucar',
    sem_alcool: 'sem alcool',
    retornavel: 'retornavel',
    descartavel: 'descartavel',
    com_gas: 'com gas',
    sem_gas: 'sem gas',
    lata: 'lata',
    latao: 'latao',
    long_neck: 'long neck',
    longneck: 'long neck',
    litrao: 'litrao',
    garrafa: 'garrafa',
    vidro: 'vidro',
    pack: 'pack'
  };
  return map[flag] || '';
}

function defaultIsPoisonedLearnedAnswer(answer = '') {
  const clean = String(answer || '').trim();
  if (!clean) return true;
  return POISONED_MEDIA_ANSWER_RE.test(clean);
}

function hasZeroPolarity(str = '') {
  if (hasZeroFlag(str)) return true;
  const stripped = String(str || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
  return /(?:^|[\s(/-])0(?:[.,]0+)?\s*%(?=$|[\s.,;:!?)/-])/.test(stripped);
}

function hasCompatiblePolarity(requestedName = '', candidateName = '') {
  const reqZero = hasZeroPolarity(requestedName);
  const candZero = hasZeroPolarity(candidateName);
  if (reqZero !== candZero) return false;

  const reqNorm = normalizeSearchText(requestedName);
  const candNorm = normalizeSearchText(candidateName);
  const reqDiet = /\bdiet\b/.test(reqNorm);
  const candDiet = /\bdiet\b/.test(candNorm);
  if (reqDiet && !candDiet) return false;

  const reqLight = /\blight\b/.test(reqNorm);
  const candLight = /\blight\b/.test(candNorm);
  if (reqLight !== candLight) return false;

  const reqSemAlcool = /\b(?:sem|sen|sm|s)\s+(?:alcool|alcol|alcoo)\b/.test(reqNorm);
  const reqSemAcucar = /\b(?:sem|sen|sm|s)\s+(?:acucar|acucares|as+ucar|asukar|acuca)\b/.test(reqNorm);
  const candSemAlcool = /\b(?:sem|sen|sm|s)\s+(?:alcool|alcol|alcoo)\b/.test(candNorm);
  const candSemAcucar = /\b(?:sem|sen|sm|s)\s+(?:acucar|acucares|as+ucar|asukar|acuca)\b/.test(candNorm);
  if (reqSemAlcool && candSemAcucar && !candSemAlcool) return false;
  if (reqSemAcucar && candSemAlcool && !candSemAcucar) return false;

  return true;
}

function defaultFindOrderItemCatalogMatch(products = [], candidates = [], { productId = '', rawName = '' } = {}) {
  const activeProducts = Array.isArray(products) ? products.filter(p => p && p.active !== false) : [];
  const candList = Array.isArray(candidates) ? candidates.filter(p => p && p.active !== false) : [];
  const cleanId = String(productId || '').trim();
  const cleanName = String(rawName || '').trim();
  if (cleanId) {
    const byId = activeProducts.find(p => String(p.id) === cleanId);
    if (byId) return byId;
  }
  const normRaw = normalizeSearchText(cleanName);
  if (!normRaw) return null;
  const exact = activeProducts.find(p => normalizeSearchText(p.name) === normRaw);
  if (exact) return exact;

  const pool = candList.length > 0
    ? [...candList, ...activeProducts.filter(p => !candList.some(c => c.id === p.id))]
    : activeProducts;

  const rawSizes = extractSizes(cleanName);
  const rawRet = hasRetornavelFlag(cleanName);
  const rawCls = classifyQueryIntent(cleanName);
  const rawHasBrandOrCat = Boolean(rawCls && (rawCls.matchedBrand || rawCls.matchedCategory));
  const rawToks = canonicalizeQueryTokens(cleanName);
  const rawDistinct = Array.from(new Set(getDistinctiveQueryTokens(rawToks)));
  const evalToks = rawDistinct.length > 0 ? rawDistinct : rawToks.filter(t => t.length >= 3 && !LEARNED_FAQ_STOP.has(t));

  let best = null;
  let bestScore = 0;
  for (const p of pool) {
    const pName = String(p?.name || '');
    if (!hasCompatiblePolarity(cleanName, pName)) continue;
    if (hasRetornavelFlag(pName) !== rawRet) continue;
    if (rawHasBrandOrCat && !productSatisfiesQueryConstraints(p, rawCls)) continue;
    const pSizes = extractSizes(pName);
    if (rawSizes.length > 0 && pSizes.length > 0 && !rawSizes.some(sz => pSizes.includes(sz))) continue;
    const pNorm = normalizeSearchText(pName);
    if (pNorm === normRaw || pNorm.includes(normRaw) || normRaw.includes(pNorm)) {
      const sizeBonus = rawSizes.length > 0 && rawSizes.some(sz => pSizes.includes(sz)) ? 40 : 0;
      const sc = 80 + sizeBonus - Math.abs(pNorm.length - normRaw.length) * 0.1;
      if (sc > bestScore) {
        bestScore = sc;
        best = p;
      }
      continue;
    }
    if (evalToks.length === 0) continue;
    const pToks = canonicalizeQueryTokens(pName);
    const pSet = new Set(pToks);
    const hits = evalToks.filter(dt => pSet.has(dt) || pToks.some(pt => fuzzyTokenMatch(dt, pt, { protectExact: true }))).length;
    if (hits < evalToks.length) continue;
    const sizeBonus = rawSizes.length > 0 ? (rawSizes.some(sz => pSizes.includes(sz)) ? 30 : -15) : (pSizes.length > 0 ? -5 : 0);
    const sc = hits * 20 + sizeBonus + (parseMoneyVal(p.price) > 0 ? 5 : 0);
    if (sc > bestScore) {
      bestScore = sc;
      best = p;
    }
  }
  return best;
}

function defaultIsKnownActiveCatalogItem(products = [], itemLabel = '', recentOpenOrder = null) {
  const normLabel = normalizeSearchText(itemLabel);
  if (!normLabel || normLabel.length < 3) return false;
  if (products.some(p => normalizeSearchText(p?.name || '') === normLabel)) return true;
  if (recentOpenOrder && Array.isArray(recentOpenOrder.items)) {
    if (recentOpenOrder.items.some(it => {
      const oName = String(it?.product || '');
      const oNorm = normalizeSearchText(oName);
      return oNorm && (oNorm === normLabel || oNorm.includes(normLabel) || normLabel.includes(oNorm)) && hasCompatiblePolarity(itemLabel, oName);
    })) {
      return true;
    }
  }
  if (defaultFindOrderItemCatalogMatch(products, [], { rawName: itemLabel })) return true;
  const ret = retrieveCatalogForQuery(products, { incomingText: itemLabel, maxCount: 10 });
  const compatCands = (Array.isArray(ret.candidates) ? ret.candidates : [])
    .filter(p => hasCompatiblePolarity(itemLabel, p?.name || ''));
  if (!ret.isOutOfMenu && compatCands.length > 0) {
    return hasStrictCatalogCandidate(compatCands, ret.classification, itemLabel);
  }
  return false;
}

function defaultFindMatchingLearnedFaq(learnedFaq = [], query = '', isPoisonedFn = defaultIsPoisonedLearnedAnswer) {
  const qToks = extractFaqTokens(query);
  const qNorm = normalizeSearchText(query);
  if (!qNorm || qToks.length === 0) return null;
  let best = null;
  let bestScore = 0;
  for (const entry of learnedFaq) {
    if (!entry || !entry.a || isPoisonedFn(entry.a)) continue;
    const keyText = entry.kind === 'stock' ? (entry.itemName || entry.q || '') : (entry.q || '');
    const keyNorm = normalizeSearchText(keyText);
    if (keyNorm.length >= 4 && (qNorm === keyNorm || (entry.kind === 'stock' && qNorm.includes(keyNorm)))) {
      return { entry, score: 1 };
    }
    const keyToks = extractFaqTokens(keyText);
    if (keyToks.length === 0) continue;
    let hits = 0;
    for (const kt of keyToks) {
      if (qToks.some(qt => qt === kt || fuzzyTokenMatch(qt, kt, { protectExact: true }))) hits += 1;
    }
    const keyRatio = hits / keyToks.length;
    const inRatio = hits / qToks.length;
    const score = keyRatio * 0.8 + inRatio * 0.2;
    const strong = (hits >= 2 && keyRatio >= 0.72) || (keyToks.length === 1 && qToks.length === 1 && hits === 1 && keyToks[0].length >= 5);
    if (strong && score > bestScore) {
      bestScore = score;
      best = entry;
    }
  }
  return best ? { entry: best, score: Math.min(1, bestScore) } : null;
}

function defaultBuildReplacedOrderState({ recentOpenOrder, replacementSpec, paymentMethod = '', products = [], matchFn }) {
  const resolver = matchFn || defaultFindOrderItemCatalogMatch;
  const effectivePay = paymentMethod && paymentMethod !== 'A combinar'
    ? canonicalizePaymentMethod(paymentMethod)
    : (recentOpenOrder?.paymentMethod || 'A combinar');
  const isPix = String(effectivePay || '').toLowerCase().includes('pix');
  const targetQty = Math.max(1, Math.min(999, parseInt(replacementSpec.newQty || 1, 10) || 1));
  const newProd = replacementSpec.newProduct;
  const pixVal = parseMoneyVal(newProd.pixPrice || '');
  const regVal = parseMoneyVal(newProd.price || '');
  const unitVal = (isPix && pixVal > 0) ? pixVal : regVal;
  const newItemObj = {
    productId: newProd.id || '',
    product: newProd.name,
    qty: targetQty,
    unitPrice: unitVal > 0 ? formatMoneyPtBr(unitVal) : '0,00',
    subtotal: Number((unitVal * targetQty).toFixed(2)),
    ...(unitVal > 0 ? {} : { pricePending: true })
  };

  const replacedItems = [];
  (Array.isArray(recentOpenOrder?.items) ? recentOpenOrder.items : []).forEach((it, idx) => {
    if (idx === replacementSpec.oldItemIndex) {
      replacedItems.push(newItemObj);
      return;
    }
    const qty = Math.max(1, Math.min(999, parseInt(it?.qty || 1, 10) || 1));
    const catMatch = resolver(products, [], { productId: it?.productId || '', rawName: it?.product || '' });
    const prevUnit = parseMoneyVal(it?.unitPrice || '0');
    const keepUnit = catMatch
      ? ((isPix && parseMoneyVal(catMatch.pixPrice || '') > 0) ? parseMoneyVal(catMatch.pixPrice) : (parseMoneyVal(catMatch.price || '') || prevUnit))
      : prevUnit;
    replacedItems.push({
      productId: catMatch?.id || it?.productId || '',
      product: String(it?.product || catMatch?.name || '').trim(),
      qty,
      unitPrice: keepUnit > 0 ? formatMoneyPtBr(keepUnit) : '0,00',
      subtotal: Number((keepUnit * qty).toFixed(2)),
      ...(keepUnit > 0 ? {} : { pricePending: true })
    });
  });

  const deduped = [];
  const seenKey = new Set();
  for (const it of replacedItems) {
    const k = it.productId ? `id:${it.productId}` : `nm:${normalizeSearchText(it.product)}`;
    if (seenKey.has(k)) continue;
    seenKey.add(k);
    deduped.push(it);
  }

  const calcTotal = Number(deduped.reduce((s, it) => s + Number(it.subtotal || 0), 0).toFixed(2));
  return {
    items: deduped,
    newItem: newItemObj,
    total: calcTotal,
    pricePending: deduped.some(it => it.pricePending === true),
    paymentMethod: effectivePay
  };
}

function extractFaqTokens(text = '') {
  const norm = normalizeSearchText(text);
  if (!norm) return [];
  return Array.from(new Set(norm.split(/\s+/).filter(t => t.length >= 2 && !LEARNED_FAQ_STOP.has(t))));
}

function isPureCancelCueLocal(raw = '') {
  const norm = normalizeSearchText(raw);
  if (!norm) return false;
  return /^(?:(?:pode|quero|queria|favor|por\s+favor|pfv?|oi|ola)\s+)?(?:cancel(?:a|e|ar)|cnsela|canclea|desist(?:i|o|ir)|esquece|deixa\s+quieto|deixa\s+pra\s+la|nao\s+quero\s+mais)(?:\s+(?:o\s+pedido|meu\s+pedido|esse\s+pedido|tudo|isso))?$/.test(norm);
}

function matchesOpenOrderItemLocal(orderItem, queryText = '') {
  if (!orderItem || !queryText) return false;
  const oName = String(orderItem.product || '').trim();
  const oNorm = normalizeSearchText(oName);
  const qNorm = normalizeSearchText(queryText);
  if (!oNorm || !qNorm) return false;
  if (oNorm === qNorm || oNorm.includes(qNorm) || qNorm.includes(oNorm)) return true;

  const qSizes = extractSizes(queryText);
  const oSizes = extractSizes(oName);
  if (qSizes.length > 0 && oSizes.length > 0 && !qSizes.some(sz => oSizes.includes(sz))) {
    return false;
  }

  const oToks = canonicalizeQueryTokens(oNorm).filter(t => t.length >= 2);
  const oSet = new Set(oToks);
  const qToks = getDistinctiveQueryTokens(canonicalizeQueryTokens(qNorm)).filter(t => t.length >= 2);
  const evalQ = qToks.length > 0 ? qToks : canonicalizeQueryTokens(qNorm).filter(t => t.length >= 2);
  if (evalQ.length === 0) return false;
  const hits = evalQ.filter(qt => oSet.has(qt) || oToks.some(ot => fuzzyTokenMatch(qt, ot, { protectExact: true }))).length;
  return hits >= Math.ceil(evalQ.length * 0.75);
}

function collectHistoryProductIds(history = [], activeById = new Map()) {
  const ids = [];
  const seen = new Set();
  if (!Array.isArray(history)) return ids;
  for (let i = history.length - 1; i >= 0; i--) {
    const msg = history[i];
    if (!msg || msg.sender !== 'assistant') continue;
    const cards = Array.isArray(msg.productCards)
      ? msg.productCards
      : (Array.isArray(msg.matchedProducts) ? msg.matchedProducts : []);
    for (const c of cards) {
      const id = String(c?.id || '').trim();
      if (id && activeById.has(id) && !seen.has(id)) {
        seen.add(id);
        ids.push(id);
      }
    }
  }
  return ids;
}

function collectLatestShownProducts(history = [], activeById = new Map()) {
  if (!Array.isArray(history)) return [];
  for (let i = history.length - 1; i >= 0; i--) {
    const msg = history[i];
    if (!msg || msg.sender !== 'assistant') continue;
    const cards = Array.isArray(msg.productCards)
      ? msg.productCards
      : (Array.isArray(msg.matchedProducts) ? msg.matchedProducts : []);
    const resolved = [];
    const seen = new Set();
    for (const c of cards) {
      const p = activeById.get(String(c?.id || '').trim());
      if (p && !seen.has(p.id)) {
        seen.add(p.id);
        resolved.push(p);
      }
    }
    if (resolved.length > 0) return resolved;
  }
  return [];
}

function collectAllPendingChecks(pendingStockCheck, pendingChecks) {
  const out = [];
  const seen = new Set();
  const add = (c) => {
    if (!c || typeof c !== 'object') return;
    const key = `${c.kind || 'stock'}|${normalizeSearchText(c.itemName || c.question || '')}|${c.status || ''}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(c);
  };
  if (Array.isArray(pendingChecks)) {
    for (const c of pendingChecks) add(c);
  }
  if (pendingStockCheck) add(pendingStockCheck);
  return out;
}

function matchesOwnerConfirmedItem(rawName = '', check = null) {
  if (!check || check.status !== 'owner_confirmed' || !check.itemName) return false;
  const itemNorm = normalizeSearchText(check.itemName);
  const inNorm = normalizeSearchText(rawName);
  if (!itemNorm || !inNorm) return false;
  if (itemNorm === inNorm || (itemNorm.length >= 3 && (inNorm.includes(itemNorm) || itemNorm.includes(inNorm)))) return true;
  const itemToks = getDistinctiveQueryTokens(canonicalizeQueryTokens(check.itemName)).filter(t => t.length >= 3);
  if (itemToks.length === 0) return false;
  const inToks = canonicalizeQueryTokens(rawName);
  const inSet = new Set(inToks);
  const hits = itemToks.filter(t => inSet.has(t) || inToks.some(it => fuzzyTokenMatch(t, it, { protectExact: true }))).length;
  return hits >= Math.min(itemToks.length, 2);
}

function pickBucketSamples(items = [], maxSamples = 3) {
  if (!Array.isArray(items) || items.length <= maxSamples) return items.slice();
  const priced = [];
  const unpriced = [];
  for (const p of items) {
    if (parseMoneyVal(p?.price || '') > 0) priced.push(p);
    else unpriced.push(p);
  }
  priced.sort((a, b) => {
    const diff = parseMoneyVal(a.price) - parseMoneyVal(b.price);
    if (diff !== 0) return diff;
    return String(a.name || '').localeCompare(String(b.name || ''), 'pt-BR');
  });

  if (priced.length === 0) return unpriced.slice(0, maxSamples);
  if (priced.length <= maxSamples) {
    return [...priced, ...unpriced.slice(0, maxSamples - priced.length)];
  }

  const picked = [];
  const usedIds = new Set();
  const usedBrands = new Set();
  const push = (p) => {
    if (!p || usedIds.has(p.id)) return false;
    usedIds.add(p.id);
    const br = normalizeSearchText(detectDisplayBrand(p) || '');
    if (br) usedBrands.add(br);
    picked.push(p);
    return true;
  };

  push(priced[0]);
  let highIdx = priced.length - 1;
  const maxP = parseMoneyVal(priced[highIdx].price);
  for (let i = priced.length - 1; i >= 1; i--) {
    if (Math.abs(parseMoneyVal(priced[i].price) - maxP) < 0.001) {
      const br = normalizeSearchText(detectDisplayBrand(priced[i]) || '');
      if (br && !usedBrands.has(br)) { highIdx = i; break; }
    } else break;
  }
  const highItem = priced[highIdx];
  const highBrand = normalizeSearchText(detectDisplayBrand(highItem) || '');

  const needMid = Math.max(0, maxSamples - 2);
  for (let m = 1; m <= needMid; m++) {
    const targetIdx = Math.round((m * (priced.length - 1)) / (needMid + 1));
    let chosen = null;
    for (let offset = 0; offset < priced.length; offset++) {
      for (const idx of [targetIdx + offset, targetIdx - offset]) {
        if (idx <= 0 || idx >= priced.length || idx === highIdx) continue;
        const cand = priced[idx];
        if (usedIds.has(cand.id)) continue;
        const br = normalizeSearchText(detectDisplayBrand(cand) || '');
        if (!usedBrands.has(br) && br !== highBrand) {
          chosen = cand;
          break;
        }
      }
      if (chosen) break;
    }
    if (!chosen) {
      for (let offset = 0; offset < priced.length; offset++) {
        for (const idx of [targetIdx + offset, targetIdx - offset]) {
          if (idx <= 0 || idx >= priced.length || idx === highIdx) continue;
          const cand = priced[idx];
          if (!usedIds.has(cand.id)) { chosen = cand; break; }
        }
        if (chosen) break;
      }
    }
    if (chosen) push(chosen);
  }
  push(highItem);
  return picked;
}

function buildCategoryFormatBuckets(mapCandidates, catTarget) {
  const catNorm = normalizeSearchText(catTarget);
  const isBeerCat = /cervej|chopp|beer/.test(catNorm);
  const isSodaCat = /refri|soda/.test(catNorm);
  const isAguaCat = /agua|galao|mineral/.test(catNorm);
  const isGasCat = /\bgas\b|botijao|glp/.test(catNorm);

  let formatDefs;
  let displayOrder;
  if (isBeerCat) {
    formatDefs = [
      { key: 'pack', label: 'Pack/Fardo', match: (_n, _ml, raw) => hasPackFlagLocal(raw) },
      { key: 'barril', label: 'Barril 5L', match: (n) => /\bbarril\b/.test(n) },
      { key: 'litrao', label: 'Litrão 1L', match: (n, ml) => hasLitraoFlag(n) || (ml >= 990 && ml <= 1050) },
      { key: '600ml', label: 'Garrafa 600ml', match: (_n, ml) => ml >= 590 && ml <= 610 },
      { key: 'long_neck', label: 'Long Neck (269–355ml)', match: (n, ml) => hasLongNeckFlag(n) && !/\b(beats|beeats)\b/.test(n) && !(ml >= 550 && ml < 999999) },
      { key: 'beats', label: 'Skol Beats 269ml', match: (n) => /\b(beats|beeats|caipi\s+beats)\b/.test(n) },
      { key: 'latao', label: 'Latão 473ml/550ml', match: (_n, ml, raw) => /\blat[aã]o\b/i.test(raw) || (ml >= 470 && ml <= 560) },
      { key: '350ml', label: 'Lata 350ml', match: (_n, ml) => ml >= 340 && ml <= 360 },
      { key: 'romarinho', label: 'Romarinho 300ml', match: (n) => /\bromarinho\b/.test(n) },
      { key: 'small_can', label: 'Lata 250/269ml', match: (_n, ml) => ml >= 240 && ml <= 280 },
      { key: 'other', label: 'Outros', match: () => true }
    ];
    displayOrder = ['350ml', 'latao', 'long_neck', '600ml', 'litrao', 'romarinho', 'small_can', 'beats', 'pack', 'barril', 'other'];
  } else if (isSodaCat) {
    formatDefs = [
      { key: '2l', label: '2L', match: (_n, ml) => ml >= 1950 && ml <= 2050 },
      { key: '1-1.5l', label: '1L a 1,5L', match: (_n, ml) => ml >= 990 && ml <= 1550 },
      { key: '500-600ml', label: '500ml a 600ml', match: (_n, ml) => ml >= 490 && ml <= 650 },
      { key: '350ml', label: 'Lata 350ml', match: (_n, ml) => ml >= 340 && ml <= 360 },
      { key: 'mini', label: 'Mini 200ml a 310ml', match: (_n, ml) => ml > 0 && ml <= 315 },
      { key: 'other', label: 'Outros', match: () => true }
    ];
    displayOrder = formatDefs.map(d => d.key);
  } else if (isAguaCat) {
    formatDefs = [
      { key: '20l', label: '20L', match: (_n, ml) => ml === 20000 },
      { key: '10l', label: '10L', match: (_n, ml) => ml === 10000 },
      { key: '5-7l', label: '5L a 7L', match: (_n, ml) => ml >= 5000 && ml <= 7000 },
      { key: '1.5-2l', label: '1,5L a 2L', match: (_n, ml) => ml >= 1500 && ml <= 2000 },
      { key: 'small', label: '310ml a 510ml', match: (_n, ml) => ml > 0 && ml < 1000 },
      { key: 'other', label: 'Outros', match: () => true }
    ];
    displayOrder = formatDefs.map(d => d.key);
  } else if (isGasCat) {
    formatDefs = [
      {
        key: '13kg',
        label: 'Recarga 13kg',
        match: (n, _ml, raw) => !/\b(casco|vasilhame)\b/.test(n) && extractSizes(raw).includes('13kg')
      },
      {
        key: 'other_kg',
        label: 'Outras recargas',
        match: (n, _ml, raw) => !/\b(casco|vasilhame)\b/.test(n) && extractSizes(raw).some(sz => sz.endsWith('kg'))
      },
      {
        key: 'other',
        label: 'Outros',
        match: (n) => !/\b(casco|vasilhame)\b/.test(n)
      },
      {
        key: 'casco',
        label: 'Casco / Botijão',
        match: (n) => /\b(casco|vasilhame)\b/.test(n)
      }
    ];
    displayOrder = formatDefs.map(d => d.key);
  } else {
    formatDefs = [
      { key: '1l+', label: '1L ou mais', match: (_n, ml) => ml >= 1000 && ml < 999999 },
      { key: '600ml', label: '600ml', match: (_n, ml) => ml >= 560 && ml <= 650 },
      { key: '473-550ml', label: '473ml a 550ml', match: (_n, ml) => ml >= 470 && ml <= 555 },
      { key: '200-355ml', label: '200ml a 355ml', match: (_n, ml) => ml > 0 && ml < 470 },
      { key: 'other', label: 'Outros', match: () => true }
    ];
    displayOrder = formatDefs.map(d => d.key);
  }

  const buckets = new Map();
  for (const p of mapCandidates) {
    const raw = String(p?.name || '');
    const n = normalizeSearchText(raw);
    const ml = extractSortableSizeMl(raw);
    const def = formatDefs.find(d => d.match(n, ml, raw)) || formatDefs[formatDefs.length - 1];
    if (!buckets.has(def.key)) buckets.set(def.key, { key: def.key, label: def.label, items: [] });
    buckets.get(def.key).items.push(p);
  }

  const out = [];
  for (const key of displayOrder) {
    const b = buckets.get(key);
    if (!b || b.items.length === 0) continue;
    const prices = b.items.map(p => parseMoneyVal(p.price)).filter(v => v > 0).sort((x, y) => x - y);
    const minFormatted = prices.length > 0 ? `R$ ${formatMoneyPtBr(prices[0])}` : null;
    const maxFormatted = prices.length > 0 ? `R$ ${formatMoneyPtBr(prices[prices.length - 1])}` : null;
    const priceRange = prices.length > 0
      ? { minFormatted, maxFormatted }
      : null;
    const picked = pickBucketSamples(b.items, 3);
    const omittedCount = Math.max(0, b.items.length - picked.length);
    out.push({
      key: b.key,
      label: b.label,
      count: b.items.length,
      priceRange,
      samples: picked.map(p => toOverviewSample(p, { includeId: false, includeRawPrice: false, includeHasPhoto: false })),
      ...(omittedCount > 0 ? { omittedCount } : {})
    });
  }
  return out;
}

function createToolExecutor(ctx = {}) {
  const workspace = ctx.workspace || {};
  const rawProducts = Array.isArray(ctx.products)
    ? ctx.products
    : (Array.isArray(workspace.products) ? workspace.products : []);
  const activeProducts = rawProducts.filter(p => p && p.active !== false);
  const activeById = new Map(activeProducts.map(p => [String(p.id), p]));

  const incomingText = String(ctx.incomingText || '').trim();
  const history = Array.isArray(ctx.history) ? ctx.history : [];
  const recentOpenOrder = ctx.recentOpenOrder || null;
  const matchedClient = ctx.matchedClient || null;
  const biz = workspace.business || {};
  const noEmoji = ctx.noEmoji !== undefined ? Boolean(ctx.noEmoji) : hasEmojiForbidden(biz.dontRules);

  const allPendingChecks = collectAllPendingChecks(ctx.pendingStockCheck, ctx.pendingChecks);
  const isPoisonedLearnedAnswer = typeof ctx.isPoisonedLearnedAnswer === 'function'
    ? ctx.isPoisonedLearnedAnswer
    : defaultIsPoisonedLearnedAnswer;
  const findOrderItemCatalogMatch = typeof ctx.findOrderItemCatalogMatch === 'function'
    ? ctx.findOrderItemCatalogMatch
    : defaultFindOrderItemCatalogMatch;
  const findMatchingLearnedFaq = typeof ctx.findMatchingLearnedFaq === 'function'
    ? ctx.findMatchingLearnedFaq
    : (list, q) => defaultFindMatchingLearnedFaq(list, q, isPoisonedLearnedAnswer);
  const isKnownActiveCatalogItem = typeof ctx.isKnownActiveCatalogItem === 'function'
    ? ctx.isKnownActiveCatalogItem
    : defaultIsKnownActiveCatalogItem;
  const buildReplacedOrderState = typeof ctx.buildReplacedOrderState === 'function'
    ? ctx.buildReplacedOrderState
    : (opts) => defaultBuildReplacedOrderState({ ...opts, matchFn: findOrderItemCatalogMatch });

  const learnedFaqSeen = new Set();
  const validLearnedFaq = [];
  for (const list of [workspace.aiAttendant?.learnedFaq, workspace.business?.learnedFaq, workspace.learnedFaq]) {
    if (!Array.isArray(list)) continue;
    for (const entry of list) {
      if (!entry || !entry.a || isPoisonedLearnedAnswer(entry.a)) continue;
      const dedupKey = entry.id ? `id:${entry.id}` : `qa:${entry.q || ''}\0${entry.a}`;
      if (learnedFaqSeen.has(dedupKey)) continue;
      learnedFaqSeen.add(dedupKey);
      validLearnedFaq.push(entry);
    }
  }
  const lastShownProductIds = new Set(collectHistoryProductIds(history, activeById));

  const turnState = {
    seenProductsById: new Map(),
    attachedPhotos: [],
    groupedPhotos: false,
    detectedOrder: null,
    pendingStockCheckOut: null,
    needsOwnerHelp: false,
    orderCancelledRequested: false,
    lastSearchResults: [],
    toolCallsExecuted: []
  };

  function recordSeen(list = []) {
    for (const p of list) {
      if (p && p.id && activeById.has(String(p.id))) {
        turnState.seenProductsById.set(String(p.id), activeById.get(String(p.id)));
      }
    }
  }

  function applyStructuredFilters(pool, { category = '', brand = '', size = '', flags = [] } = {}) {
    let out = pool;
    if (category) out = out.filter(p => productMatchesCategoryLocal(p, category));
    if (brand) out = out.filter(p => productMatchesBrandFilter(p, brand));
    if (size) out = out.filter(p => productMatchesSizeFilter(p, size));
    if (flags.length > 0) out = out.filter(p => productMatchesFlags(p, flags));
    return out;
  }

  function runSingleCatalogSearch({ query = '', category = '', brand = '', size = '', flags = [], limit = DEFAULT_SEARCH_LIMIT } = {}) {
    const cleanQuery = String(query || '').trim();
    const flagList = normalizeFlagList(flags);
    const clampedLimit = Math.min(MAX_SEARCH_LIMIT, Math.max(1, parseInt(limit, 10) || DEFAULT_SEARCH_LIMIT));

    if (!cleanQuery && !category && !brand && !size && flagList.length === 0) {
      return {
        query: '',
        results: [],
        totalMatches: 0,
        isOutOfMenu: false,
        exactBrandMismatch: false,
        otherAvailableSizes: [],
        unmatchedGasModifier: null,
        excludedVariantCounts: {}
      };
    }

    // Pure structured filter query (no free-text query)
    if (!cleanQuery && (category || brand || size || flagList.length > 0)) {
      const filtered = applyStructuredFilters(activeProducts, { category, brand, size, flags: flagList });
      const deduped = deduplicateIdenticalSkus(filtered);
      const sliced = deduped.slice(0, clampedLimit);
      recordSeen(sliced);
      turnState.lastSearchResults = deduped.slice(0, MAX_SEARCH_LIMIT);
      const queryLabel = [category, brand, size, ...flagList].filter(Boolean).join(' ');
      const out = {
        query: queryLabel,
        results: sliced.map(toCompactToolProduct),
        totalMatches: deduped.length,
        isOutOfMenu: deduped.length === 0,
        exactBrandMismatch: false,
        otherAvailableSizes: [],
        unmatchedGasModifier: null,
        excludedVariantCounts: {}
      };
      if (deduped.length === 0) {
        out.unmatchedQueries = queryLabel ? [queryLabel] : [];
        out.nextAction = ZERO_HIT_ACTION_DIRECTIVE;
      }
      return out;
    }

    // Build combined query string for strict retrieval (preserves typos, out-of-menu detection, gas/size hints)
    const parts = [cleanQuery];
    const qNorm = normalizeSearchText(cleanQuery);
    if (brand && !qNorm.includes(normalizeSearchText(brand))) parts.push(brand);
    if (size && !qNorm.includes(normalizeSearchText(size))) parts.push(size);
    if (category && !qNorm.includes(normalizeSearchText(category))) parts.push(category);
    for (const f of flagList) {
      const hint = flagToQueryHint(f);
      if (hint && !qNorm.includes(hint)) parts.push(hint);
    }
    const combinedQuery = parts.filter(Boolean).join(' ').trim();

    const ret = retrieveCatalogForQuery(activeProducts, {
      incomingText: combinedQuery,
      history: [],
      recentOpenOrder,
      pendingStockCheck: ctx.pendingStockCheck || null,
      maxCount: Math.max(clampedLimit * 3, 40)
    });

    let pool = Array.isArray(ret.candidates) ? ret.candidates : [];
    if (category || brand || size || flagList.length > 0) {
      const narrowed = applyStructuredFilters(pool, { category, brand, size, flags: flagList });
      pool = narrowed;
    }

    const deduped = deduplicateIdenticalSkus(pool);
    const sliced = deduped.slice(0, clampedLimit);
    recordSeen(sliced);
    if (deduped.length > 0) {
      turnState.lastSearchResults = deduped.slice(0, MAX_SEARCH_LIMIT);
    }

    const res = {
      query: cleanQuery || combinedQuery,
      results: sliced.map(toCompactToolProduct),
      totalMatches: deduped.length,
      isOutOfMenu: Boolean(ret.isOutOfMenu || (deduped.length === 0 && (category || brand || size || flagList.length > 0))),
      exactBrandMismatch: Boolean(ret.exactBrandMismatch),
      otherAvailableSizes: Array.isArray(ret.otherAvailableSizes) ? ret.otherAvailableSizes : [],
      unmatchedGasModifier: ret.unmatchedGasModifier || null,
      excludedVariantCounts: ret.excludedVariantCounts || {}
    };

    const unmatchedQueries = [];
    const seenUnmatched = new Set();
    const addUnmatched = (label) => {
      const txt = String(label || '').trim();
      const k = normalizeSearchText(txt);
      if (k && !seenUnmatched.has(k)) {
        seenUnmatched.add(k);
        unmatchedQueries.push(txt);
      }
    };

    // Enrich single multi-segment free-text query with analyzeRequestedItemsAgainstCatalog
    if (cleanQuery && splitMultiItemQuery(cleanQuery).length >= 2) {
      const analysis = analyzeRequestedItemsAgainstCatalog(activeProducts, { incomingText: cleanQuery, history: [] });
      if (analysis && Array.isArray(analysis.items) && analysis.items.length >= 2) {
        recordSeen(analysis.allCandidates || []);
        res.multiItems = analysis.items.map(it => {
          const matches = deduplicateIdenticalSkus(it.matches || []).slice(0, 4).map(toCompactToolProduct);
          const isMissing = matches.length === 0 || Boolean(it.isOutOfMenu) || it.status === 'not_found';
          if (isMissing) addUnmatched(it.requested);
          return {
            requested: it.requested,
            status: it.status,
            isOutOfMenu: Boolean(it.isOutOfMenu),
            matches,
            ...(isMissing ? { nextAction: ZERO_HIT_ACTION_DIRECTIVE } : {})
          };
        });
      }
    }

    if (deduped.length === 0 && unmatchedQueries.length === 0) {
      addUnmatched(res.query);
    }
    if (unmatchedQueries.length > 0 || deduped.length === 0) {
      res.unmatchedQueries = unmatchedQueries;
      res.nextAction = ZERO_HIT_ACTION_DIRECTIVE;
    }

    return res;
  }

  function toolSearchCatalog(args = {}) {
    const queries = Array.isArray(args.queries)
      ? args.queries.map(q => String(q || '').trim()).filter(Boolean).slice(0, MAX_MULTI_QUERIES)
      : [];
    if (queries.length > 0) {
      const multi = queries.map(q => runSingleCatalogSearch({
        query: q,
        category: args.category || '',
        brand: args.brand || '',
        size: args.size || '',
        flags: args.flags,
        limit: args.limit || 6
      }));
      const unmatchedQueries = [];
      const seenUnmatched = new Set();
      for (const sub of multi) {
        const subUnmatched = Array.isArray(sub.unmatchedQueries) && sub.unmatchedQueries.length > 0
          ? sub.unmatchedQueries
          : (sub.results.length === 0 && sub.query ? [sub.query] : []);
        for (const uq of subUnmatched) {
          const k = normalizeSearchText(uq);
          if (k && !seenUnmatched.has(k)) {
            seenUnmatched.add(k);
            unmatchedQueries.push(uq);
          }
        }
      }
      if (unmatchedQueries.length > 0) {
        return {
          multi,
          unmatchedQueries,
          nextAction: ZERO_HIT_ACTION_DIRECTIVE
        };
      }
      return { multi };
    }
    return runSingleCatalogSearch(args);
  }

  function toolGetCategoryOverview(args = {}) {
    const targetCategory = String(args.category || '').trim();
    const targetNorm = normalizeSearchText(targetCategory);

    if (!targetCategory || targetNorm === 'all' || targetNorm === 'todas' || targetNorm === 'todos' || targetNorm === 'catalogo') {
      const dedupedAll = deduplicateIdenticalSkus(activeProducts);
      const byCat = new Map();
      for (const p of activeProducts) {
        const cat = String(p.category || 'Outros').trim() || 'Outros';
        if (!byCat.has(cat)) byCat.set(cat, []);
        byCat.get(cat).push(p);
      }
      const categories = Array.from(byCat.entries())
        .map(([cat, items]) => {
          const dedupCat = deduplicateIdenticalSkus(items);
          const brands = new Set(dedupCat.map(p => detectDisplayBrand(p)).filter(Boolean));
          const prices = dedupCat.map(p => parseMoneyVal(p.price)).filter(v => v > 0).sort((a, b) => a - b);
          const min = prices.length > 0 ? formatMoneyPtBr(prices[0]) : null;
          const max = prices.length > 0 ? formatMoneyPtBr(prices[prices.length - 1]) : null;
          const minFormatted = min ? `R$ ${min}` : null;
          const maxFormatted = max ? `R$ ${max}` : null;
          return {
            category: cat,
            count: items.length,
            dedupedCount: dedupCat.length,
            brandCount: brands.size,
            priceRange: prices.length > 0
              ? { min, max, minFormatted, maxFormatted }
              : null,
            sampleBrands: Array.from(brands).slice(0, 6)
          };
        })
        .sort((a, b) => b.dedupedCount - a.dedupedCount || a.category.localeCompare(b.category, 'pt-BR'));

      return {
        totalActive: activeProducts.length,
        totalDeduped: dedupedAll.length,
        groundingRule: ALL_CATEGORIES_GROUNDING_RULE,
        categories
      };
    }

    const rawMatches = activeProducts.filter(p => productMatchesCategoryLocal(p, targetCategory));
    const deduped = deduplicateIdenticalSkus(rawMatches);
    if (deduped.length === 0) {
      return {
        category: targetCategory,
        totalMatches: 0,
        brandCount: 0,
        groundingRule: CATEGORY_GROUNDING_RULE,
        formatBuckets: [],
        brandCounts: {},
        specialCounts: { zero: 0, retornavel: 0, comGas: 0, semGas: 0 },
        flagshipSamples: []
      };
    }

    const brandMap = new Map();
    for (const p of deduped) {
      const br = detectDisplayBrand(p) || 'Outros';
      brandMap.set(br, (brandMap.get(br) || 0) + 1);
    }
    const brandCounts = {};
    for (const [br, cnt] of Array.from(brandMap.entries()).sort((a, b) => (b[1] - a[1]) || a[0].localeCompare(b[0], 'pt-BR'))) {
      brandCounts[br] = cnt;
    }

    const formatBuckets = buildCategoryFormatBuckets(deduped, targetCategory);
    const specialCounts = {
      zero: deduped.filter(p => hasZeroFlag(p?.name || '')).length,
      retornavel: deduped.filter(p => hasRetornavelFlag(p?.name || '')).length,
      comGas: deduped.filter(p => hasComGasFlag(p?.name || '')).length,
      semGas: deduped.filter(p => hasSemGasFlag(p?.name || '')).length
    };
    const flagshipRaw = selectOrderedShowcaseProducts(deduped, { queryIntent: 'category_list', maxTotal: 10 });
    recordSeen(flagshipRaw);
    turnState.lastSearchResults = flagshipRaw;

    const resolvedCat = rawMatches[0]?.category || targetCategory;
    return {
      category: resolvedCat,
      totalActiveInCategory: rawMatches.length,
      totalMatches: deduped.length,
      brandCount: brandMap.size,
      groundingRule: CATEGORY_GROUNDING_RULE,
      formatBuckets,
      brandCounts,
      specialCounts,
      flagshipSamples: flagshipRaw.map(p => toOverviewSample(p, { includeRawPrice: true, includeHasPhoto: true }))
    };
  }

  function toolGetProductDetails(args = {}) {
    const productIds = Array.isArray(args.productIds) ? args.productIds : [];
    const names = Array.isArray(args.names) ? args.names : [];
    const found = [];
    const seen = new Set();
    const notFound = [];

    for (const rawId of productIds) {
      const id = String(rawId || '').trim();
      if (!id) continue;
      const hit = activeById.get(id);
      if (hit) {
        if (!seen.has(hit.id)) {
          seen.add(hit.id);
          found.push(hit);
        }
      } else {
        notFound.push(id);
      }
    }

    for (const rawName of names) {
      const nm = String(rawName || '').trim();
      if (!nm) continue;
      const hit = findOrderItemCatalogMatch(activeProducts, Array.from(turnState.seenProductsById.values()), { rawName: nm });
      if (hit) {
        if (!seen.has(hit.id)) {
          seen.add(hit.id);
          found.push(hit);
        }
      } else {
        notFound.push(nm);
      }
    }

    recordSeen(found);
    const detailed = found.map(p => {
      const brand = detectDisplayBrand(p);
      const brandNorm = normalizeSearchText(brand || '');
      const siblingsRaw = brandNorm
        ? activeProducts.filter(cand =>
            cand.id !== p.id &&
            productMatchesCategoryLocal(cand, p.category || '') &&
            normalizeSearchText(detectDisplayBrand(cand) || '') === brandNorm
          )
        : [];
      const siblings = deduplicateIdenticalSkus(siblingsRaw).slice(0, 10);
      recordSeen(siblings);
      return {
        ...toCompactToolProduct(p),
        siblings: siblings.map(toCompactToolProduct)
      };
    });

    if (found.length > 0) turnState.lastSearchResults = found;
    return { products: detailed, notFound };
  }

  function toolCheckPriceExtreme(args = {}) {
    const mode = args.mode === 'most_expensive' ? 'most_expensive' : 'cheapest';
    const flagList = normalizeFlagList(args.flags);
    let pool = [];

    if (Array.isArray(args.productIds) && args.productIds.length > 0) {
      pool = args.productIds
        .map(id => activeById.get(String(id || '').trim()))
        .filter(Boolean);
    } else if (args.category || args.brand || args.size || flagList.length > 0) {
      pool = applyStructuredFilters(activeProducts, {
        category: args.category || '',
        brand: args.brand || '',
        size: args.size || '',
        flags: flagList
      });
    } else if (turnState.lastSearchResults.length > 0) {
      pool = turnState.lastSearchResults.slice();
    } else {
      const historyShown = collectLatestShownProducts(history, activeById);
      pool = historyShown.length > 0 ? historyShown : activeProducts.slice();
    }

    const deduped = deduplicateIdenticalSkus(pool);
    const priced = deduped.filter(p => parseMoneyVal(p?.price || '') > 0);
    if (priced.length === 0) {
      return {
        mode,
        poolCount: 0,
        winners: [],
        ties: [],
        topRanked: [],
        priceRange: null
      };
    }

    const available = priced.filter(p => p.availability !== 'esgotado');
    const base = available.length > 0 ? available : priced;

    const sorted = [...base].sort((a, b) => {
      const pa = parseMoneyVal(a.price);
      const pb = parseMoneyVal(b.price);
      if (pa !== pb) return mode === 'cheapest' ? pa - pb : pb - pa;
      return String(a.name || '').localeCompare(String(b.name || ''), 'pt-BR');
    });

    const bestVal = parseMoneyVal(sorted[0].price);
    const winnersRaw = sorted.filter(p => Math.abs(parseMoneyVal(p.price) - bestVal) < 0.001);
    const topRankedRaw = sorted.slice(0, 10);
    recordSeen(topRankedRaw);
    recordSeen(winnersRaw);

    const allPrices = base.map(p => parseMoneyVal(p.price)).sort((a, b) => a - b);
    return {
      mode,
      poolCount: base.length,
      winners: winnersRaw.map(toCompactToolProduct),
      ties: winnersRaw.length > 1 ? winnersRaw.map(toCompactToolProduct) : [],
      topRanked: topRankedRaw.map(toCompactToolProduct),
      priceRange: {
        min: formatMoneyPtBr(allPrices[0]),
        max: formatMoneyPtBr(allPrices[allPrices.length - 1]),
        minNumber: allPrices[0],
        maxNumber: allPrices[allPrices.length - 1]
      }
    };
  }

  function findOwnerConfirmedMatch(rawName = '') {
    for (const check of allPendingChecks) {
      if (check?.status === 'owner_confirmed' && matchesOwnerConfirmedItem(rawName, check)) {
        return check;
      }
    }
    return null;
  }

  function resolveOrderItem(it, isPix) {
    const rawProductId = String(it?.productId || '').trim();
    const rawName = String(it?.name || it?.product || '').trim();
    const qty = Math.max(1, Math.min(999, parseInt(it?.qty || it?.quantity || 1, 10) || 1));

    const ownerCheck = findOwnerConfirmedMatch(rawName);
    if (ownerCheck) {
      const unitVal = parseMoneyVal(ownerCheck.ownerPrice || '');
      return {
        resolved: {
          productId: '',
          product: String(ownerCheck.itemName || rawName).trim(),
          qty,
          unitPrice: unitVal > 0 ? formatMoneyPtBr(unitVal) : '0,00',
          subtotal: Number((unitVal * qty).toFixed(2)),
          ...(unitVal > 0 ? {} : { pricePending: true }),
          ownerConfirmed: true
        }
      };
    }

    const catMatch = findOrderItemCatalogMatch(
      activeProducts,
      Array.from(turnState.seenProductsById.values()),
      { productId: rawProductId, rawName }
    );
    if (!catMatch) {
      const ret = rawName ? retrieveCatalogForQuery(activeProducts, { incomingText: rawName, maxCount: 4 }) : null;
      return {
        unresolved: rawName || rawProductId || '(item vazio)',
        suggestions: (ret && Array.isArray(ret.candidates) ? deduplicateIdenticalSkus(ret.candidates).slice(0, 3) : [])
          .map(p => ({ id: p.id, name: p.name, price: p.price || '' }))
      };
    }

    recordSeen([catMatch]);
    const pixVal = parseMoneyVal(catMatch.pixPrice || '');
    const regVal = parseMoneyVal(catMatch.price || '');
    const unitVal = (isPix && pixVal > 0) ? pixVal : regVal;
    const pricePending = !(unitVal > 0);
    return {
      resolved: {
        productId: catMatch.id,
        product: catMatch.name,
        qty,
        unitPrice: unitVal > 0 ? formatMoneyPtBr(unitVal) : '0,00',
        subtotal: Number((unitVal * qty).toFixed(2)),
        ...(pricePending ? { pricePending: true } : {})
      }
    };
  }

  function toolManageOpenOrder(args = {}) {
    const action = String(args.action || '').trim().toLowerCase();
    const validActions = new Set(['quote', 'create', 'update', 'replace_item', 'request_cancel']);
    if (!validActions.has(action)) {
      return { ok: false, error: `Ação inválida: ${action}` };
    }

    if (action === 'request_cancel') {
      turnState.orderCancelledRequested = true;
      return {
        ok: true,
        action: 'request_cancel',
        cancelledInSystem: false,
        requireOwnerConfirm: true,
        message: 'Não é possível cancelar diretamente; avise que o responsável precisa confirmar o cancelamento.'
      };
    }

    const rawPay = String(args.paymentMethod || '').trim();
    const fallbackPay = (action === 'update' || action === 'replace_item')
      ? (recentOpenOrder?.paymentMethod || 'A combinar')
      : 'A combinar';
    const effectivePay = rawPay ? canonicalizePaymentMethod(rawPay) : fallbackPay;
    const isConvPay = isConvenioPayment(effectivePay);
    const convenioStatus = matchedClient
      ? (matchedClient.convenioActive === false ? 'inactive' : 'active')
      : (isConvPay ? 'unknown_new_client' : 'not_applicable');

    if (isConvPay && matchedClient?.convenioActive === false) {
      return {
        ok: false,
        action,
        convenioBlocked: true,
        convenioStatus: 'inactive',
        reason: 'Convênio inativo para este cliente no momento. Peça outra forma de pagamento (Pix, Dinheiro ou Cartão).'
      };
    }

    const isPix = String(effectivePay || '').toLowerCase().includes('pix');
    const deliveryAddress = String(args.deliveryAddress || '').trim() ||
      ((action === 'update' || action === 'replace_item') ? String(recentOpenOrder?.deliveryAddress || '').trim() : '');
    const notes = String(args.notes || '').trim() ||
      ((action === 'update' || action === 'replace_item') ? String(recentOpenOrder?.notes || '').trim() : '');

    if (action === 'replace_item') {
      if (!recentOpenOrder || !Array.isArray(recentOpenOrder.items) || recentOpenOrder.items.length === 0) {
        return {
          ok: false,
          action,
          error: 'Não há pedido em aberto com itens para substituir.'
        };
      }
      const oldHint = String(args.replaceOldProduct || '').trim();
      const newHint = String(args.replaceNewProduct || '').trim();
      if (!newHint) {
        return { ok: false, action, error: 'Informe o novo produto (replaceNewProduct).' };
      }

      let oldItemIndex = -1;
      if (oldHint) {
        oldItemIndex = recentOpenOrder.items.findIndex(it => matchesOpenOrderItemLocal(it, oldHint));
      } else if (recentOpenOrder.items.length === 1) {
        oldItemIndex = 0;
      }
      if (oldItemIndex === -1) {
        return {
          ok: false,
          action,
          error: `Item "${oldHint}" não encontrado no pedido em aberto.`,
          currentItems: recentOpenOrder.items.map(it => it.product)
        };
      }

      const oldItem = recentOpenOrder.items[oldItemIndex];
      const oldQty = Math.max(1, Math.min(999, parseInt(oldItem.qty || 1, 10) || 1));
      const explicitNewQty = parseInt(args.newQty, 10);
      const targetQty = Number.isFinite(explicitNewQty) && explicitNewQty > 0
        ? Math.min(999, explicitNewQty)
        : oldQty;

      // Prefer same size as old item when omitted in replaceNewProduct
      const oldSizes = extractSizes(oldItem.product || '');
      const newSizes = extractSizes(newHint);
      const seenList = Array.from(turnState.seenProductsById.values());
      let newProduct = activeById.get(newHint) || null;
      if (!newProduct && newSizes.length === 0 && oldSizes.length > 0) {
        newProduct = findOrderItemCatalogMatch(activeProducts, seenList, { rawName: `${newHint} ${oldSizes[0]}` });
      }
      if (!newProduct) {
        newProduct = findOrderItemCatalogMatch(activeProducts, seenList, { rawName: newHint });
      }
      if (!newProduct) {
        const ret = retrieveCatalogForQuery(activeProducts, { incomingText: newHint, maxCount: 4 });
        return {
          ok: false,
          action,
          error: `Novo produto "${newHint}" não encontrado no catálogo ativo.`,
          suggestions: deduplicateIdenticalSkus(ret.candidates || []).slice(0, 3).map(p => ({ id: p.id, name: p.name, price: p.price || '' }))
        };
      }
      recordSeen([newProduct]);

      const replaced = buildReplacedOrderState({
        recentOpenOrder,
        replacementSpec: { oldItemIndex, oldItem, oldQty, newQty: targetQty, newProduct },
        paymentMethod: effectivePay,
        products: activeProducts
      });

      const staged = {
        isUpdateToOpenOrder: true,
        replaceItems: true,
        items: replaced.items,
        total: replaced.total,
        ...(replaced.pricePending ? { pricePending: true } : {}),
        paymentMethod: replaced.paymentMethod,
        deliveryAddress,
        notes
      };
      turnState.detectedOrder = staged;

      return {
        ok: true,
        action: 'replace_item',
        replaceItems: true,
        replacedOldItem: oldItem.product,
        newItem: replaced.newItem,
        items: replaced.items,
        total: formatMoneyPtBr(replaced.total),
        totalNumber: replaced.total,
        paymentMethod: replaced.paymentMethod,
        deliveryAddress,
        notes,
        pricePending: Boolean(replaced.pricePending),
        needsPaymentQuestion: replaced.paymentMethod === 'A combinar',
        convenioStatus
      };
    }

    // quote / create / update
    const reqItems = Array.isArray(args.items) ? args.items : [];

    // Guard against creating/updating orders from pure meta-complaints with no explicit product intent
    if ((action === 'create' || action === 'update') && reqItems.length === 0 && !args.paymentMethod && !args.deliveryAddress && !args.notes) {
      return {
        ok: false,
        action,
        error: 'Informe ao menos um item ou dado de atualização (pagamento, endereço ou observação).'
      };
    }
    if (action === 'create' && isMetaOrComplaintMessage(incomingText) && reqItems.length === 0) {
      return {
        ok: false,
        action,
        error: 'Não crie pedido a partir de reclamação ou dúvida.'
      };
    }

    const resolvedItems = [];
    const unresolvedItems = [];
    const suggestions = [];

    if (reqItems.length > 0) {
      for (const rawItem of reqItems) {
        const res = resolveOrderItem(rawItem, isPix);
        if (res.resolved) {
          resolvedItems.push(res.resolved);
        } else {
          unresolvedItems.push(res.unresolved);
          for (const sg of (res.suggestions || [])) {
            if (!suggestions.some(x => x.id === sg.id)) suggestions.push(sg);
          }
        }
      }
      if (unresolvedItems.length > 0) {
        return {
          ok: false,
          action,
          error: `Itens não encontrados no catálogo ativo: ${unresolvedItems.join(', ')}`,
          unresolvedItems,
          suggestions: suggestions.slice(0, 5)
        };
      }
    } else if ((action === 'update' || action === 'quote') && recentOpenOrder && Array.isArray(recentOpenOrder.items) && recentOpenOrder.items.length > 0) {
      for (const it of recentOpenOrder.items) {
        const res = resolveOrderItem({ productId: it.productId, name: it.product, qty: it.qty }, isPix);
        if (res.resolved) {
          resolvedItems.push(res.resolved);
        } else {
          const qty = Math.max(1, parseInt(it.qty || 1, 10) || 1);
          const unitVal = parseMoneyVal(it.unitPrice || '0');
          resolvedItems.push({
            productId: it.productId || '',
            product: String(it.product || '').trim(),
            qty,
            unitPrice: unitVal > 0 ? formatMoneyPtBr(unitVal) : '0,00',
            subtotal: Number((unitVal * qty).toFixed(2)),
            ...(unitVal > 0 ? {} : { pricePending: true })
          });
        }
      }
    } else {
      return {
        ok: false,
        action,
        error: 'Nenhum item informado para calcular o pedido.'
      };
    }

    const total = Number(resolvedItems.reduce((s, it) => s + Number(it.subtotal || 0), 0).toFixed(2));
    const pricePending = resolvedItems.some(it => it.pricePending === true);

    if (action === 'create' || action === 'update') {
      turnState.detectedOrder = {
        isUpdateToOpenOrder: action === 'update' && Boolean(recentOpenOrder),
        items: resolvedItems,
        total,
        ...(pricePending ? { pricePending: true } : {}),
        paymentMethod: effectivePay,
        deliveryAddress,
        notes
      };
    }

    return {
      ok: true,
      action,
      replaceItems: false,
      items: resolvedItems,
      total: formatMoneyPtBr(total),
      totalNumber: total,
      paymentMethod: effectivePay,
      deliveryAddress,
      notes,
      pricePending,
      needsPaymentQuestion: effectivePay === 'A combinar',
      convenioStatus
    };
  }

  function toolEscalateToOwner(args = {}) {
    const kind = args.kind === 'faq' ? 'faq' : 'stock';
    const rawItemName = String(args.itemName || '').trim();
    const parsedQty = args.qty !== undefined && args.qty !== null && parseInt(args.qty, 10) > 0
      ? Math.min(999, parseInt(args.qty, 10))
      : null;
    const normalizedStock = kind === 'stock'
      ? splitLeadingStockQty(rawItemName, parsedQty)
      : { itemName: rawItemName, qty: parsedQty };
    const itemName = normalizedStock.itemName;
    const qty = normalizedStock.qty;
    const notes = String(args.notes || '').trim().slice(0, 240);

    if (!itemName) {
      return { ok: false, blocked: true, reason: 'Informe itemName para consultar o responsável.', matches: [] };
    }

    if (isConfusionOrClarificationCue(incomingText) || isPureCancelCueLocal(incomingText)) {
      return {
        ok: false,
        blocked: true,
        reason: 'Mensagem de confusão ou cancelamento não deve acionar o responsável.',
        matches: []
      };
    }

    const itemNorm = normalizeSearchText(itemName);

    // Check existing pending / owner_confirmed checks for deduplication
    const existingPending = allPendingChecks.find(c =>
      c &&
      c.status === 'awaiting_owner' &&
      (c.kind || 'stock') === kind &&
      normalizeSearchText(c.itemName || c.question || '') === itemNorm
    );
    if (existingPending) {
      return {
        ok: true,
        escalated: false,
        alreadyPending: true,
        kind,
        itemName,
        note: 'Já existe uma consulta pendente com o responsável para este item. Avise naturalmente que já estamos aguardando o retorno dele.'
      };
    }

    if (kind === 'stock') {
      const ownerConfirmed = findOwnerConfirmedMatch(itemName);
      if (ownerConfirmed) {
        return {
          ok: false,
          blocked: true,
          reason: 'O responsável já confirmou este item recentemente.',
          matches: [],
          ownerConfirmation: {
            itemName: ownerConfirmed.itemName,
            ownerReply: ownerConfirmed.ownerReply || '',
            ownerPrice: ownerConfirmed.ownerPrice || ''
          }
        };
      }

      let cachedRetShield = null;
      const getRetShield = () => {
        if (!cachedRetShield) {
          const ret = retrieveCatalogForQuery(activeProducts, { incomingText: itemName, maxCount: 10 });
          const cls = ret?.classification || null;
          const compatCandidates = (Array.isArray(ret?.candidates) ? ret.candidates : [])
            .filter(p => hasCompatiblePolarity(itemName, p?.name || ''));
          cachedRetShield = {
            ret,
            cls,
            hasBrandOrCat: Boolean(cls && (cls.matchedBrand || cls.matchedCategory)),
            compatCandidates
          };
        }
        return cachedRetShield;
      };

      // Guard 1: already active in catalog (exact/fuzzy/open order), honoring polarity & brand/category
      if (isKnownActiveCatalogItem(activeProducts, itemName, recentOpenOrder)) {
        const { ret, cls, hasBrandOrCat, compatCandidates } = getRetShield();
        const hasExactActive = activeProducts.some(p => normalizeSearchText(p?.name || '') === itemNorm);
        const hasOpenOrderMatch = Boolean(
          recentOpenOrder &&
          Array.isArray(recentOpenOrder.items) &&
          recentOpenOrder.items.some(it => {
            const oName = String(it?.product || '');
            const oNorm = normalizeSearchText(oName);
            if (!oNorm || !itemNorm) return false;
            if (!(oNorm === itemNorm || oNorm.includes(itemNorm) || itemNorm.includes(oNorm))) return false;
            if (!hasCompatiblePolarity(itemName, oName)) return false;
            if (hasBrandOrCat) {
              const cat = activeById.get(String(it?.productId || ''))?.category || 'Produto';
              if (!productSatisfiesQueryConstraints({ name: oName, category: cat, active: true }, cls)) return false;
            }
            return true;
          })
        );
        const fuzzyHit = findOrderItemCatalogMatch(activeProducts, [], { rawName: itemName });
        const hasValidFuzzyHit = Boolean(
          fuzzyHit &&
          hasCompatiblePolarity(itemName, fuzzyHit.name || '') &&
          (!hasBrandOrCat || productSatisfiesQueryConstraints(fuzzyHit, cls))
        );
        const hasStrictShieldHit = Boolean(
          ret &&
          !ret.isOutOfMenu &&
          compatCandidates.length > 0 &&
          hasStrictCatalogCandidate(compatCandidates, cls, itemName)
        );
        if (hasExactActive || hasOpenOrderMatch || hasValidFuzzyHit || hasStrictShieldHit) {
          const matches = deduplicateIdenticalSkus(compatCandidates).slice(0, 5);
          recordSeen(matches);
          return {
            ok: false,
            blocked: true,
            reason: 'Este item já existe no catálogo ativo — responda diretamente com os produtos encontrados sem acionar o responsável.',
            matches: matches.map(toCompactToolProduct)
          };
        }
      }

      // Guard 2: multi-item label whose parts all exist in catalog
      if (itemName.includes(',') || /\s+e\s+/i.test(itemName)) {
        const multiCheck = analyzeRequestedItemsAgainstCatalog(activeProducts, { incomingText: itemName, history: [] });
        if (multiCheck && multiCheck.availableMatches.length > 0 && multiCheck.missingItems.length === 0) {
          recordSeen(multiCheck.availableMatches);
          return {
            ok: false,
            blocked: true,
            reason: 'Todos os itens já existem no catálogo ativo.',
            matches: deduplicateIdenticalSkus(multiCheck.availableMatches).slice(0, 5).map(toCompactToolProduct)
          };
        }
      }

      // Guard 3: suspicious label / stopword / payment / store typo shield
      if (isSuspiciousStockItemLabel(itemName)) {
        return {
          ok: false,
          blocked: true,
          reason: `"${itemName}" não parece um produto válido (parece termo de pagamento, loja ou conversa). Responda diretamente sem acionar o responsável.`,
          matches: []
        };
      }

      const canonPay = canonicalizePaymentMethod(itemName);
      if (isConvenioPayment(itemName) || (canonPay && canonPay !== itemName && canonPay !== 'A combinar')) {
        return {
          ok: false,
          blocked: true,
          reason: `"${itemName}" parece forma de pagamento (${canonPay}), não produto.`,
          matches: []
        };
      }

      const { ret: retShield, cls: shieldCls, compatCandidates: shieldCompatCandidates } = getRetShield();
      const shieldIntent = shieldCls?.intent;
      if (['payment_info', 'store_info', 'greeting', 'catalog_overview'].includes(shieldIntent)) {
        return {
          ok: false,
          blocked: true,
          reason: `"${itemName}" foi classificado como "${shieldIntent}", não como falta de produto. Responda diretamente.`,
          matches: []
        };
      }
      if (
        retShield &&
        !retShield.isOutOfMenu &&
        shieldCompatCandidates.length > 0 &&
        hasStrictCatalogCandidate(shieldCompatCandidates, shieldCls, itemName)
      ) {
        const matches = deduplicateIdenticalSkus(shieldCompatCandidates).slice(0, 5);
        recordSeen(matches);
        return {
          ok: false,
          blocked: true,
          reason: 'Foram encontrados produtos equivalentes no catálogo ativo.',
          matches: matches.map(toCompactToolProduct)
        };
      }
    } else {
      // FAQ escalation: check if already answered in learnedFaq
      const learnedHit = findMatchingLearnedFaq(validLearnedFaq, itemName);
      if (learnedHit?.entry && !isPoisonedLearnedAnswer(learnedHit.entry.a)) {
        return {
          ok: false,
          blocked: true,
          reason: 'Já existe uma resposta aprendida para esta dúvida.',
          matches: [],
          learnedAnswer: learnedHit.entry.a
        };
      }
    }

    turnState.pendingStockCheckOut = {
      kind,
      itemName,
      ...(qty ? { qty } : {}),
      ...(notes ? { notes } : {})
    };
    turnState.needsOwnerHelp = true;

    return {
      ok: true,
      escalated: true,
      kind,
      itemName,
      qty,
      note: 'Avise naturalmente que vai confirmar com o responsável e retornar em breve (NÃO invente prazo nem preço).'
    };
  }

  function toolSearchLearnedFaq(args = {}) {
    const query = String(args.query || '').trim();
    if (!query || validLearnedFaq.length === 0) {
      return { matched: null, candidates: [] };
    }

    const hit = findMatchingLearnedFaq(validLearnedFaq, query);
    const matchedEntry = (hit && hit.entry && !isPoisonedLearnedAnswer(hit.entry.a)) ? hit.entry : null;
    const matched = matchedEntry
      ? {
          q: matchedEntry.q || '',
          a: matchedEntry.a || '',
          kind: matchedEntry.kind || 'faq',
          itemName: matchedEntry.itemName || '',
          available: matchedEntry.available,
          price: matchedEntry.price || '',
          score: Number((hit.score || 1).toFixed(3))
        }
      : null;

    // Collect up to 3 partial fuzzy candidates excluding the exact matched entry
    const qToks = extractFaqTokens(query);
    const candidates = [];
    if (qToks.length > 0) {
      for (const entry of validLearnedFaq) {
        if (entry === matchedEntry) continue;
        const keyText = entry.kind === 'stock' ? (entry.itemName || entry.q || '') : (entry.q || '');
        const keyToks = extractFaqTokens(keyText);
        if (keyToks.length === 0) continue;
        let hits = 0;
        for (const qt of qToks) {
          if (keyToks.some(kt => kt === qt || fuzzyTokenMatch(qt, kt, { protectExact: true }))) {
            hits += 1;
          }
        }
        if (hits > 0) {
          const score = hits / Math.max(keyToks.length, qToks.length);
          candidates.push({
            q: entry.q || '',
            a: entry.a || '',
            kind: entry.kind || 'faq',
            itemName: entry.itemName || '',
            available: entry.available,
            price: entry.price || '',
            score: Number(score.toFixed(3))
          });
        }
      }
      candidates.sort((a, b) => b.score - a.score);
    }

    return {
      matched,
      candidates: candidates.slice(0, 3)
    };
  }

  function toolGetStoreInfo(args = {}) {
    const topic = String(args.topic || 'all').trim().toLowerCase() || 'all';
    const phones = [];
    const connectedDigits = String(workspace.whatsapp?.phoneNumber || '').replace(/\D/g, '');
    if (connectedDigits.length >= 10) {
      phones.push({ label: 'WhatsApp Principal', phone: `+${connectedDigits}` });
    }
    const extraPhones = Array.isArray(biz.additionalPhones) ? biz.additionalPhones : [];
    for (const entry of extraPhones) {
      const num = typeof entry === 'string' ? entry.trim() : String(entry?.phone || '').trim();
      if (!num) continue;
      const lbl = typeof entry === 'object' ? String(entry?.label || 'Telefone adicional').trim() : 'Telefone adicional';
      phones.push({ label: lbl, phone: num });
    }

    const paymentMethods = {
      accepted: Array.isArray(biz.paymentMethods) && biz.paymentMethods.length > 0
        ? biz.paymentMethods
        : ['Pix', 'Dinheiro', 'Cartão (Crédito/Débito)', 'Convênio (Marcar)'],
      convenioInfo: biz.convenioInfo || 'Convênio (marcar na conta) disponível para clientes cadastrados com convênio ativo.',
      ...(matchedClient ? {
        clientConvenioStatus: matchedClient.convenioActive === false ? 'INATIVO' : 'ATIVO',
        clientDebtBalance: formatMoneyPtBr(Number(matchedClient.debtBalance || 0))
      } : {})
    };

    const all = {
      name: biz.name || 'Nosso Negócio',
      niche: biz.niche || '',
      hours: biz.hours || 'Segunda a Sexta, 09h às 18h',
      address: biz.address || 'Conforme informado',
      phones,
      paymentMethods,
      faq: biz.faq || [],
      doRules: String(biz.doRules || '').trim(),
      dontRules: String(biz.dontRules || '').trim(),
      noEmoji,
      scheduling: {
        enabled: Boolean(workspace.automations?.schedulingEnabled || biz.schedulingEnabled),
        info: String(biz.schedulingInfo || workspace.automations?.schedulingMessage || '').trim()
      }
    };

    if (topic === 'hours') return { name: all.name, hours: all.hours };
    if (topic === 'address') return { name: all.name, address: all.address };
    if (topic === 'phones') return { name: all.name, phones: all.phones };
    if (topic === 'payment') return { name: all.name, paymentMethods: all.paymentMethods };
    if (topic === 'faq') return { name: all.name, faq: all.faq };
    if (topic === 'rules') return { doRules: all.doRules, dontRules: all.dontRules, noEmoji: all.noEmoji };
    return all;
  }

  function toolAttachProductPhotos(args = {}) {
    const rawIds = Array.isArray(args.productIds) ? args.productIds : [];
    const attached = [];
    const skippedNoPhoto = [];
    const skippedInvalid = [];
    const seenIds = new Set();
    const seenImgUrls = new Set();

    for (const rawId of rawIds) {
      const id = String(rawId || '').trim();
      if (!id || seenIds.has(id)) continue;
      // Accept IDs seen in this turn, from lastShownProductCards, or directly active in catalog
      const product =
        turnState.seenProductsById.get(id) ||
        (lastShownProductIds.has(id) ? activeById.get(id) : null) ||
        activeById.get(id);
      if (!product) {
        skippedInvalid.push(id);
        continue;
      }
      if (!hasPhotoUrl(product)) {
        skippedNoPhoto.push({ id: product.id, name: product.name });
        continue;
      }
      const imgUrl = String(product.imageUrl).trim();
      if (seenImgUrls.has(imgUrl)) continue;
      seenIds.add(id);
      seenImgUrls.add(imgUrl);
      recordSeen([product]);
      attached.push(toProductCard(product));
      if (attached.length >= MAX_ATTACHED_PHOTOS) break;
    }

    turnState.attachedPhotos = attached;
    turnState.groupedPhotos = Boolean(args.grouped || attached.length >= 4);

    return {
      ok: true,
      attachedCount: attached.length,
      attached: attached.map(p => ({ id: p.id, name: p.name, price: p.price || '' })),
      skippedNoPhoto,
      ...(skippedInvalid.length > 0 ? { skippedInvalid } : {}),
      grouped: turnState.groupedPhotos,
      note: attached.length > 0
        ? `As ${attached.length} foto(s) serão enviadas em ordem logo abaixo da mensagem.`
        : 'Nenhuma foto válida disponível para anexar.'
    };
  }

  const handlers = {
    search_catalog: toolSearchCatalog,
    get_category_overview: toolGetCategoryOverview,
    get_product_details: toolGetProductDetails,
    check_price_extreme: toolCheckPriceExtreme,
    manage_open_order: toolManageOpenOrder,
    escalate_to_owner: toolEscalateToOwner,
    search_learned_faq: toolSearchLearnedFaq,
    get_store_info: toolGetStoreInfo,
    attach_product_photos: toolAttachProductPhotos
  };

  function execute(name, args = {}) {
    const cleanName = String(name || '').trim();
    const fn = handlers[cleanName];
    if (!fn) {
      turnState.toolCallsExecuted.push({ name: cleanName, ok: false });
      return { ok: false, error: `Ferramenta desconhecida: ${cleanName}` };
    }
    try {
      const result = fn(args && typeof args === 'object' ? args : {});
      turnState.toolCallsExecuted.push({ name: cleanName, ok: result?.ok !== false });
      return result;
    } catch (err) {
      turnState.toolCallsExecuted.push({ name: cleanName, ok: false });
      return { ok: false, error: err?.message || `Erro ao executar ${cleanName}` };
    }
  }

  function getTurnState() {
    return {
      seenProductsById: turnState.seenProductsById,
      seenProducts: Array.from(turnState.seenProductsById.values()),
      attachedPhotos: turnState.attachedPhotos.slice(),
      groupedPhotos: turnState.groupedPhotos,
      detectedOrder: turnState.detectedOrder,
      pendingStockCheckOut: turnState.pendingStockCheckOut,
      needsOwnerHelp: turnState.needsOwnerHelp,
      orderCancelledRequested: turnState.orderCancelledRequested,
      toolCallsExecuted: turnState.toolCallsExecuted.slice()
    };
  }

  return { execute, getTurnState };
}

module.exports = {
  AI_TOOL_DEFINITIONS,
  createToolExecutor
};
