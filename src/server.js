#!/usr/bin/env node
/**
 * Local web server for the “AI vs crowd” dashboard.
 *
 *   npm run web             → http://127.0.0.1:8787
 *   PORT=9000 npm run web   → another port
 *
 * Pages read the cache and the ledger through a read-only API. The chat
 * (/api/chat), the legacy history tool (/api/ask) and the on-demand AI
 * estimate (/api/ai/estimate) call the AI when asked; the estimate runs the
 * regular refresh pipeline in the background and appends to the ledger
 * through the same chained writer as the scheduler. Market refresh is
 * scheduled (scheduler.js / npm run refresh). The legacy question-answering
 * tool stays at /ask.
 */
import { randomUUID } from 'node:crypto';
import { createServer as createHttpServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

import { askQuestion } from './engine.js';
import { ChatInputError, answerChat, normalizeChatMessages } from './chat.js';
import {
  alertCooldownHours,
  alertEdgePoints,
  alertMinConfidence,
  alertMovePoints,
  dataDir,
  publicSettings,
} from './config.js';
import { llmPublicInfo } from './forecast.js';
import { ledgerFile, readLedger } from './ledger.js';
import { evaluatePredictions, scorePredictions } from './scoring.js';
import { alertsFile, readAlerts } from './alerts.js';
import { readMarketsCache, readStatus, runRefresh } from './refresh.js';
import { startScheduler } from './scheduler.js';

const PUBLIC_DIR = fileURLToPath(new URL('../public/', import.meta.url));
const MAX_QUESTION = 500;
const MAX_BODY = 16_384;

const ROOT_STATIC = {
  '/app.css': ['app.css', 'text/css; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
};

const ASK_STATIC = {
  '/ask': ['ask/index.html', 'text/html; charset=utf-8', true],
  '/ask/': ['ask/index.html', 'text/html; charset=utf-8', true],
  '/ask/app.css': ['ask/app.css', 'text/css; charset=utf-8', false],
  '/ask/app.js': ['ask/app.js', 'text/javascript; charset=utf-8', false],
  '/ask/sequence.js': ['ask/sequence.js', 'text/javascript; charset=utf-8', false],
};

const SECURITY_HEADERS = {
  'content-security-policy':
    "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; " +
    "img-src 'self' data:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
};

function send(res, status, body, type, cache) {
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    'content-type': type,
    'content-length': Buffer.byteLength(body),
    'cache-control': cache,
  });
  res.end(body);
}

function sendJson(res, status, payload) {
  send(res, status, JSON.stringify(payload), 'application/json; charset=utf-8', 'no-store');
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let tooBig = false;
    req.on('data', (chunk) => {
      // Past the limit we drain without storing: closing the socket would
      // prevent the client from reading the 413 that is sent right after.
      if (tooBig) return;
      size += chunk.length;
      if (size > MAX_BODY) {
        tooBig = true;
        chunks.length = 0;
        const limit = `${MAX_BODY / 1024} KB`;
        reject(Object.assign(new Error(`Request too large: ${limit} maximum.`), { status: 413 }));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!tooBig) resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', (err) => {
      if (!tooBig) reject(err);
    });
  });
}

/* ------------------------------------------------------------------ */
/* Public views (never expose secrets)                                 */
/* ------------------------------------------------------------------ */

function round6(value) {
  return Number.isFinite(value) ? Math.round(value * 1e6) / 1e6 : null;
}

function predictionView(p) {
  return {
    id: p.id,
    marketId: p.marketId,
    marketSlug: p.marketSlug,
    question: p.question,
    createdAt: p.createdAt,
    outcomeLabel: p.outcomeLabel,
    otherOutcomeLabel: p.otherOutcomeLabel,
    isYesNo: p.isYesNo !== false,
    marketProbability: p.marketProbability,
    aiProbability: p.aiProbability,
    edge: p.edge,
    confidence: p.confidence,
    confidenceReported: p.confidenceReported !== false,
    rationale: p.rationale,
    factors: Array.isArray(p.factors) ? p.factors : [],
    sources: Array.isArray(p.sources) ? p.sources : [],
    model: p.model || null,
    research: p.research || null,
    marketEndDate: p.marketEndDate,
    category: p.category || null,
  };
}

