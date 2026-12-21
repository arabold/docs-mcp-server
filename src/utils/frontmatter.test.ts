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

  it("sets aside a JavaScript block of comment lines alone", () => {
    const file = parseFrontmatter("---js\n# Not a heading\n---\n# Body");

    expect(file.ignoredJavaScript).toBe(true);
    expect(file.content).toBe("# Body");
  });

  it("ends a JavaScript block only at a line of three dashes alone", () => {
    const markdown = "---js\n{}\n---not-a-fence\n# Body";

    expect(parseFrontmatter(markdown).content).toBe(markdown);
    expect(parseFrontmatter("---js\n{}\n---not-a-fence\n--- \r\n# Body").content).toBe(
      "# Body",
    );
  });

  it("keeps a document whose JavaScript block never closes", () => {
    const markdown = `---js\n{ title: (globalThis.${MARKER} = true, "T") }\n# Body`;

    const file = parseFrontmatter(markdown);

    expect(globals[MARKER]).toBeUndefined();
    expect(file.ignoredJavaScript).toBe(false);
    expect(file.data).toEqual({});
    expect(file.content).toBe(markdown);
  });
});
