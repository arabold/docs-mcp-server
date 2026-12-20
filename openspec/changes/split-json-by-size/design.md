# Design

## Context

`JsonDocumentSplitter` walks the parsed document and emits a chunk for every token: an opening bracket, a key, each primitive property, each array element, a closing bracket. Each chunk carries `{level, path}` with the path built from the keys, so that `HierarchicalAssemblyStrategy` can rebuild the object around a match. Nothing merges the chunks: `JsonPipeline` has no `GreedySplitter`, because merging neighbours of different parents would blur the paths that reassembly reads.

The measurements behind this change use public files (CloudFormation, Azure quickstart, OpenAPI and SchemaStore sets, pinned commits) with the default settings. Median chunk 16 to 21 characters before; 3,408 chunks for 154 CloudFormation files before 34,990. Retrieval quality was not measured.

Constraints kept from the existing design:
- The chunks join, in order, into the document; reassembly joins them without a separator.
- `level` equals the length of `path` for every chunk.
- A value deeper than `splitter.json.maxNestingDepth` stays one chunk at its path; a document that would yield more than `splitter.json.maxChunks` chunks is split as plain text; content that does not parse is cut into pieces at path `["invalid-json"]`. A chunk does not grow with the input: a key or value longer than `splitter.maxChunkSize` is cut by the text splitter.

## Goals / Non-Goals

**Goals:**
- Chunks sized for embedding: a node that fits is one chunk, and small members of a larger node share chunks.
- A search result stays bounded: a match returns its own chunk and the structure around it, never the whole object that merely holds its group.
- Reassembly of source code and Markdown is untouched.

**Non-Goals:**
- Folding a key into its opening bracket for oversized nodes, or a closing bracket into the last member. Bracket-only and key-only chunks remain about half of all chunks (60% under 50 characters in the CloudFormation set); they are the structure that reassembly finds scopes by.
- A different splitter per JSON dialect (OpenAPI, CloudFormation, package locks).
- Re-splitting stored pages. See Migration Plan.

## Decisions

### A node fits when it is within `preferredChunkSize`, not `maxChunkSize`

`preferredChunkSize` is the setting that sizes chunks for embedding in the other splitters; `maxChunkSize` is the hard cap. Fitting at the cap would give 5,000-character chunks to a model that is tuned for about 1,500. The fit test counts the node's indentation, its key and its trailing comma, so a chunk is exactly the text it contributes to the page.

### Small members are grouped under the parent's path

Adjacent members that are one chunk each are joined up to `preferredChunkSize` and take the parent's `{level, path}`. The alternative is the path of the group's first member. It leaves reassembly unchanged, but the `<path>` header on a search result and the chunk explorer would then show a member's path for text that holds several. A member that cannot join a group (it is split further, or alone between two large neighbours) keeps its own path.

### Reassembly treats a group as a member, and finds a scope's boundaries by content

A group shares its path with the key, opening bracket and closing line of the object that holds it, so path alone no longer tells them apart. Reassembly for JSON pages therefore calls a chunk a member of its scope when it follows the scope's opening-bracket chunk, and takes a scope's boundaries to be its key chunk, a chunk that holds only an opening bracket, and a chunk that holds only a closing bracket. Both are shapes the splitter produces and nothing else produces: the bracket chunk is the bracket alone, a group has at least two members.

Alternatives:
- *Mark groups in chunk metadata.* Rejected: a stored chunk's metadata is `level`, `path` and `types`; a new `types` value or field is a schema-visible contract for a distinction the content already carries, and old libraries would lack it.
- *Reuse the code rule* (a chunk is a member when a deeper chunk comes before it). Rejected: in a map of small objects no deeper chunk exists, so every group looks like the opening of the whole object. A first attempt that reused the code rule returned the whole map for a match in a flat map: median result 2.5k to 4.9k characters, and 44% to 54% of the results were at least half of their file.

### Keys fold into a value that fits alone, up to `maxChunkSize`

When `"key": value` does not fit but the value alone does, a key chunk followed by one value chunk is joined as long as the result stays within `maxChunkSize`. A lone key chunk before a value chunk gives an embedding nothing to represent. The joined chunk can therefore exceed `preferredChunkSize`; the documentation says so.

### No `GreedySplitter` for JSON

Merging across parents would break the invariant that a chunk's path is its node's or its holder's. The splitter merges inside one parent itself.

## Program Design

```
src/splitter/
~ JsonDocumentSplitter.ts          # fits-test, key folding, grouping of small members
~ JsonDocumentSplitter.test.ts     # size-aware layout, grouping, round trips, escaped keys
src/store/assembly/strategies/
~ HierarchicalAssemblyStrategy.ts  # JSON: members and scope boundaries found by content
~ HierarchicalAssemblyStrategy.test.ts  # flat maps: single and multiple matches
src/scraper/pipelines/
~ JsonPipeline.ts                  # comment only
docs/
~ concepts/content-processing.md, splitter-hierarchy.md, search-result-reassembly.md
~ setup/configuration.md           # json.maxNestingDepth, json.maxChunks, preferredChunkSize rows
```

