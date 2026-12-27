const fs = require('fs');
const path = require('path');
const { isConvenioPayment, canonicalizePaymentMethod } = require('./convenioHelper');
const {
  splitGluedTokens,
  fuzzyTokenMatch,
  hasEmojiForbidden,
  GROUPED_PHOTO_PROMISE_RE,
  stripInternalProductIds,
  stripEmojisPreserveLines
} = require('./textMatcher');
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
  hasStrictCatalogCandidate,
  analyzeRequestedItemsAgainstCatalog,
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

function deduplicateIdenticalSkusFallback(products = []) {
  if (!Array.isArray(products) || products.length <= 1) return Array.isArray(products) ? products.slice() : [];
  const noiseTokens = new Set([
    'galao', 'garrafa', 'agua', 'mineral', 'de', 'da', 'do', 'das', 'dos',
    'un', 'und', 'unidade', 'unidades', 'lt', 'l', 'litro', 'litros', 'ml'
  ]);
  const pickPreferred = (a, b) => {
    const aImg = Boolean(a?.imageUrl);
    const bImg = Boolean(b?.imageUrl);
    if (aImg !== bImg) return aImg ? a : b;
    const aMeta = (a?.pixPrice ? 1 : 0) + (a?.description && !isInternalCodeOnlyDesc(a.description) ? 1 : 0);
    const bMeta = (b?.pixPrice ? 1 : 0) + (b?.description && !isInternalCodeOnlyDesc(b.description) ? 1 : 0);
    if (aMeta !== bMeta) return aMeta > bMeta ? a : b;
    const aLen = String(a?.name || '').trim().length;
    const bLen = String(b?.name || '').trim().length;
    if (aLen !== bLen) return aLen < bLen ? a : b;
    return a;
  };
  const byKey = new Map();
  const order = [];
  for (const p of products) {
    if (!p || !p.name) continue;
    const norm = normalizeSearchText(p.name)
      .replace(/\b(?:acqua|acua)\s*vita\b/g, 'aquavita')
      .replace(/\b(?:acqua|acua)\s*tuba\b/g, 'aquatuba');
    const sizes = Array.from(new Set(extractSizes(p.name))).sort();
    const sizeSet = new Set(sizes);
    const toks = canonicalizeQueryTokens(norm)
      .map(t => t === 'acquatuba' ? 'aquatuba' : (t === 'acquavita' ? 'aquavita' : t))
      .filter(t => t.length >= 2 && !noiseTokens.has(t) && !sizeSet.has(t) && !/^\d+(?:\.\d+)?(ml|l|lt|litro|litros|kg|g)$/.test(t));
    const coreKey = Array.from(new Set(toks)).sort().join('_');
    const priceVal = parseMoneyVal(p.price || '');
    const flags = [
      hasZeroFlag(p.name) ? 'z' : '',
      hasRetornavelFlag(p.name) ? 'r' : '',
      hasComGasFlag(p.name) ? 'cg' : '',
      hasSemGasFlag(p.name) ? 'sg' : '',
      /\bvidro\b/.test(norm) ? 'v' : '',
      /\bdescartav/.test(norm) ? 'd' : '',
      /\blatao\b/.test(norm) ? 'ltn' : (/\blata\b/.test(norm) ? 'lt' : ''),
      /\blong\s*neck\b/.test(norm) ? 'ln' : ''
    ].join('.');
    const avail = p.availability || 'disponivel';
    if (!coreKey || !Number.isFinite(priceVal)) {
      const uniqueKey = `id:${p.id || order.length}`;
      order.push(uniqueKey);
      byKey.set(uniqueKey, p);
      continue;
    }
    const key = `${coreKey}|${sizes.join(',')}|${flags}|${priceVal.toFixed(2)}|${avail}`;
    if (byKey.has(key)) {
      byKey.set(key, pickPreferred(byKey.get(key), p));
    } else {
      byKey.set(key, p);
      order.push(key);
    }
  }
  return order.map(k => byKey.get(k));
}

