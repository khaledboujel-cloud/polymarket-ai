/**
 * THE relevance decision — a single one, applied to all three modes.
 *
 * Question asked: "Does Polymarket actually quote the user's topic?"
 *
 * Three conditions, all required:
 *   1. semantic coverage — the IDF-weighted share of the question's concepts
 *      and tokens found in the market. A rare unknown word ("capital",
 *      "bread") weighs heavily: missing it drops coverage sharply.
 *      Movement words ("rise") are concepts, not topics: they count when the
 *      market talks about a level, never as noise.
 *   2. overall score — prevents a market that looks right on the surface but
 *      contradicts the numbers (magnitude 6 vs "5.5+") from passing.
 *   3. number agreement — a year or threshold must be found.
 *
 * The mode (field / binary / refusal) follows from this: `selectFromRanked`
 * keeps a field only if its anchor market passes this gate, otherwise it falls
 * back to the binary. No path produces an answer without going through here.
 */
export const POLICY = {
  /** Minimum topic coverage (0–1). */
  MIN_COVERAGE: 0.55,
  /** Minimum score for the best market (0–100). */
  MIN_SCORE: 42,
  /**
   * When the question contains numbers (year, threshold), the market must
   * match ALL of them. "magnitude 6" must not be answered by a "6.5+" market
   * just because the year matches.
   */
  MIN_NUMBER_RATIO: 1,
  /** A "field" event is kept only if it is the best topic within this delta. */
  FIELD_TOLERANCE: 6,
};

/**
 * @param {object|null} best best-scored market
 * @param {object|null} field candidate "field" event (already anchored)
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
