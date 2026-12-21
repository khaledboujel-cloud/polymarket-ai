/**
 * STEP 3/3 — Compose the answer.
 *
 * Two layers, always separate:
 *   A. what the market says → probabilities, liquidity, deadline, rules (facts)
 *   B. reasoning             → optional LLM analysis, clearly labelled
 *
 * Deterministic mode (without an LLM key) already produces a complete, sourced
 * answer: it decides by following the market consensus, without inventing.
 */
import { chat, describeLlm, isLlmEnabled } from './llm.js';
import { dateLabel, daysUntil, money, pct, points } from './format.js';

const LABELS = {
  fieldLead: (leader, p, runner, p2) =>
    `The market puts ${leader} in the lead at ${p}${runner ? `, ahead of ${runner} (${p2})` : ''}.`,
  binaryLead: (p, question) =>
    `The market implies a ${p} probability that "${String(question).replace(/\s*\?$/, '')}" happens.`,
  tight: 'Tight race.',
  contested: 'Clear edge, but not decisive.',
  clear: 'Clear favorite.',
  ranked: 'Market ranking',
};

function liquidityNote(liquidity) {
  if (liquidity === null || liquidity === undefined) return 'unknown liquidity';
  if (liquidity >= 250_000) return 'deep market';
  if (liquidity >= 50_000) return 'decent liquidity';
  if (liquidity >= 5_000) return 'average liquidity';
  return 'thin market: the price can move sharply';
}

function spreadNote(spread) {
  if (spread === null || spread === undefined) return null;
  if (spread <= 0.02) return 'tight bid/ask spread';
  if (spread <= 0.05) return 'moderate bid/ask spread';
  return 'wide bid/ask spread: costly entry/exit';
}

/** Retained markets, with their citation reference [M1], [M2]… */
function withCitations(markets) {
  return markets.map((market, index) => ({
    ...market,
    citation: `M${index + 1}`,
    probability: market.quote?.mid ?? market.yesPrice,
  }));
}

function primaryOf(cited, field) {
  if (!cited.length) return null;
  if (field) {
    const inEvent = cited.filter((m) => m.eventSlug === field.eventSlug);
    if (inEvent.length) return [...inEvent].sort((a, b) => b.probability - a.probability)[0];
  }
  return cited[0];
}

function buildFieldView(cited, field) {
  if (!field) return null;
  const inEvent = cited
    .filter((m) => m.eventSlug === field.eventSlug)
    .sort((a, b) => b.probability - a.probability);
  if (!inEvent.length) return null;
  return {
    title: field.eventTitle,
    url: field.eventUrl,
    count: field.count ?? inEvent.length,
    totalMarkets: field.totalMarkets ?? null,
    summedProbability: field.sum,
    endDate: field.endDate,
    entries: inEvent,
    leader: inEvent[0],
    runnerUp: inEvent[1] || null,
  };
}

