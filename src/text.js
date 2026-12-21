/**
 * Text utilities: normalization, tokenization, numbers, trigrams.
 * No external dependency — the goal is to stay predictable and testable.
 */

/** Lowercase without accents, for predictable comparisons. */
export function fold(input) {
  return String(input ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
}

/** English stopwords: they carry no topical information. */
export const STOPWORDS = new Set(
  (
    // articles, pronouns, auxiliaries, prepositions and conjunctions
    'a an the will would should could can may might be is are was were been being do does did ' +
    'have has had it its this that these those of in on at by for to from with without and or ' +
    'but if then than so as not no yes what which who whom whose when where why how ' +
    'there here about into over under more less most least very also just only any all some ' +
    'i we you they he she them his her their our my your me us ' +
    // filler words with no topic scope (otherwise they pollute coverage)
    'above below end start around according next dollars ' +
    // movement and comparison verbs: they say HOW the topic moves, not WHAT it is.
    // Leaving them in coverage caused "Will Bitcoin rise?" to be rejected because
    // no market wrote "rise".
    'rise rises rising risen fall falls falling fallen increase increases increasing ' +
    'decrease decreases decreased drop drops dropped gain gains reach reaches reached hit hits ' +
    'higher lower exceed exceeds surpass surpasses price prices level levels amount amounts ' +
    'trend value values remain remains stay stays close closing highest lowest climb climbs ' +
    'climbed jump jumps jumped surge surges surged plunge plunges plunged grow grows growing ' +
    'grew decline declines declined double doubles doubled triple triples tripled ' +
    'become becomes became pass passes passed arrive arrives arrived change changes changed ' +
    'continue continues continued keep keeps kept average'
  ).split(/\s+/),
);

const NUMBER_RE = /^\$?(\d+(?:[.,]\d+)?)(k|m|b|bn|md)?$/;

/**
 * Canonicalize a numeric token: "100k" → "100000", "$1.5m" → "1500000".
 * @returns {string|null}
 */
export function canonicalNumber(token) {
  const m = NUMBER_RE.exec(token.replace(/%$/, ''));
  if (!m) return null;
  const base = Number(m[1].replace(',', '.'));
  if (!Number.isFinite(base)) return null;
  const mult = { k: 1e3, m: 1e6, b: 1e9, bn: 1e9, md: 1e9 }[m[2] || ''] || 1;
  return String(Math.round(base * mult));
}

function stem(token) {
  if (token.length <= 4 || /\d/.test(token)) return token;
  if (token.endsWith('ies') && token.length > 5) return `${token.slice(0, -3)}y`;
  if (token.endsWith('ing') && token.length > 6) return token.slice(0, -3);
  if (token.endsWith('ed') && token.length > 5) return token.slice(0, -2);
  if (token.endsWith('es') && token.length > 5) return token.slice(0, -2);
  if (token.endsWith('s') && !token.endsWith('ss') && token.length > 4) return token.slice(0, -1);
  return token;
}

/**
 * Rejoin thousands separated by a space or a comma:
 * "100 000", "1 500 000" and "100,000" become 100000 / 1500000.
 */
function joinThousands(text) {
  let out = text;
  for (let i = 0; i < 3; i += 1) {
    const next = out
      .replace(/(\d)[\s\u00a0](?=\d{3}\b)/g, '$1')
      .replace(/(\d),(?=\d{3}\b)/g, '$1');
    if (next === out) break;
    out = next;
  }
  return out;
}

/**
 * Tokenize text: lowercase, no accents, no punctuation, canonical numbers,
 * no stopwords, light stemming.
 * @returns {string[]}
 */
export function tokenize(text) {
  const prepared = joinThousands(fold(text))
    .replace(/[^a-z0-9$%.\s-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  const tokens = [];
  for (const raw of prepared.split(' ')) {
    if (!raw) continue;
    const number = canonicalNumber(raw);
    if (number) {
      tokens.push(number);
      continue;
    }
    const cleaned = raw.replace(/^[.$%]+|[.$%]+$/g, '');
    if (cleaned.length < 2) continue;
    if (STOPWORDS.has(cleaned)) continue;
    tokens.push(stem(cleaned));
  }
  return tokens;
}

/** All numbers in a text, in canonical form. */
export function extractNumbers(text) {
  const found = new Set();
  for (const token of joinThousands(fold(text)).split(/[^a-z0-9$.%]+/)) {
    if (!token) continue;
    const number = canonicalNumber(token);
    if (number) found.add(number);
  }
  return found;
}

/** Are two numbers "the same" (relative tolerance of 0.5%)? */
export function numbersMatch(a, b) {
  const x = Number(a);
  const y = Number(b);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return false;
  if (x === y) return true;
  const scale = Math.max(Math.abs(x), Math.abs(y), 1);
  return Math.abs(x - y) / scale <= 0.005;
}

/**
 * Share of the question's numbers found in the document.
 * A year (2024…2035) must match exactly, with no tolerance.
 * @returns {{ratio: number, matched: string[]}}
 */
export function numberAgreement(queryNumbers, docNumbers) {
  if (!queryNumbers || queryNumbers.size === 0) return { ratio: 1, matched: [] };
  const matched = [];
  for (const q of queryNumbers) {
    const isYear = /^(19|20|21)\d{2}$/.test(q);
    for (const d of docNumbers) {
      if (isYear ? q === d : numbersMatch(q, d)) {
        matched.push(q);
        break;
      }
    }
  }
  return { ratio: matched.length / queryNumbers.size, matched };
}

export function trigrams(text) {
  const clean = fold(text).replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();
  const padded = `  ${clean} `;
  const out = new Set();
  for (let i = 0; i < padded.length - 2; i += 1) out.add(padded.slice(i, i + 3));
  return out;
}

/** Dice similarity between two trigram sets, in [0, 1]. */
export function dice(a, b) {
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  for (const g of a) if (b.has(g)) inter += 1;
  return (2 * inter) / (a.size + b.size);
}
