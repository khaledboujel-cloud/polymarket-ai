/**
 * Catalogue des marchés suivis.
 *
 * Gamma fournit le catalogue et les catégories (tags), le CLOB le carnet
 * d'ordres (donc le prix temps réel) et la Data API l'historique de prix.
 * Chaque marché suivi est un marché binaire (deux issues) ouvert, daté dans
 * le futur et suffisamment liquide pour que son prix ait un sens.
 */
import {
  CATEGORIES,
  historyRefreshMinutes,
  marketsLimit,
  marketsPerCategory,
} from './config.js';
import {
  fetchBook,
  fetchCategoryEvents,
  fetchMidpoint,
  fetchPriceHistory,
} from './polymarket.js';

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

function parseArr(value) {
  if (Array.isArray(value)) return value;
  if (typeof value !== 'string') return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function num(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = typeof value === 'number' ? value : Number(String(value).replace(/,/g, ''));
  return Number.isFinite(n) ? n : null;
}

function clamp01(value) {
  return Math.min(1, Math.max(0, value));
}

function round4(value) {
  return Math.round(value * 10_000) / 10_000;
}

function firstSentence(text, max = 340) {
  if (!text) return '';
  const clean = String(text).replace(/\s+/g, ' ').trim();
  if (clean.length <= max) return clean;
  const cut = clean.slice(0, max);
  const stop = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('; '));
  return `${(stop > 80 ? cut.slice(0, stop) : cut).trim()}…`;
}

/** Position de l'issue suivie : « Yes » si présent, sinon la première issue. */
export function pickOutcomeIndex(outcomes) {
  const idx = outcomes.findIndex((o) => String(o).trim().toLowerCase() === 'yes');
  return idx === -1 ? 0 : idx;
}

/** Un marché est éligible au suivi : binaire, ouvert, futur, prix non extrême. */
export function isTrackedCandidate(raw, now = Date.now()) {
  if (!raw || !raw.question || !raw.slug) return false;
  if (raw.closed === true || raw.active === false) return false;
  if (raw.acceptingOrders === false) return false;

  const outcomes = parseArr(raw.outcomes).map(String);
  if (outcomes.length !== 2) return false;
  const tokenIds = parseArr(raw.clobTokenIds).map(String).filter(Boolean);
  if (tokenIds.length !== 2) return false;

  const prices = parseArr(raw.outcomePrices).map(num);
  if (prices.length !== 2 || prices.some((p) => p === null)) return false;
  const idx = pickOutcomeIndex(outcomes);
  const price = prices[idx];
  if (price < 0.03 || price > 0.97) return false;

  const endMs = Date.parse(raw.endDate || raw.endDateIso || '');
  if (!Number.isFinite(endMs) || endMs <= now + 5 * 60_000) return false;

  const liquidity = num(raw.liquidityNum ?? raw.liquidity) ?? 0;
  const volume24h = num(raw.volume24hr) ?? 0;
  const volumeWeek = num(raw.volume1wk) ?? 0;
  if (liquidity < 2_000 && volume24h < 500 && volumeWeek < 2_000) return false;

  return true;
}

/* ------------------------------------------------------------------ */
/* Sélection                                                           */
/* ------------------------------------------------------------------ */

function candidateScore(raw) {
  const v24 = num(raw.volume24hr) ?? 0;
  const v7 = num(raw.volume1wk) ?? 0;
  const liq = num(raw.liquidityNum ?? raw.liquidity) ?? 0;
  // Privilégie l'activité récente, sans ignorer la profondeur du carnet.
  return v24 * 7 + v7 * 0.5 + liq * 0.05;
}

/**
 * Choisit les marchés suivis à partir des événements de chaque catégorie.
 * Au plus un marché par événement et par catégorie (le plus actif), puis
 * les meilleurs événements de la catégorie ; dédoublonnage global par id.
 *
 * @param {Array<{category: {slug: string, label: string, tag: string}, events: object[]}>} categoryEvents
 * @returns {Array<{raw: object, event: object, category: object, score: number}>}
 */
