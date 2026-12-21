/**
 * Dashboard web surface: served pages, read-only API, status accuracy
 * when AI is not configured, and ledger integrity.
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

import { createServer } from '../src/server.js';
import { alertsFile, } from '../src/alerts.js';
import { appendPrediction, appendResolution, ledgerFile } from '../src/ledger.js';
import { marketsFile, statusFile } from '../src/refresh.js';

const NOW = '2026-12-20T09:00:00.000Z';

const savedEnv = {
  LLM_API_KEY: process.env.LLM_API_KEY,
  OPENAI_API_KEY: process.env.OPENAI_API_KEY,
  LLM_BASE_URL: process.env.LLM_BASE_URL,
};
delete process.env.LLM_API_KEY;
delete process.env.OPENAI_API_KEY;
process.env.LLM_BASE_URL = 'https://api.openai.com/v1';

after(() => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

function seedDir() {
  const dir = mkdtempSync(path.join(tmpdir(), 'pm-api-'));
  mkdirSync(path.join(dir, 'cache'), { recursive: true });

  const m1 = {
    id: '101',
    slug: 'will-x',
    url: 'https://polymarket.com/market/will-x',
    question: 'Will X happen?',
    eventTitle: 'Event X',
    category: { slug: 'politics', label: 'Politics', tag: 'politics' },
    outcomeLabel: 'Yes',
    otherOutcomeLabel: 'No',
    isYesNo: true,
    outcomeIndex: 0,
    price: 0.42,
    priceSource: 'clob-book',
    gammaPrice: 0.42,
    bestBid: 0.41,
    bestAsk: 0.43,
    spread: 0.02,
    lastTrade: 0.42,
    volume24h: 50_000,
    volumeTotal: 100_000,
    liquidity: 20_000,
    change24h: 0.02,
    change24hBasis: '24h',
    change24hSpanHours: 24.1,
    change1w: 0.05,
    endDate: '2027-01-01T00:00:00Z',
    startDate: null,
    description: 'Complete rules for market X.',
    rulesSnippet: 'Complete rules for market X.',
    resolutionSource: 'https://example.com/source',
    negRisk: false,
    tags: ['politics'],
    updatedAt: NOW,
    enrichedAt: NOW,
    history: {
      interval: '1w',
      from: '2026-12-13T09:00:00Z',
      to: NOW,
      points: [
        { t: 1_797_690_000, p: 0.4 },
        { t: 1_797_720_000, p: 0.42 },
      ],
      firstPrice: 0.4,
      lastPrice: 0.42,
      delta: 0.02,
      min: { t: 1_797_690_000, p: 0.4 },
      max: { t: 1_797_720_000, p: 0.42 },
    },
    book: {
      updatedAt: NOW,
      bids: [{ price: 0.41, size: 100 }],
      asks: [{ price: 0.43, size: 50 }],
      bestBid: 0.41,
      bestAsk: 0.43,
      lastTrade: 0.42,
    },
  };
  const m2 = {
    ...m1,
    id: '202',
    slug: 'will-btc',
    url: 'https://polymarket.com/market/will-btc',
    question: 'Will BTC moon?',
    category: { slug: 'crypto', label: 'Crypto', tag: 'crypto' },
    price: 0.2,
    history: null,
    book: null,
  };

  writeFileSync(
    marketsFile(dir),
    JSON.stringify({
      updatedAt: NOW,
      fetchedAt: NOW,
      markets: [m1, m2],
      categories: [
        { slug: 'politics', label: 'Politics', tag: 'politics', count: 1 },
        { slug: 'crypto', label: 'Crypto', tag: 'crypto', count: 1 },
      ],
      errors: [],
    }),
  );
  writeFileSync(
    statusFile(dir),
    JSON.stringify({
      ok: true,
      lastRefreshAt: NOW,
      nextRefreshAt: '2026-12-20T09:10:00.000Z',
      lastError: null,
      lastRun: { mode: 'auto', newPredictions: 0, resolutionsRecorded: 0, alertsCreated: 0 },
      ai: { configured: false, lastRunAt: null, lastError: null, skipped: 'AI not configured' },
    }),
  );
  writeFileSync(
    alertsFile(dir),
    JSON.stringify([
      {
        id: 'al1',
        type: 'move',
        marketId: '101',
        marketSlug: 'will-x',
        question: 'Will X happen?',
        createdAt: NOW,
        text: 'The market moved by +10 pts.',
      },
    ]),
  );

  appendPrediction(
    {
      marketId: '101',
      marketSlug: 'will-x',
      question: 'Will X happen?',
      isYesNo: true,
      outcomeLabel: 'Yes',
      otherOutcomeLabel: 'No',
      category: { slug: 'politics', label: 'Politics' },
      marketProbability: 0.42,
      aiProbability: 0.62,
      confidence: 0.7,
      rationale: 'Because the facts point that way.',
      factors: ['Fact A'],
      sources: [{ title: 'Source A', url: 'https://example.com/a', source: 'Wire', publishedAt: null }],
      model: 'stub @ local',
      research: { provider: 'google', providerLabel: 'Google News', query: 'X happen', count: 1, ok: true },
      marketEndDate: '2027-01-01T00:00:00Z',
      createdAt: '2026-12-20T08:00:00.000Z',
      snapshot: { price: 0.42, outcomeIndex: 0 },
    },
    { file: ledgerFile(dir) },
  );
  appendPrediction(
    {
      marketId: '303',
      marketSlug: 'old-market',
      question: 'Will old market resolve?',
      isYesNo: true,
      outcomeLabel: 'Yes',
      marketProbability: 0.5,
      aiProbability: 0.8,
      confidence: 0.6,
      rationale: 'Past prediction.',
      marketEndDate: '2026-12-10T00:00:00Z',
      createdAt: '2026-12-01T00:00:00.000Z',
      snapshot: { price: 0.5, outcomeIndex: 0 },
    },
    { file: ledgerFile(dir) },
  );
  appendResolution(
    {
      marketId: '303',
      marketSlug: 'old-market',
      question: 'Will old market resolve?',
      outcome: 1,
      outcomeLabel: 'Yes',
      observedPrice: 1,
      marketEndDate: '2026-12-10T00:00:00Z',
    },
    { file: ledgerFile(dir), now: new Date('2026-12-11T00:00:00.000Z') },
  );

  return dir;
}

async function withServer(dir, run, options = {}) {
  const server = createServer({ dir, ...options });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    await run(base);
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
}

/** Stubbed refresh dependencies: one tracked market, no network. */
function aiRefreshDeps({ gate = null } = {}) {
  const event = {
    id: 'e1',
    title: 'Event X',
    slug: 'event-x',
    markets: [
      {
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
      },
    ],
  };
  const nowSec = Math.floor(Date.now() / 1000);
  return {
    markets: {
      fetchCategoryEvents: async (tag) => {
        if (gate) await gate;
        return tag === 'politics' ? [event] : [];
      },
      fetchBook: async () => ({
        bids: [{ price: 0.39, size: 500 }],
        asks: [{ price: 0.41, size: 500 }],
        bestBid: 0.39,
        bestAsk: 0.41,
        mid: 0.4,
        lastTrade: 0.4,
      }),
      fetchMidpoint: async () => 0.4,
      fetchPriceHistory: async () => ({
        points: [
          { t: nowSec - 50 * 3600, p: 0.2 },
          { t: nowSec - 25 * 3600, p: 0.25 },
          { t: nowSec, p: 0.4 },
        ],
        interval: '1w',
      }),
    },
    fetchMarketResolution: async () => ({ closed: false, resolved: false }),
    chat: async () =>
      JSON.stringify({
        probability: 62,
        confidence: 70,
        summary: 'Recent news supports this outcome.',
        factors: ['Factor A', 'Factor B'],
        sources: [1],
      }),
    researchMarket: async () => ({
      ok: true,
      provider: 'google',
      providerLabel: 'Google News',
      query: 'X happen',
      sources: [
        { title: 'Article one', url: 'https://example.com/1', source: 'Wire', publishedAt: null },
        { title: 'Article two', url: 'https://example.com/2', source: 'Wire', publishedAt: null },
      ],
      fetchedAt: new Date().toISOString(),
    }),
  };
}

