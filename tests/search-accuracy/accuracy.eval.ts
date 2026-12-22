/**
 * Search accuracy benchmark.
 *
 * Fetches the pinned corpus, indexes it through the real pipeline, checks that
 * every golden passage is in the index, scores each golden query in every
 * mode at store and final level, and compares the result with the baseline.
 * See README.md in this directory.
 *
 * Run with `npm run evaluate:accuracy`; `npm run evaluate:accuracy:baseline`
 * rewrites the baseline instead of comparing with it.
 */

import "dotenv/config";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { loadConfig } from "../../src/utils/config";
import {
  buildBaseline,
  compareWithBaseline,
  fileSha256,
  type RunResult,
  readBaseline,
  renderReport,
  renderSummary,
  serializeBaseline,
} from "./baseline";
import { ensureCorpus, loadCorpusManifest } from "./corpus";
import { canonicalModelSpec, sharedEmbeddingCacheStats } from "./embedding-cache";
import {
  evaluateMode,
  MODES,
  type Mode,
  RESULT_LIMIT,
  validatePassages,
} from "./evaluate";
import { loadGoldenSet } from "./golden";
import { benchmarkConfig, indexCorpus } from "./index-corpus";
import { availableSuites, cachePaths, storePath, suiteName, suitePaths } from "./paths";
import { holdsVectorForEveryChunk } from "./vector-coverage";

vi.mock("../../src/store/embeddings/EmbeddingFactory", async (importOriginal) => {
  const { withEmbeddingCache } = await import("./embedding-cache");
  const { cachePaths, stableCorpusText } = await import("./paths");
  const { corpus, embeddings } = cachePaths();
  return withEmbeddingCache(await importOriginal(), embeddings, stableCorpusText(corpus));
});

/** Prints a line; the default reporter drops `console.log` output of passing tests. */
function print(text: string): void {
  process.stdout.write(`${text}\n`);
}

/** Values of a comma-separated option, or undefined when it is not set. */
function listOption(name: string): string[] | undefined {
  const value = process.env[name]?.trim();
  return value ? value.split(",").map((entry) => entry.trim()) : undefined;
}

describe("search accuracy", () => {
  it("ranks the golden passages at least as well as the baseline", async () => {
    const refreshBaseline = import.meta.env.MODE === "baseline";
    const modes = (listOption("DOCS_ACCURACY_MODES") ?? [...MODES]) as Mode[];
    const unknownModes = modes.filter((mode) => !MODES.includes(mode));
    if (unknownModes.length > 0) {
      throw new Error(`Unknown DOCS_ACCURACY_MODES: ${unknownModes.join(", ")}`);
    }

    // Inputs first, so a malformed manifest or golden set fails before any download
    const name = suiteName();
    if (name && !availableSuites().includes(name)) {
      const known = availableSuites().join(", ") || "none";
      throw new Error(`Unknown DOCS_ACCURACY_SUITE: ${name} (suites: ${known})`);
    }
    const suite = suitePaths();
    const sources = loadCorpusManifest(suite.manifest);
    const golden = loadGoldenSet(
      suite.golden,
      sources.map((source) => source.library),
    );
    const libraries = listOption("DOCS_ACCURACY_LIBRARIES");
    const unknownLibraries = (libraries ?? []).filter(
      (library) => !sources.some((source) => source.library === library),
    );
    if (unknownLibraries.length > 0) {
      throw new Error(`Unknown DOCS_ACCURACY_LIBRARIES: ${unknownLibraries.join(", ")}`);
    }
    if (refreshBaseline && libraries) {
      throw new Error("The baseline covers every library; unset DOCS_ACCURACY_LIBRARIES");
    }
    const queries = golden.queries.filter(
      (query) => !libraries || libraries.includes(query.library),
    );

    const paths = cachePaths();
    const checkouts = await ensureCorpus(sources, paths.corpus);
    const loaded = loadConfig();
    // Full-text search needs no vectors: index without an embedding model, so a
    // run limited to it never contacts a provider, whatever the environment holds
    const embeds = modes.some((mode) => mode !== "fts");
    if (!embeds) loaded.app.embeddingModel = "";
    // One store per embedding identity, so arms never replace each other's vectors
    const storeDir = storePath(
      embeds ? loaded.app.embeddingModel : null,
      loaded.embeddings.vectorDimension,
      loaded.embeddings,
    );
    const config = benchmarkConfig(loaded, storeDir, paths.corpus);
    const dbPath = path.join(storeDir, "documents.db");
    // A store built without credentials has chunks and no vectors: index it again
    // (the vectors come from the cache) instead of scoring it as the model's
    const reuseIndex =
      process.env.DOCS_ACCURACY_REUSE_INDEX === "1" &&
      existsSync(dbPath) &&
      (!embeds || holdsVectorForEveryChunk(dbPath));
    if (!reuseIndex) {
      const started = Date.now();
      print(`Indexing ${checkouts.length} libraries…`);
      await indexCorpus(checkouts, paths.corpus, config);
      print(`Indexed in ${Math.round((Date.now() - started) / 1000)} s`);
    }

    const passages = validatePassages(dbPath, queries);

    const run: RunResult = {
      snapshot: {
        corpusSha256: fileSha256(suite.manifest),
        goldenSha256: fileSha256(suite.golden),
        embeddingModel: null,
        vectorDimension: config.embeddings.vectorDimension,
        search: config.search,
        resultLimit: RESULT_LIMIT,
      },
      queries,
      modes: {},
      passages,
      embeddingRequests: 0,
    };
    for (const mode of modes) {
      const outcome = await evaluateMode(mode, dbPath, queries, config);
      run.modes[mode] = outcome;
      if (mode !== "fts" && outcome.status === "scored") {
        run.snapshot.embeddingModel = canonicalModelSpec(config.app.embeddingModel);
      }
    }
    run.embeddingRequests = sharedEmbeddingCacheStats().misses;

    const previous = readBaseline(suite.baseline);
    const comparison = compareWithBaseline(run, previous);
    mkdirSync(suite.results, { recursive: true });
    writeFileSync(path.join(suite.results, "report.md"), renderReport(run, comparison));
    writeFileSync(
      path.join(suite.results, "run.json"),
      `${JSON.stringify(run, null, 2)}\n`,
    );

    if (refreshBaseline) {
      writeFileSync(suite.baseline, serializeBaseline(buildBaseline(run, previous)));
      print(`\n${renderSummary(run, comparison, suite.baseline)}`);
      return;
    }

    print(
      `\n${renderSummary(run, comparison)}\n\nFull report: ${path.join(suite.results, "report.md")}`,
    );
    expect(comparison.status).toBe("compared");
    expect(comparison.notCompared).toEqual([]);
    expect(comparison.regressions).toEqual([]);
  });
});
