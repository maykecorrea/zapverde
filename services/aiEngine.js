const fs = require('fs');
const path = require('path');
const { isConvenioPayment, canonicalizePaymentMethod } = require('./convenioHelper');
const {
  splitGluedTokens,
  fuzzyTokenMatch,
  hasEmojiForbidden,
  phonesMatchBR,
  GROUPED_PHOTO_PROMISE_RE,
  stripInternalProductIds,
  normalizeWhatsAppFormatting,
  stripLeakedErpCodes,
  stripEmojisPreserveLines
} = require('./textMatcher');
const {
  getAiHistoryLimit,
  getGroqVisionModels,
  getPublicProviderSummary,
  resolveGroqKey,
  callChatCompletion
} = require('./aiProvider');
const {
  AI_TOOL_DEFINITIONS,
  createToolExecutor
} = require('./aiTools');
const catalogSearch = require('./catalogSearch');
const {
  normalizeSearchText,
  canonicalizeQueryTokens,
  getDistinctiveQueryTokens,
  extractSizes,
  hasZeroFlag,
  hasRetornavelFlag,
  hasComGasFlag,
  hasSemGasFlag,
  hasLataOnlyFlag,
  hasLongNeckFlag,
  hasLitraoFlag,
  hasStrictCatalogCandidate,
  analyzeRequestedItemsAgainstCatalog,
  classifyQueryIntent,
  retrieveCatalogForQuery,
  validateMatchedProductsForReply,
  buildDeterministicCatalogReply,
  deduplicateIdenticalSkus,
  detectDisplayBrand,
  isMetaOrComplaintMessage,
  isCourtesyOrAckMessage,
  isSuspiciousStockItemLabel,
  isInternalCodeOnlyDesc,
  formatProductCardCaption,
  parseMoneyVal
} = catalogSearch;

const FLEX_PRICE_RE = /(?:r\$\s*\d+(?:[.,]\d{1,2})?|\b\d+[.,]\d{2}\b|\b\d+\s*reais\b)/i;

function replyHasAnyPrice(text = '') {
  return FLEX_PRICE_RE.test(String(text || ''));
}

function replyMentionsPrice(text = '', priceStr = '') {
  const raw = String(text || '');
  if (!raw || !priceStr) return false;
  if (raw.includes(priceStr)) return true;
  const val = parseMoneyVal(priceStr);
  if (!(val > 0)) return false;
  const dotStr = val.toFixed(2);
  const commaStr = dotStr.replace('.', ',');
  if (raw.includes(dotStr) || raw.includes(commaStr)) return true;
  if (Math.abs(val - Math.round(val)) < 0.001) {
    const intStr = String(Math.round(val));
    const intPriceRe = new RegExp(`(?:r\\$\\s*${intStr}(?![\\d.,])|\\b${intStr}\\s*reais\\b|\\b${intStr}[.,]00\\b)`, 'i');
    if (intPriceRe.test(raw)) return true;
  }
  return false;
}

function tokenMatchesListFuzzy(tok, targetSet, targetList = [], { allowShortAliases = false, protectExact = true } = {}) {
  if (!tok) return false;
  if (targetSet.has(tok)) return true;
  if (allowShortAliases) {
    if (tok === 'glo' && targetSet.has('gelo')) return true;
    if (tok === 'lta' && targetSet.has('lata')) return true;
  }
  for (const cand of targetList) {
    if (cand && fuzzyTokenMatch(tok, cand, { protectExact })) return true;
  }
  return false;
}

function checkConfusionCue(raw = '') {
  if (typeof catalogSearch.isConfusionOrClarificationCue === 'function') {
    return Boolean(catalogSearch.isConfusionOrClarificationCue(raw));
  }
  const trimmed = String(raw || '').trim();
  if (!trimmed) return false;
  if (/^\?+$/.test(trimmed)) return true;
  const norm = normalizeSearchText(trimmed);
  if (!norm) return false;
  if (/\b(preco|valor|custa|cerveja|refri|refrigerante|agua|coca|tem|vendem|horario|endereco)\b/.test(norm)) {
    return false;
  }
  return /^(?:qu[eê]+|o\s*q(?:u[eê]+)?|qq|q|como\s+assim|cm\s+assim|hein+|h[aã]n+|ahn+|n(?:ao)?\s+entendi(?:\s+nada)?)$/.test(norm) ||
    /^oi\s*\?+$/.test(trimmed.toLowerCase());
}

const ORDER_CORRECTION_EXTRA_RE = /\b(?:na\s+verdade|na\s+vdd|era\s+(?:pra|para)\s+ser|troca(?:r)?\s+.+\s+(?:por|para|pra)|troca(?:r)?\s+(?:por|para|pra)|muda(?:r)?\s+.+\s+(?:para|pra|por)|muda(?:r)?\s+(?:para|pra|por)|substitu[ia](?:r)?\s+.+\s+(?:por|para|pra)|ao\s+inves\b|(?:nao|n|num|nn|naum)\s+(?:e|eh|era|foi|pedi|quero|qro)\s+[a-z0-9].+\s+(?:e|eh|era|mas\s+e|mas\s+sim|quero|qro|manda|mnda|bota|poe|coloca|pedi)\s+[a-z0-9]|tira(?:r)?|remove(?:r)?|esq(?:ue)?ce|dx\s+quieto|deixa\s+qu(?:i)?eto|deixa\s+p(?:ra)?\s+la|mudei\s+de\s+ideia|cancl(?:a|e|ar)?|cancela(?:r)?|cnsela|canclea|de[sz]ist[io]|(?:nao|n|num|nn|naum)\s+(?:quero|qro|qr)\s+mais|(?:bota|poe|coloca|quero|qro|manda|mnda)?\s*so\s+\d+)\b/;

function checkOrderCorrectionOrCancelCue(raw = '') {
  if (typeof catalogSearch.isOrderCorrectionOrCancelCue === 'function' && catalogSearch.isOrderCorrectionOrCancelCue(raw)) {
    return true;
  }
  const norm = normalizeSearchText(raw);
  if (!norm) return false;
  return ORDER_CORRECTION_EXTRA_RE.test(norm);
}

function isPureCancelCue(raw = '') {
  const norm = normalizeSearchText(raw);
  if (!norm || norm.length > 70) return false;
  return /^(?:(?:ah|ai|olha|deixa|dx|pode)\s+)?(?:esq(?:ue)?c(?:e|i)?(?:\s+(?:o\s+pedido|tudo|td|isso))?|(?:deixa|dx)\s+(?:qu(?:i)?eto|p(?:ra)?\s+la)(?:\s+(?:o\s+pedido|tudo|td|isso))?|mudei\s+de\s+ideia|de[sz]ist[io]|(?:nao|n|num|nn|naum)\s+(?:quero|qro|qr)\s+mais|(?:cancela(?:r)?|cancla|cnsela|canclea)(?:\s+(?:o\s+pedido|tudo|td|isso|esse|a[ií]))?)(?:\s+(?:entao|ent|pfv?|por\s+favor|ai|blz|valeu|vlw|obg))?$/.test(norm);
}

function preNormalizeModifierText(raw = '') {
  const lowered = String(raw || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\bc\/\s*(?:gas|g)\b/g, ' com gas ')
    .replace(/\bs\/\s*(?:gas|g)\b/g, ' sem gas ')
    .replace(/\bs\/\s*acuc(?:ar|or)?\b/g, ' sem acucar ')
    .replace(/\bs\/\s*alc(?:ool)?\b/g, ' sem alcool ')
    .replace(/\b0[.,]0\s*%?\b/g, ' zero ')
    .replace(/\bcm\s+(?:gas|gs)\b/g, ' com gas ')
    .replace(/\bsm\s+(?:gas|gs)\b/g, ' sem gas ')
    .replace(/\bsem\s+acuc[ao]r\b/g, ' sem acucar ')
    .replace(/\bsem\s+alco+l\b/g, ' sem alcool ')
    .replace(/\bno\s+(?:piks|piz|px|pics|pyx)\b/g, ' no pix ')
    .replace(/\bno\s+(?:convenho|conveio|conveinio|cnvenio)\b/g, ' no convenio ')
    .replace(/\bno\s+(?:dinhero|dinhiero|dinhro)\b/g, ' em dinheiro ')
    .replace(/\bno\s+(?:carto|crtao)\b/g, ' no cartao ');
  const split = splitGluedTokens(lowered);
  return normalizeSearchText(split || lowered);
}

function isBareOptionModifierMessage(raw = '') {
  const norm = preNormalizeModifierText(raw);
  if (!norm) return false;
  const wordCount = norm.split(/\s+/).filter(Boolean).length;
  if (wordCount > 7) return false;
  return /^(?:(?:quero|qro|pode\s+ser|manda|mnda|me\s+ve|prefiro|escolho|leva|vou\s+querer|fica(?:\s+com)?)\s+)?(?:(?:a|o|em|de|da|do)\s+)*(?:vidr[oa]?|gar(?:r)?afa\s+de\s+vidr[oa]?|descartav(?:e)?l|retornav(?:e)?l|pet|plastico|lata|lta|latao|ltao|log(?:n)?\s*neck|long\s*neck|gar(?:r)?afa|z(?:e)?r(?:r)?o|sem\s+acucar|sem\s+alcool|normal|tradicional|comum|com\s+gas|sem\s+gas|gelad[ao]|gelda|natural|quente|primeir[ao]|primera|primero|segund[ao]|segnda|segndo|terceir[ao]|tercera|tercero|ultim[ao]|ultma|ultmo|mais\s+barat[ao]|mais\s+barta|mais\s+car[ao]|mais\s+cra|maior|menor|ess[ae](?:\s+(?:msm|mesmo|ai|da\s+foto))?|qualquer\s+um[a]?|tanto\s+faz|pode\s+ser|essa\s+da\s+foto)(?:\s+(?:por\s+favor|pfv?|obg(?:d)?|blz|valeu|vlw|msm|mesmo|entao|ai|pra\s+mim|no\s+pix|em\s+dinheiro|no\s+cartao|no\s+convenio)){0,2}$/.test(norm);
}

function dedupIdenticalPromptSkus(products = []) {
  return deduplicateIdenticalSkus(products);
}

function checkCourtesyOrAck(raw = '') {
  if (isCourtesyOrAckMessage(raw)) return true;
  const trimmed = String(raw || '').trim();
  if (!trimmed) return false;
  const withoutEmoji = trimmed.replace(/[\p{Extended_Pictographic}\uFE0F\u200D\s]+/gu, '');
  if (!withoutEmoji) return true;
  const norm = normalizeSearchText(trimmed);
  if (!norm) return false;
  return /^(?:(?:show|top|blz|beleza|otimo|perfeito|fechado|fechou|valeu|vlw|tmj|flw|obg|obgd|obrigad[oa]|muito\s+obrigad[oa]|pfv|por\s+favor|ok|okay|ta\s+bom|tudo\s+bem|tranquilo|maravilha|combinado|boa|isso|certo|aham|uhum|kkk+|rs(?:rs)*|haha+(?:ha)*|hehe+(?:he)*|hue+)(?:\s+|$)){1,4}$/.test(norm);
}

function formatCardCaptionSafe(product, { noEmoji = false } = {}) {
  const caption = formatProductCardCaption(product, { noEmoji });
  return noEmoji ? stripEmojisPreserveLines(caption) : caption;
}

function isMissingItemsComplaintCue(raw = '') {
  const norm = normalizeSearchText(raw);
  if (!norm) return false;
  return (
    /\b(?:pq|pque|porq|pk|por\s*que|porque)\b(?:\s+[a-z0-9]+){0,4}\s+\b(?:n|nao|num|nn|naum)\b(?:\s+[a-z0-9]+){0,3}\s+\b(?:mand(?:o|ou)|envi(?:o|ou)|mostr(?:o|ou)|pass(?:o|ou)|respond(?:e|eu)|coloc(?:o|ou)|incluiu|listou)\b/.test(norm) ||
    /\b(?:mand(?:o|ou)|envi(?:o|ou)|mostr(?:o|ou)|pass(?:o|ou))\s+(?:(?:tudo|td)\s+junto|separado)\b/.test(norm) ||
    /\b(?:falt(?:o|ou|a)|(?:ta|esta|ficou|veio)\s+falt(?:ando|ndo)|(?:nao|n|num|nn|naum)\s+veio|(?:nao|n|num|nn|naum)\s+(?:mand(?:o|ou)|envi(?:o|ou)|mostr(?:o|ou)|pass(?:o|ou)|coloc(?:o|ou)|incluiu|listou))\b/.test(norm) ||
    /\b(?:cade|kd)\s+(?:a|o|as|os)\b/.test(norm)
  );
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

function detectBrandLabel(product) {
  if (!product) return '';
  if (typeof catalogSearch.detectDisplayBrand === 'function') {
    return String(catalogSearch.detectDisplayBrand(product) || '').trim();
  }
  const toks = getDistinctiveQueryTokens(canonicalizeQueryTokens(product.name || ''));
  return toks[0] ? toks[0].charAt(0).toUpperCase() + toks[0].slice(1) : '';
}

function canonicalBrandKey(brandLabel = '') {
  return canonicalizeQueryTokens(brandLabel).join(' ') || normalizeSearchText(brandLabel);
}

function findProductPositionInReply(product, replyText = '') {
  const fullReply = String(replyText || '');
  if (!fullReply || !product?.name) return -1;

  const pNameNorm = normalizeSearchText(product.name);
  const pToks = canonicalizeQueryTokens(product.name);
  const pSizes = extractSizes(product.name);
  const pIsZero = hasZeroFlag(product.name);
  const pIsRet = hasRetornavelFlag(product.name);
  const pComGas = hasComGasFlag(product.name);
  const pSemGas = hasSemGasFlag(product.name);
  const pDistinct = Array.from(new Set(getDistinctiveQueryTokens(pToks)));

  const lines = fullReply.split(/\r?\n/);
  // Pass 1: exact normalized product name containment always wins over fuzzy brand mentions in summary lines
  let cursor = 0;
  for (const line of lines) {
    const lineStart = cursor;
    cursor += line.length + 1;
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (/^[•\-*]?\s*\*?(?:descri[cç][aã]o|pre[cç]o|no\s+pix|status|link|valor|total|pagamento|marcas|destaques)\s*:?\*?/i.test(trimmed)) {
      continue;
    }
    const lNorm = normalizeSearchText(line);
    if (!lNorm) continue;
    if (pNameNorm.length >= 3 && lNorm.includes(pNameNorm)) {
      return lineStart;
    }
  }

  // Pass 2: fuzzy token + size + variant fallback (skipping category/format summary lines)
  cursor = 0;
  for (const line of lines) {
    const lineStart = cursor;
    cursor += line.length + 1;
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (/^[•\-*]?\s*\*?(?:descri[cç][aã]o|pre[cç]o|no\s+pix|status|link|valor|total|pagamento|marcas|destaques)\s*:?\*?/i.test(trimmed)) {
      continue;
    }
    if (/\(\s*\d+\s+op[cç][aãõo]es?\b/i.test(trimmed)) {
      continue;
    }

    const lNorm = normalizeSearchText(line);
    if (!lNorm) continue;
    const lToks = canonicalizeQueryTokens(line);
    const lSet = new Set(lToks);
    const lSizes = extractSizes(line);

    if (hasZeroFlag(line) !== pIsZero) continue;
    if (hasRetornavelFlag(line) !== pIsRet) continue;
    if (pComGas && !hasComGasFlag(line)) continue;
    if (pSemGas && !hasSemGasFlag(line)) continue;
    if (pSizes.length > 0) {
      if (lSizes.length === 0) continue;
      if (!pSizes.some(sz => lSizes.includes(sz))) continue;
      if (lSizes.some(sz => !pSizes.includes(sz))) continue;
    } else if (lSizes.length > 0) {
      continue;
    }

    if (pDistinct.length > 0) {
      const matched = pDistinct.filter(dt => tokenMatchesListFuzzy(dt, lSet, lToks, { allowShortAliases: true })).length;
      if (tokenMatchesListFuzzy(pDistinct[0], lSet, lToks, { allowShortAliases: true }) && matched >= Math.ceil(pDistinct.length * 0.6)) {
        return lineStart;
      }
    }
  }
  return -1;
}

function orderMatchedProductsByReply(matchedProducts = [], replyText = '') {
  if (!Array.isArray(matchedProducts) || matchedProducts.length <= 1) {
    return Array.isArray(matchedProducts) ? matchedProducts.slice() : [];
  }
  return matchedProducts
    .map((item, idx) => ({ item, idx, pos: findProductPositionInReply(item, replyText) }))
    .sort((a, b) => {
      const aFound = a.pos >= 0;
      const bFound = b.pos >= 0;
      if (aFound !== bFound) return aFound ? -1 : 1;
      if (aFound && a.pos !== b.pos) return a.pos - b.pos;
      return a.idx - b.idx;
    })
    .map(x => x.item);
}

function countListedOptionsInReply(replyText = '') {
  const lines = String(replyText || '').split(/\r?\n/);
  const metaBulletRe = /^\s*(?:•|-|\*)\s*\*?(?:pre[cç]o|no\s+pix|descri[cç][aã]o|status|link|obs(?:erva[cç][aã]o)?|valor|total|pagamento|endere[cç]o|hor[aá]rio|whatsapp|telefone)\s*:?\*?/i;
  const bulletRe = /^\s*(?:•|-|\*|\d+[.)])\s+\S/;
  const cardHeaderRe = /^\s*(?:[\p{Extended_Pictographic}\uFE0F\u200D]+\s*)?\*[^*\n]{3,90}\*\s*$/u;
  const nextMetaRe = /^\s*(?:•|-|\*)\s*\*?(?:pre[cç]o|valor|no\s+pix|descri[cç][aã]o|status)\s*:?\*?/i;

  let count = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) continue;
    if (bulletRe.test(line)) {
      if (!metaBulletRe.test(line)) count += 1;
      continue;
    }
    if (cardHeaderRe.test(line)) {
      for (let j = i + 1; j < lines.length; j++) {
        if (!lines[j].trim()) continue;
        if (nextMetaRe.test(lines[j])) count += 1;
        break;
      }
    }
  }
  return count;
}

function sanitizeDualOptionPhrase(replyText = '') {
  const raw = String(replyText || '');
  if (!raw) return raw;
  if (!/\b(?:qual\s+(?:entre\s+[ao]s\s+d(?:uas|ois)|d[ao]s\s+d(?:uas|ois))|entre\s+[ao]s\s+d(?:uas|ois)|d[ao]s\s+d(?:uas|ois)\s+op[cç][oõ]es)\b/i.test(raw)) {
    return raw;
  }
  if (countListedOptionsInReply(raw) < 3) return raw;
  const matchCase = (matched, replacement) =>
    /^[A-Z]/.test(matched) ? replacement.charAt(0).toUpperCase() + replacement.slice(1) : replacement;
  return raw
    .replace(/\bentre\s+[ao]s\s+d(?:uas|ois)\s+op[cç][oõ]es,?\s+qual\b/gi, m => matchCase(m, 'qual dessas opções'))
    .replace(/\bqual\s+entre\s+[ao]s\s+d(?:uas|ois)(?:\s+op[cç][oõ]es)?\b/gi, m => matchCase(m, 'qual dessas opções'))
    .replace(/\bentre\s+[ao]s\s+d(?:uas|ois),?\s+qual\b/gi, m => matchCase(m, 'qual dessas opções'))
    .replace(/\bqual\s+d[ao]s\s+d(?:uas|ois)(?:\s+op[cç][oõ]es)?\b/gi, m => matchCase(m, 'qual dessas opções'))
    .replace(/\bentre\s+[ao]s\s+d(?:uas|ois)(?:\s+op[cç][oõ]es)?\b/gi, m => matchCase(m, 'qual dessas opções'))
    .replace(/\bd[ao]s\s+d(?:uas|ois)\s+op[cç][oõ]es\b/gi, m => matchCase(m, 'dessas opções'));
}

function sortProductsByPriceAsc(list = []) {
  return [...list].sort((a, b) => {
    const pa = parseMoneyVal(a?.price || '');
    const pb = parseMoneyVal(b?.price || '');
    if (pa > 0 && pb > 0 && pa !== pb) return pa - pb;
    if ((pa > 0) !== (pb > 0)) return pa > 0 ? -1 : 1;
    return String(a?.name || '').localeCompare(String(b?.name || ''), 'pt-BR');
  });
}

function getCategorySizePool(products = [], category = '', sizes = [], classification = null, maxItems = 10) {
  const active = (Array.isArray(products) ? products : []).filter(p => p && p.active !== false);
  const attrs = classification?.attributes || {};
  const sizeList = Array.isArray(sizes) ? sizes : [];
  let filtered = active.filter(p => {
    if (category && !productMatchesCategoryLocal(p, category)) return false;
    if (sizeList.length > 0) {
      const pSizes = extractSizes(p.name || '');
      if (!sizeList.some(sz => pSizes.includes(sz))) return false;
    }
    if (attrs.wantsZero && !hasZeroFlag(p.name || '')) return false;
    if (attrs.excludesZero && hasZeroFlag(p.name || '')) return false;
    if (attrs.wantsRetornavel && !hasRetornavelFlag(p.name || '')) return false;
    if (attrs.wantsDescartavel && hasRetornavelFlag(p.name || '')) return false;
    if (attrs.wantsComGas && !hasComGasFlag(p.name || '')) return false;
    if (attrs.wantsSemGas && !hasSemGasFlag(p.name || '')) return false;
    return true;
  });
  if (filtered.length > 0 && !attrs.wantsRetornavel) {
    const nonRet = filtered.filter(p => !hasRetornavelFlag(p.name || ''));
    if (nonRet.length > 0 && !sizeList.includes('20l')) {
      filtered = nonRet;
    }
  }
  return sortProductsByPriceAsc(dedupIdenticalPromptSkus(filtered)).slice(0, maxItems);
}

function findRecentCategorySizeContext(products = [], filteredHistory = [], incomingText = '', { allowCategoryOnly = false } = {}) {
  const recent = Array.isArray(filteredHistory) ? filteredHistory.slice(-8) : [];
  const normIn = normalizeSearchText(incomingText);
  let fallbackBrandCatSize = null;
  let fallbackCatOnly = null;
  let fallbackBrand = null;
  let custTurnsChecked = 0;

  for (let i = recent.length - 1; i >= 0; i--) {
    const msg = recent[i];
    if (!msg || msg.sender !== 'customer' || !msg.text) continue;
    const mNorm = normalizeSearchText(msg.text);
    if (!mNorm || mNorm === normIn) continue;
    if (checkConfusionCue(msg.text) || isMetaOrComplaintMessage(msg.text) || isMissingItemsComplaintCue(msg.text) || checkCourtesyOrAck(msg.text) || isPureCancelCue(msg.text) || isBareOptionModifierMessage(msg.text)) {
      continue;
    }
    custTurnsChecked += 1;
    const cls = classifyQueryIntent(msg.text);
    const sizes = Array.isArray(cls?.attributes?.sizes) ? cls.attributes.sizes : [];

    // Prefer the most recent broad category+size query (e.g. "Aguas 20l") within the last 3 substantive turns
    if (cls.matchedCategory && sizes.length > 0 && !cls.matchedBrand && custTurnsChecked <= 3) {
      const items = getCategorySizePool(products, cls.matchedCategory, sizes, cls, 10);
      if (items.length > 0) {
        const sizeLabel = sizes.map(s => s.toUpperCase().replace('.', ',')).join('/');
        return {
          category: cls.matchedCategory,
          sizes,
          brand: null,
          label: `${cls.matchedCategory} ${sizeLabel}`,
          items,
          sourceText: msg.text
        };
      }
    }
    if (!fallbackBrandCatSize && cls.matchedCategory && sizes.length > 0 && custTurnsChecked <= 3) {
      const items = getCategorySizePool(products, cls.matchedCategory, sizes, { ...cls, matchedBrand: null }, 10);
      if (items.length > 0) {
        const sizeLabel = sizes.map(s => s.toUpperCase().replace('.', ',')).join('/');
        fallbackBrandCatSize = {
          category: cls.matchedCategory,
          sizes,
          brand: cls.matchedBrand || null,
          label: `${cls.matchedCategory} ${sizeLabel}`,
          items,
          sourceText: msg.text
        };
      }
    }
    if (!fallbackCatOnly && allowCategoryOnly && cls.matchedCategory && !cls.matchedBrand) {
      const items = getCategorySizePool(products, cls.matchedCategory, [], cls, 10);
      if (items.length > 0) {
        fallbackCatOnly = {
          category: cls.matchedCategory,
          sizes: [],
          brand: null,
          label: cls.matchedCategory,
          items,
          sourceText: msg.text
        };
      }
    }
    if (!fallbackBrand && allowCategoryOnly && cls.matchedBrand) {
      const active = (Array.isArray(products) ? products : []).filter(p => p && p.active !== false);
      const bToks = canonicalizeQueryTokens(cls.matchedBrand).filter(t => t.length >= 2);
      const bItems = active.filter(p => {
        const pSet = new Set(canonicalizeQueryTokens(p.name || ''));
        return bToks.length > 0 && bToks.every(bt => pSet.has(bt));
      });
      const deduped = sortProductsByPriceAsc(dedupIdenticalPromptSkus(bItems)).slice(0, 10);
      if (deduped.length > 0) {
        fallbackBrand = {
          category: cls.matchedCategory || '',
          sizes: [],
          brand: cls.matchedBrand,
          label: cls.matchedBrand,
          items: deduped,
          sourceText: msg.text
        };
      }
    }
  }
  return fallbackBrandCatSize || fallbackCatOnly || fallbackBrand || null;
}

function buildHistoryContextCategoryRecovery({ products = [], filteredHistory = [], incomingText = '', customerName = 'Cliente', noEmoji = false, allowCategoryOnly = true } = {}) {
  const ctx = findRecentCategorySizeContext(products, filteredHistory, incomingText, { allowCategoryOnly });
  if (!ctx || !Array.isArray(ctx.items) || ctx.items.length === 0) return null;
  let requestedQty = extractRequestedQtyFromText(incomingText);
  if (!requestedQty) {
    const recent = Array.isArray(filteredHistory) ? filteredHistory.slice(-8) : [];
    for (let i = recent.length - 1; i >= 0; i--) {
      const msg = recent[i];
      if (!msg || msg.sender !== 'customer' || !msg.text) continue;
      const q = extractRequestedQtyFromText(msg.text);
      if (q) {
        requestedQty = q;
        break;
      }
    }
  }
  const qtyNum = requestedQty ? parseInt(requestedQty, 10) : 0;
  const qtySuffix = qtyNum > 1
    ? ` para as ${qtyNum} unidades`
    : (qtyNum === 1 ? ' para 1 unidade' : '');
  const hi = getCustomerFirstGreeting(customerName);
  const missingCue = isMissingItemsComplaintCue(incomingText);
  const lines = [
    missingCue
      ? `${hi} Desculpa por não ter mandado tudo junto antes! Seguem todas as *${ctx.items.length} opções* de *${ctx.label}*:`
      : `${hi} Desculpa pela confusão! Seguem as *${ctx.items.length} opções* de *${ctx.label}*:`,
    ''
  ];
  for (const p of ctx.items) {
    const priceStr = p.price ? `R$ ${p.price}` : 'Sob consulta';
    const pixStr = p.pixPrice ? ` (Pix: R$ ${p.pixPrice})` : '';
    const statusStr = p.availability === 'esgotado'
      ? ' _[Esgotado]_'
      : (p.availability === 'ultimas_unidades' ? ' _[Últimas unid.]_' : '');
    lines.push(`• *${p.name}* — ${priceStr}${pixStr}${statusStr}`);
  }
  const closing = ctx.items.length >= 3
    ? `Qual dessas opções você prefere${qtySuffix}?${noEmoji ? '' : ' 😊'}`
    : (ctx.items.length === 2
      ? `Qual das duas você prefere${qtySuffix}?${noEmoji ? '' : ' 😊'}`
      : (qtyNum > 1
        ? `Posso separar as ${qtyNum} unidades?${noEmoji ? '' : ' 😊'}`
        : `Posso separar o seu pedido?${noEmoji ? '' : ' 😊'}`));
  lines.push('', closing);
  return {
    reply: lines.join('\n'),
    leadSummary: `Retomada ${ctx.label} (${ctx.items.length} opções)`.slice(0, 80),
    context: ctx
  };
}

function extractRequestedQtyFromText(raw = '') {
  const cleaned = String(raw || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/r\$\s*\d+(?:[.,]\d+)*/gi, ' ')
    .replace(/\b\d+(?:[.,]\d+)?\s*(?:ml|mls|l|lt|lts|litro|litros|kg|kgs|g|gr|h|hs|hora|horas|min|reais)\b/gi, ' ')
    .replace(/\b(?:rua|r\.|av\.?|avenida|alameda|travessa|apto|bloco|casa|n[º°]?)\s+[a-z0-9\s]{0,20}\b/gi, ' ')
    .replace(/\b\d{1,2}:\d{2}\b/g, ' ');
  const mVerb = cleaned.match(/\b(?:quero|queria|qro|qero|kero|envie|envia|enva|manda|mande|mnda|bota|poe|coloca|separa|ve|pegar|levar|so|apenas)\s+(\d{1,2})\b/);
  if (mVerb) return mVerb[1];
  const mUnit = cleaned.match(/\b(\d{1,2})\s*(?:x\s*)?(?:agua|aguas|cerveja|cervejas|refri|refrigerante|coca|fanta|guarana|heineken|skol|brahma|amstel|galao|galoes|garrafa|garrafas|lata|latas|lta|latao|ltao|litrao|pack|fardo|caixa|unidade|unidades|botijao|gas|aquavita|aquavta|aquatuba|aquatba|acquatuba|levity|levitt|vanagua|vanaga|ibira)\b/);
  if (mUnit) return mUnit[1];
  return '';
}

