/**
 * Régression des trois défauts trouvés par l'audit :
 *   1. --no-llm doit couper TOUS les appels modèle (rerank compris) ;
 *   2. une panne CLOB doit dégrader vers les prix Gamma, pas faire échouer la réponse ;
 *   3. --top 1 ne doit pas inventer d'avance en comparant le leader à zéro.
 *
 * Aucun accès Internet : l'endpoint modèle est un port local fermé, et l'hôte
 * CLOB est résolu vers 127.0.0.1 (connexion refusée). Les tests restent rapides
 * et déterministes.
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
    match: { score: 80, reasons: ['termes: x'] },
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
    query: 'Qui sera le président de la France en 2027 ?',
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
/* 1. --no-llm coupe le rerank et la synthèse                          */
/* ------------------------------------------------------------------ */

test('--no-llm : aucun appel modèle, même avec une clé et un endpoint', async () => {
  process.env.LLM_API_KEY = 'fake-cle-de-test';
  process.env.LLM_BASE_URL = 'http://127.0.0.1:9/v1';

  try {
    // Sans le drapeau, l'appel part (et échoue) : c'est le témoin que le test
    // mesure bien le réseau, pas un retour silencieux pour une autre raison.
    disableLlm(false);
    const enabledLogs = [];
    await llmRerank('Qui sera le président de la France en 2027 ?', candidates, {
      log: (message) => enabledLogs.push(message),
    });
    assert.equal(enabledLogs.length, 1, 'sans --no-llm, le rerank doit tenter l’appel');

    // Avec le drapeau : zéro tentative, zéro log, retour immédiat.
    disableLlm(true);
    assert.equal(isLlmEnabled(), false);
    const logs = [];
    const started = Date.now();
    const reranked = await llmRerank('Qui sera le président de la France en 2027 ?', candidates, {
      log: (message) => logs.push(message),
    });
    assert.equal(reranked, null);
    assert.deepEqual(logs, []);
    assert.ok(Date.now() - started < 500, 'aucune connexion ne doit être tentée');

    // La synthèse est coupée par le même interrupteur, même si useLlm est vrai.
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
/* 2. panne CLOB : dégradation, pas abandon                            */
/* ------------------------------------------------------------------ */

test('une panne CLOB ne lève pas : les prix Gamma restent la réponse', async () => {
  process.env.POLYMARKET_RESOLVE = 'clob.polymarket.com=127.0.0.1';
  try {
    const target = market({ tokenIds: ['1'], yesPrice: 0.43, quote: null });

    const outcome = await enrichWithLiveData([target], { limit: 1, history: false });

    assert.equal(outcome.failed, 1);
    assert.equal(outcome.attempted, 1);
    assert.equal(outcome.markets.length, 1);
    assert.equal(target.yesPrice, 0.43, 'le prix Gamma est conservé');
    assert.ok(!target.quote, 'aucun prix CLOB inventé');
  } finally {
    delete process.env.POLYMARKET_RESOLVE;
  }
});

test('la réponse dégradée le dit, au lieu de faire croire au temps réel', () => {
  const full = buildBrief(
    {
      query: 'X ?',
      relevance: { relevant: true, reason: 'ok', score: 80, coverage: 1 },
      liveQuotes: { attempted: 2, failed: 2 },
      markets: [market({ yesPrice: 0.72 })],
    },
    { llmEnabled: false },
  );
  assert.ok(full.caveats.some((c) => /CLOB indisponibles/.test(c)));
  assert.match(renderBrief(full, { color: false }), /CLOB indisponibles/);

  const partial = buildBrief(
    {
      query: 'X ?',
      relevance: { relevant: true, reason: 'ok', score: 80, coverage: 1 },
      liveQuotes: { attempted: 3, failed: 1 },
      markets: [market({ yesPrice: 0.72 })],
    },
    { llmEnabled: false },
  );
  assert.ok(partial.caveats.some((c) => /incomplets \(1\/3 marchés\)/.test(c)));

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
/* 3. --top 1 : pas d'avance mesurée contre zéro                       */
/* ------------------------------------------------------------------ */

test('un classement à une seule issue ne revendique aucune avance', () => {
  const single = buildBrief(fieldResult([candidates[0]]), { llmEnabled: false });
  assert.equal(single.kind, 'field');
  assert.doesNotMatch(single.headline, /Favori net|Avantage net|Course serrée/);
  assert.match(single.headline, /^Le marché place Marine Le Pen en tête, à 43 %\.$/);
  assert.doesNotMatch(single.conclusion, /points d'avance/);
  assert.ok(!single.facts.some((f) => /trois premiers/.test(f)));

  const output = renderBrief(single, { color: false });
  assert.doesNotMatch(output, /Favori net/);
});

test('avec deux issues, l’avance reste mesurée sur le second', () => {
  const two = buildBrief(fieldResult([candidates[0], candidates[1]]), { llmEnabled: false });
  assert.match(two.headline, /devant David Lisnard/);
  assert.match(two.headline, /Avantage net/);
  assert.match(two.conclusion, /points d'avance sur David Lisnard/);
});
