/**
 * Web application for the Cloudflare Workers deployment (Freebuff Sites).
 *
 * Mirrors the Node server (src/server.js): same pages, same read-only API,
 * same on-demand AI endpoints. State lives in D1 through store.js and the
 * refresh pipeline runs in the background (ctx.waitUntil) when the cache is
 * stale, plus an explicit /api/cron endpoint for external cron triggers.
 */
import { randomUUID } from 'node:crypto';

import {
  alertCooldownHours,
  alertEdgePoints,
  alertMinConfidence,
  alertMovePoints,
  publicSettings,
  refreshMinutes,
} from '../config.js';
import { llmPublicInfo } from '../forecast.js';
import { evaluatePredictions, scorePredictions } from '../scoring.js';
import { publicAiJob, publicLlm, round6, predictionView, latestPredictionsMap, marketView } from './views.js';
import { runWorkerRefresh } from './pipeline.js';

const MAX_QUESTION = 500;
const MAX_BODY = 16_384;
const JOB_STALE_MS = 180_000;
const REFRESH_LOCK_TTL_MS = 240_000;

const SECURITY_HEADERS = {
  'content-security-policy':
    "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; " +
    "img-src 'self' data:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
};

function send(status, body, type, cache = 'no-store') {
  return new Response(body, {
    status,
    headers: {
      ...SECURITY_HEADERS,
      'content-type': type,
      'cache-control': cache,
    },
  });
}

function sendJson(status, payload) {
  return send(status, JSON.stringify(payload), 'application/json; charset=utf-8', 'no-store');
}

async function readBody(request) {
  const declared = Number(request.headers.get('content-length') || 0);
  if (declared > MAX_BODY) {
    throw Object.assign(new Error(`Request too large: ${MAX_BODY / 1024} KB maximum.`), { status: 413 });
  }
  const raw = await request.text();
  if (raw.length > MAX_BODY) {
    throw Object.assign(new Error(`Request too large: ${MAX_BODY / 1024} KB maximum.`), { status: 413 });
  }
  return raw;
}

async function loadState(store) {
  const [cache, ledger, status, alerts] = await Promise.all([
    store.get('cache/markets'),
    store.readLedger(),
    store.get('cache/status'),
    store.get('cache/alerts'),
  ]);
  return { cache, ledger, status, alerts: Array.isArray(alerts) ? alerts : [] };
}

/* ------------------------------------------------------------------ */
/* Background refresh                                                  */
/* ------------------------------------------------------------------ */

export async function refreshIfStale(store, { force = false } = {}) {
  const [cache, status] = await Promise.all([store.get('cache/markets'), store.get('cache/status')]);
  const now = Date.now();
  const intervalMs = refreshMinutes() * 60_000;
  const lastMs = Date.parse(cache?.updatedAt || '');
  const stale = force || !cache || !cache.markets || !Number.isFinite(lastMs) || now - lastMs >= intervalMs;
  if (!stale) return { skipped: true, reason: 'fresh' };

  const release = await store.acquireLock('refreshLock', REFRESH_LOCK_TTL_MS);
  if (!release) return { skipped: true, reason: 'already-running' };
  try {
    const summary = await runWorkerRefresh({ store, mode: 'auto' });
    return summary;
  } catch (err) {
    return { ok: false, error: err?.message || 'refresh failed' };
  } finally {
    await release().catch(() => {});
  }
}

function scheduleRefresh(store, ctx) {
  if (ctx?.waitUntil) {
    ctx.waitUntil(refreshIfStale(store).catch(() => {}));
  }
}

/* ------------------------------------------------------------------ */
/* API handlers                                                        */
/* ------------------------------------------------------------------ */

