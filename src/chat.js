/**
 * AI chat: answers user questions from available Polymarket data — tracked
 * markets (cache + order book/history), their recorded AI estimates, alerts —
 * and, for a topic outside the tracked list, public markets found live via
 * Gamma/CLOB.
 *
 * The model only answers from the provided context; cited markets with their
 * [M#] reference are returned to the client to be displayed as cards.
 */
import { chat as defaultChat } from './llm.js';
import { LlmNotConfiguredError, llmPublicInfo } from './forecast.js';
import { retrieve as defaultRetrieve, scoreCandidates, selectFromRanked } from './retrieve.js';
import { readMarketsCache } from './refresh.js';
import { ledgerFile, readLedger } from './ledger.js';
import { alertsFile, readAlerts } from './alerts.js';

export const MAX_CHAT_QUESTION = 500;
export const MAX_CHAT_MESSAGES = 12;

const MAX_HISTORY_CHARS = 1800;
const LIVE_LOOKUP_TIMEOUT_MS = 12_000;
const MAX_CONTEXT_MARKETS = 28;
const OVERVIEW_PATTERN =
  /(disagreements?|[a-z]*gaps?|ranking|alerts?|summary|overview|tracked markets?|\btop\b|(?:biggest|largest|highest) (?:[a-z]+ )?(?:[a-z]*gaps?|disagreements?|moves?|edges?))/i;

export class ChatInputError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ChatInputError';
    this.code = 'CHAT_INPUT';
  }
}

const SYSTEM_PROMPT = [
  'You are the AI assistant of "Polymarket Predict". You answer in English, clearly, usefully and concisely, using the Polymarket data below and the conversation history.',
  'Absolute rules:',
  '- Do not invent any figure, price, market, or news item. Use only the provided data (implied prices, AI estimates, alerts, rules) and the history.',
  '- A Polymarket price is the market\'s implied probability, not a certain prediction or a truth.',
  '- Cite the markets you use with their exact reference in brackets, for example [M1] or [M2]. Whenever you mention a market, add its reference.',
  '- When an AI estimate exists, compare it with the market price (gap in points and confidence) without presenting it as a certainty.',
  '- If the provided data does not allow an answer, say so clearly, without extrapolating.',
  '- Do not give financial advice, never recommend betting, and never mention any buy or sell order.',
  '- Present the price as "market price" (or "implied probability") and the estimate as "AI estimate".',
  '- Answer in plain text: short paragraphs or lists with "-", no tables and no Markdown headings (#).',
].join('\n');

export function isOverviewQuestion(question) {
  return OVERVIEW_PATTERN.test(String(question || ''));
}

/**
 * Validate and bound the history sent by the client. The last message must be
 * a user question (500 characters maximum).
 */
export function normalizeChatMessages(input) {
  if (!Array.isArray(input) || input.length === 0) {
    throw new ChatInputError('The "messages" array is required.');
  }
  const cleaned = [];
  for (const raw of input) {
    if (!raw || typeof raw !== 'object') throw new ChatInputError('Invalid message.');
    if (raw.role !== 'user' && raw.role !== 'assistant') {
      throw new ChatInputError('Each message must have role "user" or "assistant".');
    }
    const content = String(raw.content ?? '').replace(/\r\n/g, '\n').trim();
    if (!content) throw new ChatInputError('A message is empty.');
    cleaned.push({ role: raw.role, content });
  }
  const last = cleaned[cleaned.length - 1];
  if (last.role !== 'user') throw new ChatInputError('The last message must come from you.');
  if (last.content.length > MAX_CHAT_QUESTION) {
    throw new ChatInputError(`Question too long (${MAX_CHAT_QUESTION} characters maximum).`);
  }
  const window = cleaned.slice(-MAX_CHAT_MESSAGES);
  return window.map((message, index) => {
    if (index === window.length - 1) return message;
    const max = message.role === 'user' ? MAX_CHAT_QUESTION : MAX_HISTORY_CHARS;
    return message.content.length > max
      ? { ...message, content: `${message.content.slice(0, max)}…` }
      : message;
  });
}

/* ------------------------------------------------------------------ */
/* Formatting data for the prompt                                      */
/* ------------------------------------------------------------------ */

function round4(value) {
  return Number.isFinite(value) ? Math.round(value * 10_000) / 10_000 : null;
}

function pctText(value, digits = 0) {
  if (!Number.isFinite(value)) return '—';
  const n = new Intl.NumberFormat('en-US', { maximumFractionDigits: digits }).format(value * 100);
  return `${n}%`;
}

