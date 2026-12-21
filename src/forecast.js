/**
 * AI market forecast.
 *
 * The model NEVER sees the Polymarket price: it forms its own probability
 * from the question, resolution rules, date and provided news sources. That
 * is what makes the gap with the market informative rather than a mere anchor
 * on the price.
 *
 * The answer is strict JSON: probability (0-100), confidence (0-100),
 * summary (plain English), factors, sources (indexes of cited sources).
 */
import { chat, extractJson, llmConfig } from './llm.js';
import { researchMarket } from './research.js';

export class LlmNotConfiguredError extends Error {
  constructor(message = 'No language model configured (LLM_API_KEY missing).') {
    super(message);
    this.name = 'LlmNotConfiguredError';
    this.code = 'LLM_NOT_CONFIGURED';
  }
}

export class ForecastParseError extends Error {
  constructor(message, raw = null) {
    super(message);
    this.name = 'ForecastParseError';
    this.code = 'FORECAST_PARSE';
    this.raw = raw;
  }
}

/** Public information about the configured model (never the key). */
export function llmPublicInfo(env = process.env) {
  const apiKey = env.LLM_API_KEY || env.OPENAI_API_KEY || '';
  const baseUrl = (env.LLM_BASE_URL || 'https://api.openai.com/v1').replace(/\/+$/, '');
  const model = env.LLM_MODEL || 'gpt-4o-mini';
  const isLocal = /localhost|127\.0\.0\.1|0\.0\.0\.0/.test(baseUrl);
  let host = baseUrl;
  try {
    host = new URL(baseUrl).host;
  } catch {
    /* baseUrl is already displayable */
  }
  return {
    configured: Boolean(apiKey) || isLocal,
    model,
    baseUrl: isLocal ? baseUrl : host,
    provider: isLocal ? 'local' : host,
    isLocal,
    label: `${model} @ ${isLocal ? baseUrl : host}`,
  };
}

function clampProbability(value) {
  if (typeof value === 'string') {
    const cleaned = value.replace('%', '').replace(',', '.').trim();
    value = cleaned === '' ? NaN : Number(cleaned);
  }
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  if (value > 0 && value < 1) return value * 100; // tolerate fraction → %
  if (value < 0 || value > 100) return null;
  return value;
}

function clampConfidence(value) {
  if (typeof value === 'string') value = value.replace('%', '').replace(',', '.').trim();
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  if (n < 0 || n > 100) return null;
  return n;
}

/**
 * Validate and normalize the model's JSON response.
 * @returns {{aiProbability: number, confidence: number, rationale: string,
 *   factors: string[], usedSourceIndexes: number[]}}
 */
export function parseForecast(text) {
  const data = extractJson(text);
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new ForecastParseError('Model response unreadable (JSON expected).', text);
  }
  const rawProbability = data.probability ?? data.probability_pct;
  const probability = clampProbability(rawProbability);
  if (probability === null) {
    throw new ForecastParseError('Probability missing or invalid (0 to 100 expected).', text);
  }
  const confidenceRaw = clampConfidence(data.confidence);
  const confidence = confidenceRaw === null ? null : confidenceRaw;
  const rationale = String(data.summary ?? data.rationale ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!rationale) {
    throw new ForecastParseError('Explanation missing from model response.', text);
  }
  const factors = (Array.isArray(data.factors) ? data.factors : [])
    .map((f) => String(f).trim())
    .filter(Boolean)
    .slice(0, 5);
  const usedSourceIndexes = (Array.isArray(data.sources) ? data.sources : [])
    .map((s) => (typeof s === 'number' ? s : Number.parseInt(String(s), 10)))
    .filter((n) => Number.isInteger(n) && n >= 1 && n <= 50);

  return {
    aiProbability: Math.round((probability / 100) * 10_000) / 10_000,
    confidence: confidence === null ? null : Math.round((confidence / 100) * 10_000) / 10_000,
    rationale: rationale.slice(0, 1200),
    factors,
    usedSourceIndexes: [...new Set(usedSourceIndexes)],
  };
}

function describeSource(source, index) {
  const date = source.publishedAt ? source.publishedAt.slice(0, 10) : 'unknown date';
  return `[${index}] ${source.title}${source.source ? ` — ${source.source}` : ''} (${date})`;
}

