import { calculateRRF } from "../store/documentSearch";
import type { StoreSearchResult } from "../store/types";

/** The weights of the two search legs, `search.weightVec` and `search.weightFts`. */
export interface RrfWeights {
  weightVec: number;
  weightFts: number;
}

/**
 * Ranks results by one absolute score, best first. A result without that
 * score, because its leg did not match, gets no rank. Ties keep the input order.
 *
 * @returns 1-based ranks keyed by index in `results`.
 */
function rankByScore(
  results: StoreSearchResult[],
  pick: (result: StoreSearchResult) => number | undefined,
): Map<number, number> {
  const scored: Array<{ index: number; score: number }> = [];
  results.forEach((result, index) => {
    const score = pick(result);
    if (score !== undefined && Number.isFinite(score)) {
      scored.push({ index, score });
    }
  });
  scored.sort((a, b) => b.score - a.score || a.index - b.index);
  return new Map(scored.map(({ index }, position) => [index, position + 1]));
}

/**
 * Orders results that come from several libraries by how well they match.
 *
 * A result's `score` is Reciprocal Rank Fusion over ranks inside its own
 * library, so the best hit of every library scores the same and a sort by
 * `score` falls back to library order. This ranks all candidates by their
 * absolute vector score and by their absolute full-text score, and fuses the
 * two global ranks with the store's formula, constant and configured weights.
 *
 * Without vector search `score` already is the BM25 value, so it orders the
 * results. Results from a server that predates the absolute scores order the
 * same way. Ties keep the input order, so the result is deterministic.
 *
 * @param results Candidates from every searched library, in library order.
 * @param weights The configured weights of the two search legs.
 * @returns A new array, best match first.
 */
export function rankMergedResults(
  results: StoreSearchResult[],
  weights: RrfWeights,
): StoreSearchResult[] {
  const hasVectorScores = results.some((result) => result.vecScore !== undefined);
  const fused = results.map((result, index) => ({ result, index, score: 0 }));

  if (hasVectorScores) {
    const vecRanks = rankByScore(results, (result) => result.vecScore);
    const ftsRanks = rankByScore(results, (result) => result.ftsScore);
    for (const entry of fused) {
      entry.score = calculateRRF(
        weights.weightVec,
        weights.weightFts,
        vecRanks.get(entry.index),
        ftsRanks.get(entry.index),
      );
    }
  } else {
    for (const entry of fused) {
      entry.score = entry.result.score ?? 0;
    }
  }

  fused.sort((a, b) => b.score - a.score || a.index - b.index);
  return fused.map((entry) => entry.result);
}
