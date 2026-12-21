/**
 * English concept dictionary.
 *
 * Concrete problem: users ask questions in plain English while Polymarket
 * market titles use their own wording. Searching "lower rates" may find
 * nothing while "rate cut" exists. Each entry groups equivalent phrasings
 * (synonyms, acronyms, brands) under one concept identifier.
 *
 * The first term in each list is the canonical English phrasing: it is used
 * to build search queries.
 */
import { extractNumbers, fold, tokenize } from './text.js';

export const CONCEPTS = [
  // --- Macro / central banks ---
  { id: 'rate_cut', tag: 'economy', terms: ['rate cut', 'cuts rates', 'cut rates', 'lower rates', 'rate cuts'] },
  { id: 'rate_hike', tag: 'economy', terms: ['rate hike', 'hikes rates', 'raise rates', 'rate hikes'] },
  { id: 'fed', tag: 'economy', terms: ['fed', 'fomc', 'federal reserve', 'powell'] },
  { id: 'ecb', tag: 'economy', terms: ['ecb', 'european central bank', 'lagarde'] },
  { id: 'inflation', tag: 'economy', terms: ['inflation', 'cpi', 'consumer price index'] },
  { id: 'recession', tag: 'economy', terms: ['recession', 'hard landing', 'contraction'] },
  { id: 'gdp', tag: 'economy', terms: ['gdp', 'gross domestic product', 'economic growth'] },
  { id: 'unemployment', tag: 'economy', terms: ['unemployment', 'jobless', 'jobless rate'] },
  { id: 'shutdown', tag: 'politics', terms: ['government shutdown', 'shutdown'] },
  { id: 'tariff', tag: 'economy', terms: ['tariff', 'tariffs', 'customs duty', 'import duty'] },
  { id: 'trade_war', tag: 'economy', terms: ['trade war'] },
  // "Will it rise?" is not a stopword: it is the question's PREDICATE. Treating
  // it as a concept forces the retained market to talk about a level or a
  // direction — otherwise "Bitcoin will rise" got answered with a "Satoshi
  // moves bitcoins" market, which is about the same asset but another question.
  {
    id: 'price_move',
    tag: 'economy',
    terms: [
      'rise', 'rises', 'fall', 'falls', 'increase', 'increases', 'decrease', 'decreases',
      'above', 'below', 'reach', 'reaches', 'hit', 'hits', 'higher', 'lower',
      'price', 'prices', 'level', 'levels', 'close', 'closes', 'end of',
    ],
  },

  // --- Crypto ---
  { id: 'bitcoin', tag: 'crypto', terms: ['bitcoin', 'btc'] },
  { id: 'ethereum', tag: 'crypto', terms: ['ethereum', 'ether', 'eth'] },
  { id: 'solana', tag: 'crypto', terms: ['solana', 'sol'] },
  { id: 'crypto', tag: 'crypto', terms: ['crypto', 'cryptocurrency', 'cryptocurrencies', 'digital asset'] },
  { id: 'stablecoin', tag: 'crypto', terms: ['stablecoin', 'stablecoins', 'usdt', 'usdc'] },
  { id: 'etf', tag: 'crypto', terms: ['etf', 'spot etf', 'index fund'] },

  // --- US / world politics ---
  { id: 'election', tag: 'politics', terms: ['election', 'elections', 'presidential election', 'general election', 'parliamentary election'] },
  { id: 'president', tag: 'politics', terms: ['president', 'presidential', 'potus'] },
  { id: 'democrats', tag: 'politics', terms: ['democrat', 'democratic', 'democrats', 'primary', 'primaries'] },
  { id: 'republicans', tag: 'politics', terms: ['republican', 'republicans', 'gop'] },
  { id: 'senate', tag: 'politics', terms: ['senate', 'senatorial'] },
  { id: 'midterms', tag: 'politics', terms: ['midterm', 'midterms', 'midterm elections'] },
  { id: 'supreme_court', tag: 'politics', terms: ['supreme court', 'scotus'] },
  { id: 'trump', tag: 'politics', terms: ['trump', 'donald trump'] },
  { id: 'france', tag: 'politics', terms: ['france', 'french'] },
  { id: 'united_states', tag: 'politics', terms: ['united states', 'usa', 'us', 'american', 'america'] },
  { id: 'candidate', tag: 'politics', terms: ['candidate', 'candidates', 'on the ballot', 'ballot', 'be the nominee'] },
  { id: 'immigration', tag: 'politics', terms: ['immigration', 'immigrant', 'immigration policy'] },

  // --- Geopolitics ---
  { id: 'ukraine', tag: 'geopolitics', terms: ['ukraine', 'ukrainian', 'zelensky'] },
  { id: 'russia', tag: 'geopolitics', terms: ['russia', 'russian', 'putin'] },
  { id: 'ceasefire', tag: 'geopolitics', terms: ['ceasefire', 'truce', 'peace', 'peace deal'] },
  { id: 'iran', tag: 'geopolitics', terms: ['iran', 'iranian'] },
  { id: 'israel', tag: 'geopolitics', terms: ['israel', 'israeli'] },
  { id: 'gaza', tag: 'geopolitics', terms: ['gaza', 'hamas'] },
  { id: 'china', tag: 'geopolitics', terms: ['china', 'chinese', 'beijing'] },
  { id: 'taiwan', tag: 'geopolitics', terms: ['taiwan', 'taiwanese'] },
  { id: 'venezuela', tag: 'geopolitics', terms: ['venezuela', 'maduro'] },
  { id: 'nato', tag: 'geopolitics', terms: ['nato'] },
  { id: 'war', tag: 'geopolitics', terms: ['war', 'military conflict'] },
  { id: 'nuclear', tag: 'geopolitics', terms: ['nuclear', 'nuclear weapon', 'nuclear weapons'] },

  // --- Tech / AI ---
  { id: 'ai', tag: 'ai', terms: ['ai', 'artificial intelligence', 'agi', 'llm'] },
  { id: 'openai', tag: 'ai', terms: ['openai', 'chatgpt', 'gpt'] },
  { id: 'anthropic', tag: 'ai', terms: ['anthropic', 'claude'] },
  { id: 'nvidia', tag: 'tech', terms: ['nvidia', 'nvda', 'jensen huang'] },
  { id: 'apple', tag: 'tech', terms: ['apple', 'iphone', 'tim cook'] },
  { id: 'tesla', tag: 'tech', terms: ['tesla', 'elon musk', 'musk'] },
  { id: 'spacex', tag: 'tech', terms: ['spacex', 'starship'] },
  { id: 'space', tag: 'tech', terms: ['nasa', 'rocket launch', 'moon landing'] },

  // --- Markets / commodities / currencies ---
  { id: 'oil', tag: 'economy', terms: ['oil', 'crude', 'brent', 'wti', 'barrel'] },
  { id: 'gold', tag: 'economy', terms: ['gold', 'gold price', 'ounce of gold'] },
  { id: 'stocks', tag: 'economy', terms: ['s&p 500', 'sp500', 'stock market', 'nasdaq', 'stocks', 'equities'] },
  { id: 'dollar', tag: 'economy', terms: ['dollar', 'usd', 'eur/usd'] },
  { id: 'euro', tag: 'economy', terms: ['euro', 'eur', 'eurozone'] },
  { id: 'yen', tag: 'economy', terms: ['yen', 'jpy', 'boj'] },

  // --- Sports ---
  { id: 'world_cup', tag: 'sports', terms: ['world cup'] },
  { id: 'champions_league', tag: 'sports', terms: ['champions league', 'ucl'] },
  { id: 'ballon_dor', tag: 'sports', terms: ["ballon d'or", 'ballon dor'] },
  { id: 'olympics', tag: 'sports', terms: ['olympics', 'olympic games'] },
  { id: 'nba', tag: 'nba', terms: ['nba', 'nba finals'] },
  { id: 'nfl', tag: 'nfl', terms: ['nfl', 'super bowl'] },
  { id: 'premier_league', tag: 'sports', terms: ['premier league', 'epl'] },
  { id: 'ligue1', tag: 'sports', terms: ['ligue 1', 'ligue1'] },
  { id: 'tennis', tag: 'sports', terms: ['tennis', 'wimbledon', 'roland-garros', 'roland garros', 'us open'] },
  { id: 'formula1', tag: 'sports', terms: ['formula 1', 'f1', 'grand prix'] },
  { id: 'football', tag: 'sports', terms: ['football', 'soccer'] },
  // "Who will win?": separates "win" markets from "qualify" markets.
  { id: 'winner', tag: 'sports', terms: ['winner', 'win', 'wins', 'winning', 'champion'] },
  { id: 'qualify', tag: 'sports', terms: ['qualify', 'qualifies', 'qualification', 'qualifying'] },

  // --- Society / science / culture ---
  // "magnitude" stays a non-concept token: it distinguishes an earthquake
  // question from a market that merely mentions an amount "6".
  { id: 'earthquake', tag: 'climate', terms: ['earthquake', 'earthquakes'] },
  { id: 'hurricane', tag: 'climate', terms: ['hurricane', 'cyclone'] },
  { id: 'climate', tag: 'climate', terms: ['climate', 'global warming', 'climate change'] },
  { id: 'vaccine', tag: 'health', terms: ['vaccine', 'vaccination'] },
  { id: 'pandemic', tag: 'health', terms: ['pandemic', 'outbreak', 'epidemic'] },
  { id: 'oscars', tag: 'culture', terms: ['oscar', 'oscars', 'academy awards'] },
  { id: 'grammy', tag: 'culture', terms: ['grammy', 'grammys'] },
  { id: 'eurovision', tag: 'culture', terms: ['eurovision'] },
  { id: 'nobel', tag: 'science', terms: ['nobel', 'nobel prize'] },

  // --- Months ---
  { id: 'month_january', terms: ['january'] },
  { id: 'month_february', terms: ['february'] },
  { id: 'month_march', terms: ['march'] },
  { id: 'month_april', terms: ['april'] },
  { id: 'month_may', terms: ['may'] },
  { id: 'month_june', terms: ['june'] },
  { id: 'month_july', terms: ['july'] },
  { id: 'month_august', terms: ['august'] },
  { id: 'month_september', terms: ['september'] },
  { id: 'month_october', terms: ['october'] },
  { id: 'month_november', terms: ['november'] },
  { id: 'month_december', terms: ['december'] },
];

