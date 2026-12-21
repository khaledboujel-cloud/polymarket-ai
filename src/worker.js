/**
 * Cloudflare Workers entry point (Freebuff Sites).
 *
 * Bindings:
 *   DB     D1 database (ledger + cache)
 *   ASSETS static assets (public/)
 *   LLM_API_KEY, LLM_BASE_URL, LLM_MODEL, ... optional text/secrets
 */
import { createStore } from './worker/store.js';
import { handleRequest, refreshIfStale } from './worker/app.js';

const WORKER_DEFAULTS = {
  // The Worker runs on a subrequest budget per invocation: keep the catalog
  // lean and let the AI cycle estimate one market at a time.
  MARKETS_PER_CATEGORY: '2',
  MARKETS_LIMIT: '14',
  HISTORY_REFRESH_MINUTES: '60',
  AI_MAX_PER_CYCLE: '1',
};

let initialized = false;

function applyEnv(env) {
  if (!env) return;
  for (const key of Object.keys(WORKER_DEFAULTS)) {
    if (!env[key] && process.env[key] === undefined) process.env[key] = WORKER_DEFAULTS[key];
  }
  for (const [key, value] of Object.entries(env)) {
    if (key === 'ASSETS' || key === 'DB') continue;
    if (typeof value === 'string' && process.env[key] === undefined) process.env[key] = value;
  }
  initialized = true;
}

function getStore(env) {
  if (!globalThis.__pmStore || globalThis.__pmStoreDb !== env.DB) {
    globalThis.__pmStore = createStore(env.DB);
    globalThis.__pmStoreDb = env.DB;
  }
  return globalThis.__pmStore;
}

export default {
  async fetch(request, env, ctx) {
    if (!initialized) applyEnv(env);
    const store = getStore(env);
    try {
      return await handleRequest(request, env, ctx || {}, store);
    } catch (err) {
      console.error('[worker]', err?.stack || err);
      return new Response(JSON.stringify({ ok: false, error: 'Internal server error.' }), {
        status: 500,
        headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
      });
    }
  },

  async scheduled(event, env, ctx) {
    applyEnv(env);
    const store = getStore(env);
    const task = refreshIfStale(store, { force: false });
    if (ctx?.waitUntil) ctx.waitUntil(task.catch(() => {}));
    else await task;
  },
};