async function handleStatus(store) {
  const { cache, ledger, status, alerts } = await loadState(store);
  const llm = publicLlm(status);
  const rawJob = await store.get('aiJob');
  let job = rawJob;
  if (job?.status === 'running' && Date.now() - Date.parse(job.startedAt || 0) > JOB_STALE_MS) {
    job = {
      ...job,
      status: 'error',
      finishedAt: new Date().toISOString(),
      error: 'The AI estimate timed out. Try again.',
    };
  }
  return sendJson(200, {
    ok: true,
    now: new Date().toISOString(),
    llm,
    aiConfigured: llm.configured,
    aiNotice: llm.configured
      ? null
      : 'AI estimation not configured: set LLM_API_KEY (and optionally LLM_BASE_URL / LLM_MODEL) in the site settings.',
    lastRefreshAt: cache?.updatedAt || status?.lastRefreshAt || null,
    lastAttemptAt: status?.lastAttemptAt || null,
    nextRefreshAt: status?.nextRefreshAt || null,
    lastError: status?.lastError || null,
    marketsCount: cache?.markets?.length || 0,
    alertsCount: alerts.length,
    lastRefreshMs: status?.lastRefreshMs ?? null,
    lastRun: status?.lastRun || null,
    aiJob: publicAiJob(job || null),
    settings: publicSettings(),
    ledger: {
      valid: ledger.integrity.valid,
      verifiedEntries: ledger.integrity.verifiedEntries,
      predictions: ledger.integrity.predictions,
      resolutions: ledger.integrity.resolutions,
      recoveries: ledger.integrity.recoveries,
      brokenAt: ledger.integrity.brokenAt,
      reason: ledger.integrity.reason,
    },
    ready: Boolean(cache && Array.isArray(cache.markets)),
  });
}

async function handleMarkets(store, url) {
  const { cache, ledger, status } = await loadState(store);
  if (!cache || !Array.isArray(cache.markets)) {
    return sendJson(200, {
      updatedAt: null,
      categories: [],
      markets: [],
      llm: publicLlm(status),
      errors: status?.lastError ? [status.lastError] : [],
    });
  }

  const latestMap = latestPredictionsMap(ledger.predictions);
  const counts = new Map();
  for (const p of ledger.predictions) {
    const id = String(p.marketId);
    counts.set(id, (counts.get(id) || 0) + 1);
  }

  const category = (url.searchParams.get('category') || 'all').toLowerCase();
  const q = (url.searchParams.get('q') || '').trim().toLowerCase();

  let markets = cache.markets.map((m) =>
    marketView(m, latestMap.get(String(m.id)) || null, counts.get(String(m.id)) || 0),
  );
  if (category && category !== 'all') markets = markets.filter((m) => m.category?.slug === category);
  if (q) {
    markets = markets.filter(
      (m) =>
        m.question.toLowerCase().includes(q) ||
        String(m.eventTitle || '').toLowerCase().includes(q) ||
        String(m.category?.label || '').toLowerCase().includes(q),
    );
  }

  return sendJson(200, {
    updatedAt: cache.updatedAt,
    fetchedAt: cache.fetchedAt || cache.updatedAt,
    categories: cache.categories || [],
    markets,
    llm: publicLlm(status),
    errors: cache.errors || [],
  });
}

async function handleMarketDetail(store, slugOrId) {
  const { cache, ledger, status } = await loadState(store);
  const key = String(slugOrId || '').trim();
  let market = (cache?.markets || []).find((m) => m.slug === key || String(m.id) === key) || null;
  let fromLedgerOnly = false;

  if (!market) {
    const related = ledger.predictions
      .filter((p) => p.marketSlug === key || String(p.marketId) === key)
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
    if (related.length === 0) return sendJson(404, { ok: false, error: 'Unknown market.' });
    const last = related[0];
    fromLedgerOnly = true;
    market = {
      id: last.marketId,
      slug: last.marketSlug,
      url: last.snapshot?.url || null,
      question: last.question,
      eventTitle: last.snapshot?.eventTitle || null,
      category: last.category || null,
      outcomeLabel: last.outcomeLabel,
      otherOutcomeLabel: last.otherOutcomeLabel,
      isYesNo: last.isYesNo !== false,
      outcomeIndex: last.snapshot?.outcomeIndex ?? 0,
      price: last.snapshot?.price ?? last.marketProbability,
      priceSource: 'snapshot',
      bestBid: last.snapshot?.bid ?? null,
      bestAsk: last.snapshot?.ask ?? null,
      spread: last.snapshot?.spread ?? null,
      lastTrade: null,
      volume24h: last.snapshot?.volume24h ?? null,
      volumeTotal: null,
      liquidity: last.snapshot?.liquidity ?? null,
      change24h: last.snapshot?.change24h ?? null,
      change24hBasis: null,
      change24hSpanHours: null,
      change1w: null,
      endDate: last.marketEndDate,
      startDate: null,
      rulesSnippet: last.snapshot?.rulesSnippet || '',
      resolutionSource: null,
      negRisk: false,
      updatedAt: last.createdAt,
      enrichedAt: null,
      history: null,
      book: null,
    };
  }

  const rows = evaluatePredictions(
    ledger.predictions.filter((p) => String(p.marketId) === String(market.id)),
    ledger.resolutions,
  )
    .map((row) => ({
      ...predictionView(row.prediction),
      status: row.status,
      aiBrier: round6(row.aiBrier),
      marketBrier: round6(row.marketBrier),
      outcome: row.resolution ? row.resolution.outcome : null,
      resolvedAt: row.resolution ? row.resolution.createdAt : null,
    }))
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));

  const latest = rows[0] ? ledger.predictions.find((p) => p.id === rows[0].id) || null : null;
  const resolutionEntry =
    [...ledger.resolutions]
      .filter((r) => String(r.marketId) === String(market.id))
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))[0] || null;

  return sendJson(200, {
    updatedAt: cache?.updatedAt || null,
    fromLedgerOnly,
    market: {
      ...marketView(market, latest, rows.length),
      description: market.description || '',
      tags: market.tags || [],
    },
    predictions: rows,
    resolution: resolutionEntry
      ? {
          outcome: resolutionEntry.outcome,
          outcomeLabel: resolutionEntry.outcomeLabel,
          observedAt: resolutionEntry.createdAt,
          closedTime: resolutionEntry.closedTime || null,
          source: resolutionEntry.source || 'gamma',
        }
      : null,
    llm: publicLlm(status),
  });
}

