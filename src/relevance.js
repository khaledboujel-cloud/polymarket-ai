/**
 * LA décision de pertinence — une seule, appliquée aux trois modes.
 *
 * Question posée : « Polymarket cote-t-il réellement le sujet de l'utilisateur ? »
 *
 * Trois conditions, toutes nécessaires :
 *   1. couverture sémantique — la part (pondérée par l'IDF) des concepts et
 *      tokens de la question retrouvée dans le marché. Un mot inconnu et rare
 *      (« capitale », « pain ») pèse lourd : son absence fait chuter la couverture.
 *      Les mots de variation (« monter ») sont des concepts, pas des sujets : ils
 *      comptent quand le marché parle de niveau, jamais comme du bruit.
 *   2. score global — évite qu'un marché cohérent sur la forme mais contredit
 *      sur les chiffres (magnitude 6 vs « 5,5+ ») passe la porte.
 *   3. concordance des chiffres — une année ou un seuil doit être retrouvé.
 *
 * Le mode (champ / binaire / refus) en découle : `selectFromRanked` ne retient
 * un champ que si son marché d'ancrage passe cette porte, sinon il retombe sur
 * le binaire. Aucun chemin ne produit de réponse sans passer par ici.
 */
export const POLICY = {
  /** Couverture minimale du sujet (0–1). */
  MIN_COVERAGE: 0.55,
  /** Score minimal du meilleur marché (0–100). */
  MIN_SCORE: 42,
  /**
   * Quand la question contient des chiffres (année, seuil), le marché doit
   * les retrouver TOUS. « magnitude 6 » ne doit pas être répondu par un marché
   * « 6.5+ » au seul motif que l'année correspond.
   */
  MIN_NUMBER_RATIO: 1,
  /** Un événement « champ » n'est retenu que s'il est le meilleur sujet à ce delta près. */
  FIELD_TOLERANCE: 6,
};

/**
 * @param {object|null} best meilleur marché scoré
 * @param {object|null} field événement « champ » candidat (déjà ancré)
 */
export function decideRelevance(best, field = null) {
  if (!best) {
    return { relevant: false, reason: 'no-candidates', score: 0, coverage: 0, eventSlug: null };
  }
  const score = best.match?.score ?? 0;
  const coverage = best.match?.coverage ?? 0;
  const eventSlug = field?.eventSlug ?? null;

  if (coverage < POLICY.MIN_COVERAGE) {
    return { relevant: false, reason: 'coverage', score, coverage, eventSlug };
  }
  if (score < POLICY.MIN_SCORE) {
    return { relevant: false, reason: 'score', score, coverage, eventSlug };
  }
  if ((best.match?.numbers ?? 1) < POLICY.MIN_NUMBER_RATIO) {
    return { relevant: false, reason: 'numbers', score, coverage, eventSlug };
  }
  return { relevant: true, reason: 'ok', score, coverage, eventSlug };
}