function buildFacts({ primary, fieldView, cited }) {
  const facts = [];
  // The relevance gate has already been passed: no local threshold here.
  if (!fieldView && !primary) return facts;

  if (fieldView) {
    const { leader, runnerUp, entries, count, summedProbability } = fieldView;
    if (runnerUp) {
      const gap = leader.probability - runnerUp.probability;
      facts.push(
        `${leader.groupTitle || leader.question} leads ${runnerUp.groupTitle || runnerUp.question} ` +
          `by ${points(gap)} (${pct(leader.probability)} vs ${pct(runnerUp.probability)}).`,
      );
      if (gap < 0.05) facts.push('Small gap between the top two: the market does not clearly decide.');
      else if (gap > 0.2) facts.push('Large gap: the market points to a clear favorite.');
    }
    if (entries.length >= 3) {
      const top3 = entries.slice(0, 3).reduce((sum, m) => sum + m.probability, 0);
      facts.push(
        `The top three account for ${pct(top3)} of implied chances, across ${count} priced outcomes` +
          `${fieldView.totalMarkets ? ` (${fieldView.totalMarkets} markets in the event)` : ''}.`,
      );
    }
    const deviation = Math.abs((summedProbability ?? 1) - 1);
    if (deviation > 0.04) {
      facts.push(
        `Sum of the ${count} outcomes: ${pct(summedProbability)}. A total above 100% means buying ` +
          `every outcome would cost more than $1 (market makers' margin).`,
      );
    }
  } else if (primary) {
    facts.push(`Retained market: "${primary.question}" (relevance ${primary.match?.score ?? 0}/100).`);
    const second = cited.find((m) => m.id !== primary.id);
    if (second && second.match && second.match.score >= 25) {
      facts.push(`Related market: "${second.question}" at ${pct(second.probability)}.`);
    }
  }

  const liquidities = cited.map((m) => m.liquidity).filter((v) => Number.isFinite(v) && v > 0);
  if (liquidities.length) {
    facts.push(`Combined liquidity ${money(liquidities.reduce((a, b) => a + b, 0))} across cited markets.`);
  }
  if (primary) {
    const notes = [liquidityNote(primary.liquidity), spreadNote(primary.quote?.spread ?? primary.spread)]
      .filter(Boolean)
      .join(' · ');
    if (notes) facts.push(`Price quality: ${notes}.`);
    if (Number.isFinite(primary.volume24h) && primary.volume24h > 0) {
      facts.push(`24h trading volume: ${money(primary.volume24h)}.`);
    }
    if (primary.history) {
      const { firstPrice, lastPrice, delta, interval } = primary.history;
      const window = interval === '1w' ? '7 days' : interval;
      facts.push(`Trend over ${window}: ${pct(firstPrice)} → ${pct(lastPrice)} (${points(delta)}).`);
    }
    if (primary.endDate) {
      const days = daysUntil(primary.endDate);
      facts.push(`End date: ${dateLabel(primary.endDate)}${days && days > 0 ? ` (in ${days} days)` : ''}.`);
    }
    if (primary.resolutionSource) {
      facts.push(`Declared resolution source: ${primary.resolutionSource}`);
    }
  }
  return facts;
}

function buildCaveats({ primary, fieldView, cited, llmEnabled, liveQuotes }) {
  const caveats = [];

  // Secondary source down: the answer is still valid (Gamma prices) but must
  // say so instead of pretending prices are real-time.
  if (liveQuotes?.failed > 0) {
    const partial = liveQuotes.failed < liveQuotes.attempted;
    caveats.push(
      partial
        ? `Live CLOB prices incomplete (${liveQuotes.failed}/${liveQuotes.attempted} markets): ` +
            'some prices are Gamma prices, which are less fresh.'
        : 'Live CLOB prices unavailable: the answer relies on Gamma prices, which are less fresh.',
    );
  }

  if (fieldView && Math.abs((fieldView.summedProbability ?? 1) - 1) > 0.15) {
    caveats.push(
      'The ranking probabilities do not add up to 100%: outcomes are not exclusive ' +
        'or some are missing. Compare ranks more than levels.',
    );
  }
  caveats.push(
    'A market price is an implied probability, not a forecast: it reflects money at stake, ' +
      'not a truth. A market can be wrong, thin, or poorly worded.',
  );
  caveats.push(
    'Check the resolution criteria before drawing any conclusion: that text, not the title, ' +
      'determines the outcome.',
  );
  if (!llmEnabled) {
    caveats.push(
      'No language model configured: the answer contains no additional reasoning, ' +
        'only the market reading. Add LLM_API_KEY in .env for analysis (see README).',
    );
  }
  return caveats;
}

/**
 * Deliberate refusal: no market is presented as evidence.
 * This is the only possible answer when the relevance decision is negative.
 */
