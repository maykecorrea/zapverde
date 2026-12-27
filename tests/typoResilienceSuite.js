'use strict';

/**
 * Permanent Offline Typo-Resilience Regression Suite for ZapVerde
 *
 * Usage:
 *   node tests/typoResilienceSuite.js
 *
 * Product source priority:
 *   1. Read-only scratch snapshot (outside git repo)
 *   2. VPS /var/www/zapverde/data/db.json (non-secret Top Beer product fields only)
 *   3. Built-in realistic Top Beer fallback fixture (CI / clean checkout)
 *
 * Guarantees:
 *   - Zero live network / Groq calls (global.fetch mocked on every AI / Clara test).
 *   - Zero mutations to real DB files (isolated temp DATA_DIR + in-memory DB mock).
 *   - Exits code 1 if any threshold, invariant, or regression test fails.
 */

const assert = require('assert');
const fs = require('fs');
const Module = require('module');
const os = require('os');
const path = require('path');
const vm = require('vm');

const ROOT_DIR = path.resolve(__dirname, '..');
const SERVICES_DIR = path.join(ROOT_DIR, 'services');
const DB_MODULE_PATH = require.resolve(path.join(SERVICES_DIR, 'db.js'));
const TM_MODULE_PATH = require.resolve(path.join(SERVICES_DIR, 'textMatcher.js'));
const CATALOG_MODULE_PATH = require.resolve(path.join(SERVICES_DIR, 'catalogSearch.js'));
const AI_MODULE_PATH = require.resolve(path.join(SERVICES_DIR, 'aiEngine.js'));
const CONV_MODULE_PATH = require.resolve(path.join(SERVICES_DIR, 'convenioHelper.js'));
const WA_MODULE_PATH = require.resolve(path.join(SERVICES_DIR, 'whatsappManager.js'));
const CLARA_MODULE_PATH = require.resolve(path.join(SERVICES_DIR, 'claraAgent.js'));
const APP_JS_PATH = path.join(ROOT_DIR, 'public', 'js', 'app.js');

const SCRATCH_SNAPSHOT_PATH = '/home/antigravity/.gemini/jetski/brain/v1/default/jetski_remote_agents_3p_devbox/11de5e4b-e3c0-44f4-94d8-0d230b087571/scratch/topbeer_products.json';
const VPS_DB_PATH = '/var/www/zapverde/data/db.json';
const ALLOWED_PRODUCT_FIELDS = [
  'id', 'name', 'category', 'price', 'pixPrice',
  'availability', 'description', 'checkoutUrl', 'imageUrl', 'active'
];

const QWERTY_NEIGHBORS = {
  q: 'wa', w: 'qesad', e: 'wrsdf', r: 'etdfg', t: 'ryfgh', y: 'tughj', u: 'yihjk', i: 'uojkl', o: 'ipkl', p: 'ol',
  a: 'qwsz', s: 'wedxza', d: 'erfcxs', f: 'rtgvcd', g: 'tyhbvf', h: 'yujnbg', j: 'uikmnh', k: 'iolmj', l: 'opk',
  z: 'asx', x: 'zsdc', c: 'xdfv', v: 'cfgb', b: 'vghn', n: 'bhjm', m: 'njk'
};

function clone(v) {
  return JSON.parse(JSON.stringify(v));
}

function stripAccents(s = '') {
  return String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '');
}

function basicNorm(s = '') {
  return stripAccents(String(s || '').toLowerCase()).replace(/\s+/g, ' ').trim();
}

function estimateTokens(str = '') {
  return Math.ceil(String(str || '').length / 3.8);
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
    id, name, category, price, pixPrice: '', availability: 'disponivel',
    description: '', checkoutUrl: '', imageUrl: '', active: true, ...extra
  });
  return [
    mk('fb_levity_20', 'Levity 20lt', 'Água & Galão', '18,00', { description: 'Água mineral Levity 20 litros (Galão Rosa). Cód: 1800' }),
    mk('fb_aquatuba_10', 'Aquátuba 10 litros', 'Água & Galão', '10,00'),
    mk('fb_aquatuba_20', 'Aquátuba 20 litros', 'Água & Galão', '13,00'),
    mk('fb_aquavita_20', 'Aquavita 20 litros', 'Água & Galão', '15,00'),
    mk('fb_aquavita_10', 'Aquavita 10 litros', 'Água & Galão', '10,00'),
    mk('fb_vanagua_20', 'AGUA VANAGUA 20 L', 'Água & Galão', '9,00'),
    mk('fb_vanagua_10', 'AGUA VANAGUA 10 L', 'Água & Galão', '9,00'),
    mk('fb_vanagua_510', 'AGUA VANAGUA 510 ML S/ GÁS', 'Água & Galão', '1,50'),
    mk('fb_vanagua_15c', 'AGUA VANAGUA 1,5 L C/ GÁS', 'Água & Galão', '3,00'),
    mk('fb_levity_5', 'AGUA MINERAL LEVITY 5L', 'Água & Galão', '12,00'),
    mk('fb_saboraki_2', 'AGUA SABORAKI 2L', 'Água & Galão', '3,50'),
    mk('fb_schin_15s', 'ÁGUA MINERAL NATURAL SEM GÁS SCHIN 1,5 L', 'Água & Galão', '2,50'),
    mk('fb_petra_510s', 'AGUA PETRA S GAS 510ML', 'Água & Galão', '2,00'),
    mk('fb_acquissima_510', 'ACQUISSIMA 510ML C/ GAS', 'Água & Galão', '3,00'),
    mk('fb_levissima_510', 'LEVISSIMA 510ML S/ GAS', 'Água & Galão', '2,50'),
    mk('fb_minalba_510', 'MINALBA 510ML S/ GAS', 'Água & Galão', '2,50'),
    mk('fb_crystal_500', 'CRYSTAL 500ML S/ GAS', 'Água & Galão', '2,00'),
    mk('fb_santa_ines_500', 'AGUA SANTA INES 500ML', 'Água & Galão', '2,00'),
    mk('fb_acqua_nova_20', 'ACQUA NOVA 20L', 'Água & Galão', '14,00'),
    mk('fb_agua_limao', 'AGUA LIMAO 500ML', 'Água & Galão', '3,00'),
    mk('fb_agua_melancia', 'AGUA MELANCIA 500ML', 'Água & Galão', '3,00'),
    mk('fb_agua_abacaxi', 'AGUA ABACAXI HOERTELÃ 500ML', 'Água & Galão', '3,00'),
    mk('fb_agua_frutas_v', 'AGUA FRUTAS VERMELHAS 500ML', 'Água & Galão', '3,00'),
    mk('fb_agua_pompeia', 'AGUA MIN PET POMPEIA 500ML', 'Água & Galão', '2,00'),
    mk('fb_hnk_350', 'HEINEKEN LATA 350ML', 'Cerveja', '6,25'),
    mk('fb_hnk_00_350', 'HEINEKEN 00 350ML LATA', 'Cerveja', '6,25'),
    mk('fb_hnk_ln_330', 'HEINEKEN LONG NECK 330ML', 'Cerveja', '7,50'),
    mk('fb_hnk_600', 'HEINEKEN 600ML', 'Cerveja', '11,00'),
    mk('fb_hnk_barril', 'HEINEKEN BARRIL 5L', 'Cerveja', '95,00'),
    mk('fb_brahma_600', 'BRAHMA 600ML', 'Cerveja', '9,00'),
    mk('fb_brahma_dm_350', 'BRAHMA DUPLO MALTE 350ML', 'Cerveja', '4,50'),
    mk('fb_brahma_litrao', 'BRAHMA LITRÃO 1L', 'Cerveja', '11,00'),
    mk('fb_skol_350', 'SKOL LATA 350ML', 'Cerveja', '3,75'),
    mk('fb_skol_473', 'SKOL LATÃO 473ML', 'Cerveja', '5,00'),
    mk('fb_skol_pm_350', 'SKOL PURO MALTE SLEEK 350ML', 'Cerveja', '4,00'),
    mk('fb_skol_pack', 'SKOL PACK C/ 12', 'Cerveja', '42,00'),
    mk('fb_skol_beats_senses', 'SKOL BEATS SENSES LONG NECK 269', 'Cerveja', '8,50'),
    mk('fb_skol_caipi', 'SKOL CAIPI BEATS 269ML', 'Cerveja', '7,50'),
    mk('fb_skol_green', 'SKOL BEATS GREEN MIX (FRUTAS VERDES) 269ML', 'Cerveja', '8,00'),
    mk('fb_amstel_350', 'AMSTEL LATA 350ML', 'Cerveja', '4,00'),
    mk('fb_amstel_600', 'AMSTEL GARRAFA 600ML', 'Cerveja', '9,50'),
    mk('fb_ant_subzero', 'ANTARCTICA LATA SUBZERO 350ML', 'Cerveja', '3,75'),
    mk('fb_kaiser_350', 'KAISER PILSEN 350ML', 'Cerveja', '3,25'),
    mk('fb_ecobier_473', 'ECOBIER CHOPP 473 ML', 'Cerveja', '4,00'),
    mk('fb_coca_2l', 'COCA COLA 2L', 'Refrigerante', '12,00'),
    mk('fb_coca_2l_ret', 'COCA COLA 2L RETORNAVEL', 'Refrigerante', '9,00'),
    mk('fb_coca_zero_2l', 'COCA COLA ZERO 2L', 'Refrigerante', '12,00'),
    mk('fb_coca_pet_25', 'COCA COLA PET 2,5 L', 'Refrigerante', '13,50'),
    mk('fb_coca_350', 'COCA COLA LATA 350ML', 'Refrigerante', '4,50'),
    mk('fb_coca_600', 'COCA COLA 600ML', 'Refrigerante', '6,50'),
    mk('fb_coca_1l', 'COCA COLA 1L', 'Refrigerante', '8,00'),
    mk('fb_guarana_2l', 'GUARANÁ ANTARCTICA 2L', 'Refrigerante', '9,00'),
    mk('fb_guarana_350', 'GUARANÁ ANTARCTICA 350ML', 'Refrigerante', '4,00'),
    mk('fb_fanta_laranja_2l', 'FANTA LARANJA 2L', 'Refrigerante', '9,00'),
    mk('fb_fanta_maracuja_2l', 'FANTA MARACUJÁ 2L', 'Refrigerante', '9,00'),
    mk('fb_gas_azul', 'Gás azul', 'Gás', '120,00'),
    mk('fb_gas_prata', 'Gás prata Liquigás', 'Gás', '115,00'),
    mk('fb_gas_ultragaz', 'GÁS ULTRAGAZ 13KG', 'Gás', '118,00'),
    mk('fb_gas_copagas', 'GÁS COPAGAS 13KG', 'Gás', '60,00'),
    mk('fb_gas_consigaz', 'CONSIGAZ GAZ', 'Gás', '115,00'),
    mk('fb_gas_p45', 'GÁS P45', 'Gás', '380,00'),
  ];
}

function loadProducts() {
  if (fs.existsSync(SCRATCH_SNAPSHOT_PATH)) {
    const raw = JSON.parse(fs.readFileSync(SCRATCH_SNAPSHOT_PATH, 'utf8'));
    if (Array.isArray(raw) && raw.length > 0) {
      return {
        source: 'scratch_snapshot',
        products: raw.map(sanitizeProduct).filter(p => p.active !== false)
      };
    }
  }
  if (fs.existsSync(VPS_DB_PATH)) {
    const db = JSON.parse(fs.readFileSync(VPS_DB_PATH, 'utf8'));
    const wsList = Array.isArray(db.workspaces) ? db.workspaces : Object.values(db.workspaces || {});
    const ws = wsList.find(w => w && (w.id === 'ws_usr_1797964038267_tclw' || basicNorm(w.name || w.business?.name) === 'top beer'))
      || wsList.slice().sort((a, b) => (b?.products?.length || 0) - (a?.products?.length || 0))[0];
    if (ws && Array.isArray(ws.products) && ws.products.length > 0) {
      return {
        source: 'vps_db',
        products: ws.products.map(sanitizeProduct).filter(p => p.active !== false)
      };
    }
  }
  return {
    source: 'fallback_fixture',
    products: buildFallbackCatalog()
  };
}

