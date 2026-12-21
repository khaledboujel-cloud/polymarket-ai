/**
 * Polymarket client: everything related to network access and normalization
 * of raw data. No API key is required.
 *
 *  - Gamma  (gamma-api.polymarket.com) : catalogue, search, resolution rules
 *  - CLOB   (clob.polymarket.com)      : real-time prices (midpoint, spread)
 *  - Data   (data-api.polymarket.com)  : price history
 */
import { getJson, tryGetJson } from './http.js';

export const GAMMA = 'https://gamma-api.polymarket.com';
export const CLOB = 'https://clob.polymarket.com';
export const DATA_API = 'https://data-api.polymarket.com';

const PAGE_SIZE = 100; // cap imposed by the Gamma API

/* ------------------------------------------------------------------ */
/* Normalization helpers                                               */
/* ------------------------------------------------------------------ */

function num(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = typeof value === 'number' ? value : Number(String(value).replace(/,/g, ''));
  return Number.isFinite(n) ? n : null;
}

/** Gamma sometimes returns arrays serialized as JSON strings. */
function arr(value) {
  if (Array.isArray(value)) return value;
  if (typeof value !== 'string') return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function firstSentence(text, max = 320) {
  if (!text) return '';
  const clean = String(text).replace(/\s+/g, ' ').trim();
  if (clean.length <= max) return clean;
  const cut = clean.slice(0, max);
  const stop = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('; '));
  return `${(stop > 80 ? cut.slice(0, stop) : cut).trim()}…`;
}

function marketUrl(slug) {
  return slug ? `https://polymarket.com/market/${slug}` : null;
}

function eventUrl(slug) {
  return slug ? `https://polymarket.com/event/${slug}` : null;
}

/**
 * Turn a raw Gamma market into the normalized object used throughout the
 * application. `parentEvent` is used when the market comes from an "event"
 * response (search) and does not embed its own context.
 */
export function normalizeMarket(raw, parentEvent = null) {
  if (!raw || !raw.question) return null;

  const event = parentEvent || (Array.isArray(raw.events) ? raw.events[0] : null) || null;
  const outcomes = arr(raw.outcomes);
  const prices = arr(raw.outcomePrices).map((p) => num(p));
  const tokenIds = arr(raw.clobTokenIds).map(String);

  // A binary market is almost always ["Yes","No"], but some multi-outcome
  // markets use ["Team A","Team B"]: we keep the index.
  const yesIndex = Math.max(0, outcomes.findIndex((o) => String(o).toLowerCase() === 'yes'));
  const yesPrice = prices[yesIndex] ?? prices[0] ?? null;
  const noPrice = prices[yesIndex === 0 ? 1 : 0] ?? (yesPrice !== null ? 1 - yesPrice : null);

  const endDate = raw.endDate || raw.endDateIso || null;

  return {
    id: String(raw.id),
    question: String(raw.question).trim(),
    slug: raw.slug || null,
    url: marketUrl(raw.slug),
    eventTitle: event?.title || null,
    eventSlug: event?.slug || null,
    eventUrl: eventUrl(event?.slug),
    tags: Array.isArray(event?.tags) ? event.tags.map((t) => t.label || t.slug).filter(Boolean) : [],
    yesOutcome: outcomes[yesIndex] ?? 'Yes',
    noOutcome: outcomes[yesIndex === 0 ? 1 : 0] ?? 'No',
    yesPrice,
    noPrice,
    bestBid: num(raw.bestBid),
    bestAsk: num(raw.bestAsk),
    spread: num(raw.spread),
    lastTrade: num(raw.lastTradePrice),
    volume24h: num(raw.volume24hr),
    volumeTotal: num(raw.volumeNum ?? raw.volume),
    liquidity: num(raw.liquidityNum ?? raw.liquidity),
    openInterest: num(raw.openInterest),
    change24h: num(raw.oneDayPriceChange),
    change1w: num(raw.oneWeekPriceChange),
    endDate,
    startDate: raw.startDate || null,
    resolutionSource: raw.resolutionSource || event?.resolutionSource || null,
    rules: raw.description || event?.description || '',
    rulesSnippet: firstSentence(raw.description || ''),
    groupTitle: raw.groupItemTitle || null,
    negRisk: Boolean(raw.negRisk),
    active: raw.active !== false,
    closed: raw.closed === true,
    acceptingOrders: raw.acceptingOrders !== false,
    tokenIds,
    quote: null,
    history: null,
    match: null,
  };
}

/** Filter a normalized market: open, dated in the future, with a price. */
export function isUsableMarket(market, now = Date.now()) {
  if (!market || market.closed || !market.active) return false;
  if (market.yesPrice === null || !Number.isFinite(market.yesPrice)) return false;
  if (market.endDate) {
    const end = Date.parse(market.endDate);
    if (Number.isFinite(end) && end < now) return false;
  }
  return true;
}

/* ------------------------------------------------------------------ */
/* Gamma: search and catalogue                                         */
/* ------------------------------------------------------------------ */

