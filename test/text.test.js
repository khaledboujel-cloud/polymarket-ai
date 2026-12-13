import assert from 'node:assert/strict';
import test from 'node:test';

import {
  canonicalNumber,
  dice,
  extractNumbers,
  fold,
  numberAgreement,
  tokenize,
  trigrams,
} from '../src/text.js';
import { buildSearchQueries } from '../src/retrieve.js';

test('fold retire les accents et la casse', () => {
  assert.equal(fold('Présidentielle FRANÇAISE'), 'presidentielle francaise');
});

test('tokenize retire les mots-outils et normalise les nombres', () => {
  const tokens = tokenize('La Fed va-t-elle baisser les taux en janvier 2027 ?');
  assert.ok(tokens.includes('fed'));
  assert.ok(tokens.includes('2027'));
  assert.ok(!tokens.includes('va'));
  assert.ok(!tokens.includes('les'));
});

test('tokenize recolle les milliers séparés par une espace ou une virgule', () => {
  assert.ok(tokenize('Bitcoin au-dessus de 100 000 dollars').includes('100000'));
  assert.ok(tokenize('Will Bitcoin reach $100,000 ?').includes('100000'));
  assert.ok(tokenize('1 500 000 dollars').includes('1500000'));
});

test('extractNumbers comprend les abréviations k/m', () => {
  assert.equal(canonicalNumber('100k'), '100000');
  assert.equal(canonicalNumber('$1.5m'), '1500000');
  const numbers = extractNumbers('$1.5M by 2027');
  assert.ok(numbers.has('1500000'));
  assert.ok(numbers.has('2027'));
});

test('numberAgreement exige une année exacte mais tolère un prix arrondi', () => {
  const query = extractNumbers('Bitcoin à 100 000 en 2027');
  assert.equal(numberAgreement(query, new Set(['100000', '2027'])).ratio, 1);
  // 2027 ≠ 2028 : une année ne se tolère pas.
  assert.ok(numberAgreement(query, new Set(['100000', '2028'])).ratio < 1);
  // 100,1k est « le même » prix que 100 000 à 0,5 % près.
  assert.equal(numberAgreement(new Set(['100000']), new Set(['100100'])).ratio, 1);
});

test('dice mesure la similarité de surface', () => {
  const a = trigrams('Will Bitcoin reach 100000 by December 2026');
  const b = trigrams('Will Bitcoin reach 100000 in December 2026');
  const c = trigrams('Will Barcelona win the Champions League');
  assert.ok(dice(a, b) > 0.6);
  assert.ok(dice(a, c) < 0.25);
});

test('buildSearchQueries traduit les concepts français vers l\'anglais', () => {
  const queries = buildSearchQueries('Qui sera le président de la France en 2027 ?');
  assert.ok(queries.length >= 2);
  assert.ok(queries.some((q) => /president/i.test(q) && q.includes('2027')));
  assert.ok(queries.some((q) => /france/i.test(q)));
});
