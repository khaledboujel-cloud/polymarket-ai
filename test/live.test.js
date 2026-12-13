/**
 * Test de bout en bout contre les vraies API Polymarket.
 * Ignoré par défaut : LIVE=1 node --test test/live.test.js
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { retrieve } from '../src/retrieve.js';
import { buildBrief } from '../src/answer.js';

const live = process.env.LIVE === '1';

test('récupération live : la présidentielle française est reconnue', { skip: !live && 'LIVE=1 non défini' }, async () => {
  const result = await retrieve('Qui sera le président de la France en 2027 ?', { top: 5 });

  assert.ok(result.markets.length > 0);
  assert.ok(result.stats.usableCandidates > 50);
  assert.ok(result.markets.every((m) => m.url.startsWith('https://polymarket.com/')));

  const brief = buildBrief(result, { llmEnabled: false });
  assert.equal(brief.kind, 'field');
  assert.ok(brief.field.leader.probability > 0);
  assert.ok(brief.field.count >= 3);

  // Les prix viennent du CLOB (midpoint) pour les marchés affichés.
  assert.ok(result.markets.some((m) => m.quote?.source === 'clob'));
});