async function handleHistory(store) {
  const { ledger, status } = await loadState(store);
  const { rows, summary, ...rest } = scorePredictions(ledger.predictions, ledger.resolutions);
  void rest;

  const publicRows = rows
    .map((row) => {
      const { prediction, resolution, status: rowStatus, aiBrier, marketBrier } = row;
      return {
        ...predictionView(prediction),
        status: rowStatus,
        aiBrier: round6(aiBrier),
        marketBrier: round6(marketBrier),
        outcome: resolution ? resolution.outcome : null,
        resolvedAt: resolution ? resolution.createdAt : null,
        resolvedOutcomeLabel: resolution ? resolution.outcomeLabel : null,
      };
    })
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));

  return sendJson(200, {
    integrity: ledger.integrity,
    stats: summary,
    predictions: publicRows.slice(0, 300),
    journalTotal: publicRows.length,
    llm: publicLlm(status),
  });
}

async function handleAlerts(store) {
  const { alerts, status } = await loadState(store);
  return sendJson(200, {
    alerts,
    thresholds: {
      movePoints: alertMovePoints(),
      edgePoints: alertEdgePoints(),
      minConfidence: alertMinConfidence(),
      cooldownHours: alertCooldownHours(),
    },
    llm: publicLlm(status),
  });
}

async function handleChat(store, request) {
  let raw;
  try {
    raw = await readBody(request);
  } catch (err) {
    return sendJson(err.status || 400, { ok: false, error: err.message });
  }
  let payload;
  try {
    payload = JSON.parse(raw || '{}');
  } catch {
    return sendJson(400, { ok: false, error: 'Invalid request: JSON expected.' });
  }

  const messages =
    payload?.messages ??
    (typeof payload?.question === 'string' ? [{ role: 'user', content: payload.question }] : null);

  const { normalizeChatMessages, ChatInputError, answerChat } = await import('../chat.js');
  let normalized;
  try {
    normalized = normalizeChatMessages(messages);
  } catch (err) {
    if (err instanceof ChatInputError) return sendJson(400, { ok: false, error: err.message });
    throw err;
  }

  try {
    const state = await loadState(store);
    const result = await answerChat({ messages: normalized, snapshot: state, deps: {} });
    return sendJson(200, { ok: true, ...result });
  } catch (err) {
    if (err?.code === 'LLM_NOT_CONFIGURED' || err?.name === 'LlmNotConfiguredError') {
      return sendJson(503, {
        ok: false,
        error: 'AI not configured: set LLM_API_KEY (and optionally LLM_BASE_URL / LLM_MODEL).',
      });
    }
    return sendJson(502, {
      ok: false,
      error: err?.message || 'The AI model could not answer.',
      hint: err?.hint || null,
    });
  }
}

