/**
 * Comparison of two search accuracy runs of one suite: the same corpus, golden
 * set and search settings, run with different embedding models or different
 * code.
 *
 * Each arm is the `results/run.json` of one run. The comparison lists, per mode
 * and level, the headline metrics of both arms and their difference, the same
 * breakdown per library and query style, and the queries whose first rank moved.
 */

import { readFileSync } from "node:fs";
import path from "node:path";
import type { RunResult } from "./baseline";
import {
  aggregate,
  type Aggregate,
  average,
  LEVELS,
  type Level,
  MODES,
  type Mode,
  type QueryScore,
} from "./evaluate";

/** The metrics the comparison reports, with their labels. */
const METRICS = [
  { key: "mrr", label: "MRR" },
  { key: "hit_at_5", label: "Hit@5" },
  { key: "ndcg_at_10", label: "nDCG@10" },
] as const;

/** Where a metric is counted: on the passage's chunk, or on its page. */
const SIDES = ["chunk", "page"] as const;

/** One run to compare, with the name it is shown under. */
export interface Arm {
  /** Name in the report: the embedding model, or the run's directory when it has none. */
  label: string;
  run: RunResult;
}

/** Thrown when two runs cannot be compared. */
export class IncomparableRunsError extends Error {
  constructor(problems: string[]) {
    super(`The runs cannot be compared:\n  ${problems.join("\n  ")}`);
    this.name = "IncomparableRunsError";
  }
}

/**
 * Reads a run written by the benchmark.
 *
 * @param file Path of a `run.json`.
 * @returns The run, labelled by its embedding model or, without one, by the name
 *   of the directory it is in.
 */
export function readArm(file: string): Arm {
  const run = JSON.parse(readFileSync(file, "utf8")) as RunResult;
  const directory = path.basename(path.dirname(path.resolve(file)));
  return { label: run.snapshot.embeddingModel ?? directory, run };
}

/**
 * Lists what stops two runs from being compared: a different corpus, golden
 * set, search settings or result limit would change the numbers by itself.
 *
 * @param a The first arm.
 * @param b The second arm.
 * @returns One message per difference; empty when the runs are comparable.
 */
function incomparabilities(a: Arm, b: Arm): string[] {
  const problems: string[] = [];
  const [x, y] = [a.run.snapshot, b.run.snapshot];
  if (x.corpusSha256 !== y.corpusSha256) problems.push("corpus.yaml differs");
  if (x.goldenSha256 !== y.goldenSha256) problems.push("golden.yaml differs");
  if (JSON.stringify(x.search) !== JSON.stringify(y.search)) {
    problems.push("search settings differ");
  }
  if (x.resultLimit !== y.resultLimit) {
    problems.push(`result limit ${x.resultLimit} vs ${y.resultLimit}`);
  }
  const ids = (arm: Arm) => arm.run.queries.map((query) => query.id).join(",");
  if (ids(a) !== ids(b)) problems.push("the runs scored different queries");
  return problems;
}

/** Modes both arms scored, so their numbers can be set side by side. */
function sharedModes(a: Arm, b: Arm): Mode[] {
  return MODES.filter(
    (mode) =>
      a.run.modes[mode]?.status === "scored" && b.run.modes[mode]?.status === "scored",
  );
}

function scoresOf(arm: Arm, mode: Mode, level: Level): QueryScore[] {
  const outcome = arm.run.modes[mode];
  return outcome?.status === "scored" ? outcome.levels[level] : [];
}

const fmt = (value: number) => value.toFixed(3);
const fmtDelta = (delta: number) =>
  Math.abs(delta) < 0.0005 ? "±0" : `${delta > 0 ? "+" : ""}${delta.toFixed(3)}`;
const fmtRank = (rank: number | null) => (rank === null ? "miss" : String(rank));

/** The cells `A | B | Δ` of one metric. */
function metricCells(a: number, b: number): string {
  return `${fmt(a)} | ${fmt(b)} | ${fmtDelta(b - a)}`;
}

/** A table header with one `A | B | Δ` triple per metric. */
function metricHeader(first: string[], a: string, b: string): string[] {
  const columns = METRICS.flatMap(({ label }) => [
    `${label} ${a}`,
    `${label} ${b}`,
    `Δ ${label}`,
  ]);
  const all = [...first, ...columns];
  return [`| ${all.join(" | ")} |`, `|${all.map(() => "---").join("|")}|`];
}

