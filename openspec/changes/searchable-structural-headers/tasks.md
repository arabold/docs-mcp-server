## 1. Splitter

- [x] 1.1 Emit an anchor, an empty chunk typed `["code", "structural"]` with the boundary's path, before the first segment of every structural boundary that has a parent boundary, and type every segment as content; verify in `TreesitterSourceCodeSplitter.test.ts` that the doc comment, decorator or annotation, signature, fields and constants of a TypeScript, Python and Java class are in chunks that are not structural, that only nested declarations get an anchor, and that the chunks still concatenate to the source within the maximum chunk size.
- [x] 1.2 Mark every Java type a structural boundary and remove the first-line anchor rule from `JavaParser`; verify in `JavaParser.test.ts` that types are structural and methods and constructors are content.
- [x] 1.3 Start a Python boundary at its decorators and at the comment block directly above, and find the comments of a Python and a TypeScript declaration by `previousSibling`; verify in `PythonParser.test.ts`, `TypeScriptParser.test.ts` and `TreesitterSourceCodeSplitter.test.ts` that decorators (stacked, with arguments, on a nested class) are in the chunk of their declaration with its path, that a nested decorated class opens with the anchor before its decorators, and that a file gives the same boundaries in isolation, after other files and with fresh node wrappers.

## 2. Store

- [x] 2.1 Store a chunk without text and give it no vector, and send only the other chunks for embedding; verify in `DocumentStore.test.ts` that vector search still finds the neighbouring chunks, and that full-text search works without embeddings.

## 3. Assembly

- [x] 3.1 Verify through `HierarchicalAssemblyStrategy` in TypeScript, Python and Java that a match in a top-level class returns the class, a match in a nested class returns it inside the opening and closing of its outer scope, and a match in a class doc comment or field returns the same classes.
- [x] 3.2 Verify through a store search that the doc comment and fields of classes are found in TypeScript, Python and Java.

## 4. Documentation

- [x] 4.1 Update `source-code-splitter.md`, `splitter-hierarchy.md`, `data-storage.md` and `search-result-reassembly.md`, and the contradicting text of `add-java-source-splitting`.