export function selectTrackedMarkets(
  categoryEvents,
  { perCategory = marketsPerCategory(), limit = marketsLimit(), now = Date.now() } = {},
) {
  const seen = new Set();
  const selected = [];

  for (const entry of categoryEvents) {
    const { category, events } = entry;
    if (!category || !Array.isArray(events)) continue;

    const bestByEvent = new Map();
    for (const event of events) {
      const eventKey = String(event?.id ?? event?.slug ?? Math.random());
      for (const raw of Array.isArray(event?.markets) ? event.markets : []) {
        if (!isTrackedCandidate(raw, now)) continue;
        const score = candidateScore(raw);
        const current = bestByEvent.get(eventKey);
        if (!current || score > current.score) {
          bestByEvent.set(eventKey, { raw, event, category, score });
        }
      }
    }

    const picks = [...bestByEvent.values()].sort((a, b) => b.score - a.score);
    let taken = 0;
    for (const pick of picks) {
      if (taken >= perCategory) break;
      const id = String(pick.raw.id);
      if (seen.has(id)) continue;
      seen.add(id);
      selected.push(pick);
      taken += 1;
      if (selected.length >= limit) return selected;
    }
  }
  return selected;
}

/* ------------------------------------------------------------------ */
/* Normalisation                                                       */
/* ------------------------------------------------------------------ */

export function normalizeTrackedMarket(raw, event, category, now = Date.now()) {
  const outcomes = parseArr(raw.outcomes).map(String);
  const prices = parseArr(raw.outcomePrices).map(num);
  const tokenIds = parseArr(raw.clobTokenIds).map(String);
  const idx = pickOutcomeIndex(outcomes);
  const otherIdx = idx === 0 ? 1 : 0;
  const gammaPrice = clamp01(prices[idx] ?? 0.5);
  const isYesNo = outcomes.some((o) => o.toLowerCase() === 'yes');
  const description = raw.description || event?.description || '';
  const url = raw.slug ? `https://polymarket.com/market/${raw.slug}` : null;
  const eventSlug = event?.slug || null;

  return {
    id: String(raw.id),
    conditionId: raw.conditionId || null,
    slug: raw.slug,
    url,
    question: String(raw.question).trim(),
    groupTitle: raw.groupItemTitle || null,
    eventTitle: event?.title || null,
    eventSlug,
    eventUrl: eventSlug ? `https://polymarket.com/event/${eventSlug}` : null,
    category: { slug: category.slug, label: category.label, tag: category.tag },
    tags: Array.isArray(event?.tags)
      ? event.tags.map((t) => t.slug || t.label).filter(Boolean).slice(0, 8)
      : [],
    outcomes,
    outcomeIndex: idx,
    outcomeLabel: outcomes[idx] ?? 'Yes',
    otherOutcomeLabel: outcomes[otherIdx] ?? 'No',
    isYesNo,
    tokenIds,
    description,
    rulesSnippet: firstSentence(description),
    resolutionSource: raw.resolutionSource || event?.resolutionSource || null,
    endDate: raw.endDate || raw.endDateIso || null,
    startDate: raw.startDate || null,
    createdAt: raw.createdAt || null,
    negRisk: Boolean(raw.negRisk),
    gammaPrice: round4(gammaPrice),
    price: round4(gammaPrice),
    priceSource: 'gamma',
    bestBid: num(raw.bestBid),
    bestAsk: num(raw.bestAsk),
    spread: num(raw.spread),
    lastTrade: num(raw.lastTradePrice),
    volume24h: num(raw.volume24hr),
    volumeWeek: num(raw.volume1wk),
    volumeTotal: num(raw.volumeNum ?? raw.volume),
    liquidity: num(raw.liquidityNum ?? raw.liquidity),
    change24h: null,
    change24hBasis: null,
    change24hSpanHours: null,
    change1w: null,
    book: null,
    history: null,
    historyUpdatedAt: null,
    enrichedAt: null,
    updatedAt: new Date(now).toISOString(),
  };
}