/** Rows of the headline table: one per mode, level and side. */
function headlineRows(a: Arm, b: Arm, modes: Mode[]): string[] {
  return modes.flatMap((mode) =>
    LEVELS.flatMap((level) => {
      const first = average(scoresOf(a, mode, level));
      const second = average(scoresOf(b, mode, level));
      return SIDES.map((side) => {
        const cells = METRICS.map(({ key }) =>
          metricCells(first[side][key], second[side][key]),
        );
        return `| ${mode} | ${level} | ${side} | ${cells.join(" | ")} |`;
      });
    }),
  );
}

/** Rows of a breakdown table: one per mode, level and group, at chunk level. */
function breakdownRows(
  a: Arm,
  b: Arm,
  modes: Mode[],
  groupBy: "byLibrary" | "byStyle",
): string[] {
  return modes.flatMap((mode) =>
    LEVELS.flatMap((level) => {
      const first = aggregate(scoresOf(a, mode, level), a.run.queries)[groupBy];
      const second = aggregate(scoresOf(b, mode, level), b.run.queries)[groupBy];
      return Object.keys(first).map((group) => {
        const x: Aggregate = first[group];
        const y: Aggregate = second[group];
        const cells = METRICS.map(({ key }) => metricCells(x.chunk[key], y.chunk[key]));
        return `| ${mode} | ${level} | ${group} | ${x.queries} | ${cells.join(" | ")} |`;
      });
    }),
  );
}

/** Rows of the queries whose first chunk-level rank differs between the arms. */
function rankChangeRows(a: Arm, b: Arm, modes: Mode[]): string[] {
  const byId = new Map(a.run.queries.map((query) => [query.id, query]));
  return modes.flatMap((mode) =>
    LEVELS.flatMap((level) => {
      const second = new Map(
        scoresOf(b, mode, level).map((score) => [score.queryId, score]),
      );
      return scoresOf(a, mode, level).flatMap((score) => {
        const other = second.get(score.queryId);
        if (!other || other.chunkRank === score.chunkRank) return [];
        const query = byId.get(score.queryId)?.query ?? "";
        return [
          `| ${mode} | ${level} | ${score.queryId}: ${query} | ${fmtRank(score.chunkRank)} | ${fmtRank(other.chunkRank)} |`,
        ];
      });
    }),
  );
}

/**
 * Compares two runs of one suite.
 *
 * @param a The first arm.
 * @param b The second arm; deltas are `b − a`.
 * @returns A Markdown report.
 * @throws IncomparableRunsError when the runs do not share corpus, golden set
 *   and search settings, or have no mode in common.
 */
export function compareRuns(a: Arm, b: Arm): string {
  const problems = incomparabilities(a, b);
  const modes = sharedModes(a, b);
  if (modes.length === 0) problems.push("the runs have no scored mode in common");
  if (problems.length > 0) throw new IncomparableRunsError(problems);

  const changes = rankChangeRows(a, b, modes);
  const sections = [
    "# Run comparison",
    "",
    `- A: ${a.label} (${a.run.snapshot.vectorDimension} dimensions)`,
    `- B: ${b.label} (${b.run.snapshot.vectorDimension} dimensions)`,
    `- Queries: ${a.run.queries.length}. Modes: ${modes.join(", ")}. Deltas are B − A.`,
    "",
    "## Overall",
    "",
    ...metricHeader(["Mode", "Level", "Side"], "A", "B"),
    ...headlineRows(a, b, modes),
    "",
    "## By library (chunk level)",
    "",
    ...metricHeader(["Mode", "Level", "Library", "Queries"], "A", "B"),
    ...breakdownRows(a, b, modes, "byLibrary"),
    "",
    "## By query style (chunk level)",
    "",
    ...metricHeader(["Mode", "Level", "Style", "Queries"], "A", "B"),
    ...breakdownRows(a, b, modes, "byStyle"),
    "",
    "## Queries whose first rank changed (chunk level)",
    "",
  ];
  if (changes.length === 0) {
    sections.push("None.");
  } else {
    sections.push(
      "| Mode | Level | Query | A | B |",
      "|---|---|---|---:|---:|",
      ...changes,
    );
  }
  return `${sections.join("\n")}\n`;
}
