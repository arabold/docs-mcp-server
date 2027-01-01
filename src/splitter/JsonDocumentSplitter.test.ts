import { describe, expect, it } from "vitest";
import { defaults } from "../utils/config";
import {
  JsonDocumentSplitter,
  type JsonDocumentSplitterOptions,
} from "./JsonDocumentSplitter";
import type { Chunk, SplitterConfig } from "./types";

describe("JsonDocumentSplitter", () => {
  const mockConfig: SplitterConfig = {
    minChunkSize: defaults.splitter.minChunkSize,
    preferredChunkSize: defaults.splitter.preferredChunkSize,
    maxChunkSize: defaults.splitter.maxChunkSize,
    json: {
      maxNestingDepth: defaults.splitter.json.maxNestingDepth,
      maxChunks: defaults.splitter.json.maxChunks,
    },
  };
  const splitter = new JsonDocumentSplitter(mockConfig);

  // A preferred size of 1 character lets no node fit, so every structural token is its own chunk
  const tokenConfig: SplitterConfig = { ...mockConfig, preferredChunkSize: 1 };
  const tokenSplitter = new JsonDocumentSplitter(tokenConfig);

  /** Each chunk as `[content, path]`, with a check that every level equals its path length. */
  const shape = (chunks: Chunk[]) => {
    for (const chunk of chunks) {
      expect(chunk.section.level).toBe(chunk.section.path.length);
    }
    return chunks.map((c) => [c.content, c.section.path]);
  };

  describe("concatenation-friendly chunking", () => {
    it("creates building-block chunks that concatenate to valid JSON", async () => {
      const content = '{"first": "value1", "second": "value2", "third": "value3"}';
      const chunks = await tokenSplitter.splitText(content);

      expect(JSON.parse(chunks.map((c) => c.content).join("\n"))).toEqual(
        JSON.parse(content),
      );
      // Braces get their own chunks; every property but the last ends with a comma.
      expect(chunks.map((c) => c.content)).toEqual([
        "{",
        '  "first": "value1",',
        '  "second": "value2",',
        '  "third": "value3"',
        "}",
      ]);
    });
  });

  describe("nested structure handling", () => {
    it("indents nested objects and gives each property its full path", async () => {
      const content =
        '{"config": {"debug": true, "port": 8080, "db": {"host": "localhost"}}}';
      const chunks = await tokenSplitter.splitText(content);

      expect(JSON.parse(chunks.map((c) => c.content).join("\n"))).toEqual(
        JSON.parse(content),
      );
      expect(shape(chunks)).toEqual([
        ["{", ["root"]],
        ['  "config": ', ["root", "config"]],
        ["  {", ["root", "config"]],
        ['    "debug": true,', ["root", "config", "debug"]],
        ['    "port": 8080,', ["root", "config", "port"]],
        ['    "db": ', ["root", "config", "db"]],
        ["    {", ["root", "config", "db"]],
        ['      "host": "localhost"', ["root", "config", "db", "host"]],
        ["    }", ["root", "config", "db"]],
        ["  }", ["root", "config"]],
        ["}", ["root"]],
      ]);
    });

    it("gives array items an index path segment", async () => {
      const content =
        '{"items": [1, 2, 3], "users": [{"name": "Alice", "age": 30}, {"name": "Bob"}]}';
      const chunks = await tokenSplitter.splitText(content);

      expect(JSON.parse(chunks.map((c) => c.content).join("\n"))).toEqual(
        JSON.parse(content),
      );
      expect(shape(chunks)).toEqual([
        ["{", ["root"]],
        ['  "items": ', ["root", "items"]],
        ["  [", ["root", "items"]],
        ["    1,", ["root", "items", "[0]"]],
        ["    2,", ["root", "items", "[1]"]],
        ["    3", ["root", "items", "[2]"]],
        ["  ],", ["root", "items"]],
        ['  "users": ', ["root", "users"]],
        ["  [", ["root", "users"]],
        ["    {", ["root", "users", "[0]"]],
        ['      "name": "Alice",', ["root", "users", "[0]", "name"]],
        ['      "age": 30', ["root", "users", "[0]", "age"]],
        ["    },", ["root", "users", "[0]"]],
        ["    {", ["root", "users", "[1]"]],
        ['      "name": "Bob"', ["root", "users", "[1]", "name"]],
        ["    }", ["root", "users", "[1]"]],
        ["  ]", ["root", "users"]],
        ["}", ["root"]],
      ]);
    });
  });

  describe("edge cases", () => {
    it("should handle invalid JSON gracefully", async () => {
      const content = '{"invalid": json}';
      const chunks = await splitter.splitText(content);

      expect(chunks).toHaveLength(1);
      expect(chunks[0].section.path).toEqual(["invalid-json"]);
      expect(chunks[0].content).toBe(content);
    });

    it("cuts invalid JSON into full chunks that join back to the content", async () => {
      const valid = JSON.stringify({
        items: Array.from({ length: 3000 }, (_, i) => ({ id: i, name: `item ${i}` })),
      });
      // A JSONC file of about 8,000 characters: comments, blank lines and a closing bracket
      // alone after a blank line
      const jsonc = `[\n${Array.from({ length: 80 }, (_, i) => `  // entry ${i}\n  { "id": ${i}, "name": "${"n".repeat(60)}" },`).join("\n\n")}\n\n]\n`;
      const cases: Array<[label: string, content: string]> = [
        ["truncated end", valid.slice(0, 60_000)],
        [
          "stray character in the middle",
          `${valid.slice(0, 30_000)}@${valid.slice(30_000, 60_000)}`,
        ],
        ["unclosed string", `{"a":"${"word ".repeat(12_000)}`],
        ["unclosed string without spaces", `{"a":"${"w".repeat(12_000)}`],
        ["JSONC with blank lines and a short tail", jsonc],
        [
          "JSONC with a closing brace alone",
          `{\n  // a\n\n  "a": ${"1,".repeat(4000)}\n\n}`,
        ],
      ];

      for (const [label, content] of cases) {
        const chunks = await splitter.splitText(content);
        const sizes = chunks.map((c) => c.content.length);

        for (const chunk of chunks) {
          expect.soft(chunk.content.trim(), label).not.toBe("");
          expect.soft(chunk.types, label).toEqual(["code"]);
          expect.soft(chunk.section, label).toEqual({ level: 1, path: ["invalid-json"] });
        }
        expect
          .soft(Math.max(...sizes), label)
          .toBeLessThanOrEqual(mockConfig.maxChunkSize);
        // Chunks are filled up to the preferred size: only the last one may be small
        expect
          .soft(Math.min(...sizes.slice(0, -1)), label)
          .toBeGreaterThan(mockConfig.preferredChunkSize / 2);
        expect.soft(chunks.map((c) => c.content).join(""), label).toBe(content.trim());
      }
    });

    it("returns no chunks for empty content", async () => {
      expect(await splitter.splitText("  \n")).toEqual([]);
    });

    it("cuts a very long object key within maxChunkSize and joins back to the document", async () => {
      const longKey = "k".repeat(60_000);
      const cases: Array<[label: string, document: unknown]> = [
        ["key of an object value", { [longKey]: { a: 1 } }],
        ["key of a primitive value", { [longKey]: 1, next: 2 }],
        ["key of an object value in an array", [{ [longKey]: { a: 1 } }, 2]],
        ["key of a large object value", { [longKey]: { items: "v ".repeat(4000) } }],
        ["key with spaces", { [`${"key ".repeat(15_000)}`]: { a: 1 } }],
        ["key below the depth limit", { a: { b: { c: [{ [longKey]: [1, 2] }] } } }],
      ];

      for (const [label, document] of cases) {
        const chunks = await splitter.splitText(JSON.stringify(document));

        for (const chunk of chunks) {
          expect.soft(chunk.content.trim(), label).not.toBe("");
          expect.soft(chunk.section.level, label).toBe(chunk.section.path.length);
          expect
            .soft(chunk.content.length, label)
            .toBeLessThanOrEqual(mockConfig.maxChunkSize);
        }
        expect
          .soft(JSON.parse(chunks.map((c) => c.content).join("")), label)
          .toEqual(document);
      }
    });

    it("keeps a long value within maxChunkSize plus its indentation and comma", async () => {
      // As on #682: a chunk may end one character over for the comma, and the indentation of the
      // first piece of an array item counts as well. The bound does not grow with the value.
      const value = "word ".repeat(12_000);
      const cases: Array<[label: string, document: unknown]> = [
        ["array item", [value, 1]],
        ["property", { a: value, b: 1 }],
        [
          "value below the depth limit",
          { a: { b: { c: { d: { e: { f: [value, 1] } } } } } },
        ],
      ];

      for (const [label, document] of cases) {
        const chunks = await splitter.splitText(JSON.stringify(document));

        for (const chunk of chunks) {
          expect.soft(chunk.content.trim(), label).not.toBe("");
          expect
            .soft(chunk.content.length, label)
            .toBeLessThanOrEqual(mockConfig.maxChunkSize + 1 + 2 * 6);
        }
        expect
          .soft(JSON.parse(chunks.map((c) => c.content).join("")), label)
          .toEqual(document);
      }
    });

    it("round-trips empty containers and null values", async () => {
      const cases: Array<[label: string, content: string]> = [
        ["empty object", "{}"],
        ["empty array", "[]"],
        ["null value", '{"nullable": null}'],
      ];

      for (const [label, content] of cases) {
        const chunks = await splitter.splitText(content);
        expect.soft(chunks.length, `${label}: chunks`).toBeGreaterThan(0);
        expect
          .soft(JSON.parse(chunks.map((c) => c.content).join("\n")), label)
          .toEqual(JSON.parse(content));
      }
    });
  });

  describe("indentation preservation", () => {
    it("should respect preserveFormatting option", async () => {
      const splitterNoFormat = new JsonDocumentSplitter(mockConfig, {
        preserveFormatting: false,
      });
      const content = '{"test": "value"}';
      const chunks = await splitterNoFormat.splitText(content);

      // With formatting disabled, should have minimal whitespace
      const hasIndentation = chunks.some((c) => c.content.startsWith("  "));
      expect(hasIndentation).toBe(false);
    });
  });

  describe("chunk size limits", () => {
    it("keeps every chunk within maxChunkSize for oversized values", async () => {
      const nest = (depth: number, leaf: Record<string, unknown>) => {
        let value: Record<string, unknown> = leaf;
        for (let i = depth; i >= 1; i--) value = { [`level${i}`]: value };
        return value;
      };
      const cases: Array<
        [label: string, json: unknown, maxDepth: number | undefined, minChunks: number]
      > = [
        [
          "large value deep in an object",
          nest(6, { largeData: "x".repeat(6000) }),
          undefined,
          1,
        ],
        [
          "very large value past maxDepth",
          nest(6, { hugeData: "y".repeat(15000), moreData: "additional data" }),
          3,
          2,
        ],
        [
          "array of large values past maxDepth",
          nest(3, { level4: ["z".repeat(6000), "z".repeat(6000), "z".repeat(6000)] }),
          3,
          1,
        ],
        [
          "oversized primitive property before maxDepth",
          { level1: { largeProp: "x".repeat(6000), smallProp: "ok" } },
          3,
          5,
        ],
        [
          "oversized primitive array item before maxDepth",
          { level1: { items: ["y".repeat(6000), "small"] } },
          3,
          6,
        ],
      ];

      for (const [label, json, maxDepth, minChunks] of cases) {
        const limited = new JsonDocumentSplitter(mockConfig, { maxDepth });
        const chunks = await limited.splitText(JSON.stringify(json, null, 2));
        expect.soft(chunks.length, `${label}: chunks`).toBeGreaterThanOrEqual(minChunks);
        for (const chunk of chunks) {
          expect
            .soft(chunk.content.length, `${label}: chunk size`)
            .toBeLessThanOrEqual(defaults.splitter.maxChunkSize);
        }
      }
    });
  });

  describe("depth limiting", () => {
    it("stops chunking at maxDepth and serializes the rest as text", async () => {
      const cases: Array<[label: string, json: unknown, serialized: string[]]> = [
        [
          "object",
          {
            level1: {
              level2: {
                level3: {
                  level4: {
                    level5: {
                      level6: { deepValue: "this should be serialized as text" },
                    },
                  },
                },
              },
            },
          },
          ["level4", "level5", "level6", "deepValue"],
        ],
        [
          "array",
          {
            level1: [{ level2: [{ level3: [{ level4: [{ level5: "deep value" }] }] }] }],
          },
          ["level4", "level5"],
        ],
      ];

      for (const [label, json, serialized] of cases) {
        const limited = new JsonDocumentSplitter(tokenConfig, { maxDepth: 3 });
        const chunks = await limited.splitText(JSON.stringify(json, null, 2));

        // Paths stop near maxDepth, allowing for the structure chunks around a value.
        const maxPathDepth = Math.max(...chunks.map((c) => c.section.path.length));
        expect.soft(maxPathDepth, `${label}: path depth`).toBeLessThanOrEqual(5);
        expect
          .soft(
            chunks.some((c) => serialized.every((key) => c.content.includes(key))),
            `${label}: one chunk holds the serialized rest`,
          )
          .toBe(true);
        expect
          .soft(
            JSON.parse(chunks.map((c) => c.content).join("\n")),
            `${label}: round trip`,
          )
          .toEqual(json);
      }
    });

    it("should use default maxDepth when not specified", async () => {
      // Create JSON with depth exceeding the default
      let deepJson: Record<string, unknown> = { value: "leaf" };
      for (let i = 0; i < defaults.splitter.json.maxNestingDepth + 3; i++) {
        deepJson = { [`level${i}`]: deepJson };
      }

      const splitter = new JsonDocumentSplitter(tokenConfig);
      const chunks = await splitter.splitText(JSON.stringify(deepJson, null, 2));

      // Should have chunks but not excessive amounts
      expect(chunks.length).toBeGreaterThan(0);
      expect(chunks.length).toBeLessThan(100); // Reasonable upper bound

      // Verify concatenation produces valid JSON
      const concatenated = chunks.map((c) => c.content).join("\n");
      const parsed = JSON.parse(concatenated);
      expect(parsed).toEqual(deepJson);
    });

    it("should not serialize primitives and shallow structures as text", async () => {
      const shallowJson = {
        level1: {
          level2: {
            value: "normal value",
            number: 42,
            bool: true,
          },
        },
      };

      const splitter = new JsonDocumentSplitter(tokenConfig, { maxDepth: 5 });
      const chunks = await splitter.splitText(JSON.stringify(shallowJson, null, 2));

      // All value chunks should be individual, not serialized together
      const valueChunk = chunks.find((c) =>
        c.content.includes('"value": "normal value"'),
      );
      expect(valueChunk).toBeDefined();
      expect(valueChunk?.content).not.toContain("number");
      expect(valueChunk?.content).not.toContain("bool");

      // Every chunk stays small and keeps its place in the structure.
      for (const chunk of chunks) {
        expect(chunk.content.length).toBeLessThan(200);
        expect(chunk.section.level).toBeGreaterThan(0);
      }
    });
  });

  describe("chunk count limiting", () => {
    it("should fall back to text splitting when maxChunks is exceeded", async () => {
      // Create a JSON with many properties that will exceed the limit
      const largeJson: Record<string, unknown> = {};
      for (let i = 0; i < 100; i++) {
        largeJson[`property${i}`] = {
          subProperty1: `value${i}a`,
          subProperty2: `value${i}b`,
          subProperty3: `value${i}c`,
        };
      }

      const splitter = new JsonDocumentSplitter(tokenConfig, { maxChunks: 50 });
      const chunks = await splitter.splitText(JSON.stringify(largeJson, null, 2));

      // Should fall back to text splitting, resulting in fewer chunks
      expect(chunks.length).toBeLessThanOrEqual(100); // Much less than the ~600+ it would create

      // Verify the chunks don't have the fine-grained JSON structure
      // Text splitter uses level 0 and empty path
      const hasTextSplitterChunks = chunks.some(
        (c) => c.section.level === 0 && c.section.path.length === 0,
      );
      expect(hasTextSplitterChunks).toBe(true);

      // The text fallback still respects the size limit.
      for (const chunk of chunks) {
        expect(chunk.content.length).toBeLessThanOrEqual(defaults.splitter.maxChunkSize);
      }
    });

    it("keeps JSON chunking when the chunk count stays under maxChunks", async () => {
      const flat = (count: number) =>
        Object.fromEntries(
          Array.from({ length: count }, (_, i) => [`prop${i}`, `value${i}`]),
        );
      const cases: Array<[label: string, maxChunks: number | undefined, json: unknown]> =
        [
          ["explicit maxChunks", 100, flat(10)],
          ["default maxChunks", undefined, flat(50)],
        ];

      for (const [label, maxChunks, json] of cases) {
        const limited = new JsonDocumentSplitter(tokenConfig, { maxChunks });
        const chunks = await limited.splitText(JSON.stringify(json, null, 2));

        expect
          .soft(chunks.length, `${label}: chunk count`)
          .toBeLessThanOrEqual(maxChunks ?? defaults.splitter.json.maxChunks);
        expect
          .soft(
            chunks.every((c) => c.section.path[0] === "root"),
            `${label}: JSON paths`,
          )
          .toBe(true);
        expect
          .soft(
            JSON.parse(chunks.map((c) => c.content).join("\n")),
            `${label}: round trip`,
          )
          .toEqual(json);
      }
    });
  });

  describe("very large arrays", () => {
    it("keeps JSON chunks when merging more chunks than a call can spread", async () => {
      // 150k single-chunk children exceed the argument limit of a spread call
      const json = Array.from({ length: 150_000 }, (_, i) => i);
      const big = new JsonDocumentSplitter(tokenConfig, { maxChunks: 1_000_000 });

      const chunks = await big.splitText(JSON.stringify(json));

      expect(chunks[0].section.path).not.toEqual(["invalid-json"]);
      expect(JSON.parse(chunks.map((c) => c.content).join("\n"))).toEqual(json);
    });
  });

  describe("combined depth and chunk limiting", () => {
    it("should handle both depth and chunk limits together", async () => {
      // Create JSON that is both deep and wide
      const complexJson: Record<string, unknown> = {};
      for (let i = 0; i < 20; i++) {
        complexJson[`branch${i}`] = {
          level1: {
            level2: {
              level3: {
                level4: {
                  level5: {
                    deepValue: `value${i}`,
                  },
                },
              },
            },
          },
        };
      }

      const splitter = new JsonDocumentSplitter(tokenConfig, {
        maxDepth: 3,
        maxChunks: 200,
      });
      const chunks = await splitter.splitText(JSON.stringify(complexJson, null, 2));

      // Should limit depth to prevent excessive nesting
      const pathDepths = chunks.map((c) => c.section.path.length);
      const maxPathDepth = Math.max(...pathDepths);
      expect(maxPathDepth).toBeLessThanOrEqual(6); // Some buffer for structure

      // Should have reasonable chunk count (may fall back to text splitting)
      expect(chunks.length).toBeLessThanOrEqual(250);

      // Verify concatenation produces valid JSON
      const concatenated = chunks.map((c) => c.content).join("\n");
      const parsed = JSON.parse(concatenated);
      expect(parsed).toEqual(complexJson);
    });
  });

  describe("size-aware splitting", () => {
    /** Content that reassembly produces: chunks concatenated without a separator. */
    const joined = (chunks: Chunk[]) => chunks.map((c) => c.content).join("");

    it("keeps a document that fits in one chunk at the root path", async () => {
      const json = { name: "demo", steps: [{ name: "build", target: "app" }], on: true };
      const content = JSON.stringify(json, null, 2);
      const chunks = await splitter.splitText(content);

      expect(shape(chunks)).toEqual([[content, ["root"]]]);
    });

    it("keeps empty containers and primitives as single chunks", async () => {
      const cases: Array<[label: string, content: string, chunks: string[]]> = [
        ["empty object", "{}", ["{}"]],
        ["empty array", "[]", ["[]"]],
        ["string", '"text"', ['"text"']],
        ["null", "null", ["null"]],
      ];

      for (const [label, content, expected] of cases) {
        const chunks = await splitter.splitText(content);
        expect
          .soft(
            chunks.map((c) => c.content),
            label,
          )
          .toEqual(expected);
        expect.soft(chunks[0].section.path, `${label}: path`).toEqual(["root"]);
      }
    });

    it("descends only into the nodes that do not fit", async () => {
      const config = { ...mockConfig, preferredChunkSize: 120 };
      const note = "x".repeat(100);
      const json = {
        one: { a: 1, b: 2 },
        two: { a: 3, b: 4 },
        big: { id: 1, note },
        tail: [1, 2],
      };
      const chunks = await new JsonDocumentSplitter(config).splitText(
        JSON.stringify(json, null, 2),
      );

      expect(shape(chunks)).toEqual([
        ["{", ["root"]],
        [
          '  "one": {\n    "a": 1,\n    "b": 2\n  },\n  "two": {\n    "a": 3,\n    "b": 4\n  },',
          ["root"],
        ],
        ['  "big": ', ["root", "big"]],
        ["  {", ["root", "big"]],
        ['    "id": 1,', ["root", "big", "id"]],
        [`    "note": "${note}"`, ["root", "big", "note"]],
        ["  },", ["root", "big"]],
        ['  "tail": [\n    1,\n    2\n  ]', ["root", "tail"]],
        ["}", ["root"]],
      ]);
    });

    it("splits along oversized nodes and keeps their paths", async () => {
      const config = { ...mockConfig, preferredChunkSize: 100 };
      const note = (letter: string) => letter.repeat(70);
      const json = {
        steps: [
          { id: 1, note: note("a") },
          { id: 2, note: note("b") },
        ],
        small: { a: 1 },
      };
      const chunks = await new JsonDocumentSplitter(config).splitText(
        JSON.stringify(json, null, 2),
      );

      expect(shape(chunks)).toEqual([
        ["{", ["root"]],
        ['  "steps": ', ["root", "steps"]],
        ["  [", ["root", "steps"]],
        ["    {", ["root", "steps", "[0]"]],
        ['      "id": 1,', ["root", "steps", "[0]", "id"]],
        [`      "note": "${note("a")}"`, ["root", "steps", "[0]", "note"]],
        ["    },", ["root", "steps", "[0]"]],
        ["    {", ["root", "steps", "[1]"]],
        ['      "id": 2,', ["root", "steps", "[1]", "id"]],
        [`      "note": "${note("b")}"`, ["root", "steps", "[1]", "note"]],
        ["    }", ["root", "steps", "[1]"]],
        ["  ],", ["root", "steps"]],
        ['  "small": {\n    "a": 1\n  }', ["root", "small"]],
        ["}", ["root"]],
      ]);
    });

    it("merges runs of small siblings up to the preferred size under the parent's path", async () => {
      const config = { ...mockConfig, preferredChunkSize: 60 };
      const json = Object.fromEntries(
        Array.from({ length: 12 }, (_, i) => [`key${i}`, `value-${i}`]),
      );
      const chunks = await new JsonDocumentSplitter(config).splitText(
        JSON.stringify(json, null, 2),
      );

      const body = chunks.slice(1, -1);
      expect(body.length).toBeGreaterThan(1);
      expect(body.length).toBeLessThan(12);
      for (const chunk of body) {
        expect.soft(chunk.content.length).toBeLessThanOrEqual(60);
        expect.soft(chunk.section.path).toEqual(["root"]);
        expect.soft(chunk.section.level).toBe(1);
      }
      expect(JSON.parse(joined(chunks))).toEqual(json);
    });

    it("keeps a member that stands alone at its own path", async () => {
      const config = { ...mockConfig, preferredChunkSize: 60 };
      const json = { a: 1, a2: 2, b: { x: "x".repeat(40) }, c: 3, c2: 4 };
      const chunks = await new JsonDocumentSplitter(config).splitText(
        JSON.stringify(json, null, 2),
      );

      expect(shape(chunks)).toEqual([
        ["{", ["root"]],
        ['  "a": 1,\n  "a2": 2,', ["root"]],
        [`  "b": {\n    "x": "${"x".repeat(40)}"\n  },`, ["root", "b"]],
        ['  "c": 3,\n  "c2": 4', ["root"]],
        ["}", ["root"]],
      ]);
    });

    it("never merges above maxChunkSize", async () => {
      const config = { ...mockConfig, preferredChunkSize: 400, maxChunkSize: 300 };
      const json = {
        items: Array.from({ length: 30 }, (_, i) => `item-${i}`),
        more: Array.from({ length: 30 }, (_, i) => ({ id: i })),
      };
      const chunks = await new JsonDocumentSplitter(config).splitText(
        JSON.stringify(json, null, 2),
      );

      expect(chunks.length).toBeGreaterThan(2);
      for (const chunk of chunks) {
        expect.soft(chunk.content.length).toBeLessThanOrEqual(300);
      }
      expect(JSON.parse(joined(chunks))).toEqual(json);
    });

    it("keeps a value larger than maxChunkSize split under its key", async () => {
      const config = { ...mockConfig, preferredChunkSize: 400, maxChunkSize: 300 };
      const json = { long: "z".repeat(1000), after: 1 };
      const chunks = await new JsonDocumentSplitter(config).splitText(
        JSON.stringify(json, null, 2),
      );

      const longChunks = chunks.filter((c) => c.section.path.join("/") === "root/long");
      expect(longChunks.length).toBeGreaterThan(2);
      expect(longChunks[0].content).toBe('  "long": ');
      for (const chunk of chunks) {
        expect.soft(chunk.content.length).toBeLessThanOrEqual(300);
      }
      expect(JSON.parse(joined(chunks))).toEqual(json);
    });

    it("round-trips nested structures, empty containers and odd keys", async () => {
      const json = {
        'quo"te': { "^\\d+$": [1, [], {}, null, [[{ deep: [true] }]]] },
        empty: {},
        list: [],
        text: "line\nbreak",
        users: Array.from({ length: 8 }, (_, i) => ({
          name: `user-${i}`,
          tags: ["a", "b"],
        })),
      };
      const content = JSON.stringify(json, null, 2);

      for (const preferredChunkSize of [1, 20, 80, 300, 5000]) {
        for (const preserveFormatting of [true, false]) {
          const chunks = await new JsonDocumentSplitter(
            { ...mockConfig, preferredChunkSize },
            { preserveFormatting },
          ).splitText(content);
          const label = `preferred ${preferredChunkSize}, formatting ${preserveFormatting}`;
          expect.soft(JSON.parse(joined(chunks)), label).toEqual(json);
          expect
            .soft(JSON.parse(chunks.map((c) => c.content).join("\n")), label)
            .toEqual(json);
        }
      }
    });

    it("splits fewer chunks than the token-level layout, so fewer files hit maxChunks", async () => {
      const largeJson: Record<string, unknown> = {};
      for (let i = 0; i < 100; i++) {
        largeJson[`property${i}`] = { sub1: `value${i}a`, sub2: `value${i}b` };
      }
      const content = JSON.stringify(largeJson, null, 2);

      const tokens = await new JsonDocumentSplitter(tokenConfig, {
        maxChunks: 50,
      }).splitText(content);
      const sized = await new JsonDocumentSplitter(mockConfig, {
        maxChunks: 50,
      }).splitText(content);

      // The token layout exceeds the limit and falls back to text chunks without a path
      expect(tokens.every((c) => c.section.path.length === 0)).toBe(true);
      expect(sized.every((c) => c.section.path[0] === "root")).toBe(true);
      expect(JSON.parse(joined(sized))).toEqual(largeJson);
    });
  });

  describe("numbers", () => {
    // Each of these is changed by a round trip through a JavaScript number
    const numbers = [
      "9223372036854775807",
      "-18446744073709551615",
      "0.12345678901234567890",
      "1.10",
      "1.0",
      "-0",
      "1E5",
      "1e400",
    ];
    const content = `{"values": [${numbers.join(", ")}], "max": ${numbers[0]}}`;
    const numbersIn = (chunks: Chunk[]) =>
      chunks
        .map((c) => c.content)
        .join("\n")
        .match(/-?\d[\d.eE+-]*/g);

    it.each<
      [layout: string, config: SplitterConfig, options: JsonDocumentSplitterOptions]
    >([
      ["one chunk", mockConfig, {}],
      ["a chunk per token", tokenConfig, {}],
      ["text past maxDepth", tokenConfig, { maxDepth: 1 }],
      ["no formatting", mockConfig, { preserveFormatting: false }],
    ])("keeps numbers as written: %s", async (_layout, config, options) => {
      const chunks = await new JsonDocumentSplitter(config, options).splitText(content);

      expect(numbersIn(chunks)).toEqual([...numbers, numbers[0]]);
    });

    it("keeps a number longer than maxChunkSize within the limit", async () => {
      const digits = "1234567890".repeat(20);
      const chunks = await new JsonDocumentSplitter({
        ...tokenConfig,
        maxChunkSize: 50,
      }).splitText(`[${digits}]`);

      expect(chunks.map((c) => c.content.trim()).join("")).toBe(`[${digits}]`);
      for (const chunk of chunks) {
        expect(chunk.content.length).toBeLessThanOrEqual(50 + "  ".length);
      }
    });

    it("still splits a document nested too deeply to read its numbers as written", async () => {
      const depth = 3500;
      const chunks = await new JsonDocumentSplitter(mockConfig, {
        preserveFormatting: false,
      }).splitText(`${"[".repeat(depth)}1${"]".repeat(depth)}`);

      expect(chunks[0].section.path).toEqual(["root"]);
    });
  });

  describe("valid JSON on join", () => {
    /** Content that reassembly produces: chunks concatenated without a separator. */
    const joined = (chunks: Chunk[]) => chunks.map((c) => c.content).join("");

    it("keeps the comma after an oversized value stored as text past maxDepth", async () => {
      const json = {
        level1: { big: { text: "z ".repeat(4000) }, after: 1 },
        sibling: true,
      };
      const content = JSON.stringify(json, null, 2);

      for (const config of [mockConfig, tokenConfig]) {
        const chunks = await new JsonDocumentSplitter(config, {
          maxDepth: 2,
        }).splitText(content);
        expect.soft(chunks.length).toBeGreaterThan(2);
        expect.soft(JSON.parse(joined(chunks))).toEqual(json);
      }
    });

    it("escapes property names that contain quotes, backslashes or control characters", async () => {
      const json = {
        'quo"te': { "^\\d+$": 1, "back\\slash": [true, null], "new\nline": "x" },
        "u\u2028": { 'k"ey': "y".repeat(40) },
        plain: 2,
      };
      const content = JSON.stringify(json, null, 2);

      // Keys in a primitive property, before a bracket and before an oversized value
      for (const maxChunkSize of [5000, 30]) {
        for (const config of [mockConfig, tokenConfig]) {
          const chunks = await new JsonDocumentSplitter(
            { ...config, maxChunkSize },
            { maxDepth: 5 },
          ).splitText(content);
          expect
            .soft(JSON.parse(joined(chunks)), `maxChunkSize ${maxChunkSize}`)
            .toEqual(json);
        }
      }
    });
  });
});
