# Spec Delta

## MODIFIED Requirements

### Requirement: JSON Match Scope
For JSON, the system SHALL NOT promote to the top level, which is the whole document; it SHALL use the object or array the match opens (a key whose value is an object or array), otherwise the one that contains it. A match in a group of small members belongs to the object or array that holds the group: the system SHALL return the group inside that scope's key, opening bracket and closing line, and inside those of the scopes around it, without the scope's other groups and members.

#### Scenario: Match on a JSON value
- **GIVEN** a `server` object longer than `splitter.preferredChunkSize`, in which `"timeout": 30` sits between two members too large to group with it
- **WHEN** a search matches `"timeout": 30` inside the `server` object
- **THEN** the system SHALL return the `server` key and the whole `server` object, inside the document's outer braces
- **AND** SHALL NOT include the document's other properties

#### Scenario: Match on a JSON key that opens an object
- **GIVEN** a `server` object longer than `splitter.preferredChunkSize`
- **WHEN** a search matches the `"server":` key
- **THEN** the system SHALL return that key and its whole object
- **AND** SHALL NOT include the document's other properties

#### Scenario: Match in a group of small members
- **GIVEN** a `resources` object of 40 small objects, longer than `splitter.preferredChunkSize`, so that the splitter groups its members
- **WHEN** a search matches a value inside the 20th member
- **THEN** the system SHALL return the group that holds that member inside the `resources` key, opening bracket and closing line, and inside the document's outer braces
- **AND** SHALL NOT include the other groups of `resources` or the document's other properties

#### Scenario: Matches in two groups of one object
- **GIVEN** the same `resources` object
- **WHEN** a search matches a value in the 5th member and a value in the 30th member
- **THEN** the system SHALL return the groups that hold them inside the `resources` key, brackets and closing line, and inside the document's outer braces
- **AND** SHALL NOT include the groups in between or the document's other properties

#### Scenario: Match on a JSON key past the nesting limit
- **WHEN** a search matches a key nested deeper than `splitter.json.maxNestingDepth`, whose object value is longer than `splitter.preferredChunkSize` and which the splitter stored as text
- **THEN** the system SHALL return that key and its value inside the keys and brackets of the enclosing objects
- **AND** SHALL NOT include the key's sibling properties

#### Scenario: Match on a JSON key whose value is empty
- **WHEN** a search matches a key whose value is `{}` or `[]`
- **THEN** the system SHALL return the chunk that holds that key and its empty object or array, inside the opening and closing lines of the scopes around it

#### Scenario: A document that fits in one chunk
- **GIVEN** a JSON document no longer than `splitter.preferredChunkSize`
- **WHEN** a search matches any value in it
- **THEN** the system SHALL return the whole document
