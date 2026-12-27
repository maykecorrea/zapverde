'use strict';

/**
 * Full Catalog Sweep & Maria Antônia Replay Suite for ZapVerde
 *
 * Usage:
 *   node tests/fullCatalogSweep.js
 *
 * Product source priority:
 *   1. Read-only scratch snapshot (outside git repo)
 *   2. VPS /var/www/zapverde/data/db.json (Top Beer non-secret product fields only)
 *   3. Built-in realistic Top Beer fallback fixture (CI / clean checkout)
 *
 * Guarantees:
 *   - Zero network calls (global.fetch mocked on all AI calls).
 *   - Zero mutations to real DB files (isolated temp DATA_DIR).
 *   - Exits code 1 if any assertion fails.
 */

const assert = require('assert');
const fs = require('fs');
const Module = require('module');
const os = require('os');
const path = require('path');

const ROOT_DIR = path.resolve(__dirname, '..');
const SERVICES_DIR = path.join(ROOT_DIR, 'services');
const DB_MODULE_PATH = require.resolve(path.join(SERVICES_DIR, 'db.js'));
const CATALOG_MODULE_PATH = require.resolve(path.join(SERVICES_DIR, 'catalogSearch.js'));
const AI_MODULE_PATH = require.resolve(path.join(SERVICES_DIR, 'aiEngine.js'));
const WA_MODULE_PATH = require.resolve(path.join(SERVICES_DIR, 'whatsappManager.js'));

const SCRATCH_SNAPSHOT_PATH = '/home/antigravity/.gemini/jetski/brain/v1/default/jetski_remote_agents_3p_devbox/11de5e4b-e3c0-44f4-94d8-0d230b087571/scratch/topbeer_products.json';
const VPS_DB_PATH = '/var/www/zapverde/data/db.json';
const ALLOWED_PRODUCT_FIELDS = [
  'id', 'name', 'category', 'price', 'pixPrice',
  'availability', 'description', 'checkoutUrl', 'imageUrl', 'active'
];
const TOPBEER_DONT_RULES = '- Não enviar emojs';

function clone(v) {
  return JSON.parse(JSON.stringify(v));
}

