# Design

## Context

`read_page` resolves one stored page and returns a window of whole chunks, assembled by the page's content-type strategy (`getPageContent`). The window starts at `startChunk`, grows until the next chunk would exceed `maxChars`, and `nextChunk` says where to continue. A page has no stored line index: its chunks carry no line numbers.

Issue #705 asks for a line range and a pattern filter on the same tool. The page is read from the index, so no network request or provider token is involved.

## Goals / Non-Goals

**Goals:**
- Return a numbered line range of a stored page.
- Return the lines that match a pattern, with context, one block per match window.
- Keep a response within `maxChars` on whole lines and say how to continue.
- Run the selection where the chunks are, so a remote coordinator receives only the selected text.
- Leave a read without line options unchanged, byte for byte.

**Non-Goals:**
- A stored line index or a migration.
- Line numbers that equal the original file's for content that does not reassemble to it.
- Combining chunk windows and line windows: `startChunk` stays a separate mode.
- A CLI command or web UI for line reads.
- Timing out a regular expression.

## Decisions

### A line is a line of the assembled page

The text is every chunk of the page, joined by the page's assembly strategy, exactly as `read_page` assembles a window today. It is split on `\n`; a trailing `\r` stays part of the line, and the empty string after a final newline is not a line. Source code chunks join with no separator and the source splitters promise that the chunks join back to the input, so the line numbers of a source file are the file's own. The E2E suite checks this against a real file that indexes to several chunks. Markdown chunks join with a blank line, and plain text and JSON are not guaranteed to reassemble to the original text, so for them the numbers count lines of the page as stored. The docs and the tool description say so in one sentence each.

### Line mode is a separate path in the store

When `lineStart`, `lineEnd` or `pattern` is set, `getPageContent` assembles all chunks once, selects the lines and returns them. It does not run the per-chunk window loop. The selected text is the only content in the result, so over `--server-url` the wire carries the selection and not the page. In line mode `startChunk` is 0 and `nextChunk` is null; the continuation is `lines.nextLine`.

### Options are exclusive with `startChunk`

The MCP schema defaults `startChunk` to 0, so only `startChunk > 0` together with a line option is rejected, as a validation error that names both parameters. `contextLines` without `pattern` is also rejected: it would have no effect, and an agent that sets it expects a pattern search.

### The pattern is a bounded regular expression

Node cannot time out a regular expression, so the cost is bounded by shape: the pattern is at most 200 characters, each line is tested on its own and never the whole page, and the search stops at 500 matching lines. The expression is compiled case-insensitive and without the global or sticky flag, so a test never depends on the previous line. A trailing `\r` is left off the line before it is tested, so `$` matches on `\r\n` text; the returned text keeps it. An invalid expression is a validation error in the tool and a `BAD_REQUEST` in the router. These limits do not prevent catastrophic backtracking. A short pattern with nested quantifiers, such as `^(a+)+$`, blocks the server process for seconds on a short line: measured on Node 22, 9.3 s on a 29-character line, and the time doubles with each further character. The expression runs on the event loop, so every client of that process waits. The options are to accept this for a trusted local tool, to run the match in a worker thread with a timeout, or to use a regular expression engine without backtracking; a literal substring match would also remove it. This change implements none of them and leaves the choice to the maintainers.

### The match cap reports what it saw

At 500 matches the search stops. `matchCount` is 500, `matchLimitReached` is true so the response words the count as a lower bound ("the first 500 matching lines"), and `nextLine` is the line after the last returned block, so the caller can continue with the same pattern. The search runs on until it finds a 501st match to know whether more exist: exactly 500 matches report no continuation. A match inside the context of the last block is shown as context and not counted.

### `maxChars` budgets the formatted text

The budget counts the text the caller receives, including block headers and separators. Whole lines are added until the next one would exceed it, and the first line is always included so every call makes progress, the rule chunk mode uses. A block that is cut ends at its last returned line, and its header says so. `nextLine` is the first line left out. When the match cap and the budget both apply, `nextLine` is the smaller of the two continuation lines, so no line between the cut and the last block is skipped. The continuation hint repeats the options the caller set (`pattern`, `contextLines`, `lineEnd`) next to the new `lineStart`, so following it literally keeps the selection. Continuing with `lineStart: nextLine` clips the context of a match near the cut: the lines after the cut that were only context of a returned match are not repeated. They are context, and the next call returns every match from `nextLine` on.

### A range in pattern mode restricts the search and the output

With `pattern`, `lineStart` and `lineEnd` limit which lines are searched, and context is clipped to the range. A continuation call therefore never repeats lines.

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
+       selectPageLines()                   # pure
+       formatPageLines()
formatLineReadResponse()                    # mcpServer.ts: source, blocks, notice
```

Types and signatures:

```ts
/** Line selection of a page read in line mode. */
interface PageLineSelection {
  totalLines: number;
  /** One block for a range, one per merged match window for a pattern. */
  blocks: Array<{ startLine: number; endLine: number; text: string }>;
  /** Lines that matched `pattern` within the range, or null without a pattern. */
  matchCount: number | null;
  /** True when the search stopped at the match cap with matches left; `matchCount` is then a lower bound. */
  matchLimitReached: boolean;
  /** First line not returned because of `maxChars` or the match cap, or null. */
  nextLine: number | null;
}
// PageContentResult gains: lines?: PageLineSelection
// PageContentOptions gains: lineStart?, lineEnd?, pattern?: string, contextLines?

function compilePagePattern(source: string): RegExp;
function selectPageLines(
  text: string,
  options: {
    lineStart?: number;
    lineEnd?: number;
    pattern?: RegExp;
    contextLines: number;
    maxChars?: number;
  },
): PageLineSelection;
function formatPageLines(selection: PageLineSelection): string;
```

Error contract:

- `selectPageLines` and `formatPageLines` throw nothing. A `lineStart` past the last line, or a range with `lineEnd` below `lineStart`, yields no blocks.
- `compilePagePattern` throws `SyntaxError` for an invalid expression. `ReadPageTool` and the router reject one before the store sees it, so a read through either never reaches it.
- `ReadPageTool.execute` throws `ValidationError` for an out-of-range option, an invalid expression, `contextLines` without `pattern`, or `startChunk > 0` with a line option.
- The router answers `BAD_REQUEST` for the same violations.

Formatting and constraints:

- A returned line is `<number>: <text>`, numbers unpadded. A block starts with `> Lines <start>-<end>`, followed by ` of <total>` for a range; blocks are separated by a line `---`. Overlapping and adjacent windows merge.
- The MCP response is `> Source: <url>`, the formatted lines, then a notice: the match count (worded as "the first N" when the cap was reached) and, when cut, the continuation call for a pattern; `> Showing lines <a>-<b> of <total>` and the continuation call for a cut range. No match, and `lineStart` past the end, get a one-line message.
- A page without a trailing newline and one with it have the same line count.
- Without line options neither the store result nor the MCP text changes.
