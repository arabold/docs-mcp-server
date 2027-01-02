# Tasks

## 1. Implementation

- [x] 1.1 Select numbered lines by range or by a contained text with context, merge overlapping windows and bound the output by `maxChars`
- [x] 1.2 Add the line options and the line selection, with start and end lines only, to the page content types
- [x] 1.3 Read a page by line in `getPageContent` from the assembled chunks of the page
- [x] 1.4 Accept and bound the options in the tRPC input schema
- [x] 1.5 Validate the options in `ReadPageTool` and pass them through
- [x] 1.6 Add the inputs to the `read_page` schema and description, and format the response with block headers and a notice

## 2. Tests

- [x] 2.1 Line selection: range, clamped end, start past the end, context, merged windows, restricted range, case, text with regular expression characters, Markdown backslash escapes, more than 500 matches, budget with several blocks, a first line longer than the budget cut at it (single-line script included), continuation, `\r\n`
- [x] 2.2 `getPageContent`: source page, `lineEnd` alone, Markdown page, a match through stored escapes, single-line script cut at `maxChars`, unchanged result without line options
- [x] 2.3 Router: bounds, valid options reach the service
- [x] 2.4 `ReadPageTool`: `startChunk` with a line option, `contextLines` without `contains`
- [x] 2.5 MCP responses: range with continuation, `lineEnd` passed on and repeated in the continuation, text search blocks, a match count above 500, no match, a cut first line, start past the end, no line options sent by default
- [x] 2.6 E2E: an indexed source file read by range and by contained text returns the file's own lines

## 3. Documentation

- [x] 3.1 Document the inputs and the line numbering in `docs/guides/mcp-clients.md`
- [x] 3.2 Describe line mode in `docs/concepts/search-result-reassembly.md`

## 4. Specification

- [x] 4.1 Write the `page-reading` spec
- [x] 4.2 Validate the change and the specs with openspec
