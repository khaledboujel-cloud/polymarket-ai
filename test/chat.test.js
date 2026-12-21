/**
 * AI chat: message validation, Polymarket context construction
 * (tracked markets, AI estimates, alerts, live lookup for untracked topics) and
 * the POST /api/chat route end to end with a stub local model.
 */
import assert from 'node:assert/strict';
import { createServer as createHttpServer } from 'node:http';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

import {
  ChatInputError,
  MAX_CHAT_MESSAGES,
  MAX_CHAT_QUESTION,
  answerChat,
  isOverviewQuestion,
  normalizeChatMessages,
} from '../src/chat.js';
import { LlmNotConfiguredError } from '../src/forecast.js';
import { alertsFile } from '../src/alerts.js';
import { appendPrediction, ledgerFile } from '../src/ledger.js';
import { marketsFile } from '../src/refresh.js';
import { createServer } from '../src/server.js';

const NOW = '2026-12-20T09:00:00.000Z';
const QUESTION = 'Will the Lausanne Treaty be ratified by 2027?';
const ENV_KEYS = ['LLM_API_KEY', 'OPENAI_API_KEY', 'LLM_BASE_URL', 'LLM_MODEL', 'LLM_FALLBACK_MODELS', 'LLM_REASONING'];
const savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));

function setStubEnv(overrides = {}) {
  for (const key of ENV_KEYS) delete process.env[key];
  process.env.LLM_API_KEY = 'test-key';
  process.env.LLM_BASE_URL = 'https://api.openai.com/v1';
  process.env.LLM_MODEL = 'stub-model';
  Object.assign(process.env, overrides);
}

function restoreEnv(snapshot) {
  for (const key of ENV_KEYS) {
    if (snapshot[key] === undefined) delete process.env[key];
    else process.env[key] = snapshot[key];
  }
}

setStubEnv();
after(() => restoreEnv(savedEnv));

function seedDir() {
  const dir = mkdtempSync(path.join(tmpdir(), 'pm-chat-'));
  mkdirSync(path.join(dir, 'cache'), { recursive: true });

  const tracked = {
    id: '101',
    slug: 'lausanne-treaty',
    url: 'https://polymarket.com/market/lausanne-treaty',
    question: QUESTION,
    eventTitle: 'Lausanne Treaty',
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
    change24h: 0.03,
    change24hBasis: '24h',
    endDate: '2027-06-01T00:00:00Z',
    startDate: null,
    description: 'The treaty is ratified by the signatories before the deadline.',
    rulesSnippet: 'The treaty is ratified by the signatories before the deadline.',
    resolutionSource: 'https://example.com/source',
    negRisk: false,
    tags: ['politics'],
    updatedAt: NOW,
    enrichedAt: NOW,
    history: null,
    book: null,
  };
  const crypto = {
    ...tracked,
    id: '202',
    slug: 'bitcoin-150k',
    url: 'https://polymarket.com/market/bitcoin-150k',
    question: 'Will Bitcoin reach $150,000 in 2027?',
    eventTitle: 'Bitcoin 2027',
    category: { slug: 'crypto', label: 'Crypto', tag: 'crypto' },
    price: 0.28,
    gammaPrice: 0.28,
    volume24h: 80_000,
    endDate: '2027-12-31T00:00:00Z',
    tags: ['crypto'],
  };

  writeFileSync(
    marketsFile(dir),
    JSON.stringify({
      updatedAt: NOW,
      fetchedAt: NOW,
      markets: [tracked, crypto],
      categories: [
        { slug: 'politics', label: 'Politics', tag: 'politics', count: 1 },
        { slug: 'crypto', label: 'Crypto', tag: 'crypto', count: 1 },
      ],
      errors: [],
    }),
  );
  writeFileSync(
    alertsFile(dir),
    JSON.stringify([
      {
        id: 'al1',
        type: 'move',
        marketId: '101',
        marketSlug: 'lausanne-treaty',
        question: QUESTION,
        createdAt: NOW,
        text: 'The market moved by +10 pts.',
      },
    ]),
  );
  appendPrediction(
    {
      marketId: '101',
      marketSlug: 'lausanne-treaty',
      question: QUESTION,
      isYesNo: true,
      outcomeLabel: 'Yes',
      otherOutcomeLabel: 'No',
      category: { slug: 'politics', label: 'Politics' },
      marketProbability: 0.42,
      aiProbability: 0.62,
      confidence: 0.7,
      rationale: 'Diplomats are making progress.',
      factors: ['Fact A'],
      sources: [],
      model: 'stub-model @ api.openai.com',
      marketEndDate: '2027-06-01T00:00:00Z',
      createdAt: '2026-12-20T08:00:00.000Z',
      snapshot: { price: 0.42, outcomeIndex: 0 },
    },
    { file: ledgerFile(dir) },
  );
  return dir;
}