/**
 * Variation sur 24 h à partir de l'historique et du prix live.
 * Ne revendique « 24h » que si l'historique couvre au moins ~18 h.
 */
export function computeHistoryChange(history, currentPrice, windowSec = 86_400) {
  const points = history?.points;
  if (!Array.isArray(points) || points.length < 2) return null;
  const last = points[points.length - 1];
  const endPrice = Number.isFinite(currentPrice) ? currentPrice : last.p;
  const cutoff = last.t - windowSec;
  // Dernier point antérieur ou égal à la coupure (le plus proche de −24 h),
  // sinon le premier point disponible (historique plus court que 24 h).
  let base = null;
  for (let i = points.length - 1; i >= 0; i -= 1) {
    if (points[i].t <= cutoff) {
      base = points[i];
      break;
    }
  }
  if (!base) base = points[0];
  const span = last.t - base.t;
  return {
    change: round4(endPrice - base.p),
    basePrice: base.p,
    basis: span >= windowSec * 0.75 ? '24h' : 'historique',
    spanHours: Math.round((span / 3600) * 10) / 10,
  };
}

/** Réduit un historique dense (1 point / 5 min sur 7 j) à ~240 points lisibles. */
export function downsampleHistory(history, maxPoints = 240) {
  const points = history?.points;
  if (!Array.isArray(points) || points.length <= maxPoints) return history;
  const out = [];
  const step = (points.length - 1) / (maxPoints - 1);
  for (let i = 0; i < maxPoints; i += 1) out.push(points[Math.round(i * step)]);
  const unique = out.filter((p, i) => i === 0 || p.t !== out[i - 1].t);
  return { ...history, points: unique };
}

/** Applique carnet CLOB, midpoint et historique à un marché normalisé. */
export function applyLiveData(market, { book = null, midpoint = null, history = null, historyUpdatedAt = null } = {}, now = Date.now()) {
  if (book) {
    market.book = {
      updatedAt: new Date(now).toISOString(),
      bids: book.bids.slice(0, 5).map((l) => ({ price: l.price, size: l.size })),
      asks: book.asks.slice(0, 5).map((l) => ({ price: l.price, size: l.size })),
      bestBid: book.bestBid,
      bestAsk: book.bestAsk,
      lastTrade: book.lastTrade ?? null,
    };
  }

  const liveMid = book?.mid ?? midpoint ?? null;
  if (Number.isFinite(liveMid)) {
    market.price = round4(clamp01(liveMid));
    market.priceSource = book?.mid !== null && book?.mid !== undefined ? 'clob-book' : 'clob-midpoint';
  } else {
    market.price = market.gammaPrice;
    market.priceSource = 'gamma';
  }

  const bid = book?.bestBid ?? market.bestBid;
  const ask = book?.bestAsk ?? market.bestAsk;
  market.bestBid = Number.isFinite(bid) ? bid : null;
  market.bestAsk = Number.isFinite(ask) ? ask : null;
  market.spread =
    Number.isFinite(bid) && Number.isFinite(ask) && ask >= bid
      ? round4(ask - bid)
      : market.spread;
  if (Number.isFinite(book?.lastTrade)) market.lastTrade = book.lastTrade;

  if (history && Array.isArray(history.points) && history.points.length >= 2) {
    const compact = downsampleHistory(history);
    market.history = compact;
    market.historyUpdatedAt = historyUpdatedAt || new Date(now).toISOString();
    const change = computeHistoryChange(compact, market.price);
    market.change24h = change ? change.change : null;
    market.change24hBasis = change ? change.basis : null;
    market.change24hSpanHours = change ? change.spanHours : null;
    market.change1w = round4(market.price - history.points[0].p);
  }

  market.enrichedAt = new Date(now).toISOString();
  return market;
}

/* ------------------------------------------------------------------ */
/* Récupération complète                                               */
/* ------------------------------------------------------------------ */

