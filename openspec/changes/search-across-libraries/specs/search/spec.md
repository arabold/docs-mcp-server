# search Specification Delta

## ADDED Requirements

### Requirement: Library Selection
The search entry points SHALL accept `library` as one name, a comma-separated list of names, or a prefix glob: a name ending in `*` that matches every library whose name starts with the text before it. Names and prefixes SHALL match like every library lookup. A library whose name equals the whole argument SHALL be searched as that one library. When `library` is omitted, every library SHALL be searched. The command line takes `*` for every library.

#### Scenario: List and glob
- **GIVEN** the libraries `react`, `vue`, `@tanstack/query` and `@tanstack/router`
- **WHEN** a caller searches `react,vue`, and then `@tanstack/*`
- **THEN** the first search SHALL cover `react` and `vue`, and the second `@tanstack/query` and `@tanstack/router`

#### Scenario: No library given
- **WHEN** a caller searches without `library`
- **THEN** every library SHALL be searched

### Requirement: Unmatched Library
A search SHALL fail, without searching, when a name or glob in `library` matches no library, and the error SHALL name it. A `library` that is empty or only whitespace SHALL fail the same way, and the error SHALL tell the caller to omit it to search every library.

#### Scenario: A glob matches nothing
- **WHEN** a caller searches `@nuxt/*` and no library name starts with `@nuxt/`
- **THEN** the search SHALL fail with an error naming `@nuxt/*`

#### Scenario: One name of a list is unknown
- **WHEN** a caller searches `react,angualr` and no library is named `angualr`
- **THEN** the search SHALL fail with an error naming `angualr`

### Requirement: Search of One Library
A search that covers one library, whether `library` is its plain name or a list or glob that matches only it, SHALL return the same results and raise the same errors as a search of that library by its plain name. Its results SHALL NOT name a library.

#### Scenario: A glob that matches one library
- **GIVEN** a library `vue` and no other name that starts with `vu`
- **WHEN** a caller searches `vu*` and `vue` for the same query
- **THEN** both searches SHALL return the same results

### Requirement: Cross-Library Ranking
A search over several libraries SHALL return one list of at most `limit` results, ordered by how well each result matches the query, not by its position within its own library. Each result SHALL name its `library`. With vector search the order SHALL weigh vector similarity and full-text relevance by `search.weightVec` and `search.weightFts`; without it the full-text relevance SHALL order the results. Results that match equally SHALL keep library order.

#### Scenario: The best match is not first in library order
- **GIVEN** two libraries whose best hit for a query is each the first result of its library
- **AND** the hit of the library that sorts second matches the query better
- **WHEN** a caller searches both libraries
- **THEN** the better match SHALL come first

### Requirement: Results Per Library
When `perLibrary` is a whole number from 1 to 100, a search SHALL return the best N results of each searched library instead of a merged list. The results SHALL be grouped by library in the order the libraries were given, or in name order for a glob or an omitted library, and each group SHALL keep its library's order. `limit` SHALL NOT apply. Through the web API and a remote worker the cap is 50, as for `limit`.

#### Scenario: Two results of each library
- **WHEN** a caller searches `react,vue` with `perLibrary` 2
- **THEN** the results SHALL be the 2 best results of `react`, then the 2 best of `vue`

### Requirement: Version Across Libraries
A `version` SHALL apply to each searched library as it applies to a search of one library. A library with neither a matching version nor unversioned documentation SHALL be left out of a search over several libraries. An exact match SHALL require a version and SHALL return no results for a library that lacks it.

#### Scenario: One library has the version
- **GIVEN** `react` with version `19.0.0` and `vue` with version `3.5.0`
- **WHEN** a caller searches `react,vue` with version `19.x`
- **THEN** the results SHALL come from `react` alone

#### Scenario: A library with only unversioned documentation
- **GIVEN** `react` with version `19.0.0`, `vue` with version `3.5.0` and `docs-kit` with unversioned documentation only
- **WHEN** a caller searches `react,vue,docs-kit` with version `19.x`
- **THEN** the results SHALL come from `react` and `docs-kit`

### Requirement: Libraries Without Documents
A search over several libraries SHALL leave out a library that has nothing indexed yet, such as one whose first indexing job is queued, running or failed, and SHALL fail only when no library can be searched. A remote worker SHALL NOT change this.

#### Scenario: A library still being indexed
- **GIVEN** `react` and `vue`, and `svelte` whose first indexing job has not stored a document
- **WHEN** a caller searches without `library`
- **THEN** the results SHALL come from `react` and `vue`

#### Scenario: No library can be searched
- **GIVEN** `react` with version `19.0.0` and `vue` with version `3.5.0`
- **WHEN** a caller searches `react,vue` with version `2.x`
- **THEN** the search SHALL fail with an error that no library has a version matching `2.x`