function ptsText(value) {
  if (!Number.isFinite(value)) return '—';
  const rounded = Math.round(value * 1000) / 10;
  const sign = rounded > 0 ? '+' : '';
  return `${sign}${rounded.toLocaleString('en-US', { maximumFractionDigits: 1 })} pts`;
}

function dateText(iso) {
  const ms = Date.parse(iso || '');
  return Number.isFinite(ms) ? new Date(ms).toISOString().slice(0, 10) : null;
}

function moneyText(value) {
  if (!Number.isFinite(value)) return null;
  if (value >= 1e6) return `$${(value / 1e6).toLocaleString('en-US', { maximumFractionDigits: 1 })}M`;
  if (value >= 1e3) return `$${Math.round(value / 1e3).toLocaleString('en-US')}k`;
  return `$${Math.round(value).toLocaleString('en-US')}`;
}

function oneLine(text, max = 240) {
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  return clean.length > max ? `${clean.slice(0, max).trim()}…` : clean;
}

function indexPredictions(predictions) {
  const byId = new Map();
  const bySlug = new Map();
  const put = (map, key, prediction) => {
    if (!key) return;
    const prev = map.get(key);
    if (!prev || Date.parse(prediction.createdAt || 0) > Date.parse(prev.createdAt || 0)) {
      map.set(key, prediction);
    }
  };
  for (const prediction of predictions) {
    put(byId, String(prediction.marketId), prediction);
    put(bySlug, String(prediction.marketSlug || '').toLowerCase(), prediction);
  }
  return {
    lookup(market) {
      if (!market) return null;
      return (
        byId.get(String(market.id)) ||
        bySlug.get(String(market.slug || '').toLowerCase()) ||
        null
      );
    },
  };
}

function withPredictionFields(base, pred, fallbackUpdatedAt) {
  return {
    ...base,
    aiProbability: pred && Number.isFinite(pred.aiProbability) ? pred.aiProbability : null,
    edge: pred && Number.isFinite(pred.edge) ? pred.edge : null,
    confidence: pred && Number.isFinite(pred.confidence) ? pred.confidence : null,
    confidenceReported: pred ? pred.confidenceReported !== false : false,
    rationale: pred ? oneLine(pred.rationale, 280) : null,
    aiCreatedAt: pred?.createdAt || null,
    updatedAt: pred?.createdAt || fallbackUpdatedAt || null,
  };
}

function fromTrackedMarket(market, pred, cacheUpdatedAt) {
  const price = Number.isFinite(market.price)
    ? market.price
    : Number.isFinite(market.gammaPrice)
      ? market.gammaPrice
      : null;
  return withPredictionFields(
    {
      id: String(market.id),
      slug: market.slug || null,
      question: market.question,
      url: market.url || (market.slug ? `https://polymarket.com/market/${market.slug}` : null),
      categoryLabel: market.category?.label || null,
      outcomeLabel: market.isYesNo ? 'YES' : market.outcomeLabel || 'YES',
      isYesNo: Boolean(market.isYesNo),
      price,
      change24h: Number.isFinite(market.change24h) ? market.change24h : null,
      change24hBasis: market.change24hBasis || null,
      endDate: market.endDate || null,
      volume24h: Number.isFinite(market.volume24h) ? market.volume24h : null,
      liquidity: Number.isFinite(market.liquidity) ? market.liquidity : null,
      rulesSnippet: oneLine(market.rulesSnippet || market.description || '', 220),
      tracked: true,
      live: false,
    },
    pred,
    cacheUpdatedAt,
  );
}

function livePrice(market) {
  for (const value of [market.quote?.mid, market.yesPrice, market.price]) {
    if (Number.isFinite(value)) return value;
  }
  return null;
}

function fromLiveMarket(market, trackedMatch, pred) {
  const yesOutcome = String(market.yesOutcome || 'Yes');
  const label = /^yes$/i.test(yesOutcome) ? 'YES' : yesOutcome;
  return withPredictionFields(
    {
      id: String(market.id),
      slug: market.slug || null,
      question: market.question,
      url: market.url || (market.slug ? `https://polymarket.com/market/${market.slug}` : null),
      categoryLabel: trackedMatch?.category?.label || null,
      outcomeLabel: label,
      isYesNo: /^yes$/i.test(yesOutcome),
      price: livePrice(market),
      change24h: Number.isFinite(market.change24h) ? market.change24h : null,
      change24hBasis: market.change24h ? '24h' : null,
      endDate: market.endDate || null,
      volume24h: Number.isFinite(market.volume24h) ? market.volume24h : null,
      liquidity: Number.isFinite(market.liquidity) ? market.liquidity : null,
      rulesSnippet: oneLine(market.rulesSnippet || market.rules || '', 220),
      tracked: Boolean(trackedMatch),
      live: true,
    },
    pred,
    null,
  );
}

