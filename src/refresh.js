#!/usr/bin/env node
/**
 * Rafraîchissement planifié — le seul chemin qui écrit dans le cache et le
 * registre. Aucune visite de page n'appelle l'IA : les pages lisent le cache.
 *
 *   1. Marchés suivis : Gamma (catégories) + CLOB (carnet) + Data API (historique)
 *   2. Résolutions : les marchés prédits clôturés sont consignés dans le registre
 *   3. Cycle IA (si configurée et dû) : recherche web + estimation par marché
 *   4. Alertes : mouvement fort ou écart IA/marché important
 *   5. Cache + statut écrits atomiquement
 *
 * En ligne de commande (cron possible) :
 *   npm run refresh              # un cycle complet
 *   npm run refresh -- --ai      # force le cycle IA
 *   npm run refresh -- --no-ai   # données de marché seulement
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
/* Fichiers d'état                                                    */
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
/* Décisions pures (testables sans réseau)                             */
/* ------------------------------------------------------------------ */

/** Le cycle IA est-il dû ? */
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

/** Marchés à estimer lors de ce cycle (couverture d'abord, puis fraîcheur). */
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
      // Un marché ciblé explicitement (--only) est estimé sans attendre.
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
    if (a.lastMs !== b.lastMs) return a.lastMs - b.lastMs; // jamais estimés d'abord
    const va = a.market.volume24h ?? 0;
    const vb = b.market.volume24h ?? 0;
    if (vb !== va) return vb - va;
    return String(a.market.id).localeCompare(String(b.market.id));
  });

  return pool.slice(0, maxPerCycle).map((entry) => entry.market);
}

/* ------------------------------------------------------------------ */
/* Résolutions                                                         */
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
      log(`résolution ${prediction.marketId} indisponible : ${err.message}`);
    }
  }
  return { done, errors };
}

/* ------------------------------------------------------------------ */
/* Pipeline                                                            */
/* ------------------------------------------------------------------ */

let inFlight = null;

export function runRefresh(options = {}) {
  if (inFlight) return inFlight;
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

  // Résolutions des marchés déjà prédits.
  let ledger = readLedger(files.ledger);
  if (!ledger.integrity.valid) {
    log(`⚠ registre altéré (${ledger.integrity.reason}) : les entrées non vérifiées sont ignorées.`);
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

  // Cycle IA.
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
        skipped: 'IA non configurée : renseignez LLM_API_KEY (ou un endpoint local) pour activer les estimations.',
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
          log(`IA : ${market.slug} → ${Math.round(forecast.aiProbability * 100)} % (marché ${Math.round(market.price * 100)} %)`);
        } catch (err) {
          failed += 1;
          lastError = err?.message || 'échec de l’estimation';
          errors.push({ scope: 'ai', marketId: market.id, message: lastError });
          log(`IA : ${market.slug} en échec : ${lastError}`);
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
    ai = { ...ai, skipped: mode === 'data' ? 'cycle données seulement' : 'cycle IA pas encore dû' };
  }

  // Alertes.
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
Rafraîchit les marchés suivis, les résolutions, le cycle IA et les alertes.

USAGE
  npm run refresh [-- options]
  node src/refresh.js --once [--ai | --no-ai] [--only <slug>] [--json]

OPTIONS
  --once           Exécute un seul cycle puis quitte (défaut)
  --ai             Force le cycle IA même si l'intervalle n'est pas écoulé
  --no-ai          Données de marché seulement (aucun appel IA)
  --only <slug>    Limite le cycle IA à un marché (slug ou id)
  --json           Sortie JSON complète
  -h, --help       Affiche cette aide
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
        ? `IA : ${summary.predictions} nouvelle(s) estimation(s)` +
          (summary.ai.lastError ? ` · dernière erreur : ${summary.ai.lastError}` : '')
        : 'IA non configurée (aucune estimation produite)';
      process.stdout.write(
        `✔ ${summary.markets} marché(s) suivi(s) · ${summary.resolutions} résolution(s) · ` +
          `${summary.alerts} alerte(s) · ${aiNote} (${summary.durationMs} ms)\n`,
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