function dedupIdenticalPromptSkus(products = []) {
  if (typeof catalogSearch.deduplicateIdenticalSkus === 'function') {
    return catalogSearch.deduplicateIdenticalSkus(products);
  }
  return deduplicateIdenticalSkusFallback(products);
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

const GROQ_CHAT_URL = 'https://api.groq.com/openai/v1/chat/completions';
const GROQ_WHISPER_URL = 'https://api.groq.com/openai/v1/audio/transcriptions';
const GROQ_MODELS = ['openai/gpt-oss-120b', 'openai/gpt-oss-20b', 'qwen/qwen3.8-27b'];
const GROQ_VISION_MODELS = ['qwen/qwen3.8-27b'];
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

async function callGroqChat({ apiKey, messages, temperature = 0.55, maxTokens = 1350, jsonMode = false }) {
  const activeKey = resolveGroqKey(apiKey);
  if (!activeKey) {
    throw new Error('Chave da API Groq não configurada no servidor.');
  }

  let lastErr = null;
  for (const model of GROQ_MODELS) {
    // Keep max_tokens compact so prompt + reserved output fits Groq Free Tier's 8000 TPM limit
    const effectiveMaxTokens = model.includes('qwen') ? Math.min(maxTokens, 800) : Math.min(Math.max(maxTokens, 900), 1400);
    let useJsonFormat = Boolean(jsonMode);
    let retried429 = false;
    let retriedNoJsonFormat = false;

    while (true) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(new Error(`Groq timeout após ${GROQ_TIMEOUT_MS}ms`)), GROQ_TIMEOUT_MS);
      try {
        const payload = {
          model,
          messages,
          temperature,
          max_tokens: effectiveMaxTokens
        };
        if (model.includes('gpt-oss')) {
          payload.reasoning_effort = 'medium';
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
          body: JSON.stringify(payload),
          signal: controller.signal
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

        // On HTTP 429, only wait+retry once if Retry-After is short (<=3s); otherwise fail over immediately to next model
        if (res.status === 429 && !retried429) {
          const retryAfterSec = parseFloat(res.headers?.get?.('retry-after') || '0');
          if (Number.isFinite(retryAfterSec) && retryAfterSec <= 3) {
            retried429 = true;
            await new Promise(resolve => setTimeout(resolve, Math.max(800, Math.round(retryAfterSec * 1000) || 1200)));
            continue;
          }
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
      } finally {
        clearTimeout(timer);
      }
    }
  }
  throw lastErr || new Error('Não foi possível obter resposta da IA Groq.');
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
    const missingNames = missingItems.map(m => `*${m.requested}*`).join(', ');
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

async function generateAssistantReply(args) {
  const out = await generateAssistantReplyInner(args);
  if (out && out.reply) {
    out.reply = stripInternalProductIds(out.reply);
    out.reply = sanitizeDualOptionPhrase(out.reply);
    if (hasEmojiForbidden(args?.workspace?.business?.dontRules)) {
      out.reply = stripEmojisPreserveLines(out.reply);
    }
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
  pendingStockCheck = null
}) {
  const biz = workspace.business || {};
  const noEmoji = hasEmojiForbidden(biz.dontRules);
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
  const isCategorySizeQuery = Boolean(
    !classification.matchedBrand &&
    classification.matchedCategory &&
    Array.isArray(classification.attributes?.sizes) &&
    classification.attributes.sizes.length > 0
  );
  const filteredHistory = (history || [])
    .filter(m => m && m.text && !isUntranscribedAudioPlaceholder(m))
    .map(m => m.sender ? m : ({
      ...m,
      sender: m.role === 'user' ? 'customer' : (m.role === 'assistant' || m.role === 'bot' ? 'assistant' : '')
    }));
  const hasRealHistory = filteredHistory.length > 0;
  const isMissingComplaint = isMissingItemsComplaintCue(incomingText);
  const isMetaComplaint = Boolean(classification.isMetaComplaint || isMetaOrComplaintMessage(incomingText) || isMissingComplaint);
  const isCourtesyAck = Boolean(classification.isCourtesyAck || checkCourtesyOrAck(incomingText));
  const isConfusionCue = checkConfusionCue(incomingText);
  const isPureCancel = isPureCancelCue(incomingText);
  const replacementSpec = recentOpenOrder && !isPureCancel
    ? parseOrderReplacementCue(incomingText, recentOpenOrder, products, retrieval.candidates)
    : null;
  const isOrderCorrection = Boolean(recentOpenOrder && !isPureCancel && (replacementSpec || checkOrderCorrectionOrCancelCue(incomingText)));
  const isBareOptionFollowUp = hasRealHistory && isBareOptionModifierMessage(incomingText);
  const normInGate = normalizeSearchText(incomingText);
  const isOrderCandidate = queryIntent === 'order_candidate';
  const attrsForGate = classification.attributes || {};
  const hasAnyVariantModifier = Boolean(
    (attrsForGate.sizes && attrsForGate.sizes.length > 0) ||
    attrsForGate.wantsZero ||
    attrsForGate.wantsRetornavel ||
    attrsForGate.wantsDescartavel ||
    attrsForGate.wantsBarril ||
    attrsForGate.wantsPack ||
    attrsForGate.wantsLatao ||
    attrsForGate.wantsLata ||
    attrsForGate.wantsPet ||
    attrsForGate.wantsLongNeck ||
    attrsForGate.wantsLitrao ||
    attrsForGate.wantsGarrafa ||
    attrsForGate.wantsVidro ||
    attrsForGate.wantsComGas ||
    attrsForGate.wantsSemGas
  );
  const isCategoryVariantQuery = Boolean(
    !classification.matchedBrand &&
    classification.matchedCategory &&
    hasAnyVariantModifier
  );
  const isDeliveryOrPaymentAction = DELIVERY_OR_PAYMENT_ACTION_RE.test(normInGate);
  const isComparisonOrRankingQuery = COMPARISON_OR_RANKING_RE.test(normInGate);
  const wantsCheapestCue = WANTS_CHEAPEST_RE.test(normInGate);
  const wantsMostExpensiveCue = WANTS_MOST_EXPENSIVE_RE.test(normInGate);
  const isPriceExtremeQuestion = Boolean(
    (wantsCheapestCue !== wantsMostExpensiveCue) &&
    (
      /\b(?:qual|quais|q|ql|qul|me\s+diz|me\s+fala|diga|mostra|mostre|manda|mnda|passa|indica|recomenda|saber|ver)\b/.test(normInGate) ||
      String(incomingText || '').includes('?')
    )
  );
  const isExplicitPhotoRequest = Boolean(
    classification.isExplicitPhotoRequest ||
    EXPLICIT_PHOTO_REQ_RE.test(normInGate)
  );
  const hasPluralOrListPhotoCue = PLURAL_PHOTO_CUE_RE.test(normInGate);
  const isSingularPhotoPick = !hasPluralOrListPhotoCue &&
    SINGULAR_PHOTO_PICK_RE.test(normInGate);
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
  const isOwnerConfirmedItem = matchesOwnerConfirmedStockCheck(incomingText, effectivePendingStockCheck);
  const openOrderFollowUp = isOpenOrderFollowUp(incomingText, recentOpenOrder);

  // Per-item pre-analysis across current message (and trailing unanswered customer turn on short continuations like "Pra mim")
  const shouldRunItemAnalysis = (
    !openOrderFollowUp &&
    !isOrderCorrection &&
    !retrieval.isFollowUpResolved &&
    !isContextPhotoListRequest &&
    !isMetaComplaint &&
    !isCourtesyAck &&
    !isConfusionCue &&
    !isPureCancel &&
    !isBareOptionFollowUp &&
    !['greeting', 'store_info', 'payment_info', 'catalog_overview', 'meta_complaint'].includes(queryIntent)
  );
  const itemAnalysis = shouldRunItemAnalysis
    ? analyzeRequestedItemsAgainstCatalog(products, { incomingText, history })
    : null;
  const isMultiOrContinued = Boolean(itemAnalysis && (itemAnalysis.isMultiItem || itemAnalysis.usedHistoryContext));
  const strictCatalogMatch = (
    (!retrieval.isOutOfMenu && hasStrictCatalogCandidate(retrieval.candidates, classification, incomingText)) ||
    Boolean(itemAnalysis && itemAnalysis.availableMatches.length > 0 && itemAnalysis.missingItems.length === 0)
  );

  const learnedFaq = Array.isArray(biz.learnedFaq) ? biz.learnedFaq : [];
  const rawLearnedMatch = (!openOrderFollowUp && !isOrderCorrection && !isConfusionCue && !isPureCancel && !isBareOptionFollowUp && queryIntent !== 'order_candidate' && !isMetaComplaint && !isCourtesyAck && queryIntent !== 'catalog_overview' && !isMultiOrContinued)
    ? findMatchingLearnedFaq(learnedFaq, incomingText)
    : null;
  const learnedMatch = (rawLearnedMatch && rawLearnedMatch.entry?.kind === 'stock' && strictCatalogMatch)
    ? null
    : rawLearnedMatch;

  // 0-token fast-path: if the owner ALREADY answered this exact question/item before, answer immediately without bothering the owner or burning Groq tokens!
  if (
    learnedMatch &&
    !isOwnerConfirmedItem &&
    !['store_info', 'greeting'].includes(queryIntent) &&
    (learnedMatch.entry.kind !== 'stock' || learnedMatch.entry.available !== true || !LEARNED_ORDER_INTENT_RE.test(incomingText))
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
      incomingText,
      noEmoji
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

  // Deterministic 0-token fast-path for pure laughter ("kkk", "rsrs") or emoji-only messages ("👍", "🙏")
  if (
    isPureLaughterOrEmojiOnly(incomingText) &&
    !openOrderFollowUp &&
    !isOwnerConfirmedItem &&
    !isConfusionCue &&
    !isMetaComplaint
  ) {
    const hi = getCustomerFirstGreeting(customerName);
    const hasEmojiOnly = !/[a-z]/i.test(normalizeSearchText(incomingText));
    return {
      intentType: 'lead',
      queryIntent,
      isExplicitPhotoRequest: false,
      reply: hasEmojiOnly
        ? `${hi} Por nada! Se precisar de alguma coisa é só chamar.`
        : `${hi} Tô por aqui se precisar de alguma coisa!`,
      leadStatus: 'morno',
      leadSummary: hasEmojiOnly ? 'Reação curta por emoji' : 'Risada/reação curta',
      matchedProducts: [],
      pendingStockCheck: null,
      detectedOrder: null,
      detectedAppointment: null,
      detectedProductInterest: null,
      model: 'deterministic_courtesy'
    };
  }

  // Deterministic 0-token follow-up for pure price asks ("QUE PREÇO", "qual o valor") right after cards/lists (B2)
  if (
    retrieval.isFollowUpResolved &&
    !retrieval.isOutOfMenu &&
    !openOrderFollowUp &&
    !isMetaComplaint &&
    !isPureCancel &&
    !isOwnerConfirmedItem &&
    Array.isArray(retrieval.candidates) &&
    retrieval.candidates.length > 0 &&
    isPurePriceFollowUp(incomingText)
  ) {
    const detPrice = buildDeterministicCatalogReply({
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
      queryIntent: detPrice.queryIntent,
      isExplicitPhotoRequest: false,
      reply: detPrice.reply,
      leadStatus: detPrice.leadStatus || 'morno',
      leadSummary: detPrice.leadSummary || 'Consulta de preços dos itens exibidos',
      matchedProducts: [],
      pendingStockCheck: null,
      detectedOrder: null,
      detectedAppointment: null,
      detectedProductInterest: null,
      model: 'deterministic_followup_price'
    };
  }

  // Meta-complaints: keep deterministic_meta ONLY for explicit catalog-access asks (E2) or when there is no history (E7).
  // Keep deterministic_meta_recovery when a prior catalog query went unanswered / got a bogus stock_check (E3).
  // Otherwise, let the LLM read the real conversation history (with carried-forward products) and respond directly!
  if (queryIntent === 'meta_complaint' && !openOrderFollowUp) {
    const normIn = normalizeSearchText(incomingText);
    const isAccessAsk = /\b(acesso|todos\s+os\s+produtos|todo\s+o\s+catalogo|nao\s+tem\s+acesso|n\s+tem\s+acesso|sem\s+acesso|produtos)\b/.test(normIn);
    if (!isAccessAsk) {
      const unanswered = findLastUnansweredCatalogQuery(products, filteredHistory);
      if (unanswered) {
        const detAns = buildDeterministicCatalogReply({
          products,
          retrieval: unanswered.retrieval,
          customerName,
          business: biz,
          whatsapp: workspace.whatsapp || {},
          incomingText: unanswered.text,
          noEmoji
        });
        const hi = getCustomerFirstGreeting(customerName);
        const bodyWithoutGreeting = String(detAns.reply || '').replace(/^Oi(?:\s+[^!\n]+)?!\s*/i, '');
        const recoveryMatched = detAns.matchedProducts || [];
        const recoveryReply = `${hi} Desculpa pela confusão! ${bodyWithoutGreeting}`.trim();
        const recoveryGrouped = shouldSetGroupedMedia({
          matchedProducts: recoveryMatched,
          replyText: recoveryReply,
          queryIntent: detAns.queryIntent,
          isCategorySizeQuery: false,
          isCategoryVariantQuery: false,
          isExplicitPhotoRequest: Boolean(recoveryMatched.length)
        });
        return {
          intentType: detAns.intentType,
          queryIntent: detAns.queryIntent,
          isExplicitPhotoRequest: Boolean(recoveryMatched.length),
          ...(recoveryGrouped ? { isGroupedList: true, maxMediaCount: 10 } : {}),
          reply: recoveryReply,
          leadStatus: detAns.leadStatus,
          leadSummary: `Retomada: ${detAns.leadSummary}`.slice(0, 80),
          matchedProducts: recoveryMatched,
          pendingStockCheck: null,
          detectedOrder: null,
          detectedAppointment: null,
          detectedProductInterest: recoveryMatched[0]
            ? { productName: recoveryMatched[0].name, price: recoveryMatched[0].price }
            : null,
          model: 'deterministic_meta_recovery'
        };
      }
    }
    if (isAccessAsk || !hasRealHistory) {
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
  }

  // Deterministic 0-token shortcut for cheapest / most expensive questions ("qual a mais barata", "qual a mais cara")
  if (
    isPriceExtremeQuestion &&
    !isOrderCandidate &&
    !isDeliveryOrPaymentAction &&
    !openOrderFollowUp &&
    !isOwnerConfirmedItem &&
    !isMetaComplaint &&
    !isConfusionCue &&
    !isPureCancel &&
    !isMultiOrContinued &&
    !retrieval.isOutOfMenu
  ) {
    let extremePool = [];
    let extremeCategory = classification.matchedCategory || '';
    if (isCategorySizeQuery) {
      extremePool = getCategorySizePool(products, classification.matchedCategory, classification.attributes.sizes, classification, 20);
    } else if (classification.matchedBrand) {
      const bToks = canonicalizeQueryTokens(classification.matchedBrand).filter(t => t.length >= 2);
      extremePool = products.filter(p => {
        if (classification.matchedCategory && !productMatchesCategoryLocal(p, classification.matchedCategory)) return false;
        const pSet = new Set(canonicalizeQueryTokens(p.name || ''));
        if (!(bToks.length > 0 && bToks.every(bt => pSet.has(bt)))) return false;
        if (attrsForGate.sizes?.length > 0) {
          const pSizes = extractSizes(p.name || '');
          if (!attrsForGate.sizes.some(sz => pSizes.includes(sz))) return false;
        }
        if (attrsForGate.wantsZero && !hasZeroFlag(p.name || '')) return false;
        if (attrsForGate.excludesZero && hasZeroFlag(p.name || '')) return false;
        if (attrsForGate.wantsRetornavel && !hasRetornavelFlag(p.name || '')) return false;
        if (attrsForGate.wantsDescartavel && hasRetornavelFlag(p.name || '')) return false;
        if (attrsForGate.wantsComGas && !hasComGasFlag(p.name || '')) return false;
        if (attrsForGate.wantsSemGas && !hasSemGasFlag(p.name || '')) return false;
        return true;
      });
    } else if (classification.matchedCategory) {
      extremePool = getCategorySizePool(products, classification.matchedCategory, attrsForGate.sizes || [], classification, 100);
    } else if (hasRealHistory) {
      extremePool = resolveActiveContextProducts({
        products,
        filteredHistory,
        incomingText,
        retrieval,
        maxItems: 20,
        preferMulti: true
      });
      if (extremePool.length === 0 && retrieval.isFollowUpResolved && Array.isArray(retrieval.candidates)) {
        extremePool = retrieval.candidates;
      }
      if (!extremeCategory && extremePool[0]?.category) {
        if (productMatchesCategoryLocal(extremePool[0], 'Refrigerante')) extremeCategory = 'Refrigerante';
        else if (productMatchesCategoryLocal(extremePool[0], 'Gás')) extremeCategory = 'Gás';
      }
    }
    if (extremePool.length > 0) {
      const extremeReply = buildPriceExtremeReply({
        pool: extremePool,
        wantsCheapest: wantsCheapestCue,
        category: extremeCategory,
        incomingText,
        customerName,
        noEmoji
      });
      if (extremeReply) {
        return {
          intentType: 'lead',
          queryIntent: retrieval.isFollowUpResolved ? queryIntent : 'product_exact',
          isExplicitPhotoRequest: false,
          reply: extremeReply.reply,
          leadStatus: 'morno',
          leadSummary: extremeReply.leadSummary,
          matchedProducts: extremeReply.matchedProducts,
          pendingStockCheck: null,
          detectedOrder: null,
          detectedAppointment: null,
          detectedProductInterest: extremeReply.winner
            ? { productName: extremeReply.winner.name, price: extremeReply.winner.price }
            : null,
          model: 'deterministic_price_extreme'
        };
      }
    }
  }

  // Short-circuit deterministically on broad category/brand lists, pure category+size browse ("Aguas 20l"),
  // and broad ambiguous category order_candidates without brand/size/modifier ("Me envie 2 águas")
  const hasExtraQuestionOrAction = isDeliveryOrPaymentAction || isComparisonOrRankingQuery || EXTRA_PRICE_ASK_RE.test(normInGate);
  const isPureCategorySizeBrowse = (
    (isCategorySizeQuery || isCategoryVariantQuery) &&
    !isMultiOrContinued &&
    !retrieval.isOutOfMenu &&
    !openOrderFollowUp &&
    !isOrderCorrection &&
    !isOwnerConfirmedItem &&
    !isMetaComplaint &&
    !isConfusionCue &&
    !isPureCancel &&
    !hasExtraQuestionOrAction &&
    !isComparisonOrRankingQuery &&
    !isDeliveryOrPaymentAction &&
    queryIntent !== 'order_candidate' &&
    retrieval.candidates.length > 0
  );
  const broadOrderCatDedupedCount = (
    queryIntent === 'order_candidate' &&
    !classification.matchedBrand &&
    classification.matchedCategory &&
    !hasAnyVariantModifier &&
    !isMultiOrContinued &&
    !retrieval.isOutOfMenu &&
    !openOrderFollowUp &&
    !isOrderCorrection &&
    !isOwnerConfirmedItem &&
    !isMetaComplaint &&
    !isConfusionCue &&
    !isPureCancel &&
    !isComparisonOrRankingQuery &&
    !hasExtraQuestionOrAction
  )
    ? dedupIdenticalPromptSkus(products.filter(p => productMatchesCategoryLocal(p, classification.matchedCategory))).length
    : 0;
  const isBroadAmbiguousOrderCandidate = broadOrderCatDedupedCount >= 4;

  if (
    !replacementSpec &&
    (
      (['category_list', 'brand_list'].includes(queryIntent) &&
        !isMultiOrContinued &&
        !retrieval.isOutOfMenu &&
        retrieval.candidates.length > 0 &&
        !openOrderFollowUp &&
        !isOrderCorrection &&
        !isOwnerConfirmedItem) ||
      isPureCategorySizeBrowse ||
      isBroadAmbiguousOrderCandidate
    )
  ) {
    const det = buildDeterministicCatalogReply({
      products,
      retrieval,
      customerName,
      business: biz,
      whatsapp: workspace.whatsapp || {},
      incomingText,
      noEmoji
    });
    const detMatched = isBroadAmbiguousOrderCandidate
      ? []
      : orderMatchedProductsByReply(dedupIdenticalPromptSkus(det.matchedProducts || []), det.reply);
    const detGrouped = !isBroadAmbiguousOrderCandidate && shouldSetGroupedMedia({
      matchedProducts: detMatched,
      replyText: det.reply,
      queryIntent: det.queryIntent,
      isCategorySizeQuery,
      isCategoryVariantQuery,
      isExplicitPhotoRequest: detMatched.length > 0 && isExplicitPhotoRequest
    });
    return {
      intentType: det.intentType,
      queryIntent: det.queryIntent,
      isExplicitPhotoRequest: !isBroadAmbiguousOrderCandidate && detMatched.length > 0,
      ...(detGrouped ? { isGroupedList: true, maxMediaCount: 10 } : {}),
      reply: det.reply,
      leadStatus: det.leadStatus,
      leadSummary: det.leadSummary,
      matchedProducts: detMatched,
      pendingStockCheck: null,
      detectedOrder: null,
      detectedAppointment: null,
      detectedProductInterest: detMatched[0]
        ? { productName: detMatched[0].name, price: detMatched[0].price }
        : null,
      model: 'deterministic_grouped'
    };
  }

  // Short-circuit deterministically ONLY on single out-of-menu items (multi-item mixed queries MUST analyze and confirm available items first!)
  const hasAnyCatalogHitInMulti = Boolean(itemAnalysis && (itemAnalysis.availableMatches.length > 0 || itemAnalysis.soldOutMatches.length > 0));
  if (
    !replacementSpec &&
    retrieval.isOutOfMenu &&
    !hasAnyCatalogHitInMulti &&
    !(itemAnalysis && itemAnalysis.isMultiItem) &&
    !isOwnerConfirmedItem &&
    !learnedMatch &&
    !isMetaComplaint &&
    !isCourtesyAck &&
    !isConfusionCue &&
    !isBareOptionFollowUp &&
    !isPureCancel &&
    !['store_info', 'payment_info', 'greeting', 'catalog_overview', 'meta_complaint'].includes(queryIntent)
  ) {
    const det = buildDeterministicCatalogReply({
      products,
      retrieval,
      customerName,
      business: biz,
      whatsapp: workspace.whatsapp || {},
      incomingText,
      noEmoji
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
    ? `\nPEDIDO EM ABERTO (#${String(recentOpenOrder.orderNumber || 1).padStart(3, '0')}):
- Itens: ${(recentOpenOrder.items || []).map(it => `${it.qty}x ${it.product} (R$ ${it.unitPrice})`).join(', ')}
- Pagamento: ${recentOpenOrder.paymentMethod || 'A combinar'} | Endereço: ${recentOpenOrder.deliveryAddress || 'A confirmar'}
(Itens já validados — PROIBIDO "stock_check" para eles! Ao atualizar endereço/pagamento/convênio ou corrigir itens/qtd, use "intentType":"order", "isUpdateToOpenOrder":true, "matchedProductIds":[]. Em troca/substituição ("não é X é Y", "troca X por Y"), envie só a lista final com X removido e Y no lugar preservando a qtd de X e "replaceItems":true.)`
    : '';

  const clientHistoryBlock = matchedClient
    ? `\nFICHA DO CLIENTE CADASTRADO (CL) RECONHECIDO POR ESTE TELEFONE:
- Nomes cadastrados: ${(matchedClient.names || []).join(' / ')}${matchedClient.address ? `\n- Endereço cadastrado: ${matchedClient.address}` : ''}${matchedClient.notes ? `\n- Observações: ${matchedClient.notes}` : ''}
- Status do Convênio (Marcar): ${matchedClient.convenioActive === false ? 'INATIVO (PROIBIDO marcar na conta/convênio! Informe com educação que o convênio está inativo no momento e peça Pix, Dinheiro ou Cartão!)' : 'ATIVO'}
- Débito atual em Convênio (Marcar): R$ ${Number(matchedClient.debtBalance || 0).toFixed(2).replace('.', ',')}
- Histórico de Produtos Comprados:
${(matchedClient.items || []).length > 0
  ? matchedClient.items.slice(0, 12).map(it => `  • ${it.product} | R$ ${it.price || '0,00'} | Data: ${it.date || 'sem data'}`).join('\n')
  : '  (Nenhuma compra lançada ainda)'}
(Use este histórico, endereço, status e saldo de Convênio com naturalidade para reconhecer o cliente e confirmar entregas/débitos rapidamente!)`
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
  const isNonCatalogIntent = !openOrderFollowUp && !isOrderCorrection && ['greeting', 'store_info', 'payment_info'].includes(queryIntent);
  const openOrderCatalogItems = (openOrderFollowUp || isOrderCorrection) ? resolveOpenOrderCatalogItems(products, recentOpenOrder) : [];
  const promptProducts = isNonCatalogIntent
    ? []
    : (() => {
        const merged = [...retrieval.candidates];
        const seenIds = new Set(merged.map(p => p.id));
        if (replacementSpec?.newProduct?.id && !seenIds.has(replacementSpec.newProduct.id)) {
          seenIds.add(replacementSpec.newProduct.id);
          merged.push(replacementSpec.newProduct);
        }
        if (itemAnalysis && Array.isArray(itemAnalysis.allCandidates)) {
          for (const ap of itemAnalysis.allCandidates) {
            if (ap && ap.id && !seenIds.has(ap.id)) {
              seenIds.add(ap.id);
              merged.push(ap);
            }
          }
        }
        for (const op of openOrderCatalogItems) {
          if (op && op.id && !seenIds.has(op.id)) {
            seenIds.add(op.id);
            merged.push(op);
          }
        }
        // Ensure category+size queries (e.g. "Aguas 20l") include ALL unique matching category SKUs (e.g. Levity 20lt)
        if (isCategorySizeQuery) {
          const catSizeItems = getCategorySizePool(products, classification.matchedCategory, classification.attributes.sizes, classification, 15);
          for (const cp of catSizeItems) {
            if (cp && cp.id && !seenIds.has(cp.id)) {
              seenIds.add(cp.id);
              merged.push(cp);
            }
          }
        }
        // On missing-items complaints (e.g. "Mais pq vc n me mando td junto"), widen back to the recent category+size pool!
        if (isMissingComplaint && hasRealHistory) {
          const recentCtx = findRecentCategorySizeContext(products, filteredHistory, incomingText, { allowCategoryOnly: true });
          if (recentCtx && Array.isArray(recentCtx.items)) {
            for (const cp of recentCtx.items) {
              if (cp && cp.id && !seenIds.has(cp.id)) {
                seenIds.add(cp.id);
                merged.push(cp);
              }
            }
          }
        }
        // On explicit photo requests referencing the active list ("manda as fotos das 5"), include all active context products!
        if (isContextPhotoListRequest && contextPhotoItems.length > 0) {
          for (const cp of contextPhotoItems) {
            if (cp && cp.id && !seenIds.has(cp.id)) {
              seenIds.add(cp.id);
              merged.push(cp);
            }
          }
        }
        // Prevent catalog blindness on short reactions/follow-ups/meta-complaints ("QUE", "VIDRO", "DESCARTAVEL", "EU TE FIZ UMA PERGUNTA, OQUE")
        const canCarryForward = isMetaComplaint || isConfusionCue || isBareOptionFollowUp || !retrieval.isOutOfMenu;
        if (merged.length === 0 && canCarryForward && hasRealHistory) {
          const activeList = products.filter(p => p && p.active !== false);
          const byId = new Map(activeList.map(p => [String(p.id), p]));
          const normIncoming = normalizeSearchText(incomingText);
          const lookbackStart = Math.max(0, filteredHistory.length - 6);
          let foundFromCards = false;
          let foundFromCustomer = false;
          for (let i = filteredHistory.length - 1; i >= lookbackStart && !foundFromCards && !foundFromCustomer; i--) {
            const msg = filteredHistory[i];
            if (!msg || !msg.text) continue;
            if (msg.sender === 'assistant') {
              const prevCards = Array.isArray(msg.productCards) ? msg.productCards : (Array.isArray(msg.matchedProducts) ? msg.matchedProducts : []);
              let addedCards = 0;
              for (const pc of prevCards) {
                const found = byId.get(String(pc?.id || ''));
                if (found && !seenIds.has(found.id)) {
                  seenIds.add(found.id);
                  merged.push(found);
                  addedCards += 1;
                }
              }
              if (addedCards > 0) {
                foundFromCards = true;
              } else {
                const rNorm = normalizeSearchText(msg.text);
                for (const p of activeList) {
                  const pNorm = normalizeSearchText(p.name || '');
                  if (pNorm.length >= 6 && rNorm.includes(pNorm) && !seenIds.has(p.id)) {
                    seenIds.add(p.id);
                    merged.push(p);
                  }
                }
              }
            } else if (msg.sender === 'customer') {
              const mNorm = normalizeSearchText(msg.text);
              if (!mNorm || mNorm === normIncoming) continue;
              if (checkConfusionCue(msg.text) || isMetaOrComplaintMessage(msg.text) || isMissingItemsComplaintCue(msg.text) || checkCourtesyOrAck(msg.text) || isPureCancelCue(msg.text) || isBareOptionModifierMessage(msg.text)) {
                continue;
              }
              const prevAnalysis = analyzeRequestedItemsAgainstCatalog(activeList, { incomingText: msg.text, history: [] });
              const cands = prevAnalysis.allCandidates || [];
              if (cands.length > 0) {
                for (const ap of cands) {
                  if (ap && ap.id && !seenIds.has(ap.id)) {
                    seenIds.add(ap.id);
                    merged.push(ap);
                  }
                }
                foundFromCustomer = true;
              }
            }
          }
        }
        return dedupIdenticalPromptSkus(merged).slice(0, 20);
      })();

  const itemAnalysisBlock = (!isNonCatalogIntent && itemAnalysis?.summaryPromptBlock)
    ? `\nANÁLISE PRÉVIA DO CATÁLOGO${itemAnalysis.usedHistoryContext ? ' (c/ msg anterior)' : ''}:\n${buildDedupedItemAnalysisPromptBlock(itemAnalysis)}\n(Itens em "✅ JÁ CADASTRADOS" devem ser confirmados com preço real — PROIBIDO mandar para "vou verificar"!)`
    : '';

  const catalogBlock = isNonCatalogIntent
    ? '(Não liste produtos nesta resposta — responda apenas saudação, dados da loja ou pagamento.)'
    : (promptProducts.length > 0
        ? `CATÁLOGO FILTRADO (${promptProducts.length}/${products.length} ativos):\n` +
          promptProducts.map((p, idx) => {
            const availMap = {
              disponivel: 'DISPONÍVEL',
              ultimas_unidades: 'ÚLTIMAS UNIDADES',
              esgotado: 'ESGOTADO (sugira similar da mesma marca/categoria)'
            };
            const statusStr = availMap[p.availability] || 'DISPONÍVEL';
            const priceStr = p.price ? `R$ ${p.price}` : 'Sob consulta';
            const pixStr = p.pixPrice ? ` | Pix: R$ ${p.pixPrice}` : '';
            const linkStr = p.checkoutUrl ? ` | Link: ${p.checkoutUrl}` : '';
            const descStr = (p.description && !isInternalCodeOnlyDesc(p.description)) ? ` | Desc: ${p.description}` : '';
            const photoTag = p.imageUrl ? ' [TEM FOTO]' : '';
            return `${idx + 1}. [ID: ${p.id}]${photoTag} [${p.category || 'Produto'}] ${p.name} | ${priceStr}${pixStr} | ${statusStr}${descStr}${linkStr}`;
          }).join('\n')
        : (retrieval.categorySummary
            ? `(Nenhum item filtrado. Categorias: ${retrieval.categorySummary}. Pergunte qual produto/marca/tamanho o cliente procura — sem inventar itens nem citar horário/endereço.)`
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
    ? `\n- Telefones oficiais (NUNCA invente):\n${companyPhoneLines.join('\n')}`
    : '';

  const isBroadListQuery = ['category_list', 'brand_list'].includes(queryIntent);
  const conversationContextBlock = hasRealHistory
    ? buildConversationContextSummary({ filteredHistory, incomingText, products, classification })
    : '';

  const validLearnedFaq = learnedFaq.filter(it => it && it.a && !isPoisonedLearnedAnswer(it.a));
  const learnedKnowledgeBlock = validLearnedFaq.length > 0
    ? `\n- CONHECIMENTO APRENDIDO (USE direto, NÃO pergunte ao dono de novo):\n` +
      validLearnedFaq.slice(-45).map((it, idx) => {
        if (it.kind === 'stock') {
          const st = it.available ? `DISPONÍVEL${it.price ? ` — R$ ${it.price}` : ''}` : 'INDISPONÍVEL (última resposta do dono)';
          return `  ${idx + 1}. [Estoque] ${it.itemName || it.q}: ${st}${it.a ? ` | ${it.a}` : ''}`;
        }
        return `  ${idx + 1}. "${it.q}" -> "${it.a}"`;
      }).join('\n')
    : '';

  const doRulesText = String(biz.doRules || '').trim();
  const dontRulesText = String(biz.dontRules || '').trim();
  const ownerRulesBlock = [
    doRulesText ? `\n- O QUE FAZER (DONO):\n${doRulesText}` : '',
    dontRulesText ? `\n- O QUE NUNCA FAZER (PROIBIÇÃO ABSOLUTA DO DONO):\n${dontRulesText}` : ''
  ].join('');

  const audioHint = isAudio
    ? "Áudio/Whisper pode vir fonético ('água vita'=Aquavita, 'água tuba'=Aquátuba, 'van água'=Vanágua, 'eco beer'=Ecobier, 'bates'=Beats, 'litro ão'=Litrão, 'com veio'=Convênio, 'água rosa'=Levity 20lt) — cruze c/ o catálogo, sem citar transcrição."
    : 'Direto ao ponto.';

  const systemPrompt = `Você é ${biz.assistantName || 'Clara'}, atendente virtual inteligente de WhatsApp da "${biz.name || 'Nosso Negócio'}" (${biz.niche || 'Atendimento'}).
Hoje é ${todayStr}.

DADOS OFICIAIS (use APENAS isto; nunca invente preços, estoque, prazos ou regras):
- Só cite horário, endereço ou telefone se o cliente perguntar explicitamente.
- Horário: ${biz.hours || 'Segunda a Sexta, 09h às 18h'} | Endereço: ${biz.address || 'Conforme informado'}${companyPhonesBlock}
- CATÁLOGO:
${catalogBlock}${itemAnalysisBlock}
- Pagamento: *Pix*, *Dinheiro*, *Cartão* e *Convênio (marcar na conta)*.
- FAQ/Regras:
${biz.faq || 'Atendimento rápido e personalizado.'}${learnedKnowledgeBlock}${ownerRulesBlock}
- Tom: ${biz.tone || 'Simpática, humana, clara e objetiva'}${clientHistoryBlock}${openOrderHintBlock}${pendingStockBlock}${conversationContextBlock}

INTELIGÊNCIA CONVERSACIONAL:
- Confusão ("que?", "oq", "?", "hein", "como assim", "não entendi"): desculpa rápida + reformule a escolha em 1 frase curta (ex.: "Coca 1L Vidro R$ 6,50 ou Descartável R$ 8,75?"). Sem despejar categorias nem stock_check.
- Reclamação/meta c/ histórico ("fiz uma pergunta", "vc não respondeu", "para de repetir"): sem "Oi!" nem ficha ("Seguem os detalhes"). Desculpa curta, resuma todos os itens/pendências e repita a escolha preservando Qtd pedida (ex.: "para as 2 unidades?"), "matchedProductIds":[].
- Gírias/typos/abreviações (qto, qro/mnda/bota/poe, ft/fto, c/ s/, un/cx/fd/pct, piz/conveio/fido/anota, dx quieto/n qro, vogais/acentos faltando): interprete naturalmente (ex: 'mnda 2 aquavta 20 piks' -> order Aquavita 20L, qty:2, Pix). Troca/correção em pedido aberto ("não é X é Y", "na vdd bota só 2", "troca por") -> "intentType":"order", "isUpdateToOpenOrder":true (remova X em trocas, preserve qtd); cancelar ("esquece"/"dx quieto") -> nunca diga que já cancelou, diga que anotou p/ o responsável confirmar, sem stock_check.
- Respostas curtas a opções já mostradas ("vidro", "descartável", "lata", "zero", "c/ gás", "pode ser", "essa", "a primeira"): resolva pelo histórico, sem stock_check/ask_owner.
- Várias perguntas: responda cada uma curta e em ordem.
- SKUs iguais (marca+volume+preço): opção única; nunca "qual das duas?". Com 3+ opções, diga "qual dessas opções".

CATÁLOGO E FOTOS:
1. Lista ampla (categoria/marca): máx. 8–10 opções curtas ("• *Nome* — R$ XX,XX"), avise se houver mais e pergunte preferência.${isBroadListQuery && !isExplicitPhotoRequest ? ' Sem pedido de foto: deixe "matchedProductIds": [].' : ''}
2. 1–3 produtos específicos: "📦 *Nome*\n• Preço: R$ XX,XX\n• No Pix: (só se houver)\n• Descrição: (fiel, só se houver)\n• Status: Disponível/Últimas unidades/Esgotado\n• Link: (só se houver)".
3. "matchedProductIds": máx. 3 IDs exatos listados em "reply"; nunca Zero em busca normal, nunca marca/categoria não pedida. Se [TEM FOTO], nunca diga que não envia foto nem "(imagem será enviada automaticamente)".
4. Raciocine item por item em "analysis" ANTES de "reply" (inclua msg anterior se for continuação como "Pra mim"):
   - Misto (catálogo + fora): confirme TODOS disponíveis com preço real, avise esgotados e coloque SÓ "not_found" em "pendingStockCheck".
   - Item fora do catálogo/memória (e não confirmado pelo dono): NUNCA diga "não temos/não vendemos/não está no menu/esgotado/indisponível" nem substitua a marca; diga que vai verificar com o dono e use "stock_check", "aguardando_resposta", "detectedOrder":null, "matchedProductIds":[], "pendingStockCheck":{"kind":"stock",...}.
   - Dúvida sem resposta nos dados/FAQ/memória (frete, bairro, feriado, desconto atacado, prazo, troca, fiado especial): não chute; use "ask_owner", "aguardando_resposta", "detectedOrder":null, "matchedProductIds":[], "pendingStockCheck":{"kind":"faq","itemName":"resumo até 8 palavras"} e diga que vai confirmar rapidinho (sem inventar detalhes como "para o seu endereço" se não informado).

INTENTS ("intentType"):
- "greeting": oi inicial curto, sem produtos/horário/endereço, "matchedProductIds":[].
- "store_info": perguntou horário/endereço/telefone. "matchedProductIds":[].
- "payment_info": perguntou pagamento; cite *Pix*, *Dinheiro*, *Cartão* e *Convênio (marcar na conta)*. "matchedProductIds":[].
- "stock_check": item ausente do catálogo/memória (confirme os disponíveis se houver!). "detectedOrder":null, "matchedProductIds":[].
- "ask_owner": dúvida sem resposta confirmada. "detectedOrder":null, "matchedProductIds":[].
- "lead": consulta de produto/categoria/preço/foto ou resposta da memória. "detectedOrder":null.
- "order": pediu/confirmou item do catálogo (ou confirmado) ou informou dados de pedido aberto. "matchedProductIds":[]; preencha "detectedOrder" (productId exato, nome, qty, unitPrice real). Sinônimos de convênio ("marcar", "anota", "fiado", "pendura", "no meu nome", "acerto depois") -> "paymentMethod":"Convênio (Marcar)" (confirme registro no débito). Sem pagamento, pergunte *Pix*, *Dinheiro*, *Cartão* ou *Convênio (marcar na conta)*.

RECURSOS:
- Agendamento: ${auto.smartScheduling?.enabled ? `ATIVO (${auto.smartScheduling.availableSlots || '09:00 às 18:00'}); preencha "detectedAppointment" se dia/hora informados.` : 'DESATIVADO'}
- Qualificação: ${auto.leadQualifier?.enabled ? `ATIVO (${auto.leadQualifier.questions || 'o que procura e para quando'}).` : 'DESATIVADO'}

WHATSAPP:
- PT-BR natural, *negrito* simples e "•", sem ###. ${audioHint}
- Nunca aceite desconto arbitrário ou "de graça"; mantenha preços reais.
- "leadStatus": "pedido" (order), "aguardando_resposta" (stock_check/ask_owner), "quente" (pagamento/fechamento), "morno" (dúvidas), "novo" (oi).

RETORNE SOMENTE JSON VÁLIDO ("analysis" primeiro):
{
  "analysis": {
    "customerGoal": "resumo curto",
    "items": [{ "requested": "item", "status": "available"|"low_stock"|"sold_out"|"not_found", "productId": "id_ou_vazio", "price": "preco_ou_vazio" }]
  },
  "intentType": "lead"|"order"|"stock_check"|"ask_owner"|"store_info"|"greeting"|"payment_info",
  "reply": "msg para WhatsApp",
  "leadStatus": "novo"|"morno"|"quente"|"aguardando_resposta"|"pedido",
  "leadSummary": "resumo até 12 palavras",
  "matchedProductIds": ["id_exato"],
  "pendingStockCheck": null ou { "kind": "stock"|"faq", "itemName": "só ausente ou dúvida", "qty": 1, "notes": "" },
  "detectedOrder": null ou { "isUpdateToOpenOrder": false, "replaceItems": false, "items": [{ "productId": "id_ou_vazio", "product": "Nome", "qty": 1, "unitPrice": "0,00" }], "paymentMethod": "Pix"|"Dinheiro"|"Cartão"|"Convênio (Marcar)"|"A combinar", "deliveryAddress": "", "notes": "" },
  "detectedAppointment": null ou { "service": "", "date": "", "time": "" },
  "detectedProductInterest": null ou { "productName": "", "price": "" }
}`;

  const recentMsgs = filteredHistory.slice(-8).map(m => ({
    role: m.sender === 'customer' ? 'user' : 'assistant',
    content: `${formatHistoryTimestampTag(m.timestamp)}${m.text}`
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
      temperature: 0.3,
      maxTokens: 1350,
      jsonMode: true
    });

    const parsed = extractSafeJsonObject(res.text);
    let replyText = String(parsed.reply || biz.greeting || 'Olá! Como posso te ajudar hoje?').trim();

    // Normalize detectedOrder cleanly against real catalog prices (productId -> exact -> bidirectional -> token+size) & owner_confirmed price
    let detectedOrder = null;
    const rawOrder = parsed.detectedOrder;
    const isOrderIntent = parsed.intentType === 'order' || Boolean(rawOrder && ((Array.isArray(rawOrder.items) && rawOrder.items.length > 0) || rawOrder.isUpdateToOpenOrder));
    if (isOrderIntent && rawOrder && typeof rawOrder === 'object') {
      const rawPay = String(rawOrder.paymentMethod || '').trim();
      const combinedPayHint = isConvenioPayment(incomingText) && (!rawPay || canonicalizePaymentMethod(rawPay) === 'A combinar')
        ? 'Convênio (Marcar)'
        : canonicalizePaymentMethod(rawPay);
      const isPix = String(combinedPayHint || '').toLowerCase().includes('pix');

      const normalizedItems = (Array.isArray(rawOrder.items) ? rawOrder.items : [])
        .map(it => {
          const rawProductId = String(it?.productId || '').trim();
          const rawName = String(it?.product || it?.name || '').trim();
          const qty = Math.max(1, Math.min(999, parseInt(it?.qty || it?.quantity || 1, 10) || 1));
          const isThisItemOwnerConfirmed = effectivePendingStockCheck?.status === 'owner_confirmed' &&
            matchesOwnerConfirmedStockCheck(rawName, effectivePendingStockCheck);

          let catMatch = null;
          if (!isThisItemOwnerConfirmed) {
            catMatch = findOrderItemCatalogMatch(products, retrieval.candidates, {
              productId: rawProductId,
              rawName
            });
          }

          const resolvedName = isThisItemOwnerConfirmed
            ? (effectivePendingStockCheck.itemName || rawName)
            : (catMatch ? catMatch.name : rawName);
          const ownerPriceStr = isThisItemOwnerConfirmed
            ? String(effectivePendingStockCheck.ownerPrice || '').replace(/^R\$\s*/i, '').trim()
            : '';
          const resolvedUnitStr = isThisItemOwnerConfirmed
            ? (ownerPriceStr || String(it?.unitPrice || it?.price || '').replace(/^R\$\s*/i, '').trim())
            : ((isPix && catMatch?.pixPrice && parseMoneyVal(catMatch.pixPrice) > 0)
              ? catMatch.pixPrice
              : (catMatch?.price || String(it?.unitPrice || it?.price || '').replace(/^R\$\s*/i, '').trim()));
          const unitVal = parseMoneyVal(resolvedUnitStr);
          const pricePending = !(unitVal > 0);
          return {
            productId: catMatch?.id || '',
            product: resolvedName,
            qty,
            unitPrice: unitVal > 0 ? unitVal.toFixed(2).replace('.', ',') : '0,00',
            subtotal: Number((unitVal * qty).toFixed(2)),
            ...(pricePending ? { pricePending: true } : {})
          };
        })
        .filter(it => it.product);

      if (normalizedItems.length > 0 || rawOrder.isUpdateToOpenOrder) {
        const calcTotal = Number(normalizedItems.reduce((s, it) => s + Number(it.subtotal || 0), 0).toFixed(2));
        const hasPricePending = normalizedItems.some(it => it.pricePending === true);
        detectedOrder = {
          isUpdateToOpenOrder: Boolean(rawOrder.isUpdateToOpenOrder),
          ...(rawOrder.replaceItems ? { replaceItems: true } : {}),
          items: normalizedItems,
          total: calcTotal,
          ...(hasPricePending ? { pricePending: true } : {}),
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
    const deniedStockPhrase = /\b(nao temos|n temos|num temos|nao tem|n tem|num tem|nao vendemos|nao trabalhamos|nao consta no|nao esta no menu|nao esta no catalogo|nao encontrei no catalogo|nao temos disponivel|sem estoque|esgotou|acabou|indisponivel|em falta|infelizmente nao)\b/.test(normReplyCheck);
    const aiMatchedRaw = Array.isArray(parsed.matchedProductIds) ? parsed.matchedProductIds : [];

    // Real Order #001 guard: on open-order replacement ("Não é Levitt é acquatuba", "troca X por Y", "na vdd é Y"),
    // NEVER keep both X and Y, preserve X's qty when customer didn't specify a new qty, and recalculate total cleanly!
    if (replacementSpec && recentOpenOrder && !isPureCancel) {
      const canonInPay = canonicalizePaymentMethod(incomingText);
      const rawPayStr = String(rawOrder?.paymentMethod || '').trim();
      const canonRawPay = canonicalizePaymentMethod(rawPayStr);
      const effectivePay = isConvenioPayment(incomingText)
        ? 'Convênio (Marcar)'
        : (['Pix', 'Dinheiro', 'Cartão'].includes(canonInPay)
          ? canonInPay
          : (['Pix', 'Dinheiro', 'Cartão', 'Convênio (Marcar)'].includes(canonRawPay)
            ? canonRawPay
            : (recentOpenOrder.paymentMethod || 'A combinar')));

      // If LLM extracted an explicit qty > 1 when the user message had a qty, honor it; otherwise preserve oldItem.qty
      const replacedState = buildReplacedOrderState({
        recentOpenOrder,
        replacementSpec,
        paymentMethod: effectivePay,
        products
      });

      const newAddress = String(rawOrder?.deliveryAddress || '').trim() ||
        extractAddressHintFromText(incomingText) ||
        String(recentOpenOrder.deliveryAddress || '').trim();
      const newNotes = String(rawOrder?.notes || '').trim() || extractNotesHintFromText(incomingText);
      const existingNotes = String(recentOpenOrder.notes || '').trim();
      const mergedNotes = newNotes
        ? (existingNotes && !existingNotes.toLowerCase().includes(newNotes.toLowerCase())
          ? `${existingNotes} | ${newNotes}`
          : newNotes)
        : existingNotes;

      detectedOrder = {
        isUpdateToOpenOrder: true,
        replaceItems: true,
        items: replacedState.items,
        total: replacedState.total,
        ...(replacedState.pricePending ? { pricePending: true } : {}),
        paymentMethod: replacedState.paymentMethod,
        deliveryAddress: newAddress,
        notes: mergedNotes
      };
      pendingStockCheckOut = null;

      const qtyStr = String(replacedState.newItem.qty);
      const qtyMentioned = new RegExp(`\\b${qtyStr}\\s*(?:x|un|unidade|unidades|galao|galoes)?\\b`, 'i').test(replyText);
      const newProdPos = findProductPositionInReply(replacementSpec.newProduct, replyText);
      const combinedBogusTotal = Number((replacedState.total + (parseMoneyVal(replacementSpec.oldItem?.unitPrice || '0') * replacementSpec.oldQty)).toFixed(2));
      const mentionsBogusTotal = combinedBogusTotal > replacedState.total && replyMentionsPrice(replyText, combinedBogusTotal.toFixed(2).replace('.', ','));

      if (
        deniedStockPhrase ||
        /\b(vou verificar|verificando aqui|vou checar|vou conferir)\b/.test(normReplyCheck) ||
        !qtyMentioned ||
        newProdPos < 0 ||
        mentionsBogusTotal
      ) {
        const hi = getCustomerFirstGreeting(customerName);
        const orderNumStr = String(recentOpenOrder.orderNumber || 1).padStart(3, '0');
        const totalStr = replacedState.total.toFixed(2).replace('.', ',');
        const itemSummary = replacedState.items.map(it => `${it.qty}x *${it.product}* (R$ ${it.subtotal.toFixed(2).replace('.', ',')})`).join(', ');
        replyText = `${hi} Atualizei seu pedido #${orderNumStr}: troquei *${replacementSpec.oldItem.product}* por ${replacedState.newItem.qty}x *${replacedState.newItem.product}*.\n\n• Itens: ${itemSummary}\n• Total: *R$ ${totalStr}*${replacedState.paymentMethod !== 'A combinar' ? `\n• Pagamento: *${replacedState.paymentMethod}*` : ''}`;
      }
    }

    const candidateStockItemLabel = String(
      rawStockCheck?.itemName ||
      classification.extractedItemName ||
      parsed.detectedProductInterest?.productName ||
      ''
    ).trim();
    const isConfusionReaction = isConfusionCue;
    const stockItemIsActiveInCatalog = isKnownActiveCatalogItem(products, candidateStockItemLabel, recentOpenOrder) || (() => {
      if (!candidateStockItemLabel || (!candidateStockItemLabel.includes(',') && !/\s+e\s+/i.test(candidateStockItemLabel))) return false;
      const check = analyzeRequestedItemsAgainstCatalog(products, { incomingText: candidateStockItemLabel, history: [] });
      return Boolean(check && check.availableMatches.length > 0 && check.missingItems.length === 0);
    })();
    const stockLabelIsSuspicious = isSuspiciousStockItemLabel(candidateStockItemLabel);

    const hasMultiCatalogHits = Boolean(isMultiOrContinued && itemAnalysis && (itemAnalysis.availableMatches.length > 0 || itemAnalysis.soldOutMatches.length > 0));
    const isAskOwnerDoubt = parsed.intentType === 'ask_owner' || rawStockCheck?.kind === 'faq';
    const isStoreInfoFaqEscalation = queryIntent === 'store_info' && isAskOwnerDoubt;
    const baseBlockEscalation = isConfusionReaction || isBareOptionFollowUp || isPureCancel || isOwnerConfirmedItem || openOrderFollowUp || Boolean(replacementSpec) || Boolean(learnedMatch) || isMetaComplaint || isCourtesyAck || queryIntent === 'catalog_overview' || (isContextPhotoListRequest && contextPhotoItems.length > 0);
    const shouldTriggerAskOwner = !hasMultiCatalogHits && !baseBlockEscalation && (!isNonCatalogIntent || isStoreInfoFaqEscalation) && isAskOwnerDoubt;
    const shouldTriggerStockCheck = !hasMultiCatalogHits && !shouldTriggerAskOwner && !baseBlockEscalation && !isNonCatalogIntent && !strictCatalogMatch && !stockItemIsActiveInCatalog && !stockLabelIsSuspicious && (
      parsed.intentType === 'stock_check' ||
      Boolean(rawStockCheck && rawStockCheck.itemName) ||
      (!detectedOrder && aiMatchedRaw.length === 0 && retrieval.candidates.length === 0 && deniedStockPhrase)
    );

    if (hasMultiCatalogHits && !isOwnerConfirmedItem && !openOrderFollowUp && !replacementSpec) {
      const validMissing = (itemAnalysis.missingItems || []).filter(m => !isSuspiciousStockItemLabel(m.requested));
      const availSegments = (itemAnalysis.items || []).filter(it => it.status === 'available' || it.status === 'low_stock');
      const missingAnyAvailPrice = availSegments.some(it => !it.matches.some(p => p.price && replyMentionsPrice(replyText, p.price)));

      if (validMissing.length > 0) {
        const missingLabel = validMissing.map(m => m.requested).join(', ').slice(0, 120);
        pendingStockCheckOut = {
          kind: 'stock',
          isMultiItem: validMissing.length > 1,
          itemName: missingLabel,
          question: itemAnalysis.effectiveText.slice(0, 240),
          qty: 1,
          notes: ''
        };
        detectedOrder = null;
        if (deniedStockPhrase || missingAnyAvailPrice || !/\b(verific|confer|checar|confirmar|retorno)/.test(normReplyCheck)) {
          replyText = buildStructuredMultiItemReply(itemAnalysis, customerName);
        }
      } else {
        // ALL requested items exist in the catalog! NEVER open stock_check!
        pendingStockCheckOut = null;
        if (!detectedOrder && (deniedStockPhrase || missingAnyAvailPrice || /\b(vou verificar|verificando aqui|vou checar|vou conferir)\b/.test(normReplyCheck))) {
          replyText = buildStructuredMultiItemReply(itemAnalysis, customerName);
        }
      }
    } else if (shouldTriggerAskOwner) {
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
    } else if (isMetaComplaint && !pendingStockCheckOut && !replacementSpec) {
      const normInMeta = normalizeSearchText(incomingText);
      const isAccessAskMeta = /\b(acesso|todos\s+os\s+produtos|todo\s+o\s+catalogo|nao\s+tem\s+acesso|n\s+tem\s+acesso|sem\s+acesso)\b/.test(normInMeta);
      const llmHallucinatedOnMeta = parsed.intentType === 'stock_check' || parsed.intentType === 'ask_owner' || (normInMeta.length >= 8 && normReplyCheck.includes(normInMeta));
      if (isMissingComplaint && !isAccessAskMeta) {
        const recovery = buildHistoryContextCategoryRecovery({
          products,
          filteredHistory,
          incomingText,
          customerName,
          noEmoji,
          allowCategoryOnly: false
        });
        const omittedAny = Boolean(
          recovery &&
          Array.isArray(recovery.context?.items) &&
          recovery.context.items.some(p => findProductPositionInReply(p, replyText) < 0)
        );
        if (recovery && (llmHallucinatedOnMeta || omittedAny)) {
          replyText = recovery.reply;
        } else if (llmHallucinatedOnMeta) {
          const detMeta = buildDeterministicCatalogReply({
            products,
            retrieval,
            customerName,
            business: biz,
            whatsapp: workspace.whatsapp || {},
            incomingText,
            noEmoji
          });
          replyText = detMeta.reply;
        }
      } else if (llmHallucinatedOnMeta) {
        const detMeta = buildDeterministicCatalogReply({
          products,
          retrieval,
          customerName,
          business: biz,
          whatsapp: workspace.whatsapp || {},
          incomingText,
          noEmoji
        });
        replyText = detMeta.reply;
      }
    } else if (isConfusionReaction && !pendingStockCheckOut && (parsed.intentType === 'stock_check' || parsed.intentType === 'ask_owner') && /\b(vou verificar|verificando aqui|vou checar|vou conferir)\b/.test(normReplyCheck)) {
      const hi = getCustomerFirstGreeting(customerName);
      replyText = promptProducts.length > 0 && promptProducts.length <= 3
        ? `${hi} Desculpa, não fui claro! Estamos falando de ${promptProducts.map(p => `*${p.name}*${p.price ? ` (R$ ${p.price})` : ''}`).join(' ou ')} — qual você prefere?`
        : `${hi} Desculpa, não fui claro na mensagem anterior! Pode me dizer em qual produto ou dúvida você precisa de ajuda?`;
    }

    // Recovery: if this is clearly a follow-up (payment/Convênio/address) on an open order and the LLM forgot detectedOrder or tried stock_check
    if (openOrderFollowUp && !isPureCancel && !isOrderCorrection && !pendingStockCheckOut && !detectedOrder) {
      const rawPay = String(rawOrder?.paymentMethod || '').trim();
      const canonInPay = canonicalizePaymentMethod(incomingText);
      const canonRawPay = canonicalizePaymentMethod(rawPay);
      const updatedPay = isConvenioPayment(incomingText)
        ? 'Convênio (Marcar)'
        : (['Pix', 'Dinheiro', 'Cartão'].includes(canonInPay)
          ? canonInPay
          : (['Pix', 'Dinheiro', 'Cartão', 'Convênio (Marcar)'].includes(canonRawPay)
            ? canonRawPay
            : (recentOpenOrder.paymentMethod || 'A combinar')));
      const isPixNow = String(updatedPay || '').toLowerCase().includes('pix');

      const existingItems = (Array.isArray(recentOpenOrder.items) ? recentOpenOrder.items : []).map(it => {
        const qty = Math.max(1, Math.min(999, parseInt(it?.qty || 1, 10) || 1));
        const prevUnitVal = parseMoneyVal(it?.unitPrice || '0');
        const catMatch = findOrderItemCatalogMatch(products, [], {
          productId: it?.productId || '',
          rawName: it?.product || ''
        });
        let unitVal = prevUnitVal;
        if (catMatch) {
          const pixVal = parseMoneyVal(catMatch.pixPrice || '');
          const regVal = parseMoneyVal(catMatch.price || '');
          if (isPixNow && pixVal > 0) {
            unitVal = pixVal;
          } else if (regVal > 0) {
            unitVal = regVal;
          }
        }
        const pricePending = !(unitVal > 0);
        return {
          productId: catMatch?.id || it?.productId || '',
          product: String(it?.product || catMatch?.name || '').trim(),
          qty,
          unitPrice: unitVal > 0 ? unitVal.toFixed(2).replace('.', ',') : '0,00',
          subtotal: Number((unitVal * qty).toFixed(2)),
          ...(pricePending ? { pricePending: true } : {})
        };
      }).filter(it => it.product);

      const calcTotal = Number(existingItems.reduce((s, it) => s + Number(it.subtotal || 0), 0).toFixed(2));
      const hasPricePending = existingItems.some(it => it.pricePending === true);
      const newAddress = String(rawOrder?.deliveryAddress || '').trim() || extractAddressHintFromText(incomingText);
      const newNotes = String(rawOrder?.notes || '').trim() || extractNotesHintFromText(incomingText);
      const existingNotes = String(recentOpenOrder.notes || '').trim();
      const mergedNotes = newNotes
        ? (existingNotes && !existingNotes.toLowerCase().includes(newNotes.toLowerCase())
          ? `${existingNotes} | ${newNotes}`
          : newNotes)
        : existingNotes;

      detectedOrder = {
        isUpdateToOpenOrder: true,
        items: existingItems,
        total: calcTotal,
        ...(hasPricePending ? { pricePending: true } : {}),
        paymentMethod: updatedPay,
        deliveryAddress: newAddress || String(recentOpenOrder.deliveryAddress || '').trim(),
        notes: mergedNotes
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

    // Never record a premature partial order on a meta-complaint / frustration recap (A3)
    if (isMetaComplaint && !openOrderFollowUp && !replacementSpec) {
      detectedOrder = null;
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

    // Deterministic guardrail: Convênio (marcar) payment reminders & confirmations & pricePending warning
    if (detectedOrder) {
      const effectivePayment = detectedOrder.paymentMethod !== 'A combinar'
        ? detectedOrder.paymentMethod
        : (recentOpenOrder?.paymentMethod || 'A combinar');
      const normReply = normalizeSearchText(replyText);
      const mentionsConvenio = /\b(convenio|marcar|marca|fiado|na conta|no debito|debito)\b/.test(normReply);

      if (detectedOrder.pricePending && !/\b(confirmar\s+(?:o\s+)?(?:valor|preco)|sob\s+consulta|(?:valor|preco)\s+pendente|a\s+confirmar)\b/.test(normReply)) {
        replyText += `\n\n⚠️ *Valor a confirmar:* um ou mais itens ainda estão sem preço confirmado — vamos confirmar o valor certinho antes de finalizar!`;
      }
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
      if (!/\b(convenio|marcar|marca|fiado|na conta|no debito|debito)\b/.test(normReply)) {
        replyText += `\n\n💳 *Formas de pagamento:* Pix, Dinheiro, Cartão ou *Convênio (marcar na conta)*! 😊`;
      }
    }

    // Post-LLM guard (E2): never falsely promise that an order was cancelled in the system when no cancel mutation exists
    const normReplyForCancel = normalizeSearchText(replyText);
    const claimedCancelledOrder = /\b(pedido\s+(?:foi\s+|esta\s+)?cancelado|ja\s+cancelei|cancelamos(?:\s+(?:o\s+)?(?:seu\s+)?pedido)?|cancelei\s+(?:o\s+)?(?:seu\s+)?pedido|tudo\s+cancelado|deixei\s+(?:tudo\s+)?cancelado|cancelamento\s+(?:concluido|efetuado|realizado))\b/.test(normReplyForCancel);
    if (!detectedOrder && !pendingStockCheckOut && (claimedCancelledOrder || (isPureCancel && recentOpenOrder && !/\b(responsavel|confirmar\s+(?:o\s+)?cancelamento|anotei)\b/.test(normReplyForCancel)))) {
      replyText = buildHonestCancelReply(customerName, recentOpenOrder);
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
        incomingText,
        noEmoji
      });
      replyText = safeDet.reply;
    }

    // Strict post-LLM matchedProducts validation (drops wrong brands, Zero on normal queries, broad list spam, non-lead intents, and unsolicited order_candidate/meta_complaint cards)
    const suppressOrderCandidateCards = (queryIntent === 'order_candidate' && !isExplicitPhotoRequest) ||
      (isMetaComplaint && !isExplicitPhotoRequest);
    let matchedProducts = suppressOrderCandidateCards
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
          maxImages: (isBroadListQuery || isCategorySizeQuery || isCategoryVariantQuery || isContextPhotoListRequest || isExplicitPhotoRequest) ? 10 : 3
        });
    if (matchedProducts.length > 1) {
      matchedProducts = dedupIdenticalPromptSkus(matchedProducts);
    }

    // Recovery: if the product strictly exists in the active catalog, NEVER let a hallucinated stock denial / "vou verificar" / empty response hide it!
    const llmHallucinatedMissingProduct = (
      !detectedOrder &&
      !pendingStockCheckOut &&
      !isOwnerConfirmedItem &&
      !isNonCatalogIntent &&
      !openOrderFollowUp &&
      !isMetaComplaint &&
      !isCourtesyAck &&
      !isContextPhotoListRequest &&
      !isComparisonOrRankingQuery &&
      !suppressOrderCandidateCards &&
      finalIntentType === 'lead' &&
      strictCatalogMatch &&
      (queryIntent === 'product_exact' || isExplicitPhotoRequest) &&
      (
        deniedStockPhrase ||
        /\b(vou verificar|verificando aqui|vou checar|vou conferir|ja te retorno)\b/.test(normalizeSearchText(replyText)) ||
        (matchedProducts.length === 0 && !replyHasAnyPrice(replyText))
      )
    );
    if (llmHallucinatedMissingProduct) {
      const safeDet = buildDeterministicCatalogReply({
        products,
        retrieval,
        customerName,
        business: biz,
        whatsapp: workspace.whatsapp || {},
        incomingText,
        noEmoji
      });
      if (safeDet.intentType === 'lead' && safeDet.matchedProducts.length > 0) {
        replyText = safeDet.reply;
        matchedProducts = safeDet.matchedProducts;
      }
    }

    // Guarantee complete category+size coverage even when LLM returned matchedProducts: [] with R$ prices in text!
    // Strictly ONLY for genuine category+size listing/price-overview queries — NEVER override comparisons, delivery/payment/pickup actions, or specific order_candidates!
    const catSizeCompletePool = isCategorySizeQuery
      ? getCategorySizePool(products, classification.matchedCategory, classification.attributes.sizes, classification, 10)
      : [];
    const shouldCheckCatSizeOmission = Boolean(
      isCategorySizeQuery &&
      catSizeCompletePool.length >= 2 &&
      !detectedOrder &&
      finalIntentType === 'lead' &&
      (!isOrderCandidate || replyHasAnyPrice(replyText)) &&
      !isComparisonOrRankingQuery &&
      !isDeliveryOrPaymentAction &&
      !openOrderFollowUp &&
      !isOwnerConfirmedItem &&
      !isContextPhotoListRequest &&
      !isBroadListQuery &&
      !hasMultiCatalogHits &&
      !isMetaComplaint &&
      !isConfusionCue &&
      !isPureCancel
    );
    if (shouldCheckCatSizeOmission && catSizeCompletePool.some(p => findProductPositionInReply(p, replyText) < 0)) {
      const safeDet = buildDeterministicCatalogReply({
        products,
        retrieval,
        customerName,
        business: biz,
        whatsapp: workspace.whatsapp || {},
        incomingText,
        noEmoji
      });
      if (safeDet && safeDet.intentType === 'lead' && (safeDet.matchedProducts || []).length >= catSizeCompletePool.length) {
        replyText = safeDet.reply;
        matchedProducts = safeDet.matchedProducts;
      } else {
        const hi = getCustomerFirstGreeting(customerName);
        const closingQuestion = catSizeCompletePool.length >= 3
          ? `Qual dessas opções você prefere?${noEmoji ? '' : ' 😊'}`
          : `Posso separar o seu pedido?${noEmoji ? '' : ' 😊'}`;
        replyText = `${hi} Seguem todas as opções disponíveis:\n\n${catSizeCompletePool.map(p => formatCardCaptionSafe(p, { noEmoji })).join('\n\n')}\n\n${closingQuestion}`;
        matchedProducts = orderMatchedProductsByReply(
          catSizeCompletePool.map(toProductCardSafe),
          replyText
        );
      }
    } else if (!detectedOrder && finalIntentType === 'lead' && matchedProducts.length > 0 && !isOrderCandidate && !isComparisonOrRankingQuery && !isDeliveryOrPaymentAction && !isContextPhotoListRequest && !isBroadListQuery && !hasMultiCatalogHits && !isMetaComplaint && !isConfusionCue && !isPureCancel) {
      // Guarantee organized card details ONLY for specific lead queries without EVER silently dropping a 4th/5th product!
      const missingDetails = matchedProducts.some(p => {
        const hasDesc = Boolean(p.description && p.description.trim().length > 3 && !isInternalCodeOnlyDesc(p.description));
        const normReply = normalizeSearchText(replyText);
        const descSnippet = hasDesc ? normalizeSearchText(p.description).slice(0, 18) : '';
        const missingDesc = hasDesc && descSnippet && !normReply.includes(descSnippet);
        const missingPrice = Boolean(p.price) && !replyMentionsPrice(replyText, p.price);
        return missingDesc || missingPrice || !replyText.includes('•');
      });
      if (missingDetails) {
        const dedupPrompt = dedupIdenticalPromptSkus(promptProducts);
        const mentionedInReply = dedupPrompt
          .map(p => ({ p, pos: findProductPositionInReply(p, replyText) }))
          .filter(x => x.pos >= 0)
          .sort((a, b) => a.pos - b.pos)
          .map(x => x.p);

        const rewriteProducts = [];
        const seenRewrite = new Set();
        const pushUnique = (p) => {
          if (!p) return;
          const key = p.id ? `id:${p.id}` : `nm:${normalizeSearchText(p.name || '')}`;
          if (!seenRewrite.has(key)) {
            seenRewrite.add(key);
            rewriteProducts.push(p);
          }
        };
        for (const p of mentionedInReply) pushUnique(p);
        for (const p of catSizeCompletePool) pushUnique(p);
        for (const p of matchedProducts) pushUnique(p);

        const finalRewriteList = dedupIdenticalPromptSkus(
          rewriteProducts.length > 0 ? rewriteProducts : matchedProducts
        ).slice(0, 10);
        const hi = getCustomerFirstGreeting(customerName);
        const closingQuestion = finalRewriteList.length >= 3
          ? `Qual dessas opções você prefere?${noEmoji ? '' : ' 😊'}`
          : `Posso separar o seu pedido?${noEmoji ? '' : ' 😊'}`;
        replyText = `${hi} Seguem os detalhes:\n\n${finalRewriteList.map(p => formatCardCaptionSafe(p, { noEmoji })).join('\n\n')}\n\n${closingQuestion}`;
      } else if (catSizeCompletePool.length > 1) {
        const omittedCatSize = catSizeCompletePool.filter(p => findProductPositionInReply(p, replyText) < 0);
        if (omittedCatSize.length > 0) {
          const isCardStyle = /•\s*\*?pre[cç]o\*?\s*:/i.test(replyText);
          const extraBlock = isCardStyle
            ? omittedCatSize.map(p => formatCardCaptionSafe(p, { noEmoji })).join('\n\n')
            : omittedCatSize.map(formatCompactPriceBullet).join('\n');
          replyText = `${replyText.trim()}\n\n${extraBlock}`.trim();
        }
      }
    }

    // Rescue explicit photo requests referencing the active list ("manda as fotos das 5", "manda as fotos", "envia a foto de cada")
    // even if the LLM returned matchedProductIds: [] or omitted item names from replyText!
    let rescuedContextPhotos = false;
    if (isContextPhotoListRequest && contextPhotoItems.length > 0 && !detectedOrder && !pendingStockCheckOut && finalIntentType !== 'stock_check' && finalIntentType !== 'ask_owner') {
      const ctxUnique = dedupIdenticalPromptSkus(contextPhotoItems).slice(0, 10);
      if (ctxUnique.length > 0 && matchedProducts.length < ctxUnique.length) {
        matchedProducts = ctxUnique.map(toProductCardSafe);
        finalIntentType = 'lead';
        rescuedContextPhotos = true;
      } else if (ctxUnique.length > 0 && matchedProducts.length === ctxUnique.length) {
        finalIntentType = 'lead';
        rescuedContextPhotos = true;
      }
      if (rescuedContextPhotos) {
        const missingFromReply = ctxUnique.filter(p => findProductPositionInReply(p, replyText) < 0);
        if (missingFromReply.length > 0) {
          const introBase = deniedStockPhrase || /\b(vou verificar|verificando aqui|nao encontrei)\b/.test(normalizeSearchText(replyText))
            ? `${getCustomerFirstGreeting(customerName)} Seguem as fotos de cada item em ordem logo abaixo:`
            : replyText.trim();
          const missingBullets = missingFromReply.map(formatCompactPriceBullet).join('\n');
          replyText = `${introBase}\n\n${missingBullets}`.trim();
        }
      }
    }

    // Keep matchedProducts strictly in the exact appearance order inside the final replyText
    if (matchedProducts.length > 1) {
      if (rescuedContextPhotos && contextPhotoItems.some(p => findProductPositionInReply(p, replyText) < 0)) {
        // Preserve exact contextPhotoItems order if any name still could not be located in replyText
        const posMap = new Map(contextPhotoItems.map((p, idx) => [String(p.id), idx]));
        matchedProducts = dedupIdenticalPromptSkus(matchedProducts)
          .sort((a, b) => (posMap.get(String(a.id)) ?? 999) - (posMap.get(String(b.id)) ?? 999));
      } else {
        matchedProducts = orderMatchedProductsByReply(dedupIdenticalPromptSkus(matchedProducts), replyText);
      }
    }

    const finalIsGroupedList = shouldSetGroupedMedia({
      matchedProducts,
      replyText,
      queryIntent,
      isCategorySizeQuery,
      isCategoryVariantQuery,
      isExplicitPhotoRequest,
      isContextPhotoListRequest: rescuedContextPhotos || isContextPhotoListRequest
    });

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
              : (['novo', 'morno', 'quente'].includes(parsed.leadStatus) ? parsed.leadStatus : 'morno')))));

    const isInfoOnly = ['stock_check', 'ask_owner', 'greeting', 'store_info', 'payment_info'].includes(finalIntentType);

    return {
      intentType: finalIntentType,
      queryIntent,
      isExplicitPhotoRequest,
      ...(finalIsGroupedList ? { isGroupedList: true, maxMediaCount: 10 } : {}),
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
      const missingLabel = validMissing.map(m => m.requested).join(', ').slice(0, 120);
      return {
        intentType: hasMissing ? 'stock_check' : 'lead',
        queryIntent,
        isExplicitPhotoRequest,
        reply: buildStructuredMultiItemReply(itemAnalysis, customerName),
        leadStatus: hasMissing ? 'aguardando_resposta' : 'quente',
        leadSummary: hasMissing
          ? `⏳ Verificar com o dono: ${missingLabel}`.slice(0, 80)
          : `Consultou ${itemAnalysis.availableMatches.length} item(ns) do catálogo`,
        matchedProducts: [],
        pendingStockCheck: hasMissing
          ? {
              kind: 'stock',
              isMultiItem: validMissing.length > 1,
              itemName: missingLabel,
              question: itemAnalysis.effectiveText.slice(0, 240),
              qty: 1,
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

  let lastErr = null;
  for (const model of GROQ_VISION_MODELS) {
    const tokenAttempts = maxTokens > 1200
      ? [maxTokens, 1200]
      : [maxTokens];

    for (const attemptMaxTokens of tokenAttempts) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(new Error(`Groq Vision timeout após ${GROQ_TIMEOUT_MS}ms`)), GROQ_TIMEOUT_MS);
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
          body: JSON.stringify(payload),
          signal: controller.signal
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
          if (res.status !== 429 && !/tokens|otpm|rate_limit/i.test(errBody)) break;
        }
      } catch (err) {
        lastErr = err;
        break;
      } finally {
        clearTimeout(timer);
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
  generateAssistantReply
};