/** English determiners: they change the surface, never the topic. */
const DETERMINERS = new Set([
  'the', 'a', 'an', 'this', 'that', 'these', 'those',
  'its', 'their', 'his', 'her', 'our', 'your', 'my',
]);

/**
 * Normalization used for both sides of matching: lowercase, no accents,
 * punctuation (dashes, apostrophes, slash) → spaces, determiners removed.
 *
 * Essential so "cease-fire" matches "cease fire", and "the Fed" matches "fed":
 * otherwise articles break concept recognition and the question is rejected.
 */
export function normalizePhrase(text) {
  return fold(text)
    .replace(/[^a-z0-9]+/g, ' ')
    .split(' ')
    .filter((word) => word && !DETERMINERS.has(word))
    .join(' ');
}

/** normalized term → concept identifier */
const TERM_INDEX = new Map();
/** concept identifier → definition */
const CONCEPT_BY_ID = new Map();

for (const concept of CONCEPTS) {
  CONCEPT_BY_ID.set(concept.id, concept);
  for (const term of concept.terms) {
    const key = normalizePhrase(term);
    if (key && !TERM_INDEX.has(key)) TERM_INDEX.set(key, concept.id);
  }
}

export function conceptById(id) {
  return CONCEPT_BY_ID.get(id) || null;
}

