import assert from 'node:assert/strict';
import test from 'node:test';

import { buildBrief, parseEstimate } from '../src/answer.js';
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

function fieldResult() {
  const candidates = [
    market({ id: 'a', groupTitle: 'Marine Le Pen', yesPrice: 0.4315, question: 'Will Marine Le Pen win the 2027 French presidential election?' }),
    market({ id: 'b', groupTitle: 'David Lisnard', yesPrice: 0.356, question: 'Will David Lisnard win the 2027 French presidential election?' }),
    market({ id: 'c', groupTitle: 'Jean-Luc Mélenchon', yesPrice: 0.105, question: 'Will Jean-Luc Mélenchon win the 2027 French presidential election?' }),
  ].map((m) =>
    market({
      ...m,
      eventTitle: 'Next French Presidential Election',
      eventSlug: 'next-french-presidential-election',
      eventUrl: 'https://polymarket.com/event/next-french-presidential-election',
      endDate: '2027-04-19T03:59:00Z',
    }),
  );

  return {
    query: 'Qui sera le président de la France en 2027 ?',
    relevance: { relevant: true, reason: 'ok', score: 89, coverage: 1, eventSlug: 'next-french-presidential-election' },
    markets: candidates,
    field: {
      eventTitle: 'Next French Presidential Election',
      eventSlug: 'next-french-presidential-election',
      eventUrl: 'https://polymarket.com/event/next-french-presidential-election',
      endDate: '2027-04-19T03:59:00Z',
      sum: 0.8925,
      count: 3,
      leader: candidates[0],
      runnerUp: candidates[1],
      markets: candidates,
    },
    stats: { elapsedMs: 1500, usableCandidates: 683 },
  };
}

test('mode champ : verdict, conclusion et citations', () => {
  const brief = buildBrief(fieldResult(), { llmEnabled: false });
  assert.equal(brief.kind, 'field');
  assert.match(brief.headline, /Marine Le Pen/);
  assert.match(brief.conclusion, /Marine Le Pen est le plus probable/);
  assert.equal(brief.sources.length, 3);
  assert.equal(brief.sources[0].ref, 'M1');
  assert.ok(brief.facts.some((f) => /devance/.test(f)));
  assert.ok(brief.caveats.some((c) => /probabilité implicite/.test(c)));
});

test('mode binaire : tranche OUI au-dessus de 55 %, NON en dessous de 45 %', () => {
  const relevance = { relevant: true, reason: 'ok', score: 80, coverage: 1 };
  const yes = buildBrief(
    { query: 'X ?', relevance, markets: [market({ yesPrice: 0.72 })] },
    { llmEnabled: false },
  );
  assert.equal(yes.kind, 'binary');
  assert.match(yes.conclusion, /vers OUI/);

  const no = buildBrief(
    { query: 'X ?', relevance, markets: [market({ yesPrice: 0.13 })] },
    { llmEnabled: false },
  );
  assert.match(no.conclusion, /vers NON/);

  const unsure = buildBrief(
    { query: 'X ?', relevance, markets: [market({ yesPrice: 0.51 })] },
    { llmEnabled: false },
  );
  assert.match(unsure.conclusion, /indécis/);
});

test('aucune correspondance : pas de chiffres inventés', () => {
  const brief = buildBrief(
    {
      query: 'Vais-je avoir une promotion ?',
      relevance: { relevant: false, reason: 'coverage', score: 2, coverage: 0.04 },
      nearMisses: [{ question: 'Will X happen?', score: 2, probability: 0.5 }],
      markets: [market({ match: { score: 2, reasons: [] } })],
    },
    { llmEnabled: false },
  );
  assert.equal(brief.kind, 'none');
  assert.match(brief.headline, /ne cote pas de marché/);
  assert.match(brief.conclusion, /Je ne peux pas trancher/);
  assert.equal(brief.facts.length, 0);
  assert.equal(brief.sources.length, 0);
});

test('parseEstimate lit la probabilité du modèle', () => {
  const estimate = parseEstimate('## Analyse\nblah\n## Mon estimation\n38 % (fourchette 30-45 %)\n## À surveiller\nrien');
  assert.equal(estimate.probability, 0.38);
  assert.equal(estimate.low, 0.3);
  assert.equal(estimate.high, 0.45);
  assert.equal(parseEstimate('pas de chiffre ici'), null);
});

test('le rendu contient les liens, les références et aucun NaN', () => {
  const brief = buildBrief(fieldResult(), { llmEnabled: false });
  const output = renderBrief(brief, { color: false });
  assert.match(output, /\[M1\]/);
  assert.match(output, /polymarket\.com\/market/);
  assert.match(output, /CLASSEMENT/);
  assert.match(output, /CRITÈRES DE RÉSOLUTION/);
  assert.doesNotMatch(output, /NaN|undefined/);
});
