import matter from "gray-matter";

/**
 * The result of `parseFrontmatter`: gray-matter's result, and whether the front matter was
 * JavaScript that was set aside unread.
 */
export type FrontmatterFile = matter.GrayMatterFile<string> & {
  /** True when the front matter was JavaScript: `data` is empty and `content` follows it. */
  readonly ignoredJavaScript: boolean;
};

/** Stands in for gray-matter's JavaScript engine, which would pass the block to `eval()`. */
const readNoJavaScript = (): Record<string, never> => ({});

const SAFE_MATTER_OPTIONS = {
  engines: { javascript: readNoJavaScript, js: readNoJavaScript },
};

/**
 * Parses the front matter of a Markdown document as data, never as code.
 *
 * gray-matter picks the engine from the text after the opening `---`, so the document
 * chooses its own parser, and the built-in `javascript` engine (also reached as `js`)
 * runs the block as code. Scraped documents are untrusted, so that engine is replaced by
 * one that reads nothing: the block is set aside with no data, and the document goes on
 * from the text after it. A JavaScript block that never closes is not front matter, and
 * the document is kept whole. The `language` option does not help, because the delimiter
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
  const file = matter(content, SAFE_MATTER_OPTIONS);
  // Judged on the delimiter rather than on the engine being called: gray-matter
  // skips the engine for a block of comment lines alone.
  if (!/^(?:js|javascript)$/i.test(file.language)) {
    return Object.assign(file, { ignoredJavaScript: false });
  }
  // The block ends at a line of `---` alone. gray-matter also ends it at a line that
  // only starts with `---`, and reads a block that never closes to the end of the
  // document, which would leave no page. Such a document has no front matter.
  const openingLineEnd = content.indexOf("\n");
  const closing =
    openingLineEnd === -1
      ? null
      : /\n---[^\S\n]*(?:\r?\n|$)/.exec(content.slice(openingLineEnd));
  if (!closing) {
    return Object.assign(file, { data: {}, content, ignoredJavaScript: false });
  }
  return Object.assign(file, {
    data: {},
    content: content.slice(openingLineEnd + closing.index + closing[0].length),
    ignoredJavaScript: true,
  });
}
