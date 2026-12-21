/**
 * Alerts: large market moves and significant AI / market gaps.
 *
 * Alerts are derived from the cache and ledger, stored in
 * data/cache/alerts.json (latest 100). They are not advice: they only signal
 * a notable move or disagreement.
 */
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import {
  alertCooldownHours,
  alertEdgePoints,
  alertMinConfidence,
  alertMovePoints,
  dataDir,
} from './config.js';

const MAX_ALERTS = 100;

export function alertsFile(dir = dataDir()) {
  return path.join(dir, 'cache', 'alerts.json');
}

export function readAlerts(file = alertsFile()) {
  try {
    if (!existsSync(file)) return [];
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function saveAlerts(alerts, file = alertsFile()) {
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(alerts, null, 2), 'utf8');
  renameSync(tmp, file);
}

function fmtPct(value) {
  if (value === null || value === undefined || !Number.isFinite(value)) return 'n/a';
  const points = value * 100;
  const digits = Math.abs(points - Math.round(points)) < 0.05 ? 0 : 1;
  return `${points.toFixed(digits)}%`;
}

function fmtPoints(value) {
  const points = value * 100;
  const rounded = Math.round(points * 10) / 10;
  const text = Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
  return `${rounded > 0 ? '+' : ''}${text} pts`;
}

function defaultThresholds() {
  return {
    movePoints: alertMovePoints(),
    edgePoints: alertEdgePoints(),
    minConfidence: alertMinConfidence(),
    cooldownHours: alertCooldownHours(),
  };
}

function recentAlert(existing, type, marketId, nowMs, cooldownMs) {
  if (cooldownMs <= 0) return null;
  for (const alert of existing) {
    if (alert.type !== type || String(alert.marketId) !== String(marketId)) continue;
    const at = Date.parse(alert.createdAt);
    if (Number.isFinite(at) && nowMs - at < cooldownMs) return alert;
  }
  return null;
}

/**
 * Build new alerts then merge with previous ones.
 * @returns {{alerts: object[], created: object[]}}
 */
export function buildAlerts({
  markets = [],
  previousMarkets = [],
  newPredictions = [],
  existingAlerts = [],
  now = Date.now(),
  thresholds = defaultThresholds(),
}) {
  const nowMs = now;
  const createdAt = new Date(nowMs).toISOString();
  const cooldownMs = (thresholds.cooldownHours ?? 6) * 3_600_000;
  const existing = Array.isArray(existingAlerts) ? existingAlerts : [];
  const created = [];

  const previousById = new Map(
    (Array.isArray(previousMarkets) ? previousMarkets : []).map((m) => [String(m.id), m]),
  );

  // 1. Large moves.
  for (const market of markets) {
    const price = market.price;
    if (!Number.isFinite(price)) continue;
    const category = market.category?.slug || null;

    const candidates = [];
    if (
      market.change24hBasis === '24h' &&
      Number.isFinite(market.change24h) &&
      Math.abs(market.change24h) >= thresholds.movePoints
    ) {
      candidates.push({
        window: '24h',
        delta: market.change24h,
        from: price - market.change24h,
        to: price,
        text: `The market moved from ${fmtPct(price - market.change24h)} to ${fmtPct(price)} in 24h (${fmtPoints(market.change24h)}).`,
      });
    }
    const prev = previousById.get(String(market.id));
    if (prev && Number.isFinite(prev.price)) {
      const delta = price - prev.price;
      if (Math.abs(delta) >= thresholds.movePoints) {
        candidates.push({
          window: 'previous snapshot',
          delta,
          from: prev.price,
          to: price,
          text: `The market moved from ${fmtPct(prev.price)} to ${fmtPct(price)} since the previous snapshot (${fmtPoints(delta)}).`,
        });
      } else if (market.change24hBasis !== '24h') {
        // Catch-up when history does not cover 24h yet: keep the change since
        // the first point as a "move" signal.
        if (Number.isFinite(market.change1w)) {
          const histDelta = market.change1w;
          if (Math.abs(histDelta) >= thresholds.movePoints) {
            candidates.push({
              window: 'recent history',
              delta: histDelta,
              from: price - histDelta,
              to: price,
              text: `The market moved from ${fmtPct(price - histDelta)} to ${fmtPct(price)} over available history (${fmtPoints(histDelta)}).`,
            });
          }
        }
      }
    }
    if (candidates.length === 0) continue;

    candidates.sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta));
    const best = candidates[0];
    if (
      recentAlert(existing, 'move', market.id, nowMs, cooldownMs) ||
      recentAlert(created, 'move', market.id, nowMs, cooldownMs)
    ) {
      continue;
    }

    created.push({
      id: randomUUID(),
      type: 'move',
      marketId: String(market.id),
      marketSlug: market.slug || null,
      question: market.question,
      category,
      createdAt,
      window: best.window,
      from: Math.round(best.from * 10_000) / 10_000,
      to: Math.round(best.to * 10_000) / 10_000,
      delta: Math.round(best.delta * 10_000) / 10_000,
      direction: best.delta >= 0 ? 'up' : 'down',
      text: best.text,
    });
  }

  // 2. AI / market gaps on new predictions.
  for (const prediction of newPredictions) {
    const edge = prediction.edge;
    const confidence = prediction.confidence;
    if (!Number.isFinite(edge) || Math.abs(edge) < thresholds.edgePoints) continue;
    if (Number.isFinite(confidence) && confidence < thresholds.minConfidence) continue;
    if (existing.some((a) => a.type === 'edge' && a.predictionId === prediction.id)) continue;

    const label = prediction.isYesNo === false ? prediction.outcomeLabel : 'YES';
    const direction = edge > 0 ? 'above' : 'below';
    created.push({
      id: randomUUID(),
      type: 'edge',
      marketId: String(prediction.marketId),
      marketSlug: prediction.marketSlug || null,
      question: prediction.question,
      category: prediction.category?.slug || null,
      createdAt: prediction.createdAt || createdAt,
      predictionId: prediction.id,
      edge,
      aiProbability: prediction.aiProbability,
      marketProbability: prediction.marketProbability,
      confidence,
      direction: edge > 0 ? 'up' : 'down',
      text:
        `The AI estimates "${label}" at ${fmtPct(prediction.aiProbability)} versus ${fmtPct(prediction.marketProbability)} ` +
        `on the market, a gap of ${fmtPoints(edge)} (AI ${direction} the market, confidence ${Math.round(confidence * 100)}/100).`,
    });
  }

  const merged = [...created, ...existing]
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
    .slice(0, MAX_ALERTS);

  return { alerts: merged, created };
}
