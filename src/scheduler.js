/**
 * Planificateur en processus : rafraîchit le cache à intervalle régulier
 * (REFRESH_MINUTES, défaut 10 min) sans jamais bloquer les requêtes HTTP.
 * Pour un déploiement avec cron externe : `npm run refresh` produit le même
 * cycle, il suffit de désactiver le planificateur interne (SCHEDULER=off).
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

  async function tick(reason = 'planifié') {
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
          `[refresh] ${reason} : ${summary.markets} marché(s), ${summary.predictions} prédiction(s), ` +
            `${summary.resolutions} résolution(s), ${summary.alerts} alerte(s) (${summary.durationMs} ms)`,
        );
        return summary;
      } catch (err) {
        log(`[refresh] ${reason} en échec : ${err.message}`);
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

  if (immediate && stale) tick('démarrage');

  timer = setInterval(() => tick('planifié'), intervalMs);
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
