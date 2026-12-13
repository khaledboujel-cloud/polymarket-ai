/**
 * ÉTAPE 3/3 — Composer la réponse.
 *
 * Deux couches, toujours séparées :
 *   A. ce que dit le marché  → probabilités, liquidité, échéance, règles (facts)
 *   B. un raisonnement       → analyse LLM optionnelle, clairement étiquetée
 *
 * Le mode déterministe (sans clé LLM) produit déjà une réponse complète et
 * sourcée : il tranche en suivant le consensus du marché, sans inventer.
 */
import { chat, describeLlm, isLlmEnabled } from './llm.js';
import { dateLabel, daysUntil, money, pct, points } from './format.js';

const LABELS = {
    fieldLead: (leader, p, runner, p2) =>
      `Le marché place ${leader} en tête, à ${p}${runner ? `, devant ${runner} (${p2})` : ''}.`,
    binaryLead: (p, question) => `Le marché implique ${p} de probabilité que « ${String(question).replace(/\s*\?$/, '')} » se réalise.`,
    tight: 'Course serrée',
    contested: 'Avantage net, sans être décisif.',
    clear: 'Favori net.',
    ranked: 'Classement du marché',
};

function liquidityNote(liquidity) {
  if (liquidity === null || liquidity === undefined) return 'liquidité inconnue';
  if (liquidity >= 250_000) return 'marché profond';
  if (liquidity >= 50_000) return 'liquidité correcte';
  if (liquidity >= 5_000) return 'liquidité moyenne';
  return 'marché mince : le prix peut bouger fortement';
}

function spreadNote(spread) {
  if (spread === null || spread === undefined) return null;
  if (spread <= 0.02) return 'écart achat/vente serré';
  if (spread <= 0.05) return 'écart achat/vente modéré';
  return 'écart achat/vente large : entrée/sortie coûteuse';
}

/** Marchés retenus, avec leur référence de citation [M1], [M2]… */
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
  // La porte de pertinence a déjà été franchie : plus de seuil local ici.
  if (!fieldView && !primary) return facts;

  if (fieldView) {
    const { leader, runnerUp, entries, count, summedProbability } = fieldView;
    if (runnerUp) {
      const gap = leader.probability - runnerUp.probability;
      facts.push(
        `${leader.groupTitle || leader.question} devance ${runnerUp.groupTitle || runnerUp.question} ` +
          `de ${points(gap)} (${pct(leader.probability)} contre ${pct(runnerUp.probability)}).`,
      );
      if (gap < 0.05) facts.push('Écart faible entre les deux premiers : le marché ne tranche pas nettement.');
      else if (gap > 0.20) facts.push('Écart important : le marché désigne un favori net.');
    }
    if (entries.length >= 3) {
      const top3 = entries.slice(0, 3).reduce((sum, m) => sum + m.probability, 0);
      facts.push(
        `Les trois premiers concentrent ${pct(top3)} des chances implicites, sur ${count} issues valorisées` +
          `${fieldView.totalMarkets ? ` (${fieldView.totalMarkets} marchés dans l'événement)` : ''}.`,
      );
    }
    const deviation = Math.abs((summedProbability ?? 1) - 1);
    if (deviation > 0.04) {
      facts.push(
        `Somme des ${count} issues : ${pct(summedProbability)}. Un total au-dessus de 100 % signifie qu'acheter ` +
          `toutes les issues coûterait plus cher que 1 $ (marge des teneurs de marché).`,
      );
    }
  } else if (primary) {
    facts.push(`Marché retenu : « ${primary.question} » (pertinence ${primary.match?.score ?? 0}/100).`);
    const second = cited.find((m) => m.id !== primary.id);
    if (second && second.match && second.match.score >= 25) {
      facts.push(`Marché lié : « ${second.question} » à ${pct(second.probability)}.`);
    }
  }

  const liquidities = cited.map((m) => m.liquidity).filter((v) => Number.isFinite(v) && v > 0);
  if (liquidities.length) {
    facts.push(`Liquidité cumulée ${money(liquidities.reduce((a, b) => a + b, 0))} sur les marchés cités.`);
  }
  if (primary) {
    const notes = [liquidityNote(primary.liquidity), spreadNote(primary.quote?.spread ?? primary.spread)]
      .filter(Boolean)
      .join(' · ');
    if (notes) facts.push(`Qualité du prix : ${notes}.`);
    if (Number.isFinite(primary.volume24h) && primary.volume24h > 0) {
      facts.push(`Volume échangé sur 24 h : ${money(primary.volume24h)}.`);
    }
    if (primary.history) {
      const { firstPrice, lastPrice, delta, interval } = primary.history;
      const window = interval === '1w' ? '7 jours' : interval;
      facts.push(
        `Tendance sur ${window} : ${pct(firstPrice)} → ${pct(lastPrice)} (${points(delta)}).`,
      );
    }
    if (primary.endDate) {
      const days = daysUntil(primary.endDate);
      facts.push(
        `Échéance : ${dateLabel(primary.endDate)}${days && days > 0 ? ` (dans ${days} jours)` : ''}.`,
      );
    }
    if (primary.resolutionSource) {
      facts.push(`Source de résolution déclarée : ${primary.resolutionSource}`);
    }
  }
  return facts;
}

