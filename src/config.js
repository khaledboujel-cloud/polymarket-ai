/**
 * Product settings, read at call time (never frozen at import) so tests and
 * the CLI can override them without restarting the process.
 */
import { fileURLToPath } from 'node:url';

export const CATEGORIES = Object.freeze([
  { slug: 'politics', label: 'Politics', tag: 'politics' },
  { slug: 'crypto', label: 'Crypto', tag: 'crypto' },
  { slug: 'sports', label: 'Sports', tag: 'sports' },
  { slug: 'economy', label: 'Economy', tag: 'economy' },
  { slug: 'tech', label: 'Tech', tag: 'tech' },
  { slug: 'world', label: 'World', tag: 'world' },
  { slug: 'society', label: 'Society', tag: 'pop-culture' },
]);

let ROOT = null;
function projectRoot() {
  if (ROOT !== null) return ROOT;
  try {
    ROOT = fileURLToPath(new URL('..', import.meta.url));
  } catch {
    // Runtime without a file:// module URL (Cloudflare Workers).
    ROOT = typeof process !== 'undefined' && typeof process.cwd === 'function' ? `${process.cwd()}/` : '/';
  }
  return ROOT;
}

function intEnv(name, fallback, [min, max]) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

function floatEnv(name, fallback, [min, max]) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

export function dataDir() {
  return process.env.DATA_DIR ? process.env.DATA_DIR : `${projectRoot()}data`;
}

export function refreshMinutes() {
  return intEnv('REFRESH_MINUTES', 10, [1, 1440]);
}

export function aiRefreshMinutes() {
  return intEnv('AI_REFRESH_MINUTES', 120, [1, 10080]);
}

export function aiMaxPerCycle() {
  return intEnv('AI_MAX_PER_CYCLE', 4, [0, 20]);
}

export function marketsPerCategory() {
  return intEnv('MARKETS_PER_CATEGORY', 3, [1, 15]);
}

export function marketsLimit() {
  return intEnv('MARKETS_LIMIT', 24, [1, 60]);
}

export function historyRefreshMinutes() {
  return intEnv('HISTORY_REFRESH_MINUTES', 30, [5, 1440]);
}

export function aiMaxPerMarketHours() {
  return intEnv('AI_MIN_INTERVAL_MINUTES', 90, [1, 10080]) / 60;
}

export function aiReestimateMovePoints() {
  // In probability points (0.07 = 7 pts).
  return floatEnv('AI_REESTIMATE_MOVE_POINTS', 0.07, [0.01, 0.5]);
}

export function alertMovePoints() {
  return floatEnv('ALERT_MOVE_POINTS', 0.08, [0.01, 1]);
}

export function alertEdgePoints() {
  return floatEnv('ALERT_EDGE_POINTS', 0.15, [0.01, 1]);
}

export function alertMinConfidence() {
  return floatEnv('ALERT_MIN_CONFIDENCE', 0.5, [0, 1]);
}

export function alertCooldownHours() {
  return intEnv('ALERT_COOLDOWN_HOURS', 6, [0, 168]);
}

export function researchLimit() {
  return intEnv('RESEARCH_ITEMS', 6, [1, 10]);
}

export function newsProvider() {
  const raw = (process.env.NEWS_PROVIDER || 'auto').toLowerCase();
  if (['auto', 'google', 'brave', 'webz'].includes(raw)) return raw;
  return 'auto';
}

/** Public view of settings (no secrets), exposed by /api/status. */
export function publicSettings() {
  return {
    refreshMinutes: refreshMinutes(),
    aiRefreshMinutes: aiRefreshMinutes(),
    aiMaxPerCycle: aiMaxPerCycle(),
    marketsLimit: marketsLimit(),
    marketsPerCategory: marketsPerCategory(),
    historyRefreshMinutes: historyRefreshMinutes(),
    aiMinIntervalMinutes: Math.round(aiMaxPerMarketHours() * 60),
    aiReestimateMovePoints: aiReestimateMovePoints(),
    alerts: {
      movePoints: alertMovePoints(),
      edgePoints: alertEdgePoints(),
      minConfidence: alertMinConfidence(),
      cooldownHours: alertCooldownHours(),
    },
    newsProvider: newsProvider(),
    researchItems: researchLimit(),
  };
}
