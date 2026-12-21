/**
 * STEP 2/3 — Find relevant markets.
 *
 * The problem: a natural-language question ("Will the Fed cut rates in
 * January?") shares almost no words with an English market title ("Fed
 * Decision in January?"). Exact keyword search fails. We therefore combine
 * four signals:
 *
 *   1. concept dictionary   → "lower rates" becomes the rate_cut concept
 *   2. BM25 + IDF           → weights rare, discriminative terms
 *   3. trigrams             → tolerates morphological variants/typos
 *   4. entity constraints (numbers, years) → avoids false positives
 *
 * And, when an LLM is configured, a final semantic reranking that picks the
 * markets that REALLY answer the question.
 */
import {
  enrichWithLiveData,
  fetchEventBySlug,
  fetchMarketPool,
  fetchTagPool,
  isUsableMarket,
  searchEvents,
} from './polymarket.js';
import {
  analyzeQuery,
  conceptToken,
  canonicalTerm,
  matchConcepts,
  CONCEPTS,
} from './concepts.js';
import { dice, extractNumbers, fold, numberAgreement, tokenize, trigrams } from './text.js';
import { chat, extractJson, isLlmEnabled } from './llm.js';
import { POLICY, decideRelevance } from './relevance.js';

/** Build 1 to 3 search queries from the question. */
export function buildSearchQueries(question) {
  const queries = [question.trim()];
  const concepts = [...matchConcepts(question)];

  // Canonical English reformulation: concepts + numbers/years from the question.
  const numbers = [...extractNumbers(question)].filter((n) => n.length >= 4);
  const english = concepts.map(canonicalTerm);
  if (english.length) {
    const reformulated = [...english, ...numbers].join(' ').trim();
    if (!queries.some((q) => fold(q) === fold(reformulated))) queries.push(reformulated);
  }

  // Compact query: the most meaningful terms (concepts + entities).
  const compact = [...new Set([...tokenize(question).filter((t) => t.length > 3), ...numbers])]
    .slice(0, 8)
    .join(' ');
  if (compact && !queries.some((q) => fold(q) === fold(compact))) queries.push(compact);

  return queries.slice(0, 3);
}

function tagsForQuestion(question) {
  const tags = new Set();
  for (const id of matchConcepts(question)) {
    const concept = CONCEPTS.find((c) => c.id === id);
    if (concept?.tag) tags.add(concept.tag);
  }
  return [...tags].slice(0, 2);
}

/**
 * Hybrid score for each market against the question.
 * Exported so it can be tested without network.
 *
 * @param {string} question
 * @param {object[]} markets normalized markets
 * @returns {object[]} the same markets, sorted, enriched with `match`
 */