async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let cursor = 0;
  async function worker() {
    while (cursor < items.length) {
      const index = cursor;
      cursor += 1;
      results[index] = await fn(items[index], index);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

/**
 * Récupère et enrichit les marchés suivis.
 * Une panne du CLOB ou de l'historique pour un marché ne fait pas échouer
 * le marché : son prix Gamma reste utilisé et l'erreur est signalée.
 */
export async function fetchTrackedMarkets({
  categories = CATEGORIES,
  perCategory = marketsPerCategory(),
  limit = marketsLimit(),
  now = Date.now(),
  previous = [],
  log = () => {},
  deps = {},
} = {}) {
  const api = {
    fetchCategoryEvents,
    fetchBook,
    fetchMidpoint,
    fetchPriceHistory,
    ...deps,
  };

  const settled = await Promise.allSettled(
    categories.map(async (category) => ({
      category,
      events: await api.fetchCategoryEvents(category.tag, { limit: 12 }),
    })),
  );

  const errors = [];
  const withEvents = [];
  settled.forEach((result, i) => {
    const category = categories[i];
    if (result.status === 'fulfilled') {
      withEvents.push(result.value);
    } else {
      errors.push({
        scope: 'categories',
        category: category.slug,
        message: result.reason?.message || 'échec de récupération',
      });
    }
  });

  if (withEvents.length === 0 && errors.length > 0) {
    const err = new Error(errors[0].message);
    err.hint = settled.find((r) => r.status === 'rejected')?.reason?.hint || null;
    throw err;
  }

  const selected = selectTrackedMarkets(withEvents, { perCategory, limit, now });
  const previousById = new Map(
    (Array.isArray(previous) ? previous : []).map((m) => [String(m.id), m]),
  );
  const historyMaxAgeMs = historyRefreshMinutes() * 60_000;
  const fetchedAt = new Date(now).toISOString();

  const markets = (
    await mapLimit(selected, 4, async ({ raw, event, category }) => {
      try {
        const market = normalizeTrackedMarket(raw, event, category, now);
        const tokenId = market.tokenIds[market.outcomeIndex];
        const prev = previousById.get(market.id);

        let history = null;
        let historyUpdatedAt = null;
        if (
          prev?.history &&
          prev.historyUpdatedAt &&
          now - Date.parse(prev.historyUpdatedAt) < historyMaxAgeMs
        ) {
          history = prev.history;
          historyUpdatedAt = prev.historyUpdatedAt;
        } else {
          try {
            history = await api.fetchPriceHistory(tokenId, { interval: '1w' });
            historyUpdatedAt = history ? fetchedAt : prev?.historyUpdatedAt || null;
            if (!history && prev?.history) {
              history = prev.history;
              historyUpdatedAt = prev.historyUpdatedAt;
            }
          } catch (err) {
            errors.push({ scope: 'history', marketId: market.id, message: err.message });
            if (prev?.history) {
              history = prev.history;
              historyUpdatedAt = prev.historyUpdatedAt;
            }
          }
        }

        let book = null;
        try {
          book = await api.fetchBook(tokenId);
        } catch (err) {
          errors.push({ scope: 'book', marketId: market.id, message: err.message });
        }

        let midpoint = null;
        if (!book?.mid) {
          try {
            midpoint = await api.fetchMidpoint(tokenId);
          } catch (err) {
            errors.push({ scope: 'midpoint', marketId: market.id, message: err.message });
          }
        }

        applyLiveData(market, { book, midpoint, history, historyUpdatedAt }, now);
        return market;
      } catch (err) {
        errors.push({ scope: 'market', marketId: String(raw?.id), message: err.message });
        log(`marché ${raw?.id} ignoré : ${err.message}`);
        return null;
      }
    })
  ).filter(Boolean);

  return {
    markets,
    fetchedAt,
    categories: categories.map((c) => ({
      ...c,
      count: markets.filter((m) => m.category.slug === c.slug).length,
    })),
    errors,
  };
}