function buildRefusal(result, { decision, now }) {
  const nearest = result.nearMisses?.[0] || null;
  const coverage = Math.round((decision.coverage ?? 0) * 100);
  // Only the user's words: internal concept identifiers ("@price_move") have
  // no place in a sentence meant to be read.
  const searched = (decision.searched || [])
    .filter((term) => term && !term.startsWith('@'))
    .slice(0, 6);

  let explanation =
    `I searched ${decision.considered ?? 0} open Polymarket markets — the most liquid ones ` +
    `and full-text search — without finding a market about "${result.query}".`;
  if (searched.length) explanation += ` Search terms: ${searched.join(', ')}.`;
  if (nearest) {
    explanation +=
      ` The closest market does not match your question exactly: "${nearest.question}" ` +
      `(relevance ${nearest.score}/100, topic coverage ${coverage}%).`;
  }

  return {
    question: result.query,
    generatedAt: new Date(now).toISOString(),
    mode: 'deterministic',
    llm: null,
    kind: 'none',
    headline: 'Polymarket does not list a market on this topic.',
    conclusion: 'I cannot decide: no Polymarket market covers this question.',
    explanation,
    primary: null,
    field: null,
    markets: [],
    facts: [],
    sources: [],
    nearMisses: result.nearMisses || [],
    relevance: decision,
    caveats: [
      'The tool does not make up an answer when no market matches: this is a refusal, not a prediction.',
      'Coverage is limited to open, liquid markets plus Polymarket full-text search.',
      'Rephrase with an actually listed topic (election, rates, prices, sports, crypto…) or check spelling.',
    ],
    analysis: null,
    modelEstimate: null,
    stats: result.stats,
  };
}

/**
 * Build the complete "brief" object (data + texts), with no network call.
 */
export function buildBrief(result, { llmEnabled = false, now = Date.now() } = {}) {
  const decision = result.relevance || { relevant: false, reason: 'missing', score: 0, coverage: 0 };
  if (!decision.relevant) return buildRefusal(result, { decision, now });

  const l = LABELS;
  const cited = withCitations(result.markets || []);
  const fieldView = buildFieldView(cited, result.field);
  const primary = primaryOf(cited, result.field);

  // Relevance is already decided upstream: mode only chooses how to present a
  // topic that Polymarket actually covers.
  const kind = fieldView ? 'field' : 'binary';

  let headline;
  if (kind === 'field') {
    headline = l.fieldLead(
      fieldView.leader.groupTitle || fieldView.leader.question,
      pct(fieldView.leader.probability),
      fieldView.runnerUp ? fieldView.runnerUp.groupTitle || fieldView.runnerUp.question : null,
      fieldView.runnerUp ? pct(fieldView.runnerUp.probability) : null,
    );
    // Without a second displayed outcome (--top 1), there is no lead to measure:
    // comparing to zero invented a "Clear favorite".
    if (fieldView.runnerUp) {
      const gap = fieldView.leader.probability - fieldView.runnerUp.probability;
      headline += ` ${gap < 0.03 ? l.tight : gap < 0.12 ? l.contested : l.clear}`;
    }
  } else {
    headline = l.binaryLead(pct(primary.probability), primary.question);
  }

  // The sentence that "decides": that is what the person came for.
  let conclusion;
  if (kind === 'field' && fieldView) {
    const name = fieldView.leader.groupTitle || fieldView.leader.question;
    const runnerName = fieldView.runnerUp?.groupTitle || fieldView.runnerUp?.question;
    const gap = fieldView.runnerUp ? fieldView.leader.probability - fieldView.runnerUp.probability : null;
    const margin =
      gap !== null && gap > 0
        ? `, with ${(gap * 100).toFixed(1).replace('.0', '')} points ahead of ${runnerName}`
        : '';
    conclusion = `According to the market, ${name} is the most likely: ${pct(fieldView.leader.probability)}${margin}.`;
  } else if (kind === 'binary' && primary) {
    const p = primary.probability;
    if (p >= 0.55) conclusion = `The market leans YES (${pct(p)}).`;
    else if (p <= 0.45) conclusion = `The market leans NO (YES probability: ${pct(p)}).`;
    else conclusion = `The market is undecided (YES probability: ${pct(p)}).`;
  }

  const sources = cited.map((m) => ({
    ref: m.citation,
    label: m.groupTitle || m.question,
    url: m.url,
    probability: m.probability,
  }));

  return {
    question: result.query,
    generatedAt: new Date(now).toISOString(),
    mode: llmEnabled ? 'llm' : 'deterministic',
    llm: llmEnabled ? describeLlm() : null,
    kind,
    headline,
    conclusion,
    primary,
    field: fieldView,
    markets: cited,
    facts: buildFacts({ primary, fieldView, cited }),
    caveats: buildCaveats({ primary, fieldView, cited, llmEnabled, liveQuotes: result.liveQuotes }),
    analysis: null,
    modelEstimate: null,
    sources,
    stats: result.stats,
  };
}

