/**
 * Utilitaires texte : normalisation, tokenisation, nombres, trigrammes.
 * Aucune dépendance externe — le but est d'être prévisible et testable.
 */

/** Minuscules sans accents, pour comparer FR et EN sans surprise. */
export function fold(input) {
  return String(input ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
}

/** Mots-outils FR + EN : ils n'apportent aucune information de sens. */
export const STOPWORDS = new Set(
  (
    // anglais
    'a an the will would should could can may might be is are was were been being do does did ' +
    'have has had it its this that these those of in on at by for to from with without and or ' +
    'but if then than so as not no yes what which who whom whose when where why how ' +
    'there here about into over under more less most least very also just only any all some ' +
    'i we you they he she them his her their our my your me us ' +
    // français
    'le la les un une des du de d l s c n j y a au aux et ou ou mais donc or ni car que qui quoi dont ' +
    'ou est sont etait etaient sera seront va vont aller irai faut falloir il elle ils elles on ' +
    'ce cet cette ces se sa son ses mon ma mes ton ta tes notre nos votre vos leur leurs ' +
    'pour par sur sous avec sans dans entre vers chez jusqu quand comment combien pourcentage ' +
    'plus moins tres tout tous toute toutes meme aussi encore deja apres avant pendant ' +
    'je tu nous vous moi toi lui eux en y ne pas non oui si alors ainsi cela ceci celui celle ' +
    'quel quelle quels quelles etre avoir fait faire peu beaucoup bien mal ' +
    // remplisseurs FR/EN sans portée de sujet (sinon ils polluent la couverture)
    'au-dessus dessus dessous fin debut environ selon prochain prochaine next above dollars t-il t-elle ' +
    // verbes de variation et de comparaison : ils disent COMMENT le sujet bouge,
    // pas DE QUOI il s'agit. Les laisser dans la couverture faisait refuser
    // « Bitcoin va-t-il monter ? » parce qu'aucun marché n'écrit « monter ».
    'monter monte montent montera monteront augmenter augmente augmentent augmentera ' +
    'hausser hausse hausses baisser baisse baisses baissent baissera diminuer diminue diminuent ' +
    'reduire reduit reduisent grimper grimpe chuter chute plonger plonge progresser progresse ' +
    'evoluer evolue doubler double tripler triple depasser depasse depassent atteindre atteint ' +
    'atteindra rester reste restent restera devenir devient deviendra passer passe passera ' +
    'arriver arrive arrivera changer change changeront continuer continue maintenir maintient ' +
    'prix niveau niveaux montant montants valeur valeurs tendance cours moyenne chiffre chiffres ' +
    'rise rising risen fall falling fallen increase increases increasing decreased decrease ' +
    'drop drops droped gain gains reach reaches reached hit hits higher lower exceed exceeds ' +
    'surpass surpasses price prices level levels amount amounts trend value values remain remains ' +
    'stay stays close closing end highest lowest'
  ).split(/\s+/),
);

const NUMBER_RE = /^\$?(\d+(?:[.,]\d+)?)(k|m|b|bn|md)?$/;

/**
 * Canonicalise un token numérique : "100k" → "100000", "$1.5m" → "1500000".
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
 * Tokenise un texte : minuscules, sans accents, sans ponctuation,
 * nombres canoniques, pas de mots-outils, racines légères.
 * @returns {string[]}
 */
/**
 * Recolle les milliers séparés par une espace ou une virgule :
 * "100 000", "1 500 000" et "100,000" deviennent 100000 / 1500000.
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

/** Tous les nombres d'un texte, sous forme canonique. */
export function extractNumbers(text) {
  const found = new Set();
  for (const token of joinThousands(fold(text)).split(/[^a-z0-9$.%]+/)) {
    if (!token) continue;
    const number = canonicalNumber(token);
    if (number) found.add(number);
  }
  return found;
}

/** Deux nombres sont-ils "le même" (tolérance relative de 0,5 %) ? */
export function numbersMatch(a, b) {
  const x = Number(a);
  const y = Number(b);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return false;
  if (x === y) return true;
  const scale = Math.max(Math.abs(x), Math.abs(y), 1);
  return Math.abs(x - y) / scale <= 0.005;
}

/**
 * Part des nombres de la question retrouvés dans le document.
 * Une année (2024…2035) doit correspondre exactement, sans tolérance.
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

/** Similarité de Dice entre deux jeux de trigrammes, dans [0, 1]. */
export function dice(a, b) {
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  for (const g of a) if (b.has(g)) inter += 1;
  return (2 * inter) / (a.size + b.size);
}