function installOptionalOfflineStubs() {
  const origLoad = Module._load;
  Module._load = function patchedLoad(request, parent, isMain) {
    if (['qrcode', 'pino', 'stripe', '@supabase/supabase-js'].includes(request)) {
      try {
        return origLoad.call(this, request, parent, isMain);
      } catch (err) {
        if (err && err.code === 'MODULE_NOT_FOUND') {
          if (request === 'qrcode') return { toDataURL: async () => 'data:image/png;base64,' };
          if (request === 'pino') {
            const noop = () => {};
            return () => ({
              info: noop, warn: noop, error: noop, debug: noop, trace: noop, fatal: noop,
              child: () => ({ info: noop, warn: noop, error: noop, debug: noop })
            });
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

function installIsolatedDbEnv() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zapverde_typo_suite_'));
  let memDb = { users: [], workspaces: {}, subscriptions: {} };
  const origCache = {
    db: require.cache[DB_MODULE_PATH],
    tm: require.cache[TM_MODULE_PATH],
    cs: require.cache[CATALOG_MODULE_PATH],
    ai: require.cache[AI_MODULE_PATH],
    conv: require.cache[CONV_MODULE_PATH],
    wa: require.cache[WA_MODULE_PATH],
    clara: require.cache[CLARA_MODULE_PATH],
  };

  const mockDbExports = {
    DATA_DIR: tmpDir,
    MAX_ACTIVE_CONV_MESSAGES: 120,
    MAX_LEARNED_FAQ: 80,
    pruneEphemeralData: () => {},
    loadDB: () => clone(memDb),
    saveDB: (nextDb) => { memDb = clone(nextDb); },
    addActivityLog: (ws, icon, title, subtitle) => {
      if (!ws.activity) ws.activity = [];
      ws.activity.unshift({ icon, title, subtitle, timestamp: new Date().toISOString() });
    },
    getWorkspace: (userId) => memDb.workspaces[userId] || null,
  };

  require.cache[DB_MODULE_PATH] = {
    id: DB_MODULE_PATH,
    filename: DB_MODULE_PATH,
    loaded: true,
    exports: mockDbExports
  };
  for (const p of [TM_MODULE_PATH, CATALOG_MODULE_PATH, AI_MODULE_PATH, CONV_MODULE_PATH, WA_MODULE_PATH, CLARA_MODULE_PATH]) {
    delete require.cache[p];
  }

  return {
    tmpDir,
    getDb: () => memDb,
    setWorkspace: (uid, ws) => { memDb.workspaces[uid] = clone(ws); },
    restore: () => {
      for (const [k, p] of [
        ['db', DB_MODULE_PATH],
        ['tm', TM_MODULE_PATH],
        ['cs', CATALOG_MODULE_PATH],
        ['ai', AI_MODULE_PATH],
        ['conv', CONV_MODULE_PATH],
        ['wa', WA_MODULE_PATH],
        ['clara', CLARA_MODULE_PATH],
      ]) {
        if (origCache[k]) require.cache[p] = origCache[k];
        else delete require.cache[p];
      }
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
    }
  };
}

function makeMockGroqResponse(jsonObj) {
  return {
    ok: true,
    status: 200,
    json: async () => ({
      choices: [{ message: { content: typeof jsonObj === 'string' ? jsonObj : JSON.stringify(jsonObj) } }]
    }),
    text: async () => JSON.stringify({
      choices: [{ message: { content: typeof jsonObj === 'string' ? jsonObj : JSON.stringify(jsonObj) } }]
    })
  };
}

function makeMockToolCallResponse(toolCalls, model = 'openai/gpt-oss-120b', content = null) {
  const normalized = toolCalls.map((tc, idx) => ({
    id: tc.id || `call_typo_${idx + 1}`,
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
    json: async () => payload,
    text: async () => JSON.stringify(payload)
  };
}

function randomNonNeighborChar(ch, seed) {
  const letters = 'bcdfghjklmnpqrstvwxz';
  const avoid = new Set([ch, ...(QWERTY_NEIGHBORS[ch] || '')]);
  const pool = [...letters].filter(c => !avoid.has(c));
  return pool[seed % pool.length] || 'x';
}

function qwertyNeighborChar(ch) {
  const n = QWERTY_NEIGHBORS[ch];
  return n ? n[0] : (ch === 'x' ? 'z' : 'x');
}

function pickDistinctiveToken(product) {
  const base = stripAccents(String(product.name || '').toLowerCase());
  const words = base.match(/[a-z]{3,}/g) || [];
  const skip = new Set([
    'agua', 'mineral', 'natural', 'galao', 'litro', 'litros', 'cerveja', 'refrigerante',
    'lata', 'latao', 'litrao', 'long', 'neck', 'garrafa', 'vidro', 'pet', 'pack', 'com',
    'sem', 'gas', 'gaz', 'zero', 'acucar', 'acucares', 'alcool', 'alcol', 'descartavel',
    'retornavel', 'desc', 'latas', 'economico', 'puro', 'duplo', 'malte',
    'lager', 'pilsen', 'chopp', 'barril', 'sleek', 'slek', 'palito', 'romarinho', 'latinha',
    'de', 'casco', 'botijao', 'p', 'c'
  ]);
  const brandFirst = words.filter(w => !skip.has(w) && w.length >= 3);
  if (brandFirst.length > 0) return brandFirst[0];
  return words.sort((a, b) => b.length - a.length)[0] || '';
}

function replaceFirstWord(base, target, mutated) {
  return base.replace(new RegExp(`\\b${target}\\b`), mutated);
}

function extractAppSearchHelpers() {
  const src = fs.readFileSync(APP_JS_PATH, 'utf8');
  const startIdx = src.indexOf('function normalizeSearch(');
  const endIdx = src.indexOf('\nfunction formatWaBubbleText(', startIdx);
  assert.ok(startIdx >= 0 && endIdx > startIdx, 'Could not locate normalizeSearch / matchesSearchTokens in public/js/app.js');
  const snippet = src.slice(startIdx, endIdx);
  const ctx = {};
  vm.createContext(ctx);
  vm.runInContext(`${snippet}\nthis.normalizeSearch = normalizeSearch; this.matchesSearchTokens = matchesSearchTokens;`, ctx);
  return { normalizeSearch: ctx.normalizeSearch, matchesSearchTokens: ctx.matchesSearchTokens };
}

function extractClaraAffirmativeHelper() {
  const src = fs.readFileSync(path.join(SERVICES_DIR, 'claraAgent.js'), 'utf8');
  const match = src.match(/const CLARA_NEGATION_RE = [^\n]+\n\nfunction isAffirmativeConfirmation\([\s\S]*?\n\}/);
  assert.ok(match, 'Could not locate CLARA_NEGATION_RE / isAffirmativeConfirmation in services/claraAgent.js');
  const tm = require(TM_MODULE_PATH);
  const ctx = { normalizeSearchText: tm.normalizeSearchText };
  vm.createContext(ctx);
  vm.runInContext(`${match[0]}\nthis.isAffirmativeConfirmation = isAffirmativeConfirmation;`, ctx);
  return ctx.isAffirmativeConfirmation;
}

function runSevenClassBenchmark(cs, products) {
  const norm = (s) => cs.normalizeSearchText(s);
  const isEquivalentSku = (a, b) => {
    if (!a || !b) return false;
    if (a.id && b.id && a.id === b.id) return true;
    return cs.deduplicateIdenticalSkus([a, b]).length === 1;
  };
  const skuHit = (expectedSku, result) =>
    Boolean(result && !result.isOutOfMenu && (result.candidates || []).some(c => isEquivalentSku(expectedSku, c)));
  const top3Names = (result) => (result?.candidates || []).slice(0, 3).map(c => c.name).join(' | ') || '(empty)';

  const classStats = {};
  const allResults = [];

  function initClass(cls) {
    if (!classStats[cls]) classStats[cls] = { total: 0, pass: 0, fail: 0, falseOom: 0, sub: {} };
  }

  function recordBench(cls, sub, name, input, pass, detail, isFalseOom = false) {
    initClass(cls);
    classStats[cls].total++;
    if (pass) classStats[cls].pass++;
    else classStats[cls].fail++;
    if (isFalseOom) classStats[cls].falseOom++;
    if (!classStats[cls].sub[sub]) classStats[cls].sub[sub] = { total: 0, pass: 0, fail: 0, falseOom: 0 };
    classStats[cls].sub[sub].total++;
    if (pass) classStats[cls].sub[sub].pass++;
    else classStats[cls].sub[sub].fail++;
    if (isFalseOom) classStats[cls].sub[sub].falseOom++;
    allResults.push({ cls, sub, name, input, pass, detail, isFalseOom });
  }

  function checkBrandOrCatRetrieval(cls, sub, input, expect) {
    const r = cs.retrieveCatalogForQuery(products, { incomingText: input, maxCount: 35 });
    const c = r.classification;
    let ok = !r.isOutOfMenu && r.candidates.length > 0;
    const reasons = [];
    if (r.isOutOfMenu) reasons.push(`isOutOfMenu=true (extracted="${c.extractedItemName}", hint="${c.unknownBrandHint}")`);
    if (expect.intent && expect.strictIntent && c.intent !== expect.intent) {
      ok = false;
      reasons.push(`intent=${c.intent} (want ${expect.intent})`);
    }
    if (expect.brand && c.matchedBrand !== expect.brand) {
      ok = false;
      reasons.push(`brand=${c.matchedBrand || 'null'} (want ${expect.brand})`);
    }
    if (expect.category && c.matchedCategory !== expect.category) {
      ok = false;
      reasons.push(`cat=${c.matchedCategory || 'null'} (want ${expect.category})`);
    }
    if (expect.size && !(c.attributes?.sizes || []).includes(expect.size)) {
      ok = false;
      reasons.push(`sizes=[${(c.attributes?.sizes || []).join(',')}] (want ${expect.size})`);
    }
    if (expect.attr && !c.attributes?.[expect.attr]) {
      ok = false;
      reasons.push(`attr.${expect.attr}=${c.attributes?.[expect.attr]} (want true)`);
    }
    if (expect.skuCheck && !expect.skuCheck(r)) {
      ok = false;
      reasons.push(`skuCheck failed (top3: ${top3Names(r)})`);
    }
    if (expect.expectOom && !r.isOutOfMenu) {
      ok = false;
      reasons.push('expected isOutOfMenu=true');
    }
    if (r.candidates.length === 0 && !expect.expectOom) {
      ok = false;
      reasons.push(`0 candidates (intent=${c.intent})`);
    }
    const detail = ok
      ? `OK`
      : `${reasons.join('; ')} | top3=${top3Names(r)}`;
    recordBench(cls, sub, `${sub}:${input}`, input, ok, detail, !expect.expectOom && r.isOutOfMenu);
  }

  // Class 1: 1-char deletion (curated)
  const deletionCases = [
    ['cervja', { category: 'Cerveja' }],
    ['crveja', { category: 'Cerveja' }],
    ['cervej', { category: 'Cerveja' }],
    ['erveja', { category: 'Cerveja' }],
    ['agu', { category: 'Água' }],
    ['gua', { category: 'Água' }],
    ['aga', { category: 'Água' }],
    ['heineke', { brand: 'Heineken' }],
    ['heinekn', { brand: 'Heineken' }],
    ['heinken', { brand: 'Heineken' }],
    ['hineken', { brand: 'Heineken' }],
    ['eineken', { brand: 'Heineken' }],
    ['heinek', { brand: 'Heineken' }],
    ['guaran', { brand: 'Guaraná Antarctica' }],
    ['garana', { brand: 'Guaraná Antarctica' }],
    ['guarna', { brand: 'Guaraná Antarctica' }],
    ['gurana', { brand: 'Guaraná Antarctica' }],
    ['guaraa', { brand: 'Guaraná Antarctica' }],
    ['brahm', { brand: 'Brahma' }],
    ['brama', { brand: 'Brahma' }],
    ['bahma', { brand: 'Brahma' }],
    ['brhma', { brand: 'Brahma' }],
    ['rahma', { brand: 'Brahma' }],
    ['amste', { brand: 'Amstel' }],
    ['astel', { brand: 'Amstel' }],
    ['amtel', { brand: 'Amstel' }],
    ['amsel', { brand: 'Amstel' }],
    ['mstel', { brand: 'Amstel' }],
    ['sko', { brand: 'Skol' }],
    ['skl', { brand: 'Skol' }],
    ['coc', { brand: 'Coca-Cola' }],
    ['coa', { brand: 'Coca-Cola' }],
    ['oca', { brand: 'Coca-Cola' }],
    ['fata', { brand: 'Fanta' }],
    ['fnta', { brand: 'Fanta' }],
    ['fant', { brand: 'Fanta' }],
    ['anta', { brand: 'Fanta' }],
    ['kaise', { brand: 'Kaiser' }],
    ['kiser', { brand: 'Kaiser' }],
    ['kaser', { brand: 'Kaiser' }],
    ['ecobie', { brand: 'Ecobier' }],
    ['ecober', { brand: 'Ecobier' }],
    ['ecobir', { brand: 'Ecobier' }],
    ['eobier', { brand: 'Ecobier' }],
    ['crysta', { brand: 'Crystal' }],
    ['crytal', { brand: 'Crystal' }],
    ['levit', { brand: 'Levity' }],
    ['levty', { brand: 'Levity' }],
    ['leviy', { brand: 'Levity' }],
    ['minalb', { brand: 'Minalba' }],
    ['minaba', { brand: 'Minalba' }],
    ['minlba', { brand: 'Minalba' }],
    ['aquavit', { brand: 'Aquavita' }],
    ['aquavta', { brand: 'Aquavita' }],
    ['aquatub', { brand: 'Aquátuba' }],
    ['vanagu', { brand: 'Vanágua' }],
    ['vnagua', { brand: 'Vanágua' }],
    ['liquiga', { brand: 'Liquigás' }],
    ['liqigas', { brand: 'Liquigás' }],
    ['ultragz', { brand: 'Ultragaz' }],
    ['litra', { attr: 'wantsLitrao', category: 'Cerveja', skuCheck: r => r.candidates.some(p => /litr/i.test(p.name)) }],
    ['lat', { attr: 'wantsLata' }],
    ['lta', { attr: 'wantsLata' }],
    ['barri', { attr: 'wantsBarril', skuCheck: r => r.candidates.some(p => /barril/i.test(p.name)) }],
    ['baril', { attr: 'wantsBarril', skuCheck: r => r.candidates.some(p => /barril/i.test(p.name)) }],
    ['cerveja barri', { category: 'Cerveja', attr: 'wantsBarril' }],
    ['cerveja litra', { category: 'Cerveja', attr: 'wantsLitrao' }],
    ['refri', { category: 'Refrigerante' }],
    ['refrigerant', { category: 'Refrigerante' }],
    ['refrgerante', { category: 'Refrigerante' }],
    ['refrigrante', { category: 'Refrigerante' }],
    ['efrigerante', { category: 'Refrigerante' }],
    ['tem cervja?', { category: 'Cerveja' }],
    ['tem heineke?', { brand: 'Heineken' }],
    ['tem brahm?', { brand: 'Brahma' }],
    ['tem amste?', { brand: 'Amstel' }],
    ['tem guaran?', { brand: 'Guaraná Antarctica' }],
    ['tem coc?', { brand: 'Coca-Cola' }],
    ['tem fata?', { brand: 'Fanta' }],
    ['tem levit?', { brand: 'Levity' }],
    ['tem minalb?', { brand: 'Minalba' }],
    ['tem crysta?', { brand: 'Crystal' }],
    ['tem sko?', { brand: 'Skol' }],
    ['tem ecobie?', { brand: 'Ecobier' }],
    ['tem kaise?', { brand: 'Kaiser' }],
    ['tem vanagu?', { brand: 'Vanágua' }],
    ['tem aga?', { category: 'Água' }],
    ['tem agu?', { category: 'Água' }],
    ['cerveja zro', { category: 'Cerveja', attr: 'wantsZero' }],
    ['cerveja zer', { category: 'Cerveja', attr: 'wantsZero' }],
    ['gala 20l', { category: 'Água', size: '20l' }],
    ['glao 20l', { category: 'Água', size: '20l' }],
    ['minral', { category: 'Água' }],
    ['mineal', { category: 'Água' }],
    ['botija', { category: 'Gás' }],
    ['btijao', { category: 'Gás' }],
  ];
  for (const [inp, exp] of deletionCases) checkBrandOrCatRetrieval('1_deletion', 'curated', inp, exp);

  // Class 2: 1-char insertion (curated)
  const insertionCases = [
    ['cervejja', { category: 'Cerveja' }],
    ['ceerveja', { category: 'Cerveja' }],
    ['cervejaa', { category: 'Cerveja' }],
    ['cerrveja', { category: 'Cerveja' }],
    ['cerveeja', { category: 'Cerveja' }],
    ['aagua', { category: 'Água' }],
    ['aguua', { category: 'Água' }],
    ['aggua', { category: 'Água' }],
    ['aguaa', { category: 'Água' }],
    ['heinekken', { brand: 'Heineken' }],
    ['hheineken', { brand: 'Heineken' }],
    ['heineeken', { brand: 'Heineken' }],
    ['heinneken', { brand: 'Heineken' }],
    ['heinekens', { brand: 'Heineken' }],
    ['heinekemn', { brand: 'Heineken' }],
    ['skoll', { brand: 'Skol' }],
    ['sskol', { brand: 'Skol' }],
    ['skool', { brand: 'Skol' }],
    ['skkol', { brand: 'Skol' }],
    ['brahama', { brand: 'Brahma' }],
    ['bbrahma', { brand: 'Brahma' }],
    ['brahhma', { brand: 'Brahma' }],
    ['brahmma', { brand: 'Brahma' }],
    ['brrahma', { brand: 'Brahma' }],
    ['ccoca', { brand: 'Coca-Cola' }],
    ['cocca', { brand: 'Coca-Cola' }],
    ['cooca', { brand: 'Coca-Cola' }],
    ['cocaa', { brand: 'Coca-Cola' }],
    ['ffanta', { brand: 'Fanta' }],
    ['fannta', { brand: 'Fanta' }],
    ['faanta', { brand: 'Fanta' }],
    ['fantta', { brand: 'Fanta' }],
    ['amstell', { brand: 'Amstel' }],
    ['aamstel', { brand: 'Amstel' }],
    ['amsttel', { brand: 'Amstel' }],
    ['ammstel', { brand: 'Amstel' }],
    ['amsteel', { brand: 'Amstel' }],
    ['guaranha', { brand: 'Guaraná Antarctica' }],
    ['gguarana', { brand: 'Guaraná Antarctica' }],
    ['guaranna', { brand: 'Guaraná Antarctica' }],
    ['guarrana', { brand: 'Guaraná Antarctica' }],
    ['kaiserz', { brand: 'Kaiser' }],
    ['kaisser', { brand: 'Kaiser' }],
    ['kaaiser', { brand: 'Kaiser' }],
    ['ecobbier', { brand: 'Ecobier' }],
    ['ecobieer', { brand: 'Ecobier' }],
    ['coca zerro', { brand: 'Coca-Cola', attr: 'wantsZero' }],
    ['coca zeero', { brand: 'Coca-Cola', attr: 'wantsZero' }],
    ['cerveja laata', { category: 'Cerveja', attr: 'wantsLata' }],
    ['cerveja latta', { category: 'Cerveja', attr: 'wantsLata' }],
    ['cerveja barrril', { category: 'Cerveja', attr: 'wantsBarril' }],
    ['cerveja barriil', { category: 'Cerveja', attr: 'wantsBarril' }],
    ['cerveja litrrao', { category: 'Cerveja', attr: 'wantsLitrao' }],
    ['refrigerannte', { category: 'Refrigerante' }],
    ['refrigerrante', { category: 'Refrigerante' }],
    ['tem cervejja?', { category: 'Cerveja' }],
    ['tem aagua?', { category: 'Água' }],
    ['tem skoll?', { brand: 'Skol' }],
    ['tem ccoca?', { brand: 'Coca-Cola' }],
    ['tem brahama?', { brand: 'Brahma' }],
    ['tem ffanta?', { brand: 'Fanta' }],
    ['tem amstell?', { brand: 'Amstel' }],
    ['tem heinneken?', { brand: 'Heineken' }],
    ['tem guarrana?', { brand: 'Guaraná Antarctica' }],
    ['tem ecobbier?', { brand: 'Ecobier' }],
    ['tem kaisser?', { brand: 'Kaiser' }],
    ['aquaviita', { brand: 'Aquavita' }],
    ['aquatubba', { brand: 'Aquátuba' }],
    ['levitiy', { brand: 'Levity' }],
    ['minallba', { brand: 'Minalba' }],
    ['crysttal', { brand: 'Crystal' }],
    ['vanaggua', { brand: 'Vanágua' }],
    ['liquigass', { brand: 'Liquigás' }],
    ['ultraggaz', { brand: 'Ultragaz' }],
  ];
  for (const [inp, exp] of insertionCases) checkBrandOrCatRetrieval('2_insertion', 'curated', inp, exp);

  // Class 3: 1-char substitution (QWERTY fat-finger + multi-edit)
  const substCasesQwerty = [
    ['cerveks', { category: 'Cerveja' }],
    ['cerveka', { category: 'Cerveja' }],
    ['cervema', { category: 'Cerveja' }],
    ['cervejs', { category: 'Cerveja' }],
    ['cerceja', { category: 'Cerveja' }],
    ['afua', { category: 'Água' }],
    ['ahua', { category: 'Água' }],
    ['agia', { category: 'Água' }],
    ['sgua', { category: 'Água' }],
    ['geineken', { brand: 'Heineken' }],
    ['heinejen', { brand: 'Heineken' }],
    ['heinekrn', { brand: 'Heineken' }],
    ['heimeken', { brand: 'Heineken' }],
    ['dkol', { brand: 'Skol' }],
    ['sjol', { brand: 'Skol' }],
    ['skil', { brand: 'Skol' }],
    ['skop', { brand: 'Skol' }],
    ['btahma', { brand: 'Brahma' }],
    ['brajma', { brand: 'Brahma' }],
    ['brshma', { brand: 'Brahma' }],
    ['bragma', { brand: 'Brahma' }],
    ['cica', { brand: 'Coca-Cola' }],
    ['voca', { brand: 'Coca-Cola' }],
    ['coxa', { brand: 'Coca-Cola' }],
    ['cocs', { brand: 'Coca-Cola' }],
    ['amstwl', { brand: 'Amstel' }],
    ['amdtel', { brand: 'Amstel' }],
    ['amsyel', { brand: 'Amstel' }],
    ['smstel', { brand: 'Amstel' }],
    ['cerveja lara', { category: 'Cerveja', attr: 'wantsLata' }],
    ['cerveja laya', { category: 'Cerveja', attr: 'wantsLata' }],
    ['cerveja kata', { category: 'Cerveja', attr: 'wantsLata' }],
    ['fsnta', { brand: 'Fanta' }],
    ['danta', { brand: 'Fanta' }],
    ['fabta', { brand: 'Fanta' }],
    ['fanya', { brand: 'Fanta' }],
    ['guarsna', { brand: 'Guaraná Antarctica' }],
    ['guatana', { brand: 'Guaraná Antarctica' }],
    ['huarana', { brand: 'Guaraná Antarctica' }],
    ['jaiser', { brand: 'Kaiser' }],
    ['kaider', { brand: 'Kaiser' }],
    ['ecobier'.replace('o', 'i'), { brand: 'Ecobier' }],
    ['ecobier'.replace('b', 'v'), { brand: 'Ecobier' }],
    ['aquavira', { brand: 'Aquavita' }],
    ['aquatiba', { brand: 'Aquátuba' }],
    ['levitu', { brand: 'Levity' }],
    ['minalbs', { brand: 'Minalba' }],
    ['crystsl', { brand: 'Crystal' }],
    ['vanagya', { brand: 'Vanágua' }],
    ['coca zeto', { brand: 'Coca-Cola', attr: 'wantsZero' }],
    ['coca xero', { brand: 'Coca-Cola', attr: 'wantsZero' }],
    ['tem afua?', { category: 'Água' }],
    ['tem geineken?', { brand: 'Heineken' }],
    ['tem dkol?', { brand: 'Skol' }],
    ['tem btahma?', { brand: 'Brahma' }],
    ['tem cica?', { brand: 'Coca-Cola' }],
    ['tem cerveka?', { category: 'Cerveja' }],
    ['tem amstwl?', { brand: 'Amstel' }],
    ['tem fsnta?', { brand: 'Fanta' }],
    ['tem guarsna?', { brand: 'Guaraná Antarctica' }],
    ['cerveja lsfa', { category: 'Cerveja', attr: 'wantsLata' }],
  ];
  for (const [inp, exp] of substCasesQwerty) checkBrandOrCatRetrieval('3_substitution', 'qwerty_curated', inp, exp);

  for (const [inp, exp] of [
    ['cerveks', { category: 'Cerveja' }],
    ['lsfa', { attr: 'wantsLata' }],
    ['cerveja lsfa', { category: 'Cerveja', attr: 'wantsLata' }],
  ]) {
    checkBrandOrCatRetrieval('3_substitution', 'multi_fatfinger_prompt', inp, exp);
  }

  // Class 4: 1-char adjacent transposition
  const transpCases = [
    ['cevreja', { category: 'Cerveja' }],
    ['cervjea', { category: 'Cerveja' }],
    ['cerveaj', { category: 'Cerveja' }],
    ['ecvreja', { category: 'Cerveja' }],
    ['heinekne', { brand: 'Heineken' }],
    ['ehineken', { brand: 'Heineken' }],
    ['hieneken', { brand: 'Heineken' }],
    ['henieken', { brand: 'Heineken' }],
    ['brhama', { brand: 'Brahma' }],
    ['rbahma', { brand: 'Brahma' }],
    ['barhma', { brand: 'Brahma' }],
    ['braham', { brand: 'Brahma' }],
    ['amstle', { brand: 'Amstel' }],
    ['mastel', { brand: 'Amstel' }],
    ['amtsel', { brand: 'Amstel' }],
    ['amselt', { brand: 'Amstel' }],
    ['fnata', { brand: 'Fanta' }],
    ['afnta', { brand: 'Fanta' }],
    ['fatna', { brand: 'Fanta' }],
    ['fanat', { brand: 'Fanta' }],
    ['guarnaa', { brand: 'Guaraná Antarctica' }],
    ['guaarna', { brand: 'Guaraná Antarctica' }],
    ['guraana', { brand: 'Guaraná Antarctica' }],
    ['akiser', { brand: 'Kaiser' }],
    ['kiaser', { brand: 'Kaiser' }],
    ['kasier', { brand: 'Kaiser' }],
    ['kaisre', { brand: 'Kaiser' }],
    ['ecobire', { brand: 'Ecobier' }],
    ['ceobier', { brand: 'Ecobier' }],
    ['crystla', { brand: 'Crystal' }],
    ['crysatl', { brand: 'Crystal' }],
    ['rcystal', { brand: 'Crystal' }],
    ['levtiy', { brand: 'Levity' }],
    ['elvity', { brand: 'Levity' }],
    ['minalab', { brand: 'Minalba' }],
    ['imnalba', { brand: 'Minalba' }],
    ['aquaitva', { brand: 'Aquavita' }],
    ['aqauvita', { brand: 'Aquavita' }],
    ['aquatbua', { brand: 'Aquátuba' }],
    ['vanagau', { brand: 'Vanágua' }],
    ['liquiags', { brand: 'Liquigás' }],
    ['ultragza', { brand: 'Ultragaz' }],
    ['refriegrante', { category: 'Refrigerante' }],
    ['refigerante', { category: 'Refrigerante' }],
    ['erfrigerante', { category: 'Refrigerante' }],
    ['cerveja barirl', { category: 'Cerveja', attr: 'wantsBarril' }],
    ['cerveja litaro', { category: 'Cerveja', attr: 'wantsLitrao' }],
    ['cerveja grarafa', { category: 'Cerveja', attr: 'wantsGarrafa' }],
    ['coca retonravel', { brand: 'Coca-Cola', attr: 'wantsRetornavel' }],
    ['coca descartavle', { brand: 'Coca-Cola', attr: 'wantsDescartavel' }],
    ['agau', { category: 'Água' }],
    ['auga', { category: 'Água' }],
    ['gaua', { category: 'Água' }],
    ['ccoa', { brand: 'Coca-Cola' }],
    ['ocac', { brand: 'Coca-Cola' }],
    ['coac', { brand: 'Coca-Cola' }],
    ['ksol', { brand: 'Skol' }],
    ['sokl', { brand: 'Skol' }],
    ['sklo', { brand: 'Skol' }],
    ['alta', { attr: 'wantsLata' }],
    ['ltaa', { attr: 'wantsLata' }],
    ['laat', { attr: 'wantsLata' }],
    ['ezro', { attr: 'wantsZero' }],
    ['zreo', { attr: 'wantsZero' }],
    ['zeor', { attr: 'wantsZero' }],
    ['gsa', { category: 'Gás' }],
    ['ags', { category: 'Gás' }],
    ['coca ezro 2l', { brand: 'Coca-Cola', attr: 'wantsZero', size: '2l' }],
    ['ksol alta 350ml', { brand: 'Skol', attr: 'wantsLata', size: '350ml' }],
    ['ccoa lcoa 2l', { brand: 'Coca-Cola', size: '2l' }],
    ['shcin', { category: 'Água', skuCheck: r => r.candidates.some(p => /schin/i.test(p.name)) }],
    ['perta', { category: 'Água', skuCheck: r => r.candidates.some(p => /petra/i.test(p.name)) }],
    ['satna ines', { category: 'Água', skuCheck: r => r.candidates.some(p => /santa/i.test(p.name)) }],
    ['skol seness', { brand: 'Skol', skuCheck: r => r.candidates.some(p => /senses/i.test(p.name)) }],
    ['skol ciapi', { brand: 'Skol', skuCheck: r => r.candidates.some(p => /caipi/i.test(p.name)) }],
    ['skol grene mix', { brand: 'Skol', skuCheck: r => r.candidates.some(p => /green/i.test(p.name)) }],
    ['cerveja lnog neck', { category: 'Cerveja', attr: 'wantsLongNeck' }],
    ['cerveja logn neck', { category: 'Cerveja', attr: 'wantsLongNeck' }],
    ['agua com gsa', { category: 'Água', attr: 'wantsComGas' }],
    ['agua sem gsa', { category: 'Água', attr: 'wantsSemGas' }],
    ['heinekne lnog neck 330ml', { brand: 'Heineken', attr: 'wantsLongNeck', size: '330ml' }],
    ['guraana antarctcia 2l', { brand: 'Guaraná Antarctica', size: '2l' }],
    ['fanta laranaj 2l', { brand: 'Fanta', size: '2l' }],
    ['cevreja brhama 600ml', { category: 'Cerveja', brand: 'Brahma', size: '600ml' }],
    ['agua minrela 20l', { category: 'Água', size: '20l' }],
    ['agau aqauvita 20l', { category: 'Água', brand: 'Aquavita', size: '20l' }],
    ['cerveja grarafa 600ml', { category: 'Cerveja', attr: 'wantsGarrafa', size: '600ml' }],
  ];
  for (const [inp, exp] of transpCases) checkBrandOrCatRetrieval('4_transposition', 'curated_and_multiword', inp, exp);

  // Class 5: Brazilian phonetic typing
  const phoneticCases = [
    ['cerveza', { category: 'Cerveja' }],
    ['serveja', { category: 'Cerveja' }],
    ['serbeja', { category: 'Cerveja' }],
    ['serbeza', { category: 'Cerveja' }],
    ['cero', { attr: 'wantsZero' }],
    ['sero', { attr: 'wantsZero' }],
    ['coca sero', { brand: 'Coca-Cola', attr: 'wantsZero' }],
    ['coca sem asucar', { brand: 'Coca-Cola', attr: 'wantsZero' }],
    ['coca sem assucar', { brand: 'Coca-Cola', attr: 'wantsZero' }],
    ['coca sem asukar', { brand: 'Coca-Cola', attr: 'wantsZero' }],
    ['gaz', { category: 'Gás' }],
    ['agua com gaz', { category: 'Água', attr: 'wantsComGas' }],
    ['agua sem gaz', { category: 'Água', attr: 'wantsSemGas' }],
    ['ultragas', { brand: 'Ultragaz' }],
    ['copagaz', { brand: 'Copagas', category: 'Gás', skuCheck: r => r.candidates.some(p => /copagas/i.test(p.name)) }],
    ['consigas', { category: 'Gás', skuCheck: r => r.candidates.some(p => /consigaz/i.test(p.name)) }],
    ['liquigaz', { brand: 'Liquigás' }],
    ['scol', { brand: 'Skol' }],
    ['iscol', { brand: 'Skol' }],
    ['eskol', { brand: 'Skol' }],
    ['escol', { brand: 'Skol' }],
    ['caiser', { brand: 'Kaiser' }],
    ['kaizer', { brand: 'Kaiser' }],
    ['caizer', { brand: 'Kaiser' }],
    ['cerveja pilsem', { category: 'Cerveja', skuCheck: r => r.candidates.some(p => /pilsen/i.test(p.name)) }],
    ['agua melansia', { category: 'Água', skuCheck: r => r.candidates.some(p => /melancia/i.test(p.name)) }],
    ['agua aquicima', { category: 'Água', brand: 'Acquíssima' }],
    ['aquicima', { brand: 'Acquíssima' }],
    ['acuisima', { brand: 'Acquíssima' }],
    ['acquisima', { brand: 'Acquíssima' }],
    ['xopp', { category: 'Cerveja' }],
    ['chope', { category: 'Cerveja' }],
    ['shopp', { category: 'Cerveja' }],
    ['agua abacachi', { category: 'Água', skuCheck: r => r.candidates.some(p => /abacaxi/i.test(p.name)) }],
    ['cervega', { category: 'Cerveja' }],
    ['refrijerante', { category: 'Refrigerante' }],
    ['refrijerant', { category: 'Refrigerante' }],
    ['laranxa', { category: 'Refrigerante' }],
    ['fanta laranga', { brand: 'Fanta', skuCheck: r => r.candidates.some(p => /laranja/i.test(p.name)) }],
    ['fanta maracuga', { brand: 'Fanta', skuCheck: r => r.candidates.some(p => /maracuja/i.test(p.name)) }],
    ['cerveja jelada', { category: 'Cerveja' }],
    ['butijao', { category: 'Gás' }],
    ['botigao', { category: 'Gás' }],
    ['botijam', { category: 'Gás' }],
    ['guaranah', { brand: 'Guaraná Antarctica' }],
    ['escul', { brand: 'Skol' }],
    ['scul', { brand: 'Skol' }],
    ['skou', { brand: 'Skol' }],
    ['amsteu', { brand: 'Amstel' }],
    ['amstil', { brand: 'Amstel' }],
    ['crystau', { brand: 'Crystal' }],
    ['cristau', { brand: 'Crystal' }],
    ['cristal', { brand: 'Crystal' }],
    ['minalva', { brand: 'Minalba' }],
    ['minauva', { brand: 'Minalba' }],
    ['heinekin', { brand: 'Heineken' }],
    ['heinikin', { brand: 'Heineken' }],
    ['hiinikin', { brand: 'Heineken' }],
    ['ecobir', { brand: 'Ecobier' }],
    ['ecobia', { brand: 'Ecobier' }],
    ['cervija', { category: 'Cerveja' }],
    ['agua minerau', { category: 'Água' }],
    ['agua miniral', { category: 'Água' }],
    ['coca retoornaveu', { brand: 'Coca-Cola', attr: 'wantsRetornavel' }],
    ['coca retornaveu', { brand: 'Coca-Cola', attr: 'wantsRetornavel' }],
    ['coca descartaveu', { brand: 'Coca-Cola', attr: 'wantsDescartavel' }],
    ['cerveja barriu', { category: 'Cerveja', attr: 'wantsBarril' }],
    ['levissina', { brand: 'Levíssima' }],
    ['levicima', { brand: 'Levíssima' }],
    ['levizima', { brand: 'Levíssima' }],
    ['aguavida', { brand: 'Aquavita' }],
    ['aguavita', { brand: 'Aquavita' }],
    ['aquavida', { brand: 'Aquavita' }],
    ['latinia', { attr: 'wantsLata' }],
    ['guaraninha', { brand: 'Guaraná Antarctica' }],
    ['cerveginha', { category: 'Cerveja' }],
    ['cervejinia', { category: 'Cerveja' }],
    ['garrafinia', { attr: 'wantsGarrafa' }],
    ['frutas vermelias', { category: 'Água', skuCheck: r => r.candidates.some(p => /vermelha/i.test(p.name)) }],
    ['agua vermelia', { category: 'Água', skuCheck: r => r.candidates.some(p => /vermelha/i.test(p.name)) }],
    ['anstel', { brand: 'Amstel' }],
    ['heinekem', { brand: 'Heineken' }],
    ['heinkem', { brand: 'Heineken' }],
    ['brahna', { brand: 'Brahma' }],
    ['guarama', { brand: 'Guaraná Antarctica' }],
    ['famtas', { brand: 'Fanta' }],
    ['famta', { brand: 'Fanta' }],
    ['sen gas', { category: 'Água', attr: 'wantsSemGas' }],
    ['con gas', { category: 'Água', attr: 'wantsComGas' }],
    ['cerveja sen alcool', { category: 'Cerveja', attr: 'wantsZero' }],
    ['koka kola', { brand: 'Coca-Cola' }],
    ['coka cola', { brand: 'Coca-Cola' }],
    ['koka', { brand: 'Coca-Cola' }],
    ['coka', { brand: 'Coca-Cola' }],
    ['koca', { brand: 'Coca-Cola' }],
    ['koquinha', { brand: 'Coca-Cola' }],
    ['coquinh', { brand: 'Coca-Cola' }],
    ['acuavita', { brand: 'Aquavita' }],
    ['akwavita', { brand: 'Aquavita' }],
    ['acuatuba', { brand: 'Aquátuba' }],
    ['acuanova', { brand: 'Acqua Nova' }],
    ['krystal', { brand: 'Crystal' }],
    ['saboraqui', { brand: 'Saboraki' }],
    ['ecobyer', { brand: 'Ecobier' }],
    ['ekobier', { brand: 'Ecobier' }],
    ['heinequen', { brand: 'Heineken' }],
    ['hayneken', { brand: 'Heineken' }],
    ['eineken', { brand: 'Heineken' }],
    ['einken', { brand: 'Heineken' }],
    ['einekem', { brand: 'Heineken' }],
    ['brama', { brand: 'Brahma' }],
    ['bramma', { brand: 'Brahma' }],
    ['ortela', { category: 'Água', skuCheck: r => r.candidates.some(p => /hoertela|hortela/i.test(norm(p.name))) }],
    ['agua abacaxi ortela', { category: 'Água', skuCheck: r => r.candidates.some(p => /hoertela|hortela/i.test(norm(p.name))) }],
    ['cervej', { category: 'Cerveja' }],
    ['kaise', { brand: 'Kaiser' }],
    ['ecobie', { brand: 'Ecobier' }],
    ['coca sem acuca', { brand: 'Coca-Cola', attr: 'wantsZero' }],
    ['coca sem asuca', { brand: 'Coca-Cola', attr: 'wantsZero' }],
    ['latam', { attr: 'wantsLatao' }],
    ['latom', { attr: 'wantsLatao' }],
    ['cerveja latam', { category: 'Cerveja', attr: 'wantsLatao' }],
    ['cerveja latom', { category: 'Cerveja', attr: 'wantsLatao' }],
    ['litram', { attr: 'wantsLitrao' }],
    ['litrom', { attr: 'wantsLitrao' }],
    ['cerveja litram', { category: 'Cerveja', attr: 'wantsLitrao' }],
    ['galam 20l', { category: 'Água', size: '20l' }],
    ['galom 20l', { category: 'Água', size: '20l' }],
    ['botijom', { category: 'Gás' }],
    ['cerveza gelada', { category: 'Cerveja' }],
    ['agua con gaz', { category: 'Água', attr: 'wantsComGas' }],
    ['agua limam', { category: 'Água', skuCheck: r => r.candidates.some(p => /limao/i.test(norm(p.name))) }],
    ['agua limom', { category: 'Água', skuCheck: r => r.candidates.some(p => /limao/i.test(norm(p.name))) }],
  ];
  for (const [inp, exp] of phoneticCases) checkBrandOrCatRetrieval('5_phonetic_br', 'curated', inp, exp);

  // Class 6: Split / merged words
  const splitMergeCases = [
    ['agua20l', { category: 'Água', size: '20l' }],
    ['agua10l', { category: 'Água', size: '10l' }],
    ['agua10', { category: 'Água', size: '10l' }],
    ['agua20', { category: 'Água', size: '20l' }],
    ['agua5l', { category: 'Água', size: '5l' }],
    ['coca2l', { brand: 'Coca-Cola', size: '2l' }],
    ['coca350ml', { brand: 'Coca-Cola', size: '350ml' }],
    ['coca600ml', { brand: 'Coca-Cola', size: '600ml' }],
    ['coca1l', { brand: 'Coca-Cola', size: '1l' }],
    ['heineken330ml', { brand: 'Heineken', size: '330ml' }],
    ['heineken600ml', { brand: 'Heineken', size: '600ml' }],
    ['heineken350ml', { brand: 'Heineken', size: '350ml' }],
    ['brahma600ml', { brand: 'Brahma', size: '600ml' }],
    ['skol350ml', { brand: 'Skol', size: '350ml' }],
    ['fanta2l', { brand: 'Fanta', size: '2l' }],
    ['gas13kg', { category: 'Gás', size: '13kg' }],
    ['2agua', { category: 'Água' }],
    ['2agua 20l', { category: 'Água', size: '20l' }],
    ['3heineken', { brand: 'Heineken' }],
    ['2coca 2l', { brand: 'Coca-Cola', size: '2l' }],
    ['2litro', { size: '2l' }],
    ['coca 2litro', { brand: 'Coca-Cola', size: '2l' }],
    ['agua 20litro', { category: 'Água', size: '20l' }],
    ['cerve ja', { category: 'Cerveja' }],
    ['cer veja', { category: 'Cerveja' }],
    ['heine ken', { brand: 'Heineken' }],
    ['hein eken', { brand: 'Heineken' }],
    ['bra hma', { brand: 'Brahma' }],
    ['gua rana', { brand: 'Guaraná Antarctica' }],
    ['am stel', { brand: 'Amstel' }],
    ['refri gerante', { category: 'Refrigerante' }],
    ['a gua', { category: 'Água' }],
    ['co ca', { brand: 'Coca-Cola' }],
    ['sk ol', { brand: 'Skol' }],
    ['fan ta', { brand: 'Fanta' }],
    ['semgas', { category: 'Água', attr: 'wantsSemGas' }],
    ['comgas', { category: 'Água', attr: 'wantsComGas' }],
    ['agua semgas', { category: 'Água', attr: 'wantsSemGas' }],
    ['agua comgas', { category: 'Água', attr: 'wantsComGas' }],
    ['semacucar', { attr: 'wantsZero' }],
    ['coca semacucar', { brand: 'Coca-Cola', attr: 'wantsZero' }],
    ['semalcool', { attr: 'wantsZero' }],
    ['cerveja semalcool', { category: 'Cerveja', attr: 'wantsZero' }],
    ['longneck', { attr: 'wantsLongNeck' }],
    ['cerveja longneck', { category: 'Cerveja', attr: 'wantsLongNeck' }],
    ['heineken longneck', { brand: 'Heineken', attr: 'wantsLongNeck' }],
    ['duplomalte', { skuCheck: r => r.candidates.some(p => /duplo/i.test(p.name)) }],
    ['puromalte', { skuCheck: r => r.candidates.some(p => /puro/i.test(p.name)) }],
    ['cocazero', { brand: 'Coca-Cola', attr: 'wantsZero' }],
    ['cocalata', { brand: 'Coca-Cola', attr: 'wantsLata' }],
    ['cocacola', { brand: 'Coca-Cola' }],
    ['heinekenzero', { brand: 'Heineken', attr: 'wantsZero' }],
    ['heinekenlata', { brand: 'Heineken', attr: 'wantsLata' }],
    ['aguamineral', { category: 'Água' }],
    ['skolbeats', { brand: 'Skol' }],
    ['naotem', { expectNoOom: true }],
    ['temagua', { category: 'Água' }],
    ['temcoca', { brand: 'Coca-Cola' }],
    ['temheineken', { brand: 'Heineken' }],
    ['querococa', { brand: 'Coca-Cola' }],
    ['querocerveja', { category: 'Cerveja' }],
  ];
  for (const [inp, exp] of splitMergeCases) {
    if (exp.expectNoOom) {
      const r = cs.retrieveCatalogForQuery(products, { incomingText: inp, maxCount: 35 });
      recordBench('6_split_merge', 'curated', inp, inp, !r.isOutOfMenu && r.classification.isMetaComplaint, `intent=${r.classification.intent}, isOOM=${r.isOutOfMenu}`, r.isOutOfMenu);
    } else {
      checkBrandOrCatRetrieval('6_split_merge', 'curated', inp, exp);
    }
  }

  // Class 7: Intent / Attribute / Command words + flag functions
  const intentCases = [
    ['qero 2 coca 2l', { intent: 'order_candidate' }],
    ['kr 2 coca 2l', { intent: 'order_candidate' }],
    ['kero 2 coca 2l', { intent: 'order_candidate' }],
    ['qria 2 coca 2l', { intent: 'order_candidate' }],
    ['mnda 2 agua 20l', { intent: 'order_candidate' }],
    ['mada 2 agua 20l', { intent: 'order_candidate' }],
    ['enva 2 agua 20l', { intent: 'order_candidate' }],
    ['fexar pedido', { intent: 'order_candidate' }],
    ['fexa pedido', { intent: 'order_candidate' }],
    ['seprara 2 coca 2l', { intent: 'order_candidate' }],
    ['qto ta a coca 2l?', { intent: 'product_exact' }],
    ['qnt ta a coca 2l?', { intent: 'product_exact' }],
    ['qanto ta a coca 2l?', { intent: 'product_exact' }],
    ['prco da coca 2l', { intent: 'product_exact' }],
    ['pco da coca 2l', { intent: 'product_exact' }],
    ['vlr da coca 2l', { intent: 'product_exact' }],
    ['vlor da coca 2l', { intent: 'product_exact' }],
    ['qual o prco?', { intent: 'product_exact' }],
    ['qual o vlr?', { intent: 'product_exact' }],
    ['qto custa?', { intent: 'product_exact' }],
    ['qnt custa?', { intent: 'product_exact' }],
    ['qual a mais brata?', { flag: 'followUpOrPrice' }],
    ['qual a mais barta?', { flag: 'followUpOrPrice' }],
    ['cnsela o pedido', { flag: 'isOrderCorrection' }],
    ['canclea o pedido', { flag: 'isOrderCorrection' }],
    ['canceal o pedido', { flag: 'isOrderCorrection' }],
    ['manda a fto da coca 2l', { flag: 'isExplicitPhotoRequest' }],
    ['manda as fots da agua 20l', { flag: 'isExplicitPhotoRequest' }],
    ['manda a fotoo', { flag: 'isExplicitPhotoRequest' }],
    ['manda a ftoo', { flag: 'isExplicitPhotoRequest' }],
    ['manda a imgaem', { flag: 'isExplicitPhotoRequest' }],
    ['aceita dinhro?', { intent: 'payment_info' }],
    ['aceita dinhero?', { intent: 'payment_info' }],
    ['aceita dinherio?', { intent: 'payment_info' }],
    ['aceita carto?', { intent: 'payment_info' }],
    ['aceita crtao?', { intent: 'payment_info' }],
    ['tem cnvenio?', { intent: 'payment_info' }],
    ['tem convenho?', { intent: 'payment_info' }],
    ['tem conveinio?', { intent: 'payment_info' }],
    ['tem conveno?', { intent: 'payment_info' }],
    ['aceita piks?', { intent: 'payment_info' }],
    ['aceita piz?', { intent: 'payment_info' }],
    ['aceita px?', { intent: 'payment_info' }],
    ['aceita pyx?', { intent: 'payment_info' }],
    ['aceita crdito?', { intent: 'payment_info' }],
    ['aceita dbto?', { intent: 'payment_info' }],
    ['qual o horaro?', { intent: 'store_info' }],
    ['qual o hoario?', { intent: 'store_info' }],
    ['qual o enderco?', { intent: 'store_info' }],
    ['qual o endreco?', { intent: 'store_info' }],
    ['ta abrto?', { intent: 'store_info' }],
    ['ta abero?', { intent: 'store_info' }],
    ['qual o telefne?', { intent: 'store_info' }],
    ['faz entrga?', { flag: 'deliveryOrPolicy' }],
    ['faz etrega?', { flag: 'deliveryOrPolicy' }],
    ['posso retrar?', { flag: 'stopOrOrderRetirar' }],
    ['posso retiar?', { flag: 'stopOrOrderRetirar' }],
    ['crta?', { flag: 'isConfusionOrCourtesy' }],
    ['mand 2 coca 2l', { intent: 'order_candidate' }],
    ['qro 2 coca 2l', { intent: 'order_candidate' }],
  ];
  for (const [inp, exp] of intentCases) {
    const c = cs.classifyQueryIntent(inp);
    const r = cs.retrieveCatalogForQuery(products, { incomingText: inp, maxCount: 35 });
    if (exp.intent) {
      recordBench('7_intent_attr_cmd', 'intent_cmd', inp, inp, c.intent === exp.intent && !r.isOutOfMenu, `got intent=${c.intent}, isOOM=${r.isOutOfMenu}`, r.isOutOfMenu);
    } else if (exp.flag === 'isOrderCorrection') {
      recordBench('7_intent_attr_cmd', 'intent_cmd', inp, inp, Boolean(c.isOrderCorrection), `got isOrderCorrection=${c.isOrderCorrection}`);
    } else if (exp.flag === 'isExplicitPhotoRequest') {
      recordBench('7_intent_attr_cmd', 'intent_cmd', inp, inp, Boolean(c.isExplicitPhotoRequest), `got isExplicitPhotoRequest=${c.isExplicitPhotoRequest}`);
    } else if (exp.flag === 'followUpOrPrice') {
      const rh = cs.retrieveCatalogForQuery(products, { incomingText: inp, history: [{ sender: 'customer', text: 'aguas 20l' }], maxCount: 35 });
      const ok = Boolean(rh.isFollowUpResolved && rh.candidates.length > 0 && /vanagua/i.test(rh.candidates[0]?.name || ''));
      recordBench('7_intent_attr_cmd', 'intent_cmd', inp, inp, ok, `isFollowUp=${rh.isFollowUpResolved}, top1=${rh.candidates[0]?.name || 'null'}`);
    } else if (exp.flag === 'deliveryOrPolicy') {
      const det = cs.buildDeterministicCatalogReply({ products, retrieval: r, incomingText: inp });
      const ok = det.intentType === 'ask_owner' || det.intentType === 'store_info';
      recordBench('7_intent_attr_cmd', 'intent_cmd', inp, inp, ok, `det.intentType=${det.intentType}`);
    } else if (exp.flag === 'stopOrOrderRetirar') {
      const ok = c.intent === 'order_candidate' || c.intent === 'store_info' || cs.canonicalizeQueryTokens(inp).includes('retirar');
      recordBench('7_intent_attr_cmd', 'intent_cmd', inp, inp, ok, `tokens=[${cs.canonicalizeQueryTokens(inp).join(',')}]`);
    } else if (exp.flag === 'isConfusionOrCourtesy') {
      const ok = !r.isOutOfMenu && (c.isConfusionCue || c.isCourtesyAck || c.intent === 'general');
      recordBench('7_intent_attr_cmd', 'intent_cmd', inp, inp, ok, `intent=${c.intent}, isOOM=${r.isOutOfMenu}`, r.isOutOfMenu);
    }
  }

  const flagDirectCases = [
    ['hasZeroFlag', 'coca zro', () => cs.hasZeroFlag('coca zro')],
    ['hasZeroFlag', 'coca zer', () => cs.hasZeroFlag('coca zer')],
    ['hasZeroFlag', 'coca zerrro', () => cs.hasZeroFlag('coca zerrro')],
    ['hasZeroFlag', 'coca zerro', () => cs.hasZeroFlag('coca zerro')],
    ['hasZeroFlag', 'coca ezro', () => cs.hasZeroFlag('coca ezro')],
    ['hasZeroFlag', 'coca zeor', () => cs.hasZeroFlag('coca zeor')],
    ['hasZeroFlag', 'coca zera', () => cs.hasZeroFlag('coca zera')],
    ['hasZeroFlag', 'coca sero', () => cs.hasZeroFlag('coca sero')],
    ['hasZeroFlag', 'coca sem asucar', () => cs.hasZeroFlag('coca sem asucar')],
    ['hasZeroFlag', 'cerveja sem alcol', () => cs.hasZeroFlag('cerveja sem alcol')],
    ['hasZeroFlag', 'cerveja sem alcoo', () => cs.hasZeroFlag('cerveja sem alcoo')],
    ['hasZeroFlag', 'cerveja sm alcool', () => cs.hasZeroFlag('cerveja sm alcool')],
    ['hasZeroFlag', 'coca sm acucar', () => cs.hasZeroFlag('coca sm acucar')],
    ['hasComGasFlag', 'agua cm gas', () => cs.hasComGasFlag('agua cm gas')],
    ['hasComGasFlag', 'agua c/ gs', () => cs.hasComGasFlag('agua c/ gs')],
    ['hasComGasFlag', 'agua com gs', () => cs.hasComGasFlag('agua com gs')],
    ['hasComGasFlag', 'agua comgas', () => cs.hasComGasFlag('agua comgas')],
    ['hasComGasFlag', 'agua com gsa', () => cs.hasComGasFlag('agua com gsa')],
    ['hasComGasFlag', 'agua c/ gas', () => cs.hasComGasFlag('agua c/ gas')],
    ['hasComGasFlag', 'agua con gas', () => cs.hasComGasFlag('agua con gas')],
    ['hasSemGasFlag', 'agua sm gas', () => cs.hasSemGasFlag('agua sm gas')],
    ['hasSemGasFlag', 'agua s/ gs', () => cs.hasSemGasFlag('agua s/ gs')],
    ['hasSemGasFlag', 'agua sem gs', () => cs.hasSemGasFlag('agua sem gs')],
    ['hasSemGasFlag', 'agua semgas', () => cs.hasSemGasFlag('agua semgas')],
    ['hasSemGasFlag', 'agua sem gsa', () => cs.hasSemGasFlag('agua sem gsa')],
    ['hasSemGasFlag', 'agua s/ gas', () => cs.hasSemGasFlag('agua s/ gas')],
    ['hasSemGasFlag', 'agua sen gas', () => cs.hasSemGasFlag('agua sen gas')],
    ['hasLataOnlyFlag', 'cerveja lta', () => cs.hasLataOnlyFlag('cerveja lta')],
    ['hasLataOnlyFlag', 'cerveja lat', () => cs.hasLataOnlyFlag('cerveja lat')],
    ['hasLataOnlyFlag', 'cerveja ltaa', () => cs.hasLataOnlyFlag('cerveja ltaa')],
    ['hasLataOnlyFlag', 'cerveja laat', () => cs.hasLataOnlyFlag('cerveja laat')],
    ['hasLataOnlyFlag', 'cerveja laata', () => cs.hasLataOnlyFlag('cerveja laata')],
    ['hasLataOnlyFlag', 'cerveja lara', () => cs.hasLataOnlyFlag('cerveja lara')],
    ['hasLataOnlyFlag', 'cerveja lsfa', () => cs.hasLataOnlyFlag('cerveja lsfa')],
    ['wantsLatao', 'cerveja ltao', () => cs.classifyQueryIntent('cerveja ltao').attributes.wantsLatao],
    ['wantsLatao', 'cerveja laton', () => cs.classifyQueryIntent('cerveja laton').attributes.wantsLatao],
    ['wantsLatao', 'cerveja ltaao', () => cs.classifyQueryIntent('cerveja ltaao').attributes.wantsLatao],
    ['wantsLatao', 'cerveja lataoo', () => cs.classifyQueryIntent('cerveja lataoo').attributes.wantsLatao],
    ['wantsLatao', 'cerveja lato', () => cs.classifyQueryIntent('cerveja lato').attributes.wantsLatao],
    ['wantsLatao', 'cerveja latam', () => cs.classifyQueryIntent('cerveja latam').attributes.wantsLatao],
    ['hasLongNeckFlag', 'cerveja longneck', () => cs.hasLongNeckFlag('cerveja longneck')],
    ['hasLongNeckFlag', 'cerveja logn neck', () => cs.hasLongNeckFlag('cerveja logn neck')],
    ['hasLongNeckFlag', 'cerveja log neck', () => cs.hasLongNeckFlag('cerveja log neck')],
    ['hasLongNeckFlag', 'cerveja lnog neck', () => cs.hasLongNeckFlag('cerveja lnog neck')],
    ['hasLongNeckFlag', 'cerveja long nek', () => cs.hasLongNeckFlag('cerveja long nek')],
    ['hasLongNeckFlag', 'cerveja long ncek', () => cs.hasLongNeckFlag('cerveja long ncek')],
    ['hasLongNeckFlag', 'cerveja lon neck', () => cs.hasLongNeckFlag('cerveja lon neck')],
    ['hasLitraoFlag', 'cerveja litra', () => cs.hasLitraoFlag('cerveja litra')],
    ['hasLitraoFlag', 'cerveja litao', () => cs.hasLitraoFlag('cerveja litao')],
    ['hasLitraoFlag', 'cerveja litaro', () => cs.hasLitraoFlag('cerveja litaro')],
    ['hasLitraoFlag', 'cerveja litrrao', () => cs.hasLitraoFlag('cerveja litrrao')],
    ['hasLitraoFlag', 'cerveja litram', () => cs.hasLitraoFlag('cerveja litram')],
    ['hasGarrafaFlag', 'cerveja garrfa', () => cs.hasGarrafaFlag('cerveja garrfa')],
    ['hasGarrafaFlag', 'cerveja grrafa', () => cs.hasGarrafaFlag('cerveja grrafa')],
    ['hasGarrafaFlag', 'cerveja garafa', () => cs.hasGarrafaFlag('cerveja garafa')],
    ['hasGarrafaFlag', 'cerveja garraf', () => cs.hasGarrafaFlag('cerveja garraf')],
    ['hasGarrafaFlag', 'cerveja grf', () => cs.hasGarrafaFlag('cerveja grf')],
    ['hasGarrafaFlag', 'cerveja grarafa', () => cs.hasGarrafaFlag('cerveja grarafa')],
    ['hasGarrafaFlag', 'cerveja garaffa', () => cs.hasGarrafaFlag('cerveja garaffa')],
    ['hasRetornavelFlag', 'coca rtornavel', () => cs.hasRetornavelFlag('coca rtornavel')],
    ['hasRetornavelFlag', 'coca etornavel', () => cs.hasRetornavelFlag('coca etornavel')],
    ['hasRetornavelFlag', 'coca retornavl', () => cs.hasRetornavelFlag('coca retornavl')],
    ['hasRetornavelFlag', 'coca retoravel', () => cs.hasRetornavelFlag('coca retoravel')],
    ['hasRetornavelFlag', 'coca retonavel', () => cs.hasRetornavelFlag('coca retonavel')],
    ['hasRetornavelFlag', 'coca retornaveu', () => cs.hasRetornavelFlag('coca retornaveu')],
    ['hasRetornavelFlag', 'coca retonravel', () => cs.hasRetornavelFlag('coca retonravel')],
    ['hasRetornavelFlag', 'coca rertornavel', () => cs.hasRetornavelFlag('coca rertornavel')],
    ['wantsDescartavel', 'coca descartavl', () => cs.classifyQueryIntent('coca descartavl').attributes.wantsDescartavel],
    ['wantsDescartavel', 'coca descrtavel', () => cs.classifyQueryIntent('coca descrtavel').attributes.wantsDescartavel],
    ['wantsDescartavel', 'coca descatavel', () => cs.classifyQueryIntent('coca descatavel').attributes.wantsDescartavel],
    ['wantsDescartavel', 'coca descartavle', () => cs.classifyQueryIntent('coca descartavle').attributes.wantsDescartavel],
    ['wantsDescartavel', 'coca descartaveu', () => cs.classifyQueryIntent('coca descartaveu').attributes.wantsDescartavel],
    ['wantsDescartavel', 'coca descaartavel', () => cs.classifyQueryIntent('coca descaartavel').attributes.wantsDescartavel],
    ['wantsPack', 'cerveja pck', () => cs.classifyQueryIntent('cerveja pck').attributes.wantsPack],
    ['wantsPack', 'cerveja pak', () => cs.classifyQueryIntent('cerveja pak').attributes.wantsPack],
    ['wantsPack', 'cerveja pac', () => cs.classifyQueryIntent('cerveja pac').attributes.wantsPack],
    ['wantsPack', 'cerveja frdo', () => cs.classifyQueryIntent('cerveja frdo').attributes.wantsPack],
    ['wantsPack', 'cerveja fado', () => cs.classifyQueryIntent('cerveja fado').attributes.wantsPack],
    ['wantsPack', 'cerveja fadro', () => cs.classifyQueryIntent('cerveja fadro').attributes.wantsPack],
    ['wantsPack', 'cerveja caxa', () => cs.classifyQueryIntent('cerveja caxa').attributes.wantsPack],
    ['wantsPack', 'cerveja caxia', () => cs.classifyQueryIntent('cerveja caxia').attributes.wantsPack],
    ['wantsPack', 'cerveja cx', () => cs.classifyQueryIntent('cerveja cx').attributes.wantsPack],
    ['wantsPack', 'cerveja engradad', () => cs.classifyQueryIntent('cerveja engradad').attributes.wantsPack],
    ['wantsBarril', 'cerveja barri', () => cs.classifyQueryIntent('cerveja barri').attributes.wantsBarril],
    ['wantsBarril', 'cerveja baril', () => cs.classifyQueryIntent('cerveja baril').attributes.wantsBarril],
    ['wantsBarril', 'cerveja barirl', () => cs.classifyQueryIntent('cerveja barirl').attributes.wantsBarril],
    ['wantsBarril', 'cerveja barrril', () => cs.classifyQueryIntent('cerveja barrril').attributes.wantsBarril],
    ['wantsBarril', 'cerveja bariu', () => cs.classifyQueryIntent('cerveja bariu').attributes.wantsBarril],
  ];
  for (const [fnName, inp, fn] of flagDirectCases) {
    const got = Boolean(fn());
    recordBench('7_intent_attr_cmd', fnName, `${fnName}:${inp}`, inp, got, `${fnName}("${inp}")=${got}`);
  }

  // All-SKU sweeps (210 SKUs x 6 mutations x 2 modes)
  for (let si = 0; si < products.length; si++) {
    const p = products[si];
    const base = stripAccents(String(p.name || '').toLowerCase());
    const tok = pickDistinctiveToken(p);
    if (!tok || tok.length < 3) continue;

    const delIdx = Math.min(tok.length - 1, Math.max(1, Math.floor(tok.length / 2)));
    const tokDel = tok.slice(0, delIdx) + tok.slice(delIdx + 1);
    const tokDelEnd = tok.slice(0, tok.length - 1);
    const tokIns = tok.slice(0, delIdx) + tok[delIdx] + tok.slice(delIdx);
    const tokQwerty = tok.slice(0, delIdx) + qwertyNeighborChar(tok[delIdx]) + tok.slice(delIdx + 1);
    const tokRand = tok.slice(0, delIdx) + randomNonNeighborChar(tok[delIdx], si) + tok.slice(delIdx + 1);

    let tIdx = Math.max(0, Math.min(tok.length - 2, Math.floor(tok.length / 2) - 1));
    if (tok[tIdx] === tok[tIdx + 1]) {
      tIdx = -1;
      for (let j = 0; j < tok.length - 1; j++) {
        if (tok[j] !== tok[j + 1]) { tIdx = j; break; }
      }
    }
    const tokTransp = tIdx >= 0 ? tok.slice(0, tIdx) + tok[tIdx + 1] + tok[tIdx] + tok.slice(tIdx + 2) : null;

    const variants = [
      ['1_deletion', 'sku210_del_mid', tokDel],
      ['1_deletion', 'sku210_del_end', tokDelEnd],
      ['2_insertion', 'sku210_ins_dup', tokIns],
      ['3_substitution', 'sku210_sub_qwerty', tokQwerty],
      ['3_substitution', 'sku210_sub_random', tokRand],
    ];
    if (tokTransp) variants.push(['4_transposition', 'sku210_transp', tokTransp]);

    for (const [cls, sub, mut] of variants) {
      const qBare = replaceFirstWord(base, tok, mut);
      const rBare = cs.retrieveCatalogForQuery(products, { incomingText: qBare, maxCount: 35 });
      recordBench(cls, `${sub}_bare`, `${p.id}|${tok}->${mut}`, qBare, skuHit(p, rBare), `isOOM=${rBare.isOutOfMenu}`, rBare.isOutOfMenu);

      const qTem = `tem ${qBare}?`;
      const rTem = cs.retrieveCatalogForQuery(products, { incomingText: qTem, maxCount: 35 });
      recordBench(cls, `${sub}_tem`, `${p.id}|tem ${tok}->${mut}`, qTem, skuHit(p, rTem), `isOOM=${rTem.isOutOfMenu}, extracted="${rTem.classification.extractedItemName}"`, rTem.isOutOfMenu);
    }
  }

  let total = 0, pass = 0, fail = 0, falseOom = 0;
  for (const st of Object.values(classStats)) {
    total += st.total;
    pass += st.pass;
    fail += st.fail;
    falseOom += st.falseOom;
  }
  return { classStats, allResults, grand: { total, pass, fail, falseOom } };
}

async function runSuite() {
  const { source, products } = loadProducts();
  console.log(`=== ZapVerde Typo-Resilience Suite (catalog=${source}, ${products.length} SKUs) ===`);

  const restoreModuleLoad = installOptionalOfflineStubs();
  const env = installIsolatedDbEnv();
  const origFetch = global.fetch;
  const origGroqKey = process.env.GROQ_API_KEY;
  process.env.GROQ_API_KEY = 'gsk_offline_test_key_never_sent';

  const results = [];
  const check = async (section, name, fn) => {
    try {
      await fn();
      results.push({ section, name, ok: true });
      console.log(`  PASS [${section}] ${name}`);
    } catch (err) {
      results.push({ section, name, ok: false, error: err?.message || String(err) });
      console.log(`  FAIL [${section}] ${name}: ${err?.message || String(err)}`);
    }
  };

  try {
    // Hard offline guarantee: default fetch throws unless explicitly mocked per test
    global.fetch = async (url) => {
      throw new Error(`Unexpected live network call in offline suite: ${url}`);
    };

    const tm = require(TM_MODULE_PATH);
    const cs = require(CATALOG_MODULE_PATH);
    const ai = require(AI_MODULE_PATH);
    const conv = require(CONV_MODULE_PATH);
    const wa = require(WA_MODULE_PATH);
    const clara = require(CLARA_MODULE_PATH);
    const isAffirmativeConfirmation = extractClaraAffirmativeHelper();
    const { normalizeSearch, matchesSearchTokens } = extractAppSearchHelpers();

    // ------------------------------------------------------------------
    // SECTION 1: 7-class benchmark + stop/store/payment false stock_check
    // ------------------------------------------------------------------
    console.log('\n--- Section 1: 7-Error-Class Benchmark & Stop-Word Shield ---');
    const bench = runSevenClassBenchmark(cs, products);
    const pct = (p, t) => t > 0 ? (p / t) * 100 : 0;
    benchSummaryText = `${bench.grand.pass}/${bench.grand.total} (${pct(bench.grand.pass, bench.grand.total).toFixed(1)}%), falseOOM=${bench.grand.falseOom}`;

    console.log(`  Benchmark totals: ${bench.grand.pass}/${bench.grand.total} (${pct(bench.grand.pass, bench.grand.total).toFixed(1)}%), falseOOM=${bench.grand.falseOom}`);
    for (const [cls, st] of Object.entries(bench.classStats).sort()) {
      console.log(`    ${cls.padEnd(20)} ${st.pass}/${st.total} (${pct(st.pass, st.total).toFixed(1)}%) falseOOM=${st.falseOom}`);
    }

    const isFullCatalog = products.length >= 200;
    const minTotal = isFullCatalog ? 3183 : 400;
    await check('BENCH', `total benchmark size >= ${minTotal} & overall >= 95%`, () => {
      assert.ok(bench.grand.total >= minTotal, `Expected >= ${minTotal} benchmark tests, got ${bench.grand.total}`);
      const rate = pct(bench.grand.pass, bench.grand.total);
      assert.ok(rate >= 95, `Expected overall >= 95%, got ${rate.toFixed(1)}% (${bench.grand.pass}/${bench.grand.total})`);
    });

    const thresholds = [
      ['1_deletion', 93],
      ['2_insertion', 95],
      ['3_substitution', 93],
      ['4_transposition', 93],
      ['5_phonetic_br', 90],
      ['6_split_merge', 90],
      ['7_intent_attr_cmd', 95],
    ];
    for (const [cls, minPct] of thresholds) {
      await check('BENCH', `${cls} >= ${minPct}%`, () => {
        const st = bench.classStats[cls];
        assert.ok(st && st.total > 0, `Missing stats for ${cls}`);
        const rate = pct(st.pass, st.total);
        assert.ok(rate >= minPct, `${cls}: expected >= ${minPct}%, got ${rate.toFixed(1)}% (${st.pass}/${st.total})`);
      });
    }

    await check('BENCH', 'sku210_sub_qwerty_tem >= 93%', () => {
      const sub = bench.classStats['3_substitution']?.sub?.sku210_sub_qwerty_tem;
      assert.ok(sub && sub.total > 0, 'Missing sku210_sub_qwerty_tem stats');
      const rate = pct(sub.pass, sub.total);
      assert.ok(rate >= 93, `qwerty_tem: expected >= 93%, got ${rate.toFixed(1)}% (${sub.pass}/${sub.total})`);
    });

    await check('BENCH', '0 false stock_checks on 11 stop/store/payment typos', () => {
      const probes = [
        'tem vce?', 'tem entrga?', 'tem dinhro?', 'tem crtao?',
        'tem cnvenio?', 'tem horaro?', 'tem enderco?', 'tem disponvel?',
        'tem obrgado?', 'tem prco?', 'tem fots?'
      ];
      const bad = [];
      for (const q of probes) {
        const r = cs.retrieveCatalogForQuery(products, { incomingText: q, maxCount: 35 });
        if (r.isOutOfMenu || r.classification.intent === 'stock_check_candidate') {
          bad.push(`${q} -> isOOM=${r.isOutOfMenu}, intent=${r.classification.intent}, label="${r.classification.extractedItemName}"`);
        }
      }
      assert.strictEqual(bad.length, 0, `False stock_checks detected: ${bad.join('; ')}`);
    });

    await check('BENCH', 'isSuspiciousStockItemLabel rejects typo stop/payment words & allows real items', () => {
      for (const lbl of ['?', '???', 'Dinhro', 'Entrga', 'Cnvenio', 'Obrgado', 'Disponvel', 'Vce', 'Aqueles', 'Linha1\nLinha2']) {
        assert.strictEqual(cs.isSuspiciousStockItemLabel(lbl), true, `Expected suspicious label for "${lbl}"`);
      }
      for (const lbl of ['02 Fardos De Cerveja Eisenbahn', 'Cerveja Sol', 'Agua Rosa', 'Bally']) {
        assert.strictEqual(cs.isSuspiciousStockItemLabel(lbl), false, `Expected allowed label for "${lbl}"`);
      }
    });

    // ------------------------------------------------------------------
    // SECTION 2: All 9 false-positive invariants (#101 & #115)
    // ------------------------------------------------------------------
    console.log('\n--- Section 2: False-Positive Invariants (9 guards) ---');

    await check('INV', '8 in-catalog Damerau-Lev<=1 collision pairs never auto-map', () => {
      const pairs = [
        ['bem', 'sem'], ['coca', 'cola'], ['fanta', 'santa'], ['gin', 'min'],
        ['lata', 'latao'], ['lev', 'leve'], ['min', 'mix'], ['vermelha', 'vermelhas']
      ];
      for (const [a, b] of pairs) {
        assert.strictEqual(tm.isCollisionPair(a, b), true, `isCollisionPair(${a}, ${b}) must be true`);
        assert.strictEqual(tm.fuzzyTokenMatch(a, b), false, `fuzzyTokenMatch(${a}, ${b}) must be false`);
        assert.strictEqual(tm.fuzzyTokenMatch(b, a), false, `fuzzyTokenMatch(${b}, ${a}) must be false`);
        assert.strictEqual(tm.resolveFuzzyToken(a, new Set([b])), null, `resolveFuzzyToken(${a}, {${b}}) must be null`);
        assert.strictEqual(tm.resolveFuzzyToken(b, new Set([a])), null, `resolveFuzzyToken(${b}, {${a}}) must be null`);
      }
    });

    await check('INV', 'polarity & variant separation (com!=sem, lata!=latao, gas!=com gas)', () => {
      assert.strictEqual(tm.fuzzyTokenMatch('com', 'sem'), false);
      const rCom = cs.retrieveCatalogForQuery(products, { incomingText: 'agua com gas', maxCount: 35 });
      const rSem = cs.retrieveCatalogForQuery(products, { incomingText: 'agua sem gas', maxCount: 35 });
      assert.strictEqual(rCom.classification.attributes.wantsComGas, true);
      assert.strictEqual(rCom.classification.attributes.wantsSemGas, false);
      assert.strictEqual(rSem.classification.attributes.wantsSemGas, true);
      assert.strictEqual(rSem.classification.attributes.wantsComGas, false);

      const rLata = cs.retrieveCatalogForQuery(products, { incomingText: 'skol lata', maxCount: 35 });
      const rLatao = cs.retrieveCatalogForQuery(products, { incomingText: 'skol latao', maxCount: 35 });
      assert.strictEqual(rLata.classification.attributes.wantsLata, true);
      assert.strictEqual(rLata.classification.attributes.wantsLatao, false);
      assert.strictEqual(rLatao.classification.attributes.wantsLatao, true);
      assert.strictEqual(rLatao.classification.attributes.wantsLata, false);

      const rGas = cs.retrieveCatalogForQuery(products, { incomingText: 'gas', maxCount: 35 });
      assert.strictEqual(rGas.classification.matchedCategory, 'Gás');
      assert.strictEqual(rGas.classification.attributes.wantsComGas, false);
    });

    await check('INV', 'zero fuzzy on digits/sizes (10l!=20l, 330ml!=350ml, 5l!=15l, 1l!=2l, 269ml!=275ml, p13!=p45)', () => {
      for (const [a, b] of [['10l', '20l'], ['330ml', '350ml'], ['5l', '15l'], ['1l', '2l'], ['269ml', '275ml'], ['p13', 'p45']]) {
        assert.strictEqual(tm.fuzzyTokenMatch(a, b), false, `Sizes ${a} and ${b} must never fuzzy-match`);
        assert.strictEqual(tm.resolveFuzzyToken(a, new Set([b])), null, `resolveFuzzyToken(${a}, {${b}}) must be null`);
      }
      const r10 = cs.retrieveCatalogForQuery(products, { incomingText: 'agua 10l', maxCount: 35 });
      const r20 = cs.retrieveCatalogForQuery(products, { incomingText: 'agua 20l', maxCount: 35 });
      assert.deepStrictEqual(r10.classification.attributes.sizes, ['10l']);
      assert.deepStrictEqual(r20.classification.attributes.sizes, ['20l']);
      assert.ok(r10.candidates.every(p => !/\b20\s*(?:l|lt|litros?)\b/i.test(p.name)), 'agua 10l must not return 20L SKUs');

      const r330 = cs.retrieveCatalogForQuery(products, { incomingText: 'heineken 330ml', maxCount: 35 });
      const r350 = cs.retrieveCatalogForQuery(products, { incomingText: 'heineken 350ml', maxCount: 35 });
      assert.deepStrictEqual(r330.classification.attributes.sizes, ['330ml']);
      assert.deepStrictEqual(r350.classification.attributes.sizes, ['350ml']);
    });

    await check('INV', 'word-boundary guard: copa != copagas', () => {
      const r1 = cs.retrieveCatalogForQuery(products, { incomingText: 'tem copa?', maxCount: 35 });
      assert.strictEqual(r1.isOutOfMenu, true, `Expected "tem copa?" OOM, got ${JSON.stringify(r1.candidates.map(c => c.name))}`);
      assert.ok(!r1.candidates.some(c => /copagas/i.test(c.name)), 'copa must not match COPAGAS');
      const r2 = cs.retrieveCatalogForQuery(products, { incomingText: 'copa 2l', maxCount: 35 });
      assert.ok(!r2.candidates.some(c => /copagas/i.test(c.name)), 'copa 2l must not match COPAGAS');
    });

    await check('INV', 'zero honesty: antarctica zero != SUBZERO (and subzero still matches)', () => {
      assert.strictEqual(cs.hasZeroFlag('ANTARCTICA LATA SUBZERO 350ML'), false);
      const rZero = cs.retrieveCatalogForQuery(products, { incomingText: 'antarctica zero', maxCount: 35 });
      assert.ok(!rZero.candidates.some(c => /subzero/i.test(c.name)), `antarctica zero leaked SUBZERO: ${rZero.candidates.map(c => c.name).join(', ')}`);
      const rSub = cs.retrieveCatalogForQuery(products, { incomingText: 'antarctica subzero', maxCount: 35 });
      assert.ok(rSub.candidates.some(c => /subzero/i.test(c.name)), 'antarctica subzero must still match SUBZERO');
    });

    await check('INV', 'OOM brands & dual-brand exclusions stay isOutOfMenu=true', () => {
      for (const q of ['pepsi', 'corona', 'stella', 'spaten', 'vodka', 'bally', 'cerveja sol', 'guarana schin', 'cerveja petra']) {
        const r = cs.retrieveCatalogForQuery(products, { incomingText: q, maxCount: 35 });
        assert.strictEqual(r.isOutOfMenu, true, `"${q}" must stay isOutOfMenu=true (got isOOM=${r.isOutOfMenu}, top3=${r.candidates.slice(0, 3).map(c => c.name).join(' | ')})`);
      }
    });

    await check('INV', 'in-catalog dual-brands resolve: agua schin, agua petra, skol beats', () => {
      for (const [q, re] of [['agua schin', /schin/i], ['agua petra', /petra/i], ['skol beats', /beats/i]]) {
        const r = cs.retrieveCatalogForQuery(products, { incomingText: q, maxCount: 35 });
        assert.strictEqual(r.isOutOfMenu, false, `"${q}" must resolve in-catalog`);
        assert.ok(r.candidates.some(c => re.test(c.name)), `"${q}" expected match for ${re}, got ${r.candidates.map(c => c.name).join(', ')}`);
      }
    });

    await check('INV', 'short<=3-char & ambiguity abort guards', () => {
      for (const [a, b] of [['ana', 'ama'], ['pia', 'pis'], ['sal', 'sao'], ['cor', 'com']]) {
        assert.strictEqual(tm.fuzzyTokenMatch(a, b), false, `Short tokens ${a}<->${b} must not fuzzy-match`);
      }
      assert.strictEqual(tm.resolveFuzzyToken('fanto', new Set(['fanta', 'fante'])), null, 'Equidistant fanto (fanta/fante) must abort');
      assert.strictEqual(tm.resolveFuzzyToken('sata', new Set(['santa', 'lata'])), null, 'Ambiguous sata must abort');
      assert.strictEqual(tm.resolveFuzzyToken('bata', new Set(['lata', 'bota'])), null, 'Protected/ambiguous bata must abort');
    });

    await check('INV', 'ERP-typo SKUs match clean canonical queries', () => {
      const rConsi = cs.retrieveCatalogForQuery(products, { incomingText: 'consigaz', maxCount: 35 });
      assert.strictEqual(rConsi.isOutOfMenu, false);
      assert.ok(rConsi.candidates.some(c => /consigaz/i.test(c.name)));
      const rHort = cs.retrieveCatalogForQuery(products, { incomingText: 'agua abacaxi hortela', maxCount: 35 });
      assert.strictEqual(rHort.isOutOfMenu, false);
      assert.ok(rHort.candidates.some(c => /hoertela|hortela/i.test(basicNorm(c.name))));
    });

    // ------------------------------------------------------------------
    // SECTION 3: P0 & Real VPS Cases
    // ------------------------------------------------------------------
    console.log('\n--- Section 3: P0 & Real VPS Regression Cases ---');

    await check('P0-CAT', 'Aguaqtube / aguatube / acquatuube -> Aquátuba 20L', () => {
      for (const q of ['Qual Valor da Aguaqtube', 'aguatube 20l', 'acquatuube 20l']) {
        const r = cs.retrieveCatalogForQuery(products, { incomingText: q, maxCount: 35 });
        assert.strictEqual(r.isOutOfMenu, false, `"${q}" must not be OOM`);
        assert.ok(
          r.candidates.some(c => /aquatuba/i.test(basicNorm(c.name)) && /20/.test(c.name)),
          `"${q}" expected Aquátuba 20L, got ${r.candidates.slice(0, 5).map(c => c.name).join(' | ')}`
        );
      }
    });

    await check('P0-CAT', 'água rosa -> Levity 20lt', () => {
      for (const q of ['água rosa', 'agua rosa', 'galao rosa']) {
        const r = cs.retrieveCatalogForQuery(products, { incomingText: q, maxCount: 35 });
        assert.strictEqual(r.isOutOfMenu, false, `"${q}" must not be OOM`);
        assert.ok(
          r.candidates.some(c => /levity/i.test(c.name) && /20/.test(c.name)),
          `"${q}" expected Levity 20lt, got ${r.candidates.slice(0, 5).map(c => c.name).join(' | ')}`
        );
      }
    });

    await check('P0-CAT', 'tem levuty 20lt? & tem geineken? & skol beat senses 269ml & coxa cola', () => {
      const rLev = cs.retrieveCatalogForQuery(products, { incomingText: 'tem levuty 20lt?', maxCount: 35 });
      assert.strictEqual(rLev.isOutOfMenu, false);
      assert.ok(rLev.candidates.some(c => /levity/i.test(c.name) && /20/.test(c.name)));

      const rHnk = cs.retrieveCatalogForQuery(products, { incomingText: 'tem geineken?', maxCount: 35 });
      assert.strictEqual(rHnk.isOutOfMenu, false);
      assert.ok(rHnk.candidates.some(c => /heineken/i.test(c.name)));

      const rBeats = cs.retrieveCatalogForQuery(products, { incomingText: 'skol beat senses 269ml', maxCount: 35 });
      assert.strictEqual(rBeats.isOutOfMenu, false);
      assert.ok(rBeats.candidates.some(c => /senses/i.test(c.name) && /269/.test(c.name)));

      const rCoxaCola = cs.retrieveCatalogForQuery(products, { incomingText: 'tem coxa cola pet 2,5 l?', maxCount: 35 });
      assert.strictEqual(rCoxaCola.isOutOfMenu, false);
      assert.ok(rCoxaCola.candidates.some(c => /coca cola pet 2,5/i.test(c.name)));

      const rCoxaBare = cs.retrieveCatalogForQuery(products, { incomingText: 'tem coxa?', maxCount: 35 });
      assert.strictEqual(rCoxaBare.isOutOfMenu, true, 'Bare "tem coxa?" must stay OOM');
    });

    await check('P0-CAT', 'tem carvo? stays OOM carvao (never hijacked to fardo)', () => {
      const toks = cs.canonicalizeQueryTokens('tem carvo?');
      assert.ok(toks.includes('carvao'), `Expected "carvao" in tokens, got ${JSON.stringify(toks)}`);
      assert.ok(!toks.includes('fardo'), `"tem carvo?" must NEVER rewrite to "fardo": ${JSON.stringify(toks)}`);
      const r = cs.retrieveCatalogForQuery(products, { incomingText: 'tem carvo?', maxCount: 35 });
      assert.strictEqual(r.isOutOfMenu, true, '"tem carvo?" must stay OOM');
    });

    await check('P0-ORD', 'Order #001 "Não é Levitt é acquatuba" replaces Levity with Aquátuba 20L qty 3 = R$ 39,00', async () => {
      const levity = products.find(p => /levity/i.test(p.name) && /20/.test(p.name));
      const aquatuba = products.find(p => /aquatuba/i.test(basicNorm(p.name)) && /20/.test(p.name));
      assert.ok(levity && aquatuba, 'Need Levity 20lt and Aquátuba 20L in catalog');

      const recentOrder = {
        id: 'ord_001',
        orderNumber: 1,
        customerName: 'Maria Antonia',
        customerPhone: '5517999990001',
        status: 'novo',
        paymentMethod: 'A combinar',
        deliveryAddress: 'Rua das Flores, 100',
        items: [{ productId: levity.id, product: levity.name, qty: 3, unitPrice: '18,00', subtotal: 54 }],
        total: 54,
        createdAt: new Date().toISOString()
      };

      const spec = ai.parseOrderReplacementCue('Não é Levitt é acquatuba', recentOrder, products, []);
      assert.ok(spec, 'parseOrderReplacementCue should detect replacement');
      assert.strictEqual(spec.newQty, 3);
      assert.strictEqual(spec.newProduct.id, aquatuba.id);

      // Option B agentic mock: LLM calls manage_open_order(replace_item), receives tool result (R$ 39,00), replies in plain text
      const toolResults = [];
      let llmRound = 0;
      global.fetch = async (_url, opts) => {
        llmRound++;
        const reqBody = JSON.parse(opts.body);
        if (llmRound === 1) {
          return makeMockToolCallResponse([{
            id: 'call_replace_levity',
            name: 'manage_open_order',
            args: {
              action: 'replace_item',
              replaceOldProduct: 'Levity',
              replaceNewProduct: 'acquatuba'
            }
          }]);
        }
        const toolMsg = reqBody.messages.find(m => m.role === 'tool' && m.tool_call_id === 'call_replace_levity');
        assert.ok(toolMsg, 'Expected manage_open_order tool result in round 2');
        const parsedTool = JSON.parse(toolMsg.content);
        toolResults.push(parsedTool);
        return makeMockGroqResponse(
          `Prontinho! Atualizei seu pedido #001: troquei Levity 20lt por 3x ${parsedTool.newItem.product} — Total R$ ${parsedTool.total}.`
        );
      };

      const ws = {
        id: 'ws_order_replace',
        business: { name: 'Top Beer', hours: '08h às 22h', paymentMethods: 'Pix, Dinheiro, Cartão, Convênio' },
        agent: { name: 'Assistente', tone: 'simpático', dontRules: '- Não enviar emojis' },
        apiKeys: { groqKey: 'gsk_offline_mock' },
        products,
        orders: [recentOrder],
        learnedFaq: []
      };

      const out = await ai.generateAssistantReply({
        workspace: ws,
        customerName: 'Maria Antonia',
        customerPhone: '5517999990001',
        incomingText: 'Não é Levitt é acquatuba',
        history: [
          { sender: 'customer', text: 'Quero 3 levity 20lt', timestamp: new Date().toISOString() },
          { sender: 'assistant', text: 'Pedido #001 registrado: 3x Levity 20lt — R$ 54,00.', timestamp: new Date().toISOString() }
        ]
      });

      assert.strictEqual(toolResults.length, 1, 'Expected manage_open_order tool result');
      assert.strictEqual(toolResults[0].ok, true, `Tool failed: ${JSON.stringify(toolResults[0])}`);
      assert.strictEqual(toolResults[0].replaceItems, true);
      const det = out.detectedOrder;
      assert.ok(det, 'Expected detectedOrder on replacement');
      assert.strictEqual(det.isUpdateToOpenOrder, true, 'Expected isUpdateToOpenOrder=true');
      assert.strictEqual(det.replaceItems, true, 'Expected replaceItems=true');
      assert.strictEqual(det.items.length, 1, `Expected 1 replaced item (Levity dropped), got ${JSON.stringify(det.items)}`);
      assert.ok(/aquatuba/i.test(basicNorm(det.items[0].product)) && /20/.test(det.items[0].product), `Expected Aquátuba 20L, got ${det.items[0].product}`);
      assert.ok(!det.items.some(it => /levity/i.test(it.product)), 'Levity must be dropped');
      assert.strictEqual(det.items[0].qty, 3, 'Quantity 3 must be preserved');
      const totalNum = det.items.reduce((s, it) => s + (Number(it.subtotal) || 0), 0);
      assert.strictEqual(totalNum, 39, `Expected total 39, got ${totalNum}`);
      assert.ok(/39[,.]00/.test(out.reply) && !/93[,.]00/.test(out.reply), `Reply should state R$ 39,00 and not R$ 93,00: "${out.reply}"`);
    });

    await check('P0-ORD', 'Repair nudge triggers when LLM lies "não temos Levity" after seeing active SKU (and keeps manage_open_order hint)', async () => {
      const levity = products.find(p => /levity/i.test(p.name) && /20/.test(p.name));
      assert.ok(levity, 'Need Levity 20lt in catalog');
      const recentOrder = {
        id: 'ord_002',
        orderNumber: 2,
        customerName: 'Maria Antonia',
        customerPhone: '5517999990001',
        status: 'novo',
        paymentMethod: 'A combinar',
        deliveryAddress: 'Rua das Flores, 100',
        items: [{ productId: levity.id, product: levity.name, qty: 3, unitPrice: '18,00', subtotal: 54 }],
        total: 54,
        createdAt: new Date().toISOString()
      };
      const ws = {
        id: 'ws_order_repair',
        business: { name: 'Top Beer', hours: '08h às 22h', paymentMethods: 'Pix, Dinheiro, Cartão, Convênio', dontRules: '- Não enviar emojis' },
        apiKeys: { groqKey: 'gsk_offline_mock' },
        products,
        orders: [recentOrder],
        learnedFaq: []
      };

      let round = 0;
      let sawRepairNudge = false;
      let sawOpenOrderHint = false;
      global.fetch = async (_url, opts) => {
        round++;
        const reqBody = JSON.parse(opts.body);
        const sys = reqBody.messages?.[0]?.content || '';
        if (/PEDIDO EM ABERTO/i.test(sys) && /replace_item/i.test(sys)) {
          sawOpenOrderHint = true;
        }
        if (round === 1) {
          return makeMockToolCallResponse([{ id: 'call_s_lev', name: 'search_catalog', args: { query: 'levity 20l' } }]);
        }
        if (round === 2) {
          // Bad LLM forgets manage_open_order and lies that active Levity is unavailable
          return makeMockGroqResponse('Infelizmente não temos Levity 20lt disponível no momento.');
        }
        const lastUser = reqBody.messages[reqBody.messages.length - 1]?.content || '';
        if (/Correção interna obrigatória/i.test(lastUser) && /levity/i.test(lastUser)) {
          sawRepairNudge = true;
        }
        return makeMockGroqResponse('Conferi aqui e temos *Levity 20lt* disponível por *R$ 18,00* sim! Quer manter 3 unidades no pedido #002?');
      };

      const out = await ai.generateAssistantReply({
        workspace: ws,
        customerName: 'Maria Antonia',
        customerPhone: '5517999990001',
        incomingText: 'troca pela levity 20l',
        history: [{ sender: 'customer', text: 'quero 3 aguas 20l', timestamp: new Date().toISOString() }]
      });

      assert.strictEqual(sawOpenOrderHint, true, 'System prompt must expose open-order replace_item hint');
      assert.strictEqual(sawRepairNudge, true, 'Repair nudge must fire when LLM denies active Levity returned by tool');
      assert.strictEqual(round, 3, `Expected 3 calls (tool -> bad text -> repair), got ${round}`);
      assert.ok(/18[,.]00/.test(out.reply) && !/n[aã]o temos/i.test(out.reply), `Unexpected repaired reply: "${out.reply}"`);
    });

    await check('P0-WHISP', 'buildWhisperVocabularyPrompt includes key Top Beer brands & <= 180 est tok', () => {
      const prompt = ai.buildWhisperVocabularyPrompt({ products, businessName: 'Top Beer' });
      const promptNorm = basicNorm(prompt);
      for (const term of ['aquavita', 'vanagua', 'aquatuba', 'ecobier', 'skol beats', 'convenio']) {
        assert.ok(promptNorm.includes(term), `Whisper prompt missing "${term}": "${prompt}"`);
      }
      const toks = estimateTokens(prompt);
      assert.ok(toks <= 180, `Whisper prompt exceeds 180 est tokens: ${toks} (${prompt.length} chars)`);
    });

    await check('P0-FAQ', 'findMatchingLearnedFaq skips poisoned media & fuzzy-matches real FAQs/stock', () => {
      const faqs = [
        { q: 'horario', a: '🎙️ Áudio', kind: 'faq' },
        { q: 'foto da loja', a: '📷 Foto', kind: 'faq' },
        { q: 'entrega no jardim europa?', a: 'Sim, entregamos no Jardim Europa por R$ 5,00!', kind: 'faq' },
        { q: 'horario no feriado?', a: 'No feriado abrimos das 09h às 18h.', kind: 'faq' },
        { q: 'horario', a: 'Abrimos todos os dias das 08h às 22h.', kind: 'faq' },
        { q: 'tem carvao?', itemName: 'Carvão vegetal 3kg', a: 'Sim, temos Carvão vegetal 3kg por R$ 18,00!', kind: 'stock' },
        { q: 'tem gelo em cubo?', itemName: 'Gelo em cubo 5kg', a: 'Sim, temos Gelo em cubo 5kg por R$ 12,00!', kind: 'stock' },
      ];
      assert.strictEqual(ai.isPoisonedLearnedAnswer('🎙️ Áudio'), true);
      assert.strictEqual(ai.isPoisonedLearnedAnswer('📷 Foto'), true);

      const hPlain = ai.findMatchingLearnedFaq(faqs, 'horario');
      assert.ok(hPlain && hPlain.entry.a.includes('08h às 22h'), `Must skip poisoned Audio FAQ, got ${JSON.stringify(hPlain)}`);

      const hJardim = ai.findMatchingLearnedFaq(faqs, 'entrga no jardim europa?');
      assert.ok(hJardim && hJardim.entry.a.includes('Jardim Europa'), `Failed Jardim Europa match: ${JSON.stringify(hJardim)}`);

      const hFeriado = ai.findMatchingLearnedFaq(faqs, 'horaro no feriado?');
      assert.ok(hFeriado && hFeriado.entry.a.includes('09h às 18h'), `Failed feriado match: ${JSON.stringify(hFeriado)}`);

      const hCarvo = ai.findMatchingLearnedFaq(faqs, 'tem carvo?');
      assert.ok(hCarvo && /carvao/i.test(basicNorm(hCarvo.entry.itemName || '')), `Failed carvo match: ${JSON.stringify(hCarvo)}`);

      const hGlo = ai.findMatchingLearnedFaq(faqs, 'tem glo cubo?');
      assert.ok(hGlo && /gelo/i.test(basicNorm(hGlo.entry.itemName || '')), `Failed glo cubo match: ${JSON.stringify(hGlo)}`);

      // Delivery hours must NOT conflate with plain opening hours
      const onlyHours = [{ q: 'horario', a: 'Abrimos das 08h às 22h.', kind: 'faq' }];
      assert.strictEqual(ai.findMatchingLearnedFaq(onlyHours, 'horario de entrega?'), null, 'Must not conflate delivery hours with opening hours');
    });

    await check('P0-MATCH', 'findOrderItemCatalogMatch resolves real order item typos', () => {
      const mHnk = ai.findOrderItemCatalogMatch(products, [], { rawName: 'Heineken lta 350ml' });
      assert.ok(mHnk && /heineken/i.test(mHnk.name) && /lata/i.test(mHnk.name) && /350/.test(mHnk.name), `Heineken lta 350ml -> ${mHnk?.name}`);

      const mCoca = ai.findOrderItemCatalogMatch(products, [], { rawName: 'Coca Cla 2L' });
      assert.ok(mCoca && /coca cola 2l$/i.test(mCoca.name.trim()), `Coca Cla 2L -> ${mCoca?.name}`);

      const mVan = ai.findOrderItemCatalogMatch(products, [], { rawName: 'Vanaga 20L' });
      assert.ok(mVan && /vanagua/i.test(basicNorm(mVan.name)) && /20/.test(mVan.name), `Vanaga 20L -> ${mVan?.name}`);

      const mLev = ai.findOrderItemCatalogMatch(products, [], { rawName: 'Levitt 20lt' });
      assert.ok(mLev && /levity/i.test(mLev.name) && /20/.test(mLev.name), `Levitt 20lt -> ${mLev?.name}`);

      // Aquatba 2L: Top Beer only carries 10L & 20L, so verify size conflict guard blocks false 20L/10L match there,
      // AND verify fuzzy matching resolves "Aquatba 2L" when an Aquátuba 2L SKU actually exists.
      const hasAquatuba2L = products.some(p => /aquatuba/i.test(basicNorm(p.name)) && /\b2\s*l\b/i.test(p.name));
      const mAqTop = ai.findOrderItemCatalogMatch(products, [], { rawName: 'Aquatba 2L' });
      if (hasAquatuba2L) {
        assert.ok(mAqTop && /aquatuba/i.test(basicNorm(mAqTop.name)) && /\b2\s*l\b/i.test(mAqTop.name), `Aquatba 2L -> ${mAqTop?.name}`);
      } else {
        assert.strictEqual(mAqTop, null, `Aquatba 2L must NOT falsely match 10L/20L SKUs (got ${mAqTop?.name})`);
        const with2L = [...products, { id: 'synth_aq_2l', name: 'Aquátuba 2L', category: 'Água & Galão', price: '4,00', active: true }];
        const mAqSynth = ai.findOrderItemCatalogMatch(with2L, [], { rawName: 'Aquatba 2L' });
        assert.ok(mAqSynth && mAqSynth.id === 'synth_aq_2l', `Aquatba 2L with 2L SKU -> ${mAqSynth?.name}`);
      }
    });

    await check('P0-WA', 'parseOwnerStockReply handles negations, uncertainty, unit masks, and price typos', () => {
      for (const q of ['n tenho', 'n temos', 'num tenho', 'nn tenho', 'naum tenho', 'tenho n', 'temos n']) {
        assert.strictEqual(wa.parseOwnerStockReply(q).decision, 'unavailable', `"${q}" must be unavailable`);
      }
      assert.strictEqual(wa.parseOwnerStockReply('n sei se tenho').decision, 'unknown', '"n sei se tenho" must be unknown');

      for (const q of ['sim 10 unds', 'sim 10 pcts', 'sim 2 caixinhas', 'sim 3 fardinhos']) {
        const r = wa.parseOwnerStockReply(q);
        assert.strictEqual(r.decision, 'available', `"${q}" must be available`);
        assert.strictEqual(r.price, '', `"${q}" unit count must NOT become price (got "${r.price}")`);
      }
      for (const [q, expPrice] of [
        ['tenhu 12', '12,00'],
        ['sim, 15', '15,00'],
        ['temos por prço 15', '15,00'],
        ['sim R2,50', '2,50'],
      ]) {
        const r = wa.parseOwnerStockReply(q);
        assert.strictEqual(r.decision, 'available', `"${q}" must be available`);
        assert.strictEqual(r.price, expPrice, `"${q}" expected price "${expPrice}", got "${r.price}"`);
      }
    });

    await check('P0-CONV', 'isConvenioPayment & findMatchingClientForOrder', () => {
      for (const q of [
        'qual o prazo de entrega?',
        'fiz o pix na conta',
        'deposito na conta',
        'quero desmarcar o pedido',
        'pagar no nome do cartao'
      ]) {
        assert.strictEqual(conv.isConvenioPayment(q), false, `isConvenioPayment("${q}") must be false`);
      }
      for (const q of ['convenho', 'conveio', 'fido', 'marca na conta', 'anota ai pro Joao']) {
        assert.strictEqual(conv.isConvenioPayment(q), true, `isConvenioPayment("${q}") must be true`);
      }

      const convWs = {
        clients: [
          { id: 'c1', names: ['João Silva'], phones: ['5517999991111'], convenioActive: true },
          { id: 'c2', names: ['Mario Souza'], phones: ['5517999992222'], convenioActive: true },
        ]
      };
      assert.strictEqual(conv.findMatchingClientForOrder(convWs, { customerName: 'Joao Slva' })?.id, 'c1', 'Joao Slva -> João Silva');
      assert.strictEqual(conv.findMatchingClientForOrder(convWs, { convenioAccountName: 'Joao Slva' })?.id, 'c1', 'convenioAccountName Joao Slva -> João Silva');
      assert.strictEqual(conv.findMatchingClientForOrder(convWs, { customerName: 'Maria' }), null, 'Maria must NOT match Mario');
      assert.strictEqual(conv.findMatchingClientForOrder({ clients: [{ id: 'c2', names: ['Mario'], phones: [] }] }, { customerName: 'Maria' }), null, 'Maria != Mario');
    });

    await check('P0-CLARA', 'isAffirmativeConfirmation negation/shorthand checks', () => {
      assert.strictEqual(isAffirmativeConfirmation('pode n'), false);
      assert.strictEqual(isAffirmativeConfirmation('envia n'), false);
      assert.strictEqual(isAffirmativeConfirmation('okk'), true);
      assert.strictEqual(isAffirmativeConfirmation('confimo'), true);
    });

    await check('P0-CLARA', 'offline "n pausa o bot" does NOT pause', async () => {
      const uid = 'usr_typo_clara_neg';
      env.setWorkspace(uid, {
        id: uid,
        botPaused: false,
        business: { name: 'Top Beer' },
        apiKeys: { groqKey: 'gsk_offline_mock' },
        products,
        conversations: [],
        orders: [],
        clients: []
      });
      global.fetch = async () => { throw new Error('Simulated Groq outage'); };
      let threw = false;
      try {
        await clara.runClaraCoordinator({ userId: uid, question: 'n pausa o bot', currentTab: 'home', history: [] });
      } catch {
        threw = true;
      }
      assert.strictEqual(env.getDb().workspaces[uid].botPaused, false, 'botPaused MUST remain false on "n pausa o bot"');
      assert.ok(threw || env.getDb().workspaces[uid].botPaused === false);
    });

    await check('P0-CLARA', 'fuzzy/phonetic targets hiovanna/iovanna/afael/giovana require confirmation', async () => {
      const uid = 'usr_typo_clara_conf';
      env.setWorkspace(uid, {
        id: uid,
        botPaused: false,
        business: { name: 'Top Beer' },
        apiKeys: { groqKey: 'gsk_offline_mock' },
        whatsapp: { connected: true, status: 'connected' },
        products,
        orders: [],
        clients: [],
        conversations: [
          { id: 'c_gio', customerName: 'Giovanna da Silva', customerPhone: '5517999992222', jid: '5517999992222@s.whatsapp.net', messages: [] },
          { id: 'c_raf', customerName: 'Rafael Costa', customerPhone: '5517999993333', jid: '5517999993333@s.whatsapp.net', messages: [] }
        ]
      });

      const cases = [
        ['hiovanna', 'c_gio', 'Giovanna da Silva'],
        ['iovanna', 'c_gio', 'Giovanna da Silva'],
        ['afael', 'c_raf', 'Rafael Costa'],
        ['giovana', 'c_gio', 'Giovanna da Silva'],
      ];
      for (const [qTarget, expId, expName] of cases) {
        let calls = 0;
        global.fetch = async () => {
          calls++;
          return makeMockGroqResponse({
            analysis: `Enviar mensagem para ${qTarget}`,
            mode: 'delegate_to_bot',
            claraMessageToBot: `Mande msg para ${qTarget}.`,
            botDirective: {
              action: 'send_message',
              targetConvId: '',
              targetQuery: qTarget,
              messageText: 'Oi!'
            }
          });
        };
        const out = await clara.runClaraCoordinator({
          userId: uid,
          question: `manda msg pra ${qTarget} dizendo oi`,
          currentTab: 'chat',
          history: []
        });
        assert.strictEqual(calls, 1, `"${qTarget}" should stop pre-LLM (1 call), got ${calls}`);
        assert.strictEqual(out.pendingClarification, true, `"${qTarget}" must require confirmation`);
        assert.strictEqual(out.executedActions.length, 0, `"${qTarget}" must send nothing`);
        assert.ok(out.answer.includes(expName), `"${qTarget}" confirmation should mention ${expName}, got "${out.answer}"`);
      }
    });

    await check('P0-CLARA', '"cokacola 2l" product lookup & "peddo 12" order lookup', async () => {
      const uid = 'usr_typo_clara_prod_ord';
      const ws = {
        id: uid,
        botPaused: false,
        business: { name: 'Top Beer' },
        apiKeys: { groqKey: 'gsk_offline_mock' },
        products,
        conversations: [],
        clients: [],
        orders: [
          {
            id: 'ord_12',
            orderNumber: 12,
            customerName: 'Carlos Mendes',
            customerPhone: '5517999991212',
            status: 'novo',
            paymentMethod: 'Pix',
            items: [{ product: 'COCA COLA 2L', qty: 1, unitPrice: '12,00' }],
            total: 12,
            createdAt: new Date().toISOString()
          }
        ]
      };
      env.setWorkspace(uid, ws);

      const prodCands = clara.findProductCandidates(ws, 'cokacola 2l');
      assert.ok(prodCands.some(p => /coca cola 2l/i.test(p.name)), `Expected Coca-Cola 2L for "cokacola 2l", got ${prodCands.map(p => p.name).join(' | ')}`);

      let peddoCalls = 0;
      global.fetch = async () => {
        peddoCalls++;
        if (peddoCalls === 1) {
          return makeMockGroqResponse({
            analysis: 'Alterar status do pedido 12',
            mode: 'delegate_to_bot',
            claraMessageToBot: 'Coloque o pedido 12 em preparando.',
            botDirective: {
              action: 'update_order_status',
              targetQuery: 'peddo 12',
              orderStatus: 'preparando'
            }
          });
        }
        return makeMockGroqResponse({
          decision: 'execute',
          replyToClara: 'Pedido #012 atualizado para preparando!'
        });
      };
      await clara.runClaraCoordinator({
        userId: uid,
        question: 'bota o peddo 12 em preparando',
        currentTab: 'orders',
        history: []
      });
      assert.strictEqual(env.getDb().workspaces[uid].orders[0].status, 'preparando', '"peddo 12" should resolve and update order #012');
    });

    await check('P0-STRIP', 'stripInternalProductIds strips ID tags & preserves prose/prices/order IDs', () => {
      assert.strictEqual(tm.stripInternalProductIds('Coca 2L (ID: 12345) — R$ 12,00'), 'Coca 2L — R$ 12,00');
      assert.strictEqual(tm.stripInternalProductIds('Aquavita 20L [ID: abc-99]'), 'Aquavita 20L');
      assert.strictEqual(tm.stripInternalProductIds('Heineken 350ml (id: 9f2a)'), 'Heineken 350ml');
      assert.strictEqual(tm.stripInternalProductIds('Levity 20lt ID: prod_1797968235212_9iw4'), 'Levity 20lt');
      assert.strictEqual(tm.stripInternalProductIds('Pedido ID: 12345 confirmado — R$ 39,00'), 'Pedido ID: 12345 confirmado — R$ 39,00');
    });

    await check('P0-FE', 'public/js/app.js normalizeSearch + matchesSearchTokens (accent-insensitive & phone digits)', () => {
      assert.strictEqual(normalizeSearch('  Água   Guaraná  '), 'agua guarana');
      assert.strictEqual(matchesSearchTokens('Água Aquavita 20 litros', 'agua 20'), true);
      assert.strictEqual(matchesSearchTokens('João Silva', 'joao'), true);
      assert.strictEqual(matchesSearchTokens('Latão 473ML', 'latao'), true);
      assert.strictEqual(matchesSearchTokens('Convênio', 'convenio'), true);
      assert.strictEqual(matchesSearchTokens('Cartão de Crédito', 'cartao'), true);
      assert.strictEqual(matchesSearchTokens(['João Silva', '(17) 98185-8726'], '1798185', ['(17) 98185-8726']), true);
      assert.strictEqual(matchesSearchTokens(['João Silva', '+55 17 98185-8726'], '(17) 98185-8726', ['+55 17 98185-8726']), true);
      assert.strictEqual(matchesSearchTokens(['João Silva', '(17) 98185-8726'], 'joao 98185', ['(17) 98185-8726']), true);
      assert.strictEqual(matchesSearchTokens(['Maria Souza', '(17) 98185-8726'], 'joao 98185', ['(17) 98185-8726']), false);
      assert.strictEqual(matchesSearchTokens(['17', '98185'], '1798185', ['17', '98185']), false);
      assert.strictEqual(matchesSearchTokens(['Heineken 350ml'], '12', []), false);
    });
  } finally {
    global.fetch = origFetch;
    if (origGroqKey === undefined) delete process.env.GROQ_API_KEY;
    else process.env.GROQ_API_KEY = origGroqKey;
    env.restore();
    restoreModuleLoad();
  }

  const passed = results.filter(r => r.ok).length;
  const failed = results.filter(r => !r.ok).length;
  console.log(`\n=== SUMMARY: ${passed}/${results.length} PASS, ${failed} FAIL (bench: ${benchSummaryText}) ===`);
  if (failed > 0) {
    console.log('\nFailed checks:');
    for (const r of results.filter(x => !x.ok)) {
      console.log(`  - [${r.section}] ${r.name}: ${r.error}`);
    }
    process.exit(1);
  }
}

let benchSummaryText = 'pending';
runSuite().catch(err => {
  console.error('Fatal suite error:', err);
  process.exit(1);
});
