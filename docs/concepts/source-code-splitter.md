# Source Code Splitter

`TreesitterSourceCodeSplitter` ([src/splitter/treesitter/](../../src/splitter/treesitter/)) splits files for `SourceCodePipeline`. For a language with a tree-sitter parser, it cuts the file at its declarations: each function, method, class or interface becomes its own chunk, with a path made of the names of the declarations around it. For every other language, it cuts by size only.

The chunks are built for `HierarchicalAssemblyStrategy`, which rebuilds the code around a search match, for example the whole class around a matched method. See [Search Result Reassembly](search-result-reassembly.md). [Supported Formats](supported-formats.md#source-code) lists which files reach this splitter.

## Principles

Concatenation reproduces the file. The chunks cover every line of the file exactly once, in order, whitespace included, so assembly can join any run of neighboring chunks and get the original source back. The splitter tests assert this for TypeScript, Python, Java and Go. The one exception is a very long line, described under [How a File Is Cut](#how-a-file-is-cut).

Each declaration gets its own chunk. Boundaries come from the syntax tree. In TypeScript and JavaScript they are classes, interfaces, type aliases, enums, namespaces and modules, import statements, functions, methods, constructors, and variables declared outside a function body. In Python they are classes, functions and import statements. In Java they are classes, interfaces, enums, records, annotation types, methods and constructors, nested and inner types included; package and import declarations, fields and initializer blocks get no boundary of their own and belong to the declaration around them. In Go they are functions, methods, type declarations, and const and var declarations; a grouped `type ( ... )`, `const ( ... )` or `var ( ... )` block is one declaration, and the `package` clause and the imports belong to no declaration. A function declared inside another function's body stays part of that body, and so do the lambdas, anonymous classes and local classes inside a Java method and the function literals and the local types, constants and variables of a Go function, while the methods of a class or interface and the declarations inside a namespace get chunks of their own.

Comments stay with their code. A block of comments directly above a declaration starts that declaration's chunk, even across an `export` keyword. In Java, a Javadoc or comment block on its own lines directly above a declaration starts that declaration's chunk, and its annotations and modifiers belong to the declaration itself. A comment that trails other code, or that a blank line separates from the declaration, stays where it is. In Go, a run of `//` lines or a block comment directly above a declaration starts that declaration's chunk; a file header, a package comment and any comment that a blank line separates from the declaration stay where they are. Python docstrings sit inside the body and need no special handling.

Paths come from declaration names. A method's path is `["ClassName", "methodName"]`, and its level is the path's length. Code outside every declaration has an empty path at level 0. In Go, a method is declared outside its type, so it is a top-level declaration named after its receiver: the path of `func (s *Server[T]) Start()` is `["Server.Start"]`. A grouped declaration is named after its first names, such as `Red, Green, Blue, ...`. The file name is not part of the path, because the page URL already identifies the file.

Structural chunks anchor assembly. Except in Java and Go, where types are content (see below), classes, interfaces, type aliases, enums, namespaces, modules and imports are structural; functions, methods, constructors and variables are content. The first chunk of a structural declaration, which holds its documentation, its signature and anything before its first member, gets the types `["code", "structural"]`. Every other chunk gets `["code"]`. `HierarchicalAssemblyStrategy` looks for the nearest structural ancestor of a match to decide how much code to return. Every Go declaration is content: a Go type holds no declarations of its own, and a structural chunk is never returned as a search match, so marking a type structural would hide it and its documentation from search.

Search skips structural chunks, so what a structural chunk holds cannot be found. Of a Java type, search misses at most the first line of a nested type. Java types are content, so the Javadoc, annotations, signature, fields and constants of a class, interface, enum, record or annotation type are searchable. A type nested in another type also gets a structural chunk that holds only its first line, usually the opening `/**` of its Javadoc, or its signature when it has none. The rest of the type's header stays searchable content with the type's path. A top-level type needs no structural chunk: for a match inside it, assembly falls back to the top-level element named by the first path segment, which is that type. A nested type needs the anchor; without it, a match inside the type would bring the whole outermost type instead of the nested type inside the opening and closing chunks of its outer types. The anchor is added only when the first line holds nothing worth finding: the type spans more than one line, no member, field, constant, nested type or initializer starts on the line, and no comment has text on it (a one-line Javadoc, block or `//` comment, or a `/**` followed by text that goes on in the next line; a bare `/**` or `/*` has none). Annotations on the line do not count. A nested type that gets no anchor stays content, so it is searchable in full; a match inside it is promoted to the top-level type.

## How a File Is Cut

```mermaid
graph TD
    A[Source text and MIME type] --> B{Parser for the MIME type}
    B -->|none| F[Size-only split]
    B -->|found| C[Parse with tree-sitter]
    C -->|parsing throws| F
    C --> D{Declarations found}
    D -->|none| F
    D -->|some| E[Cut at the first and last line of each declaration]
    E --> G[Give each segment the path of its innermost declaration]
    G --> H[Split segments longer than maxChunkSize]
    F --> I[Chunks]
    H --> I
```

The splitter cuts the file at the lines where declarations start and end, and gives each segment the path of the innermost declaration that contains it. A class therefore yields a chunk for its header, one for each method, and one for each stretch of code between or after its members, such as the closing brace; all of them except the methods carry the class's path. Whitespace-only segments join the chunk that follows them.

A segment longer than `splitter.maxChunkSize` goes to `TextContentSplitter`, which cuts it at blank lines, then line breaks, then spaces. The pieces keep the segment's path. Cuts at blank lines and line breaks keep the text intact. A segment that contains a line longer than `maxChunkSize` is cut at spaces instead, and the whitespace at those cuts is not kept exactly.

`LanguageParserRegistry` maps MIME types to parsers. `TypeScriptParser` handles TypeScript, TSX, JavaScript and JSX with one grammar family, and picks the TSX grammar when the source looks like JSX. `PythonParser` handles Python, `JavaParser` handles Java, and `GoParser` handles Go.

## Fallbacks

The splitter falls back to a size-only split when the MIME type has no parser, when parsing throws, or when the parse finds no declarations. A size-only split keeps the file as one chunk with an empty path if it fits in `splitter.maxChunkSize`, and otherwise cuts it with `TextContentSplitter`.

A parse with syntax errors logs a warning, and the splitter uses the declarations tree-sitter still recognized. The code around them becomes part of the surrounding chunks.

A file longer than `splitter.treeSitterSizeLimit` is parsed only up to that limit, cut at a line break, because the tree-sitter binding fails on longer input. Declarations in the parsed part become chunks as usual. The rest of the file becomes chunks with an empty path.

## No Size Merging

`SourceCodePipeline` does not pass these chunks through `GreedySplitter`, unlike the Markdown and text pipelines. Merging small neighbors would put unrelated declarations in one chunk and lose the paths that hierarchical assembly depends on. A small chunk, such as a one-line method, is still a meaningful search target. `JsonPipeline` skips merging for the same reason.

## Adding a Language

A new language needs a `LanguageParser` (see [parsers/types.ts](../../src/splitter/treesitter/parsers/types.ts)) whose `extractBoundaries()` returns the declarations, each classified as structural or content, and a registration in `LanguageParserRegistry`. Its MIME type must also have a language mapping in `MimeTypeUtils.extractLanguageFromMimeType()`, or `SourceCodePipeline` never receives the file.
