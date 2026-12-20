/**
 * Estimation IA d'un marché.
 *
 * Le modèle ne voit JAMAIS le prix Polymarket : il forme sa propre
 * probabilité à partir de la question, des règles de résolution, de la date
 * et des sources d'actualité fournies. C'est ce qui rend l'écart avec le
 * marché informatif plutôt qu'un simple ancrage sur le prix.
 *
 * La réponse est un JSON strict : probability (0-100), confidence (0-100),
 * summary (français simple), factors, sources (indices des sources citées).
 */
import { chat, extractJson, llmConfig } from './llm.js';
import { researchMarket } from './research.js';

export class LlmNotConfiguredError extends Error {
  constructor(message = 'Aucun modèle de langage configuré (LLM_API_KEY absent).') {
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

/** Informations publiques sur le modèle configuré (jamais la clé). */
export function llmPublicInfo(env = process.env) {
  const apiKey = env.LLM_API_KEY || env.OPENAI_API_KEY || '';
  const baseUrl = (env.LLM_BASE_URL || 'https://api.openai.com/v1').replace(/\/+$/, '');
  const model = env.LLM_MODEL || 'gpt-4o-mini';
  const isLocal = /localhost|127\.0\.0\.1|0\.0\.0\.0/.test(baseUrl);
  let host = baseUrl;
  try {
    host = new URL(baseUrl).host;
  } catch {
    /* baseUrl déjà affichable */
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
  if (value > 0 && value < 1) return value * 100; // tolérance fraction -> %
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
 * Valide et normalise la réponse JSON du modèle.
 * @returns {{aiProbability: number, confidence: number, rationale: string,
 *   factors: string[], usedSourceIndexes: number[]}}
 */
export function parseForecast(text) {
  const data = extractJson(text);
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new ForecastParseError('Réponse du modèle illisible (JSON attendu).', text);
  }
  const rawProbability = data.probability ?? data.probabilite ?? data.probability_pct;
  const probability = clampProbability(rawProbability);
  if (probability === null) {
    throw new ForecastParseError('Probabilité absente ou invalide (0 à 100 attendu).', text);
  }
  const confidenceRaw = clampConfidence(data.confidence ?? data.confiance);
  const confidence = confidenceRaw === null ? null : confidenceRaw;
  const rationale = String(data.summary ?? data.rationale ?? data.explication ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!rationale) {
    throw new ForecastParseError('Explication absente de la réponse du modèle.', text);
  }
  const factors = (Array.isArray(data.factors) ? data.factors : Array.isArray(data.facteurs) ? data.facteurs : [])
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
  const date = source.publishedAt ? source.publishedAt.slice(0, 10) : 'date inconnue';
  return `[${index}] ${source.title}${source.source ? ` — ${source.source}` : ''} (${date})`;
}

export function buildForecastPrompt(market, research, { now = new Date() } = {}) {
  const label = market.isYesNo ? 'OUI' : market.outcomeLabel;
  const other = market.isYesNo ? 'NON' : market.otherOutcomeLabel;
  const rules = String(market.description || market.rulesSnippet || '').replace(/\s+/g, ' ').trim().slice(0, 1600);
  const sources = research.sources || [];
  const today = now.toISOString().slice(0, 10);

  const system = [
    'Tu es un analyste de marchés de prédiction. Tu dois estimer ta PROPRE probabilité qu\'un événement se produise,',
    'de façon indépendante : le prix du marché ne t\'est pas communiqué et tu ne dois pas essayer de le deviner.',
    'Règles absolues :',
    '- Appuie-toi sur les règles de résolution et sur les sources d\'actualité fournies. N\'invente aucun fait, aucun chiffre, aucune source.',
    '- Si les sources sont insuffisantes ou contradictoires, baisse ta confiance (confidence) en conséquence.',
    '- Cite dans "sources" les numéros des sources que tu as réellement utilisées (tableau d\'entiers, ex. [1, 3]).',
    '- "summary" est une explication courte (2 à 3 phrases) en français simple, compréhensible par tous.',
    '- "factors" contient 2 à 4 facteurs clés très courts, en français.',
    '- Aucun conseil financier, aucune mention de pari.',
    '- Réponds UNIQUEMENT par un objet JSON valide, sans texte autour ni bloc markdown, au format exact :',
    '{"probability": <nombre entre 0 et 100>, "confidence": <entier entre 0 et 100>, "summary": "<texte>", "factors": ["<facteur>"], "sources": [<indices>]}',
    '- "probability" est la probabilité que l\'issue demandée se réalise, en pourcentage entre 0 et 100 (pas une fraction).',
    '- "confidence" mesure ta certitude dans cette estimation (0 = hasard total, 100 = certitude quasi totale).',
  ].join('\n');

  const userLines = [
    `DATE DU JOUR : ${today}`,
    `QUESTION DU MARCHÉ : ${market.question}`,
    `ISSUE À ESTIMER : « ${label} » se réalise (l'autre issue est « ${other} »).`,
    market.endDate ? `DATE DE RÉSOLUTION PRÉVUE : ${market.endDate}` : 'DATE DE RÉSOLUTION : inconnue',
    rules ? `RÈGLES DE RÉSOLUTION : ${rules}` : 'RÈGLES DE RÉSOLUTION : non fournies.',
    '',
    sources.length
      ? `SOURCES D'ACTUALITÉ (${sources.length}) :\n${sources.map((source, i) => describeSource(source, i + 1)).join('\n')}`
      : 'SOURCES D\'ACTUALITÉ : aucune source trouvée. Appuie-toi sur tes connaissances générales et baisse ta confiance.',
    '',
    'Donne ton estimation au format JSON demandé.',
  ];

  return { system, user: userLines.join('\n') };
}

/** Associe les indices cités aux sources réellement trouvées. */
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
 * Estime un marché : recherche web puis appel LLM (avec une seconde tentative
 * si la réponse n'est pas un JSON exploitable).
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
        : `${prompt.user}\n\nTa réponse précédente était invalide (${lastError?.message || 'format'}). ` +
          'Réponds uniquement par un objet JSON valide, sans texte ni markdown.';
    try {
      const text = await api.chat({
        system: prompt.system,
        user,
        temperature: 0.2,
        maxTokens: 700,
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
          error: res.ok === false ? res.error || 'recherche indisponible' : null,
        },
        estimatedAt: new Date().toISOString(),
      };
    } catch (err) {
      lastError = err;
      if (!(err instanceof ForecastParseError)) break; // erreur réseau/modèle : inutile d'insister
    }
  }

  throw lastError || new ForecastParseError('Réponse du modèle invalide.');
}

/** Le pipeline IA peut-il tourner ? (clé ou endpoint local) */
export function isAiConfigured() {
  return llmConfig().enabled;
}