async function handleAsk(request) {
  let raw;
  try {
    raw = await readBody(request);
  } catch (err) {
    return sendJson(err.status || 400, { ok: false, error: err.message });
  }
  let question;
  try {
    question = String(JSON.parse(raw || '{}')?.question ?? '').replace(/\s+/g, ' ').trim();
  } catch {
    return sendJson(400, { ok: false, error: 'Invalid request: JSON expected.' });
  }
  if (!question) return sendJson(400, { ok: false, error: 'Ask a question.' });
  if (question.length > MAX_QUESTION) {
    return sendJson(400, { ok: false, error: `Question too long (${MAX_QUESTION} characters maximum).` });
  }
  try {
    const { askQuestion } = await import('../engine.js');
    const { question: asked, kind, text } = await askQuestion(question);
    return sendJson(200, { ok: true, question: asked, kind, text });
  } catch (err) {
    return sendJson(502, {
      ok: false,
      error: err?.message || 'Failed to retrieve markets.',
      hint: err?.hint || null,
    });
  }
}

async function handleAiEstimate(store, request, ctx) {
  const contentType = String(request.headers.get('content-type') || '').toLowerCase();
  if (!contentType.startsWith('application/json')) {
    return sendJson(415, { ok: false, error: 'Content-Type must be application/json.' });
  }
  let raw;
  try {
    raw = await readBody(request);
  } catch (err) {
    return sendJson(err.status || 400, { ok: false, error: err.message });
  }
  let payload;
  try {
    payload = raw.trim() ? JSON.parse(raw) : {};
  } catch {
    return sendJson(400, { ok: false, error: 'Invalid request: JSON expected.' });
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return sendJson(400, { ok: false, error: 'Invalid request: a JSON object is expected.' });
  }

  let slug = null;
  if (payload.slug !== undefined && payload.slug !== null) {
    if (typeof payload.slug !== 'string' || !payload.slug.trim() || payload.slug.length > 200) {
      return sendJson(400, { ok: false, error: 'Invalid market identifier.' });
    }
    slug = payload.slug.trim();
  }

  const cache = await store.get('cache/markets');
  const markets = cache?.markets || [];
  let target = null;
  if (slug) {
    target = markets.find((m) => m.slug === slug || String(m.id) === slug) || null;
    if (!target) return sendJson(404, { ok: false, error: `Unknown tracked market: ${slug}.` });
    const endMs = Date.parse(target.endDate || '');
    if (!Number.isFinite(endMs) || endMs <= Date.now()) {
      return sendJson(409, { ok: false, error: 'This market is closed: no AI estimate can be produced.' });
    }
  }

  if (!llmPublicInfo().configured) {
    return sendJson(503, {
      ok: false,
      error: 'AI not configured: set LLM_API_KEY (and optionally LLM_BASE_URL / LLM_MODEL).',
    });
  }

  const current = await store.get('aiJob');
  if (current?.status === 'running' && Date.now() - Date.parse(current.startedAt || 0) <= JOB_STALE_MS) {
    return sendJson(409, {
      ok: false,
      error: 'An AI estimate is already running. Wait for it to finish.',
      job: publicAiJob(current),
    });
  }

  const job = {
    id: randomUUID(),
    slug: target ? target.slug : null,
    status: 'running',
    startedAt: new Date().toISOString(),
    finishedAt: null,
    estimated: 0,
    error: null,
    hint: null,
    message: null,
  };
  await store.put('aiJob', job);

  const run = (async () => {
    try {
      const summary = await runWorkerRefresh({
        store,
        mode: 'ai',
        only: target ? [target.slug] : null,
      });
      job.finishedAt = new Date().toISOString();
      job.estimated = summary.predictions;
      if (summary.predictions > 0) {
        job.status = 'done';
        if (summary.ai?.lastError) job.message = `Some estimates failed: ${summary.ai.lastError}`;
      } else if (summary.ai?.lastError) {
        job.status = 'error';
        job.error = summary.ai.lastError;
      } else {
        job.status = 'done';
        job.message =
          'No market is due for an AI estimate yet (a market is re-estimated at most every 90 min unless its price moved).';
      }
    } catch (err) {
      job.finishedAt = new Date().toISOString();
      job.status = 'error';
      job.error = err?.message || 'AI estimate failed.';
      job.hint = err?.hint || null;
    }
    await store.put('aiJob', job).catch(() => {});
  })();

  if (ctx?.waitUntil) ctx.waitUntil(run.catch(() => {}));
  else await run;

  return sendJson(202, { ok: true, job: publicAiJob(job) });
}

/* ------------------------------------------------------------------ */
/* Routing                                                             */
/* ------------------------------------------------------------------ */

