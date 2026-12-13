## 1. Routing

- [x] 1.1 Map `text/x-java-source` and `text/x-java` to the language `java`, so that source code pipelines accept them; verify with the table test in `mimeTypeUtils.test.ts` and the routing tests in `PipelineFactory.test.ts` and `SourceCodePipeline.test.ts`.

## 2. Parser

- [x] 2.1 Add `tree-sitter-java` at an exact version, allow its install script, and register `JavaParser` in `LanguageParserRegistry`; verify that the lockfile diff contains only the grammar.
- [x] 2.2 Emit a boundary for each class, interface, enum, record, annotation type, method and constructor, including nested and inner types, and leave lambdas, anonymous classes and local classes inside their method; verify in `JavaParser.test.ts`.
- [x] 2.3 Start a declaration's chunk at the comment block directly above it and keep annotations and modifiers with the declaration; verify that a comment separated by a blank line or trailing other code stays where it is.
- [x] 2.4 Mark every boundary content, and add a structural anchor over the first line of a nested type when its first line holds no comment text, member, field or constant; verify that a one-line nested type, one under a one-line Javadoc and one with a member, field or constant on its first line get no anchor and stay content.
- [x] 2.5 Keep package and import declarations, fields and initializer blocks in the enclosing scope, and use the declarations around a syntax error; verify in `JavaParser.test.ts` and `TreesitterSourceCodeSplitter.test.ts`.
- [x] 2.6 Add TSDoc for the parser and its public methods, including when `hasErrors` is set.

## 3. Splitting and assembly

- [x] 3.1 Verify through the splitter that chunks carry the enclosing types in their path, concatenate to the source, stay within the maximum chunk size, and that a method longer than the maximum keeps its path when it is cut.
- [x] 3.2 Verify through `HierarchicalAssemblyStrategy` that a match in a top-level class returns the class, that a match in a nested class returns it inside the opening and closing of its outer class, and that a match in a class Javadoc, field or constant returns the same classes.
- [x] 3.3 Verify through a store search that the Javadoc and fields of classes are found.

## 4. Documentation

- [x] 4.1 Update `source-code-splitter.md`, `splitter-hierarchy.md` and `supported-formats.md`, and remove the statement that Java is indexed as plain text.