function contextKeys(market) {
  const keys = [`id:${market.id}`];
  if (market.slug) keys.push(`slug:${String(market.slug).toLowerCase()}`);
  return keys;
}

function upsertMarket(state, incoming) {
  let existing = null;
  for (const key of contextKeys(incoming)) {
    if (state.index.has(key)) {
      existing = state.index.get(key);
      break;
    }
  }
  if (existing) {
    // Merge: live data updates the price; the recorded prediction and tracked
    // metadata are preserved when missing.
    if (incoming.live) {
      if (Number.isFinite(incoming.price)) existing.price = incoming.price;
      if (Number.isFinite(incoming.change24h)) existing.change24h = incoming.change24h;
      if (Number.isFinite(incoming.volume24h)) existing.volume24h = incoming.volume24h;
      if (Number.isFinite(incoming.liquidity)) existing.liquidity = incoming.liquidity;
      if (incoming.rulesSnippet) existing.rulesSnippet = incoming.rulesSnippet;
    }
    if (existing.aiProbability === null && incoming.aiProbability !== null) {
      Object.assign(existing, {
        aiProbability: incoming.aiProbability,
        edge: incoming.edge,
        confidence: incoming.confidence,
        confidenceReported: incoming.confidenceReported,
        rationale: incoming.rationale,
        aiCreatedAt: incoming.aiCreatedAt,
      });
    }
    if (!existing.categoryLabel && incoming.categoryLabel) existing.categoryLabel = incoming.categoryLabel;
    if (!existing.endDate && incoming.endDate) existing.endDate = incoming.endDate;
    existing.tracked = existing.tracked || incoming.tracked;
    existing.live = existing.live || incoming.live;
    for (const key of contextKeys(existing).concat(contextKeys(incoming))) state.index.set(key, existing);
    return existing;
  }
  const entry = { ...incoming };
  state.order.push(entry);
  for (const key of contextKeys(entry)) state.index.set(key, entry);
  return entry;
}

function withTimeout(promise, ms) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      const err = new Error('Timed out');
      err.code = 'TIMEOUT';
      reject(err);
    }, ms);
    Promise.resolve(promise).then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

function formatMarketLine(market) {
  const parts = [
    `[${market.ref}] ${market.tracked ? 'tracked market' : 'Polymarket market'}${market.categoryLabel ? ` · ${market.categoryLabel}` : ''}${market.live ? ' · live price' : ''}`,
    `"${market.question}"`,
    `outcome "${market.outcomeLabel}": market price ${pctText(market.price)}`,
  ];
  if (market.aiProbability !== null) {
    const conf =
      market.confidenceReported && Number.isFinite(market.confidence)
        ? Math.round(market.confidence * 100)
        : null;
    parts.push(
      `AI estimate ${pctText(market.aiProbability)} (gap ${ptsText(market.edge)}${conf !== null ? `, confidence ${conf}/100` : ''}${dateText(market.aiCreatedAt) ? `, ${dateText(market.aiCreatedAt)}` : ''})`,
    );
  } else {
    parts.push('no recorded AI estimate');
  }
  if (Number.isFinite(market.change24h)) {
    parts.push(`${market.change24hBasis === '24h' ? '24h change' : 'change'} ${ptsText(market.change24h)}`);
  }
  if (market.endDate) parts.push(`end date ${dateText(market.endDate) || market.endDate}`);
  const volume = moneyText(market.volume24h);
  if (volume) parts.push(`24h volume ${volume}`);
  const liquidity = moneyText(market.liquidity);
  if (liquidity) parts.push(`liquidity ${liquidity}`);
  if (market.rulesSnippet) parts.push(`rules: ${market.rulesSnippet}`);
  if (market.rationale) parts.push(`AI rationale: ${market.rationale}`);
  return parts.join(' · ');
}

