/**
 * Régression du bug observé : une puce cliquée pendant une requête en cours
 * laissait la réponse lente écraser la plus récente. Une seule demande peut
 * désormais peindre la page — la dernière.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { createLatest } from '../public/demander/sequence.js';

test('une nouvelle demande annule la précédente et gagne', () => {
  const latest = createLatest();
  const first = latest.begin();
  const second = latest.begin();

  assert.equal(first.signal.aborted, true);
  assert.equal(second.signal.aborted, false);
  assert.equal(latest.isLatest(first.id), false);
  assert.equal(latest.isLatest(second.id), true);
});

test('la réponse de la première question ne peut plus être peinte', () => {
  const latest = createLatest();
  const chipOne = latest.begin();
  const chipTwo = latest.begin();

  // La requête lente (question 1) revient après la rapide (question 2).
  const painted = [];
  for (const [ticket, label] of [
    [chipTwo, 'Q2'],
    [chipOne, 'Q1'],
  ]) {
    if (latest.isLatest(ticket.id)) painted.push(label);
  }
  assert.deepEqual(painted, ['Q2']);
});

test('abort() coupe la demande courante ; une suivante repart', () => {
  const latest = createLatest();
  const ticket = latest.begin();
  ticket.abort();
  assert.equal(ticket.signal.aborted, true);
  assert.equal(latest.isLatest(ticket.id), true);

  const next = latest.begin();
  assert.equal(latest.isLatest(next.id), true);
  assert.equal(latest.isLatest(ticket.id), false);
});