async function waitForAiJob(base, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const status = await (await fetch(`${base}/api/status`)).json();
    if (status.aiJob && status.aiJob.status !== 'running') return status.aiJob;
    if (Date.now() > deadline) throw new Error('The AI job did not finish in time.');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

test('pages, assets and SPA routes are served with security headers', async () => {
  const dir = seedDir();
  try {
    await withServer(dir, async (base) => {
      const home = await fetch(`${base}/`);
      assert.equal(home.status, 200);
      assert.match(home.headers.get('content-type'), /text\/html; charset=utf-8/);
      assert.match(home.headers.get('content-security-policy'), /default-src 'self'/);
      const html = await home.text();
      assert.match(html, /Polymarket Predict/);
      assert.match(html, /This is not financial advice/);
      assert.match(html, /href="\/app.css"/);
      assert.match(html, /href="\/chat" data-nav="\/chat"/);

      for (const spaPath of ['/chat', '/markets', '/history', '/alerts', '/methodology', '/market/will-x']) {
        const res = await fetch(`${base}${spaPath}`);
        assert.equal(res.status, 200, spaPath);
        assert.match(await res.text(), /<main id="app"/);
      }

      const css = await fetch(`${base}/app.css`);
      assert.equal(css.status, 200);
      assert.match(css.headers.get('content-type'), /text\/css/);
      const js = await fetch(`${base}/app.js`);
      assert.equal(js.status, 200);
      assert.match(js.headers.get('content-type'), /javascript/);

      const legacy = await fetch(`${base}/ask`);
      assert.equal(legacy.status, 200);
      assert.match(await legacy.text(), /Ask a prediction question/);
      assert.equal((await fetch(`${base}/ask/sequence.js`)).status, 200);

      assert.equal((await fetch(`${base}/nope`)).status, 404);
      assert.equal((await fetch(`${base}/api/nope`)).status, 404);
      assert.equal((await fetch(`${base}/api/markets/unknown-slug`)).status, 404);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the API is read-only: no write method is accepted', async () => {
  const dir = seedDir();
  const before = readFileSync(ledgerFile(dir), 'utf8');
  try {
    await withServer(dir, async (base) => {
      for (const [method, url] of [
        ['POST', '/api/markets'],
        ['PUT', '/api/markets/will-x'],
        ['DELETE', '/api/history'],
        ['PATCH', '/api/alerts'],
        ['POST', '/api/status'],
      ]) {
        const res = await fetch(`${base}${url}`, { method });
        assert.equal(res.status, 405, `${method} ${url}`);
        const body = await res.json();
        assert.equal(body.ok, false);
        assert.match(body.error, /read-only|not allowed/i);
      }
    });
    assert.equal(readFileSync(ledgerFile(dir), 'utf8'), before, 'the ledger was not modified');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('/api/status exposes the real state, including the absence of AI', async () => {
  const dir = seedDir();
  try {
    await withServer(dir, async (base) => {
      const res = await fetch(`${base}/api/status`);
      assert.equal(res.status, 200);
      const data = await res.json();
      assert.equal(data.ok, true);
      assert.equal(data.aiConfigured, false);
      assert.match(data.aiNotice, /LLM_API_KEY/);
      assert.equal(data.ready, true);
      assert.equal(data.marketsCount, 2);
      assert.equal(data.alertsCount, 1);
      assert.equal(data.ledger.valid, true);
      assert.equal(data.ledger.predictions, 2);
      assert.equal(data.ledger.resolutions, 1);
      assert.equal(data.ledger.recoveries, 0);
      assert.equal(data.settings.refreshMinutes, 10);
      assert.equal(data.lastError, null);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('/api/markets lists markets with their latest prediction and filters', async () => {
  const dir = seedDir();
  try {
    await withServer(dir, async (base) => {
      const all = await (await fetch(`${base}/api/markets`)).json();
      assert.equal(all.markets.length, 2);
      assert.equal(all.llm.configured, false);
      const x = all.markets.find((m) => m.id === '101');
      assert.equal(x.prediction.aiProbability, 0.62);
      assert.equal(x.prediction.marketProbability, 0.42);
      assert.equal(x.prediction.edge, 0.2);
      assert.equal(x.prediction.sources.length, 1);
      assert.equal(x.predictionsCount, 1);
      assert.equal(x.history.points.length, 2);
      assert.ok(x.book);

      const btc = all.markets.find((m) => m.id === '202');
      assert.equal(btc.prediction, null);

      const crypto = await (await fetch(`${base}/api/markets?category=crypto`)).json();
      assert.deepEqual(crypto.markets.map((m) => m.id), ['202']);

      const search = await (await fetch(`${base}/api/markets?q=btc`)).json();
      assert.deepEqual(search.markets.map((m) => m.id), ['202']);

      const none = await (await fetch(`${base}/api/markets?category=politics&q=btc`)).json();
      assert.equal(none.markets.length, 0);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('/api/markets/:slug details a tracked market or a closed ledger market', async () => {
  const dir = seedDir();
  try {
    await withServer(dir, async (base) => {
      const res = await fetch(`${base}/api/markets/will-x`);
      assert.equal(res.status, 200);
      const data = await res.json();
      assert.equal(data.market.slug, 'will-x');
      assert.equal(data.market.description, 'Complete rules for market X.');
      assert.equal(data.fromLedgerOnly, false);
      assert.equal(data.predictions.length, 1);
      assert.equal(data.predictions[0].status, 'pending');
      assert.equal(data.predictions[0].rationale, 'Because the facts point that way.');
      assert.equal(data.resolution, null);

      // Resolved market, absent from the cache but present in the ledger.
      const old = await (await fetch(`${base}/api/markets/old-market`)).json();
      assert.equal(old.fromLedgerOnly, true);
      assert.equal(old.market.question, 'Will old market resolve?');
      assert.equal(old.predictions.length, 1);
      assert.equal(old.predictions[0].status, 'resolved');
      assert.equal(old.predictions[0].outcome, 1);
      assert.ok(Math.abs(old.predictions[0].aiBrier - 0.04) < 1e-9);
      assert.equal(old.resolution.outcome, 1);
      assert.equal(old.resolution.source, 'gamma');
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('/api/history exposes Brier, calibration and journal from the verified ledger', async () => {
  const dir = seedDir();
  try {
    await withServer(dir, async (base) => {
      const data = await (await fetch(`${base}/api/history`)).json();
      assert.equal(data.integrity.valid, true);
      assert.equal(data.integrity.predictions, 2);
      assert.equal(data.integrity.resolutions, 1);
      assert.equal(data.stats.total, 2);
      assert.equal(data.stats.resolved, 1);
      assert.equal(data.stats.pending, 1);
      assert.ok(Math.abs(data.stats.aiBrier - 0.04) < 1e-9);
      assert.ok(Math.abs(data.stats.marketBrier - 0.25) < 1e-9);
      assert.ok(Math.abs(data.stats.brierDelta - -0.21) < 1e-9);
      assert.equal(data.stats.calibration.length, 10);
      assert.equal(data.stats.aiWins, 1);

      assert.equal(data.predictions.length, 2);
      assert.equal(data.predictions[0].marketSlug, 'will-x', 'most recent first');
      assert.equal(data.predictions[0].status, 'pending');
      assert.equal(data.predictions[1].status, 'resolved');
      assert.equal(data.predictions[1].aiBrier, 0.04);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('/api/history reports a tampered ledger and uses only the intact prefix', async () => {
  const dir = seedDir();
  try {
    const lines = readFileSync(ledgerFile(dir), 'utf8').trim().split('\n');
    lines[0] = lines[0].replace('"aiProbability":0.62', '"aiProbability":0.95');
    writeFileSync(ledgerFile(dir), `${lines.join('\n')}\n`);
    await withServer(dir, async (base) => {
      const data = await (await fetch(`${base}/api/history`)).json();
      assert.equal(data.integrity.valid, false);
      assert.equal(data.integrity.brokenAt, 0);
      assert.equal(data.integrity.verifiedEntries, 0);
      assert.equal(data.stats.total, 0);
      assert.equal(data.stats.aiBrier, null);
      assert.equal(data.predictions.length, 0);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('/api/alerts returns alerts and active thresholds', async () => {
  const dir = seedDir();
  try {
    await withServer(dir, async (base) => {
      const data = await (await fetch(`${base}/api/alerts`)).json();
      assert.equal(data.alerts.length, 1);
      assert.equal(data.alerts[0].type, 'move');
      assert.equal(data.thresholds.movePoints, 0.08);
      assert.equal(data.thresholds.edgePoints, 0.15);
      assert.equal(data.thresholds.minConfidence, 0.5);
      assert.equal(data.thresholds.cooldownHours, 6);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('POST /api/ai/estimate validates its input and reports unconfigured AI', async () => {
  const dir = seedDir();
  try {
    await withServer(dir, async (base) => {
      const url = `${base}/api/ai/estimate`;
      const post = (body, headers = { 'content-type': 'application/json' }) =>
        fetch(url, { method: 'POST', headers, body: typeof body === 'string' ? body : JSON.stringify(body) });

      const notAllowed = await fetch(url);
      assert.equal(notAllowed.status, 405);
      assert.match((await notAllowed.json()).error, /POST/i);

      const wrongType = await post({}, { 'content-type': 'text/plain' });
      assert.equal(wrongType.status, 415);
      assert.match((await wrongType.json()).error, /Content-Type/i);

      const badJson = await post('{not json');
      assert.equal(badJson.status, 400);
      assert.match((await badJson.json()).error, /JSON/i);

      const badSlug = await post({ slug: 42 });
      assert.equal(badSlug.status, 400);
      assert.match((await badSlug.json()).error, /market identifier/i);

      const unknown = await post({ slug: 'nope' });
      assert.equal(unknown.status, 404);
      assert.match((await unknown.json()).error, /Unknown tracked market/i);

      const single = await post({ slug: 'will-x' });
      assert.equal(single.status, 503);
      assert.match((await single.json()).error, /LLM_API_KEY/);

      const batch = await post({});
      assert.equal(batch.status, 503);
      assert.match((await batch.json()).error, /LLM_API_KEY/);

      const status = await (await fetch(`${base}/api/status`)).json();
      assert.equal(status.aiJob, null, 'a refused request never starts a job');
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('POST /api/ai/estimate runs an on-demand forecast in the background and chains it', async () => {
  const dir = seedDir();
  const saved = {
    LLM_API_KEY: process.env.LLM_API_KEY,
    OPENAI_API_KEY: process.env.OPENAI_API_KEY,
    LLM_BASE_URL: process.env.LLM_BASE_URL,
    LLM_MODEL: process.env.LLM_MODEL,
  };
  process.env.LLM_API_KEY = 'test-key';
  delete process.env.OPENAI_API_KEY;
  process.env.LLM_BASE_URL = 'https://api.openai.com/v1';
  process.env.LLM_MODEL = 'stub-model';

  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  try {
    await withServer(
      dir,
      async (base) => {
        const url = `${base}/api/ai/estimate`;
        const post = (body) =>
          fetch(url, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
          });

        const res = await post({ slug: 'will-x' });
        assert.equal(res.status, 202);
        const started = await res.json();
        assert.equal(started.ok, true);
        assert.equal(started.job.slug, 'will-x');
        assert.equal(started.job.status, 'running');

        const conflict = await post({ slug: 'will-x' });
        assert.equal(conflict.status, 409);
        const conflictBody = await conflict.json();
        assert.equal(conflictBody.ok, false);
        assert.equal(conflictBody.job.id, started.job.id);
        assert.match(conflictBody.error, /already running/i);

        const pending = await (await fetch(`${base}/api/status`)).json();
        assert.equal(pending.aiJob.status, 'running');
        assert.equal(pending.aiJob.slug, 'will-x');

        release();
        const job = await waitForAiJob(base);
        assert.equal(job.status, 'done');
        assert.equal(job.estimated, 1);
        assert.equal(job.error, null);
        assert.ok(job.finishedAt);

        const detail = await (await fetch(`${base}/api/markets/will-x`)).json();
        assert.equal(detail.predictions.length, 2, 'the estimate is appended to the ledger');
        const added = detail.predictions.find((p) => p.rationale === 'Recent news supports this outcome.');
        assert.ok(added, 'the on-demand prediction is visible');
        assert.equal(added.aiProbability, 0.62);
        assert.equal(added.marketProbability, 0.4);
        assert.equal(added.marketSlug, 'will-x');

        const history = await (await fetch(`${base}/api/history`)).json();
        assert.equal(history.integrity.valid, true);
        assert.equal(history.integrity.predictions, 3);

        // A batch request (no slug) estimates the next due markets; here the
        // only tracked market was just estimated, so there is no candidate.
        const batchRes = await post({});
        assert.equal(batchRes.status, 202);
        const batchStarted = await batchRes.json();
        assert.equal(batchStarted.job.slug, null);
        const batchJob = await waitForAiJob(base);
        assert.equal(batchJob.status, 'done');
        assert.equal(batchJob.estimated, 0);
        assert.match(batchJob.message, /No market is due/i);
      },
      { refreshDeps: aiRefreshDeps({ gate }) },
    );
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(dir, { recursive: true, force: true });
  }
});
