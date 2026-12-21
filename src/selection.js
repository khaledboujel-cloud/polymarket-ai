import { aiMaxPerCycle, aiMaxPerMarketHours, aiReestimateMovePoints, aiRefreshMinutes } from './config.js';

/** Is the AI cycle due? */
export function isAiDue({
  lastAiRunAt,
  now = Date.now(),
  mode = 'auto',
  forceAi = false,
  intervalMinutes = aiRefreshMinutes(),
}) {
  if (mode === 'data') return false;
  if (mode === 'ai' || forceAi) return true;
  if (!lastAiRunAt) return true;
  const last = Date.parse(lastAiRunAt);
  if (!Number.isFinite(last)) return true;
  return now - last >= intervalMinutes * 60_000;
}

/** Markets to forecast in this cycle (coverage first, then freshness). */
export function selectAiCandidates({
  markets = [],
  predictions = [],
  now = Date.now(),
  maxPerCycle = aiMaxPerCycle(),
  minIntervalMinutes = Math.round(aiMaxPerMarketHours() * 60),
  moveThreshold = aiReestimateMovePoints(),
  only = null,
}) {
  if (maxPerCycle <= 0) return [];
  const latestByMarket = new Map();
  for (const p of predictions) {
    if (p.type && p.type !== 'prediction') continue;
    const id = String(p.marketId);
    const prev = latestByMarket.get(id);
    if (!prev || Date.parse(p.createdAt) > Date.parse(prev.createdAt)) latestByMarket.set(id, p);
  }
  const onlySet = only
    ? new Set(only.flatMap((v) => [String(v), String(v).toLowerCase()]))
    : null;

  const pool = [];
  for (const market of markets) {
    const endMs = Date.parse(market.endDate || '');
    if (!Number.isFinite(endMs) || endMs <= now) continue;
    if (onlySet) {
      const matches =
        onlySet.has(String(market.id)) ||
        onlySet.has(String(market.slug || '').toLowerCase());
      if (!matches) continue;
      // A market explicitly targeted (--only) is estimated without waiting.
      pool.push({ market, lastMs: 0, moved: true });
      continue;
    }
    const last = latestByMarket.get(String(market.id)) || null;
    const lastMs = last ? Date.parse(last.createdAt) : null;
    const moved =
      last && Number.isFinite(last.marketProbability)
        ? Math.abs(market.price - last.marketProbability) >= moveThreshold
        : false;
    const fresh = lastMs !== null && Number.isFinite(lastMs) && now - lastMs < minIntervalMinutes * 60_000;
    if (last && fresh && !moved) continue;
    pool.push({ market, lastMs: lastMs ?? 0, moved });
  }

  pool.sort((a, b) => {
    if (a.lastMs !== b.lastMs) return a.lastMs - b.lastMs; // never estimated first
    const va = a.market.volume24h ?? 0;
    const vb = b.market.volume24h ?? 0;
    if (vb !== va) return vb - va;
    return String(a.market.id).localeCompare(String(b.market.id));
  });

  return pool.slice(0, maxPerCycle).map((entry) => entry.market);
}