function latestPredictionsMap(predictions) {
  const map = new Map();
  for (const p of predictions) {
    const id = String(p.marketId);
    const prev = map.get(id);
    if (!prev || Date.parse(p.createdAt) > Date.parse(prev.createdAt)) map.set(id, p);
  }
  return map;
}

function marketView(market, latest, count) {
  return {
    id: market.id,
    slug: market.slug,
    url: market.url,
    question: market.question,
    groupTitle: market.groupTitle || null,
    eventTitle: market.eventTitle || null,
    eventUrl: market.eventUrl || null,
    category: market.category,
    outcomeLabel: market.outcomeLabel,
    otherOutcomeLabel: market.otherOutcomeLabel,
    isYesNo: market.isYesNo,
    outcomeIndex: market.outcomeIndex,
    price: market.price,
    priceSource: market.priceSource,
    gammaPrice: market.gammaPrice,
    bestBid: market.bestBid,
    bestAsk: market.bestAsk,
    spread: market.spread,
    lastTrade: market.lastTrade,
    volume24h: market.volume24h,
    volumeTotal: market.volumeTotal,
    liquidity: market.liquidity,
    change24h: market.change24h,
    change24hBasis: market.change24hBasis,
    change24hSpanHours: market.change24hSpanHours,
    change1w: market.change1w,
    endDate: market.endDate,
    startDate: market.startDate,
    rulesSnippet: market.rulesSnippet || '',
    resolutionSource: market.resolutionSource || null,
    negRisk: Boolean(market.negRisk),
    updatedAt: market.updatedAt || null,
    enrichedAt: market.enrichedAt || null,
    history: market.history || null,
    book: market.book || null,
    prediction: latest ? predictionView(latest) : null,
    predictionsCount: count || 0,
  };
}

function publicLlm(status) {
  const info = llmPublicInfo();
  return {
    configured: info.configured,
    model: info.model,
    provider: info.provider,
    baseUrl: info.baseUrl,
    isLocal: info.isLocal,
    label: info.label,
    lastRunAt: status?.ai?.lastRunAt || null,
    lastAttemptAt: status?.ai?.lastAttemptAt || null,
    lastError: status?.ai?.lastError || null,
    skipped: status?.ai?.skipped || null,
  };
}

function loadState(dir) {
  const cache = readMarketsCache(dir);
  const ledger = readLedger(ledgerFile(dir));
  const status = readStatus(dir);
  const alerts = readAlerts(alertsFile(dir));
  return { cache, ledger, status, alerts };
}

/** Public view of the in-memory on-demand AI estimate job (never secrets). */
function publicAiJob(job) {
  if (!job) return null;
  return {
    id: job.id,
    slug: job.slug,
    status: job.status,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
    estimated: job.estimated,
    error: job.error || null,
    hint: job.hint || null,
    message: job.message || null,
  };
}

/* ------------------------------------------------------------------ */
/* Read-only API                                                       */
/* ------------------------------------------------------------------ */

