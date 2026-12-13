/**
 * Client LLM optionnel, compatible avec toute API "OpenAI chat completions"
 * (OpenAI, OpenRouter, Groq, Mistral, DeepSeek, Ollama, LM Studio…).
 *
 * Sans configuration, l'application reste pleinement fonctionnelle :
 * la synthèse est alors construite de façon déterministe (cf. answer.js).
 */
import { postJson } from './http.js';

/**
 * Interrupteur unique du processus (--no-llm). Il coupe TOUS les appels
 * modèle — rerank de retrieval comme synthèse de réponse — pour qu'aucun
 * chemin ne puisse l'oublier. Réactivable pour les tests uniquement.
 */
let disabled = false;

export function disableLlm(value = true) {
  disabled = Boolean(value);
}

export function llmConfig() {
  const apiKey = process.env.LLM_API_KEY || process.env.OPENAI_API_KEY || '';
  const baseUrl = (process.env.LLM_BASE_URL || 'https://api.openai.com/v1').replace(/\/+$/, '');
  const model = process.env.LLM_MODEL || 'gpt-4o-mini';
  const isLocal = /localhost|127\.0\.0\.1|0\.0\.0\.0/.test(baseUrl);
  return {
    apiKey,
    baseUrl,
    model,
    enabled: !disabled && (Boolean(apiKey) || isLocal),
    isLocal,
  };
}

export function isLlmEnabled() {
  return llmConfig().enabled;
}

export function describeLlm() {
  const { enabled, model, baseUrl, isLocal } = llmConfig();
  if (!enabled) return 'désactivé (sortie déterministe)';
  return `${model} @ ${isLocal ? baseUrl : new URL(baseUrl).host}`;
}

/**
 * Appel chat/completions.
 * @returns {Promise<string>} contenu texte du premier choix
 */
export async function chat({ system, user, temperature = 0.2, maxTokens = 1400, timeoutMs = 90_000 }) {
  const { apiKey, baseUrl, model, enabled } = llmConfig();
  if (!enabled) throw new Error('LLM non configuré');

  const payload = {
    model,
    temperature,
    max_tokens: maxTokens,
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: user },
    ],
  };

  const data = await postJson(`${baseUrl}/chat/completions`, payload, {
    timeoutMs,
    headers: apiKey ? { authorization: `Bearer ${apiKey}` } : {},
  });

  const content = data?.choices?.[0]?.message?.content;
  if (typeof content !== 'string' || !content.trim()) {
    throw new Error('Réponse LLM vide');
  }
  return content.trim();
}

/** Extrait un objet JSON d'une réponse LLM même entourée de texte/markdown. */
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
