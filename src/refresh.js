#!/usr/bin/env node
/**
 * Scheduled refresh — the only write path into the cache and ledger.
 * No page visit calls AI: pages read the cache.
 *
 *   1. Tracked markets: Gamma (categories) + CLOB (book) + Data API (history)
 *   2. Resolutions: closed predicted markets are recorded in the ledger
 *   3. AI cycle (if configured and due): web research + forecast per market
 *   4. Alerts: large move or significant AI/market gap
 *   5. Cache + status written atomically
 *
 * Command line (cron-friendly):
 *   npm run refresh              # one full cycle
 *   npm run refresh -- --ai      # force the AI cycle
 *   npm run refresh -- --no-ai   # market data only
 *   npm run refresh -- --only <slug> --ai
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

import { loadDotEnv } from './engine.js';
import {
  aiMaxPerCycle,
  aiMaxPerMarketHours,
  aiReestimateMovePoints,
  aiRefreshMinutes,
  alertEdgePoints,
  alertMinConfidence,
  alertMovePoints,
  alertCooldownHours,
  dataDir,
  publicSettings,
  refreshMinutes,
} from './config.js';
import { fetchTrackedMarkets } from './markets.js';
import { fetchMarketResolution } from './polymarket.js';
import { forecastMarket, isAiConfigured, llmPublicInfo } from './forecast.js';
import { researchMarket } from './research.js';
import { chat } from './llm.js';
import {
  appendPrediction,
  appendResolution,
  ledgerFile,
  readLedger,
} from './ledger.js';
import {
  alertsFile,
  buildAlerts,
  readAlerts,
  saveAlerts,
} from './alerts.js';

/* ------------------------------------------------------------------ */
/* State files                                                         */
/* ------------------------------------------------------------------ */

export function marketsFile(dir = dataDir()) {
  return path.join(dir, 'cache', 'markets.json');
}

export function statusFile(dir = dataDir()) {
  return path.join(dir, 'cache', 'status.json');
}