async function handleStatus(req, res, dir, context = {}) {
  const { cache, ledger, status, alerts } = loadState(dir);
  const llm = publicLlm(status);
  sendJson(res, 200, {
    ok: true,
    now: new Date().toISOString(),
    llm,
    aiConfigured: llm.configured,
    aiNotice: llm.configured
      ? null
      : 'AI estimation not configured: set LLM_API_KEY (and optionally LLM_BASE_URL / LLM_MODEL) in .env, then restart the server.',
    lastRefreshAt: cache?.updatedAt || status?.lastRefreshAt || null,
    lastAttemptAt: status?.lastAttemptAt || null,
    nextRefreshAt: status?.nextRefreshAt || null,
    lastError: status?.lastError || null,
    marketsCount: cache?.markets?.length || 0,
    alertsCount: alerts.length,
    lastRefreshMs: status?.lastRefreshMs ?? null,
    lastRun: status?.lastRun || null,
    aiJob: publicAiJob(context?.state?.aiJob || null),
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

async function handleMarkets(req, res, dir, url) {
  const { cache, ledger, status } = loadState(dir);
  if (!cache || !Array.isArray(cache.markets)) {
    return sendJson(res, 200, {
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

  sendJson(res, 200, {
    updatedAt: cache.updatedAt,
    fetchedAt: cache.fetchedAt || cache.updatedAt,
    categories: cache.categories || [],
    markets,
    llm: publicLlm(status),
    errors: cache.errors || [],
  });
}

async function handleMarketDetail(req, res, dir, slugOrId) {
  const { cache, ledger, status } = loadState(dir);
  const key = String(slugOrId || '').trim();
  let market = (cache?.markets || []).find((m) => m.slug === key || String(m.id) === key) || null;
  let fromLedgerOnly = false;

  if (!market) {
    const related = ledger.predictions
      .filter((p) => p.marketSlug === key || String(p.marketId) === key)
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
    if (related.length === 0) {
      return sendJson(res, 404, { ok: false, error: 'Unknown market.' });
    }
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
  const resolutionEntry = [...ledger.resolutions]
    .filter((r) => String(r.marketId) === String(market.id))
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))[0] || null;

  sendJson(res, 200, {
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

async function handleHistory(req, res, dir) {
  const { ledger, status } = loadState(dir);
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

  sendJson(res, 200, {
    integrity: ledger.integrity,
    stats: summary,
    predictions: publicRows.slice(0, 300),
    journalTotal: publicRows.length,
    llm: publicLlm(status),
  });
}

async function handleAlerts(req, res, dir) {
  const { alerts, status } = loadState(dir);
  sendJson(res, 200, {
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

/* ------------------------------------------------------------------ */
/* AI chat: questions about the Polymarket data                        */
/* ------------------------------------------------------------------ */

async function handleChat(req, res, dir) {
  let raw;
  try {
    raw = await readBody(req);
  } catch (err) {
    return sendJson(res, err.status || 400, { ok: false, error: err.message });
  }

  let payload;
  try {
    payload = JSON.parse(raw || '{}');
  } catch {
    return sendJson(res, 400, { ok: false, error: 'Invalid request: JSON expected.' });
  }

  const messages =
    payload?.messages ??
    (typeof payload?.question === 'string' ? [{ role: 'user', content: payload.question }] : null);
  let normalized;
  try {
    normalized = normalizeChatMessages(messages);
  } catch (err) {
    if (err instanceof ChatInputError) return sendJson(res, 400, { ok: false, error: err.message });
    throw err;
  }

  try {
    const result = await answerChat({ messages: normalized, dir });
    sendJson(res, 200, { ok: true, ...result });
  } catch (err) {
    if (err?.code === 'LLM_NOT_CONFIGURED' || err?.name === 'LlmNotConfiguredError') {
      return sendJson(res, 503, {
        ok: false,
        error:
          'AI not configured: set LLM_API_KEY (and optionally LLM_BASE_URL / LLM_MODEL) in .env, then restart the server.',
      });
    }
    sendJson(res, 502, {
      ok: false,
      error: err?.message || 'The AI model could not answer.',
      hint: err?.hint || null,
    });
  }
}

/* ------------------------------------------------------------------ */
/* History tool: questions and answers                                 */
/* ------------------------------------------------------------------ */

async function handleAsk(req, res) {
  let raw;
  try {
    raw = await readBody(req);
  } catch (err) {
    return sendJson(res, err.status || 400, { ok: false, error: err.message });
  }

  let question;
  try {
    question = String(JSON.parse(raw || '{}')?.question ?? '').replace(/\s+/g, ' ').trim();
  } catch {
    return sendJson(res, 400, { ok: false, error: 'Invalid request: JSON expected.' });
  }
  if (!question) return sendJson(res, 400, { ok: false, error: 'Ask a question.' });
  if (question.length > MAX_QUESTION) {
    return sendJson(res, 400, {
      ok: false,
      error: `Question too long (${MAX_QUESTION} characters maximum).`,
    });
  }

  try {
    const { question: asked, kind, text } = await askQuestion(question);
    sendJson(res, 200, { ok: true, question: asked, kind, text });
  } catch (err) {
    sendJson(res, 502, {
      ok: false,
      error: err?.message || 'Failed to retrieve markets.',
      hint: err?.hint || null,
    });
  }
}

/* ------------------------------------------------------------------ */
/* On-demand AI estimate                                              */
/* ------------------------------------------------------------------ */

async function handleAiEstimate(req, res, dir, context = {}) {
  const contentType = String(req.headers['content-type'] || '').toLowerCase();
  if (!contentType.startsWith('application/json')) {
    return sendJson(res, 415, { ok: false, error: 'Content-Type must be application/json.' });
  }

  let raw;
  try {
    raw = await readBody(req);
  } catch (err) {
    return sendJson(res, err.status || 400, { ok: false, error: err.message });
  }

  let payload;
  try {
    payload = raw.trim() ? JSON.parse(raw) : {};
  } catch {
    return sendJson(res, 400, { ok: false, error: 'Invalid request: JSON expected.' });
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return sendJson(res, 400, { ok: false, error: 'Invalid request: a JSON object is expected.' });
  }

  let slug = null;
  if (payload.slug !== undefined && payload.slug !== null) {
    if (typeof payload.slug !== 'string' || !payload.slug.trim() || payload.slug.length > 200) {
      return sendJson(res, 400, { ok: false, error: 'Invalid market identifier.' });
    }
    slug = payload.slug.trim();
  }

  const cache = readMarketsCache(dir);
  const markets = cache?.markets || [];
  let target = null;
  if (slug) {
    target = markets.find((m) => m.slug === slug || String(m.id) === slug) || null;
    if (!target) {
      return sendJson(res, 404, { ok: false, error: `Unknown tracked market: ${slug}.` });
    }
    const endMs = Date.parse(target.endDate || '');
    if (!Number.isFinite(endMs) || endMs <= Date.now()) {
      return sendJson(res, 409, { ok: false, error: 'This market is closed: no AI estimate can be produced.' });
    }
  }

  if (!llmPublicInfo().configured) {
    return sendJson(res, 503, {
      ok: false,
      error:
        'AI not configured: set LLM_API_KEY (and optionally LLM_BASE_URL / LLM_MODEL) in .env, then restart the server.',
    });
  }

  const state = context.state;
  if (state.aiJob?.status === 'running') {
    return sendJson(res, 409, {
      ok: false,
      error: 'An AI estimate is already running. Wait for it to finish.',
      job: publicAiJob(state.aiJob),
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
  state.aiJob = job;

  void (async () => {
    try {
      const summary = await runRefresh({
        dir,
        mode: 'ai',
        only: target ? [target.slug] : null,
        queue: true,
        deps: context.refreshDeps || {},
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
  })();

  return sendJson(res, 202, { ok: true, job: publicAiJob(job) });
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

async function serveHtmlFile(res, relative, replaceMaxQuestion = false) {
  try {
    const body = await readFile(path.join(PUBLIC_DIR, relative));
    const html = replaceMaxQuestion
      ? body.toString('utf8').replaceAll('__MAX_QUESTION__', String(MAX_QUESTION))
      : body;
    return send(res, 200, html, 'text/html; charset=utf-8', 'no-cache');
  } catch {
    return sendJson(res, 500, { ok: false, error: 'Interface file not found.' });
  }
}

async function route(req, res, dir, context = {}) {
  const url = new URL(req.url, 'http://localhost');
  const pathname = url.pathname;

  if (pathname === '/favicon.ico') {
    res.writeHead(204, SECURITY_HEADERS);
    return res.end();
  }

  /* --- API ---------------------------------------------------------- */
  if (pathname.startsWith('/api/')) {
    if (pathname === '/api/chat') {
      if (req.method !== 'POST') {
        return sendJson(res, 405, { ok: false, error: 'Method not allowed: use POST.' });
      }
      return handleChat(req, res, dir);
    }
    if (pathname === '/api/ask') {
      if (req.method !== 'POST') {
        return sendJson(res, 405, { ok: false, error: 'Method not allowed: use POST.' });
      }
      return handleAsk(req, res);
    }
    if (pathname === '/api/ai/estimate') {
      if (req.method !== 'POST') {
        return sendJson(res, 405, { ok: false, error: 'Method not allowed: use POST.' });
      }
      return handleAiEstimate(req, res, dir, context);
    }

    const readRoutes =
      pathname === '/api/status' ||
      pathname === '/api/markets' ||
      pathname.startsWith('/api/markets/') ||
      pathname === '/api/history' ||
      pathname === '/api/alerts';

    if (!readRoutes) return sendJson(res, 404, { ok: false, error: 'Unknown API route.' });
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return sendJson(res, 405, {
        ok: false,
        error: 'Read-only API: method not allowed.',
      });
    }

    if (pathname === '/api/status') return handleStatus(req, res, dir, context);
    if (pathname === '/api/markets') return handleMarkets(req, res, dir, url);
    if (pathname === '/api/history') return handleHistory(req, res, dir);
    if (pathname === '/api/alerts') return handleAlerts(req, res, dir);
    if (pathname.startsWith('/api/markets/')) {
      let slug;
      try {
        slug = decodeURIComponent(pathname.slice('/api/markets/'.length));
      } catch {
        return sendJson(res, 400, { ok: false, error: 'Invalid market identifier.' });
      }
      if (!slug) return sendJson(res, 404, { ok: false, error: 'Unknown market.' });
      return handleMarketDetail(req, res, dir, slug);
    }
  }

  /* --- Main interface (SPA) ---------------------------------------- */
  if (req.method === 'GET' || req.method === 'HEAD') {
    const asset = ROOT_STATIC[pathname];
    if (asset) {
      try {
        const body = await readFile(path.join(PUBLIC_DIR, asset[0]));
        return send(res, 200, body, asset[1], 'no-cache');
      } catch {
        return sendJson(res, 500, { ok: false, error: 'Interface file not found.' });
      }
    }
    if (isSpaPath(pathname)) {
      return serveHtmlFile(res, 'index.html');
    }

    const legacy = ASK_STATIC[pathname];
    if (legacy) {
      if (legacy[1].startsWith('text/html')) return serveHtmlFile(res, legacy[0], true);
      try {
        const body = await readFile(path.join(PUBLIC_DIR, legacy[0]));
        return send(res, 200, body, legacy[1], 'no-cache');
      } catch {
        return sendJson(res, 500, { ok: false, error: 'Interface file not found.' });
      }
    }
  }

  sendJson(res, 404, { ok: false, error: 'Unknown page.' });
}

export function createServer({ dir, refreshDeps } = {}) {
  const resolvedDir = dir || dataDir();
  const state = { aiJob: null };
  return createHttpServer((req, res) => {
    route(req, res, resolvedDir, { state, refreshDeps }).catch((err) => {
      console.error('[web]', err);
      if (!res.headersSent) sendJson(res, 500, { ok: false, error: 'Internal server error.' });
      else res.end();
    });
  });
}

function start() {
  const requested = Number(process.env.PORT);
  const port = Number.isInteger(requested) && requested >= 0 && requested <= 65_535 ? requested : 8787;
  const host = process.env.HOST || '127.0.0.1';
  const server = createServer({ dir: dataDir() });
  let scheduler = null;

  server.listen(port, host, () => {
    const bound = server.address()?.port ?? port;
    const base = `http://${host === '0.0.0.0' ? 'localhost' : host}:${bound}`;
    console.log(`Polymarket Predict — AI vs crowd at ${base}`);
    if ((process.env.SCHEDULER || 'on').toLowerCase() !== 'off') {
      scheduler = startScheduler({ dir: dataDir() });
      console.log(
        `[refresh] scheduler running: markets every ${publicSettings().refreshMinutes} min, ` +
          `AI cycle every ${publicSettings().aiRefreshMinutes} min ` +
          `(AI ${llmPublicInfo().configured ? 'configured' : 'not configured'}).`,
      );
    } else {
      console.log('[refresh] scheduler disabled (SCHEDULER=off): run `npm run refresh`.');
    }
  });

  const stop = () => {
    scheduler?.stop();
    server.close(() => process.exit(0));
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

const runDirectly =
  process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (runDirectly) start();