export function buildForecastPrompt(market, research, { now = new Date() } = {}) {
  const label = market.isYesNo ? 'YES' : market.outcomeLabel;
  const other = market.isYesNo ? 'NO' : market.otherOutcomeLabel;
  const rules = String(market.description || market.rulesSnippet || '').replace(/\s+/g, ' ').trim().slice(0, 1600);
  const sources = research.sources || [];
  const today = now.toISOString().slice(0, 10);

  const system = [
    'You are a prediction-market analyst. You must estimate your OWN probability that an event occurs,',
    'independently: the market price is not given to you and you must not try to guess it.',
    'Absolute rules:',
    '- Rely on the resolution rules and on the provided news sources. Do not invent any fact, figure, or source.',
    '- If sources are insufficient or contradictory, lower your confidence accordingly.',
    '- In "sources", cite the numbers of the sources you actually used (array of integers, e.g. [1, 3]).',
    '- "summary" is a short explanation (2 to 3 sentences) in plain English, understandable by anyone.',
    '- "factors" contains 2 to 4 very short key factors, in English.',
    '- No financial advice, no mention of betting.',
    '- Answer ONLY with a valid JSON object, with no surrounding text or markdown block, in this exact format:',
    '{"probability": <number between 0 and 100>, "confidence": <integer between 0 and 100>, "summary": "<text>", "factors": ["<factor>"], "sources": [<indexes>]}',
    '- "probability" is the probability that the requested outcome occurs, as a percentage between 0 and 100 (not a fraction).',
    '- "confidence" measures your certainty in this estimate (0 = complete chance, 100 = near certainty).',
  ].join('\n');

  const userLines = [
    `TODAY'S DATE: ${today}`,
    `MARKET QUESTION: ${market.question}`,
    `OUTCOME TO ESTIMATE: "${label}" happens (the other outcome is "${other}").`,
    market.endDate ? `EXPECTED RESOLUTION DATE: ${market.endDate}` : 'RESOLUTION DATE: unknown',
    rules ? `RESOLUTION RULES: ${rules}` : 'RESOLUTION RULES: not provided.',
    '',
    sources.length
      ? `NEWS SOURCES (${sources.length}):\n${sources.map((source, i) => describeSource(source, i + 1)).join('\n')}`
      : 'NEWS SOURCES: no source found. Rely on your general knowledge and lower your confidence.',
    '',
    'Give your estimate in the requested JSON format.',
  ];

  return { system, user: userLines.join('\n') };
}

/** Resolve cited indexes to the sources actually found. */
export function resolveUsedSources(indexes, sources) {
  const out = [];
  const seen = new Set();
  for (const index of indexes) {
    const source = sources[index - 1];
    if (!source || seen.has(source.url)) continue;
    seen.add(source.url);
    out.push({
      title: source.title,
      url: source.url,
      source: source.source || null,
      publishedAt: source.publishedAt || null,
    });
  }
  return out.slice(0, 6);
}

/**
 * Forecast a market: web research then LLM call (with a second attempt if the
 * answer is not usable JSON).
 */
export async function forecastMarket(market, { now = new Date(), deps = {}, research = null, maxAttempts = 2 } = {}) {
  const info = llmPublicInfo();
  if (!info.configured) throw new LlmNotConfiguredError();

  const api = { chat, researchMarket, ...deps };
  const res = research || (await api.researchMarket(market));
  const prompt = buildForecastPrompt(market, res, { now });
  let lastError = null;

  for (let attempt = 0; attempt < Math.max(1, maxAttempts); attempt += 1) {
    const user =
      attempt === 0
        ? prompt.user
        : `${prompt.user}\n\nYour previous answer was invalid (${lastError?.message || 'format'}). ` +
          'Answer only with a valid JSON object, with no text or markdown.';
    try {
      const text = await api.chat({
        system: prompt.system,
        user,
        temperature: 0.2,
        // Margin for reasoning models used as fallback: reasoning tokens count
        // toward max_tokens before the JSON answer.
        maxTokens: 1200,
        timeoutMs: 90_000,
      });
      const parsed = parseForecast(text);
      const usedSources = resolveUsedSources(parsed.usedSourceIndexes, res.sources || []);
      return {
        aiProbability: parsed.aiProbability,
        confidence: parsed.confidence ?? 0.5,
        confidenceReported: parsed.confidence !== null,
        rationale: parsed.rationale,
        factors: parsed.factors,
        sources: usedSources,
        model: info.label,
        research: {
          provider: res.provider,
          providerLabel: res.providerLabel,
          query: res.query,
          count: (res.sources || []).length,
          ok: res.ok !== false,
          error: res.ok === false ? res.error || 'search unavailable' : null,
        },
        estimatedAt: new Date().toISOString(),
      };
    } catch (err) {
      lastError = err;
      if (!(err instanceof ForecastParseError)) break; // network/model error: no point retrying
    }
  }

  throw lastError || new ForecastParseError('Invalid model response.');
}

/** Can the AI pipeline run? (key or local endpoint) */
export function isAiConfigured() {
  return llmConfig().enabled;
}
