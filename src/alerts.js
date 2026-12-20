/**
 * Alertes : mouvements forts du marché et écarts IA / marché importants.
 *
 * Les alertes sont dérivées du cache et du registre, stockées dans
 * data/cache/alerts.json (100 dernières). Elles ne sont pas des conseils :
 * elles signalent seulement un mouvement ou un désaccord notable.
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
  return `${points.toFixed(digits).replace('.', ',')} %`;
}

function fmtPoints(value) {
  const points = value * 100;
  const rounded = Math.round(points * 10) / 10;
  const text = Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1).replace('.', ',');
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
 * Construit les nouvelles alertes puis fusionne avec les anciennes.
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

  // 1. Mouvements forts.
  for (const market of markets) {
    const price = market.price;
    if (!Number.isFinite(price)) continue;
    const category = market.category?.slug || null;

    const candidates = [];
    if (market.change24hBasis === '24h' && Number.isFinite(market.change24h) && Math.abs(market.change24h) >= thresholds.movePoints) {
      candidates.push({
        window: '24h',
        delta: market.change24h,
        from: price - market.change24h,
        to: price,
        text: `Le marché est passé de ${fmtPct(price - market.change24h)} à ${fmtPct(price)} en 24 h (${fmtPoints(market.change24h)}).`,
      });
    }
    const prev = previousById.get(String(market.id));
    if (prev && Number.isFinite(prev.price)) {
      const delta = price - prev.price;
      if (Math.abs(delta) >= thresholds.movePoints) {
        candidates.push({
          window: 'relevé précédent',
          delta,
          from: prev.price,
          to: price,
          text: `Le marché est passé de ${fmtPct(prev.price)} à ${fmtPct(price)} depuis le relevé précédent (${fmtPoints(delta)}).`,
        });
      } else if (market.change24hBasis !== '24h') {
        // Rattrapage quand l'historique ne couvre pas encore 24 h : on garde
        // la variation depuis le premier point comme signal « mouvement ».
        if (Number.isFinite(market.change1w)) {
          const histDelta = market.change1w;
          if (Math.abs(histDelta) >= thresholds.movePoints) {
            candidates.push({
              window: 'historique récent',
              delta: histDelta,
              from: price - histDelta,
              to: price,
              text: `Le marché est passé de ${fmtPct(price - histDelta)} à ${fmtPct(price)} sur l'historique disponible (${fmtPoints(histDelta)}).`,
            });
          }
        }
      }
    }
    if (candidates.length === 0) continue;

    candidates.sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta));
    const best = candidates[0];
    if (recentAlert(existing, 'move', market.id, nowMs, cooldownMs) || recentAlert(created, 'move', market.id, nowMs, cooldownMs)) {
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

  // 2. Écarts IA / marché sur les nouvelles prédictions.
  for (const prediction of newPredictions) {
    const edge = prediction.edge;
    const confidence = prediction.confidence;
    if (!Number.isFinite(edge) || Math.abs(edge) < thresholds.edgePoints) continue;
    if (Number.isFinite(confidence) && confidence < thresholds.minConfidence) continue;
    if (existing.some((a) => a.type === 'edge' && a.predictionId === prediction.id)) continue;

    const label = prediction.isYesNo === false ? prediction.outcomeLabel : 'OUI';
    const direction = edge > 0 ? 'au-dessus' : 'en dessous';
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
        `L'IA estime « ${label} » à ${fmtPct(prediction.aiProbability)} contre ${fmtPct(prediction.marketProbability)} ` +
        `sur le marché, soit ${fmtPoints(edge)} (IA ${direction} du marché, confiance ${Math.round(confidence * 100)}/100).`,
    });
  }

  const merged = [...created, ...existing]
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
    .slice(0, MAX_ALERTS);

  return { alerts: merged, created };
}
