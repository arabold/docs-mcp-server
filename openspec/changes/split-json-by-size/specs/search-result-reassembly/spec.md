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

### Requirement: Enclosing Scope Chunks
For each scope that encloses the promoted ancestor (limited by `assembly.maxParentChainDepth`, default 10), the strategy SHALL add its **opening and closing chunks** (its own-path chunks before its first and after its last nested member; for JSON only its key, opening bracket and closing line) but none of its other members. A scope SHALL open at the first chunk of the run inside its path that precedes the ancestor, so what lies between its declaration and the ancestor is not included.

#### Scenario: Class inside a namespace
- **WHEN** a search matches a method of a class declared inside a namespace
- **THEN** the system SHALL return the whole class and the namespace's opening and closing lines
- **AND** SHALL NOT include the namespace's other members

#### Scenario: Match on a class declaration inside a namespace
- **WHEN** a search matches the declaration line of a class declared inside a namespace
- **THEN** the system SHALL return the whole class and the namespace's opening and closing lines
- **AND** SHALL NOT include the namespace's other members

#### Scenario: Statement between a scope's declaration and the match
- **WHEN** a namespace declares a class, then a statement, then a second class, and a search matches a method of the second class
- **THEN** the system SHALL return the namespace's declaration line, the whole second class and the namespace's closing brace
- **AND** SHALL NOT include the statement or the first class

#### Scenario: Match in a group of a nested JSON object
- **GIVEN** a `resources` object whose members are grouped, inside a `stack` object whose members are grouped too
- **WHEN** a search matches a value inside one member of `resources`
- **THEN** the system SHALL return that member's group inside the keys, opening brackets and closing lines of `resources` and `stack`
- **AND** SHALL NOT include the other groups of `stack`

#### Scenario: Enclosing scope without its own chunk
- **WHEN** a scope that encloses the promoted ancestor has no chunk at its own path
- **THEN** that scope SHALL add nothing to the result

### Requirement: Common Ancestor Members
For multiple matches in the same document, the strategy SHALL find the **common ancestor path** (longest common prefix of the matches' paths) and, within the scope at that path, include the chunks at the path itself, such as fields or statements, or for JSON its key, brackets and closing line. When the matches share no path, this adds nothing; each match still comes back inside its own scopes' opening and closing chunks.

#### Scenario: Multiple matches without a common path
- **WHEN** a search matches a method of one top-level class and a method of another
- **THEN** the system SHALL return each method inside its own class's opening and closing lines
- **AND** SHALL NOT include the code between the two classes