function buildCaveats({ primary, fieldView, cited, llmEnabled, liveQuotes }) {
  const caveats = [];

  // Source secondaire en panne : la réponse reste valable (prix Gamma) mais
  // elle doit le dire, au lieu de faire croire à des prix temps réel.
  if (liveQuotes?.failed > 0) {
    const partial = liveQuotes.failed < liveQuotes.attempted;
    caveats.push(
      partial
        ? `Prix temps réel du CLOB incomplets (${liveQuotes.failed}/${liveQuotes.attempted} marchés) : ` +
            'certains prix sont ceux de Gamma, moins frais.'
        : 'Prix temps réel du CLOB indisponibles : la réponse s\'appuie sur les prix Gamma, moins frais.',
    );
  }

  if (fieldView && Math.abs((fieldView.summedProbability ?? 1) - 1) > 0.15) {
    caveats.push(
      'Les probabilités du classement ne s\'additionnent pas à 100 % : les issues ne sont pas exclusives ' +
        'ou certaines sont manquantes. Comparez les rangs plus que les niveaux.',
    );
  }
  caveats.push(
    'Un prix de marché est une probabilité implicite, pas une prévision : il reflète l\'argent engagé, ' +
      'pas une vérité. Un marché peut se tromper, être mince ou mal formulé.',
  );
  caveats.push(
    'Vérifiez les critères de résolution avant toute conclusion : c\'est ce texte, et non le titre, ' +
      'qui détermine le résultat.',
  );
  if (!llmEnabled) {
    caveats.push(
      'Aucun modèle de langage configuré : la réponse ne contient aucun raisonnement additionnel, ' +
        'uniquement la lecture du marché. Ajoutez LLM_API_KEY dans .env pour une analyse (cf. README).',
    );
  }
  return caveats;
}

/**
 * Refus assumé : aucun marché n'est présenté comme une preuve.
 * C'est la seule réponse possible quand la décision de pertinence est négative.
 */
function buildRefusal(result, { decision, now }) {
  const nearest = result.nearMisses?.[0] || null;
  const coverage = Math.round((decision.coverage ?? 0) * 100);
  // Seuls les mots de l'utilisateur : les identifiants de concepts internes
  // (« @price_move ») n'ont rien à faire dans une phrase destinée à être lue.
  const searched = (decision.searched || [])
    .filter((term) => term && !term.startsWith('@'))
    .slice(0, 6);

  let explanation =
    `J'ai interrogé ${decision.considered ?? 0} marchés ouverts de Polymarket — les plus liquides ` +
    `et la recherche plein texte — sans trouver de marché qui porte sur « ${result.query} ».`;
  if (searched.length) explanation += ` Termes recherchés : ${searched.join(', ')}.`;
  if (nearest) {
    explanation +=
      ` Le marché le plus proche ne correspond pas exactement à votre question : « ${nearest.question} » ` +
      `(pertinence ${nearest.score}/100, couverture du sujet ${coverage} %).`;
  }

  return {
    question: result.query,
    generatedAt: new Date(now).toISOString(),
    mode: 'deterministic',
    llm: null,
    kind: 'none',
    headline: 'Polymarket ne cote pas de marché sur ce sujet.',
    conclusion: 'Je ne peux pas trancher : aucun marché Polymarket ne porte sur cette question.',
    explanation,
    primary: null,
    field: null,
    markets: [],
    facts: [],
    sources: [],
    nearMisses: result.nearMisses || [],
    relevance: decision,
    caveats: [
      'L\'outil ne fabrique pas de réponse quand aucun marché ne correspond : c\'est un refus, pas une prédiction.',
      'La couverture se limite aux marchés ouverts et liquides, plus la recherche plein texte de Polymarket.',
      'Reformulez avec un sujet effectivement coté (élection, taux, prix, sport, crypto…) ou vérifiez l\'orthographe.',
    ],
    analysis: null,
    modelEstimate: null,
    stats: result.stats,
  };
}

/**
 * Construit l'objet "brief" complet (données + textes), sans appel réseau.
 */
