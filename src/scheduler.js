/**
 * In-process scheduler: refreshes the cache at a regular interval
 * (REFRESH_MINUTES, default 10 min) without ever blocking HTTP requests.
 * For deployments with an external cron: `npm run refresh` runs the same
 * cycle; simply disable the internal scheduler (SCHEDULER=off).
 */
import { dataDir, refreshMinutes } from './config.js';
import { readMarketsCache, runRefresh } from './refresh.js';

export function startScheduler({
  dir = dataDir(),
  log = (message) => console.log(message),
  immediate = true,
} = {}) {
  const intervalMs = refreshMinutes() * 60_000;
  let stopped = false;
  let timer = null;
  let running = null;

  async function tick(reason = 'scheduled') {
    if (stopped) return null;
    if (running) return running;
    running = (async () => {
      try {
        const summary = await runRefresh({
          dir,
          mode: 'auto',
          log: (message) => log(`[refresh] ${message}`),
        });
        log(
          `[refresh] ${reason}: ${summary.markets} market(s), ${summary.predictions} prediction(s), ` +
            `${summary.resolutions} resolution(s), ${summary.alerts} alert(s) (${summary.durationMs} ms)`,
        );
        return summary;
      } catch (err) {
        log(`[refresh] ${reason} failed: ${err.message}`);
        return null;
      } finally {
        running = null;
      }
    })();
    return running;
  }

  const cache = readMarketsCache(dir);
  const stale =
    !cache ||
    !cache.updatedAt ||
    !Number.isFinite(Date.parse(cache.updatedAt)) ||
    Date.now() - Date.parse(cache.updatedAt) > intervalMs;

  if (immediate && stale) tick('startup');

  timer = setInterval(() => tick('scheduled'), intervalMs);
  if (typeof timer.unref === 'function') timer.unref();

  return {
    intervalMs,
    tick,
    stop() {
      stopped = true;
      if (timer) clearInterval(timer);
      timer = null;
    },
  };
}
