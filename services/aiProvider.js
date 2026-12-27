'use strict';

/**
 * Pure, zero-dependency multi-provider OpenAI-compatible chat adapter.
 * Supports Groq (primary/existing), Google Gemini OpenAI-compat, and OpenAI,
 * with automatic failover, native tool calling, parameter stripping on HTTP 400,
 * Retry-After handling, and safe public summaries without secret leakage.
 */

const GROQ_CHAT_URL = 'https://api.groq.com/openai/v1/chat/completions';
const GEMINI_CHAT_URL = 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions';
const OPENAI_CHAT_URL = 'https://api.openai.com/v1/chat/completions';

const DEFAULT_PROVIDER_ORDER = ['groq', 'gemini', 'openai'];
const DEFAULT_GROQ_MODELS = ['openai/gpt-oss-120b', 'openai/gpt-oss-20b', 'qwen/qwen3.8-27b'];
const DEFAULT_GROQ_VISION_MODELS = ['qwen/qwen3.8-27b'];
const DEFAULT_GEMINI_MODELS = ['gemini-helium', 'gemini-3.5-flash-lite'];
const DEFAULT_OPENAI_MODELS = ['gpt-4o-mini', 'gpt-4.1-mini'];
const DEFAULT_TIMEOUT_MS = 20000;
const DEFAULT_HISTORY_LIMIT = 18;
const DEFAULT_GROQ_MAX_TOKENS_CAP = 2048;
const FALLBACK_TPM_MAX_TOKENS = 800;
const MIN_EFFECTIVE_MAX_TOKENS = 256;

const DEFAULT_MODEL_MAX_TOKENS_CAPS = {
  'qwen/qwen3.8-27b': 800
};

const SUPPORTED_PROVIDERS = new Set(['groq', 'gemini', 'openai']);
const VALID_REASONING_EFFORTS = new Set(['minimal', 'low', 'medium', 'high']);

