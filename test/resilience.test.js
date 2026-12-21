/**
 * Regression for the three defects found by the audit:
 *   1. --no-llm must cut ALL model calls (rerank included);
 *   2. a CLOB outage must degrade to Gamma prices, not fail the answer;
 *   3. --top 1 must not invent a lead by comparing the leader to zero.
 *
 * No Internet access: the model endpoint is a closed local port, and the
 * CLOB host resolves to 127.0.0.1 (connection refused). Tests stay fast and
 * deterministic.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { composeAnswer, buildBrief } from '../src/answer.js';
import { disableLlm, isLlmEnabled } from '../src/llm.js';
import { enrichWithLiveData } from '../src/polymarket.js';
import { llmRerank } from '../src/retrieve.js';
import { renderBrief } from '../src/render.js';

function market(overrides = {}) {
  return {
    id: overrides.id || `id-${Math.random().toString(36).slice(2, 8)}`,
    question: 'Will X happen?',
    slug: 'will-x-happen',
    url: 'https://polymarket.com/market/will-x-happen',
    eventTitle: null,
    eventSlug: null,
    eventUrl: null,
    tags: [],
    groupTitle: null,
    yesPrice: 0.5,
    noPrice: 0.5,
    spread: 0.01,
    liquidity: 100_000,
    volume24h: 5_000,
    endDate: '2027-04-19T03:59:00Z',
    resolutionSource: 'https://example.com/source',
    rules: 'Long resolution text.',
    rulesSnippet: 'Resolves YES if X happens before the deadline.',
    match: { score: 80, reasons: ['terms: x'] },
    quote: null,
    history: null,
    ...overrides,
  };
}

function fieldResult(entries) {
  const candidates = entries.map((m) =>
    market({
      ...m,
      eventTitle: 'Next French Presidential Election',
      eventSlug: 'next-french-presidential-election',
      eventUrl: 'https://polymarket.com/event/next-french-presidential-election',
    }),
  );
  return {
    query: 'Who will be the president of France in 2027?',
    relevance: { relevant: true, reason: 'ok', score: 89, coverage: 1, eventSlug: 'next-french-presidential-election' },
    liveQuotes: { attempted: candidates.length, failed: 0 },
    markets: candidates,
    field: {
      eventTitle: 'Next French Presidential Election',
      eventSlug: 'next-french-presidential-election',
      eventUrl: 'https://polymarket.com/event/next-french-presidential-election',
      endDate: '2027-04-19T03:59:00Z',
      sum: 0.8925,
      count: candidates.length,
      leader: candidates[0],
      runnerUp: candidates[1] || null,
      markets: candidates,
    },
    stats: { elapsedMs: 1500, usableCandidates: 683 },
  };
}

const candidates = [
  { question: 'Will Marine Le Pen win the 2027 French presidential election?', groupTitle: 'Marine Le Pen', yesPrice: 0.4315 },
  { question: 'Will David Lisnard win the 2027 French presidential election?', groupTitle: 'David Lisnard', yesPrice: 0.356 },
  { question: 'Will Jean-Luc Mélenchon win the 2027 French presidential election?', groupTitle: 'Jean-Luc Mélenchon', yesPrice: 0.105 },
];

/* ------------------------------------------------------------------ */
/* 1. --no-llm cuts rerank and synthesis                               */
/* ------------------------------------------------------------------ */

test('--no-llm: no model call, even with a key and an endpoint', async () => {
  process.env.LLM_API_KEY = 'fake-test-key';
  process.env.LLM_BASE_URL = 'http://127.0.0.1:9/v1';

  try {
    // Without the flag, the call goes out (and fails): this is the control
    // proving the test measures the network, not a silent return for another reason.
    disableLlm(false);
    const enabledLogs = [];
    await llmRerank('Who will be the president of France in 2027?', candidates, {
      log: (message) => enabledLogs.push(message),
    });
    assert.equal(enabledLogs.length, 1, 'without --no-llm, rerank must attempt the call');

    // With the flag: zero attempts, zero logs, immediate return.
    disableLlm(true);
    assert.equal(isLlmEnabled(), false);
    const logs = [];
    const started = Date.now();
    const reranked = await llmRerank('Who will be the president of France in 2027?', candidates, {
      log: (message) => logs.push(message),
    });
    assert.equal(reranked, null);
    assert.deepEqual(logs, []);
    assert.ok(Date.now() - started < 500, 'no connection must be attempted');

    // Synthesis is cut by the same switch, even if useLlm is true.
    const brief = await composeAnswer(fieldResult(candidates), { useLlm: true, log: (m) => logs.push(m) });
    assert.equal(brief.mode, 'deterministic');
    assert.equal(brief.analysis, null);
    assert.deepEqual(logs, []);
  } finally {
    disableLlm(false);
    delete process.env.LLM_API_KEY;
    delete process.env.LLM_BASE_URL;
  }
});

