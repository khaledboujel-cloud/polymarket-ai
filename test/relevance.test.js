/**
 * Regression for the relevance gate — the tool's core promise: only decide
 * when Polymarket really lists the topic asked.
 *
 * The corpus reproduces the markets the audit found online: a very liquid
 * "France 2027" field, a "US 2028" field and its Democratic primary, plus the
 * markets that wrongly answered off-topic questions (France Elite rugby,
 * global temperature, Los Angeles earthquake, NBA, etc.).
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { buildBrief } from '../src/answer.js';
import { evaluateMarkets } from '../src/retrieve.js';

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
    groupTitle: null,
    yesPrice: 0.3,
    noPrice: 0.7,
    bestBid: null,
    bestAsk: null,
    spread: 0.01,
    lastTrade: null,
    volume24h: 1000,
    volumeTotal: 10_000,
    liquidity: 100_000,
    openInterest: null,
    change24h: null,
    change1w: null,
    endDate: '2027-06-01T00:00:00Z',
    startDate: null,
    resolutionSource: null,
    rules: '',
    rulesSnippet: '',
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

function fieldMarket({ name, question, eventTitle, eventSlug, tags, price, liquidity }) {
  return market({
    question,
    groupTitle: name,
    yesPrice: price,
    eventTitle,
    eventSlug,
    tags,
    liquidity,
  });
}

const frenchElection = (name, price) =>
  fieldMarket({
    name,
    price,
    question: `Will ${name} win the 2027 French presidential election?`,
    eventTitle: 'Next French Presidential Election',
    eventSlug: 'next-french-presidential-election',
    tags: ['French Election', 'France', 'Politics'],
    liquidity: 830_000,
  });

const usElection = (name, price) =>
  fieldMarket({
    name,
    price,
    question: `Will ${name} win the 2028 US Presidential Election?`,
    eventTitle: 'Presidential Election Winner 2028',
    eventSlug: 'presidential-election-winner-2028',
    tags: ['US Election', 'Politics'],
    liquidity: 600_000,
  });

const democraticNominee = (name, price) =>
  fieldMarket({
    name,
    price,
    question: `Will ${name} win the 2028 Democratic presidential nomination?`,
    eventTitle: 'Democratic Presidential Nominee 2028',
    eventSlug: 'democratic-presidential-nominee-2028',
    tags: ['Democratic Primary', 'Politics'],
    // Deliberately MORE liquid than the general election field: the old code
    // anchored the field on the most liquid one, not on the best topic.
    liquidity: 950_000,
  });

const ucl = (name, price) =>
  fieldMarket({
    name,
    price,
    question: `Will ${name} win the 2027 Champions League?`,
    eventTitle: 'UEFA Champions League: 2027 Champion',
    eventSlug: 'ucl-2027',
    tags: ['Champions League', 'Sports'],
    liquidity: 400_000,
  });

const ballonDor = (name, price) =>
  fieldMarket({
    name,
    price,
    question: `Will ${name} win the 2027 Ballon d'Or?`,
    eventTitle: "Ballon d'Or Winner 2027",
    eventSlug: 'ballon-dor-2027',
    tags: ['Ballon dOr', 'Sports'],
    liquidity: 300_000,
  });

const BITCOIN_PRICE = market({
  question: 'Will Bitcoin reach $100,000 by December 31, 2026?',
  tags: ['Crypto', 'Bitcoin'],
  liquidity: 700_000,
});

const SATOSHI_MOVE = market({
  question: 'Will Satoshi move any Bitcoin in 2026?',
  tags: ['Crypto', 'Bitcoin'],
  liquidity: 800_000,
});

const ECB_CUT = market({
  question: 'ECB rate cut in 2026?',
  eventTitle: 'ECB Decision',
  eventSlug: 'ecb-decision',
  tags: ['Economy', 'ECB'],
});

const FED_JANUARY = market({
  question: 'Fed rate cut in January 2027?',
  eventTitle: 'Fed Decision in January',
  eventSlug: 'fed-decision-in-january',
  tags: ['Economy', 'Fed'],
  yesPrice: 0.24,
});

const PEACE_DEAL = market({
  question: 'Will Russia and Ukraine sign a peace deal in 2027?',
  tags: ['Russia', 'Ukraine'],
});

const CORPUS = [
  frenchElection('Marine Le Pen', 0.43),
  frenchElection('David Lisnard', 0.36),
  frenchElection('Édouard Philippe', 0.31),
  frenchElection('Jean-Luc Mélenchon', 0.11),

  usElection('JD Vance', 0.28),
  usElection('Jon Ossoff', 0.19),
  usElection('Gavin Newsom', 0.17),
  usElection('Nikki Haley', 0.09),

  democraticNominee('Gavin Newsom', 0.33),
  democraticNominee('Kamala Harris', 0.21),
  democraticNominee('Josh Shapiro', 0.12),

  ucl('Barcelona', 0.23),
  ucl('Real Madrid', 0.2),
  ucl('Arsenal', 0.13),

  ballonDor('Kylian Mbappé', 0.35),
  ballonDor('Erling Haaland', 0.22),
  ballonDor('Vinicius Junior', 0.15),

  // The markets that wrongly answered the audit's off-topic questions.
  market({
    question: 'Will Stade Rochelais La Rochelle win the 2026-27 France Elite 2 championship?',
    tags: ['France', 'Sports'],
    liquidity: 900_000,
  }),
  market({
    question: 'Will global temperature increase by less than 1.60 °C in 2026?',
    tags: ['Climate'],
    liquidity: 200_000,
  }),
  market({
    question: 'Magnitude 6.5+ earthquake in LA before 2027?',
    tags: ['Earthquake'],
    liquidity: 400_000,
  }),
  market({
    question: 'Will the Lakers win the 2027 NBA championship?',
    eventTitle: 'NBA: 2027 Champion',
    eventSlug: 'nba-2027',
    tags: ['NBA', 'Sports'],
    liquidity: 500_000,
  }),
  market({
    question: 'Counter-Strike: G2 vs THE ONE - Map 2 Winner',
    tags: ['Esports'],
    liquidity: 150_000,
  }),
  market({ question: 'Will Palmer Luckey pay off his mortgage?', liquidity: 50_000 }),

  BITCOIN_PRICE,
  SATOSHI_MOVE,
  ECB_CUT,
  FED_JANUARY,
  PEACE_DEAL,
  market({
    question: 'Will Marine Le Pen be a candidate in the 2027 French presidential election?',
    tags: ['French Election', 'France'],
  }),
  market({
    question: 'Will the US national average gas price be less than $3.41 in 2026?',
    tags: ['Oil', 'Economy'],
  }),
];

/** Selection + brief, without network. */
function analyze(question) {
  const result = evaluateMarkets(question, CORPUS);
  const markets = result.field ? result.field.markets : result.best ? [result.best] : [];
  const brief = buildBrief(
    { ...result, relevance: result.decision, query: question, markets, stats: {} },
    { llmEnabled: false },
  );
  return { ...result, markets, brief };
}