function parseCsvList(raw, fallback) {
  const s = String(raw || '').trim();
  if (!s) return fallback.slice();
  const seen = new Set();
  const out = [];
  for (const part of s.split(',')) {
    const clean = part.trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out.length > 0 ? out : fallback.slice();
}

function parseProviderOrder(rawOrder = null) {
  const src = rawOrder !== null && rawOrder !== undefined && String(rawOrder).trim() !== ''
    ? rawOrder
    : process.env.AI_PROVIDER_ORDER;
  const list = Array.isArray(src)
    ? src.map(s => String(s || '').trim().toLowerCase())
    : parseCsvList(src, DEFAULT_PROVIDER_ORDER).map(s => s.toLowerCase());
  const seen = new Set();
  const out = [];
  for (const p of list) {
    if (!SUPPORTED_PROVIDERS.has(p) || seen.has(p)) continue;
    seen.add(p);
    out.push(p);
  }
  return out.length > 0 ? out : DEFAULT_PROVIDER_ORDER.slice();
}

function parsePositiveInt(raw, fallback, { min = 1, max = Number.MAX_SAFE_INTEGER } = {}) {
  const n = parseInt(String(raw ?? '').trim(), 10);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(max, Math.max(min, n));
}

function getAiHistoryLimit() {
  return parsePositiveInt(process.env.AI_HISTORY_LIMIT, DEFAULT_HISTORY_LIMIT, { min: 6, max: 40 });
}

function getAiTimeoutMs(overrideMs = null) {
  if (overrideMs !== null && overrideMs !== undefined) {
    return parsePositiveInt(overrideMs, DEFAULT_TIMEOUT_MS, { min: 500, max: 120000 });
  }
  return parsePositiveInt(process.env.AI_TIMEOUT_MS, DEFAULT_TIMEOUT_MS, { min: 500, max: 120000 });
}

function getGroqMaxTokensCap() {
  return parsePositiveInt(process.env.GROQ_MAX_TOKENS_CAP, DEFAULT_GROQ_MAX_TOKENS_CAP, { min: 256, max: 16384 });
}

function resolveGroqKey(workspaceKey = '') {
  const k = String(workspaceKey || '').trim();
  if (k.startsWith('gsk_')) return k;
  return String(process.env.GROQ_API_KEY || '').trim();
}

function normalizeReasoningEffort(raw) {
  const v = String(raw || '').trim().toLowerCase();
  if (VALID_REASONING_EFFORTS.has(v)) return v;
  return 'low';
}

function resolveGeminiReasoningEffort(model, fallbackEffort) {
  const envRaw = String(process.env.GEMINI_REASONING_EFFORT || '').trim().toLowerCase();
  if (VALID_REASONING_EFFORTS.has(envRaw)) {
    if (envRaw === 'minimal' && /^gemini-4-(?:hydrogen|neon|carbon|argon)/i.test(model)) {
      return 'low';
    }
    return envRaw;
  }
  if (/^gemini-(?:helium|3\.5-flash-lite|3\.1-flash-lite)/i.test(model)) {
    return 'minimal';
  }
  if (fallbackEffort === 'minimal' && /^gemini-4-(?:hydrogen|neon|carbon|argon)/i.test(model)) {
    return 'low';
  }
  return VALID_REASONING_EFFORTS.has(fallbackEffort) ? fallbackEffort : 'low';
}

function getGroqVisionModels() {
  return parseCsvList(process.env.GROQ_VISION_MODELS, DEFAULT_GROQ_VISION_MODELS);
}

function getConfiguredProviders({ groqKey = '', providerOrder = null } = {}) {
  const order = parseProviderOrder(providerOrder);
  const providers = [];

  for (const name of order) {
    if (name === 'groq') {
      const apiKey = resolveGroqKey(groqKey);
      if (apiKey) {
        providers.push({
          provider: 'groq',
          apiKey,
          endpoint: GROQ_CHAT_URL,
          models: parseCsvList(process.env.GROQ_MODELS, DEFAULT_GROQ_MODELS)
        });
      }
    } else if (name === 'gemini') {
      const apiKey = String(process.env.GEMINI_API_KEY || '').trim();
      if (apiKey) {
        providers.push({
          provider: 'gemini',
          apiKey,
          endpoint: GEMINI_CHAT_URL,
          models: parseCsvList(process.env.GEMINI_MODELS, DEFAULT_GEMINI_MODELS)
        });
      }
    } else if (name === 'openai') {
      const apiKey = String(process.env.OPENAI_API_KEY || '').trim();
      if (apiKey) {
        providers.push({
          provider: 'openai',
          apiKey,
          endpoint: OPENAI_CHAT_URL,
          models: parseCsvList(process.env.OPENAI_MODELS, DEFAULT_OPENAI_MODELS)
        });
      }
    }
  }

  return providers;
}

/**
 * Safe read-only provider summary for /api/health (zero keys, zero hints).
 */
function getPublicProviderSummary({ groqKey = '', providerOrder = null } = {}) {
  return getConfiguredProviders({ groqKey, providerOrder }).map(p => ({
    provider: p.provider,
    models: p.models.slice()
  }));
}

function extractMessageText(rawContent) {
  if (typeof rawContent === 'string') return rawContent.trim();
  if (Array.isArray(rawContent)) {
    return rawContent
      .map(part => (typeof part === 'string' ? part : (part && typeof part.text === 'string' ? part.text : '')))
      .join('')
      .trim();
  }
  return '';
}

function normalizeToolCalls(rawToolCalls) {
  if (!Array.isArray(rawToolCalls) || rawToolCalls.length === 0) return [];
  const out = [];
  for (let idx = 0; idx < rawToolCalls.length; idx++) {
    const tc = rawToolCalls[idx];
    if (!tc || typeof tc !== 'object') continue;
    const name = String(tc?.function?.name || tc?.name || '').trim();
    if (!name) continue;
    const id = String(tc.id || `call_${idx}_${Date.now()}`);
    let argumentsRaw = '{}';
    if (typeof tc?.function?.arguments === 'string') {
      argumentsRaw = tc.function.arguments;
    } else if (tc?.function?.arguments && typeof tc.function.arguments === 'object') {
      argumentsRaw = JSON.stringify(tc.function.arguments);
    } else if (typeof tc?.arguments === 'string') {
      argumentsRaw = tc.arguments;
    } else if (tc?.arguments && typeof tc.arguments === 'object') {
      argumentsRaw = JSON.stringify(tc.arguments);
    }

    let args = {};
    let parseError = null;
    try {
      const trimmed = argumentsRaw.trim();
      const parsed = trimmed ? JSON.parse(trimmed) : {};
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        args = parsed;
      } else {
        parseError = 'Tool arguments must be a JSON object';
      }
    } catch (err) {
      parseError = err?.message || 'Invalid JSON in tool arguments';
    }

    const normalized = { id, name, argumentsRaw, args };
    if (tc.extra_content !== undefined) normalized.extraContent = tc.extra_content;
    if (parseError) normalized.parseError = parseError;
    out.push(normalized);
  }
  return out;
}

