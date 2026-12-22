import { describe, expect, it } from "vitest";
import type { StoreSearchResult } from "../store/types";
import { type RrfWeights, rankMergedResults } from "./rankMergedResults";

const EQUAL: RrfWeights = { weightVec: 1, weightFts: 1 };

/** A result with the scores a library's search returns for its best hit. */
function result(
  url: string,
  scores: Partial<Pick<StoreSearchResult, "score" | "vecScore" | "ftsScore">>,
): StoreSearchResult {
  return { url, content: url, score: 0.0328, ...scores };
}

const urls = (results: StoreSearchResult[]) => results.map((entry) => entry.url);

describe("rankMergedResults", () => {
  it("puts the best absolute match first when every library's top hit has the same score", () => {
    const weak = result("a-weak", { vecScore: 0.4, ftsScore: 1 });
    const strong = result("b-strong", { vecScore: 0.9, ftsScore: 8 });

    expect(urls(rankMergedResults([weak, strong], EQUAL))).toEqual([
      "b-strong",
      "a-weak",
    ]);
  });

  it("fuses the two global ranks with the configured weights", () => {
    const vectorLed = result("vector-led", { vecScore: 0.9, ftsScore: 1 });
    const keywordLed = result("keyword-led", { vecScore: 0.5, ftsScore: 9 });
    const candidates = [vectorLed, keywordLed];

    expect(urls(rankMergedResults(candidates, { weightVec: 2, weightFts: 1 }))[0]).toBe(
      "vector-led",
    );
    expect(urls(rankMergedResults(candidates, { weightVec: 1, weightFts: 2 }))[0]).toBe(
      "keyword-led",
    );
  });

  it("gives a result that missed a leg no rank in it instead of the worst one", () => {
    const vectorOnly = result("vector-only", { vecScore: 0.8 });
    const both = result("both", { vecScore: 0.7, ftsScore: 2 });

    expect(urls(rankMergedResults([vectorOnly, both], EQUAL))).toEqual([
      "both",
      "vector-only",
    ]);
  });

  it("orders by BM25 when no result has a vector score", () => {
    const low = result("low", { score: 1.5, ftsScore: 1.5 });
    const high = result("high", { score: 6, ftsScore: 6 });

    expect(urls(rankMergedResults([low, high], EQUAL))).toEqual(["high", "low"]);
  });

  it("orders by score when no result has an absolute score", () => {
    const low = result("low", { score: 0.02 });
    const high = result("high", { score: 0.03 });

    expect(urls(rankMergedResults([low, high], EQUAL))).toEqual(["high", "low"]);
  });

  it("keeps the input order for results that tie", () => {
    const first = result("first", { vecScore: 0.5, ftsScore: 3 });
    const second = result("second", { vecScore: 0.5, ftsScore: 3 });

    expect(urls(rankMergedResults([first, second], EQUAL))).toEqual(["first", "second"]);
    expect(urls(rankMergedResults([second, first], EQUAL))).toEqual(["second", "first"]);
  });

  it("leaves its input untouched", () => {
    const input = [
      result("a", { vecScore: 0.1, ftsScore: 1 }),
      result("b", { vecScore: 0.9, ftsScore: 9 }),
    ];

    rankMergedResults(input, EQUAL);

    expect(urls(input)).toEqual(["a", "b"]);
  });
});