Signatures (private members of `JsonDocumentSplitter` and `HierarchicalAssemblyStrategy`):

```ts
// JsonDocumentSplitter
private fitSize: number; // min(splitter.preferredChunkSize, maxChunkSize)

/** Emits the node as one chunk when it fits within fitSize. key is set for a property. */
private pushIfFits(value: JsonValue, key: string | undefined, path: string[],
  level: number, indentLevel: number, chunks: Chunk[], isLastItem: boolean): boolean;

/** Joins adjacent single-chunk children into chunks of up to fitSize at the parent's path. */
private mergeRuns(chunks: Chunk[], bodyStart: number, groups: number[],
  parentPath: string[], parentLevel: number): void;

// HierarchicalAssemblyStrategy
/** True when the JSON chunk follows its scope's opening-bracket chunk at the same path. */
private isJsonMember(pageChunks: DbPageChunk[], index: number): boolean;

/** Key, opening bracket and closing chunk of a JSON scope, found by content. */
private jsonScopeBoundaries(pageChunks: DbPageChunk[], scope: ChunkRange): DbPageChunk[];
```

Neither throws: a chunk with no path or no bracket chunk in its scope is treated as a node of its own, as before.

Splitter call stack (only the changed edges):

```
JsonDocumentSplitter.splitText()
    processValue()
+     pushIfFits()                    # whole node as one chunk when it fits; ends the descent
      processObject() / processArray()
        processProperty() / processValue()   # per member
+         pushIfFits(key)             # property that fits, key included
+         key chunk + value chunk     # folded into one when the result is within maxChunkSize
+       mergeRuns()                   # single-chunk members into groups at the parent's path
```

Assembly for a JSON match:

```
HierarchicalAssemblyStrategy.selectChunks()
    selectAroundMatch() / selectAroundMatches()   # now carry isJson
      selectSubtree()
-       opensContainer()                           # code only now
+       isJsonMember()                             # JSON: member of its scope?
        scopeBoundaries() -> jsonScopeBoundaries() # key, bracket, closing; never groups
      findEnclosingScopeBoundaries()               # same boundaries for each enclosing scope
```

Measured cost, median of seven `splitText` calls after one warm-up, default settings: the 2.8 MB SchemaStore file 63 ms before and 124 ms after; the 1.5 MB Hetzner API 47 ms and 109 ms; 0.5 MB 15 ms and 34 ms. The splitter serializes a property keyed, then its value alone when the keyed form does not fit, and each level of an oversized node serializes its subtree again. The cost is accepted: splitting runs once per page at index time.

Measured result size of one match per query (string values, up to 10 per file, same values in every variant; defaults; chunks held in memory). For files above `preferredChunkSize`:

| set | median result before / after (chars) | results of at least half the file, before / after |
|---|---|---|
| CloudFormation (1,252 queries) | 415 / 1,261 | 12% / 5% |
| Azure quickstart (920) | 385 / 1,235 | 12% / 7% |
| OpenAPI (215) | 644 / 1,247 | 2% / 0% |
| SchemaStore (210) | 3,787 / 1,384 | 17% / 9% |

## Risks / Trade-offs

- [A result is a group (about `preferredChunkSize`) where it was one member] → Median result grows from about 0.4k to 1.2k characters for maps of small objects, and shrinks where a leaf match used to return a large parent. A match on a primitive property that stays alone between large members still returns the object that holds it, as before. The largest result on the public sets is about 150 KB (163 KB before), and the chunk settings do not bound it.
- [Scope boundaries are found by content] → A chunk whose entire content is a bracket is taken for a boundary. The splitter emits such a chunk only as a bracket chunk; a piece cut from an oversized string would have to consist of a bracket alone, which is accepted as a corner case. Tests cover the layouts the splitter produces.
- [Libraries hold both layouts after an upgrade] → Assembly handles both. A refresh leaves unchanged pages in the old layout (Migration Plan).
- [More files stay structured instead of falling back to plain text] → Intended, and the reason result size is measured: files made of many small members, such as lock files, used to fall back to text chunks without paths and now keep their structure. On the public sets, 13 of 304 files hit the fallback before and 3 after.
- [Key folding can exceed `preferredChunkSize`] → Bounded by `maxChunkSize`; documented.
- [Oversized pieces lose their structure] → A key, a value or content that does not parse and is longer than `maxChunkSize` is cut as text under the path of its node. A search hit in a piece of invalid JSON still returns the whole document, because all pieces share one path; the indentation and trailing comma of a value may take a chunk a few characters over the limit, as before.

## Migration Plan

No data migration and no setting. Pages indexed before the upgrade keep the one-chunk-per-token layout until they are indexed again. A refresh compares an ETag or a file modification time and skips unchanged pages, so it re-splits only changed pages and pages without a validator. `scrape --replace` re-indexes a version completely. Both layouts assemble correctly.
