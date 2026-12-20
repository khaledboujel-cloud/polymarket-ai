/**
 * Estimation IA : le prompt ne contient jamais le prix du marché, la réponse
 * JSON est validée, les sources citées sont résolues, et l'absence de modèle
 * produit une erreur explicite (jamais une estimation inventée).
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  ForecastParseError,
  LlmNotConfiguredError,
  buildForecastPrompt,
  forecastMarket,
  llmPublicInfo,
  parseForecast,
  resolveUsedSources,
} from '../src/forecast.js';

function market(overrides = {}) {
  return {
    id: 'm1',
    slug: 'will-bitcoin-reach-100k',
    question: 'Will Bitcoin reach $100,000 in December?',
    isYesNo: true,
    outcomeLabel: 'Yes',
    otherOutcomeLabel: 'No',
    description: 'Resolves YES if Coinbase BTC-USD trades at or above $100,000 before 23:59 ET on Dec 31.',
    endDate: '2026-12-31T23:59:00Z',
    price: 0.41,
    bestBid: 0.4,
    bestAsk: 0.42,
    ...overrides,
  };
}

const research = {
  ok: true,
  provider: 'google',
  providerLabel: 'Google Actualités',
  query: 'Bitcoin reach $100,000 in December',
  sources: [
    { title: 'Bitcoin flirts with $98k', url: 'https://example.com/a', source: 'Wire', publishedAt: '2026-12-19T08:00:00Z' },
    { title: 'Analysts split on year-end target', url: 'https://example.com/b', source: 'Paper', publishedAt: '2026-12-18T08:00:00Z' },
  ],
};

function withLlmEnv(fn) {
  return async () => {
    const saved = {
      LLM_API_KEY: process.env.LLM_API_KEY,
      OPENAI_API_KEY: process.env.OPENAI_API_KEY,
      LLM_BASE_URL: process.env.LLM_BASE_URL,
      LLM_MODEL: process.env.LLM_MODEL,
    };
    process.env.LLM_API_KEY = 'test-key';
    process.env.LLM_BASE_URL = 'https://api.openai.com/v1';
    process.env.LLM_MODEL = 'stub-model';
    try {
      await fn();
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  };
}

test('parseForecast accepte un JSON entouré de markdown et normalise les champs', () => {
  const parsed = parseForecast(
    'Voici mon analyse :\n```json\n{"probability": "62%", "confidence": "70", "summary": "  Les sources pointent vers une hausse. ", "factors": ["Élan", "Volatilité"], "sources": [1, 2, 2, 9]}\n```',
  );
  assert.equal(parsed.aiProbability, 0.62);
  assert.equal(parsed.confidence, 0.7);
  assert.equal(parsed.rationale, 'Les sources pointent vers une hausse.');
  assert.deepEqual(parsed.factors, ['Élan', 'Volatilité']);
  assert.deepEqual(parsed.usedSourceIndexes, [1, 2, 9]);
});

test('parseForecast tolère une fraction et un score de confiance absent', () => {
  const parsed = parseForecast('{"probability": 0.35, "summary": "Incertain."}');
  assert.equal(parsed.aiProbability, 0.35);
  assert.equal(parsed.confidence, null);
});

test('parseForecast rejette les réponses inexploitables', () => {
  assert.throws(() => parseForecast('pas de json'), ForecastParseError);
  assert.throws(() => parseForecast('{"probability": 150, "summary": "x"}'), /Probabilité/);
  assert.throws(() => parseForecast('{"probability": -3, "summary": "x"}'), /Probabilité/);
  assert.throws(() => parseForecast('{"probability": 50}'), /Explication/);
});

test('le prompt ne divulgue jamais le prix du marché', () => {
  const prompt = buildForecastPrompt(market({ price: 0.41 }), research, { now: new Date('2026-12-20T09:00:00Z') });
  const full = `${prompt.system}\n${prompt.user}`;
  assert.match(full, /Will Bitcoin reach \$100,000 in December\?/);
  assert.match(full, /2026-12-31T23:59:00Z/);
  assert.match(full, /\[1\] Bitcoin flirts with \$98k/);
  assert.match(full, /\[2\] Analysts split/);
  assert.match(full, /2026-12-20/);
  assert.doesNotMatch(full, /0\.41/);
  assert.doesNotMatch(full, /41\s*%/);
  assert.doesNotMatch(full, /prix du marché.*%/i);
  assert.match(prompt.system, /JSON/);
});

test('le prompt gère un marché non binaire et l’absence de sources', () => {
  const prompt = buildForecastPrompt(
    market({ isYesNo: false, question: 'Spread: Bengals (-3.5)', outcomeLabel: 'Bengals', otherOutcomeLabel: 'Panthers' }),
    { ok: false, sources: [], error: 'réseau' },
  );
  assert.match(prompt.user, /« Bengals » se réalise/);
  assert.match(prompt.user, /aucune source trouvée/i);
});

test('resolveUsedSources associe les indices 1-based et ignore les hors-bornes', () => {
  const used = resolveUsedSources([2, 1, 1, 5], research.sources);
  assert.deepEqual(
    used.map((s) => s.url),
    ['https://example.com/b', 'https://example.com/a'],
  );
  assert.deepEqual(resolveUsedSources([], research.sources), []);
});

test(
  'forecastMarket : une estimation complète, sourcée et indépendante du prix',
  withLlmEnv(async () => {
    const calls = [];
    const result = await forecastMarket(market(), {
      now: new Date('2026-12-20T09:00:00Z'),
      deps: {
        researchMarket: async () => research,
        chat: async ({ system, user }) => {
          calls.push({ system, user });
          return JSON.stringify({
            probability: 58,
            confidence: 64,
            summary: 'Les cours approchent le seuil et les volumes restent soutenus.',
            factors: ['Cours proche du seuil', 'Volatilité élevée'],
            sources: [1],
          });
        },
      },
    });

    assert.equal(calls.length, 1);
    assert.equal(result.aiProbability, 0.58);
    assert.equal(result.confidence, 0.64);
    assert.equal(result.confidenceReported, true);
    assert.equal(result.sources.length, 1);
    assert.equal(result.sources[0].url, 'https://example.com/a');
    assert.equal(result.model, 'stub-model @ api.openai.com');
    assert.equal(result.research.provider, 'google');
    assert.equal(result.research.count, 2);
    assert.equal(result.research.ok, true);
    assert.match(calls[0].user, /SOURCES D'ACTUALITÉ \(2\)/);
  }),
);

test(
  'forecastMarket retente une fois si le modèle répond un JSON invalide',
  withLlmEnv(async () => {
    let calls = 0;
    const result = await forecastMarket(market(), {
      deps: {
        researchMarket: async () => research,
        chat: async ({ user }) => {
          calls += 1;
          if (calls === 1) return 'Je pense autour de 60 %.';
          assert.match(user, /réponse précédente était invalide/i);
          return '{"probability": 61, "confidence": 55, "summary": "Deuxième essai valide.", "sources": [2]}';
        },
      },
    });
    assert.equal(calls, 2);
    assert.equal(result.aiProbability, 0.61);
    assert.equal(result.sources[0].url, 'https://example.com/b');
  }),
);

test(
  'forecastMarket échoue proprement après deux réponses invalides',
  withLlmEnv(async () => {
    let calls = 0;
    await assert.rejects(
      () =>
        forecastMarket(market(), {
          deps: {
            researchMarket: async () => research,
            chat: async () => {
              calls += 1;
              return 'toujours pas du JSON';
            },
          },
        }),
      ForecastParseError,
    );
    assert.equal(calls, 2);
  }),
);

test('sans clé ni endpoint local, aucune estimation n’est tentée', async () => {
  const saved = {
    LLM_API_KEY: process.env.LLM_API_KEY,
    OPENAI_API_KEY: process.env.OPENAI_API_KEY,
    LLM_BASE_URL: process.env.LLM_BASE_URL,
  };
  delete process.env.LLM_API_KEY;
  delete process.env.OPENAI_API_KEY;
  process.env.LLM_BASE_URL = 'https://api.openai.com/v1';
  try {
    assert.equal(llmPublicInfo().configured, false);
    let called = false;
    await assert.rejects(
      () =>
        forecastMarket(market(), {
          deps: {
            researchMarket: async () => research,
            chat: async () => {
              called = true;
              return '{}';
            },
          },
        }),
      LlmNotConfiguredError,
    );
    assert.equal(called, false, 'aucun appel modèle ne doit partir sans configuration');
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test('un endpoint local est considéré configuré sans clé', () => {
  const saved = { LLM_API_KEY: process.env.LLM_API_KEY, OPENAI_API_KEY: process.env.OPENAI_API_KEY, LLM_BASE_URL: process.env.LLM_BASE_URL };
  delete process.env.LLM_API_KEY;
  delete process.env.OPENAI_API_KEY;
  process.env.LLM_BASE_URL = 'http://127.0.0.1:11434/v1';
  try {
    const info = llmPublicInfo();
    assert.equal(info.configured, true);
    assert.equal(info.isLocal, true);
    assert.equal(info.provider, 'local');
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
