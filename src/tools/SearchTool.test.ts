import { beforeEach, describe, expect, it, type Mock, vi } from "vitest";
import {
  type DocumentManagementService,
  LibraryNotFoundInStoreError,
  VersionNotFoundInStoreError,
} from "../store";
import type { StoreSearchResult } from "../store/types";
import { SearchTool, type SearchToolOptions } from "./SearchTool";

describe("SearchTool", () => {
  let mockDocService: Partial<DocumentManagementService>;
  let searchTool: SearchTool;

  beforeEach(() => {
    vi.resetAllMocks();

    mockDocService = {
      validateLibraryExists: vi.fn(),
      findBestVersion: vi.fn(),
      searchStore: vi.fn(),
      listLibraries: vi.fn(),
    };

    searchTool = new SearchTool(mockDocService as DocumentManagementService);
  });

  const baseOptions: Omit<SearchToolOptions, "version" | "exactMatch" | "limit"> = {
    library: "test-lib",
    query: "test query",
  };

  const mockSearchResults: StoreSearchResult[] = [
    {
      url: "http://example.com/page1",
      content: "Content for result 1",
      score: 0.9,
    },
    {
      url: "http://example.com/page2",
      content: "Content for result 2",
      score: 0.8,
    },
  ];

  it("searches the exact version with the default or given limit", async () => {
    (mockDocService.searchStore as Mock).mockResolvedValue(mockSearchResults);
    const cases: Array<{ label: string; limit?: number; expectedLimit: number }> = [
      { label: "default limit", expectedLimit: 5 },
      { label: "given limit", limit: 10, expectedLimit: 10 },
    ];

    for (const { label, limit, expectedLimit } of cases) {
      const result = await searchTool.execute({
        ...baseOptions,
        version: "1.0.0",
        exactMatch: true,
        limit,
      });

      expect
        .soft(mockDocService.searchStore, label)
        .toHaveBeenLastCalledWith("test-lib", "1.0.0", "test query", expectedLimit);
      expect.soft(result.results, label).toEqual(mockSearchResults);
    }
    expect(mockDocService.findBestVersion).not.toHaveBeenCalled();
  });

  it("rejects fractional or out-of-range limit values before querying the store", async () => {
    for (const badLimit of [0, -1, 2.5, 101, Number.NaN]) {
      await expect(
        searchTool.execute({
          ...baseOptions,
          version: "1.0.0",
          exactMatch: true,
          limit: badLimit,
        }),
      ).rejects.toThrow("Limit must be an integer between 1 and 100.");
    }
    expect(mockDocService.searchStore).not.toHaveBeenCalled();
  });

  it("refuses an exact match without a version or with 'latest'", async () => {
    (mockDocService.validateLibraryExists as Mock).mockResolvedValue(undefined);
    (mockDocService.listLibraries as Mock).mockResolvedValue([
      {
        library: "test-lib",
        versions: [
          {
            id: 1,
            ref: { library: "test-lib", version: "1.0.0" },
            status: "NOT_INDEXED",
            progress: { pages: 0, maxPages: 1 },
            counts: { documents: 1, uniqueUrls: 1 },
            indexedAt: "2024-01-01T00:00:00Z",
            sourceUrl: null,
          },
        ],
      },
    ]);
    const cases: Array<{ label: string; version?: string }> = [
      { label: "no version" },
      { label: "'latest'", version: "latest" },
    ];

    for (const { label, version } of cases) {
      await expect
        .soft(searchTool.execute({ ...baseOptions, version, exactMatch: true }), label)
        .rejects.toThrow("Version latest for library test-lib not found in store");
    }
    expect(mockDocService.searchStore).not.toHaveBeenCalled();
  });

  it("should name the stored library and its versions when the request uses other casing", async () => {
    (mockDocService.validateLibraryExists as Mock).mockResolvedValue(undefined);
    (mockDocService.listLibraries as Mock).mockResolvedValue([
      {
        library: "React",
        versions: [
          {
            id: 1,
            ref: { library: "React", version: "18.0.0" },
            status: "COMPLETED",
            counts: { documents: 1, uniqueUrls: 1 },
            indexedAt: "2024-01-01T00:00:00Z",
            sourceUrl: null,
          },
        ],
      },
    ]);

    const failure = searchTool.execute({
      library: "react",
      query: "hooks",
      exactMatch: true,
    });

    await expect(failure).rejects.toBeInstanceOf(VersionNotFoundInStoreError);
    await expect(failure).rejects.toMatchObject({
      library: "React",
      availableVersions: ["18.0.0"],
    });
  });

  it("searches the version findBestVersion resolves the request to", async () => {
    (mockDocService.searchStore as Mock).mockResolvedValue(mockSearchResults);
    const cases: Array<{
      label: string;
      version?: string;
      bestMatch: string | null;
      hasUnversioned: boolean;
    }> = [
      { label: "range", version: "1.x", bestMatch: "1.2.0", hasUnversioned: false },
      {
        // searchStore normalizes null to "" and searches the unversioned docs
        label: "no matching version, unversioned docs",
        version: "2.0.0",
        bestMatch: null,
        hasUnversioned: true,
      },
      {
        // Regression for issue #475: a library indexed only as "latest" answered
        // search_docs with "Library not found in store", because the tag never
        // reached the resolver. It now resolves literally and is searched.
        label: "tag",
        bestMatch: "latest",
        hasUnversioned: false,
      },
      {
        // The request is passed through as given: substituting "latest" would make
        // an omitted version match a stored tag literally named "latest".
        label: "omitted version",
        bestMatch: "1.2.0",
        hasUnversioned: false,
      },
    ];

    for (const { label, version, bestMatch, hasUnversioned } of cases) {
      (mockDocService.findBestVersion as Mock).mockResolvedValueOnce({
        bestMatch,
        hasUnversioned,
      });

      const result = await searchTool.execute({ ...baseOptions, version });

      expect
        .soft(mockDocService.findBestVersion, label)
        .toHaveBeenLastCalledWith("test-lib", version);
      expect
        .soft(mockDocService.searchStore, label)
        .toHaveBeenLastCalledWith("test-lib", bestMatch, "test query", 5);
      expect.soft(result.results, label).toEqual(mockSearchResults);
    }
  });

  it("passes a store error on unchanged", async () => {
    const cases: Array<{
      method: "validateLibraryExists" | "findBestVersion" | "searchStore";
      error: Error;
    }> = [
      {
        method: "validateLibraryExists",
        error: new LibraryNotFoundInStoreError("test-lib", ["test-lib-correct"]),
      },
      {
        method: "findBestVersion",
        error: new VersionNotFoundInStoreError("test-lib", "nonexistent", ["1.0.0"]),
      },
      { method: "searchStore", error: new Error("Search index corrupted") },
    ];

    for (const { method, error } of cases) {
      (mockDocService.validateLibraryExists as Mock).mockResolvedValue(undefined);
      (mockDocService.findBestVersion as Mock).mockResolvedValue({
        bestMatch: "1.0.0",
        hasUnversioned: false,
      });
      (mockDocService.searchStore as Mock).mockResolvedValue([]);
      (mockDocService[method] as Mock).mockRejectedValueOnce(error);

      await expect.soft(searchTool.execute(baseOptions), method).rejects.toBe(error);
    }
  });

  describe("across libraries", () => {
    const summary = (library: string) => ({ library, versions: [] });

    /** What a library's search returns: its best hit first, scored by rank in the library. */
    const hit = (
      url: string,
      scores: Partial<StoreSearchResult> = {},
    ): StoreSearchResult => ({
      url,
      content: url,
      score: 0.0328,
      ...scores,
    });

    beforeEach(() => {
      (mockDocService.validateLibraryExists as Mock).mockResolvedValue(undefined);
      (mockDocService.findBestVersion as Mock).mockResolvedValue({
        bestMatch: "1.0.0",
        hasUnversioned: false,
      });
      (mockDocService.listLibraries as Mock).mockResolvedValue(
        ["alpha", "alpine", "beta", "gamma"].map(summary),
      );
    });

    it("searches a plain name without listing the libraries and keeps its output", async () => {
      (mockDocService.searchStore as Mock).mockResolvedValue([
        hit("a1", { vecScore: 0.9, ftsScore: 4 }),
      ]);

      const { results } = await searchTool.execute({ ...baseOptions, library: "alpha" });

      expect(mockDocService.listLibraries).not.toHaveBeenCalled();
      expect(results).toStrictEqual([hit("a1")]);
    });

    it("ranks a comma-separated list by absolute relevance and names each result's library", async () => {
      (mockDocService.searchStore as Mock).mockImplementation(async (library: string) =>
        library === "alpha"
          ? [hit("a1", { vecScore: 0.4, ftsScore: 1 })]
          : [hit("b1", { vecScore: 0.9, ftsScore: 8 })],
      );

      const { results } = await searchTool.execute({
        ...baseOptions,
        library: "alpha, beta",
      });

      expect(results).toStrictEqual([
        { ...hit("b1"), library: "beta" },
        { ...hit("a1"), library: "alpha" },
      ]);
    });

    it("searches the libraries a glob matches", async () => {
      (mockDocService.searchStore as Mock).mockResolvedValue([]);

      await searchTool.execute({ ...baseOptions, library: "al*" });

      expect(
        (mockDocService.searchStore as Mock).mock.calls.map(([library]) => library),
      ).toEqual(["alpha", "alpine"]);
    });

    it("searches every library when the library is omitted", async () => {
      (mockDocService.searchStore as Mock).mockResolvedValue([]);

      await searchTool.execute({ query: "q" });

      expect(
        (mockDocService.searchStore as Mock).mock.calls.map(([library]) => library),
      ).toEqual(["alpha", "alpine", "beta", "gamma"]);
    });

    it("returns the top N of each library, grouped by library, when perLibrary is set", async () => {
      (mockDocService.searchStore as Mock).mockImplementation(async (library: string) => [
        hit(`${library}-1`),
        hit(`${library}-2`),
      ]);

      const { results } = await searchTool.execute({
        library: "alpha,beta",
        query: "q",
        limit: 1,
        perLibrary: 2,
      });

      expect(mockDocService.searchStore).toHaveBeenCalledWith("alpha", "1.0.0", "q", 2);
      expect(results.map((entry) => entry.url)).toEqual([
        "alpha-1",
        "alpha-2",
        "beta-1",
        "beta-2",
      ]);
    });

    it("keeps `limit` results of the merged list", async () => {
      (mockDocService.searchStore as Mock).mockImplementation(async (library: string) => [
        hit(`${library}-1`, { score: 1 }),
        hit(`${library}-2`, { score: 0.5 }),
      ]);

      const { results } = await searchTool.execute({
        library: "alpha,beta",
        query: "q",
        limit: 3,
      });

      expect(results).toHaveLength(3);
    });

    it("leaves out a library without a matching version and searches the rest", async () => {
      (mockDocService.findBestVersion as Mock).mockImplementation(
        async (library: string) => {
          if (library === "alpha") {
            throw new VersionNotFoundInStoreError("alpha", "2.x", ["1.0.0"]);
          }
          return { bestMatch: "2.1.0", hasUnversioned: false };
        },
      );
      (mockDocService.searchStore as Mock).mockResolvedValue([hit("b1")]);

      const { results } = await searchTool.execute({
        library: "alpha,beta",
        query: "q",
        version: "2.x",
      });

      expect(results.map((entry) => entry.library)).toEqual(["beta"]);
    });

    it("leaves out a library with nothing indexed yet and searches the rest", async () => {
      (mockDocService.findBestVersion as Mock).mockImplementation(
        async (library: string) => {
          if (library === "alpha") {
            throw new LibraryNotFoundInStoreError("alpha", []);
          }
          return { bestMatch: "2.1.0", hasUnversioned: false };
        },
      );
      (mockDocService.searchStore as Mock).mockResolvedValue([hit("b1")]);

      const { results } = await searchTool.execute({ library: "alpha,beta", query: "q" });

      expect(results.map((entry) => entry.library)).toEqual(["beta"]);
    });

    it("leaves out a library that a remote worker reports as not found", async () => {
      // What a remote worker's NOT_FOUND looks like after the tRPC client
      const notFound = Object.assign(
        new Error("Version 2.x for library alpha not found"),
        {
          data: { code: "NOT_FOUND" },
        },
      );
      (mockDocService.findBestVersion as Mock).mockImplementation(
        async (library: string) => {
          if (library === "alpha") {
            throw notFound;
          }
          return { bestMatch: "2.1.0", hasUnversioned: false };
        },
      );
      (mockDocService.searchStore as Mock).mockResolvedValue([hit("b1")]);

      const { results } = await searchTool.execute({
        library: "alpha,beta",
        query: "q",
        version: "2.x",
      });

      expect(results.map((entry) => entry.library)).toEqual(["beta"]);
    });

    it("keeps a remote failure that is not a missing library or version", async () => {
      const failure = Object.assign(new Error("Search index corrupted"), {
        data: { code: "INTERNAL_SERVER_ERROR" },
      });
      (mockDocService.findBestVersion as Mock).mockRejectedValue(failure);

      await expect(
        searchTool.execute({ library: "alpha,beta", query: "q" }),
      ).rejects.toBe(failure);
    });

    it("fails when no library has anything to search", async () => {
      (mockDocService.findBestVersion as Mock).mockRejectedValue(
        new LibraryNotFoundInStoreError("alpha", []),
      );

      await expect(
        searchTool.execute({ library: "alpha,beta", query: "q" }),
      ).rejects.toThrow("None of the 2 libraries has an indexed version.");
    });

    it("fails when no library has a matching version", async () => {
      (mockDocService.findBestVersion as Mock).mockRejectedValue(
        new VersionNotFoundInStoreError("alpha", "9.x", []),
      );

      await expect(
        searchTool.execute({ library: "alpha,beta", query: "q", version: "9.x" }),
      ).rejects.toThrow("None of the 2 libraries has a version matching '9.x'.");
    });

    it("keeps a store failure that is not a missing version", async () => {
      const failure = new Error("Search index corrupted");
      (mockDocService.searchStore as Mock).mockRejectedValue(failure);

      await expect(
        searchTool.execute({ library: "alpha,beta", query: "q" }),
      ).rejects.toBe(failure);
    });

    it("names a pattern that matches no library", async () => {
      await expect(
        searchTool.execute({ library: "@nuxt/*", query: "q" }),
      ).rejects.toThrow("No indexed library matches '@nuxt/*'.");
      expect(mockDocService.searchStore).not.toHaveBeenCalled();
    });

    it("refuses an exact match without a version across libraries", async () => {
      await expect(
        searchTool.execute({ library: "alpha,beta", query: "q", exactMatch: true }),
      ).rejects.toThrow("An exact match needs a version.");
    });

    it("rejects an empty library", async () => {
      await expect(searchTool.execute({ library: " ", query: "q" })).rejects.toThrow(
        "Library must be a non-empty string. Omit it to search every library.",
      );
    });

    it("rejects an invalid perLibrary", async () => {
      await expect(searchTool.execute({ ...baseOptions, perLibrary: 0 })).rejects.toThrow(
        "perLibrary must be a whole number between 1 and 100.",
      );
    });
  });
});