function getModelMaxTokensCap(model, fallbackCap) {
  const key = String(model || '').trim().toLowerCase();
  const modelCap = Object.prototype.hasOwnProperty.call(DEFAULT_MODEL_MAX_TOKENS_CAPS, key)
    ? DEFAULT_MODEL_MAX_TOKENS_CAPS[key]
    : null;
  if (modelCap && Number.isFinite(fallbackCap)) {
    return Math.min(fallbackCap, modelCap);
  }
  return modelCap || fallbackCap;
}

function hasToolHistory(messages) {
  if (!Array.isArray(messages)) return false;
  return messages.some(msg => {
    if (!msg || typeof msg !== 'object') return false;
    return msg.role === 'tool' || 'tool_calls' in msg || 'tool_call_id' in msg;
  });
}

function extractToolCallMeta(tc) {
  const name = String(tc?.function?.name || tc?.name || 'consulta').trim();
  const id = tc?.id ? String(tc.id) : '';
  let rawArgs = '';
  if (typeof tc?.function?.arguments === 'string') {
    rawArgs = tc.function.arguments.trim();
  } else if (tc?.function?.arguments && typeof tc.function.arguments === 'object') {
    rawArgs = JSON.stringify(tc.function.arguments);
  } else if (typeof tc?.arguments === 'string') {
    rawArgs = tc.arguments.trim();
  } else if (tc?.arguments && typeof tc.arguments === 'object') {
    rawArgs = JSON.stringify(tc.arguments);
  }
  return { id, name, rawArgs };
}

function formatToolResultLine(tmsg, callMetaById) {
  const tId = tmsg?.tool_call_id ? String(tmsg.tool_call_id) : '';
  const meta = tId ? callMetaById.get(tId) : null;
  const tName = String(tmsg?.name || meta?.name || 'consulta').trim();
  const tArgs = meta?.rawArgs && meta.rawArgs !== '{}' ? meta.rawArgs : '';
  const tContent = typeof tmsg?.content === 'string'
    ? tmsg.content.trim()
    : JSON.stringify(tmsg?.content ?? '');
  return tArgs
    ? `- ${tName} [consulta: ${tArgs}]: ${tContent}`
    : `- ${tName}: ${tContent}`;
}

/**
 * Convert assistant tool_calls + role:'tool' messages into clean plain-text
 * messages so synthesis calls with omitted tools never send orphan tool roles
 * or provoke models into mimicking tool calls. Preserves all JSON facts.
 */
