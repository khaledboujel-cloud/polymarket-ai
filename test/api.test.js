/**
 * Surface web du tableau de bord : pages servies, API en lecture seule,
 * rigueur de l'état quand l'IA n'est pas configurée, et intégrité du registre.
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
    category: { slug: 'politique', label: 'Politique', tag: 'politics' },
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
    description: 'Règles complètes du marché X.',
    rulesSnippet: 'Règles complètes du marché X.',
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
        { slug: 'politique', label: 'Politique', tag: 'politics', count: 1 },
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
      ai: { configured: false, lastRunAt: null, lastError: null, skipped: 'IA non configurée' },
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
        text: 'Le marché a bougé de +10 pts.',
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
      category: { slug: 'politique', label: 'Politique' },
      marketProbability: 0.42,
      aiProbability: 0.62,
      confidence: 0.7,
      rationale: 'Parce que les faits vont dans ce sens.',
      factors: ['Fait A'],
      sources: [{ title: 'Source A', url: 'https://example.com/a', source: 'Fil', publishedAt: null }],
      model: 'stub @ local',
      research: { provider: 'google', providerLabel: 'Google Actualités', query: 'X happen', count: 1, ok: true },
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
      rationale: 'Prédiction passée.',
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

async function withServer(dir, run) {
  const server = createServer({ dir });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    await run(base);
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
}

test('les pages, ressources et routes SPA sont servies avec les en-têtes de sûreté', async () => {
  const dir = seedDir();
  try {
    await withServer(dir, async (base) => {
      const home = await fetch(`${base}/`);
      assert.equal(home.status, 200);
      assert.match(home.headers.get('content-type'), /text\/html; charset=utf-8/);
      assert.match(home.headers.get('content-security-policy'), /default-src 'self'/);
      const html = await home.text();
      assert.match(html, /Polymarket Predict/);
      assert.match(html, /Ce n'est pas un conseil financier/);
      assert.match(html, /href="\/app.css"/);

      for (const spaPath of ['/marches', '/historique', '/alertes', '/methodologie', '/marche/will-x']) {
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

      const legacy = await fetch(`${base}/demander`);
      assert.equal(legacy.status, 200);
      assert.match(await legacy.text(), /Posez une question de prédiction/);
      assert.equal((await fetch(`${base}/demander/sequence.js`)).status, 200);

      assert.equal((await fetch(`${base}/nope`)).status, 404);
      assert.equal((await fetch(`${base}/api/nope`)).status, 404);
      assert.equal((await fetch(`${base}/api/markets/unknown-slug`)).status, 404);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('l’API est en lecture seule : aucune méthode d’écriture n’est acceptée', async () => {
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
        assert.match(body.error, /lecture seule|non autorisée/i);
      }
    });
    assert.equal(readFileSync(ledgerFile(dir), 'utf8'), before, 'le registre n’a pas été modifié');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('/api/status expose l’état réel, dont l’absence d’IA', async () => {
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

test('/api/markets liste les marchés avec leur dernière prédiction et filtre', async () => {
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

      const none = await (await fetch(`${base}/api/markets?category=politique&q=btc`)).json();
      assert.equal(none.markets.length, 0);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('/api/markets/:slug détaille un marché suivi ou un marché clôturé du registre', async () => {
  const dir = seedDir();
  try {
    await withServer(dir, async (base) => {
      const res = await fetch(`${base}/api/markets/will-x`);
      assert.equal(res.status, 200);
      const data = await res.json();
      assert.equal(data.market.slug, 'will-x');
      assert.equal(data.market.description, 'Règles complètes du marché X.');
      assert.equal(data.fromLedgerOnly, false);
      assert.equal(data.predictions.length, 1);
      assert.equal(data.predictions[0].status, 'pending');
      assert.equal(data.predictions[0].rationale, 'Parce que les faits vont dans ce sens.');
      assert.equal(data.resolution, null);

      // Marché résolu, absent du cache mais présent dans le registre.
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

test('/api/history expose Brier, calibration et journal à partir du registre vérifié', async () => {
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
      assert.equal(data.predictions[0].marketSlug, 'will-x', 'la plus récente d’abord');
      assert.equal(data.predictions[0].status, 'pending');
      assert.equal(data.predictions[1].status, 'resolved');
      assert.equal(data.predictions[1].aiBrier, 0.04);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('/api/history signale un registre altéré et n’utilise que le préfixe intègre', async () => {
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

test('/api/alerts renvoie les alertes et les seuils actifs', async () => {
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
