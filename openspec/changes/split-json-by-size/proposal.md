# Proposal

## Why

The JSON splitter emits one chunk per structural token: a brace, a key, a property, an array element. On public infrastructure and API files the median chunk is 16 to 21 characters, 75% to 89% of the chunks are under 50 characters, and a CloudFormation template yields 227 chunks on average. A chunk that short holds a key or a bracket, which gives an embedding little to represent; each chunk also costs an embedding call and a row, and a file above `splitter.json.maxChunks` falls back to plain-text splitting and loses its structure. The size settings that govern every other splitter (`splitter.preferredChunkSize`, `splitter.maxChunkSize`) do not reach JSON.

The same code also joins into invalid JSON in two cases: a key that contains a quote, a backslash or a control character, and a value stored as text past `splitter.json.maxNestingDepth` that is followed by a sibling. Both are fixed in separate commits that precede this change.

## What Changes

- A JSON node (object, array, or a property whose value is one) that fits within `splitter.preferredChunkSize` is one chunk, so a small file is a single chunk at `root`. A larger node keeps an opening chunk, its members and a closing chunk. Adjacent members that are one chunk each are grouped into chunks of up to `splitter.preferredChunkSize` and take the path of the node that holds them.
- `splitter.preferredChunkSize` now also tunes JSON. Fewer, larger chunks; files that used to exceed `splitter.json.maxChunks` and fall back to plain text stay structured.
- Reassembly recognises the new chunks. A match in a group of members comes back as that group alone, inside the key, brackets and closing line of the object that holds it and the brackets of the scopes around it, not as the whole object. Source code and Markdown assembly are unchanged.
- Behaviour users notice: a JSON document up to `splitter.preferredChunkSize` comes back whole from any match. Libraries indexed before the upgrade keep the old chunk layout until their pages are indexed again (see Impact).

## Capabilities

### New Capabilities
- `json-document-splitting`: how a JSON document is cut into chunks: when a node stays whole, how a larger one is split and its small members grouped, the size bounds, the limits that apply, and that the chunks join back into the document.

### Modified Capabilities
- `search-result-reassembly`: the "JSON Match Scope" requirement describes the object a JSON match returns in terms that hold for whole-node chunks and for groups of members.

## Impact

- `src/splitter/JsonDocumentSplitter.ts` — size-aware splitting, grouping of small members.
- `src/store/assembly/strategies/HierarchicalAssemblyStrategy.ts` — JSON members and scope boundaries found by content.
- `src/scraper/pipelines/JsonPipeline.ts` — comment only.
- `docs/concepts/content-processing.md`, `docs/concepts/splitter-hierarchy.md`, `docs/concepts/search-result-reassembly.md`, `docs/setup/configuration.md` — describe the new layout and the two limits.
- No schema migration, no new dependency, no new setting.
- Existing libraries: a refresh decides "unchanged" by ETag or modification time and writes nothing for an unchanged page, so it does not re-split it. A page is re-split when it changed, or when it has no validator (a file inside a local archive, a page fetched through the browser fallback, a server that sends no ETag). To get the new layout for a whole library, scrape it again with `--replace`. Both layouts assemble correctly, so a library with mixed layouts works.
