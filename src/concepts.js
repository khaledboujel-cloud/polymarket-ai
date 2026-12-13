/**
 * Dictionnaire de CONCEPTS bilingue FR ↔ EN.
 *
 * Problème concret : l'utilisateur pose sa question en français, les marchés
 * Polymarket sont en anglais. Chercher "baisser les taux" ne trouve rien,
 * alors que "rate cut" existe. Chaque entrée regroupe donc les formulations
 * équivalentes (FR, EN, sigles, marques) sous un même identifiant de concept.
 *
 * Le premier terme de chaque liste est la formulation anglaise canonique :
 * elle sert à construire des requêtes de recherche exploitables.
 */
import { extractNumbers, fold, tokenize } from './text.js';

export const CONCEPTS = [
  // --- Macro / banques centrales ---
  { id: 'rate_cut', tag: 'economy', terms: ['rate cut', 'cuts rates', 'cut rates', 'lower rates', 'baisser les taux', 'baisse des taux', 'baisse de taux', 'reduire les taux'] },
  { id: 'rate_hike', tag: 'economy', terms: ['rate hike', 'hikes rates', 'raise rates', 'hausse des taux', 'remonter les taux', 'augmentation des taux', 'augmenter les taux'] },
  { id: 'fed', tag: 'economy', terms: ['fed', 'fomc', 'federal reserve', 'reserve federale', 'powell'] },
  { id: 'ecb', tag: 'economy', terms: ['ecb', 'bce', 'european central bank', 'banque centrale europeenne', 'lagarde'] },
  { id: 'inflation', tag: 'economy', terms: ['inflation', 'cpi', 'consumer price index', 'prix a la consommation'] },
  { id: 'recession', tag: 'economy', terms: ['recession', 'hard landing', 'contraction'] },
  { id: 'gdp', tag: 'economy', terms: ['gdp', 'pib', 'gross domestic product', 'croissance economique'] },
  { id: 'unemployment', tag: 'economy', terms: ['unemployment', 'jobless', 'chomage', 'taux de chomage'] },
  { id: 'shutdown', tag: 'politics', terms: ['government shutdown', 'shutdown', 'shutdown gouvernemental'] },
  { id: 'tariff', tag: 'economy', terms: ['tariff', 'tariffs', 'douane', 'douanes', 'droits de douane', 'tarif douanier'] },
  { id: 'trade_war', tag: 'economy', terms: ['trade war', 'guerre commerciale'] },
  // « va-t-il monter ? » n'est pas un mot-outil : c'est le PRÉDICAT de la
  // question. Le traiter comme un concept oblige le marché retenu à parler de
  // niveau ou de direction — sinon « Bitcoin va monter » se répondait avec un
  // marché « Satoshi déplace des bitcoins », qui parle du même actif mais d'une
  // autre question.
  {
    id: 'price_move',
    tag: 'economy',
    terms: [
      'rise', 'rises', 'fall', 'falls', 'increase', 'increases', 'decrease', 'decreases',
      'above', 'below', 'reach', 'reaches', 'hit', 'hits', 'higher', 'lower',
      'price', 'prices', 'level', 'levels', 'close', 'closes', 'end of',
      'monter', 'monte', 'baisser', 'baisse', 'augmenter', 'augmente', 'hausse',
      'atteindre', 'atteint', 'depasser', 'depasse', 'au-dessus', 'en dessous',
    ],
  },

  // --- Crypto ---
  { id: 'bitcoin', tag: 'crypto', terms: ['bitcoin', 'btc'] },
  { id: 'ethereum', tag: 'crypto', terms: ['ethereum', 'ether', 'eth'] },
  { id: 'solana', tag: 'crypto', terms: ['solana', 'sol'] },
  { id: 'crypto', tag: 'crypto', terms: ['crypto', 'cryptocurrency', 'cryptomonnaie', 'cryptocurrencies', 'digital asset'] },
  { id: 'stablecoin', tag: 'crypto', terms: ['stablecoin', 'stablecoins', 'usdt', 'usdc'] },
  { id: 'etf', tag: 'crypto', terms: ['etf', 'spot etf', 'index fund'] },

  // --- Politique US / FR ---
  { id: 'election', tag: 'politics', terms: ['election', 'elections', 'presidential election', 'election presidentielle', 'presidentielle', 'legislatives'] },
  { id: 'president', tag: 'politics', terms: ['president', 'presidential', 'potus', 'president de la republique'] },
  { id: 'democrats', tag: 'politics', terms: ['democrat', 'democratic', 'democrats', 'democrate', 'primary', 'primaire'] },
  { id: 'republicans', tag: 'politics', terms: ['republican', 'republicans', 'republicain', 'gop'] },
  { id: 'senate', tag: 'politics', terms: ['senate', 'senat', 'senatorial'] },
  { id: 'midterms', tag: 'politics', terms: ['midterm', 'midterms', 'midterm elections'] },
  { id: 'supreme_court', tag: 'politics', terms: ['supreme court', 'cour supreme', 'scotus'] },
  { id: 'trump', tag: 'politics', terms: ['trump', 'donald trump'] },
  { id: 'france', tag: 'politics', terms: ['france', 'french', 'francais', 'francaise'] },
  { id: 'united_states', tag: 'politics', terms: ['united states', 'usa', 'us', 'etats-unis', 'etats unis', 'americain', 'americaine', 'american', 'america'] },
  { id: 'candidate', tag: 'politics', terms: ['candidate', 'candidates', 'candidat', 'on the ballot', 'ballot', 'be the nominee'] },
  { id: 'immigration', tag: 'politics', terms: ['immigration', 'immigrant', 'immigration policy'] },

  // --- Géopolitique ---
  { id: 'ukraine', tag: 'geopolitics', terms: ['ukraine', 'ukrainian', 'ukrainien', 'zelensky'] },
  { id: 'russia', tag: 'geopolitics', terms: ['russia', 'russian', 'russie', 'russe', 'putin', 'poutine'] },
  { id: 'ceasefire', tag: 'geopolitics', terms: ['ceasefire', 'cessez-le-feu', 'truce', 'treve', 'peace', 'peace deal', 'paix', 'accord de paix'] },
  { id: 'iran', tag: 'geopolitics', terms: ['iran', 'iranian', 'iranien'] },
  { id: 'israel', tag: 'geopolitics', terms: ['israel', 'israeli', 'israelien'] },
  { id: 'gaza', tag: 'geopolitics', terms: ['gaza', 'hamas'] },
  { id: 'china', tag: 'geopolitics', terms: ['china', 'chinese', 'chine', 'chinois', 'beijing'] },
  { id: 'taiwan', tag: 'geopolitics', terms: ['taiwan', 'taiwanese'] },
  { id: 'venezuela', tag: 'geopolitics', terms: ['venezuela', 'maduro'] },
  { id: 'nato', tag: 'geopolitics', terms: ['nato', 'otan'] },
  { id: 'war', tag: 'geopolitics', terms: ['war', 'guerre', 'military conflict', 'conflit militaire'] },
  { id: 'nuclear', tag: 'geopolitics', terms: ['nuclear', 'nucleaire', 'nuclear weapon', 'arme nucleaire'] },

  // --- Tech / IA ---
  { id: 'ai', tag: 'ai', terms: ['ai', 'artificial intelligence', 'intelligence artificielle', 'agi', 'llm'] },
  { id: 'openai', tag: 'ai', terms: ['openai', 'chatgpt', 'gpt'] },
  { id: 'anthropic', tag: 'ai', terms: ['anthropic', 'claude'] },
  { id: 'nvidia', tag: 'tech', terms: ['nvidia', 'nvda', 'jensen huang'] },
  { id: 'apple', tag: 'tech', terms: ['apple', 'iphone', 'tim cook'] },
  { id: 'tesla', tag: 'tech', terms: ['tesla', 'elon musk', 'musk'] },
  { id: 'spacex', tag: 'tech', terms: ['spacex', 'starship'] },
  { id: 'space', tag: 'tech', terms: ['nasa', 'rocket launch', 'lancement', 'moon landing', 'alunissage'] },

  // --- Marchés / matières premières / devises ---
  { id: 'oil', tag: 'economy', terms: ['oil', 'crude', 'brent', 'wti', 'petrole', 'baril'] },
  { id: 'gold', tag: 'economy', terms: ['gold', 'gold price', 'or', 'once or'] },
  { id: 'stocks', tag: 'economy', terms: ['s&p 500', 'sp500', 'stock market', 'nasdaq', 'bourse', 'actions'] },
  { id: 'dollar', tag: 'economy', terms: ['dollar', 'usd', 'eur/usd'] },
  { id: 'euro', tag: 'economy', terms: ['euro', 'eur', 'eurozone', 'zone euro'] },
  { id: 'yen', tag: 'economy', terms: ['yen', 'jpy', 'boj'] },

  // --- Sport ---
  { id: 'world_cup', tag: 'sports', terms: ['world cup', 'coupe du monde'] },
  { id: 'champions_league', tag: 'sports', terms: ['champions league', 'ligue des champions'] },
  { id: 'ballon_dor', tag: 'sports', terms: ["ballon d'or", 'ballon dor'] },
  { id: 'olympics', tag: 'sports', terms: ['olympics', 'olympic games', 'jeux olympiques', 'jo'] },
  { id: 'nba', tag: 'nba', terms: ['nba', 'nba finals'] },
  { id: 'nfl', tag: 'nfl', terms: ['nfl', 'super bowl'] },
  { id: 'premier_league', tag: 'sports', terms: ['premier league', 'epl'] },
  { id: 'ligue1', tag: 'sports', terms: ['ligue 1', 'ligue1'] },
  { id: 'tennis', tag: 'sports', terms: ['tennis', 'wimbledon', 'roland-garros', 'roland garros', 'us open'] },
  { id: 'formula1', tag: 'sports', terms: ['formula 1', 'formule 1', 'f1', 'grand prix'] },
  { id: 'football', tag: 'sports', terms: ['football', 'soccer', 'foot'] },
  // « qui va gagner ? » : distingue les marchés « gagner » des marchés « se qualifier ».
  { id: 'winner', tag: 'sports', terms: ['winner', 'win', 'wins', 'gagner', 'gagne', 'remporter', 'remporte', 'vainqueur', 'champion'] },
  { id: 'qualify', tag: 'sports', terms: ['qualify', 'qualifies', 'qualification', 'qualifie', 'qualifier', 'se qualifier'] },

  // --- Société / science / culture ---
  // « magnitude » reste un token hors concept : c'est lui qui distingue une question
  // sismique d'un marché qui parle juste d'un montant « 6 ».
  { id: 'earthquake', tag: 'climate', terms: ['earthquake', 'earthquakes', 'seisme', 'seismes', 'tremblement de terre'] },
  { id: 'hurricane', tag: 'climate', terms: ['hurricane', 'ouragan', 'cyclone'] },
  { id: 'climate', tag: 'climate', terms: ['climate', 'climat', 'global warming', 'rechauffement climatique'] },
  { id: 'vaccine', tag: 'health', terms: ['vaccine', 'vaccin', 'vaccination'] },
  { id: 'pandemic', tag: 'health', terms: ['pandemic', 'pandemie', 'outbreak', 'epidemie'] },
  { id: 'oscars', tag: 'culture', terms: ['oscar', 'oscars', 'academy awards'] },
  { id: 'grammy', tag: 'culture', terms: ['grammy', 'grammys'] },
  { id: 'eurovision', tag: 'culture', terms: ['eurovision'] },
  { id: 'nobel', tag: 'science', terms: ['nobel', 'nobel prize'] },

  // --- Mois (une question française dit « janvier », le marché dit « January ») ---
  { id: 'month_january', terms: ['january', 'janvier'] },
  { id: 'month_february', terms: ['february', 'fevrier'] },
  { id: 'month_march', terms: ['march', 'mars'] },
  { id: 'month_april', terms: ['april', 'avril'] },
  { id: 'month_may', terms: ['may', 'mai'] },
  { id: 'month_june', terms: ['june', 'juin'] },
  { id: 'month_july', terms: ['july', 'juillet'] },
  { id: 'month_august', terms: ['august', 'aout'] },
  { id: 'month_september', terms: ['september', 'septembre'] },
  { id: 'month_october', terms: ['october', 'octobre'] },
  { id: 'month_november', terms: ['november', 'novembre'] },
  { id: 'month_december', terms: ['december', 'decembre'] },
];