function flattenToolMessagesForSynthesis(messages) {
  if (!Array.isArray(messages) || !hasToolHistory(messages)) {
    return Array.isArray(messages) ? messages : [];
  }

  const out = [];
  const callMetaById = new Map();
  let i = 0;

  while (i < messages.length) {
    const msg = messages[i];
    if (!msg || typeof msg !== 'object') {
      i++;
      continue;
    }

    const isAssistantWithToolCalls = msg.role === 'assistant' && Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0;
    const isToolMsg = msg.role === 'tool';

    if (!isAssistantWithToolCalls && !isToolMsg) {
      if ('tool_calls' in msg || 'tool_call_id' in msg) {
        const clean = { ...msg };
        delete clean.tool_calls;
        delete clean.tool_call_id;
        out.push(clean);
      } else {
        out.push(msg);
      }
      i++;
      continue;
    }

    if (isAssistantWithToolCalls) {
      const assistantText = extractMessageText(msg.content);
      const callSummaries = [];
      for (const tc of msg.tool_calls) {
        if (!tc || typeof tc !== 'object') continue;
        const meta = extractToolCallMeta(tc);
        if (meta.id) callMetaById.set(meta.id, meta);
        callSummaries.push(
          meta.rawArgs && meta.rawArgs !== '{}'
            ? `${meta.name} [consulta: ${meta.rawArgs}]`
            : meta.name
        );
      }

      if (assistantText) {
        out.push({ role: 'assistant', content: assistantText });
      }

      const resultLines = [];
      let j = i + 1;
      while (j < messages.length && messages[j] && messages[j].role === 'tool') {
        resultLines.push(formatToolResultLine(messages[j], callMetaById));
        j++;
      }

      if (resultLines.length > 0) {
        out.push({
          role: 'system',
          content: `Dados consultados nas ferramentas (use apenas estes fatos exatos na resposta ao cliente; não chame ferramentas):\n${resultLines.join('\n')}`
        });
      } else if (callSummaries.length > 0 && !assistantText) {
        out.push({
          role: 'assistant',
          content: `Consultei os dados solicitados: ${callSummaries.join('; ')}.`
        });
      }

      i = j;
      continue;
    }

    // Orphan role:'tool' message(s) without a preceding assistant tool_calls
    const orphanLines = [];
    let j = i;
    while (j < messages.length && messages[j] && messages[j].role === 'tool') {
      orphanLines.push(formatToolResultLine(messages[j], callMetaById));
      j++;
    }
    if (orphanLines.length > 0) {
      out.push({
        role: 'system',
        content: `Dados consultados nas ferramentas (use apenas estes fatos exatos na resposta ao cliente; não chame ferramentas):\n${orphanLines.join('\n')}`
      });
    }
    i = j;
  }

  return out;
}

function isOtpmError(errBody = '') {
  return /\b(?:otpm|output\s+tokens?\s+per\s+minute)\b/i.test(String(errBody || ''));
}