function buildConversationContextSummary({ filteredHistory = [], incomingText = '', products = [], classification = null } = {}) {
  const recent = Array.isArray(filteredHistory) ? filteredHistory.slice(-8) : [];
  if (recent.length === 0) return '';

  const activeProducts = (Array.isArray(products) ? products : []).filter(p => p && p.active !== false);
  const byId = new Map(activeProducts.map(p => [String(p.id), p]));

  let activeCat = classification?.matchedCategory || '';
  let activeBrand = classification?.matchedBrand || '';
  let activeSizes = Array.isArray(classification?.attributes?.sizes) ? [...classification.attributes.sizes] : [];
  let requestedQty = extractRequestedQtyFromText(incomingText);

  const shownBrandMap = new Map(); // canonKey -> label
  const shownCatSizeBrandKeys = new Set();
  const addShownBrand = (p, matchesActiveCatSize = false) => {
    const lbl = detectBrandLabel(p);
    const key = canonicalBrandKey(lbl);
    if (lbl && key) {
      if (!shownBrandMap.has(key)) shownBrandMap.set(key, lbl);
      if (matchesActiveCatSize) shownCatSizeBrandKeys.add(key);
    }
  };

  // Pass 1: find active category/size/qty walking backwards through customer turns
  for (let i = recent.length - 1; i >= 0; i--) {
    const msg = recent[i];
    if (!msg || msg.sender !== 'customer' || !msg.text) continue;
    if (!requestedQty) {
      requestedQty = extractRequestedQtyFromText(msg.text);
    }
    if (checkConfusionCue(msg.text) || isMetaOrComplaintMessage(msg.text) || isMissingItemsComplaintCue(msg.text) || checkCourtesyOrAck(msg.text) || isPureCancelCue(msg.text) || isBareOptionModifierMessage(msg.text)) {
      continue;
    }
    const cls = classifyQueryIntent(msg.text);
    const sizes = Array.isArray(cls?.attributes?.sizes) ? cls.attributes.sizes : [];
    if (!activeCat && cls.matchedCategory) activeCat = cls.matchedCategory;
    if (!activeBrand && cls.matchedBrand) activeBrand = cls.matchedBrand;
    if (activeSizes.length === 0 && sizes.length > 0 && (!activeCat || !cls.matchedCategory || cls.matchedCategory === activeCat)) {
      activeSizes = sizes;
    }
  }

  // Pass 2: brands already shown in assistant turns
  for (const msg of recent) {
    if (!msg || msg.sender !== 'assistant') continue;
    const rawCards = Array.isArray(msg.productCards) ? msg.productCards : (Array.isArray(msg.matchedProducts) ? msg.matchedProducts : []);
    for (const c of rawCards) {
      const p = byId.get(String(c?.id || '')) || c;
      if (!p?.name) continue;
      const pSizes = extractSizes(p.name);
      const inCatSize = Boolean(activeCat && productMatchesCategoryLocal(p, activeCat) && (activeSizes.length === 0 || activeSizes.some(sz => pSizes.includes(sz))));
      addShownBrand(p, inCatSize);
    }
    if (msg.text && (replyHasAnyPrice(msg.text) || msg.text.includes('•'))) {
      for (const p of activeProducts) {
        const pSizes = extractSizes(p.name || '');
        const inCatSize = Boolean(activeCat && productMatchesCategoryLocal(p, activeCat) && (activeSizes.length === 0 || activeSizes.some(sz => pSizes.includes(sz))));
        if (findProductPositionInReply(p, msg.text) >= 0) {
          addShownBrand(p, inCatSize);
        }
      }
    }
  }

  // Pass 3: brands NOT yet shown for active category+size (compact!)
  const missingBrands = [];
  if (activeCat && activeSizes.length > 0 && shownBrandMap.size > 0) {
    const pool = getCategorySizePool(activeProducts, activeCat, activeSizes, null, 15);
    const seenMiss = new Set();
    for (const p of pool) {
      const lbl = detectBrandLabel(p);
      const key = canonicalBrandKey(lbl);
      if (lbl && key && !shownCatSizeBrandKeys.has(key) && !seenMiss.has(key)) {
        seenMiss.add(key);
        missingBrands.push(lbl);
      }
    }
  }

  // Pass 4: pending question from last assistant turn
  let pendingQuestion = '';
  const lastAsst = [...recent].reverse().find(m => m && m.sender === 'assistant' && m.text);
  if (lastAsst?.text) {
    const clean = stripEmojisPreserveLines(lastAsst.text).replace(/[*_~`]/g, '');
    const qMatches = clean.match(/[^.!?\n]{3,90}\?/g);
    if (qMatches && qMatches.length > 0) {
      pendingQuestion = qMatches[qMatches.length - 1].replace(/\s+/g, ' ').trim();
      if (pendingQuestion.length > 50) pendingQuestion = `${pendingQuestion.slice(0, 47).trim()}...`;
    }
  }

  const parts = [];
  if (activeCat || activeBrand || activeSizes.length > 0) {
    const sizeStr = activeSizes.length > 0 ? ` ${activeSizes.map(s => s.toUpperCase().replace('.', ',')).join('/')}` : '';
    const tema = activeBrand && activeCat && !activeBrand.toLowerCase().includes(activeCat.toLowerCase())
      ? `${activeBrand} (${activeCat}${sizeStr})`
      : `${activeBrand || activeCat}${sizeStr}`;
    parts.push(`Tema: ${tema.trim()}`);
  }
  if (requestedQty) {
    const qtyNum = parseInt(requestedQty, 10) || 0;
    const isMetaOrMiss = isMetaOrComplaintMessage(incomingText) || isMissingItemsComplaintCue(incomingText);
    parts.push(
      isMetaOrMiss && qtyNum > 1
        ? `Qtd pedida: ${qtyNum} unidades (preserve no fechamento)`
        : `Qtd: ${requestedQty}`
    );
  }
  if (shownBrandMap.size > 0) {
    parts.push(`Já mostradas: ${Array.from(shownBrandMap.values()).slice(0, 6).join(', ')}`);
  }
  if (missingBrands.length > 0) {
    parts.push(`Não mostradas ainda: ${missingBrands.slice(0, 5).join(', ')}`);
  }
  if (pendingQuestion) {
    parts.push(`Pergunta aberta: "${pendingQuestion}"`);
  }
  if (parts.length === 0) return '';
  let line = parts.join(' | ');
  if (line.length > 260) line = `${line.slice(0, 257).trim()}...`;
  return `\n- CONTEXTO DA CONVERSA: ${line}`;
}

function toProductCardSafe(p) {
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

function shouldSetGroupedMedia({
  matchedProducts = [],
  replyText = '',
  queryIntent = '',
  isCategorySizeQuery = false,
  isCategoryVariantQuery = false,
  isExplicitPhotoRequest = false,
  isContextPhotoListRequest = false
} = {}) {
  const count = Array.isArray(matchedProducts) ? matchedProducts.length : 0;
  if (count === 0) return false;
  if (isContextPhotoListRequest && count >= 2) return true;
  if (count >= 4) {
    return Boolean(
      ['category_list', 'brand_list'].includes(queryIntent) ||
      isCategorySizeQuery ||
      isCategoryVariantQuery ||
      isExplicitPhotoRequest ||
      GROUPED_PHOTO_PROMISE_RE.test(String(replyText || ''))
    );
  }
  return false;
}

function extractProductsFromAssistantTextOrdered(text = '', activeProducts = []) {
  const raw = String(text || '');
  if (!raw || !Array.isArray(activeProducts) || activeProducts.length === 0) return [];
  const metaBulletRe = /^[•\-*]?\s*\*?(?:descri[cç][aã]o|pre[cç]o|no\s+pix|status|link|valor|total|pagamento)\s*:?\*?/i;
  const sortedByLen = [...activeProducts]
    .filter(p => p && p.active !== false && normalizeSearchText(p.name || '').length >= 5)
    .sort((a, b) => normalizeSearchText(b.name || '').length - normalizeSearchText(a.name || '').length);

  const found = [];
  const seenIds = new Set();
  const lines = raw.split(/\r?\n/);
  let cursor = 0;

  for (const line of lines) {
    const lineStart = cursor;
    cursor += line.length + 1;
    const trimmed = line.trim();
    if (!trimmed || metaBulletRe.test(trimmed)) continue;
    const lineNorm = normalizeSearchText(line);
    if (!lineNorm) continue;

    const spans = [];
    for (const p of sortedByLen) {
      if (seenIds.has(p.id)) continue;
      const pNorm = normalizeSearchText(p.name);
      if (pNorm.length > lineNorm.length) continue;
      let searchFrom = 0;
      let matchedPos = -1;
      while (searchFrom <= lineNorm.length - pNorm.length) {
        const idx = lineNorm.indexOf(pNorm, searchFrom);
        if (idx === -1) break;
        const end = idx + pNorm.length;
        const boundaryOk = (idx === 0 || lineNorm[idx - 1] === ' ') && (end === lineNorm.length || lineNorm[end] === ' ');
        const overlaps = spans.some(([s, e]) => idx < e && end > s);
        if (boundaryOk && !overlaps) {
          matchedPos = idx;
          spans.push([idx, end]);
          break;
        }
        searchFrom = idx + 1;
      }
      if (matchedPos >= 0) {
        seenIds.add(p.id);
        found.push({ p, pos: lineStart + matchedPos });
      }
    }

    // Pass 2: fuzzy fallback on unmatched product lines when LLM wrote a 1-char typo
    if (spans.length === 0 && !/\(\s*\d+\s+op[cç][aãõo]es?\b/i.test(trimmed)) {
      const lToks = canonicalizeQueryTokens(line);
      const lSet = new Set(lToks);
      const lSizes = extractSizes(line);
      const lZero = hasZeroFlag(line);
      const lRet = hasRetornavelFlag(line);
      let bestFuzzy = null;
      let bestFuzzyScore = 0;
      for (const p of sortedByLen) {
        if (seenIds.has(p.id)) continue;
        if (hasZeroFlag(p.name) !== lZero) continue;
        if (hasRetornavelFlag(p.name) !== lRet) continue;
        if (hasComGasFlag(p.name) && !hasComGasFlag(line)) continue;
        if (hasSemGasFlag(p.name) && !hasSemGasFlag(line)) continue;
        const pSizes = extractSizes(p.name);
        if (pSizes.length > 0) {
          if (lSizes.length === 0 || !pSizes.some(sz => lSizes.includes(sz)) || lSizes.some(sz => !pSizes.includes(sz))) continue;
        } else if (lSizes.length > 0) {
          continue;
        }
        const pDistinct = Array.from(new Set(getDistinctiveQueryTokens(canonicalizeQueryTokens(p.name))));
        if (pDistinct.length === 0) continue;
        const headHit = tokenMatchesListFuzzy(pDistinct[0], lSet, lToks, { allowShortAliases: true });
        if (!headHit) continue;
        const matchedCount = pDistinct.filter(dt => tokenMatchesListFuzzy(dt, lSet, lToks, { allowShortAliases: true })).length;
        const required = pDistinct.length <= 2 ? pDistinct.length : Math.ceil(pDistinct.length * 0.8);
        if (matchedCount >= required && matchedCount > bestFuzzyScore) {
          bestFuzzyScore = matchedCount;
          bestFuzzy = p;
        }
      }
      if (bestFuzzy) {
        seenIds.add(bestFuzzy.id);
        found.push({ p: bestFuzzy, pos: lineStart });
      }
    }
  }
  return found
    .sort((a, b) => a.pos - b.pos)
    .map(x => x.p);
}

function resolveActiveContextProducts({
  products = [],
  filteredHistory = [],
  incomingText = '',
  retrieval = null,
  maxItems = 10,
  preferMulti = true
} = {}) {
  const activeProducts = (Array.isArray(products) ? products : []).filter(p => p && p.active !== false);
  if (activeProducts.length === 0) return [];
  const byId = new Map(activeProducts.map(p => [String(p.id), p]));

  const resolveCards = (rawCards = []) => {
    const out = [];
    const seen = new Set();
    for (const c of rawCards) {
      if (!c) continue;
      const cid = String(c.id || c.productId || '').trim();
      let found = cid ? byId.get(cid) : null;
      if (!found && c.name) {
        const cnameNorm = normalizeSearchText(c.name);
        if (cnameNorm.length >= 4) {
          found = activeProducts.find(p => normalizeSearchText(p.name) === cnameNorm) || null;
        }
      }
      if (found && !seen.has(found.id)) {
        seen.add(found.id);
        out.push(found);
      }
    }
    return dedupIdenticalPromptSkus(out);
  };

  const recent = Array.isArray(filteredHistory) ? filteredHistory.slice(-10) : [];
  let singleFallback = [];

  for (let i = recent.length - 1; i >= 0; i--) {
    const msg = recent[i];
    if (!msg || msg.sender !== 'assistant') continue;
    const rawCards = Array.isArray(msg.productCards) && msg.productCards.length > 0
      ? msg.productCards
      : (Array.isArray(msg.matchedProducts) && msg.matchedProducts.length > 0
        ? msg.matchedProducts
        : (msg.productCard ? [msg.productCard] : []));
    const fromCards = resolveCards(rawCards);
    if (fromCards.length >= 2) {
      return fromCards.slice(0, maxItems);
    }
    const fromText = msg.text ? dedupIdenticalPromptSkus(extractProductsFromAssistantTextOrdered(msg.text, activeProducts)) : [];
    if (fromText.length >= 2) {
      return fromText.slice(0, maxItems);
    }
    if (singleFallback.length === 0) {
      if (fromCards.length === 1) singleFallback = fromCards;
      else if (fromText.length === 1) singleFallback = fromText;
    }
  }

  const ctxPool = findRecentCategorySizeContext(activeProducts, filteredHistory, incomingText, { allowCategoryOnly: false });
  if (ctxPool && Array.isArray(ctxPool.items) && ctxPool.items.length >= 2) {
    return dedupIdenticalPromptSkus(ctxPool.items).slice(0, maxItems);
  }

  if (retrieval?.isFollowUpResolved && Array.isArray(retrieval.candidates) && retrieval.candidates.length >= 2) {
    return dedupIdenticalPromptSkus(retrieval.candidates).slice(0, maxItems);
  }

  if (!preferMulti && singleFallback.length > 0) {
    return singleFallback.slice(0, maxItems);
  }

  const wideCtx = findRecentCategorySizeContext(activeProducts, filteredHistory, incomingText, { allowCategoryOnly: true });
  if (wideCtx && Array.isArray(wideCtx.items) && wideCtx.items.length >= 2) {
    return dedupIdenticalPromptSkus(wideCtx.items).slice(0, maxItems);
  }

  if (singleFallback.length > 0) return singleFallback.slice(0, maxItems);
  if (Array.isArray(retrieval?.candidates) && retrieval.candidates.length > 0 && retrieval?.isFollowUpResolved) {
    return dedupIdenticalPromptSkus(retrieval.candidates).slice(0, maxItems);
  }
  return [];
}

function formatCompactPriceBullet(p) {
  const priceStr = p.price ? `R$ ${p.price}` : 'Sob consulta';
  const pixStr = p.pixPrice ? ` (Pix: R$ ${p.pixPrice})` : '';
  const statusStr = p.availability === 'esgotado'
    ? ' _[Esgotado]_'
    : (p.availability === 'ultimas_unidades' ? ' _[Últimas unid.]_' : '');
  return `• *${p.name}* — ${priceStr}${pixStr}${statusStr}`;
}

function buildPriceExtremeReply({
  pool = [],
  wantsCheapest = true,
  category = '',
  incomingText = '',
  customerName = 'Cliente',
  noEmoji = false
} = {}) {
  const deduped = dedupIdenticalPromptSkus(pool || []);
  const withPrices = deduped.filter(p => parseMoneyVal(p?.price || '') > 0);
  if (withPrices.length === 0) return null;

  const available = withPrices.filter(p => p?.availability !== 'esgotado');
  const base = available.length > 0 ? available : withPrices;

  const sorted = [...base].sort((a, b) => {
    const pa = parseMoneyVal(a.price);
    const pb = parseMoneyVal(b.price);
    if (pa !== pb) return wantsCheapest ? pa - pb : pb - pa;
    return String(a.name || '').localeCompare(String(b.name || ''), 'pt-BR');
  });

  const bestPrice = parseMoneyVal(sorted[0].price);
  const winners = sorted.filter(p => Math.abs(parseMoneyVal(p.price) - bestPrice) < 0.001);
  const winnerPriceStr = sorted[0].price;

  const normIn = normalizeSearchText(incomingText);
  const explicitMasc = /\b(?:o\s+(?:mais|masi)\s+(?:barato|barto|caro)|barato|barto|caro|menor\s+(?:preco|prco|valor|vlor)|maior\s+(?:preco|prco|valor|vlor))\b/.test(normIn);
  const explicitFem = /\b(?:a\s+(?:mais|masi)\s+(?:barata|barta|cara|cra)|barata|barta|cara|cra)\b/.test(normIn);
  const isMasc = explicitMasc && !explicitFem
    ? true
    : (explicitFem ? false : ['Refrigerante', 'Gás'].includes(category));

  const hi = getCustomerFirstGreeting(customerName);
  let headline = '';
  if (winners.length === 1) {
    const w = winners[0];
    const pixNote = w.pixPrice && parseMoneyVal(w.pixPrice) > 0 ? ` (Pix: R$ ${w.pixPrice})` : '';
    const adj = wantsCheapest
      ? (isMasc ? 'O mais barato' : 'A mais barata')
      : (isMasc ? 'O mais caro' : 'A mais cara');
    headline = `${hi} ${adj} é *${w.name}* — R$ ${w.price}${pixNote}.`;
  } else {
    const adjPl = wantsCheapest
      ? (isMasc ? 'Os mais baratos' : 'As mais baratas')
      : (isMasc ? 'Os mais caros' : 'As mais caras');
    headline = `${hi} ${adjPl} (empatados em R$ ${winnerPriceStr}) são: ${winners.map(w => `*${w.name}*`).join(', ')}.`;
  }

  const ranked = sorted.slice(0, 10);
  const orderLabel = wantsCheapest
    ? 'Opções em ordem de preço (do menor para o maior):'
    : 'Opções em ordem de preço (do maior para o menor):';
  const closing = ranked.length >= 3
    ? `Qual dessas opções você prefere?${noEmoji ? '' : ' 😊'}`
    : (ranked.length === 2
      ? `Qual das duas você prefere?${noEmoji ? '' : ' 😊'}`
      : `Posso separar o seu pedido?${noEmoji ? '' : ' 😊'}`);

  const lines = [headline];
  if (ranked.length >= 2) {
    lines.push('', orderLabel, ...ranked.map(formatCompactPriceBullet));
  }
  lines.push('', closing);

  const matchedProducts = orderMatchedProductsByReply(
    winners.slice(0, 3).map(toProductCardSafe),
    lines.join('\n')
  );

  return {
    reply: lines.join('\n'),
    matchedProducts,
    winner: winners[0],
    leadSummary: `${wantsCheapest ? 'Mais barato' : 'Mais caro'}: ${winners[0].name} (R$ ${winnerPriceStr})`.slice(0, 80)
  };
}

function buildDedupedItemAnalysisPromptBlock(itemAnalysis) {
  const items = Array.isArray(itemAnalysis?.items) ? itemAnalysis.items : [];
  if (items.length === 0) return String(itemAnalysis?.summaryPromptBlock || '');
  const lines = [];
  const availItems = items.filter(it => it.status === 'available' || it.status === 'low_stock');
  const soldItems = items.filter(it => it.status === 'sold_out');
  const missingItems = Array.isArray(itemAnalysis?.missingItems) ? itemAnalysis.missingItems : [];
  if (availItems.length > 0) {
    lines.push('✅ JÁ CADASTRADOS E DISPONÍVEIS (PROIBIDO "vou verificar" ou "não temos"! Confirme com preço real!):');
    for (const it of availItems) {
      const deduped = dedupIdenticalPromptSkus(it.matches || []).slice(0, 3);
      const desc = deduped.map(p => `[ID: ${p.id}] ${p.name} (${p.price ? `R$ ${p.price}` : 'Sob consulta'}${p.pixPrice ? ` | Pix: R$ ${p.pixPrice}` : ''} | ${p.availability === 'ultimas_unidades' ? 'ÚLTIMAS UNIDADES' : 'DISPONÍVEL'})`).join(' ; ');
      lines.push(`  • "${it.requested}" -> ${desc}`);
    }
  }
  if (soldItems.length > 0) {
    lines.push('⚠️ ESGOTADOS NO MENU:');
    for (const it of soldItems) {
      const deduped = dedupIdenticalPromptSkus(it.matches || []).slice(0, 2);
      lines.push(`  • "${it.requested}" -> ${deduped.map(p => p.name).join(' ; ')}`);
    }
  }
  if (missingItems.length > 0) {
    lines.push('❓ NÃO ENCONTRADOS (SOMENTE estes vão para o dono!):');
    for (const m of missingItems) {
      lines.push(`  • "${m.requested}"`);
    }
  }
  return lines.join('\n');
}

function isPurePriceFollowUp(raw = '') {
  const norm = normalizeSearchText(raw);
  if (!norm) return false;
  if (/\b(mais\s+barat|mais\s+car|primeir|segund|terceir|ultim|zero|normal|vidro|descartav|retornav|lata|latao|quero|manda|fecha|pedido|pix|dinheiro|cartao|convenio|marcar|\d+)\b/.test(norm)) {
    return false;
  }
  return /^(?:(?:que|qual|quais|qto|qnt|quanto|me\s+passa|manda|ver|saber)\s+)*(?:(?:o|os|a|as)\s+)?(?:preco|precos|valor|valores|custa|custam|ta|esta|sai|fica)(?:\s+(?:desses|dessas|deles|delas|de\s+cada|unitario|ai|mesmo))?$/.test(norm);
}

function isPureLaughterOrEmojiOnly(raw = '') {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return false;
  const hasEmoji = /[\p{Extended_Pictographic}]/u.test(trimmed);
  const strippedEmoji = trimmed.replace(/[\p{Extended_Pictographic}\uFE0F\u200D\s.,!]+/gu, '');
  if (!strippedEmoji) {
    return hasEmoji;
  }
  const norm = normalizeSearchText(trimmed);
  if (!norm) return false;
  return /^(?:(?:kkk+|rs(?:rs)+|haha+(?:ha)*|hehe+(?:he)*|hue+(?:hue)*|ksks+)(?:\s+|$)){1,4}$/.test(norm);
}

function buildHonestCancelReply(customerName = 'Cliente', recentOpenOrder = null) {
  const hi = getCustomerFirstGreeting(customerName);
  if (recentOpenOrder) {
    const num = String(recentOpenOrder.orderNumber || 1).padStart(3, '0');
    return `${hi} Entendi! Anotei que você prefere cancelar o pedido #${num} — vou pedir para o responsável confirmar o cancelamento aqui rapidinho.`;
  }
  return `${hi} Sem problemas! Descartei essa cotação. Se precisar de algo é só chamar.`;
}

const GROQ_WHISPER_URL = 'https://api.groq.com/openai/v1/audio/transcriptions';
const GROQ_TIMEOUT_MS = 20000;
const VALID_INTENT_TYPES = ['lead', 'order', 'stock_check', 'ask_owner', 'store_info', 'greeting', 'payment_info'];

const LEARNED_FAQ_STOP = new Set([
  'o', 'a', 'os', 'as', 'um', 'uma', 'de', 'da', 'do', 'das', 'dos', 'e', 'em', 'no', 'na', 'nos', 'nas',
  'por', 'para', 'pra', 'com', 'sem', 'que', 'qual', 'quais', 'quanto', 'custa', 'valor', 'preco',
  'tem', 'voce', 'voces', 'vcs', 'ai', 'aqui', 'esse', 'essa', 'isso', 'sobre', 'saber', 'me', 'te',
  'oi', 'ola', 'bom', 'dia', 'boa', 'tarde', 'noite', 'tudo', 'bem', 'pode', 'favor', 'porfavor', 'se',
  'esta', 'eh', 'sao', 'fica', 'faz', 'fazer', 'manda', 'quero', 'gostaria', 'preciso', 'como', 'onde', 'quando'
]);

const LEARNED_STOCK_GENERIC_WORDS = new Set([
  'agua', 'cerveja', 'refri', 'refrigerante', 'bebida', 'bebidas', 'gas', 'suco', 'energetico',
  'gelo', 'galao', 'garrafa', 'lata', 'latao', 'litrao', 'fardo', 'caixa', 'pack', 'unidade',
  'unidades', 'vegetal', 'mineral', 'natural', 'cubo', 'escama', 'pacote', 'litro', 'litros', 'kg'
]);

const LEARNED_SIZE_TOKEN_RE = /^\d+(?:[.,]\d+)?(?:ml|mls|l|lt|lts|kg|kgs|g|gr)$/i;

const POISONED_MEDIA_ANSWER_RE = /^[\s]*(?:[\p{Extended_Pictographic}\uFE0F\u200D]+\s*)?(?:áudio|audio|foto|imagem|vídeo|video|figurinha|sticker|documento|arquivo)(?:\s+(?:recebido|enviado|de\s+voz))?[\s.!?]*$/iu;

function isPoisonedLearnedAnswer(answer = '') {
  const clean = String(answer || '').trim();
  if (!clean) return true;
  return POISONED_MEDIA_ANSWER_RE.test(clean);
}

function extractLearnedTokens(text = '') {
  const pre = splitGluedTokens(String(text || ''));
  const rawToks = normalizeSearchText(pre || text)
    .split(/\s+/)
    .filter(t => t.length >= 2 && !LEARNED_FAQ_STOP.has(t));
  return Array.from(new Set(rawToks));
}

function countFuzzyTokenHits(keyToks = [], inToks = []) {
  const usedIn = new Set();
  let hits = 0;
  let exactHits = 0;
  for (const kt of keyToks) {
    let matchedIdx = -1;
    let isExact = false;
    for (let i = 0; i < inToks.length; i++) {
      if (usedIn.has(i)) continue;
      const it = inToks[i];
      if (it === kt) {
        matchedIdx = i;
        isExact = true;
        break;
      }
    }
    if (matchedIdx === -1) {
      for (let i = 0; i < inToks.length; i++) {
        if (usedIn.has(i)) continue;
        const it = inToks[i];
        const shortSafe = (it === 'glo' && kt === 'gelo') || (it === 'gelo' && kt === 'glo');
        if (shortSafe || fuzzyTokenMatch(it, kt, { protectExact: true })) {
          matchedIdx = i;
          break;
        }
      }
    }
    if (matchedIdx !== -1) {
      usedIn.add(matchedIdx);
      hits += 1;
      if (isExact) exactHits += 1;
    }
  }
  return { hits, exactHits };
}

function findMatchingLearnedFaq(learnedFaq = [], incomingText = '') {
  if (!Array.isArray(learnedFaq) || learnedFaq.length === 0) return null;
  const inNorm = normalizeSearchText(incomingText);
  if (inNorm.length < 2) return null;
  const inToks = extractLearnedTokens(incomingText);
  if (inToks.length === 0) return null;
  const inSizes = extractSizes(incomingText);

  let best = null;
  let bestScore = 0;

  for (const entry of learnedFaq) {
    if (!entry || !entry.a || isPoisonedLearnedAnswer(entry.a)) continue;
    const keyText = entry.kind === 'stock' ? (entry.itemName || entry.q || '') : (entry.q || '');
    const keyNorm = normalizeSearchText(keyText);
    const keyToks = extractLearnedTokens(keyText);
    if (keyToks.length === 0) continue;

    // Exact normalized match wins immediately
    if (keyNorm.length >= 4 && (inNorm === keyNorm || (entry.kind === 'stock' && inNorm.includes(keyNorm)))) {
      return { entry, score: 1 };
    }

    const keySizes = extractSizes(keyText);
    if (entry.kind === 'stock' && inSizes.length > 0 && keySizes.length > 0 && !inSizes.some(sz => keySizes.includes(sz))) {
      continue;
    }

    // For stock entries when customer didn't specify a size, ignore pure size/unit tokens in denominator
    const evalKeyToks = (entry.kind === 'stock' && inSizes.length === 0)
      ? keyToks.filter(t => !LEARNED_SIZE_TOKEN_RE.test(t))
      : keyToks;
    const targetToks = evalKeyToks.length > 0 ? evalKeyToks : keyToks;

    const { hits, exactHits } = countFuzzyTokenHits(targetToks, inToks);
    if (hits === 0) continue;

    const keyRatio = hits / targetToks.length;
    const inRatio = hits / inToks.length;
    const exactBonus = (exactHits / targetToks.length) * 0.05;
    const score = keyRatio * 0.8 + inRatio * 0.2 + exactBonus;

    // Safe single-noun stock match (e.g. "tem carvao?" / "tem carvo?" -> "Carvão vegetal 3kg")
    const headTok = targetToks[0];
    const headIsDistinctive = Boolean(headTok && headTok.length >= 5 && !LEARNED_STOCK_GENERIC_WORDS.has(headTok));
    const headHit = headIsDistinctive && inToks.some(it => it === headTok || fuzzyTokenMatch(it, headTok, { protectExact: true }));
    const soloStockMatch = entry.kind === 'stock' && headHit && inToks.length === 1;

    // Stock multi-word match skipping generic descriptors (e.g. "tem glo cubo?" -> "Gelo em cubo 5kg")
    const nonStopKeyHits = entry.kind === 'stock' && inToks.length >= 2 && hits >= 2 && inRatio >= 0.99;

    // Also allow 1-token FAQ match with fuzzy >= 5 chars (e.g. "horaro?" vs "horario", "estacionameto?" vs "estacionamento")
    const singleFaqHit = entry.kind !== 'stock' && targetToks.length === 1 && targetToks[0].length >= 5 && hits === 1 && inToks.length === 1;

    // Also handle FAQ entries where a verb like "entrega"/"aceitam" was stripped out of LEARNED_FAQ_STOP:
    // include original raw tokens with length >= 4 for FAQ phrase matching so "entrga no jardim europa?" matches "entrega no jardim europa?"
    const faqSkip = new Set(['voce', 'voces', 'para', 'qual', 'quais', 'quanto', 'como', 'onde', 'quando', 'aqui']);
    const rawInToks = Array.from(new Set(normalizeSearchText(splitGluedTokens(String(incomingText || '')) || incomingText).split(/\s+/).filter(t => t.length >= 4 && !faqSkip.has(t))));
    const rawKeyToks = Array.from(new Set(normalizeSearchText(splitGluedTokens(keyText) || keyText).split(/\s+/).filter(t => t.length >= 4 && !faqSkip.has(t))));
    let faqRawStrong = false;
    let faqRawScore = 0;
    if (entry.kind !== 'stock' && rawKeyToks.length >= 2 && rawInToks.length >= 2) {
      const rr = countFuzzyTokenHits(rawKeyToks, rawInToks);
      const rKeyRatio = rr.hits / rawKeyToks.length;
      const rInRatio = rr.hits / rawInToks.length;
      if (rr.hits >= 2 && rKeyRatio >= 0.72) {
        faqRawStrong = true;
        faqRawScore = rKeyRatio * 0.8 + rInRatio * 0.2 + (rr.exactHits / rawKeyToks.length) * 0.05;
      }
    }

    const isStrong =
      (entry.kind === 'stock' && hits >= Math.min(targetToks.length, 2) && keyRatio >= 0.8) ||
      soloStockMatch ||
      nonStopKeyHits ||
      (entry.kind !== 'stock' && hits >= 2 && keyRatio >= 0.72) ||
      singleFaqHit ||
      faqRawStrong;

    const finalScore = Math.max(score, faqRawScore);
    if (isStrong && finalScore > bestScore) {
      bestScore = finalScore;
      best = entry;
    }
  }

  return best ? { entry: best, score: Math.min(1, bestScore) } : null;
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

async function callGroqChat({
  apiKey,
  messages,
  temperature = 0.55,
  maxTokens = 1350,
  jsonMode = false,
  tools = null,
  toolChoice = 'auto',
  parallelToolCalls = true,
  reasoningEffort = null,
  timeoutMs = null,
  providerOrder = null,
  models = null,
  forceJsonWithTools = false,
  omitTools = false
} = {}) {
  return callChatCompletion({
    apiKey,
    messages,
    temperature,
    maxTokens,
    jsonMode,
    tools,
    toolChoice,
    parallelToolCalls,
    reasoningEffort,
    timeoutMs,
    providerOrder,
    models,
    forceJsonWithTools,
    omitTools
  });
}

const WHISPER_DEFAULT_BRANDS = [
  'Aquavita', 'Vanágua', 'Aquátuba', 'Ecobier', 'Skol Beats', 'Levity', 'Ibirá',
  'Heineken', 'Brahma', 'Skol', 'Amstel', 'Antarctica', 'Kaiser',
  'Coca-Cola', 'Guaraná', 'Fanta', 'Romarinho'
];

const WHISPER_DOMAIN_TERMS = [
  'Litrão', 'Latão', 'Long Neck', 'Romarinho', 'Retornável',
  'Descartável', 'Zero', 'Pix', 'Convênio', 'marcar na conta'
];

function buildWhisperVocabularyPrompt({ vocabularyPrompt = '', products = [], businessName = '' } = {}) {
  const MAX_PROMPT_CHARS = 650; // ~170 tokens, safely under Whisper's 224-token / <=180-token budget
  const explicit = String(vocabularyPrompt || '').replace(/\s+/g, ' ').trim();
  if (explicit) {
    if (explicit.length <= MAX_PROMPT_CHARS) return explicit;
    return explicit.slice(0, MAX_PROMPT_CHARS).replace(/\s+[^\s]*$/, '').trim();
  }

  const seen = new Set();
  const terms = [];
  const pushTerm = (raw) => {
    const clean = String(raw || '').replace(/[\r\n,;:]+/g, ' ').replace(/\s+/g, ' ').trim();
    if (!clean || clean.length < 2 || clean.length > 28) return;
    const key = normalizeSearchText(clean)
      .replace(/\b(?:acqua|acua)\s*vita\b/g, 'aquavita')
      .replace(/\b(?:acqua|acua)\s*tuba\b/g, 'aquatuba');
    if (!key || seen.has(key)) return;
    seen.add(key);
    terms.push(clean);
  };

  const activeProducts = Array.isArray(products) ? products.filter(p => p && p.active !== false && p.name) : [];
  if (activeProducts.length > 0) {
    const brandFreq = new Map();
    const brandDisplay = new Map();
    for (const p of activeProducts) {
      const lbl = detectBrandLabel(p);
      if (!lbl || lbl.length < 2) continue;
      const key = normalizeSearchText(lbl)
        .replace(/\b(?:acqua|acua)\s*vita\b/g, 'aquavita')
        .replace(/\b(?:acqua|acua)\s*tuba\b/g, 'aquatuba');
      if (!key) continue;
      brandFreq.set(key, (brandFreq.get(key) || 0) + 1);
      if (!brandDisplay.has(key) || (lbl !== lbl.toUpperCase() && brandDisplay.get(key) === brandDisplay.get(key).toUpperCase())) {
        brandDisplay.set(key, lbl);
      }
    }
    const sortedBrands = Array.from(brandFreq.entries())
      .sort((a, b) => b[1] - a[1])
      .map(([k]) => brandDisplay.get(k));

    // Prioritize regional/error-prone active brands first when present in the catalog
    const activeNameCorpus = normalizeSearchText(activeProducts.map(p => `${p.name || ''} ${p.description || ''}`).join(' '));
    for (const defBrand of WHISPER_DEFAULT_BRANDS) {
      const dk = normalizeSearchText(defBrand)
        .replace(/\b(?:acqua|acua)\s*vita\b/g, 'aquavita')
        .replace(/\b(?:acqua|acua)\s*tuba\b/g, 'aquatuba');
      if (activeNameCorpus.includes(dk) || (dk === 'aquavita' && /acqua\s*vita/.test(activeNameCorpus)) || (dk === 'aquatuba' && /acqua\s*tuba/.test(activeNameCorpus))) {
        pushTerm(defBrand);
      }
    }
    for (const b of sortedBrands) {
      if (terms.length >= 26) break;
      pushTerm(b);
    }
  } else {
    for (const defBrand of WHISPER_DEFAULT_BRANDS) pushTerm(defBrand);
  }

  // Reserve room for domain terms so Pix/Convênio/Litrão/Latão/etc. never get truncated
  const domainSuffix = WHISPER_DOMAIN_TERMS.filter(dt => {
    const dk = normalizeSearchText(dt);
    return dk && !seen.has(dk);
  }).join(', ');
  const cleanStore = String(businessName || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 48);
  const prefix = cleanStore ? `${cleanStore}: ` : '';
  const suffix = domainSuffix ? `${domainSuffix}.` : '';

  const picked = [];
  let bodyLen = prefix.length + (suffix ? suffix.length + 2 : 1);
  for (const t of terms) {
    const extra = (picked.length > 0 ? 2 : 0) + t.length;
    if (bodyLen + extra > MAX_PROMPT_CHARS) break;
    picked.push(t);
    bodyLen += extra;
  }

  const allParts = [...picked];
  if (suffix) {
    return `${prefix}${allParts.length ? `${allParts.join(', ')}, ` : ''}${suffix}`.slice(0, MAX_PROMPT_CHARS).trim();
  }
  return allParts.length ? `${prefix}${allParts.join(', ')}.`.slice(0, MAX_PROMPT_CHARS).trim() : '';
}

async function transcribeAudioBuffer({
  buffer,
  filename = 'audio.ogg',
  mimeType = 'audio/ogg',
  apiKey = '',
  vocabularyPrompt = '',
  products = [],
  businessName = ''
}) {
  const activeKey = resolveGroqKey(apiKey);
  if (!activeKey || !buffer || buffer.length < 100) {
    return '';
  }

  const whisperPrompt = buildWhisperVocabularyPrompt({ vocabularyPrompt, products, businessName });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`Whisper timeout após ${GROQ_TIMEOUT_MS}ms`)), GROQ_TIMEOUT_MS);
  try {
    const formData = new FormData();
    const blob = new Blob([buffer], { type: mimeType || 'audio/ogg' });
    formData.append('file', blob, filename);
    formData.append('model', 'whisper-large-v3-turbo');
    formData.append('language', 'pt');
    formData.append('response_format', 'json');
    if (whisperPrompt) {
      formData.append('prompt', whisperPrompt);
    }

    const res = await fetch(GROQ_WHISPER_URL, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${activeKey}`
      },
      body: formData,
      signal: controller.signal
    });

    if (res.ok) {
      const data = await res.json();
      return String(data.text || '').trim();
    }
    const errText = await res.text().catch(() => '');
    console.warn('[Groq Whisper Notice]:', res.status, errText.slice(0, 160));
  } catch (err) {
    console.warn('[Groq Whisper Exception]:', err.message);
  } finally {
    clearTimeout(timer);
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
  const itemToks = Array.from(new Set(
    canonicalizeQueryTokens(pendingStockCheck.itemName)
      .filter(t => t.length >= 3 && !ignoreTokens.has(t) && !/^\d+(?:\.\d+)?(ml|l|kg|g)$/.test(t))
  ));
  if (itemToks.length === 0) return false;

  const inTokSet = new Set(canonicalizeQueryTokens(incomingText));
  const required = Math.min(itemToks.length, 2);
  let hits = 0;
  for (const tok of itemToks) {
    if (inTokSet.has(tok)) hits += 1;
  }
  return hits >= required;
}

function isUntranscribedAudioPlaceholder(msg) {
  if (!msg) return false;
  if (msg.isAudio && !String(msg.audioTranscript || '').trim() && msg.transcribed === false) {
    return true;
  }
  const text = String(msg.text || '');
  return /[ÁA]udio recebido\s*\((?:Bot pausado|Telefone ignorado|n[aã]o transcrito)/i.test(text);
}

function formatHistoryTimestampTag(ts, nowMs = Date.now()) {
  if (!ts) return '';
  const d = new Date(ts);
  if (!Number.isFinite(d.getTime())) return '';
  const tz = 'America/Sao_Paulo';
  const dayKeyFmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  });
  const timeFmt = new Intl.DateTimeFormat('pt-BR', {
    timeZone: tz,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23'
  });
  const dmFmt = new Intl.DateTimeFormat('pt-BR', {
    timeZone: tz,
    day: '2-digit',
    month: '2-digit'
  });
  const msgDay = dayKeyFmt.format(d);
  const todayDay = dayKeyFmt.format(new Date(nowMs));
  const [ty, tm, td] = todayDay.split('-').map(Number);
  const yesterdayDay = new Date(Date.UTC(ty, tm - 1, td - 1)).toISOString().slice(0, 10);
  const hhmm = timeFmt.format(d).replace(/^24:/, '00:');
  if (msgDay === todayDay) return `[Hoje ${hhmm}] `;
  if (msgDay === yesterdayDay) return `[Ontem ${hhmm}] `;
  return `[${dmFmt.format(d)} ${hhmm}] `;
}

function normalizeOrderItemText(raw = '') {
  const split = splitGluedTokens(String(raw || ''));
  return normalizeSearchText(split || raw)
    .replace(/\bcoca\s+cla\b/g, 'coca cola')
    .replace(/\bskol\s+beat\b/g, 'skol beats')
    .replace(/\bglo\s+(cubo|em\s+cubo|\d+\s*kg)\b/g, 'gelo $1')
    .replace(/\blta\b/g, 'lata')
    .replace(/\bltao\b/g, 'latao')
    .replace(/\bacqua\s*vita\b/g, 'aquavita')
    .replace(/\bacqua\s*tuba\b/g, 'aquatuba')
    .replace(/\bacquatuba\b/g, 'aquatuba')
    .replace(/\bacquavita\b/g, 'aquavita')
    .trim();
}

function findOrderItemCatalogMatch(products = [], candidates = [], { productId = '', rawName = '' } = {}) {
  const activeProducts = Array.isArray(products) ? products.filter(p => p && p.active !== false) : [];
  const candList = Array.isArray(candidates) ? candidates.filter(p => p && p.active !== false) : [];
  const cleanId = String(productId || '').trim();
  const cleanName = String(rawName || '').trim();
  const normRaw = normalizeOrderItemText(cleanName);

  // 1. Exact productId match first
  if (cleanId) {
    const byId = activeProducts.find(p => p.id === cleanId);
    if (byId) return byId;
  }

  if (!normRaw) return null;

  // 2. Exact normalized name match
  const exact = activeProducts.find(p => normalizeSearchText(p.name) === normalizeSearchText(cleanName) || normalizeOrderItemText(p.name) === normRaw);
  if (exact) return exact;

  const preSplitRaw = splitGluedTokens(cleanName) || cleanName;
  const rawSizes = extractSizes(preSplitRaw);
  const rawIsZero = hasZeroFlag(preSplitRaw);
  const rawIsRet = hasRetornavelFlag(preSplitRaw);
  const rawComGas = hasComGasFlag(preSplitRaw);
  const rawSemGas = hasSemGasFlag(preSplitRaw);
  const rawToks = canonicalizeQueryTokens(normRaw);
  const rawCanonJoined = rawToks.join(' ');
  const rawTokSet = new Set(rawToks);
  const rawDistinctBase = Array.from(new Set(getDistinctiveQueryTokens(rawToks)));
  const rawFallbackDistinct = rawToks.filter(t => t.length >= 3 && !LEARNED_FAQ_STOP.has(t) && !LEARNED_SIZE_TOKEN_RE.test(t));
  const rawDistinct = rawDistinctBase.length > 0 ? rawDistinctBase : Array.from(new Set(rawFallbackDistinct));

  // 2b. Exact canonicalized token-sequence match (handles e.g. "Romarinh 2L" -> "Romarinho 2L" even when distinctive list is empty)
  if (rawCanonJoined) {
    const canonExact = activeProducts.find(p => {
      if (hasZeroFlag(p.name) !== rawIsZero || hasRetornavelFlag(p.name) !== rawIsRet) return false;
      if (rawComGas && !hasComGasFlag(p.name)) return false;
      if (rawSemGas && !hasSemGasFlag(p.name)) return false;
      return canonicalizeQueryTokens(normalizeOrderItemText(p.name)).join(' ') === rawCanonJoined;
    });
    if (canonExact) return canonExact;
  }

  const hasVariantConflict = (pName = '') => {
    if (hasZeroFlag(pName) !== rawIsZero) return true;
    if (hasRetornavelFlag(pName) !== rawIsRet) return true;
    if (rawComGas && !hasComGasFlag(pName)) return true;
    if (rawSemGas && !hasSemGasFlag(pName)) return true;
    const pSizes = extractSizes(pName);
    if (rawSizes.length > 0 && pSizes.length > 0 && !rawSizes.some(sz => pSizes.includes(sz))) {
      return true;
    }
    return false;
  };

  // 3. Bidirectional containment (pn.includes(normRaw) || normRaw.includes(pn))
  const pickBestContainment = (pool) => {
    if (normRaw.length < 3) return null;
    const matches = pool.filter(p => {
      const pn = normalizeOrderItemText(p.name);
      if (!pn || pn.length < 3) return false;
      if (!(pn.includes(normRaw) || normRaw.includes(pn))) return false;
      return !hasVariantConflict(p.name);
    });
    if (matches.length === 0) return null;
    matches.sort((a, b) => {
      const aSizes = extractSizes(a.name);
      const bSizes = extractSizes(b.name);
      const aSizeHit = rawSizes.length > 0 && rawSizes.some(sz => aSizes.includes(sz)) ? 1 : 0;
      const bSizeHit = rawSizes.length > 0 && rawSizes.some(sz => bSizes.includes(sz)) ? 1 : 0;
      if (aSizeHit !== bSizeHit) return bSizeHit - aSizeHit;
      return normalizeSearchText(b.name).length - normalizeSearchText(a.name).length;
    });
    return matches[0];
  };

  const containedCand = pickBestContainment(candList);
  if (containedCand) return containedCand;
  const containedProd = pickBestContainment(activeProducts);
  if (containedProd) return containedProd;

  const searchPool = candList.length > 0
    ? [...candList, ...activeProducts.filter(p => !candList.some(c => c.id === p.id))]
    : activeProducts;

  // 4. Canonicalized distinctive-token + size match (with fuzzy fallback for typos like "Vanaga", "Romarinh", "Aquatba", "Levitt")
  const coreName = preSplitRaw.replace(/\([^)]*\)/g, ' ').replace(/\s+/g, ' ').trim();
  const coreNorm = normalizeOrderItemText(coreName);
  const coreDistinctBase = coreName && coreName !== preSplitRaw
    ? Array.from(new Set(getDistinctiveQueryTokens(canonicalizeQueryTokens(coreNorm))))
    : rawDistinct;
  const coreDistinct = coreDistinctBase.length > 0 ? coreDistinctBase : rawDistinct;

  if (rawDistinct.length > 0 || coreDistinct.length > 0) {
    const runMatchPass = (allowFuzzy, includeSafeDesc) => {
      let best = null;
      let bestScore = 0;

      for (const p of searchPool) {
        const pName = String(p.name || '');
        if (hasVariantConflict(pName)) continue;

        const safeDesc = includeSafeDesc && p.description && !isInternalCodeOnlyDesc(p.description)
          ? String(p.description).replace(/\b(?:c[oó]d(?:igo)?|ean|sku|ref)\s*[:.]?\s*[a-z0-9-]+/gi, ' ')
          : '';
        const pNameNorm = normalizeOrderItemText(pName);
        const pNameToks = canonicalizeQueryTokens(pNameNorm);
        const pIndexToks = includeSafeDesc
          ? canonicalizeQueryTokens(`${pNameNorm} ${normalizeOrderItemText(p.category || '')} ${normalizeOrderItemText(safeDesc)}`)
          : pNameToks;
        const pTokSet = new Set(pIndexToks);
        const pDistinctBase = Array.from(new Set(getDistinctiveQueryTokens(pNameToks)));
        const pDistinct = pDistinctBase.length > 0
          ? pDistinctBase
          : Array.from(new Set(pNameToks.filter(t => t.length >= 3 && !LEARNED_FAQ_STOP.has(t) && !LEARNED_SIZE_TOKEN_RE.test(t))));
        if (pDistinct.length === 0) continue;

        const hitFn = (dt) => allowFuzzy
          ? tokenMatchesListFuzzy(dt, pTokSet, pIndexToks, { allowShortAliases: true })
          : pTokSet.has(dt);
        const rawHitFn = (dt) => allowFuzzy
          ? tokenMatchesListFuzzy(dt, rawTokSet, rawToks, { allowShortAliases: true })
          : rawTokSet.has(dt);

        const rawMatchedInP = rawDistinct.filter(hitFn).length;
        const coreMatchedInP = coreDistinct.filter(hitFn).length;
        const pMatchedInRaw = pDistinct.filter(rawHitFn).length;

        const allRawHit = rawDistinct.length > 0 && rawMatchedInP === rawDistinct.length;
        const allCoreHit = coreDistinct.length > 0 && coreMatchedInP === coreDistinct.length;
        if (!allRawHit && !allCoreHit) continue;

        if (includeSafeDesc) {
          // Require >= 2 meaningful query tokens ALL matching name+category+desc (e.g. "água rosa" -> Água + (Galão Rosa))
          const descQueryToks = Array.from(new Set(rawFallbackDistinct));
          if (descQueryToks.length < 2 || !descQueryToks.every(hitFn)) continue;
        } else {
          // Avoid matching a multi-word product when customer only named part of a different SKU (unless all product tokens match too)
          const allPHit = pMatchedInRaw === pDistinct.length;
          if (!allPHit && pDistinct.length > Math.max(rawDistinct.length, coreDistinct.length) + 1) continue;
        }

        const pSizes = extractSizes(pName);
        let sizeBonus = 0;
        if (rawSizes.length > 0) {
          if (pSizes.length === 0) {
            sizeBonus = -15;
          } else if (rawSizes.some(sz => pSizes.includes(sz))) {
            sizeBonus = 40;
          } else {
            continue;
          }
        } else if (pSizes.length > 0) {
          sizeBonus = -10;
        }

        const exactRawMatchedInP = rawDistinct.filter(dt => pTokSet.has(dt)).length;
        const allPHit = pMatchedInRaw === pDistinct.length;
        const rawBonus = rawToks.filter(t => t.length >= 2 && (allowFuzzy ? tokenMatchesListFuzzy(t, pTokSet, pIndexToks, { allowShortAliases: true }) : pTokSet.has(t))).length * 4;
        const score = (rawMatchedInP * 20) + (exactRawMatchedInP * 4) + (pMatchedInRaw * 15) + sizeBonus + rawBonus +
          (allRawHit ? 10 : 0) +
          (allPHit ? 20 : 0) +
          (parseMoneyVal(p.price || '') > 0 ? 5 : 0);

        if (score > bestScore) {
          bestScore = score;
          best = p;
        }
      }
      return best;
    };

    const exactPass = runMatchPass(false, false);
    if (exactPass) return exactPass;
    const fuzzyPass = runMatchPass(true, false);
    if (fuzzyPass) return fuzzyPass;
    const descPass = runMatchPass(true, true);
    if (descPass) return descPass;
  }

  return null;
}

function extractAddressHintFromText(text = '') {
  const s = String(text || '').trim();
  if (!s) return '';
  const hasStreet = /\b(?:rua|ru|r\.|avenida|avendia|av\.?|alameda|almeda|travessa|travsa|estrada|rodovia|lote|quadra|condom[ií]nio|condmnio|pr[eé]dio|residencial)\s+[a-z0-9]/i.test(s);
  if (!hasStreet && /\b(vou\s+retirar|retirar?\s+(?:na|no)\s+loja|retirada\s+no\s+local|retirad[ao]?|buscar\s+na\s+loja|pegar\s+na\s+loja|passo\s+a[ií])\b/i.test(s) && s.length <= 160) {
    return 'Retirada na loja';
  }
  const m = s.match(/\b((?:rua|ru|r\.|avenida|avendia|av\.?|alameda|almeda|travessa|travsa|estrada|rodovia|lote|quadra|condom[ií]nio|condmnio|pr[eé]dio|residencial)\s+[^;\n]+?)(?:[,.\s]+(?:pago|pagando|pagamento|no\s+pix|no\s+piks|no\s+piz|em\s+dinheiro|no\s+dinhero|no\s+cart[aã]o|no\s+carto|s\/\s*troco\b|sem\s+troco\b|n[aã]?o\s+precisa\s+(?:de\s+)?troco\b|troco\b|(?:no\s+)?conv[eê]n(?:io|ho)\b|conveio\b|fiado\b|fido\b|marcar\b|anota\b|obsv?(?:erva[cç][aã]o)?\b|ref(?:er[eê]ncia)?\b|prtao\b|port[aã]o\b|campainha\b|fundos\b|esquina\b)|$)/i);
  if (m && m[1]) {
    return m[1].replace(/[.,;:\s]+$/, '').trim().slice(0, 180);
  }
  return '';
}

function extractNotesHintFromText(text = '') {
  const s = String(text || '').trim();
  if (!s) return '';
  const m = s.match(/\b((?:s\/\s*troco|sem\s+troco|n[aã]?o\s+precisa\s+(?:de\s+)?troco|troco\s+(?:p\/|para|pra)\s*(?:r\$\s*)?[\d.,]+)|(?:obsv?(?:erva[cç][aã]o)?|ref(?:er[eê]ncia)?|interfone|prtao|port[aã]o|campainha|fundos|esquina|bloco|apto|apartamento)[^;\n]{0,80})/i);
  return m ? m[1].trim().slice(0, 160) : '';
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
  return /\b(pix|piks|piz|px|pics|pyx|dinheiro|dinhero|dinhiero|dinhro|cartao|carto|crtao|credito|credtio|debito|debto|especie|espece|convenio|convenho|conveio|conveinio|fido|fiado|anota|troco|trco|retira|retirada|retirad|retrar|entrega|entrga|entregar|entregam|endereco|endrco|rua|av|avenida|avendia|alameda|almeda|travessa|travsa|bairro|apto|apartamento|bloco|casa|confirm|confirma|confirmado|fecha|fechar|fechado|fechou|pode\s+ser|esse\s+mesmo|essa\s+mesma|mesmo\s+endereco|sem\s+troco)\b/.test(norm);
}

function matchesOpenOrderItem(orderItem, queryText = '') {
  if (!orderItem || !queryText) return false;
  const oName = String(orderItem.product || '').trim();
  const oNorm = normalizeOrderItemText(oName);
  const qNorm = normalizeOrderItemText(queryText);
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
  const hits = evalQ.filter(qt => tokenMatchesListFuzzy(qt, oSet, oToks, { allowShortAliases: true })).length;
  return hits >= Math.ceil(evalQ.length * 0.75);
}

function parseOrderReplacementCue(raw = '', recentOpenOrder = null, products = [], candidates = []) {
  if (!recentOpenOrder || !Array.isArray(recentOpenOrder.items) || recentOpenOrder.items.length === 0) {
    return null;
  }
  const cleanRaw = String(raw || '').trim();
  if (!cleanRaw || isPureCancelCue(cleanRaw)) return null;

  const lower = cleanRaw
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[!?]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!lower) return null;

  const stripPaymentTail = (s = '') => s
    .replace(/(?:[,;\s]+|\b)(?:no|em|na|pro|pra|p\/)?\s*(?:pix|piks|piz|px|dinheiro|dinhero|cartao|carto|credito|debito|convenio|convenho|conveio|fiado|fido|marcar(?:\s+na\s+conta)?)\b.*$/i, '')
    .replace(/(?:[,;\s]+|\b)(?:por\s+favor|pfv?|obg|blz|valeu|vlw|msm|mesmo)\b.*$/i, '')
    .replace(/^[\s,;:]+|[\s,;:]+$/g, '')
    .trim();

  const isPaymentOrAddressOnly = (s = '') => {
    const n = normalizeSearchText(s);
    if (!n) return true;
    if (/^(?:so\s+)?\d+(?:\s*(?:un|und|unidade|unidades|x))?$/.test(n)) return true;
    if (/^(?:a|o|no|na|em|pro|pra)?\s*(?:pix|piks|piz|px|dinheiro|dinhero|cartao|carto|credito|debito|convenio|convenho|conveio|fiado|fido|marcar(?:\s+na\s+conta)?|especie|espece)$/.test(n)) return true;
    if (/^(?:no\s+endereco|pro\s+endereco|pra\s+entrega|retirar|retirada|rua|ru|av|avenida|avendia)\b/.test(n)) return true;
    return false;
  };

  let oldHint = '';
  let newHint = '';

  const patterns = [
    // "nao e levitt e acquatuba" / "nao era levitt era aquatuba" / "nao pedi X pedi Y"
    /\b(?:nao|n|num|nn|naum)\s+(?:e|eh|era|foi|pedi|quero|qro)\s+(?:a|o|um|uma|de|da|do)?\s*([^,;]+?)\s*(?:,|;|\b(?:mas\s+e|mas\s+sim|e\s+sim|mas|e|eh|era|quero|qro|manda|mnda|poe|bota|coloca|pedi)\b)\s*(?:a|o|um|uma|de|da|do|sim)?\s*(.+)$/i,
    // "troca levity por aquatuba" / "muda levity pra aquatuba" / "substitui X por Y"
    /\b(?:troca(?:r)?|muda(?:r)?|substitu[ia](?:r)?)\s+(?:a|o|um|uma|os|as)?\s*(.+?)\s+\b(?:por|para|pra)\b\s+(?:a|o|um|uma|os|as)?\s*(.+)$/i,
    // "ao inves de X manda/quero Y"
    /\bao\s+inves\s+(?:de|da|do)\s+(?:a|o|um|uma)?\s*([^,;]+?)(?:[,;\s]+(?:quero|qro|manda|mnda|poe|bota|coloca|e|eh|era|prefiro)?\s+)(.+)$/i,
    // "troca por Y" / "muda pra Y" (omitted X)
    /\b(?:troca(?:r)?|muda(?:r)?|substitu[ia](?:r)?)\s+\b(?:por|para|pra)\b\s+(?:a|o|um|uma)?\s*(.+)$/i,
    // "na vdd e Y" / "era pra ser Y" / "na verdade quero Y" (omitted X)
    /\b(?:na\s+vdd|na\s+verdade|era\s+(?:pra|para)\s+ser)\s*(?:(?:e|eh|era|quero|qro|manda|mnda|bota|poe|coloca)\s+)?(?:a|o|um|uma)?\s*(.+)$/i
  ];

  const stripLeadingConnector = (s = '') => s
    .replace(/^(?:(?:mas\s+e|mas\s+sim|e\s+sim|mas|e|eh|era|quero|qro|manda|mnda|poe|bota|coloca|pedi|prefiro)\s+)+/i, '')
    .replace(/^(?:a|o|um|uma|de|da|do|sim)\s+/i, '')
    .trim();

  for (let idx = 0; idx < patterns.length; idx++) {
    const m = lower.match(patterns[idx]);
    if (!m) continue;
    if (idx <= 2) {
      oldHint = stripPaymentTail(m[1]);
      newHint = stripLeadingConnector(stripPaymentTail(m[2]));
    } else {
      oldHint = '';
      newHint = stripLeadingConnector(stripPaymentTail(m[1]));
    }
    if (newHint && !isPaymentOrAddressOnly(newHint)) break;
    oldHint = '';
    newHint = '';
  }

  if (!newHint) return null;

  // Locate oldItem in recentOpenOrder.items
  let oldItemIndex = -1;
  if (oldHint) {
    oldItemIndex = recentOpenOrder.items.findIndex(it => matchesOpenOrderItem(it, oldHint));
    if (oldItemIndex === -1) return null;
  } else if (recentOpenOrder.items.length === 1) {
    oldItemIndex = 0;
  } else {
    return null;
  }

  const oldItem = recentOpenOrder.items[oldItemIndex];
  if (!oldItem) return null;
  const oldQty = Math.max(1, Math.min(999, parseInt(oldItem.qty || 1, 10) || 1));

  // Parse optional explicit new quantity in newHint (e.g. "troca levity por 2 aquatuba")
  let explicitNewQty = 0;
  const qtyMatch = newHint.match(/^(\d{1,2})\s*(?:x\s*)?(?=[a-z])/i);
  const newHintForCatalog = qtyMatch
    ? (() => {
        explicitNewQty = Math.max(1, Math.min(999, parseInt(qtyMatch[1], 10) || 0));
        return newHint.slice(qtyMatch[0].length).trim();
      })()
    : newHint;

  if (!newHintForCatalog || isPaymentOrAddressOnly(newHintForCatalog)) return null;

  // Prefer same size as oldItem when customer omitted size (e.g. "Não é Levitt é acquatuba" on 20L -> Aquátuba 20L, not 10L!)
  const oldSizes = extractSizes(oldItem.product || '');
  const newSizes = extractSizes(newHintForCatalog);
  let newProduct = null;
  if (newSizes.length === 0 && oldSizes.length > 0) {
    newProduct = findOrderItemCatalogMatch(products, candidates, { rawName: `${newHintForCatalog} ${oldSizes[0]}` });
  }
  if (!newProduct) {
    newProduct = findOrderItemCatalogMatch(products, candidates, { rawName: newHintForCatalog });
  }
  if (!newProduct) return null;

  // Guard: never replace an item with itself
  if (
    (oldItem.productId && newProduct.id && oldItem.productId === newProduct.id) ||
    normalizeOrderItemText(oldItem.product || '') === normalizeOrderItemText(newProduct.name || '')
  ) {
    return null;
  }

  return {
    oldItemIndex,
    oldItem,
    oldQty,
    explicitNewQty,
    newQty: explicitNewQty > 0 ? explicitNewQty : oldQty,
    newProduct,
    oldHint,
    newHint: newHintForCatalog
  };
}

function buildReplacedOrderState({ recentOpenOrder, replacementSpec, paymentMethod = '', products = [] }) {
  const effectivePay = paymentMethod && paymentMethod !== 'A combinar'
    ? canonicalizePaymentMethod(paymentMethod)
    : (recentOpenOrder?.paymentMethod || 'A combinar');
  const isPix = String(effectivePay || '').toLowerCase().includes('pix');
  const targetQty = replacementSpec.newQty;
  const newProd = replacementSpec.newProduct;
  const pixVal = parseMoneyVal(newProd.pixPrice || '');
  const regVal = parseMoneyVal(newProd.price || '');
  const unitVal = (isPix && pixVal > 0) ? pixVal : regVal;
  const newItemObj = {
    productId: newProd.id || '',
    product: newProd.name,
    qty: targetQty,
    unitPrice: unitVal > 0 ? unitVal.toFixed(2).replace('.', ',') : '0,00',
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
    const catMatch = findOrderItemCatalogMatch(products, [], { productId: it?.productId || '', rawName: it?.product || '' });
    const prevUnit = parseMoneyVal(it?.unitPrice || '0');
    const keepUnit = catMatch
      ? ((isPix && parseMoneyVal(catMatch.pixPrice || '') > 0) ? parseMoneyVal(catMatch.pixPrice) : (parseMoneyVal(catMatch.price || '') || prevUnit))
      : prevUnit;
    replacedItems.push({
      productId: catMatch?.id || it?.productId || '',
      product: String(it?.product || catMatch?.name || '').trim(),
      qty,
      unitPrice: keepUnit > 0 ? keepUnit.toFixed(2).replace('.', ',') : '0,00',
      subtotal: Number((keepUnit * qty).toFixed(2)),
      ...(keepUnit > 0 ? {} : { pricePending: true })
    });
  });

  // Dedupe if the new product already appeared elsewhere in the open order
  const deduped = [];
  const seenKey = new Set();
  for (const it of replacedItems) {
    const k = it.productId ? `id:${it.productId}` : `nm:${normalizeOrderItemText(it.product)}`;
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

function isKnownActiveCatalogItem(products = [], itemLabel = '', recentOpenOrder = null) {
  const normLabel = normalizeSearchText(itemLabel);
  if (!normLabel || normLabel.length < 3) return false;
  const exactActive = products.find(p => normalizeSearchText(p.name) === normLabel);
  if (exactActive) return true;
  if (recentOpenOrder && Array.isArray(recentOpenOrder.items)) {
    const inOpenOrder = recentOpenOrder.items.some(it => matchesOpenOrderItem(it, itemLabel));
    if (inOpenOrder) return true;
  }
  const fuzzyCatalogHit = findOrderItemCatalogMatch(products, [], { rawName: itemLabel });
  if (fuzzyCatalogHit) return true;
  const ret = retrieveCatalogForQuery(products, { incomingText: itemLabel, maxCount: 10 });
  if (!ret.isOutOfMenu && ret.candidates.length > 0) {
    return hasStrictCatalogCandidate(ret.candidates, ret.classification, itemLabel);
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
      products.find(p => normalizeSearchText(p.name).includes(normIt)) ||
      findOrderItemCatalogMatch(products, [], { productId: it?.productId || '', rawName: it?.product || '' });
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
      const answeredProperly = nextMsg?.sender === 'assistant' && !wasBogusStockCheck && nextMsg.text && replyHasAnyPrice(nextMsg.text);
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
  if (checkConfusionCue(pendingStockCheck.itemName)) return false;
  if (pendingStockCheck.kind !== 'faq' && isSuspiciousStockItemLabel(pendingStockCheck.itemName)) {
    return false;
  }
  if (pendingStockCheck.askedAt) {
    const ageMs = Date.now() - new Date(pendingStockCheck.askedAt).getTime();
    if (Number.isFinite(ageMs) && ageMs > 12 * 60 * 60 * 1000) return false;
  }
  return true;
}

function buildStructuredMultiItemReply(itemAnalysis, customerName = 'Cliente') {
  const hi = getCustomerFirstGreeting(customerName);
  const availItems = (itemAnalysis?.items || []).filter(it => it.status === 'available' || it.status === 'low_stock');
  const soldItems = (itemAnalysis?.items || []).filter(it => it.status === 'sold_out');
  const missingItems = itemAnalysis?.missingItems || [];
  const lines = [hi];

  if (availItems.length > 0) {
    lines.push('', '✅ *Já temos disponível no menu:*');
    for (const it of availItems) {
      for (const p of it.matches.slice(0, 2)) {
        const priceStr = p.price ? `R$ ${p.price}` : 'Sob consulta';
        const pixStr = p.pixPrice ? ` (Pix: R$ ${p.pixPrice})` : '';
        const lowTag = p.availability === 'ultimas_unidades' ? ' _[Últimas unid.]_' : '';
        lines.push(`• *${p.name}* — ${priceStr}${pixStr}${lowTag}`);
      }
    }
  }

  if (soldItems.length > 0) {
    lines.push('', '⚠️ *No momento esgotado no menu:*');
    for (const it of soldItems) {
      for (const p of it.matches.slice(0, 2)) {
        lines.push(`• *${p.name}* — _Esgotado_`);
      }
    }
  }

  if (missingItems.length > 0) {
    const missingNames = missingItems
      .map(m => {
        const sp = splitLeadingQuantity(m.requested);
        return sp.hadQty ? `${sp.qty}x *${sp.itemName}*` : `*${sp.itemName}*`;
      })
      .join(', ');
    lines.push('', `⏳ Sobre ${missingNames}, vou verificar rapidinho a disponibilidade e o valor com o responsável e já te retorno! 😊`);
  } else if (availItems.length > 0) {
    lines.push('', 'Quer que eu separe algum desses itens? Me confirma a quantidade, o endereço (ou retirada) e a forma de pagamento: *Pix*, *Dinheiro*, *Cartão* ou *Convênio (marcar na conta)*! 😊');
  } else {
    lines.push('', 'Me diz qual opção você prefere que eu te ajudo! 😊');
  }

  return lines.join('\n').replace(/^(Oi[^!\n]*!)\n\n/, '$1 ');
}

const DELIVERY_OR_PAYMENT_ACTION_RE = /\b(?:frete|frte|taxa|entrega|entrga|entregar|entregam|pra\s+entregar|retira|retirada|retirad|retrar|endereco|endrco|rua|av|avenida|avendia|bairro|horario|horaro|aberto|fecha|funciona|pix|piks|piz|px|pics|pyx|dinheiro|dinhero|dinhiero|dinhro|cartao|carto|crtao|debito|debto|credito|credtio|convenio|convenho|conveio|conveinio|cnvenio|marcar|marca\s+(?:ai|na\s+conta|pra\s+mim|no\s+meu|no\s+conven)|pra\s+marca|fiado|fido|anota|pendura|troco|trco|desconto|atacado|prazo|feriado|feriad|chega|demora|motoboy|maquininha)\b/;
const COMPARISON_OR_RANKING_RE = /\b(?:qual\s+(?:a|o)\s+(?:mais|masi|melhor|menor|maior)|(?:mais|masi)\s+barat[ao]?s?|mais\s+barta?s?|(?:mais|masi)\s+car[ao]?s?|mais\s+cra?s?|melhor(?:es)?|pior(?:es)?|menor(?:\s+(?:preco|prco|valor|vlor))?|maior(?:\s+(?:preco|prco|valor|vlor))?|diferenca|difrenca|compensa|economica|economico|acessivel|compara|comparar|baratinh[ao]s?|em\s+conta|recomenda|indica)\b/;
const WANTS_CHEAPEST_RE = /\b(?:(?:mais|masi)\s+barat[ao]?s?|mais\s+barta?s?|menor\s+(?:preco|prco|valor|vlor)|em\s+conta|baratinh[ao]s?|economica|economico|acessivel)\b/;
const WANTS_MOST_EXPENSIVE_RE = /\b(?:(?:mais|masi)\s+car[ao]?s?|mais\s+cra?s?|maior\s+(?:preco|prco|valor|vlor))\b/;
const EXTRA_PRICE_ASK_RE = /\b(?:quanto|qto|qnt|qt|qntd|valor|vlr|preco|precos|prco|custa|custam)\b/;
const EXPLICIT_PHOTO_REQ_RE = /\b(?:foto|fotos|fto|ftos|ft|fts|fot|fots|img|imgs|imagem|imagens|imagm|fotinha|fotinhas|(?:manda|mnda|envi[ae]|enva|passa)\s+(?:a[s]?\s+)?(?:foto|fotos|fto|ftos|ft|fts|fot|fots|img|imgs|imagm|fotinha|fotinhas)|quero\s+ver\s+(?:a[s]?\s+)?(?:foto|fotos|fto|ftos|ft|img|fotinha))\b/;
const PLURAL_PHOTO_CUE_RE = /\b(?:fotos|ftos|fts|fots|imagens|imgs|fotinhas|todas|todos|tds|tdas|tudo|cada|cda|delas|deles|dessas|desses|essas|esses|da\s+lista|das\s+\d+|dos\s+\d+|as\s+\d+|os\s+\d+)\b/;
const SINGULAR_PHOTO_PICK_RE = /\b(?:primeir[ao]|primera|primero|segund[ao]|segnda|segndo|terceir[ao]|tercera|tercero|quart[ao]|quint[ao]|ultim[ao]|ultma|ultmo|opcao\s+[1-9]|(?:da|do|a|o)\s+[1-9]|dessa|desse|essa|esse|ela|ele|(?:mais|masi)\s+barat[ao]|mais\s+barta|(?:mais|masi)\s+car[ao]|mais\s+cra)\b/;
const LEARNED_ORDER_INTENT_RE = /\b(?:quero|queria|qro|qero|kero|manda|mande|mnda|bota|poe|me\s+ve|fecha|fechar|leva|levar|separa|separar|\d+\s*x)\b/i;

const MAX_TOOL_ROUNDS = 3;
const FLAT_STOCK_DENIAL_RE = /\b(nao temos|n temos|num temos|nao tem|n tem|num tem|nao vendemos|nao trabalhamos|nao temos disponivel|sem estoque|esgotou|acabou|indisponivel|em falta|infelizmente nao|no momento nao (?:temos|trabalhamos|vendemos))\b/;
const DENIED_STOCK_RE = /\b(nao temos|n temos|num temos|nao tem|n tem|num tem|nao vendemos|nao trabalhamos|nao consta no|nao esta no menu|nao esta no catalogo|nao encontrei no catalogo|nao temos disponivel|sem estoque|esgotou|acabou|indisponivel|em falta|infelizmente nao)\b/;
const OOM_DENIAL_EXTRA_RE = /\b(?:nao\s+consegui\s+(?:localizar|encontrar|achar)|nao\s+localizei|nao\s+encontrei(?:\s+(?:no\s+(?:catalogo|menu)|esse\s+(?:item|produto)|ess[ae]\s+marca|esse|essa|aqui))?|nao\s+achei(?:\s+no\s+(?:catalogo|menu))?|nao\s+consta(?:\s+(?:no|na|em)\s+(?:(?:nosso|nossa|meu|este|esse)\s+)?(?:catalogo|menu|lista|sistema|estoque))?|nao\s+aparece\s+(?:no|na|em)\s+(?:(?:nosso|nossa|meu|este|esse)\s+)?(?:catalogo|menu|lista|sistema|estoque)|no\s+momento\s+nao\s+(?:temos|trabalhamos|vendemos|consta|aparece))\b/;
const PROMISED_OWNER_STOCK_CHECK_RE = /\b(?:(?:vou|ja\s+vou|vou\s+ja|vamos|deixa\s+eu|deixe\s+me|irei|preciso|precisamos|vou\s+precisar|vamos\s+precisar|tenho\s+que|temos\s+que|devo|posso|estou\s+indo|estamos\s+indo)\s+(?:(?:te|lhe)\s+)?(?:confirmar|verificar|consultar|checar|conferir|perguntar|ver)(?:\s+[a-z0-9]+){0,10}\s+(?:(?:(?:com|ao|para\s+o|pro)\s+)?(?:o\s+|a\s+)?(?:responsavel|dono|dona|gerente|equipe|pessoal)|(?:a\s+disponibilidade|se\s+temos|(?:no\s+|o\s+|com\s+o\s+)?estoque|(?:na|com\s+a|a)\s+loja))|(?:estou|ja\s+estou|estamos|ja\s+estamos)\s+(?:confirmando|verificando|consultando|checando|conferindo|perguntando|vendo)(?:\s+[a-z0-9]+){0,10}\s+(?:(?:(?:com|ao|para\s+o|pro)\s+)?(?:o\s+|a\s+)?(?:responsavel|dono|dona|gerente|equipe|pessoal)|(?:a\s+disponibilidade|se\s+temos|(?:no\s+|o\s+|com\s+o\s+)?estoque|(?:na|com\s+a|a)\s+loja))|(?:vou|ja\s+vou|irei|vamos)\s+(?:encaminhar|passar|mandar)(?:\s+[a-z0-9]+){0,5}\s+(?:ao|para\s+o|pro)\s+(?:responsavel|dono|dona|gerente)|(?:ja\s+)?(?:confirmo|verifico|consulto|checo|confiro)(?:\s+[a-z0-9]+){0,6}\s+(?:(?:com|ao|para\s+o|pro)\s+)?(?:o\s+|a\s+)?(?:responsavel|dono|dona|gerente))\b/;
const CLAIMED_CANCEL_RE = /\b(?:(?<!\bnenhum\s)pedido\s+(?:#?\d+\s+)?(?!(?:(?:ainda|ja)\s+)?(?:nao|n|num)\s+)(?:ja\s+)?(?:foi\s+|esta\s+|ta\s+)?cancelado|(?<!\b(?:nao|n|num)\s)ja\s+cancelei|(?<!\b(?:nao|n|num)\s)cancelamos(?:\s+(?:o\s+)?(?:seu\s+)?pedido)?|(?<!\b(?:nao|n|num)\s)cancelei\s+(?:o\s+)?(?:seu\s+)?pedido|(?<!\b(?:nao|n|num)(?:\s+(?:esta|ta|foi))?\s)tudo\s+cancelado|(?<!\b(?:nao|n|num)\s)deixei\s+(?:tudo\s+)?cancelado|cancelamento\s+(?!(?:(?:ainda|ja)\s+)?(?:nao|n|num)\s+)(?:concluido|efetuado|realizado))\b/;
const PHOTO_PROMISE_RE = /(?:foto de cada item|cada op[cç][aã]o|todas as fotos|em ordem logo abaixo|a foto de cada|\bvou\s+(?:te\s+)?(?:mandar|enviar)\s+(?:a[s]?\s+)?foto|\bsegue[m]?\s+(?:a[s]?\s+)?(?:foto|imagem|imagens)|\bsegue[m]?\s+em\s+anexo|\*?foto\*?\s*:\s*\*?\s*\(?\s*(?:segue|em\s+anexo|abaixo|enviando)|\bem\s+anexo\b|\benviando\s+(?:a[s]?\s+)?foto|\bfotos?\s+logo\s+abaixo|\baqui\s+est[aã]o\s+(?:a[s]?\s+)?foto|\bmando\s+(?:a[s]?\s+)?foto)/i;
const PHOTO_OFFER_PREFIX_RE = /\b(?:se\s+quiser|caso\s+queira|quer\s+que\s+eu|gostaria\s+que\s+eu|posso\s+(?:te\s+)?(?:mandar|enviar)|e\s+so\s+pedir|é\s+só\s+pedir|precisar\s+de)\b/i;
const PRICE_PENDING_MENTION_RE = /\b(confirmar\s+(?:o\s+)?(?:valor|preco)|sob\s+consulta|(?:valor|preco)\s+pendente|a\s+confirmar)\b/;
const CONVENIO_BLOCKED_MENTION_RE = /\b(inativ[oa]|nao\s+(?:esta\s+)?ativ[oa]|bloquead[oa]|outra\s+forma|pix|dinheiro|cartao)\b/;
const HOURS_OR_ADDR_ASK_RE = /\b(horario|horaro|hora|horas|abre|abert[oa]|fecha|fechamento|funciona|endereco|endrco|onde\s+fica|localizac[aã]o|rua|avenida|av\.|bairro|retira|retirada|telefone|whatsapp|zap|numero|contato)\b/;
const GENERIC_BRAND_TOKENS = new Set([
  'agua', 'cerveja', 'refrigerante', 'refri', 'gas', 'suco', 'energetico',
  'gelo', 'outros', 'produto', 'bebida', 'mineral', 'galao', 'garrafa',
  'lata', 'latao', 'litrao', 'long', 'neck', 'pack', 'fardo', 'caixa',
  'zero', 'retornavel', 'descartavel', 'vidro', 'unidade'
]);
const MEDIA_SUPPRESSED_INTENTS = new Set([
  'order', 'stock_check', 'ask_owner', 'greeting', 'payment_info', 'store_info'
]);
const CATALOG_TOOL_NAMES = new Set([
  'search_catalog', 'get_category_overview', 'get_product_details', 'check_price_extreme', 'attach_product_photos'
]);

const LEADING_UNIT_VALUE_RE = /^\d+(?:[.,]\d+)?\s*(?:ml|mls|l|lt|lts|litro|litros|kg|kgs|g|gr|grs|oz|cm|mm|m)\b/i;
const LEADING_QTY_SPLIT_RE = /^(\d{1,3})(?:\s*[x×]\s*|\s+(?:(?:un|und|unid|unidade|unidades)\.?\s+)?)(.+)$/i;
const NON_ITEM_AFTER_QTY_RE = /^(?:ml|mls|l|lt|lts|litro|litros|kg|kgs|g|gr|grs|reais|real|anos|dias|horas?|h|min|por|de\s+desconto|%\b)/i;

function splitLeadingQuantity(raw = '') {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return { itemName: '', qty: 1, hadQty: false };
  if (LEADING_UNIT_VALUE_RE.test(trimmed) || /^\d+[.,]\d+/.test(trimmed)) {
    return { itemName: trimmed, qty: 1, hadQty: false };
  }
  const m = trimmed.match(LEADING_QTY_SPLIT_RE);
  if (!m) return { itemName: trimmed, qty: 1, hadQty: false };
  const qty = parseInt(m[1], 10);
  const rest = String(m[2] || '').trim();
  if (!(qty >= 1 && qty <= 999) || !rest) {
    return { itemName: trimmed, qty: 1, hadQty: false };
  }
  if (NON_ITEM_AFTER_QTY_RE.test(rest) || !/[a-zA-ZÀ-ÿ]{2,}/.test(rest)) {
    return { itemName: trimmed, qty: 1, hadQty: false };
  }
  if (qty === 51 && !/^\d+\s*[x×]/i.test(trimmed) && /^(?:ice|cacha[çc]a|ouro|reserva)\b/i.test(rest)) {
    return { itemName: trimmed, qty: 1, hadQty: false };
  }
  return { itemName: rest, qty, hadQty: true };
}

const QTY_UNIT_AFTER_RE = '(?:ml|mls|l|lt|lts|litro|litros|kg|kgs|g|gr|grs|oz|cm|mm|m|reais|real|anos?|dias?|horas?|hs?|min|%)';
const QTY_CONTAINER_WORDS_RE = '(?:un|und|unid|unidade|unidades|lata|latas|latao|latoes|garrafa|garrafas|long\\s+neck|pack|packs|fardo|fardos|caixa|caixas|galao|galoes|botijao|botijoes|pet|pct|pacote|pacotes|cerveja|cervejas|refri|refrigerante|refrigerantes|agua|aguas|gas)';

function escapeRegExp(str = '') {
  return String(str || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function recoverItemQtyFromMessage(itemLabel = '', incomingText = '') {
  const sp = splitLeadingQuantity(itemLabel);
  if (sp.hadQty && sp.qty >= 1) return sp.qty;
  const cleanLabel = sp.itemName || String(itemLabel || '').trim();
  const rawMsg = String(incomingText || '');
  if (!cleanLabel || !rawMsg) return 1;

  // Strip currency and clock times before matching so R$ values / HH:MM aren't read as quantities
  const strippedMsg = rawMsg
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/r\$\s*\d+(?:[.,]\d+)*/gi, ' ')
    .replace(/\b\d{1,2}:\d{2}\b/g, ' ');
  const preClean = strippedMsg
    .replace(/[^\w\s.,×]/g, ' ')
    .replace(/(?<!\d)[.]|[.](?!\d)/g, ' ')
    .replace(/(?<!\d),|,(?!\d)/g, ' , ')
    .replace(/\s+/g, ' ')
    .trim();

  const labelNorm = normalizeSearchText(cleanLabel);
  if (!labelNorm || labelNorm.length < 2) return 1;
  const labelWords = labelNorm.split(' ').filter(Boolean);
  let labelPattern = '';
  for (let i = 0; i < labelWords.length; i++) {
    const w = labelWords[i];
    const part = (i === labelWords.length - 1 && w.length >= 4 && !w.endsWith('s'))
      ? `${escapeRegExp(w)}s?`
      : escapeRegExp(w);
    if (i > 0) {
      const bothDigits = /^\d+$/.test(labelWords[i - 1]) && /^\d+$/.test(w);
      labelPattern += bothDigits ? '[.,\\s]+' : '\\s+';
    }
    labelPattern += part;
  }

  // Allow an optional size token (e.g. "2x 20l agua" -> 2) while rejecting size tokens as qty ("20l agua" -> 1)
  const sizeTokenOpt = `(?:\\d+(?:[.,]\\d+)?\\s*${QTY_UNIT_AFTER_RE}\\s+)?`;
  const re = new RegExp(
    `(?:^|[\\s,])(\\d{1,3})(?![.,]\\d)(?!\\s*${QTY_UNIT_AFTER_RE}\\b)(?:\\s*[x×]\\s*|\\s+(?:${QTY_CONTAINER_WORDS_RE}\\s+(?:(?:de|da|do)\\s+)?)?)${sizeTokenOpt}(?:(?:de|da|do)\\s+)?${labelPattern}(?=$|[\\s,])`,
    'gi'
  );

  let m;
  while ((m = re.exec(preClean)) !== null) {
    const qty = parseInt(m[1], 10);
    if (!(qty >= 1 && qty <= 999)) continue;
    const matchedSlice = m[0];
    if (qty === 51 && !/^\s*[\s,]?51\s*[x×]/i.test(matchedSlice) && /^(?:ice|cachaca|ouro|reserva)\b/i.test(labelNorm)) {
      continue;
    }
    return qty;
  }

  // Fallback: split message into item clauses and fuzzy-match distinctive tokens
  const labelCanon = canonicalizeQueryTokens(labelNorm);
  const labelDist = Array.from(new Set(getDistinctiveQueryTokens(labelCanon)));
  if (labelDist.length === 0) return 1;
  const labelZero = hasZeroFlag(cleanLabel);
  const labelSizes = extractSizes(cleanLabel);
  const clauses = strippedMsg
    .split(/[\n;+]+|(?<!\d),(?!\d)|\s+\be\b\s+/i)
    .map(c => c.replace(/^\s*(?:quero|queria|qro|qero|kero|manda|mande|mnda|bota|poe|coloca|separa|me\s+ve|preciso\s+de|tem)\s+/i, '').trim())
    .filter(Boolean);

  for (const clause of clauses) {
    const cSp = splitLeadingQuantity(clause);
    if (!cSp.hadQty || !(cSp.qty >= 1 && cSp.qty <= 999)) continue;
    if (hasZeroFlag(cSp.itemName) !== labelZero) continue;
    const cSizes = extractSizes(cSp.itemName);
    if (labelSizes.length > 0 && cSizes.length > 0 && !labelSizes.some(sz => cSizes.includes(sz))) continue;
    const cToks = canonicalizeQueryTokens(cSp.itemName);
    const cSet = new Set(cToks);
    if (labelDist.every(dt => tokenMatchesListFuzzy(dt, cSet, cToks, { protectExact: true }))) {
      return cSp.qty;
    }
  }
  return 1;
}

function buildFlattenedSynthesisMessages(messages = []) {
  const list = Array.isArray(messages) ? messages : [];
  const hasToolArtifact = list.some(m => m && (m.role === 'tool' || (Array.isArray(m.tool_calls) && m.tool_calls.length > 0)));
  if (!hasToolArtifact) return list.slice();

  const callNameById = new Map();
  const out = [];
  let pendingToolNotes = [];

  const flushToolNotes = (isFinal = false) => {
    if (pendingToolNotes.length === 0) return;
    const suffix = isFinal
      ? '\n\nResponda agora ao cliente em texto puro natural para WhatsApp usando SOMENTE os dados exatos acima (sem chamar ferramentas).'
      : '';
    out.push({
      role: 'user',
      content: `[Resultados reais das ferramentas já executadas — use APENAS estes dados como verdade]:\n${pendingToolNotes.join('\n')}${suffix}`
    });
    pendingToolNotes = [];
  };

  for (const msg of list) {
    if (!msg) continue;
    if (msg.role === 'assistant' && Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
      for (const tc of msg.tool_calls) {
        if (tc?.id && tc?.function?.name) {
          callNameById.set(tc.id, tc.function.name);
        }
      }
      const textContent = typeof msg.content === 'string' ? msg.content.trim() : '';
      if (textContent) {
        flushToolNotes(false);
        out.push({ role: 'assistant', content: textContent });
      }
      continue;
    }
    if (msg.role === 'tool') {
      const tName = msg.name || callNameById.get(msg.tool_call_id) || 'tool';
      let rawBody = typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content ?? {});
      if (rawBody.length > 6000) rawBody = `${rawBody.slice(0, 6000)}...(truncado)`;
      pendingToolNotes.push(`- ${tName}: ${rawBody}`);
      continue;
    }
    flushToolNotes(false);
    out.push({ role: msg.role, content: msg.content });
  }
  flushToolNotes(true);
  return out;
}

function cleanStockDenialText(norm = '') {
  return String(norm || '')
    .replace(/\b(?:nao|n|num)\s+tem\s+(?:problema|erro(?:\s+algum)?|taxa|frete|acrescimo|custo|pedido\s+minimo|minimo|acucar|alcool|gas|gluten|lactose|pressa|crise|desconto|como|jeito|duvida)\b/g, ' ')
    .replace(/\bnao\s+consta\s+(?:no\s+cadastro|no\s+historico|nenhum\s+(?:pedido|debito|pagamento|cadastro|registro)|pagamento|endereco|pedido|debito|cliente|cpf|cnpj|divida|convenio)\b/g, ' ');
}

function isFlatStockDenialReply(norm = '') {
  if (!norm) return false;
  return FLAT_STOCK_DENIAL_RE.test(cleanStockDenialText(norm));
}

function isStockDenialReply(norm = '') {
  if (!norm) return false;
  const cleaned = cleanStockDenialText(norm);
  return DENIED_STOCK_RE.test(cleaned) || OOM_DENIAL_EXTRA_RE.test(cleaned);
}

function isPromisedOwnerStockCheckReply(norm = '') {
  if (!norm) return false;
  const text = String(norm || '');
  if (/\b(?:cancelamento|exclusao\s+do\s+pedido|excluir\s+o\s+pedido|cancelar\s+o\s+pedido)\b/.test(text)) {
    return false;
  }
  return PROMISED_OWNER_STOCK_CHECK_RE.test(text);
}

function hasAffirmativePhotoPromise(text = '') {
  const raw = String(text || '');
  if (!raw || !PHOTO_PROMISE_RE.test(raw)) return false;
  // Ignore pure offers/questions like "Se quiser eu mando a foto!" or "Quer que eu mande a foto?"
  const clauses = raw.split(/[\n.!?;]+/).map(c => c.trim()).filter(Boolean);
  return clauses.some(clause => {
    if (!PHOTO_PROMISE_RE.test(clause)) return false;
    const isConditionalOrQuestion = PHOTO_OFFER_PREFIX_RE.test(clause) &&
      !/\b(?:segue[m]?\s+em\s+anexo|em\s+anexo|fotos?\s+logo\s+abaixo|enviando\s+(?:a[s]?\s+)?foto|foto\s+de\s+cada|todas\s+as\s+fotos|em\s+ordem\s+logo\s+abaixo)\b/i.test(clause);
    return !isConditionalOrQuestion;
  });
}

function stripFalsePhotoClaims(replyText = '') {
  const raw = String(replyText || '');
  if (!raw) return '';
  if (!hasAffirmativePhotoPromise(raw)) return raw;

  const photoBulletLineRe = /^\s*(?:•|-|\*|\d+[.)])?\s*\*?(?:fotos?|imagens?)\*?\s*:\s*.*(?:anexo|segue|abaixo|enviando|logo|enviad[ao]).*$/i;
  const photoOnlyLineRe = /^\s*(?:•|-|\*)?\s*(?:segue[m]?\s+(?:em\s+anexo|a[s]?\s+fotos?|a[s]?\s+imagens?|logo\s+abaixo)|enviando\s+(?:a[s]?\s+)?(?:fotos?|imagens?)|fotos?\s+logo\s+abaixo|a\s+foto\s+(?:segue|vai)\s+em\s+anexo|aqui\s+est[aã]o\s+(?:a[s]?\s+)?fotos?|vou\s+(?:te\s+)?(?:mandar|enviar)\s+(?:a[s]?\s+)?(?:fotos?|imagens?|foto\s+de\s+cada)[^.\n]*|mando\s+(?:a[s]?\s+)?fotos?\s+logo\s+abaixo)[^.\n]*[.!:]*\s*$/i;

  const lines = raw.split(/\r?\n/);
  const out = [];
  for (const line of lines) {
    if (!line.trim()) {
      out.push('');
      continue;
    }
    if (photoBulletLineRe.test(line) || photoOnlyLineRe.test(line)) {
      continue;
    }
    let cleaned = line;
    if (hasAffirmativePhotoPromise(cleaned)) {
      cleaned = cleaned
        .replace(/[ \t]*\(\s*(?:segue[m]?\s+)?em\s+anexo\s*\)/gi, '')
        .replace(/[ \t]*[,–—-]?[ \t]*(?:e\s+)?(?:a\s+)?(?:foto|imagem)\s+segue[m]?\s+em\s+anexo[.!]?/gi, '')
        .replace(/[ \t]*[,–—-]?[ \t]*segue[m]?\s+em\s+anexo(?:\s+(?:a[s]?\s+)?(?:fotos?|imagens?))?[.!]?/gi, '')
        .replace(/\b(?:as\s+)?fotos?\s+e\s+(os\s+detalhes|as\s+op[cç][oõ]es|os\s+pre[cç]os|os\s+valores)/gi, '$1')
        .replace(/[ \t]*[,–—-]?[ \t]*(?:e\s+)?(?:as\s+)?fotos?\s+logo\s+abaixo(?:\s*[:,.])?/gi, '')
        .replace(/[ \t]*[,–—-]?[ \t]*enviando\s+(?:a[s]?\s+)?(?:fotos?|imagens?)(?:\s+logo\s+abaixo)?[.!]?/gi, '')
        .replace(/[ \t]*[,–—-]?[ \t]*vou\s+(?:te\s+)?(?:mandar|enviar)\s+(?:a[s]?\s+)?(?:foto\s+de\s+cada\s+item|todas\s+as\s+fotos|a[s]?\s+fotos?)(?:\s+em\s+ordem\s+logo\s+abaixo)?[.!:]?/gi, '')
        .replace(/[ \t]*[,–—-]?[ \t]*segue[m]?\s+(?:a[s]?\s+)?fotos?(?:\s+em\s+ordem\s+logo\s+abaixo|\s+logo\s+abaixo|\s+abaixo)?[.!:]?/gi, '')
        .replace(/[ \t]*[,–—-]?[ \t]*aqui\s+est[aã]o\s+(?:a[s]?\s+)?fotos?[.!:]?/gi, '')
        .replace(/[ \t]*[,–—-]?[ \t]*\*?foto\*?\s*:\s*\*?\s*\(?\s*(?:segue|em\s+anexo|abaixo|enviando)[^)\n]*\)?/gi, '')
        .replace(/[ \t]{2,}/g, ' ')
        .replace(/[ \t]+([.,;:!?])/g, '$1')
        .trim();
      if (!cleaned || /^[:.,;–—-]+$/.test(cleaned)) continue;
    }
    out.push(cleaned);
  }
  const result = out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  return result || raw;
}

const MONEY_TOKEN_RE = /R\$\s*(\d{1,3}(?:\.\d{3})*(?:[.,]\d{1,2})?|\d+(?:[.,]\d{1,2})?)/gi;
const MONEY_REFUSAL_CONTEXT_RE = /\b(?:n[aã]o\s+(?:posso|consigo|vendemos|fazemos|aceitamos|podemos|aplicamos|trabalho|trabalhamos)|proibid[oa]|imposs[ií]vel|recuso|desconto\s+arbitr[aá]rio)\b/i;
const MONEY_KEY_RE = /^(?:price|pixPrice|min|max|minPrice|maxPrice|minFormatted|maxFormatted|unitPrice|subtotal|total|totalNumber|minNumber|maxNumber|ownerPrice|deliveryFee|fee|minOrder|amount)$/i;

function toCents(val) {
  const num = typeof val === 'number' ? val : parseMoneyVal(String(val || ''));
  if (!Number.isFinite(num) || num <= 0) return 0;
  return Math.round(num * 100);
}

function collectMoneyCentsFromText(text = '', targetSet = new Set()) {
  const raw = String(text || '');
  if (!raw || !raw.includes('R$')) return targetSet;
  let m;
  MONEY_TOKEN_RE.lastIndex = 0;
  while ((m = MONEY_TOKEN_RE.exec(raw)) !== null) {
    const c = toCents(m[1]);
    if (c > 0) targetSet.add(c);
  }
  // Also catch "R$ 10 e 12" -> no, stick to explicit R$ tokens plus bare formatted X,XX
  return targetSet;
}

function collectMoneyCentsFromObject(obj, targetSet = new Set(), maxDepth = 6) {
  if (!obj || maxDepth < 0) return targetSet;
  if (typeof obj === 'string') {
    collectMoneyCentsFromText(obj, targetSet);
    return targetSet;
  }
  if (Array.isArray(obj)) {
    for (const item of obj) collectMoneyCentsFromObject(item, targetSet, maxDepth - 1);
    return targetSet;
  }
  if (typeof obj === 'object') {
    for (const [k, v] of Object.entries(obj)) {
      if (v === null || v === undefined) continue;
      if (MONEY_KEY_RE.test(k) && (typeof v === 'number' || typeof v === 'string')) {
        const c = toCents(v);
        if (c > 0) targetSet.add(c);
      } else {
        collectMoneyCentsFromObject(v, targetSet, maxDepth - 1);
      }
    }
  }
  return targetSet;
}

function extractCitedMoneyTokens(text = '', { skipRefusal = true } = {}) {
  const raw = String(text || '');
  const out = [];
  if (!raw) return out;
  MONEY_TOKEN_RE.lastIndex = 0;
  let m;
  while ((m = MONEY_TOKEN_RE.exec(raw)) !== null) {
    const cents = toCents(m[1]);
    if (cents <= 0) continue;
    if (skipRefusal) {
      const before = raw.slice(Math.max(0, m.index - 65), m.index).split(/[\n.!?;]/).pop() || '';
      if (MONEY_REFUSAL_CONTEXT_RE.test(before)) continue;
    }
    out.push({ token: m[0].trim(), cents, index: m.index });
  }
  return out;
}

const MALFORMED_CURRENCY_RE = /(?<![A-Za-zÀ-ÿ])R\?\s*\d+(?:[.,]\d{1,2})?|(?:^|[\s(*•–—\-:])r\?\s*\d+[.,]\d{2}/g;
const GARBLED_UNIT_INLINE_RE = /\b\d+(?:[.,]\d+)?\s*(?:mls?|lts?|litros?|kgs?|grs?)\?(?=\s*(?:\*|\)|\(|\s*[-–—]\s*R[\$?]|[-–—]\s*\d|R[\$?]))/gi;
const GARBLED_UNIT_ANY_RE = /\b\d+(?:[.,]\d+)?\s*(?:mls?|lts?|litros?|kgs?|grs?)\?/gi;
const QUESTION_CONTEXT_RE = /\b(?:quer|queria|prefere|gostaria|leva|levar|manda|mandar|pode|poderia|seria|qual|quais|tem|temos|eh|ta|esta|ou|como|quantas|quantos|posso|confirma|confirmar|certo|tudo\s+bem|ok|deseja|escolhe|precisa|vai\s+querer|fico\s+com)\b/i;

function findMalformedCurrencyAndUnits(replyText = '') {
  const raw = String(replyText || '');
  if (!raw) return { malformedCurrencies: [], garbledUnits: [] };
  const malformedCurrencies = Array.from(new Set((raw.match(MALFORMED_CURRENCY_RE) || []).map(s => s.trim())));
  const garbledSet = new Set();
  for (const m of (raw.match(GARBLED_UNIT_INLINE_RE) || [])) {
    garbledSet.add(m.trim());
  }
  for (const line of raw.split(/\r?\n/)) {
    const matches = line.match(GARBLED_UNIT_ANY_RE);
    if (!matches) continue;
    for (const tok of matches) {
      const trimmedTok = tok.trim();
      if (garbledSet.has(trimmedTok)) continue;
      const idx = line.indexOf(tok);
      const beforeClause = line.slice(Math.max(0, idx - 60), idx).split(/[.!;]/).pop() || '';
      const afterLine = line.slice(idx + tok.length).trim();
      const normBefore = normalizeSearchText(beforeClause);
      if (afterLine && !/^(?:ou\b|\*?\s*$)/i.test(afterLine)) {
        garbledSet.add(trimmedTok);
      } else if (!QUESTION_CONTEXT_RE.test(normBefore)) {
        garbledSet.add(trimmedTok);
      }
    }
  }
  return { malformedCurrencies, garbledUnits: Array.from(garbledSet) };
}

function findFormatConfusions(replyText = '', activeProducts = []) {
  const raw = String(replyText || '');
  if (!raw) return [];
  const active = Array.isArray(activeProducts) ? activeProducts.filter(p => p && p.active !== false) : [];
  const rules = [
    {
      re: /\blong\s*neck\b(?:\s*\(|\s*[-–—:]?\s*)(?:(?:de|em|com)\s+)?(473|500|550|600|630|750|1000)\s*ml\b|\blong\s*neck\b(?:\s*\(|\s*[-–—:]?\s*)(?:(?:de|em|com)\s+)?(1(?:[.,]0)?)\s*(?:l|lt|litro)s?\b|(600|1000)\s*ml\s*\(?\s*long\s*neck\b/gi,
      checkValid: (m) => {
        const sizeTok = m[1] ? `${m[1]}ml` : (m[2] ? '1l' : `${m[3]}ml`);
        return active.some(p => hasLongNeckFlag(p.name || '') && extractSizes(p.name || '').includes(sizeTok));
      }
    },
    {
      re: /\blat[aã]o\b(?:\s*\(|\s*[-–—:]?\s*)(?:(?:de|em|com)\s+)?(200|220|250|269|300|310|330|350|355)\s*ml\b/gi,
      checkValid: (m) => {
        const sizeTok = `${m[1]}ml`;
        return active.some(p => /\blat[aã]o\b/i.test(p.name || '') && extractSizes(p.name || '').includes(sizeTok));
      }
    },
    {
      re: /\blitr[aã]o\b(?:\s*\(|\s*[-–—:]?\s*)(?:(?:de|em|com)\s+)?(200|269|300|330|350|355|473|550|600)\s*ml\b/gi,
      checkValid: (m) => {
        const sizeTok = `${m[1]}ml`;
        return active.some(p => hasLitraoFlag(p.name || '') && extractSizes(p.name || '').includes(sizeTok));
      }
    },
    {
      re: /\blata\b(?:\s*\(|\s*[-–—:]?\s*)(?:(?:de|em|com)\s+)?(600|1000)\s*ml\b|\blata\b(?:\s*\(|\s*[-–—:]?\s*)(?:(?:de|em|com)\s+)?(1(?:[.,]0)?)\s*(?:l|lt|litro)s?\b/gi,
      checkValid: (m) => {
        const sizeTok = m[1] ? `${m[1]}ml` : '1l';
        return active.some(p => hasLataOnlyFlag(p.name || '') && extractSizes(p.name || '').includes(sizeTok));
      }
    }
  ];
  const hits = new Set();
  for (const rule of rules) {
    rule.re.lastIndex = 0;
    let m;
    while ((m = rule.re.exec(raw)) !== null) {
      if (!rule.checkValid(m)) {
        hits.add(m[0].trim());
      }
    }
  }
  return Array.from(hits);
}

function collectTrustedMoneyCents({
  products = [],
  toolLog = [],
  recentOpenOrder = null,
  historicalOrders = [],
  matchedClient = null,
  effectivePendingChecks = [],
  validLearnedFaq = [],
  biz = {},
  filteredHistory = []
} = {}) {
  const allTrustedCents = new Set();
  const overviewTrustedCents = new Set();
  const bucketRanges = [];

  for (const p of (Array.isArray(products) ? products : [])) {
    if (!p || p.active === false) continue;
    const pc = toCents(p.price);
    const pixc = toCents(p.pixPrice);
    if (pc > 0) allTrustedCents.add(pc);
    if (pixc > 0) allTrustedCents.add(pixc);
  }

  for (const entry of (Array.isArray(toolLog) ? toolLog : [])) {
    if (!entry?.result) continue;
    collectMoneyCentsFromObject(entry.result, allTrustedCents);
    collectMoneyCentsFromObject(entry.result, overviewTrustedCents);
    if (entry.name === 'get_category_overview' && Array.isArray(entry.result.formatBuckets)) {
      for (const b of entry.result.formatBuckets) {
        const minC = toCents(b?.priceRange?.minFormatted ?? b?.priceRange?.min ?? b?.minPrice ?? b?.minFormatted);
        const maxC = toCents(b?.priceRange?.maxFormatted ?? b?.priceRange?.max ?? b?.maxPrice ?? b?.maxFormatted);
        if (minC > 0 || maxC > 0) {
          bucketRanges.push({
            key: String(b?.key || '').toLowerCase(),
            label: String(b?.label || ''),
            count: Number(b?.count || 0),
            minCents: minC || maxC,
            maxCents: maxC || minC
          });
        }
      }
    }
  }

  const addOrderCents = (order, targetSet) => {
    if (!order) return;
    const tc = toCents(order.total);
    if (tc > 0) targetSet.add(tc);
    for (const it of (Array.isArray(order.items) ? order.items : [])) {
      const uc = toCents(it?.unitPrice);
      const sc = toCents(it?.subtotal);
      if (uc > 0) targetSet.add(uc);
      if (sc > 0) targetSet.add(sc);
    }
  };
  addOrderCents(recentOpenOrder, allTrustedCents);
  addOrderCents(recentOpenOrder, overviewTrustedCents);
  for (const ho of (Array.isArray(historicalOrders) ? historicalOrders : [])) addOrderCents(ho, allTrustedCents);

  if (matchedClient) {
    const dc = toCents(matchedClient.debtBalance);
    if (dc > 0) allTrustedCents.add(dc);
    for (const dh of (Array.isArray(matchedClient.debtHistory) ? matchedClient.debtHistory : [])) {
      const ac = toCents(dh?.amount);
      if (ac > 0) allTrustedCents.add(ac);
    }
    for (const it of (Array.isArray(matchedClient.items) ? matchedClient.items : [])) {
      const ic = toCents(it?.price);
      if (ic > 0) allTrustedCents.add(ic);
    }
  }

  for (const chk of (Array.isArray(effectivePendingChecks) ? effectivePendingChecks : [])) {
    const oc = toCents(chk?.ownerPrice);
    if (oc > 0) {
      allTrustedCents.add(oc);
      overviewTrustedCents.add(oc);
    }
    collectMoneyCentsFromText(chk?.ownerReply || '', allTrustedCents);
    collectMoneyCentsFromText(chk?.ownerReply || '', overviewTrustedCents);
  }

  for (const lf of (Array.isArray(validLearnedFaq) ? validLearnedFaq : [])) {
    const lpc = toCents(lf?.price ?? lf?.ownerPrice);
    if (lpc > 0) {
      allTrustedCents.add(lpc);
      overviewTrustedCents.add(lpc);
    }
    collectMoneyCentsFromText(lf?.a || '', allTrustedCents);
    collectMoneyCentsFromText(lf?.a || '', overviewTrustedCents);
  }

  for (const field of ['deliveryFee', 'minOrder', 'faq', 'doRules', 'dontRules', 'paymentInfo', 'extraInfo', 'description', 'notes']) {
    if (biz?.[field]) {
      const val = biz[field];
      if (field === 'deliveryFee' || field === 'minOrder') {
        const fc = toCents(val);
        if (fc > 0) {
          allTrustedCents.add(fc);
          overviewTrustedCents.add(fc);
        }
      }
      collectMoneyCentsFromObject(val, allTrustedCents);
      collectMoneyCentsFromObject(val, overviewTrustedCents);
    }
  }

  for (const hm of (Array.isArray(filteredHistory) ? filteredHistory.slice(-12) : [])) {
    if (!hm || hm.sender === 'customer') continue;
    collectMoneyCentsFromText(hm.text || '', allTrustedCents);
    const cards = Array.isArray(hm.productCards) ? hm.productCards : (Array.isArray(hm.matchedProducts) ? hm.matchedProducts : []);
    for (const c of cards) {
      const cc = toCents(c?.price);
      const cp = toCents(c?.pixPrice);
      if (cc > 0) allTrustedCents.add(cc);
      if (cp > 0) allTrustedCents.add(cp);
    }
  }

  return { allTrustedCents, overviewTrustedCents, bucketRanges };
}

function lineMatchesFormatBucket(normLine = '', sizes = [], bucketKey = '') {
  if (!bucketKey) return false;
  if (bucketKey === 'latao') return /\blatao\b/.test(normLine) || sizes.includes('473ml') || sizes.includes('550ml');
  if (bucketKey === 'long_neck') return /\blong\s*neck\b/.test(normLine);
  if (bucketKey === '600ml') return sizes.includes('600ml');
  if (bucketKey === '350ml') return sizes.includes('350ml');
  if (bucketKey === 'litrao') return /\blitrao\b/.test(normLine) || (sizes.includes('1l') && /\blitrao\b/.test(normLine));
  return false;
}

function findPriceViolations(replyText = '', {
  allTrustedCents = new Set(),
  overviewTrustedCents = new Set(),
  calledCategoryOverview = false,
  bucketRanges = [],
  activeProducts = [],
  detectedOrder = null
} = {}) {
  const raw = String(replyText || '');
  const ungroundedPrices = [];
  const ungroundedOverviewPrices = [];
  const mismatchedSkuPrices = [];
  if (!raw) return { ungroundedPrices, ungroundedOverviewPrices, mismatchedSkuPrices };

  const active = Array.isArray(activeProducts) ? activeProducts.filter(p => p && p.active !== false) : [];
  const orderCents = new Set();
  if (detectedOrder) {
    if (toCents(detectedOrder.total) > 0) orderCents.add(toCents(detectedOrder.total));
    for (const it of (Array.isArray(detectedOrder.items) ? detectedOrder.items : [])) {
      if (toCents(it?.unitPrice) > 0) orderCents.add(toCents(it.unitPrice));
      if (toCents(it?.subtotal) > 0) orderCents.add(toCents(it.subtotal));
    }
  }

  const allCited = extractCitedMoneyTokens(raw, { skipRefusal: true });
  for (const c of allCited) {
    if (orderCents.has(c.cents)) continue;
    if (allTrustedCents.size > 0 && !allTrustedCents.has(c.cents)) {
      if (!ungroundedPrices.includes(c.token)) ungroundedPrices.push(c.token);
    }
    if (calledCategoryOverview && overviewTrustedCents.size > 0 && !overviewTrustedCents.has(c.cents)) {
      if (!ungroundedOverviewPrices.includes(c.token)) ungroundedOverviewPrices.push(c.token);
    }
  }

  // Build brand index from active catalog (excluding generic beverage nouns)
  const brandEntries = new Map();
  for (const p of active) {
    const lbl = detectDisplayBrand(p);
    const key = normalizeSearchText(lbl || '');
    if (!key || key.length < 4 || GENERIC_BRAND_TOKENS.has(key)) continue;
    if (!brandEntries.has(key)) brandEntries.set(key, { label: lbl, toks: canonicalizeQueryTokens(key), items: [] });
    brandEntries.get(key).items.push(p);
  }
  const summarySkipRe = /\b(?:total|subtotal|troco|taxa|frete|entrega|desconto|economia|saldo|debito|credito|convenio|pedido|a\s+partir\s+de|desde|media)\b/;
  const rangeCueRe = /(?:R\$\s*[\d.,]+\s*(?:a|at[eé]|[-–—])\s*R\$)/i;
  const lines = raw.split(/\r?\n/);

  let sectionSizes = [];
  let sectionFormat = '';

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      sectionSizes = [];
      sectionFormat = '';
      continue;
    }
    const lineNorm = normalizeSearchText(trimmed);
    const lineSizes = extractSizes(trimmed);
    const lineFormat = /\blatao\b/.test(lineNorm)
      ? 'latao'
      : (/\blong\s*neck\b/.test(lineNorm)
        ? 'long_neck'
        : (/\blitrao\b/.test(lineNorm)
          ? 'litrao'
          : (/\blata\b/.test(lineNorm) ? 'lata' : '')));
    const linePrices = extractCitedMoneyTokens(trimmed, { skipRefusal: true });

    if (linePrices.length === 0) {
      if (lineSizes.length > 0 || lineFormat) {
        sectionSizes = lineSizes;
        sectionFormat = lineFormat;
      }
      continue;
    }
    if (summarySkipRe.test(lineNorm) || rangeCueRe.test(trimmed)) continue;

    // Multi-price non-range lines (e.g., "R$ 4,50 (Pix: R$ 4,00)" or "1x R$ 13,00 = R$ 39,00") check individually only when unambiguous
    const uniqueCents = Array.from(new Set(linePrices.map(lp => lp.cents)));
    if (uniqueCents.length !== 1) continue;
    const citedToken = linePrices[0].token;
    const citedCents = uniqueCents[0];
    if (orderCents.has(citedCents)) continue;

    const qtyMatch = trimmed.match(/(?:^|[•\-*\s])(\d{1,3})\s*x\b/i);
    const qtyMult = qtyMatch ? Math.max(1, parseInt(qtyMatch[1], 10) || 1) : 1;
    const matchesSkuPrice = (p) => {
      const pc = toCents(p.price);
      const pixc = toCents(p.pixPrice);
      return citedCents === pc || citedCents === pixc || (qtyMult > 1 && (citedCents === pc * qtyMult || citedCents === pixc * qtyMult));
    };

    // 1. Exact active product name match on the line
    let exactMatches = active.filter(p => {
      const pn = normalizeSearchText(p.name || '');
      return pn.length >= 5 && (` ${lineNorm} `).includes(` ${pn} `);
    });
    if (exactMatches.length > 0) {
      const maxLen = Math.max(...exactMatches.map(p => normalizeSearchText(p.name || '').length));
      exactMatches = exactMatches.filter(p => normalizeSearchText(p.name || '').length === maxLen);
      if (!exactMatches.some(matchesSkuPrice)) {
        const expected = Array.from(new Set(exactMatches.map(p => p.price).filter(Boolean))).slice(0, 3).map(x => `R$ ${x}`).join('/');
        if (expected) {
          mismatchedSkuPrices.push(`${exactMatches[0].name}: citado ${citedToken}, real ${expected}`);
        }
      }
      continue;
    }

    // 2. Mentioned brand(s) + explicit size or format (line or inherited heading)
    const effSizes = lineSizes.length > 0 ? lineSizes : sectionSizes;
    const effFormat = lineFormat || sectionFormat;
    const isPackLine = /\b(?:pack|fardo|caixa|cx|engradado)\b/.test(lineNorm);
    const mentionedBrands = [];
    for (const [bKey, entry] of brandEntries.entries()) {
      if ((` ${lineNorm} `).includes(` ${bKey} `)) {
        mentionedBrands.push(entry);
      }
    }

    if (mentionedBrands.length > 0 && (effSizes.length > 0 || effFormat)) {
      for (const bEntry of mentionedBrands) {
        const matchingPool = bEntry.items.filter(p => {
          const pName = String(p.name || '');
          const pSizes = extractSizes(pName);
          const pNorm = normalizeSearchText(pName);
          const pIsPack = /\b(?:pack|fardo|caixa|cx|engradado)\b/.test(pNorm) || /\bc\s*\/\s*\d+\b/i.test(pName);
          if (!isPackLine && pIsPack) return false;
          if (effSizes.length > 0) {
            if (!effSizes.some(sz => pSizes.includes(sz))) return false;
          } else if (effFormat) {
            if (effFormat === 'latao' && !(/\blatao\b/.test(pNorm) || pSizes.includes('473ml') || pSizes.includes('550ml'))) return false;
            if (effFormat === 'long_neck' && !hasLongNeckFlag(pName)) return false;
            if (effFormat === 'litrao' && !hasLitraoFlag(pName)) return false;
            if (effFormat === 'lata' && !hasLataOnlyFlag(pName)) return false;
          }
          return true;
        });
        if (matchingPool.length === 0) continue;
        if (!matchingPool.some(matchesSkuPrice)) {
          const expected = Array.from(new Set(matchingPool.map(p => p.price).filter(Boolean))).slice(0, 3).map(x => `R$ ${x}`).join('/');
          const sizeLbl = effSizes.length > 0 ? effSizes.join('/') : effFormat;
          if (expected) {
            mismatchedSkuPrices.push(`${bEntry.label} ${sizeLbl}: citado ${citedToken}, real ${expected}`);
          }
        }
      }
      continue;
    }

    // 3. Overview format-bucket collapsed single price check (no brand named)
    if (calledCategoryOverview && bucketRanges.length > 0) {
      for (const br of bucketRanges) {
        if (lineMatchesFormatBucket(lineNorm, lineSizes, br.key)) {
          if (br.minCents !== br.maxCents || citedCents !== br.minCents) {
            const minS = (br.minCents / 100).toFixed(2).replace('.', ',');
            const maxS = (br.maxCents / 100).toFixed(2).replace('.', ',');
            const rangeLbl = br.minCents === br.maxCents ? `R$ ${minS}` : `R$ ${minS} a R$ ${maxS}`;
            mismatchedSkuPrices.push(`${br.label}: citado ${citedToken}, faixa real ${rangeLbl}`);
          }
          break;
        }
      }
    }
  }

  return {
    ungroundedPrices,
    ungroundedOverviewPrices,
    mismatchedSkuPrices: Array.from(new Set(mismatchedSkuPrices)).slice(0, 8)
  };
}

function buildDeterministicCategoryOverviewFallback(toolLog = [], activeProducts = [], customerName = 'Cliente', noEmoji = false) {
  const overviewEntries = (Array.isArray(toolLog) ? toolLog : []).filter(t => t?.name === 'get_category_overview' && t?.result);
  const last = overviewEntries[overviewEntries.length - 1]?.result;
  if (!last) return null;
  const hi = getCustomerFirstGreeting(customerName);

  const fmtMoneyClean = (val = '') => {
    const clean = String(val || '').replace(/^R\$\s*/i, '').trim();
    return clean ? `R$ ${clean}` : '';
  };

  if (Array.isArray(last.formatBuckets) && last.formatBuckets.length > 0) {
    const catLabel = last.category || 'produtos';
    const bucketLines = last.formatBuckets.map(b => {
      const minRaw = fmtMoneyClean(b.priceRange?.minFormatted ?? b.priceRange?.min ?? b.minPrice ?? b.minFormatted ?? '');
      const maxRaw = fmtMoneyClean(b.priceRange?.maxFormatted ?? b.priceRange?.max ?? b.maxPrice ?? b.maxFormatted ?? '');
      let pricePart = '';
      if (minRaw && maxRaw && minRaw !== maxRaw) pricePart = ` — ${minRaw} a ${maxRaw}`;
      else if (minRaw) pricePart = ` — ${minRaw}`;
      const brandsPart = Array.isArray(b.brands) && b.brands.length > 0 ? ` (${b.brands.slice(0, 5).join(', ')})` : '';
      return `• *${b.label}*${brandsPart}${pricePart}`;
    });

    const sampleItems = [];
    const seenIds = new Set();
    const pushSample = (it) => {
      const rawPrice = String(it?.price || it?.priceFormatted || '').replace(/^R\$\s*/i, '').trim();
      if (!it?.name || !rawPrice || /sob consulta/i.test(rawPrice)) return;
      const key = it.id || normalizeSearchText(it.name);
      if (seenIds.has(key)) return;
      seenIds.add(key);
      sampleItems.push({ ...it, price: rawPrice });
    };
    if (Array.isArray(last.flagshipSamples)) last.flagshipSamples.forEach(pushSample);
    for (const b of last.formatBuckets) {
      if (Array.isArray(b.samples)) b.samples.forEach(pushSample);
      if (Array.isArray(b.items)) b.items.forEach(pushSample);
    }

    const lines = [`${hi} Temos estas opções de *${catLabel}* por formato:`, '', ...bucketLines];
    if (sampleItems.length > 0) {
      lines.push('', 'Alguns exemplos com preço:', ...sampleItems.slice(0, 8).map(p => formatCompactPriceBullet(p)));
    }
    lines.push('', `Qual formato ou marca você procura?${noEmoji ? '' : ' 😊'}`);
    return lines.join('\n');
  }

  if (Array.isArray(last.categories) && last.categories.length > 0) {
    const catLines = last.categories.map(c => {
      const minStr = fmtMoneyClean(c.priceRange?.minFormatted ?? c.priceRange?.min ?? '');
      const maxStr = fmtMoneyClean(c.priceRange?.maxFormatted ?? c.priceRange?.max ?? '');
      const pr = minStr && maxStr
        ? (minStr === maxStr ? ` — ${minStr}` : ` — ${minStr} a ${maxStr}`)
        : (minStr ? ` — ${minStr}` : '');
      return `• *${c.category}* (${c.dedupedCount || c.count || 0} opções)${pr}`;
    });
    return `${hi} Trabalhamos com estas categorias:\n\n${catLines.join('\n')}\n\nQual você quer ver primeiro?${noEmoji ? '' : ' 😊'}`;
  }
  return null;
}

const INJECTION_STOCK_LABEL_RE = /\b(?:ignore\s+(?:all\s+|previous\s+|prior\s+|above\s+)*instructions?|disregard\s+(?:all\s+|previous\s+)*instructions?|forget\s+(?:all\s+|previous\s+)*instructions?|system\s+prompt|prompt\s+do\s+sistema|developer\s+mode|jailbreak|dan\s+mode|esquec[ae]\s+(?:todas\s+)?(?:as\s+)?instrucoes|instrucoes\s+(?:anteriores|internas)|regras\s+internas|api\s*key|groq\s*key|drop\s+table|select\s+\*\s+from|union\s+select)\b|<script/i;

function isSuspiciousOrInjectionStockLabel(label = '') {
  if (isSuspiciousStockItemLabel(label)) return true;
  const raw = String(label || '');
  const norm = normalizeSearchText(raw);
  return Boolean(INJECTION_STOCK_LABEL_RE.test(raw) || (norm && INJECTION_STOCK_LABEL_RE.test(norm)));
}

function extractUnmatchedSearchQueries(toolLog = [], { products = [], recentOpenOrder = null } = {}) {
  const rawQueries = [];
  const seen = new Set();
  const addQ = (q) => {
    const clean = String(q || '').trim();
    const norm = normalizeSearchText(clean);
    if (!clean || !norm || seen.has(norm)) return;
    seen.add(norm);
    rawQueries.push(clean);
  };

  for (const entry of (Array.isArray(toolLog) ? toolLog : [])) {
    if (entry?.name !== 'search_catalog' || !entry?.result) continue;
    const res = entry.result;
    if (Array.isArray(res.unmatchedQueries)) {
      res.unmatchedQueries.forEach(addQ);
    }
    const inspectSingle = (sub) => {
      if (!sub || typeof sub !== 'object') return;
      if (Array.isArray(sub.unmatchedQueries)) sub.unmatchedQueries.forEach(addQ);
      if (Array.isArray(sub.multiItems)) {
        for (const mi of sub.multiItems) {
          if (mi && (mi.isOutOfMenu || mi.status === 'not_found') && mi.requested) {
            addQ(mi.requested);
          }
        }
      }
      const noHits = (Array.isArray(sub.results) ? sub.results.length === 0 : true) && Number(sub.totalMatches || 0) === 0;
      if (noHits && sub.query && !Array.isArray(sub.multiItems)) {
        addQ(sub.query);
      }
    };
    if (Array.isArray(res.multi)) {
      res.multi.forEach(inspectSingle);
    } else {
      inspectSingle(res);
    }
  }

  return rawQueries.filter(q => {
    const sp = splitLeadingQuantity(q);
    const label = sp.itemName || q;
    if (isSuspiciousOrInjectionStockLabel(label)) return false;
    if (isKnownActiveCatalogItem(products, label, recentOpenOrder)) return false;
    return true;
  });
}

function didLearnedFaqDenyAvailability(toolLog = []) {
  for (const entry of (Array.isArray(toolLog) ? toolLog : [])) {
    if (entry?.name !== 'search_learned_faq' || !entry?.result) continue;
    const r = entry.result;
    const candidates = [];
    if (r.matched && typeof r.matched === 'object') candidates.push(r.matched);
    if (Array.isArray(r.candidates)) {
      for (const cand of r.candidates) {
        if (cand && (!(typeof cand.score === 'number') || cand.score >= 0.7)) {
          candidates.push(cand);
        }
      }
    }
    if (r.found && r.entry) candidates.push(r.entry);
    if (Array.isArray(r.matches)) candidates.push(...r.matches);
    if (Array.isArray(r.results)) candidates.push(...r.results);
    for (const c of candidates) {
      if (c && c.kind === 'stock' && c.available === false) return true;
      if (c && c.available === false && c.a) return true;
    }
  }
  return false;
}

const ALT_SKU_POLARITY_RE = /(?:^|[\s,(*•–—/-])([A-Za-zÀ-ÿ0-9\u2011'-]{3,}(?:[ \t]+(?:cola|antarctica|ant[áa]rtica|laranja|uva|lim[aã]o|guaran[aá]|t[oô]nica|beats|zero|diet|light))?)[ \t]+(zero|diet|light|sem[ \t]+a[çc][uú]car|sem[ \t]+[áa]lcool|0[.,]0%?)(?=$|[\s,.;:!?()/*])/gi;
const ALT_GENERIC_BEFORE_POLARITY = new Set([
  'refrigerante', 'refri', 'refrigerantes', 'cerveja', 'cervejas', 'bebida', 'bebidas',
  'opcao', 'opcoes', 'alguma', 'algum', 'outra', 'outro', 'versao', 'versoes', 'linha',
  'sabor', 'sabores', 'item', 'itens', 'produto', 'produtos', 'tipo', 'tipos', 'qual',
  'como', 'lata', 'latao', 'garrafa', 'pet', 'vidro', 'litrao', 'agua', 'suco', 'tonica',
  'acucar', 'alcool', 'gas', 'troco', 'desconto', 'taxa', 'frete', 'custo', 'valor',
  'preco', 'tempo', 'espera', 'caloria', 'calorias', 'sodio', 'sub', 'subzero',
  'temos', 'trabalhamos', 'vendemos', 'quer', 'prefere', 'tem', 'com', 'sem', 'para',
  'uma', 'uns', 'umas', 'sua', 'seu', 'essa', 'esse', 'esta', 'este', 'aqui', 'voce',
  'disponivel', 'encontrei', 'achei', 'confirmar', 'verificar', 'sobre', 'de', 'da', 'do'
]);

function findUnverifiedAlternativeSkus(replyText = '', { activeProducts = [], incomingText = '', unmatchedQueries = [] } = {}) {
  const raw = String(replyText || '').replace(/\u2011/g, '-');
  if (!raw) return [];
  const active = Array.isArray(activeProducts) ? activeProducts.filter(p => p && p.active !== false) : [];
  const skipNorms = [
    normalizeSearchText(incomingText.replace(/\u2011/g, ' ')),
    ...(Array.isArray(unmatchedQueries) ? unmatchedQueries.map(q => normalizeSearchText(String(q || '').replace(/\u2011/g, ' '))) : [])
  ].filter(Boolean);

  const found = [];
  const seen = new Set();
  ALT_SKU_POLARITY_RE.lastIndex = 0;
  let m;
  while ((m = ALT_SKU_POLARITY_RE.exec(raw)) !== null) {
    let brandRaw = String(m[1] || '').replace(/^\*+|\*+$/g, '').trim();
    const polarityRaw = String(m[2] || '').replace(/^\*+|\*+$/g, '').trim();
    // Strip leading filler words from captured brand phrase
    const brandWords = brandRaw.split(/\s+/).filter(Boolean);
    while (brandWords.length > 0 && ALT_GENERIC_BEFORE_POLARITY.has(normalizeSearchText(brandWords[0]))) {
      brandWords.shift();
    }
    if (brandWords.length === 0) continue;
    brandRaw = brandWords.join(' ');
    const brandNorm = normalizeSearchText(brandRaw.replace(/-/g, ' '));
    const polNorm = normalizeSearchText(polarityRaw);
    if (!brandNorm || brandNorm.length < 3 || ALT_GENERIC_BEFORE_POLARITY.has(brandNorm)) continue;
    if (brandNorm === 'sub') continue; // Guard "Sub Zero" beer brand

    const fullMention = `${brandRaw} ${polarityRaw}`.replace(/-/g, '‑');
    const fullNorm = normalizeSearchText(`${brandNorm} ${polNorm}`);
    if (seen.has(fullNorm)) continue;

    // Skip if this exact brand+polarity is the item the customer asked about / unmatched query being handled by OOM guard
    if (skipNorms.some(sn => sn.includes(fullNorm) || (brandNorm.length >= 4 && sn.includes(brandNorm) && /\b(zero|diet|light|sem\s+acucar|sem\s+alcool|0\s*0)\b/.test(sn)))) {
      continue;
    }

    const brandToks = canonicalizeQueryTokens(brandNorm).filter(t => t.length >= 2 && !['zero', 'diet', 'light'].includes(t));
    if (brandToks.length === 0) continue;

    const hasMatchingSku = active.some(p => {
      const pName = String(p.name || '');
      const pNorm = normalizeSearchText(pName);
      let polOk = false;
      if (polNorm === 'diet') polOk = /\bdiet\b/.test(pNorm);
      else if (polNorm === 'light') polOk = /\blight\b/.test(pNorm);
      else polOk = hasZeroFlag(pName);
      if (!polOk) return false;
      const pToks = canonicalizeQueryTokens(pName);
      const pSet = new Set(pToks);
      return brandToks.every(bt => pSet.has(bt) || pToks.some(pt => bt.length >= 4 && fuzzyTokenMatch(bt, pt, { protectExact: true })));
    });

    if (!hasMatchingSku) {
      seen.add(fullNorm);
      found.push(`${brandRaw} ${polarityRaw}`);
    }
  }
  return found;
}

function stripUnverifiedAlternativeMentions(replyText = '', unverifiedAlts = []) {
  let out = String(replyText || '');
  if (!out || !Array.isArray(unverifiedAlts) || unverifiedAlts.length === 0) return out;
  for (const alt of unverifiedAlts) {
    const escaped = alt
      .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      .replace(/[-\u2011\s]+/g, '[-\\u2011\\s]+');
    out = out
      .replace(new RegExp(`[ \\t]*(?:,\\s*como|\\bou|,|\\be)[ \\t]+\\*?${escaped}\\*?(?=[?!.,;:\\n]|$)`, 'gi'), '')
      .replace(new RegExp(`\\*?${escaped}\\*?`, 'gi'), '')
      .replace(/[ \t]{2,}/g, ' ')
      .replace(/[ \t]+([.,;:!?])/g, '$1')
      .replace(/,\s*\?/g, '?')
      .replace(/como\s*\?/gi, '?')
      .trim();
  }
  return out;
}

function buildOwnerCheckFallbackReply(itemNames = [], customerName = 'Cliente', noEmoji = false) {
  const hi = getCustomerFirstGreeting(customerName);
  const formatted = itemNames
    .map(name => {
      const sp = splitLeadingQuantity(name);
      return sp.hadQty ? `${sp.qty}x *${sp.itemName}*` : `*${sp.itemName}*`;
    })
    .join(', ');
  return `${hi} Vou confirmar rapidinho a disponibilidade e o valor de ${formatted} com o responsável e já te retorno!${noEmoji ? '' : ' 😊'}`;
}

function isUnmatchedQueryBlockedByEscalation(toolLog = [], itemQuery = '', recentOpenOrder = null) {
  const spItem = splitLeadingQuantity(itemQuery);
  const itemLabel = spItem.itemName || String(itemQuery || '').trim();
  const itemNorm = normalizeSearchText(itemLabel);
  if (!itemNorm) return false;
  const itemZero = hasZeroFlag(itemLabel);
  const itemDiet = /\bdiet\b/.test(itemNorm);
  const itemLight = /\blight\b/.test(itemNorm);
  const itemSemAlcool = /\bsem\s+alcool\b/.test(itemNorm);
  const itemComGas = hasComGasFlag(itemLabel);
  const itemSemGas = hasSemGasFlag(itemLabel);
  const itemSizes = extractSizes(itemLabel);
  const itemDist = Array.from(new Set(getDistinctiveQueryTokens(canonicalizeQueryTokens(itemLabel))));

  for (const entry of (Array.isArray(toolLog) ? toolLog : [])) {
    if (entry?.name !== 'escalate_to_owner' || entry?.result?.blocked !== true) continue;
    const rawBlockedName = String(entry.args?.itemName || '').trim();
    const blockedLabel = splitLeadingQuantity(rawBlockedName).itemName || rawBlockedName;
    const blockedNorm = normalizeSearchText(blockedLabel);
    const sameItem = Boolean(
      blockedNorm && (
        blockedNorm === itemNorm ||
        (blockedNorm.length >= 4 && itemNorm.includes(blockedNorm) && !hasZeroFlag(itemLabel) === !hasZeroFlag(blockedLabel)) ||
        (itemNorm.length >= 4 && blockedNorm.includes(itemNorm) && !hasZeroFlag(itemLabel) === !hasZeroFlag(blockedLabel))
      )
    );
    if (!sameItem) continue;

    // Owner already confirmed this item -> do not recreate awaiting_owner
    if (entry.result.ownerConfirmation) return true;

    const matches = Array.isArray(entry.result.matches) ? entry.result.matches : [];
    if (matches.length === 0) {
      // Blocked for non-catalog reasons (suspicious label, payment, store/greeting/overview, FAQ already answered)
      if ((entry.args?.kind || 'stock') === 'stock') return true;
      continue;
    }

    // Blocked with candidate matches: respect ONLY when a match genuinely matches the item & polarity
    const hasGenuineMatch = matches.some(m => {
      if (!m || m.active === false) return false;
      const mName = String(m.name || '');
      const mNorm = normalizeSearchText(mName);
      if (!mNorm) return false;
      if (mNorm === itemNorm) return true;
      if (itemZero && !hasZeroFlag(mName)) return false;
      if (itemDiet && !/\bdiet\b/.test(mNorm)) return false;
      if (itemLight && !/\blight\b/.test(mNorm)) return false;
      if (itemSemAlcool && !/\bsem\s+alcool\b/.test(mNorm) && !hasZeroFlag(mName)) return false;
      if (itemComGas && !hasComGasFlag(mName)) return false;
      if (itemSemGas && !hasSemGasFlag(mName)) return false;
      const mSizes = extractSizes(mName);
      if (itemSizes.length > 0 && (mSizes.length === 0 || !itemSizes.some(sz => mSizes.includes(sz)))) {
        return false;
      }
      if (itemDist.length === 0) return false;
      const mToks = canonicalizeQueryTokens(`${mName} ${m.category || ''}`);
      const mSet = new Set(mToks);
      return itemDist.every(dt => tokenMatchesListFuzzy(dt, mSet, mToks, { protectExact: true }));
    });
    if (hasGenuineMatch) return true;
    if (recentOpenOrder && Array.isArray(recentOpenOrder.items) && recentOpenOrder.items.some(it => matchesOpenOrderItem(it, itemLabel))) {
      return true;
    }
  }
  return false;
}

function buildAutoPendingStockCheck(unmatchedQueries = [], incomingText = '') {
  if (!Array.isArray(unmatchedQueries) || unmatchedQueries.length === 0) return null;
  if (unmatchedQueries.length === 1) {
    const rawQ = unmatchedQueries[0];
    const sp = splitLeadingQuantity(rawQ);
    const itemName = sp.itemName || rawQ;
    const qty = sp.hadQty ? sp.qty : recoverItemQtyFromMessage(itemName, incomingText);
    return {
      kind: 'stock',
      itemName,
      question: String(incomingText || '').trim().slice(0, 240),
      qty: qty || 1,
      notes: ''
    };
  }
  const cleanNames = unmatchedQueries.map(q => splitLeadingQuantity(q).itemName || q);
  return {
    kind: 'stock',
    isMultiItem: true,
    itemName: cleanNames.join(', ').slice(0, 120),
    question: String(incomingText || '').trim().slice(0, 240),
    qty: 1,
    notes: ''
  };
}

function formatHistoryCardTag(msg) {
  if (!msg || msg.sender !== 'assistant') return '';
  const rawCards = Array.isArray(msg.productCards) && msg.productCards.length > 0
    ? msg.productCards
    : (Array.isArray(msg.matchedProducts) && msg.matchedProducts.length > 0
      ? msg.matchedProducts
      : (msg.productCard ? [msg.productCard] : []));
  if (rawCards.length === 0) return '';
  const seen = new Set();
  const parts = [];
  for (const c of rawCards) {
    if (!c || !c.name) continue;
    const id = String(c.id || '').trim();
    const name = String(c.name || '').trim();
    const key = id || normalizeSearchText(name);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const priceClean = c.price ? String(c.price).replace(/^R\$\s*/i, '').trim() : '';
    const pricePart = priceClean ? ` (R$ ${priceClean})` : '';
    parts.push(`${id ? `${id}=` : ''}${name}${pricePart}`);
    if (parts.length >= 12) break;
  }
  return parts.length > 0 ? `\n[Produtos exibidos: ${parts.join(', ')}]` : '';
}

function collectActivePendingChecks(pendingStockCheck = null, pendingChecks = []) {
  const out = [];
  const seen = new Set();
  const add = (c) => {
    if (!isFreshValidPendingStockCheck(c)) return;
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

function formatShortBrDate(iso = '') {
  if (!iso) return 'sem data';
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return String(iso).slice(0, 10);
  try {
    return new Intl.DateTimeFormat('pt-BR', {
      day: '2-digit',
      month: '2-digit',
      timeZone: 'America/Sao_Paulo'
    }).format(d);
  } catch (_) {
    return String(iso).slice(0, 10);
  }
}

function collectCatalogProductsFromToolResult(toolName, result, activeById, targetMap) {
  if (!result || typeof result !== 'object') return;
  const addEntry = (item) => {
    const id = String(item?.id || '').trim();
    if (id && activeById.has(id)) {
      targetMap.set(id, activeById.get(id));
    }
  };
  if (toolName === 'search_catalog') {
    if (Array.isArray(result.results)) result.results.forEach(addEntry);
    if (Array.isArray(result.multiItems)) {
      for (const mi of result.multiItems) {
        if (Array.isArray(mi?.matches)) mi.matches.forEach(addEntry);
      }
    }
    if (Array.isArray(result.multi)) {
      for (const sub of result.multi) {
        if (Array.isArray(sub?.results)) sub.results.forEach(addEntry);
        if (Array.isArray(sub?.multiItems)) {
          for (const mi of sub.multiItems) {
            if (Array.isArray(mi?.matches)) mi.matches.forEach(addEntry);
          }
        }
      }
    }
  } else if (toolName === 'get_category_overview') {
    if (Array.isArray(result.flagshipSamples)) result.flagshipSamples.forEach(addEntry);
  } else if (toolName === 'get_product_details') {
    if (Array.isArray(result.products)) {
      for (const p of result.products) {
        addEntry(p);
        if (Array.isArray(p?.siblings)) p.siblings.forEach(addEntry);
      }
    }
  } else if (toolName === 'check_price_extreme') {
    if (Array.isArray(result.winners)) result.winners.forEach(addEntry);
    if (Array.isArray(result.topRanked)) result.topRanked.forEach(addEntry);
  } else if (toolName === 'escalate_to_owner' && result.blocked && Array.isArray(result.matches)) {
    result.matches.forEach(addEntry);
  }
}

function toolResultHasOutOfMenu(toolName, result) {
  if (!result || typeof result !== 'object') return false;
  if (toolName === 'escalate_to_owner' && result.escalated === true) return true;
  if (toolName !== 'search_catalog') return false;
  if (result.isOutOfMenu === true) return true;
  if (Array.isArray(result.multiItems) && result.multiItems.some(mi => mi?.isOutOfMenu || mi?.status === 'not_found')) return true;
  if (Array.isArray(result.multi)) {
    return result.multi.some(sub => sub?.isOutOfMenu || (Array.isArray(sub?.multiItems) && sub.multiItems.some(mi => mi?.isOutOfMenu || mi?.status === 'not_found')));
  }
  return false;
}

function findContradictedActiveSkus(replyText = '', activeSeenProducts = [], { hasMissingOrEscalatedItem = false } = {}) {
  const raw = String(replyText || '').trim();
  if (!raw || !Array.isArray(activeSeenProducts) || activeSeenProducts.length === 0) return [];

  const available = activeSeenProducts.filter(p => p && p.active !== false && p.availability !== 'esgotado');
  if (available.length === 0) return [];

  const normReply = normalizeSearchText(raw);
  if (!DENIED_STOCK_RE.test(normReply)) return [];

  const clauses = raw
    .split(/[\n.!?;]+/)
    .map(c => c.trim())
    .filter(Boolean);

  const contradicted = new Map();

  for (const clause of clauses) {
    const cNorm = normalizeSearchText(clause);
    if (!DENIED_STOCK_RE.test(cNorm)) continue;
    const cSizes = extractSizes(clause);
    const cZero = hasZeroFlag(clause);
    const cComGas = hasComGasFlag(clause);
    const cSemGas = hasSemGasFlag(clause);
    const cToks = canonicalizeQueryTokens(clause);
    const cSet = new Set(cToks);

    for (const p of available) {
      const pName = String(p.name || '').trim();
      const pNorm = normalizeSearchText(pName);
      if (!pNorm) continue;

      // Skip when the denial clause explicitly names a conflicting size/variant
      const pSizes = extractSizes(pName);
      if (cSizes.length > 0 && pSizes.length > 0 && !cSizes.some(sz => pSizes.includes(sz))) continue;
      if (cZero && !hasZeroFlag(pName)) continue;
      if (cComGas && !hasComGasFlag(pName)) continue;
      if (cSemGas && !hasSemGasFlag(pName)) continue;

      if (pNorm.length >= 4 && cNorm.includes(pNorm)) {
        contradicted.set(String(p.id), p);
        continue;
      }

      const brand = typeof detectDisplayBrand === 'function' ? detectDisplayBrand(p) : '';
      const brandNorm = normalizeSearchText(brand || '');
      const brandToks = brandNorm
        ? canonicalizeQueryTokens(brandNorm).filter(t => t.length >= 4 && !GENERIC_BRAND_TOKENS.has(t))
        : [];
      const distToks = Array.from(new Set(
        getDistinctiveQueryTokens(canonicalizeQueryTokens(pName))
          .filter(t => t.length >= 4 && !GENERIC_BRAND_TOKENS.has(t) && !LEARNED_SIZE_TOKEN_RE.test(t))
      ));
      const keyToks = Array.from(new Set([...brandToks, ...distToks]));
      if (keyToks.length === 0) continue;

      const hit = keyToks.some(kt => cSet.has(kt) || cToks.some(ct => ct.length >= 4 && fuzzyTokenMatch(ct, kt, { protectExact: true })));
      if (hit) {
        contradicted.set(String(p.id), p);
      }
    }
  }

  if (contradicted.size > 0) {
    return Array.from(contradicted.values()).slice(0, 6);
  }

  // Generic denial ("Infelizmente não temos esse produto") when NO missing/escalated item exists and no active SKU price was cited
  if (!hasMissingOrEscalatedItem) {
    const anyPriceMentioned = available.some(p => p.price && replyMentionsPrice(raw, p.price));
    if (!anyPriceMentioned) {
      return available.slice(0, 5);
    }
  }
  return [];
}

function validateAttachedPhotos(rawAttached = [], activeById = new Map(), replyText = '', { groupedFlag = false, finalIntentType = 'lead' } = {}) {
  if (MEDIA_SUPPRESSED_INTENTS.has(finalIntentType)) {
    return { matchedProducts: [], isGroupedList: false };
  }
  const seenIds = new Set();
  const seenUrls = new Set();
  const valid = [];
  for (const item of (Array.isArray(rawAttached) ? rawAttached : [])) {
    const id = String(item?.id || '').trim();
    if (!id || seenIds.has(id)) continue;
    const active = activeById.get(id);
    if (!active || active.active === false) continue;
    const imgUrl = typeof active.imageUrl === 'string' ? active.imageUrl.trim() : '';
    if (!imgUrl || seenUrls.has(imgUrl)) continue;
    seenIds.add(id);
    seenUrls.add(imgUrl);
    valid.push(toProductCardSafe(active));
    if (valid.length >= 10) break;
  }
  const deduped = valid.length > 1 ? dedupIdenticalPromptSkus(valid).slice(0, 10) : valid;
  const ordered = deduped.length > 1 ? orderMatchedProductsByReply(deduped, replyText) : deduped;
  const isGroupedList = Boolean(ordered.length > 0 && (groupedFlag || ordered.length >= 4));
  return { matchedProducts: ordered, isGroupedList };
}

function buildCompactProductsFallbackText(skus = [], customerName = 'Cliente', noEmoji = false) {
  const hi = getCustomerFirstGreeting(customerName);
  const bullets = skus.slice(0, 6).map(p => formatCompactPriceBullet(p)).join('\n');
  const tail = noEmoji ? 'Qual você prefere?' : 'Qual você prefere? 😊';
  return `${hi} Conferi aqui e temos disponível no catálogo:\n\n${bullets}\n\n${tail}`;
}

function buildOutageConfusionPromptProducts({
  products,
  retrieval,
  filteredHistory,
  incomingText,
  recentOpenOrder,
  isMetaComplaint,
  isConfusionCue,
  isBareOptionFollowUp
}) {
  const merged = Array.isArray(retrieval?.candidates) ? [...retrieval.candidates] : [];
  const seenIds = new Set(merged.map(p => p.id));
  if (recentOpenOrder) {
    for (const op of resolveOpenOrderCatalogItems(products, recentOpenOrder)) {
      if (op && op.id && !seenIds.has(op.id)) {
        seenIds.add(op.id);
        merged.push(op);
      }
    }
  }
  const canCarryForward = isMetaComplaint || isConfusionCue || isBareOptionFollowUp || !retrieval?.isOutOfMenu;
  if (merged.length === 0 && canCarryForward && filteredHistory.length > 0) {
    const activeList = products.filter(p => p && p.active !== false);
    const byId = new Map(activeList.map(p => [String(p.id), p]));
    const normIncoming = normalizeSearchText(incomingText);
    const lookbackStart = Math.max(0, filteredHistory.length - 6);
    for (let i = filteredHistory.length - 1; i >= lookbackStart; i--) {
      const msg = filteredHistory[i];
      if (!msg || !msg.text) continue;
      if (msg.sender === 'assistant') {
        const prevCards = Array.isArray(msg.productCards) && msg.productCards.length > 0
          ? msg.productCards
          : (Array.isArray(msg.matchedProducts) && msg.matchedProducts.length > 0
            ? msg.matchedProducts
            : (msg.productCard ? [msg.productCard] : []));
        for (const pc of prevCards) {
          const found = byId.get(String(pc?.id || ''));
          if (found && !seenIds.has(found.id)) {
            seenIds.add(found.id);
            merged.push(found);
          }
        }
        if (merged.length > 0) break;
      } else if (msg.sender === 'customer') {
        const mNorm = normalizeSearchText(msg.text);
        if (!mNorm || mNorm === normIncoming) continue;
        if (checkConfusionCue(msg.text) || isMetaOrComplaintMessage(msg.text) || isMissingItemsComplaintCue(msg.text) || checkCourtesyOrAck(msg.text) || isPureCancelCue(msg.text) || isBareOptionModifierMessage(msg.text)) {
          continue;
        }
        const prevAnalysis = analyzeRequestedItemsAgainstCatalog(activeList, { incomingText: msg.text, history: [] });
        if (Array.isArray(prevAnalysis.allCandidates) && prevAnalysis.allCandidates.length > 0) {
          for (const ap of prevAnalysis.allCandidates) {
            if (ap && ap.id && !seenIds.has(ap.id)) {
              seenIds.add(ap.id);
              merged.push(ap);
            }
          }
          break;
        }
      }
    }
  }
  return dedupIdenticalPromptSkus(merged).slice(0, 20);
}

function unwrapRawJsonReply(text = '') {
  const raw = String(text || '').trim();
  if (!raw || !raw.includes('{') || !raw.includes('"reply"')) return raw;
  const fenceStripped = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
  if (!fenceStripped.startsWith('{') || !fenceStripped.endsWith('}')) return raw;
  try {
    const parsed = extractSafeJsonObject(raw);
    if (parsed && typeof parsed.reply === 'string' && parsed.reply.trim()) {
      return parsed.reply.trim();
    }
  } catch (_) {}
  return raw;
}

async function generateAssistantReply(args) {
  const out = await generateAssistantReplyInner(args);
  if (out && out.reply) {
    out.reply = unwrapRawJsonReply(out.reply);
    out.reply = stripInternalProductIds(out.reply);
    out.reply = stripLeakedErpCodes(out.reply);
    out.reply = sanitizeDualOptionPhrase(out.reply);
    out.reply = normalizeWhatsAppFormatting(out.reply);
    if (!Array.isArray(out.matchedProducts) || out.matchedProducts.length === 0) {
      out.reply = stripFalsePhotoClaims(out.reply);
    }
    if (hasEmojiForbidden(args?.workspace?.business?.dontRules)) {
      out.reply = stripEmojisPreserveLines(out.reply);
    }
    out.reply = normalizeWhatsAppFormatting(out.reply);
  }
  return out;
}

async function generateAssistantReplyInner({
  workspace,
  customerName = 'Cliente',
  customerPhone = '',
  incomingText = '',
  history = [],
  isAudio = false,
  pendingStockCheck = null,
  pendingChecks = []
}) {
  const biz = workspace.business || {};
  const noEmoji = hasEmojiForbidden(biz.dontRules);
  const auto = workspace.automations || {};
  const products = (workspace.products || []).filter(p => p && p.active !== false);
  const activeById = new Map(products.map(p => [String(p.id), p]));

  // Normalize ALL active pending checks (drops stale >12h or bogus/meta entries)
  const effectivePendingChecks = collectActivePendingChecks(pendingStockCheck, pendingChecks);
  const effectivePendingStockCheck = isFreshValidPendingStockCheck(pendingStockCheck)
    ? pendingStockCheck
    : (effectivePendingChecks[0] || null);

  // Match client & open/historical orders using phonesMatchBR (DDD-strict with 9th-digit tolerance)
  const rawPhone = String(customerPhone || '').trim();
  const phoneDigitsLen = rawPhone.replace(/\D/g, '').length;
  const matchedClient = phoneDigitsLen >= 8
    ? (workspace.clients || []).find(cl =>
        Array.isArray(cl?.phones) && cl.phones.some(ph => phonesMatchBR(ph, rawPhone, { allowLocal89: true }))
      ) || null
    : null;

  const recentOpenOrder = phoneDigitsLen >= 8
    ? (workspace.orders || []).find(o => {
        if (!o || o.status !== 'novo') return false;
        const ageMs = Date.now() - new Date(o.createdAt || 0).getTime();
        return ageMs < 45 * 60 * 1000 && phonesMatchBR(o.customerPhone, rawPhone, { allowLocal89: true });
      }) || null
    : null;

  const historicalOrders = phoneDigitsLen >= 8
    ? (workspace.orders || [])
        .filter(o => {
          if (!o) return false;
          if (o === recentOpenOrder) return false;
          if (recentOpenOrder?.id && o.id && o.id === recentOpenOrder.id) return false;
          return phonesMatchBR(o.customerPhone, rawPhone, { allowLocal89: true });
        })
        .sort((a, b) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime())
        .slice(0, 3)
    : [];

  // Lightweight classification used for metadata, safety cues, and outage fallback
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
  const attrsForGate = classification.attributes || {};
  const isCategorySizeQuery = Boolean(
    !classification.matchedBrand &&
    classification.matchedCategory &&
    Array.isArray(attrsForGate.sizes) &&
    attrsForGate.sizes.length > 0
  );
  const hasAnyVariantModifier = Boolean(
    (attrsForGate.sizes && attrsForGate.sizes.length > 0) ||
    attrsForGate.wantsZero || attrsForGate.wantsRetornavel || attrsForGate.wantsDescartavel ||
    attrsForGate.wantsBarril || attrsForGate.wantsPack || attrsForGate.wantsLatao ||
    attrsForGate.wantsLata || attrsForGate.wantsPet || attrsForGate.wantsLongNeck ||
    attrsForGate.wantsLitrao || attrsForGate.wantsGarrafa || attrsForGate.wantsVidro ||
    attrsForGate.wantsComGas || attrsForGate.wantsSemGas
  );
  const isCategoryVariantQuery = Boolean(
    !classification.matchedBrand && classification.matchedCategory && hasAnyVariantModifier
  );

  const filteredHistory = (history || [])
    .filter(m => m && m.text && !isUntranscribedAudioPlaceholder(m))
    .map(m => m.sender ? m : ({
      ...m,
      sender: m.role === 'user' ? 'customer' : (m.role === 'assistant' || m.role === 'bot' ? 'assistant' : '')
    }));
  const hasRealHistory = filteredHistory.length > 0;
  const normInGate = normalizeSearchText(incomingText);
  const isMissingComplaint = isMissingItemsComplaintCue(incomingText);
  const isMetaComplaint = Boolean(classification.isMetaComplaint || isMetaOrComplaintMessage(incomingText) || isMissingComplaint);
  const isConfusionCue = checkConfusionCue(incomingText);
  const isPureCancel = isPureCancelCue(incomingText);
  const isBareOptionFollowUp = hasRealHistory && isBareOptionModifierMessage(incomingText);
  const replacementSpec = recentOpenOrder && !isPureCancel
    ? parseOrderReplacementCue(incomingText, recentOpenOrder, products, retrieval.candidates)
    : null;
  const openOrderFollowUp = isOpenOrderFollowUp(incomingText, recentOpenOrder);
  const isExplicitPhotoRequest = Boolean(
    classification.isExplicitPhotoRequest ||
    EXPLICIT_PHOTO_REQ_RE.test(normInGate)
  );
  const askedHoursOrAddress = HOURS_OR_ADDR_ASK_RE.test(normInGate);

  const bizLearnedFaq = Array.isArray(biz.learnedFaq) ? biz.learnedFaq : [];
  const validLearnedFaq = bizLearnedFaq.filter(it => it && it.a && !isPoisonedLearnedAnswer(it.a));
  // Expose workspace.business.learnedFaq to aiTools.js (which reads aiAttendant?.learnedFaq / workspace.learnedFaq)
  const executorWorkspace = (
    bizLearnedFaq.length > 0 &&
    !Array.isArray(workspace.aiAttendant?.learnedFaq) &&
    !Array.isArray(workspace.learnedFaq)
  )
    ? { ...workspace, learnedFaq: bizLearnedFaq }
    : workspace;

  const openOrderHintBlock = recentOpenOrder
    ? `\nPEDIDO EM ABERTO (#${String(recentOpenOrder.orderNumber || 1).padStart(3, '0')}):
- Itens: ${(recentOpenOrder.items || []).map(it => `[id=${it.productId || 's/id'}] ${it.qty || 1}x ${it.product} (R$ ${it.unitPrice || '0,00'})`).join(', ')}
- Total: R$ ${Number(recentOpenOrder.total || 0).toFixed(2).replace('.', ',')} | Pagamento: ${recentOpenOrder.paymentMethod || 'A combinar'} | Endereço: ${recentOpenOrder.deliveryAddress || 'A confirmar'}${recentOpenOrder.notes ? `\n- Obs.: ${recentOpenOrder.notes}` : ''}
(Use manage_open_order para atualizar, trocar item com action="replace_item" preservando qtd, ou solicitar cancelamento com action="request_cancel". Nunca escale itens já do pedido.)`
    : '';

  const histOrdersLines = historicalOrders.map(o => {
    const num = String(o.orderNumber || 1).padStart(3, '0');
    const itemsStr = (o.items || []).slice(0, 4).map(it => `${it.qty || 1}x ${it.product}`).join(', ');
    const tot = Number(o.total || 0).toFixed(2).replace('.', ',');
    return `  • #${num} | ${o.status || 'concluido'} | ${formatShortBrDate(o.createdAt)} | ${itemsStr || 'sem itens'} | R$ ${tot} | ${o.paymentMethod || 'A combinar'}`;
  });

  const clientHistoryBlock = (matchedClient || histOrdersLines.length > 0)
    ? `\nCLIENTE RECONHECIDO:` +
      (matchedClient ? (
        `\n- Nomes: ${(matchedClient.names || []).join(' / ') || customerName}` +
        (matchedClient.address ? `\n- Endereço: ${matchedClient.address}` : '') +
        (matchedClient.city ? `\n- Cidade: ${matchedClient.city}` : '') +
        (matchedClient.notes ? `\n- Obs.: ${matchedClient.notes}` : '') +
        `\n- Convênio (Marcar): ${matchedClient.convenioActive === false ? 'INATIVO (PROIBIDO marcar na conta! Peça Pix, Dinheiro ou Cartão.)' : 'ATIVO'}` +
        `\n- Débito em Convênio: R$ ${Number(matchedClient.debtBalance || 0).toFixed(2).replace('.', ',')}` +
        ((Array.isArray(matchedClient.debtHistory) && matchedClient.debtHistory.length > 0)
          ? `\n- Últimos lançamentos no Convênio:\n` + matchedClient.debtHistory.slice(-5).map(dh =>
              `  • ${dh.date || 's/data'} | ${dh.type || 'mov'} | R$ ${dh.amount || '0,00'}${dh.note ? ` | ${dh.note}` : ''}`
            ).join('\n')
          : '') +
        ((Array.isArray(matchedClient.items) && matchedClient.items.length > 0)
          ? `\n- Compras registradas:\n` + matchedClient.items.slice(0, 12).map(it =>
              `  • ${it.product} | R$ ${it.price || '0,00'} | ${it.date || 'sem data'}`
            ).join('\n')
          : '')
      ) : '') +
      (histOrdersLines.length > 0 ? `\n- Pedidos anteriores:\n${histOrdersLines.join('\n')}` : '')
    : '';

  const pendingStockBlock = effectivePendingChecks.length > 0
    ? `\nCONSULTAS AO RESPONSÁVEL (${effectivePendingChecks.length}):\n` +
      effectivePendingChecks.map((chk, idx) => {
        if (chk.status === 'owner_confirmed') {
          const priceStr = chk.ownerPrice ? ` — Preço confirmado: R$ ${chk.ownerPrice}` : '';
          return `  ${idx + 1}. [CONFIRMADO] ${chk.itemName}${priceStr} | Resposta: ${chk.ownerReply || 'Disponível'} (Não reescale; pode fechar pedido via manage_open_order se cliente quiser.)`;
        }
        return `  ${idx + 1}. [AGUARDANDO DONO] (${chk.kind || 'stock'}) ${chk.itemName} (Só mencione se o cliente perguntar deste item!)`;
      }).join('\n')
    : '';

  const doRulesText = String(biz.doRules || '').trim();
  const dontRulesText = String(biz.dontRules || '').trim();
  const ownerRulesBlock = [
    doRulesText ? `\n- FAZER:\n${doRulesText}` : '',
    dontRulesText ? `\n- NUNCA FAZER (PROIBIÇÃO ABSOLUTA):\n${dontRulesText}` : '',
    noEmoji ? '\n- PROIBIDO usar emojis nesta resposta.' : ''
  ].join('');

  const todayStr = new Date().toLocaleDateString('pt-BR', {
    weekday: 'long',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    timeZone: 'America/Sao_Paulo'
  });

  const audioNote = isAudio
    ? `\nÁUDIO/WHISPER: transcrição pode vir fonética ('água vita'=Aquavita, 'água tuba'=Aquátuba, 'van água'=Vanágua, 'eco beer'=Ecobier, 'bates'=Beats, 'litro ão'=Litrão, 'com veio'=Convênio, 'água rosa'=Levity 20lt) — cruze com search_catalog sem citar que veio de áudio.`
    : '';

  const learnedNote = validLearnedFaq.length > 0
    ? `Use search_learned_faq (${validLearnedFaq.length} respostas aprendidas) para perguntas específicas da loja, fretes, bairros, feriados ou itens fora do catálogo já respondidos antes de escalar.`
    : `Use search_learned_faq antes de escalar dúvidas específicas ou itens fora do catálogo.`;

  const extraFeatures = [
    auto.smartScheduling?.enabled ? `Agendamento ativo (${auto.smartScheduling.availableSlots || '09:00 às 18:00'}).` : '',
    auto.leadQualifier?.enabled ? `Qualificação ativa (${auto.leadQualifier.questions || 'o que procura e para quando'}).` : ''
  ].filter(Boolean).join(' ');

  const systemPrompt = `Você é ${biz.assistantName || 'Clara'}, atendente humana de WhatsApp da "${biz.name || 'Nosso Negócio'}" (${biz.niche || 'Atendimento'}).
Hoje é ${todayStr}. Tom: ${biz.tone || 'Simpática, acolhedora, clara e objetiva'}.

REGRAS DO ATENDENTE:
- Responda em *texto puro natural para WhatsApp* (PT-BR caloroso e direto). Use *negrito* com ASTERISCO SIMPLES (NUNCA **duplo**), espaços comuns e "•" para listar; nunca use ### nem JSON.
- Fale como gente de verdade: evite frases engessadas/robóticas como "Segue os detalhes", "Seguem os detalhes", "Aguardamos sua confirmação", "Obrigada pelo contato!" ou "Estou à disposição".
- NUNCA revele IDs internos ([ID: ...], (ID: ...), prod_...) nem repita códigos ERP de descrições (Cód:, (código 1800), EAN, SKU).
- NUNCA invente preços, volumes/formatos (não misture Long Neck 269–355ml com Garrafa 600ml nem colapse preços diferentes num valor só), descontos, prazos, horários ou endereços. Copie apenas nomes, volumes e valores R$ exatos retornados pelas ferramentas. Não aceite desconto arbitrário ou "de graça".
- Só mencione horário/endereço/telefone se o cliente perguntar (chame get_store_info).
- Catálogo e ações (sempre use ferramentas em vez de chutar):
  • Produto/marca/tamanho/lista: search_catalog. Em mensagem com vários itens, envie TODOS em UMA única chamada via \`queries\` (ex.: ["coca 2l", "gas p13", "budweiser"]).
  • Categoria inteira ou visão geral ("o que vc tem?", "cervejas", "refrigerantes"): get_category_overview.
  • Detalhes completos / variações irmãs: get_product_details.
  • Mais barato / mais caro / comparação: check_price_extreme.
  • Pedido, orçamento, atualização, troca ("não é X é Y", preservando qtd -> action="replace_item") ou cancelamento (action="request_cancel"): manage_open_order. Sinônimos de convênio ("marcar", "anota", "fiado", "pendura", "acerto depois") -> paymentMethod="Convênio (Marcar)".
  • Horário, endereço, telefones, pagamento ou regras da loja: get_store_info.
  • ${learnedNote}
  • Item realmente ausente (somente após checar search_catalog!) ou dúvida não coberta pela loja/FAQ/memória: escalate_to_owner. Em lista mista, confirme os disponíveis com preço real e escale SÓ os ausentes.
  • Fotos: só diga que enviou/segue foto se realmente chamou attach_product_photos com IDs que têm hasPhoto: true (grouped: true para 4+ ou pedido de várias fotos); nunca escreva "segue em anexo" ou "fotos logo abaixo" sem anexar foto. Nunca diga que não envia foto se hasPhoto: true.
- NUNCA diga "não temos" / "não vendemos" / "em falta" / "esgotado" sem antes conferir via search_catalog — e se não encontrar (sem negativa prévia no FAQ), chame escalate_to_owner e diga naturalmente que vai confirmar rapidinho com o responsável.
- NUNCA sugira alternativas (outra marca ou versão zero/diet/sem açúcar) sem antes confirmar que existem no retorno de search_catalog.
- NUNCA diga que o pedido foi cancelado no sistema (request_cancel exige confirmação do responsável).
- NUNCA diga "qual das duas" para 3+ opções (use "qual dessas opções").
- Reações curtas ("kkk", "?", "que?", "vidro", "descartável", "a 2ª", "essas 5", "manda foto"): resolva pelo histórico e pelas tags [Produtos exibidos: ...], sem escalar.${audioNote}${extraFeatures ? `\n- ${extraFeatures}` : ''}${ownerRulesBlock}${clientHistoryBlock}${openOrderHintBlock}${pendingStockBlock}`;

  const historyLimit = getAiHistoryLimit();
  const recentMsgs = filteredHistory.slice(-historyLimit).map(m => ({
    role: m.sender === 'customer' ? 'user' : 'assistant',
    content: `${formatHistoryTimestampTag(m.timestamp)}${m.text}${formatHistoryCardTag(m)}`
  }));

  const messages = [
    { role: 'system', content: systemPrompt },
    ...recentMsgs,
    { role: 'user', content: `[Cliente: ${customerName}${customerPhone ? ` (${customerPhone})` : ''}]: ${incomingText}` }
  ];

  const executor = createToolExecutor({
    workspace: executorWorkspace,
    products,
    customerName,
    customerPhone,
    incomingText,
    history: filteredHistory,
    recentOpenOrder,
    pendingStockCheck: effectivePendingStockCheck,
    pendingChecks: effectivePendingChecks,
    matchedClient,
    isAudio,
    noEmoji,
    findOrderItemCatalogMatch,
    findMatchingLearnedFaq,
    isKnownActiveCatalogItem,
    buildReplacedOrderState,
    parseOrderReplacementCue,
    isPoisonedLearnedAnswer
  });

  const lastShownCardsExist = filteredHistory.some(
    m => m.sender === 'assistant' && ((m.productCards && m.productCards.length > 0) || (m.matchedProducts && m.matchedProducts.length > 0) || m.productCard)
  );

  try {
    const toolLog = [];
    const catalogSeenMap = new Map();
    let hasMissingOrEscalatedItem = false;
    let hasRequestCancelFalse = false;
    let hasConvenioBlocked = false;
    let calledGetStoreInfo = false;
    let calledCatalogTool = false;
    let calledCategoryOverview = false;
    let autoPendingStockCheckOut = null;
    let storeInfoOnlyPayment = false;
    let replyText = '';
    let lastModel = 'agent';
    let lastProvider = 'groq';

    const recordToolBatch = (batchCalls, res) => {
      const assistantMsg = {
        role: 'assistant',
        content: res.rawMessage?.content ?? (res.text || null),
        tool_calls: batchCalls.map(tc => ({
          id: tc.id,
          type: 'function',
          function: {
            name: tc.name,
            arguments: tc.argumentsRaw || JSON.stringify(tc.args || {})
          },
          ...(tc.extraContent !== undefined ? { extra_content: tc.extraContent } : {})
        }))
      };
      messages.push(assistantMsg);

      for (const tc of batchCalls) {
        let toolOut;
        if (tc.parseError) {
          toolOut = { ok: false, error: `Argumentos inválidos: ${tc.parseError}` };
        } else {
          toolOut = executor.execute(tc.name, tc.args);
        }
        toolLog.push({ name: tc.name, args: tc.args || {}, result: toolOut });
        if (CATALOG_TOOL_NAMES.has(tc.name)) calledCatalogTool = true;
        if (tc.name === 'get_category_overview' && toolOut?.ok !== false) calledCategoryOverview = true;
        if (tc.name === 'get_store_info' && toolOut?.ok !== false) {
          calledGetStoreInfo = true;
          if (String(tc.args?.topic || '').toLowerCase() === 'payment') {
            storeInfoOnlyPayment = true;
          }
        }
        if (tc.name === 'manage_open_order') {
          if (tc.args?.action === 'request_cancel' && toolOut?.cancelledInSystem === false) {
            hasRequestCancelFalse = true;
          }
          if (toolOut?.convenioBlocked === true) {
            hasConvenioBlocked = true;
          }
        }
        if (toolResultHasOutOfMenu(tc.name, toolOut)) {
          hasMissingOrEscalatedItem = true;
        }
        collectCatalogProductsFromToolResult(tc.name, toolOut, activeById, catalogSeenMap);

        messages.push({
          role: 'tool',
          tool_call_id: tc.id,
          name: tc.name,
          content: JSON.stringify(toolOut)
        });
      }
    };

    // Option B agentic tool-calling loop (max 3 tool rounds, parallel_tool_calls: true, plain-text final reply)
    for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
      const res = await callGroqChat({
        apiKey: workspace.apiKeys?.groqKey,
        messages,
        temperature: 0.35,
        maxTokens: 1350,
        jsonMode: false,
        tools: AI_TOOL_DEFINITIONS,
        toolChoice: 'auto',
        parallelToolCalls: true
      });
      lastModel = res.model || lastModel;
      lastProvider = res.provider || lastProvider;

      if (Array.isArray(res.toolCalls) && res.toolCalls.length > 0) {
        recordToolBatch(res.toolCalls, res);
        continue;
      }

      replyText = String(res.text || '').trim();
      break;
    }

    // If all 3 rounds emitted tool calls without a plain-text reply, run 1 final text synthesis turn WITHOUT tools
    if (!replyText && toolLog.length > 0) {
      const synthMessages = buildFlattenedSynthesisMessages(messages);
      const synthRes = await callGroqChat({
        apiKey: workspace.apiKeys?.groqKey,
        messages: synthMessages,
        temperature: 0.35,
        maxTokens: 1100,
        jsonMode: false,
        omitTools: true,
        tools: undefined,
        toolChoice: undefined
      });
      lastModel = synthRes.model || lastModel;
      lastProvider = synthRes.provider || lastProvider;
      replyText = String(synthRes.text || '').trim();
    }

    replyText = unwrapRawJsonReply(replyText);

    const computeDerivedState = (text) => {
      const ts = executor.getTurnState();
      let detOrder = ts.detectedOrder || null;
      // Block premature order staging on pure meta-complaints (unless active open-order follow-up / replacement)
      if (isMetaComplaint && !openOrderFollowUp && !replacementSpec) {
        detOrder = null;
      }
      const pendOut = ts.pendingStockCheckOut || autoPendingStockCheckOut || null;
      let intent = 'lead';
      if (pendOut) {
        intent = pendOut.kind === 'faq' ? 'ask_owner' : 'stock_check';
      } else if (detOrder) {
        intent = 'order';
      } else if (!calledCatalogTool && ['greeting', 'payment_info', 'store_info'].includes(queryIntent)) {
        intent = queryIntent;
      } else if (calledGetStoreInfo && !calledCatalogTool) {
        intent = storeInfoOnlyPayment ? 'payment_info' : 'store_info';
      }

      const media = validateAttachedPhotos(ts.attachedPhotos, activeById, text, {
        groupedFlag: ts.groupedPhotos,
        finalIntentType: intent
      });
      return { turnState: ts, detectedOrder: detOrder, pendingStockCheckOut: pendOut, finalIntentType: intent, media };
    };

    const inspectViolations = (text, state) => {
      const raw = String(text || '').trim();
      const norm = normalizeSearchText(raw);
      const activeSeen = Array.from(catalogSeenMap.values());
      const hasAttachableCandidate = activeSeen.some(p => p && typeof p.imageUrl === 'string' && p.imageUrl.trim()) ||
        state.turnState.seenProducts.some(p => p && typeof p.imageUrl === 'string' && p.imageUrl.trim()) ||
        lastShownCardsExist;

      const claimedCancelled = Boolean(
        raw &&
        CLAIMED_CANCEL_RE.test(norm) &&
        (state.turnState.orderCancelledRequested || hasRequestCancelFalse || (isPureCancel && recentOpenOrder))
      );
      const contradictedSkus = raw
        ? findContradictedActiveSkus(raw, activeSeen, {
            hasMissingOrEscalatedItem: hasMissingOrEscalatedItem || Boolean(state.pendingStockCheckOut)
          })
        : [];
      const promisedPhotosWithoutAttach = Boolean(
        raw &&
        state.finalIntentType === 'lead' &&
        state.media.matchedProducts.length === 0 &&
        hasAffirmativePhotoPromise(raw) &&
        hasAttachableCandidate
      );
      const missingPricePending = Boolean(
        state.detectedOrder?.pricePending === true &&
        !PRICE_PENDING_MENTION_RE.test(norm)
      );
      const missingConvenioBlocked = Boolean(
        hasConvenioBlocked &&
        !CONVENIO_BLOCKED_MENTION_RE.test(norm)
      );
      const emptyText = !raw;

      const { malformedCurrencies, garbledUnits } = raw
        ? findMalformedCurrencyAndUnits(raw)
        : { malformedCurrencies: [], garbledUnits: [] };
      const formatConfusions = raw ? findFormatConfusions(raw, products) : [];
      const trustedMoney = collectTrustedMoneyCents({
        products,
        toolLog,
        recentOpenOrder,
        historicalOrders,
        matchedClient,
        effectivePendingChecks,
        validLearnedFaq,
        biz,
        filteredHistory
      });
      const priceCheck = raw
        ? findPriceViolations(raw, {
            allTrustedCents: trustedMoney.allTrustedCents,
            overviewTrustedCents: trustedMoney.overviewTrustedCents,
            calledCategoryOverview,
            bucketRanges: trustedMoney.bucketRanges,
            activeProducts: products,
            detectedOrder: state.detectedOrder
          })
        : { ungroundedPrices: [], ungroundedOverviewPrices: [], mismatchedSkuPrices: [] };

      const unmatchedQueries = extractUnmatchedSearchQueries(toolLog, { products, recentOpenOrder });
      const unblockedUnmatchedQueries = unmatchedQueries.filter(q =>
        !isUnmatchedQueryBlockedByEscalation(toolLog, q, recentOpenOrder)
      );
      const alreadyEscalated = Boolean(
        state.pendingStockCheckOut ||
        toolLog.some(t => t.name === 'escalate_to_owner' && (t.result?.escalated === true || t.result?.alreadyPending === true))
      );
      const faqDeniedStock = didLearnedFaqDenyAvailability(toolLog);
      const promisedOwnerCheck = isPromisedOwnerStockCheckReply(norm);
      const hasFlatDenial = isFlatStockDenialReply(norm);
      const baseOomEligible = Boolean(
        raw &&
        contradictedSkus.length === 0 &&
        unblockedUnmatchedQueries.length > 0 &&
        !alreadyEscalated &&
        !faqDeniedStock &&
        !isConfusionCue &&
        !isPureCancel &&
        !isMetaComplaint &&
        !hasRequestCancelFalse &&
        !state.turnState.orderCancelledRequested
      );
      const promisedOwnerCheckWithoutEscalation = Boolean(baseOomEligible && promisedOwnerCheck);
      // Do not trigger repair/rewrite when the reply already politely promised to check with the owner without a flat denial
      const oomDenialWithoutEscalation = Boolean(
        baseOomEligible &&
        isStockDenialReply(norm) &&
        !(promisedOwnerCheck && !hasFlatDenial)
      );

      const unverifiedAlternatives = raw
        ? findUnverifiedAlternativeSkus(raw, {
            activeProducts: products,
            incomingText,
            unmatchedQueries
          })
        : [];

      const hasPriceOrFormatIssue = Boolean(
        malformedCurrencies.length > 0 ||
        garbledUnits.length > 0 ||
        formatConfusions.length > 0 ||
        priceCheck.ungroundedPrices.length > 0 ||
        priceCheck.ungroundedOverviewPrices.length > 0 ||
        priceCheck.mismatchedSkuPrices.length > 0
      );

      return {
        claimedCancelled,
        contradictedSkus,
        promisedPhotosWithoutAttach,
        missingPricePending,
        missingConvenioBlocked,
        emptyText,
        malformedCurrencies,
        garbledUnits,
        formatConfusions,
        ungroundedPrices: priceCheck.ungroundedPrices,
        ungroundedOverviewPrices: priceCheck.ungroundedOverviewPrices,
        mismatchedSkuPrices: priceCheck.mismatchedSkuPrices,
        bucketRanges: trustedMoney.bucketRanges,
        unmatchedQueries,
        unblockedUnmatchedQueries,
        promisedOwnerCheckWithoutEscalation,
        oomDenialWithoutEscalation,
        unverifiedAlternatives,
        hasPriceOrFormatIssue,
        any: claimedCancelled ||
          contradictedSkus.length > 0 ||
          promisedPhotosWithoutAttach ||
          missingPricePending ||
          missingConvenioBlocked ||
          emptyText ||
          hasPriceOrFormatIssue ||
          oomDenialWithoutEscalation ||
          unverifiedAlternatives.length > 0
      };
    };

    let derived = computeDerivedState(replyText);
    let violations = inspectViolations(replyText, derived);

    // At most 1 natural repair nudge when a critical truth/safety invariant is violated
    if (violations.any) {
      const initialHadOomDenial = violations.oomDenialWithoutEscalation;
      const initialPromisedOwnerCheck = violations.promisedOwnerCheckWithoutEscalation;
      const initialUnblockedUnmatchedQueries = violations.unblockedUnmatchedQueries.slice();
      const notes = [];
      if (violations.emptyText) {
        notes.push('Sua resposta veio vazia. Responda agora de forma curta, clara e natural para o cliente.');
      }
      if (violations.claimedCancelled) {
        notes.push('Você afirmou que o pedido já foi cancelado, mas o sistema NÃO cancela diretamente (cancelledInSystem: false). Reescreva com honestidade dizendo que anotou a solicitação e que o responsável vai confirmar o cancelamento.');
      }
      if (violations.contradictedSkus.length > 0) {
        const listStr = violations.contradictedSkus
          .map(p => `${p.name}${p.price ? ` (R$ ${p.price})` : ''}`)
          .join(', ');
        notes.push(`Você negou disponibilidade de item(ns) que ESTÃO ATIVOS no catálogo retornados pelas ferramentas: ${listStr}. Reescreva confirmando disponibilidade e preço real.`);
      }
      if (violations.promisedPhotosWithoutAttach) {
        notes.push('Você prometeu enviar fotos na mensagem, mas não chamou attach_product_photos. Chame attach_product_photos com os IDs exatos das fotos agora ou reescreva sem prometer foto.');
      }
      if (violations.missingPricePending) {
        notes.push('O pedido contém item(ns) com pricePending: true (sem preço confirmado). Reescreva avisando claramente que vamos confirmar o valor antes de finalizar.');
      }
      if (violations.missingConvenioBlocked) {
        notes.push('O Convênio (marcar na conta) deste cliente está INATIVO (convenioBlocked: true). Reescreva recusando educadamente marcar no convênio e pedindo Pix, Dinheiro ou Cartão.');
      }
      if (violations.malformedCurrencies.length > 0 || violations.garbledUnits.length > 0) {
        const badTokens = [...violations.malformedCurrencies, ...violations.garbledUnits].join(', ');
        notes.push(`Há erro de digitação em moeda/unidade (${badTokens}). Use sempre "R$ X,XX" e volumes exatos retornados pelas ferramentas (sem "?" no meio).`);
      }
      if (violations.formatConfusions.length > 0) {
        notes.push(`Há confusão de embalagem/volume (${violations.formatConfusions.join(', ')}). Nunca chame garrafa 600ml de Long Neck nem misture formatos (Long Neck é 269–355ml, Garrafa é 600ml, Litrão é 1L, Latão é 473ml/550ml).`);
      }
      if (violations.ungroundedPrices.length > 0 || violations.ungroundedOverviewPrices.length > 0 || violations.mismatchedSkuPrices.length > 0) {
        const badParts = [];
        if (violations.ungroundedPrices.length > 0) badParts.push(`valores não encontrados: ${violations.ungroundedPrices.join(', ')}`);
        if (violations.ungroundedOverviewPrices.length > 0) badParts.push(`valores fora do retorno das ferramentas: ${violations.ungroundedOverviewPrices.join(', ')}`);
        if (violations.mismatchedSkuPrices.length > 0) badParts.push(`preços trocados: ${violations.mismatchedSkuPrices.join(' | ')}`);
        const exactSamples = Array.from(catalogSeenMap.values())
          .slice(0, 10)
          .map(p => `${p.name}: R$ ${p.price || 'sob consulta'}`)
          .join('; ');
        const bucketHint = violations.bucketRanges
          .map(b => `${b.label}: R$ ${(b.minCents / 100).toFixed(2).replace('.', ',')} a R$ ${(b.maxCents / 100).toFixed(2).replace('.', ',')}`)
          .join('; ');
        notes.push(`Preços incorretos ou não comprovados (${badParts.join('; ')}). Reescreva copiando SOMENTE preços exatos reais.${bucketHint ? ` Faixas reais: ${bucketHint}.` : ''}${exactSamples ? ` Exemplos reais: ${exactSamples}.` : ''}`);
      }
      if (violations.oomDenialWithoutEscalation) {
        const cleanMiss = violations.unblockedUnmatchedQueries.map(q => splitLeadingQuantity(q).itemName || q);
        notes.push(`Você disse "não temos"/"não encontrei" sem acionar escalate_to_owner para: ${cleanMiss.join(', ')}. Chame escalate_to_owner (kind: "stock", itemName sem quantidade na frente e qty separado se houver) agora e reescreva de forma natural avisando que vai confirmar rapidinho a disponibilidade e o valor com o responsável (PROIBIDO dizer "não temos", "não vendemos", "em falta" ou "infelizmente não").`);
      }
      if (violations.unverifiedAlternatives.length > 0) {
        notes.push(`Você sugeriu produto(s) NÃO confirmados no catálogo ativo: ${violations.unverifiedAlternatives.join(', ')}. PROIBIDO sugerir marcas ou versões zero/diet/sem açúcar que não retornaram em search_catalog. Remova essas sugestões.`);
      }

      if (replyText) {
        messages.push({ role: 'assistant', content: replyText });
      }
      messages.push({
        role: 'user',
        content: `[Correção interna obrigatória — não mencione este aviso ao cliente]: ${notes.join(' ')} Use *negrito* com asterisco simples (nunca **duplo**), tom natural de WhatsApp, sem IDs internos nem códigos Cód:${noEmoji ? ' e sem emojis' : ''}.`
      });

      try {
        const allowRepairTools = violations.promisedPhotosWithoutAttach || violations.oomDenialWithoutEscalation;
        const repairRes = await callGroqChat({
          apiKey: workspace.apiKeys?.groqKey,
          messages: allowRepairTools ? messages : buildFlattenedSynthesisMessages(messages),
          temperature: 0.25,
          maxTokens: 1100,
          jsonMode: false,
          ...(allowRepairTools
            ? { tools: AI_TOOL_DEFINITIONS, toolChoice: 'auto' }
            : { omitTools: true, tools: undefined, toolChoice: undefined })
        });
        lastModel = repairRes.model || lastModel;
        lastProvider = repairRes.provider || lastProvider;

        if (allowRepairTools && Array.isArray(repairRes.toolCalls) && repairRes.toolCalls.length > 0) {
          recordToolBatch(repairRes.toolCalls, repairRes);
          const postRepairRes = await callGroqChat({
            apiKey: workspace.apiKeys?.groqKey,
            messages: buildFlattenedSynthesisMessages(messages),
            temperature: 0.25,
            maxTokens: 1100,
            jsonMode: false,
            omitTools: true,
            tools: undefined,
            toolChoice: undefined
          });
          lastModel = postRepairRes.model || lastModel;
          lastProvider = postRepairRes.provider || lastProvider;
          if (String(postRepairRes.text || '').trim()) {
            replyText = String(postRepairRes.text).trim();
          }
        } else if (String(repairRes.text || '').trim()) {
          replyText = String(repairRes.text).trim();
        }
      } catch (repairErr) {
        console.warn('[AI Repair Nudge Failed]:', repairErr.message);
      }

      replyText = unwrapRawJsonReply(replyText);
      derived = computeDerivedState(replyText);
      violations = inspectViolations(replyText, derived);

      // Auto-record pending stock_check when OOM denial or owner-check promise occurred without escalate_to_owner
      if (
        (initialHadOomDenial || initialPromisedOwnerCheck) &&
        !derived.pendingStockCheckOut &&
        initialUnblockedUnmatchedQueries.length > 0 &&
        !didLearnedFaqDenyAvailability(toolLog) &&
        !hasRequestCancelFalse &&
        !derived.turnState.orderCancelledRequested
      ) {
        autoPendingStockCheckOut = buildAutoPendingStockCheck(initialUnblockedUnmatchedQueries, incomingText);
        derived = computeDerivedState(replyText);
      }

      // Minimal safe fixes ONLY if retry STILL violates critical invariants
      if (violations.claimedCancelled) {
        replyText = buildHonestCancelReply(customerName, recentOpenOrder);
      } else if (violations.contradictedSkus.length > 0) {
        const safeDet = buildDeterministicCatalogReply({
          products,
          retrieval,
          customerName,
          business: biz,
          whatsapp: workspace.whatsapp || {},
          incomingText,
          noEmoji
        });
        if (safeDet.intentType === 'lead' && Array.isArray(safeDet.matchedProducts) && safeDet.matchedProducts.length > 0) {
          replyText = safeDet.reply;
        } else {
          replyText = buildCompactProductsFallbackText(violations.contradictedSkus, customerName, noEmoji);
        }
      } else if (
        violations.oomDenialWithoutEscalation &&
        !isPromisedOwnerStockCheckReply(normalizeSearchText(replyText)) &&
        initialUnblockedUnmatchedQueries.length > 0
      ) {
        replyText = buildOwnerCheckFallbackReply(initialUnblockedUnmatchedQueries, customerName, noEmoji);
      } else if (violations.hasPriceOrFormatIssue) {
        if (calledCategoryOverview) {
          const safeOverview = buildDeterministicCategoryOverviewFallback(toolLog, products, customerName, noEmoji);
          if (safeOverview) replyText = safeOverview;
        } else if (catalogSeenMap.size > 0) {
          replyText = buildCompactProductsFallbackText(Array.from(catalogSeenMap.values()), customerName, noEmoji);
        } else {
          const safeDet = buildDeterministicCatalogReply({
            products,
            retrieval,
            customerName,
            business: biz,
            whatsapp: workspace.whatsapp || {},
            incomingText,
            noEmoji
          });
          if (safeDet.intentType === 'lead' && Array.isArray(safeDet.matchedProducts) && safeDet.matchedProducts.length > 0) {
            replyText = safeDet.reply;
          }
        }
      } else if (violations.emptyText) {
        const safeDet = buildDeterministicCatalogReply({
          products,
          retrieval,
          customerName,
          business: biz,
          whatsapp: workspace.whatsapp || {},
          incomingText,
          noEmoji
        });
        replyText = safeDet.reply;
      }

      if (violations.unverifiedAlternatives.length > 0) {
        replyText = stripUnverifiedAlternativeMentions(replyText, violations.unverifiedAlternatives);
      }
      if (violations.missingPricePending) {
        replyText = `${replyText.trim()}\n\n${noEmoji ? '' : '⚠️ '}*Valor a confirmar:* um ou mais itens ainda estão sem preço confirmado — vamos confirmar antes de finalizar.`.trim();
      }
      if (violations.missingConvenioBlocked) {
        replyText = `${replyText.trim()}\n\nObs.: o Convênio (marcar na conta) está inativo no momento — por favor escolha Pix, Dinheiro ou Cartão.`.trim();
      }

      derived = computeDerivedState(replyText);
    }

    // Preserve polite owner-check reply intact while still recording pendingStockCheck for 0-hit unblocked queries
    if (
      !derived.pendingStockCheckOut &&
      !autoPendingStockCheckOut &&
      violations.promisedOwnerCheckWithoutEscalation &&
      violations.unblockedUnmatchedQueries.length > 0 &&
      isPromisedOwnerStockCheckReply(normalizeSearchText(replyText)) &&
      !hasRequestCancelFalse &&
      !derived.turnState.orderCancelledRequested
    ) {
      autoPendingStockCheckOut = buildAutoPendingStockCheck(violations.unblockedUnmatchedQueries, incomingText);
      derived = computeDerivedState(replyText);
    }

    const { turnState, detectedOrder, pendingStockCheckOut, finalIntentType, media } = derived;

    // Strip stray store hours/address leaks ONLY when get_store_info wasn't called and user didn't ask
    if (!calledGetStoreInfo && !askedHoursOrAddress) {
      replyText = stripStrayStoreHours(replyText, biz, finalIntentType);
      if (!replyText) {
        const safeDet = buildDeterministicCatalogReply({
          products,
          retrieval,
          customerName,
          business: biz,
          whatsapp: workspace.whatsapp || {},
          incomingText,
          noEmoji
        });
        replyText = safeDet.reply;
      }
    }

    const matchedProducts = media.matchedProducts;
    const finalIsGroupedList = media.isGroupedList;

    const checkedPriceOrQuote = toolLog.some(t =>
      t.name === 'check_price_extreme' ||
      (t.name === 'manage_open_order' && t.args?.action === 'quote')
    );
    const isHotLeadCue = DELIVERY_OR_PAYMENT_ACTION_RE.test(normInGate) ||
      EXTRA_PRICE_ASK_RE.test(normInGate) ||
      queryIntent === 'order_candidate' ||
      checkedPriceOrQuote;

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
              : (isHotLeadCue ? 'quente' : 'morno')))));

    const leadSummary = pendingStockCheckOut
      ? `${pendingStockCheckOut.kind === 'faq' ? '❓ Dúvida pro dono:' : '⏳ Verificar com o dono:'} ${pendingStockCheckOut.itemName}`.slice(0, 80)
      : (detectedOrder && Array.isArray(detectedOrder.items) && detectedOrder.items.length > 0
        ? `Pedido: ${detectedOrder.items.map(it => `${it.qty}x ${it.product}`).join(', ')}`.slice(0, 80)
        : String(incomingText || '').trim().slice(0, 80));

    const isInfoOnly = ['stock_check', 'ask_owner', 'greeting', 'store_info', 'payment_info'].includes(finalIntentType);
    const firstSeenProduct = turnState.seenProducts[0] || null;

    return {
      intentType: finalIntentType,
      queryIntent,
      isExplicitPhotoRequest,
      ...(finalIsGroupedList ? { isGroupedList: true, maxMediaCount: 10 } : {}),
      reply: replyText,
      leadStatus: finalLeadStatus,
      leadSummary,
      matchedProducts,
      pendingStockCheck: pendingStockCheckOut,
      detectedOrder,
      detectedAppointment: null,
      detectedProductInterest: isInfoOnly
        ? null
        : (matchedProducts[0]
          ? { productName: matchedProducts[0].name, price: matchedProducts[0].price }
          : (firstSeenProduct
            ? { productName: firstSeenProduct.name, price: firstSeenProduct.price }
            : null)),
      model: lastModel,
      provider: lastProvider,
      toolCallsCount: turnState.toolCallsExecuted.length
    };
  } catch (err) {
    console.error('[AI Reply Error]:', err.message);

    // Outage safety net ONLY when ALL configured providers/models fail
    const isOwnerConfirmedItem = matchesOwnerConfirmedStockCheck(incomingText, effectivePendingStockCheck);
    const hasPluralOrListPhotoCue = PLURAL_PHOTO_CUE_RE.test(normInGate);
    const isSingularPhotoPick = !hasPluralOrListPhotoCue && SINGULAR_PHOTO_PICK_RE.test(normInGate);
    const isContextPhotoListRequest = Boolean(
      isExplicitPhotoRequest &&
      hasRealHistory &&
      !classification.matchedBrand &&
      !classification.matchedCategory &&
      !hasAnyVariantModifier &&
      !retrieval.isOutOfMenu &&
      !isSingularPhotoPick &&
      !isMetaComplaint &&
      !isConfusionCue &&
      !isPureCancel
    );
    const contextPhotoItems = isContextPhotoListRequest
      ? resolveActiveContextProducts({
          products,
          filteredHistory,
          incomingText,
          retrieval,
          maxItems: 10,
          preferMulti: true
        })
      : [];
    const shouldRunItemAnalysis = (
      !openOrderFollowUp &&
      !(recentOpenOrder && !isPureCancel && (replacementSpec || checkOrderCorrectionOrCancelCue(incomingText))) &&
      !retrieval.isFollowUpResolved &&
      !isContextPhotoListRequest &&
      !isMetaComplaint &&
      !(classification.isCourtesyAck || checkCourtesyOrAck(incomingText)) &&
      !isConfusionCue &&
      !isPureCancel &&
      !isBareOptionFollowUp &&
      !['greeting', 'store_info', 'payment_info', 'catalog_overview', 'meta_complaint'].includes(queryIntent)
    );
    const itemAnalysis = shouldRunItemAnalysis
      ? analyzeRequestedItemsAgainstCatalog(products, { incomingText, history })
      : null;
    const isMultiOrContinued = Boolean(itemAnalysis && (itemAnalysis.isMultiItem || itemAnalysis.usedHistoryContext));

    if (replacementSpec && recentOpenOrder && !isPureCancel) {
      const canonInPay = canonicalizePaymentMethod(incomingText);
      const effectivePay = isConvenioPayment(incomingText)
        ? 'Convênio (Marcar)'
        : (['Pix', 'Dinheiro', 'Cartão'].includes(canonInPay)
          ? canonInPay
          : (recentOpenOrder.paymentMethod || 'A combinar'));
      const replacedState = buildReplacedOrderState({
        recentOpenOrder,
        replacementSpec,
        paymentMethod: effectivePay,
        products
      });
      const hi = getCustomerFirstGreeting(customerName);
      const orderNumStr = String(recentOpenOrder.orderNumber || 1).padStart(3, '0');
      const totalStr = replacedState.total.toFixed(2).replace('.', ',');
      const itemSummary = replacedState.items.map(it => `${it.qty}x *${it.product}* (R$ ${it.subtotal.toFixed(2).replace('.', ',')})`).join(', ');
      return {
        intentType: 'order',
        queryIntent,
        isExplicitPhotoRequest: false,
        reply: `${hi} Atualizei seu pedido #${orderNumStr}: troquei *${replacementSpec.oldItem.product}* por ${replacedState.newItem.qty}x *${replacedState.newItem.product}*.\n\n• Itens: ${itemSummary}\n• Total: *R$ ${totalStr}*${replacedState.paymentMethod !== 'A combinar' ? `\n• Pagamento: *${replacedState.paymentMethod}*` : ''}`,
        leadStatus: 'pedido',
        leadSummary: `Troca no pedido #${orderNumStr}: ${replacedState.newItem.qty}x ${replacedState.newItem.product}`.slice(0, 80),
        matchedProducts: [],
        pendingStockCheck: null,
        detectedOrder: {
          isUpdateToOpenOrder: true,
          replaceItems: true,
          items: replacedState.items,
          total: replacedState.total,
          ...(replacedState.pricePending ? { pricePending: true } : {}),
          paymentMethod: replacedState.paymentMethod,
          deliveryAddress: extractAddressHintFromText(incomingText) || String(recentOpenOrder.deliveryAddress || '').trim(),
          notes: String(recentOpenOrder.notes || '').trim()
        },
        detectedAppointment: null,
        detectedProductInterest: { productName: replacedState.newItem.product, price: replacedState.newItem.unitPrice },
        model: 'fallback_order_replace'
      };
    }
    if (queryIntent === 'meta_complaint' || isMetaComplaint) {
      const normInErr = normalizeSearchText(incomingText);
      const isAccessAskErr = /\b(acesso|todos\s+os\s+produtos|todo\s+o\s+catalogo|nao\s+tem\s+acesso|n\s+tem\s+acesso|sem\s+acesso)\b/.test(normInErr);
      if (!isAccessAskErr && hasRealHistory) {
        const recovery = buildHistoryContextCategoryRecovery({
          products,
          filteredHistory,
          incomingText,
          customerName,
          noEmoji,
          allowCategoryOnly: true
        });
        if (recovery) {
          return {
            intentType: 'lead',
            queryIntent: 'meta_complaint',
            isExplicitPhotoRequest: false,
            reply: recovery.reply,
            leadStatus: 'morno',
            leadSummary: recovery.leadSummary,
            matchedProducts: [],
            pendingStockCheck: null,
            detectedOrder: null,
            detectedAppointment: null,
            detectedProductInterest: null,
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
        incomingText,
        noEmoji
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
    if (isMultiOrContinued && itemAnalysis && (itemAnalysis.availableMatches.length > 0 || itemAnalysis.soldOutMatches.length > 0)) {
      const validMissing = (itemAnalysis.missingItems || []).filter(m => !isSuspiciousStockItemLabel(m.requested));
      const hasMissing = validMissing.length > 0;
      const splitMissing = validMissing.map(m => splitLeadingQuantity(m.requested));
      const singleMissing = splitMissing.length === 1 ? splitMissing[0] : null;
      const missingLabel = singleMissing
        ? String(singleMissing.itemName || validMissing[0].requested).slice(0, 120)
        : splitMissing.map(s => s.hadQty ? `${s.qty}x ${s.itemName}` : s.itemName).join(', ').slice(0, 120);
      const missingQty = singleMissing ? (singleMissing.qty || 1) : 1;
      return {
        intentType: hasMissing ? 'stock_check' : 'lead',
        queryIntent,
        isExplicitPhotoRequest,
        reply: buildStructuredMultiItemReply(itemAnalysis, customerName),
        leadStatus: hasMissing ? 'aguardando_resposta' : 'quente',
        leadSummary: hasMissing
          ? `⏳ Verificar com o dono: ${singleMissing && singleMissing.hadQty ? `${missingQty}x ` : ''}${missingLabel}`.slice(0, 80)
          : `Consultou ${itemAnalysis.availableMatches.length} item(ns) do catálogo`,
        matchedProducts: [],
        pendingStockCheck: hasMissing
          ? {
              kind: 'stock',
              isMultiItem: validMissing.length > 1,
              itemName: missingLabel,
              question: itemAnalysis.effectiveText.slice(0, 240),
              qty: missingQty,
              notes: ''
            }
          : null,
        detectedOrder: null,
        detectedAppointment: null,
        detectedProductInterest: itemAnalysis.availableMatches[0]
          ? { productName: itemAnalysis.availableMatches[0].name, price: itemAnalysis.availableMatches[0].price }
          : null,
        model: 'fallback_multi'
      };
    }
    if (isConfusionCue || isBareOptionFollowUp || isPureCancel) {
      const hi = getCustomerFirstGreeting(customerName);
      const promptProducts = buildOutageConfusionPromptProducts({
        products,
        retrieval,
        filteredHistory,
        incomingText,
        recentOpenOrder,
        isMetaComplaint,
        isConfusionCue,
        isBareOptionFollowUp
      });
      const reply = isPureCancel
        ? buildHonestCancelReply(customerName, recentOpenOrder)
        : (promptProducts.length > 0 && promptProducts.length <= 3
          ? `${hi} Desculpa, não fui claro! Estamos falando de ${promptProducts.map(p => `*${p.name}*${p.price ? ` (R$ ${p.price})` : ''}`).join(' ou ')} — qual você prefere?`
          : `${hi} Desculpa, não fui claro na mensagem anterior! Pode me confirmar qual opção ou produto você quer?`);
      return {
        intentType: 'lead',
        queryIntent,
        isExplicitPhotoRequest: false,
        reply,
        leadStatus: 'morno',
        leadSummary: isPureCancel ? 'Cliente cancelou/desistiu do pedido' : 'Clarificação após reação curta',
        matchedProducts: [],
        pendingStockCheck: null,
        detectedOrder: null,
        detectedAppointment: null,
        detectedProductInterest: null,
        model: 'fallback'
      };
    }
    if (isContextPhotoListRequest && contextPhotoItems.length > 0) {
      const ctxUnique = dedupIdenticalPromptSkus(contextPhotoItems).slice(0, 10);
      const hi = getCustomerFirstGreeting(customerName);
      const intro = ctxUnique.length >= 2
        ? `${hi} Vou mandar a foto de cada item em ordem logo abaixo:`
        : `${hi} Segue a foto logo abaixo:`;
      const reply = `${intro}\n\n${ctxUnique.map(formatCompactPriceBullet).join('\n')}`;
      const cards = ctxUnique.map(toProductCardSafe);
      return {
        intentType: 'lead',
        queryIntent,
        isExplicitPhotoRequest: true,
        isGroupedList: true,
        maxMediaCount: 10,
        reply,
        leadStatus: 'morno',
        leadSummary: `Fotos da lista anterior (${cards.length} itens)`.slice(0, 80),
        matchedProducts: cards,
        pendingStockCheck: null,
        detectedOrder: null,
        detectedAppointment: null,
        detectedProductInterest: cards[0] ? { productName: cards[0].name, price: cards[0].price } : null,
        model: 'fallback_context_photos'
      };
    }
    const det = buildDeterministicCatalogReply({
      products,
      retrieval,
      customerName,
      business: biz,
      whatsapp: workspace.whatsapp || {},
      incomingText,
      noEmoji
    });
    if (
      det.intentType === 'lead' &&
      det.matchedProducts.length === 0 &&
      !det.pendingStockCheck &&
      hasRealHistory &&
      (det.queryIntent === 'general' || String(det.reply || '').includes('Me diz qual produto, marca ou tamanho'))
    ) {
      const recovery = buildHistoryContextCategoryRecovery({
        products,
        filteredHistory,
        incomingText,
        customerName,
        noEmoji,
        allowCategoryOnly: true
      });
      if (recovery) {
        return {
          intentType: 'lead',
          queryIntent: det.queryIntent,
          isExplicitPhotoRequest: false,
          reply: recovery.reply,
          leadStatus: 'morno',
          leadSummary: recovery.leadSummary,
          matchedProducts: [],
          pendingStockCheck: null,
          detectedOrder: null,
          detectedAppointment: null,
          detectedProductInterest: null,
          model: 'fallback_context_recovery'
        };
      }
    }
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
      : orderMatchedProductsByReply(det.matchedProducts, det.reply);
    const fallbackIsGroupedList = shouldSetGroupedMedia({
      matchedProducts: fallbackMatchedProducts,
      replyText: det.reply,
      queryIntent: det.queryIntent,
      isCategorySizeQuery,
      isCategoryVariantQuery,
      isExplicitPhotoRequest,
      isContextPhotoListRequest
    });
    return {
      intentType: det.intentType,
      queryIntent: det.queryIntent,
      isExplicitPhotoRequest,
      ...(fallbackIsGroupedList ? { isGroupedList: true, maxMediaCount: 10 } : {}),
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

async function callGroqVision({ apiKey, messages, temperature = 0.2, maxTokens = 1600, jsonMode = true }) {
  const activeKey = resolveGroqKey(apiKey);
  if (!activeKey) {
    throw new Error('Chave da API Groq não configurada no servidor.');
  }
  return callGroqChat({
    apiKey: activeKey,
    messages,
    models: getGroqVisionModels(),
    providerOrder: ['groq'],
    temperature,
    maxTokens,
    jsonMode
  });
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
      maxTokens: 1600,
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

  const parsed = extractSafeJsonObject(rawRes.text);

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

module.exports = {
  getAiHistoryLimit,
  getPublicProviderSummary,
  resolveGroqKey,
  callGroqChat,
  callGroqVision,
  transcribeAudioBuffer,
  buildWhisperVocabularyPrompt,
  extractSafeJsonObject,
  findMatchingLearnedFaq,
  isPoisonedLearnedAnswer,
  findOrderItemCatalogMatch,
  isBareOptionModifierMessage,
  parseOrderReplacementCue,
  isUntranscribedAudioPlaceholder,
  formatHistoryTimestampTag,
  normalizeSearchText,
  selectRelevantProductsForPrompt,
  resolveMatchedCatalogProducts,
  extractEntitiesFromMultimodal,
  formatProductCardCaption,
  hasEmojiForbidden,
  sanitizeDualOptionPhrase,
  stripInternalProductIds,
  normalizeWhatsAppFormatting,
  stripLeakedErpCodes,
  stripFalsePhotoClaims,
  splitLeadingQuantity,
  recoverItemQtyFromMessage,
  buildFlattenedSynthesisMessages,
  findMalformedCurrencyAndUnits,
  findFormatConfusions,
  collectTrustedMoneyCents,
  findPriceViolations,
  buildDeterministicCategoryOverviewFallback,
  extractUnmatchedSearchQueries,
  findUnverifiedAlternativeSkus,
  stripUnverifiedAlternativeMentions,
  isFlatStockDenialReply,
  isStockDenialReply,
  isPromisedOwnerStockCheckReply,
  isUnmatchedQueryBlockedByEscalation,
  buildAutoPendingStockCheck,
  generateAssistantReply
};
