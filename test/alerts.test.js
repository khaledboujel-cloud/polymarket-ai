/**
 * Alertes : seuils de mouvement et d'écart IA/marché, anti-doublon et
 * fusion bornée des alertes existantes.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { buildAlerts } from '../src/alerts.js';

const THRESHOLDS = { movePoints: 0.08, edgePoints: 0.15, minConfidence: 0.5, cooldownHours: 6 };
const NOW = Date.parse('2026-12-20T12:00:00Z');

function market(overrides = {}) {
  return {
    id: 'm1',
    slug: 'will-x',
    question: 'Will X happen?',
    category: { slug: 'politique', label: 'Politique' },
    price: 0.6,
    change24h: 0,
    change24hBasis: '24h',
    change1w: null,
    ...overrides,
  };
}

function prediction(overrides = {}) {
  return {
    id: 'p1',
    marketId: 'm1',
    marketSlug: 'will-x',
    question: 'Will X happen?',
    outcomeLabel: 'Yes',
    isYesNo: true,
    aiProbability: 0.62,
    marketProbability: 0.4,
    edge: 0.22,
    confidence: 0.7,
    createdAt: '2026-12-20T11:00:00.000Z',
    ...overrides,
  };
}

test('un mouvement de 24 h au-dessus du seuil crée une alerte', () => {
  const { created, alerts } = buildAlerts({
    markets: [market({ price: 0.6, change24h: 0.12, change24hBasis: '24h' })],
    now: NOW,
    thresholds: THRESHOLDS,
  });
  assert.equal(created.length, 1);
  assert.equal(alerts.length, 1);
  assert.equal(created[0].type, 'move');
  assert.equal(created[0].delta, 0.12);
  assert.equal(created[0].direction, 'up');
  assert.match(created[0].text, /48 % à 60 % en 24 h/);
  assert.match(created[0].text, /\+12 pts/);
});

test('un mouvement sous le seuil ne crée rien', () => {
  const { created } = buildAlerts({
    markets: [market({ change24h: 0.05, change24hBasis: '24h' })],
    thresholds: THRESHOLDS,
    now: NOW,
  });
  assert.equal(created.length, 0);
});

test('une baisse forte est signalée comme telle', () => {
  const { created } = buildAlerts({
    markets: [market({ price: 0.3, change24h: -0.2, change24hBasis: '24h' })],
    thresholds: THRESHOLDS,
    now: NOW,
  });
  assert.equal(created.length, 1);
  assert.equal(created[0].direction, 'down');
  assert.match(created[0].text, /-20 pts/);
});

test('l’anti-doublon empêche de répéter la même alerte pendant le délai', () => {
  const first = buildAlerts({
    markets: [market({ change24h: 0.12, change24hBasis: '24h' })],
    thresholds: THRESHOLDS,
    now: NOW,
  });
  const second = buildAlerts({
    markets: [market({ change24h: 0.14, change24hBasis: '24h' })],
    existingAlerts: first.alerts,
    thresholds: THRESHOLDS,
    now: NOW + 60 * 60_000,
  });
  assert.equal(second.created.length, 0);
  assert.equal(second.alerts.length, 1);

  const later = buildAlerts({
    markets: [market({ change24h: 0.14, change24hBasis: '24h' })],
    existingAlerts: first.alerts,
    thresholds: THRESHOLDS,
    now: NOW + 7 * 60 * 60_000,
  });
  assert.equal(later.created.length, 1);
  assert.equal(later.alerts.length, 2);
});

test('un mouvement depuis le relevé précédent est détecté même sans historique 24 h', () => {
  const { created } = buildAlerts({
    markets: [market({ price: 0.55, change24h: 0.02, change24hBasis: 'historique' })],
    previousMarkets: [market({ price: 0.4 })],
    thresholds: THRESHOLDS,
    now: NOW,
  });
  assert.equal(created.length, 1);
  assert.match(created[0].text, /relevé précédent/);
  assert.equal(created[0].delta, 0.15);
});

test('un écart IA/marché important et confiant crée une alerte', () => {
  const { created } = buildAlerts({
    newPredictions: [prediction()],
    thresholds: THRESHOLDS,
    now: NOW,
  });
  assert.equal(created.length, 1);
  assert.equal(created[0].type, 'edge');
  assert.equal(created[0].predictionId, 'p1');
  assert.match(created[0].text, /62 % contre 40 %/);
  assert.match(created[0].text, /\+22 pts/);
  assert.match(created[0].text, /confiance 70\/100/);
});

test('pas d’alerte d’écart si le seuil ou la confiance n’est pas atteint', () => {
  const lowEdge = buildAlerts({ newPredictions: [prediction({ edge: 0.1, aiProbability: 0.5 })], thresholds: THRESHOLDS, now: NOW });
  assert.equal(lowEdge.created.length, 0);

  const lowConf = buildAlerts({ newPredictions: [prediction({ confidence: 0.3 })], thresholds: THRESHOLDS, now: NOW });
  assert.equal(lowConf.created.length, 0);
});

test('une prédiction déjà alertée n’est pas ré-alertée', () => {
  const first = buildAlerts({ newPredictions: [prediction()], thresholds: THRESHOLDS, now: NOW });
  const second = buildAlerts({ newPredictions: [prediction()], existingAlerts: first.alerts, thresholds: THRESHOLDS, now: NOW });
  assert.equal(second.created.length, 0);
  assert.equal(second.alerts.length, 1);
});

test('le stock d’alertes est plafonné à 100, les plus récentes d’abord', () => {
  const existing = Array.from({ length: 100 }, (_, i) => ({
    id: `old-${i}`,
    type: 'move',
    marketId: `x${i}`,
    question: 'Old',
    createdAt: new Date(NOW - (i + 10) * 3_600_000).toISOString(),
  }));
  const { alerts } = buildAlerts({
    newPredictions: [prediction()],
    existingAlerts: existing,
    thresholds: THRESHOLDS,
    now: NOW,
  });
  assert.equal(alerts.length, 100);
  assert.equal(alerts[0].type, 'edge');
  assert.equal(alerts[alerts.length - 1].id, 'old-98');
});