export function scoreCandidates(question, markets) {
  // Semantic query: recognized concepts replace their phrasings, and only
  // tokens NOT covered by a concept are compared literally. This avoids
  // penalizing "lower rates" (covered by rate_cut) while penalizing
  // "capital" or "bread" (no concept, no market).
  const intent = analyzeQuery(question);
  const qTerms = [
    ...new Set([...[...intent.concepts].map(conceptToken), ...intent.residualTokens]),
  ];
  const qNumbers = intent.numbers;
  const qTrigrams = trigrams(question);

  if (!qTerms.length && !qNumbers.size) {
    return markets.map((market) => ({
      ...market,
      match: { score: 0, coverage: 0, trigram: 0, numbers: 0, reasons: ['question has no usable term'] },
    }));
  }

  const docs = markets.map((market) => {
    const titleText = `${market.question} ${market.eventTitle || ''}`;
    const tagText = (market.tags || []).join(' ');
    // The title counts twice: it is the most reliable signal.
    const tokens = [
      ...tokenize(market.question),
      ...tokenize(market.question),
      ...tokenize(market.eventTitle || ''),
      ...tokenize(tagText),
      ...tokenize(market.rulesSnippet || ''),
    ];
    const concepts = matchConcepts(`${titleText} ${tagText}`);
    const terms = [...tokens, ...[...concepts].map(conceptToken)];
    return {
      market,
      terms,
      termSet: new Set(terms),
      numberSet: new Set([...extractNumbers(titleText), ...extractNumbers(market.question)]),
      trigrams: trigrams(titleText),
    };
  });

  // --- IDF over the candidate corpus ---
  const df = new Map();
  for (const doc of docs) {
    for (const term of new Set(doc.terms)) df.set(term, (df.get(term) || 0) + 1);
  }
  const N = docs.length || 1;
  const idf = (term) => {
    const d = df.get(term) || 0;
    return Math.log(1 + (N - d + 0.5) / (d + 0.5));
  };

  const idfOfQuery = new Map(qTerms.map((t) => [t, idf(t)]));
  const idfTotal = [...idfOfQuery.values()].reduce((a, b) => a + b, 0) || 1;

  // --- BM25 ---
  const avgdl = docs.reduce((sum, d) => sum + d.terms.length, 0) / N || 1;
  const k1 = 1.2;
  const b = 0.75;
  const bm25 = docs.map((doc) => {
    const tf = new Map();
    for (const term of doc.terms) tf.set(term, (tf.get(term) || 0) + 1);
    let score = 0;
    for (const [term, weight] of idfOfQuery) {
      const freq = tf.get(term) || 0;
      if (!freq) continue;
      score += (weight * (freq * (k1 + 1))) / (freq + k1 * (1 - b + (b * doc.terms.length) / avgdl));
    }
    return score;
  });
  const bm25Max = Math.max(...bm25, 1e-9);

  const scored = docs.map((doc, i) => {
    // TOPIC coverage (concepts + non-concept tokens), IDF-weighted.
    let covered = 0;
    const matched = [];
    for (const [term, weight] of idfOfQuery) {
      if (doc.termSet.has(term)) {
        covered += weight;
        matched.push(term.startsWith('@') ? term.slice(1) : term);
      }
    }
    const coverage = covered / idfTotal;

    // Surface similarity (variants, typos).
    const trigramScore = dice(qTrigrams, doc.trigrams);

    // Numeric entity agreement (year, price threshold…).
    const numbers = numberAgreement(qNumbers, doc.numberSet);
    const hasNumbers = qNumbers.size > 0;
    const distinctiveNumberMissing = hasNumbers && numbers.ratio === 0;
    const bm25Rel = bm25[i] / bm25Max;

    let score = hasNumbers
      ? 0.45 * coverage + 0.22 * trigramScore + 0.15 * bm25Rel + 0.18 * numbers.ratio
      : 0.55 * coverage + 0.3 * trigramScore + 0.15 * bm25Rel;

    if (distinctiveNumberMissing) score *= 0.35;
    if (coverage < 0.15) score *= 0.5;

    const reasons = [];
    if (matched.length) reasons.push(`terms: ${matched.slice(0, 6).join(', ')}`);
    if (trigramScore > 0.25) reasons.push(`surface ${(trigramScore * 100).toFixed(0)}%`);
    if (hasNumbers && numbers.ratio === 1) reasons.push('numbers match');
    if (distinctiveNumberMissing) reasons.push('key number missing');

    return {
      ...doc.market,
      match: {
        score: Math.round(Math.max(0, Math.min(1, score)) * 100),
        coverage: Number(coverage.toFixed(3)),
        trigram: Number(trigramScore.toFixed(3)),
        numbers: Number(numbers.ratio.toFixed(2)),
        matched,
        reasons,
      },
    };
  });

  return scored.sort(
    (a, b2) => b2.match.score - a.match.score || (b2.liquidity || 0) - (a.liquidity || 0),
  );
}

/**
 * Detect a "candidate field" event: several markets sharing a probability sum
 * close to 100% (e.g. "who will be the next president?" with one market per
 * candidate). In that case the answer is not a binary probability but a ranking.
 */
export function detectField(primary, markets) {
  if (!primary?.eventSlug) return null;
  const group = markets.filter((m) => m.eventSlug === primary.eventSlug && m.yesPrice !== null);
  if (group.length < 3) return null;

  const sum = group.reduce((s, m) => s + m.yesPrice, 0);
  const fieldish = /who|which|winner|win the|next|nominee|nomination|champion|mvp|best\b/i.test(
    primary.eventTitle || primary.question,
  );
  if (!fieldish || sum < 0.5 || sum > 1.8) return null;

  const sorted = [...group].sort((a, b) => b.yesPrice - a.yesPrice);
  return {
    eventTitle: primary.eventTitle || primary.question,
    eventSlug: primary.eventSlug,
    eventUrl: primary.eventUrl,
    endDate: primary.endDate,
    sum,
    count: sorted.length,
    leader: sorted[0],
    runnerUp: sorted[1] || null,
    markets: sorted,
  };
}

