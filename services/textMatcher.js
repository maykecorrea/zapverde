'use strict';

/**
 * Pure, zero-dependency text normalization, BR Portuguese phonetic & QWERTY-weighted
 * fuzzy matching, glued-token splitting, and shared safety/formatting helpers.
 */

function normalizeSearchText(str = '') {
  return String(str || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function stripAccentsLower(str = '') {
  return String(str || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
}

// Keep brand/product single-token canonicals intact during glued splitting & deconcatenation
const PRESERVED_COMPOUND_BRANDS = new Set([
  'aquavita', 'aguavita', 'acquavita', 'acuavita',
  'aquatuba', 'aguatuba', 'acquatuba', 'acuatuba',
  'acquanova', 'aquanova', 'acquissima', 'aquissima',
  'vanagua', 'saboraki', 'latao', 'litrao', 'subzero',
  'copagas', 'ultragaz', 'liquigas', 'consigaz',
  'antarctica', 'antartica', 'heineken', 'petropolitana'
]);

const GLUED_COMPOUNDS = Object.freeze({
  semgas: 'sem gas',
  comgas: 'com gas',
  longneck: 'long neck',
  longnecks: 'long neck',
  naotem: 'nao tem',
  naosei: 'nao sei',
  naoquero: 'nao quero',
  naoposso: 'nao posso',
  naovai: 'nao vai',
  cocazero: 'coca zero',
  cocacola: 'coca cola',
  semacucar: 'sem acucar',
  semalcool: 'sem alcool',
  tudojunto: 'tudo junto',
  maisbarata: 'mais barata',
  maisbarato: 'mais barato',
  maiscara: 'mais cara',
  maiscaro: 'mais caro',
  fantaorange: 'fanta laranja',
  fantalaranja: 'fanta laranja',
  fantauva: 'fanta uva',
  guaranaantarctica: 'guarana antarctica',
  guaranaantartica: 'guarana antarctica',
  aguaminerale: 'agua mineral',
  aguamineral: 'agua mineral',
  aguacomgas: 'agua com gas',
  aguasemgas: 'agua sem gas',
  aguadecoco: 'agua de coco',
  gelodecoco: 'gelo de coco',
  redbull: 'red bull',
  delvalle: 'del valle',
  stellaartois: 'stella artois',
  duplomalte: 'duplo malte',
  puromalte: 'puro malte',
  skolbeats: 'skol beats',
  cervejagelada: 'cerveja gelada',
  heinekenzero: 'heineken zero',
  heinekenlata: 'heineken lata',
  skollata: 'skol lata',
  brahmalata: 'brahma lata',
  amstellata: 'amstel lata',
  cocalata: 'coca lata',
  fantalata: 'fanta lata'
});

const PROTECTED_ALNUM_TOKEN_RE = /^(?:p(?:13|20|45)|h2oh?|0[.,]0)$/i;
const COMPACT_UNIT_ONLY_RE = /^(?:ml|mls|l|lt|lts|kg|kgs|g|gr)$/i;
const NUMBER_WITH_COMPACT_UNIT_RE = /^(\d+(?:[.,]\d+)?)(ml|mls|l|lt|lts|kg|kgs|g|gr)$/i;
const NUMBER_WITH_LONG_UNIT_PREFIX_RE = /^(\d+(?:[.,]\d+)?)(ml|mls|kg|kgs|gr)([a-z]{3,})$/i;

function buildVocabSet(extraVocab) {
  if (!extraVocab) return null;
  const set = new Set();
  const iter = extraVocab instanceof Map ? extraVocab.keys() : extraVocab;
  if (typeof iter?.[Symbol.iterator] !== 'function') return null;
  for (const item of iter) {
    const n = normalizeSearchText(item);
    if (n && !n.includes(' ') && n.length >= 2) set.add(n);
  }
  return set.size > 0 ? set : null;
}

function tryDeconcatToken(tok, vocabSet) {
  if (!vocabSet || tok.length < 7 || !/^[a-z]+$/.test(tok)) return null;
  if (vocabSet.has(tok) || PRESERVED_COMPOUND_BRANDS.has(tok)) return null;
  if (COMMON_PT_PROTECTED_WORDS.has(tok)) return null;

  let best = null;
  let bestMinLen = -1;
  let bestDiff = Infinity;

  // Prefer the most balanced split where left.length >= 3 and right.length >= 2
  for (let i = 3; i <= tok.length - 2; i++) {
    const left = tok.slice(0, i);
    const right = tok.slice(i);
    if (!vocabSet.has(left) || !vocabSet.has(right)) continue;
    const minLen = Math.min(left.length, right.length);
    const diff = Math.abs(left.length - right.length);
    if (minLen > bestMinLen || (minLen === bestMinLen && diff < bestDiff)) {
      bestMinLen = minLen;
      bestDiff = diff;
      best = `${left} ${right}`;
    }
  }
  return best;
}

function splitSingleCoreToken(core, vocabSet) {
  if (!core) return core;
  // Preserve slash notations like c/18, c/g, s/g, s/acucar
  if (core.includes('/')) return core;
  // Preserve decimal zeros, gas cylinder codes (p13/p20/p45), h2o/h2oh
  if (PROTECTED_ALNUM_TOKEN_RE.test(core)) return core;
  // Preserve compact numbers with units like 20l, 330ml, 1,5l, 1.5l, 13kg, 500g
  if (NUMBER_WITH_COMPACT_UNIT_RE.test(core)) return core;
  // Pure decimal or integer stays untouched
  if (/^\d+(?:[.,]\d+)?$/.test(core)) return core;

  // Known brand names stay single tokens
  if (PRESERVED_COMPOUND_BRANDS.has(core)) return core;
  // Known glued PT/beverage compounds
  if (Object.prototype.hasOwnProperty.call(GLUED_COMPOUNDS, core)) {
    return GLUED_COMPOUNDS[core];
  }

  // Split digit↔letter boundaries while keeping compact units glued to their numbers
  if (/\d/.test(core) && /[a-z]/.test(core)) {
    // Handle cases like "330mlcoca" -> "330ml coca" without peeling "l" off "2litro"
    const unitPrefixMatch = core.match(NUMBER_WITH_LONG_UNIT_PREFIX_RE);
    if (unitPrefixMatch) {
      const rest = splitSingleCoreToken(unitPrefixMatch[3], vocabSet);
      return `${unitPrefixMatch[1]}${unitPrefixMatch[2]} ${rest}`;
    }

    // Split letter -> digit (keep decimal numbers intact: "coca1,5l" -> "coca 1,5l")
    let out = core.replace(/([a-z])(\d)/g, '$1 $2');
    // Split digit -> letter ONLY when the trailing letters are not a standalone compact unit
    out = out
      .split(' ')
      .map(part => {
        if (!part || PROTECTED_ALNUM_TOKEN_RE.test(part) || NUMBER_WITH_COMPACT_UNIT_RE.test(part)) {
          return part;
        }
        const m = part.match(/^(\d+(?:[.,]\d+)?)([a-z]+)$/);
        if (m) {
          if (COMPACT_UNIT_ONLY_RE.test(m[2])) return part;
          return `${m[1]} ${m[2]}`;
        }
        // Embedded digits inside longer words like "agua20ltexto" or "coca2lzero"
        return part.replace(/(\d)([a-z])/g, (full, d, ch, idx, src) => {
          const tail = src.slice(idx + 1);
          const lead = src.slice(0, idx + 1);
          if (/^\d+(?:[.,]\d+)?$/.test(lead) && COMPACT_UNIT_ONLY_RE.test(tail)) return full;
          return `${d} ${ch}`;
        });
      })
      .join(' ');

    // Also run compound/deconcat pass on any pure-alpha pieces created above
    return out
      .split(' ')
      .map(part => {
        if (PRESERVED_COMPOUND_BRANDS.has(part)) return part;
        if (Object.prototype.hasOwnProperty.call(GLUED_COMPOUNDS, part)) return GLUED_COMPOUNDS[part];
        return tryDeconcatToken(part, vocabSet) || part;
      })
      .join(' ');
  }

  const deconcatted = tryDeconcatToken(core, vocabSet);
  if (deconcatted) return deconcatted;

  return core;
}

function splitGluedTokens(raw = '', extraVocab = null) {
  const input = stripAccentsLower(raw);
  if (!input.trim()) return '';
  const vocabSet = buildVocabSet(extraVocab);
  return input
    .replace(/[a-z0-9]+(?:[.,/][a-z0-9]+)*/g, core => splitSingleCoreToken(core, vocabSet))
    .replace(/\s+/g, ' ')
    .trim();
}

// Brazilian ABNT2 / US QWERTY adjacent-key neighbor map (lowercase ASCII)
const QWERTY_NEIGHBORS = Object.freeze({
  q: new Set(['w', 'a', 's']),
  w: new Set(['q', 'e', 'a', 's', 'd']),
  e: new Set(['w', 'r', 's', 'd', 'f']),
  r: new Set(['e', 't', 'd', 'f', 'g']),
  t: new Set(['r', 'y', 'f', 'g', 'h']),
  y: new Set(['t', 'u', 'g', 'h', 'j']),
  u: new Set(['y', 'i', 'h', 'j', 'k']),
  i: new Set(['u', 'o', 'j', 'k', 'l']),
  o: new Set(['i', 'p', 'k', 'l']),
  p: new Set(['o', 'l']),
  a: new Set(['q', 'w', 's', 'z', 'x']),
  s: new Set(['q', 'w', 'e', 'a', 'd', 'z', 'x', 'c']),
  d: new Set(['w', 'e', 'r', 's', 'f', 'x', 'c', 'v']),
  f: new Set(['e', 'r', 't', 'd', 'g', 'c', 'v', 'b']),
  g: new Set(['r', 't', 'y', 'f', 'h', 'v', 'b', 'n']),
  h: new Set(['t', 'y', 'u', 'g', 'j', 'b', 'n', 'm']),
  j: new Set(['y', 'u', 'i', 'h', 'k', 'n', 'm']),
  k: new Set(['u', 'i', 'o', 'j', 'l', 'm']),
  l: new Set(['i', 'o', 'p', 'k']),
  z: new Set(['a', 's', 'x']),
  x: new Set(['a', 's', 'd', 'z', 'c']),
  c: new Set(['s', 'd', 'f', 'x', 'v']),
  v: new Set(['d', 'f', 'g', 'c', 'b']),
  b: new Set(['f', 'g', 'h', 'v', 'n']),
  n: new Set(['g', 'h', 'j', 'b', 'm']),
  m: new Set(['h', 'j', 'k', 'n'])
});

const VOWELS = new Set(['a', 'e', 'i', 'o', 'u']);
const EDIT_EPS = 1e-9;

function substitutionCost(chA, chB) {
  if (chA === chB) return 0;
  let cost = 1.0;
  if (QWERTY_NEIGHBORS[chA]?.has(chB)) cost = Math.min(cost, 0.6);
  if (VOWELS.has(chA) && VOWELS.has(chB)) cost = Math.min(cost, 0.75);
  return cost;
}

function weightedEditDistance(a = '', b = '', maxDist = 2.2) {
  const s = String(a || '');
  const t = String(b || '');
  if (s === t) return 0;
  const m = s.length;
  const n = t.length;
  if (Math.abs(m - n) > 3) return Infinity;
  if (m === 0) return n <= maxDist + EDIT_EPS ? n : Infinity;
  if (n === 0) return m <= maxDist + EDIT_EPS ? m : Infinity;

  const dp = new Array(m + 1);
  for (let i = 0; i <= m; i++) {
    dp[i] = new Float64Array(n + 1);
  }
  dp[0][0] = 0;
  for (let i = 1; i <= m; i++) {
    const delCost = (i >= 2 && s[i - 1] === s[i - 2]) ? 0.5 : 1.0;
    dp[i][0] = dp[i - 1][0] + delCost;
  }
  for (let j = 1; j <= n; j++) {
    const insCost = (j >= 2 && t[j - 1] === t[j - 2]) ? 0.5 : 1.0;
    dp[0][j] = dp[0][j - 1] + insCost;
  }

  for (let i = 1; i <= m; i++) {
    const chS = s[i - 1];
    const delCost = (i >= 2 && chS === s[i - 2]) ? 0.5 : 1.0;
    let rowMin = dp[i][0];
    for (let j = 1; j <= n; j++) {
      const chT = t[j - 1];
      const insCost = (j >= 2 && chT === t[j - 2]) ? 0.5 : 1.0;
      const subCost = substitutionCost(chS, chT);
      let best = dp[i - 1][j - 1] + subCost;
      const del = dp[i - 1][j] + delCost;
      const ins = dp[i][j - 1] + insCost;
      if (del < best) best = del;
      if (ins < best) best = ins;
      if (i >= 2 && j >= 2 && chS === t[j - 2] && s[i - 2] === chT && chS !== chT) {
        const swap = dp[i - 2][j - 2] + 0.7;
        if (swap < best) best = swap;
      }
      dp[i][j] = best;
      if (best < rowMin) rowMin = best;
    }
    // Check row i-1 too? Safe lower bound: OSA can only look back to i-2, so only bail if both previous and current exceed maxDist
    if (i >= 2 && rowMin > maxDist + EDIT_EPS) {
      let prevMin = Infinity;
      for (let j = 0; j <= n; j++) {
        if (dp[i - 1][j] < prevMin) prevMin = dp[i - 1][j];
      }
      if (prevMin > maxDist + EDIT_EPS) return Infinity;
    }
  }

  const res = dp[m][n];
  if (res > maxDist + EDIT_EPS) return Infinity;
  return Math.round(res * 1000) / 1000;
}

function damerauLevenshtein(a = '', b = '', maxDist = 2) {
  const s = String(a || '');
  const t = String(b || '');
  if (s === t) return 0;
  const m = s.length;
  const n = t.length;
  if (Math.abs(m - n) > maxDist) return maxDist + 1;
  if (m === 0) return n <= maxDist ? n : maxDist + 1;
  if (n === 0) return m <= maxDist ? m : maxDist + 1;

  const dp = new Array(m + 1);
  for (let i = 0; i <= m; i++) {
    dp[i] = new Int32Array(n + 1);
    dp[i][0] = i;
  }
  for (let j = 1; j <= n; j++) {
    dp[0][j] = j;
  }

  for (let i = 1; i <= m; i++) {
    let rowMin = dp[i][0];
    const chS = s[i - 1];
    for (let j = 1; j <= n; j++) {
      const chT = t[j - 1];
      const cost = chS === chT ? 0 : 1;
      let best = dp[i - 1][j - 1] + cost;
      const del = dp[i - 1][j] + 1;
      const ins = dp[i][j - 1] + 1;
      if (del < best) best = del;
      if (ins < best) best = ins;
      if (i >= 2 && j >= 2 && chS === t[j - 2] && s[i - 2] === chT) {
        const swap = dp[i - 2][j - 2] + 1;
        if (swap < best) best = swap;
      }
      dp[i][j] = best;
      if (best < rowMin) rowMin = best;
    }
    if (i >= 2 && rowMin > maxDist) {
      let prevMin = Infinity;
      for (let j = 0; j <= n; j++) {
        if (dp[i - 1][j] < prevMin) prevMin = dp[i - 1][j];
      }
      if (prevMin > maxDist) return maxDist + 1;
    }
  }

  const res = dp[m][n];
  return res <= maxDist ? res : maxDist + 1;
}

function brPhoneticWord(w = '') {
  if (!w) return '';
  let s = w
    .replace(/^h+/, '')
    .replace(/ph/g, 'f')
    .replace(/ch/g, 'x')
    .replace(/qu([ei])/g, 'k$1')
    .replace(/qu/g, 'k')
    .replace(/c([ei])/g, 's$1')
    .replace(/c/g, 'k')
    .replace(/ss/g, 's')
    .replace(/z/g, 's')
    .replace(/g([ei])/g, 'j$1')
    .replace(/lh/g, 'li')
    .replace(/nh/g, 'ni');

  if (s.length >= 4) {
    // Run nasal ending rule before m$ -> n so am$/om$ normalize to ao$
    s = s.replace(/(?:ao|am|om|on)$/, 'ao');
  }
  s = s
    .replace(/m$/, 'n')
    .replace(/l$/, 'u')
    .replace(/(.)\1+/g, '$1');

  return s;
}

function brPhoneticKey(word = '') {
  const norm = normalizeSearchText(word);
  if (!norm) return '';
  if (!norm.includes(' ')) return brPhoneticWord(norm);
  return norm.split(' ').map(brPhoneticWord).filter(Boolean).join(' ');
}

function brLoosePhoneticWord(w = '') {
  let s = brPhoneticWord(w);
  if (!s) return '';
  if (s.length >= 4) {
    s = s.replace(/y/g, 'i').replace(/w/g, 'u');
  }
  if (s.length >= 5) {
    // Drop silent medial h not forming ch/lh/nh/ph digraphs (e.g. brahma/brhama -> brama)
    s = s.replace(/([^clnps])h/g, '$1');
    // Soften unstressed final e -> i (keeps a vs ao vs u distinct: lata !== latao, coca !== cola)
    s = s.replace(/e$/, 'i');
  }
  return s.replace(/(.)\1+/g, '$1');
}

function brLoosePhoneticKey(word = '') {
  const norm = normalizeSearchText(word);
  if (!norm) return '';
  if (!norm.includes(' ')) return brLoosePhoneticWord(norm);
  return norm.split(' ').map(brLoosePhoneticWord).filter(Boolean).join(' ');
}

const DEFAULT_COLLISION_PAIRS = new Set([
  'bem|sem',
  'coca|cola',
  'fanta|santa',
  'gin|min',
  'lata|latao',
  'lev|leve',
  'min|mix',
  'vermelha|vermelhas'
]);

const SHORT_SAFE_ALIASES = Object.freeze({
  // Len <= 3 unambiguous PT/beverage aliases & typos
  gaz: 'gas',
  lts: 'litro',
  grf: 'garrafa',
  vdr: 'vidro',
  zro: 'zero',
  gal: 'galao',
  fnt: 'fanta',
  qto: 'quanto',
  qnt: 'quanto',
  qta: 'quanto',
  kto: 'quanto',
  kd: 'cade',
  pyx: 'pix',
  bud: 'budweiser',
  h2o: 'h2oh',
  cok: 'coca',
  skl: 'skol',
  // Len 4 unambiguous phonetic/abbreviation aliases (e.g. koka -> coca, damerau=2)
  koka: 'coca',
  coka: 'coca',
  scol: 'skol',
  piks: 'pix',
  pics: 'pix',
  pisc: 'pix',
  ltao: 'latao',
  lito: 'litro',
  ceva: 'cerveja',
  cerv: 'cerveja',
  brma: 'brahma',
  fant: 'fanta',
  conv: 'convenio',
  qnto: 'quanto',
  qtos: 'quanto',
  qntd: 'quantidade',
  uisk: 'whisky',
  doli: 'dolly',
  baly: 'bally',
  bali: 'bally',
  skyn: 'schin',
  acua: 'acqua',
  yany: 'yanni',
  yani: 'yanni',
  yann: 'yanni',
  slek: 'sleek',
  agau: 'agua'
});

const POLARITY_TOKENS = new Set([
  'com', 'sem', 'nao', 'sim', 'zero', 'bem', 'mal',
  'acucar', 'alcool', 'gas', 'diet', 'light', 'normal',
  'natural', 'gelada', 'gelado', 'quente',
  'retornavel', 'descartavel', 'lata', 'latao', 'litrao',
  'mais', 'menos', 'melhor', 'pior', 'barata', 'barato', 'cara', 'caro'
]);

const COMMON_PT_PROTECTED_WORDS = new Set([
  // 2-3 char common words
  'oi', 'ok', 'de', 'da', 'do', 'em', 'na', 'no', 'um', 'ou', 'se', 'eu', 'tu', 'vc', 'ai', 'la', 'ja',
  'sol', 'sal', 'sao', 'sem', 'com', 'bem', 'mal', 'tem', 'ter', 'ver', 'dar', 'vir', 'ir',
  'pra', 'pro', 'por', 'sua', 'seu', 'meu', 'que', 'mas', 'foi', 'vai', 'vao', 'vou',
  'nao', 'sim', 'num', 'nos', 'vos', 'ele', 'ela', 'isso', 'dos', 'das', 'uns', 'uma',
  'dia', 'mes', 'ano', 'vez', 'boa', 'bom', 'tao', 'ate', 'som', 'cor', 'luz', 'paz',
  'rua', 'cep', 'cpf', 'pix', 'gas', 'cha', 'pao', 'ovo', 'mel', 'bar', 'box',
  'gin', 'min', 'mix', 'lev', 'kit', 'top', 'vip', 'gol', 'boi', 'cao', 'mar', 'ceu',
  'sub', 'max', 'off', 'out', 'all', 'one', 'two', 'big', 'pop', 'red', 'hot', 'ice',
  'sul', 'ler', 'vem',
  // 4-char & common exact-word guard (must never be overwritten by fuzzy matching)
  'cola', 'copa', 'pata', 'mala', 'gata', 'bata', 'para', 'pelo', 'pela', 'polo',
  'mais', 'tudo', 'nada', 'cada', 'toda', 'todo', 'cara', 'caro', 'nova', 'novo',
  'leve', 'pura', 'puro', 'rosa', 'azul', 'caju', 'coco', 'uva', 'maca', 'pera',
  'data', 'hora', 'mapa', 'mesa', 'casa', 'faca', 'boca', 'nota', 'foto', 'tipo',
  'nome', 'fone', 'dono', 'dona', 'frio', 'fria', 'sede', 'fome', 'pico', 'saco',
  'bolo', 'suco', 'gelo', 'voda', 'vida', 'moda', 'roda', 'boda', 'soda',
  'fogo', 'jogo', 'logo', 'cabo', 'rabo', 'lado', 'dado', 'gado', 'pago', 'lago',
  'mata', 'lata', 'rata', 'fita', 'seta', 'meta', 'neta', 'beta', 'rota', 'bota',
  'cota', 'goma', 'soma', 'toma', 'coma', 'tema', 'lema', 'pena', 'cena', 'vela',
  'tela', 'bela', 'cela', 'gela', 'sala', 'fala', 'bala', 'vala', 'pala', 'cala',
  'ralo', 'galo', 'falo', 'talo', 'selo', 'velo', 'zelo', 'belo', 'solo', 'rolo',
  'tolo', 'colo', 'pulo', 'ramo', 'pano', 'cano', 'dano', 'mano', 'sano', 'fino',
  'sino', 'pino', 'tino', 'hino', 'vino', 'sono', 'tono', 'mono', 'foco', 'soco',
  'toco', 'loco', 'poco', 'moco', 'roca', 'toca', 'doca', 'foca', 'sopa', 'topa',
  'popa', 'vaga', 'saga', 'paga', 'maga', 'fuga', 'ruga', 'joga', 'toga', 'siga',
  'liga', 'diga', 'viga', 'figa', 'seco', 'beco', 'alto', 'alta', 'alvo', 'arco',
  'arte', 'area', 'base', 'bens', 'boas', 'bons', 'cafe', 'cama', 'capa', 'cepa',
  'cera', 'cima', 'cruz', 'deus', 'doce', 'dois', 'duas', 'duro', 'dura', 'erro',
  'esse', 'essa', 'este', 'esta', 'fase', 'fato', 'feio', 'feia', 'fiel', 'fila',
  'furo', 'gasto', 'gira', 'grau', 'guia', 'hoje', 'ilha', 'indo', 'item', 'joia',
  'juro', 'laco', 'leao', 'leite', 'lento', 'lida', 'lima', 'liso', 'lixo', 'loja',
  'lote', 'luva', 'maio', 'maos', 'meia', 'meio', 'mero', 'mimo', 'mina', 'misto',
  'mola', 'mole', 'moro', 'muda', 'mudo', 'muro', 'neve', 'noite', 'norte', 'nove',
  'obra', 'oito', 'oleo', 'onda', 'onze', 'ouro', 'pais', 'papa', 'pato', 'peca',
  'pede', 'pedi', 'pega', 'pego', 'pele', 'peso', 'piso', 'pivo', 'pneu', 'poca',
  'pode', 'povo', 'praca', 'prazo', 'preto', 'preta', 'prata', 'primo', 'prima',
  'qual', 'quase', 'quem', 'quer', 'raiz', 'raro', 'rara', 'real', 'rede', 'rego',
  'reis', 'reta', 'reto', 'rico', 'rica', 'riso', 'roxo', 'roxa', 'ruas', 'sabe',
  'saia', 'sair', 'saiu', 'santo', 'santa', 'sapo', 'seia', 'seis', 'sena', 'sera',
  'sete', 'sido', 'sinal', 'sobe', 'sobra', 'soja', 'sujo', 'suja', 'taca', 'tarde',
  'taxa', 'tece', 'teia', 'teto', 'teve', 'tina', 'tira', 'tiro', 'topo', 'tora',
  'tras', 'traz', 'tres', 'trio', 'troco', 'tubo', 'urna', 'usado', 'usar', 'vale',
  'vaso', 'veio', 'veja', 'vena', 'vera', 'vias', 'vime', 'vire', 'viva', 'vivo',
  'voce', 'volta', 'voto', 'zona', 'verde', 'negro', 'negra', 'branco', 'branca',
  'amarelo', 'amarela', 'cinza', 'vinho', 'sabor', 'doze', 'vinte', 'trinta'
]);

const AQUA_PREFIX_RE = /^(acqua|aqua|agua|acua)(.+)$/;
const AQUA_PREFIX_SIBLINGS = ['aqua', 'agua', 'acqua', 'acua'];
const NUMERIC_OR_UNIT_TOKEN_RE = /^(?:\d|\d+(?:[.,]\d+)?(?:ml|mls|l|lt|lts|kg|kgs|g|gr)$|p(?:13|20|45)$|0[.,]?0$)/i;

function makePairKey(a, b) {
  return a < b ? `${a}|${b}` : `${b}|${a}`;
}

function isCollisionPair(a, b, collisionPairs = DEFAULT_COLLISION_PAIRS) {
  if (!collisionPairs || !a || !b) return false;
  const key = makePairKey(a, b);
  if (collisionPairs instanceof Set) {
    return collisionPairs.has(key);
  }
  if (Array.isArray(collisionPairs)) {
    for (const entry of collisionPairs) {
      if (typeof entry === 'string') {
        if (entry === key) return true;
        const parts = entry.split(/[|:<>\s]+/).filter(Boolean);
        if (parts.length === 2 && makePairKey(parts[0], parts[1]) === key) return true;
      } else if (Array.isArray(entry) && entry.length === 2) {
        if (makePairKey(normalizeSearchText(entry[0]), normalizeSearchText(entry[1])) === key) return true;
      }
    }
  }
  return false;
}

function setHasToken(setLike, tok) {
  if (!setLike || !tok) return false;
  if (setLike instanceof Set || setLike instanceof Map) return setLike.has(tok);
  if (Array.isArray(setLike)) return setLike.includes(tok);
  return false;
}

function getOrthoVariants(word) {
  if (!word || word.length < 7) return [word];
  const m = word.match(AQUA_PREFIX_RE);
  if (!m) return [word];
  const rest = m[2];
  if (rest.length < 3) return [word];
  const out = [word];
  for (const pref of AQUA_PREFIX_SIBLINGS) {
    if (pref !== m[1]) out.push(pref + rest);
  }
  return out;
}

function buildVocabEntries(vocab) {
  const exactMap = new Map();
  const canonicalSet = new Set();
  if (!vocab) return { exactMap, canonicalSet };

  if (vocab instanceof Map) {
    for (const [k, v] of vocab.entries()) {
      const nk = normalizeSearchText(k);
      const nv = normalizeSearchText(v || k);
      if (!nk || !nv || nk.includes(' ')) continue;
      exactMap.set(nk, nv);
      canonicalSet.add(nv);
    }
  } else if (typeof vocab[Symbol.iterator] === 'function') {
    for (const item of vocab) {
      const n = normalizeSearchText(item);
      if (!n || n.includes(' ')) continue;
      exactMap.set(n, n);
      canonicalSet.add(n);
    }
  }
  return { exactMap, canonicalSet };
}

function scorePairForTier(tok, variant, tokLen, tokPhon, maxDistOverride) {
  const maxDamerau = maxDistOverride != null
    ? Math.max(1, Math.ceil(maxDistOverride))
    : (tokLen >= 8 ? 3 : 2);
  const maxWeighted = maxDistOverride != null
    ? maxDistOverride + 0.5
    : (tokLen >= 8 ? 2.2 : 1.6);

  const d = damerauLevenshtein(tok, variant, maxDamerau);
  const w = weightedEditDistance(tok, variant, maxWeighted);
  const samePhon = tokPhon.length >= 4 && tokPhon === brPhoneticKey(variant);

  let accepted = false;
  if (maxDistOverride != null) {
    accepted = d <= maxDistOverride || w <= maxDistOverride + EDIT_EPS;
  } else if (tokLen === 4) {
    accepted = d <= 1 || w <= 1.0 + EDIT_EPS;
  } else if (tokLen <= 7) {
    accepted = w <= 1.3 + EDIT_EPS || d <= 1 || (d <= 2 && samePhon);
  } else {
    accepted = d <= 2 || w <= 1.9 + EDIT_EPS || (d <= 3 && samePhon);
  }

  return { accepted, d, w, samePhon };
}

function resolveFuzzyToken(rawTok, vocab, opts = {}) {
  const tok = normalizeSearchText(rawTok);
  if (!tok || tok.includes(' ') || !/^[a-z0-9]+$/.test(tok)) return null;

  const {
    allowFirstCharMismatch = true,
    allowLen3Alias = true,
    allowAnyShortAlias = false,
    protectedExactSet = null,
    oomSet = null,
    collisionPairs = DEFAULT_COLLISION_PAIRS,
    maxDistOverride = null
  } = opts || {};

  const { exactMap, canonicalSet } = buildVocabEntries(vocab);

  // Exact match in vocab always returns its canonical entry with no rewrite
  if (exactMap.has(tok)) return exactMap.get(tok);

  // Never fuzz numbers, sizes, units, or gas cylinder codes
  if (NUMERIC_OR_UNIT_TOKEN_RE.test(tok)) return null;

  // Protected exact words & out-of-menu words must never be overwritten
  if (POLARITY_TOKENS.has(tok)) return null;
  if (COMMON_PT_PROTECTED_WORDS.has(tok)) return null;
  if (protectedExactSet && setHasToken(protectedExactSet, tok)) return null;
  if (oomSet && setHasToken(oomSet, tok)) return null;

  // Short token alias lookup (ZERO free edit-1 fuzzy on <=3-char tokens)
  if (tok.length <= 3) {
    if (allowLen3Alias && Object.prototype.hasOwnProperty.call(SHORT_SAFE_ALIASES, tok)) {
      const target = SHORT_SAFE_ALIASES[tok];
      if (allowAnyShortAlias || canonicalSet.has(target) || exactMap.has(target)) {
        return exactMap.get(target) || target;
      }
    }
    return null;
  }

  if (tok.length === 4 && Object.prototype.hasOwnProperty.call(SHORT_SAFE_ALIASES, tok)) {
    const target = SHORT_SAFE_ALIASES[tok];
    if (allowAnyShortAlias || canonicalSet.has(target) || exactMap.has(target)) {
      return exactMap.get(target) || target;
    }
  }

  if (maxDistOverride != null && maxDistOverride <= 0) return null;

  const tokPhon = brPhoneticKey(tok);
  const bestByCanon = new Map();

  for (const [cand, canon] of exactMap.entries()) {
    if (cand.length < 4 || NUMERIC_OR_UNIT_TOKEN_RE.test(cand)) continue;
    if (Math.abs(tok.length - cand.length) > 3) continue;
    if (isCollisionPair(tok, cand, collisionPairs) || isCollisionPair(tok, canon, collisionPairs)) continue;
    if (!allowFirstCharMismatch && tok[0] !== cand[0]) continue;

    const variants = getOrthoVariants(cand);
    for (const variant of variants) {
      if (Math.abs(tok.length - variant.length) > 3) continue;
      if (!allowFirstCharMismatch && tok[0] !== variant[0]) continue;

      const scored = scorePairForTier(tok, variant, tok.length, tokPhon, maxDistOverride);
      if (!scored.accepted) continue;

      const prev = bestByCanon.get(canon);
      if (
        !prev ||
        scored.w < prev.w - EDIT_EPS ||
        (Math.abs(scored.w - prev.w) <= EDIT_EPS && (scored.samePhon && !prev.samePhon)) ||
        (Math.abs(scored.w - prev.w) <= EDIT_EPS && scored.samePhon === prev.samePhon && scored.d < prev.d)
      ) {
        bestByCanon.set(canon, { canon, ...scored });
      }
    }
  }

  if (bestByCanon.size === 0) return null;
  if (bestByCanon.size === 1) return bestByCanon.values().next().value.canon;

  const ranked = Array.from(bestByCanon.values()).sort((x, y) => {
    if (Math.abs(x.w - y.w) > EDIT_EPS) return x.w - y.w;
    if (x.samePhon !== y.samePhon) return x.samePhon ? -1 : 1;
    return x.d - y.d;
  });

  const best = ranked[0];
  const second = ranked[1];

  // Require a unique winning target (strict guard for len===4 and margin guard for longer tokens)
  if (tok.length === 4) {
    if (second.d <= 1 || second.w - best.w < 0.15 - EDIT_EPS) return null;
  } else if (second.w - best.w < 0.15 - EDIT_EPS) {
    return null;
  }

  return best.canon;
}

function evaluateFuzzyPair(a, b, opts = {}) {
  const na = normalizeSearchText(a);
  const nb = normalizeSearchText(b);
  if (!na || !nb || na.includes(' ') || nb.includes(' ')) {
    return { match: false, score: 0, d: Infinity, w: Infinity, samePhon: false };
  }
  if (na === nb) {
    return { match: true, score: 1, d: 0, w: 0, samePhon: true };
  }

  const {
    allowFirstCharMismatch = true,
    allowLen3Alias = true,
    protectExact = true,
    protectedExactSet = null,
    oomSet = null,
    collisionPairs = DEFAULT_COLLISION_PAIRS,
    maxDistOverride = null
  } = opts || {};

  if (isCollisionPair(na, nb, collisionPairs)) {
    return { match: false, score: 0, d: Infinity, w: Infinity, samePhon: false };
  }

  if (NUMERIC_OR_UNIT_TOKEN_RE.test(na) || NUMERIC_OR_UNIT_TOKEN_RE.test(nb)) {
    return { match: false, score: 0, d: Infinity, w: Infinity, samePhon: false };
  }

  if (allowLen3Alias) {
    if (SHORT_SAFE_ALIASES[na] === nb || SHORT_SAFE_ALIASES[nb] === na) {
      return { match: true, score: 0.92, d: 1, w: 0.5, samePhon: brPhoneticKey(na) === brPhoneticKey(nb) };
    }
  }

  if (na.length <= 3 || nb.length <= 3) {
    return { match: false, score: 0, d: Infinity, w: Infinity, samePhon: false };
  }

  if (protectExact) {
    const aPol = POLARITY_TOKENS.has(na);
    const bPol = POLARITY_TOKENS.has(nb);
    const aProt = COMMON_PT_PROTECTED_WORDS.has(na);
    const bProt = COMMON_PT_PROTECTED_WORDS.has(nb);
    // Two polarity/protected exact words must never match each other
    if ((aPol || aProt) && (bPol || bProt)) {
      return { match: false, score: 0, d: Infinity, w: Infinity, samePhon: false };
    }
    // Never fuzz <=4-char polarity/protected words (e.g. zero, lata, cola, copa, suco, gelo)
    if ((aPol && na.length <= 4) || (bPol && nb.length <= 4)) {
      return { match: false, score: 0, d: Infinity, w: Infinity, samePhon: false };
    }
    if ((aProt && na.length <= 4) || (bProt && nb.length <= 4)) {
      return { match: false, score: 0, d: Infinity, w: Infinity, samePhon: false };
    }
    // Block exact common PT words >=5 chars (e.g. santa, verde, preta, prata, vinho, sabor)
    // while allowing genuine typos of >=5-char attribute tokens (e.g. asucar<->acucar)
    if (aProt || bProt) {
      return { match: false, score: 0, d: Infinity, w: Infinity, samePhon: false };
    }
  }
  if (protectedExactSet && (setHasToken(protectedExactSet, na) || setHasToken(protectedExactSet, nb))) {
    return { match: false, score: 0, d: Infinity, w: Infinity, samePhon: false };
  }
  if (oomSet && (setHasToken(oomSet, na) || setHasToken(oomSet, nb))) {
    return { match: false, score: 0, d: Infinity, w: Infinity, samePhon: false };
  }

  if (!allowFirstCharMismatch && na[0] !== nb[0]) {
    return { match: false, score: 0, d: Infinity, w: Infinity, samePhon: false };
  }
  if (maxDistOverride != null && maxDistOverride <= 0) {
    return { match: false, score: 0, d: Infinity, w: Infinity, samePhon: false };
  }
  if (Math.abs(na.length - nb.length) > 3) {
    return { match: false, score: 0, d: Infinity, w: Infinity, samePhon: false };
  }

  const tierLen = Math.max(na.length, nb.length);
  const phonA = brPhoneticKey(na);
  const variantsB = getOrthoVariants(nb);
  let best = null;

  for (const variant of variantsB) {
    if (Math.abs(na.length - variant.length) > 3) continue;
    const scored = scorePairForTier(na, variant, tierLen, phonA, maxDistOverride);
    if (!scored.accepted) continue;
    if (!best || scored.w < best.w - EDIT_EPS || (Math.abs(scored.w - best.w) <= EDIT_EPS && scored.d < best.d)) {
      best = scored;
    }
  }

  if (!best) return { match: false, score: 0, d: Infinity, w: Infinity, samePhon: false };
  const score = Math.round(Math.max(0.01, 1 - best.w / (tierLen + 1)) * 1000) / 1000;
  return { match: true, score, d: best.d, w: best.w, samePhon: best.samePhon };
}

function fuzzyTokenMatch(a, b, opts = {}) {
  return evaluateFuzzyPair(a, b, opts).match;
}

function fuzzyTokenScore(a, b, opts = {}) {
  return evaluateFuzzyPair(a, b, opts).score;
}

function hasEmojiForbidden(dontRules = '') {
  const raw = String(dontRules || '');
  if (!raw.trim()) return false;
  return raw
    .split(/[\r\n.;]+/)
    .some(clause => {
      const norm = normalizeSearchText(clause);
      return Boolean(norm) && /\b(nao|n|sem|nunca|evit\w*|proibid\w*|zero|jamais)\b.{0,30}\bemoj/.test(norm);
    });
}

function stripEmojisPreserveLines(text = '') {
  return String(text || '')
    .replace(/[\p{Extended_Pictographic}\uFE0F\u200D]+/gu, '')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/ +\n/g, '\n')
    .replace(/\n +/g, '\n')
    .trim();
}

function normalizeBrLocalDigits(raw = '') {
  const str = String(raw || '').trim();
  if (!str) return '';
  const withoutDomain = str.includes('@') ? str.split('@')[0].split(':')[0] : str;
  let d = withoutDomain.replace(/\D/g, '');
  if (!d) return '';
  // Strip country code 55 for standard BR numbers (12 = 55+DDD+8, 13 = 55+DDD+9)
  if ((d.length === 12 || d.length === 13) && d.startsWith('55')) {
    d = d.slice(2);
  }
  // Strip single trunk prefix 0 before DDD (11 = 0+DDD+8, 12 = 0+DDD+9)
  if ((d.length === 11 || d.length === 12) && d.startsWith('0')) {
    d = d.slice(1);
  }
  return d;
}

function phonesMatchBR(a = '', b = '', opts = {}) {
  const rawA = String(a || '').trim();
  const rawB = String(b || '').trim();
  if (!rawA || !rawB) return false;
  if (rawA.toLowerCase().endsWith('@lid') || rawB.toLowerCase().endsWith('@lid')) return false;

  const { allowLocal89 = false } = opts || {};
  const da = normalizeBrLocalDigits(rawA);
  const db = normalizeBrLocalDigits(rawB);
  if (!da || !db) return false;

  // By default require DDD + local subscriber number (>= 10 digits)
  if (da.length < 10 || db.length < 10) {
    if (!allowLocal89) return false;
    if (da.length < 8 || db.length < 8) return false;
    if (da === db) return true;
    // Allow 9th-digit tolerance ONLY when both are bare local 8- or 9-digit numbers
    if ((da.length === 8 || da.length === 9) && (db.length === 8 || db.length === 9)) {
      if (da.length === 9 && da[0] === '9' && db.length === 8) return da.slice(1) === db;
      if (db.length === 9 && db[0] === '9' && da.length === 8) return db.slice(1) === da;
    }
    return false;
  }

  if (da === db) return true;

  // Both have DDD + subscriber (10 or 11 digits): DDD must match strictly, tolerate BR 9th digit
  const aHasDdd = da.length === 10 || da.length === 11;
  const bHasDdd = db.length === 10 || db.length === 11;
  if (aHasDdd && bHasDdd) {
    if (da.slice(0, 2) !== db.slice(0, 2)) return false;
    const subA = da.slice(2);
    const subB = db.slice(2);
    if (subA === subB) return true;
    if (subA.length === 9 && subA[0] === '9' && subB.length === 8) return subA.slice(1) === subB;
    if (subB.length === 9 && subB[0] === '9' && subA.length === 8) return subB.slice(1) === subA;
    return false;
  }

  return false;
}

const GROUPED_PHOTO_PROMISE_RE = /foto de cada item|cada op[cç][aã]o|todas as fotos|em ordem logo abaixo|a foto de cada/i;

function stripInternalProductIds(text = '') {
  return String(text || '')
    .replace(/\s*\(\s*ID\s*:\s*[a-zA-Z0-9_-]+\s*\)/gi, '')
    .replace(/\s*\[\s*ID\s*:\s*[a-zA-Z0-9_-]+\s*\]/gi, '')
    .replace(/\s*[-–—|•]?\s*\bID\s*:\s*(?:prod_[a-zA-Z0-9_-]+|[a-zA-Z0-9]+_[a-zA-Z0-9_-]+)\b/gi, '')
    .replace(/[ \t]*\(\s*prod_[a-zA-Z0-9_-]{6,}\s*\)/gi, '')
    .replace(/[ \t]*\[\s*prod_[a-zA-Z0-9_-]{6,}\s*\]/gi, '')
    .replace(/[ \t]*[-–—|•]?[ \t]*(?<![a-zA-Z0-9_/.-])prod_[a-zA-Z0-9_-]{6,}(?![a-zA-Z0-9_/-]|\.[a-zA-Z0-9])/gi, '')
    .replace(/[ \t]+\(\s*\)/g, '')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/ +\n/g, '\n')
    .replace(/\n +/g, '\n')
    .trim();
}

function normalizeWhatsAppFormatting(text = '') {
  const raw = String(text || '');
  if (!raw) return '';
  return raw
    .replace(/[\u202f\u00a0]/g, ' ')
    .replace(/(?<!\*)\*\*([^*\n]+?)\*\*(?!\*)/g, (full, inner) => {
      const trimmed = inner.trim();
      if (!trimmed) return full;
      const lead = inner.match(/^\s*/)[0];
      const trail = inner.match(/\s*$/)[0];
      return `${lead}*${trimmed}*${trail}`;
    });
}

const SAFE_NON_ERP_CODE_LINE_RE = /\b(?:pix|pedido|rastreio|retirada|verifica[cç][aã]o|confirma[cç][aã]o|seguran[cç]a|cupom|voucher|desconto|barras?|nota\s+fiscal|nf-?e?|#)\b/i;

function stripLeakedErpCodes(text = '') {
  const raw = String(text || '');
  if (!raw) return '';
  return raw
    .split(/\r?\n/)
    .map(line => {
      let out = line
        // Parenthesized/bracketed ERP codes: (código 1800), (Cód: 1800), [Cód. 1800]
        .replace(/[ \t]*\(\s*c[oó]d(?:igo)?\.?\s*[:.]?\s*(?!000201\d{4,})\d{1,8}\s*\)/gi, '')
        .replace(/[ \t]*\[\s*c[oó]d(?:igo)?\.?\s*[:.]?\s*(?!000201\d{4,})\d{1,8}\s*\]/gi, '')
        // Abbreviated "Cód." / "Cód:" / "Cod." ERP codes (not "#001", not "Cód. Pix")
        .replace(/[ \t]*[-–—|,;]?[ \t]*\bc[oó]d\.\s*(?!#|\s*pix\b)\d{1,8}\b/gi, '')
        .replace(/[ \t]*[-–—|,;]?[ \t]*\bc[oó]d\s*:\s*(?!#|\s*pix\b)(?!000201\d{4,})\d{1,8}\b/gi, '')
        .replace(/[ \t]*[-–—|,;][ \t]*\bc[oó]d\s+(?!#|\s*pix\b)\d{1,8}\b/gi, '');

      // Unparenthesized "código 1800" only on lines without Pix/pedido/rastreio/# context
      if (!SAFE_NON_ERP_CODE_LINE_RE.test(out)) {
        out = out
          .replace(/[ \t]*[-–—|,;]?[ \t]*\bc[oó]digo\s*[:.]?\s*(?!#)(?!000201\d{4,})\d{1,6}\b/gi, '');
      }

      // Clean up dangling separators, empty parens, and punctuation spacing
      return out
        .replace(/[ \t]+\(\s*\)/g, '')
        .replace(/[ \t]+\[\s*\]/g, '')
        .replace(/[ \t]+([.,;:!?])/g, '$1')
        .replace(/([-–—|])[ \t]+([-–—|])/g, '$1')
        .replace(/[ \t]+[-–—|][ \t]*$/g, '')
        .replace(/[ \t]{2,}/g, ' ')
        .replace(/[ \t]+$/g, '');
    })
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

module.exports = {
  normalizeSearchText,
  splitGluedTokens,
  QWERTY_NEIGHBORS,
  weightedEditDistance,
  damerauLevenshtein,
  brPhoneticKey,
  brLoosePhoneticKey,
  DEFAULT_COLLISION_PAIRS,
  SHORT_SAFE_ALIASES,
  POLARITY_TOKENS,
  COMMON_PT_PROTECTED_WORDS,
  isCollisionPair,
  resolveFuzzyToken,
  fuzzyTokenMatch,
  fuzzyTokenScore,
  hasEmojiForbidden,
  phonesMatchBR,
  GROUPED_PHOTO_PROMISE_RE,
  stripInternalProductIds,
  normalizeWhatsAppFormatting,
  stripLeakedErpCodes,
  stripEmojisPreserveLines
};
