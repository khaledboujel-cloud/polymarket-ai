/**
 * ÉTAPE 2/3 — Trouver les marchés pertinents.
 *
 * Le problème : une question en langage naturel ("La Fed va-t-elle baisser
 * les taux en janvier ?") ne contient presque aucun mot d'un titre de marché
 * anglais ("Fed Decision in January?"). Une recherche par mots-clés exacts
 * échoue. On combine donc quatre signaux :
 *
 *   1. concepts bilingues  → "baisser les taux" devient le concept rate_cut
 *   2. BM25 + IDF          → pondère les termes rares et discriminants
 *   3. trigrammes          → tolère les variantes morphologiques/typos
 *   4. contraintes d'entités (nombres, années) → évite les faux positifs
 *
 * Et, si un LLM est configuré, un reranking sémantique final qui choisit
 * les marchés qui répondent VRAIMENT à la question.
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

/** Construit 1 à 3 requêtes de recherche à partir de la question. */
export function buildSearchQueries(question) {
  const queries = [question.trim()];
  const concepts = [...matchConcepts(question)];

  // Reformulation anglaise : concepts + nombres/années de la question.
  const numbers = [...extractNumbers(question)].filter((n) => n.length >= 4);
  const english = concepts.map(canonicalTerm);
  if (english.length) {
    const reformulated = [...english, ...numbers].join(' ').trim();
    if (!queries.some((q) => fold(q) === fold(reformulated))) queries.push(reformulated);
  }

  // Requête resserrée : termes les plus porteurs (concepts + entités).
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
 * Score hybride de chaque marché par rapport à la question.
 * Exporté pour être testable sans réseau.
 *
 * @param {string} question
 * @param {object[]} markets marchés normalisés
 * @returns {object[]} les mêmes marchés, triés, enrichis de `match`
 */
export function scoreCandidates(question, markets) {
  // Requête sémantique : les concepts reconnus remplacent leurs formulations,
  // et seuls les tokens NON couverts par un concept sont comparés littéralement.
  // C'est ce qui évite de pénaliser « baisser les taux » (couvert par rate_cut)
  // tout en pénalisant « capitale » ou « pain » (aucun concept, aucun marché).
  const intent = analyzeQuery(question);
  const qTerms = [
    ...new Set([...[...intent.concepts].map(conceptToken), ...intent.residualTokens]),
  ];
  const qNumbers = intent.numbers;
  const qTrigrams = trigrams(question);

  if (!qTerms.length && !qNumbers.size) {
    return markets.map((market) => ({
      ...market,
      match: { score: 0, coverage: 0, trigram: 0, numbers: 0, reasons: ['question sans terme exploitable'] },
    }));
  }

  const docs = markets.map((market) => {
    const titleText = `${market.question} ${market.eventTitle || ''}`;
    const tagText = (market.tags || []).join(' ');
    // Le titre compte double : c'est le signal le plus fiable.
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

  // --- IDF sur le corpus de candidats ---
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
    // Recouvrement du SUJET (concepts + tokens hors concept), pondéré par l'IDF.
    let covered = 0;
    const matched = [];
    for (const [term, weight] of idfOfQuery) {
      if (doc.termSet.has(term)) {
        covered += weight;
        matched.push(term.startsWith('@') ? term.slice(1) : term);
      }
    }
    const coverage = covered / idfTotal;

    // Similarité de surface (variantes, fautes de frappe).
    const trigramScore = dice(qTrigrams, doc.trigrams);

    // Cohérence des entités chiffrées (année, seuil de prix…).
    const numbers = numberAgreement(qNumbers, doc.numberSet);
    const hasNumbers = qNumbers.size > 0;
    const distinctiveNumberMissing = hasNumbers && numbers.ratio === 0;
    const bm25Rel = bm25[i] / bm25Max;

    let score = hasNumbers
      ? 0.45 * coverage + 0.22 * trigramScore + 0.15 * bm25Rel + 0.18 * numbers.ratio
      : 0.55 * coverage + 0.30 * trigramScore + 0.15 * bm25Rel;

    if (distinctiveNumberMissing) score *= 0.35;
    if (coverage < 0.15) score *= 0.5;

    const reasons = [];
    if (matched.length) reasons.push(`termes: ${matched.slice(0, 6).join(', ')}`);
    if (trigramScore > 0.25) reasons.push(`surface ${(trigramScore * 100).toFixed(0)} %`);
    if (hasNumbers && numbers.ratio === 1) reasons.push('chiffres concordants');
    if (distinctiveNumberMissing) reasons.push('chiffre clé absent');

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
 * Détecte un événement « champ de candidats » : plusieurs marchés qui se
 * partagent un total de probabilités proche de 100 % (ex. « qui sera le
 * prochain président ? » avec un marché par candidat).
 * Dans ce cas la réponse n'est pas une probabilité binaire mais un classement.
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
 * Choisit l'événement « champ » le plus pertinent, et non celui du marché
 * le plus liquide. Un événement n'est candidat que s'il est un vrai champ
 * (≥ 3 issues, somme ≈ 100 %, titre « qui/winner/next… »).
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
    // Le marché qui « ancre » l'événement : le plus pertinent pour la question,
    // jamais le plus liquide. C'est lui, et non le top-1 global, qui devra
    // passer la porte de pertinence quand ce champ sera affiché.
    const anchor = group.reduce((a, b) =>
      (b.match?.score ?? 0) > (a.match?.score ?? 0) ? b : a,
    );
    const bestScore = anchor.match?.score ?? 0;
    if (!best || bestScore > best.bestScore) best = { ...field, bestScore, anchor };
  }
  return best;
}

/**
 * Décision unique : quel est le meilleur marché, quel champ l'ancre, et
 * Polymarket a-t-il réellement un marché sur ce sujet ?
 */
export function selectFromRanked(ranked) {
  const best = ranked[0] || null;
  const candidateField = pickFieldEvent(ranked);
  const competitiveField =
    candidateField && best && candidateField.bestScore >= (best.match?.score ?? 0) - POLICY.FIELD_TOLERANCE
      ? candidateField
      : null;

  // Une seule décision, sur le marché qui sera réellement montré. Un champ ne
  // peut pas se qualifier sur la couverture d'un top-1 appartenant à un autre
  // événement : c'est exactement ce qui faisait répondre « Le Pen 43 % » à une
  // question sur le prix du pain. Et s'il ne passe pas la porte, il ne bloque
  // pas le marché binaire qui, lui, la passe.
  const fieldDecision = competitiveField
    ? decideRelevance(competitiveField.anchor, competitiveField)
    : null;
  const field = fieldDecision?.relevant ? competitiveField : null;
  const anchor = field ? field.anchor : best;
  return { best, field, anchor, decision: field ? fieldDecision : decideRelevance(best, null) };
}

/**
 * Version sans réseau, utilisée par les tests de régression :
 * question + corpus de marchés → sélection + décision.
 */
export function evaluateMarkets(question, markets) {
  const ranked = scoreCandidates(question, markets);
  return { ranked, intent: analyzeQuery(question), ...selectFromRanked(ranked) };
}

/**
 * Reranking sémantique par LLM : "ce marché répond-il vraiment à la question ?"
 * Silencieusement ignoré si aucun LLM n'est configuré ou si l'appel échoue.
 */
export async function llmRerank(question, candidates, { log = () => {} } = {}) {
  if (!isLlmEnabled() || candidates.length < 3) return null;

  const shortlist = candidates.slice(0, 24);
  const list = shortlist
    .map((m, i) => {
      const end = m.endDate ? m.endDate.slice(0, 10) : '?';
      const price = m.yesPrice === null ? '?' : `${Math.round(m.yesPrice * 100)}%`;
      return `${i + 1}. ${m.question} — événement: ${m.eventTitle || 'n/a'} — échéance ${end} — OUI ${price}`;
    })
    .join('\n');

  const system =
    'Tu es un moteur de rappel pour un outil de prévision. Tu reçois une question et une liste de marchés ' +
    'de prédiction. Tu identifies UNIQUEMENT les marchés qui répondent réellement à la question posée ' +
    '(même sujet, même horizon, même entité). Tu ignores le bruit : matchs sportifs sans rapport, ' +
    'marchés sur une autre année, autre pays, autre entreprise. Tu réponds en JSON strict.';

  const user =
    `QUESTION: ${question}\n\nMARCHÉS:\n${list}\n\n` +
    'Renvoie {"matches":[{"n":<numéro>,"score":<0-100>,"why":"<justification en 8 mots>"}]}. ' +
    'Classe du plus pertinent au moins pertinent. Maximum 8 entrées. Si aucun marché ne correspond, ' +
    'renvoie {"matches":[]}. Aucun texte hors JSON.';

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
    // Conserve les candidats non cités par le LLM, derrière, pour ne rien perdre.
    const cited = new Set(reranked.map((m) => m.id));
    const rest = candidates.filter((m) => !cited.has(m.id)).map((m) => ({
      ...m,
      match: { ...m.match, score: Math.round(m.match.score * 0.5) },
    }));
    return [...reranked, ...rest];
  } catch (err) {
    log(`rerank LLM ignoré : ${err.message}`);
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
    // Fusionne les métadonnées manquantes (un même marché arrive parfois
    // via la recherche et via le pool, avec des champs différents).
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
 * Complète un champ de candidats avec TOUS les marchés de l'événement
 * (le pool classique n'en ramène qu'une partie) et recalcule la somme.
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
    log(`complétion de l'événement ignorée : ${err.message}`);
    return field;
  }
}

/**
 * Pipeline complet de récupération.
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

  log(`requêtes de recherche : ${searchQueries.map((q) => `"${q}"`).join(' | ')}`);
  if (tagHints.length) log(`catégories pressenties : ${tagHints.join(', ')}`);

  // On garde la première erreur réseau : si tout échoue, c'est elle qui
  // explique pourquoi (DNS filtré, certificat, panne…).
  let firstError = null;
  const capture = (err, context) => {
    firstError = firstError || err;
    log(`${context} en échec : ${err.message}`);
    return [];
  };

  const [searchResults, pool, ...tagPools] = await Promise.all([
    Promise.all(
      searchQueries.map((query) =>
        searchEvents(query, { limit: 8 }).catch((err) => capture(err, `recherche "${query}"`)),
      ),
    ),
    fetchMarketPool({ pages: poolPages })
      .catch((err) => {
        capture(err, 'pool de marchés');
        return { markets: [] };
      }),
    ...tagHints.map((tag) => fetchTagPool(tag).catch((err) => capture(err, `catégorie ${tag}`))),
  ]);

  const fromSearch = searchResults.flatMap((events) => events.flatMap((e) => e.markets));
  const fromTags = tagPools.flat();
  const raw = [...fromSearch, ...pool.markets, ...fromTags];

  const now = Date.now();
  const usable = dedupeMarkets(raw).filter((m) => isUsableMarket(m, now));

  if (!usable.length) {
    const err = new Error(
      firstError
        ? `Impossible de récupérer les marchés Polymarket : ${firstError.message}`
        : 'Aucun marché Polymarket exploitable trouvé pour cette question.',
    );
    err.code = 'NO_MARKETS';
    err.hint = firstError?.hint || null;
    throw err;
  }

  let ranked = scoreCandidates(question, usable);
  if (!ranked.length) {
    // Aucun terme commun : on garde les marchés les plus liquides, notés 0,
    // uniquement pour que la décision puisse les rejeter explicitement.
    ranked = [...usable]
      .sort((a, b) => (b.liquidity || 0) - (a.liquidity || 0))
      .map((market) => ({
        ...market,
        match: { score: 0, coverage: 0, trigram: 0, numbers: 0, reasons: ['aucun terme commun'] },
      }));
  }

  let selection = selectFromRanked(ranked);
  log(
    `candidats : ${raw.length} bruts, ${usable.length} exploitables · ` +
      `meilleur ${selection.decision.score}/100, ` +
      `couverture du sujet ${(selection.decision.coverage * 100).toFixed(0)} %`,
  );

  // Le rerank LLM ne sert à rien sur une question hors sujet : on ne l'appelle
  // que si la décision lexicale est déjà positive.
  if (rerank && selection.decision.relevant) {
    const semantic = await llmRerank(question, ranked, { log });
    if (semantic) {
      log(`rerank sémantique : ${semantic.length} marchés retenus par le modèle`);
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
  log(`décision de pertinence : ${relevance.relevant ? 'répondre' : 'refuser'} (${relevance.reason})`);

  const baseStats = {
    elapsedMs: Date.now() - started,
    rawCandidates: raw.length,
    usableCandidates: usable.length,
    fromSearch: fromSearch.length,
    fromPool: pool.markets.length,
    fromTags: fromTags.length,
    llmRerank: ranked.some((m) => m.match?.rerankWhy !== undefined),
  };

  // Refus explicite : aucun marché n'est présenté comme une preuve.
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

  // En mode « champ de candidats », on affiche uniquement le classement de
  // l'événement : mélanger des marchés annexes rendrait la réponse ambiguë.
  const selected = field ? field.markets.slice(0, limit) : ranked.slice(0, limit);

  let liveQuotes = null;
  if (withLiveData) {
    liveQuotes = await enrichWithLiveData(selected, { limit: Math.min(selected.length, 10), history: true });
    if (liveQuotes.failed) {
      log(
        `prix temps réel indisponibles pour ${liveQuotes.failed}/${liveQuotes.attempted} marchés — ` +
          'repli sur les prix Gamma',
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
          // Le classement affiché reflète les prix rafraîchis par le CLOB.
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