function buildContextText({ cache, trackedCount, aiCount, alerts, contextMarkets, recentAlerts, topEdges, now, liveLookup, question }) {
  const lines = [];
  const updated = cache?.updatedAt ? `${dateText(cache.updatedAt) || cache.updatedAt}` : 'unknown';
  lines.push(`DATE: ${now.toISOString().slice(0, 10)} · latest tracked data: ${updated}`);
  lines.push(
    `SUMMARY: ${trackedCount} tracked market(s) · ${aiCount} market(s) with AI estimates · ${alerts.length} recorded alert(s).`,
  );
  if (topEdges.length) {
    lines.push(
      `LARGEST AI/MARKET GAPS: ${topEdges
        .map(({ market, pred }) => `"${market.question}" (${ptsText(pred.edge)})`)
        .join('; ')}`,
    );
  }
  if (recentAlerts.length) {
    lines.push('RECENT ALERTS:');
    for (const alert of recentAlerts) {
      const kind = alert.type === 'move' ? 'Large move' : 'AI/market disagreement';
      lines.push(
        `- ${kind} · "${alert.question || 'unknown market'}": ${oneLine(alert.text, 200)}${dateText(alert.createdAt) ? ` (${dateText(alert.createdAt)})` : ''}`,
      );
    }
  }
  lines.push('', 'POLYMARKET MARKETS (each market carries a reference [M#]):');
  if (contextMarkets.length) {
    for (const market of contextMarkets) lines.push(formatMarketLine(market));
  } else {
    lines.push('No Polymarket market available right now.');
  }
  if (liveLookup === 'error') {
    lines.push(
      'Note: live Polymarket market search failed; only the tracked markets above are available.',
    );
  }
  lines.push('', `USER QUESTION: ${question}`);
  return lines.join('\n');
}

/* ------------------------------------------------------------------ */
/* Entry point                                                         */
/* ------------------------------------------------------------------ */

/**
 * Answer a question from Polymarket data.
 * @param {{messages: {role: 'user'|'assistant', content: string}[], dir?: string,
 *          deps?: {chat?: Function, retrieve?: Function, now?: number|string}}} options
 * @returns {Promise<{answer: string, markets: object[], model: string, generatedAt: string}>}
 */