function isSpaPath(pathname) {
  if (pathname === '/') return true;
  if (['/chat', '/markets', '/history', '/alerts', '/methodology'].includes(pathname)) return true;
  if (/^\/market\/[^/]+\/?$/.test(pathname)) return true;
  return false;
}

const ASK_STATIC = new Set(['/ask', '/ask/', '/ask/app.css', '/ask/app.js', '/ask/sequence.js']);

async function serveAsset(request, env, assetPath, { html = false, replaceMarker = false } = {}) {
  const url = new URL(request.url);
  const assetUrl = new URL(`/${assetPath}`, url);
  const res = await env.ASSETS.fetch(new Request(assetUrl.toString(), { method: 'GET' }));
  if (!res.ok) return sendJson(404, { ok: false, error: 'Interface file not found.' });
  const headers = new Headers(res.headers);
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) headers.set(k, v);
  headers.set('cache-control', 'no-cache');
  if (replaceMarker) {
    const text = (await res.text()).replaceAll('__MAX_QUESTION__', String(MAX_QUESTION));
    headers.delete('content-length');
    return new Response(text, { status: 200, headers });
  }
  if (html) headers.set('content-type', 'text/html; charset=utf-8');
  return new Response(res.body, { status: 200, headers });
}

export async function handleRequest(request, env, ctx, store) {
  const url = new URL(request.url);
  const pathname = url.pathname;

  if (pathname === '/favicon.ico') {
    return new Response(null, { status: 204, headers: SECURITY_HEADERS });
  }

  if (pathname.startsWith('/api/')) {
    if (pathname === '/api/chat') {
      if (request.method !== 'POST') return sendJson(405, { ok: false, error: 'Method not allowed: use POST.' });
      return handleChat(store, request);
    }
    if (pathname === '/api/ask') {
      if (request.method !== 'POST') return sendJson(405, { ok: false, error: 'Method not allowed: use POST.' });
      return handleAsk(request);
    }
    if (pathname === '/api/ai/estimate') {
      if (request.method !== 'POST') return sendJson(405, { ok: false, error: 'Method not allowed: use POST.' });
      return handleAiEstimate(store, request, ctx);
    }
    if (pathname === '/api/cron') {
      if (request.method !== 'GET' && request.method !== 'POST') {
        return sendJson(405, { ok: false, error: 'Method not allowed.' });
      }
      const result = await refreshIfStale(store, { force: false });
      return sendJson(200, { ok: true, ...result });
    }

    const readRoutes =
      pathname === '/api/status' ||
      pathname === '/api/markets' ||
      pathname.startsWith('/api/markets/') ||
      pathname === '/api/history' ||
      pathname === '/api/alerts';
    if (!readRoutes) return sendJson(404, { ok: false, error: 'Unknown API route.' });
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return sendJson(405, { ok: false, error: 'Read-only API: method not allowed.' });
    }

    if (pathname === '/api/status') {
      scheduleRefresh(store, ctx);
      return handleStatus(store);
    }
    if (pathname === '/api/markets') {
      scheduleRefresh(store, ctx);
      return handleMarkets(store, url);
    }
    if (pathname === '/api/history') {
      scheduleRefresh(store, ctx);
      return handleHistory(store);
    }
    if (pathname === '/api/alerts') return handleAlerts(store);
    if (pathname.startsWith('/api/markets/')) {
      let slug;
      try {
        slug = decodeURIComponent(pathname.slice('/api/markets/'.length));
      } catch {
        return sendJson(400, { ok: false, error: 'Invalid market identifier.' });
      }
      if (!slug) return sendJson(404, { ok: false, error: 'Unknown market.' });
      return handleMarketDetail(store, slug);
    }
  }

  if (request.method === 'GET' || request.method === 'HEAD') {
    const rootStatic = {
      '/app.css': 'app.css',
      '/app.js': 'app.js',
    };
    if (rootStatic[pathname]) return serveAsset(request, env, rootStatic[pathname]);
    if (isSpaPath(pathname)) return serveAsset(request, env, 'index.html', { html: true });
    if (pathname === '/ask' || pathname === '/ask/') {
      return serveAsset(request, env, 'ask/index.html', { html: true, replaceMarker: true });
    }
    if (ASK_STATIC.has(pathname)) return serveAsset(request, env, pathname.slice(1));
  }

  return sendJson(404, { ok: false, error: 'Unknown page.' });
}