function stripAccents(str = '') {
  return String(str || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
}

function norm(str = '') {
  return stripAccents(String(str || '').toLowerCase())
    .replace(/\s+/g, ' ')
    .trim();
}

function hasEmoji(str = '') {
  return /\p{Extended_Pictographic}/u.test(String(str || ''));
}

function parsePriceNumber(val) {
  if (typeof val === 'number') return Number.isFinite(val) ? val : 0;
  const cleaned = String(val || '').replace(/[^\d.,]/g, '');
  if (!cleaned) return 0;
  if (cleaned.includes(',') && cleaned.includes('.')) {
    return parseFloat(cleaned.replace(/\./g, '').replace(',', '.')) || 0;
  }
  return parseFloat(cleaned.replace(',', '.')) || 0;
}

function sanitizeProduct(p) {
  const out = {};
  for (const k of ALLOWED_PRODUCT_FIELDS) {
    if (p && p[k] !== undefined) out[k] = p[k];
  }
  return out;
}

function buildFallbackCatalog() {
  const mk = (id, name, category, price, extra = {}) => ({
    id,
    name,
    category,
    price,
    pixPrice: extra.pixPrice || '',
    availability: extra.availability || 'disponivel',
    description: extra.description || '',
    checkoutUrl: extra.checkoutUrl || '',
    imageUrl: extra.imageUrl || `/uploads/products/${id}.png`,
    active: true
  });
  return [
    mk('prod_1797968235212_9iw4', 'Levity 20lt', 'Água & Galão', '18,00'),
    mk('prod_1797968235212_4yyx', 'Aquavita 20 litros', 'Água & Galão', '15,00'),
    mk('prod_erp_leo_2675', 'ACQUA VITA GALÃO 20LT', 'Água & Galão', '15,00'),
    mk('prod_1797968235212_ouln', 'Aquátuba 20 litros', 'Água & Galão', '13,00'),
    mk('prod_erp_leo_1103', 'AGUA ACQUATUBA 20L', 'Água & Galão', '13,00'),
    mk('prod_erp_leo_3', 'AGUA VANAGUA 20 L', 'Água & Galão', '9,00'),
    mk('prod_erp_leo_4', 'AGUA IBIRA 20 L', 'Água & Galão', '11,50'),
    mk('prod_1797968235212_m5q1', 'Aquavita 10 litros', 'Água & Galão', '10,00'),
    mk('prod_erp_leo_2676', 'ACQUA VITA GALÃO 10 L', 'Água & Galão', '10,00'),
    mk('prod_erp_leo_2771', 'ACQUA VITA 5L', 'Água & Galão', '10,00'),
    mk('prod_erp_leo_552', 'ÁGUA MINERAL ACQUA VITA 505 ML S/ GÁS', 'Água & Galão', '1,50'),
    mk('prod_erp_leo_2674', 'ACQUA VITA 505 ML C GAZ', 'Água & Galão', '2,50'),
    mk('prod_erp_leo_829', 'ÁGUA MINEAL INDAIA S/G 500ML', 'Água & Galão', '1,50'),
    mk('prod_erp_leo_888', 'AGUA CRYSTAL 500 ML', 'Água & Galão', '2,50'),
    mk('prod_erp_leo_1297', 'AGUA CRYSTAL 500ML COM GAS', 'Água & Galão', '2,50'),
    mk('prod_erp_leo_20', 'AGUA PETRA C GAZ 510ML', 'Água & Galão', '2,00'),
    mk('prod_erp_leo_212', 'ÁGUA PETRA COM GÁS 510 ML', 'Água & Galão', '2,00'),
    mk('prod_erp_leo_929', 'AGUA PETRA S GAS 510ML', 'Água & Galão', '2,00'),
    mk('prod_erp_leo_279', 'CERVAJA SKOL PILSEN LATA 269 ML (PALITO)', 'Cerveja', '2,25'),
    mk('prod_erp_leo_833', 'HEINEKEN LATA 350ML', 'Cerveja', '6,25'),
    mk('prod_erp_leo_1489', 'HEINEKEN 00 350ML LATA', 'Cerveja', '6,25'),
    mk('prod_erp_leo_17', 'HEINEKEN LONG NECK 330ML', 'Cerveja', '7,50'),
    mk('prod_erp_leo_687', 'HEINEKEN ZERO ALCOOL 330 ML', 'Cerveja', '7,50'),
    mk('prod_erp_leo_88', 'CERVEJA BRAHMA ZERO ALCOL LATA 350ML', 'Cerveja', '4,25'),
    mk('prod_erp_leo_79', 'COCA COLA 2L', 'Refrigerante', '12,00'),
    mk('prod_erp_leo_22', 'COCA COLA ZERO 2L', 'Refrigerante', '12,00'),
    mk('prod_erp_leo_76', 'COCA COLA 350ML LATA', 'Refrigerante', '4,50'),
    mk('prod_erp_leo_18', 'COCA COLA ZERO 350ML LATA', 'Refrigerante', '4,50'),
    mk('prod_erp_leo_200', 'GÁS COPAGAS 13KG', 'Gás', '60,00'),
    mk('prod_erp_leo_201', 'GAZ ULTRAGAS 13KG', 'Gás', '120,00'),
    mk('prod_erp_leo_1196', 'CONSIGAZ GAZ', 'Gás', '115,00'),
    mk('prod_erp_leo_2680', 'LIQUI GAZ', 'Gás', '115,00')
  ];
}

function loadProducts() {
  if (fs.existsSync(SCRATCH_SNAPSHOT_PATH)) {
    const raw = JSON.parse(fs.readFileSync(SCRATCH_SNAPSHOT_PATH, 'utf8'));
    if (Array.isArray(raw) && raw.length > 0) {
      return {
        source: 'scratch_snapshot',
        path: SCRATCH_SNAPSHOT_PATH,
        products: raw.map(sanitizeProduct).filter(p => p.active !== false)
      };
    }
  }
  if (fs.existsSync(VPS_DB_PATH)) {
    const db = JSON.parse(fs.readFileSync(VPS_DB_PATH, 'utf8'));
    const wsList = Array.isArray(db.workspaces) ? db.workspaces : Object.values(db.workspaces || {});
    const ws = wsList.find(w => w && (w.id === 'ws_usr_1797964038267_tclw' || norm(w.name || w.business?.name) === 'top beer'))
      || wsList.slice().sort((a, b) => (b?.products?.length || 0) - (a?.products?.length || 0))[0];
    if (ws && Array.isArray(ws.products) && ws.products.length > 0) {
      return {
        source: 'vps_db',
        path: VPS_DB_PATH,
        products: ws.products.map(sanitizeProduct).filter(p => p.active !== false)
      };
    }
  }
  return {
    source: 'fallback_fixture',
    path: '(built-in)',
    products: buildFallbackCatalog()
  };
}

function installOptionalOfflineStubs() {
  const origLoad = Module._load;
  Module._load = function patchedLoad(request, parent, isMain) {
    if (request === 'qrcode' || request === 'pino' || request === 'stripe' || request === '@supabase/supabase-js') {
      try {
        return origLoad.call(this, request, parent, isMain);
      } catch (err) {
        if (err && err.code === 'MODULE_NOT_FOUND') {
          if (request === 'qrcode') return { toDataURL: async () => 'data:image/png;base64,' };
          if (request === 'pino') {
            const noop = () => {};
            return () => ({ info: noop, warn: noop, error: noop, debug: noop, trace: noop, fatal: noop, child: () => ({ info: noop, warn: noop, error: noop, debug: noop }) });
          }
          if (request === 'stripe') return function StripeStub() {};
          if (request === '@supabase/supabase-js') {
            return { createClient: () => { throw new Error('Supabase client must not be created offline'); } };
          }
        }
        throw err;
      }
    }
    return origLoad.call(this, request, parent, isMain);
  };
  return () => {
    Module._load = origLoad;
  };
}

function installIsolatedDbEnv(initialDb, products) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zapverde_catalog_sweep_'));
  const uploadsDir = path.join(tmpDir, 'uploads', 'products');
  fs.mkdirSync(uploadsDir, { recursive: true });

  // Create tiny 1x1-style placeholder files so sendAiReplyWithProductMedia sends images
  const fakePng = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489', 'hex');
  for (const p of products) {
    if (p && p.imageUrl && String(p.imageUrl).startsWith('/uploads/products/')) {
      const target = path.join(uploadsDir, path.basename(p.imageUrl));
      if (!fs.existsSync(target)) fs.writeFileSync(target, fakePng);
    }
  }

  let memDb = clone(initialDb);
  const origCache = {
    db: require.cache[DB_MODULE_PATH],
    cs: require.cache[CATALOG_MODULE_PATH],
    ai: require.cache[AI_MODULE_PATH],
    wa: require.cache[WA_MODULE_PATH]
  };

  const mockDbExports = {
    DATA_DIR: tmpDir,
    DB_PATH: path.join(tmpDir, 'db.json'),
    PRODUCT_UPLOADS_DIR: uploadsDir,
    COUPON_UPLOADS_DIR: path.join(tmpDir, 'uploads', 'coupons'),
    SUPPLIER_UPLOADS_DIR: path.join(tmpDir, 'uploads', 'suppliers'),
    MAX_ACTIVE_CONV_MESSAGES: 120,
    MAX_LEARNED_FAQ: 200,
    pruneEphemeralData: () => {},
    initDB: async () => { throw new Error('initDB must not be called offline'); },
    loadDB: () => clone(memDb),
    saveDB: (nextDb) => { memDb = clone(nextDb); },
    getSupabaseStatus: () => ({ enabled: false }),
    createDefaultWorkspace: () => ({}),
    getOrCreateWorkspace: (uId) => memDb.workspaces[uId] || null,
    addActivityLog: () => {}
  };

  [WA_MODULE_PATH, AI_MODULE_PATH, CATALOG_MODULE_PATH].forEach(p => {
    delete require.cache[p];
  });
  require.cache[DB_MODULE_PATH] = {
    id: DB_MODULE_PATH,
    filename: DB_MODULE_PATH,
    loaded: true,
    exports: mockDbExports
  };

  return {
    tmpDir,
    getDb: () => memDb,
    restore: () => {
      require.cache[DB_MODULE_PATH] = origCache.db;
      require.cache[CATALOG_MODULE_PATH] = origCache.cs;
      require.cache[AI_MODULE_PATH] = origCache.ai;
      require.cache[WA_MODULE_PATH] = origCache.wa;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  };
}

function makeMockGroqResponse(contentObjOrStr, model = 'openai/gpt-oss-120b') {
  const content = typeof contentObjOrStr === 'string'
    ? contentObjOrStr
    : JSON.stringify(contentObjOrStr);
  return {
    ok: true,
    status: 200,
    headers: { get: () => null },
    json: async () => ({
      choices: [{ message: { content } }],
      model
    }),
    text: async () => JSON.stringify({ choices: [{ message: { content } }] })
  };
}

function makeMockToolCallResponse(toolCalls, model = 'openai/gpt-oss-120b', content = null) {
  const normalized = toolCalls.map((tc, idx) => ({
    id: tc.id || `call_fcs_${idx + 1}`,
    type: 'function',
    function: {
      name: tc.name,
      arguments: typeof tc.args === 'string' ? tc.args : JSON.stringify(tc.args || {})
    }
  }));
  const payload = {
    choices: [{
      finish_reason: 'tool_calls',
      message: { role: 'assistant', content, tool_calls: normalized }
    }],
    model
  };
  return {
    ok: true,
    status: 200,
    headers: { get: () => null },
    json: async () => payload,
    text: async () => JSON.stringify(payload)
  };
}

function makeToolSequenceMock(steps, model = 'openai/gpt-oss-120b') {
  const captured = [];
  const fn = async (_url, opts = {}) => {
    const body = opts.body ? JSON.parse(opts.body) : {};
    captured.push(body);
    const step = steps[Math.min(captured.length - 1, steps.length - 1)];
    if (typeof step === 'function') return step(body, captured.length, captured);
    if (step && Array.isArray(step.toolCalls)) return makeMockToolCallResponse(step.toolCalls, model, step.content || null);
    return makeMockGroqResponse(step, model);
  };
  return { fn, captured };
}

function canonicalCoreTokens(name = '') {
  let n = norm(name)
    .replace(/\bacqua\s+vita\b/g, 'aquavita')
    .replace(/\bacquatuba\b/g, 'aquatuba')
    .replace(/\bmineal\b/g, 'mineral')
    .replace(/\bcervaja\b/g, 'cerveja')
    .replace(/\bgaz\b/g, 'gas')
    .replace(/\bs\/\s*g\b/g, 'sem gas')
    .replace(/\bc\/\s*g\b/g, 'com gas')
    .replace(/\bs\/\s*gas\b/g, 'sem gas')
    .replace(/\bc\/\s*gas\b/g, 'com gas')
    .replace(/\bs\s+gas\b/g, 'sem gas')
    .replace(/\bc\s+gas\b/g, 'com gas')
    .replace(/\bsem\s+acucar(?:es)?\b/g, 'zero')
    .replace(/\bs\/\s*acucar(?:es)?\b/g, 'zero')
    .replace(/\bzero\s+alcoo?l\b/g, 'zero')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  const stop = new Set([
    'agua', 'mineral', 'natural', 'galao', 'garrafa', 'cerveja',
    'refrigerante', 'pet', 'litros', 'litro', 'lt', 'l', 'ml', 'kg',
    'de', 'do', 'da', 'dos', 'das', 'e', 'un', 'unid', 'unidade'
  ]);
  return n.split(' ')
    .filter(t => t && !stop.has(t) && !/^\d+$/.test(t));
}

function isEquivalentSku(target, cand, cs) {
  if (!target || !cand) return false;
  if (target.id && cand.id && target.id === cand.id) return true;
  if (norm(target.category) !== norm(cand.category)) return false;

  const pA = parsePriceNumber(target.price);
  const pB = parsePriceNumber(cand.price);
  if (pA <= 0 || pB <= 0 || Math.abs(pA - pB) >= 0.005) return false;

  const sizesA = (cs.extractSizes(target.name) || []).slice().sort().join(',');
  const sizesB = (cs.extractSizes(cand.name) || []).slice().sort().join(',');
  if (sizesA !== sizesB) return false;

  if (Boolean(cs.hasZeroFlag(target.name)) !== Boolean(cs.hasZeroFlag(cand.name))) return false;
  if (Boolean(cs.hasComGasFlag(target.name)) !== Boolean(cs.hasComGasFlag(cand.name))) return false;
  if (Boolean(cs.hasSemGasFlag(target.name)) !== Boolean(cs.hasSemGasFlag(cand.name))) return false;
  if (Boolean(cs.hasRetornavelFlag(target.name)) !== Boolean(cs.hasRetornavelFlag(cand.name))) return false;

  const tTokens = new Set(canonicalCoreTokens(target.name));
  const cTokens = new Set(canonicalCoreTokens(cand.name));
  if (tTokens.size === 0 || cTokens.size === 0) return false;

  let shared = 0;
  for (const t of tTokens) {
    if (cTokens.has(t)) shared++;
  }
  const union = new Set([...tTokens, ...cTokens]).size;
  return shared === Math.min(tTokens.size, cTokens.size) && (shared / union) >= 0.65;
}

function makeShortBrandSizeQuery(product, cs) {
  const n = norm(product.name);
  const sizes = cs.extractSizes(product.name) || [];
  const primarySize = sizes[0] || '';
  const generic = new Set([
    'agua', 'mineral', 'natural', 'galao', 'garrafa', 'cerveja', 'cervaja',
    'refrigerante', 'lata', 'latao', 'long', 'neck', 'pet', 'vidro',
    'litros', 'litro', 'lt', 'l', 'ml', 'kg', 'de', 'do', 'da', 'sem', 'com', 'gas', 'gaz',
    's', 'c', 'g', 'sg', 'cg', 'retornavel', 'descartavel'
  ]);
  const rawWords = n.replace(/[^a-z0-9/\s]/g, ' ').replace(/\s+/g, ' ').trim().split(' ');
  const distinctive = rawWords.filter(w => {
    if (!w) return false;
    if (/^\d+([.,]\d+)?(ml|l|lt|litro|litros|kg)?$/.test(w)) return false;
    if (/^[sc]\/(?:g(?:as)?)?$/.test(w)) return false;
    return !generic.has(w);
  });

  let queryParts = distinctive.slice(0, 2);
  if (queryParts.length === 0) {
    queryParts = rawWords.filter(w => !/^\d/.test(w)).slice(0, 2);
  }
  if (cs.hasZeroFlag(product.name) && !queryParts.some(w => /zero|00|acucar/.test(w))) {
    queryParts.push('zero');
  }
  if (cs.hasComGasFlag(product.name)) {
    queryParts.push('com gas');
  } else if (cs.hasSemGasFlag(product.name)) {
    queryParts.push('sem gas');
  }
  if (cs.hasRetornavelFlag(product.name) && !queryParts.includes('retornavel')) {
    queryParts.push('retornavel');
  }
  if (primarySize) {
    queryParts.push(primarySize);
  }
  return queryParts.join(' ').replace(/\s+/g, ' ').trim() || norm(product.name);
}

function simulateOneCharTypo(name = '') {
  const base = stripAccents(String(name || '').toLowerCase());
  const words = base.match(/[a-z]+/g) || [];
  const skip = new Set(['agua', 'mineral', 'litro', 'litros', 'galao', 'cerveja', 'refrigerante', 'lata', 'long', 'neck', 'vidro', 'descartavel', 'retornavel']);
  const candidateWords = words.filter(w => w.length >= 5 && !skip.has(w));
  const target = (candidateWords.length ? candidateWords : words.filter(w => w.length >= 5))
    .sort((a, b) => b.length - a.length)[0];
  if (!target) return base;

  // Prefer adjacent transposition inside the word (classic fast mobile typing error)
  const idx = Math.max(1, Math.min(target.length - 3, Math.floor(target.length / 2) - 1));
  let mutated = target;
  if (target[idx] !== target[idx + 1]) {
    mutated = target.slice(0, idx) + target[idx + 1] + target[idx] + target.slice(idx + 2);
  } else {
    const repl = target[idx] === 'a' ? 'e' : 'a';
    mutated = target.slice(0, idx) + repl + target.slice(idx + 1);
  }
  return base.replace(new RegExp(`\\b${target}\\b`), mutated);
}

function checkWater20LSet(items) {
  const brands = [
    { key: 'Vanágua', re: /vanagua/ },
    { key: 'Ibira', re: /ibira/ },
    { key: 'Aquátuba', re: /a[cq]{1,2}uatuba/ },
    { key: 'Aquavita', re: /a[cq]{1,2}ua\s*vita/ },
    { key: 'Levity', re: /levity/ }
  ];
  const counts = {};
  const missing = [];
  const dupes = [];
  for (const b of brands) {
    const hits = items.filter(it => b.re.test(norm(typeof it === 'string' ? it : it.name)));
    counts[b.key] = hits.length;
    if (hits.length === 0) missing.push(b.key);
    if (hits.length > 1) dupes.push(`${b.key}(${hits.length})`);
  }
  return { ok: missing.length === 0 && dupes.length === 0, missing, dupes, counts };
}

function checkTextWater20LBrands(text = '') {
  const n = norm(text);
  const brands = [
    { key: 'Vanágua', re: /vanagua/g },
    { key: 'Ibira', re: /ibira/g },
    { key: 'Aquátuba', re: /a[cq]{1,2}uatuba/g },
    { key: 'Aquavita', re: /a[cq]{1,2}ua\s*vita/g },
    { key: 'Levity', re: /levity/g }
  ];
  const missing = [];
  const positions = [];
  for (const b of brands) {
    const m = b.re.exec(n);
    if (!m) missing.push(b.key);
    else positions.push({ key: b.key, pos: m.index });
  }
  return { ok: missing.length === 0, missing, positions };
}

function checkReplyOrderMatchesProducts(replyText = '', matchedProducts = []) {
  const nReply = norm(replyText);
  const positions = [];
  for (const p of matchedProducts) {
    const pNorm = norm(p.name || '');
    let idx = nReply.indexOf(pNorm);
    if (idx === -1) {
      // Fallback: match distinctive brand/name phrase if display label was normalized
      const core = canonicalCoreTokens(p.name).slice(0, 2).join(' ');
      if (core) idx = nReply.indexOf(core);
    }
    if (idx === -1) {
      return { ok: false, reason: `Product "${p.name}" not found in replyText` };
    }
    positions.push({ name: p.name, idx });
  }
  for (let i = 1; i < positions.length; i++) {
    if (positions[i].idx < positions[i - 1].idx) {
      return {
        ok: false,
        reason: `Out of order: "${positions[i - 1].name}" (@${positions[i - 1].idx}) appears after "${positions[i].name}" (@${positions[i].idx})`
      };
    }
  }
  return { ok: true };
}

function hasBadDualPhraseForThreePlus(replyText = '', itemCount = 0) {
  if (itemCount < 3) return false;
  return /\b(qual\s+das\s+duas|entre\s+as\s+duas|qual\s+dos\s+dois|entre\s+os\s+dois)\b/.test(norm(replyText));
}

function buildTopBeerWorkspace(products) {
  return {
    userId: 'usr_topbeer_sweep',
    id: 'ws_usr_1797964038267_tclw',
    name: 'Top Beer',
    business: {
      name: 'Top Beer',
      assistantName: 'Atendente Top Beer',
      segment: 'Distribuidora de Bebidas, Água e Gás',
      dontRules: TOPBEER_DONT_RULES,
      hours: '08:00 às 22:00',
      address: 'Rua Exemplo, 100',
      paymentMethods: 'Pix, cartão, dinheiro',
      deliveryInfo: 'Entregamos na região'
    },
    automations: {
      aiAutoReply: true,
      sendProductImages: true
    },
    whatsapp: {
      phoneNumber: '5511900009999',
      status: 'connected'
    },
    products: clone(products),
    clients: [],
    conversations: [],
    orders: [],
    appointments: [],
    waContacts: [],
    learnedFaq: []
  };
}

function makeFakeSock() {
  const sent = [];
  let seq = 0;
  return {
    sent,
    sendMessage: async (jid, payload) => {
      seq++;
      const id = `SWEEP_MSG_${seq}`;
      sent.push({ id, jid, payload });
      return { key: { id, remoteJid: jid, fromMe: true }, message: {} };
    }
  };
}

async function runSweep() {
  const loaded = loadProducts();
  const products = loaded.products;
  console.log(`\n=== FULL CATALOG SWEEP (${products.length} SKUs from ${loaded.source}) ===`);
  if (loaded.source === 'fallback_fixture') {
    console.warn(`  [WARN] Snapshot/VPS DB not found; using built-in fallback fixture (${products.length} SKUs).`);
  }

  const origFetch = global.fetch;
  const origGroqKey = process.env.GROQ_API_KEY;
  process.env.GROQ_API_KEY = 'gsk_offline_mock_00000000000000000000';

  const restoreModuleLoad = installOptionalOfflineStubs();
  const realDbStorage = require(DB_MODULE_PATH);
  const realSupabaseStore = require(path.join(SERVICES_DIR, 'supabaseStore.js'));
  const workspace = buildTopBeerWorkspace(products);
  const env = installIsolatedDbEnv({
    users: [{ id: workspace.userId, email: 'sweep@topbeer.invalid', role: 'admin' }],
    workspaces: { [workspace.userId]: workspace }
  }, products);

  const stats = { total: 0, pass: 0, fail: 0 };
  const failuresByGroup = new Map();
  const skuStats = {
    sku_exact: { pass: 0, fail: 0 },
    sku_lower_no_accent: { pass: 0, fail: 0 },
    sku_short_brand_size: { pass: 0, fail: 0 },
    sku_typo_1char: { pass: 0, fail: 0 },
    sku_tem_not_oom: { pass: 0, fail: 0 },
    sku_quero_2_order: { pass: 0, fail: 0 }
  };

  function record(group, name, fn) {
    return Promise.resolve()
      .then(fn)
      .then(() => {
        stats.total++;
        stats.pass++;
      })
      .catch(err => {
        stats.total++;
        stats.fail++;
        const msg = err && err.message ? err.message : String(err);
        if (!failuresByGroup.has(group)) failuresByGroup.set(group, []);
        failuresByGroup.get(group).push({ name, error: msg });
      });
  }

  try {
    const cs = require(CATALOG_MODULE_PATH);
    const ai = require(AI_MODULE_PATH);
    const wa = require(WA_MODULE_PATH);

    // -----------------------------------------------------------------------
    // 1. ALL PRODUCTS x 6 VARIATIONS (~1,260 tests for 210 Top Beer SKUs)
    // -----------------------------------------------------------------------

    const trackSku = (group, sku, query, fn) =>
      record(group, `${sku.id} | ${sku.name} | q="${query}"`, fn).then(() => {
        const groupFails = failuresByGroup.get(group) || [];
        const failedJustNow = groupFails.length > 0 && groupFails[groupFails.length - 1].name.startsWith(`${sku.id} | `);
        if (failedJustNow) skuStats[group].fail++;
        else skuStats[group].pass++;
      });

    for (const p of products) {
      const exactQ = p.name;
      const lowerNoAccQ = stripAccents(p.name.toLowerCase()).replace(/\s+/g, ' ').trim();
      const shortQ = makeShortBrandSizeQuery(p, cs);
      const typoQ = simulateOneCharTypo(p.name);
      const temQ = `tem ${p.name}?`;
      const queroQ = `quero 2 ${p.name}`;

      // V1: Exact name
      await trackSku('sku_exact', p, exactQ, () => {
        const r = cs.retrieveCatalogForQuery(products, { incomingText: exactQ, maxCount: 35 });
        assert.strictEqual(r.isOutOfMenu, false, `Unexpected isOutOfMenu=true (intent=${r.classification?.intent})`);
        const hit = (r.candidates || []).find(c => isEquivalentSku(p, c, cs));
        assert.ok(hit, `Expected SKU not in candidates (top3: ${(r.candidates || []).slice(0, 3).map(c => c.name).join(' | ')})`);
      });

      // V2: Lowercase without accents
      await trackSku('sku_lower_no_accent', p, lowerNoAccQ, () => {
        const r = cs.retrieveCatalogForQuery(products, { incomingText: lowerNoAccQ, maxCount: 35 });
        assert.strictEqual(r.isOutOfMenu, false, `Unexpected isOutOfMenu=true (intent=${r.classification?.intent})`);
        const hit = (r.candidates || []).find(c => isEquivalentSku(p, c, cs));
        assert.ok(hit, `Expected SKU not in candidates (top3: ${(r.candidates || []).slice(0, 3).map(c => c.name).join(' | ')})`);
      });

      // V3: Short brand + size query
      await trackSku('sku_short_brand_size', p, shortQ, () => {
        const r = cs.retrieveCatalogForQuery(products, { incomingText: shortQ, maxCount: 35 });
        assert.strictEqual(r.isOutOfMenu, false, `Unexpected isOutOfMenu=true (intent=${r.classification?.intent})`);
        const hit = (r.candidates || []).find(c => isEquivalentSku(p, c, cs));
        assert.ok(hit, `Expected SKU not in candidates (top3: ${(r.candidates || []).slice(0, 3).map(c => c.name).join(' | ')})`);
      });

      // V4: Realistic 1-char typo simulation
      await trackSku('sku_typo_1char', p, typoQ, () => {
        const r = cs.retrieveCatalogForQuery(products, { incomingText: typoQ, maxCount: 35 });
        const candHit = (r.candidates || []).find(c => isEquivalentSku(p, c, cs));
        const orderHit = ai.findOrderItemCatalogMatch(products, r.candidates || [], { rawName: typoQ });
        const orderOk = orderHit && isEquivalentSku(p, orderHit, cs);
        assert.strictEqual(r.isOutOfMenu, false, `Typo triggered isOutOfMenu=true (intent=${r.classification?.intent}, orderHit=${orderHit?.name || 'null'})`);
        assert.ok(candHit || orderOk, `Neither retrieval nor orderMatch found SKU (top3: ${(r.candidates || []).slice(0, 3).map(c => c.name).join(' | ')}, orderHit=${orderHit?.name || 'null'})`);
      });

      // V5: "tem <name>?" must NOT trigger isOutOfMenu
      await trackSku('sku_tem_not_oom', p, temQ, () => {
        const r = cs.retrieveCatalogForQuery(products, { incomingText: temQ, maxCount: 35 });
        assert.strictEqual(r.isOutOfMenu, false, `Triggered isOutOfMenu=true (extracted=${r.classification?.extractedItemName})`);
        const hit = (r.candidates || []).find(c => isEquivalentSku(p, c, cs));
        assert.ok(hit, `Expected SKU not in candidates (top3: ${(r.candidates || []).slice(0, 3).map(c => c.name).join(' | ')})`);
      });

      // V6: "quero 2 <name>" must resolve to same SKU or identical-price dup with price > 0
      await trackSku('sku_quero_2_order', p, queroQ, () => {
        const r = cs.retrieveCatalogForQuery(products, { incomingText: queroQ, maxCount: 35 });
        const match = ai.findOrderItemCatalogMatch(products, r.candidates || [], { rawName: p.name });
        assert.ok(match, `findOrderItemCatalogMatch returned null (isOutOfMenu=${r.isOutOfMenu}, cands=${(r.candidates || []).length})`);
        assert.ok(parsePriceNumber(match.price) > 0, `Matched SKU has invalid price: ${match.price}`);
        assert.ok(isEquivalentSku(p, match, cs), `Wrong SKU matched: got "${match.name}" (R$ ${match.price}) instead of "${p.name}" (R$ ${p.price})`);
      });
    }

    // -----------------------------------------------------------------------
    // 2. CATEGORY x SIZE x VARIANT COMBINATIONS
    // -----------------------------------------------------------------------
    const matrixCases = [
      {
        query: 'aguas',
        expectCat: 'Água',
        minCount: 5,
        check: (r, d) => {
          assert.ok(r.candidates.every(p => norm(p.category).includes('agua')), `Non-water leaked: ${r.candidates.filter(p => !norm(p.category).includes('agua')).map(p => p.name).join(', ')}`);
          assert.ok(!hasBadDualPhraseForThreePlus(d.reply, d.matchedProducts.length), `Bad "qual das duas" in reply`);
        }
      },
      {
        query: 'aguas 20l',
        expectCat: 'Água',
        minCount: 5,
        check: (r, d) => {
          assert.ok(r.candidates.some(p => /levity/i.test(p.name) && /20\s*(l|lt)/i.test(p.name)), 'Retrieval missing Levity 20lt');
          const setCheck = checkWater20LSet(d.matchedProducts || []);
          assert.ok(setCheck.ok, `Deterministic matchedProducts 20L mismatch: missing=[${setCheck.missing.join(',')}] dupes=[${setCheck.dupes.join(',')}] got=[${(d.matchedProducts || []).map(p => p.name).join(' | ')}]`);
          const textCheck = checkTextWater20LBrands(d.reply);
          assert.ok(textCheck.ok, `Deterministic reply missing 20L brands: [${textCheck.missing.join(',')}]`);
          const ord = checkReplyOrderMatchesProducts(d.reply, d.matchedProducts || []);
          assert.ok(ord.ok, ord.reason);
          assert.ok(!hasBadDualPhraseForThreePlus(d.reply, (d.matchedProducts || []).length), `Bad "qual das duas" for 5 items`);
          assert.ok(!hasEmoji(d.reply), `Emoji leaked in deterministic reply despite dontRules: ${d.reply.match(/\p{Extended_Pictographic}/gu)?.join('')}`);
        }
      },
      {
        query: 'aguas 10l',
        expectCat: 'Água',
        minCount: 2,
        check: (r, d) => {
          const wrongSize = r.candidates.filter(p => !(cs.extractSizes(p.name) || []).includes('10l'));
          assert.strictEqual(wrongSize.length, 0, `Wrong size in aguas 10l: ${wrongSize.map(p => p.name).join(', ')}`);
          assert.ok((d.matchedProducts || []).length >= 2, `Expected >=2 10L waters, got ${(d.matchedProducts || []).length}`);
          const aquavitaHits = (d.matchedProducts || []).filter(p => /a[cq]{1,2}ua\s*vita/i.test(p.name));
          const aquatubaHits = (d.matchedProducts || []).filter(p => /a[cq]{1,2}uatuba/i.test(p.name));
          assert.ok(aquavitaHits.length <= 1, `Duplicate Aquavita 10L: ${aquavitaHits.map(p => p.name).join(' | ')}`);
          assert.ok(aquatubaHits.length <= 1, `Duplicate Aquatuba 10L: ${aquatubaHits.map(p => p.name).join(' | ')}`);
        }
      },
      {
        query: 'aguas 5l',
        expectCat: 'Água',
        minCount: 2,
        check: (r) => {
          const wrongSize = r.candidates.filter(p => !(cs.extractSizes(p.name) || []).includes('5l'));
          assert.strictEqual(wrongSize.length, 0, `Wrong size in aguas 5l: ${wrongSize.map(p => p.name).join(', ')}`);
          assert.ok(r.candidates.some(p => /acqua\s*vita/i.test(p.name)), 'Missing ACQUA VITA 5L');
        }
      },
      {
        query: 'aguas 500ml',
        expectCat: 'Água',
        minCount: 3,
        check: (r) => {
          const wrongSize = r.candidates.filter(p => {
            const sizes = cs.extractSizes(p.name) || [];
            return !sizes.some(s => /^5(00|05|10)ml$/.test(s));
          });
          assert.strictEqual(wrongSize.length, 0, `Wrong size in aguas 500ml: ${wrongSize.map(p => p.name).join(', ')}`);
        }
      },
      {
        query: 'aguas com gas',
        expectCat: 'Água',
        minCount: 3,
        check: (r) => {
          const bad = r.candidates.filter(p => !cs.hasComGasFlag(p.name));
          assert.strictEqual(bad.length, 0, `Non-sparkling in aguas com gas: ${bad.map(p => p.name).join(', ')}`);
        }
      },
      {
        query: 'aguas sem gas',
        expectCat: 'Água',
        minCount: 3,
        check: (r) => {
          const bad = r.candidates.filter(p => cs.hasComGasFlag(p.name));
          assert.strictEqual(bad.length, 0, `Sparkling leaked in aguas sem gas: ${bad.map(p => p.name).join(', ')}`);
        }
      },
      {
        query: 'cervejas',
        expectCat: 'Cerveja',
        minCount: 5,
        check: (r) => {
          const bad = r.candidates.filter(p => !norm(p.category).includes('cerveja'));
          assert.strictEqual(bad.length, 0, `Non-beer leaked: ${bad.map(p => p.name).join(', ')}`);
        }
      },
      {
        query: 'cervejas lata',
        expectCat: 'Cerveja',
        minCount: 3,
        check: (r) => {
          const bad = r.candidates.filter(p => !norm(p.category).includes('cerveja'));
          assert.strictEqual(bad.length, 0, `Non-beer leaked: ${bad.map(p => p.name).join(', ')}`);
        }
      },
      {
        query: 'cervejas long neck',
        expectCat: 'Cerveja',
        minCount: 1,
        check: (r) => {
          assert.ok(r.candidates.some(p => /long\s*neck|330|275|355/i.test(p.name)), `No long neck beer found: ${r.candidates.slice(0, 5).map(p => p.name).join(', ')}`);
        }
      },
      {
        query: 'cervejas zero',
        expectCat: 'Cerveja',
        minCount: 2,
        check: (r) => {
          const bad = r.candidates.filter(p => !cs.hasZeroFlag(p.name));
          assert.strictEqual(bad.length, 0, `Non-zero beer leaked: ${bad.map(p => p.name).join(', ')}`);
        }
      },
      {
        query: 'refrigerantes',
        expectCat: 'Refrigerante',
        minCount: 4,
        check: (r) => {
          const bad = r.candidates.filter(p => !norm(p.category).includes('refrigerante'));
          assert.strictEqual(bad.length, 0, `Non-soda leaked: ${bad.map(p => p.name).join(', ')}`);
        }
      },
      {
        query: 'refrigerantes 2l',
        expectCat: 'Refrigerante',
        minCount: 2,
        check: (r) => {
          const bad = r.candidates.filter(p => !(cs.extractSizes(p.name) || []).includes('2l'));
          assert.strictEqual(bad.length, 0, `Wrong size in refrigerantes 2l: ${bad.map(p => p.name).join(', ')}`);
        }
      },
      {
        query: 'refrigerantes lata',
        expectCat: 'Refrigerante',
        minCount: 2,
        check: (r) => {
          const bad = r.candidates.filter(p => !norm(p.category).includes('refrigerante'));
          assert.strictEqual(bad.length, 0, `Non-soda leaked: ${bad.map(p => p.name).join(', ')}`);
        }
      },
      {
        query: 'refrigerantes zero',
        expectCat: 'Refrigerante',
        minCount: 2,
        check: (r) => {
          const bad = r.candidates.filter(p => !cs.hasZeroFlag(p.name));
          assert.strictEqual(bad.length, 0, `Non-zero soda leaked: ${bad.map(p => p.name).join(', ')}`);
        }
      },
      {
        query: 'gas',
        expectCat: 'Gás',
        minCount: 3,
        check: (r) => {
          const bad = r.candidates.filter(p => !norm(p.category).includes('gas'));
          assert.strictEqual(bad.length, 0, `Non-gas leaked: ${bad.map(p => p.name).join(', ')}`);
        }
      },
      {
        query: 'gas 13kg',
        expectCat: 'Gás',
        minCount: 2,
        check: (r) => {
          const bad = r.candidates.filter(p => !norm(p.category).includes('gas'));
          assert.strictEqual(bad.length, 0, `Non-gas leaked: ${bad.map(p => p.name).join(', ')}`);
          assert.ok(r.candidates.some(p => /13\s*kg/i.test(p.name)), 'Missing 13kg gas SKUs');
        }
      }
    ];

    for (const mc of matrixCases) {
      await record('cat_matrix', `query="${mc.query}"`, () => {
        const r = cs.retrieveCatalogForQuery(products, { incomingText: mc.query, maxCount: 35 });
        assert.strictEqual(r.isOutOfMenu, false, `Unexpected isOutOfMenu=true (intent=${r.classification?.intent})`);
        assert.ok((r.candidates || []).length >= mc.minCount, `Expected >=${mc.minCount} candidates, got ${(r.candidates || []).length}`);
        const d = cs.buildDeterministicCatalogReply({
          products,
          retrieval: r,
          customerName: 'Maria Antônia',
          business: workspace.business,
          whatsapp: workspace.whatsapp,
          incomingText: mc.query
        });
        assert.ok(d && d.reply, 'Empty deterministic reply');
        const errs = [];
        try {
          mc.check(r, d);
        } catch (e) {
          errs.push(e.message);
        }
        const ord = checkReplyOrderMatchesProducts(d.reply, d.matchedProducts || []);
        if (!ord.ok) errs.push(ord.reason);
        if (hasEmoji(d.reply)) {
          errs.push(`Emoji leaked in deterministic reply: ${d.reply.match(/\p{Extended_Pictographic}/gu)?.join('')}`);
        }
        assert.strictEqual(errs.length, 0, errs.join(' | '));
      });
    }

    // -----------------------------------------------------------------------
    // 3. MARIA ANTÔNIA EXACT 5-TURN TRANSCRIPT
    // -----------------------------------------------------------------------
    const t1User = 'Oi';
    const t2User = 'Me envie 2 águas';
    const t3User = 'Aguas 20l';
    const t4User = 'E a aqua vita';
    const t5User = 'Mais pq vc n me mando td junto';

    await record('maria_antonia', 'T1 "Oi" greeting clean + no emojis under dontRules', async () => {
      global.fetch = async () => makeMockGroqResponse({
        intentType: 'lead',
        reply: 'Oi Maria! Como posso ajudar hoje? 😊',
        leadStatus: 'morno',
        leadSummary: 'Saudação inicial',
        matchedProducts: []
      });
      const res = await ai.generateAssistantReply({
        workspace,
        customerName: 'Maria Antônia',
        customerPhone: '5511999990001',
        incomingText: t1User,
        history: []
      });
      assert.ok(res && res.reply, 'Empty reply');
      assert.ok(!hasEmoji(res.reply), `Emoji leaked in T1 reply: ${res.reply}`);
      assert.strictEqual((res.matchedProducts || []).length, 0, 'Unexpected product cards on greeting');
    });

    await record('maria_antonia', 'T2 "Me envie 2 águas" never says "qual das duas" for 3+ options + no emojis', async () => {
      const history = [
        { role: 'user', text: t1User },
        { role: 'assistant', text: 'Oi Maria! Como posso ajudar hoje?' }
      ];
      global.fetch = async () => makeMockGroqResponse({
        intentType: 'lead',
        reply: 'Temos várias opções de água:\n• *AGUA VANAGUA 20 L* — R$ 9,00\n• *AGUA IBIRA 20 L* — R$ 11,50\n• *Aquátuba 20 litros* — R$ 13,00\nQual das duas você prefere? 😊',
        leadStatus: 'morno',
        leadSummary: 'Perguntou por 2 águas',
        matchedProducts: ['prod_erp_leo_3', 'prod_erp_leo_4', 'prod_1797968235212_ouln']
      });
      const res = await ai.generateAssistantReply({
        workspace,
        customerName: 'Maria Antônia',
        customerPhone: '5511999990001',
        incomingText: t2User,
        history
      });
      assert.ok(!hasEmoji(res.reply), `Emoji leaked in T2 reply: ${res.reply}`);
      assert.ok(!hasBadDualPhraseForThreePlus(res.reply, 3), `Bad "qual das duas" survived sanitizer: ${res.reply}`);

      const det = cs.buildDeterministicCatalogReply({
        products,
        retrieval: cs.retrieveCatalogForQuery(products, { incomingText: t2User, history }),
        customerName: 'Maria Antônia',
        business: workspace.business,
        incomingText: t2User
      });
      assert.ok(!hasBadDualPhraseForThreePlus(det.reply, (det.matchedProducts || []).length), `Deterministic T2 said "qual das duas": ${det.reply}`);
      assert.ok(!hasEmoji(det.reply), `Emoji leaked in deterministic T2 reply: ${det.reply}`);
    });

    await record('maria_antonia', 'T3 "Aguas 20l" (deterministic) includes all 5 unique 20L waters + exact order + no emojis', () => {
      const history = [
        { role: 'user', text: t1User },
        { role: 'assistant', text: 'Oi Maria! Como posso ajudar hoje?' },
        { role: 'user', text: t2User },
        { role: 'assistant', text: 'Temos águas 20L, 10L, 5L, 1,5L e 500ml. Qual tamanho prefere?' }
      ];
      const r = cs.retrieveCatalogForQuery(products, { incomingText: t3User, history });
      const d = cs.buildDeterministicCatalogReply({
        products,
        retrieval: r,
        customerName: 'Maria Antônia',
        business: workspace.business,
        incomingText: t3User
      });
      const setCheck = checkWater20LSet(d.matchedProducts || []);
      assert.ok(setCheck.ok, `Deterministic 20L set wrong: missing=[${setCheck.missing.join(',')}] dupes=[${setCheck.dupes.join(',')}] got=[${(d.matchedProducts || []).map(p => p.name).join(' | ')}]`);
      const textCheck = checkTextWater20LBrands(d.reply);
      assert.ok(textCheck.ok, `Deterministic reply missing brands: [${textCheck.missing.join(',')}]`);
      const ord = checkReplyOrderMatchesProducts(d.reply, d.matchedProducts || []);
      assert.ok(ord.ok, ord.reason);
      assert.ok(!hasBadDualPhraseForThreePlus(d.reply, (d.matchedProducts || []).length), 'Said "qual das duas" for 5 waters');
      assert.ok(!hasEmoji(d.reply), `Emoji leaked in deterministic T3: ${d.reply}`);
    });

    await record('maria_antonia', 'T3 "Aguas 20l" (generateAssistantReply w/ missingDetails trigger) does NOT truncate to 3 + exact order', async () => {
      const history = [
        { role: 'user', text: t1User },
        { role: 'assistant', text: 'Oi Maria! Como posso ajudar hoje?' },
        { role: 'user', text: t2User },
        { role: 'assistant', text: 'Temos águas 20L, 10L, 5L, 1,5L e 500ml. Qual tamanho prefere?' }
      ];
      // Intentionally omit prices on some items to force the missingDetails rewrite path!
      global.fetch = async () => makeMockGroqResponse({
        intentType: 'lead',
        reply: 'Temos estas águas 20L:\n• Vanágua 20L\n• Ibira 20L\n• Aquátuba 20L\n• Aquavita 20L\n• Levity 20lt',
        leadStatus: 'morno',
        leadSummary: 'Pediu águas 20L',
        matchedProducts: [
          'prod_erp_leo_3',
          'prod_erp_leo_4',
          'prod_1797968235212_ouln',
          'prod_1797968235212_4yyx',
          'prod_1797968235212_9iw4'
        ]
      });
      const res = await ai.generateAssistantReply({
        workspace,
        customerName: 'Maria Antônia',
        customerPhone: '5511999990001',
        incomingText: t3User,
        history
      });
      const textCheck = checkTextWater20LBrands(res.reply);
      assert.ok(textCheck.ok, `AI T3 reply truncated/missing 20L brands: [${textCheck.missing.join(',')}]\nReply:\n${res.reply}`);
      const ord = checkReplyOrderMatchesProducts(res.reply, res.matchedProducts || []);
      assert.ok(ord.ok, `AI T3 text vs matchedProducts order mismatch: ${ord.reason}`);
      assert.ok(!hasBadDualPhraseForThreePlus(res.reply, 5), 'AI T3 said "qual das duas"');
      assert.ok(!hasEmoji(res.reply), `Emoji leaked in AI T3: ${res.reply}`);
    });

    await record('maria_antonia', 'T2 "Me envie 2 águas" uses get_category_overview returning multiple sizes + no emojis', async () => {
      const history = [
        { role: 'user', text: t1User },
        { role: 'assistant', text: 'Oi Maria! Como posso ajudar hoje?' }
      ];
      let overviewOut = null;
      global.fetch = makeToolSequenceMock([
        { toolCalls: [{ id: 't2_ov', name: 'get_category_overview', args: { category: 'Água' } }] },
        (body) => {
          const msg = body.messages.find(m => m.role === 'tool' && m.tool_call_id === 't2_ov');
          overviewOut = msg ? JSON.parse(msg.content) : null;
          return makeMockGroqResponse('Oi Maria! Temos águas de 20L, 10L, 5L, 1,5L e 500ml. Qual tamanho e marca você prefere?');
        }
      ], 'openai/gpt-oss-20b').fn;
      const res = await ai.generateAssistantReply({
        workspace,
        customerName: 'Maria Antônia',
        customerPhone: '5511999990001',
        incomingText: t2User,
        history
      });
      assert.ok(overviewOut && overviewOut.totalMatches === 81 && overviewOut.brandCount === 26, `Expected 81 deduped waters (26 brands) from get_category_overview, got ${JSON.stringify({ totalActiveInCategory: overviewOut?.totalActiveInCategory, totalMatches: overviewOut?.totalMatches, brandCount: overviewOut?.brandCount })}`);
      assert.ok(res && res.reply, 'Empty T2 regression reply');
      const nReply = norm(res.reply);
      assert.ok(!/tres\s+opcoes\s+de\s+agua\s+20\s*l/.test(nReply), `Hallucinated only 3 20L waters:\n${res.reply}`);
      const has20l = /\b20\s*(?:l|lt|litros?)\b/.test(nReply);
      const has10l = /\b10\s*(?:l|lt|litros?)\b/.test(nReply);
      const hasSmaller = /\b(?:5\s*(?:l|lt|litros?)|1[.,]5\s*(?:l|lt|litros?)|50[05]\s*ml|510\s*ml)\b/.test(nReply);
      assert.ok(has20l && has10l && hasSmaller, `T2 reply did not summarize multiple water sizes (20L=${has20l}, 10L=${has10l}, smaller=${hasSmaller}):\n${res.reply}`);
      assert.ok(!hasBadDualPhraseForThreePlus(res.reply, 3), `Bad "qual das duas" in T2 regression reply:\n${res.reply}`);
      assert.ok(!hasEmoji(res.reply), `Emoji leaked in T2 regression reply:\n${res.reply}`);
    });

    await record('maria_antonia', 'T3 "Aguas 20l" calls search_catalog + attach_product_photos -> all 5 unique 20L waters in exact order + no emojis', async () => {
      const history = [
        { role: 'user', text: t1User },
        { role: 'assistant', text: 'Oi Maria! Como posso ajudar hoje?' },
        { role: 'user', text: t2User },
        { role: 'assistant', text: 'Temos águas 20L, 10L, 5L, 1,5L e 500ml. Qual tamanho prefere?' }
      ];
      let searchOut = null;
      global.fetch = makeToolSequenceMock([
        { toolCalls: [{ id: 't3_s', name: 'search_catalog', args: { query: 'agua 20l', category: 'Água', size: '20l' } }] },
        (body) => {
          const msg = body.messages.find(m => m.role === 'tool' && m.tool_call_id === 't3_s');
          searchOut = msg ? JSON.parse(msg.content) : null;
          const ids = ['prod_erp_leo_3', 'prod_erp_leo_4', 'prod_1797968235212_ouln', 'prod_1797968235212_4yyx', 'prod_1797968235212_9iw4'];
          return makeMockToolCallResponse([{ id: 't3_p', name: 'attach_product_photos', args: { productIds: ids, grouped: true } }]);
        },
        'Temos as 5 opções de água 20L:\n• *AGUA VANAGUA 20 L* — R$ 9,00\n• *AGUA IBIRA 20 L* — R$ 11,50\n• *Aquátuba 20 litros* — R$ 13,00\n• *Aquavita 20 litros* — R$ 15,00\n• *Levity 20lt* — R$ 18,00\nQual dessas opções você prefere?'
      ], 'openai/gpt-oss-20b').fn;
      const res = await ai.generateAssistantReply({
        workspace,
        customerName: 'Maria Antônia',
        customerPhone: '5511999990001',
        incomingText: t3User,
        history
      });
      assert.ok(searchOut && searchOut.results && searchOut.results.length >= 5, `Expected >=5 20L waters from search_catalog, got ${searchOut?.results?.length}`);
      assert.ok(res && res.reply, 'Empty T3 regression reply');
      const setCheck = checkWater20LSet(res.matchedProducts || []);
      assert.ok(setCheck.ok, `T3 regression matchedProducts 20L mismatch: missing=[${setCheck.missing.join(',')}] dupes=[${setCheck.dupes.join(',')}] got=[${(res.matchedProducts || []).map(p => p.name).join(' | ')}]\nReply:\n${res.reply}`);
      const textCheck = checkTextWater20LBrands(res.reply);
      assert.ok(textCheck.ok, `T3 regression reply missing 20L brands: [${textCheck.missing.join(',')}]\nReply:\n${res.reply}`);
      const ord = checkReplyOrderMatchesProducts(res.reply, res.matchedProducts || []);
      assert.ok(ord.ok, `T3 regression text vs matchedProducts order mismatch: ${ord.reason}`);
      assert.ok(!hasBadDualPhraseForThreePlus(res.reply, 5), `Bad "qual das duas" in T3 regression reply:\n${res.reply}`);
      assert.ok(!hasEmoji(res.reply), `Emoji leaked in T3 regression reply:\n${res.reply}`);
    });

    await record('maria_antonia', 'T4 "E a aqua vita" returns Aquavita 20L + mentions 505ml/5L/10L + singular photo line + no emojis', () => {
      const history = [
        { role: 'user', text: t1User },
        { role: 'assistant', text: 'Oi Maria! Como posso ajudar hoje?' },
        { role: 'user', text: t2User },
        { role: 'assistant', text: 'Qual tamanho de água prefere?' },
        { role: 'user', text: t3User },
        { role: 'assistant', text: 'Temos Vanágua 20L, Ibira 20L, Aquátuba 20L, Aquavita 20L e Levity 20lt.' }
      ];
      const r = cs.retrieveCatalogForQuery(products, { incomingText: t4User, history });
      assert.strictEqual(r.isOutOfMenu, false, 'T4 triggered isOutOfMenu=true');
      assert.ok(r.candidates.some(p => /a[cq]{1,2}ua\s*vita/i.test(p.name) && /20\s*(l|lt)/i.test(p.name)), 'Missing Aquavita 20L in candidates');

      const d = cs.buildDeterministicCatalogReply({
        products,
        retrieval: r,
        customerName: 'Maria Antônia',
        business: workspace.business,
        incomingText: t4User
      });
      assert.ok(/a[cq]{1,2}ua\s*vita/i.test(d.reply) && /20\s*(l|lt)/i.test(d.reply), `T4 reply missing Aquavita 20L:\n${d.reply}`);
      const nReply = norm(d.reply);
      const sizePatterns = {
        '505ml': /505\s*ml/,
        '5l': /\b5\s*(?:l|lt|litros?)\b/,
        '10l': /\b10\s*(?:l|lt|litros?)\b/
      };
      const missingSizes = Object.entries(sizePatterns).filter(([, re]) => !re.test(nReply)).map(([sz]) => sz);
      assert.strictEqual(missingSizes.length, 0, `T4 reply did not mention other Aquavita sizes [${missingSizes.join(', ')}]:\n${d.reply}`);
      if ((d.matchedProducts || []).length <= 1) {
        assert.ok(!/de cada item em ordem/.test(nReply), `T4 used plural "de cada item em ordem" for single item:\n${d.reply}`);
      }
      assert.ok(!hasEmoji(d.reply), `Emoji leaked in deterministic T4: ${d.reply}`);
    });

    await record('maria_antonia', 'T5 "Mais pq vc n me mando td junto" -> isMetaOrComplaintMessage === true', () => {
      assert.strictEqual(cs.isMetaOrComplaintMessage(t5User), true, `Expected isMetaOrComplaintMessage("${t5User}") === true`);
    });

    await record('maria_antonia', 'T5 "Mais pq vc n me mando td junto" recovers all 5 20L waters on HTTP 500 outage (zero amnesia)', async () => {
      const history = [
        { role: 'user', text: t1User },
        { role: 'assistant', text: 'Oi Maria! Como posso ajudar hoje?' },
        { role: 'user', text: t2User },
        { role: 'assistant', text: 'Qual tamanho de água prefere?' },
        { role: 'user', text: t3User },
        { role: 'assistant', text: '• *AGUA VANAGUA 20 L* — R$ 9,00\n• *AGUA IBIRA 20 L* — R$ 11,50\n• *Aquátuba 20 litros* — R$ 13,00' },
        { role: 'user', text: t4User },
        { role: 'assistant', text: '• *Aquavita 20 litros* — R$ 15,00' }
      ];
      global.fetch = async () => ({
        ok: false,
        status: 500,
        headers: { get: () => null },
        text: async () => 'upstream outage'
      });
      const res = await ai.generateAssistantReply({
        workspace,
        customerName: 'Maria Antônia',
        customerPhone: '5511999990001',
        incomingText: t5User,
        history
      });
      assert.ok(res && res.reply, 'Empty T5 recovery reply');
      assert.ok(!/me diz qual produto,\s*marca ou tamanho/i.test(res.reply), `Amnesia fallback triggered:\n${res.reply}`);
      const textCheck = checkTextWater20LBrands(res.reply);
      assert.ok(textCheck.ok, `T5 recovery missing 20L waters: [${textCheck.missing.join(',')}]\nReply:\n${res.reply}`);
      assert.ok(!hasEmoji(res.reply), `Emoji leaked in T5 recovery: ${res.reply}`);
    });

    await record('maria_antonia', 'formatProductCardCaption honors { noEmoji: true }', () => {
      const sample = products.find(p => /aquavita 20/i.test(p.name)) || products[0];
      const cap = cs.formatProductCardCaption(sample, { noEmoji: true });
      assert.ok(cap && cap.includes(sample.name), 'Caption missing product name');
      assert.ok(!hasEmoji(cap), `Emoji leaked in formatProductCardCaption(p, { noEmoji: true }): ${cap}`);
    });

    await record('maria_antonia', 'sendAiReplyWithProductMedia keeps exact order, dedups imageUrl, strips emojis under noEmoji', async () => {
      const water20s = [
        products.find(p => p.id === 'prod_erp_leo_3') || products[0],
        products.find(p => p.id === 'prod_erp_leo_4') || products[1],
        products.find(p => p.id === 'prod_1797968235212_ouln') || products[2],
        products.find(p => p.id === 'prod_1797968235212_4yyx') || products[3],
        products.find(p => p.id === 'prod_1797968235212_9iw4') || products[4]
      ];
      // Append a duplicate SKU pointing to the same imageUrl as water20s[2]
      const dupCard = { ...water20s[2], id: 'dup_img_card', name: 'AGUA ACQUATUBA 20L DUP' };
      const sock = makeFakeSock();
      await wa.sendAiReplyWithProductMedia(
        sock,
        '5511999990001@s.whatsapp.net',
        'Aqui estão as 5 águas 20L em ordem:',
        {
          intentType: 'lead',
          queryIntent: 'category_list',
          matchedProducts: [...water20s, dupCard]
        },
        { noEmoji: true }
      );
      const imageMsgs = sock.sent.filter(m => m.payload && m.payload.image);
      assert.strictEqual(imageMsgs.length, 5, `Expected 5 deduped images (not ${imageMsgs.length})`);
      for (let i = 0; i < water20s.length; i++) {
        const cap = String(imageMsgs[i].payload.caption || '');
        assert.ok(cap.includes(water20s[i].name), `Image #${i + 1} out of order: expected "${water20s[i].name}", got caption "${cap}"`);
        assert.ok(!hasEmoji(cap), `Emoji leaked in WA image caption #${i + 1}: ${cap}`);
      }
    });

    // -----------------------------------------------------------------------
    // 4. REGRESSIONS (#87, #88, #89)
    // -----------------------------------------------------------------------
    const t3ListNoCards = [
      '• *AGUA VANAGUA 20 L* — R$ 9,00',
      '• *AGUA IBIRA 20 L* — R$ 11,50',
      '• *Aquátuba 20 litros* — R$ 13,00',
      '• *Aquavita 20 litros* — R$ 15,00',
      '• *Levity 20lt* — R$ 18,00'
    ].join('\n');
    const historyAfterT3NoCards = [
      { role: 'user', text: t1User },
      { role: 'assistant', text: 'Oi Maria! Como posso ajudar hoje?' },
      { role: 'user', text: t2User },
      { role: 'assistant', text: 'Temos águas 20L, 10L, 5L, 1,5L e 500ml. Qual tamanho prefere?' },
      { role: 'user', text: t3User },
      { role: 'assistant', text: `Temos estas opções de Água 20L:\n${t3ListNoCards}` }
    ];
    const historyAfterT5NoCards = [
      ...historyAfterT3NoCards,
      { role: 'user', text: t4User },
      { role: 'assistant', text: '• *Aquavita 20 litros* — R$ 15,00' },
      { role: 'user', text: t5User },
      { role: 'assistant', text: `Desculpe por separar! Seguem todas as 5 águas 20L em ordem:\n${t3ListNoCards}\nQual dessas opções você prefere para as 2 unidades?` }
    ];
    const expectedWater20Order = [
      'AGUA VANAGUA 20 L',
      'AGUA IBIRA 20 L',
      'Aquátuba 20 litros',
      'Aquavita 20 litros',
      'Levity 20lt'
    ];
    const isFullCatalog = loaded.source !== 'fallback_fixture';

    // BUG 1A: Cheapest / most expensive via check_price_extreme tool (LLM-first)
    await record('regression_87_89', 'BUG 1A "qual a mais barata das aguas 20l?" -> check_price_extreme returns AGUA VANAGUA 20 L R$ 9,00', async () => {
      let llmCalls = 0;
      let extremePayload = null;
      global.fetch = makeToolSequenceMock([
        () => {
          llmCalls++;
          return makeMockToolCallResponse([{
            id: 'b1a_cheap',
            name: 'check_price_extreme',
            args: { mode: 'cheapest', category: 'Água', size: '20l' }
          }]);
        },
        (body) => {
          llmCalls++;
          const msg = body.messages.find(m => m.role === 'tool' && m.tool_call_id === 'b1a_cheap');
          extremePayload = msg ? JSON.parse(msg.content) : null;
          return makeMockToolCallResponse([{
            id: 'b1a_cheap_p',
            name: 'attach_product_photos',
            args: { productIds: [extremePayload.winners[0].id] }
          }]);
        },
        () => {
          llmCalls++;
          return makeMockGroqResponse('A água 20L mais barata é a *AGUA VANAGUA 20 L* por *R$ 9,00*!');
        }
      ]).fn;
      const res = await ai.generateAssistantReply({
        workspace,
        customerName: 'Maria Antônia',
        customerPhone: '5511999990001',
        incomingText: 'qual a mais barata das aguas 20l?',
        history: []
      });
      assert.ok(llmCalls >= 2, `Expected LLM-first tool call, got ${llmCalls}`);
      assert.ok(extremePayload && /vanagua/i.test(extremePayload.winners?.[0]?.name || ''), `Wrong tool winner: ${JSON.stringify(extremePayload)}`);
      assert.ok(/AGUA VANAGUA 20 L/i.test(res.reply), `Missing AGUA VANAGUA 20 L in reply:\n${res.reply}`);
      assert.ok(/R\$\s*9,00/.test(res.reply), `Missing R$ 9,00 in reply:\n${res.reply}`);
      assert.strictEqual((res.matchedProducts || []).length, 1, `Expected single winner match, got ${(res.matchedProducts || []).length}`);
      assert.ok(/vanagua/i.test(res.matchedProducts[0].name), `Wrong winner matched: ${res.matchedProducts[0].name}`);
      assert.ok(!/organizadas por/i.test(norm(res.reply)), `Returned generic grouped list:\n${res.reply}`);
      assert.ok(!hasEmoji(res.reply), `Emoji leaked:\n${res.reply}`);
    });

    await record('regression_87_89', 'BUG 1A "qual a mais cara" after T3 w/o productCards -> check_price_extreme returns Levity 20lt R$ 18,00', async () => {
      let llmCalls = 0;
      let extremePayload = null;
      global.fetch = makeToolSequenceMock([
        () => {
          llmCalls++;
          return makeMockToolCallResponse([{
            id: 'b1a_exp',
            name: 'check_price_extreme',
            args: { mode: 'most_expensive', category: 'Água', size: '20l' }
          }]);
        },
        (body) => {
          llmCalls++;
          const msg = body.messages.find(m => m.role === 'tool' && m.tool_call_id === 'b1a_exp');
          extremePayload = msg ? JSON.parse(msg.content) : null;
          return makeMockGroqResponse('A água 20L mais cara é a *Levity 20lt* por *R$ 18,00*!');
        }
      ]).fn;
      const res = await ai.generateAssistantReply({
        workspace,
        customerName: 'Maria Antônia',
        customerPhone: '5511999990001',
        incomingText: 'qual a mais cara',
        history: historyAfterT3NoCards
      });
      assert.ok(llmCalls >= 2, `Expected LLM-first tool call, got ${llmCalls}`);
      assert.ok(extremePayload && /levity/i.test(extremePayload.winners?.[0]?.name || ''), `Wrong tool winner: ${JSON.stringify(extremePayload)}`);
      assert.ok(/Levity 20lt/i.test(res.reply), `Missing Levity 20lt in reply:\n${res.reply}`);
      assert.ok(/R\$\s*18,00/.test(res.reply), `Missing R$ 18,00 in reply:\n${res.reply}`);
      assert.ok(!hasEmoji(res.reply), `Emoji leaked:\n${res.reply}`);
    });

    // BUG 1A: Specific orders & comparison questions must NOT be overwritten by shouldCheckCatSizeOmission
    const bug1aGuardCases = [
      {
        text: 'quero 2 agua 20l',
        sentinel: 'SENTINEL_QUERO_2_AGUA_20L_QUAL_MARCA'
      },
      {
        text: 'quero 2 agua 20l no pix',
        sentinel: 'SENTINEL_QUERO_2_AGUA_20L_PIX'
      },
      {
        text: 'me envia 2 gas 13kg',
        sentinel: 'SENTINEL_ME_ENVIA_2_GAS_13KG'
      },
      {
        text: 'qual a melhor agua 20l?',
        sentinel: 'SENTINEL_QUAL_MELHOR_AGUA_20L'
      }
    ];
    for (const gc of bug1aGuardCases) {
      await record('regression_87_89', `BUG 1A "${gc.text}" NOT overwritten by shouldCheckCatSizeOmission`, async () => {
        global.fetch = async () => makeMockGroqResponse({
          intentType: 'lead',
          reply: `${gc.sentinel}: posso confirmar os detalhes agora mesmo?`,
          leadStatus: 'quente',
          leadSummary: gc.text,
          matchedProductIds: []
        });
        const res = await ai.generateAssistantReply({
          workspace,
          customerName: 'Maria Antônia',
          customerPhone: '5511999990001',
          incomingText: gc.text,
          history: []
        });
        assert.ok(res && res.reply && res.reply.includes(gc.sentinel), `Reply was overwritten for "${gc.text}":\n${res?.reply}`);
        assert.ok(!hasEmoji(res.reply), `Emoji leaked:\n${res.reply}`);
      });
    }

    await record('regression_87_89', 'BUG 1A "quanto ta as aguas 20l?" returns all 5 unique 20L waters via search_catalog + attach_product_photos', async () => {
      let searchOut = null;
      global.fetch = makeToolSequenceMock([
        { toolCalls: [{ id: 'b1a_w20_s', name: 'search_catalog', args: { query: 'agua 20l', category: 'Água', size: '20l' } }] },
        (body) => {
          const msg = body.messages.find(m => m.role === 'tool' && m.tool_call_id === 'b1a_w20_s');
          searchOut = msg ? JSON.parse(msg.content) : null;
          const orderedIds = ['prod_erp_leo_3', 'prod_erp_leo_4', 'prod_1797968235212_ouln', 'prod_1797968235212_4yyx', 'prod_1797968235212_9iw4'];
          return makeMockToolCallResponse([{ id: 'b1a_w20_p', name: 'attach_product_photos', args: { productIds: orderedIds, grouped: true } }]);
        },
        'Temos as 5 opções de água 20L:\n• *AGUA VANAGUA 20 L* — R$ 9,00\n• *AGUA IBIRA 20 L* — R$ 11,50\n• *Aquátuba 20 litros* — R$ 13,00\n• *Aquavita 20 litros* — R$ 15,00\n• *Levity 20lt* — R$ 18,00'
      ]).fn;
      const res = await ai.generateAssistantReply({
        workspace,
        customerName: 'Maria Antônia',
        customerPhone: '5511999990001',
        incomingText: 'quanto ta as aguas 20l?',
        history: []
      });
      assert.ok(searchOut && searchOut.results.length >= 5, `Expected >=5 20L waters from search_catalog, got ${searchOut?.results?.length}`);
      const setCheck = checkWater20LSet(res.matchedProducts || []);
      assert.ok(setCheck.ok, `Expected all 5 unique 20L waters: missing=[${setCheck.missing.join(',')}] dupes=[${setCheck.dupes.join(',')}] got=[${(res.matchedProducts || []).map(p => p.name).join(' | ')}]`);
      const textCheck = checkTextWater20LBrands(res.reply);
      assert.ok(textCheck.ok, `Reply missing 20L brands [${textCheck.missing.join(',')}]:\n${res.reply}`);
      const ord = checkReplyOrderMatchesProducts(res.reply, res.matchedProducts || []);
      assert.ok(ord.ok, ord.reason);
      assert.strictEqual(res.isGroupedList, true, `Expected isGroupedList=true, got ${res.isGroupedList}`);
      assert.strictEqual(res.maxMediaCount, 10, `Expected maxMediaCount=10, got ${res.maxMediaCount}`);
      assert.ok(!hasEmoji(res.reply), `Emoji leaked:\n${res.reply}`);
    });

    // BUG 1B: Unmarked gas fallback on water 20L
    await record('regression_87_89', 'BUG 1B "tem agua 20l sem gas?" honest unmarked fallback, no false header, 5 items, grouped', () => {
      const r = cs.retrieveCatalogForQuery(products, { incomingText: 'tem agua 20l sem gas?', maxCount: 35 });
      assert.strictEqual(r.unmatchedGasModifier, 'sem_gas', `Expected unmatchedGasModifier='sem_gas', got ${r.unmatchedGasModifier}`);
      const d = cs.buildDeterministicCatalogReply({
        products,
        retrieval: r,
        customerName: 'Maria Antônia',
        business: workspace.business,
        whatsapp: workspace.whatsapp,
        incomingText: 'tem agua 20l sem gas?'
      });
      assert.ok(d && d.reply, 'Empty BUG 1B reply');
      assert.ok(!/\*Água 20L sem gás\*/i.test(d.reply), `False header leaked:\n${d.reply}`);
      assert.ok(/nao especificam?\s+["']?sem gas["']?/.test(norm(d.reply)), `Missing honest unmarked fallback note:\n${d.reply}`);
      assert.strictEqual((d.matchedProducts || []).length, 5, `Expected 5 matchedProducts, got ${(d.matchedProducts || []).length}`);
      const setCheck = checkWater20LSet(d.matchedProducts || []);
      assert.ok(setCheck.ok, `20L set mismatch: missing=[${setCheck.missing.join(',')}] dupes=[${setCheck.dupes.join(',')}]`);
      assert.strictEqual(d.isGroupedList, true, `Expected isGroupedList=true, got ${d.isGroupedList}`);
      assert.strictEqual(d.maxMediaCount, 10, `Expected maxMediaCount=10, got ${d.maxMediaCount}`);
      assert.ok(!hasEmoji(d.reply), `Emoji leaked:\n${d.reply}`);
    });

    // BUG 1C: Dedicated gas buckets
    await record('regression_87_89', 'BUG 1C "manda 2 gas" uses Recarga 13kg / Casco / Botijão, no "1L ou mais", "organizadas por tipo:"', () => {
      const r = cs.retrieveCatalogForQuery(products, { incomingText: 'manda 2 gas', maxCount: 35 });
      const d = cs.buildDeterministicCatalogReply({
        products,
        retrieval: r,
        customerName: 'Maria Antônia',
        business: workspace.business,
        whatsapp: workspace.whatsapp,
        incomingText: 'manda 2 gas'
      });
      assert.ok(d && d.reply, 'Empty BUG 1C reply');
      assert.ok(/Recarga 13kg/i.test(d.reply), `Missing "Recarga 13kg":\n${d.reply}`);
      if (products.some(p => /casco|botij/i.test(norm(p.name)))) {
        assert.ok(/Casco\s*\/\s*Botij[aã]o/i.test(d.reply), `Missing "Casco / Botijão":\n${d.reply}`);
      }
      assert.ok(!/1\s*l\s+ou\s+mais/i.test(norm(d.reply)), `Leaked "1L ou mais" in gas reply:\n${d.reply}`);
      assert.ok(/organizadas por tipo:/i.test(norm(d.reply)), `Missing "organizadas por tipo:":\n${d.reply}`);
      assert.ok(!hasEmoji(d.reply), `Emoji leaked:\n${d.reply}`);
    });

    // BUG 2A: Active-list photo follow-ups after T5 (direct tool call + repair nudge on forgotten attach_product_photos)
    const water20AscIds = ['prod_erp_leo_3', 'prod_erp_leo_4', 'prod_1797968235212_ouln', 'prod_1797968235212_4yyx', 'prod_1797968235212_9iw4'];
    await record('regression_87_89', 'BUG 2A "manda as fotos das 5" after T5 uses attach_product_photos for all 5 in ascending price order', async () => {
      global.fetch = makeToolSequenceMock([
        { toolCalls: [{ id: 'b2a_1', name: 'attach_product_photos', args: { productIds: water20AscIds, grouped: true } }] },
        'Seguem as fotos das 5 águas 20L em ordem de preço:\n• *AGUA VANAGUA 20 L* — R$ 9,00\n• *AGUA IBIRA 20 L* — R$ 11,50\n• *Aquátuba 20 litros* — R$ 13,00\n• *Aquavita 20 litros* — R$ 15,00\n• *Levity 20lt* — R$ 18,00'
      ]).fn;
      const res = await ai.generateAssistantReply({
        workspace,
        customerName: 'Maria Antônia',
        customerPhone: '5511999990001',
        incomingText: 'manda as fotos das 5',
        history: historyAfterT5NoCards
      });
      const gotNames = (res.matchedProducts || []).map(p => p.name);
      assert.deepStrictEqual(gotNames, expectedWater20Order, `Expected exact ascending order, got [${gotNames.join(' | ')}]`);
      assert.strictEqual(res.isExplicitPhotoRequest, true, `Expected isExplicitPhotoRequest=true, got ${res.isExplicitPhotoRequest}`);
      assert.strictEqual(res.isGroupedList, true, `Expected isGroupedList=true, got ${res.isGroupedList}`);
      assert.strictEqual(res.maxMediaCount, 10, `Expected maxMediaCount=10, got ${res.maxMediaCount}`);
      const ord = checkReplyOrderMatchesProducts(res.reply, res.matchedProducts || []);
      assert.ok(ord.ok, `Reply order mismatch: ${ord.reason}\nReply:\n${res.reply}`);
      assert.ok(!hasEmoji(res.reply), `Emoji leaked:\n${res.reply}`);
    });

    await record('regression_87_89', 'BUG 2A "manda as fotos" triggers repair nudge when LLM promises photos without attach_product_photos', async () => {
      let sawPhotoRepairNudge = false;
      const mock = makeToolSequenceMock([
        { toolCalls: [{ id: 'b2a_s', name: 'search_catalog', args: { query: 'agua 20l', category: 'Água', size: '20l' } }] },
        'Claro! Vou enviar as fotos de cada uma logo abaixo:\n• *AGUA VANAGUA 20 L* — R$ 9,00\n• *AGUA IBIRA 20 L* — R$ 11,50\n• *Aquátuba 20 litros* — R$ 13,00\n• *Aquavita 20 litros* — R$ 15,00\n• *Levity 20lt* — R$ 18,00',
        (body) => {
          const lastUser = body.messages?.[body.messages.length - 1]?.content || '';
          if (/attach_product_photos/i.test(lastUser)) sawPhotoRepairNudge = true;
          return makeMockToolCallResponse([{ id: 'b2a_p_fix', name: 'attach_product_photos', args: { productIds: water20AscIds, grouped: true } }]);
        },
        'Seguem as fotos das 5 opções de água 20L em ordem:\n• *AGUA VANAGUA 20 L* — R$ 9,00\n• *AGUA IBIRA 20 L* — R$ 11,50\n• *Aquátuba 20 litros* — R$ 13,00\n• *Aquavita 20 litros* — R$ 15,00\n• *Levity 20lt* — R$ 18,00'
      ]);
      global.fetch = mock.fn;
      const res = await ai.generateAssistantReply({
        workspace,
        customerName: 'Maria Antônia',
        customerPhone: '5511999990001',
        incomingText: 'manda as fotos',
        history: historyAfterT5NoCards
      });
      assert.strictEqual(sawPhotoRepairNudge, true, 'Expected repair nudge instructing LLM to call attach_product_photos');
      const gotNames = (res.matchedProducts || []).map(p => p.name);
      assert.deepStrictEqual(gotNames, expectedWater20Order, `Expected exact ascending order, got [${gotNames.join(' | ')}]`);
      assert.strictEqual(res.isGroupedList, true, `Expected isGroupedList=true, got ${res.isGroupedList}`);
      assert.strictEqual(res.maxMediaCount, 10, `Expected maxMediaCount=10, got ${res.maxMediaCount}`);
      assert.ok(!hasEmoji(res.reply), `Emoji leaked:\n${res.reply}`);
    });

    // BUG 2B: sendAiReplyWithProductMedia grouped (explicit flag + promise text) vs ordinary cap at 3
    await record('regression_87_89', 'BUG 2B sendAiReplyWithProductMedia sends 5/5 for Aguas 20l (product_exact w/ flag & promise text), zero 📦, caps ordinary at 3', async () => {
      const water20s = expectedWater20Order.map(targetName =>
        products.find(p => norm(p.name) === norm(targetName))
      );
      assert.ok(water20s.every(Boolean), 'Missing one or more 20L water SKUs for BUG 2B test');
      const dupCard = { ...water20s[2], id: 'dup_water_20_card', name: 'AGUA ACQUATUBA 20L DUP' };
      const sixCardsWithDup = [...water20s, dupCard];

      // (a) Explicit isGroupedList: true with neutral text
      const sockFlag = makeFakeSock();
      await wa.sendAiReplyWithProductMedia(
        sockFlag,
        '5511999990001@s.whatsapp.net',
        'Aguas 20l disponíveis:',
        {
          intentType: 'lead',
          queryIntent: 'product_exact',
          isGroupedList: true,
          matchedProducts: sixCardsWithDup
        },
        { noEmoji: true }
      );
      const flagImgs = sockFlag.sent.filter(m => m.payload && m.payload.image);
      assert.strictEqual(flagImgs.length, 5, `(a) Expected 5 unique images with isGroupedList:true, got ${flagImgs.length}`);
      for (let i = 0; i < water20s.length; i++) {
        const cap = String(flagImgs[i].payload.caption || '');
        assert.ok(cap.includes(water20s[i].name), `(a) Image #${i + 1} expected "${water20s[i].name}", got "${cap}"`);
        assert.ok(!cap.includes('📦') && !hasEmoji(cap), `(a) Emoji/📦 leaked in caption #${i + 1}: ${cap}`);
      }
      for (const m of sockFlag.sent) {
        const body = String(m.payload?.text || m.payload?.caption || '');
        assert.ok(!body.includes('📦') && !hasEmoji(body), `(a) Emoji/📦 leaked in sent msg: ${body}`);
      }

      // (b) Without isGroupedList, rescued via promise text
      const sockPromise = makeFakeSock();
      await wa.sendAiReplyWithProductMedia(
        sockPromise,
        '5511999990001@s.whatsapp.net',
        'Aqui estão as 5 águas 20L — foto de cada item em ordem logo abaixo:',
        {
          intentType: 'lead',
          queryIntent: 'product_exact',
          matchedProducts: sixCardsWithDup
        },
        { noEmoji: true }
      );
      const promiseImgs = sockPromise.sent.filter(m => m.payload && m.payload.image);
      assert.strictEqual(promiseImgs.length, 5, `(b) Expected 5 unique images via promise text, got ${promiseImgs.length}`);
      for (let i = 0; i < water20s.length; i++) {
        const cap = String(promiseImgs[i].payload.caption || '');
        assert.ok(cap.includes(water20s[i].name), `(b) Image #${i + 1} expected "${water20s[i].name}", got "${cap}"`);
        assert.ok(!cap.includes('📦') && !hasEmoji(cap), `(b) Emoji/📦 leaked in caption #${i + 1}: ${cap}`);
      }

      // (c) Ordinary non-grouped query stays capped at 3
      const sockCap = makeFakeSock();
      await wa.sendAiReplyWithProductMedia(
        sockCap,
        '5511999990001@s.whatsapp.net',
        'Algumas opções que temos:',
        {
          intentType: 'lead',
          queryIntent: 'product_exact',
          matchedProducts: water20s
        },
        { noEmoji: true }
      );
      const capImgs = sockCap.sent.filter(m => m.payload && m.payload.image);
      assert.strictEqual(capImgs.length, 3, `(c) Expected ordinary non-grouped cap of 3, got ${capImgs.length}`);
      for (const m of sockCap.sent) {
        const body = String(m.payload?.text || m.payload?.caption || '');
        assert.ok(!body.includes('📦') && !hasEmoji(body), `(c) Emoji/📦 leaked in capped msg: ${body}`);
      }
    });

    // BUG 2C: Omission complaints keep 20L context
    for (const omissionText of ['faltou a levity', 'nao mandou a levity']) {
      await record('regression_87_89', `BUG 2C "${omissionText}" after T5 keeps 20L context (Levity 20lt)`, () => {
        const r = cs.retrieveCatalogForQuery(products, {
          incomingText: omissionText,
          history: historyAfterT5NoCards,
          maxCount: 35
        });
        assert.strictEqual(r.isOutOfMenu, false, `Unexpected isOutOfMenu=true for "${omissionText}"`);
        assert.ok(r.candidates.some(p => /levity\s*20\s*(l|lt)/i.test(p.name)), `Candidates missing Levity 20lt: ${r.candidates.map(p => p.name).join(' | ')}`);
        const d = cs.buildDeterministicCatalogReply({
          products,
          retrieval: r,
          customerName: 'Maria Antônia',
          business: workspace.business,
          whatsapp: workspace.whatsapp,
          incomingText: omissionText
        });
        assert.ok(d && /Levity 20lt/i.test(d.reply), `Deterministic reply missing Levity 20lt:\n${d?.reply}`);
        assert.ok(!hasEmoji(d.reply), `Emoji leaked:\n${d.reply}`);
      });
    }

    // BUG 3A & 3B: Packaging & ERP naming precision
    await record('regression_87_89', 'BUG 3A "cervejas long neck" has 0 LITRÃO and includes HEINEKEN ULTIMATE LONG 330 ML', () => {
      const r = cs.retrieveCatalogForQuery(products, { incomingText: 'cervejas long neck', maxCount: 35 });
      const litraoHits = r.candidates.filter(p => /litrao|litr[aã]o/i.test(p.name));
      assert.strictEqual(litraoHits.length, 0, `LITRÃO leaked into cervejas long neck: ${litraoHits.map(p => p.name).join(' | ')}`);
      if (isFullCatalog || products.some(p => norm(p.name) === norm('HEINEKEN ULTIMATE LONG 330 ML'))) {
        assert.ok(r.candidates.some(p => norm(p.name) === norm('HEINEKEN ULTIMATE LONG 330 ML')), `Missing HEINEKEN ULTIMATE LONG 330 ML in: ${r.candidates.map(p => p.name).join(' | ')}`);
      }
      const d = cs.buildDeterministicCatalogReply({ products, retrieval: r, customerName: 'Maria', business: workspace.business, incomingText: 'cervejas long neck' });
      assert.strictEqual((d.matchedProducts || []).filter(p => /litrao|litr[aã]o/i.test(p.name)).length, 0, 'LITRÃO leaked into deterministic reply matches');
      assert.ok(!hasEmoji(d.reply), `Emoji leaked:\n${d.reply}`);
    });

    await record('regression_87_89', 'BUG 3B "cervejas garrafa" has 0 cans/LATA/BARRIL', () => {
      const r = cs.retrieveCatalogForQuery(products, { incomingText: 'cervejas garrafa', maxCount: 35 });
      const bad = r.candidates.filter(p => cs.hasLataOnlyFlag(p.name) || /\b(lata|latao|latinha|sleek|palito|barril)\b/.test(norm(p.name)));
      assert.strictEqual(bad.length, 0, `Cans/LATA/BARRIL leaked into cervejas garrafa: ${bad.map(p => p.name).join(' | ')}`);
    });

    await record('regression_87_89', 'BUG 3B "refri lata" includes GUARANÁ ANTARCTICA 350ML and FANTA MARACUJA 350ML', () => {
      const r = cs.retrieveCatalogForQuery(products, { incomingText: 'refri lata', maxCount: 35 });
      const required = ['GUARANÁ ANTARCTICA 350ML', 'FANTA MARACUJA 350ML'];
      for (const reqName of required) {
        if (isFullCatalog || products.some(p => norm(p.name) === norm(reqName))) {
          assert.ok(r.candidates.some(p => norm(p.name) === norm(reqName)), `Missing "${reqName}" in refri lata: ${r.candidates.map(p => p.name).join(' | ')}`);
        }
      }
    });

    await record('regression_87_89', 'BUG 3B "cervejas lata" includes SKOL PURO MALTE SLEEK 350ML and AMSTEL LAGER 350 ML', () => {
      const r = cs.retrieveCatalogForQuery(products, { incomingText: 'cervejas lata', maxCount: 35 });
      const required = ['SKOL PURO MALTE SLEEK 350ML', 'AMSTEL LAGER 350 ML'];
      for (const reqName of required) {
        if (isFullCatalog || products.some(p => norm(p.name) === norm(reqName))) {
          assert.ok(r.candidates.some(p => norm(p.name) === norm(reqName)), `Missing "${reqName}" in cervejas lata: ${r.candidates.map(p => p.name).join(' | ')}`);
        }
      }
    });

    await record('regression_87_89', 'BUG 3B "gas" returns all 7/7 gas SKUs incl. LIQUI GAZ', () => {
      const allGas = products.filter(p => norm(p.category).includes('gas'));
      const r = cs.retrieveCatalogForQuery(products, { incomingText: 'gas', maxCount: 35 });
      const d = cs.buildDeterministicCatalogReply({ products, retrieval: r, customerName: 'Maria', business: workspace.business, incomingText: 'gas' });
      const expectedCount = isFullCatalog ? 7 : allGas.length;
      assert.strictEqual(allGas.length, expectedCount, `Catalog gas count mismatch: expected ${expectedCount}, got ${allGas.length}`);
      assert.strictEqual(r.candidates.length, expectedCount, `Retrieval gas count mismatch: expected ${expectedCount}, got ${r.candidates.length}`);
      assert.strictEqual((d.matchedProducts || []).length, expectedCount, `Deterministic gas matchedProducts mismatch: expected ${expectedCount}, got ${(d.matchedProducts || []).length}`);
      assert.ok(r.candidates.some(p => norm(p.name).includes('liqui gaz')), 'Missing LIQUI GAZ in retrieval');
      assert.ok((d.matchedProducts || []).some(p => norm(p.name).includes('liqui gaz')), 'Missing LIQUI GAZ in deterministic matchedProducts');
      assert.ok(!hasEmoji(d.reply), `Emoji leaked:\n${d.reply}`);
    });

    await record('regression_87_89', 'BUG 3B "refri 2l" notes retornáveis and Zero', () => {
      const r = cs.retrieveCatalogForQuery(products, { incomingText: 'refri 2l', maxCount: 35 });
      const d = cs.buildDeterministicCatalogReply({ products, retrieval: r, customerName: 'Maria', business: workspace.business, incomingText: 'refri 2l' });
      assert.ok(d && d.reply, 'Empty refri 2l reply');
      const nReply = norm(d.reply);
      if (isFullCatalog || products.some(p => norm(p.category).includes('refrigerante') && (cs.extractSizes(p.name) || []).includes('2l') && cs.hasRetornavelFlag(p.name))) {
        assert.ok(/retornave(l|is)/.test(nReply), `Missing "retornáveis" note in refri 2l:\n${d.reply}`);
      }
      if (isFullCatalog || products.some(p => norm(p.category).includes('refrigerante') && (cs.extractSizes(p.name) || []).includes('2l') && cs.hasZeroFlag(p.name))) {
        assert.ok(/zero/.test(nReply), `Missing "Zero" note in refri 2l:\n${d.reply}`);
      }
      assert.ok(!hasEmoji(d.reply), `Emoji leaked:\n${d.reply}`);
    });

    // Storage compaction: db.js compactMessageForStorage & supabaseStore.js compactMessageForSync
    await record('regression_87_89', 'Storage compactMessageForStorage & compactMessageForSync keep compact productCards (max 12, strict keys) alongside productCard', () => {
      const longStr = ch => ch.repeat(600);
      const rawCards = [];
      for (let i = 1; i <= 15; i++) {
        rawCards.push({
          id: i === 1 ? longStr('i') : `prod_${i}`,
          name: i === 1 ? longStr('n') : `Produto ${i}`,
          price: i === 1 ? longStr('p') : `${i},00`,
          category: i === 1 ? longStr('c') : 'Água & Galão',
          imageUrl: i === 1 ? longStr('u') : `/uploads/products/p${i}.png`,
          description: 'SHOULD_BE_STRIPPED',
          pixPrice: '9,00',
          extraField: { huge: true }
        });
      }
      rawCards.unshift(null, 'invalid', { id: '', name: '' });
      const singular = { id: 'p_single', name: 'Levity 20lt', price: '18,00', imageUrl: '/uploads/products/levity.png' };
      const msg = {
        id: 'm1',
        sender: 'assistant',
        text: 'Aqui estão as opções',
        timestamp: '2026-12-26T18:00:00.000Z',
        productCard: singular,
        productCards: rawCards
      };
      const emptyCardsMsg = {
        id: 'm2',
        sender: 'assistant',
        text: 'Sem cards',
        timestamp: '2026-12-26T18:00:00.000Z',
        productCards: [null, { id: '', name: '' }]
      };

      const allowedKeys = new Set(['id', 'name', 'price', 'category', 'imageUrl']);
      for (const [label, compactFn] of [
        ['compactMessageForStorage', realDbStorage.compactMessageForStorage],
        ['compactMessageForSync', realSupabaseStore.compactMessageForSync]
      ]) {
        assert.strictEqual(typeof compactFn, 'function', `${label} is not exported`);
        const out = compactFn(msg);
        assert.deepStrictEqual(out.productCard, singular, `${label} dropped/altered singular productCard`);
        assert.ok(Array.isArray(out.productCards), `${label} stripped productCards`);
        assert.strictEqual(out.productCards.length, 12, `${label} expected max 12 productCards, got ${out.productCards.length}`);
        assert.strictEqual(out.productCards[0].id.length, 120, `${label} id truncation mismatch`);
        assert.strictEqual(out.productCards[0].name.length, 200, `${label} name truncation mismatch`);
        assert.strictEqual(out.productCards[0].price.length, 60, `${label} price truncation mismatch`);
        assert.strictEqual(out.productCards[0].category.length, 80, `${label} category truncation mismatch`);
        assert.strictEqual(out.productCards[0].imageUrl.length, 500, `${label} imageUrl truncation mismatch`);
        for (const c of out.productCards) {
          for (const k of Object.keys(c)) {
            assert.ok(allowedKeys.has(k), `${label} kept unexpected key "${k}"`);
          }
        }
        const emptyOut = compactFn(emptyCardsMsg);
        assert.strictEqual(emptyOut.productCards, undefined, `${label} should omit productCards when all entries invalid`);
      }
    });

    // T5 qty preservation on meta_complaint recovery (HTTP 500 outage safety net)
    await record('regression_87_89', 'T5 qty: meta_complaint recovery keeps "2 unidades" on HTTP 500 outage when customer asked "Me envie 2 águas"', async () => {
      const history = [
        { role: 'user', text: t1User },
        { role: 'assistant', text: 'Oi Maria! Como posso ajudar hoje?' },
        { role: 'user', text: t2User },
        { role: 'assistant', text: 'Qual tamanho de água prefere?' },
        { role: 'user', text: t3User },
        { role: 'assistant', text: '• *AGUA VANAGUA 20 L* — R$ 9,00\n• *AGUA IBIRA 20 L* — R$ 11,50\n• *Aquátuba 20 litros* — R$ 13,00' },
        { role: 'user', text: t4User },
        { role: 'assistant', text: '• *Aquavita 20 litros* — R$ 15,00' }
      ];
      global.fetch = async () => ({
        ok: false,
        status: 500,
        headers: { get: () => null },
        text: async () => 'upstream outage'
      });
      const res = await ai.generateAssistantReply({
        workspace,
        customerName: 'Maria Antônia',
        customerPhone: '5511999990001',
        incomingText: t5User,
        history
      });
      assert.ok(res && res.reply, 'Empty T5 qty recovery reply');
      assert.ok(/2\s+unidades/i.test(res.reply), `Expected "2 unidades" preserved in T5 recovery reply:\n${res.reply}`);
      const textCheck = checkTextWater20LBrands(res.reply);
      assert.ok(textCheck.ok, `T5 qty recovery missing 20L brands [${textCheck.missing.join(',')}]:\n${res.reply}`);
      assert.ok(!hasEmoji(res.reply), `Emoji leaked in T5 qty recovery:\n${res.reply}`);
    });

    // Smart category map: cervejas (61 SKUs, all formats, 7 brand counts, 7 flagship cards via get_category_overview)
    await record('regression_beer_map', '"cervejas" uses get_category_overview returning 61-SKU format+brand map and 7 flagship cards', async () => {
      let llmCalls = 0;
      let ovOut = null;
      global.fetch = makeToolSequenceMock([
        () => {
          llmCalls++;
          return makeMockToolCallResponse([{ id: 'beer_ov', name: 'get_category_overview', args: { category: 'Cerveja' } }]);
        },
        (body) => {
          llmCalls++;
          const msg = body.messages.find(m => m.role === 'tool' && m.tool_call_id === 'beer_ov');
          ovOut = msg ? JSON.parse(msg.content) : null;
          const flagIds = (ovOut.flagshipSamples || []).map(p => p.id);
          return makeMockToolCallResponse([{ id: 'beer_ph', name: 'attach_product_photos', args: { productIds: flagIds, grouped: true } }]);
        },
        () => {
          llmCalls++;
          const brandLine = Object.entries(ovOut.brandCounts || {}).map(([b, c]) => `${b} (${c})`).join(', ');
          const fmtLine = (ovOut.formatBuckets || []).map(f => f.label).join(', ');
          const sampleLines = (ovOut.flagshipSamples || []).map(p => `• *${p.name}* — R$ ${p.price}`).join('\n');
          return makeMockGroqResponse(`Temos *${ovOut.totalActiveInCategory} opções de Cerveja* (${ovOut.brandCount} marcas).\nFormatos: ${fmtLine}.\nMarcas: ${brandLine}.\nDestaques:\n${sampleLines}`);
        }
      ]).fn;
      const res = await ai.generateAssistantReply({
        workspace,
        customerName: 'Cliente',
        customerPhone: '5511999990001',
        incomingText: 'cervejas',
        history: []
      });
      assert.ok(llmCalls >= 2, `Expected LLM-first tool call for "cervejas", got ${llmCalls}`);
      assert.notStrictEqual(res.model, 'fallback', 'Must not fall back into catch during cervejas overview');
      assert.strictEqual(ovOut?.totalActiveInCategory, 61, `Expected 61 beers, got ${ovOut?.totalActiveInCategory}`);
      assert.strictEqual(ovOut?.brandCount, 7, `Expected 7 brands, got ${ovOut?.brandCount}`);
      assert.strictEqual(res.isGroupedList, true, 'Expected isGroupedList: true');
      assert.strictEqual(res.maxMediaCount, 10, 'Expected maxMediaCount: 10');
      assert.ok(!hasEmoji(res.reply), `Emoji leaked:\n${res.reply}`);
      for (const expected of [
        '61 opções de Cerveja', '7 marcas',
        'Amstel (7)', 'Antarctica (7)', 'Brahma (13)', 'Ecobier (1)',
        'Heineken (11)', 'Kaiser (4)', 'Skol (18)'
      ]) {
        assert.ok(res.reply.includes(expected), `Missing "${expected}" in:\n${res.reply}`);
      }
      assert.strictEqual((res.matchedProducts || []).length, 7, `Expected 7 flagship cards, got ${(res.matchedProducts || []).length}`);
      assert.ok(!(res.matchedProducts || []).some(p => /CERVAJA|ROMARINHO|250\s*ML|269\s*ML/i.test(p.name)),
        `Flagship picker chose non-flagship/typo SKU: ${(res.matchedProducts || []).map(p => p.name).join(' | ')}`);
      const textOrder = checkReplyOrderMatchesProducts(res.reply, res.matchedProducts);
      assert.ok(textOrder.ok, `Card order mismatch: ${textOrder.reason}`);
    });

    // Smart category map: refrigerantes (55 SKUs) & aguas (81 SKUs)
    await record('regression_beer_map', '"refrigerantes" & "aguas" show full catalog format+brand counts and flagship cards', () => {
      const refriR = cs.retrieveCatalogForQuery(products, { incomingText: 'refrigerantes' });
      const refriD = cs.buildDeterministicCatalogReply({ products, retrieval: refriR, business: workspace.business, incomingText: 'refrigerantes', noEmoji: true });
      assert.ok(refriD.reply.includes('55 opções de Refrigerante'), refriD.reply);
      assert.ok(refriD.reply.includes('Retornáveis:') && refriD.reply.includes('Zero / sem açúcar:'), refriD.reply);
      assert.strictEqual(refriD.matchedProducts.length, 9);
      assert.strictEqual(refriD.isGroupedList, true);
      assert.ok(!hasEmoji(refriD.reply));

      const aguaR = cs.retrieveCatalogForQuery(products, { incomingText: 'aguas' });
      const aguaD = cs.buildDeterministicCatalogReply({ products, retrieval: aguaR, business: workspace.business, incomingText: 'aguas', noEmoji: true });
      assert.ok(aguaD.reply.includes('81 opções de Água') && aguaD.reply.includes('26 marcas'), aguaD.reply);
      assert.ok(aguaD.reply.includes('Com gás:') && aguaD.reply.includes('Sem gás:'), aguaD.reply);
      assert.ok(aguaD.reply.includes('e mais 18 marcas'), aguaD.reply);
      assert.strictEqual(aguaD.matchedProducts.length, 10);
      assert.strictEqual(aguaD.isGroupedList, true);
      assert.ok(!hasEmoji(aguaD.reply));
    });

    // Pack filter ("cervejas pack" & "pack de brahma")
    await record('regression_beer_map', '"cervejas pack" returns 3/3 packs and "pack de brahma" returns 1/1 pack', () => {
      const rAll = cs.retrieveCatalogForQuery(products, { incomingText: 'cervejas pack' });
      const dAll = cs.buildDeterministicCatalogReply({ products, retrieval: rAll, business: workspace.business, incomingText: 'cervejas pack', noEmoji: true });
      assert.strictEqual(dAll.matchedProducts.length, 3, `Expected 3 packs, got ${dAll.matchedProducts.map(p => p.name).join(' | ')}`);
      assert.ok(dAll.matchedProducts.every(p => /pack|18\s+latas/i.test(p.name)));
      assert.ok(!hasEmoji(dAll.reply));

      const rBr = cs.retrieveCatalogForQuery(products, { incomingText: 'pack de brahma' });
      const dBr = cs.buildDeterministicCatalogReply({ products, retrieval: rBr, business: workspace.business, incomingText: 'pack de brahma', noEmoji: true });
      assert.strictEqual(dBr.matchedProducts.length, 1);
      assert.ok(/BRAHMA.*PACK/i.test(dBr.matchedProducts[0].name), dBr.matchedProducts[0].name);
    });

    // Verb "sao" never triggers bogus stock_check
    await record('regression_beer_map', '"essas sao todas as marcas q vc tem" never triggers stock_check for *Sao*', () => {
      const history = [
        { sender: 'customer', text: 'oi, me envie 1 agua 20l' },
        { sender: 'assistant', text: 'Aquátuba 20L, Vanágua 20L, Ibirá 20L, Aquavita 20L, Levity 20L' }
      ];
      for (const q of ['essas sao todas as marcas q vc tem', 'so tem essas?', 'tem mais marcas?']) {
        const r = cs.retrieveCatalogForQuery(products, { incomingText: q, history });
        assert.strictEqual(r.isOutOfMenu, false, `False out-of-menu on "${q}": ${r.formattedSummaryText}`);
        assert.notStrictEqual(r.classification.intent, 'stock_check_candidate', `False stock_check_candidate on "${q}"`);
      }
      assert.strictEqual(cs.isSuspiciousStockItemLabel('Sao'), true);
      assert.strictEqual(cs.isSuspiciousStockItemLabel('são'), true);
    });

    // Internal product ID leak sanitizer (plain-text Option B reply)
    await record('regression_beer_map', 'stripInternalProductIds removes (ID: prod_...), [ID: prod_...], and inline ID leaks from LLM replies', async () => {
      const dirty = '• *Aquátuba 20L* — R$ 13,00 (ID: prod_1797968235212_ouln)\n• *Água Vanágua 20L* — R$ 9,00 [ID: prod_erp_leo_3]\n• *Levity 20L* — R$ 18,00 - ID: prod_1797968235212_9iw4';
      const cleaned = ai.stripInternalProductIds(dirty);
      assert.ok(!/prod_|ID:/i.test(cleaned), `ID leaked after strip:\n${cleaned}`);
      assert.ok(cleaned.includes('R$ 13,00') && cleaned.includes('R$ 9,00') && cleaned.includes('R$ 18,00'), cleaned);

      global.fetch = makeToolSequenceMock([
        { toolCalls: [{ id: 'id_leak_p', name: 'attach_product_photos', args: { productIds: ['prod_1797968235212_ouln'] } }] },
        '*Água 20L*:\n• *Aquátuba 20L* — R$ 13,00 (ID: prod_1797968235212_ouln)\nQual prefere?'
      ]).fn;
      const res = await ai.generateAssistantReply({
        workspace,
        customerName: 'Cliente',
        customerPhone: '5511999990001',
        incomingText: 'oi, me envie 1 agua 20l',
        history: []
      });
      assert.ok(!/prod_1797968235212_ouln|\(ID:/i.test(res.reply), `ID leaked in generateAssistantReply:\n${res.reply}`);
      assert.ok(res.matchedProducts.some(p => p.id === 'prod_1797968235212_ouln'));
    });

    // Option B tool-calling variant browses ("cervejas pack"=3, "cervejas long neck"=9 real SKUs, "agua 20l"=5)
    await record('regression_beer_map', '"cervejas pack"/"cervejas long neck" return exact 3/9 via search_catalog and "agua 20l" returns 5', async () => {
      let pkSearch = null;
      global.fetch = makeToolSequenceMock([
        { toolCalls: [{ id: 'pk_s', name: 'search_catalog', args: { category: 'Cerveja', flags: ['pack'], limit: 20 } }] },
        (body) => {
          const msg = body.messages.find(m => m.role === 'tool' && m.tool_call_id === 'pk_s');
          pkSearch = msg ? JSON.parse(msg.content) : null;
          return makeMockToolCallResponse([{ id: 'pk_p', name: 'attach_product_photos', args: { productIds: pkSearch.results.map(r => r.id) } }]);
        },
        () => makeMockGroqResponse(pkSearch.results.map(r => `• *${r.name}* — R$ ${r.price}`).join('\n'))
      ]).fn;
      const pk = await ai.generateAssistantReply({ workspace, customerName: 'Cliente', customerPhone: '5511999990001', incomingText: 'cervejas pack', history: [] });
      assert.strictEqual(pkSearch?.results?.length, 3, `Expected 3 packs from search_catalog, got ${pkSearch?.results?.length}`);
      assert.strictEqual(pk.matchedProducts.length, 3);

      let lnSearch = null;
      global.fetch = makeToolSequenceMock([
        { toolCalls: [{ id: 'ln_s', name: 'search_catalog', args: { category: 'Cerveja', flags: ['long_neck'], limit: 20 } }] },
        (body) => {
          const msg = body.messages.find(m => m.role === 'tool' && m.tool_call_id === 'ln_s');
          lnSearch = msg ? JSON.parse(msg.content) : null;
          return makeMockToolCallResponse([{ id: 'ln_p', name: 'attach_product_photos', args: { productIds: lnSearch.results.map(r => r.id), grouped: true } }]);
        },
        () => makeMockGroqResponse(lnSearch.results.map(r => `• *${r.name}* — R$ ${r.price}`).join('\n'))
      ]).fn;
      const ln = await ai.generateAssistantReply({ workspace, customerName: 'Cliente', customerPhone: '5511999990001', incomingText: 'cervejas long neck', history: [] });
      assert.strictEqual(lnSearch?.results?.length, 9, `Expected 9 long necks (incl. Beats/Zero) from search_catalog, got ${lnSearch?.results?.length}`);
      assert.ok(lnSearch.results.every(r => /\blong\b/i.test(r.name) && !/litr[aã]o|600\s*ml/i.test(r.name)));
      assert.strictEqual(ln.matchedProducts.length, 9);
      assert.strictEqual(ln.isGroupedList, true);
      assert.strictEqual(ln.maxMediaCount, 10);
      assert.ok(!/litr[aã]o/i.test(ln.reply));

      global.fetch = makeToolSequenceMock([
        { toolCalls: [{ id: 'w20_p_all', name: 'attach_product_photos', args: { productIds: water20AscIds, grouped: true } }] },
        'Temos as 5 opções de água 20L:\n• *AGUA VANAGUA 20 L* — R$ 9,00\n• *AGUA IBIRA 20 L* — R$ 11,50\n• *Aquátuba 20 litros* — R$ 13,00\n• *Aquavita 20 litros* — R$ 15,00\n• *Levity 20lt* — R$ 18,00\nQual marca prefere?'
      ]).fn;
      const w20 = await ai.generateAssistantReply({ workspace, customerName: 'Cliente', customerPhone: '5511999990001', incomingText: 'oi, me envie 1 agua 20l', history: [] });
      const check5 = checkTextWater20LBrands(w20.reply);
      assert.ok(check5.ok, `Partial priced agua 20l missed [${check5.missing.join(',')}]:\n${w20.reply}`);
      assert.strictEqual(w20.matchedProducts.length, 5);
      assert.ok(!hasEmoji(w20.reply));
    });

    // Sequential beer chain via Option B tools: 600ml -> long neck -> zero MUST NOT inherit stale 600ml size; "essas sao todas" keeps Levity 20lt
    await record('regression_beer_map', 'sequential "cervejas 600ml" -> "cervejas long neck" -> "cervejas zero" does not inherit 600ml, and T7 keeps all 5 20L waters', async () => {
      const hist = [];
      for (const [q, toolName, toolArgs, expectCount, forbidReplyRe, forbidCardRe] of [
        ['cervejas', 'get_category_overview', { category: 'Cerveja' }, 7, /CERVAJA/i, /CERVAJA|ROMARINHO|250\s*ML|269\s*ML/i],
        ['cervejas pack', 'search_catalog', { category: 'Cerveja', flags: ['pack'], limit: 20 }, 3, /600\s*ml/i, /600\s*ml/i],
        ['cervejas 600ml', 'search_catalog', { category: 'Cerveja', size: '600ml', limit: 20 }, 7, /long\s+neck/i, /long\s+neck/i],
        ['cervejas long neck', 'search_catalog', { category: 'Cerveja', flags: ['long_neck'], limit: 20 }, 9, /600\s*ml|litr[aã]o/i, /600\s*ml|litr[aã]o/i],
        ['cervejas zero', 'search_catalog', { category: 'Cerveja', flags: ['zero'], limit: 20 }, 8, /600\s*ml/i, /600\s*ml/i]
      ]) {
        let items = [];
        global.fetch = makeToolSequenceMock([
          { toolCalls: [{ id: `seq_${expectCount}`, name: toolName, args: toolArgs }] },
          (body) => {
            const msg = body.messages.find(m => m.role === 'tool');
            const parsed = msg ? JSON.parse(msg.content) : {};
            items = toolName === 'get_category_overview' ? (parsed.flagshipSamples || []) : (parsed.results || []);
            return makeMockToolCallResponse([{ id: `seq_p_${expectCount}`, name: 'attach_product_photos', args: { productIds: items.map(i => i.id), grouped: true } }]);
          },
          () => makeMockGroqResponse(items.map(i => `• *${i.name}* — R$ ${i.price}`).join('\n'))
        ]).fn;
        const res = await ai.generateAssistantReply({
          workspace,
          customerName: 'Cliente',
          customerPhone: '5511999990001',
          incomingText: q,
          history: hist
        });
        assert.strictEqual(items.length, expectCount, `"${q}" tool returned ${items.length}, expected ${expectCount}`);
        assert.strictEqual(res.matchedProducts.length, expectCount, `"${q}" expected ${expectCount} cards, got ${res.matchedProducts.length}:\n${res.reply}`);
        assert.ok(!forbidReplyRe.test(res.reply), `"${q}" leaked forbidden reply text (${forbidReplyRe}):\n${res.reply}`);
        assert.ok(!res.matchedProducts.some(p => forbidCardRe.test(p.name)), `"${q}" leaked forbidden card (${forbidCardRe}): ${res.matchedProducts.map(p => p.name).join(' | ')}`);
        assert.ok(!hasEmoji(res.reply), `"${q}" leaked emoji`);
        hist.push({ sender: 'customer', text: q, timestamp: new Date().toISOString() });
        hist.push({ sender: 'assistant', text: res.reply, productCards: res.matchedProducts, timestamp: new Date().toISOString() });
      }

      const rAll = cs.retrieveCatalogForQuery(products, {
        incomingText: 'essas sao todas as marcas q vc tem',
        history: [
          { sender: 'customer', text: 'oi, me envie 1 agua 20l' },
          { sender: 'assistant', text: 'Temos: Aquátuba 20 litros, AGUA VANAGUA 20 L, AGUA IBIRA 20 L, Aquavita 20 litros, Levity 20 litros' }
        ]
      });
      assert.strictEqual(rAll.isOutOfMenu, false);
      assert.strictEqual(rAll.candidates.length, 5, `Expected all 5 20L waters incl. Levity, got ${rAll.candidates.map(p => p.name).join(' | ')}`);
      assert.ok(rAll.candidates.some(p => /levity/i.test(p.name)), 'Missing Levity 20lt in T7 candidates');
    });
  } finally {
    global.fetch = origFetch;
    if (origGroqKey === undefined) delete process.env.GROQ_API_KEY;
    else process.env.GROQ_API_KEY = origGroqKey;
    env.restore();
    restoreModuleLoad();
  }

  // -------------------------------------------------------------------------
  // SUMMARY REPORT
  // -------------------------------------------------------------------------
  console.log('\n--- SKU Sweep Breakdown ---');
  for (const [grp, s] of Object.entries(skuStats)) {
    console.log(`  ${grp.padEnd(22)} ${s.pass}/${s.pass + s.fail} PASS (${s.fail} FAIL)`);
  }

  if (failuresByGroup.size > 0) {
    console.log('\n--- Grouped Failures ---');
    for (const [grp, list] of failuresByGroup.entries()) {
      console.log(`\n[${grp}] ${list.length} failure(s):`);
      const showLimit = 25;
      for (const f of list.slice(0, showLimit)) {
        console.log(`  FAIL: ${f.name}\n        -> ${f.error}`);
      }
      if (list.length > showLimit) {
        console.log(`  ... and ${list.length - showLimit} more in [${grp}]`);
      }
    }
  }

  console.log(`\n=== SUMMARY: ${stats.pass}/${stats.total} PASS, ${stats.fail} FAIL ===\n`);
  process.exit(stats.fail > 0 ? 1 : 0);
}

runSweep().catch(err => {
  console.error('[FATAL]', err);
  process.exit(1);
});
