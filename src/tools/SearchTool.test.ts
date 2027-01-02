import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "vitest";
import {
  TestMeterProvider,
  ThrowingMeterProvider,
} from "../observability/testMeterProvider";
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
});

describe("SearchTool metrics", () => {
  let mockDocService: Partial<DocumentManagementService>;
  let searchTool: SearchTool;
  let provider: TestMeterProvider;

  beforeEach(() => {
    vi.resetAllMocks();
    mockDocService = {
      validateLibraryExists: vi.fn(),
      findBestVersion: vi.fn(),
      searchStore: vi.fn(),
      listLibraries: vi.fn(),
    };
    searchTool = new SearchTool(mockDocService as DocumentManagementService);
    provider = new TestMeterProvider();
    provider.register();
  });

  afterEach(() => {
    provider.unregister();
  });

  const result: StoreSearchResult = {
    url: "http://example.com/a",
    content: "a",
    score: 1,
  };

  /** The attributes of the one search the counter saw. */
  function countedSearch() {
    const counted = provider.of("docs_mcp.search.requests");
    expect(counted).toHaveLength(1);
    return counted[0].attributes;
  }

  it("counts a search under the library and the version the store resolved", async () => {
    (mockDocService.findBestVersion as Mock).mockResolvedValue({
      bestMatch: "18.2.0",
      hasUnversioned: false,
    });
    (mockDocService.searchStore as Mock).mockResolvedValue([result, result]);

    // The caller's casing and padding, and a range instead of a version
    await searchTool.execute({ library: " React ", version: "18.x", query: "hooks" });

    expect(countedSearch()).toEqual({
      "docs_mcp.library": "react",
      "docs_mcp.version": "18.2.0",
      "docs_mcp.outcome": "ok",
    });
    expect(provider.sum("docs_mcp.search.results")).toBe(2);
    expect(provider.of("docs_mcp.search.duration")[0].attributes).toEqual({
      "docs_mcp.outcome": "ok",
    });
  });

  it("records an empty library for a library that does not exist, never the caller's text", async () => {
    (mockDocService.validateLibraryExists as Mock).mockRejectedValue(
      new LibraryNotFoundInStoreError("made-up-by-the-caller", []),
    );

    await expect(
      searchTool.execute({ library: "made-up-by-the-caller", query: "q" }),
    ).rejects.toThrow(LibraryNotFoundInStoreError);

    expect(countedSearch()).toEqual({
      "docs_mcp.library": "",
      "docs_mcp.version": "",
      "docs_mcp.outcome": "error",
    });
    expect(JSON.stringify(provider.measurements)).not.toContain("made-up-by-the-caller");
  });

  it("records an empty version for an exact search of an unknown version", async () => {
    (mockDocService.searchStore as Mock).mockResolvedValue([]);

    await searchTool.execute({
      library: "react",
      version: "no-such-version-typed-by-the-caller",
      query: "q",
      exactMatch: true,
    });

    expect(countedSearch()).toEqual({
      "docs_mcp.library": "react",
      "docs_mcp.version": "",
      "docs_mcp.outcome": "ok",
    });
    expect(JSON.stringify(provider.measurements)).not.toContain(
      "no-such-version-typed-by-the-caller",
    );
  });

  it("records the version of an exact search that found results", async () => {
    (mockDocService.searchStore as Mock).mockResolvedValue([result]);

    await searchTool.execute({
      library: "react",
      version: " 18.0.0 ",
      query: "q",
      exactMatch: true,
    });

    expect(countedSearch()).toEqual({
      "docs_mcp.library": "react",
      "docs_mcp.version": "18.0.0",
      "docs_mcp.outcome": "ok",
    });
  });

  it("counts an invalid request as a failed search without library or version", async () => {
    await expect(searchTool.execute({ library: "", query: "q" })).rejects.toThrow();

    expect(countedSearch()).toEqual({
      "docs_mcp.library": "",
      "docs_mcp.version": "",
      "docs_mcp.outcome": "error",
    });
  });

  it("carries no query text on any measurement", async () => {
    (mockDocService.findBestVersion as Mock).mockResolvedValue({
      bestMatch: "1.0.0",
      hasUnversioned: false,
    });
    (mockDocService.searchStore as Mock).mockResolvedValue([result]);

    await searchTool.execute({ library: "react", query: "a secret query string" });

    expect(JSON.stringify(provider.measurements)).not.toContain("secret");
  });

  it("returns the same results with a meter provider as without one", async () => {
    (mockDocService.findBestVersion as Mock).mockResolvedValue({
      bestMatch: "1.0.0",
      hasUnversioned: false,
    });
    (mockDocService.searchStore as Mock).mockResolvedValue([result]);
    const withProvider = await searchTool.execute({ library: "react", query: "q" });

    provider.unregister();
    const without = await searchTool.execute({ library: "react", query: "q" });

    expect(withProvider).toEqual(without);
  });

  it("returns the results and rethrows the original error although the meter throws", async () => {
    (mockDocService.findBestVersion as Mock).mockResolvedValue({
      bestMatch: "1.0.0",
      hasUnversioned: false,
    });
    (mockDocService.searchStore as Mock).mockResolvedValue([result]);
    const expected = await searchTool.execute({ library: "react", query: "q" });
    new ThrowingMeterProvider().register();

    await expect(searchTool.execute({ library: "react", query: "q" })).resolves.toEqual(
      expected,
    );
    await expect(searchTool.execute({ library: "", query: "q" })).rejects.toThrow(
      "Library name is required",
    );
  });
});
