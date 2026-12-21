/**
 * Refresh pipeline for the Cloudflare Workers deployment.
 *
 * Same stages as src/refresh.js (markets → resolutions → AI cycle → alerts →
 * cache/status) but every read/write goes through the async D1 store.
 */
import {
  aiMaxPerCycle,
  aiMaxPerMarketHours,
  aiReestimateMovePoints,
  aiRefreshMinutes,
  alertCooldownHours,
  alertEdgePoints,
  alertMinConfidence,
  alertMovePoints,
  publicSettings,
  refreshMinutes,
} from '../config.js';
import { fetchTrackedMarkets } from '../markets.js';
import { fetchMarketResolution } from '../polymarket.js';
import { forecastMarket, isAiConfigured, llmPublicInfo } from '../forecast.js';
import { researchMarket } from '../research.js';
import { chat } from '../llm.js';
import { buildPredictionEntry, buildResolutionEntry } from '../ledger.js';
import { buildAlerts } from '../alerts.js';
import { isAiDue, selectAiCandidates } from '../selection.js';

const KEYS = {
  markets: 'cache/markets',
  status: 'cache/status',
  alerts: 'cache/alerts',
};

async function resolvePending({ store, ledger, markets, now, deps, log }) {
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
        const entry = buildResolutionEntry(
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
          now,
        );
        done.push(await store.appendEntry(entry, { now: new Date(now) }));
      }
    } catch (err) {
      errors.push({ scope: 'resolution', marketId: prediction.marketId, message: err.message });
      log(`resolution ${prediction.marketId} unavailable: ${err.message}`);
    }
  }
  return { done, errors };
}

export async function runWorkerRefresh({
  store,
  mode = 'auto',
  forceAi = false,
  only = null,
  now = Date.now(),
  log = () => {},
  deps = {},
} = {}) {
  const started = Date.now();
  const atIso = new Date(now).toISOString();
  const prevCache = await store.get(KEYS.markets);
  const prevStatus = (await store.get(KEYS.status)) || {};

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
    await store.put(KEYS.status, status);
    throw err;
  }

  const errors = [...(fetched.errors || [])];

  let ledger = await store.readLedger();
  const resolution = await resolvePending({
    store,
    ledger,
    markets: fetched.markets,
    now,
    deps,
    log,
  });
  errors.push(...resolution.errors);
  if (resolution.done.length) ledger = await store.readLedger();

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
          const entry = buildPredictionEntry(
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
            now,
          );
          newPredictions.push(await store.appendEntry(entry, { now: new Date(now) }));
          estimated += 1;
          log(`AI: ${market.slug} → ${Math.round(forecast.aiProbability * 100)}%`);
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

  ledger = await store.readLedger();
  const existingAlerts = (await store.get(KEYS.alerts)) || [];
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
  await store.put(KEYS.alerts, alerts);

  const updatedAt = new Date(now).toISOString();
  const cache = {
    updatedAt,
    fetchedAt: fetched.fetchedAt,
    markets: fetched.markets,
    categories: fetched.categories,
    errors,
  };
  await store.put(KEYS.markets, cache);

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
  await store.put(KEYS.status, status);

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
