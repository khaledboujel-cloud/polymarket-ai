/**
 * Optional LLM client, compatible with any "OpenAI chat completions" API
 * (OpenAI, OpenRouter, Groq, Mistral, DeepSeek, Ollama, LM Studio…).
 *
 * Without configuration, the application remains fully functional: the
 * summary is then built deterministically (see answer.js).
 */
import { postJson } from './http.js';

/**
 * Process-wide switch (--no-llm). It cuts ALL model calls — retrieval rerank
 * as well as answer synthesis — so no path can forget it. Only re-enabled for
 * tests.
 */
let disabled = false;

export function disableLlm(value = true) {
  disabled = Boolean(value);
}

export function llmConfig() {
  const apiKey = process.env.LLM_API_KEY || process.env.OPENAI_API_KEY || '';
  const baseUrl = (process.env.LLM_BASE_URL || 'https://api.openai.com/v1').replace(/\/+$/, '');
  const model = process.env.LLM_MODEL || 'gpt-4o-mini';
  const fallbacks = (process.env.LLM_FALLBACK_MODELS || '')
    .split(',')
    .map((name) => name.trim())
    .filter((name) => name && name !== model);
  const reasoningOff = /^(off|none|false|0)$/i.test((process.env.LLM_REASONING || '').trim());
  const isLocal = /localhost|127\.0\.0\.1|0\.0\.0\.0/.test(baseUrl);
  return {
    apiKey,
    baseUrl,
    model,
    fallbacks,
    reasoningOff,
    enabled: !disabled && (Boolean(apiKey) || isLocal),
    isLocal,
  };
}

export function isLlmEnabled() {
  return llmConfig().enabled;
}

export function describeLlm() {
  const { enabled, model, baseUrl, isLocal } = llmConfig();
  if (!enabled) return 'disabled (deterministic output)';
  return `${model} @ ${isLocal ? baseUrl : new URL(baseUrl).host}`;
}

/**
 * Chat/completions call.
 * @param {{system: string, user: string, history?: {role: 'user'|'assistant', content: string}[],
 *          temperature?: number, maxTokens?: number, timeoutMs?: number}} options
 * @returns {Promise<string>} text content of the first choice
 */
export async function chat({ system, user, history = [], temperature = 0.2, maxTokens = 1400, timeoutMs = 90_000 }) {
  const { apiKey, baseUrl, model, fallbacks, reasoningOff, enabled } = llmConfig();
  if (!enabled) throw new Error('LLM not configured');

  const messages = [{ role: 'system', content: system }];
  for (const turn of Array.isArray(history) ? history : []) {
    if (!turn || (turn.role !== 'user' && turn.role !== 'assistant')) continue;
    if (typeof turn.content !== 'string' || !turn.content) continue;
    messages.push({ role: turn.role, content: turn.content });
  }
  messages.push({ role: 'user', content: user });

  const payload = {
    model,
    temperature,
    max_tokens: maxTokens,
    messages,
  };
  // OpenRouter automatic fallback: `models` tries each model in order if the
  // previous one is unavailable or rate-limited (API accepts at most 3 models).
  if (fallbacks.length) payload.models = [model, ...fallbacks].slice(0, 3);
  // OpenRouter option: turn off reasoning on hybrid models so it does not burn
  // the whole token budget before producing the JSON answer.
  if (reasoningOff) payload.reasoning = { enabled: false };

  const data = await postJson(`${baseUrl}/chat/completions`, payload, {
    timeoutMs,
    headers: apiKey ? { authorization: `Bearer ${apiKey}` } : {},
  });

  const content = data?.choices?.[0]?.message?.content;
  if (typeof content !== 'string' || !content.trim()) {
    throw new Error('Empty LLM response');
  }
  return content.trim();
}

/** Extract a JSON object from an LLM response even when wrapped in text/markdown. */
export function extractJson(text) {
  if (!text) return null;
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1] : text;
  const start = candidate.search(/[[{]/);
  if (start === -1) return null;
  const open = candidate[start];
  const close = open === '{' ? '}' : ']';
  const end = candidate.lastIndexOf(close);
  if (end <= start) return null;
  try {
    return JSON.parse(candidate.slice(start, end + 1));
  } catch {
    return null;
  }
}