export function buildBrief(result, { llmEnabled = false, now = Date.now() } = {}) {
  const decision = result.relevance || { relevant: false, reason: 'missing', score: 0, coverage: 0 };
  if (!decision.relevant) return buildRefusal(result, { decision, now });

  const l = LABELS;
  const cited = withCitations(result.markets || []);
  const fieldView = buildFieldView(cited, result.field);
  const primary = primaryOf(cited, result.field);

  // La pertinence est déjà tranchée en amont : le mode ne fait que choisir
  // comment présenter un sujet que Polymarket couvre réellement.
  const kind = fieldView ? 'field' : 'binary';

  let headline;
  if (kind === 'field') {
    headline = l.fieldLead(
      fieldView.leader.groupTitle || fieldView.leader.question,
      pct(fieldView.leader.probability),
      fieldView.runnerUp ? fieldView.runnerUp.groupTitle || fieldView.runnerUp.question : null,
      fieldView.runnerUp ? pct(fieldView.runnerUp.probability) : null,
    );
    // Sans deuxième issue affichée (--top 1), il n'y a pas d'avance à mesurer :
    // comparer à zéro inventait un « Favori net ».
    if (fieldView.runnerUp) {
      const gap = fieldView.leader.probability - fieldView.runnerUp.probability;
      headline += ` ${gap < 0.03 ? l.tight : gap < 0.12 ? l.contested : l.clear}`;
    }
  } else {
    headline = l.binaryLead(pct(primary.probability), primary.question);
  }

  // La phrase qui « tranche » : c'est ce que la personne vient chercher.
  let conclusion;
  if (kind === 'field' && fieldView) {
    const name = fieldView.leader.groupTitle || fieldView.leader.question;
    const runnerName = fieldView.runnerUp?.groupTitle || fieldView.runnerUp?.question;
    const gap = fieldView.runnerUp ? fieldView.leader.probability - fieldView.runnerUp.probability : null;
    const margin =
      gap !== null && gap > 0
        ? `, avec ${(gap * 100).toFixed(1).replace('.0', '').replace('.', ',')} points d'avance sur ${runnerName}`
        : '';
    conclusion = `Selon le marché, ${name} est le plus probable : ${pct(fieldView.leader.probability)}${margin}.`;
  } else if (kind === 'binary' && primary) {
    const p = primary.probability;
    if (p >= 0.55) conclusion = `Le marché penche vers OUI (${pct(p)}).`;
    else if (p <= 0.45) conclusion = `Le marché penche vers NON (probabilité OUI : ${pct(p)}).`;
    else conclusion = `Le marché est indécis (probabilité OUI : ${pct(p)}).`;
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

/** Extrait « Mon estimation : 38 % » de la réponse du modèle. */
export function parseEstimate(text) {
  if (!text) return null;
  const section = text.split(/##\s*Mon estimation/i)[1] || text;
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
        `[${m.citation}] « ${m.question} »`,
        `probabilité OUI ${pct(m.probability)}`,
        Number.isFinite(m.liquidity) ? `liquidité ${money(m.liquidity)}` : null,
        Number.isFinite(m.quote?.spread ?? m.spread) ? `spread ${pct(m.quote?.spread ?? m.spread)}` : null,
        m.endDate ? `échéance ${m.endDate.slice(0, 10)}` : null,
        `pertinence ${m.match?.score ?? 0}/100`,
        m === primary ? '← marché principal' : null,
      ].filter(Boolean);
      const rules = (m.rulesSnippet || '').slice(0, 260);
      return `${bits.join(' · ')}${rules ? `\n    règles: ${rules}` : ''}`;
    })
    .join('\n');
}

/**
 * Analyse LLM optionnelle. Le modèle ne voit que les données du brief :
 * il ne peut donc pas inventer un autre marché ou une actualité.
 */
export async function synthesize(brief, { log = () => {} } = {}) {
  if (!isLlmEnabled()) return null;

  const ranking = brief.field
    ? brief.field.entries
        .map((m, i) => `${i + 1}. ${m.groupTitle || m.question} — ${pct(m.probability)}`)
        .join('\n')
    : '';

  const system =
    'Tu es un analyste de marchés de prédiction. Tu raisonnes UNIQUEMENT à partir des marchés fournis. ' +
    'Règles absolues : n\'invente aucun chiffre, aucun marché, aucune actualité ; chaque probabilité citée ' +
    'doit porter sa référence [M1], [M2]… ; distingue toujours ce que le marché implique (fait) de ton ' +
    'jugement (opinion) ; si les marchés sont peu pertinents, dis-le ; pas de conseil d\'investissement. ' +
    'Style dense, français, 300 mots maximum. Quatre sections markdown exactement : ' +
    '## Lecture, ## Analyse, ## Mon estimation, ## À surveiller.';

  const user = [
    `QUESTION: ${brief.question}`,
    '',
    'MARCHÉS POLYMARKET (données en direct) :',
    serializeMarkets(brief.markets, brief.primary),
    ranking ? `\nCLASSEMENT DU MARCHÉ :\n${ranking}` : '',
    brief.field && brief.field.count ? `\nNombre total d'issues cotées : ${brief.field.count}` : '',
    '',
    'CONSTATS DÉJÀ CALCULÉS (ne pas contredire) :',
    ...brief.facts.map((f) => `- ${f}`),
    '',
    'Réponds en suivant les quatre sections. Dans « Mon estimation », donne ta propre probabilité chiffrée ' +
      'pour l\'issue principale (et une fourchette), même si elle est proche du marché.',
  ].join('\n');

  try {
    const text = await chat({ system, user, temperature: 0.2, maxTokens: 1200 });
    const estimate = parseEstimate(text);
    return { text, estimate };
  } catch (err) {
    log(`analyse LLM ignorée : ${err.message}`);
    return null;
  }
}

/**
 * Pipeline de réponse : brief déterministe + synthèse LLM si disponible.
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