/** Déterminants FR : ils changent la surface, jamais le sujet. */
const DETERMINERS = new Set([
  'le', 'la', 'les', 'l', 'un', 'une', 'des', 'du', 'de', 'd',
  'ses', 'son', 'sa', 'leurs', 'leur', 'mon', 'ma', 'mes', 'ton', 'ta', 'tes',
  'notre', 'nos', 'votre', 'vos', 'ce', 'cet', 'cette', 'ces',
]);

/**
 * Normalisation utilisée pour les deux côtés de l'appariement :
 * minuscules, sans accents, ponctuation (tirets, apostrophes, slash) → espaces,
 * déterminants retirés.
 *
 * Indispensable pour que « cessez-le-feu » matche « cessez le feu », mais aussi
 * pour que « baisser ses taux » matche le terme « baisser les taux » : sinon le
 * possessif casse la reconnaissance du concept et la question est refusée.
 */
export function normalizePhrase(text) {
  return fold(text)
    .replace(/[^a-z0-9]+/g, ' ')
    .split(' ')
    .filter((word) => word && !DETERMINERS.has(word))
    .join(' ');
}

/** terme normalisé → identifiant de concept */
const TERM_INDEX = new Map();
/** identifiant de concept → définition */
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

/** Formulation anglaise canonique d'un concept (pour construire une requête). */
export function canonicalTerm(id) {
  return CONCEPT_BY_ID.get(id)?.terms[0] || id;
}

/** Jeton interne représentant un concept dans le scoring. */
export function conceptToken(id) {
  return `@${id}`;
}

/**
 * Détecte les concepts présents dans un texte (recherche par mot/phrase
 * entière : "ai" ne matche pas "said").
 * @returns {Set<string>} identifiants de concepts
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
 * Décompose une question en « requête sémantique » :
 *   - les concepts reconnus (et on retire leur formulation du texte)
 *   - les tokens restants non couverts par un concept (le vrai sujet inconnu)
 *   - les nombres
 *
 * C'est ce découpage qui permet de distinguer « le prix du pain » (aucun concept,
 * tokens inconnus) de « le prix du Bitcoin » (concept bitcoin reconnu).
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
