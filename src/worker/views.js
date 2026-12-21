/** Public views shared by the Worker API handlers (never expose secrets). */
import { llmPublicInfo } from '../forecast.js';

export function round6(value) {
  return Number.isFinite(value) ? Math.round(value * 1e6) / 1e6 : null;
}

export function predictionView(p) {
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

export function latestPredictionsMap(predictions) {
  const map = new Map();
  for (const p of predictions) {
    const id = String(p.marketId);
    const prev = map.get(id);
    if (!prev || Date.parse(p.createdAt) > Date.parse(prev.createdAt)) map.set(id, p);
  }
  return map;
}

export function marketView(market, latest, count) {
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

export function publicLlm(status) {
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

export function publicAiJob(job) {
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
