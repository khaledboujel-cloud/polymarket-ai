/**
 * End-to-end tests against the real Polymarket APIs (and news research).
 * Skipped by default: LIVE=1 node --test test/live.test.js
 */
import assert from 'node:assert/strict';
import { createServer as createHttpServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { retrieve } from '../src/retrieve.js';
import { buildBrief } from '../src/answer.js';
import { fetchTrackedMarkets } from '../src/markets.js';
import { researchMarket } from '../src/research.js';
import { runRefresh } from '../src/refresh.js';
import { ledgerFile, readLedger } from '../src/ledger.js';
import { scorePredictions } from '../src/scoring.js';

const live = process.env.LIVE === '1';

test('live retrieval: the French presidential election is recognized', { skip: !live && 'LIVE=1 not set' }, async () => {
  const result = await retrieve('Who will be the president of France in 2027?', { top: 5 });

  assert.ok(result.markets.length > 0);
  assert.ok(result.stats.usableCandidates > 50);
  assert.ok(result.markets.every((m) => m.url.startsWith('https://polymarket.com/')));

  const brief = buildBrief(result, { llmEnabled: false });
  assert.equal(brief.kind, 'field');
  assert.ok(brief.field.leader.probability > 0);
  assert.ok(brief.field.count >= 3);

  // Prices come from CLOB (midpoint) for displayed markets.
  assert.ok(result.markets.some((m) => m.quote?.source === 'clob'));
});

test('live catalog: tracked markets, CLOB order book and Data API history', { skip: !live && 'LIVE=1 not set' }, async () => {
  const result = await fetchTrackedMarkets({ perCategory: 1, limit: 4 });

  assert.ok(result.markets.length >= 1, 'at least one tracked market');
  assert.ok(result.errors.length < 7, 'not all categories should fail');

  const market = result.markets[0];
  assert.ok(market.question.length > 5);
  assert.ok(market.url.startsWith('https://polymarket.com/market/'));
  assert.ok(market.price > 0 && market.price < 1);
  assert.ok(['clob-book', 'clob-midpoint', 'gamma'].includes(market.priceSource));
  assert.ok(market.history && market.history.points.length >= 2, 'Data API history present');
  assert.ok(market.endDate && Date.parse(market.endDate) > Date.now());
  assert.ok(result.markets.every((m) => m.category && m.category.slug));

  // Real news research answers (no key: Google News RSS).
  const research = await researchMarket(market, { limit: 3 });
  assert.equal(research.providerLabel.length > 0, true);
  assert.equal(typeof research.ok, 'boolean');
  if (research.ok) {
    assert.ok(research.sources.length >= 0);
    for (const source of research.sources) {
      assert.match(source.url, /^https?:\/\//);
      assert.ok(source.title.length > 0);
    }
  }
});

test(
  'real flow: Polymarket market + news + AI pipeline (local OpenAI stub) → ledger',
  { skip: !live && 'LIVE=1 not set' },
  async () => {
    // The AI provider is missing in this environment: we verify the whole
    // real path (Polymarket, CLOB, Data API, Google News, OpenAI-compatible
    // HTTP client, ledger, scoring) by plugging in a local OpenAI-compatible
    // server. This is NOT an estimate from a real model.
    const dir = mkdtempSync(path.join(tmpdir(), 'pm-live-'));
    const received = [];
    const stub = createHttpServer((req, res) => {
      const chunks = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => {
        const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        received.push({ url: req.url, payload });
        const userMessage = payload.messages?.find((m) => m.role === 'user')?.content || '';
        const content = JSON.stringify({
          probability: 57,
          confidence: 61,
          summary: 'Test estimate based on the provided news headlines.',
          factors: ['Recent news', 'Residual uncertainty'],
          sources: userMessage.includes('[1]') ? [1] : [],
        });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { content } }] }));
      });
    });
    await new Promise((resolve) => stub.listen(0, '127.0.0.1', resolve));
    const port = stub.address().port;

    const saved = {
      LLM_API_KEY: process.env.LLM_API_KEY,
      OPENAI_API_KEY: process.env.OPENAI_API_KEY,
      LLM_BASE_URL: process.env.LLM_BASE_URL,
      LLM_MODEL: process.env.LLM_MODEL,
      MARKETS_PER_CATEGORY: process.env.MARKETS_PER_CATEGORY,
      MARKETS_LIMIT: process.env.MARKETS_LIMIT,
      AI_MAX_PER_CYCLE: process.env.AI_MAX_PER_CYCLE,
    };
    delete process.env.LLM_API_KEY;
    delete process.env.OPENAI_API_KEY;
    process.env.LLM_BASE_URL = `http://127.0.0.1:${port}/v1`;
    process.env.LLM_MODEL = 'stub-live';
    process.env.MARKETS_PER_CATEGORY = '1';
    process.env.MARKETS_LIMIT = '2';
    process.env.AI_MAX_PER_CYCLE = '1';

    try {
      const summary = await runRefresh({ dir, mode: 'ai', now: Date.now() });
      assert.equal(summary.predictions, 1, `errors: ${JSON.stringify(summary.errors)}`);
      assert.equal(summary.markets, 2);

      assert.equal(received.length, 1, 'a single call to the AI provider');
      assert.equal(received[0].url, '/v1/chat/completions');
      assert.equal(received[0].payload.model, 'stub-live');
      const prompt = received[0].payload.messages.map((m) => m.content).join('\n');
      assert.match(prompt, /MARKET QUESTION/);
      assert.match(prompt, /NEWS SOURCES|no source found/);

      const ledger = readLedger(ledgerFile(dir));
      assert.equal(ledger.integrity.valid, true);
      assert.equal(ledger.predictions.length, 1);
      const p = ledger.predictions[0];
      assert.ok(p.question.length > 5);
      assert.ok(p.marketProbability > 0 && p.marketProbability < 1);
      assert.equal(p.aiProbability, 0.57);
      assert.equal(p.edge, Math.round((0.57 - p.marketProbability) * 10_000) / 10_000);
      assert.equal(p.model, 'stub-live @ http://127.0.0.1:' + port + '/v1');
      assert.ok(p.marketEndDate && Date.parse(p.marketEndDate) > Date.now());
      assert.ok(p.createdAt && Date.parse(p.createdAt) <= Date.now());
      assert.ok(p.snapshot && p.snapshot.price > 0);
      assert.equal(p.research.ok, true, JSON.stringify(p.research));
      if (p.research.count > 0) {
        assert.ok(p.sources.length >= 1, 'at least one cited and resolved source');
        assert.match(p.sources[0].url, /^https?:\/\//);
      }

      const { summary: scores } = scorePredictions(ledger.predictions, ledger.resolutions);
      assert.ok(scores.total === 1);
      assert.ok(scores.pending + scores.resolved === 1);
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      stub.closeAllConnections?.();
      await new Promise((resolve) => stub.close(resolve));
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
