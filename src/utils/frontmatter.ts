import matter from "gray-matter";

/**
 * The result of `parseFrontmatter`: gray-matter's result, and whether the front matter was
 * JavaScript that was set aside unread.
 */
export type FrontmatterFile = matter.GrayMatterFile<string> & {
  /** True when the front matter was JavaScript: `data` is empty and `content` follows it. */
  readonly ignoredJavaScript: boolean;
};

/**
 * Parses the front matter of a Markdown document as data, never as code.
 *
 * gray-matter picks the engine from the text after the opening `---`, so the document
 * chooses its own parser, and the built-in `javascript` engine (also reached as `js`)
 * runs the block as code. Scraped documents are untrusted, so that engine is replaced by
 * one that reads nothing: the block is set aside with no data, and the document goes on
 * from the text after it. The `language` option does not help, because the delimiter
 * overrides it, and the typed `eval` option is not read by gray-matter 4. Passing options
 * also keeps documents out of gray-matter's module-level cache, which would otherwise grow
 * with every page. Every caller must go through this function rather than calling
 * gray-matter directly.
 *
 * @param content The Markdown document, front matter included.
 * @returns The gray-matter result: `data` holds the parsed front matter and `content` the
 *   text after it. `ignoredJavaScript` is true when the front matter was JavaScript.
 * @throws Error when YAML or JSON front matter does not parse.
 */
export function parseFrontmatter(content: string): FrontmatterFile {
  let ignoredJavaScript = false;
  const ignoreJavaScript = (): Record<string, never> => {
    ignoredJavaScript = true;
    return {};
  };
  const file = matter(content, {
    engines: { javascript: ignoreJavaScript, js: ignoreJavaScript },
  });
  return Object.assign(file, { ignoredJavaScript });
}