/**
 * Pick the most relevant "field" event, not the one with the most liquid
 * market. An event is a candidate only if it is a real field (≥ 3 outcomes,
 * sum ≈ 100%, title "who/winner/next…").
 */
export function pickFieldEvent(scored) {
  const groups = new Map();
  for (const market of scored) {
    if (!market.eventSlug) continue;
    if (!groups.has(market.eventSlug)) groups.set(market.eventSlug, []);
    groups.get(market.eventSlug).push(market);
  }

  let best = null;
  for (const group of groups.values()) {
    const field = detectField(group[0], group);
    if (!field) continue;
    // The market that "anchors" the event: the most relevant to the question,
    // never the most liquid. It is this one, not the global top-1, that must
    // pass the relevance gate when this field is displayed.
    const anchor = group.reduce((a, b) =>
      (b.match?.score ?? 0) > (a.match?.score ?? 0) ? b : a,
    );
    const bestScore = anchor.match?.score ?? 0;
    if (!best || bestScore > best.bestScore) best = { ...field, bestScore, anchor };
  }
  return best;
}

/**
 * Single decision: what is the best market, which field anchors it, and
 * does Polymarket actually have a market on this topic?
 */
export function selectFromRanked(ranked) {
  const best = ranked[0] || null;
  const candidateField = pickFieldEvent(ranked);
  const competitiveField =
    candidateField && best && candidateField.bestScore >= (best.match?.score ?? 0) - POLICY.FIELD_TOLERANCE
      ? candidateField
      : null;

  // A single decision, on the market that will actually be shown. A field cannot
  // qualify on the coverage of a top-1 belonging to another event: that is
  // exactly what made "Le Pen 43%" answer a bread price question. And if it does
  // not pass the gate, it does not block the binary market that does pass it.
  const fieldDecision = competitiveField
    ? decideRelevance(competitiveField.anchor, competitiveField)
    : null;
  const field = fieldDecision?.relevant ? competitiveField : null;
  const anchor = field ? field.anchor : best;
  return { best, field, anchor, decision: field ? fieldDecision : decideRelevance(best, null) };
}

/**
 * Network-free version used by regression tests: question + market corpus →
 * selection + decision.
 */
export function evaluateMarkets(question, markets) {
  const ranked = scoreCandidates(question, markets);
  return { ranked, intent: analyzeQuery(question), ...selectFromRanked(ranked) };
}

/**
 * Semantic LLM reranking: "does this market really answer the question?"
 * Silently skipped if no LLM is configured or if the call fails.
 */
export async function llmRerank(question, candidates, { log = () => {} } = {}) {
  if (!isLlmEnabled() || candidates.length < 3) return null;

  const shortlist = candidates.slice(0, 24);
  const list = shortlist
    .map((m, i) => {
      const end = m.endDate ? m.endDate.slice(0, 10) : '?';
      const price = m.yesPrice === null ? '?' : `${Math.round(m.yesPrice * 100)}%`;
      return `${i + 1}. ${m.question} — event: ${m.eventTitle || 'n/a'} — end date ${end} — YES ${price}`;
    })
    .join('\n');

  const system =
    'You are a retrieval engine for a forecasting tool. You receive a question and a list of prediction ' +
    'markets. You identify ONLY the markets that really answer the question (same topic, same horizon, ' +
    'same entity). You ignore noise: unrelated sports matches, markets on another year, another country, ' +
    'another company. You answer in strict JSON.';

  const user =
    `QUESTION: ${question}\n\nMARKETS:\n${list}\n\n` +
    'Return {"matches":[{"n":<number>,"score":<0-100>,"why":"<8-word justification>"}]}. ' +
    'Sort from most relevant to least relevant. Maximum 8 entries. If no market matches, ' +
    'return {"matches":[]}. No text outside JSON.';

  try {
    const raw = await chat({ system, user, temperature: 0, maxTokens: 700 });
    const parsed = extractJson(raw);
    const matches = Array.isArray(parsed?.matches) ? parsed.matches : null;
    if (!matches) return null;

    const reranked = [];
    for (const match of matches) {
      const index = Number(match?.n) - 1;
      const market = shortlist[index];
      if (!market) continue;
      const semantic = Number(match.score);
      if (!Number.isFinite(semantic) || semantic < 25) continue;
      reranked.push({
        ...market,
        match: {
          ...market.match,
          lexicalScore: market.match.score,
          score: Math.round(0.7 * semantic + 0.3 * market.match.score),
          rerankWhy: typeof match.why === 'string' ? match.why : null,
        },
      });
    }
    if (!reranked.length) return [];
    // Keep candidates not cited by the LLM behind, so nothing is lost.
    const cited = new Set(reranked.map((m) => m.id));
    const rest = candidates.filter((m) => !cited.has(m.id)).map((m) => ({
      ...m,
      match: { ...m.match, score: Math.round(m.match.score * 0.5) },
    }));
    return [...reranked, ...rest];
  } catch (err) {
    log(`LLM rerank skipped: ${err.message}`);
    return null;
  }
}

