import matter from "gray-matter";

/**
 * Stands in for gray-matter's JavaScript engine, which would pass the block to `eval()`.
 */
function refuseJavaScriptFrontmatter(): never {
  throw new Error("JavaScript front matter is not supported");
}

/**
 * gray-matter picks the engine from the text after the opening `---`, so the document
 * chooses its own parser, and the built-in `javascript` engine (also reached as `js`)
 * runs the block as code. Scraped documents are untrusted, so that engine is replaced.
 * The `language` option does not help, because the delimiter overrides it, and the typed
 * `eval` option is not read by gray-matter 4. Passing options also keeps documents out
 * of gray-matter's module-level cache, which would otherwise grow with every page.
 */
const SAFE_MATTER_OPTIONS = {
  engines: {
    javascript: refuseJavaScriptFrontmatter,
    js: refuseJavaScriptFrontmatter,
  },
};

/**
 * Parses the front matter of a Markdown document as data, never as code.
 *
 * YAML and JSON front matter parse as usual. Every caller must go through this function
 * rather than calling gray-matter directly, because gray-matter's defaults execute
 * JavaScript front matter.
 *
 * @param content The Markdown document, front matter included.
 * @returns The gray-matter result: `data` holds the parsed front matter and `content` the
 *   text after it.
 * @throws Error when the front matter is JavaScript, or when it does not parse.
 */
export function parseFrontmatter(content: string): matter.GrayMatterFile<string> {
  return matter(content, SAFE_MATTER_OPTIONS);
}