/** Extract "My estimate: 38%" from the model's response. */
export function parseEstimate(text) {
  if (!text) return null;
  const section = text.split(/##\s*My estimate/i)[1] || text;
  const match = section.match(/(\d{1,3}(?:[.,]\d)?)\s*%/);
  if (!match) return null;
  const value = Number(match[1].replace(',', '.')) / 100;
  if (!Number.isFinite(value) || value < 0 || value > 1) return null;
  const range = section.match(/(\d{1,3})\s*[–-]\s*(\d{1,3})\s*%/);
  return {
    probability: value,
    low: range ? Number(range[1]) / 100 : null,
    high: range ? Number(range[2]) / 100 : null,
  };
}

function serializeMarkets(cited, primary) {
  return cited
    .map((m) => {
      const bits = [
        `[${m.citation}] "${m.question}"`,
        `YES probability ${pct(m.probability)}`,
        Number.isFinite(m.liquidity) ? `liquidity ${money(m.liquidity)}` : null,
        Number.isFinite(m.quote?.spread ?? m.spread) ? `spread ${pct(m.quote?.spread ?? m.spread)}` : null,
        m.endDate ? `end date ${m.endDate.slice(0, 10)}` : null,
        `relevance ${m.match?.score ?? 0}/100`,
        m === primary ? '← primary market' : null,
      ].filter(Boolean);
      const rules = (m.rulesSnippet || '').slice(0, 260);
      return `${bits.join(' · ')}${rules ? `\n    rules: ${rules}` : ''}`;
    })
    .join('\n');
}

/**
 * Optional LLM analysis. The model only sees the brief's data: it therefore
 * cannot invent another market or a news item.
 */
export async function synthesize(brief, { log = () => {} } = {}) {
  if (!isLlmEnabled()) return null;

  const ranking = brief.field
    ? brief.field.entries
        .map((m, i) => `${i + 1}. ${m.groupTitle || m.question} — ${pct(m.probability)}`)
        .join('\n')
    : '';

  const system =
    'You are a prediction-market analyst. You reason ONLY from the provided markets. ' +
    'Absolute rules: do not invent any figure, market, or news item; every cited probability ' +
    'must carry its reference [M1], [M2]…; always distinguish what the market implies (fact) from your ' +
    'judgment (opinion); if markets are barely relevant, say so; no investment advice. ' +
    'Dense style, English, 300 words maximum. Exactly four markdown sections: ' +
    '## Reading, ## Analysis, ## My estimate, ## What to watch.';

  const user = [
    `QUESTION: ${brief.question}`,
    '',
    'POLYMARKET MARKETS (live data):',
    serializeMarkets(brief.markets, brief.primary),
    ranking ? `\nMARKET RANKING:\n${ranking}` : '',
    brief.field && brief.field.count ? `\nTotal number of priced outcomes: ${brief.field.count}` : '',
    '',
    'ALREADY COMPUTED FACTS (do not contradict):',
    ...brief.facts.map((f) => `- ${f}`),
    '',
    'Answer following the four sections. In "My estimate", give your own numeric probability ' +
      'for the main outcome (and a range), even if it is close to the market.',
  ].join('\n');

  try {
    const text = await chat({ system, user, temperature: 0.2, maxTokens: 1200 });
    const estimate = parseEstimate(text);
    return { text, estimate };
  } catch (err) {
    log(`LLM analysis skipped: ${err.message}`);
    return null;
  }
}

/**
 * Answer pipeline: deterministic brief + LLM synthesis when available.
 */
export async function composeAnswer(result, { useLlm = true, log = () => {} } = {}) {
  const llmEnabled = useLlm && isLlmEnabled();
  const brief = buildBrief(result, { llmEnabled });
  if (llmEnabled) {
    const synthesis = await synthesize(brief, { log });
    if (synthesis) {
      brief.analysis = synthesis.text;
      brief.modelEstimate = synthesis.estimate;
      if (synthesis.estimate) brief.mode = 'llm';
    } else {
      brief.mode = 'deterministic';
    }
  }
  return brief;
}
