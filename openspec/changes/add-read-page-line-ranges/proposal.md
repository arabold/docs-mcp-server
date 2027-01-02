# Proposal

## Why

`read_page` returns a page in windows of whole chunks. An agent that needs ten lines of a long source file, or every place a name occurs in a page, has to read the page in chunk windows and search the text itself, which spends context on content it does not need. The chunk positions also say nothing about where a passage sits in the file, so the agent cannot ask for "the lines around the match" or report a line number back to the user. Issue #705 asks for line ranges and a text filter on `read_page`.

## What Changes

- `read_page` takes `lineStart` and `lineEnd` (1-based, inclusive) and returns only those lines of the stored page, each prefixed with its line number.
- `read_page` takes `contains`, a text matched without regard to case, and through Markdown backslash escapes in the stored line, and returns the lines that contain it with `contextLines` lines around them (default 2). Each block carries its line range, blocks are separated, and the response states how many lines matched. `lineStart` and `lineEnd` restrict the search to a range.
- Line mode reads the page as `read_page` assembles it. For source code the line numbers are those of the original file; for other content they count lines of the page as stored.
- `maxChars` bounds the response in whole lines. A first line that is longer than `maxChars` is cut at `maxChars` and the response says so; one line can be a whole page, as in minified code. A response that stops early names the `lineStart` to continue from.
- `startChunk` must be 0 in line mode. Without line options `read_page` answers as before.
- The search text is a plain substring, so it needs no escaping and has no expression that can backtrack; the search has no match limit and the reported match count is the real total. Regular expressions can follow if someone needs them.
- The options reach the store through `getPageContent`, so a coordinator started with `--server-url` receives only the selected text.

## Capabilities

### New Capabilities
- `page-reading`: reading a stored page by line range or by text, with numbered lines, a size budget and a continuation hint, next to the existing chunk windows.

## Impact

- `src/store/pageLines.ts` (new): line selection and formatting, without I/O.
- `src/store/DocumentManagementService.ts`, `src/store/types.ts`: line mode in `getPageContent` and the new option and result fields.
- `src/store/trpc/router.ts`: input schema for the new options.
- `src/tools/ReadPageTool.ts`, `src/mcp/mcpServer.ts`: validation, tool schema and description, response formatting.
- `docs/guides/mcp-clients.md`, `docs/concepts/search-result-reassembly.md`: the new inputs and the line numbering.
- No schema migration, no new dependency, no stored line index. A read without line options is unchanged.
