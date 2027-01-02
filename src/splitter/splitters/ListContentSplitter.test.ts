import { describe, expect, it } from "vitest";
import { ListContentSplitter } from "./ListContentSplitter";
import type { ContentSplitterOptions } from "./types";

describe("ListContentSplitter", () => {
  const options = {
    chunkSize: 50,
  } satisfies ContentSplitterOptions;
  const splitter = new ListContentSplitter(options);

  it("returns a list that fits unchanged", async () => {
    const cases: Array<[label: string, list: string]> = [
      ["small list", "- Item 1\n- Item 2\n- Item 3"],
      // Items are short: "- A" (3 chars), so many merge into one chunk.
      ["many tiny items", "- A\n- B\n- C\n- D\n- E\n- F\n- G\n- H\n- I\n- J"],
      ["numbered list", "1. Item 1\n2. Item 2\n3. Item 3"],
    ];

    for (const [label, list] of cases) {
      expect.soft(await splitter.split(list), label).toEqual([list]);
    }
  });

  it("should split long lists by items", async () => {
    // The first two items are around 45 chars each; the full list is > 50 chars, so it should split.
    const list =
      "- This is item number 1 which is quite long\n- This is item number 2 which is also long\n- This is item number 3";

    const chunks = await splitter.split(list);

    expect(chunks.length).toBeGreaterThan(1);
    // Should split at item boundaries
    expect(chunks[0]).toContain("- This is item number 1");
    // Verify all chunks respect size limit
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(options.chunkSize);
    }
  });

  it("should fallback to text splitting for huge items", async () => {
    // Item bigger than chunk size (50)
    const hugeItem =
      "- This is a very very very very very very very very very long item that needs splitting";
    const list = `${hugeItem}\n- Short item`;

    const chunks = await splitter.split(list);

    expect(chunks.length).toBeGreaterThan(1);
    // The huge item should be split into multiple chunks
    const hugeItemChunks = chunks.filter((c) => c.includes("very very"));
    expect(hugeItemChunks.length).toBeGreaterThan(0);

    // Verify size limits
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(options.chunkSize);
    }
  });

  it("preserves fence balance when an oversized list item contains a code block", async () => {
    // Regression for issue #418: when a list item's text exceeds chunkSize,
    // ListContentSplitter delegates to TextContentSplitter, which must not cut
    // inside an embedded ``` fence.
    const splitter = new ListContentSplitter({ chunkSize: 200 });
    const lines = Array.from(
      { length: 12 },
      (_, i) => `      const v${i} = "lorem ipsum dolor sit amet, consectetur";`,
    ).join("\n");
    const list = [
      "-   Short item before.",
      "-   Item with a code example:",
      "    ",
      "    ```ts",
      lines,
      "    ```",
      "-   Short item after.",
    ].join("\n");

    const chunks = await splitter.split(list);
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) {
      const fences = (c.match(/```/g) || []).length;
      expect(fences % 2).toBe(0);
    }
  });

  it("ends an unclosed fence with the list item it is in", async () => {
    const list = ["- One", "    ```", "    - code", "- Two", "- Three", "- Four"].join(
      "\n",
    );

    const chunks = await new ListContentSplitter({ chunkSize: 26 }).split(list);

    expect(chunks).toEqual(["- One\n    ```\n    - code", "- Two\n- Three\n- Four"]);
  });
});
