/**
 * Suivi de performance — calculs déterministes et publics.
 *
 *  - Brier score : moyenne de (probabilité - issue)^2 (0 = parfait, 1 = pire,
 *    0,25 = hasard pour un binaire). Plus bas = meilleur.
 *  - Courbe de calibration : par tranche de 10 %, probabilité moyenne
 *    annoncée par l'IA vs fréquence réelle observée des marchés résolus.
 *  - IA vs marché : même Brier, calculé sur les prix Polymarket enregistrés
 *    au moment de la prédiction.
 *
 * Seules les prédictions datées AVANT l'échéance du marché et avant la
 * résolution observée entrent dans les scores (anti-triche involontaire).
 */

export const CALIBRATION_BINS = 10;

function round(value, digits = 6) {
  if (value === null || value === undefined || !Number.isFinite(value)) return null;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

/** Indexe la dernière résolution observée pour chaque marché. */
export function indexResolutions(resolutions) {
  const map = new Map();
  for (const r of Array.isArray(resolutions) ? resolutions : []) {
    if (!r || r.marketId === undefined) continue;
    const id = String(r.marketId);
    const existing = map.get(id);
    if (!existing || Date.parse(r.createdAt) >= Date.parse(existing.createdAt)) map.set(id, r);
  }
  return map;
}

/**
 * Évalue chaque prédiction contre la résolution du marché.
 * @returns {Array<{prediction: object, resolution: object|null, status: 'resolved'|'pending'|'invalid',
 *   aiBrier: number|null, marketBrier: number|null}>}
 */
export function evaluatePredictions(predictions, resolutions) {
  const byMarket = indexResolutions(resolutions);
  return (Array.isArray(predictions) ? predictions : []).map((prediction) => {
    const resolution = byMarket.get(String(prediction.marketId)) || null;
    const createdMs = Date.parse(prediction.createdAt);
    const endMs = Date.parse(prediction.marketEndDate || '');
    const beforeEnd = Number.isFinite(createdMs) && Number.isFinite(endMs) && createdMs < endMs;

    if (!resolution) {
      return {
        prediction,
        resolution: null,
        status: beforeEnd ? 'pending' : 'invalid',
        aiBrier: null,
        marketBrier: null,
      };
    }

    const resolvedMs = Date.parse(resolution.createdAt);
    const resolutionAfter = Number.isFinite(resolvedMs) && Number.isFinite(createdMs) && resolvedMs >= createdMs;
    // Une prédiction enregistrée après l'échéance (ou après la résolution
    // constatée) est exclue : elle n'a aucune valeur de preuve.
    if (!beforeEnd || !resolutionAfter) {
      return { prediction, resolution, status: 'invalid', aiBrier: null, marketBrier: null };
    }

    const outcome = resolution.outcome === 1 ? 1 : 0;
    const aiBrier = (prediction.aiProbability - outcome) ** 2;
    const marketBrier = (prediction.marketProbability - outcome) ** 2;
    return { prediction, resolution, status: 'resolved', aiBrier, marketBrier };
  });
}

/** Courbe de calibration + ECE sur les prédictions résolues. */
export function calibrationCurve(rows) {
  const bins = Array.from({ length: CALIBRATION_BINS }, (_, i) => ({
    lo: i / CALIBRATION_BINS,
    hi: (i + 1) / CALIBRATION_BINS,
    n: 0,
    sumPredicted: 0,
    outcomes: 0,
  }));

  for (const row of rows) {
    if (row.status !== 'resolved') continue;
    const p = Math.min(1, Math.max(0, row.prediction.aiProbability));
    const idx = Math.min(CALIBRATION_BINS - 1, Math.floor(p * CALIBRATION_BINS));
    bins[idx].n += 1;
    bins[idx].sumPredicted += p;
    bins[idx].outcomes += row.resolution.outcome === 1 ? 1 : 0;
  }

  const total = rows.filter((r) => r.status === 'resolved').length;
  let ece = 0;
  const curve = bins.map((bin) => {
    if (bin.n === 0) {
      return { lo: bin.lo, hi: bin.hi, n: 0, meanPredicted: null, observedRate: null, error: null };
    }
    const meanPredicted = bin.sumPredicted / bin.n;
    const observedRate = bin.outcomes / bin.n;
    const error = Math.abs(meanPredicted - observedRate);
    ece += (bin.n / total) * error;
    return {
      lo: bin.lo,
      hi: bin.hi,
      n: bin.n,
      meanPredicted: round(meanPredicted, 4),
      observedRate: round(observedRate, 4),
      error: round(error, 4),
    };
  });

  return { bins: curve, ece: total > 0 ? round(ece, 6) : null };
}

/** Synthèse complète : Brier IA, Brier marché, calibration, compteurs. */
export function summarize(rows) {
  const resolved = rows.filter((r) => r.status === 'resolved');
  const pending = rows.filter((r) => r.status === 'pending');
  const invalid = rows.filter((r) => r.status === 'invalid');
  const total = rows.length;

  const mean = (list) => (list.length ? list.reduce((a, b) => a + b, 0) / list.length : null);
  const aiBrier = mean(resolved.map((r) => r.aiBrier));
  const marketBrier = mean(resolved.map((r) => r.marketBrier));
  const { bins, ece } = calibrationCurve(rows);
  const aiWins = resolved.filter((r) => r.aiBrier < r.marketBrier).length;
  const marketWins = resolved.filter((r) => r.marketBrier < r.aiBrier).length;
  const ties = resolved.length - aiWins - marketWins;

  return {
    total,
    resolved: resolved.length,
    pending: pending.length,
    invalid: invalid.length,
    aiBrier: round(aiBrier),
    marketBrier: round(marketBrier),
    brierDelta: aiBrier !== null && marketBrier !== null ? round(aiBrier - marketBrier) : null,
    ece,
    aiWins,
    marketWins,
    ties,
    calibration: bins,
  };
}

/** Pipeline complet prédictions + résolutions → lignes évaluées + synthèse. */
export function scorePredictions(predictions, resolutions) {
  const rows = evaluatePredictions(predictions, resolutions);
  const summary = summarize(rows);
  return { rows, summary, ...summary };
}