export function readJsonFile(file, fallback = null) {
  try {
    if (!existsSync(file)) return fallback;
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

export function writeJsonAtomic(file, data) {
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  renameSync(tmp, file);
}

export function readMarketsCache(dir = dataDir()) {
  return readJsonFile(marketsFile(dir), null);
}

export function readStatus(dir = dataDir()) {
  return readJsonFile(statusFile(dir), null);
}

/* ------------------------------------------------------------------ */
/* Pure decisions (network-free tests)                                 */
/* ------------------------------------------------------------------ */

import { isAiDue, selectAiCandidates } from './selection.js';
export { isAiDue, selectAiCandidates };

/* ------------------------------------------------------------------ */
/* Resolutions                                                         */
/* ------------------------------------------------------------------ */

async function resolvePending({ ledger, markets, now, dir, deps, log }) {
  const resolvedIds = new Set(ledger.resolutions.map((r) => String(r.marketId)));
  const latestByMarket = new Map();
  for (const p of ledger.predictions) {
    const id = String(p.marketId);
    const prev = latestByMarket.get(id);
    if (!prev || Date.parse(p.createdAt) > Date.parse(prev.createdAt)) latestByMarket.set(id, p);
  }
  const activeIds = new Set(markets.map((m) => String(m.id)));
  const fetchResolution = deps.fetchMarketResolution || fetchMarketResolution;

  const candidates = [];
  for (const [marketId, prediction] of latestByMarket) {
    if (resolvedIds.has(marketId)) continue;
    const endMs = Date.parse(prediction.marketEndDate || '');
    const ended = Number.isFinite(endMs) && endMs <= now + 6 * 3_600_000;
    const dropped = !activeIds.has(marketId);
    if (!ended && !dropped) continue;
    candidates.push({ prediction, endMs: Number.isFinite(endMs) ? endMs : 0 });
  }
  candidates.sort((a, b) => a.endMs - b.endMs);

  const done = [];
  const errors = [];
  for (const { prediction } of candidates.slice(0, 10)) {
    try {
      const res = await fetchResolution(prediction.marketId, prediction.snapshot?.outcomeIndex ?? 0);
      if (!res) continue;
      if (res.closed && res.resolved) {
        const entry = appendResolution(
          {
            marketId: prediction.marketId,
            marketSlug: prediction.marketSlug,
            question: prediction.question,
            outcomeIndex: prediction.snapshot?.outcomeIndex ?? 0,
            outcome: res.outcome,
            outcomeLabel: res.outcomeLabel,
            observedPrice: res.observedPrice,
            closedTime: res.closedTime || null,
            source: 'gamma',
            marketEndDate: prediction.marketEndDate,
          },
          { file: ledgerFile(dir), now: new Date(now) },
        );
        done.push(entry);
      }
    } catch (err) {
      errors.push({ scope: 'resolution', marketId: prediction.marketId, message: err.message });
      log(`resolution ${prediction.marketId} unavailable: ${err.message}`);
    }
  }
  return { done, errors };
}

/* ------------------------------------------------------------------ */
/* Pipeline                                                            */
/* ------------------------------------------------------------------ */

let inFlight = null;

/**
 * Run a refresh cycle. Concurrent calls share the in-flight cycle by default
 * (pages, scheduler); callers that must not miss their turn — such as the
 * on-demand AI estimate — pass `queue: true` to run right after it.
 */
export function runRefresh(options = {}) {
  if (inFlight) {
    if (!options.queue) return inFlight;
    return inFlight.catch(() => {}).then(() => runRefresh({ ...options, queue: false }));
  }
  inFlight = runRefreshInner(options).finally(() => {
    inFlight = null;
  });
  return inFlight;
}

async function runRefreshInner({
  dir = dataDir(),
  mode = 'auto', // 'auto' | 'data' | 'ai'
  forceAi = false,
  only = null,
  now = Date.now(),
  log = () => {},
  deps = {},
} = {}) {
  const started = Date.now();
  const atIso = new Date(now).toISOString();
  const prevCache = readMarketsCache(dir);
  const prevStatus = readStatus(dir) || {};
  const files = {
    ledger: ledgerFile(dir),
    alerts: alertsFile(dir),
    markets: marketsFile(dir),
    status: statusFile(dir),
  };

  let fetched;
  try {
    fetched = await fetchTrackedMarkets({
      previous: prevCache?.markets || [],
      now,
      log,
      deps: deps.markets || {},
    });
  } catch (err) {
    const status = {
      ...prevStatus,
      ok: false,
      lastError: { message: err.message, hint: err.hint || null, at: atIso, scope: 'markets' },
      lastAttemptAt: atIso,
      nextRefreshAt: new Date(now + refreshMinutes() * 60_000).toISOString(),
    };
    writeJsonAtomic(files.status, status);
    throw err;
  }

  const errors = [...(fetched.errors || [])];

  // Resolutions of already predicted markets.
  let ledger = readLedger(files.ledger);
  if (!ledger.integrity.valid) {
    log(`⚠ tampered ledger (${ledger.integrity.reason}): unverified entries are ignored.`);
  }
  const resolution = await resolvePending({
    ledger,
    markets: fetched.markets,
    now,
    dir,
    deps,
    log,
  });
  errors.push(...resolution.errors);
  if (resolution.done.length) ledger = readLedger(files.ledger);

  // AI cycle.
  const info = llmPublicInfo();
  const configured = isAiConfigured();
  const due = isAiDue({
    lastAiRunAt: prevStatus.ai?.lastRunAt,
    now,
    mode,
    forceAi,
    intervalMinutes: aiRefreshMinutes(),
  });
  let ai = {
    configured,
    model: info.label,
    provider: info.provider,
    lastRunAt: prevStatus.ai?.lastRunAt || null,
    lastAttemptAt: prevStatus.ai?.lastAttemptAt || null,
    lastError: prevStatus.ai?.lastError || null,
    skipped: null,
    estimatedThisRun: 0,
    failedThisRun: 0,
    candidatesThisRun: 0,
  };
  const newPredictions = [];

  if (due) {
    if (!configured) {
      ai = {
        ...ai,
        lastAttemptAt: atIso,
        skipped: 'AI not configured: set LLM_API_KEY (or a local endpoint) to enable estimates.',
      };
    } else {
      const candidates = selectAiCandidates({
        markets: fetched.markets,
        predictions: ledger.predictions,
        now,
        maxPerCycle: aiMaxPerCycle(),
        minIntervalMinutes: Math.round(aiMaxPerMarketHours() * 60),
        moveThreshold: aiReestimateMovePoints(),
        only,
      });
      let lastError = null;
      let estimated = 0;
      let failed = 0;

      for (const market of candidates) {
        try {
          const forecast = await forecastMarket(market, {
            now: new Date(now),
            deps: {
              chat: deps.chat || chat,
              researchMarket: deps.researchMarket || researchMarket,
            },
          });
          const entry = appendPrediction(
            {
              marketId: market.id,
              marketSlug: market.slug,
              question: market.question,
              outcomeLabel: market.outcomeLabel,
              otherOutcomeLabel: market.otherOutcomeLabel,
              isYesNo: market.isYesNo,
              category: market.category,
              marketProbability: market.price,
              aiProbability: forecast.aiProbability,
              confidence: forecast.confidence,
              confidenceReported: forecast.confidenceReported,
              rationale: forecast.rationale,
              factors: forecast.factors,
              sources: forecast.sources,
              model: forecast.model,
              research: forecast.research,
              marketEndDate: market.endDate,
              snapshot: {
                price: market.price,
                priceSource: market.priceSource,
                bid: market.bestBid,
                ask: market.bestAsk,
                spread: market.spread,
                volume24h: market.volume24h,
                liquidity: market.liquidity,
                url: market.url,
                eventTitle: market.eventTitle,
                rulesSnippet: market.rulesSnippet,
                outcomeIndex: market.outcomeIndex,
              },
            },
            { file: files.ledger, now: new Date(now) },
          );
          newPredictions.push(entry);
          estimated += 1;
          log(`AI: ${market.slug} → ${Math.round(forecast.aiProbability * 100)}% (market ${Math.round(market.price * 100)}%)`);
        } catch (err) {
          failed += 1;
          lastError = err?.message || 'forecast failed';
          errors.push({ scope: 'ai', marketId: market.id, message: lastError });
          log(`AI: ${market.slug} failed: ${lastError}`);
          if (err?.code === 'LLM_NOT_CONFIGURED') break;
        }
      }

      ai = {
        ...ai,
        lastRunAt: atIso,
        lastAttemptAt: atIso,
        lastError,
        skipped: null,
        estimatedThisRun: estimated,
        failedThisRun: failed,
        candidatesThisRun: candidates.length,
      };
    }
  } else {
    ai = { ...ai, skipped: mode === 'data' ? 'data-only cycle' : 'AI cycle not due yet' };
  }

  // Alerts.
  ledger = readLedger(files.ledger);
  const existingAlerts = readAlerts(files.alerts);
  const { alerts, created: createdAlerts } = buildAlerts({
    markets: fetched.markets,
    previousMarkets: prevCache?.markets || [],
    newPredictions,
    existingAlerts,
    now,
    thresholds: {
      movePoints: alertMovePoints(),
      edgePoints: alertEdgePoints(),
      minConfidence: alertMinConfidence(),
      cooldownHours: alertCooldownHours(),
    },
  });
  saveAlerts(alerts, files.alerts);

  const updatedAt = new Date(now).toISOString();
  const cache = {
    updatedAt,
    fetchedAt: fetched.fetchedAt,
    markets: fetched.markets,
    categories: fetched.categories,
    errors,
  };
  writeJsonAtomic(files.markets, cache);

  const durationMs = Date.now() - started;
  const status = {
    ok: true,
    lastRefreshAt: updatedAt,
    lastAttemptAt: atIso,
    lastRefreshMs: durationMs,
    lastError: null,
    nextRefreshAt: new Date(now + refreshMinutes() * 60_000).toISOString(),
    marketsCount: fetched.markets.length,
    errorsCount: errors.length,
    ai,
    llm: {
      configured: info.configured,
      model: info.model,
      provider: info.provider,
      baseUrl: info.baseUrl,
      isLocal: info.isLocal,
      label: info.label,
    },
    lastRun: {
      mode,
      forceAi: Boolean(forceAi || mode === 'ai'),
      newPredictions: newPredictions.length,
      resolutionsRecorded: resolution.done.length,
      alertsCreated: createdAlerts.length,
    },
    settings: publicSettings(),
  };
  writeJsonAtomic(files.status, status);

  return {
    ok: true,
    at: updatedAt,
    durationMs,
    markets: fetched.markets.length,
    categories: fetched.categories,
    errors,
    resolutions: resolution.done.length,
    predictions: newPredictions.length,
    alerts: createdAlerts.length,
    ai,
  };
}

/* ------------------------------------------------------------------ */
/* CLI                                                                 */
/* ------------------------------------------------------------------ */

const USAGE = `
Refreshes tracked markets, resolutions, the AI cycle and alerts.

USAGE
  npm run refresh [-- options]
  node src/refresh.js --once [--ai | --no-ai] [--only <slug>] [--json]

OPTIONS
  --once           Run a single cycle then exit (default)
  --ai             Force the AI cycle even if the interval has not elapsed
  --no-ai          Market data only (no AI calls)
  --only <slug>    Limit the AI cycle to one market (slug or id)
  --json           Full JSON output
  -h, --help       Show this help
`;

async function main() {
  let parsed;
  try {
    parsed = parseArgs({
      allowPositionals: false,
      options: {
        once: { type: 'boolean', default: true },
        ai: { type: 'boolean', default: false },
        'no-ai': { type: 'boolean', default: false },
        only: { type: 'string' },
        json: { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
      },
    });
  } catch (err) {
    process.stderr.write(`\n✖ ${err.message}\n${USAGE}`);
    process.exitCode = 1;
    return;
  }
  const { values } = parsed;
  if (values.help) {
    process.stdout.write(USAGE);
    return;
  }
  const mode = values['no-ai'] ? 'data' : values.ai ? 'ai' : 'auto';
  const log = values.json ? () => {} : (message) => process.stdout.write(`${message}\n`);

  try {
    const summary = await runRefresh({
      mode,
      forceAi: values.ai,
      only: values.only ? [values.only] : null,
      log,
    });
    if (values.json) {
      process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
    } else {
      const aiNote = summary.ai.configured
        ? `AI: ${summary.predictions} new estimate(s)` +
          (summary.ai.lastError ? ` · last error: ${summary.ai.lastError}` : '')
        : 'AI not configured (no estimate produced)';
      process.stdout.write(
        `✔ ${summary.markets} tracked market(s) · ${summary.resolutions} resolution(s) · ` +
          `${summary.alerts} alert(s) · ${aiNote} (${summary.durationMs} ms)\n`,
      );
    }
  } catch (err) {
    process.stderr.write(`\n✖ ${err.message}\n${err.hint ? `\n${err.hint}\n` : ''}`);
    process.exitCode = 1;
  }
}

const runDirectly =
  process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (runDirectly) {
  loadDotEnv();
  await main();
}
