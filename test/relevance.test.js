/**
 * Régression de la porte de pertinence — la promesse centrale de l'outil :
 * ne trancher que si Polymarket cote réellement le sujet posé.
 *
 * Le corpus reproduit les marchés que l'audit avait trouvés en ligne : un champ
 * « France 2027 » très liquide, un champ « US 2028 » et sa primaire démocrate,
 * plus les marchés qui répondaient à tort aux questions hors sujet
 * (rugby France Elite, température mondiale, séisme de Los Angeles, NBA, etc.).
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
    // Volontairement PLUS liquide que le champ de l'élection générale :
    // l'ancien code ancrait le champ sur le plus liquide, pas sur le meilleur sujet.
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

  // Les marchés qui répondaient à tort aux questions hors sujet de l'audit.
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

/** Sélection + brief, sans réseau. */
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
 * Le tableau hors sujet de l'audit : chacune de ces questions recevait une
 * réponse citée et assurée (« Le prix du pain » → Marine Le Pen 43 %).
 */
const OFF_TOPIC = [
  'Quelle est la capitale de la France ?',
  'Quel temps fera-t-il à Paris demain ?',
  'Combien de séismes de magnitude 6 en janvier 2027 ?',
  'Que va-t-il se passer en 2027 ?',
  'Est-ce que mon chat va guérir ?',
  'Qui va gagner le match de foot de samedi ?',
  'Le prix du pain va-t-il augmenter ?',
  'Est-ce que je vais réussir mon examen ?',
  'Qui sera le prochain pape ?',
];

for (const question of OFF_TOPIC) {
  test(`refus honnête : ${question}`, () => {
    const { decision, brief } = analyze(question);
    assert.equal(decision.relevant, false, `« ${question} » ne doit pas être tranchée`);
    assert.equal(brief.kind, 'none');
    assert.equal(brief.sources.length, 0, 'un refus ne cite aucun marché');
    assert.equal(brief.primary, null);
    assert.match(brief.headline, /ne cote pas de marché/);
  });
}

test('le prix du pain ne se répond plus avec Marine Le Pen', () => {
  const { decision, best, brief } = analyze('Le prix du pain va-t-il augmenter ?');
  assert.equal(decision.relevant, false);
  assert.doesNotMatch(brief.conclusion, /Le Pen/);
  assert.doesNotMatch(JSON.stringify(brief.sources), /Le Pen/);
  assert.ok(!/Le Pen/.test(best?.question ?? ''), 'le top-1 lexical ne doit même pas être le champ français');
});

test('le champ 2028 est l’élection générale, pas la primaire démocrate (pourtant plus liquide)', () => {
  const result = analyze('Qui sera le prochain président des États-Unis en 2028 ?');
  assert.equal(result.decision.relevant, true);
  assert.equal(result.decision.eventSlug, 'presidential-election-winner-2028');
  assert.equal(result.field?.eventSlug, 'presidential-election-winner-2028');
  assert.equal(result.brief.kind, 'field');
  assert.match(result.brief.field?.title ?? '', /2028/);
  assert.ok(result.brief.sources.length >= 3, 'le classement complet est cité');
  assert.ok(result.brief.sources.every((s) => s.url.includes('polymarket.com')));
});

test('les deux formulations de la présidentielle US 2028 donnent la même réponse', () => {
  const first = analyze('Qui sera le prochain président des États-Unis en 2028 ?');
  const second = analyze('Qui va gagner la présidentielle américaine de 2028 ?');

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

test('le champ français reste correct (pas de bascule vers le basket)', () => {
  const result = analyze('Qui sera le président de la France en 2027 ?');
  assert.equal(result.decision.relevant, true);
  assert.equal(result.decision.eventSlug, 'next-french-presidential-election');
  assert.match(result.brief.headline, /Le Pen/);
});

test('le prédicat compte : « Bitcoin va monter » ne se répond pas avec Satoshi', () => {
  const { decision, markets } = analyze('Est-ce que Bitcoin va monter ?');
  assert.equal(decision.relevant, true);
  assert.equal(markets[0].id, BITCOIN_PRICE.id);
  assert.notEqual(markets[0].id, SATOSHI_MOVE.id);
});

test('une question de niveau chiffré retrouve le marché de niveau', () => {
  const { decision, markets } = analyze('Bitcoin au-dessus de 100 000 dollars fin 2026 ?');
  assert.equal(decision.relevant, true);
  assert.equal(markets[0].id, BITCOIN_PRICE.id);
});

test('les possessifs ne cassent plus les concepts : « baisser ses taux »', () => {
  const ecb = analyze('La BCE va-t-elle baisser ses taux ?');
  assert.equal(ecb.decision.relevant, true);
  assert.equal(ecb.markets[0].id, ECB_CUT.id);

  const fed = analyze('La Fed va-t-elle baisser les taux en janvier 2027 ?');
  assert.equal(fed.decision.relevant, true);
  assert.equal(fed.markets[0].id, FED_JANUARY.id);
});

test('les sujets réellement cotés restent tranchés', () => {
  assert.equal(analyze('Qui va gagner la Ligue des champions 2027 ?').decision.eventSlug, 'ucl-2027');
  assert.equal(analyze("Qui va gagner le Ballon d'or 2027 ?").decision.eventSlug, 'ballon-dor-2027');
  assert.equal(analyze('Est-ce que Le Pen sera candidate en 2027 ?').decision.relevant, true);
  assert.equal(
    analyze("L'Ukraine et la Russie vont-elles faire la paix en 2027 ?").markets[0].id,
    PEACE_DEAL.id,
  );
});

test('un événement ne se qualifie pas sur la couverture d’un autre', () => {
  const result = analyze('Qui sera le prochain président des États-Unis en 2028 ?');
  const anchor = result.field?.anchor;
  assert.ok(anchor, 'le champ expose son marché d’ancrage');
  assert.equal(anchor.eventSlug, result.field.eventSlug);
  assert.ok((anchor.match?.coverage ?? 0) >= 0.55);
});