/** Canonical English phrasing of a concept (used to build a query). */
export function canonicalTerm(id) {
  return CONCEPT_BY_ID.get(id)?.terms[0] || id;
}

/** Internal token representing a concept in scoring. */
export function conceptToken(id) {
  return `@${id}`;
}

/**
 * Detect concepts present in a text (whole-word/phrase match: "ai" does not
 * match "said").
 * @returns {Set<string>} concept identifiers
 */
export function matchConcepts(text) {
  const padded = ` ${normalizePhrase(text)} `;
  const found = new Set();
  for (const [term, id] of TERM_INDEX) {
    if (found.has(id)) continue;
    if (padded.includes(` ${term} `)) found.add(id);
  }
  return found;
}

/**
 * Decompose a question into a "semantic query":
 *   - recognized concepts (their phrasing is removed from the text)
 *   - remaining tokens not covered by a concept (the real unknown topic)
 *   - numbers
 *
 * This split distinguishes "the price of bread" (no concept, unknown tokens)
 * from "the price of Bitcoin" (bitcoin concept recognized).
 */
export function analyzeQuery(question) {
  const pairs = [];
  for (const concept of CONCEPTS) {
    for (const term of concept.terms) {
      const key = normalizePhrase(term);
      if (key) pairs.push([key, concept.id]);
    }
  }
  pairs.sort((a, b) => b[0].length - a[0].length);

  let masked = ` ${normalizePhrase(question)} `;
  const concepts = new Set();
  for (const [term, id] of pairs) {
    const needle = ` ${term} `;
    if (!masked.includes(needle)) continue;
    concepts.add(id);
    masked = masked.split(needle).join(' ');
  }

  const residual = masked.trim();
  const residualTokens = tokenize(residual).filter((token) => !/^\d+$/.test(token));

  return {
    concepts,
    residualTokens,
    numbers: extractNumbers(question),
    searched: [...[...concepts].map((id) => `@${id}`), ...residualTokens],
  };
}
