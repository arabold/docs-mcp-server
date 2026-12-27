/**
 * Where the search accuracy benchmark keeps its inputs, cache and results.
 *
 * The cache defaults to `.cache/search-accuracy/` under the directory the
 * benchmark runs from (the repository root); `DOCS_ACCURACY_CACHE_DIR`
 * moves it, for example to share one cache between worktrees.
 *
 * A suite is a directory holding `corpus.yaml`, `golden.yaml`, `baseline.json`
 * and `results/`. This directory is the default suite; `DOCS_ACCURACY_SUITE`
 * selects another one by its name under `suites/`.
 */

import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { type EmbeddingRequestSettings, modelCacheKey } from "./embedding-cache";

const HERE = path.dirname(fileURLToPath(import.meta.url));

/** Directory of the suites that ship next to the default one. */
const SUITES_DIR = path.join(HERE, "suites");

/**
 * The name of the selected suite, or null for the default suite.
 *
 * @returns The value of `DOCS_ACCURACY_SUITE`.
 * @throws Error when the value is not a plain directory name.
 */
export function suiteName(): string | null {
  const value = process.env.DOCS_ACCURACY_SUITE?.trim();
  if (!value) return null;
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(value)) {
    throw new Error(
      `DOCS_ACCURACY_SUITE must be the name of a directory under tests/search-accuracy/suites, got "${value}"`,
    );
  }
  return value;
}

/**
 * Names of the suites that exist next to the default one.
 *
 * @returns The names of the directories under `suites/` that hold a corpus manifest,
 *   sorted; empty when there are none.
 */
export function availableSuites(): string[] {
  try {
    return readdirSync(SUITES_DIR, { withFileTypes: true })
      .filter(
        (entry) =>
          entry.isDirectory() &&
          existsSync(path.join(SUITES_DIR, entry.name, "corpus.yaml")),
      )
      .map((entry) => entry.name)
      .sort();
  } catch {
    return [];
  }
}

/**
 * Checked-in inputs and outputs of the selected suite.
 *
 * @returns The suite's manifest, golden set, baseline and results directory.
 *   `DOCS_ACCURACY_RESULTS_DIR` replaces the results directory, so each arm of a
 *   comparison can keep its own.
 */
export function suitePaths() {
  const name = suiteName();
  const dir = name ? path.join(SUITES_DIR, name) : HERE;
  return {
    manifest: path.join(dir, "corpus.yaml"),
    golden: path.join(dir, "golden.yaml"),
    baseline: path.join(dir, "baseline.json"),
    results: path.resolve(
      process.env.DOCS_ACCURACY_RESULTS_DIR ?? path.join(dir, "results"),
    ),
  };
}

/** Root of the benchmark's cache. */
export function cacheDir(): string {
  return path.resolve(
    process.env.DOCS_ACCURACY_CACHE_DIR ??
      path.join(process.cwd(), ".cache", "search-accuracy"),
  );
}

/**
 * Corpus checkouts, embedding cache files and the directory of indexed stores.
 *
 * The default suite keeps its checkouts directly under the cache root, as it
 * always has; any other suite gets a directory of its own, so two suites that
 * select different files of one repository never overwrite each other's
 * checkout. Embedding vectors are keyed by model, vector dimension, request
 * params and text, so every suite shares one embedding directory.
 *
 * @returns The three cache locations of the selected suite.
 */
export function cachePaths() {
  const root = cacheDir();
  const name = suiteName();
  const suiteRoot = name ? path.join(root, "suites", name) : root;
  return {
    corpus: path.join(suiteRoot, "corpus"),
    embeddings: path.join(root, "embeddings"),
    stores: path.join(suiteRoot, "store"),
  };
}

/**
 * Directory of the store indexed for one embedding identity.
 *
 * Every embedding model, vector dimension and set of document request params
 * has its own store, so indexing for one never replaces the vectors of another.
 * Query request params do not change the store, because queries are embedded at
 * search time. A run that scores only full-text search embeds nothing and has a
 * store of its own, `fts`.
 *
 * @param modelSpec The embedding model as configured, or null when the run
 *   embeds nothing.
 * @param vectorDimension The dimension vectors are padded to.
 * @param embeddings The `embeddings` settings; omitted, no request params apply.
 * @returns The store directory of the selected suite.
 */
export function storePath(
  modelSpec: string | null,
  vectorDimension: number,
  embeddings?: EmbeddingRequestSettings,
): string {
  const { stores } = cachePaths();
  return modelSpec === null
    ? path.join(stores, "fts")
    : path.join(stores, modelCacheKey(modelSpec, vectorDimension, embeddings));
}

/**
 * Where the corpus appears to live in indexed URLs and embedding inputs, so
 * neither depends on the machine or cache directory the benchmark runs in.
 */
export const STABLE_CORPUS_URL = "file:///corpus";

/**
 * Rewrites the corpus directory's file URL in a text to {@link STABLE_CORPUS_URL}.
 *
 * @param corpusDir Directory holding the corpus checkouts.
 * @returns A function rewriting every occurrence in a text.
 */
export function stableCorpusText(corpusDir: string): (text: string) => string {
  const actual = pathToFileURL(corpusDir).href;
  return (text) => text.split(actual).join(STABLE_CORPUS_URL);
}