/**
 * The audit's off-topic table: each of these questions used to receive a
 * confident cited answer ("the price of bread" → Marine Le Pen 43%).
 */
const OFF_TOPIC = [
  'What is the capital of France?',
  'What will the weather in Paris be tomorrow?',
  'How many magnitude 6 earthquakes in January 2027?',
  'What will happen in 2027?',
  'Will my cat recover?',
  "Who will win Saturday's football match?",
  'Will the price of bread go up?',
  'Will I pass my exam?',
  'Who will be the next pope?',
];

for (const question of OFF_TOPIC) {
  test(`honest refusal: ${question}`, () => {
    const { decision, brief } = analyze(question);
    assert.equal(decision.relevant, false, `"${question}" must not be decided`);
    assert.equal(brief.kind, 'none');
    assert.equal(brief.sources.length, 0, 'a refusal cites no market');
    assert.equal(brief.primary, null);
    assert.match(brief.headline, /does not list a market/);
  });
}

test('the price of bread is no longer answered with Marine Le Pen', () => {
  const { decision, best, brief } = analyze('Will the price of bread go up?');
  assert.equal(decision.relevant, false);
  assert.doesNotMatch(brief.conclusion, /Le Pen/);
  assert.doesNotMatch(JSON.stringify(brief.sources), /Le Pen/);
  assert.ok(!/Le Pen/.test(best?.question ?? ''), 'the lexical top-1 must not even be the French field');
});

