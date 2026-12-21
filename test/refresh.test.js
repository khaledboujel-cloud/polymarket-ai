/**
 * Refresh pipeline: market cache, budgeted AI cycle, alerts, resolutions
 * and recovery after failure. No network access (stubbed deps).
 */
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  isAiDue,
  marketsFile,
  readMarketsCache,
  readStatus,
  runRefresh,
  selectAiCandidates,
  statusFile,
} from '../src/refresh.js';
import { alertsFile, readAlerts } from '../src/alerts.js';
import { appendPrediction, ledgerFile, readLedger } from '../src/ledger.js';
import { scorePredictions } from '../src/scoring.js';

const NOW = Date.parse('2026-12-20T12:00:00Z');
const NOW_SEC = NOW / 1000;

function tempDir() {
  const dir = mkdtempSync(path.join(tmpdir(), 'pm-refresh-'));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function rawMarket(overrides = {}) {
  return {
    id: '101',
    question: 'Will X happen?',
    slug: 'will-x',
    active: true,
    closed: false,
    acceptingOrders: true,
    outcomes: '["Yes","No"]',
    outcomePrices: '["0.4","0.6"]',
    clobTokenIds: '["tok-yes","tok-no"]',
    endDate: '2027-06-01T00:00:00Z',
    volume24hr: 50_000,
    volume1wk: 200_000,
    liquidityNum: 30_000,
    description: 'Resolves YES if X happens before the deadline.',
    ...overrides,
  };
}

function historyFixture({ endPrice = 0.4 } = {}) {
  return {
    points: [
      { t: NOW_SEC - 50 * 3600, p: 0.2 },
      { t: NOW_SEC - 25 * 3600, p: 0.25 },
      { t: NOW_SEC, p: endPrice },
    ],
    interval: '1w',
  };
}

function makeDeps({ mid = 0.4, chat = null, research = null, resolution = null, failCategories = false } = {}) {
  const calls = { chat: 0, research: 0, history: 0, resolution: 0 };
  const event = {
    id: 'e1',
    title: 'Event 1',
    slug: 'event-1',
    markets: [rawMarket()],
  };
  const deps = {
    calls,
    markets: {
      fetchCategoryEvents: async (tag) => {
        if (failCategories) throw new Error('Gamma down');
        return tag === 'politics' ? [event] : [];
      },
      fetchBook: async () => ({
        bids: [{ price: mid - 0.01, size: 500 }],
        asks: [{ price: mid + 0.01, size: 500 }],
        bestBid: mid - 0.01,
        bestAsk: mid + 0.01,
        mid,
        lastTrade: mid,
      }),
      fetchMidpoint: async () => mid,
      fetchPriceHistory: async () => {
        calls.history += 1;
        return historyFixture({ endPrice: mid });
      },
    },
    fetchMarketResolution: async (marketId, outcomeIndex) => {
      calls.resolution += 1;
      if (resolution) return resolution(marketId, outcomeIndex);
      return { closed: false, resolved: false };
    },
    chat: async () => {
      calls.chat += 1;
      if (chat) return chat();
      return JSON.stringify({
        probability: 62,
        confidence: 70,
        summary: 'Recent news supports this outcome.',
        factors: ['Factor A', 'Factor B'],
        sources: [1],
      });
    },
    researchMarket: async () => {
      calls.research += 1;
      if (research) return research();
      return {
        ok: true,
        provider: 'google',
        providerLabel: 'Google News',
        query: 'X happen',
        sources: [
          { title: 'Article one', url: 'https://example.com/1', source: 'Wire', publishedAt: null },
          { title: 'Article two', url: 'https://example.com/2', source: 'Wire', publishedAt: null },
        ],
        fetchedAt: new Date(NOW).toISOString(),
      };
    },
  };
  return deps;
}

function withLlmEnv(configured, fn) {
  return async () => {
    const saved = {
      LLM_API_KEY: process.env.LLM_API_KEY,
      OPENAI_API_KEY: process.env.OPENAI_API_KEY,
      LLM_BASE_URL: process.env.LLM_BASE_URL,
      LLM_MODEL: process.env.LLM_MODEL,
    };
    if (configured) {
      process.env.LLM_API_KEY = 'test-key';
      process.env.LLM_BASE_URL = 'https://api.openai.com/v1';
      process.env.LLM_MODEL = 'stub-model';
    } else {
      delete process.env.LLM_API_KEY;
      delete process.env.OPENAI_API_KEY;
      process.env.LLM_BASE_URL = 'https://api.openai.com/v1';
    }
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

test('data-only cycle: cache, move alerts, no AI call', withLlmEnv(true, async () => {
  const { dir, cleanup } = tempDir();
  try {
    const deps = makeDeps();
    const summary = await runRefresh({ dir, mode: 'data', now: NOW, deps });

    assert.equal(summary.ok, true);
    assert.equal(summary.markets, 1);
    assert.equal(summary.predictions, 0);
    assert.equal(summary.alerts, 1, '24h change of +15 pts → alert');
    assert.equal(deps.calls.chat, 0);
    assert.equal(deps.calls.research, 0);

    const cache = readMarketsCache(dir);
    assert.equal(cache.markets.length, 1);
    assert.equal(cache.markets[0].price, 0.4);
    assert.equal(cache.markets[0].priceSource, 'clob-book');
    assert.ok(cache.markets[0].history.points.length >= 3);
    assert.equal(cache.markets[0].change24hBasis, '24h');

    const alerts = readAlerts(alertsFile(dir));
    assert.equal(alerts.length, 1);
    assert.equal(alerts[0].type, 'move');
    assert.match(alerts[0].text, /in 24h/);

    assert.equal(existsSync(ledgerFile(dir)), false, 'no prediction without an AI cycle');
    const status = readStatus(dir);
    assert.equal(status.ok, true);
    assert.equal(status.ai.skipped, 'data-only cycle');
    assert.equal(status.llm.configured, true);
    assert.equal(existsSync(marketsFile(dir)), true);
    assert.equal(existsSync(statusFile(dir)), true);

    // Second pass: recent history is reused (no new call).
    const again = await runRefresh({ dir, mode: 'data', now: NOW + 2 * 60_000, deps });
    assert.equal(again.ok, true);
    assert.equal(deps.calls.history, 1);
  } finally {
    cleanup();
  }
}));

test('queued refresh waits for the in-flight cycle instead of sharing it', withLlmEnv(true, async () => {
  const { dir, cleanup } = tempDir();
  try {
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const deps = makeDeps();
    const original = deps.markets.fetchCategoryEvents;
    let first = true;
    deps.markets.fetchCategoryEvents = async (tag) => {
      if (first) {
        first = false;
        await gate;
      }
      return original(tag);
    };

    const dataCycle = runRefresh({ dir, mode: 'data', now: NOW, deps });
    const aiCycle = runRefresh({ dir, mode: 'ai', now: NOW, deps, queue: true });
    await new Promise((resolve) => setTimeout(resolve, 15));
    assert.equal(deps.calls.chat, 0, 'the queued cycle has not started yet');

    release();
    const [dataSummary, aiSummary] = await Promise.all([dataCycle, aiCycle]);
    assert.equal(dataSummary.predictions, 0);
    assert.equal(aiSummary.predictions, 1);
    assert.equal(deps.calls.chat, 1);
  } finally {
    cleanup();
  }
}));

test('AI cycle: chained, sourced prediction, alerts, then budget respected', withLlmEnv(true, async () => {
  const { dir, cleanup } = tempDir();
  try {
    const deps = makeDeps();
    const first = await runRefresh({ dir, mode: 'ai', now: NOW, deps });

    assert.equal(first.predictions, 1);
    assert.equal(first.ai.estimatedThisRun, 1);
    assert.equal(first.ai.lastRunAt, new Date(NOW).toISOString());
    assert.equal(deps.calls.research, 1);
    assert.equal(deps.calls.chat, 1);

    const ledger = readLedger(ledgerFile(dir));
    assert.equal(ledger.integrity.valid, true);
    assert.equal(ledger.predictions.length, 1);
    const p = ledger.predictions[0];
    assert.equal(p.marketId, '101');
    assert.equal(p.marketSlug, 'will-x');
    assert.equal(p.marketProbability, 0.4);
    assert.equal(p.aiProbability, 0.62);
    assert.equal(p.edge, 0.22);
    assert.equal(p.confidence, 0.7);
    assert.equal(p.model, 'stub-model @ api.openai.com');
    assert.equal(p.sources.length, 1);
    assert.equal(p.sources[0].url, 'https://example.com/1');
    assert.equal(p.research.provider, 'google');
    assert.equal(p.research.count, 2);
    assert.equal(p.marketEndDate, '2027-06-01T00:00:00Z');
    assert.equal(p.snapshot.outcomeIndex, 0);
    assert.equal(p.createdAt, new Date(NOW).toISOString());

    const alerts = readAlerts(alertsFile(dir));
    assert.equal(alerts.filter((a) => a.type === 'edge').length, 1);
    assert.equal(alerts.filter((a) => a.type === 'move').length, 1);

    // Immediate rerun: fresh prediction and unchanged price → no new AI call.
    const second = await runRefresh({ dir, mode: 'ai', now: NOW + 5 * 60_000, deps });
    assert.equal(second.predictions, 0);
    assert.equal(second.ai.candidatesThisRun, 0);
    assert.equal(deps.calls.chat, 1);
    assert.equal(readLedger(ledgerFile(dir)).predictions.length, 1);

    // The price moves by 15 pts: the market becomes eligible again despite the interval.
    const movedDeps = makeDeps({ mid: 0.55 });
    const third = await runRefresh({ dir, mode: 'ai', now: NOW + 10 * 60_000, deps: movedDeps });
    assert.equal(third.predictions, 1);
    assert.equal(movedDeps.calls.chat, 1);
    const entries = readLedger(ledgerFile(dir)).predictions;
    assert.equal(entries.length, 2);
    assert.equal(entries[1].marketProbability, 0.55);
    assert.equal(entries[1].edge, 0.07);
    assert.equal(readLedger(ledgerFile(dir)).integrity.valid, true);
  } finally {
    cleanup();
  }
}));

test('a tampered ledger is repaired on the next cycle without blocking appends', withLlmEnv(true, async () => {
  const { dir, cleanup } = tempDir();
  try {
    await runRefresh({ dir, mode: 'ai', now: NOW, deps: makeDeps() });
    const lines = readFileSync(ledgerFile(dir), 'utf8').trim().split('\n');
    lines[0] = lines[0].replace('"aiProbability":0.62', '"aiProbability":0.95');
    writeFileSync(ledgerFile(dir), `${lines.join('\n')}\n`);
    assert.equal(readLedger(ledgerFile(dir)).integrity.valid, false);

    const summary = await runRefresh({
      dir,
      mode: 'ai',
      now: NOW + 10 * 60_000,
      deps: makeDeps({ mid: 0.55 }),
    });
    assert.equal(summary.ok, true);
    assert.equal(summary.predictions, 1);

    const ledger = readLedger(ledgerFile(dir));
    assert.equal(ledger.integrity.valid, true);
    assert.equal(ledger.integrity.recoveries, 1);
    assert.equal(ledger.predictions.length, 1, 'the tampered prediction stays excluded');
    assert.equal(ledger.predictions[0].marketProbability, 0.55);
    assert.equal(ledger.recoveries[0].kind, 'broken-chain');
    assert.equal(ledger.recoveries[0].brokenAt, 0);
    assert.ok(existsSync(path.join(dir, ledger.recoveries[0].quarantineFile)));
  } finally {
    cleanup();
  }
}));

test('AI not configured: nothing is invented, status says so', withLlmEnv(false, async () => {
  const { dir, cleanup } = tempDir();
  try {
    const deps = makeDeps();
    const summary = await runRefresh({ dir, mode: 'ai', now: NOW, deps });
    assert.equal(summary.predictions, 0);
    assert.equal(summary.ai.configured, false);
    assert.match(summary.ai.skipped, /not configured/i);
    assert.equal(deps.calls.chat, 0);
    assert.equal(deps.calls.research, 0);
    assert.equal(existsSync(ledgerFile(dir)), false);

    const status = readStatus(dir);
    assert.equal(status.ai.configured, false);
    assert.match(status.ai.skipped, /LLM_API_KEY/);
  } finally {
    cleanup();
  }
}));

test('Gamma resolutions are recorded in the ledger and scored', withLlmEnv(false, async () => {
  const { dir, cleanup } = tempDir();
  try {
    appendPrediction(
      {
        marketId: 'res-old',
        marketSlug: 'old-market',
        question: 'Will old market resolve?',
        marketProbability: 0.5,
        aiProbability: 0.8,
        confidence: 0.6,
        rationale: 'Prediction before the deadline.',
        marketEndDate: new Date(NOW - 3_600_000).toISOString(),
        createdAt: new Date(NOW - 2 * 86_400_000).toISOString(),
        snapshot: { outcomeIndex: 0 },
      },
      { file: ledgerFile(dir) },
    );

    const deps = makeDeps({
      resolution: (marketId, outcomeIndex) => {
        assert.equal(marketId, 'res-old');
        assert.equal(outcomeIndex, 0);
        return {
          closed: true,
          resolved: true,
          outcome: 1,
          outcomeLabel: 'Yes',
          observedPrice: 1,
          closedTime: '2026-12-20 10:00:00+00',
        };
      },
    });
    const summary = await runRefresh({ dir, mode: 'data', now: NOW, deps });
    assert.equal(summary.resolutions, 1);
    assert.ok(deps.calls.resolution >= 1);

    const ledger = readLedger(ledgerFile(dir));
    assert.equal(ledger.integrity.valid, true);
    assert.equal(ledger.resolutions.length, 1);
    assert.equal(ledger.resolutions[0].marketId, 'res-old');
    assert.equal(ledger.resolutions[0].outcome, 1);

    const { summary: scores } = scorePredictions(ledger.predictions, ledger.resolutions);
    assert.equal(scores.resolved, 1);
    assert.ok(Math.abs(scores.aiBrier - 0.04) < 1e-9);
    assert.ok(Math.abs(scores.marketBrier - 0.25) < 1e-9);

    // Rerun: the already recorded resolution is not duplicated.
    await runRefresh({ dir, mode: 'data', now: NOW + 60_000, deps });
    assert.equal(readLedger(ledgerFile(dir)).resolutions.length, 1);
  } finally {
    cleanup();
  }
}));

test('total Gamma outage: the previous cache survives and status is in error', withLlmEnv(false, async () => {
  const { dir, cleanup } = tempDir();
  try {
    await runRefresh({ dir, mode: 'data', now: NOW, deps: makeDeps() });
    const before = readFileSync(marketsFile(dir), 'utf8');

    await assert.rejects(
      () => runRefresh({ dir, mode: 'data', now: NOW + 60_000, deps: makeDeps({ failCategories: true }) }),
      /Gamma down/,
    );
    assert.equal(readFileSync(marketsFile(dir), 'utf8'), before, 'the cache stays intact');
    const status = readStatus(dir);
    assert.equal(status.ok, false);
    assert.equal(status.lastError.scope, 'markets');
    assert.match(status.lastError.message, /Gamma down/);
  } finally {
    cleanup();
  }
}));

test('isAiDue: cadence respected unless forced', () => {
  const last = new Date(NOW).toISOString();
  assert.equal(isAiDue({ lastAiRunAt: null, now: NOW, intervalMinutes: 120 }), true);
  assert.equal(isAiDue({ lastAiRunAt: last, now: NOW + 30 * 60_000, intervalMinutes: 120 }), false);
  assert.equal(isAiDue({ lastAiRunAt: last, now: NOW + 121 * 60_000, intervalMinutes: 120 }), true);
  assert.equal(isAiDue({ lastAiRunAt: last, now: NOW + 1000, mode: 'ai', intervalMinutes: 120 }), true);
  assert.equal(isAiDue({ lastAiRunAt: last, now: NOW + 1000, forceAi: true, intervalMinutes: 120 }), true);
  assert.equal(isAiDue({ lastAiRunAt: null, now: NOW, mode: 'data', intervalMinutes: 120 }), false);
});

test('selectAiCandidates: coverage first, freshness next, only option', () => {
  const markets = [
    { id: 'a', slug: 'a', price: 0.5, volume24h: 100, endDate: '2027-01-01T00:00:00Z' },
    { id: 'b', slug: 'b', price: 0.5, volume24h: 900, endDate: '2027-01-01T00:00:00Z' },
    { id: 'c', slug: 'c', price: 0.7, volume24h: 500, endDate: '2027-01-01T00:00:00Z' },
    { id: 'd', slug: 'd', price: 0.5, volume24h: 50, endDate: '2026-12-19T00:00:00Z' }, // expired
  ];
  const predictions = [
    { marketId: 'c', createdAt: new Date(NOW - 10 * 60_000).toISOString(), marketProbability: 0.7 },
  ];
  const picked = selectAiCandidates({
    markets,
    predictions,
    now: NOW,
    maxPerCycle: 2,
    minIntervalMinutes: 90,
    moveThreshold: 0.07,
  });
  assert.deepEqual(picked.map((m) => m.id), ['b', 'a'], 'never estimated first, sorted by volume; c is fresh and still');

  const only = selectAiCandidates({
    markets,
    predictions,
    now: NOW,
    maxPerCycle: 2,
    minIntervalMinutes: 90,
    moveThreshold: 0.07,
    only: ['c'],
  });
  assert.deepEqual(only.map((m) => m.id), ['c'], 'only ignores freshness');
});