function dedupeMarkets(markets) {
  const byId = new Map();
  for (const market of markets) {
    const existing = byId.get(market.id);
    if (!existing) {
      byId.set(market.id, market);
      continue;
    }
    // Merge missing metadata (the same market sometimes arrives via search and
    // via the pool, with different fields).
    byId.set(market.id, {
      ...existing,
      ...Object.fromEntries(Object.entries(market).filter(([, v]) => v !== null && v !== undefined && v !== '')),
      eventTitle: existing.eventTitle || market.eventTitle,
      eventSlug: existing.eventSlug || market.eventSlug,
      tags: (existing.tags?.length || 0) >= (market.tags?.length || 0) ? existing.tags : market.tags,
      bestBid: existing.bestBid ?? market.bestBid,
      spread: existing.spread ?? market.spread,
      change24h: existing.change24h ?? market.change24h,
    });
  }
  return [...byId.values()];
}

/**
 * Complete a candidate field with ALL markets of the event (the regular pool
 * only brings some of them) and recompute the sum.
 */
async function expandField(field, question, now, log) {
  try {
    const event = await fetchEventBySlug(field.eventSlug);
    if (!event?.markets?.length) return field;

    const known = new Set(field.markets.map((m) => m.id));
    const missing = event.markets.filter((m) => !known.has(m.id) && isUsableMarket(m, now));
    const enriched = missing.length ? scoreCandidates(question, missing) : [];

    const markets = [...field.markets, ...enriched].sort((a, b) => (b.yesPrice ?? 0) - (a.yesPrice ?? 0));
    const priced = markets.filter((m) => Number.isFinite(m.yesPrice));
    return {
      ...field,
      markets,
      count: priced.length,
      totalMarkets: event.markets.length,
      sum: priced.reduce((sum, m) => sum + m.yesPrice, 0),
      leader: priced[0] || null,
      runnerUp: priced[1] || null,
    };
  } catch (err) {
    log(`event expansion skipped: ${err.message}`);
    return field;
  }
}

/**
 * Full retrieval pipeline.
 * @returns {Promise<{markets: object[], stats: object}>}
 */
