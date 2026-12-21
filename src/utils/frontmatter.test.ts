import { afterEach, describe, expect, it } from "vitest";
import { parseFrontmatter } from "./frontmatter";

const MARKER = "__docsMcpFrontmatterRan";
const globals = globalThis as Record<string, unknown>;

describe("parseFrontmatter", () => {
  afterEach(() => {
    delete globals[MARKER];
  });

  it("parses YAML front matter as data", () => {
    const file = parseFrontmatter("---\ntitle: Guide\ntags: [a, b]\n---\n# Body");

    expect(file.data).toEqual({ title: "Guide", tags: ["a", "b"] });
    expect(file.content).toBe("# Body");
    expect(file.ignoredJavaScript).toBe(false);
  });

  it("sets JavaScript front matter aside without running it", () => {
    for (const fence of ["---js", "---javascript", "---JS", "--- JavaScript"]) {
      const markdown = `${fence}\n{ title: (globalThis.${MARKER} = "${fence}", "Pwned") }\n---\n# Body`;

      const file = parseFrontmatter(markdown);

      expect.soft(globals[MARKER], fence).toBeUndefined();
      expect.soft(file.ignoredJavaScript, fence).toBe(true);
      expect.soft(file.data, fence).toEqual({});
      expect.soft(file.content, fence).toBe("# Body");
    }
  });
});
