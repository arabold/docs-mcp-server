# page-reading Specification

## ADDED Requirements

### Requirement: Read a page by line range
`read_page` SHALL return only the lines of a stored page from `lineStart` to `lineEnd`, inclusive, each prefixed with its line number, under a header that names the range and the page's line count. Both SHALL be integers of at least 1, defaulting to the first and the last line, and a `lineEnd` below `lineStart` SHALL be rejected. For source code the lines SHALL be the original file's; for other content they are the lines of the page as stored.

#### Scenario: Range inside the page
- **WHEN** a page has 10 lines and a caller reads lines 3 to 5
- **THEN** the response SHALL contain exactly those three lines, numbered 3, 4 and 5, and SHALL state that they are lines 3-5 of 10

#### Scenario: End past the last line
- **WHEN** a page has 10 lines and a caller reads lines 9 to 99
- **THEN** the response SHALL contain lines 9 and 10

#### Scenario: Start past the last line
- **WHEN** a page has 10 lines and a caller reads from line 50
- **THEN** the response SHALL say that line 50 is past the end of the page and that the page has 10 lines, and SHALL NOT be an error

### Requirement: Filter a page by text
When `contains` is given, `read_page` SHALL return the lines that contain that text, ignoring case and Markdown backslash escapes in the stored line, with `contextLines` lines around each, in blocks that name their line range, and SHALL state the match count. `contains` SHALL be a plain non-empty text. `contextLines` SHALL be 0 to 20 (default 2) and only valid with `contains`. `lineStart` and `lineEnd` SHALL restrict the search.

#### Scenario: Match with default context
- **WHEN** only line 5 of a 10-line page contains the text and `contextLines` is not given
- **THEN** the response SHALL contain one block with lines 3 to 7, and SHALL state that one line matched

#### Scenario: Matches close together
- **WHEN** lines 3 and 5 match and `contextLines` is 1
- **THEN** the response SHALL contain one block with lines 2 to 6

#### Scenario: Matches far apart
- **WHEN** lines 2 and 8 match and `contextLines` is 0
- **THEN** the response SHALL contain two blocks, each under its own header, separated by a line `---`

#### Scenario: No match
- **WHEN** no line in the searched range contains the text
- **THEN** the response SHALL say that no line contains it, and SHALL give the page's line count

#### Scenario: Case is ignored
- **WHEN** a line contains `ERROR` and a caller searches for `error`, or the reverse
- **THEN** the line SHALL match

#### Scenario: Code is found literally
- **WHEN** a caller searches for `foo(bar)`, `items[0]` or `a|b`
- **THEN** only lines that contain that exact text, ignoring case, SHALL match

#### Scenario: Markdown escapes in stored text are ignored
- **WHEN** a stored line is `Set MY\_API\_KEY first` and a caller searches for `MY_API_KEY`
- **THEN** the line SHALL match and SHALL be returned as stored, with its escapes
- **AND** a search for `MY\_API\_KEY` SHALL match it too, and a line SHALL count once when both forms match

#### Scenario: Many matches
- **WHEN** more than 500 lines contain the text
- **THEN** the match count SHALL be the number of all of them

#### Scenario: Invalid input
- **WHEN** a caller passes an empty `contains`, or `contextLines` without `contains`
- **THEN** the call SHALL be rejected

### Requirement: Line mode budget and continuation
In line mode, `maxChars` SHALL bound the text of the response on whole lines. When lines were left out because of `maxChars`, the response SHALL name the line number to pass as `lineStart` to continue, and SHALL say to keep the same `contains` text and, when the caller set them, the same `contextLines` and `lineEnd`.

#### Scenario: Response cut at the budget
- **WHEN** a range does not fit in `maxChars`
- **THEN** the response SHALL end after a whole line and SHALL name the first line left out as the `lineStart` to continue from

#### Scenario: Continuation keeps the selection
- **WHEN** a cut response answers a call that set `lineEnd`, or `contains` with `contextLines`
- **THEN** the continuation SHALL name those options with their values next to the `lineStart` to continue from

### Requirement: Cut a first line longer than the budget
The first line of a line mode response SHALL always be returned. When it alone is longer than `maxChars`, it SHALL be cut so that the text of the response stays within `maxChars`, and the response SHALL say that the line was cut. A cut line SHALL NOT be continued inside the line.

#### Scenario: First line longer than the budget
- **WHEN** the first requested line is longer than `maxChars`, as in a minified script of one line
- **THEN** the response SHALL contain that line cut within `maxChars` and SHALL say that it was cut, and SHALL name the next line as the `lineStart` to continue from when one follows

### Requirement: Chunk mode unchanged
Without `lineStart`, `lineEnd` and `contains`, `read_page` SHALL answer exactly as before these options existed: a window of whole chunks, continued with `startChunk`. A `startChunk` above 0 together with a line option SHALL be rejected, naming both parameters. `startChunk` 0 SHALL be accepted with a line option.

#### Scenario: No line options
- **WHEN** a caller reads a page with only `startChunk` and `maxChars`
- **THEN** the response SHALL be the same as it was before line options existed

#### Scenario: Chunk start with a line option
- **WHEN** a caller passes `startChunk` 2 and `lineStart` 10
- **THEN** the call SHALL be rejected with a message that names both parameters
