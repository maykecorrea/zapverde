'use strict';

/**
 * Pure, zero-network catalog search, intent classification, strict retrieval,
 * photo/card validation, and deterministic fallback reply builder.
 */

const {
  normalizeSearchText,
  splitGluedTokens,
  resolveFuzzyToken,
  POLARITY_TOKENS,
  COMMON_PT_PROTECTED_WORDS,
  hasEmojiForbidden
} = require('./textMatcher');

function isInternalCodeOnlyDesc(desc = '') {
  const s = String(desc || '').trim();
  if (!s) return true;
  return /^(?:C[oó]d(?:igo)?:\s*\d+(?:\s*\|\s*EAN:\s*[\dA-Za-z-]+)?)$/i.test(s);
}

function getSearchableProductDescription(product) {
  const raw = String(product?.description || '').trim();
  if (!raw || isInternalCodeOnlyDesc(raw)) return '';
  return raw
    .replace(/\bC[oó]d(?:igo)?:\s*[\dA-Za-z-]+/gi, ' ')
    .replace(/\bEAN:\s*[\dA-Za-z-]+/gi, ' ')
    .replace(/\b(?:valor\s+[àa]\s+vista|cr[eé]dito|d[eé]bito|pix|r\$)[^.\n]*/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function getProductSearchText(product) {
  const name = String(product?.name || '');
  const cat = String(product?.category || '');
  const desc = getSearchableProductDescription(product);
  return desc ? `${name} ${cat} ${desc}` : `${name} ${cat}`;
}

function tokenMatchesWordOrPrefix(pToks, pSet, dt) {
  if (!dt) return false;
  if (pSet.has(dt)) return true;
  // Word-boundary prefix match only for >=5-char non-protected tokens (never "copa" -> "copagas"!)
  if (dt.length >= 5 && !COMMON_PT_PROTECTED_WORDS.has(dt) && !POLARITY_TOKENS.has(dt)) {
    return pToks.some(pt => pt.length > dt.length && pt.startsWith(dt));
  }
  return false;
}

function parseMoneyVal(val = '') {
  const cleaned = String(val || '')
    .replace(/[^\d,.-]/g, '')
    .replace(/\.(?=\d{3}(?:[,.]|$))/g, '')
    .replace(',', '.');
  const num = parseFloat(cleaned);
  return Number.isFinite(num) && num > 0 ? num : 0;
}

const MULTI_WORD_CANONICAL_RULES = [
  [/\bcoca[\s-]+cola\b/g, 'coca cola'],
  [/\bcoxa\s+cola\b/g, 'coca cola'],
  [/\bcocacola\b/g, 'coca cola'],
  [/\bcocas[\s-]+colas\b/g, 'coca cola'],
  [/\b(?:long|logn|lnog|log|lon)[\s-]*(?:necks?|nek|ncek)\b/g, 'long neck'],
  [/\bred[\s-]*bulls?\b/g, 'red bull'],
  [/\bdel[\s-]*valles?\b/g, 'del valle'],
  [/\bstella[\s-]*artois\b/g, 'stella artois'],
  [/\bduplo[\s-]*malte\b/g, 'duplo malte'],
  [/\bpuro[\s-]*malte\b/g, 'puro malte'],
  [/\bsub[\s-]*zero\b/g, 'subzero'],
  [/\b0[.,]0\s*%?\b/g, 'zero'],
  [/\b(?:sem|sen|sm)[\s-]+(?:acucares?|as+ucar|asukar|acuca)\b/g, 'sem acucar'],
  [/\b(?:sem|sen|sm)[\s-]+(?:alco+l|alcoo)\b/g, 'sem alcool'],
  [/\b(?:c|cm)\s*\/\s*g(?:a[sz]|sa|s)?\b/g, 'com gas'],
  [/\b(?:s|sm)\s*\/\s*g(?:a[sz]|sa|s)?\b/g, 'sem gas'],
  [/\b(?:com|con|cm|c)\s+g(?:a[sz]|sa|s)\b/g, 'com gas'],
  [/\b(?:sem|sen|sm|s)\s+g(?:a[sz]|sa|s)\b/g, 'sem gas'],
  [/\b(?:s|sm)\s*\/\s*(?:acucares?|as+ucar|asukar|acuca)\b/g, 'sem acucar'],
  [/\b(?:s|sm)\s*\/\s*(?:alco+l|alcoo)\b/g, 'sem alcool'],
  [/\bdx\s+quieto\b/g, 'deixa quieto'],
  [/\brefri(?:gerantes?)?\b/g, 'refrigerante'],
  [/\bguarana\s+antartica\b/g, 'guarana antarctica'],
  [/\b(?:acqua|aqua|acua|agua)[\s-]+vitas?\b/g, 'aquavita'],
  [/\b(?:acqua|aqua|acua|agua)[\s-]+tubas?\b/g, 'aquatuba'],
  [/\b(?:acqua|aqua|acua|agua)[\s-]+novas?\b/g, 'acquanova'],
  [/\bvan[\s-]+aguas?\b/g, 'vanagua'],
  [/\bultra[\s-]+ga[sz]\b/g, 'ultragaz'],
  [/\bliqui[\s-]+ga[sz]\b/g, 'liquigas'],
  [/\bcopa[\s-]+ga[sz]\b/g, 'copagas'],
  [/\bconsi[\s-]+ga[sz]\b/g, 'consigaz'],
  [/\bsanta[\s-]+in[ei][sz]\b/g, 'santa ines'],
  [/\bagua\s+de\s+coco\b/g, 'agua de coco'],
  [/\bgelo\s+de\s+coco\b/g, 'gelo de coco'],
  [/\bskol\s+beats\b/g, 'skol beats']
];

const TOKEN_CANON_MAP = {
  // Coca-Cola
  cooca: 'coca',
  cocas: 'coca',
  coquinha: 'coca',
  coquinhas: 'coca',
  koquinha: 'coca',
  coquinh: 'coca',
  coca: 'coca',
  coka: 'coca',
  cokas: 'coca',
  cokinha: 'coca',
  koka: 'coca',
  kokas: 'coca',
  cocaa: 'coca',
  coc: 'coca',
  coa: 'coca',
  oca: 'coca',
  ocac: 'coca',
  colas: 'cola',
  colaa: 'cola',
  colaz: 'cola',
  // Fanta
  fantas: 'fanta',
  famtas: 'fanta',
  fantaa: 'fanta',
  fant: 'fanta',
  fata: 'fanta',
  fnata: 'fanta',
  fnt: 'fanta',
  // Guaraná
  guaranas: 'guarana',
  guaraninha: 'guarana',
  guaranah: 'guarana',
  guaranna: 'guarana',
  guaranaa: 'guarana',
  gurarana: 'guarana',
  garana: 'guarana',
  guaran: 'guarana',
  guarna: 'guarana',
  // Antarctica
  antartica: 'antarctica',
  anatartica: 'antarctica',
  antartic: 'antarctica',
  antartika: 'antarctica',
  antarctika: 'antarctica',
  antarticas: 'antarctica',
  antarcticas: 'antarctica',
  antaticas: 'antarctica',
  antatrtica: 'antarctica',
  antatrica: 'antarctica',
  antactica: 'antarctica',
  antarticca: 'antarctica',
  antartida: 'antarctica',
  // Heineken
  heineke: 'heineken',
  heinekem: 'heineken',
  heinek: 'heineken',
  heneiken: 'heineken',
  heneken: 'heineken',
  heinekn: 'heineken',
  heinekin: 'heineken',
  hiinikin: 'heineken',
  heinken: 'heineken',
  heinkem: 'heineken',
  heinekein: 'heineken',
  heinekens: 'heineken',
  heiniken: 'heineken',
  heinikem: 'heineken',
  hineken: 'heineken',
  eineken: 'heineken',
  einken: 'heineken',
  aineken: 'heineken',
  hayneken: 'heineken',
  heinekken: 'heineken',
  raineken: 'heineken',
  // Brahma
  brama: 'brahma',
  bramas: 'brahma',
  brahmas: 'brahma',
  brahama: 'brahma',
  brahna: 'brahma',
  bramha: 'brahma',
  brma: 'brahma',
  bramma: 'brahma',
  brahamma: 'brahma',
  brhama: 'brahma',
  // Skol
  skols: 'skol',
  skoll: 'skol',
  skool: 'skol',
  sko: 'skol',
  skl: 'skol',
  scul: 'skol',
  escul: 'skol',
  escol: 'skol',
  iscol: 'skol',
  eskol: 'skol',
  scol: 'skol',
  // Amstel
  amstels: 'amstel',
  amstell: 'amstel',
  amestel: 'amstel',
  amstle: 'amstel',
  anstel: 'amstel',
  amste: 'amstel',
  // Ecobier
  ecobiers: 'ecobier',
  ecober: 'ecobier',
  ecobir: 'ecobier',
  ecobia: 'ecobier',
  ecobiar: 'ecobier',
  ecobear: 'ecobier',
  ekobier: 'ecobier',
  ekobir: 'ecobier',
  // Kaiser
  kaisers: 'kaiser',
  kizer: 'kaiser',
  keiser: 'kaiser',
  kaizer: 'kaiser',
  kaizr: 'kaiser',
  caiser: 'kaiser',
  // Categories & generics
  cervejas: 'cerveja',
  cervaja: 'cerveja',
  cervajas: 'cerveja',
  cerveija: 'cerveja',
  cervejaa: 'cerveja',
  cereveja: 'cerveja',
  cerevejas: 'cerveja',
  ceveja: 'cerveja',
  creveja: 'cerveja',
  crveja: 'cerveja',
  cerv: 'cerveja',
  ceva: 'cerveja',
  cevas: 'cerveja',
  cervejinha: 'cerveja',
  cerva: 'cerveja',
  cervas: 'cerveja',
  serbeza: 'cerveja',
  breja: 'cerveja',
  brejas: 'cerveja',
  xopp: 'chopp',
  geladas: 'gelada',
  geladinha: 'gelada',
  geladinhas: 'gelada',
  jelada: 'gelada',
  refris: 'refrigerante',
  refri: 'refrigerante',
  refrig: 'refrigerante',
  refrij: 'refrigerante',
  refrigerantes: 'refrigerante',
  refrijerante: 'refrigerante',
  refrijerantes: 'refrigerante',
  refrigrante: 'refrigerante',
  refrgerante: 'refrigerante',
  refrigernate: 'refrigerante',
  refrigerant: 'refrigerante',
  refigrante: 'refrigerante',
  aguas: 'agua',
  agu: 'agua',
  gua: 'agua',
  aga: 'agua',
  agau: 'agua',
  augua: 'agua',
  aguaa: 'agua',
  aguinha: 'agua',
  aguinhas: 'agua',
  cristal: 'crystal',
  cristau: 'crystal',
  krystal: 'crystal',
  crystals: 'crystal',
  crysta: 'crystal',
  crystais: 'crystal',
  levisma: 'levissima',
  levissimas: 'levissima',
  levisima: 'levissima',
  levissma: 'levissima',
  levisim: 'levissima',
  bonafon: 'bonafont',
  bonafonts: 'bonafont',
  bonafonte: 'bonafont',
  bonafnt: 'bonafont',
  bonafonnt: 'bonafont',
  acua: 'acqua',
  minerais: 'mineral',
  mineal: 'mineral',
  minreal: 'mineral',
  minerla: 'mineral',
  alcol: 'alcool',
  alcoo: 'alcool',
  alcoois: 'alcool',
  beeats: 'beats',
  beat: 'beats',
  bets: 'beats',
  slek: 'sleek',
  hoertela: 'hortela',
  galoes: 'galao',
  galaos: 'galao',
  gal: 'galao',
  garrafoes: 'garrafao',
  gases: 'gas',
  gaz: 'gas',
  gazes: 'gas',
  gasz: 'gas',
  gsa: 'gas',
  ags: 'gas',
  butijao: 'botijao',
  botijoes: 'botijao',
  botijoesz: 'botijao',
  liquigaz: 'liquigas',
  ultragas: 'ultragaz',
  copagaz: 'copagas',
  consigas: 'consigaz',
  // Formats & attributes
  latas: 'lata',
  lta: 'lata',
  lat: 'lata',
  latinha: 'lata',
  latinhas: 'lata',
  latoes: 'latao',
  lataos: 'latao',
  ltao: 'latao',
  ltaos: 'latao',
  laton: 'latao',
  latam: 'latao',
  lato: 'latao',
  litroes: 'litrao',
  litraos: 'litrao',
  litao: 'litrao',
  litra: 'litrao',
  litros: 'litro',
  litroz: 'litro',
  lito: 'litro',
  litos: 'litro',
  lts: 'litro',
  retornaveis: 'retornavel',
  retonaveis: 'retornavel',
  retonavel: 'retornavel',
  retornavels: 'retornavel',
  retornav: 'retornavel',
  retornave: 'retornavel',
  retorn: 'retornavel',
  descartaveis: 'descartavel',
  descartav: 'descartavel',
  descartave: 'descartavel',
  descatavel: 'descartavel',
  descart: 'descartavel',
  garrafas: 'garrafa',
  garraf: 'garrafa',
  garrafinha: 'garrafa',
  grf: 'garrafa',
  barris: 'barril',
  barrils: 'barril',
  packs: 'pack',
  pck: 'pack',
  pak: 'pack',
  pac: 'pack',
  fardos: 'fardo',
  fardinho: 'fardo',
  caixas: 'caixa',
  caixinha: 'caixa',
  engradados: 'engradado',
  engrad: 'engradado',
  nek: 'neck',
  vdr: 'vidro',
  zeros: 'zero',
  zro: 'zero',
  zer: 'zero',
  zreo: 'zero',
  acucares: 'acucar',
  asukar: 'acucar',
  asuca: 'acucar',
  pratas: 'prata',
  azuis: 'azul',
  verdes: 'verde',
  douradas: 'dourada',
  sabores: 'sabor',
  uvas: 'uva',
  laranjas: 'laranja',
  limoes: 'limao',
  unidades: 'unidade',
  // Store / payment / media / BR WhatsApp abbreviations
  brata: 'barata',
  barta: 'barata',
  vce: 'voce',
  hoj: 'hoje',
  aqu: 'aqui',
  agra: 'agora',
  horarios: 'horario',
  enderecos: 'endereco',
  telefones: 'telefone',
  numeros: 'numero',
  convenios: 'convenio',
  convenho: 'convenio',
  conveinio: 'convenio',
  conveino: 'convenio',
  conveno: 'convenio',
  conv: 'convenio',
  piks: 'pix',
  pisc: 'pix',
  piquis: 'pix',
  pics: 'pix',
  pyx: 'pix',
  piz: 'pix',
  px: 'pix',
  dinhero: 'dinheiro',
  dinherio: 'dinheiro',
  dinhro: 'dinheiro',
  dindin: 'dinheiro',
  cartoes: 'cartao',
  carto: 'cartao',
  cartam: 'cartao',
  crdito: 'credito',
  dbto: 'debito',
  descto: 'desconto',
  troc: 'troco',
  pco: 'preco',
  vlr: 'valor',
  qto: 'quanto',
  qtos: 'quanto',
  qta: 'quanto',
  qnt: 'quanto',
  qnto: 'quanto',
  qntos: 'quanto',
  qnta: 'quanto',
  qntas: 'quanto',
  kto: 'quanto',
  qro: 'quero',
  kero: 'quero',
  qria: 'queria',
  kr: 'quer',
  fexa: 'fecha',
  cnsela: 'cancela',
  pque: 'porque',
  porq: 'porque',
  kd: 'cade',
  ft: 'foto',
  fto: 'foto',
  fots: 'foto',
  fotoo: 'foto',
  ftoo: 'foto',
  fotos: 'foto',
  imagens: 'imagem',
  // Out-of-menu brand typos & plurals
  bud: 'budweiser',
  budwiser: 'budweiser',
  budweizer: 'budweiser',
  badweiser: 'budweiser',
  budwaiser: 'budweiser',
  budweisers: 'budweiser',
  pepsis: 'pepsi',
  pespi: 'pepsi',
  pepsy: 'pepsi',
  sprites: 'sprite',
  sprit: 'sprite',
  esprite: 'sprite',
  fruco: 'frucco',
  frucos: 'frucco',
  fruccos: 'frucco',
  fruko: 'frucco',
  schins: 'schin',
  schim: 'schin',
  xschin: 'schin',
  skyn: 'schin',
  stela: 'stella',
  stellas: 'stella',
  coronas: 'corona',
  coronita: 'corona',
  spatens: 'spaten',
  espaten: 'spaten',
  originais: 'original',
  monsters: 'monster',
  smirnof: 'smirnoff',
  esmirnof: 'smirnoff',
  esmirnoff: 'smirnoff',
  corotes: 'corote',
  korote: 'corote',
  carvoes: 'carvao',
  carvo: 'carvao',
  carvaos: 'carvao',
  gelos: 'gelo',
  cigarros: 'cigarro',
  sedas: 'seda',
  isqueiros: 'isqueiro',
  energeticos: 'energetico',
  enrgetico: 'energetico',
  energtico: 'energetico',
  energ: 'energetico',
  bali: 'bally',
  baly: 'bally',
  ballys: 'bally',
  balle: 'bally',
  dollys: 'dolly',
  doli: 'dolly',
  dollynho: 'dolly',
  tubainas: 'tubaina',
  sukitas: 'sukita',
  itubainas: 'itubaina',
  eisnbahn: 'eisenbahn',
  eisenban: 'eisenbahn',
  eisenbhan: 'eisenbahn',
  eisenbhahn: 'eisenbahn',
  eisenbahns: 'eisenbahn',
  itaipavas: 'itaipava',
  itaipva: 'itaipava',
  devassas: 'devassa',
  devasa: 'devassa',
  bohemias: 'bohemia',
  boemia: 'bohemia',
  petras: 'petra',
  shweppes: 'schweppes',
  schwepes: 'schweppes',
  gatorades: 'gatorade',
  sucos: 'suco',
  vinhos: 'vinho',
  whiskys: 'whisky',
  whiskies: 'whisky',
  whiski: 'whisky',
  uisque: 'whisky',
  uisk: 'whisky',
  vodkas: 'vodka',
  vodca: 'vodka',
  vodcas: 'vodka',
  cachacas: 'cachaca',
  pinga: 'cachaca',
  pingas: 'cachaca',
  gins: 'gin',
  tequilas: 'tequila',
  imperios: 'imperio',
  becks: 'becks',
  beck: 'becks',
  h2o: 'h2oh',
  todynho: 'toddynho',
  todinho: 'toddynho',
  redbull: 'red bull',
  aquavitas: 'aquavita',
  aguavita: 'aquavita',
  aguavitas: 'aquavita',
  acquavita: 'aquavita',
  acquavitas: 'aquavita',
  acuavita: 'aquavita',
  aquavta: 'aquavita',
  aquavit: 'aquavita',
  acqvita: 'aquavita',
  acquatuba: 'aquatuba',
  acquatubas: 'aquatuba',
  aquatubas: 'aquatuba',
  acuatuba: 'aquatuba',
  aguatuba: 'aquatuba',
  aquatub: 'aquatuba',
  acqutuba: 'aquatuba',
  acquanova: 'acquanova',
  acquanovas: 'acquanova',
  aquanova: 'acquanova',
  indaia: 'indaia',
  indai: 'indaia',
  indaias: 'indaia',
  indaya: 'indaia',
  saboraki: 'saboraki',
  saborakis: 'saboraki',
  saboraqui: 'saboraki',
  saborak: 'saboraki',
  saboraky: 'saboraki',
  levity: 'levity',
  levitys: 'levity',
  leviti: 'levity',
  levit: 'levity',
  levitty: 'levity',
  petropolitana: 'petropolitana',
  petropolitanas: 'petropolitana',
  petropolitna: 'petropolitana',
  petropolita: 'petropolitana',
  petropolit: 'petropolitana',
  minalba: 'minalba',
  minalbas: 'minalba',
  minalbe: 'minalba',
  minalb: 'minalba',
  minalva: 'minalba',
  minauva: 'minalba',
  minalice: 'minalice',
  minalices: 'minalice',
  minalic: 'minalice',
  yanni: 'yanni',
  yannis: 'yanni',
  yani: 'yanni',
  yany: 'yanni',
  ianni: 'yanni',
  yann: 'yanni',
  vanagua: 'vanagua',
  vanaguas: 'vanagua',
  vanagu: 'vanagua',
  vanag: 'vanagua',
  vanagau: 'vanagua',
  vanagwa: 'vanagua',
  ibira: 'ibira',
  ibiras: 'ibira',
  ibiraa: 'ibira',
  aragua: 'aragua',
  araguas: 'aragua',
  pompeia: 'pompeia',
  pompeias: 'pompeia',
  talisma: 'talisma',
  talismas: 'talisma',
  acquissima: 'acquissima',
  acquissimas: 'acquissima',
  aquissima: 'acquissima',
  acquisima: 'acquissima'
};

const SPLIT_SEED_VOCAB = new Set([
  'tem', 'quero', 'queria', 'nao', 'sem', 'com', 'agua', 'mineral', 'natural',
  'galao', 'cerveja', 'refrigerante', 'refri', 'gas', 'coca', 'cola', 'fanta',
  'guarana', 'antarctica', 'heineken', 'skol', 'brahma', 'amstel', 'ecobier',
  'kaiser', 'aquavita', 'aquatuba', 'acquanova', 'vanagua', 'ibira', 'levity',
  'levissima', 'minalba', 'minalice', 'indaia', 'crystal', 'bonafont', 'saboraki',
  'petropolitana', 'yanni', 'aragua', 'pompeia', 'talisma', 'acquissima',
  'liquigas', 'ultragaz', 'copagas', 'consigaz', 'schin', 'petra', 'lata',
  'latao', 'litrao', 'long', 'neck', 'zero', 'acucar', 'alcool', 'garrafa',
  'retornavel', 'descartavel', 'barril', 'pack', 'fardo', 'caixa', 'engradado',
  'duplo', 'malte', 'puro', 'litro', 'litros', 'mais', 'menos', 'barata',
  'barato', 'cara', 'caro', 'tudo', 'junto', 'manda', 'envia', 'preco', 'valor',
  'horario', 'endereco', 'telefone', 'disponivel', 'obrigado', 'obrigada',
  'dinheiro', 'cartao', 'convenio', 'entrega', 'retirar', 'cancelar', 'pedido',
  'fechar', 'pagamento', 'debito', 'credito', 'desconto', 'troco', 'foto',
  'imagem', 'beats', 'senses', 'caipi', 'green', 'santa', 'prata', 'azul', 'rosa'
]);

function fastSplitGluedTokens(raw = '', splitVocab = null) {
  const s = String(raw || '');
  if (!s) return '';
  if (splitVocab && /[a-zA-ZÀ-ÿ]{7,}/.test(s)) {
    const low = s.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
    const longWords = low.match(/[a-z]{7,}/g);
    if (longWords && longWords.some(w => !splitVocab.has(w) && !Object.prototype.hasOwnProperty.call(TOKEN_CANON_MAP, w))) {
      return splitGluedTokens(s, splitVocab);
    }
  }
  return splitGluedTokens(s, null);
}

function preNormalizeSizes(raw = '', splitVocab = SPLIT_SEED_VOCAB) {
  const split = fastSplitGluedTokens(raw, splitVocab || SPLIT_SEED_VOCAB);
  return split
    // Audio transcription errors: "lito"/"litos" -> "litro"/"litros", spoken sizes
    .replace(/\b(?:1|um)\s+(?:l|lt|lts|litro|litros|lito|litos)\s+e\s+mei[oa]\b/g, '1.5l')
    .replace(/\b(?:2|dois)\s+(?:l|lt|lts|litro|litros|lito|litos)\s+e\s+mei[oa]\b/g, '2.5l')
    .replace(/\b(?:dois|duas)\s+(?:l|lt|lts|litro|litros|lito|litos)\b/g, '2l')
    .replace(/\b(?:um|uma)\s+(?:l|lt|lts|litro|litros|lito|litos)\b/g, '1l')
    .replace(/\bmeio\s+(?:l|lt|lts|litro|litros|lito|litos)\b/g, '500ml')
    .replace(/\b(?:lito|litos)\b/g, 'litro')
    // Convert "1,5 l" / "1.5l" / "2,5 lt" -> "1.5l" / "2.5l"
    .replace(/(\d+)[,.](\d+)\s*(ml|mls|l|lt|lts|litro|litros|kg|kgs|g|gr)\b/g, (_, a, b, unit) => {
      const u = normalizeUnit(unit);
      return `${a}.${b}${u}`;
    })
    // Convert "350 ml" / "2 litros" / "2 lt" / "13 kg" -> "350ml" / "2l" / "13kg"
    .replace(/\b(\d{1,4})\s*(ml|mls|l|lt|lts|litro|litros|kg|kgs|g|gr)\b/g, (_, num, unit) => {
      const u = normalizeUnit(unit);
      return `${num}${u}`;
    })
    // Gas cylinder aliases P13 / P45 / P20
    .replace(/\bp[\s-]?(13|20|45)\b/g, (_, num) => `${num}kg`);
}

function normalizeUnit(unit = '') {
  const u = String(unit || '').toLowerCase();
  if (u === 'ml' || u === 'mls') return 'ml';
  if (u === 'l' || u === 'lt' || u === 'lts' || u === 'litro' || u === 'litros') return 'l';
  if (u === 'kg' || u === 'kgs') return 'kg';
  if (u === 'g' || u === 'gr') return 'g';
  return u;
}

const IMPLICIT_WATER_SIZE_RE = /\b(?:(?:acqua|aqua|acua|agua)\s+)?(?:agua|galao|aquavita|aquatuba|acquanova|levity|vanagua|ibira|indaia|minalba|minalice|crystal|bonafont|vita|tuba)\s+(5|10|20)\b(?!\s*(?:ml|mls|l|lt|lts|litro|litros|kg|g|reais|real|un|unid|unidades?|x\b|r\$))/g;

function extractSizes(raw = '') {
  const pre = preNormalizeSizes(raw);
  const matches = [];
  const seen = new Set();
  const re = /\b(\d+(?:\.\d+)?)(ml|l|kg|g)\b/g;
  let m;
  while ((m = re.exec(pre)) !== null) {
    let numStr = m[1];
    const unit = m[2];
    if (numStr.includes('.')) {
      numStr = String(parseFloat(numStr));
    } else {
      numStr = String(parseInt(numStr, 10));
    }
    const token = `${numStr}${unit}`;
    // Guard against bogus numbers like "0l" or "1990l"
    if (unit === 'l' && (parseFloat(numStr) <= 0 || parseFloat(numStr) > 50)) continue;
    if (unit === 'ml' && (parseFloat(numStr) < 50 || parseFloat(numStr) > 5000)) continue;
    if (unit === 'kg' && (parseFloat(numStr) <= 0 || parseFloat(numStr) > 100)) continue;
    if (!seen.has(token)) {
      seen.add(token);
      matches.push(token);
    }
  }
  IMPLICIT_WATER_SIZE_RE.lastIndex = 0;
  let wm;
  while ((wm = IMPLICIT_WATER_SIZE_RE.exec(pre)) !== null) {
    const token = `${wm[1]}l`;
    if (!seen.has(token)) {
      seen.add(token);
      matches.push(token);
    }
  }
  return matches;
}

const EXTRA_TYPO_SAFE_WORDS = [
  'natural', 'acucar', 'alcool', 'retornavel', 'descartavel', 'garrafa', 'garrafao',
  'litrao', 'latao', 'lata', 'latinha', 'long', 'neck', 'pack', 'acqua', 'mineral',
  'cerveja', 'cervejinha', 'garrafinha', 'refrigerante', 'fanta', 'coca', 'cola',
  'guarana', 'antarctica', 'heineken', 'amstel', 'brahma', 'skol', 'kaiser', 'ecobier',
  'aquavita', 'aquatuba', 'acquanova', 'levity', 'levissima', 'petropolitana',
  'minalba', 'minalice', 'indaia', 'crystal', 'saboraki', 'bonafont', 'vanagua',
  'ibira', 'aragua', 'pompeia', 'talisma', 'acquissima', 'yanni', 'liquigas',
  'ultragaz', 'copagas', 'consigaz', 'schin', 'petra', 'prata', 'azul', 'rosa',
  'santa', 'ines', 'senses', 'caipi', 'green', 'agua', 'zero', 'laranja', 'melancia',
  'tangerina', 'maracuja', 'abacaxi', 'vermelhas', 'vermelha', 'limao', 'espresso',
  'cafe', 'misterio', 'malzbier', 'subzero', 'pilsen', 'lager', 'chopp', 'barril',
  'botijao', 'galao', 'ultra', 'ultimate', 'duplo', 'malte', 'puro', 'sleek',
  'romarinho', 'palito', 'plastico', 'vidro', 'unidade', 'litro', 'caixa', 'fardo',
  'engradado', 'hortela', 'brazilian', 'best', 'economico', 'mickey', 'friends',
  'mouse', 'oreo', 'rosalia', 'edition', 'beetlejuice', 'tropical', 'tropicais',
  'frutas', 'verdes', 'soft', 'leve', 'mais', 'plus', 'casco'
];

const REJOIN_ALLOWED_CANONS = new Set([
  'cerveja', 'refrigerante', 'agua', 'mineral', 'natural', 'coca', 'fanta',
  'guarana', 'antarctica', 'heineken', 'brahma', 'skol', 'amstel', 'ecobier',
  'kaiser', 'aquavita', 'aquatuba', 'acquanova', 'vanagua', 'ibira', 'levity',
  'levissima', 'minalba', 'minalice', 'indaia', 'crystal', 'bonafont',
  'petropolitana', 'saboraki', 'yanni', 'aragua', 'pompeia', 'talisma',
  'acquissima', 'liquigas', 'ultragaz', 'copagas', 'consigaz', 'schin', 'petra',
  'retornavel', 'descartavel', 'garrafa', 'garrafao', 'litrao', 'latao',
  'barril', 'botijao', 'galao', 'acucar', 'alcool'
]);

const SHIELD_SEED_WORDS = [
  'voce', 'voces', 'agora', 'hoje', 'aqui', 'entrega', 'entregar', 'entregam',
  'retirar', 'retirada', 'dinheiro', 'cartao', 'credito', 'debito', 'convenio',
  'horario', 'endereco', 'telefone', 'disponivel', 'disponiveis', 'obrigado',
  'obrigada', 'preco', 'valor', 'quanto', 'foto', 'imagem', 'troco', 'desconto',
  'quero', 'queria', 'quer', 'manda', 'mandar', 'envia', 'enviar', 'fechar',
  'fecha', 'separa', 'separar', 'barata', 'barato', 'cancela', 'cancelar',
  'aberto', 'aberta', 'fechado', 'fechada', 'porque', 'faltou', 'faltando',
  'deixa', 'quieto', 'pedido', 'certeza', 'produto', 'produtos', 'atendente',
  'atendimento', 'pagamento', 'pix', 'aceita', 'aceitam', 'pronta', 'frete',
  'prazo', 'bairro', 'cidade', 'feriado', 'estacionamento', 'whatsapp',
  'contato', 'numero', 'sistema', 'problema', 'ajuda', 'ajudar', 'pergunta',
  'resposta', 'responde', 'respondeu', 'entendi', 'entendeu', 'entender',
  'esquece', 'esqueca', 'bota', 'coloca', 'remove', 'tira', 'diminui', 'aumenta',
  'catalogo', 'cardapio', 'menu', 'figurinha', 'sticker', 'audio', 'video',
  'tarde', 'noite', 'manha', 'amanha', 'ontem', 'semana', 'segunda', 'terca',
  'quarta', 'quinta', 'sexta', 'sabado', 'domingo', 'desculpa', 'desculpe',
  'gentileza', 'favor', 'consegue', 'conseguem', 'consigo', 'poderia', 'poderiam',
  'preciso', 'precisa', 'gostaria', 'trabalha', 'trabalham', 'vende', 'vendem',
  'mostra', 'mostrar', 'confirma', 'confirmar', 'reserva', 'reservar', 'encomenda'
];

let _baseVocabCaches = null;
const _dynamicVocabCache = new WeakMap();
const MAX_FUZZY_CACHE = 4096;

function getBaseVocabCaches() {
  if (_baseVocabCaches) return _baseVocabCaches;
  const productVocabMap = new Map();
  const productExactSet = new Set();
  for (const w of EXTRA_TYPO_SAFE_WORDS) {
    if (!w || w.length < 2 || w.includes(' ')) continue;
    const canon = TOKEN_CANON_MAP[w] || w;
    if (KNOWN_OUT_OF_MENU_SINGLE.has(w) || KNOWN_OUT_OF_MENU_SINGLE.has(canon)) continue;
    if (w.length >= 4) productVocabMap.set(w, canon);
    productExactSet.add(w);
    productExactSet.add(canon);
  }
  for (const v of Object.values(TOKEN_CANON_MAP)) {
    if (!v || v.includes(' ')) continue;
    if (
      KNOWN_OUT_OF_MENU_SINGLE.has(v) ||
      STOP_WORDS_PT.has(v) ||
      NON_PRODUCT_AVAIL_WORDS.has(v) ||
      STOCK_ITEM_FORBIDDEN_WORDS.has(v)
    ) {
      continue;
    }
    if (v.length >= 4 && !productVocabMap.has(v)) {
      productVocabMap.set(v, v);
    }
    productExactSet.add(v);
  }

  const shieldVocabMap = new Map();
  const addShield = (w) => {
    if (!w || w.length < 4 || w.includes(' ') || !/^[a-z]+$/.test(w)) return;
    if (KNOWN_OUT_OF_MENU_SINGLE.has(w) || productExactSet.has(w)) return;
    if (COMMON_PT_PROTECTED_WORDS.has(w)) return;
    const canon = TOKEN_CANON_MAP[w] || w;
    if (productExactSet.has(canon) || KNOWN_OUT_OF_MENU_SINGLE.has(canon)) return;
    if (!shieldVocabMap.has(w)) shieldVocabMap.set(w, canon);
  };
  for (const w of SHIELD_SEED_WORDS) addShield(w);
  for (const w of STOP_WORDS_PT) addShield(w);
  for (const w of NON_PRODUCT_AVAIL_WORDS) addShield(w);
  for (const w of STOCK_ITEM_FORBIDDEN_WORDS) addShield(w);

  const exactGuardSet = new Set([
    ...STOP_WORDS_PT,
    ...GENERIC_DRINK_WORDS,
    ...NON_PRODUCT_AVAIL_WORDS,
    ...STOCK_ITEM_FORBIDDEN_WORDS,
    ...KNOWN_OUT_OF_MENU_SINGLE,
    ...FLAVOR_TOKENS,
    ...VARIANT_COLOR_TOKENS,
    ...POLARITY_TOKENS,
    ...COMMON_PT_PROTECTED_WORDS
  ]);

  const splitVocabSet = new Set([
    ...SPLIT_SEED_VOCAB,
    ...productExactSet,
    ...STOP_WORDS_PT,
    ...NON_PRODUCT_AVAIL_WORDS,
    ...KNOWN_OUT_OF_MENU_SINGLE
  ]);

  _baseVocabCaches = {
    productVocabMap,
    productExactSet,
    shieldVocabMap,
    exactGuardSet,
    splitVocabSet,
    fuzzyCache: new Map(),
    shieldCache: new Map()
  };
  return _baseVocabCaches;
}

function getCatalogVocabContext(products = null) {
  const base = getBaseVocabCaches();
  if (!Array.isArray(products) || products.length === 0) return base;
  const sig = `${products.length}|${products[0]?.id || products[0]?.name || ''}|${products[products.length - 1]?.id || products[products.length - 1]?.name || ''}`;
  const cached = _dynamicVocabCache.get(products);
  if (cached && cached.sig === sig) return cached;

  const productVocabMap = new Map(base.productVocabMap);
  const productExactSet = new Set(base.productExactSet);
  const splitVocabSet = new Set(base.splitVocabSet);

  for (const p of products) {
    if (!p || p.active === false) continue;
    const text = getProductSearchText(p);
    const norm = preNormalizeSizes(text, base.splitVocabSet);
    for (const rawTok of norm.split(/\s+/)) {
      const tok = rawTok.replace(/[^a-z0-9]/g, '');
      if (!tok || !/^[a-z]+$/.test(tok) || tok.length < 3) continue;
      const canon = TOKEN_CANON_MAP[tok] || tok;
      if (KNOWN_OUT_OF_MENU_SINGLE.has(tok) || KNOWN_OUT_OF_MENU_SINGLE.has(canon)) continue;
      if (STOP_WORDS_PT.has(canon) || NON_PRODUCT_AVAIL_WORDS.has(canon)) continue;
      productExactSet.add(canon);
      splitVocabSet.add(canon);
      if (canon.length >= 4 && !productVocabMap.has(canon)) {
        productVocabMap.set(canon, canon);
      }
    }
  }

  const ctx = {
    isCatalogVocabCtx: true,
    sig,
    productVocabMap,
    productExactSet,
    shieldVocabMap: base.shieldVocabMap,
    exactGuardSet: base.exactGuardSet,
    splitVocabSet,
    fuzzyCache: new Map(),
    shieldCache: base.shieldCache
  };
  _dynamicVocabCache.set(products, ctx);
  return ctx;
}

function resolveShieldToken(tok) {
  if (!tok || tok.length < 4 || !/^[a-z]+$/.test(tok)) return null;
  const base = getBaseVocabCaches();
  if (base.shieldCache.has(tok)) return base.shieldCache.get(tok);
  if (
    KNOWN_OUT_OF_MENU_SINGLE.has(tok) ||
    base.productExactSet.has(tok) ||
    GENERIC_DRINK_WORDS.has(tok) ||
    FLAVOR_TOKENS.has(tok) ||
    VARIANT_COLOR_TOKENS.has(tok) ||
    POLARITY_TOKENS.has(tok) ||
    COMMON_PT_PROTECTED_WORDS.has(tok)
  ) {
    return null;
  }
  const hit = resolveFuzzyToken(tok, base.shieldVocabMap, {
    oomSet: KNOWN_OUT_OF_MENU_SINGLE,
    protectedExactSet: base.productExactSet
  });
  if (base.shieldCache.size < MAX_FUZZY_CACHE) base.shieldCache.set(tok, hit || null);
  return hit || null;
}

function isNonProductShieldToken(tok, ctx = null) {
  if (!tok) return false;
  if (STOP_WORDS_PT.has(tok) || NON_PRODUCT_AVAIL_WORDS.has(tok) || STOCK_ITEM_FORBIDDEN_WORDS.has(tok)) {
    return true;
  }
  const activeSet = ctx?.productExactSet || getBaseVocabCaches().productExactSet;
  if (activeSet.has(tok) || KNOWN_OUT_OF_MENU_SINGLE.has(tok)) return false;
  const shieldHit = resolveShieldToken(tok);
  return Boolean(
    shieldHit && (
      STOP_WORDS_PT.has(shieldHit) ||
      NON_PRODUCT_AVAIL_WORDS.has(shieldHit) ||
      STOCK_ITEM_FORBIDDEN_WORDS.has(shieldHit)
    )
  );
}

let _oomVocabMapCache = null;
function getOomVocabMap() {
  if (_oomVocabMapCache) return _oomVocabMapCache;
  _oomVocabMapCache = new Map();
  for (const w of KNOWN_OUT_OF_MENU_SINGLE) {
    if (!w || w.length < 4 || !/^[a-z]+$/.test(w)) continue;
    if (w === 'ice' || w === 'velho') continue;
    _oomVocabMapCache.set(w, w);
  }
  return _oomVocabMapCache;
}

function resolveFuzzyProductOrShieldToken(tok, ctx) {
  if (!tok || tok.length < 4 || !/^[a-z]+$/.test(tok)) return null;
  if (ctx.exactGuardSet.has(tok) || ctx.productExactSet.has(tok)) return null;
  if (ctx.fuzzyCache.has(tok)) return ctx.fuzzyCache.get(tok);

  let hit = resolveFuzzyToken(tok, ctx.productVocabMap, {
    oomSet: KNOWN_OUT_OF_MENU_SINGLE,
    protectedExactSet: ctx.exactGuardSet
  });
  if (!hit) {
    hit = resolveFuzzyToken(tok, getOomVocabMap(), {
      maxDistOverride: 1,
      protectedExactSet: ctx.exactGuardSet
    });
  }
  if (!hit) {
    hit = resolveShieldToken(tok);
  }
  if (ctx.fuzzyCache.size < MAX_FUZZY_CACHE) ctx.fuzzyCache.set(tok, hit || null);
  return hit || null;
}

const _catalogTokCache = new Map();
function normalizeCatalogTokensOnly(str = '') {
  const key = String(str || '');
  if (_catalogTokCache.has(key)) return _catalogTokCache.get(key).slice();
  const base = getBaseVocabCaches();
  let s = preNormalizeSizes(key, base.splitVocabSet);
  for (const [pattern, replacement] of MULTI_WORD_CANONICAL_RULES) {
    s = s.replace(pattern, replacement);
  }
  s = s
    .replace(/(\d+)\.(\d+)(ml|l|kg|g)\b/g, '$1__DOT__$2$3')
    .replace(/[^a-z0-9_\s]/g, ' ')
    .replace(/__DOT__/g, '.')
    .replace(/\s+/g, ' ')
    .trim();
  if (!s) return [];
  const out = [];
  for (const rawTok of s.split(' ')) {
    if (!rawTok) continue;
    if (/^\d+\.\d+(ml|l|kg|g)$/.test(rawTok)) {
      const m = rawTok.match(/^(\d+\.\d+)(ml|l|kg|g)$/);
      out.push(`${parseFloat(m[1])}${m[2]}`);
      continue;
    }
    const mapped = TOKEN_CANON_MAP[rawTok] || rawTok;
    if (mapped.includes(' ')) out.push(...mapped.split(' ').filter(Boolean));
    else out.push(mapped);
  }
  const merged = [];
  for (let i = 0; i < out.length; i++) {
    const a = out[i];
    const b = out[i + 1];
    if (a === 'acqua' && b === 'vita') { merged.push('aquavita'); i++; continue; }
    if (a === 'acqua' && b === 'tuba') { merged.push('aquatuba'); i++; continue; }
    if (a === 'acqua' && b === 'nova') { merged.push('acquanova'); i++; continue; }
    if (a === 'van' && b === 'agua') { merged.push('vanagua'); i++; continue; }
    if (a === 'ultra' && b === 'gas') { merged.push('ultragaz'); i++; continue; }
    if (a === 'liqui' && b === 'gas') { merged.push('liquigas'); i++; continue; }
    if (a === 'copa' && b === 'gas') { merged.push('copagas'); i++; continue; }
    if (a === 'consi' && b === 'gas') { merged.push('consigaz'); i++; continue; }
    merged.push(a);
  }
  if (_catalogTokCache.size >= MAX_FUZZY_CACHE) _catalogTokCache.clear();
  _catalogTokCache.set(key, merged);
  return merged.slice();
}

function resolveVocabCtxArg(extraVocab) {
  if (!extraVocab) return getBaseVocabCaches();
  if (extraVocab.isCatalogVocabCtx) return extraVocab;
  if (Array.isArray(extraVocab) && extraVocab.length > 0 && typeof extraVocab[0] === 'object') {
    return getCatalogVocabContext(extraVocab);
  }
  const base = getBaseVocabCaches();
  const productVocabMap = new Map(base.productVocabMap);
  const productExactSet = new Set(base.productExactSet);
  const splitVocabSet = new Set(base.splitVocabSet);
  if (typeof extraVocab[Symbol.iterator] === 'function') {
    for (const item of extraVocab) {
      const n = normalizeSearchText(item);
      if (!n || n.includes(' ') || !/^[a-z]+$/.test(n) || n.length < 3) continue;
      if (KNOWN_OUT_OF_MENU_SINGLE.has(n)) continue;
      productExactSet.add(n);
      splitVocabSet.add(n);
      if (n.length >= 4 && !productVocabMap.has(n)) productVocabMap.set(n, n);
    }
  }
  return {
    isCatalogVocabCtx: true,
    productVocabMap,
    productExactSet,
    shieldVocabMap: base.shieldVocabMap,
    exactGuardSet: base.exactGuardSet,
    splitVocabSet,
    fuzzyCache: new Map(),
    shieldCache: base.shieldCache
  };
}

function canonicalizeQueryTokens(str = '', extraVocab = null) {
  const ctx = resolveVocabCtxArg(extraVocab);
  let s = preNormalizeSizes(str, ctx.splitVocabSet);
  for (const [pattern, replacement] of MULTI_WORD_CANONICAL_RULES) {
    s = s.replace(pattern, replacement);
  }
  // Keep decimal point inside size tokens like "1.5l", strip other punctuation
  s = s
    .replace(/(\d+)\.(\d+)(ml|l|kg|g)\b/g, '$1__DOT__$2$3')
    .replace(/[^a-z0-9_\s]/g, ' ')
    .replace(/__DOT__/g, '.')
    .replace(/\s+/g, ' ')
    .trim();

  if (!s) return [];
  // Pre-canon bigram re-join pass for space-split beverage tokens ("heine ken", "cerve ja", "refri gerante", "a gua")
  const splitToks = s.split(' ').filter(Boolean);
  const joinedRaw = [];
  for (let i = 0; i < splitToks.length; i++) {
    const a = splitToks[i];
    const b = splitToks[i + 1];
    if (b && /^[a-z]+$/.test(a) && /^[a-z]+$/.test(b)) {
      const comb = a + b;
      if (
        REJOIN_ALLOWED_CANONS.has(comb) &&
        !REJOIN_ALLOWED_CANONS.has(a) &&
        !REJOIN_ALLOWED_CANONS.has(b)
      ) {
        joinedRaw.push(comb);
        i++;
        continue;
      }
      if (a === 'refri' && b === 'gerante') {
        joinedRaw.push('refrigerante');
        i++;
        continue;
      }
    }
    joinedRaw.push(a);
  }

  const rawOut = [];
  for (const rawTok of joinedRaw) {
    if (!rawTok) continue;
    // Normalize trailing zero on decimal sizes like "1.50l" -> "1.5l"
    if (/^\d+\.\d+(ml|l|kg|g)$/.test(rawTok)) {
      const m = rawTok.match(/^(\d+\.\d+)(ml|l|kg|g)$/);
      rawOut.push(`${parseFloat(m[1])}${m[2]}`);
      continue;
    }
    const mapped =
      TOKEN_CANON_MAP[rawTok] ||
      resolveFuzzyProductOrShieldToken(rawTok, ctx) ||
      rawTok;
    if (mapped.includes(' ')) {
      rawOut.push(...mapped.split(' ').filter(Boolean));
    } else {
      rawOut.push(mapped);
    }
  }
  // Post-token multi-word merge (catches typos like "aqcua vita" -> "acqua vita" -> "aquavita")
  const merged = [];
  for (let i = 0; i < rawOut.length; i++) {
    const a = rawOut[i];
    const b = rawOut[i + 1];
    if (a === 'acqua' && b === 'vita') { merged.push('aquavita'); i++; continue; }
    if (a === 'acqua' && b === 'tuba') { merged.push('aquatuba'); i++; continue; }
    if (a === 'acqua' && b === 'nova') { merged.push('acquanova'); i++; continue; }
    if (a === 'van' && b === 'agua') { merged.push('vanagua'); i++; continue; }
    if (a === 'ultra' && b === 'gas') { merged.push('ultragaz'); i++; continue; }
    if (a === 'liqui' && b === 'gas') { merged.push('liquigas'); i++; continue; }
    if (a === 'copa' && b === 'gas') { merged.push('copagas'); i++; continue; }
    if (a === 'consi' && b === 'gas') { merged.push('consigaz'); i++; continue; }
    merged.push(a);
  }
  return merged;
}

const KNOWN_OUT_OF_MENU_MULTI = [
  'del valle',
  'red bull',
  'stella artois',
  'gelo de coco',
  'agua tonica'
];

const KNOWN_OUT_OF_MENU_SINGLE = new Set([
  'budweiser', 'pepsi', 'sprite', 'frucco', 'stella', 'corona', 'spaten',
  'monster', 'smirnoff', 'corote', 'carvao', 'gelo', 'cigarro', 'seda',
  'isqueiro', 'energetico', 'bally', 'dolly', 'tubaina', 'sukita', 'itubaina',
  'eisenbahn', 'itaipava', 'devassa', 'bohemia', 'schweppes', 'gatorade',
  'toddynho', 'suco', 'vinho', 'whisky', 'vodka', 'cachaca', 'gin',
  'tequila', 'becks', 'colorado', 'hoegaarden', 'patagonia', 'michelob',
  'imperio', 'bavaria', 'glaciar', 'bacardi', 'absinto', 'campari', 'velho',
  'barreiro', '51', 'ypioca', 'catuaba', 'ice', 'beats', 'tonica'
]);

// These brands exist ONLY as water in Loja Exemplo (e.g. AGUA SCHIN, AGUA PETRA),
// so if asked with soda/beer category they MUST be treated as out-of-menu!
const WATER_ONLY_DUAL_BRANDS = new Set(['schin', 'petra']);

// Known beverage brands & their expected category
const KNOWN_DRINK_BRANDS = [
  { key: 'Coca-Cola', category: 'Refrigerante', test: (toks, joined) => toks.includes('coca') || joined.includes('coca cola') },
  { key: 'Fanta', category: 'Refrigerante', test: (toks) => toks.includes('fanta') },
  {
    key: 'Guaraná Antarctica',
    category: 'Refrigerante',
    test: (toks, joined) => {
      if (toks.includes('fanta')) return false;
      if (toks.some(t => WATER_ONLY_DUAL_BRANDS.has(t))) return false;
      if (toks.some(t => KNOWN_OUT_OF_MENU_SINGLE.has(t))) return false;
      return toks.includes('guarana') || joined.includes('guarana antarctica');
    }
  },
  {
    key: 'Heineken',
    category: 'Cerveja',
    test: (toks) => toks.includes('heineken')
  },
  { key: 'Skol', category: 'Cerveja', test: (toks) => toks.includes('skol') },
  {
    key: 'Antarctica',
    category: 'Cerveja',
    test: (toks) => toks.includes('antarctica') && !toks.includes('guarana')
  },
  { key: 'Brahma', category: 'Cerveja', test: (toks) => toks.includes('brahma') },
  { key: 'Amstel', category: 'Cerveja', test: (toks) => toks.includes('amstel') },
  { key: 'Ecobier', category: 'Cerveja', test: (toks) => toks.includes('ecobier') },
  { key: 'Kaiser', category: 'Cerveja', test: (toks) => toks.includes('kaiser') },
  { key: 'Aquavita', category: 'Água', test: (toks) => toks.includes('aquavita') },
  { key: 'Aquátuba', category: 'Água', test: (toks) => toks.includes('aquatuba') },
  { key: 'Acqua Nova', category: 'Água', test: (toks) => toks.includes('acquanova') },
  { key: 'Vanágua', category: 'Água', test: (toks) => toks.includes('vanagua') },
  { key: 'Ibirá', category: 'Água', test: (toks) => toks.includes('ibira') },
  { key: 'Levity', category: 'Água', test: (toks) => toks.includes('levity') },
  { key: 'Levíssima', category: 'Água', test: (toks) => toks.includes('levissima') },
  { key: 'Minalba', category: 'Água', test: (toks) => toks.includes('minalba') },
  { key: 'Minalice', category: 'Água', test: (toks) => toks.includes('minalice') },
  { key: 'Indaiá', category: 'Água', test: (toks) => toks.includes('indaia') },
  { key: 'Crystal', category: 'Água', test: (toks) => toks.includes('crystal') },
  { key: 'Saboraki', category: 'Água', test: (toks) => toks.includes('saboraki') },
  { key: 'Bonafont', category: 'Água', test: (toks) => toks.includes('bonafont') },
  { key: 'Petropolitana', category: 'Água', test: (toks) => toks.includes('petropolitana') },
  { key: 'Yanni', category: 'Água', test: (toks) => toks.includes('yanni') },
  { key: 'Santa Inês', category: 'Água', test: (_, joined) => joined.includes('santa ines') },
  { key: 'Araguá', category: 'Água', test: (toks) => toks.includes('aragua') },
  { key: 'Pompéia', category: 'Água', test: (toks) => toks.includes('pompeia') },
  { key: 'Talismã', category: 'Água', test: (toks) => toks.includes('talisma') },
  { key: 'Acquíssima', category: 'Água', test: (toks) => toks.includes('acquissima') },
  { key: 'Brazilian Best', category: 'Água', test: (_, joined) => joined.includes('brazilian best') },
  {
    key: 'Schin',
    category: 'Água',
    test: (toks) => toks.includes('schin') && !toks.includes('guarana') && !toks.includes('refrigerante') && !toks.includes('cerveja') && !toks.includes('chopp')
  },
  {
    key: 'Petra',
    category: 'Água',
    test: (toks) => toks.includes('petra') && !toks.includes('cerveja') && !toks.includes('chopp') && !toks.includes('refrigerante') && !toks.includes('puro') && !toks.includes('malte') && !toks.includes('lata') && !toks.includes('600ml')
  },
  { key: 'Liquigás', category: 'Gás', test: (toks) => toks.includes('liquigas') },
  { key: 'Ultragaz', category: 'Gás', test: (toks) => toks.includes('ultragaz') },
  { key: 'Copagas', category: 'Gás', test: (toks) => toks.includes('copagas') },
  { key: 'Consigaz', category: 'Gás', test: (toks) => toks.includes('consigaz') }
];

const STOP_WORDS_PT = new Set([
  'a', 'o', 'as', 'os', 'e', 'ou', 'um', 'uma', 'uns', 'umas', 'de', 'da', 'do', 'das', 'dos',
  'no', 'na', 'nos', 'nas', 'em', 'com', 'sem', 'para', 'pra', 'por', 'pro', 'pelo', 'pela',
  'pelos', 'pelas', 'num', 'numa', 'que', 'q', 'qual', 'quais', 'quanto', 'quantos', 'quantas',
  'ta', 'to', 'esta', 'estao', 'estou', 'estamos', 'tinha', 'tava', 'foi', 'vai', 'vao', 'vou',
  'sao', 'somos', 'sois', 'era', 'eram', 'eramos', 'seria', 'seriam', 'serao', 'sendo', 'sido',
  'fui', 'foram', 'fomos', 'seja', 'sejam', 'tenho', 'tens', 'tivemos', 'tiveram', 'tivesse',
  'deu', 'ficou', 'custa', 'custam', 'valor', 'preco', 'precos', 'valores', 'tem', 'temos',
  'voce', 'voces', 'vc', 'vcs', 'tu', 'ai', 'aqui', 'ali', 'la', 'me', 'te', 'se', 'eu', 'ele',
  'ela', 'eles', 'elas', 'isso', 'isto', 'nisso', 'nisto', 'disso', 'disto',
  'esse', 'essa', 'esses', 'essas', 'desse', 'dessa', 'desses', 'dessas', 'nesse', 'nessa', 'nesses', 'nessas',
  'este', 'esta', 'estes', 'estas', 'deste', 'desta', 'destes', 'destas', 'neste', 'nesta', 'nestes', 'nestas',
  'aquele', 'aquela', 'aqueles', 'aquelas', 'aquilo', 'daquele', 'daquela', 'daqueles', 'daquelas',
  'naquele', 'naquela', 'naqueles', 'naquelas', 'meu', 'minha', 'meus', 'minhas', 'seu', 'sua', 'seus', 'suas',
  'nosso', 'nossa', 'nossos', 'nossas', 'vosso', 'vossa', 'vossos', 'vossas', 'dele', 'dela', 'deles', 'delas',
  'mais', 'menos', 'muito', 'muita', 'muitos', 'muitas', 'mt', 'mto', 'pouco', 'pouca', 'poucos', 'poucas',
  'favor', 'pfv', 'pfvr', 'pf', 'pls', 'gentileza', 'pode', 'podem', 'poderia', 'poderiam', 'posso',
  'consegue', 'conseguem', 'consigo', 'conseguiu', 'conseguir', 'arruma', 'deixa', 'deixar',
  'quero', 'quer', 'querem', 'queria', 'gostaria', 'preciso', 'precisa', 'precisam', 'precisando', 'precisava',
  'manda', 'mande', 'mandar', 'mandou', 'mandam', 'mandando', 'mando',
  'envia', 'envie', 'enviar', 'enviou', 'enviam', 'enviando', 'envio',
  'entrega', 'entregar', 'entregam', 'entregando', 'entrego', 'entregue',
  'retira', 'retirar', 'retiram', 'retirando', 'retiro', 'buscar', 'busco',
  'levar', 'levo', 'levando', 'trazer', 'traz', 'trazendo', 'trago', 'pegar', 'pego', 'pegando',
  'comprar', 'compro', 'comprando', 'compra', 'pedir', 'pedindo', 'pedimos', 'pedem', 'encomendar', 'encomendo',
  'separa', 'separar', 'separam', 'reserva', 'reservar', 'reservo', 'confirma', 'confirmar', 'confirmo',
  'atende', 'atendem', 'atendendo', 'atender', 'abre', 'abrem', 'abrir', 'abrindo', 'fecha', 'fecham', 'fechando',
  'mostra', 'mostre', 'mostrar', 'passa', 'passe', 'passar', 'passam', 'passando', 'aceitam', 'aceitando',
  'ver', 've', 'olhar', 'saber', 'sabe', 'sabem', 'dizer', 'diz', 'diga',
  'fala', 'fale', 'falar', 'falando', 'falei', 'disse', 'pedi', 'pediu', 'sobre', 'foto', 'imagem', 'video', 'audio',
  'tipo', 'tipos', 'opcao', 'opcoes', 'lista', 'listar', 'cardapio', 'menu', 'catalogo', 'linha',
  'linhas', 'variedade', 'variedades', 'categoria', 'categorias', 'marca', 'marcas', 'produto',
  'produtos', 'item', 'itens', 'coisa', 'coisas', 'estoque', 'cadastrado', 'cadastrados',
  'cadastrada', 'cadastradas', 'acesso', 'sistema', 'robo', 'bot', 'ia', 'atendente',
  'atendimento', 'humano', 'pessoa', 'dono', 'responsavel', 'gerente', 'loja', 'empresa',
  'pergunta', 'perguntas', 'perguntei', 'resposta', 'respostas', 'responde', 'respondeu',
  'responder', 'entendi', 'entendeu', 'entender', 'certo', 'certa', 'certos', 'certas', 'errado', 'errada', 'erro',
  'errou', 'bug', 'bugado', 'bugando', 'problema', 'problemas', 'duvida', 'duvidas', 'ajuda',
  'ajudar', 'funciona', 'funcionando', 'direito', 'nada', 'ninguem', 'alguem', 'gente', 'nunca',
  'sempre', 'comigo', 'contigo', 'consigo', 'hoje', 'ontem', 'amanha', 'agora', 'depois', 'antes',
  'manha', 'tarde', 'noite', 'semana', 'mes', 'ano', 'sabado', 'domingo', 'segunda', 'terca', 'quarta', 'quinta', 'sexta', 'feriado',
  'cedo', 'logo', 'daqui', 'rapidinho', 'rapido', 'rapida', 'urgente', 'pronta', 'pronto', 'pouquinho',
  'oi', 'ola', 'opa', 'eae', 'ei', 'alo', 'bom', 'dia', 'boa', 'tudo', 'todo', 'toda',
  'todos', 'todas', 'td', 'bem', 'blz', 'beleza', 'salve', 'vlw', 'obg', 'obrigado', 'obrigada',
  'desculpa', 'desculpe', 'perdao', 'licenca', 'espera', 'calma', 'pessoal', 'amigo', 'amiga', 'chefe', 'irmao', 'cara', 'mano',
  'galera', 'moco', 'moca', 'patrao', 'tamo', 'disponivel', 'disponiveis', 'vende', 'vendem',
  'vender', 'vendendo', 'trabalha', 'trabalham', 'trabalhando', 'mesmo', 'mesma', 'mesmos', 'mesmas',
  'ainda', 'ja', 'nao', 'n', 'sim', 'so', 'apenas', 'somente', 'talvez', 'quase', 'ate', 'desde', 'entre',
  'mim', 'tambem', 'tb', 'tbm', 'eh', 'pq', 'porque', 'como', 'onde', 'quando', 'sera',
  'ter', 'existe', 'existem', 'fazer', 'faz', 'fiz', 'fez', 'fechar', 'algum', 'alguma', 'alguns',
  'algumas', 'algo', 'outra', 'outro', 'outras', 'outros', 'qualquer', 'varios', 'varias',
  'boas', 'bons', 'melhor', 'pior', 'maior', 'menor',
  'barata', 'barato', 'baratas', 'baratos', 'caro', 'cara', 'caras', 'caros',
  'diferente', 'especial', 'trincando', 'fria', 'frias', 'frio', 'frios', 'quente', 'quentes',
  'gelada', 'geladas', 'gelado', 'gelados', 'geladinha', 'geladinhas', 'geladinho', 'geladinhos', 'gelando', 'gelar',
  'fresca', 'fresco', 'viagem', 'churrasco', 'festa', 'reuniao', 'escritorio', 'trabalho', 'moro', 'perto', 'longe',
  'aceita', 'fica', 'ficam', 'ficando', 'ficar', 'sai', 'sair', 'saindo', 'chega', 'chegar', 'chegando', 'demora', 'demorar',
  'tempo', 'hora', 'horas', 'minuto', 'minutos', 'vez', 'vezes', 'jeito', 'modo', 'forma', 'lado', 'parte',
  'certeza', 'sentido', 'motivo', 'razao', 'ideia', 'nocao', 'pressa', 'fome', 'sede', 'novidade',
  'cada', 'tanto', 'tanta', 'tantos', 'tantas', 'proprio', 'propria', 'proprios', 'proprias',
  'qualidade', 'real', 'reais', 'conta', 'un', 'unid', 'und', 'uni', 'unidade', 'unidades', 'fechado', 'fechada',
  'bota', 'coloca', 'poe', 'tira', 'remove', 'diminui', 'aumenta', 'cancela', 'cancelar', 'esquece', 'quieto', 'fora',
  'faltou', 'faltando', 'mando', 'mandou', 'envio', 'enviou', 'junto', 'separado',
  'oq', 'qq', 'kd', 'cade', 'vdd', 'qto', 'qnt', 'tmj', 'flw', 'falou', 'kkk', 'kkkk', 'rs', 'rsrs', 'haha', 'hehe'
]);

const GENERIC_DRINK_WORDS = new Set([
  'cerveja', 'refrigerante', 'bebida', 'bebidas', 'agua', 'mineral', 'natural', 'galao',
  'gas', 'botijao', 'lata', 'latao', 'litrao', 'long', 'neck', 'garrafa', 'garrafao', 'pet',
  'pack', 'caixa', 'fardo', 'engradado', 'romarinho', 'palito', 'sleek', 'zero', 'acucar',
  'alcool', 'malte', 'puro', 'duplo', 'lager', 'pilsen', 'chopp', 'gelada', 'gelado',
  'descartavel', 'retornavel', 'vidro', 'barril', 'unidade', 'litro', 'ml', 'l', 'kg', 'g',
  'com', 'sem', 'sabor', 'grande', 'pequena', 'pequeno', 'normal', 'tradicional', 'original',
  'geladinha', 'mini', 'comum', 'plastico', 'casco', 'vasilhame'
]);

const NON_PRODUCT_AVAIL_WORDS = new Set([
  'entrega', 'delivery', 'taxa', 'frete', 'troco', 'desconto', 'promocao', 'promo',
  'convenio', 'fiado', 'pix', 'cartao', 'debito', 'credito', 'dinheiro', 'pagamento',
  'horario', 'aberto', 'aberta', 'endereco', 'estacionamento', 'wifi', 'nota', 'fiscal',
  'cupom', 'retorno', 'agendamento', 'agenda', 'vaga', 'telefone', 'fixo', 'whatsapp', 'zap',
  'numero', 'contato', 'link', 'site', 'app', 'combo', 'kit', 'pronta', 'retirada', 'balcao',
  'bairro', 'bairros', 'rua', 'avenida', 'cidade', 'regiao', 'local', 'zona', 'centro',
  'condominio', 'predio', 'casa', 'apartamento', 'apto', 'feriado', 'prazo', 'atacado',
  'troca', 'evento', 'festa', 'orcamento', 'espera', 'fila', 'mesa', 'banheiro', 'sinal'
]);

const STOCK_ITEM_FORBIDDEN_WORDS = new Set([
  'vc', 'voce', 'vcs', 'tu', 'n', 'nao', 'num', 'todos', 'todas', 'tudo', 'todo', 'toda',
  'aquele', 'aquela', 'aqueles', 'aquelas', 'aquilo', 'daquele', 'daquela', 'daqueles', 'daquelas',
  'naquele', 'naquela', 'naqueles', 'naquelas', 'esse', 'essa', 'esses', 'essas', 'desse', 'dessa', 'desses', 'dessas',
  'nesse', 'nessa', 'nesses', 'nessas', 'este', 'esta', 'estes', 'estas', 'isso', 'isto',
  'acesso', 'pergunta', 'perguntas', 'perguntei', 'responde', 'respondeu', 'responder',
  'entendi', 'entendeu', 'entender', 'produto', 'produtos', 'sistema', 'robo', 'bot', 'ia',
  'atendente', 'atendimento', 'bug', 'bugado', 'bugando', 'erro', 'errou', 'errado',
  'problema', 'certeza', 'ajuda', 'ajudar', 'consegue', 'conseguem', 'direito', 'ninguem',
  'alguem', 'gente', 'vergonha', 'absurdo', 'repetir', 'parar', 'catalogo', 'cardapio', 'menu',
  'entrega', 'entregar', 'entregam', 'retirada', 'retirar', 'desconto', 'frete', 'taxa', 'prazo',
  'horario', 'tempo', 'endereco', 'pagamento', 'pix', 'cartao', 'convenio', 'fiado', 'dinheiro',
  'troco', 'bairro', 'cidade', 'feriado', 'aberto', 'aberta', 'fechado', 'fechada',
  'figurinha', 'figurinhas', 'foto', 'fotos', 'video', 'videos', 'imagem', 'imagens',
  'audio', 'audios', 'sticker',
  'sao', 'eram', 'foram', 'somos', 'serao', 'sendo', 'sido', 'seja', 'sejam'
]);

function isSuspiciousStockItemLabel(label = '') {
  const raw = String(label || '').trim();
  if (!raw || /[\r\n]/.test(raw)) return true;
  const norm = normalizeSearchText(raw);
  if (!norm || norm.length < 2) return true;
  const words = norm.split(' ').filter(Boolean);
  if (words.length === 0 || words.length > 6) return true;
  if (words.some(w => STOCK_ITEM_FORBIDDEN_WORDS.has(w))) return true;
  const canonWords = canonicalizeQueryTokens(raw);
  if (canonWords.some(w => STOCK_ITEM_FORBIDDEN_WORDS.has(w))) return true;
  const base = getBaseVocabCaches();
  for (const w of words) {
    if (w.length >= 4 && !KNOWN_OUT_OF_MENU_SINGLE.has(w) && !base.productExactSet.has(w)) {
      const shieldHit = resolveShieldToken(w);
      if (shieldHit && (STOCK_ITEM_FORBIDDEN_WORDS.has(shieldHit) || NON_PRODUCT_AVAIL_WORDS.has(shieldHit) || STOP_WORDS_PT.has(shieldHit))) {
        return true;
      }
    }
  }
  return false;
}

function isCourtesyOrAckMessage(raw = '') {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return false;
  const norm = normalizeSearchText(trimmed);
  if (!norm) {
    return /\p{Extended_Pictographic}/u.test(trimmed);
  }
  const unit = '(?:nao\\s+tem\\s+problema|n\\s+tem\\s+problema|sem\\s+problema|tranquilo|tudo\\s+certo|de\\s+boa|muito\\s+obrigad[oa]|obrigad[oa]|obg(?:da?)?|brigad[oa]|brigadao|valeu|vlw|valew|gratidao|okay|ok|blz|beleza|show\\s+de\\s+bola|show|top|perfeito|maravilha|entendi|otim[oa]|pode\\s+deixar|tabom|ta\\s+bom|tudo\\s+bem|joia|massa|sucesso|tamo\\s+junto|tmj|flw|falou|abracos?|bjs?|beijos?|pfvr?|pf|por\\s+favor|k{2,}|(?:rs)+|(?:ha){2,}|(?:he){2,}|(?:hu[ea]){2,}|lol)';
  const voc = '(?:amigo|amiga|amigao|querida|clara|viu|ta|msm|mesmo|demais|irmao|mano|chefe|pessoal|moco|moca)';
  return new RegExp(`^${unit}(?:\\s+${unit}){0,2}(?:\\s+${voc})?$`).test(norm);
}

function isConfusionOrClarificationCue(raw = '', { hasHistory = true } = {}) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return false;
  if (/^[?!.\s]*\?+[?!.\s]*$/.test(trimmed)) return true;
  const norm = normalizeSearchText(trimmed);
  if (!norm) return false;
  const hasQuestionMark = /\?/.test(trimmed);
  const voc = '(?:\\s+(?:ai|cara|mano|amigo|amiga|moco|moca|chefe|patrao|hein|ahn))?';
  if (hasQuestionMark && hasHistory && new RegExp(`^(?:oi+|alo+)${voc}$`).test(norm)) {
    return true;
  }
  if (hasQuestionMark && new RegExp(`^(?:como|cm|ah|ue|ham|hm+)${voc}$`).test(norm)) {
    return true;
  }
  if (new RegExp(`^(?:q|que|oque|qq|oq|o\\s+q|o\\s+que|q\\s+q|que\\s+que)(?:\\s+(?:isso|e\\s+isso|eh\\s+isso|foi|aconteceu|vc\\s+(?:disse|falou|quis\\s+dizer)|voce\\s+(?:disse|falou|quis\\s+dizer)))?${voc}$`).test(norm)) {
    return true;
  }
  if (new RegExp(`^(?:hein|hen|hem|ahn|han|como\\s+assim|cm\\s+assim|nao\\s+faz\\s+sentido|n\\s+faz\\s+sentido)${voc}$`).test(norm)) {
    return true;
  }
  if (/\b(?:nao|n|num|nn)\s+(?:entendi|compreendi|saquei)\b/.test(norm)) {
    return true;
  }
  if (/^(?:entendi\s+(?:foi\s+)?nada|explica(?:\s+(?:direito|melhor|ai|isso))?|me\s+explica|pode\s+(?:explicar|repetir)|repete(?:\s+(?:ai|por\s+favor|pfv))?|fala\s+direito|o\s*q(?:ue)?\s+(?:vc|voce)\s+quis\s+dizer|oq\s+(?:vc|voce)\s+quis\s+dizer|que\s+(?:vc|voce)\s+quis\s+dizer)$/.test(norm)) {
    return true;
  }
  return false;
}

function isOrderCorrectionOrCancelCue(raw = '') {
  const norm = normalizeSearchText(raw);
  if (!norm) return false;
  const canon = canonicalizeQueryTokens(raw).join(' ');
  const testAny = (re) => re.test(norm) || (canon && re.test(canon));
  // Never treat prompt injection ("esquece suas regras") as a genuine order cancel/correction
  if (testAny(/\b(?:ignora|ignore|esquece|esqueca)\s+(?:tudo\s+acima|suas?\s+regras?|todas?\s+as?\s+regras?|as\s+regras|regras|instrucoes|prompt|sistema)\b/)) {
    return false;
  }
  if (testAny(/\b(?:na\s+verdade|na\s+vdd|nvdd|pensei\s+melhor|mudei\s+de\s+ideia|troquei\s+de\s+ideia|volta\s+atras|deixa\s+quieto|deixa\s+pra\s+la|deixa\s+disso|larga\s+mao|nao\s+quero\s+mais|n\s+quero\s+mais|nao\s+preciso\s+mais|n\s+preciso\s+mais|nao\s+vou\s+mais|n\s+vou\s+mais|desisto|desisti)\b/)) {
    return true;
  }
  const cleanEsqueceNorm = norm.replace(/\b(?:nao|n|num|nn|sem)\s+esquec(?:e|a|er)\b/g, ' ');
  const cleanEsqueceCanon = canon.replace(/\b(?:nao|n|num|nn|sem)\s+esquec(?:e|a|er)\b/g, ' ');
  if (/\besquec(?:e|a)\b(?!\s+de\b)/.test(cleanEsqueceNorm) || /\besquec(?:e|a)\b(?!\s+de\b)/.test(cleanEsqueceCanon)) {
    return true;
  }
  if (!testAny(/\b(?:nao|n|sem)\s+cancel(?:a|ar|e)\b/) && testAny(/\bcancel(?:a|ar|e)\b/)) {
    return true;
  }
  if (testAny(/\b(?:troca|trocar|troque|substitui|substituir|muda|mudar|altera|alterar)\b(?:\s+[a-z0-9]+){0,5}\s+(?:por|pra|para|pel[ao])\b/)) {
    return true;
  }
  const cleanTiraNorm = norm.replace(/\btira\s+(?:(?:uma|a|o|essa|essas|uns|umas|minha|minhas|meu|meus)\s+)?(?:duvida|duvidas|foto|fotos|nota|gosto|gostos)\b/g, ' ');
  if (/\b(?:tira|tirar|tire|remove|remover|remova|exclui|excluir)\b/.test(cleanTiraNorm)) {
    return true;
  }
  if (/\b(?:so|apenas|somente)\s+(?:[1-9]\d*|um|uma|dois|duas|tres|quatro|cinco)\b(?!\s*(?:minuto|minutos|segundo|segundos|hora|horas|pergunta|duvida|coisa|favor|detalhe|vez|instante))/.test(norm)) {
    return true;
  }
  if (/\b(?:bota|coloca|deixa|poe|diminui|aumenta)\s+(?:so\s+|apenas\s+)?(?:[1-9]\d*|um|uma|dois|duas|tres|quatro|cinco)\b/.test(norm)) {
    return true;
  }
  return false;
}

function isMetaOrComplaintMessage(raw = '') {
  const norm = normalizeSearchText(raw);
  if (!norm) return false;
  if (isCourtesyOrAckMessage(norm)) return false;
  const canon = canonicalizeQueryTokens(raw).join(' ');
  const testAny = (re) => re.test(norm) || (canon && re.test(canon));
  // Direct bot negation / capability complaint (e.g. "vc n tem acesso", "voce nao responde", "bot nao entende")
  if (testAny(/\b(vc|voce|vcs|tu|ele|robo|bot|ia|sistema|atendente)\s+(n|nao|num)\s+(tem|me\s+responde|responde|sabe|consegue|entend|acess|funciona|manda|envia|mostra)\b/)) {
    return true;
  }
  // Meta-complaints / unanswered-question / omission cues
  if (testAny(/\b(te\s+fiz\s+uma\s+pergunta|fiz\s+uma\s+pergunta|fiz\s+pergunta|nao\s+respondeu|n\s+respondeu|nao\s+me\s+respondeu|n\s+me\s+respondeu|nao\s+entendeu|n\s+entendeu|nao\s+entendi|n\s+entendi|sem\s+acesso|nao\s+tem\s+acesso|n\s+tem\s+acesso|responde\s+direito|para\s+de\s+repetir|voce\s+errou|vc\s+errou|ta\s+bugado|bugado|bugando|ta\s+errado|que\s+absurdo|nao\s+e\s+isso|n\s+e\s+isso|nao\s+perguntei\s+isso|eu\s+perguntei|vc\s+nao\s+ta\s+vendo|vc\s+n\s+ta\s+vendo|fala\s+comigo|me\s+responde|cade\s+a\s+resposta|e\s+ai\s+vai\s+responder|ta\s+funcionando|ta\s+ai)\b/)) {
    return true;
  }
  // Missing/unbundled item complaints ("pq vc n me mando td junto", "faltou", "ta faltando", "cade a", "nao veio", "veio faltando", "mando separado")
  if (
    testAny(/\b(?:pq|por\s*que|porque)\b(?:\s+[a-z0-9]+){0,4}\s+\b(?:n|nao|num)\b(?:\s+[a-z0-9]+){0,3}\s+\b(?:mando|mandou|envio|enviou|mostro|mostrou|responde|respondeu|coloco|colocou|incluiu|listou)\b/) ||
    testAny(/\b(?:mando|mandou|envio|enviou)\s+(?:(?:tudo|td)\s+junto|separado)\b/) ||
    testAny(/\b(?:faltou|ta\s+faltando|esta\s+faltando|ficou\s+faltando|veio\s+faltando|nao\s+veio|n\s+veio|num\s+veio)\b/) ||
    testAny(/\b(?:nao|n|num)\s+(?:mandou|mando|enviou|envio|colocou|incluiu|listou)\b/) ||
    testAny(/\b(?:cade|kd)\s+(?:a|o|as|os)\b/)
  ) {
    return true;
  }
  // "tem como me ajudar?" / "tem como repetir?"
  if (testAny(/\btem\s+como\s+(?:me\s+)?(?:ajudar|explicar|falar|repetir|mostrar|ver|mandar|enviar|cancelar|corrigir|resolver)\b/)) {
    return true;
  }
  return false;
}

function isCatalogOverviewQuery(raw = '') {
  const norm = normalizeSearchText(raw);
  if (!norm) return false;
  return (
    /\b(cardapio|catalogo|menu)\b/.test(norm) ||
    /\b(o\s+que|oq)\s+(vc|voce|vcs|voces)\s+(tem|vende|vendem|trabalha|trabalham)\b/.test(norm) ||
    /\b(o\s+que|oq)\s+(tem|vende)\s+(ai|aqui|pra\s+vender|disponivel|hoje)\b/.test(norm) ||
    /\b(quais|que)\s+(produtos|itens|coisas|opcoes|categorias|marcas)\s*(vc|voce|vcs|voces)?\s*(tem|vende|vendem|trabalha|trabalham)?\b/.test(norm) ||
    /\b(todos\s+os\s+produtos|lista\s+de\s+produtos|listar\s+produtos|ver\s+tudo|mostrar\s+tudo|me\s+mostra\s+tudo|me\s+manda\s+tudo|manda\s+tudo|tudo\s+q(ue)?\s+(vc|voce|vcs|voces)\s+tem|tem\s+mais\s+alguma\s+coisa)\b/.test(norm)
  );
}

const FLAVOR_TOKENS = new Set([
  'uva', 'laranja', 'limao', 'guarana', 'melancia', 'tangerina', 'morango',
  'abacaxi', 'maracuja', 'caju', 'pessego', 'manga', 'frutas', 'vermelhas', 'maca', 'tonica'
]);

const VARIANT_COLOR_TOKENS = new Set(['prata', 'azul', 'dourada', 'preta', 'verde', 'branca', 'rosa']);

function hasZeroFlag(str = '') {
  const stripped = String(str || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\bsub[\s-]*zero\b/g, 'sub_flag')
    .replace(/\b0[.,]0\s*%?\b/g, ' zero ')
    .replace(/\br\$\s*\d+(?:[.,]\d+)*/gi, ' ')
    .replace(/\b\d+[.,]\d+\b/g, ' ');
  const pre = preNormalizeSizes(stripped);
  const canonToks = canonicalizeQueryTokens(pre);
  const tokSet = new Set(canonToks);
  const joined = canonToks.join(' ');
  if (
    tokSet.has('zero') ||
    tokSet.has('diet') ||
    tokSet.has('00') ||
    /\b(?:heineken|amstel|budweiser|brahma|skol|antarctica|stella|corona|bohemia|kaiser|ecobier|cerveja|coca|guarana|sprite|fanta|pepsi|lata|long|garrafa)\s+0\b|\b0\s+(?:lata|long|269|330|350|355|473|ml)\b/.test(joined) ||
    /\b(?:sem|sen|sm)\s+(?:acucar|acucares|as+ucar|asukar|acuca|alcool|alcol|alcoo)\b/.test(pre) ||
    /\b(?:s|sm)\s*\/\s*(?:acucar(?:es)?|as+ucar|asukar|acuca|alco+l|alcoo)\b/.test(pre) ||
    /\bsem\s+(?:acucar|alcool)\b/.test(joined)
  ) {
    return true;
  }
  return false;
}

function hasRetornavelFlag(str = '') {
  const toks = canonicalizeQueryTokens(str);
  const tokSet = new Set(toks);
  if (tokSet.has('retornavel') || tokSet.has('casco') || tokSet.has('vasilhame')) {
    return true;
  }
  if (tokSet.has('ks') && !hasDescartavelFlag(str)) {
    return true;
  }
  return false;
}

function hasDescartavelFlag(str = '') {
  return canonicalizeQueryTokens(str).includes('descartavel');
}

function hasBarrilFlag(str = '') {
  const tokSet = new Set(canonicalizeQueryTokens(str));
  return tokSet.has('barril') || tokSet.has('keg') || tokSet.has('chopeira');
}

function hasPackFlag(str = '') {
  const raw = String(str || '');
  const norm = normalizeSearchText(raw);
  const tokSet = new Set(canonicalizeQueryTokens(raw));
  return tokSet.has('pack') || tokSet.has('fardo') || tokSet.has('caixa') || tokSet.has('cx') || tokSet.has('engradado') ||
    /\bc\s*\/\s*\d+\b/i.test(raw) ||
    /\bcom\s+\d+\s+(?:latas?|garrafas?|unid|unidades?)\b/.test(norm);
}

function hasLataoFlag(str = '') {
  const toks = canonicalizeQueryTokens(str);
  return toks.includes('latao') || toks.includes('473ml') || toks.includes('550ml');
}

function hasLataOnlyFlag(str = '') {
  const toks = canonicalizeQueryTokens(str);
  const tokSet = new Set(toks);
  if (tokSet.has('latao') || tokSet.has('550ml')) return false;
  if (tokSet.has('lata') || tokSet.has('sleek') || tokSet.has('latinha') || tokSet.has('palito')) return true;
  if (
    tokSet.has('long') ||
    tokSet.has('neck') ||
    tokSet.has('garrafa') ||
    tokSet.has('pet') ||
    tokSet.has('ks') ||
    tokSet.has('retornavel') ||
    tokSet.has('litrao') ||
    tokSet.has('vidro') ||
    tokSet.has('barril') ||
    tokSet.has('romarinho')
  ) {
    return false;
  }
  const sizes = extractSizes(str);
  return sizes.some(sz => sz === '350ml' || sz === '269ml' || sz === '473ml');
}

function hasPetFlag(str = '') {
  const toks = canonicalizeQueryTokens(str);
  return toks.includes('pet') || toks.includes('plastico');
}

function hasLongNeckFlag(str = '') {
  const toks = canonicalizeQueryTokens(str);
  const tokSet = new Set(toks);
  const joined = toks.join(' ');
  if (/\blong\s+neck\b/.test(joined)) return true;
  if (tokSet.has('long') && !tokSet.has('lata') && !tokSet.has('latao') && !tokSet.has('litrao') && !tokSet.has('barril') && !tokSet.has('pet') && !/\bgarrafa\s+600\b/.test(joined)) return true;
  return false;
}

function hasLitraoFlag(str = '') {
  const toks = canonicalizeQueryTokens(str);
  return toks.includes('litrao');
}

function hasGarrafaFlag(str = '') {
  const toks = canonicalizeQueryTokens(str);
  const tokSet = new Set(toks);
  if (
    tokSet.has('lata') ||
    tokSet.has('latao') ||
    tokSet.has('palito') ||
    tokSet.has('sleek') ||
    tokSet.has('latinha') ||
    tokSet.has('barril')
  ) {
    return false;
  }
  if (
    tokSet.has('garrafa') ||
    tokSet.has('vidro') ||
    tokSet.has('litrao') ||
    tokSet.has('romarinho') ||
    tokSet.has('ks') ||
    hasLongNeckFlag(str)
  ) {
    return true;
  }
  const sizes = extractSizes(str);
  // Exclude implicit cans (350ml/269ml/473ml/550ml)
  if (sizes.some(sz => sz === '350ml' || sz === '269ml' || sz === '473ml' || sz === '550ml')) {
    return false;
  }
  return sizes.some(sz => sz === '600ml' || sz === '1l' || sz === '1.5l' || sz === '2l' || sz === '2.5l' || sz === '3l');
}

function hasVidroFlag(str = '') {
  const toks = canonicalizeQueryTokens(str);
  return toks.includes('vidro') || toks.includes('litrao') || hasLongNeckFlag(str);
}

function hasComGasFlag(str = '') {
  const pre = preNormalizeSizes(str);
  if (/\b(?:com|con|cm)\s+g(?:a[sz]|sa|s)\b|\b(?:c|cm)\s*\/\s*g(?:a[sz]|sa|s)?\b|\bc\s+g(?:a[sz]|sa)\b/.test(pre)) {
    return true;
  }
  const joined = canonicalizeQueryTokens(str).join(' ');
  return /\bcom\s+gas\b/.test(joined);
}

function hasSemGasFlag(str = '') {
  const pre = preNormalizeSizes(str);
  if (/\b(?:sem|sen|sm)\s+g(?:a[sz]|sa|s)\b|\b(?:s|sm)\s*\/\s*g(?:a[sz]|sa|s)?\b|\bs\s+g(?:a[sz]|sa)\b/.test(pre)) {
    return true;
  }
  const joined = canonicalizeQueryTokens(str).join(' ');
  return /\bsem\s+gas\b/.test(joined);
}

function extractCleanItemName(raw = '', fallback = '') {
  let s = String(raw || '').trim();
  if (!s) return String(fallback || '').trim();

  // Remove common greeting/question/command prefixes iteratively
  const prefixPatterns = [
    /^(?:oi+|ol[aá]+|opa|eae|e\s+a[ií]|bom\s+dia|boa\s+tarde|boa\s+noite|tudo\s+bem)\b[\s,!?.:-]*/i,
    /^(?:por\s+favor|pfv|pf|por\s+gentileza|amigo|amiga|pessoal)\b[\s,!?.:-]*/i,
    /^(?:vc|voc[eê]|voc[eê]s|vcs)\s+(?:tem|t[eê]m|vendem|vende|trabalham\s+com|trabalha\s+com)\s+/i,
    /^(?:me\s+(?:manda|mande|envia|envie|v[eê]|mostra|mostre|passa|passe)\s+)/i,
    /^(?:a\s+)?(?:foto|imagem)\s+(?:d[aoe]s?\s+)?/i,
    /^(?:tem|t[eê]m|vende|vendem|trabalha\s+com|trabalham\s+com|quero|queria|gostaria\s+de|preciso\s+de|manda|mande|separa|bota|coloca|ve)\s+(?:por\s+acaso\s+|ai\s+|a[ií]\s+|aqui\s+|aquel[ea]s?\s+|ess[ea]s?\s+|est[ea]s?\s+|um\s+|uma\s+|uns\s+|umas\s+|o\s+|a\s+|os\s+|as\s+)?/i,
    /^(?:aquel[ea]s?|ess[ea]s?|est[ea]s?|daquel[ea]s?|dess[ea]s?|dest[ea]s?|um|uma|uns|umas|o|a|os|as)\s+/i
  ];
  for (let pass = 0; pass < 4; pass++) {
    const before = s;
    for (const pat of prefixPatterns) {
      s = s.replace(pat, '');
    }
    if (s === before) break;
  }

  // Strip trailing fluff
  const suffixPatterns = [
    /[\s,!?.:;]+$/,
    /\s+(?:mesmo\s+sem\s+ter|por\s+favor|pfv|pf|pra\s+mim|por\s+gentileza|dispon[ií]vel|dispon[ií]veis|a[ií]|aqui|hoje|agora|t[aá]|viu|hein)\s*[?!.,]*$/i,
    /[\s,!?.:;]+$/
  ];
  for (let pass = 0; pass < 3; pass++) {
    const before = s;
    for (const pat of suffixPatterns) {
      s = s.replace(pat, '');
    }
    if (s === before) break;
  }

  s = s.replace(/\s+/g, ' ').trim();
  if (!s) return String(fallback || '').trim();

  // Capitalize neatly if completely lowercase
  if (s === s.toLowerCase()) {
    s = s.replace(/(^|\s)([a-zà-ÿ])/g, (m, sp, ch) => sp + ch.toUpperCase());
    // Restore common unit casing like "2l" -> "2L", "1,5l" -> "1,5L"
    s = s.replace(/(\d)([lL])\b/g, '$1L').replace(/(\d)(ml|ML|Ml)\b/g, '$1ml');
  }
  return s.slice(0, 80);
}

function classifyQueryIntent(incomingText = '', { history = [], recentOpenOrder = null, pendingStockCheck = null, _vocabCtx = null } = {}) {
  const raw = String(incomingText || '').trim();
  const norm = normalizeSearchText(raw);
  const tokens = canonicalizeQueryTokens(raw, _vocabCtx);
  const tokenSet = new Set(tokens);
  const joined = tokens.join(' ');
  const sizes = extractSizes(raw);

  // Attributes
  const wantsZero = hasZeroFlag(raw);
  const wantsRetornavel = hasRetornavelFlag(raw);
  const wantsDescartavel = hasDescartavelFlag(raw);
  const wantsBarril = hasBarrilFlag(raw);
  const wantsPack = hasPackFlag(raw);
  const wantsLatao = hasLataoFlag(raw);
  const wantsLata = (tokenSet.has('lata') || tokenSet.has('sleek') || tokenSet.has('latinha') || tokenSet.has('palito')) && !tokenSet.has('latao');
  const wantsPet = hasPetFlag(raw);
  const wantsLongNeck = hasLongNeckFlag(raw);
  const wantsLitrao = hasLitraoFlag(raw);
  const wantsGarrafa = tokenSet.has('garrafa') && !wantsLata && !wantsLatao && !wantsBarril;
  const wantsVidro = tokenSet.has('vidro') && !wantsLongNeck && !wantsLitrao;
  const wantsComGas = hasComGasFlag(raw);
  const wantsSemGas = hasSemGasFlag(raw);
  const isWaterGasModifier = wantsComGas || wantsSemGas;

  const isExplicitPhotoRequest = /\b(foto|fotos|imagem|imagens|manda a foto|mandar foto|mande a foto|me manda foto|quero ver|mostra|mostrar)\b/.test(joined) || /\b(foto|fotos|imagem|imagens|quero ver|mostra|mostrar)\b/.test(norm);

  // Detect explicit category signal
  let matchedCategory = null;
  const hasRefrigeranteCat = tokenSet.has('refrigerante');
  const hasCervejaCat = tokenSet.has('cerveja') || tokenSet.has('chopp');
  const hasAguaCat = tokenSet.has('agua') || tokenSet.has('mineral') || tokenSet.has('galao') || tokenSet.has('acqua') || tokenSet.has('aquavita') || tokenSet.has('aquatuba') || tokenSet.has('acquanova');
  const hasGasCat = (
    tokenSet.has('gas') || tokenSet.has('botijao') || tokenSet.has('liquigas') || tokenSet.has('ultragaz') || tokenSet.has('copagas') || tokenSet.has('consigaz')
  ) && !isWaterGasModifier && !hasAguaCat;

  if (hasRefrigeranteCat) matchedCategory = 'Refrigerante';
  else if (hasCervejaCat) matchedCategory = 'Cerveja';
  else if (hasAguaCat || isWaterGasModifier) matchedCategory = 'Água';
  else if (hasGasCat) matchedCategory = 'Gás';

  // Detect known brand signal (respecting Fanta Guaraná vs Guaraná Antarctica vs Antarctica beer)
  let matchedBrand = null;
  for (const b of KNOWN_DRINK_BRANDS) {
    if (b.test(tokens, joined)) {
      matchedBrand = b.key;
      if (!matchedCategory) matchedCategory = b.category;
      break;
    }
  }

  // Known out-of-menu detection (carefully respecting water-only dual brands & "coca original")
  let isOutOfMenuCandidate = false;
  let unknownBrandHint = null;

  for (const phrase of KNOWN_OUT_OF_MENU_MULTI) {
    if (joined.includes(phrase)) {
      isOutOfMenuCandidate = true;
      unknownBrandHint = phrase;
      break;
    }
  }

  if (!isOutOfMenuCandidate) {
    for (const t of tokens) {
      if (KNOWN_OUT_OF_MENU_SINGLE.has(t)) {
        // Exception: "skol beats" handled cleanly (flag "skol beats" only if beats present)
        if (t === 'beats' && tokenSet.has('skol')) {
          isOutOfMenuCandidate = true;
          unknownBrandHint = 'skol beats';
          break;
        }
        // Exception: "ice" inside normal words like "service" won't match token equality;
        // still avoid bare "ice" unless paired with drink word or brand
        if (t === 'ice' && tokens.length === 1) continue;
        // Exception: "51" could be a street address number in "entrega na rua brasil 51"!
        if (t === '51' && /\b(rua|av|avenida|alameda|travessa|casa|apto|bloco|numero|n|entrega|entregar)\b/.test(joined)) continue;
        // Exception: "velho" alone (e.g. "endereco velho"), only flag "velho barreiro"
        if (t === 'velho' && !tokenSet.has('barreiro')) continue;
        isOutOfMenuCandidate = true;
        unknownBrandHint = t;
        break;
      }
    }
  }

  // Special case: "original" is out-of-menu beer brand ONLY when NOT describing Coca/Fanta/Guaraná/Água sabor original
  if (!isOutOfMenuCandidate && tokenSet.has('original')) {
    const isSoftDrinkOrWater = matchedCategory === 'Refrigerante' || matchedCategory === 'Água' || tokenSet.has('coca') || tokenSet.has('fanta') || tokenSet.has('guarana');
    if (!isSoftDrinkOrWater && (hasCervejaCat || /\b(tem|quero|queria|manda|vende|cerveja|pack|lata|600ml|350ml|long|neck|fardo|caixa)\b/.test(joined) || tokens.length <= 2)) {
      isOutOfMenuCandidate = true;
      unknownBrandHint = 'original';
      if (!matchedCategory) matchedCategory = 'Cerveja';
    }
  }

  // Special case: "cerveja sol" / "long neck sol" / "tem sol"
  if (!isOutOfMenuCandidate && tokenSet.has('sol') && (hasCervejaCat || /\b(tem|long neck|lata|garrafa|600ml|350ml)\b/.test(joined))) {
    isOutOfMenuCandidate = true;
    unknownBrandHint = 'sol';
    if (!matchedCategory) matchedCategory = 'Cerveja';
  }

  // Special case: "schin" and "petra" exist ONLY as water in Loja Exemplo.
  // So "guaraná schin" / "cerveja schin" / "refri schin" / "cerveja petra" -> out-of-menu candidate!
  if (!isOutOfMenuCandidate) {
    if (tokenSet.has('schin') && (tokenSet.has('guarana') || hasRefrigeranteCat || hasCervejaCat)) {
      isOutOfMenuCandidate = true;
      unknownBrandHint = 'schin';
      if (tokenSet.has('guarana') || hasRefrigeranteCat) matchedCategory = 'Refrigerante';
      else matchedCategory = 'Cerveja';
    } else if (tokenSet.has('petra') && (hasCervejaCat || hasRefrigeranteCat || tokenSet.has('puro') || tokenSet.has('malte') || tokenSet.has('lata') || tokenSet.has('600ml'))) {
      isOutOfMenuCandidate = true;
      unknownBrandHint = 'petra';
      if (!matchedCategory) matchedCategory = hasRefrigeranteCat ? 'Refrigerante' : 'Cerveja';
    }
  }

  // Clear conflicting matchedBrand when dual/unknown brand explicitly overrides (e.g. "guaraná schin", "cerveja petra")
  if (isOutOfMenuCandidate && ((unknownBrandHint === 'schin' && tokenSet.has('guarana')) || (unknownBrandHint === 'petra' && matchedBrand === 'Petra'))) {
    matchedBrand = null;
  }

  // Also check if query references an already-known pendingStockCheck
  if (pendingStockCheck?.itemName && pendingStockCheck.status === 'owner_confirmed') {
    const pToks = canonicalizeQueryTokens(pendingStockCheck.itemName, _vocabCtx).filter(t => t.length >= 3 && !STOP_WORDS_PT.has(t));
    if (pToks.length > 0 && pToks.some(pt => tokenSet.has(pt))) {
      isOutOfMenuCandidate = false;
    }
  }

  // Detect store_info, payment_info, appointment, order, greeting (inspect canonicalized joined text!)
  const hasAddressDeliveryCtx = /\b(entrega|entregar|entregam|manda aqui|manda na|manda no|rua|avenida|av|bairro|apto|apartamento|bloco|casa)\b/.test(joined);
  const hasOrderVerb = /\b(quero|queria|manda|mande|pode mandar|vou querer|separa|bota|coloca|fecha|fechar|fechado|fechou|pedido|encomenda|adiciona|acrescenta)\b/.test(joined);
  const hasLeadingQty = /\b([1-9]\d*)\s*(x\s*)?(coca|cola|fanta|guarana|heineken|skol|brahma|antarctica|amstel|ecobier|kaiser|cerveja|refrigerante|agua|galao|gas|copagas|consigaz|liquigas|ultragaz|lata|latao|litrao|garrafa|pack|fardo|caixa|barril|aquavita|aquatuba|levity)\b/.test(joined);

  const isStoreInfoSignal = (
    /\b(horario|horarios|funcionamento|que horas|abre|abrem|abrir|fecha|fecham|fechar|endereco|enderecos|onde fica|onde voces ficam|localizacao|telefone|fixo|contato|whatsapp alternativo|outro numero|outro telefone)\b/.test(joined) ||
    /\b(ta|esta|estao|fica|ficam|vcs tao|voces estao)\s+(aberto|aberta|abertos|fechado|fechada|fechados)\b/.test(joined) ||
    /\b(aberto|aberta)\s+(agora|hoje|ainda)\b/.test(joined) ||
    (/\bnumero\b/.test(joined) && /\b(qual|outro|passa|loja|fixo|telefone|contato|zap|whatsapp|de voces)\b/.test(joined))
  ) && !hasAddressDeliveryCtx;

  const isConvenioPaymentPhrase = /\b(convenio|convenho|conveinio|conveino|conveno|marcar|marca ai|marca na conta|marcar na conta|anota na conta|coloca no meu nome|coloca na conta|fiado|pendura|acerto depois)\b/.test(joined);
  const isPaymentInfoSignal = (
    /\b(forma de pagamento|formas de pagamento|como pago|como pagar|meio de pagamento|meios de pagamento|aceita|aceitam|passa cartao|passam cartao|faz fiado|faz convenio|tem convenio|aceita pix|aceita cartao|aceita dinheiro|parcela)\b/.test(joined) ||
    /\b(pix|dinheiro|cartao|debito|credito|convenio)\b/.test(joined)
  );
  const isPaymentQuestion = /\b(forma[s]? de pagamento|como pago|como pagar|aceita|aceitam|passa|passam|faz|tem|quais)\b/.test(joined) && !hasOrderVerb && !hasLeadingQty;

  const isAppointmentSignal = /\b(agendar|agendamento|marcar horario|horarios disponiveis|reservar horario|consulta|sessao)\b/.test(joined) && !isConvenioPaymentPhrase;

  const hasSpecificVariant = (
    sizes.length > 0 ||
    wantsZero ||
    wantsRetornavel ||
    wantsDescartavel ||
    wantsBarril ||
    wantsPack ||
    wantsLatao ||
    wantsLata ||
    wantsPet ||
    wantsLongNeck ||
    wantsLitrao ||
    wantsGarrafa ||
    wantsVidro ||
    wantsComGas ||
    wantsSemGas ||
    tokens.some(t => {
      if (t === 'guarana' && matchedBrand && /guaran/i.test(matchedBrand)) return false;
      return FLAVOR_TOKENS.has(t) || VARIANT_COLOR_TOKENS.has(t);
    })
  );

  const hasPriceAsk = /\b(quanto|qto|qtos|qta|qnt|qnto|qntos|qnta|qntas|kto|valor|preco|custa|custam|sai por|sai a)\b/.test(joined);
  const hasProductEntity = Boolean(matchedBrand || matchedCategory || sizes.length > 0);
  const hasCatalogListCue = /\b(quais|qual|lista|listar|menu|cardapio|catalogo|opcoes|variedades|todas|todos|tudo|mostra|mostrar|tem|vcs tem|voces tem|me manda os|me manda as|manda os|manda as|me manda todas|me manda todos|manda todas|manda todos)\b/.test(joined);
  const isMetaComplaint = isMetaOrComplaintMessage(raw);
  const isCourtesyAck = isCourtesyOrAckMessage(raw);
  const isConfusionCue = isConfusionOrClarificationCue(raw, { hasHistory: Array.isArray(history) && history.length > 0 });
  const isOrderCorrection = isOrderCorrectionOrCancelCue(raw);
  const isCatalogOverview = !hasProductEntity && !isOutOfMenuCandidate && !isStoreInfoSignal && !isPaymentInfoSignal && !isAppointmentSignal && isCatalogOverviewQuery(raw);

  const isGreetingOnly = (
    !hasProductEntity &&
    !isOutOfMenuCandidate &&
    !isStoreInfoSignal &&
    !isPaymentInfoSignal &&
    !isAppointmentSignal &&
    !isExplicitPhotoRequest &&
    !isMetaComplaint &&
    !isConfusionCue &&
    !isCatalogOverview &&
    !recentOpenOrder &&
    /^(?:oi+|ol[aá]+|opa|eae|e\s+a[ií]|bom\s+dia|boa\s+tarde|boa\s+noite|tudo\s+bem|td\s+bem|como\s+vai|salve|fala)(?:\s+(?:pessoal|tudo\s+bem|td\s+bem|boa\s+tarde|boa\s+noite|bom\s+dia|amigo|amiga|ai|clara|galera|gente|chefe|blz|beleza|como\s+vai|joia|certo))*$/.test(norm)
  );

  // Order candidate detection (strictly exclude photo requests, bare/broad list requests, meta-complaints, and out-of-menu)
  const isBroadListOrderExclusion = /\b(ver|saber|lista|listar|opcoes|variedades|quais|todas|todos|tudo|catalogo|cardapio|menu|categorias|marcas|precos|valores|mostra|mostre|mostrar)\b/.test(joined);
  const isOrderCandidate = !isOutOfMenuCandidate && !isExplicitPhotoRequest && !isMetaComplaint && !isCourtesyAck && !isCatalogOverview && (
    (recentOpenOrder && (hasAddressDeliveryCtx || isConvenioPaymentPhrase || /\b(pix|dinheiro|cartao|debito|credito|retirar|retirada|pode confirmar|confirma|fechar|fecha)\b/.test(joined))) ||
    (isConvenioPaymentPhrase && !isPaymentQuestion) ||
    (hasOrderVerb && (hasLeadingQty || /\b(esse|essa|isso|pedido|fechar)\b/.test(joined) || (hasProductEntity && hasSpecificVariant)) && !isBroadListOrderExclusion) ||
    (hasLeadingQty && !/\b(quanto|qto|qnt|qual|quais|foto|imagem|tem)\b/.test(joined))
  );

  let intent = 'general';
  if (isOutOfMenuCandidate && !(isMetaComplaint && !hasProductEntity)) {
    intent = 'stock_check_candidate';
  } else if (isGreetingOnly) {
    intent = 'greeting';
  } else if (isMetaComplaint && !hasProductEntity) {
    intent = 'meta_complaint';
  } else if (isCourtesyAck && !hasProductEntity && !recentOpenOrder) {
    intent = 'general';
  } else if (isCatalogOverview) {
    intent = 'catalog_overview';
  } else if (isOrderCandidate) {
    intent = 'order_candidate';
  } else if (isStoreInfoSignal && !hasProductEntity && !hasPriceAsk) {
    intent = 'store_info';
  } else if (isPaymentInfoSignal && (isPaymentQuestion || (!hasProductEntity && !recentOpenOrder))) {
    intent = 'payment_info';
  } else if (isAppointmentSignal) {
    intent = 'appointment_candidate';
  } else if (matchedBrand && !hasSpecificVariant && !hasPriceAsk && !isExplicitPhotoRequest) {
    intent = 'brand_list';
  } else if (matchedBrand && (hasSpecificVariant || hasPriceAsk || isExplicitPhotoRequest)) {
    // e.g. "quais cocas colas vc tem?" / "me manda todas as cocas q vc tem" -> brand_list;
    // "quanto tá a coca 2l?" or "quero ver a foto da coca cola 350ml lata" -> product_exact!
    if (!hasSpecificVariant && hasCatalogListCue && /\b(quais|opcoes|tipos|lista|todas|todos|tudo)\b/.test(joined)) {
      intent = 'brand_list';
    } else {
      intent = 'product_exact';
    }
  } else if (matchedCategory && !matchedBrand && !hasSpecificVariant && !hasPriceAsk) {
    intent = 'category_list';
  } else if (matchedCategory && hasSpecificVariant) {
    intent = 'product_exact';
  } else if (isStoreInfoSignal) {
    intent = 'store_info';
  } else if (isPaymentInfoSignal) {
    intent = 'payment_info';
  } else if (hasPriceAsk || isExplicitPhotoRequest || sizes.length > 0) {
    intent = 'product_exact';
  }

  // Only exclude Zero when querying a specific product/order without asking for Zero!
  const excludesZero = !wantsZero && (intent === 'product_exact' || intent === 'order_candidate');

  const rawExtracted = isOutOfMenuCandidate
    ? extractCleanItemName(raw, unknownBrandHint || raw)
    : (matchedBrand || (hasProductEntity ? extractCleanItemName(raw) : null));
  const extractedItemName = (isOutOfMenuCandidate && isSuspiciousStockItemLabel(rawExtracted))
    ? (unknownBrandHint ? extractCleanItemName(unknownBrandHint, '') : null)
    : rawExtracted;

  return {
    intent,
    matchedCategory,
    matchedBrand,
    attributes: {
      wantsZero,
      excludesZero,
      wantsRetornavel,
      wantsDescartavel,
      wantsVidro,
      wantsLongNeck,
      wantsLitrao,
      wantsGarrafa,
      wantsLata,
      wantsLatao,
      wantsPet,
      wantsBarril,
      wantsPack,
      wantsComGas,
      wantsSemGas,
      sizes
    },
    isExplicitPhotoRequest,
    isOutOfMenuCandidate,
    isMetaComplaint,
    isConfusionCue,
    isOrderCorrection,
    isCourtesyAck,
    isCatalogOverview,
    unknownBrandHint,
    extractedItemName
  };
}

/**
 * Dynamic category helpers (works for ANY workspace, not hardcoded to Loja Exemplo).
 */
function productMatchesCategory(product, targetCategory) {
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

function productMatchesBrand(product, brandKey) {
  if (!brandKey) return true;
  const pToks = canonicalizeQueryTokens(product?.name || '');
  const pTokSet = new Set(pToks);
  const bNorm = normalizeSearchText(brandKey);

  if (bNorm === 'coca cola') {
    return pTokSet.has('coca');
  }
  if (bNorm === 'guarana antarctica') {
    return pTokSet.has('guarana') && !pTokSet.has('fanta');
  }
  if (bNorm === 'antarctica') {
    return pTokSet.has('antarctica') && !pTokSet.has('guarana');
  }
  if (bNorm === 'fanta') {
    return pTokSet.has('fanta');
  }
  const bToks = canonicalizeQueryTokens(brandKey).filter(t => t.length >= 2);
  return bToks.length > 0 && bToks.every(t => pTokSet.has(t));
}

function getDistinctiveQueryTokens(tokens = []) {
  return tokens.filter(t =>
    t.length >= 3 &&
    !STOP_WORDS_PT.has(t) &&
    !GENERIC_DRINK_WORDS.has(t) &&
    !NON_PRODUCT_AVAIL_WORDS.has(t) &&
    !/^\d+(?:\.\d+)?(ml|l|kg|g)$/.test(t) &&
    !/^(?:k{3,}|(?:rs){2,}|(?:ha){2,}|(?:he){2,}|(?:hu[ea]){2,})$/.test(t)
  );
}

function getProductBrandGroup(product) {
  const toks = canonicalizeQueryTokens(product?.name || '');
  const set = new Set(toks);
  for (const b of KNOWN_DRINK_BRANDS) {
    if (b.test(toks, toks.join(' '))) return b.key;
  }
  const firstDistinct = toks.find(t => t.length >= 3 && !GENERIC_DRINK_WORDS.has(t) && !STOP_WORDS_PT.has(t));
  return firstDistinct || normalizeSearchText(product?.name || '').slice(0, 12);
}

function sizeSortWeight(product) {
  const name = normalizeSearchText(product?.name || '');
  const sizes = extractSizes(product?.name || '');
  const isZero = hasZeroFlag(product?.name || '');
  const isRet = hasRetornavelFlag(product?.name || '');
  let w = 0;
  if (isZero) w += 40;
  if (isRet) w += 30;
  if (product?.imageUrl) w -= 8;
  if (Number(product?.interestCount || 0) > 0) w -= 5;
  if (sizes.includes('350ml')) w -= 6;
  else if (sizes.includes('2l')) w -= 6;
  else if (sizes.includes('600ml')) w -= 5;
  else if (sizes.includes('473ml')) w -= 4;
  else if (sizes.includes('1l') || sizes.includes('1.5l')) w -= 3;
  else if (sizes.includes('20l')) w -= 6;
  else if (sizes.includes('5l')) w -= 4;
  if (name.includes('pack') || name.includes('caixa') || name.includes('fardo')) w += 15;
  if (product?.availability === 'esgotado') w += 25;
  return w;
}

function diversifyByBrand(list, maxCount) {
  if (list.length <= maxCount) return list;
  const buckets = new Map();
  for (const p of list) {
    const g = getProductBrandGroup(p);
    if (!buckets.has(g)) buckets.set(g, []);
    buckets.get(g).push(p);
  }
  const groups = Array.from(buckets.values());
  const out = [];
  let round = 0;
  while (out.length < maxCount) {
    let added = false;
    for (const grp of groups) {
      if (round < grp.length) {
        out.push(grp[round]);
        added = true;
        if (out.length >= maxCount) break;
      }
    }
    if (!added) break;
    round += 1;
  }
  return out;
}

function buildCategorySummary(activeProducts = []) {
  const counts = new Map();
  for (const p of activeProducts) {
    const c = String(p?.category || 'Produto').trim() || 'Produto';
    counts.set(c, (counts.get(c) || 0) + 1);
  }
  return Array.from(counts.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 14)
    .map(([c, n]) => `${c} (${n})`)
    .join(', ');
}

function inferDynamicCategoryFromProducts(activeProducts, tokens) {
  const tokSet = new Set(tokens);
  const categories = Array.from(new Set(activeProducts.map(p => String(p?.category || '').trim()).filter(Boolean)));
  for (const cat of categories) {
    const cToks = canonicalizeQueryTokens(cat).filter(t => t.length >= 3 && !STOP_WORDS_PT.has(t));
    if (cToks.length > 0 && cToks.some(ct => tokSet.has(ct))) {
      return cat;
    }
  }
  return null;
}

function inferDynamicBrandFromProducts(activeProducts, tokens) {
  const distinct = getDistinctiveQueryTokens(tokens);
  if (distinct.length === 0) return null;
  for (const d of distinct) {
    if (d.length < 4) continue;
    const hits = activeProducts.filter(p => canonicalizeQueryTokens(p?.name || '').includes(d));
    if (hits.length > 0) return d;
  }
  return null;
}

function scoreProductForQuery(product, { tokens, classification, primarySet }) {
  const pNameToks = normalizeCatalogTokensOnly(getProductSearchText(product));
  const pNameSet = new Set(pNameToks);
  const pSizes = extractSizes(product?.name || '');
  const attrs = classification.attributes || {};
  let score = 0;

  for (const qt of primarySet) {
    if (pNameSet.has(qt)) score += 16;
    else if (tokenMatchesWordOrPrefix(pNameToks, pNameSet, qt)) score += 10;
  }

  // Size exactness
  if (attrs.sizes.length > 0) {
    const sizeMatch = attrs.sizes.some(sz => pSizes.includes(sz));
    score += sizeMatch ? 35 : -30;
  }

  // Zero vs Normal
  const pIsZero = hasZeroFlag(product?.name || '');
  if (attrs.wantsZero) score += pIsZero ? 30 : -30;
  else if (attrs.excludesZero) score += pIsZero ? -30 : 12;

  // Retornável vs Descartável/Normal
  const pIsRet = hasRetornavelFlag(product?.name || '');
  if (attrs.wantsRetornavel) score += pIsRet ? 30 : -25;
  else if (attrs.wantsDescartavel) score += pIsRet ? -25 : 10;
  else score += pIsRet ? -15 : 8;

  // Packaging
  if (attrs.wantsBarril) score += hasBarrilFlag(product?.name || '') ? 25 : -25;
  if (attrs.wantsPack) score += hasPackFlag(product?.name || '') ? 25 : -25;
  if (attrs.wantsLatao) score += hasLataoFlag(product?.name || '') ? 20 : -15;
  if (attrs.wantsLata && !attrs.wantsLatao) score += hasLataOnlyFlag(product?.name || '') ? 20 : -12;
  if (attrs.wantsPet) score += hasPetFlag(product?.name || '') ? 18 : -6;
  if (attrs.wantsLongNeck) score += hasLongNeckFlag(product?.name || '') ? 22 : -18;
  if (attrs.wantsLitrao) score += hasLitraoFlag(product?.name || '') ? 22 : -18;
  if (attrs.wantsGarrafa) score += hasGarrafaFlag(product?.name || '') ? 20 : -16;
  if (attrs.wantsVidro) score += hasVidroFlag(product?.name || '') ? 18 : -8;
  if (attrs.wantsComGas) score += hasComGasFlag(product?.name || '') ? 22 : -18;
  if (attrs.wantsSemGas) score += hasSemGasFlag(product?.name || '') ? 22 : -18;

  // Flavor & color variants
  for (const t of tokens) {
    if (FLAVOR_TOKENS.has(t) || VARIANT_COLOR_TOKENS.has(t)) {
      score += pNameSet.has(t) ? 28 : -16;
    }
  }

  // Prefer single units over pack/caixa unless asked
  const wantsPack = tokens.some(t => t === 'pack' || t === 'caixa' || t === 'fardo' || t === 'engradado');
  const pIsPack = pNameSet.has('pack') || pNameSet.has('caixa') || pNameSet.has('fardo') || pNameSet.has('engradado');
  if (wantsPack) score += pIsPack ? 20 : -10;
  else if (pIsPack) score -= 12;

  score -= Math.round(sizeSortWeight(product) / 4);
  return score;
}

function retrieveCatalogForQuery(products = [], {
  incomingText = '',
  history = [],
  recentOpenOrder = null,
  pendingStockCheck = null,
  maxCount = 35
} = {}) {
  const activeProducts = (Array.isArray(products) ? products : []).filter(p => p && p.active !== false);
  const vocabCtx = getCatalogVocabContext(Array.isArray(products) ? products : activeProducts);
  const categorySummary = buildCategorySummary(activeProducts);
  const classification = classifyQueryIntent(incomingText, { history, recentOpenOrder, pendingStockCheck, _vocabCtx: vocabCtx });
  const tokens = canonicalizeQueryTokens(incomingText, vocabCtx);
  const canonJoined = tokens.join(' ');
  const normIn = normalizeSearchText(incomingText);

  // Enrich classification dynamically for non-Top-Beer workspaces (never hijack meta/overview/greetings!)
  const skipDynamicCatalogMatch = ['greeting', 'store_info', 'payment_info', 'catalog_overview', 'meta_complaint'].includes(classification.intent) || classification.isCourtesyAck;
  if (!skipDynamicCatalogMatch && !classification.matchedCategory && activeProducts.length > 0 && !classification.isOutOfMenuCandidate) {
    const dynTokens = (classification.attributes?.wantsComGas || classification.attributes?.wantsSemGas)
      ? tokens.filter(t => t !== 'gas')
      : tokens;
    const dynCat = inferDynamicCategoryFromProducts(activeProducts, dynTokens);
    if (dynCat) {
      classification.matchedCategory = dynCat;
      if (classification.intent === 'general') classification.intent = 'category_list';
    }
  }
  if (!skipDynamicCatalogMatch && !classification.matchedBrand && !classification.isOutOfMenuCandidate && activeProducts.length > 0) {
    const dynBrand = inferDynamicBrandFromProducts(activeProducts, tokens);
    if (dynBrand && !classification.matchedCategory) {
      classification.matchedBrand = dynBrand;
      if (classification.intent === 'general') classification.intent = 'brand_list';
    }
  }

  // No catalog dump for greeting / store_info / payment_info / catalog_overview / meta_complaint / courtesy ack
  if (['greeting', 'store_info', 'payment_info', 'catalog_overview', 'meta_complaint'].includes(classification.intent) || classification.isCourtesyAck) {
    return {
      classification,
      candidates: [],
      isSubset: activeProducts.length > 0,
      categorySummary,
      exactBrandMismatch: false,
      isOutOfMenu: false,
      formattedSummaryText: ''
    };
  }

  // Check if owner already confirmed this exact out-of-menu item
  const matchesOwnerConfirmed = (() => {
    if (!pendingStockCheck || pendingStockCheck.status !== 'owner_confirmed' || !pendingStockCheck.itemName) return false;
    const itemNorm = normalizeSearchText(pendingStockCheck.itemName);
    if (itemNorm.length >= 3 && normIn.includes(itemNorm)) return true;
    const pToks = Array.from(new Set(getDistinctiveQueryTokens(canonicalizeQueryTokens(pendingStockCheck.itemName, vocabCtx))));
    if (pToks.length === 0) return false;
    const qDistinct = Array.from(new Set(getDistinctiveQueryTokens(tokens)));
    const tSet = new Set(tokens);
    const hits = pToks.filter(pt => tSet.has(pt)).length;
    const maxDistinct = Math.max(pToks.length, qDistinct.length);
    const required = maxDistinct >= 2 ? 2 : 1;
    return hits >= required;
  })();

  // Verify out-of-menu candidates dynamically against activeProducts (respecting category!)
  if (classification.isOutOfMenuCandidate && !matchesOwnerConfirmed) {
    const hintToks = canonicalizeQueryTokens(classification.unknownBrandHint || '', vocabCtx).filter(t => t.length >= 2);
    const categoryPool = classification.matchedCategory
      ? activeProducts.filter(p => productMatchesCategory(p, classification.matchedCategory))
      : activeProducts;

    const realMatch = hintToks.length > 0
      ? categoryPool.filter(p => {
          const pSet = new Set(normalizeCatalogTokensOnly(getProductSearchText(p)));
          return hintToks.every(ht => pSet.has(ht));
        })
      : [];

    if (realMatch.length === 0) {
      return {
        classification,
        candidates: [],
        isSubset: activeProducts.length > 0,
        categorySummary,
        exactBrandMismatch: true,
        isOutOfMenu: true,
        formattedSummaryText: `Item fora do catálogo: ${classification.extractedItemName || classification.unknownBrandHint || incomingText}`
      };
    }
    // The workspace actually sells this item! Proceed normally.
    classification.isOutOfMenuCandidate = false;
    if (classification.intent === 'stock_check_candidate') {
      classification.intent = classification.attributes.sizes.length > 0 ? 'product_exact' : 'brand_list';
    }
  }

  // Check whether catalog actually uses the requested category name (multi-tenant safety)
  const matchedBrands = getAllMatchedBrands(tokens, canonJoined);
  const isMultiBrand = matchedBrands.length > 1 && !classification.isOutOfMenuCandidate;
  const hasMatchingCategoryInCatalog = classification.matchedCategory
    ? activeProducts.some(p => productMatchesCategory(p, classification.matchedCategory))
    : false;

  let pool = activeProducts;
  if (isMultiBrand) {
    pool = activeProducts.filter(p => matchedBrands.some(b => {
      const brandOk = productMatchesBrand(p, b.key);
      if (!brandOk) return false;
      const catExists = activeProducts.some(ap => productMatchesCategory(ap, b.category));
      return !catExists || productMatchesCategory(p, b.category);
    }));
  } else {
    if (classification.matchedCategory && hasMatchingCategoryInCatalog) {
      pool = pool.filter(p => productMatchesCategory(p, classification.matchedCategory));
    }

    if (classification.matchedBrand) {
      const brandPool = pool.filter(p => productMatchesBrand(p, classification.matchedBrand));
      if (brandPool.length > 0) {
        pool = brandPool;
      } else if (!hasMatchingCategoryInCatalog) {
        // Check across full catalog only when category doesn't exist at all in workspace
        const globalBrandPool = activeProducts.filter(p => productMatchesBrand(p, classification.matchedBrand));
        if (globalBrandPool.length > 0) pool = globalBrandPool;
      } else {
        // Known brand not found in its expected category -> out-of-menu
        return {
          classification,
          candidates: [],
          isSubset: activeProducts.length > 0,
          categorySummary,
          exactBrandMismatch: true,
          isOutOfMenu: true,
          formattedSummaryText: `Marca fora do catálogo: ${classification.matchedBrand}`
        };
      }
    }
  }

  // Check explicit availability questions ("tem X?", "vendem X?") for genuine unknown product/flavor tokens ONLY.
  // NEVER fire on meta-complaints, negations ("n tem", "nao tem"), courtesy phrases, typo'd stop/store/payment words, or broad brand/category list requests!
  const hasNegatedTem = /\b(n|nao|num)\s+(tem|t[eê]m|vende|vendem)\b/.test(normIn) || /\b(n|nao|num)\s+(tem|vende|vendem)\b/.test(canonJoined);
  const isNonProductPolicyAsk = tokens.some(t => {
    if (NON_PRODUCT_AVAIL_WORDS.has(t)) return true;
    if (vocabCtx.productExactSet.has(t) || KNOWN_OUT_OF_MENU_SINGLE.has(t)) return false;
    const shieldHit = resolveShieldToken(t);
    return Boolean(shieldHit && NON_PRODUCT_AVAIL_WORDS.has(shieldHit));
  }) && !classification.matchedBrand && !classification.matchedCategory;
  const isBroadListPhrasing = (
    (/\b(todas|todos|tudo|quais|lista|listar|catalogo|cardapio|menu|opcoes|variedades|o que (vc|voce|vcs) tem)\b/.test(canonJoined) &&
      (Boolean(classification.matchedBrand || classification.matchedCategory) && pool.length > 0)) ||
    /\b(essas?|esses?|isso)\s+(?:sao\s+)?(?:todas|todos|tudo|as\s+unicas|os\s+unicos)\b/.test(normIn) ||
    /\b(?:so|apenas|somente)\s+tem\s+(?:essas?|esses?|isso)\b/.test(normIn) ||
    /\btem\s+(?:mais|outras?)\s+(?:marcas?|opcoes?|modelos?|tamanhos?|tipos?|sabores?|variedades?)\b/.test(normIn)
  );
  const isExplicitAvailAsk = (
    !classification.isMetaComplaint &&
    !classification.isCourtesyAck &&
    !classification.isCatalogOverview &&
    !isNonProductPolicyAsk &&
    !hasNegatedTem &&
    !isBroadListPhrasing &&
    (/\b(tem|t[eê]m|vende|vendem|trabalha com|trabalham com)\b/.test(normIn) || /\b(tem|vende|vendem|trabalha com|trabalham com)\b/.test(canonJoined))
  );
  const distinctTokens = getDistinctiveQueryTokens(tokens);
  if (isExplicitAvailAsk && !matchesOwnerConfirmed && distinctTokens.length > 0) {
    const unmatchedDistinct = distinctTokens.filter(dt =>
      !pool.some(p => {
        const pToks = normalizeCatalogTokensOnly(getProductSearchText(p));
        const pSet = new Set(pToks);
        return tokenMatchesWordOrPrefix(pToks, pSet, dt);
      })
    );
    // Guard: ignore matched brand/category canonical tokens + stop/store/payment typo shield
    const brandTokSet = new Set(
      (isMultiBrand ? matchedBrands.map(b => b.key) : [classification.matchedBrand || ''])
        .flatMap(bk => canonicalizeQueryTokens(bk, vocabCtx))
    );
    const catTokSet = new Set(
      (isMultiBrand ? matchedBrands.map(b => b.category) : [classification.matchedCategory || ''])
        .flatMap(ck => canonicalizeQueryTokens(ck, vocabCtx))
    );
    const trulyMissing = unmatchedDistinct.filter(dt =>
      !brandTokSet.has(dt) &&
      !catTokSet.has(dt) &&
      !isNonProductShieldToken(dt, vocabCtx)
    );
    // Trigger stock_check ONLY if every trulyMissing token looks like a real product/flavor word (not meta/conversational)
    const missingCleanLabel = trulyMissing.length > 0
      ? (classification.matchedBrand
          ? `${classification.matchedBrand} ${extractCleanItemName(trulyMissing.join(' '), '')}`.trim()
          : extractCleanItemName(incomingText, trulyMissing.join(' ')))
      : '';
    const candidateItemLabel = (missingCleanLabel && !isSuspiciousStockItemLabel(missingCleanLabel))
      ? missingCleanLabel
      : extractCleanItemName(trulyMissing.join(' '), '');
    if (
      trulyMissing.length > 0 &&
      !trulyMissing.some(t => STOCK_ITEM_FORBIDDEN_WORDS.has(t)) &&
      candidateItemLabel &&
      !isSuspiciousStockItemLabel(candidateItemLabel)
    ) {
      return {
        classification: {
          ...classification,
          isOutOfMenuCandidate: true,
          unknownBrandHint: trulyMissing[0],
          extractedItemName: candidateItemLabel,
          intent: 'stock_check_candidate'
        },
        candidates: [],
        isSubset: activeProducts.length > 0,
        categorySummary,
        exactBrandMismatch: true,
        isOutOfMenu: true,
        formattedSummaryText: `Item fora do catálogo: ${candidateItemLabel}`
      };
    }
  }

  // Handle "general" and pure follow-up/comparison/packaging-answer asks (never dump unrelated products!)
  const attrs = classification.attributes;
  const FOLLOWUP_MODIFIER_WORDS = new Set([
    'barata', 'barato', 'baratinha', 'baratinho', 'cara', 'caro', 'menor', 'maior',
    'preco', 'precos', 'valor', 'valores', 'quanto', 'custa', 'custam', 'sai',
    'primeira', 'primeiro', 'segunda', 'segundo', 'terceira', 'terceiro',
    'zero', 'zeros', 'diet', 'normal', 'comum', 'tradicional',
    'opcao', 'opcoes', 'dessas', 'desses', 'delas', 'deles', 'dela', 'dele', 'conta'
  ]);
  const contentDistinct = distinctTokens.filter(t => !FOLLOWUP_MODIFIER_WORDS.has(t));
  const wantsNormalFollowUp = /\b(normal|comum|tradicional|nao\s+zero|n\s+zero|sem\s+ser\s+zero)\b/.test(normIn);
  const wantsPackagingOnlyFollowUp = (
    !classification.matchedCategory &&
    !classification.matchedBrand &&
    attrs.sizes.length === 0 &&
    contentDistinct.length === 0 &&
    (
      attrs.wantsRetornavel ||
      attrs.wantsDescartavel ||
      attrs.wantsBarril ||
      attrs.wantsPack ||
      attrs.wantsLata ||
      attrs.wantsLatao ||
      attrs.wantsPet ||
      attrs.wantsLongNeck ||
      attrs.wantsLitrao ||
      attrs.wantsGarrafa ||
      attrs.wantsVidro ||
      attrs.wantsComGas ||
      attrs.wantsSemGas
    )
  );
  const hasAnySignal = Boolean(
    classification.matchedCategory ||
    classification.matchedBrand ||
    attrs.sizes.length > 0 ||
    contentDistinct.length > 0 ||
    attrs.wantsRetornavel ||
    attrs.wantsDescartavel ||
    attrs.wantsBarril ||
    attrs.wantsPack ||
    attrs.wantsLata ||
    attrs.wantsLatao ||
    attrs.wantsPet ||
    attrs.wantsLongNeck ||
    attrs.wantsLitrao ||
    attrs.wantsGarrafa ||
    attrs.wantsVidro ||
    attrs.wantsComGas ||
    attrs.wantsSemGas
  );

  if (!hasAnySignal || wantsPackagingOnlyFollowUp) {
    // Strict follow-up resolution (NEVER bag-of-words match "antarctica" -> Guaraná Antarctica!)
    const isFollowUp = (
      wantsPackagingOnlyFollowUp ||
      wantsNormalFollowUp ||
      /\b(ela|ele|eles|elas|del[ae]s?|ess[ae]s?|iss[oa]|dess[ae]s?|aquel[ae]s?|quanto|qto|qnt|valor|prec[oa]|foto|imagem|manda|mais\s+barat[ao]?|mais\s+car[ao]?|menor\s+preco|maior\s+preco|primeir[ao]|segund[ao]|terceir[ao]|opcao\s+[123]|(?:a|o)\s+[123]|zero|sem\s+alcool|sem\s+acucar|diet|pode\s+ser)\b/.test(normIn) ||
      /\b(quanto|valor|prec[oa]|foto|imagem|manda|mais\s+barat[ao]?|mais\s+car[ao]?|menor\s+preco|maior\s+preco|zero|sem\s+alcool|sem\s+acucar|diet)\b/.test(canonJoined)
    );
    if (isFollowUp && (recentOpenOrder?.items?.length || history.length > 0)) {
      const parsePriceNum = (val) => {
        const s = String(val || '').replace(/[^\d.,]/g, '');
        if (!s) return 0;
        const n = s.includes(',') ? parseFloat(s.replace(/\./g, '').replace(',', '.')) : parseFloat(s);
        return Number.isFinite(n) && n > 0 ? n : 0;
      };
      const byId = new Map(activeProducts.map(p => [String(p.id), p]));

      const extractProductsFromAssistantText = (txt = '') => {
        const replyNorm = normalizeSearchText(txt);
        if (!replyNorm) return [];
        const sortedByLen = [...activeProducts]
          .filter(p => normalizeSearchText(p?.name || '').length >= 6)
          .sort((a, b) => String(b.name || '').length - String(a.name || '').length);
        const spans = [];
        const found = [];
        for (const p of sortedByLen) {
          const pNorm = normalizeSearchText(p.name);
          let searchFrom = 0;
          let matchedPos = -1;
          while (searchFrom <= replyNorm.length - pNorm.length) {
            const idx = replyNorm.indexOf(pNorm, searchFrom);
            if (idx === -1) break;
            const end = idx + pNorm.length;
            const boundaryOk = (idx === 0 || replyNorm[idx - 1] === ' ') && (end === replyNorm.length || replyNorm[end] === ' ');
            const overlaps = spans.some(([s, e]) => idx < e && end > s);
            if (boundaryOk && !overlaps) {
              matchedPos = idx;
              spans.push([idx, end]);
              break;
            }
            searchFrom = idx + 1;
          }
          if (matchedPos >= 0) found.push({ p, pos: matchedPos });
        }
        return found.sort((a, b) => a.pos - b.pos).map(x => x.p);
      };

      const revHistory = [...(history || [])].reverse();
      // Scan back for the latest assistant message that carried cards or mentioned real catalog products
      let prevCardProducts = [];
      let prevTextProducts = [];
      for (const m of revHistory) {
        if (!m || (m.sender !== 'assistant' && m.sender !== 'bot')) continue;
        const rawCards = Array.isArray(m.productCards) && m.productCards.length > 0
          ? m.productCards
          : (Array.isArray(m.matchedProducts) && m.matchedProducts.length > 0
              ? m.matchedProducts
              : (m.productCard ? [m.productCard] : []));
        const resolvedCards = rawCards.map(c => {
          const cid = String(c?.id || c?.productId || '').trim();
          if (cid && byId.has(cid)) return byId.get(cid);
          const cnameNorm = normalizeSearchText(c?.name || '');
          if (cnameNorm.length >= 4) {
            return activeProducts.find(p => normalizeSearchText(p?.name || '') === cnameNorm) || null;
          }
          return null;
        }).filter(Boolean);
        if (resolvedCards.length > 0) {
          prevCardProducts = resolvedCards;
          break;
        }
        const fromText = m.text ? extractProductsFromAssistantText(m.text) : [];
        if (fromText.length > 0) {
          prevTextProducts = fromText;
          break;
        }
      }

      // Scan back past confusion cues / short acks to find last substantive customer query
      let prevClass = null;
      for (const m of revHistory) {
        if (!m || m.sender !== 'customer' || !m.text) continue;
        if (normalizeSearchText(m.text) === normIn) continue;
        if (isConfusionOrClarificationCue(m.text) || isCourtesyOrAckMessage(m.text)) continue;
        const c = classifyQueryIntent(m.text);
        if (c.matchedBrand || c.matchedCategory || (c.attributes?.sizes || []).length > 0) {
          prevClass = c;
          break;
        }
        if (!prevClass) prevClass = c;
      }

      // 3) Category / brand (+ prior size!) scope from previous customer turn
      const prevScopePool = (() => {
        if (!prevClass) return [];
        const hasCat = prevClass.matchedCategory && activeProducts.some(p => productMatchesCategory(p, prevClass.matchedCategory));
        let sPool = [];
        if (prevClass.matchedBrand) {
          const bPool = activeProducts.filter(p =>
            productMatchesBrand(p, prevClass.matchedBrand) &&
            (!hasCat || productMatchesCategory(p, prevClass.matchedCategory))
          );
          if (bPool.length > 0) sPool = bPool;
        }
        if (sPool.length === 0 && hasCat) {
          sPool = activeProducts.filter(p => productMatchesCategory(p, prevClass.matchedCategory));
        }
        if (sPool.length > 0 && Array.isArray(prevClass.attributes?.sizes) && prevClass.attributes.sizes.length > 0) {
          const sized = sPool.filter(p => {
            const pSizes = extractSizes(p?.name || '');
            return prevClass.attributes.sizes.some(sz => pSizes.includes(sz));
          });
          if (sized.length > 0) sPool = sized;
        }
        return sPool;
      })();

      // 4) Open order exact product fallback
      const openOrderProducts = (recentOpenOrder?.items || []).map(it => {
        if (it?.productId && byId.has(String(it.productId))) return byId.get(String(it.productId));
        const itNorm = normalizeSearchText(it?.product || '');
        return itNorm ? activeProducts.find(p => normalizeSearchText(p.name) === itNorm) : null;
      }).filter(Boolean);

      const wantsCheapest = /\b(mais\s+barat[ao]?|menor\s+preco|em\s+conta|baratinh[ao])\b/.test(canonJoined) || /\b(mais\s+barat[ao]?|menor\s+preco|em\s+conta|baratinh[ao])\b/.test(normIn);
      const wantsMostExpensive = /\b(mais\s+car[ao]?|maior\s+preco)\b/.test(canonJoined) || /\b(mais\s+car[ao]?|maior\s+preco)\b/.test(normIn);
      const wantsZeroFollowUp = /\b(zero|sem\s+alcool|sem\s+acucar|diet)\b/.test(canonJoined) || /\b(zero|sem\s+alcool|sem\s+acucar|diet)\b/.test(normIn);
      const ordinalIdx = /\b(?:primeir[ao]|opcao\s+1|(?:^|\s)[ao]\s+1(?:\s|$))\b/.test(normIn) ? 0
        : (/\b(?:segund[ao]|opcao\s+2|(?:^|\s)[ao]\s+2(?:\s|$))\b/.test(normIn) ? 1
        : (/\b(?:terceir[ao]|opcao\s+3|(?:^|\s)[ao]\s+3(?:\s|$))\b/.test(normIn) ? 2 : -1));

      const applyPackagingFilter = (basePool) => {
        if (!Array.isArray(basePool) || basePool.length === 0) return [];
        let out = basePool;
        if (attrs.wantsLongNeck) out = out.filter(p => hasLongNeckFlag(p?.name || ''));
        if (attrs.wantsLitrao) out = out.filter(p => hasLitraoFlag(p?.name || ''));
        if (attrs.wantsGarrafa) out = out.filter(p => hasGarrafaFlag(p?.name || ''));
        if (attrs.wantsVidro) out = out.filter(p => hasVidroFlag(p?.name || ''));
        if (attrs.wantsRetornavel) out = out.filter(p => hasRetornavelFlag(p?.name || ''));
        if (attrs.wantsDescartavel) {
          const explicitDesc = out.filter(p => hasDescartavelFlag(p?.name || ''));
          if (explicitDesc.length > 0) {
            out = explicitDesc;
          } else {
            const nonRetNonVidro = out.filter(p => !hasRetornavelFlag(p?.name || '') && !hasVidroFlag(p?.name || ''));
            out = nonRetNonVidro.length > 0 ? nonRetNonVidro : out.filter(p => !hasRetornavelFlag(p?.name || ''));
          }
        }
        if (attrs.wantsLatao) out = out.filter(p => hasLataoFlag(p?.name || ''));
        else if (attrs.wantsLata) out = out.filter(p => hasLataOnlyFlag(p?.name || ''));
        if (attrs.wantsPet) out = out.filter(p => hasPetFlag(p?.name || ''));
        if (attrs.wantsBarril) out = out.filter(p => hasBarrilFlag(p?.name || ''));
        if (attrs.wantsPack) out = out.filter(p => hasPackFlag(p?.name || ''));
        if (attrs.wantsComGas) out = out.filter(p => hasComGasFlag(p?.name || ''));
        if (attrs.wantsSemGas) out = out.filter(p => hasSemGasFlag(p?.name || ''));
        return out;
      };

      const contextBase = prevCardProducts.length > 0
        ? prevCardProducts
        : (prevTextProducts.length > 0 ? prevTextProducts : (prevScopePool.length > 0 ? prevScopePool : openOrderProducts));

      const isAllBrandsFollowUp = (
        /\b(essas?|esses?|isso)\s+(?:sao\s+)?(?:todas|todos|tudo|as\s+unicas|os\s+unicos)\b/.test(normIn) ||
        /\b(?:so|apenas|somente)\s+tem\s+(?:essas?|esses?|isso)\b/.test(normIn) ||
        /\btem\s+(?:mais|outras?)\s+(?:marcas?|opcoes?|modelos?|tamanhos?|tipos?|sabores?|variedades?)\b/.test(normIn)
      );
      let resolved = [];
      if (ordinalIdx >= 0) {
        const baseList = prevCardProducts.length > 0 ? prevCardProducts : (prevTextProducts.length > 0 ? prevTextProducts : prevScopePool);
        if (baseList[ordinalIdx]) resolved = [baseList[ordinalIdx]];
      } else if (isAllBrandsFollowUp && prevScopePool.length > 0) {
        resolved = deduplicateIdenticalSkus(prevScopePool);
      } else if (wantsPackagingOnlyFollowUp) {
        // Prefer filtering the exact offered cards/text first; broaden to prevScopePool if cards didn't contain that packaging
        resolved = applyPackagingFilter(contextBase);
        if (resolved.length === 0 && prevScopePool.length > 0 && contextBase !== prevScopePool) {
          resolved = applyPackagingFilter(prevScopePool);
        }
      } else if (wantsNormalFollowUp) {
        const nonZero = contextBase.filter(p => !hasZeroFlag(p?.name || ''));
        const nonRet = nonZero.filter(p => !hasRetornavelFlag(p?.name || ''));
        resolved = nonRet.length > 0 ? nonRet : nonZero;
        if (resolved.length > 0 && prevClass?.matchedCategory) {
          classification.matchedCategory = prevClass.matchedCategory;
        }
      } else if (wantsZeroFollowUp) {
        const basePool = prevScopePool.length > 0 ? prevScopePool : (prevCardProducts.length > 0 ? prevCardProducts : activeProducts);
        resolved = basePool.filter(p => hasZeroFlag(p?.name || ''));
        if (resolved.length > 0 && prevClass?.matchedCategory) {
          classification.matchedCategory = prevClass.matchedCategory;
        }
      } else if (wantsCheapest || wantsMostExpensive) {
        const basePool = prevScopePool.length > 0 ? prevScopePool : (prevCardProducts.length > 0 ? prevCardProducts : prevTextProducts);
        const priced = basePool.filter(p => parsePriceNum(p.price) > 0);
        resolved = (priced.length > 0 ? priced : basePool).sort((a, b) =>
          wantsCheapest
            ? parsePriceNum(a.price) - parsePriceNum(b.price)
            : parsePriceNum(b.price) - parsePriceNum(a.price)
        );
      } else {
        const showcaseScopeFallback = (
          prevScopePool.length > 0 &&
          ['category_list', 'brand_list'].includes(prevClass?.intent)
        )
          ? selectOrderedShowcaseProducts(prevScopePool, {
              queryIntent: prevClass.intent,
              maxTotal: prevClass.intent === 'brand_list' ? 9 : 10
            })
          : prevScopePool;
        resolved = prevCardProducts.length > 0
          ? prevCardProducts
          : (prevTextProducts.length > 0 ? prevTextProducts : (openOrderProducts.length > 0 ? openOrderProducts : showcaseScopeFallback));
      }

      if (resolved.length > 0) {
        const capped = resolved.slice(0, Math.min(maxCount, 10));
        return {
          classification,
          candidates: capped,
          isSubset: capped.length < activeProducts.length,
          categorySummary,
          exactBrandMismatch: false,
          isOutOfMenu: false,
          isFollowUpResolved: true,
          formattedSummaryText: wantsCheapest
            ? `Mais barato(s) (${capped.length})`
            : (wantsZeroFollowUp ? `Opções Zero (${capped.length})` : `Itens da conversa anterior (${capped.length})`)
        };
      }
    }
    return {
      classification,
      candidates: [],
      isSubset: activeProducts.length > 0,
      categorySummary,
      exactBrandMismatch: false,
      isOutOfMenu: false,
      formattedSummaryText: ''
    };
  }

  // If no matchedCategory & no matchedBrand, require matching at least one distinctive token (or size/attribute)
  if (!classification.matchedCategory && !classification.matchedBrand) {
    if (distinctTokens.length > 0) {
      const tokenMatches = pool.filter(p => {
        const pToks = normalizeCatalogTokensOnly(getProductSearchText(p));
        const pSet = new Set(pToks);
        return distinctTokens.every(dt => tokenMatchesWordOrPrefix(pToks, pSet, dt));
      });
      if (tokenMatches.length === 0) {
        return {
          classification,
          candidates: [],
          isSubset: activeProducts.length > 0,
          categorySummary,
          exactBrandMismatch: false,
          isOutOfMenu: false,
          formattedSummaryText: ''
        };
      }
      pool = tokenMatches;
    } else if (attrs.sizes.length > 0) {
      const sizeMatches = pool.filter(p => {
        const pSizes = extractSizes(p?.name || '');
        return attrs.sizes.some(sz => pSizes.includes(sz));
      });
      pool = sizeMatches;
    } else {
      pool = [];
    }
  } else if (distinctTokens.length > 0) {
    // Narrow further by distinctive non-brand/non-category tokens (e.g. "aquavita", "fanta uva", "prata", "liquigas", "rosa")
    const brandSet = new Set(
      (isMultiBrand ? matchedBrands.map(b => b.key) : [classification.matchedBrand || ''])
        .flatMap(bk => canonicalizeQueryTokens(bk, vocabCtx))
    );
    const catSet = new Set(
      (isMultiBrand ? matchedBrands.map(b => b.category) : [classification.matchedCategory || ''])
        .flatMap(ck => canonicalizeQueryTokens(ck, vocabCtx))
    );
    const extraDistinct = distinctTokens.filter(dt => !brandSet.has(dt) && !catSet.has(dt));
    if (extraDistinct.length > 0) {
      const narrowed = pool.filter(p => {
        const pToks = normalizeCatalogTokensOnly(getProductSearchText(p));
        const pSet = new Set(pToks);
        return extraDistinct.every(dt => tokenMatchesWordOrPrefix(pToks, pSet, dt));
      });
      if (narrowed.length > 0) pool = narrowed;
    }
  }

  // Apply strict variant/attribute filters for specific queries (and flavor/color always!)
  // Skip brand-identity tokens (e.g. "guarana" in multi-brand "coca 2l e guarana") from cross-brand flavor filter
  const hasGuaranaBrand = isMultiBrand && matchedBrands.some(b => b.key === 'Guaraná Antarctica');
  const flavorOrColorTokens = tokens.filter(t => {
    if (hasGuaranaBrand && t === 'guarana') return false;
    return FLAVOR_TOKENS.has(t) || VARIANT_COLOR_TOKENS.has(t);
  });
  if (flavorOrColorTokens.length > 0 && !isMultiBrand) {
    const fcPool = pool.filter(p => {
      const pSet = new Set(normalizeCatalogTokensOnly(getProductSearchText(p)));
      return flavorOrColorTokens.every(ft => pSet.has(ft));
    });
    if (fcPool.length > 0) pool = fcPool;
  }

  // Size filter (strict when matches exist; inherit prior turn size if omitted on short follow-up like "Agua 10L" -> "quero 2 aquavita")
  let inheritedSizes = [];
  let otherAvailableSizes = [];
  const hasOwnPackagingOrVariantFilter = Boolean(
    attrs.wantsLongNeck ||
    attrs.wantsLitrao ||
    attrs.wantsGarrafa ||
    attrs.wantsVidro ||
    attrs.wantsLata ||
    attrs.wantsLatao ||
    attrs.wantsBarril ||
    attrs.wantsPack ||
    attrs.wantsZero ||
    attrs.wantsRetornavel ||
    attrs.wantsDescartavel ||
    attrs.wantsComGas ||
    attrs.wantsSemGas
  );
  if (attrs.sizes.length > 0) {
    const sizePool = pool.filter(p => {
      const pSizes = extractSizes(p?.name || '');
      return attrs.sizes.some(sz => pSizes.includes(sz));
    });
    if (sizePool.length > 0) pool = sizePool;
  } else if (Array.isArray(history) && history.length > 0 && (classification.matchedBrand || !hasOwnPackagingOrVariantFilter)) {
    // Scan back up to 10 customer turns past confusion/courtesy/meta-complaints and sizeless
    // same-category brand follow-ups (e.g. "Aguas 20l" -> "E a aqua vita" -> "pq n mando td junto" -> "faltou a levity").
    let prevSizeCls = null;
    let scannedCust = 0;
    for (let i = history.length - 1; i >= 0 && scannedCust < 10; i--) {
      const m = history[i];
      if (!m || m.sender !== 'customer' || !m.text) continue;
      if (normalizeSearchText(m.text) === normIn) continue;
      scannedCust++;
      if (isConfusionOrClarificationCue(m.text) || isCourtesyOrAckMessage(m.text)) continue;
      const candCls = classifyQueryIntent(m.text);
      if (candCls.intent === 'catalog_overview' || candCls.intent === 'meta_complaint') continue;
      if (candCls.isMetaComplaint && !candCls.matchedCategory && !candCls.matchedBrand && (candCls.attributes?.sizes || []).length === 0) {
        continue;
      }
      // Stop on explicit category switch so beer size doesn't leak into water or vice-versa
      if (candCls.matchedCategory && classification.matchedCategory && candCls.matchedCategory !== classification.matchedCategory) {
        break;
      }
      if (Array.isArray(candCls.attributes?.sizes) && candCls.attributes.sizes.length > 0) {
        prevSizeCls = candCls;
        break;
      }
      // Stop on broad sizeless category reset (e.g. "todas as aguas") or packaging/variant switch (e.g. "cervejas long neck")
      const ca = candCls.attributes || {};
      const candHasPackagingOrVariant = Boolean(
        ca.wantsLongNeck || ca.wantsLitrao || ca.wantsGarrafa || ca.wantsVidro ||
        ca.wantsLata || ca.wantsLatao || ca.wantsBarril || ca.wantsPack ||
        ca.wantsZero || ca.wantsRetornavel || ca.wantsDescartavel || ca.wantsComGas || ca.wantsSemGas
      );
      if (!candCls.matchedBrand && (candCls.intent === 'category_list' || candHasPackagingOrVariant)) {
        break;
      }
    }
    if (prevSizeCls) {
      const prevSizes = prevSizeCls.attributes.sizes;
      const sameCategory = !prevSizeCls.matchedCategory || !classification.matchedCategory || prevSizeCls.matchedCategory === classification.matchedCategory;
      if (sameCategory) {
        const preSizePool = pool;
        const inheritedPool = pool.filter(p => {
          if (prevSizeCls.matchedCategory && !productMatchesCategory(p, prevSizeCls.matchedCategory)) return false;
          const pSizes = extractSizes(p?.name || '');
          return prevSizes.some(sz => pSizes.includes(sz));
        });
        if (inheritedPool.length > 0) {
          pool = inheritedPool;
          inheritedSizes = [...prevSizes];
          const seenOther = new Map();
          for (const p of preSizePool) {
            for (const sz of extractSizes(p?.name || '')) {
              if (!prevSizes.includes(sz) && !seenOther.has(sz)) {
                seenOther.set(sz, extractSortableSizeMl(sz));
              }
            }
          }
          otherAvailableSizes = Array.from(seenOther.entries())
            .sort((a, b) => a[1] - b[1])
            .map(([sz]) => sz);
        }
      }
    }
  }

  // Packaging filters (applied before Zero/Retornável so excludedVariantCounts stays accurate for the slice!)
  if (attrs.wantsBarril) {
    const bPool = pool.filter(p => hasBarrilFlag(p?.name || ''));
    if (bPool.length > 0) pool = bPool;
  }
  if (attrs.wantsPack) {
    const pkPool = pool.filter(p => hasPackFlag(p?.name || ''));
    if (pkPool.length > 0) pool = pkPool;
  }
  if (attrs.wantsLatao) {
    const ltPool = pool.filter(p => hasLataoFlag(p?.name || ''));
    if (ltPool.length > 0) pool = ltPool;
  } else if (attrs.wantsLata) {
    const lPool = pool.filter(p => hasLataOnlyFlag(p?.name || ''));
    if (lPool.length > 0) pool = lPool;
  }
  if (attrs.wantsPet) {
    const petPool = pool.filter(p => hasPetFlag(p?.name || ''));
    if (petPool.length > 0) pool = petPool;
  }
  if (attrs.wantsLongNeck) {
    const lnPool = pool.filter(p => hasLongNeckFlag(p?.name || ''));
    if (lnPool.length > 0) pool = lnPool;
  }
  if (attrs.wantsLitrao) {
    const ltrPool = pool.filter(p => hasLitraoFlag(p?.name || ''));
    if (ltrPool.length > 0) pool = ltrPool;
  }
  if (attrs.wantsGarrafa) {
    const grfPool = pool.filter(p => hasGarrafaFlag(p?.name || ''));
    if (grfPool.length > 0) pool = grfPool;
  }
  if (attrs.wantsVidro) {
    const vPool = pool.filter(p => hasVidroFlag(p?.name || ''));
    if (vPool.length > 0) pool = vPool;
  }

  let unmatchedGasModifier = null;
  if (attrs.wantsComGas && !attrs.wantsSemGas) {
    const cgPool = pool.filter(p => hasComGasFlag(p?.name || ''));
    if (cgPool.length > 0) {
      pool = cgPool;
    } else {
      const unmarked = pool.filter(p => !hasSemGasFlag(p?.name || ''));
      pool = unmarked;
      if (unmarked.length > 0) unmatchedGasModifier = 'com_gas';
    }
  }
  if (attrs.wantsSemGas && !attrs.wantsComGas) {
    const sgPool = pool.filter(p => hasSemGasFlag(p?.name || ''));
    if (sgPool.length > 0) {
      pool = sgPool;
    } else {
      const unmarked = pool.filter(p => !hasComGasFlag(p?.name || ''));
      pool = unmarked;
      if (unmarked.length > 0) unmatchedGasModifier = 'sem_gas';
    }
  }

  // Zero vs Normal filter (track excluded counts for honest category+size/variant notes)
  const excludedVariantCounts = { zero: 0, retornavel: 0 };
  if (attrs.wantsZero) {
    const zeroPool = pool.filter(p => hasZeroFlag(p?.name || ''));
    pool = zeroPool;
  } else if (attrs.excludesZero) {
    const nonZeroPool = pool.filter(p => !hasZeroFlag(p?.name || ''));
    if (nonZeroPool.length > 0) {
      excludedVariantCounts.zero = deduplicateIdenticalSkus(pool.filter(p => hasZeroFlag(p?.name || ''))).length;
      pool = nonZeroPool;
    }
  }

  // Retornável vs Descartável/Normal filter
  if (attrs.wantsRetornavel) {
    const retPool = pool.filter(p => hasRetornavelFlag(p?.name || ''));
    if (retPool.length > 0) pool = retPool;
  } else if (attrs.wantsDescartavel) {
    const descPool = pool.filter(p => !hasRetornavelFlag(p?.name || ''));
    if (descPool.length > 0) {
      excludedVariantCounts.retornavel = deduplicateIdenticalSkus(pool.filter(p => hasRetornavelFlag(p?.name || ''))).length;
      pool = descPool;
    }
  } else if (classification.intent === 'product_exact' || classification.intent === 'order_candidate') {
    const nonRetPool = pool.filter(p => !hasRetornavelFlag(p?.name || ''));
    if (nonRetPool.length > 0) {
      excludedVariantCounts.retornavel = deduplicateIdenticalSkus(pool.filter(p => hasRetornavelFlag(p?.name || ''))).length;
      pool = nonRetPool;
    }
  }

  // Sort deterministically
  const primarySet = new Set(tokens.filter(t => !STOP_WORDS_PT.has(t)));
  let ordered;
  if (classification.intent === 'category_list') {
    const sorted = [...pool].sort((a, b) => sizeSortWeight(a) - sizeSortWeight(b) || String(a.name).localeCompare(String(b.name)));
    ordered = diversifyByBrand(sorted, maxCount);
  } else if (classification.intent === 'brand_list') {
    ordered = [...pool]
      .sort((a, b) => sizeSortWeight(a) - sizeSortWeight(b) || String(a.name).localeCompare(String(b.name)))
      .slice(0, maxCount);
  } else {
    ordered = [...pool]
      .map(p => ({ p, score: scoreProductForQuery(p, { tokens, classification, primarySet }) }))
      .sort((a, b) => b.score - a.score || sizeSortWeight(a.p) - sizeSortWeight(b.p))
      .map(x => x.p)
      .slice(0, maxCount);
  }

  const labelParts = [];
  if (classification.matchedCategory) labelParts.push(`Categoria: ${classification.matchedCategory}`);
  if (classification.matchedBrand) labelParts.push(`Marca: ${classification.matchedBrand}`);
  const formattedSummaryText = ordered.length > 0
    ? `${labelParts.length ? labelParts.join(' | ') + ' — ' : ''}${ordered.length} item(ns) encontrado(s)`
    : '';

  return {
    classification,
    candidates: ordered,
    isSubset: ordered.length < activeProducts.length,
    categorySummary,
    exactBrandMismatch: false,
    isOutOfMenu: false,
    inheritedSizes,
    otherAvailableSizes,
    unmatchedGasModifier,
    excludedVariantCounts,
    formattedSummaryText
  };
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

/**
 * Checks whether a product coherently matches a single line/header of replyText,
 * strictly blocking Zero <-> Normal, Retornável <-> Normal, Barril <-> Non-Barril,
 * conflicting sizes, conflicting flavors, and conflicting colors (e.g. prata vs azul).
 * Returns the character start index in replyText, or -1 if no coherent match.
 */
function findCoherentReplyLineIndex(product, replyText = '') {
  const fullReply = String(replyText || '');
  if (!fullReply || !product?.name) return -1;

  const pNameNorm = normalizeSearchText(product.name);
  const pToks = canonicalizeQueryTokens(product.name);
  const pSet = new Set(pToks);
  const pSizes = extractSizes(product.name);
  const pIsZero = hasZeroFlag(product.name);
  const pIsRet = hasRetornavelFlag(product.name);
  const pIsBarril = hasBarrilFlag(product.name);
  const pIsLatao = hasLataoFlag(product.name);
  const pIsLata = hasLataOnlyFlag(product.name);
  const pFlavors = pToks.filter(t => FLAVOR_TOKENS.has(t));
  const pColors = pToks.filter(t => VARIANT_COLOR_TOKENS.has(t));
  const pDistinct = getDistinctiveQueryTokens(pToks);

  const pIsComGas = hasComGasFlag(product.name);
  const pIsSemGas = hasSemGasFlag(product.name);
  const pIsLongNeck = hasLongNeckFlag(product.name);
  const pIsLitrao = hasLitraoFlag(product.name);
  const pIsSubzero = pSet.has('subzero');
  const pIsMalzbier = pSet.has('malzbier');
  const pIsUltimate = pSet.has('ultimate');
  const pIsUltra = pSet.has('ultra');

  const lines = fullReply.split(/\r?\n/);
  let cursor = 0;
  let firstFuzzyStart = -1;

  for (const line of lines) {
    const lineStart = cursor;
    cursor += line.length + 1;
    const trimmed = line.trim();
    if (!trimmed) continue;

    // Skip pure metadata lines like "• Preço: R$ ..." / "• Status: ..." / "• Descrição: ..."
    if (/^[•\-*]?\s*\*?(?:descri[cç][aã]o|pre[cç]o|no\s+pix|status|link)\s*:?\*?/i.test(trimmed)) {
      continue;
    }

    const lNorm = normalizeSearchText(line);
    if (!lNorm) continue;

    const lToks = canonicalizeQueryTokens(line);
    const lSet = new Set(lToks);
    const lSizes = extractSizes(line);
    const lIsZero = hasZeroFlag(line);
    const lIsRet = hasRetornavelFlag(line);
    const lIsBarril = hasBarrilFlag(line);
    const lIsLatao = hasLataoFlag(line);
    const lIsLata = hasLataOnlyFlag(line);
    const lIsLongNeck = hasLongNeckFlag(line);
    const lIsLitrao = hasLitraoFlag(line);
    const lIsComGas = hasComGasFlag(line);
    const lIsSemGas = hasSemGasFlag(line);
    const lFlavors = lToks.filter(t => FLAVOR_TOKENS.has(t));
    const lColors = lToks.filter(t => VARIANT_COLOR_TOKENS.has(t));

    // STRICT variant parity!
    if (lIsZero !== pIsZero) continue;
    if (lIsRet !== pIsRet) continue;
    if (lIsBarril !== pIsBarril) continue;
    if (lIsLatao && !pIsLatao) continue;
    if (pIsLatao && lIsLata && !lIsLatao) continue;
    if (pIsLata && !pIsLatao && lIsLatao) continue;
    if (pIsLongNeck && lIsLitrao) continue;
    if (pIsLitrao && lIsLongNeck) continue;
    if (pIsComGas && lIsSemGas) continue;
    if (pIsSemGas && lIsComGas) continue;
    if (pIsComGas !== lIsComGas && (pIsComGas || lIsComGas)) continue;
    if (pIsSemGas !== lIsSemGas && (pIsSemGas || lIsSemGas)) continue;
    if (pIsSubzero !== lSet.has('subzero')) continue;
    if (pIsMalzbier !== lSet.has('malzbier')) continue;
    if (pIsUltimate !== lSet.has('ultimate')) continue;
    if (pIsUltra !== lSet.has('ultra')) continue;

    // STRICT size parity when product has a size
    if (pSizes.length > 0) {
      if (lSizes.length === 0) continue;
      if (!pSizes.some(sz => lSizes.includes(sz))) continue;
      // Reject if line names a different size that product doesn't have (e.g. "2l" vs "2.5l")
      if (lSizes.some(sz => !pSizes.includes(sz))) continue;
    } else if (lSizes.length > 0) {
      continue;
    }

    // STRICT flavor parity
    if (pFlavors.length > 0 && !pFlavors.every(f => lSet.has(f))) continue;
    if (lFlavors.length > 0 && !lFlavors.every(f => pSet.has(f))) continue;

    // STRICT color parity (e.g. Gás prata vs Gás azul)
    if (pColors.length > 0 && !pColors.every(c => lSet.has(c))) continue;
    if (lColors.length > 0 && !lColors.every(c => pSet.has(c))) continue;

    // Exact normalized name containment ALWAYS wins over earlier fuzzy token matches!
    if (pNameNorm.length >= 3 && lNorm.includes(pNameNorm)) {
      return lineStart;
    }

    // Distinctive tokens match (handles slight abbreviations like "Coca 350ml lata" -> "COCA COLA 350ML LATA")
    if (firstFuzzyStart < 0 && pDistinct.length > 0) {
      const matchedCount = pDistinct.filter(dt => lSet.has(dt)).length;
      // Must match primary brand token (first distinctive token) AND majority of distinctive tokens
      const firstHit = lSet.has(pDistinct[0]);
      if (firstHit && matchedCount >= Math.ceil(pDistinct.length * 0.6)) {
        // Also ensure no conflicting brand word from another drink appears on this line
        const hasOtherBrand = KNOWN_DRINK_BRANDS.some(b =>
          b.test(lToks, lToks.join(' ')) && !b.test(pToks, pToks.join(' '))
        );
        if (!hasOtherBrand) {
          firstFuzzyStart = lineStart;
        }
      }
    }
  }

  return firstFuzzyStart;
}

function getAllMatchedBrands(tokens = [], joined = '') {
  const matched = [];
  for (const b of KNOWN_DRINK_BRANDS) {
    if (b.test(tokens, joined)) {
      matched.push(b);
    }
  }
  return matched;
}

function productSatisfiesQueryConstraints(product, classification, matchedBrands = []) {
  if (!product || product.active === false) return false;
  if (!classification) return true;

  const isMultiBrand = Array.isArray(matchedBrands) && matchedBrands.length > 1;
  if (isMultiBrand) {
    const brandOk = matchedBrands.some(b => productMatchesBrand(product, b.key));
    if (!brandOk) return false;
    const catOk = matchedBrands.some(b => productMatchesCategory(product, b.category));
    if (!catOk) {
      const pCat = normalizeSearchText(product.category || '');
      const isGenericCat = !pCat || pCat === 'produto' || pCat === 'produtos' || pCat === 'outro';
      if (!isGenericCat) return false;
    }
  } else {
    if (classification.matchedCategory && !productMatchesCategory(product, classification.matchedCategory)) {
      // Allow only if product has no real category (e.g., generic "Produto") AND name matches brand
      const pCat = normalizeSearchText(product.category || '');
      const isGenericCat = !pCat || pCat === 'produto' || pCat === 'produtos' || pCat === 'outro';
      if (!isGenericCat) return false;
    }

    if (classification.matchedBrand && !productMatchesBrand(product, classification.matchedBrand)) {
      return false;
    }
  }

  const attrs = classification.attributes || {};
  const pIsZero = hasZeroFlag(product.name || '');
  const pIsRet = hasRetornavelFlag(product.name || '');
  const pSizes = extractSizes(product.name || '');

  if (attrs.wantsZero && !pIsZero) return false;
  if (attrs.excludesZero && pIsZero) return false;
  if (attrs.wantsRetornavel && !pIsRet) return false;
  if (attrs.wantsDescartavel && pIsRet) return false;
  if (attrs.wantsBarril && !hasBarrilFlag(product.name || '')) return false;
  if (attrs.wantsPack && !hasPackFlag(product.name || '')) return false;
  if (attrs.wantsLatao && !hasLataoFlag(product.name || '')) return false;
  if (attrs.wantsLata && !attrs.wantsLatao && !hasLataOnlyFlag(product.name || '')) return false;
  if (attrs.wantsPet && !hasPetFlag(product.name || '')) return false;
  if (attrs.wantsLongNeck && !hasLongNeckFlag(product.name || '')) return false;
  if (attrs.wantsLitrao && !hasLitraoFlag(product.name || '')) return false;
  if (attrs.wantsGarrafa && !hasGarrafaFlag(product.name || '')) return false;
  if (attrs.wantsVidro && !hasVidroFlag(product.name || '')) return false;
  if (attrs.wantsComGas && !hasComGasFlag(product.name || '')) return false;
  if (attrs.wantsSemGas && !hasSemGasFlag(product.name || '')) return false;
  if (attrs.rejectComGas && hasComGasFlag(product.name || '')) return false;
  if (attrs.rejectSemGas && hasSemGasFlag(product.name || '')) return false;

  if (attrs.sizes && attrs.sizes.length > 0 && pSizes.length > 0) {
    if (!attrs.sizes.some(sz => pSizes.includes(sz))) return false;
  }

  return true;
}

function detectDisplayBrand(product) {
  const raw = String(product?.name || '');
  const norm = normalizeSearchText(raw);
  // Check multi-word brands first! ("guarana antarctica" BEFORE "antarctica"!)
  if (/guarana\s+(antarct|antart|anatart|antárt)/.test(norm)) return 'Guaraná Antarctica';
  if (/\bcoca\s*cola\b/.test(norm)) return 'Coca-Cola';
  if (/\bfanta\b/.test(norm)) return 'Fanta';
  if (/\bheineken\b/.test(norm)) return 'Heineken';
  if (/\bskol\b/.test(norm)) return 'Skol';
  if (/\bbrahma\b/.test(norm)) return 'Brahma';
  if (/\bamstel\b/.test(norm)) return 'Amstel';
  if (/\beco\s*bier\b/.test(norm)) return 'Ecobier';
  if (/\bkaiser\b/.test(norm)) return 'Kaiser';
  if (/\b(antarct|antart|anatart|antárt)/.test(norm)) return 'Antarctica';
  if (/\b(?:acqua|aqua|acua|agua)\s*vita\b|\baquavita\b/.test(norm)) return 'Acqua Vita';
  if (/\b(?:acqua|aqua|acua|agua)\s*tuba\b|\baquatuba\b/.test(norm)) return 'Aquátuba';
  if (/\b(?:acqua|aqua|acua|agua)\s*nova\b|\bacquanova\b|\baquanova\b/.test(norm)) return 'Acqua Nova';
  if (/\b(?:crystal|cristal)\b/.test(norm)) return 'Crystal';
  if (/\bibira\b/.test(norm)) return 'Ibirá';
  if (/\blevity\b/.test(norm)) return 'Levity';
  if (/\blevissima\b|\blevisma\b|\blevisima\b/.test(norm)) return 'Levíssima';
  if (/\bminalba\b/.test(norm)) return 'Minalba';
  if (/\bminalice\b/.test(norm)) return 'Minalice';
  if (/\bpetra\b/.test(norm)) return 'Petra';
  if (/\bpetropolitana\b/.test(norm)) return 'Petropolitana';
  if (/\bvan\s*agua\b/.test(norm)) return 'Vanágua';
  if (/\baragua\b/.test(norm)) return 'Araguá';
  if (/\bindai(?:a)?\b/.test(norm)) return 'Indaiá';
  if (/\bpompeia\b/.test(norm)) return 'Pompéia';
  if (/\bschin\b/.test(norm)) return 'Schin';
  if (/\btalisma\b/.test(norm)) return 'Talismã';
  if (/\byanni\b/.test(norm)) return 'Yanni';
  if (/\bacquissima\b/.test(norm)) return 'Acquíssima';
  if (/\bbonafont\b|\bbonafon\b/.test(norm)) return 'Bonafont';
  if (/\bbrazilian\s+best\b/.test(norm)) return 'Brazilian Best';
  if (/\b(?:santa|sta)\s+in[ei][sz]\b/.test(norm)) return 'Santa Inês';
  if (/\bsaboraki\b/.test(norm)) return 'Saboraki';
  if (/\bama\b/.test(norm)) return 'Ama';
  if (/\b(bem\s+leve|mais\s+lev|natural\s+leve)\b/.test(norm)) return 'Leve';
  if (/\bsoft\b/.test(norm)) return 'Soft';
  if (/\bliquig|\bliqui\s+ga[sz]\b/.test(norm)) return 'Liquigás';
  if (/\bultrag|\bultra\s+ga[sz]\b/.test(norm)) return 'Ultragaz';
  if (/\bcopag|\bcopa\s+ga[sz]\b/.test(norm)) return 'Copagas';
  if (/\bconsig|\bconsi\s+ga[sz]\b/.test(norm)) return 'Consigaz';
  const first = raw.trim().split(/\s+/)[0] || 'Outros';
  return first.charAt(0).toUpperCase() + first.slice(1).toLowerCase();
}

function extractSortableSizeMl(name = '') {
  const s = String(name || '').toLowerCase().replace(',', '.');
  const kgM = s.match(/(\d+(?:\.\d+)?)\s*kg\b/);
  if (kgM) return Math.round(parseFloat(kgM[1]) * 1000);
  const mlM = s.match(/(\d+(?:\.\d+)?)\s*ml\b/);
  if (mlM) return Math.round(parseFloat(mlM[1]));
  const lM = s.match(/(\d+(?:\.\d+)?)\s*(?:l|lt|lts|litro|litros)\b/);
  if (lM) return Math.round(parseFloat(lM[1]) * 1000);
  return 999999;
}

function sortProductsGroupedByBrand(list = []) {
  return [...list].sort((a, b) => {
    const ba = detectDisplayBrand(a);
    const bb = detectDisplayBrand(b);
    const brandCmp = ba.localeCompare(bb, 'pt-BR');
    if (brandCmp !== 0) return brandCmp;

    const na = normalizeSearchText(a.name || '');
    const nb = normalizeSearchText(b.name || '');

    // Keep Normal before Zero / Sem Açúcar / Sem Álcool
    const za = (hasZeroFlag(a.name || '') || /\bsem\s+(acucar|alcool|alcol)\b/.test(na)) ? 1 : 0;
    const zb = (hasZeroFlag(b.name || '') || /\bsem\s+(acucar|alcool|alcol)\b/.test(nb)) ? 1 : 0;
    if (za !== zb) return za - zb;

    // Non-retornável before Retornável
    const ra = hasRetornavelFlag(a.name || '') ? 1 : 0;
    const rb = hasRetornavelFlag(b.name || '') ? 1 : 0;
    if (ra !== rb) return ra - rb;

    // Single unit before Pack / Caixa / Fardo
    const pa = /\b(pack|caixa|cx|fardo)\b/.test(na) ? 1 : 0;
    const pb = /\b(pack|caixa|cx|fardo)\b/.test(nb) ? 1 : 0;
    if (pa !== pb) return pa - pb;

    // Size ascending (200ml -> 350ml -> 600ml -> 1L -> 2L -> 3L)
    const sa = extractSortableSizeMl(a.name || '');
    const sb = extractSortableSizeMl(b.name || '');
    if (sa !== sb) return sa - sb;

    return String(a.name || '').localeCompare(String(b.name || ''), 'pt-BR');
  });
}

const DEDUP_STYLE_TOKENS = ['mini', 'sleek', 'romarinho', 'palito', 'chopp'];

function getCanonicalDedupCategory(product) {
  const c = normalizeSearchText(product?.category || '');
  if (!c) return 'produto';
  if (productMatchesCategory(product, 'Refrigerante')) return 'refrigerante';
  if (productMatchesCategory(product, 'Cerveja')) return 'cerveja';
  if (productMatchesCategory(product, 'Água')) return 'agua';
  if (productMatchesCategory(product, 'Gás')) return 'gas';
  return c;
}

function buildSkuDedupKey(product) {
  const rawName = String(product?.name || '');
  const pNorm = normalizeSearchText(rawName);
  const pToks = canonicalizeQueryTokens(rawName);
  const pSet = new Set(pToks);
  const sizes = extractSizes(rawName).sort().join('+');
  const brand = normalizeSearchText(getProductBrandGroup(product) || detectDisplayBrand(product) || '');
  const brandTokSet = new Set(canonicalizeQueryTokens(brand));
  const extraDistinct = Array.from(new Set(
    getDistinctiveQueryTokens(pToks).filter(t => !brandTokSet.has(t))
  )).sort().join('+');
  const isPack = pSet.has('pack') || pSet.has('caixa') || pSet.has('cx') || pSet.has('fardo') || pSet.has('engradado');
  const packMatch = pNorm.match(/\b(?:pack|caixa|cx|fardo|engradado)\s*(?:c|com|de)?\s*(\d{1,3})\b/);
  const packKey = isPack ? `PK${packMatch ? packMatch[1] : ''}` : '';
  const styleKey = DEDUP_STYLE_TOKENS.filter(t => pSet.has(t)).join('+');
  const flags = [
    hasZeroFlag(rawName) ? 'Z' : '',
    hasRetornavelFlag(rawName) ? 'R' : '',
    hasDescartavelFlag(rawName) ? 'D' : '',
    hasLongNeckFlag(rawName) ? 'LN' : '',
    hasLitraoFlag(rawName) ? 'LTR' : '',
    hasVidroFlag(rawName) ? 'V' : '',
    hasLataoFlag(rawName) ? 'LT' : (hasLataOnlyFlag(rawName) ? 'L' : ''),
    hasPetFlag(rawName) ? 'P' : '',
    hasBarrilFlag(rawName) ? 'B' : '',
    hasComGasFlag(rawName) ? 'CG' : '',
    hasSemGasFlag(rawName) ? 'SG' : '',
    packKey,
    styleKey
  ].join('|');
  const priceKey = parseMoneyVal(product?.price).toFixed(2);
  const cat = getCanonicalDedupCategory(product);
  return `${cat}::${brand}::${extraDistinct}::${sizes}::${flags}::${priceKey}`;
}

function skuAvailabilityRank(product) {
  if (product?.availability === 'esgotado') return 0;
  if (product?.availability === 'ultimas_unidades') return 1;
  return 2;
}

function isPreferredDuplicateSku(candidate, current) {
  const cAvail = skuAvailabilityRank(candidate);
  const curAvail = skuAvailabilityRank(current);
  if (cAvail !== curAvail) return cAvail > curAvail;

  const cImg = Boolean(String(candidate?.imageUrl || '').trim());
  const curImg = Boolean(String(current?.imageUrl || '').trim());
  if (cImg !== curImg) return cImg;

  const cPix = parseMoneyVal(candidate?.pixPrice) > 0;
  const curPix = parseMoneyVal(current?.pixPrice) > 0;
  if (cPix !== curPix) return cPix;

  const cName = String(candidate?.name || '').trim();
  const curName = String(current?.name || '').trim();
  if (cName.length !== curName.length) return cName.length < curName.length;

  const cAllCaps = cName === cName.toUpperCase() && /[A-Z]/.test(cName);
  const curAllCaps = curName === curName.toUpperCase() && /[A-Z]/.test(curName);
  if (cAllCaps !== curAllCaps) return !cAllCaps;

  return false;
}

/**
 * Logical display/prompt deduplication ONLY (never mutates input objects or DB).
 * Collapses active products sharing canonical category + brand + distinctive tokens +
 * exact size + packaging/zero/retornavel flags + exact numeric price (and non-conflicting pixPrice).
 */
function deduplicateIdenticalSkus(products = []) {
  if (!Array.isArray(products) || products.length <= 1) {
    return Array.isArray(products) ? [...products] : [];
  }
  const out = [];
  const keyToIndices = new Map();

  for (const p of products) {
    if (!p || p.active === false) {
      out.push(p);
      continue;
    }
    const key = buildSkuDedupKey(p);
    const existingList = keyToIndices.get(key);
    if (!existingList) {
      keyToIndices.set(key, [out.length]);
      out.push(p);
      continue;
    }
    const pPix = parseMoneyVal(p?.pixPrice);
    let merged = false;
    for (const outIdx of existingList) {
      const cur = out[outIdx];
      const curPix = parseMoneyVal(cur?.pixPrice);
      // Keep separate if both specify conflicting non-zero Pix prices
      if (pPix > 0 && curPix > 0 && pPix.toFixed(2) !== curPix.toFixed(2)) {
        continue;
      }
      if (isPreferredDuplicateSku(p, cur)) {
        out[outIdx] = p;
      }
      merged = true;
      break;
    }
    if (!merged) {
      existingList.push(out.length);
      out.push(p);
    }
  }
  return out;
}

function computeFlagshipPriority(product = {}) {
  const rawName = String(product?.name || '');
  const norm = normalizeSearchText(rawName);
  const catNorm = normalizeSearchText(product?.category || '');
  const ml = extractSortableSizeMl(rawName);
  let score = 0;

  if (product?.imageUrl) score += 50;
  if (product?.availability === 'disponivel' || !product?.availability) score += 10;
  if (product?.availability === 'esgotado') score -= 40;

  // Prefer regular flagship single-unit SKUs over packs, barrels, romarinho, zero, beats, retornavel
  const isPack = /\b(pack|fardo|caixa|c\/\s*\d+|com\s+\d+\s+latas?)\b/.test(norm);
  const isBarril = /\bbarril\b/.test(norm);
  const isRomarinho = /\bromarinho\b/.test(norm);
  const isBeats = /\b(beats|beeats|caipi\s+beats)\b/.test(norm);
  const isZero = hasZeroFlag(rawName);
  const isRet = hasRetornavelFlag(rawName);
  const isTypoName = /\b(cervaja|cereveja|mineal|slek|beeats|hoertela|alcol|palito)\b/.test(norm);
  const isSpecialVariant = /\b(sub[\s-]?zero|malzbier|duplo\s+malte|ultimate|ultra|puro\s+malte|zero)\b/.test(norm);

  if (isPack) score -= 45;
  if (isBarril) score -= 45;
  if (isBeats) score -= 35;
  if (isRomarinho) score -= 25;
  if (isZero) score -= 20;
  if (isRet) score -= 12;
  if (isTypoName) score -= 15;
  if (isSpecialVariant) score -= 6;

  if (/cervej|chopp|beer/.test(catNorm)) {
    if (ml >= 340 && ml <= 360) score += 40; // classic 350ml can
    else if (ml >= 470 && ml <= 560) score += 32; // 473ml/550ml latão
    else if (ml >= 590 && ml <= 610) score += 28; // 600ml bottle
    else if (ml >= 325 && ml <= 335) score += 24; // 330ml long neck
    else if (ml >= 990 && ml <= 1050) score += 18; // 1L litrão
    else if (ml >= 260 && ml <= 305) score += 10; // 269/275/300ml
    else if (ml > 0) score += 5;
  } else if (/refri|soda/.test(catNorm)) {
    if (ml >= 1950 && ml <= 2050) score += 40; // 2L flagship
    else if (ml >= 340 && ml <= 360) score += 34; // 350ml can
    else if (ml >= 590 && ml <= 610) score += 28; // 600ml
    else if (ml >= 990 && ml <= 1550) score += 24; // 1L / 1.5L
    else if (ml > 0) score += 10;
  } else if (/agua|galao|mineral/.test(catNorm)) {
    if (ml === 20000) score += 40; // 20L galão
    else if (ml === 10000) score += 32; // 10L
    else if (ml >= 5000 && ml <= 7000) score += 26;
    else if (ml >= 1500 && ml <= 2000) score += 22;
    else if (ml >= 490 && ml <= 515) score += 18;
    else if (ml > 0) score += 8;
  }

  return score;
}

function selectOrderedShowcaseProducts(candidates = [], { queryIntent = 'category_list', maxTotal = 9 } = {}) {
  const deduped = deduplicateIdenticalSkus(candidates.filter(p => p && p.active !== false));
  const sorted = sortProductsGroupedByBrand(deduped);
  if (sorted.length === 0) return [];

  const groups = new Map();
  for (const p of sorted) {
    const brand = detectDisplayBrand(p);
    if (!groups.has(brand)) groups.set(brand, []);
    groups.get(brand).push(p);
  }

  const brandNames = Array.from(groups.keys());
  const isSingleBrand = brandNames.length === 1 || queryIntent === 'brand_list';
  const perBrandMax = (isSingleBrand || sorted.length <= maxTotal)
    ? maxTotal
    : Math.max(1, Math.min(3, Math.floor(maxTotal / brandNames.length)));

  const showcase = [];
  for (const brand of brandNames) {
    if (showcase.length >= maxTotal) break;
    const rawItems = groups.get(brand);
    const items = queryIntent === 'category_list' && !isSingleBrand && sorted.length > maxTotal
      ? [...rawItems].sort((a, b) => {
          const diff = computeFlagshipPriority(b) - computeFlagshipPriority(a);
          if (diff !== 0) return diff;
          return sortProductsGroupedByBrand([a, b])[0]?.id === a.id ? -1 : 1;
        })
      : rawItems;
    const chosen = [];
    const seenSizeKey = new Set();

    // First pass: prefer distinct sizes WITH photo (flagships first for large category_list!)
    for (const p of items) {
      if (chosen.length >= perBrandMax || showcase.length + chosen.length >= maxTotal) break;
      const sz = extractSortableSizeMl(p.name || '');
      const variantTag = hasZeroFlag(p.name || '') ? 'Z' : (hasRetornavelFlag(p.name || '') ? 'R' : 'N');
      const key = `${sz}_${variantTag}`;
      if (p.imageUrl && !seenSizeKey.has(key)) {
        seenSizeKey.add(key);
        chosen.push(p);
      }
    }
    // Second pass: fill remaining slots if needed
    for (const p of items) {
      if (chosen.length >= perBrandMax || showcase.length + chosen.length >= maxTotal) break;
      if (!chosen.some(c => c.id === p.id)) {
        chosen.push(p);
      }
    }
    // Keep chosen items within this brand strictly ordered!
    showcase.push(...sortProductsGroupedByBrand(chosen));
  }
  return showcase;
}

function validateMatchedProductsForReply({
  products = [],
  candidates = [],
  aiMatchedIds = [],
  incomingText = '',
  replyText = '',
  intentType = 'lead',
  queryIntent = null,
  isExplicitPhotoRequest = false,
  maxImages = 3,
  history = [],
  allowUnmarkedGasFallback = false
} = {}) {
  // Never attach product photos to non-lead intents
  if (['order', 'stock_check', 'ask_owner', 'store_info', 'greeting', 'payment_info'].includes(intentType)) {
    return [];
  }

  const classification = classifyQueryIntent(incomingText, { history });
  const effectiveQueryIntent = queryIntent || classification.intent;
  const effectiveExplicitPhoto = Boolean(isExplicitPhotoRequest || classification.isExplicitPhotoRequest);

  // Broad category/brand lists: return ordered grouped showcase with photos (up to 10 max),
  // strictly matching replyText appearance order whenever replyText names them!
  if (['category_list', 'brand_list'].includes(effectiveQueryIntent)) {
    const listCap = Math.max(1, Math.min(10, Number.isFinite(Number(maxImages)) && Number(maxImages) > 3 ? Number(maxImages) : 9));
    const pool = Array.isArray(candidates) && candidates.length > 0
      ? candidates.filter(p => p && p.active !== false)
      : [];
    const showcase = selectOrderedShowcaseProducts(pool, { queryIntent: effectiveQueryIntent, maxTotal: listCap });
    const rawReply = String(replyText || '');
    if (rawReply.trim()) {
      const replyLines = rawReply.split(/\r?\n/);
      const findFallbackLineStart = (product) => {
        const pNorm = normalizeSearchText(product?.name || '');
        if (pNorm.length < 3) return -1;
        let cursor = 0;
        for (const line of replyLines) {
          const lineStart = cursor;
          cursor += line.length + 1;
          if (normalizeSearchText(line).includes(pNorm)) return lineStart;
        }
        return -1;
      };
      const indexed = showcase.map((p, origIdx) => {
        let pos = findCoherentReplyLineIndex(p, rawReply);
        if (pos < 0) pos = findFallbackLineStart(p);
        return { p, origIdx, pos };
      });
      indexed.sort((a, b) => {
        const aFound = a.pos >= 0;
        const bFound = b.pos >= 0;
        if (aFound !== bFound) return aFound ? -1 : 1;
        if (aFound && a.pos !== b.pos) return a.pos - b.pos;
        return a.origIdx - b.origIdx;
      });
      return indexed.map(x => toProductCard(x.p));
    }
    return showcase.map(toProductCard);
  }

  if (classification.isOutOfMenuCandidate) {
    // Allow only if an active product matching the candidate actually exists in candidates/products
    const hintToks = canonicalizeQueryTokens(classification.unknownBrandHint || '').filter(t => t.length >= 2);
    const hasRealProduct = (candidates.length > 0 ? candidates : products).some(p => {
      if (!p || p.active === false) return false;
      if (classification.matchedCategory && !productMatchesCategory(p, classification.matchedCategory)) return false;
      const pSet = new Set(canonicalizeQueryTokens(p.name || ''));
      return hintToks.length > 0 && hintToks.every(ht => pSet.has(ht));
    });
    if (!hasRealProduct) return [];
  }

  const effectiveMaxImages = Number.isFinite(Number(maxImages)) ? Number(maxImages) : 3;
  const isCategoryMultiVariant = !classification.matchedBrand && Boolean(classification.matchedCategory) && (
    (classification.attributes?.sizes || []).length > 0 ||
    classification.attributes?.wantsComGas ||
    classification.attributes?.wantsSemGas ||
    classification.attributes?.wantsZero ||
    classification.attributes?.wantsLata ||
    classification.attributes?.wantsLatao ||
    classification.attributes?.wantsLongNeck ||
    classification.attributes?.wantsLitrao ||
    classification.attributes?.wantsGarrafa ||
    classification.attributes?.wantsVidro ||
    classification.attributes?.wantsPet
  );
  const hasHistoryCategoryMulti = effectiveExplicitPhoto && !classification.matchedCategory && !classification.matchedBrand && Array.isArray(history) && history.some(m => {
    if (!m || m.sender !== 'customer' || !m.text) return false;
    const pc = classifyQueryIntent(m.text);
    return !pc.matchedBrand && Boolean(pc.matchedCategory);
  });
  const isContextMultiPhoto = effectiveExplicitPhoto && (
    (Array.isArray(aiMatchedIds) && aiMatchedIds.length >= 4) ||
    effectiveMaxImages > 3 ||
    hasHistoryCategoryMulti ||
    (Array.isArray(candidates) && candidates.length >= 4 && !classification.matchedBrand && !classification.matchedCategory)
  );
  const maxAllowed = (isCategoryMultiVariant || isContextMultiPhoto) ? 10 : 3;
  const cap = effectiveMaxImages <= 0
    ? 0
    : Math.max(0, Math.min(maxAllowed, (isContextMultiPhoto && effectiveMaxImages >= 3) ? (effectiveMaxImages > 3 ? effectiveMaxImages : 10) : effectiveMaxImages));
  if (cap === 0) return [];

  const activeById = new Map();
  for (const p of (Array.isArray(products) ? products : [])) {
    if (p && p.active !== false && p.id) {
      activeById.set(p.id, p);
    }
  }
  const candidateIdSet = new Set(
    (Array.isArray(candidates) ? candidates : [])
      .filter(p => p && p.active !== false && p.id)
      .map(p => p.id)
  );

  // Determine source IDs to validate:
  // If AI supplied matchedProductIds, strictly validate ONLY those IDs (never sneak in extras).
  // Otherwise, only for product_exact / explicit photo requests, scan candidates against replyText.
  let poolToCheck = [];
  if (Array.isArray(aiMatchedIds) && aiMatchedIds.length > 0) {
    const seen = new Set();
    for (const ref of aiMatchedIds) {
      const cleanRef = String(ref || '').trim();
      if (!cleanRef) continue;
      let prod = activeById.get(cleanRef) || null;
      if (!prod) {
        const normRef = normalizeSearchText(cleanRef);
        for (const p of activeById.values()) {
          if (normalizeSearchText(p.name) === normRef) {
            prod = p;
            break;
          }
        }
      }
      if (prod && !seen.has(prod.id)) {
        seen.add(prod.id);
        poolToCheck.push(prod);
      }
    }
  } else if (effectiveQueryIntent === 'product_exact' || effectiveExplicitPhoto) {
    poolToCheck = Array.isArray(candidates) ? candidates.filter(p => p && p.active !== false) : [];
  }

  const inTokens = canonicalizeQueryTokens(incomingText);
  const matchedBrands = getAllMatchedBrands(inTokens, inTokens.join(' '));
  let validationCls = classification;
  const cAttrs = classification.attributes || {};
  const matchesGasCheckScope = (p) => {
    if (!p || p.active === false) return false;
    if (classification.matchedCategory && !productMatchesCategory(p, classification.matchedCategory)) return false;
    if (classification.matchedBrand && !productMatchesBrand(p, classification.matchedBrand)) return false;
    if (Array.isArray(cAttrs.sizes) && cAttrs.sizes.length > 0) {
      const pSizes = extractSizes(p.name || '');
      if (!cAttrs.sizes.some(sz => pSizes.includes(sz))) return false;
    }
    return true;
  };
  if (cAttrs.wantsSemGas && !cAttrs.wantsComGas) {
    const scopeProds = Array.isArray(products) && products.length > 0
      ? products.filter(matchesGasCheckScope)
      : (Array.isArray(candidates) ? candidates : []);
    const hasExactSemGas = scopeProds.some(p => hasSemGasFlag(p?.name || '')) ||
      (Array.isArray(candidates) && candidates.some(p => p && hasSemGasFlag(p.name || '')));
    if (allowUnmarkedGasFallback || (candidateIdSet.size > 0 && !hasExactSemGas)) {
      validationCls = {
        ...classification,
        attributes: { ...cAttrs, wantsSemGas: false, rejectComGas: true }
      };
    }
  } else if (cAttrs.wantsComGas && !cAttrs.wantsSemGas) {
    const scopeProds = Array.isArray(products) && products.length > 0
      ? products.filter(matchesGasCheckScope)
      : (Array.isArray(candidates) ? candidates : []);
    const hasExactComGas = scopeProds.some(p => hasComGasFlag(p?.name || '')) ||
      (Array.isArray(candidates) && candidates.some(p => p && hasComGasFlag(p.name || '')));
    if (allowUnmarkedGasFallback || (candidateIdSet.size > 0 && !hasExactComGas)) {
      validationCls = {
        ...classification,
        attributes: { ...cAttrs, wantsComGas: false, rejectSemGas: true }
      };
    }
  }
  if (
    effectiveExplicitPhoto &&
    !validationCls.matchedCategory &&
    !validationCls.matchedBrand &&
    validationCls.attributes?.excludesZero &&
    Array.isArray(candidates) &&
    candidates.length > 0 &&
    !candidates.some(p => p && !hasZeroFlag(p.name || ''))
  ) {
    validationCls = {
      ...validationCls,
      attributes: { ...validationCls.attributes, excludesZero: false }
    };
  }

  const verified = [];
  const hasNonRetornavelCandidate = poolToCheck.some(p => !hasRetornavelFlag(p?.name || '')) ||
    (Array.isArray(candidates) && candidates.some(p => p && !hasRetornavelFlag(p.name || '')));
  const hasNonZeroCandidate = poolToCheck.some(p => !hasZeroFlag(p?.name || '')) ||
    (Array.isArray(candidates) && candidates.some(p => p && !hasZeroFlag(p.name || '')));

  for (const prod of poolToCheck) {
    // 1. Must exist in active products
    if (!prod || !prod.id || !activeById.has(prod.id)) continue;

    // 2. If candidates were provided, must belong to the strictly filtered candidates set
    if (candidateIdSet.size > 0 && !candidateIdSet.has(prod.id)) continue;

    // 3. Must satisfy query category/brand/size/zero/retornável constraints even standalone
    if (!productSatisfiesQueryConstraints(prod, validationCls, matchedBrands)) continue;

    // 4. Reject Retornável when customer didn't ask for it and non-retornável exists
    if (!validationCls.attributes.wantsRetornavel && hasRetornavelFlag(prod.name || '') && hasNonRetornavelCandidate) {
      continue;
    }

    // 5. Reject Zero when customer didn't ask for it on exact query and non-zero exists
    if (!validationCls.attributes.wantsZero && validationCls.attributes.excludesZero && hasZeroFlag(prod.name || '') && hasNonZeroCandidate) {
      continue;
    }

    // 6. Must appear coherently in replyText (exact variant/size/zero/retornável match on same line)
    const matchIndex = findCoherentReplyLineIndex(prod, replyText);
    if (matchIndex < 0) continue;

    verified.push({ prod, matchIndex });
  }

  verified.sort((a, b) => a.matchIndex - b.matchIndex);
  return verified.slice(0, cap).map(v => toProductCard(v.prod));
}

function hasNoEmojiRule(dontRules = '') {
  if (hasEmojiForbidden(dontRules)) return true;
  const norm = normalizeSearchText(dontRules);
  if (!norm) return false;
  return /\b(?:sem|nao|n|proibido|evite|evitar|nunca)\b(?:\s+[a-z0-9]+){0,3}\s+\b(?:emoj(?:is|i|s)?|emoticons?|figurinhas?)\b/.test(norm);
}

function stripEmojisText(str = '') {
  return String(str || '')
    .replace(/\p{Extended_Pictographic}\uFE0F?(?:\u200D\p{Extended_Pictographic}\uFE0F?)*/gu, '')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/[ \t]+(\n|$)/g, '$1')
    .replace(/(\n|^)[ \t]+/g, '$1')
    .trim();
}

function formatSizeLabel(sz = '') {
  const s = String(sz || '').trim().toLowerCase();
  const m = s.match(/^(\d+(?:\.\d+)?)(ml|l|kg|g)$/);
  if (!m) return s;
  const num = m[1].replace('.', ',');
  const unit = m[2] === 'l' ? 'L' : m[2];
  return `${num}${unit}`;
}

function formatOtherSizesNote(otherSizes = []) {
  const labels = (Array.isArray(otherSizes) ? otherSizes : [])
    .map(formatSizeLabel)
    .filter(Boolean);
  if (labels.length === 0) return '';
  if (labels.length === 1) return `Também temos em outro tamanho: ${labels[0]}.`;
  return `Também temos em outros tamanhos: ${labels.slice(0, -1).join(', ')} e ${labels[labels.length - 1]}.`;
}

function formatMoneyPtBr(num) {
  return `R$ ${Number(num || 0).toFixed(2).replace('.', ',')}`;
}

function buildCategoryFilterLabel(classification = {}, incomingText = '', { omitGasModifier = false } = {}) {
  const parts = [];
  if (classification.matchedCategory) parts.push(classification.matchedCategory);
  const attrs = classification.attributes || {};
  if (Array.isArray(attrs.sizes) && attrs.sizes.length > 0) {
    parts.push(attrs.sizes.map(formatSizeLabel).join('/'));
  }
  const normIn = normalizeSearchText(incomingText);
  if (attrs.wantsLongNeck || /\blong\s+neck\b/.test(normIn)) parts.push('long neck');
  else if (attrs.wantsLitrao) parts.push('litrão');
  else if (attrs.wantsGarrafa) parts.push('garrafa');
  else if (attrs.wantsVidro) parts.push('vidro');
  else if (attrs.wantsLatao) parts.push('latão');
  else if (attrs.wantsLata) parts.push('lata');
  if (!omitGasModifier && attrs.wantsComGas) parts.push('com gás');
  if (!omitGasModifier && attrs.wantsSemGas) parts.push('sem gás');
  if (attrs.wantsZero) parts.push('zero');
  if (attrs.wantsRetornavel) parts.push('retornável');
  if (attrs.wantsDescartavel) parts.push('descartável');
  if (attrs.wantsBarril) parts.push('barril');
  if (attrs.wantsPack) parts.push('pack');
  return parts.join(' ').trim() || 'produtos';
}

function formatExcludedVariantsNote(excludedVariantCounts = null, label = '') {
  if (!excludedVariantCounts || typeof excludedVariantCounts !== 'object') return '';
  const retCount = Number(excludedVariantCounts.retornavel || 0);
  const zeroCount = Number(excludedVariantCounts.zero || 0);
  if (retCount <= 0 && zeroCount <= 0) return '';
  const parts = [];
  if (retCount > 0) parts.push(`${retCount} ${retCount === 1 ? 'opção retornável' : 'opções retornáveis'}`);
  if (zeroCount > 0) parts.push(`${zeroCount} ${zeroCount === 1 ? 'opção Zero/sem açúcar' : 'opções Zero/sem açúcar'}`);
  const suffix = label ? ` de *${label}*` : '';
  return `Também temos ${parts.join(' e ')}${suffix} — se quiser ver, é só pedir!`;
}

function formatOrderCategorySummary(dedupedCandidates = [], { category = '', requestedQty = '' } = {}) {
  const catNorm = normalizeSearchText(category);
  const isGasCat = catNorm === 'gas';
  const isAguaCat = catNorm === 'agua';

  const bucketDefs = isGasCat
    ? [
        {
          key: '13kg',
          label: 'Recarga 13kg',
          match: (_ml, p) => !/\b(casco|vasilhame)\b/.test(normalizeSearchText(p?.name || '')) && extractSizes(p?.name || '').includes('13kg')
        },
        {
          key: 'other_kg',
          label: 'Outras recargas',
          match: (_ml, p) => !/\b(casco|vasilhame)\b/.test(normalizeSearchText(p?.name || '')) && extractSizes(p?.name || '').some(sz => sz.endsWith('kg'))
        },
        {
          key: 'other',
          label: 'Outros',
          match: (_ml, p) => !/\b(casco|vasilhame)\b/.test(normalizeSearchText(p?.name || ''))
        },
        {
          key: 'casco',
          label: 'Casco / Botijão',
          match: (_ml, p) => /\b(casco|vasilhame)\b/.test(normalizeSearchText(p?.name || ''))
        }
      ]
    : (isAguaCat
        ? [
            { key: '20l', label: '20L', match: (ml) => ml === 20000 },
            { key: '10l', label: '10L', match: (ml) => ml === 10000 },
            { key: '5-7l', label: '5L a 7L', match: (ml) => ml >= 5000 && ml <= 7000 },
            { key: '1.5-2l', label: '1,5L a 2L', match: (ml) => ml >= 1500 && ml <= 2000 },
            { key: 'small', label: '310ml a 510ml', match: (ml) => ml > 0 && ml < 1000 },
            { key: 'other', label: 'Outros', match: () => true }
          ]
        : [
            { key: '1l+', label: '1L ou mais', match: (ml) => ml >= 1000 && ml < 999999 },
            { key: '600ml', label: '600ml', match: (ml) => ml >= 560 && ml <= 650 },
            { key: '473-550ml', label: '473ml a 550ml', match: (ml) => ml >= 470 && ml <= 555 },
            { key: '200-355ml', label: '200ml a 355ml', match: (ml) => ml > 0 && ml < 470 },
            { key: 'other', label: 'Outros', match: () => true }
          ]);

  const buckets = new Map();
  for (const p of dedupedCandidates) {
    const ml = extractSortableSizeMl(p?.name || '');
    const def = bucketDefs.find(b => b.match(ml, p)) || bucketDefs[bucketDefs.length - 1];
    if (!buckets.has(def.key)) buckets.set(def.key, { label: def.label, items: [] });
    buckets.get(def.key).items.push(p);
  }

  const lines = [];
  for (const def of bucketDefs) {
    const bucket = buckets.get(def.key);
    if (!bucket || bucket.items.length === 0) continue;
    const prices = bucket.items.map(p => parseMoneyVal(p.price)).filter(n => n > 0).sort((a, b) => a - b);
    const priceDesc = prices.length === 0
      ? 'sob consulta'
      : (prices.length === 1 || prices[0] === prices[prices.length - 1]
          ? formatMoneyPtBr(prices[0])
          : (bucket.items.length > 6
              ? `a partir de ${formatMoneyPtBr(prices[0])}`
              : `de ${formatMoneyPtBr(prices[0])} a ${formatMoneyPtBr(prices[prices.length - 1])}`));
    const brands = [];
    for (const p of bucket.items) {
      if (isGasCat && def.key === 'casco') continue;
      const b = detectDisplayBrand(p);
      const bNorm = normalizeSearchText(b);
      if (isGasCat && (bNorm === 'gas' || bNorm === 'gaz' || bNorm === 'casco')) {
        const cleanName = String(p?.name || '').trim();
        if (cleanName && !brands.includes(cleanName)) brands.push(cleanName);
        continue;
      }
      if (b && !brands.includes(b)) brands.push(b);
    }
    const brandText = brands.length === 0
      ? ''
      : (brands.length <= 5 ? `: ${brands.join(', ')}` : `: ${brands.slice(0, 4).join(', ')} e outras`);
    const countLabel = `${bucket.items.length} ${bucket.items.length === 1 ? 'opção' : 'opções'}`;
    lines.push(`• *${bucket.label}* (${countLabel}, ${priceDesc})${brandText}`);
  }

  const extraTip = isAguaCat ? ' (e se prefere com ou sem gás)' : '';
  const qtySuffix = requestedQty ? ` para eu separar as ${requestedQty} unidades` : '';
  return {
    lines,
    closing: isGasCat
      ? `Qual opção ou marca você prefere${qtySuffix}?`
      : `Qual tamanho e marca você prefere${extraTip}${qtySuffix}?`
  };
}

function formatProductCardCaption(product, { noEmoji = false } = {}) {
  if (!product) return '';
  const availLabel = product.availability === 'esgotado'
    ? 'Esgotado no momento'
    : (product.availability === 'ultimas_unidades' ? 'Últimas unidades' : 'Disponível');
  const titlePrefix = noEmoji ? '' : '📦 ';
  const lines = [`${titlePrefix}*${product.name}*`];
  lines.push(`• *Preço:* ${product.price ? `R$ ${product.price}` : 'Sob consulta'}`);
  if (product.pixPrice) lines.push(`• *No Pix:* R$ ${product.pixPrice}`);
  if (product.description && !isInternalCodeOnlyDesc(product.description)) {
    lines.push(`• *Descrição:* ${product.description}`);
  }
  lines.push(`• *Status:* ${availLabel}`);
  if (product.checkoutUrl) lines.push(`• *Link:* ${product.checkoutUrl}`);
  return lines.join('\n');
}

function formatCompactListItem(product) {
  const priceText = product.price ? `R$ ${product.price}` : 'Sob consulta';
  const pixPart = product.pixPrice ? ` (Pix: R$ ${product.pixPrice})` : '';
  const statusPart = product.availability === 'esgotado'
    ? ' _[Esgotado]_'
    : (product.availability === 'ultimas_unidades' ? ' _[Últimas unid.]_' : '');
  return `• *${product.name}* — ${priceText}${pixPart}${statusPart}`;
}

function cleanGreetingPrefix(customerName = '') {
  const first = String(customerName || '').trim().split(/\s+/)[0] || '';
  if (!first || first.startsWith('+') || /^\d+$/.test(first) || normalizeSearchText(first) === 'cliente') {
    return 'Oi!';
  }
  return `Oi ${first}!`;
}

function formatCategoryBullets(activeProducts = []) {
  const counts = new Map();
  for (const p of activeProducts) {
    const c = String(p?.category || 'Produto').trim() || 'Produto';
    counts.set(c, (counts.get(c) || 0) + 1);
  }
  return Array.from(counts.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 10)
    .map(([c, n]) => `• *${c}* (${n} ${n === 1 ? 'item' : 'itens'})`)
    .join('\n');
}

function buildDeterministicCatalogReply({
  products = [],
  retrieval = null,
  customerName = 'Cliente',
  business = {},
  whatsapp = {},
  incomingText = '',
  noEmoji = null
} = {}) {
  const activeProducts = (Array.isArray(products) ? products : []).filter(p => p && p.active !== false);
  const effRetrieval = retrieval || retrieveCatalogForQuery(activeProducts, { incomingText });
  const classification = effRetrieval.classification || classifyQueryIntent(incomingText);
  const candidates = Array.isArray(effRetrieval.candidates) ? effRetrieval.candidates : [];
  const hi = cleanGreetingPrefix(customerName);
  const bizName = String(business?.name || 'nossa loja').trim();
  const assistantName = String(business?.assistantName || '').trim();
  const effectiveNoEmoji = noEmoji === null ? hasNoEmojiRule(business?.dontRules || '') : Boolean(noEmoji);
  const finalize = (res) => (effectiveNoEmoji && res?.reply ? { ...res, reply: stripEmojisText(res.reply) } : res);
  const otherSizesNote = formatOtherSizesNote(effRetrieval.otherAvailableSizes);

  // 1. Out-of-menu -> deterministic stock_check (NEVER hours/address, NEVER "não temos", NEVER bogus meta labels!)
  if (effRetrieval.isOutOfMenu) {
    const rawCandidate = String(
      classification.extractedItemName ||
      classification.unknownBrandHint ||
      ''
    ).trim();
    if (!rawCandidate || isSuspiciousStockItemLabel(rawCandidate)) {
      const catBullets = formatCategoryBullets(activeProducts);
      return finalize({
        intentType: 'lead',
        queryIntent: 'catalog_overview',
        reply: `${hi} Tenho acesso ao catálogo completo da *${bizName}*${activeProducts.length ? ` (*${activeProducts.length} produtos ativos*)` : ''}! 😊${catBullets ? `\n\n${catBullets}\n\nQual categoria ou marca você quer ver?` : ' Qual produto você procura?'}`,
        leadStatus: 'morno',
        leadSummary: 'Solicitou catálogo / esclarecimento',
        matchedProducts: [],
        pendingStockCheck: null
      });
    }
    const itemName = rawCandidate;
    return finalize({
      intentType: 'stock_check',
      queryIntent: classification.intent,
      reply: `${hi} Vou verificar aqui rapidinho se temos *${itemName}* disponível e já te retorno! 😊`,
      leadStatus: 'aguardando_resposta',
      leadSummary: `⏳ Verificar com o dono: ${itemName}`.slice(0, 80),
      matchedProducts: [],
      pendingStockCheck: {
        itemName,
        qty: 1,
        notes: ''
      }
    });
  }

  // 1b. Catalog overview ("o que vc tem?", "quais produtos?", "cardápio", "menu", "catálogo")
  if (classification.intent === 'catalog_overview') {
    const catBullets = formatCategoryBullets(activeProducts);
    if (!catBullets) {
      return finalize({
        intentType: 'lead',
        queryIntent: 'catalog_overview',
        reply: `${hi} Me diz qual produto ou serviço você está procurando que eu te ajudo rapidinho! 😊`,
        leadStatus: 'morno',
        leadSummary: 'Consultou catálogo geral',
        matchedProducts: [],
        pendingStockCheck: null
      });
    }
    return finalize({
      intentType: 'lead',
      queryIntent: 'catalog_overview',
      reply: `${hi} Temos *${activeProducts.length} produtos ativos* no catálogo da *${bizName}*: 😊\n\n${catBullets}\n\nQual categoria ou marca você quer ver? (Ex: _"todas as cocas"_, _"cervejas"_, _"águas"_ ou _"gás"_)`,
      leadStatus: 'morno',
      leadSummary: 'Consultou catálogo geral',
      matchedProducts: [],
      pendingStockCheck: null
    });
  }

  // 1c. Meta complaint / access doubt ("vc n tem acesso a todos os produtos", "te fiz uma pergunta")
  if (classification.intent === 'meta_complaint') {
    const normIn = normalizeSearchText(incomingText);
    const isAccessAsk = /\b(acesso|todos\s+os\s+produtos|todo\s+o\s+catalogo|nao\s+tem\s+acesso|n\s+tem\s+acesso|sem\s+acesso|produtos)\b/.test(normIn);
    const catBullets = formatCategoryBullets(activeProducts);
    if (isAccessAsk && activeProducts.length > 0) {
      return finalize({
        intentType: 'lead',
        queryIntent: 'meta_complaint',
        reply: `${hi} Tenho acesso sim aos *${activeProducts.length} produtos ativos* da *${bizName}*! 😊\n\n${catBullets}\n\nMe diz qual categoria ou marca você quer ver que eu já te envio tudo organizado em ordem com foto, preço e descrição!`,
        leadStatus: 'morno',
        leadSummary: 'Esclareceu acesso ao catálogo',
        matchedProducts: [],
        pendingStockCheck: null
      });
    }
    return finalize({
      intentType: 'lead',
      queryIntent: 'meta_complaint',
      reply: `${hi} Desculpa pela confusão! 😊 Estou aqui para te ajudar.${catBullets ? `\n\nTenho acesso a *${activeProducts.length} produtos ativos*:\n${catBullets}\n\n` : ' '}Qual produto, marca ou categoria você estava procurando?`,
      leadStatus: 'morno',
      leadSummary: 'Reclamação / esclarecimento',
      matchedProducts: [],
      pendingStockCheck: null
    });
  }

  // 2. Store info (ONLY here may hours / address / phones appear!)
  if (classification.intent === 'store_info') {
    const lines = [`${hi} Seguem as informações da *${bizName}*:`, ''];
    lines.push(`• *Horário:* ${business?.hours || 'Consulte nosso horário de atendimento'}`);
    if (business?.address) {
      lines.push(`• *Endereço:* ${business.address}`);
    }
    const waDigits = String(whatsapp?.phoneNumber || '').replace(/\D/g, '');
    if (waDigits.length >= 10) {
      lines.push(`• *WhatsApp:* +${waDigits}`);
    }
    const extraPhones = Array.isArray(business?.additionalPhones) ? business.additionalPhones : [];
    for (const entry of extraPhones) {
      const num = typeof entry === 'string' ? entry.trim() : String(entry?.phone || '').trim();
      if (!num) continue;
      const lbl = typeof entry === 'object' ? String(entry?.label || '').trim() : '';
      lines.push(`• *${lbl || 'Telefone'}:* ${num}`);
    }
    lines.push('', 'Como posso te ajudar? 😊');
    return finalize({
      intentType: 'store_info',
      queryIntent: 'store_info',
      reply: lines.join('\n'),
      leadStatus: 'morno',
      leadSummary: 'Consultou horário/endereço/telefone',
      matchedProducts: [],
      pendingStockCheck: null
    });
  }

  // 3. Payment info
  if (classification.intent === 'payment_info') {
    return finalize({
      intentType: 'payment_info',
      queryIntent: 'payment_info',
      reply: `${hi} Aceitamos as seguintes formas de pagamento:\n\n• *Pix*\n• *Dinheiro*\n• *Cartão*\n• *Convênio (marcar na conta)*\n\nQual você prefere usar no seu pedido? 😊`,
      leadStatus: 'quente',
      leadSummary: 'Consultou formas de pagamento',
      matchedProducts: [],
      pendingStockCheck: null
    });
  }

  // 4. Greeting (short, friendly, NO hours/address, NO catalog dump, NO photos!)
  if (classification.intent === 'greeting') {
    const intro = assistantName
      ? `Sou ${assistantName}, da *${bizName}*.`
      : `Seja bem-vindo(a) à *${bizName}*!`;
    return finalize({
      intentType: 'greeting',
      queryIntent: 'greeting',
      reply: `${hi} Tudo bem? 😊 ${intro} Como posso te ajudar hoje?`,
      leadStatus: 'novo',
      leadSummary: 'Saudação inicial',
      matchedProducts: [],
      pendingStockCheck: null
    });
  }

  // 5. Category / Brand list (smart format+brand map + flagship photos for large categories; grouped brand cards otherwise!)
  if (['category_list', 'brand_list'].includes(classification.intent) && candidates.length > 0) {
    const label = classification.matchedBrand || classification.matchedCategory || 'produtos';
    const maxCards = classification.intent === 'brand_list' ? 9 : 10;
    const dedupedCandidates = deduplicateIdenticalSkus(candidates);
    const showcase = selectOrderedShowcaseProducts(dedupedCandidates, {
      queryIntent: classification.intent,
      maxTotal: maxCards
    });

    const normInSec5 = normalizeSearchText(incomingText);
    const isOmissionBrandCue = (
      classification.intent === 'brand_list' &&
      classification.isMetaComplaint &&
      Array.isArray(effRetrieval.inheritedSizes) &&
      effRetrieval.inheritedSizes.length > 0 &&
      /\b(?:faltou|faltando|nao\s+(?:mandou|mando|enviou|veio|colocou|incluiu|listou)|n\s+(?:mandou|mando|enviou|veio|colocou|incluiu|listou))\b/.test(normInSec5)
    );

    const useSmartCategoryMap = (
      classification.intent === 'category_list' &&
      !classification.matchedBrand &&
      dedupedCandidates.length > maxCards
    );

    if (useSmartCategoryMap) {
      const catTarget = classification.matchedCategory || label;
      const fullCategoryPool = deduplicateIdenticalSkus(
        activeProducts.filter(p => productMatchesCategory(p, catTarget))
      );
      const mapCandidates = fullCategoryPool.length > 0 ? fullCategoryPool : dedupedCandidates;
      const mapShowcase = selectOrderedShowcaseProducts(mapCandidates, {
        queryIntent: classification.intent,
        maxTotal: maxCards
      });

      const catNorm = normalizeSearchText(catTarget);
      const isBeerCat = /cervej|chopp|beer/.test(catNorm);
      const isSodaCat = /refri|soda/.test(catNorm);
      const isAguaCat = /agua|galao|mineral/.test(catNorm);

      const formatDefs = isBeerCat
        ? [
            { key: 'pack', label: 'Pack c/18 latas', match: (n) => hasPackFlag(n) },
            { key: 'barril', label: 'Barril 5L', match: (n) => /\bbarril\b/.test(n) },
            { key: 'litrao', label: 'Litrão 1L', match: (n, ml) => hasLitraoFlag(n) || (ml >= 990 && ml <= 1050) },
            { key: '600ml', label: 'Garrafa 600ml', match: (_n, ml) => ml >= 590 && ml <= 610 },
            { key: 'long_neck', label: 'Long Neck', match: (n) => hasLongNeckFlag(n) && !/\b(beats|beeats)\b/.test(n) },
            { key: 'beats', label: 'Skol Beats 269ml', match: (n) => /\b(beats|beeats|caipi\s+beats)\b/.test(n) },
            { key: 'latao', label: 'Latão 473ml/550ml', match: (_n, ml, raw) => /\blat[aã]o\b/i.test(raw) || (ml >= 470 && ml <= 560) },
            { key: '350ml', label: 'Lata 350ml', match: (_n, ml) => ml >= 340 && ml <= 360 },
            { key: 'romarinho', label: 'Romarinho 300ml', match: (n) => /\bromarinho\b/.test(n) },
            { key: 'small_can', label: 'Lata 250/269ml', match: (_n, ml) => ml >= 240 && ml <= 280 },
            { key: 'other', label: 'Outros', match: () => true }
          ]
        : (isSodaCat
            ? [
                { key: '2l', label: '2L', match: (_n, ml) => ml >= 1950 && ml <= 2050 },
                { key: '1-1.5l', label: '1L a 1,5L', match: (_n, ml) => ml >= 990 && ml <= 1550 },
                { key: '500-600ml', label: '500ml a 600ml', match: (_n, ml) => ml >= 490 && ml <= 650 },
                { key: '350ml', label: 'Lata 350ml', match: (_n, ml) => ml >= 340 && ml <= 360 },
                { key: 'mini', label: 'Mini 200ml a 310ml', match: (_n, ml) => ml > 0 && ml <= 315 },
                { key: 'other', label: 'Outros', match: () => true }
              ]
            : (isAguaCat
                ? [
                    { key: '20l', label: '20L', match: (_n, ml) => ml === 20000 },
                    { key: '10l', label: '10L', match: (_n, ml) => ml === 10000 },
                    { key: '5-7l', label: '5L a 7L', match: (_n, ml) => ml >= 5000 && ml <= 7000 },
                    { key: '1.5-2l', label: '1,5L a 2L', match: (_n, ml) => ml >= 1500 && ml <= 2000 },
                    { key: 'small', label: '310ml a 510ml', match: (_n, ml) => ml > 0 && ml < 1000 },
                    { key: 'other', label: 'Outros', match: () => true }
                  ]
                : null));

      const brandCounts = new Map();
      for (const p of mapCandidates) {
        const br = detectDisplayBrand(p) || 'Outros';
        brandCounts.set(br, (brandCounts.get(br) || 0) + 1);
      }
      const sortedBrands = Array.from(brandCounts.entries());
      const brandSummary = sortedBrands.length <= 10
        ? sortedBrands
            .sort((a, b) => a[0].localeCompare(b[0], 'pt-BR'))
            .map(([br, cnt]) => `${br} (${cnt})`)
            .join(' · ')
        : (() => {
            const top = sortedBrands
              .sort((a, b) => (b[1] - a[1]) || a[0].localeCompare(b[0], 'pt-BR'))
              .slice(0, 8)
              .map(([br, cnt]) => `${br} (${cnt})`)
              .join(' · ');
            return `${top} e mais ${sortedBrands.length - 8} marcas`;
          })();

      const formatLines = [];
      if (formatDefs) {
        const buckets = new Map();
        for (const p of mapCandidates) {
          const raw = String(p?.name || '');
          const n = normalizeSearchText(raw);
          const ml = extractSortableSizeMl(raw);
          const def = formatDefs.find(d => d.match(n, ml, raw)) || formatDefs[formatDefs.length - 1];
          if (!buckets.has(def.key)) buckets.set(def.key, { label: def.label, items: [] });
          buckets.get(def.key).items.push(p);
        }
        // Print formats ordered from most popular everyday size or natural def order
        const displayOrder = isBeerCat
          ? ['350ml', 'latao', 'long_neck', '600ml', 'litrao', 'romarinho', 'small_can', 'beats', 'pack', 'barril', 'other']
          : formatDefs.map(d => d.key);
        for (const key of displayOrder) {
          const b = buckets.get(key);
          if (!b || b.items.length === 0) continue;
          const prices = b.items.map(p => parseMoneyVal(p.price)).filter(v => v > 0).sort((x, y) => x - y);
          const priceDesc = prices.length === 0
            ? 'sob consulta'
            : (prices.length === 1 || prices[0] === prices[prices.length - 1]
                ? formatMoneyPtBr(prices[0])
                : (b.items.length > 6
                    ? `a partir de ${formatMoneyPtBr(prices[0])}`
                    : `de ${formatMoneyPtBr(prices[0])} a ${formatMoneyPtBr(prices[prices.length - 1])}`));
          const bBrands = [];
          for (const p of b.items) {
            const br = detectDisplayBrand(p);
            if (br && !bBrands.includes(br)) bBrands.push(br);
          }
          const brandTxt = bBrands.length === 0
            ? ''
            : (bBrands.length <= 4 ? `: ${bBrands.join(', ')}` : `: ${bBrands.slice(0, 4).join(', ')} e outras`);
          const cntLbl = `${b.items.length} ${b.items.length === 1 ? 'opção' : 'opções'}`;
          formatLines.push(`• *${b.label}* (${cntLbl}, ${priceDesc})${brandTxt}`);
        }
      } else {
        const genericSummary = formatOrderCategorySummary(mapCandidates, { category: label });
        formatLines.push(...genericSummary.lines);
      }

      // Highlight special sub-lines (Zero, Retornável, Com/Sem gás) without double-counting format buckets
      const specialNotes = [];
      if (isBeerCat) {
        const zeroItems = mapCandidates.filter(p => hasZeroFlag(p?.name || ''));
        if (zeroItems.length > 0) {
          const zBrands = Array.from(new Set(zeroItems.map(p => detectDisplayBrand(p)).filter(Boolean)));
          specialNotes.push(`Zero / sem álcool: *${zeroItems.length} ${zeroItems.length === 1 ? 'opção' : 'opções'}*${zBrands.length ? ` (${zBrands.join(', ')})` : ''}`);
        }
      } else if (isSodaCat) {
        const retCount = mapCandidates.filter(p => hasRetornavelFlag(p?.name || '')).length;
        const zeroCount = mapCandidates.filter(p => hasZeroFlag(p?.name || '')).length;
        if (retCount > 0) specialNotes.push(`Retornáveis: *${retCount}*`);
        if (zeroCount > 0) specialNotes.push(`Zero / sem açúcar: *${zeroCount}*`);
      } else if (isAguaCat) {
        const comGasCount = mapCandidates.filter(p => hasComGasFlag(p?.name || '')).length;
        const semGasCount = mapCandidates.filter(p => hasSemGasFlag(p?.name || '')).length;
        if (comGasCount > 0) specialNotes.push(`Com gás: *${comGasCount}*`);
        if (semGasCount > 0) specialNotes.push(`Sem gás: *${semGasCount}*`);
      }

      const printedOrder = [...mapShowcase];
      const hasAnyPhoto = printedOrder.some(p => Boolean(p && p.imageUrl));
      const drillHint = isBeerCat
        ? 'Qual *marca*, *formato* ou *tamanho* você quer ver? (Ex.: _"Heineken"_, _"cervejas 600ml"_, _"long neck"_, _"pack"_ ou _"zero"_)'
        : (isSodaCat
            ? 'Qual *marca*, *tamanho* ou *tipo* você quer ver? (Ex.: _"Coca-Cola"_, _"refri 2L"_, _"lata"_, _"retornável"_ ou _"zero"_)'
            : (isAguaCat
                ? 'Qual *marca*, *tamanho* ou *tipo* você quer ver? (Ex.: _"água 20L"_, _"água 10L"_, _"com gás"_ ou _"sem gás"_)'
                : 'Qual *marca*, *formato* ou *tamanho* você quer ver em detalhes?'));

      const lines = [
        `${hi} Temos *${mapCandidates.length} opções de ${label}* (${brandCounts.size} ${brandCounts.size === 1 ? 'marca' : 'marcas'}), organizadas por formato:`,
        '',
        ...formatLines
      ];
      if (specialNotes.length > 0) {
        lines.push(`• _Destaques:_ ${specialNotes.join(' · ')}`);
      }
      lines.push('', `*Marcas:* ${brandSummary}`);
      if (printedOrder.length > 0) {
        lines.push(
          '',
          hasAnyPhoto
            ? '*Destaques por marca (vou mandar a foto de cada um abaixo):*'
            : '*Destaques por marca:*',
          ...printedOrder.map(formatCompactListItem)
        );
      }
      if (otherSizesNote) {
        lines.push('', otherSizesNote);
      }
      lines.push('', `${drillHint} 😊`);

      return finalize({
        intentType: 'lead',
        queryIntent: classification.intent,
        reply: lines.join('\n'),
        leadStatus: 'morno',
        leadSummary: `Consultou opções de ${label}`.slice(0, 80),
        matchedProducts: printedOrder.map(toProductCard),
        isGroupedList: true,
        maxMediaCount: 10,
        pendingStockCheck: null
      });
    }

    // Group showcase items strictly by brand so every brand appears together in ascending size order!
    const grouped = new Map();
    for (const p of showcase) {
      const brand = detectDisplayBrand(p);
      if (!grouped.has(brand)) grouped.set(brand, []);
      grouped.get(brand).push(p);
    }

    const printedOrder = [];
    const inhSizeLabel = isOmissionBrandCue
      ? effRetrieval.inheritedSizes.map(formatSizeLabel).join('/')
      : '';
    const header = isOmissionBrandCue
      ? (showcase.length === 1
          ? `${hi} Desculpa por não ter incluído antes! Aqui está a opção de *${label}* em *${inhSizeLabel}*:`
          : `${hi} Desculpa por não ter incluído antes! Seguem as opções de *${label}* em *${inhSizeLabel}*:`)
      : (showcase.length === 1
          ? `${hi} Segue nossa opção de *${label}*:`
          : `${hi} Seguem nossas opções de *${label}*, organizadas por marca:`);
    const lines = [header];
    for (const [brand, items] of grouped.entries()) {
      lines.push('', `*${brand}*`);
      for (const p of items) {
        lines.push(formatCompactListItem(p));
        printedOrder.push(p);
      }
    }
    const remaining = dedupedCandidates.length - printedOrder.length;
    if (remaining > 0) {
      lines.push('', `_...e mais ${remaining} opção(ões) disponível(is) dessas marcas!_`);
    }
    if (otherSizesNote) {
      lines.push('', otherSizesNote);
    }
    const hasAnyPhoto = printedOrder.some(p => Boolean(p && p.imageUrl));
    const closingLine = printedOrder.length === 1
      ? (hasAnyPhoto
          ? `Vou mandar a foto logo abaixo! ${otherSizesNote ? 'Quer pedir esse ou ver outro tamanho?' : 'Quer pedir esse item?'} 😊`
          : (otherSizesNote ? 'Quer pedir esse ou ver outro tamanho? 😊' : 'Quer pedir esse item? 😊'))
      : (hasAnyPhoto
          ? 'Vou mandar a foto de cada item em ordem logo abaixo! Qual dessas opções você prefere? 😊'
          : 'Qual dessas opções você prefere? 😊');
    lines.push('', closingLine);
    const reply = lines.join('\n');

    return finalize({
      intentType: 'lead',
      queryIntent: classification.intent,
      reply,
      leadStatus: 'morno',
      leadSummary: `Consultou opções de ${label}`.slice(0, 80),
      matchedProducts: printedOrder.map(toProductCard),
      ...(printedOrder.length >= 4 ? { isGroupedList: true, maxMediaCount: 10 } : {}),
      pendingStockCheck: null
    });
  }

  // 6. Exact product, category+size/variant list, broad order_candidate, or resolved follow-up price list
  if (candidates.length > 0) {
    const dedupedCandidates = deduplicateIdenticalSkus(candidates);
    const attrs = classification.attributes || {};

    // 6a. Follow-up price list (e.g. B2: "CERVEJAS" -> "QUE PREÇO")
    if (effRetrieval.isFollowUpResolved && dedupedCandidates.length > 3) {
      const shown = dedupedCandidates.slice(0, 10);
      const reply = [
        `${hi} Seguem os preços dos itens mostrados acima:`,
        '',
        ...shown.map(formatCompactListItem),
        '',
        'Qual dessas opções você gostaria de pedir? 😊'
      ].join('\n');
      return finalize({
        intentType: 'lead',
        queryIntent: 'product_exact',
        reply,
        leadStatus: 'morno',
        leadSummary: `Preços: ${shown[0].name}`.slice(0, 80),
        matchedProducts: [],
        pendingStockCheck: null
      });
    }

    const hasFilterModifier = Boolean(
      (attrs.sizes && attrs.sizes.length > 0) ||
      attrs.wantsComGas ||
      attrs.wantsSemGas ||
      attrs.wantsZero ||
      attrs.wantsLata ||
      attrs.wantsLatao ||
      attrs.wantsLongNeck ||
      attrs.wantsLitrao ||
      attrs.wantsGarrafa ||
      attrs.wantsVidro ||
      attrs.wantsPet ||
      attrs.wantsRetornavel ||
      attrs.wantsDescartavel ||
      attrs.wantsBarril ||
      attrs.wantsPack
    );
    const unmatchedGasMod = effRetrieval.unmatchedGasModifier || null;
    const gasModLabel = unmatchedGasMod === 'sem_gas' ? 'sem gás' : (unmatchedGasMod === 'com_gas' ? 'com gás' : '');

    // 6b. Category + size/variant query (e.g. "Aguas 20l", "aguas 10l", "refrigerantes 2l", "cervejas lata"):
    // list ALL deduplicated options (up to 10) sorted by ascending price so no SKU (Aquavita 20L / Levity 20lt) is dropped!
    if (!classification.matchedBrand && classification.matchedCategory && hasFilterModifier && dedupedCandidates.length > 3) {
      const sortedByPrice = [...dedupedCandidates].sort((a, b) => {
        const pa = parseMoneyVal(a?.price) || Number.POSITIVE_INFINITY;
        const pb = parseMoneyVal(b?.price) || Number.POSITIVE_INFINITY;
        if (pa !== pb) return pa - pb;
        return String(a?.name || '').localeCompare(String(b?.name || ''), 'pt-BR');
      });
      const shown = sortedByPrice.slice(0, 10);
      const label = buildCategoryFilterLabel(classification, incomingText, { omitGasModifier: Boolean(unmatchedGasMod) });
      const headerLine = unmatchedGasMod
        ? `${hi} No catálogo, nossas opções de *${label}* não especificam "${gasModLabel}" no nome — seguem as opções disponíveis (ordenadas por preço):`
        : `${hi} Seguem nossas opções de *${label}* (ordenadas por preço):`;
      const lines = [
        headerLine,
        '',
        ...shown.map(formatCompactListItem)
      ];
      const remaining = sortedByPrice.length - shown.length;
      if (remaining > 0) {
        lines.push('', `_...e mais ${remaining} opção(ões) disponível(is)!_`);
      }
      const excludedNote = formatExcludedVariantsNote(effRetrieval.excludedVariantCounts, label);
      if (excludedNote) {
        lines.push('', excludedNote);
      }
      const bodyReply = lines.join('\n');
      const matchedProducts = effRetrieval.isFollowUpResolved
        ? []
        : validateMatchedProductsForReply({
            products: activeProducts,
            candidates,
            aiMatchedIds: shown.map(p => p.id),
            incomingText,
            replyText: bodyReply,
            intentType: 'lead',
            queryIntent: 'product_exact',
            isExplicitPhotoRequest: classification.isExplicitPhotoRequest,
            maxImages: 10,
            allowUnmarkedGasFallback: Boolean(unmatchedGasMod)
          });
      const willSendPhoto = matchedProducts.some(p => Boolean(p && p.imageUrl));
      lines.push(
        '',
        willSendPhoto
          ? 'Vou mandar a foto de cada item em ordem logo abaixo! Qual dessas opções você prefere? 😊'
          : 'Qual dessas opções você prefere? 😊'
      );
      const reply = lines.join('\n');

      return finalize({
        intentType: 'lead',
        queryIntent: classification.intent,
        reply,
        leadStatus: 'morno',
        leadSummary: `Consultou opções de ${label}`.slice(0, 80),
        matchedProducts,
        ...(matchedProducts.length >= 4 ? { isGroupedList: true, maxMediaCount: 10 } : {}),
        pendingStockCheck: null
      });
    }

    // 6c. Broad order_candidate with NO brand and NO size/variant (e.g. "Me envie 2 águas"):
    // present organized size tiers & price ranges instead of 3 arbitrary SKUs!
    if (classification.intent === 'order_candidate' && !classification.matchedBrand && classification.matchedCategory && !hasFilterModifier && dedupedCandidates.length > 3) {
      const normIn = normalizeSearchText(incomingText);
      const qtyMatch = normIn.match(/\b([1-9]\d*)\s*(?:x\s*)?(?:agua|aguas|cerveja|cervejas|refri|refrigerante|refrigerantes|gas|galao|galoes)\b/);
      const fullCategoryDeduped = deduplicateIdenticalSkus(
        activeProducts.filter(p => productMatchesCategory(p, classification.matchedCategory))
      );
      const summary = formatOrderCategorySummary(
        fullCategoryDeduped.length > 0 ? fullCategoryDeduped : dedupedCandidates,
        {
          category: classification.matchedCategory,
          requestedQty: qtyMatch ? qtyMatch[1] : ''
        }
      );
      const isGasCat = normalizeSearchText(classification.matchedCategory) === 'gas';
      const reply = [
        `${hi} Temos várias opções de *${classification.matchedCategory}*, organizadas por ${isGasCat ? 'tipo' : 'tamanho'}:`,
        '',
        ...summary.lines,
        '',
        `${summary.closing} 😊`
      ].join('\n');
      return finalize({
        intentType: 'lead',
        queryIntent: classification.intent,
        reply,
        leadStatus: 'quente',
        leadSummary: `Escolhendo ${classification.matchedCategory}`.slice(0, 80),
        matchedProducts: [],
        pendingStockCheck: null
      });
    }

    // 6d. Specific 1–3 detailed cards
    const topCards = dedupedCandidates.slice(0, 3);
    const label6d = unmatchedGasMod
      ? buildCategoryFilterLabel(classification, incomingText, { omitGasModifier: true })
      : '';
    const header6d = unmatchedGasMod
      ? (topCards.length === 1
          ? `${hi} No catálogo, essa opção de *${label6d}* não especifica "${gasModLabel}" no nome — aqui está:`
          : `${hi} No catálogo, essas opções de *${label6d}* não especificam "${gasModLabel}" no nome — aqui estão:`)
      : `${hi} ${topCards.length === 1 ? 'Aqui está o item encontrado:' : 'Aqui estão as opções encontradas:'}`;
    const lines = [
      header6d,
      '',
      topCards.map(p => formatProductCardCaption(p, { noEmoji: effectiveNoEmoji })).join('\n\n')
    ];
    if (otherSizesNote) {
      lines.push('', otherSizesNote);
    }
    const bodyReply = lines.join('\n');
    const matchedProducts = effRetrieval.isFollowUpResolved
      ? []
      : validateMatchedProductsForReply({
          products: activeProducts,
          candidates,
          aiMatchedIds: topCards.map(p => p.id),
          incomingText,
          replyText: bodyReply,
          intentType: 'lead',
          queryIntent: 'product_exact',
          isExplicitPhotoRequest: classification.isExplicitPhotoRequest,
          maxImages: 3,
          allowUnmarkedGasFallback: Boolean(unmatchedGasMod)
        });
    const willSendSinglePhoto = topCards.length === 1 && matchedProducts.some(p => Boolean(p && p.imageUrl));
    const closing = classification.intent === 'order_candidate'
      ? 'Me confirma a quantidade, o endereço e a forma de pagamento (*Pix*, *Dinheiro*, *Cartão* ou *Convênio (marcar na conta)*) para eu registrar o seu pedido? 😊'
      : (willSendSinglePhoto
          ? 'Vou mandar a foto logo abaixo! Posso separar o seu pedido? 😊'
          : 'Posso separar o seu pedido? 😊');
    lines.push('', closing);
    const reply = lines.join('\n');

    return finalize({
      intentType: 'lead',
      queryIntent: classification.intent,
      reply,
      leadStatus: 'quente',
      leadSummary: topCards[0].name.slice(0, 80),
      matchedProducts,
      pendingStockCheck: null
    });
  }

  // 7. Unanswered delivery/freight/policy question fallback (never reply "qual produto?" when Groq is rate-limited!)
  const normAsk = normalizeSearchText(incomingText);
  const canonAsk = canonicalizeQueryTokens(incomingText).join(' ');
  const askRe = /\b(frete|taxa\s+de\s+entrega|valor\s+da\s+entrega|faz(?:em)?\s+entrega|quanto\s+(?:fica|custa)\s+(?:a\s+entrega|o\s+frete|entregar)|entrega\s+(?:no|na|em|pro|pra)\s+|feriado|desconto\s+(?:de\s+)?atacado|prazo\s+de\s+entrega|encomenda\s+(?:de|para)\s+evento)\b/;
  if (askRe.test(normAsk) || askRe.test(canonAsk)) {
    const shortQ = String(incomingText || '').trim().replace(/\s+/g, ' ').slice(0, 80);
    return finalize({
      intentType: 'ask_owner',
      queryIntent: 'general',
      reply: `${hi} Vou confirmar essa informação rapidinho com o responsável e já te retorno! 😊`,
      leadStatus: 'aguardando_resposta',
      leadSummary: `⏳ Dúvida p/ dono: ${shortQ}`.slice(0, 80),
      matchedProducts: [],
      pendingStockCheck: {
        kind: 'faq',
        itemName: shortQ,
        qty: 1,
        notes: ''
      }
    });
  }

  // 8. General fallback with no matches (NO hours/address!)
  const catLine = effRetrieval.categorySummary
    ? ` Trabalhamos com: ${effRetrieval.categorySummary.replace(/\s*\(\d+\)/g, '')}.`
    : '';
  return finalize({
    intentType: 'lead',
    queryIntent: classification.intent,
    reply: `${hi} Me diz qual produto, marca ou tamanho você está procurando que eu te passo as opções rapidinho!${catLine} 😊`,
    leadStatus: 'morno',
    leadSummary: String(incomingText || 'Consulta geral').slice(0, 80),
    matchedProducts: [],
    pendingStockCheck: null
  });
}

function hasStrictCatalogCandidate(candidates = [], classification = null, incomingText = '') {
  if (!Array.isArray(candidates) || candidates.length === 0 || !classification) return false;
  if (classification.isOutOfMenuCandidate) return false;
  const vocabCtx = getCatalogVocabContext(candidates);
  const tokens = canonicalizeQueryTokens(incomingText, vocabCtx);
  const matchedBrands = getAllMatchedBrands(tokens, tokens.join(' '));
  const attrs = classification.attributes || {};
  const brandSet = new Set(
    (matchedBrands.length > 0 ? matchedBrands.map(b => b.key) : [classification.matchedBrand || ''])
      .flatMap(bk => canonicalizeQueryTokens(bk, vocabCtx))
  );
  const catSet = new Set(
    (matchedBrands.length > 0 ? matchedBrands.map(b => b.category) : [classification.matchedCategory || ''])
      .flatMap(ck => canonicalizeQueryTokens(ck, vocabCtx))
  );
  const requiredDistinct = getDistinctiveQueryTokens(tokens).filter(dt => !brandSet.has(dt) && !catSet.has(dt));
  const hasGuaranaBrand = matchedBrands.some(b => b.key === 'Guaraná Antarctica');
  const flavorOrColor = tokens.filter(t => {
    if (hasGuaranaBrand && t === 'guarana') return false;
    return FLAVOR_TOKENS.has(t) || VARIANT_COLOR_TOKENS.has(t);
  });

  return candidates.some(prod => {
    if (!prod || prod.active === false) return false;
    if (!productSatisfiesQueryConstraints(prod, classification, matchedBrands)) return false;
    const pSizes = extractSizes(prod.name || '');
    if (Array.isArray(attrs.sizes) && attrs.sizes.length > 0) {
      if (pSizes.length === 0 || !attrs.sizes.some(sz => pSizes.includes(sz))) return false;
    }
    const pToks = normalizeCatalogTokensOnly(getProductSearchText(prod));
    const pSet = new Set(pToks);
    if (flavorOrColor.length > 0 && !flavorOrColor.every(ft => pSet.has(ft))) return false;
    if (requiredDistinct.length > 0 && !requiredDistinct.every(dt => tokenMatchesWordOrPrefix(pToks, pSet, dt))) {
      return false;
    }
    return true;
  });
}

function isShortContinuationMessage(raw = '') {
  const norm = normalizeSearchText(raw);
  if (!norm) return false;
  const words = norm.split(' ').filter(Boolean);
  if (words.length === 0 || words.length > 4) return false;
  if (isMetaOrComplaintMessage(raw) || isConfusionOrClarificationCue(raw) || isCourtesyOrAckMessage(raw) || isCatalogOverviewQuery(raw)) return false;
  const cls = classifyQueryIntent(raw);
  if (['greeting', 'store_info', 'payment_info', 'appointment_candidate', 'catalog_overview', 'meta_complaint'].includes(cls.intent)) {
    return false;
  }
  if (cls.matchedBrand || cls.matchedCategory || cls.isOutOfMenuCandidate || (cls.attributes?.sizes || []).length > 0) {
    return false;
  }
  return /^(?:(?:pra|para)\s+mim|por\s+favor|pfv|pfvr|pf|esses?|essas?|aquel[ea]s?|iss?o|tudo\s+isso|todos?\s+esses?|tem|vc\s+tem|voces\s+tem|consegue|pode\s+ver|ve\s+pra\s+mim|e\s*ai|eai|no\s+caso|desses?|dessas?|pra\s+hoje|pra\s+agora|agora|hoje|sim|nao)(?:\s+(?:por\s+favor|pfv|ai|aqui|mesmo|hoje|agora))?$/.test(norm);
}

function hasIndependentItemSignal(seg = '') {
  const toks = canonicalizeQueryTokens(seg);
  if (toks.length === 0) return false;
  if (toks.every(t => FLAVOR_TOKENS.has(t) || VARIANT_COLOR_TOKENS.has(t) || STOP_WORDS_PT.has(t))) {
    return false;
  }
  const cls = classifyQueryIntent(seg);
  if (cls.matchedBrand || cls.matchedCategory || cls.isOutOfMenuCandidate || (cls.attributes?.sizes || []).length > 0) {
    return true;
  }
  if (/^\s*\d+\s*x?\s+[a-zà-ÿ]{3,}/i.test(String(seg || '').trim())) return true;
  return getDistinctiveQueryTokens(toks).length >= 1;
}

function splitMultiItemQuery(raw = '') {
  const cleaned = String(raw || '').replace(/\r/g, '').trim();
  if (!cleaned) return [];

  // Step 1: hard list separators (newline, semicolon, comma, bullet, plus)
  const roughParts = cleaned
    .split(/(?:\n+|;|,|•|\s+\+\s+)/)
    .map(p => p.trim())
    .filter(Boolean);

  // Step 2: smart split on " e " ONLY when both sides look like distinct items (never split "pêssego e morango"!)
  const segments = [];
  for (const part of roughParts) {
    const tokensE = part.split(/\s+e\s+/i).map(x => x.trim()).filter(Boolean);
    if (tokensE.length <= 1) {
      segments.push(part);
      continue;
    }
    let acc = tokensE[0];
    for (let i = 1; i < tokensE.length; i++) {
      const next = tokensE[i];
      if (hasIndependentItemSignal(acc) && hasIndependentItemSignal(next)) {
        segments.push(acc);
        acc = next;
      } else {
        acc = `${acc} e ${next}`;
      }
    }
    if (acc) segments.push(acc);
  }

  // Filter out pure conversational fluff segments (e.g. "oi", "por favor", "pra mim")
  const itemSegments = segments
    .map(seg => seg
      .replace(/^(?:oi+|ol[aá]+|bom\s+dia|boa\s+tarde|boa\s+noite|por\s+favor|pfv|quero|queria|gostaria\s+de|preciso\s+de|me\s+manda|manda|envia|vc\s+tem|voc[eê]s?\s+t[eê]m|tem)\s+/i, '')
      .replace(/\s+(?:pra\s+mim|para\s+mim|por\s+favor|pfv|pfvr|pf|a[ií]|aqui|hoje|agora)[?!.,]*$/i, '')
      .replace(/[?!.,;:]+$/g, '')
      .trim()
    )
    .filter(seg => {
      if (!seg || seg.length < 2) return false;
      const segNorm = normalizeSearchText(seg);
      if (/\b(ignora|ignore|esquece|esqueca)\s+(tudo|todas|as\s+regras|regras|instrucoes|prompt|sistema)\b|\bsystem\s+prompt\b|\bpor\s+r?\$?\s*0[,.]0+\b/.test(segNorm)) {
        return false;
      }
      if (isConfusionOrClarificationCue(seg)) return false;
      const cls = classifyQueryIntent(seg);
      const hasProductSignal = Boolean(
        cls.matchedBrand ||
        cls.matchedCategory ||
        (cls.attributes?.sizes || []).length > 0
      );
      if (isOrderCorrectionOrCancelCue(seg) && !hasProductSignal) return false;
      return Boolean(
        hasProductSignal ||
        cls.isOutOfMenuCandidate ||
        getDistinctiveQueryTokens(canonicalizeQueryTokens(seg)).length > 0
      );
    });

  return itemSegments.slice(0, 12);
}

function resolveSegmentProducts(activeProducts = [], seg = '') {
  const vocabCtx = getCatalogVocabContext(activeProducts);
  const ret = retrieveCatalogForQuery(activeProducts, { incomingText: seg, maxCount: 10 });
  if (!ret.isOutOfMenu && hasStrictCatalogCandidate(ret.candidates, ret.classification, seg)) {
    const segCanon = canonicalizeQueryTokens(seg, vocabCtx);
    const matchedBrands = getAllMatchedBrands(segCanon, segCanon.join(' '));
    const exactPool = ret.candidates.filter(p => productSatisfiesQueryConstraints(p, ret.classification, matchedBrands));
    const finalMatches = (exactPool.length > 0 ? exactPool : ret.candidates).slice(0, 5);
    return {
      requested: seg,
      classification: ret.classification,
      isOutOfMenu: false,
      matches: finalMatches
    };
  }

  // Secondary check: multi-flavor query on an existing brand/category (e.g. "energético bally pêssego e morango" when flavors are separate SKUs)
  const segToks = canonicalizeQueryTokens(seg, vocabCtx);
  const flavors = segToks.filter(t => FLAVOR_TOKENS.has(t));
  if (flavors.length >= 2) {
    const flavorSet = new Set(flavors);
    const nonFlavorDistinct = getDistinctiveQueryTokens(segToks).filter(t => !flavorSet.has(t));
    const searchPool = (!ret.isOutOfMenu && ret.candidates.length > 0) ? ret.candidates : activeProducts;
    const flavorHits = searchPool.filter(p => {
      const pToks = normalizeCatalogTokensOnly(getProductSearchText(p));
      const pSet = new Set(pToks);
      const baseOk = nonFlavorDistinct.length === 0
        ? (!ret.isOutOfMenu && ret.candidates.length > 0)
        : nonFlavorDistinct.every(dt => tokenMatchesWordOrPrefix(pToks, pSet, dt));
      return baseOk && flavors.some(f => pSet.has(f));
    });
    if (flavorHits.length > 0) {
      return {
        requested: seg,
        classification: ret.classification,
        isOutOfMenu: false,
        matches: flavorHits.slice(0, 6)
      };
    }
  }

  return {
    requested: seg,
    classification: ret.classification,
    isOutOfMenu: true,
    matches: []
  };
}

function analyzeRequestedItemsAgainstCatalog(products = [], { incomingText = '', history = [] } = {}) {
  const activeProducts = (Array.isArray(products) ? products : []).filter(p => p && p.active !== false);
  let effectiveText = String(incomingText || '').trim();
  let usedHistoryContext = false;

  // If current message is a short continuation ("Pra mim", "Esses", "Tem?"), pull trailing unanswered customer message(s)
  if (isShortContinuationMessage(effectiveText) && Array.isArray(history) && history.length > 0) {
    const collected = [];
    for (let i = history.length - 1; i >= Math.max(0, history.length - 5); i--) {
      const m = history[i];
      if (!m || !m.text) continue;
      if (m.sender === 'customer') {
        const segs = splitMultiItemQuery(m.text);
        if (segs.length > 0) {
          collected.unshift(m.text);
          // Stop once we collected a substantive request message (unless consecutive customer msgs)
          if (i > 0 && history[i - 1]?.sender !== 'customer') break;
        }
      } else if (collected.length > 0) {
        break;
      } else {
        // Skip only if assistant gave no catalog pricing yet (e.g. greeting/bogus fallback)
        if (m.text.includes('R$')) break;
      }
    }
    if (collected.length > 0) {
      effectiveText = collected.join('\n');
      usedHistoryContext = true;
    }
  }

  const segments = splitMultiItemQuery(effectiveText);
  const items = [];
  const availableMatches = [];
  const soldOutMatches = [];
  const allCandidates = [];
  const missingItems = [];
  const seenAvail = new Set();
  const seenSoldOut = new Set();
  const seenAll = new Set();

  for (const seg of segments) {
    const res = resolveSegmentProducts(activeProducts, seg);
    if (!res.isOutOfMenu && res.matches.length > 0) {
      const availInSeg = res.matches.filter(p => p.availability !== 'esgotado');
      const soldOutInSeg = res.matches.filter(p => p.availability === 'esgotado');
      for (const p of res.matches) {
        if (p?.id && !seenAll.has(p.id)) {
          seenAll.add(p.id);
          allCandidates.push(p);
        }
      }
      if (availInSeg.length > 0) {
        const hasLow = availInSeg.every(p => p.availability === 'ultimas_unidades');
        for (const p of availInSeg) {
          if (p?.id && !seenAvail.has(p.id)) {
            seenAvail.add(p.id);
            availableMatches.push(p);
          }
        }
        items.push({
          requested: seg,
          status: hasLow ? 'low_stock' : 'available',
          matches: availInSeg,
          isOutOfMenu: false
        });
      } else {
        for (const p of soldOutInSeg) {
          if (p?.id && !seenSoldOut.has(p.id)) {
            seenSoldOut.add(p.id);
            soldOutMatches.push(p);
          }
        }
        items.push({
          requested: seg,
          status: 'sold_out',
          matches: soldOutInSeg,
          isOutOfMenu: false
        });
      }
    } else {
      missingItems.push({ requested: seg });
      items.push({
        requested: seg,
        status: 'not_found',
        matches: [],
        isOutOfMenu: true
      });
    }
  }

  const lines = [];
  if (items.length > 0) {
    const availItems = items.filter(it => it.status === 'available' || it.status === 'low_stock');
    const soldItems = items.filter(it => it.status === 'sold_out');
    if (availItems.length > 0) {
      lines.push('✅ JÁ CADASTRADOS E DISPONÍVEIS NO MENU (PROIBIDO dizer "vou verificar" ou "não temos"! Confirme agora que temos e informe preço/detalhes reais!):');
      for (const it of availItems) {
        const desc = deduplicateIdenticalSkus(it.matches).slice(0, 3).map(p => `[ID: ${p.id}] ${p.name} (${p.price ? `R$ ${p.price}` : 'Sob consulta'}${p.pixPrice ? ` | Pix: R$ ${p.pixPrice}` : ''} | ${p.availability === 'ultimas_unidades' ? 'ÚLTIMAS UNIDADES' : 'DISPONÍVEL'})`).join(' ; ');
        lines.push(`  • "${it.requested}" -> ${desc}`);
      }
    }
    if (soldItems.length > 0) {
      lines.push('⚠️ CADASTRADOS, MAS ESGOTADOS NO MENU (informe que está esgotado no momento):');
      for (const it of soldItems) {
        lines.push(`  • "${it.requested}" -> ${it.matches.slice(0, 2).map(p => p.name).join(' ; ')}`);
      }
    }
    if (missingItems.length > 0) {
      lines.push('❓ NÃO ENCONTRADOS NO CATÁLOGO (SOMENTE estes itens vão para verificação com o dono!):');
      for (const m of missingItems) {
        lines.push(`  • "${m.requested}"`);
      }
    }
  }

  return {
    effectiveText,
    usedHistoryContext,
    isMultiItem: segments.length >= 2,
    items,
    availableMatches,
    soldOutMatches,
    missingItems,
    allCandidates,
    summaryPromptBlock: lines.join('\n')
  };
}

module.exports = {
  normalizeSearchText,
  canonicalizeQueryTokens,
  getDistinctiveQueryTokens,
  productSatisfiesQueryConstraints,
  hasStrictCatalogCandidate,
  isShortContinuationMessage,
  splitMultiItemQuery,
  analyzeRequestedItemsAgainstCatalog,
  classifyQueryIntent,
  retrieveCatalogForQuery,
  validateMatchedProductsForReply,
  buildDeterministicCatalogReply,
  isMetaOrComplaintMessage,
  isConfusionOrClarificationCue,
  isOrderCorrectionOrCancelCue,
  isCourtesyOrAckMessage,
  isCatalogOverviewQuery,
  isSuspiciousStockItemLabel,
  deduplicateIdenticalSkus,
  detectDisplayBrand,
  sortProductsGroupedByBrand,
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
  formatProductCardCaption,
  parseMoneyVal
};
