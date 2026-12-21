/**
 * Regression for the observed bug: a chip clicked while a request was in
 * flight let the slow answer overwrite the latest one. Only one request can
 * now paint the page — the latest.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { createLatest } from '../public/ask/sequence.js';

test('a new request cancels the previous one and wins', () => {
  const latest = createLatest();
  const first = latest.begin();
  const second = latest.begin();

  assert.equal(first.signal.aborted, true);
  assert.equal(second.signal.aborted, false);
  assert.equal(latest.isLatest(first.id), false);
  assert.equal(latest.isLatest(second.id), true);
});

test('the answer to the first question can no longer be painted', () => {
  const latest = createLatest();
  const chipOne = latest.begin();
  const chipTwo = latest.begin();

  // The slow request (question 1) returns after the fast one (question 2).
  const painted = [];
  for (const [ticket, label] of [
    [chipTwo, 'Q2'],
    [chipOne, 'Q1'],
  ]) {
    if (latest.isLatest(ticket.id)) painted.push(label);
  }
  assert.deepEqual(painted, ['Q2']);
});

test('abort() cancels the current request; a following one starts again', () => {
  const latest = createLatest();
  const ticket = latest.begin();
  ticket.abort();
  assert.equal(ticket.signal.aborted, true);
  assert.equal(latest.isLatest(ticket.id), true);

  const next = latest.begin();
  assert.equal(latest.isLatest(next.id), true);
  assert.equal(latest.isLatest(ticket.id), false);
});
