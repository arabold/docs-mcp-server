import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { JsonDocumentSplitter } from "../../../splitter/JsonDocumentSplitter";
import { TreesitterSourceCodeSplitter } from "../../../splitter/treesitter/TreesitterSourceCodeSplitter";
import type { Chunk } from "../../../splitter/types";
import { type AppConfig, loadConfig } from "../../../utils/config";
import { DocumentStore } from "../../DocumentStore";
import type { DbPageChunk } from "../../types";
import { HierarchicalAssemblyStrategy } from "./HierarchicalAssemblyStrategy";

const LIBRARY = "hierarchical-lib";
const VERSION = "1.0.0";

/** Collapses whitespace, so expectations do not depend on which chunk carries a line break. */
function squash(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** Builds a source code chunk for a layout the splitter only produces for large files. */
function chunk(content: string, path: string[], structural = false): Chunk {
  return {
    content,
    section: { path, level: path.length },
    types: structural ? ["code", "structural"] : ["code"],
  };
}

/**
 * Integration tests for selecting the chunks around matches in source code and JSON,
 * run on real splitter output in a real in-memory store.
 */
describe("HierarchicalAssemblyStrategy", () => {
  let config: AppConfig;
  let store: DocumentStore;
  let strategy: HierarchicalAssemblyStrategy;

  beforeEach(async () => {
    config = loadConfig();
    config.app.embeddingModel = ""; // FTS-only: no external credentials required
    store = new DocumentStore(":memory:", config);
    await store.initialize();
    strategy = new HierarchicalAssemblyStrategy(config);
  });

  afterEach(async () => {
    await store.shutdown();
  });

  /** Stores one page of chunks and returns them as stored, in document order. */
  async function storePage(
    url: string,
    contentType: string,
    chunks: Chunk[],
  ): Promise<DbPageChunk[]> {
    await store.addDocuments(LIBRARY, VERSION, 0, {
      url,
      title: url,
      sourceContentType: contentType,
      contentType,
      textContent: "",
      chunks,
      links: [],
      errors: [],
    });
    return store.findChunksByUrl(LIBRARY, VERSION, url);
  }

  /** Returns the text reassembled around the chunks that contain the given texts. */
  async function assemble(chunks: DbPageChunk[], texts: string[]): Promise<string> {
    const matches = texts.map((text) => {
      const match = chunks.find((stored) => stored.content.includes(text));
      if (!match) throw new Error(`No chunk contains ${text}`);
      return match;
    });
    const result = await strategy.selectChunks(LIBRARY, VERSION, matches, store);
    return squash(strategy.assembleContent(result));
  }

  it("rebuilds the structures around matches in source code", async () => {
    const source = `export namespace Accounts {
  export class First {
    a() {}
  }

  console.log("between");

  export class UserService {
    getUser() {}
    createUser() {}
    private cache = new Map();
    deleteUser() {}
  }

  export const other = 1;
}

export function migrate() {}

console.log("done");
`;
    const splitter = new TreesitterSourceCodeSplitter(config.splitter);
    const chunks = await storePage(
      "Accounts.ts",
      "text/typescript",
      await splitter.splitText(source, "text/typescript"),
    );
    const userService =
      "export namespace Accounts { export class UserService { getUser() {} createUser() {} private cache = new Map(); deleteUser() {} } }";

    const cases: [label: string, matches: string[], expected: string][] = [
      // The field between the methods carries the class path, and the statement
      // and class before it share the namespace path; neither may hide the class
      [
        "a method brings its whole class and the namespace boundaries",
        ["deleteUser"],
        userService,
      ],
      ["a class declaration brings the same class", ["class UserService"], userService],
      ["code at the page root comes back alone", ['"done"'], 'console.log("done");'],
      [
        "several matches in a class leave out its other methods",
        ["getUser", "deleteUser"],
        "export namespace Accounts { export class UserService { getUser() {} private cache = new Map(); deleteUser() {} } }",
      ],
      [
        "matches without a common path each keep their own scopes",
        ["a() {}", '"done"'],
        'export namespace Accounts { export class First { a() {} } } console.log("done");',
      ],
      [
        "a field keeps its class's declaration but not the class's methods",
        ["private cache", "function migrate"],
        "export namespace Accounts { export class UserService { private cache = new Map(); } } export function migrate() {}",
      ],
    ];

    for (const [label, matches, expected] of cases) {
      expect.soft(await assemble(chunks, matches), label).toBe(expected);
    }
  });

  describe("Go", () => {
    const source = `package shop

// Till is a cash register.
type Till struct {
	// Cash in cents.
	Cash int64
	Open bool
}

// Add puts money in the till.
func (t *Till) Add(cents int64) {
	t.Cash += cents
}

// Clear empties the till.
func (t *Till) Clear() {
	t.Cash = 0
}
`;
    let chunks: DbPageChunk[];

    beforeEach(async () => {
      const splitter = new TreesitterSourceCodeSplitter(config.splitter);
      chunks = await storePage(
        "till.go",
        "text/x-go",
        await splitter.splitText(source, "text/x-go"),
      );
    });

    it("returns a method alone for a match inside it", async () => {
      expect(await assemble(chunks, ["t.Cash = 0"])).toBe(
        squash(`// Clear empties the till.
func (t *Till) Clear() {
	t.Cash = 0
}`),
      );
    });

    it("returns the whole type declaration for a match in a struct field", async () => {
      expect(await assemble(chunks, ["Cash int64"])).toBe(
        squash(`// Till is a cash register.
type Till struct {
	// Cash in cents.
	Cash int64
	Open bool
}`),
      );
    });
  });

  describe("Java", () => {
    const source = `public class Shop {
  /** Number of shops. */
  static int count;

  void open() {}

  /**
   * A cash register.
   */
  static class Till {
    /** Cash in cents. */
    long cash;

    void add(long cents) {}

    void clear() {}
  }

  void close() {}
}
`;
    let chunks: DbPageChunk[];

    beforeEach(async () => {
      const splitter = new TreesitterSourceCodeSplitter(config.splitter);
      chunks = await storePage(
        "Shop.java",
        "text/x-java-source",
        await splitter.splitText(source, "text/x-java-source"),
      );
    });

    it("rebuilds the whole class around a match in a top-level class", async () => {
      expect(await assemble(chunks, ["void close"])).toBe(squash(source));
    });

    it("rebuilds a nested class inside the opening and closing of its outer class", async () => {
      expect(await assemble(chunks, ["void clear"])).toBe(
        squash(`public class Shop {
  /** Number of shops. */
  static int count;

  /**
   * A cash register.
   */
  static class Till {
    /** Cash in cents. */
    long cash;

    void add(long cents) {}

    void clear() {}
  }
}`),
      );
    });

    it("rebuilds the same classes around a match in a class Javadoc, field or constant", async () => {
      const shop = squash(source);
      const till = await assemble(chunks, ["void clear"]);

      const cases: [match: string, expected: string][] = [
        ["Number of shops", shop],
        ["static int count", shop],
        ["A cash register", till],
        ["Cash in cents", till],
        ["long cash", till],
      ];
      for (const [match, expected] of cases) {
        expect.soft(await assemble(chunks, [match]), match).toBe(expected);
      }
    });

    it("finds the Javadoc and fields of classes by search", async () => {
      const cases: [query: string, text: string][] = [
        ["shops", "Number of shops."],
        ["count", "static int count;"],
        ["register", "A cash register."],
        ["cents", "Cash in cents."],
      ];
      for (const [query, text] of cases) {
        const found = await store.findByContent(LIBRARY, VERSION, query, 10);
        expect
          .soft(
            found.some((chunk) => chunk.content.includes(text)),
            query,
          )
          .toBe(true);
      }
    });
  });

  describe("Java nested type behind a one-line Javadoc", () => {
    const source = `public class Outer {
  void first() {}

  /** Builder for Outer instances. */
  static final class Builder {
    int retries = 3;

    Builder retries(int r) { return this; }
  }

  void last() {}
}
`;

    it("rebuilds the nested type inside the opening and closing of its outer class", async () => {
      const splitter = new TreesitterSourceCodeSplitter(config.splitter);
      const chunks = await storePage(
        "Outer.java",
        "text/x-java-source",
        await splitter.splitText(source, "text/x-java-source"),
      );

      expect(await assemble(chunks, ["Builder retries"])).toBe(
        squash(`public class Outer {
  /** Builder for Outer instances. */
  static final class Builder {
    int retries = 3;

    Builder retries(int r) { return this; }
  }
}`),
      );
    });
  });

  describe("TypeScript", () => {
    const source = `export namespace Shop {
  /** Number of shops. */
  export const count = 1;

  export function open() {}

  /** A cash register. */
  export class Till {
    /** Cash in cents. */
    cash = 0;

    add(cents: number) {}

    clear() {}
  }

  export function close() {}
}
`;
    let chunks: DbPageChunk[];

    beforeEach(async () => {
      const splitter = new TreesitterSourceCodeSplitter(config.splitter);
      chunks = await storePage(
        "shop.ts",
        "text/typescript",
        await splitter.splitText(source, "text/typescript"),
      );
    });

    it("rebuilds the whole namespace around a match in a top-level namespace", async () => {
      expect(await assemble(chunks, ["export function close"])).toBe(squash(source));
    });

    it("rebuilds a nested class inside the opening and closing of its namespace", async () => {
      expect(await assemble(chunks, ["clear()"])).toBe(
        squash(`export namespace Shop {
  /** Number of shops. */

  /** A cash register. */
  export class Till {
    /** Cash in cents. */
    cash = 0;

    add(cents: number) {}

    clear() {}
  }
}`),
      );
    });

    it("rebuilds the same classes around a match in a class doc comment or field", async () => {
      const shop = squash(source);
      const till = await assemble(chunks, ["clear()"]);

      const cases: [match: string, expected: string][] = [
        ["Number of shops", shop],
        ["A cash register", till],
        ["Cash in cents", till],
        ["cash = 0", till],
      ];
      for (const [match, expected] of cases) {
        expect.soft(await assemble(chunks, [match]), match).toBe(expected);
      }
    });

    it("finds the doc comments and fields of classes by search", async () => {
      for (const [query, text] of [
        ["shops", "Number of shops."],
        ["register", "A cash register."],
        ["cents", "Cash in cents."],
      ]) {
        const found = await store.findByContent(LIBRARY, VERSION, query, 10);
        expect
          .soft(
            found.some((chunk) => chunk.content.includes(text)),
            query,
          )
          .toBe(true);
      }
    });
  });

  describe("Python", () => {
    const source = `class Shop:
    """Number of shops."""

    count = 1

    def open(self):
        pass

    class Till:
        """A cash register."""

        cash = 0

        def add(self, cents):
            pass

        def clear(self):
            pass

    def close(self):
        pass
`;
    let chunks: DbPageChunk[];

    beforeEach(async () => {
      const splitter = new TreesitterSourceCodeSplitter(config.splitter);
      chunks = await storePage(
        "shop.py",
        "text/x-python",
        await splitter.splitText(source, "text/x-python"),
      );
    });

    it("rebuilds the whole class around a match in a top-level class", async () => {
      expect(await assemble(chunks, ["def close"])).toBe(squash(source));
    });

    it("rebuilds a nested class inside the opening and closing of its outer class", async () => {
      expect(await assemble(chunks, ["def clear"])).toBe(
        squash(`class Shop:
    """Number of shops."""

    count = 1

    class Till:
        """A cash register."""

        cash = 0

        def add(self, cents):
            pass

        def clear(self):
            pass
`),
      );
    });

    it("rebuilds the same classes around a match in a class docstring or field", async () => {
      const shop = squash(source);
      const till = await assemble(chunks, ["def clear"]);

      const cases: [match: string, expected: string][] = [
        ["Number of shops", shop],
        ["count = 1", shop],
        ["A cash register", till],
        ["cash = 0", till],
      ];
      for (const [match, expected] of cases) {
        expect.soft(await assemble(chunks, [match]), match).toBe(expected);
      }
    });

    it("rebuilds decorated classes with their decorators, nested ones inside their outer class", async () => {
      const decorated = `# Registry of shops.
@dataclass
class Shop:
    count = 1

    @dataclass(frozen=True)
    @final
    class Till:
        cash = 0

        @property
        def total(self):
            return self.cash

    def close(self):
        pass
`;
      const splitter = new TreesitterSourceCodeSplitter(config.splitter);
      const decoratedChunks = await storePage(
        "decorated.py",
        "text/x-python",
        await splitter.splitText(decorated, "text/x-python"),
      );

      // A top-level class is rebuilt whole, with its comment and decorator
      expect(await assemble(decoratedChunks, ["def close"])).toBe(squash(decorated));
      // A nested class comes back inside its outer class, with its stacked decorators
      expect(await assemble(decoratedChunks, ["def total"])).toBe(
        squash(`# Registry of shops.
@dataclass
class Shop:
    count = 1

    @dataclass(frozen=True)
    @final
    class Till:
        cash = 0

        @property
        def total(self):
            return self.cash
`),
      );
      // A match in a decorator is a match in its class
      expect(await assemble(decoratedChunks, ["@final"])).toBe(
        await assemble(decoratedChunks, ["def total"]),
      );
    });

    it("finds the docstrings and fields of classes by search", async () => {
      for (const [query, text] of [
        ["shops", "Number of shops."],
        ["register", "A cash register."],
        ["cash", "cash = 0"],
      ]) {
        const found = await store.findByContent(LIBRARY, VERSION, query, 10);
        expect
          .soft(
            found.some((chunk) => chunk.content.includes(text)),
            query,
          )
          .toBe(true);
      }
    });
  });

  it("rebuilds the object or array around matches in JSON instead of the whole document", async () => {
    const document = {
      name: "demo",
      server: { host: "localhost", timeout: 30 },
      users: [{ name: "Alice" }],
      // Nested past splitter.json.maxNestingDepth, so "deep" is stored as serialized text
      nested: { b: { c: { d: { sibling: 1, deep: { x: 1 }, other: 2 } } } },
      target: {},
      list: [],
    };
    // A tiny preferred size keeps every key, bracket and member in its own chunk
    const splitter = new JsonDocumentSplitter(
      { ...config.splitter, preferredChunkSize: 10 },
      { preserveFormatting: true },
    );
    const chunks = await storePage(
      "config.json",
      "application/json",
      await splitter.splitText(JSON.stringify(document, null, 2)),
    );
    const server = '{ "server": { "host": "localhost", "timeout": 30 },}';
    const deep = '{ "nested": { "b": { "c": { "d": { "deep": { "x": 1 }, } } } },}';

    // A comma that separated the selection from a left-out sibling stays in place
    const cases: [label: string, match: string, expected: string][] = [
      ["a value brings the object that contains it", '"timeout"', server],
      ["a key brings the object it opens", '"server"', server],
      ["a key brings an empty object", '"target"', '{ "target": {},}'],
      ["a key brings an empty array", '"list"', '{ "list": []}'],
      ["a key brings an object the splitter stored as text", '"deep"', deep],
      ["a value inside an object stored as text brings that object", '"x": 1', deep],
    ];

    for (const [label, match, expected] of cases) {
      expect.soft(await assemble(chunks, [match]), label).toBe(expected);
    }
  });

  it("rebuilds the structure around matches in size-merged JSON chunks", async () => {
    const note = (letter: string) => letter.repeat(60);
    const document = {
      name: "demo",
      small: { a: 1, b: 2 },
      big: {
        first: { id: 1, note: note("x") },
        c: 3,
        d: 4,
        second: { id: 2, note: note("y") },
        e: 5,
        f: 6,
      },
    };
    const splitter = new JsonDocumentSplitter(
      { ...config.splitter, preferredChunkSize: 100 },
      { preserveFormatting: true },
    );
    const chunks = await storePage(
      "merged.json",
      "application/json",
      await splitter.splitText(JSON.stringify(document, null, 2)),
    );
    const second = `"second": { "id": 2, "note": "${note("y")}" }`;

    // A run of members carries the path of its object. It comes back with that object's
    // key, brackets and closing line, and with the brackets of the objects around it, but
    // not with the other runs or members next to it
    const cases: [label: string, matches: string[], expected: string][] = [
      [
        "a run at the root comes back inside the document's brackets",
        ['"small"'],
        '{ "name": "demo", "small": { "a": 1, "b": 2 },}',
      ],
      [
        "a merged run brings the brackets of the object that holds it",
        ['"d": 4'],
        '{ "big": { "c": 3, "d": 4, }}',
      ],
      [
        "a member too big to merge brings its own object",
        ['"id": 2'],
        `{ "big": { ${second}, }}`,
      ],
      [
        "matches in two runs of one object keep that object's brackets",
        ['"c": 3', '"e": 5'],
        '{ "big": { "c": 3, "d": 4, "e": 5, "f": 6 }}',
      ],
    ];

    for (const [label, matches, expected] of cases) {
      expect.soft(await assemble(chunks, matches), label).toBe(expected);
    }
  });

  describe("a map of small objects", () => {
    /** A template-like document: a map of 40 small objects, with a property before it. */
    const template = {
      version: "2010-09-09",
      resources: Object.fromEntries(
        Array.from({ length: 40 }, (_, i) => [
          `R${i}`,
          { type: "bucket", properties: { name: `bucket-${i}`, versioned: true } },
        ]),
      ),
    };

    /** Stores the template split with the given preferred size and returns its chunks. */
    async function storeTemplate(preferredChunkSize: number): Promise<DbPageChunk[]> {
      const splitter = new JsonDocumentSplitter(
        { ...config.splitter, preferredChunkSize },
        { preserveFormatting: true },
      );
      return storePage(
        `template-${preferredChunkSize}.json`,
        "application/json",
        await splitter.splitText(JSON.stringify(template, null, 2)),
      );
    }

    /** Returns the chunk that holds the text, to check which layout a test runs on. */
    function holding(chunks: DbPageChunk[], text: string): DbPageChunk {
      const found = chunks.find((stored) => stored.content.includes(text));
      if (!found) throw new Error(`No chunk contains ${text}`);
      return found;
    }

    it("brings a matched run with the map's brackets, not the whole map", async () => {
      const chunks = await storeTemplate(config.splitter.preferredChunkSize);
      const run = holding(chunks, '"bucket-20"');
      expect(run.metadata.path).toEqual(["root", "resources"]);
      expect(run.content).not.toContain('"bucket-0"');

      const result = await assemble(chunks, ['"bucket-20"']);

      expect(result).toBe(squash(`{ "resources": { ${run.content} }}`));
      expect(result.length).toBeLessThan(2 * config.splitter.preferredChunkSize);
    });

    it("brings only the runs of several matches in the map", async () => {
      const chunks = await storeTemplate(config.splitter.preferredChunkSize);
      const first = holding(chunks, '"bucket-5"');
      const second = holding(chunks, '"bucket-30"');
      expect(first.id).not.toBe(second.id);

      const result = await assemble(chunks, ['"bucket-5"', '"bucket-30"']);

      expect(result).toBe(
        squash(`{ "resources": { ${first.content} ${second.content} }}`),
      );
    });

    it("brings a member that stays in its own chunk alone inside the map's brackets", async () => {
      // No two members fit in one chunk, so each stays at its own path
      const chunks = await storeTemplate(150);
      const member = holding(chunks, '"bucket-20"');
      expect(member.metadata.path).toEqual(["root", "resources", "R20"]);

      const result = await assemble(chunks, ['"bucket-20"']);

      expect(result).toBe(squash(`{ "resources": { ${member.content} }}`));
    });
  });

  it("brings a property that the splitter kept in one chunk with its key", async () => {
    const document = {
      one: { alpha: "a".repeat(20), n: 1 },
      two: { beta: "b".repeat(20), n: 2 },
      three: { gamma: "c".repeat(20), n: 3 },
    };
    // Each property fits in one chunk, but two of them do not
    const splitter = new JsonDocumentSplitter(
      { ...config.splitter, preferredChunkSize: 100 },
      { preserveFormatting: true },
    );
    const chunks = await storePage(
      "properties.json",
      "application/json",
      await splitter.splitText(JSON.stringify(document, null, 2)),
    );
    expect(chunks.find((c) => c.content.includes('"two"'))?.content).toMatch(
      /^ {2}"two": \{\n/,
    );

    expect(await assemble(chunks, ['"beta"'])).toBe(
      `{ "two": { "beta": "${"b".repeat(20)}", "n": 2 },}`,
    );
  });

  it("skips a level that has no chunk of its own", async () => {
    const chunks = await storePage("Gap.ts", "text/typescript", [
      chunk("namespace UserManagement {\n", ["UserManagement"], true),
      // No chunk carries ["UserManagement", "UserService"]
      chunk("  getUserById() {}\n", ["UserManagement", "UserService", "getUserById"]),
      chunk("}\n", ["UserManagement"]),
    ]);

    expect(await assemble(chunks, ["getUserById"])).toBe(
      "namespace UserManagement { getUserById() {} }",
    );
  });

  it("promotes a match with no structural ancestor to its top-level element", async () => {
    // How the splitter breaks up a top-level function too large for one chunk
    const chunks = await storePage("migrate.ts", "text/typescript", [
      chunk("export function applyMigrations() {\n", ["applyMigrations"]),
      chunk("  run(() => migrate());\n", ["applyMigrations", "<anonymous_arrow>"]),
      chunk("}\n", ["applyMigrations"]),
      chunk("export const after = 1;\n", ["after"]),
    ]);

    expect(await assemble(chunks, ["migrate()"])).toBe(
      "export function applyMigrations() { run(() => migrate()); }",
    );
  });
});
