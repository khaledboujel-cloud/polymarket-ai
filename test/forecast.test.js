/**
 * AI estimation: the prompt never contains the market price, the JSON answer
 * is validated, cited sources are resolved, and a missing model produces an
 * explicit error (never an invented estimate).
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
  providerLabel: 'Google News',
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

test('parseForecast accepts markdown-wrapped JSON and normalizes fields', () => {
  const parsed = parseForecast(
    'Here is my analysis:\n```json\n{"probability": "62%", "confidence": "70", "summary": "  Sources point to a rise. ", "factors": ["Momentum", "Volatility"], "sources": [1, 2, 2, 9]}\n```',
  );
  assert.equal(parsed.aiProbability, 0.62);
  assert.equal(parsed.confidence, 0.7);
  assert.equal(parsed.rationale, 'Sources point to a rise.');
  assert.deepEqual(parsed.factors, ['Momentum', 'Volatility']);
  assert.deepEqual(parsed.usedSourceIndexes, [1, 2, 9]);
});

test('parseForecast tolerates a fraction and a missing confidence score', () => {
  const parsed = parseForecast('{"probability": 0.35, "summary": "Uncertain."}');
  assert.equal(parsed.aiProbability, 0.35);
  assert.equal(parsed.confidence, null);
});

test('parseForecast rejects unusable answers', () => {
  assert.throws(() => parseForecast('no json'), ForecastParseError);
  assert.throws(() => parseForecast('{"probability": 150, "summary": "x"}'), /Probability/);
  assert.throws(() => parseForecast('{"probability": -3, "summary": "x"}'), /Probability/);
  assert.throws(() => parseForecast('{"probability": 50}'), /Explanation/);
});

test('the prompt never discloses the market price', () => {
  const prompt = buildForecastPrompt(market({ price: 0.41 }), research, { now: new Date('2026-12-20T09:00:00Z') });
  const full = `${prompt.system}\n${prompt.user}`;
  assert.match(full, /Will Bitcoin reach \$100,000 in December\?/);
  assert.match(full, /2026-12-31T23:59:00Z/);
  assert.match(full, /\[1\] Bitcoin flirts with \$98k/);
  assert.match(full, /\[2\] Analysts split/);
  assert.match(full, /2026-12-20/);
  assert.doesNotMatch(full, /0\.41/);
  assert.doesNotMatch(full, /41\s*%/);
  assert.doesNotMatch(full, /market price.*%/i);
  assert.match(prompt.system, /JSON/);
});

test('the prompt handles a non-binary market and the absence of sources', () => {
  const prompt = buildForecastPrompt(
    market({ isYesNo: false, question: 'Spread: Bengals (-3.5)', outcomeLabel: 'Bengals', otherOutcomeLabel: 'Panthers' }),
    { ok: false, sources: [], error: 'network' },
  );
  assert.match(prompt.user, /"Bengals" happens/);
  assert.match(prompt.user, /no source found/i);
});

test('resolveUsedSources maps 1-based indexes and ignores out-of-range entries', () => {
  const used = resolveUsedSources([2, 1, 1, 5], research.sources);
  assert.deepEqual(
    used.map((s) => s.url),
    ['https://example.com/b', 'https://example.com/a'],
  );
  assert.deepEqual(resolveUsedSources([], research.sources), []);
});

test(
  'forecastMarket: a complete, sourced estimate independent of the price',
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
            summary: 'Prices approach the threshold and volumes remain strong.',
            factors: ['Price near threshold', 'High volatility'],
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
    assert.match(calls[0].user, /NEWS SOURCES \(2\)/);
  }),
);

test(
  'forecastMarket retries once if the model returns invalid JSON',
  withLlmEnv(async () => {
    let calls = 0;
    const result = await forecastMarket(market(), {
      deps: {
        researchMarket: async () => research,
        chat: async ({ user }) => {
          calls += 1;
          if (calls === 1) return 'I think around 60%.';
          assert.match(user, /previous answer was invalid/i);
          return '{"probability": 61, "confidence": 55, "summary": "Second valid attempt.", "sources": [2]}';
        },
      },
    });
    assert.equal(calls, 2);
    assert.equal(result.aiProbability, 0.61);
    assert.equal(result.sources[0].url, 'https://example.com/b');
  }),
);

test(
  'forecastMarket fails cleanly after two invalid answers',
  withLlmEnv(async () => {
    let calls = 0;
    await assert.rejects(
      () =>
        forecastMarket(market(), {
          deps: {
            researchMarket: async () => research,
            chat: async () => {
              calls += 1;
              return 'still not JSON';
            },
          },
        }),
      ForecastParseError,
    );
    assert.equal(calls, 2);
  }),
);

test('without a key or local endpoint, no estimate is attempted', async () => {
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
    assert.equal(called, false, 'no model call must go out without configuration');
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test('a local endpoint is considered configured without a key', () => {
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