async function listen(server) {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${server.address().port}`;
}

async function close(server) {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
}

/* ------------------------------------------------------------------ */
/* Validation and detection                                            */
/* ------------------------------------------------------------------ */

test('normalizeChatMessages validates roles, the final question and bounds the history', () => {
  assert.throws(() => normalizeChatMessages(null), ChatInputError);
  assert.throws(() => normalizeChatMessages([]), ChatInputError);
  assert.throws(() => normalizeChatMessages(['hello']), ChatInputError);
  assert.throws(() => normalizeChatMessages([{ role: 'system', content: 'x' }]), ChatInputError);
  assert.throws(() => normalizeChatMessages([{ role: 'user', content: '   ' }]), ChatInputError);
  assert.throws(() => normalizeChatMessages([{ role: 'user', content: 'then' }, { role: 'assistant', content: 'ok' }]), /last message/i);
  assert.throws(
    () => normalizeChatMessages([{ role: 'user', content: 'x'.repeat(MAX_CHAT_QUESTION + 1) }]),
    /too long/i,
  );

  const many = [];
  for (let i = 0; i < 7; i += 1) {
    many.push(
      { role: 'user', content: `question ${i}` },
      { role: 'assistant', content: i === 3 ? 'a'.repeat(3000) : `answer ${i}` },
    );
  }
  many.push({ role: 'user', content: `  ${QUESTION}  ` });

  const out = normalizeChatMessages(many);
  assert.equal(out.length, MAX_CHAT_MESSAGES);
  assert.equal(out[out.length - 1].role, 'user');
  assert.equal(out[out.length - 1].content, QUESTION);
  const assistant = out.find((message) => message.role === 'assistant' && message.content.startsWith('aaaa'));
  assert.ok(assistant, 'the long assistant answer is kept inside the window');
  assert.ok(assistant.content.length <= 1801);
  assert.ok(assistant.content.endsWith('…'));
});

test('isOverviewQuestion distinguishes general questions from targeted ones', () => {
  assert.equal(isOverviewQuestion('What are the biggest disagreements between the AI and the market?'), true);
  assert.equal(isOverviewQuestion('Summarize the recent alerts.'), true);
  assert.equal(isOverviewQuestion('Give an overview of tracked markets.'), true);
  assert.equal(isOverviewQuestion('Will the Fed cut rates in January 2027?'), false);
  assert.equal(isOverviewQuestion(QUESTION), false);
});

/* ------------------------------------------------------------------ */
/* AI answer                                                           */
/* ------------------------------------------------------------------ */

test('answerChat relies on tracked markets, the AI estimate, alerts and history', async () => {
  const dir = seedDir();
  let retrieveCalls = 0;
  let captured = null;
  try {
    const history = [
      { role: 'user', content: 'Tell me about the Lausanne Treaty.' },
      { role: 'assistant', content: 'The Lausanne Treaty is tracked on Polymarket [M1].' },
    ];
    const result = await answerChat({
      messages: [...history, { role: 'user', content: QUESTION }],
      dir,
      deps: {
        now: '2026-12-20T10:00:00.000Z',
        retrieve: async () => {
          retrieveCalls += 1;
          return { relevance: { relevant: false }, markets: [] };
        },
        chat: async (request) => {
          captured = request;
          return `The market price is 42% for "${QUESTION}" [M1]. An unknown market is ignored [M99].`;
        },
      },
    });

    assert.equal(retrieveCalls, 0, 'no live lookup when a tracked market is relevant');
    assert.ok(captured);
    assert.match(captured.system, /Cite the markets.*\[M1\]/s);
    assert.ok(captured.user.includes('POLYMARKET MARKETS'));
    assert.ok(captured.user.includes(`"${QUESTION}"`));
    assert.ok(captured.user.includes('market price 42%'));
    assert.ok(captured.user.includes('AI estimate 62%'));
    assert.ok(captured.user.includes('gap +20 pts'));
    assert.ok(captured.user.includes('confidence 70/100'));
    assert.ok(captured.user.includes('AI rationale: Diplomats are making progress.'));
    assert.ok(captured.user.includes('The market moved by +10 pts.'));
    assert.ok(captured.user.includes(`USER QUESTION: ${QUESTION}`));
    assert.equal(captured.temperature, 0.25);
    assert.equal(captured.maxTokens, 1000);
    assert.deepEqual(captured.history, history);

    assert.equal(result.answer, `The market price is 42% for "${QUESTION}" [M1]. An unknown market is ignored [M99].`);
    assert.equal(result.markets.length, 1, 'only cited and known markets are returned');
    assert.deepEqual(result.markets[0], {
      ref: 'M1',
      id: '101',
      slug: 'lausanne-treaty',
      question: QUESTION,
      url: 'https://polymarket.com/market/lausanne-treaty',
      category: 'Politics',
      outcomeLabel: 'YES',
      marketProbability: 0.42,
      aiProbability: 0.62,
      edge: 0.2,
      confidence: 0.7,
      confidenceReported: true,
      endDate: '2027-06-01T00:00:00Z',
      source: 'tracked',
      updatedAt: '2026-12-20T08:00:00.000Z',
    });
    assert.equal(result.model, 'stub-model @ api.openai.com');
    assert.equal(result.generatedAt, '2026-12-20T10:00:00.000Z');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('answerChat queries Polymarket live for an untracked topic', async () => {
  const dir = seedDir();
  const retrieveQueries = [];
  let captured = null;
  try {
    const result = await answerChat({
      messages: [{ role: 'user', content: 'What will the weather in Paris be tomorrow?' }],
      dir,
      deps: {
        retrieve: async (question, options) => {
          retrieveQueries.push({ question, options });
          return {
            relevance: { relevant: true },
            markets: [
              {
                id: '999',
                slug: 'weather-paris-tomorrow',
                url: 'https://polymarket.com/market/weather-paris-tomorrow',
                question: 'Weather in Paris tomorrow: above 20°C?',
                yesOutcome: 'Yes',
                quote: { mid: 0.33, source: 'clob' },
                endDate: '2026-12-21T12:00:00Z',
                volume24h: 12_000,
                liquidity: 5_000,
                rulesSnippet: 'Resolves YES if the temperature exceeds 20°C.',
              },
            ],
          };
        },
        chat: async (request) => {
          captured = request;
          const match = request.user.match(/\[(M\d+)\] [^\n]*Weather in Paris/);
          assert.ok(match, 'the live market must be present in the context');
          return `The weather market is at 33% [${match[1]}].`;
        },
      },
    });

    assert.equal(retrieveQueries.length, 1);
    assert.equal(retrieveQueries[0].question, 'What will the weather in Paris be tomorrow?');
    assert.equal(retrieveQueries[0].options.top, 5);
    assert.ok(captured.user.includes('Polymarket market'));
    assert.ok(captured.user.includes('Weather in Paris tomorrow: above 20°C?'));
    assert.ok(captured.user.includes('market price 33%'));
    assert.ok(captured.user.includes('no recorded AI estimate'));
    assert.ok(captured.user.includes('Resolves YES if the temperature exceeds 20°C.'));
    assert.equal(result.markets.length, 1);
    assert.equal(result.markets[0].question, 'Weather in Paris tomorrow: above 20°C?');
    assert.equal(result.markets[0].source, 'live');
    assert.equal(result.markets[0].marketProbability, 0.33);
    assert.equal(result.markets[0].aiProbability, null);
    assert.equal(result.markets[0].category, null);
    assert.equal(result.markets[0].edge, null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('answerChat continues with tracked markets if the live lookup fails', async () => {
  const dir = seedDir();
  let captured = null;
  try {
    const result = await answerChat({
      messages: [{ role: 'user', content: 'What will the weather in Paris be tomorrow?' }],
      dir,
      deps: {
        retrieve: async () => {
          throw new Error('network unavailable');
        },
        chat: async (request) => {
          captured = request;
          return 'Only tracked markets are available [M1].';
        },
      },
    });
    assert.ok(captured.user.includes('live Polymarket market search failed'));
    assert.equal(result.markets.length, 1);
    assert.equal(result.markets[0].source, 'tracked');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('answerChat refuses to answer without configured AI', async () => {
  const dir = seedDir();
  try {
    setStubEnv({ LLM_BASE_URL: 'https://api.openai.com/v1' });
    delete process.env.LLM_API_KEY;
    delete process.env.OPENAI_API_KEY;
    await assert.rejects(
      () =>
        answerChat({
          messages: [{ role: 'user', content: QUESTION }],
          dir,
          deps: { chat: async () => 'never called' },
        }),
      (err) => err instanceof LlmNotConfiguredError || err?.code === 'LLM_NOT_CONFIGURED',
    );
  } finally {
    setStubEnv();
    rmSync(dir, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------ */
/* HTTP route                                                           */
/* ------------------------------------------------------------------ */

test('POST /api/chat answers with the AI and cited markets, and validates requests', async () => {
  const dir = seedDir();
  const baseline = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  const llmRequests = [];
  const llmStub = createHttpServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      llmRequests.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [{ message: { content: `The tracked market is at 42% [M1].` } }],
        }),
      );
    });
  });
  const llmBase = await listen(llmStub);
  setStubEnv({ LLM_API_KEY: 'test-key', LLM_BASE_URL: `${llmBase}/v1`, LLM_MODEL: 'stub-model' });
  const web = createServer({ dir });
  const webBase = await listen(web);
  try {
    const response = await fetch(`${webBase}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ messages: [{ role: 'user', content: QUESTION }] }),
    });
    assert.equal(response.status, 200);
    assert.match(response.headers.get('cache-control'), /no-store/);
    assert.match(response.headers.get('content-type'), /application\/json/);
    const data = await response.json();
    assert.equal(data.ok, true);
    assert.equal(data.answer, 'The tracked market is at 42% [M1].');
    assert.equal(data.markets.length, 1);
    assert.equal(data.markets[0].ref, 'M1');
    assert.equal(data.markets[0].slug, 'lausanne-treaty');
    assert.equal(data.markets[0].marketProbability, 0.42);
    assert.match(data.model, /stub-model/);
    assert.equal(llmRequests.length, 1);
    assert.equal(llmRequests[0].model, 'stub-model');
    assert.equal(llmRequests[0].messages[0].role, 'system');
    assert.ok(llmRequests[0].messages[1].content.includes(QUESTION));
    assert.ok(llmRequests[0].messages[1].content.includes('AI estimate 62%'));

    const single = await fetch(`${webBase}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ question: QUESTION }),
    });
    assert.equal(single.status, 200);
    assert.equal((await single.json()).ok, true);

    const badJson = await fetch(`${webBase}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{not json',
    });
    assert.equal(badJson.status, 400);
    assert.equal((await badJson.json()).error, 'Invalid request: JSON expected.');

    const empty = await fetch(`${webBase}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ messages: [] }),
    });
    assert.equal(empty.status, 400);
    assert.equal((await empty.json()).ok, false);

    const tooLong = await fetch(`${webBase}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ question: 'x'.repeat(MAX_CHAT_QUESTION + 1) }),
    });
    assert.equal(tooLong.status, 400);
    assert.match((await tooLong.json()).error, /too long/i);

    const wrongMethod = await fetch(`${webBase}/api/chat`);
    assert.equal(wrongMethod.status, 405);
    assert.equal((await wrongMethod.json()).ok, false);
  } finally {
    restoreEnv(baseline);
    await close(web);
    await close(llmStub);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('POST /api/chat returns 503 when AI is not configured', async () => {
  const dir = seedDir();
  const baseline = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  setStubEnv();
  delete process.env.LLM_API_KEY;
  delete process.env.OPENAI_API_KEY;
  const web = createServer({ dir });
  const webBase = await listen(web);
  try {
    const response = await fetch(`${webBase}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ question: QUESTION }),
    });
    assert.equal(response.status, 503);
    const data = await response.json();
    assert.equal(data.ok, false);
    assert.match(data.error, /AI not configured/);
    assert.match(data.error, /LLM_API_KEY/);
    assert.equal(data.hint, undefined);
  } finally {
    restoreEnv(baseline);
    await close(web);
    rmSync(dir, { recursive: true, force: true });
  }
});
