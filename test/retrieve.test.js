import assert from 'node:assert/strict';
import test from 'node:test';

import { detectField, scoreCandidates } from '../src/retrieve.js';

let counter = 0;
function market(overrides = {}) {
  counter += 1;
  return {
    id: `m${counter}`,
    question: '',
    slug: `slug-${counter}`,
    url: `https://polymarket.com/market/slug-${counter}`,
    eventTitle: null,
    eventSlug: null,
    eventUrl: null,
    tags: [],
    yesPrice: 0.5,
    noPrice: 0.5,
    bestBid: null,
    bestAsk: null,
    spread: 0.01,
    lastTrade: null,
    volume24h: 1000,
    volumeTotal: 10_000,
    liquidity: 50_000,
    openInterest: null,
    change24h: null,
    change1w: null,
    endDate: '2027-06-01T00:00:00Z',
    startDate: null,
    resolutionSource: null,
    rules: '',
    rulesSnippet: '',
    groupTitle: null,
    negRisk: false,
    active: true,
    closed: false,
    acceptingOrders: true,
    tokenIds: [],
    quote: null,
    history: null,
    match: null,
    ...overrides,
  };
}

const FRENCH_ELECTION = market({
  question: 'Will Marine Le Pen win the 2027 French presidential election?',
  eventTitle: 'Next French Presidential Election',
  eventSlug: 'next-french-presidential-election',
  tags: ['French Election', 'France', 'Politics'],
  yesPrice: 0.43,
  liquidity: 830_000,
  rulesSnippet: 'The President of France is elected via a two-round system.',
});

const NBA = market({
  question: 'Will the Lakers win the 2027 NBA championship?',
  eventTitle: 'NBA: 2027 Champion',
  eventSlug: 'nba-2027-champion',
  tags: ['NBA', 'Sports'],
  yesPrice: 0.12,
  liquidity: 500_000,
  rulesSnippet: 'Resolves on the NBA Finals winner.',
});

const FED = market({
  question: 'Fed rate cut by January 2027 meeting?',
  eventTitle: 'Fed Decision in January',
  eventSlug: 'fed-decision-in-january',
  tags: ['Economy', 'Fed'],
  yesPrice: 0.013,
  liquidity: 28_000,
});

test('la question française remonte le marché français, pas le basket', () => {
  const ranked = scoreCandidates('Qui sera le président de la France en 2027 ?', [
    NBA,
    FRENCH_ELECTION,
    FED,
  ]);
  assert.equal(ranked[0].id, FRENCH_ELECTION.id);
  assert.ok(ranked[0].match.score > ranked[1].match.score);
  assert.ok(ranked[0].match.reasons.length > 0);
});

test('une entité absente disqualifie le marché (Bitcoin ≠ Hyperliquid)', () => {
  const hyperliquid = market({
    question: 'Will Hyperliquid reach $100 by December 31, 2026?',
    yesPrice: 0.025,
    endDate: '2027-01-01T00:00:00Z',
  });
  const bitcoin = market({
    question: 'Will Bitcoin reach $100,000 by December 31, 2026?',
    yesPrice: 0.0035,
    endDate: '2027-01-01T00:00:00Z',
  });
  const solana = market({
    question: 'Will Solana reach $100 by December 31, 2026?',
    yesPrice: 0.021,
    endDate: '2027-01-01T00:00:00Z',
  });

  const ranked = scoreCandidates('Bitcoin au-dessus de 100 000 dollars fin 2026 ?', [
    hyperliquid,
    solana,
    bitcoin,
  ]);
  assert.equal(ranked[0].id, bitcoin.id);
});

test('une année différente fait chuter le score', () => {
  const good = market({ question: 'Will Gavin Newsom win the 2028 Democratic presidential nomination?' });
  const wrongYear = market({ question: 'Will Gavin Newsom win the 2024 Democratic presidential nomination?' });

  const ranked = scoreCandidates('Qui sera le candidat démocrate en 2028 ?', [wrongYear, good]);
  assert.equal(ranked[0].id, good.id);
});

test('detectField reconnaît un champ de candidats cohérent', () => {
  const candidates = [
    market({ question: 'Will Marine Le Pen win the 2027 French presidential election?', yesPrice: 0.43, groupTitle: 'Marine Le Pen' }),
    market({ question: 'Will David Lisnard win the 2027 French presidential election?', yesPrice: 0.36, groupTitle: 'David Lisnard' }),
    market({ question: 'Will Jean-Luc Mélenchon win the 2027 French presidential election?', yesPrice: 0.11, groupTitle: 'Jean-Luc Mélenchon' }),
    market({ question: 'Will Raphaël Glucksmann win the 2027 French presidential election?', yesPrice: 0.03, groupTitle: 'Raphaël Glucksmann' }),
  ].map((m) =>
    market({
      ...m,
      eventTitle: 'Next French Presidential Election',
      eventSlug: 'next-french-presidential-election',
    }),
  );

  const field = detectField(candidates[0], candidates);
  assert.ok(field);
  assert.equal(field.leader.groupTitle, 'Marine Le Pen');
  assert.equal(field.count, 4);
  assert.ok(Math.abs(field.sum - 0.93) < 0.01);
});

test('detectField refuse une somme incohérente (marchés « se qualifier »)', () => {
  const markets = [
    market({ question: 'Will Le Havre qualify for the 2027-28 UEFA Champions League?', yesPrice: 0.9 }),
    market({ question: 'Will Lens qualify for the 2027-28 UEFA Champions League?', yesPrice: 0.6 }),
    market({ question: 'Will Lyon qualify for the 2027-28 UEFA Champions League?', yesPrice: 0.55 }),
  ].map((m) =>
    market({
      ...m,
      eventTitle: 'Champions League Qualification',
      eventSlug: 'champions-league-qualification',
    }),
  );

  assert.equal(detectField(markets[0], markets), null);
});

test('un champ « qui gagne » est reconnu, pas un événement sans « who/winner »', () => {
  const markets = [
    market({ question: 'Will Barcelona win the 2027 Champions League?', yesPrice: 0.23, groupTitle: 'Barcelona' }),
    market({ question: 'Will Real Madrid win the 2027 Champions League?', yesPrice: 0.2, groupTitle: 'Real Madrid' }),
    market({ question: 'Will Arsenal win the 2027 Champions League?', yesPrice: 0.13, groupTitle: 'Arsenal' }),
  ].map((m) =>
    market({ ...m, eventTitle: 'UEFA Champions League: 2027 Champion', eventSlug: 'ucl-2027' }),
  );

  const field = detectField(markets[0], markets);
  assert.ok(field);
  assert.equal(field.leader.groupTitle, 'Barcelona');
});
