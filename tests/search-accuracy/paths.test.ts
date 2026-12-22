import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { EmbeddingRequestSettings } from "./embedding-cache";
import { cachePaths, storePath, suiteName, suitePaths } from "./paths";

/** Runs a check with the given variables set and every other benchmark variable unset. */
function withEnv<T>(env: Record<string, string>, check: () => T): T {
  for (const name of [
    "DOCS_ACCURACY_SUITE",
    "DOCS_ACCURACY_CACHE_DIR",
    "DOCS_ACCURACY_RESULTS_DIR",
  ]) {
    vi.stubEnv(name, undefined);
  }
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
  return check();
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("suitePaths", () => {
  it("selects the files next to this module by default", () => {
    const paths = withEnv({}, suitePaths);

    expect(paths.manifest).toBe(path.join(__dirname, "corpus.yaml"));
    expect(paths.golden).toBe(path.join(__dirname, "golden.yaml"));
    expect(paths.baseline).toBe(path.join(__dirname, "baseline.json"));
    expect(paths.results).toBe(path.join(__dirname, "results"));
  });

  it("selects a suite by its name under suites/", () => {
    const paths = withEnv({ DOCS_ACCURACY_SUITE: "other" }, suitePaths);

    expect(paths.manifest).toBe(path.join(__dirname, "suites", "other", "corpus.yaml"));
    expect(paths.results).toBe(path.join(__dirname, "suites", "other", "results"));
  });

  it("moves the results of one arm without moving the suite", () => {
    const results = path.resolve("runs", "b");
    const paths = withEnv(
      { DOCS_ACCURACY_SUITE: "other", DOCS_ACCURACY_RESULTS_DIR: results },
      suitePaths,
    );

    expect(paths.results).toBe(results);
    expect(paths.baseline).toBe(path.join(__dirname, "suites", "other", "baseline.json"));
  });
});

describe("suiteName", () => {
  it("is null for the default suite", () => {
    expect(withEnv({ DOCS_ACCURACY_SUITE: " " }, suiteName)).toBeNull();
  });

  it("rejects anything but a directory name", () => {
    for (const value of ["../other", "a/b", "/abs/path", ".."]) {
      expect(() => withEnv({ DOCS_ACCURACY_SUITE: value }, suiteName)).toThrow(
        /DOCS_ACCURACY_SUITE/,
      );
    }
  });
});

describe("cachePaths", () => {
  const cache = path.resolve("cache");

  it("keeps the default suite's checkouts directly under the cache", () => {
    const paths = withEnv({ DOCS_ACCURACY_CACHE_DIR: cache }, cachePaths);

    expect(paths.corpus).toBe(path.join(cache, "corpus"));
  });

  it("gives another suite checkouts of its own", () => {
    const paths = withEnv(
      { DOCS_ACCURACY_CACHE_DIR: cache, DOCS_ACCURACY_SUITE: "other" },
      cachePaths,
    );

    expect(paths.corpus).toBe(path.join(cache, "suites", "other", "corpus"));
  });

  it("shares the embedding vectors between suites", () => {
    const docs = withEnv({ DOCS_ACCURACY_CACHE_DIR: cache }, cachePaths);
    const other = withEnv(
      { DOCS_ACCURACY_CACHE_DIR: cache, DOCS_ACCURACY_SUITE: "other" },
      cachePaths,
    );

    expect(other.embeddings).toBe(docs.embeddings);
  });
});

describe("storePath", () => {
  const cache = path.resolve("cache");
  const store = (
    model: string | null,
    dimension = 1536,
    suite = "",
    embeddings?: EmbeddingRequestSettings,
  ) =>
    withEnv({ DOCS_ACCURACY_CACHE_DIR: cache, DOCS_ACCURACY_SUITE: suite }, () =>
      storePath(model, dimension, embeddings),
    );

  it("gives each embedding model a store of its own", () => {
    expect(store("openai:model-a")).not.toBe(store("openai:model-b"));
  });

  it("gives each vector dimension a store of its own", () => {
    expect(store("openai:model-a", 1024)).not.toBe(store("openai:model-a", 1536));
  });

  it("gives each suite a store of its own", () => {
    expect(store("openai:model-a", 1536, "other")).not.toBe(store("openai:model-a"));
  });

  it("names a model the same way however it is spelled", () => {
    expect(store("text-embedding-3-small")).toBe(store("openai:text-embedding-3-small"));
  });

  it("gives each set of document request params a store of its own", () => {
    expect(
      store("openai:m", 1536, "", {
        documentRequestParams: { input_type: "search_document" },
      }),
    ).not.toBe(store("openai:m"));
  });

  it("shares a store between runs that differ only in query request params", () => {
    expect(
      store("openai:m", 1536, "", {
        queryRequestParams: { input_type: "search_query" },
      }),
    ).toBe(store("openai:m"));
  });

  it("names request params the same way whatever their key order", () => {
    expect(store("openai:m", 1536, "", { documentRequestParams: { a: 1, b: 2 } })).toBe(
      store("openai:m", 1536, "", { documentRequestParams: { b: 2, a: 1 } }),
    );
  });

  it("gives a run that embeds nothing a store without vectors", () => {
    expect(store(null)).toBe(path.join(cache, "store", "fts"));
  });
});