export async function answerChat({ messages, dir, snapshot = null, deps = {} }) {
  const normalized = normalizeChatMessages(messages);
  const info = llmPublicInfo();
  if (!info.configured) throw new LlmNotConfiguredError();

  const question = normalized[normalized.length - 1].content;
  const history = normalized.slice(0, -1).map((m) => ({ role: m.role, content: m.content }));
  const now = deps.now ? new Date(deps.now) : new Date();
  const chatFn = deps.chat || defaultChat;
  const retrieveFn = deps.retrieve || defaultRetrieve;

  const cache = snapshot ? snapshot.cache : readMarketsCache(dir);
  const tracked = Array.isArray(cache?.markets) ? cache.markets : [];
  const ledger = snapshot ? snapshot.ledger : readLedger(ledgerFile(dir));
  const predictions = Array.isArray(ledger?.predictions) ? ledger.predictions : [];
  const predIndex = indexPredictions(predictions);
  const alerts = snapshot ? snapshot.alerts : readAlerts(alertsFile(dir));

  // Tracked markets adapted to the existing relevance engine.
  const trackedScoring = tracked.map((market) => ({
    ...market,
    yesPrice: Number.isFinite(market.price) ? market.price : market.gammaPrice,
    tags: [
      ...new Set(
        [...(Array.isArray(market.tags) ? market.tags : []), market.category?.tag, market.category?.label].filter(Boolean),
      ),
    ],
  }));
  let rankedLocal = trackedScoring.length ? scoreCandidates(question, trackedScoring) : [];
  rankedLocal = [...rankedLocal].sort((a, b) => (b.match?.score ?? 0) - (a.match?.score ?? 0));
  const localSelection = rankedLocal.length ? selectFromRanked(rankedLocal) : null;
  const localRelevant = Boolean(localSelection?.decision?.relevant);
  const overview = isOverviewQuestion(question);

  // Topic outside the tracked list: query Polymarket live (Gamma/CLOB).
  let liveMarkets = [];
  let liveLookup = 'skipped';
  if (!overview && !localRelevant) {
    liveLookup = 'empty';
    try {
      const live = await withTimeout(
        Promise.resolve().then(() => retrieveFn(question, { top: 5, poolPages: 1, rerank: false })),
        LIVE_LOOKUP_TIMEOUT_MS,
      );
      if (live?.relevance?.relevant && Array.isArray(live.markets) && live.markets.length) {
        liveMarkets = live.markets;
        liveLookup = 'ok';
      }
    } catch {
      liveLookup = 'error';
    }
  }

  const trackedByKey = new Map();
  for (const market of tracked) {
    trackedByKey.set(`id:${market.id}`, market);
    if (market.slug) trackedByKey.set(`slug:${String(market.slug).toLowerCase()}`, market);
  }

  const withEdge = tracked
    .map((market) => ({ market, pred: predIndex.lookup(market) }))
    .filter((item) => item.pred && Number.isFinite(item.pred.edge));
  withEdge.sort((a, b) => Math.abs(b.pred.edge) - Math.abs(a.pred.edge));
  const topEdges = withEdge.slice(0, 5);

  const recentAlerts = [...alerts]
    .sort((a, b) => Date.parse(b.createdAt || 0) - Date.parse(a.createdAt || 0))
    .slice(0, 5);

  const state = { order: [], index: new Map() };
  const addTracked = (market) => {
    const pred = predIndex.lookup(market);
    upsertMarket(state, fromTrackedMarket(market, pred, cache?.updatedAt));
  };
  const addLive = (market) => {
    const trackedMatch =
      trackedByKey.get(`id:${market.id}`) ||
      trackedByKey.get(`slug:${String(market.slug || '').toLowerCase()}`) ||
      null;
    const pred = predIndex.lookup(market) || (trackedMatch ? predIndex.lookup(trackedMatch) : null);
    upsertMarket(state, fromLiveMarket(market, trackedMatch, pred));
  };

  const localMatches = rankedLocal.filter((m) => (m.match?.score ?? 0) >= 10).slice(0, overview ? 3 : 5);

  if (overview) {
    for (const { market } of topEdges) addTracked(market);
    for (const match of localMatches) addTracked(tracked.find((m) => String(m.id) === String(match.id)) || match);
  } else {
    for (const match of localMatches) addTracked(tracked.find((m) => String(m.id) === String(match.id)) || match);
    for (const market of liveMarkets) addLive(market);
    for (const { market } of topEdges) addTracked(market);
  }
  // The rest of the tracked list completes the context for general questions.
  const remaining = [...tracked].sort((a, b) => (b.volume24h ?? 0) - (a.volume24h ?? 0));
  for (const market of remaining) {
    if (state.order.length >= MAX_CONTEXT_MARKETS) break;
    addTracked(market);
  }

  const contextMarkets = state.order.slice(0, MAX_CONTEXT_MARKETS);
  contextMarkets.forEach((market, index) => {
    market.ref = `M${index + 1}`;
  });
  const byRef = new Map(contextMarkets.map((market) => [market.ref, market]));

  const aiCount = tracked.filter((market) => predIndex.lookup(market)).length;
  const contextText = buildContextText({
    cache,
    trackedCount: tracked.length,
    aiCount,
    alerts,
    contextMarkets,
    recentAlerts,
    topEdges,
    now,
    liveLookup,
    question,
  });

  let answer;
  try {
    answer = await chatFn({
      system: SYSTEM_PROMPT,
      history,
      user: contextText,
      temperature: 0.25,
      maxTokens: 1000,
      timeoutMs: 75_000,
    });
  } catch (err) {
    if (
      err?.code === 'LLM_NOT_CONFIGURED' ||
      err instanceof LlmNotConfiguredError ||
      /LLM not configured/i.test(String(err?.message || ''))
    ) {
      throw new LlmNotConfiguredError();
    }
    throw err;
  }
  if (typeof answer !== 'string' || !answer.trim()) throw new Error('Empty AI response');
  answer = answer.trim();

  const citedRefs = [];
  for (const match of answer.matchAll(/\[(M\d+)\]/g)) {
    if (!citedRefs.includes(match[1])) citedRefs.push(match[1]);
  }
  const citedMarkets = citedRefs
    .map((ref) => byRef.get(ref))
    .filter(Boolean)
    .slice(0, 8)
    .map((market) => ({
      ref: market.ref,
      id: market.id,
      slug: market.slug,
      question: market.question,
      url: market.url,
      category: market.categoryLabel,
      outcomeLabel: market.outcomeLabel,
      marketProbability: round4(market.price),
      aiProbability: round4(market.aiProbability),
      edge: round4(market.edge),
      confidence: round4(market.confidence),
      confidenceReported: Boolean(market.confidenceReported),
      endDate: market.endDate || null,
      source: market.live ? (market.tracked ? 'both' : 'live') : 'tracked',
      updatedAt: market.aiCreatedAt || market.updatedAt || cache?.updatedAt || null,
    }));

  return {
    answer,
    markets: citedMarkets,
    model: info.label,
    generatedAt: now.toISOString(),
  };
}
