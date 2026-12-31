## Context

The corpus sources so far take a documentation subdirectory of a repository.

## Decisions

### 1. A public source-code suite

`suites/public-code/` pins four public repositories to commits: google/gson and jhy/jsoup for Java, spf13/cobra and gin-gonic/gin for Go. Each source takes the repository root and lists the main source and the README, so a library holds code and documentation, and a golden page is the file's path in its repository. Tests, test data and examples are excluded. The golden set quotes short passages of these projects; its header names their licenses (Apache-2.0 and MIT), repositories and copyright holders.

### 2. The repository root as a source

`root: .` anchors the include patterns at the repository root, so a golden page is the file's path in the repository. Hidden paths such as `.git` are not indexed.

## Program Design

```
tests/search-accuracy/
~ corpus.ts               # root "." anchors include patterns at the repository root; sparsePatterns() exported
~ corpus.test.ts          # sparsePatterns() for a subdirectory and for "."
~ README.md               # the public code suite
+ suites/public-code/     # corpus.yaml, golden.yaml, baseline.json
```

## Risks

- The public suite's golden set is a draft written by a language model and awaits review, and the suite is a second dataset to keep when splitters change.
- The public suite's baseline holds the full-text mode only. Whoever runs the vector or hybrid mode with a model records it.
