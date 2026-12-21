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

test('fold removes accents and case', () => {
  assert.equal(fold('Présidentielle FRANÇAISE'), 'presidentielle francaise');
});

test('tokenize removes stopwords and normalizes numbers', () => {
  const tokens = tokenize('Will the Fed cut rates in January 2027?');
  assert.ok(tokens.includes('fed'));
  assert.ok(tokens.includes('2027'));
  assert.ok(!tokens.includes('will'));
  assert.ok(!tokens.includes('the'));
});

test('tokenize joins thousands separated by a space or a comma', () => {
  assert.ok(tokenize('Will Bitcoin be above 100 000 dollars').includes('100000'));
  assert.ok(tokenize('Will Bitcoin reach $100,000 ?').includes('100000'));
  assert.ok(tokenize('1 500 000 dollars').includes('1500000'));
});

test('extractNumbers understands k/m abbreviations', () => {
  assert.equal(canonicalNumber('100k'), '100000');
  assert.equal(canonicalNumber('$1.5m'), '1500000');
  const numbers = extractNumbers('$1.5M by 2027');
  assert.ok(numbers.has('1500000'));
  assert.ok(numbers.has('2027'));
});

test('numberAgreement requires an exact year but tolerates a rounded price', () => {
  const query = extractNumbers('Bitcoin at 100 000 in 2027');
  assert.equal(numberAgreement(query, new Set(['100000', '2027'])).ratio, 1);
  // 2027 ≠ 2028: a year is never tolerated.
  assert.ok(numberAgreement(query, new Set(['100000', '2028'])).ratio < 1);
  // 100.1k is "the same" price as 100 000 within 0.5%.
  assert.equal(numberAgreement(new Set(['100000']), new Set(['100100'])).ratio, 1);
});

test('dice measures surface similarity', () => {
  const a = trigrams('Will Bitcoin reach 100000 by December 2026');
  const b = trigrams('Will Bitcoin reach 100000 in December 2026');
  const c = trigrams('Will Barcelona win the Champions League');
  assert.ok(dice(a, b) > 0.6);
  assert.ok(dice(a, c) < 0.25);
});

test('buildSearchQueries maps concepts to English queries', () => {
  const queries = buildSearchQueries('Who will be the president of France in 2027?');
  assert.ok(queries.length >= 2);
  assert.ok(queries.some((q) => /president/i.test(q) && q.includes('2027')));
  assert.ok(queries.some((q) => /france/i.test(q)));
});
