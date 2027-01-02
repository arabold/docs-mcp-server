# Design

## Context

`read_page` resolves one stored page and returns a window of whole chunks, assembled by the page's content-type strategy (`getPageContent`). The window starts at `startChunk`, grows until the next chunk would exceed `maxChars`, and `nextChunk` says where to continue. A page has no stored line index: its chunks carry no line numbers.

Issue #705 asks for a line range and a text filter on the same tool. The page is read from the index, so no network request or provider token is involved.

## Goals / Non-Goals

**Goals:**
- Return a numbered line range of a stored page.
- Return the lines that contain a text, with context, one block per match window.
- Keep a response within `maxChars` on whole lines and say how to continue.
- Run the selection where the chunks are, so a remote coordinator receives only the selected text.
- Leave a read without line options unchanged, byte for byte.

**Non-Goals:**
- A stored line index or a migration.
- Line numbers that equal the original file's for content that does not reassemble to it.
- Combining chunk windows and line windows: `startChunk` stays a separate mode.
- A CLI command or web UI for line reads.
- Regular expression search. Plain text covers what an agent usually looks for (a function name, a configuration key, an error message) and can be extended later.

## Decisions

### A line is a line of the assembled page

The text is every chunk of the page, joined by the page's assembly strategy, exactly as `read_page` assembles a window today. It is split on `\n`; a trailing `\r` stays part of the line, and the empty string after a final newline is not a line. Source code chunks join with no separator and the source splitters promise that the chunks join back to the input, so the line numbers of a source file are the file's own. The E2E suite checks this against a real file that indexes to several chunks. Markdown chunks join with a blank line, and plain text and JSON are not guaranteed to reassemble to the original text, so for them the numbers count lines of the page as stored. The docs and the tool description say so in one sentence each.

### Line mode is a separate path in the store

When `lineStart`, `lineEnd` or `contains` is set, `getPageContent` assembles all chunks once, selects the lines and returns them. It does not run the per-chunk window loop. The selected text is the only content in the result, so over `--server-url` the wire carries the selection and not the page. In line mode `startChunk` is 0 and `nextChunk` is null; the continuation is `lines.nextLine`.

### Options are exclusive with `startChunk`

The MCP schema defaults `startChunk` to 0, so only `startChunk > 0` together with a line option is rejected, as a validation error that names both parameters. `contextLines` without `contains` is also rejected: it would have no effect, and an agent that sets it expects a text search.

### The search is a plain, case-insensitive substring match