/**
 * Polymarket full-text search. Returns events with their embedded markets
 * (used as a "targeted" source).
 */
export async function searchEvents(query, { limit = 8 } = {}) {
  const url = `${GAMMA}/public-search?q=${encodeURIComponent(query)}&limit_per_type=${limit}&events_status=active`;
  const data = await getJson(url);
  const events = Array.isArray(data?.events) ? data.events : [];
  return events.map((event) => ({
    id: String(event.id),
    title: event.title,
    slug: event.slug,
    tags: Array.isArray(event.tags) ? event.tags.map((t) => t.label || t.slug).filter(Boolean) : [],
    markets: (Array.isArray(event.markets) ? event.markets : [])
      .map((m) => normalizeMarket(m, event))
      .filter(Boolean),
  }));
}

/**
 * Large pool of liquid markets, ordered by 24h volume.
 * This is what makes it possible to find a market whose title does not contain
 * the exact words of the question.
 */
export async function fetchMarketPool({ pages = 2, pageSize = PAGE_SIZE, order = 'volume24hr' } = {}) {
  const requests = [];
  for (let i = 0; i < pages; i += 1) {
    const offset = i * pageSize;
    requests.push(
      getJson(
        `${GAMMA}/markets?closed=false&active=true&limit=${pageSize}&offset=${offset}` +
          `&order=${order}&ascending=false`,
      ).catch(() => []),
    );
  }
  const results = await Promise.all(requests);
  const markets = [];
  let skipped = 0;
  for (const page of results) {
    if (!Array.isArray(page)) continue;
    for (const raw of page) {
      const market = normalizeMarket(raw);
      if (!market) continue;
      markets.push(market);
    }
  }
  skipped += results.reduce((acc, page) => acc + (Array.isArray(page) ? 0 : 1), 0);
  return { markets, skipped };
}

/**
 * Fetch a complete event (all its markets) by slug.
 * Used to complete a "candidate field": regular pools only return the most
 * liquid markets.
 */
export async function fetchEventBySlug(slug) {
  const data = await tryGetJson(`${GAMMA}/events?slug=${encodeURIComponent(slug)}`);
  const event = Array.isArray(data) ? data[0] : data;
  if (!event || !Array.isArray(event.markets)) return null;
  return {
    ...event,
    markets: event.markets.map((m) => normalizeMarket(m, event)).filter(Boolean),
  };
}

/** Category-targeted pool (Polymarket tag), e.g. "crypto", "economy". */
export async function fetchTagPool(tag, { limit = 40 } = {}) {
  const data = await tryGetJson(
    `${GAMMA}/events?closed=false&active=true&limit=${limit}&order=volume24hr&ascending=false&tag_slug=${encodeURIComponent(tag)}`,
  );
  if (!Array.isArray(data)) return [];
  const markets = [];
  for (const event of data) {
    for (const raw of Array.isArray(event.markets) ? event.markets : []) {
      const market = normalizeMarket(raw, event);
      if (market) markets.push(market);
    }
  }
  return markets;
}

/* ------------------------------------------------------------------ */
/* CLOB: real-time prices                                              */
/* ------------------------------------------------------------------ */

export async function fetchMidpoint(tokenId) {
  const data = await tryGetJson(`${CLOB}/midpoint?token_id=${encodeURIComponent(tokenId)}`);
  return num(data?.mid);
}

export async function fetchSpread(tokenId) {
  const data = await tryGetJson(`${CLOB}/spread?token_id=${encodeURIComponent(tokenId)}`);
  return num(data?.spread);
}

export async function fetchPriceHistory(tokenId, { interval = '1w' } = {}) {
  const data = await tryGetJson(
    `${DATA_API}/v2/prices-history?token_id=${encodeURIComponent(tokenId)}&interval=${interval}&fidelity=60`,
  );
  const points = Array.isArray(data?.data)
    ? data.data
        .map((p) => ({ t: num(p.timestamp), p: num(p.price) }))
        .filter((p) => p.t && p.p !== null)
    : [];
  if (points.length < 2) return null;

  const first = points[0];
  const last = points[points.length - 1];
  let min = first;
  let max = first;
  for (const p of points) {
    if (p.p < min.p) min = p;
    if (p.p > max.p) max = p;
  }
  return {
    points,
    interval,
    from: new Date(first.t * 1000).toISOString(),
    to: new Date(last.t * 1000).toISOString(),
    firstPrice: first.p,
    lastPrice: last.p,
    delta: last.p - first.p,
    min,
    max,
  };
}

/**
 * Enrich markets with the freshest CLOB data (midpoint + spread) and a short
 * history. Limited to the first markets to stay fast.
 *
 * A secondary outage (CLOB or data-api) must never cancel the answer: Gamma
 * prices already in hand remain usable. Each market is therefore isolated,
 * and the number of failures is reported so the answer can say so.
 */