test('the 2028 field is the general election, not the Democratic primary (though more liquid)', () => {
  const result = analyze('Who will be the next president of the United States in 2028?');
  assert.equal(result.decision.relevant, true);
  assert.equal(result.decision.eventSlug, 'presidential-election-winner-2028');
  assert.equal(result.field?.eventSlug, 'presidential-election-winner-2028');
  assert.equal(result.brief.kind, 'field');
  assert.match(result.brief.field?.title ?? '', /2028/);
  assert.ok(result.brief.sources.length >= 3, 'the full ranking is cited');
  assert.ok(result.brief.sources.every((s) => s.url.includes('polymarket.com')));
});

test('both phrasings of the 2028 US presidential election give the same answer', () => {
  const first = analyze('Who will be the next president of the United States in 2028?');
  const second = analyze('Who will win the 2028 US presidential election?');

  assert.equal(first.decision.relevant, true);
  assert.equal(second.decision.relevant, true);
  assert.equal(first.decision.eventSlug, second.decision.eventSlug);
  assert.equal(first.brief.field?.title, second.brief.field?.title);
  assert.match(first.brief.field?.title ?? '', /2028/);
  assert.deepEqual(
    first.brief.sources.map((s) => s.label),
    second.brief.sources.map((s) => s.label),
  );
});

test('the French field stays correct (no switch to basketball)', () => {
  const result = analyze('Who will be the president of France in 2027?');
  assert.equal(result.decision.relevant, true);
  assert.equal(result.decision.eventSlug, 'next-french-presidential-election');
  assert.match(result.brief.headline, /Le Pen/);
});

test('the predicate matters: "Bitcoin will rise" is not answered with Satoshi', () => {
  const { decision, markets } = analyze('Will Bitcoin rise?');
  assert.equal(decision.relevant, true);
  assert.equal(markets[0].id, BITCOIN_PRICE.id);
  assert.notEqual(markets[0].id, SATOSHI_MOVE.id);
});

test('a numeric level question finds the level market', () => {
  const { decision, markets } = analyze('Will Bitcoin be above 100 000 dollars by the end of 2026?');
  assert.equal(decision.relevant, true);
  assert.equal(markets[0].id, BITCOIN_PRICE.id);
});

test('possessives no longer break concepts: "cut its rates"', () => {
  const ecb = analyze('Will the ECB cut its rates?');
  assert.equal(ecb.decision.relevant, true);
  assert.equal(ecb.markets[0].id, ECB_CUT.id);

  const fed = analyze('Will the Fed cut rates in January 2027?');
  assert.equal(fed.decision.relevant, true);
  assert.equal(fed.markets[0].id, FED_JANUARY.id);
});

test('genuinely listed topics are still decided', () => {
  assert.equal(analyze('Who will win the 2027 Champions League?').decision.eventSlug, 'ucl-2027');
  assert.equal(analyze("Who will win the 2027 Ballon d'Or?").decision.eventSlug, 'ballon-dor-2027');
  assert.equal(analyze('Will Le Pen be a candidate in 2027?').decision.relevant, true);
  assert.equal(
    analyze('Will Ukraine and Russia make peace in 2027?').markets[0].id,
    PEACE_DEAL.id,
  );
});

test('an event does not qualify on another event\'s coverage', () => {
  const result = analyze('Who will be the next president of the United States in 2028?');
  const anchor = result.field?.anchor;
  assert.ok(anchor, 'the field exposes its anchor market');
  assert.equal(anchor.eventSlug, result.field.eventSlug);
  assert.ok((anchor.match?.coverage ?? 0) >= 0.55);
});
