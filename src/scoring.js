/**
 * Performance tracking — deterministic, public calculations.
 *
 *  - Brier score: mean of (probability - outcome)^2 (0 = perfect, 1 = worst,
 *    0.25 = coin flip for a binary). Lower is better.
 *  - Calibration curve: per 10% bin, mean probability announced by the AI
 *    versus the actual observed frequency on resolved markets.
 *  - AI vs market: same Brier score, computed on the Polymarket prices
 *    recorded at prediction time.
 *
 * Only predictions dated BEFORE the market's end date and before the observed
 * resolution enter the scores (involuntary anti-cheating).
 */

export const CALIBRATION_BINS = 10;

function round(value, digits = 6) {
  if (value === null || value === undefined || !Number.isFinite(value)) return null;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

/** Index the latest observed resolution for each market. */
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
 * Evaluate each prediction against the market's resolution.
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
    // A prediction recorded after the end date (or after the observed
    // resolution) is excluded: it has no evidentiary value.
    if (!beforeEnd || !resolutionAfter) {
      return { prediction, resolution, status: 'invalid', aiBrier: null, marketBrier: null };
    }

    const outcome = resolution.outcome === 1 ? 1 : 0;
    const aiBrier = (prediction.aiProbability - outcome) ** 2;
    const marketBrier = (prediction.marketProbability - outcome) ** 2;
    return { prediction, resolution, status: 'resolved', aiBrier, marketBrier };
  });
}

/** Calibration curve + ECE on resolved predictions. */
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

/** Full summary: AI Brier, market Brier, calibration, counters. */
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

/** Full pipeline predictions + resolutions → evaluated rows + summary. */
export function scorePredictions(predictions, resolutions) {
  const rows = evaluatePredictions(predictions, resolutions);
  const summary = summarize(rows);
  return { rows, summary, ...summary };
}