export async function enrichWithLiveData(markets, { limit = 6, history = true, interval = '1w' } = {}) {
  const targets = markets.slice(0, limit);
  const settled = await Promise.allSettled(
    targets.map(async (market) => {
      const tokenId = market.tokenIds?.[0];
      if (!tokenId) return;

      const [mid, spread, hist] = await Promise.all([
        fetchMidpoint(tokenId),
        fetchSpread(tokenId),
        history ? fetchPriceHistory(tokenId, { interval }) : Promise.resolve(null),
      ]);

      if (mid !== null) {
        market.quote = {
          mid,
          spread: spread ?? market.spread ?? null,
          source: 'clob',
          fetchedAt: new Date().toISOString(),
        };
        // CLOB midpoint is the best instantaneous estimate.
        market.lastTrade = market.lastTrade ?? market.yesPrice;
        market.yesPrice = mid;
        market.noPrice = Number.isFinite(mid) ? Number((1 - mid).toFixed(4)) : market.noPrice;
      } else if (spread !== null) {
        market.quote = { mid: market.yesPrice, spread, source: 'clob-mid-missing', fetchedAt: new Date().toISOString() };
      }
      if (hist) market.history = hist;
    }),
  );
  return {
    markets,
    attempted: targets.length,
    failed: settled.filter((result) => result.status === 'rejected').length,
  };
}

/* ------------------------------------------------------------------ */
/* CLOB: order book (new interface)                                    */
/* ------------------------------------------------------------------ */

/**
 * CLOB order book for a token. Levels are sorted: bids from highest to lowest,
 * asks from lowest to highest (the API returns asks in reverse order).
 */
export async function fetchBook(tokenId) {
  if (!tokenId) return null;
  const data = await tryGetJson(`${CLOB}/book?token_id=${encodeURIComponent(tokenId)}`, {
    timeoutMs: 12_000,
  });
  if (!data || typeof data !== 'object') return null;

  const levels = (list, side) =>
    (Array.isArray(list) ? list : [])
      .map((l) => ({ price: num(l?.price), size: num(l?.size) }))
      .filter((l) => l.price !== null && l.size !== null && l.size > 0)
      .sort((a, b) => (side === 'bid' ? b.price - a.price : a.price - b.price));

  const bids = levels(data.bids, 'bid');
  const asks = levels(data.asks, 'ask');
  const bestBid = bids[0]?.price ?? null;
  const bestAsk = asks[0]?.price ?? null;
  const mid = bestBid !== null && bestAsk !== null ? (bestBid + bestAsk) / 2 : null;

  return {
    bids,
    asks,
    bestBid,
    bestAsk,
    mid,
    lastTrade: num(data.last_trade_price),
    timestamp: num(data.timestamp),
  };
}

/* ------------------------------------------------------------------ */
/* Gamma: events by category and resolution                            */
/* ------------------------------------------------------------------ */

/** Open events for a Polymarket tag, sorted by 24h volume. */
export async function fetchCategoryEvents(tag, { limit = 12 } = {}) {
  const events = await getJson(
    `${GAMMA}/events?closed=false&active=true&limit=${limit}&order=volume24hr&ascending=false&tag_slug=${encodeURIComponent(tag)}`,
    { timeoutMs: 20_000 },
  );
  return Array.isArray(events) ? events : [];
}

/**
 * Check whether a market is resolved according to Gamma.
 * @param {string} marketId Gamma identifier
 * @param {number} outcomeIndex position of the tracked outcome (YES, or first name)
 * @returns {Promise<null | {closed: boolean, resolved: boolean, outcome?: 0|1,
 *   outcomeLabel?: string, observedPrice?: number, closedTime?: string|null}>}
 */
export async function fetchMarketResolution(marketId, outcomeIndex = 0) {
  const raw = await tryGetJson(`${GAMMA}/markets/${encodeURIComponent(marketId)}`, {
    timeoutMs: 15_000,
  });
  if (!raw || typeof raw !== 'object') return null;
  if (raw.closed !== true) return { closed: false, resolved: false };

  const outcomes = arr(raw.outcomes).map(String);
  const prices = arr(raw.outcomePrices).map((p) => num(p));
  const idx =
    Number.isInteger(outcomeIndex) && outcomeIndex >= 0 && outcomeIndex < prices.length
      ? outcomeIndex
      : Math.max(0, outcomes.findIndex((o) => o.toLowerCase() === 'yes'));
  const price = prices[idx];
  if (price === null || price === undefined) return { closed: true, resolved: false };

  if (price >= 0.99) {
    return {
      closed: true,
      resolved: true,
      outcome: 1,
      outcomeLabel: outcomes[idx] ?? 'Yes',
      observedPrice: price,
      closedTime: raw.closedTime || null,
    };
  }
  if (price <= 0.01) {
    return {
      closed: true,
      resolved: true,
      outcome: 0,
      outcomeLabel: outcomes[idx] ?? 'Yes',
      observedPrice: price,
      closedTime: raw.closedTime || null,
    };
  }
  return { closed: true, resolved: false, observedPrice: price };
}
