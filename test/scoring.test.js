/**
 * Public scores: AI vs market Brier, calibration, ECE and exclusion of
 * predictions dated after the deadline (unintentional cheating protection).
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { calibrationCurve, evaluatePredictions, scorePredictions, summarize } from '../src/scoring.js';

function prediction(overrides = {}) {
  return {
    id: Math.random().toString(36).slice(2),
    marketId: 'm1',
    createdAt: '2026-12-01T10:00:00.000Z',
    marketEndDate: '2026-12-31T10:00:00.000Z',
    aiProbability: 0.8,
    marketProbability: 0.5,
    ...overrides,
  };
}

function resolution(overrides = {}) {
  return {
    marketId: 'm1',
    outcome: 1,
    createdAt: '2027-01-01T10:00:00.000Z',
    ...overrides,
  };
}

test('Brier: a resolved prediction is compared with the outcome and the market', () => {
  const rows = evaluatePredictions([prediction()], [resolution()]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, 'resolved');
  assert.ok(Math.abs(rows[0].aiBrier - 0.04) < 1e-12);
  assert.ok(Math.abs(rows[0].marketBrier - 0.25) < 1e-12);
});

test('a prediction without resolution stays pending and does not count', () => {
  const { rows, summary, ...rest } = scorePredictions([prediction({ marketId: 'm2' })], []);
  assert.equal(rows[0].status, 'pending');
  assert.equal(summary.pending, 1);
  assert.equal(summary.resolved, 0);
  assert.equal(summary.aiBrier, null);
  assert.equal(summary.marketBrier, null);
  assert.equal(summary.ece, null);
  assert.equal(rest.aiBrier, null);
});

test('a prediction dated after the deadline is excluded from the scores', () => {
  const late = prediction({ createdAt: '2026-12-31T10:00:01.000Z' });
  const rows = evaluatePredictions([late], [resolution()]);
  assert.equal(rows[0].status, 'invalid');
  assert.equal(rows[0].aiBrier, null);
  const summary = summarize(rows);
  assert.equal(summary.invalid, 1);
  assert.equal(summary.aiBrier, null);
});

test('a prediction before the deadline but after the observed resolution is excluded', () => {
  const rows = evaluatePredictions(
    [prediction({ createdAt: '2027-01-01T11:00:00.000Z' })],
    [resolution({ createdAt: '2027-01-01T10:00:00.000Z' })],
  );
  assert.equal(rows[0].status, 'invalid');
});

test('several predictions of the same market are all evaluated', () => {
  const preds = [
    prediction({ id: 'a', createdAt: '2026-12-01T00:00:00Z', aiProbability: 0.6 }),
    prediction({ id: 'b', createdAt: '2026-12-10T00:00:00Z', aiProbability: 0.9 }),
  ];
  const rows = evaluatePredictions(preds, [resolution()]);
  assert.equal(rows.filter((r) => r.status === 'resolved').length, 2);
  assert.ok(Math.abs(rows[0].aiBrier - 0.16) < 1e-12);
  assert.ok(Math.abs(rows[1].aiBrier - 0.01) < 1e-12);
});

test('calibration: 10% bins, observed frequencies and ECE', () => {
  const preds = [
    prediction({ id: 'a', aiProbability: 0.85, createdAt: '2026-12-01T00:00:00Z' }),
    prediction({ id: 'b', marketId: 'm2', aiProbability: 0.55, createdAt: '2026-12-01T00:00:00Z' }),
  ];
  const resolutions = [
    resolution({ marketId: 'm1', outcome: 1, createdAt: '2027-01-01T00:00:00Z' }),
    resolution({ marketId: 'm2', outcome: 0, createdAt: '2027-01-01T00:03:00Z' }),
  ];
  const rows = evaluatePredictions(preds, resolutions);
  const { bins, ece } = calibrationCurve(rows);

  const bin80 = bins[8];
  assert.equal(bin80.n, 1);
  assert.equal(bin80.meanPredicted, 0.85);
  assert.equal(bin80.observedRate, 1);

  const bin50 = bins[5];
  assert.equal(bin50.n, 1);
  assert.equal(bin50.meanPredicted, 0.55);
  assert.equal(bin50.observedRate, 0);

  assert.equal(bins[0].n, 0);
  assert.equal(bins[0].meanPredicted, null);
  assert.ok(Math.abs(ece - 0.35) < 1e-9, 'ECE = mean absolute gaps: (0.15 + 0.55) / 2');
});

test('summary: mean Brier, AI advantage and win counts', () => {
  const preds = [
    prediction({ id: 'a', marketId: 'm1', aiProbability: 0.9, marketProbability: 0.6 }),
    prediction({ id: 'b', marketId: 'm2', aiProbability: 0.1, marketProbability: 0.4 }),
    prediction({ id: 'c', marketId: 'm3', aiProbability: 0.5, marketProbability: 0.5 }),
    prediction({ id: 'd', marketId: 'm4', aiProbability: 0.5, marketProbability: 0.5 }), // pending
  ];
  const resolutions = [
    resolution({ marketId: 'm1', outcome: 1 }),
    resolution({ marketId: 'm2', outcome: 0 }),
    resolution({ marketId: 'm3', outcome: 1 }),
  ];
  const { summary } = scorePredictions(preds, resolutions);
  assert.equal(summary.total, 4);
  assert.equal(summary.resolved, 3);
  assert.equal(summary.pending, 1);
  assert.equal(summary.invalid, 0);
  // AI: 0.01, 0.01, 0.25 → 0.09; market: 0.16, 0.16, 0.25 → 0.19
  assert.ok(Math.abs(summary.aiBrier - 0.09) < 1e-9);
  assert.ok(Math.abs(summary.marketBrier - 0.19) < 1e-9);
  assert.ok(Math.abs(summary.brierDelta - -0.1) < 1e-9);
  assert.equal(summary.aiWins, 2);
  assert.equal(summary.marketWins, 0);
  assert.equal(summary.ties, 1);
});