A line matches when its lower-cased text includes the lower-cased `contains` text, or when its lower-cased text with Markdown backslash escapes removed does. An escape is a backslash before an ASCII punctuation character, which becomes that character (`\\` becomes `\`); other backslashes stay. Stored Markdown keeps these escapes, so `MY_API_KEY` is stored as `MY\_API\_KEY` and would not match otherwise. The search text is not changed, so `MY\_API\_KEY` still matches the stored line, and the response returns the stored line with its escapes. Nothing in the search text is a pattern, so code such as `foo(bar)`, `items[0]` or `a|b` is found literally, and a search for `foo|bar` takes two calls. This is the same name and kind of match as the `contains` option of `list_pages`, plus the escape rule. A substring match over the text of one page is fast and has no backtracking, so the search needs no length limit, no match limit and no validity check. Each line is compared on its own, and a trailing `\r` stays part of the line. Every matching line is counted: `matchCount` is the real total, and the only reason a response stops early is `maxChars`.

### `maxChars` budgets the formatted text

The budget counts the text the caller receives, including block headers and separators. Whole lines are added until the next one would exceed it. The first line is always included so every call makes progress, the rule chunk mode uses. When that first line alone is longer than the budget, it is cut so that the block fits `maxChars`, and the selection names it in `cutLine`. All chunks of a page are joined before the text is split into lines, so without the cut a minified script, which is often a single line, would come back whole whatever `maxChars` says. There is no way to continue inside a line: the next call starts at the line after the cut one. A block that is cut ends at its last returned line, and its header says so. `nextLine` is the first line left out. The continuation hint repeats the options the caller set (`contains`, `contextLines`, `lineEnd`) next to the new `lineStart`, so following it literally keeps the selection. Continuing with `lineStart: nextLine` clips the context of a match near the cut: the lines after the cut that were only context of a returned match are not repeated. They are context, and the next call returns every match from `nextLine` on.

### The text is returned once

`content` holds the numbered lines. The selection in `lines` keeps only the start and end line of each block, so a response does not carry the same text twice, in `content` and in the blocks, which over `--server-url` would also double the bytes on the wire. `selectPageLines` returns the formatted text next to the selection for that reason.

### A range in text search mode restricts the search and the output

With `contains`, `lineStart` and `lineEnd` limit which lines are searched, and context is clipped to the range. A continuation call therefore never repeats lines.

## Program Design

```
src/store/
+ pageLines.ts                       # line selection and formatting, pure
+ pageLines.test.ts
~ types.ts                           # PageContentOptions + PageLineSelection + PageContentResult.lines
~ DocumentManagementService.ts       # line mode in getPageContent
~ DocumentManagementService.test.ts  # line mode on a stored page
  trpc/
~   router.ts                        # input schema for the new options
~   router.test.ts                   # validation of the new options
src/tools/
~ ReadPageTool.ts                    # validation and pass-through
~ ReadPageTool.test.ts
src/mcp/
~ mcpServer.ts                       # schema, description, line-mode formatting
~ mcpServer.test.ts
test/
+ read-page-lines-e2e.test.ts
+ fixtures/inventory.ts              # 120-line source file read back by line
docs/guides/mcp-clients.md           # tool table and the line-mode paragraph
docs/concepts/search-result-reassembly.md  # line mode next to the read_page paragraph
```

`DocumentManagementClient` passes `options` through unchanged, so it needs no edit.

Call stack of a line read:

```
ReadPageTool.execute()                      # validates the options
  IDocumentManagement.getPageContent()      # local service, or DocumentManagementClient over tRPC
    dataRouter.getPageContent               # remote only: zod bounds, BAD_REQUEST on violation
      DocumentManagementService.getPageContent()
+       strategy.assembleContent(allChunks) # once, not per window
+       selectPageLines()                   # pure: formatted text and selection
formatLineReadResponse()                    # mcpServer.ts: source, blocks, notice
```

Types and signatures:

```ts
/** Line selection of a page read in line mode. */
interface PageLineSelection {
  totalLines: number;
  /** One block for a range, one per merged match window for a text search. */
  blocks: Array<{ startLine: number; endLine: number }>;
  /** Lines that contain `contains` within the range, or null without a text search. */
  matchCount: number | null;
  /** First line not returned because of `maxChars`, or null. */
  nextLine: number | null;
  /** The first line, when it was longer than `maxChars` and was cut; otherwise null. */
  cutLine: number | null;
}
// PageContentResult gains: lines?: PageLineSelection (line numbers only; the text is in `content`)
// PageContentOptions gains: lineStart?, lineEnd?, contains?: string, contextLines?

function selectPageLines(
  text: string,
  options: {
    lineStart?: number;
    lineEnd?: number;
    contains?: string;
    contextLines: number;
    maxChars?: number;
  },
): { content: string; selection: PageLineSelection };
```

Error contract:

- `selectPageLines` throws nothing. A `lineStart` past the last line, or a range with `lineEnd` below `lineStart`, yields no blocks.
- `ReadPageTool.execute` throws `ValidationError` for an out-of-range option, an empty `contains`, `contextLines` without `contains`, or `startChunk > 0` with a line option.
- The router answers `BAD_REQUEST` for the same violations.

Formatting and constraints:

- A returned line is `<number>: <text>`, numbers unpadded. A block starts with `> Lines <start>-<end>`, followed by ` of <total>` for a range; blocks are separated by a line `---`. Overlapping and adjacent windows merge.
- The MCP response is `> Source: <url>`, the formatted lines, then a notice: the match count a note that line N was cut, and, when cut, the continuation call for a text search; `> Showing lines <a>-<b> of <total>` and the continuation call for a cut range. No match, and `lineStart` past the end, get a one-line message.
- A page without a trailing newline and one with it have the same line count.
- Without line options neither the store result nor the MCP text changes.