/* ------------------------------------------------------------------ */
/* 2. CLOB outage: degrade, don't give up                              */
/* ------------------------------------------------------------------ */

test('a CLOB outage does not throw: Gamma prices remain the answer', async () => {
  process.env.POLYMARKET_RESOLVE = 'clob.polymarket.com=127.0.0.1';
  try {
    const target = market({ tokenIds: ['1'], yesPrice: 0.43, quote: null });

    const outcome = await enrichWithLiveData([target], { limit: 1, history: false });

    assert.equal(outcome.failed, 1);
    assert.equal(outcome.attempted, 1);
    assert.equal(outcome.markets.length, 1);
    assert.equal(target.yesPrice, 0.43, 'the Gamma price is kept');
    assert.ok(!target.quote, 'no invented CLOB price');
  } finally {
    delete process.env.POLYMARKET_RESOLVE;
  }
});

test('the degraded answer says so instead of pretending prices are real-time', () => {
  const full = buildBrief(
    {
      query: 'X ?',
      relevance: { relevant: true, reason: 'ok', score: 80, coverage: 1 },
      liveQuotes: { attempted: 2, failed: 2 },
      markets: [market({ yesPrice: 0.72 })],
    },
    { llmEnabled: false },
  );
  assert.ok(full.caveats.some((c) => /Live CLOB prices unavailable/.test(c)));
  assert.match(renderBrief(full, { color: false }), /Live CLOB prices unavailable/);

  const partial = buildBrief(
    {
      query: 'X ?',
      relevance: { relevant: true, reason: 'ok', score: 80, coverage: 1 },
      liveQuotes: { attempted: 3, failed: 1 },
      markets: [market({ yesPrice: 0.72 })],
    },
    { llmEnabled: false },
  );
  assert.ok(partial.caveats.some((c) => /Live CLOB prices incomplete \(1\/3 markets\)/.test(c)));

  const healthy = buildBrief(
    {
      query: 'X ?',
      relevance: { relevant: true, reason: 'ok', score: 80, coverage: 1 },
      liveQuotes: { attempted: 3, failed: 0 },
      markets: [market({ yesPrice: 0.72 })],
    },
    { llmEnabled: false },
  );
  assert.ok(!healthy.caveats.some((c) => /CLOB/.test(c)));
});

/* ------------------------------------------------------------------ */
/* 3. --top 1: no lead measured against zero                           */
/* ------------------------------------------------------------------ */

test('a single-outcome ranking claims no lead', () => {
  const single = buildBrief(fieldResult([candidates[0]]), { llmEnabled: false });
  assert.equal(single.kind, 'field');
  assert.doesNotMatch(single.headline, /Clear favorite|Clear edge|Tight race/);
  assert.match(single.headline, /^The market puts Marine Le Pen in the lead at 43%\.$/);
  assert.doesNotMatch(single.conclusion, /points ahead/);
  assert.ok(!single.facts.some((f) => /top three/.test(f)));

  const output = renderBrief(single, { color: false });
  assert.doesNotMatch(output, /Clear favorite/);
});

test('with two outcomes, the lead is still measured against the runner-up', () => {
  const two = buildBrief(fieldResult([candidates[0], candidates[1]]), { llmEnabled: false });
  assert.match(two.headline, /ahead of David Lisnard/);
  assert.match(two.headline, /Clear edge/);
  assert.match(two.conclusion, /points ahead of David Lisnard/);
});
