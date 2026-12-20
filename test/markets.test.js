/**
 * Catalogue suivi : éligibilité, sélection par catégorie, normalisation,
 * enrichissement CLOB/historique et calcul de variation 24 h.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  applyLiveData,
  computeHistoryChange,
  downsampleHistory,
  fetchTrackedMarkets,
  isTrackedCandidate,
  normalizeTrackedMarket,
  pickOutcomeIndex,
  selectTrackedMarkets,
} from '../src/markets.js';

const NOW = Date.parse('2026-12-20T12:00:00Z');

function rawMarket(overrides = {}) {
  return {
    id: '100',
    question: 'Will X happen?',
    slug: 'will-x-happen',
    active: true,
    closed: false,
    acceptingOrders: true,
    outcomes: '["Yes","No"]',
    outcomePrices: '["0.45","0.55"]',
    clobTokenIds: '["tok-yes","tok-no"]',
    endDate: '2027-06-01T00:00:00Z',
    volume24hr: 50_000,
    volume1wk: 200_000,
    liquidityNum: 30_000,
    description: 'Resolves YES if X happens before the deadline.',
    bestBid: 0.44,
    bestAsk: 0.46,
    spread: 0.02,
    ...overrides,
  };
}

const POLITICS = { slug: 'politique', label: 'Politique', tag: 'politics' };
const CRYPTO = { slug: 'crypto', label: 'Crypto', tag: 'crypto' };

test('éligibilité : binaire, ouvert, futur, liquide et prix non extrême', () => {
  assert.equal(isTrackedCandidate(rawMarket(), NOW), true);
  assert.equal(isTrackedCandidate(rawMarket({ closed: true }), NOW), false);
  assert.equal(isTrackedCandidate(rawMarket({ active: false }), NOW), false);
  assert.equal(isTrackedCandidate(rawMarket({ acceptingOrders: false }), NOW), false);
  assert.equal(isTrackedCandidate(rawMarket({ outcomes: '["Yes","No","Maybe"]', outcomePrices: '["0.4","0.3","0.3"]' }), NOW), false);
  assert.equal(isTrackedCandidate(rawMarket({ outcomePrices: '["0.01","0.99"]' }), NOW), false);
  assert.equal(isTrackedCandidate(rawMarket({ outcomePrices: '["0.99","0.01"]' }), NOW), false);
  assert.equal(isTrackedCandidate(rawMarket({ endDate: '2026-12-20T11:00:00Z' }), NOW), false);
  assert.equal(isTrackedCandidate(rawMarket({ clobTokenIds: '["only-one"]' }), NOW), false);
  assert.equal(isTrackedCandidate(rawMarket({ liquidityNum: 100, volume24hr: 0, volume1wk: 100 }), NOW), false);
  assert.equal(isTrackedCandidate(null, NOW), false);
});

test('l’issue suivie est « Yes » si présent, sinon la première', () => {
  assert.equal(pickOutcomeIndex(['Yes', 'No']), 0);
  assert.equal(pickOutcomeIndex(['No', 'Yes']), 1);
  assert.equal(pickOutcomeIndex(['Bengals', 'Panthers']), 0);
});

test('sélection : un marché par événement, plafond par catégorie, dédoublonnage', () => {
  const event1 = {
    id: 'e1',
    title: 'Event 1',
    markets: [
      rawMarket({ id: 'A', volume24hr: 10_000 }),
      rawMarket({ id: 'B', volume24hr: 90_000 }),
    ],
  };
  const event2 = {
    id: 'e2',
    title: 'Event 2',
    markets: [rawMarket({ id: 'C', volume24hr: 50_000 })],
  };
  const event3 = {
    id: 'e3',
    title: 'Event 3',
    markets: [rawMarket({ id: 'B', volume24hr: 70_000, slug: 'b-crypto' }), rawMarket({ id: 'D', volume24hr: 80_000 })],
  };

  const selected = selectTrackedMarkets(
    [
      { category: POLITICS, events: [event1, event2] },
      { category: CRYPTO, events: [event3] },
    ],
    { perCategory: 2, limit: 3, now: NOW },
  );

  assert.deepEqual(
    selected.map((s) => s.raw.id),
    ['B', 'C', 'D'],
    'B gagne la place de son événement, C complète la politique, D vient du crypto sans doublon',
  );
  assert.equal(selected[0].category.slug, 'politique');

  const limited = selectTrackedMarkets([{ category: POLITICS, events: [event1, event2] }], {
    perCategory: 1,
    limit: 5,
    now: NOW,
  });
  assert.deepEqual(limited.map((s) => s.raw.id), ['B']);
});

test('normalisation : OUI/NON, ordre inversé et marchés à deux noms', () => {
  const event = { id: 'e1', title: 'Event', slug: 'event-slug', tags: [{ slug: 'politics' }] };
  const yes = normalizeTrackedMarket(rawMarket(), event, POLITICS, NOW);
  assert.equal(yes.id, '100');
  assert.equal(yes.isYesNo, true);
  assert.equal(yes.outcomeIndex, 0);
  assert.equal(yes.outcomeLabel, 'Yes');
  assert.equal(yes.gammaPrice, 0.45);
  assert.equal(yes.priceSource, 'gamma');
  assert.equal(yes.url, 'https://polymarket.com/market/will-x-happen');
  assert.equal(yes.eventTitle, 'Event');
  assert.deepEqual(yes.category, { slug: 'politique', label: 'Politique', tag: 'politics' });
  assert.deepEqual(yes.tags, ['politics']);

  const reversed = normalizeTrackedMarket(
    rawMarket({ outcomes: '["No","Yes"]', outcomePrices: '["0.7","0.3"]', clobTokenIds: '["tok-no","tok-yes"]' }),
    event,
    POLITICS,
    NOW,
  );
  assert.equal(reversed.outcomeIndex, 1);
  assert.equal(reversed.outcomeLabel, 'Yes');
  assert.equal(reversed.otherOutcomeLabel, 'No');
  assert.equal(reversed.gammaPrice, 0.3);
  assert.equal(reversed.tokenIds[reversed.outcomeIndex], 'tok-yes');

  const teams = normalizeTrackedMarket(
    rawMarket({ outcomes: '["Bengals","Panthers"]', outcomePrices: '["0.48","0.52"]' }),
    event,
    { slug: 'sport', label: 'Sport', tag: 'sports' },
    NOW,
  );
  assert.equal(teams.isYesNo, false);
  assert.equal(teams.outcomeLabel, 'Bengals');
  assert.equal(teams.otherOutcomeLabel, 'Panthers');
  assert.equal(teams.outcomeIndex, 0);
});

test('variation 24 h : base au plus proche de −24 h, sinon historique court', () => {
  const dense = {
    points: [
      { t: 1000, p: 0.3 },
      { t: 1000 + 24 * 3600 - 600, p: 0.4 }, // ~24 h 10 min avant le dernier point
      { t: 1000 + 36 * 3600, p: 0.5 },
      { t: 1000 + 48 * 3600, p: 0.55 },
    ],
  };
  const change = computeHistoryChange(dense, 0.58);
  assert.equal(change.basis, '24h');
  assert.equal(change.basePrice, 0.4);
  assert.ok(Math.abs(change.change - 0.18) < 1e-9);
  assert.ok(change.spanHours > 23.5);

  const short = {
    points: [
      { t: 1000, p: 0.4 },
      { t: 1000 + 2 * 3600, p: 0.5 },
    ],
  };
  const shortChange = computeHistoryChange(short, 0.5);
  assert.equal(shortChange.basis, 'historique');
  assert.ok(Math.abs(shortChange.change - 0.1) < 1e-9);
  assert.equal(shortChange.spanHours, 2);
  assert.equal(computeHistoryChange(null, 0.5), null);
});

test('applyLiveData : le carnet CLOB prime, puis le midpoint, puis Gamma', () => {
  const event = { id: 'e1', title: 'Event', slug: 'event' };
  const base = () => normalizeTrackedMarket(rawMarket(), event, POLITICS, NOW);

  const withBook = base();
  applyLiveData(
    withBook,
    {
      book: {
        bids: [{ price: 0.44, size: 100 }, { price: 0.43, size: 50 }],
        asks: [{ price: 0.46, size: 80 }],
        bestBid: 0.44,
        bestAsk: 0.46,
        mid: 0.45,
        lastTrade: 0.455,
      },
    },
    NOW,
  );
  assert.equal(withBook.price, 0.45);
  assert.equal(withBook.priceSource, 'clob-book');
  assert.equal(withBook.spread, 0.02);
  assert.equal(withBook.book.bids.length, 2);
  assert.equal(withBook.book.asks.length, 1);

  const withMid = base();
  applyLiveData(withMid, { midpoint: 0.47 }, NOW);
  assert.equal(withMid.price, 0.47);
  assert.equal(withMid.priceSource, 'clob-midpoint');
  assert.equal(withMid.bestBid, 0.44, 'les valeurs Gamma servent de repli pour la fourchette');

  const noLive = base();
  applyLiveData(noLive, {}, NOW);
  assert.equal(noLive.price, 0.45);
  assert.equal(noLive.priceSource, 'gamma');

  const withHistory = base();
  const history = {
    points: [
      { t: NOW / 1000 - 50 * 3600, p: 0.2 },
      { t: NOW / 1000 - 24 * 3600 - 600, p: 0.3 },
      { t: NOW / 1000, p: 0.45 },
    ],
    firstPrice: 0.2,
    lastPrice: 0.45,
  };
  applyLiveData(withHistory, { midpoint: 0.45, history, historyUpdatedAt: '2026-12-20T11:55:00.000Z' }, NOW);
  assert.equal(withHistory.change24hBasis, '24h');
  assert.ok(Math.abs(withHistory.change24h - 0.15) < 1e-9);
  assert.equal(withHistory.historyUpdatedAt, '2026-12-20T11:55:00.000Z');
});

test('downsampleHistory réduit sans perdre les extrémités', () => {
  const points = Array.from({ length: 2016 }, (_, i) => ({ t: i * 300, p: i / 2016 }));
  const compact = downsampleHistory({ points, interval: '1w' }, 240);
  assert.equal(compact.points.length, 240);
  assert.deepEqual(compact.points[0], points[0]);
  assert.deepEqual(compact.points[compact.points.length - 1], points[points.length - 1]);
  assert.equal(compact.interval, '1w');
  assert.equal(downsampleHistory({ points: points.slice(0, 10) }, 240).points.length, 10);
});

test('fetchTrackedMarkets : enrichit, réutilise l’historique récent et isole les pannes', async () => {
  const eventsByTag = {
    politics: [
      {
        id: 'e1',
        title: 'Event 1',
        slug: 'event-1',
        markets: [rawMarket({ id: '101', slug: 'will-x', question: 'Will X happen?' })],
      },
    ],
    crypto: [
      {
        id: 'e2',
        title: 'Event 2',
        slug: 'event-2',
        markets: [rawMarket({ id: '202', slug: 'will-btc', question: 'Will BTC moon?', outcomes: '["Yes","No"]' })],
      },
    ],
  };
  let historyCalls = 0;
  const deps = {
    fetchCategoryEvents: async (tag) => eventsByTag[tag] || [],
    fetchBook: async () => ({
      bids: [{ price: 0.44, size: 100 }],
      asks: [{ price: 0.46, size: 100 }],
      bestBid: 0.44,
      bestAsk: 0.46,
      mid: 0.45,
      lastTrade: 0.45,
    }),
    fetchMidpoint: async () => null,
    fetchPriceHistory: async () => {
      historyCalls += 1;
      return {
        points: [
          { t: NOW / 1000 - 50 * 3600, p: 0.3 },
          { t: NOW / 1000 - 25 * 3600, p: 0.4 },
          { t: NOW / 1000, p: 0.45 },
        ],
        interval: '1w',
      };
    },
  };

  const result = await fetchTrackedMarkets({
    categories: [POLITICS, CRYPTO],
    perCategory: 1,
    limit: 5,
    now: NOW,
    deps,
  });
  assert.equal(result.markets.length, 2);
  assert.equal(result.errors.length, 0);
  assert.equal(historyCalls, 2);
  assert.equal(result.markets[0].priceSource, 'clob-book');
  assert.equal(result.categories.find((c) => c.slug === 'politique').count, 1);

  // Deuxième passage 5 min plus tard : l'historique récent est réutilisé.
  const again = await fetchTrackedMarkets({
    categories: [POLITICS, CRYPTO],
    perCategory: 1,
    limit: 5,
    now: NOW + 5 * 60_000,
    previous: result.markets,
    deps,
  });
  assert.equal(again.markets.length, 2);
  assert.equal(historyCalls, 2, 'aucun nouvel appel d’historique avant 30 min');

  // Une catégorie en panne n'empêche pas les autres de remonter.
  const partial = await fetchTrackedMarkets({
    categories: [POLITICS, CRYPTO],
    perCategory: 1,
    limit: 5,
    now: NOW,
    deps: {
      ...deps,
      fetchCategoryEvents: async (tag) => {
        if (tag === 'politics') throw new Error('Gamma indisponible');
        return eventsByTag[tag];
      },
    },
  });
  assert.equal(partial.markets.length, 1);
  assert.equal(partial.errors.length, 1);
  assert.match(partial.errors[0].message, /Gamma indisponible/);

  // Toutes les catégories en panne : l'erreur remonte.
  await assert.rejects(
    () =>
      fetchTrackedMarkets({
        categories: [POLITICS],
        now: NOW,
        deps: {
          ...deps,
          fetchCategoryEvents: async () => {
            throw new Error('réseau coupé');
          },
        },
      }),
    /réseau coupé/,
  );
});
