# Spec Delta

## Purpose

Defines how a JSON document is cut into chunks for indexing: when a part of the document stays whole, how a larger part is split, the size bounds on the chunks, and the guarantee that the chunks join back into the document.

## ADDED Requirements

### Requirement: A node that fits stays in one chunk

A JSON object, an array, or a property whose value is an object or an array SHALL be one chunk when its text, with its indentation, its key and its trailing comma, is no longer than `splitter.preferredChunkSize`. A document that fits is therefore a single chunk. Every chunk SHALL carry the path of the node it holds, built from the keys and array indexes below `root`, and a level equal to the length of that path.

#### Scenario: A small document
- **WHEN** a JSON document of 400 characters is split
- **THEN** the result SHALL be one chunk with the path `["root"]`

#### Scenario: A small node in a large document
- **GIVEN** a document larger than `splitter.preferredChunkSize` with a property `"server"` whose object value, with its key, fits
- **WHEN** the document is split
- **THEN** the property `"server"` SHALL be held by a single chunk, never cut into its members

#### Scenario: Empty containers
- **WHEN** a document that is `{}` or `[]` is split
- **THEN** the result SHALL be one chunk holding it

### Requirement: A larger node is split along its members

A node that does not fit SHALL be split into an opening chunk, its members and a closing chunk, each member split by the same rule. Adjacent members that are one chunk each SHALL be grouped into chunks no longer than `splitter.preferredChunkSize`, and a group SHALL carry the path of the node that holds its members. A member that cannot join a group SHALL keep its own path.

#### Scenario: Small members of a large object are grouped
- **GIVEN** an object with 12 small string properties that together exceed `splitter.preferredChunkSize`
- **WHEN** it is split
- **THEN** its opening and closing chunks SHALL be separate from its members
- **AND** its members SHALL be held by fewer than 12 chunks, none longer than `splitter.preferredChunkSize`
- **AND** each of those chunks SHALL carry the path of the object

#### Scenario: A member too large to group keeps its path
- **GIVEN** an object with small members and one member whose text exceeds `splitter.preferredChunkSize`
- **WHEN** it is split
- **THEN** the large member's chunks SHALL carry that member's path
- **AND** the small members next to it SHALL form groups on either side of it, never one group across it

#### Scenario: A key joins the chunk that holds its value
- **GIVEN** a property whose value fits in one chunk but not together with its key
- **WHEN** the object that holds it is split
- **THEN** the key SHALL be in the same chunk as the value, as long as that chunk is no longer than `splitter.maxChunkSize`

#### Scenario: An oversized string
- **WHEN** a property value is a string longer than `splitter.maxChunkSize`
- **THEN** the key and the pieces of the value SHALL carry the property's path
- **AND** the chunks joined in order SHALL parse to the original document

### Requirement: Chunks join into the document

The chunks of a document, joined in order with no separator, SHALL parse as JSON and equal the original document. This SHALL hold for every value of `splitter.preferredChunkSize` and `splitter.maxChunkSize`, for keys that contain quotes, backslashes or control characters, and for a value stored as text because of the nesting limit, including when a sibling follows it.

#### Scenario: Keys that need escaping
- **WHEN** a document with the keys `quo"te`, `^\d+$` and `back\slash` is split
- **THEN** the chunks joined in order SHALL parse to the original document

#### Scenario: A deep value followed by a sibling
- **GIVEN** a value deeper than `splitter.json.maxNestingDepth` and longer than `splitter.maxChunkSize`, followed by another property
- **WHEN** the document is split
- **THEN** the chunks joined in order SHALL parse to the original document

### Requirement: Limits that bound the layout

A node larger than `splitter.preferredChunkSize` that lies deeper than `splitter.json.maxNestingDepth` SHALL stay one chunk at its path, and SHALL be cut into pieces of plain text only when it is longer than `splitter.maxChunkSize`. A document that would yield more chunks than `splitter.json.maxChunks` SHALL be split as plain text instead.

No chunk SHALL grow with the size of its input: content that does not parse, and a key or value longer than `splitter.maxChunkSize`, SHALL be cut into pieces.

#### Scenario: Chunk count limit
- **GIVEN** a document that yields more than `splitter.json.maxChunks` chunks at the structured layout
- **WHEN** it is split
- **THEN** the result SHALL be plain-text chunks with an empty path

#### Scenario: Depth limit
- **GIVEN** a large node nested deeper than `splitter.json.maxNestingDepth`
- **WHEN** it is split
- **THEN** it SHALL not be broken into its members below that depth

#### Scenario: Invalid JSON
- **WHEN** the content does not parse, for example a truncated document or JSON with comments and blank lines
- **THEN** the pieces joined in order SHALL equal the trimmed content
- **AND** no piece SHALL be longer than `splitter.maxChunkSize`
- **AND** every piece SHALL have the path `["invalid-json"]`

#### Scenario: A very long value
- **GIVEN** a string value longer than `splitter.maxChunkSize`
- **WHEN** the document is split
- **THEN** no chunk SHALL exceed `splitter.maxChunkSize` by more than the indentation and trailing comma that the layout adds to a value
- **AND** the chunks joined in order SHALL parse to the original document

#### Scenario: A very long key
- **GIVEN** a property whose key is longer than `splitter.maxChunkSize`
- **WHEN** the document is split
- **THEN** no chunk SHALL be longer than `splitter.maxChunkSize`
- **AND** the chunks joined in order SHALL parse to the original document