export async function retrieve(question, options = {}) {
  const {
    top = 5,
    poolPages = 2,
    withLiveData = true,
    rerank = true,
    log = () => {},
  } = options;

  const started = Date.now();
  const searchQueries = buildSearchQueries(question);
  const tagHints = tagsForQuestion(question);

  log(`search queries: ${searchQueries.map((q) => `"${q}"`).join(' | ')}`);
  if (tagHints.length) log(`likely categories: ${tagHints.join(', ')}`);

  // Keep the first network error: if everything fails, it explains why
  // (filtered DNS, certificate, outage…).
  let firstError = null;
  const capture = (err, context) => {
    firstError = firstError || err;
    log(`${context} failed: ${err.message}`);
    return [];
  };

  const [searchResults, pool, ...tagPools] = await Promise.all([
    Promise.all(
      searchQueries.map((query) =>
        searchEvents(query, { limit: 8 }).catch((err) => capture(err, `search "${query}"`)),
      ),
    ),
    fetchMarketPool({ pages: poolPages })
      .catch((err) => {
        capture(err, 'market pool');
        return { markets: [] };
      }),
    ...tagHints.map((tag) => fetchTagPool(tag).catch((err) => capture(err, `category ${tag}`))),
  ]);

  const fromSearch = searchResults.flatMap((events) => events.flatMap((e) => e.markets));
  const fromTags = tagPools.flat();
  const raw = [...fromSearch, ...pool.markets, ...fromTags];

  const now = Date.now();
  const usable = dedupeMarkets(raw).filter((m) => isUsableMarket(m, now));

  if (!usable.length) {
    const err = new Error(
      firstError
        ? `Unable to fetch Polymarket markets: ${firstError.message}`
        : 'No usable Polymarket market found for this question.',
    );
    err.code = 'NO_MARKETS';
    err.hint = firstError?.hint || null;
    throw err;
  }

  let ranked = scoreCandidates(question, usable);
  if (!ranked.length) {
    // No common term: keep the most liquid markets, scored 0, only so the
    // decision can explicitly reject them.
    ranked = [...usable]
      .sort((a, b) => (b.liquidity || 0) - (a.liquidity || 0))
      .map((market) => ({
        ...market,
        match: { score: 0, coverage: 0, trigram: 0, numbers: 0, reasons: ['no common term'] },
      }));
  }

  let selection = selectFromRanked(ranked);
  log(
    `candidates: ${raw.length} raw, ${usable.length} usable · ` +
      `best ${selection.decision.score}/100, ` +
      `topic coverage ${(selection.decision.coverage * 100).toFixed(0)}%`,
  );

  // LLM rerank is useless on an off-topic question: call it only if the lexical
  // decision is already positive.
  if (rerank && selection.decision.relevant) {
    const semantic = await llmRerank(question, ranked, { log });
    if (semantic) {
      log(`semantic rerank: ${semantic.length} markets kept by the model`);
      ranked = semantic;
      selection = selectFromRanked(ranked);
    }
  }

  const intent = analyzeQuery(question);
  const relevance = {
    ...selection.decision,
    searched: intent.searched,
    considered: usable.length,
  };
  log(`relevance decision: ${relevance.relevant ? 'answer' : 'refuse'} (${relevance.reason})`);

  const baseStats = {
    elapsedMs: Date.now() - started,
    rawCandidates: raw.length,
    usableCandidates: usable.length,
    fromSearch: fromSearch.length,
    fromPool: pool.markets.length,
    fromTags: fromTags.length,
    llmRerank: ranked.some((m) => m.match?.rerankWhy !== undefined),
  };

  // Explicit refusal: no market is presented as evidence.
  if (!relevance.relevant) {
    return {
      query: question,
      searchQueries,
      tags: tagHints,
      markets: [],
      field: null,
      nearMisses: ranked.slice(0, 3).map((m) => ({
        question: m.question,
        url: m.url,
        eventTitle: m.eventTitle,
        score: m.match?.score ?? 0,
        probability: m.yesPrice,
      })),
      relevance,
      stats: { ...baseStats, topScore: relevance.score, relevantCandidates: 0 },
    };
  }

  let field = selection.field;
  if (field) field = await expandField(field, question, now, log);
  const limit = Math.max(top, 1);

  // In "candidate field" mode, show only the event ranking: mixing in unrelated
  // markets would make the answer ambiguous.
  const selected = field ? field.markets.slice(0, limit) : ranked.slice(0, limit);

  let liveQuotes = null;
  if (withLiveData) {
    liveQuotes = await enrichWithLiveData(selected, { limit: Math.min(selected.length, 10), history: true });
    if (liveQuotes.failed) {
      log(
        `live prices unavailable for ${liveQuotes.failed}/${liveQuotes.attempted} markets — ` +
          'falling back to Gamma prices',
      );
    }
  }

  return {
    query: question,
    searchQueries,
    tags: tagHints,
    markets: selected,
    field: field
      ? {
          ...field,
          // The displayed ranking reflects prices refreshed by CLOB.
          markets: field.markets
            .filter((m) => selected.some((s) => s.id === m.id))
            .sort((a, b) => (b.yesPrice ?? 0) - (a.yesPrice ?? 0)),
        }
      : null,
    relevance,
    liveQuotes,
    nearMisses: [],
    stats: {
      ...baseStats,
      topScore: selected[0]?.match?.score ?? 0,
      relevantCandidates: ranked.filter((m) => m.match.score >= POLICY.MIN_SCORE).length,
    },
  };
}