function parseOtpmLimit(errBody = '') {
  const s = String(errBody || '');
  if (!isOtpmError(s)) return null;
  const m = s.match(/(?:otpm|output\s+tokens?\s+per\s+minute)[^.\n]{0,60}?limit\s*[:=]?\s*([\d,]+)/i)
    || s.match(/\blimit\s*[:=]?\s*([\d,]+)/i);
  if (!m) return null;
  const parsed = parseInt(m[1].replace(/,/g, ''), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function isTpmOrTokenLimitError(errBody = '') {
  return /\b(?:o?tpm|max_tokens|token(?:s)?\s+per\s+minute|request\s+too\s+large|too\s+many\s+tokens|reduce\s+(?:the\s+)?length|limit\s+exceeded)\b/i.test(String(errBody || ''));
}

function isJsonFormatError(errBody = '') {
  return /json_validate_failed|response_format|json_object/i.test(String(errBody || ''));
}

function isReasoningEffortError(errBody = '') {
  return /reasoning_effort|reasoning\s+effort|(?:unknown|unrecognized|unsupported|invalid)[^.\n]{0,30}reasoning/i.test(String(errBody || ''));
}

function isParallelToolCallsError(errBody = '') {
  return /parallel_tool_calls|parallel\s+tool/i.test(String(errBody || ''));
}

function isToolUseFailedError(errBody = '') {
  return /tool_use_failed|failed_generation/i.test(String(errBody || ''));
}

function parseRetryAfterSec(res) {
  try {
    const raw = res?.headers?.get?.('retry-after');
    if (raw === undefined || raw === null || String(raw).trim() === '') return 0;
    const sec = parseFloat(String(raw).trim());
    return Number.isFinite(sec) ? sec : 0;
  } catch (_) {
    return 0;
  }
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function callChatCompletion({
  messages,
  apiKey = '',
  models = null,
  temperature = 0.2,
  maxTokens = 1400,
  jsonMode = false,
  tools = null,
  toolChoice = 'auto',
  omitTools = false,
  parallelToolCalls = true,
  reasoningEffort = null,
  timeoutMs = null,
  providerOrder = null,
  forceJsonWithTools = false
} = {}) {
  const providers = getConfiguredProviders({ groqKey: apiKey, providerOrder });
  if (providers.length === 0) {
    throw new Error('Nenhum provedor de IA configurado no servidor (GROQ_API_KEY / GEMINI_API_KEY / OPENAI_API_KEY).');
  }

  const effectiveTimeoutMs = getAiTimeoutMs(timeoutMs);
  const normalizedToolChoice = typeof toolChoice === 'string'
    ? toolChoice.trim().toLowerCase()
    : toolChoice;
  const isToolChoiceNone = normalizedToolChoice === 'none';
  const shouldOmitTools = Boolean(omitTools) || isToolChoiceNone;
  const hasTools = !shouldOmitTools && Array.isArray(tools) && tools.length > 0;
  const effectiveMessages = hasTools ? messages : flattenToolMessagesForSynthesis(messages);
  const allowJsonMode = Boolean(jsonMode) && (!hasTools || Boolean(forceJsonWithTools));
  const resolvedEffort = normalizeReasoningEffort(
    reasoningEffort !== null && reasoningEffort !== undefined && String(reasoningEffort).trim() !== ''
      ? reasoningEffort
      : process.env.GROQ_REASONING_EFFORT
  );

  let lastErr = null;
  const baseMaxTokens = Math.max(1, parseInt(maxTokens, 10) || 1400);

  for (let pIdx = 0; pIdx < providers.length; pIdx++) {
    const prov = providers[pIdx];
    const modelList = (Array.isArray(models) && models.length > 0 && pIdx === 0 && (prov.provider === 'groq' || providers.length === 1))
      ? models.filter(Boolean)
      : prov.models;
    let providerMaxTokensCap = prov.provider === 'groq' ? getGroqMaxTokensCap() : Math.max(baseMaxTokens, 4096);
    let skipProvider = false;

    for (const model of modelList) {
      if (skipProvider) break;

      let effectiveMaxTokens = Math.min(baseMaxTokens, getModelMaxTokensCap(model, providerMaxTokensCap));
      let useJsonFormat = allowJsonMode;
      let useReasoningEffort = (prov.provider === 'groq' && /gpt-oss/i.test(model))
        || (prov.provider === 'gemini' && /^gemini-(?:4|3|helium)/i.test(model));
      let useParallelToolCalls = hasTools && parallelToolCalls !== false;
      let retried429 = false;
      let retriedNoJsonFormat = false;
      let retriedNoReasoning = false;
      let retriedNoParallel = false;
      let retriedToolUseFailed = false;
      let retriedLowerMaxTokens = false;

      while (true) {
        const controller = new AbortController();
        const timer = setTimeout(
          () => controller.abort(new Error(`${prov.provider} timeout após ${effectiveTimeoutMs}ms`)),
          effectiveTimeoutMs
        );
        try {
          const payload = {
            model,
            messages: effectiveMessages,
            temperature,
            max_tokens: effectiveMaxTokens
          };
          if (useReasoningEffort) {
            payload.reasoning_effort = prov.provider === 'gemini'
              ? resolveGeminiReasoningEffort(model, resolvedEffort)
              : (resolvedEffort === 'minimal' ? 'low' : resolvedEffort);
          }
          if (useJsonFormat) {
            payload.response_format = { type: 'json_object' };
          }
          if (hasTools) {
            payload.tools = tools;
            payload.tool_choice = toolChoice || 'auto';
            if (useParallelToolCalls) {
              payload.parallel_tool_calls = true;
            }
          }

          const res = await fetch(prov.endpoint, {
            method: 'POST',
            headers: {
              'Authorization': `Bearer ${prov.apiKey}`,
              'Content-Type': 'application/json'
            },
            body: JSON.stringify(payload),
            signal: controller.signal
          });

          if (res.ok) {
            const data = await res.json();
            const choice = data?.choices?.[0] || {};
            const rawMessage = choice.message || {};
            const text = extractMessageText(rawMessage.content);
            const toolCalls = shouldOmitTools ? [] : normalizeToolCalls(rawMessage.tool_calls);

            if (text || toolCalls.length > 0) {
              return {
                text,
                toolCalls,
                finishReason: choice.finish_reason || (toolCalls.length > 0 ? 'tool_calls' : 'stop'),
                rawMessage,
                usage: data?.usage || null,
                model,
                provider: prov.provider
              };
            }

            lastErr = new Error(`${prov.provider} retornou resposta vazia (${model}).`);
            break;
          }

          const errBody = await res.text().catch(() => '');
          lastErr = new Error(`${prov.provider} HTTP ${res.status}: ${String(errBody || '').slice(0, 220)}`);

          // Invalid / unauthorized key: fail over immediately to next provider
          if (res.status === 401 || res.status === 403) {
            skipProvider = true;
            break;
          }

          // HTTP 429: retry once if Retry-After <= 3s, else fail over immediately
          if (res.status === 429) {
            const retryAfterSec = parseRetryAfterSec(res);
            const otpmLimit = prov.provider === 'groq' ? parseOtpmLimit(errBody) : null;
            const isTpm = isTpmOrTokenLimitError(errBody);
            if (otpmLimit !== null) {
              const targetCap = Math.max(MIN_EFFECTIVE_MAX_TOKENS, Math.floor(otpmLimit * 0.8));
              if (targetCap < effectiveMaxTokens) {
                effectiveMaxTokens = targetCap;
                retriedLowerMaxTokens = true;
              }
            } else if (isTpm && effectiveMaxTokens > FALLBACK_TPM_MAX_TOKENS) {
              effectiveMaxTokens = FALLBACK_TPM_MAX_TOKENS;
              providerMaxTokensCap = FALLBACK_TPM_MAX_TOKENS;
              retriedLowerMaxTokens = true;
            }
            if (!retried429 && retryAfterSec <= 3) {
              retried429 = true;
              const waitMs = Math.max(800, Math.min(3000, Math.round(retryAfterSec * 1000) || 1200));
              await sleep(waitMs);
              continue;
            }
            break;
          }

          // HTTP 400/413 token/TPM limit: downgrade cap to 800 and retry once
          if ((res.status === 400 || res.status === 413) && isTpmOrTokenLimitError(errBody) && effectiveMaxTokens > FALLBACK_TPM_MAX_TOKENS && !retriedLowerMaxTokens) {
            effectiveMaxTokens = FALLBACK_TPM_MAX_TOKENS;
            providerMaxTokensCap = FALLBACK_TPM_MAX_TOKENS;
            retriedLowerMaxTokens = true;
            continue;
          }

          // HTTP 400 parameter/format stripping retries
          if (res.status === 400) {
            if (!hasTools && isToolUseFailedError(errBody)) {
              break;
            }
            if (useJsonFormat && isJsonFormatError(errBody) && !retriedNoJsonFormat) {
              useJsonFormat = false;
              retriedNoJsonFormat = true;
              continue;
            }
            if (useReasoningEffort && isReasoningEffortError(errBody) && !retriedNoReasoning) {
              useReasoningEffort = false;
              retriedNoReasoning = true;
              continue;
            }
            if (useParallelToolCalls && isParallelToolCallsError(errBody) && !retriedNoParallel) {
              useParallelToolCalls = false;
              retriedNoParallel = true;
              continue;
            }
            if (hasTools && isToolUseFailedError(errBody) && !retriedToolUseFailed) {
              retriedToolUseFailed = true;
              if (useParallelToolCalls) {
                useParallelToolCalls = false;
                retriedNoParallel = true;
              }
              continue;
            }
          }

          // 5xx or other non-retryable HTTP errors: fail over to next model/provider
          break;
        } catch (err) {
          lastErr = err;
          break;
        } finally {
          clearTimeout(timer);
        }
      }
    }
  }

  throw lastErr || new Error('Não foi possível obter resposta de nenhum provedor de IA.');
}

module.exports = {
  GROQ_CHAT_URL,
  GEMINI_CHAT_URL,
  OPENAI_CHAT_URL,
  DEFAULT_PROVIDER_ORDER,
  DEFAULT_GROQ_MODELS,
  DEFAULT_GROQ_VISION_MODELS,
  DEFAULT_GEMINI_MODELS,
  DEFAULT_OPENAI_MODELS,
  DEFAULT_MODEL_MAX_TOKENS_CAPS,
  getAiHistoryLimit,
  getGroqVisionModels,
  resolveGroqKey,
  getConfiguredProviders,
  getPublicProviderSummary,
  flattenToolMessagesForSynthesis,
  callChatCompletion
};
