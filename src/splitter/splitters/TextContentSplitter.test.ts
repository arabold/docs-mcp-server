import { describe, expect, it } from "vitest";
import { hasOpenFenceAtEnd } from "./fenceState";
import { splitLongLine, TextContentSplitter } from "./TextContentSplitter";
import type { ContentSplitterOptions } from "./types";

const fenceCount = (s: string) => (s.match(/```/g) || []).length;
/** Counts the lines that open or close a backtick or tilde fence. */
const fenceLineCount = (s: string) => (s.match(/^(?:```|~~~)/gm) || []).length;

describe("TextContentSplitter", () => {
  const options = {
    chunkSize: 100,
  } satisfies ContentSplitterOptions;
  const splitter = new TextContentSplitter(options);

  it("should split on paragraph boundaries when possible", async () => {
    const text = `First paragraph with some content.

Second paragraph that continues the text.

Third paragraph to complete the example.`;

    const chunks = await splitter.split(text);

    expect(chunks.length).toBe(3);
    // Chunks now preserve paragraph separators for perfect reconstruction
    expect(chunks[0]).toBe("First paragraph with some content.\n\n");
    expect(chunks[1]).toBe("Second paragraph that continues the text.\n\n");
    expect(chunks[2]).toBe("Third paragraph to complete the example.");

    // Verify perfect reconstruction
    expect(chunks.join("")).toBe(text);
  });

  it("should fall back to line breaks when paragraphs too large", async () => {
    // Create a paragraph larger than preferredChunkSize
    const longParagraph = Array(5)
      .fill("This is a very long line of text that should be split.")
      .join(" ");

    const text = `${longParagraph}
Line two of the text.
Line three continues here.
And line four finishes it.`;

    const chunks = await splitter.split(text);

    // Should split into multiple chunks at line boundaries
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(options.chunkSize);
    }
  });

  it("should merge small chunks when possible", async () => {
    const text =
      "Short line 1.\nShort line 2.\nShort line 3.\n\nAnother short one.\nAnd another.";

    const chunks = await splitter.split(text);

    // Small consecutive lines should be merged
    expect(chunks.length).toBeLessThan(6); // Less than total number of lines
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(options.chunkSize);
    }
  });

  it("should handle empty content gracefully", async () => {
    const emptyChunks = await splitter.split("");
    expect(emptyChunks.length).toBe(1);
    expect(emptyChunks[0]).toBe("");

    // Whitespace should be preserved now
    const whitespaceChunks = await splitter.split("   \n  \n  ");
    expect(whitespaceChunks.length).toBe(1);
    expect(whitespaceChunks[0]).toBe("   \n  \n  ");
  });

  it("keeps formatting and whitespace, so the chunks join back to the input", async () => {
    const cases: Array<[label: string, text: string]> = [
      [
        "indentation",
        `  function example() {
    // This has indentation
    const value = "test";
    
    return value;
  }`,
      ],
      [
        "blank lines",
        `Line 1

Line 3 with blank line above


Line 6 with multiple blank lines above`,
      ],
    ];

    for (const [label, text] of cases) {
      expect.soft((await splitter.split(text)).join(""), label).toBe(text);
    }
  });

  it("should split words as last resort", async () => {
    const splitter = new TextContentSplitter({
      chunkSize: 20, // Very small for testing word splitting
    });

    const text =
      "This is a very long sentence that needs to be split into smaller chunks";

    const chunks = await splitter.split(text);

    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(20);
    }
  });

  it("splitLongLine cuts at spaces, keeps a token whole up to the hard limit, and cuts inside it last", () => {
    const x = (n: number) => "x".repeat(n);
    const cases: Array<
      [label: string, line: string, limit: number, hard: number, pieces: string[]]
    > = [
      ["at the last space", "aaa bbb ccc", 5, 5, ["aaa ", "bbb ", "ccc"]],
      ["a token that fits the hard limit", `${x(8)} end`, 5, 10, [`${x(8)} `, "end"]],
      ["the rest fits the hard limit", x(7), 5, 10, [x(7)]],
      ["a token longer than the hard limit", x(12), 5, 8, [x(8), x(4)]],
      ["no hard limit", x(12), 5, 5, [x(5), x(5), x(2)]],
    ];

    for (const [label, line, limit, hard, pieces] of cases) {
      expect.soft(splitLongLine(line, limit, hard), label).toEqual(pieces);
    }
  });

  it("cuts an unbroken token longer than the limit instead of throwing", async () => {
    const text = ["Intro.", "x".repeat(250), "Outro."].join("\n");

    const chunks = await new TextContentSplitter({ chunkSize: 100 }).split(text);

    for (const chunk of chunks) {
      expect.soft(chunk.length).toBeLessThanOrEqual(100);
    }
    expect(chunks.join("")).toBe(text);
  });

  it("keeps an unbroken token whole up to maxChunkSize", async () => {
    const token = "x".repeat(250);
    const text = ["Intro.", `See ${token} for details.`, "Outro."].join("\n");

    const splitter = new TextContentSplitter({ chunkSize: 100, maxChunkSize: 300 });
    const chunks = await splitter.split(text);

    expect(chunks.some((chunk) => chunk.includes(token))).toBe(true);
    for (const chunk of chunks) {
      expect.soft(chunk.length).toBeLessThanOrEqual(300);
    }
    expect(chunks.join("")).toBe(text);
  });

  describe("short paragraphs", () => {
    const paragraph = Array(19).fill("word").join(" ");
    const body = Array.from({ length: 60 }, (_, i) => `${i} ${paragraph}`).join("\n\n");
    const largeSplitter = new TextContentSplitter({ chunkSize: 5000 });

    it.each(["]", "}", "ok"])("keeps a final paragraph of %s", async (tail) => {
      const text = `${body}\n\n${tail}`;

      const chunks = await largeSplitter.split(text);

      expect(chunks.length).toBeGreaterThan(1);
      expect(chunks.join("")).toBe(text);
    });

    it("keeps a short paragraph in the middle", async () => {
      const text = `${body}\n\n]\n\n${body}`;

      const chunks = await largeSplitter.split(text);

      expect(chunks.join("")).toBe(text);
    });

    it("emits no blank chunk for leading blank lines", async () => {
      const text = `\n\n${body}`;

      const chunks = await largeSplitter.split(text);

      expect(chunks.some((chunk) => chunk.trim() === "")).toBe(false);
      expect(chunks.join("")).toBe(text);
    });

    it("emits no blank chunk for trailing blank lines and spaces", async () => {
      const text = `${body}\n\n  `;

      const chunks = await largeSplitter.split(text);

      expect(chunks.some((chunk) => chunk.trim() === "")).toBe(false);
      expect(chunks.join("")).toBe(text);
    });
  });

  describe("fence balance", () => {
    it("keeps every fenced code block intact and the chunks lossless", async () => {
      const cases: Array<[label: string, chunkSize: number, text: string]> = [
        [
          // The fence contains a blank line, so a naive paragraph split would cut inside it.
          "fence straddling a paragraph boundary",
          70,
          [
            "Intro paragraph that takes up some space here in the document.",
            "",
            "```ts",
            "const x = 1;",
            "",
            "const y = 2;",
            "```",
            "",
            "Trailing paragraph that follows the example code block.",
          ].join("\n"),
        ],
        [
          // Only the second fence has a blank line inside, so the split has to track
          // it after the first fence has closed.
          "several fences separated by prose",
          60,
          [
            "Para A.",
            "",
            "```ts",
            "a();",
            "```",
            "",
            "Para B that takes a bit of space to write out fully.",
            "",
            "```python",
            "def f():",
            "",
            "    return 1",
            "```",
            "",
            "Para C trailing the example.",
          ].join("\n"),
        ],
        [
          "tilde fence with a blank line inside",
          60,
          [
            "Intro.",
            "",
            "~~~",
            "line 1",
            "",
            "line 2 with a blank line inside the fence",
            "~~~",
            "",
            "Trailing.",
          ].join("\n"),
        ],
      ];

      for (const [label, chunkSize, text] of cases) {
        const chunks = await new TextContentSplitter({ chunkSize }).split(text);
        for (const c of chunks) {
          expect.soft(fenceLineCount(c) % 2, `${label}: balanced`).toBe(0);
          expect.soft(hasOpenFenceAtEnd(c), `${label}: no open fence`).toBe(false);
        }
        expect.soft(chunks.join(""), `${label}: lossless`).toBe(text);
      }
    });

    it("with rewrapFences, cuts a fenced block larger than the limit into re-wrapped chunks within it", async () => {
      const lines = Array.from(
        { length: 20 },
        (_, i) => `  const value_${i} = "some moderately long content";`,
      );
      const cases: Array<[label: string, text: string, rewrap: RegExp]> = [
        [
          "backtick fence between paragraphs",
          ["Intro line.", "", "```ts title=a.ts", ...lines, "```", "", "Trailing."].join(
            "\n",
          ),
          /```\n```ts title=a\.ts\n/g,
        ],
        [
          // Two large blocks back to back must not be chained into one chunk.
          "two adjacent fences",
          ["```ts", ...lines, "```", "Between.", "~~~", ...lines, "~~~"].join("\n"),
          /```\n```ts\n|~~~\n~~~\n/g,
        ],
        [
          "fence inside a blockquote",
          ["> ```sh", ...lines.map((line) => `> ${line}`), "> ```"].join("\n"),
          /> ```\n> ```sh\n/g,
        ],
        [
          // Only the first piece has the marker; more would add items to the list.
          "fence on the line of a list marker",
          [
            "1.  ```sh",
            ...lines.map((line) => `    ${line}`),
            "    ```",
            "2.  Next.",
          ].join("\n"),
          / {4}```\n {4}```sh\n/g,
        ],
        [
          "code line longer than chunkSize",
          ["```txt", `${"word ".repeat(60)}end`, "```"].join("\n"),
          /\n```\n```txt\n/g,
        ],
        [
          // A piece cut mid-line needs a newline before its closer.
          "code line cut with no space before the limit",
          ["```txt", `${"x".repeat(109)} ${"y".repeat(109)}`, "```"].join("\n"),
          /\n```\n```txt\n/g,
        ],
      ];

      for (const [label, text, rewrap] of cases) {
        const splitter = new TextContentSplitter({ chunkSize: 120, rewrapFences: true });
        const chunks = await splitter.split(text);

        expect.soft(chunks.length, `${label}: split`).toBeGreaterThan(1);
        for (const c of chunks) {
          expect.soft(c.length, `${label}: within the limit`).toBeLessThanOrEqual(120);
          expect.soft(fenceCount(c) % 2, `${label}: balanced`).toBe(0);
          expect.soft(hasOpenFenceAtEnd(c), `${label}: no open fence`).toBe(false);
        }
        // Taking the added closer and opener out gives back the input.
        expect.soft(chunks.join("").replace(rewrap, ""), `${label}: lossless`).toBe(text);
      }
    });

    it("without rewrapFences, cuts a fenced block larger than the limit so the chunks join back to the input", async () => {
      const code = Array.from({ length: 20 }, (_, i) => `    value_${i} = "content"`);
      const text = [
        "def f():",
        '    """',
        "    ```py",
        ...code,
        "    ```",
        '    """',
      ].join("\n");

      const chunks = await new TextContentSplitter({ chunkSize: 120 }).split(text);

      expect(chunks.length).toBeGreaterThan(1);
      for (const c of chunks) {
        expect.soft(c.length).toBeLessThanOrEqual(120);
      }
      expect(chunks.join("")).toBe(text);
    });

    it("keeps a fenced block whole up to maxChunkSize while holding prose to chunkSize", async () => {
      const splitter = new TextContentSplitter({ chunkSize: 100, maxChunkSize: 300 });
      const code = Array.from({ length: 8 }, (_, i) => `x${i} = "value number ${i}";`);
      const block = ["```py", ...code, "```"].join("\n");
      const text = [`${"word ".repeat(40)}end`, "", block, "", "Trailing."].join("\n");

      const chunks = await splitter.split(text);

      expect(block.length).toBeGreaterThan(100);
      expect(chunks.some((c) => c.includes(block))).toBe(true);
      for (const c of chunks.filter((c) => !c.includes("```"))) {
        expect.soft(c.length).toBeLessThanOrEqual(100);
      }
      expect(chunks.join("")).toBe(text);
    });

    it("emits no blank chunk after a fenced block larger than chunkSize", async () => {
      const splitter = new TextContentSplitter({ chunkSize: 60, maxChunkSize: 200 });
      const code = Array.from({ length: 6 }, (_, i) => `x${i} = "value ${i}";`);
      const block = ["```py", ...code, "```"].join("\n");
      const long = `${"word ".repeat(11)}end`;

      const chunks = await splitter.split(`${block}\n\n    \n${long}`);

      expect(chunks).toEqual([`${block}\n\n    \n`, long]);
    });

    it("keeps a document with an unclosed fence within chunkSize", async () => {
      const body = Array.from({ length: 30 }, (_, i) => `line ${i} of an unclosed block`);
      const text = ["Intro.", "", "```", ...body].join("\n");

      const splitter = new TextContentSplitter({ chunkSize: 100, rewrapFences: true });
      const chunks = await splitter.split(text);

      for (const c of chunks) {
        expect.soft(c.length).toBeLessThanOrEqual(100);
      }
      // Only the last chunk is left open, as the input is.
      expect(chunks.map((c) => hasOpenFenceAtEnd(c))).toEqual(
        chunks.map((_, i) => i === chunks.length - 1),
      );
    });

    it("splits only the line that is too long and keeps the other lines whole", async () => {
      const text = [
        "Short line one.",
        "Short line two.",
        `${"word ".repeat(40)}end`,
        "Short line three.",
      ].join("\n");

      const chunks = await new TextContentSplitter({ chunkSize: 60 }).split(text);

      expect(chunks.join("")).toBe(text);
      expect(chunks[0]).toBe("Short line one.\nShort line two.\n");
      expect(chunks.at(-1)).toMatch(/Short line three\.$/);
      for (const c of chunks) {
        expect.soft(c.length).toBeLessThanOrEqual(60);
      }
    });
  });
});
