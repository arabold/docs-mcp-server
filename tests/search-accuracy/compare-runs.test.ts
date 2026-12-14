import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { RunResult, RunSnapshot } from "./baseline";
import { type Arm, compareRuns, IncomparableRunsError, readArm } from "./compare-runs";
import type { Level, Metrics, Mode, QueryScore } from "./evaluate";
import type { GoldenQuery } from "./golden";

const QUERIES: GoldenQuery[] = [
  ["java-1", "gson", "question"],
  ["java-2", "gson", "identifier"],
  ["go-1", "cobra", "question"],
  ["go-2", "cobra", "keywords"],
].map(([id, library, style]) => ({
  id,
  library,
  query: `query ${id}`,
  intent: "how-to",
  style: style as GoldenQuery["style"],
  passages: [{ page: "a.md", text: "answer", grade: 3 }],
}));

const SNAPSHOT: RunSnapshot = {
  corpusSha256: "corpus",
  goldenSha256: "golden",
  embeddingModel: null,
  vectorDimension: 1536,
  // The comparison only checks that both arms hold the same settings
  search: { weightFts: 1 } as RunSnapshot["search"],
  resultLimit: 10,
};

/** Scores of a one-passage query whose passage is first found at `rank`. */
function scoreAt(queryId: string, rank: number | null): QueryScore {
  const metrics: Metrics = {
    mrr: rank ? 1 / rank : 0,
    hit_at_1: rank === 1 ? 1 : 0,
    hit_at_3: rank !== null && rank <= 3 ? 1 : 0,
    hit_at_5: rank !== null && rank <= 5 ? 1 : 0,
    hit_at_10: rank !== null && rank <= 10 ? 1 : 0,
    recall_at_10: rank !== null && rank <= 10 ? 1 : 0,
    ndcg_at_10: rank !== null && rank <= 10 ? 1 / Math.log2(rank + 1) : 0,
  };
  return { queryId, chunkRank: rank, pageRank: rank, chunk: metrics, page: metrics };
}

/** An arm whose queries are found at the given ranks, per mode. */
function arm(
  model: string,
  ranks: Partial<Record<Mode, (number | null)[]>>,
  snapshot: Partial<RunSnapshot> = {},
): Arm {
  const modes: RunResult["modes"] = {};
  for (const [mode, modeRanks] of Object.entries(ranks) as [Mode, (number | null)[]][]) {
    const scores = QUERIES.map((query, index) => scoreAt(query.id, modeRanks[index]));
    modes[mode] = {
      status: "scored",
      levels: { store: scores, final: scores } as Record<Level, QueryScore[]>,
    };
  }
  return {
    label: model,
    run: {
      snapshot: { ...SNAPSHOT, embeddingModel: model, ...snapshot },
      queries: QUERIES,
      modes,
      passages: { split: [] },
      embeddingRequests: 0,
    },
  };
}

/** The line of a table that starts with the given cells. */
function row(report: string, ...cells: string[]): string | undefined {
  const prefix = `| ${cells.join(" | ")} |`;
  return report.split("\n").find((line) => line.startsWith(prefix));
}

describe("compareRuns", () => {
  it("reports each arm's metrics and the difference B − A", () => {
    const report = compareRuns(
      arm("model-a", { hybrid: [1, 1, 1, 1] }),
      arm("model-b", { hybrid: [2, 2, 2, 2] }),
    );

    expect(row(report, "hybrid", "store", "chunk")).toContain("1.000 | 0.500 | -0.500");
  });

  it("names both models", () => {
    const report = compareRuns(
      arm("model-a", { hybrid: [1, 1, 1, 1] }),
      arm("model-b", { hybrid: [1, 1, 1, 1] }),
    );

    expect(report).toContain("- A: model-a (1536 dimensions)");
    expect(report).toContain("- B: model-b (1536 dimensions)");
  });

  it("breaks the numbers down by library", () => {
    const report = compareRuns(
      arm("model-a", { hybrid: [1, 1, 4, 4] }),
      arm("model-b", { hybrid: [1, 1, 1, 1] }),
    );

    expect(row(report, "hybrid", "store", "gson", "2")).toContain("1.000 | 1.000 | ±0");
    expect(row(report, "hybrid", "store", "cobra", "2")).toContain(
      "0.250 | 1.000 | +0.750",
    );
  });

  it("breaks the numbers down by query style", () => {
    const report = compareRuns(
      arm("model-a", { hybrid: [1, 1, 1, 1] }),
      arm("model-b", { hybrid: [1, 2, 1, 1] }),
    );

    expect(row(report, "hybrid", "store", "identifier", "1")).toContain("-0.500");
    expect(row(report, "hybrid", "store", "question", "2")).toContain("±0");
  });

  it("lists the queries whose first rank changed, with both ranks", () => {
    const report = compareRuns(
      arm("model-a", { hybrid: [1, 3, null, 2] }),
      arm("model-b", { hybrid: [1, 1, 5, 2] }),
    );

    expect(
      row(report, "hybrid", "store", "java-2: query java-2", "3", "1"),
    ).toBeDefined();
    expect(row(report, "hybrid", "store", "go-1: query go-1", "miss", "5")).toBeDefined();
    expect(report).not.toContain("java-1: query java-1");
  });

  it("says so when no rank changed", () => {
    const report = compareRuns(
      arm("model-a", { hybrid: [1, 2, 3, 4] }),
      arm("model-b", { hybrid: [1, 2, 3, 4] }),
    );

    expect(report).toMatch(/## Queries whose first rank changed[^]*None\./);
  });

  it("compares only the modes both arms scored", () => {
    const report = compareRuns(
      arm("model-a", { fts: [1, 1, 1, 1], hybrid: [1, 1, 1, 1] }),
      arm("model-b", { fts: [1, 1, 1, 1] }),
    );

    expect(row(report, "fts", "store", "chunk")).toBeDefined();
    expect(row(report, "hybrid", "store", "chunk")).toBeUndefined();
  });

  it("refuses runs over different golden sets", () => {
    const compare = () =>
      compareRuns(
        arm("model-a", { fts: [1, 1, 1, 1] }),
        arm("model-b", { fts: [1, 1, 1, 1] }, { goldenSha256: "other" }),
      );

    expect(compare).toThrow(IncomparableRunsError);
    expect(compare).toThrow("golden.yaml differs");
  });

  it("refuses runs without a mode in common", () => {
    const compare = () =>
      compareRuns(
        arm("model-a", { fts: [1, 1, 1, 1] }),
        arm("model-b", { hybrid: [1, 1, 1, 1] }),
      );

    expect(compare).toThrow("no scored mode in common");
  });
});

describe("readArm", () => {
  let dir: string | undefined;

  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  /** Writes the run of an arm to `<tmp>/<name>/run.json` and returns its path. */
  function write(name: string, run: Arm["run"]): string {
    dir ??= mkdtempSync(path.join(tmpdir(), "compare-runs-"));
    mkdirSync(path.join(dir, name));
    const file = path.join(dir, name, "run.json");
    writeFileSync(file, JSON.stringify(run));
    return file;
  }

  it("labels a run by its embedding model", () => {
    const file = write("a", arm("model-a", { fts: [1, 1, 1, 1] }).run);

    expect(readArm(file).label).toBe("model-a");
  });

  it("labels a run without a model by its directory, not by its path", () => {
    const run = arm("model-a", { fts: [1, 1, 1, 1] }).run;
    const file = write("before", {
      ...run,
      snapshot: { ...run.snapshot, embeddingModel: null },
    });

    expect(readArm(file).label).toBe("before");
  });
});
