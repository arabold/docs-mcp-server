# Spec Delta

## Purpose

Defines how include and exclude patterns, including the built-in default exclusions, decide which discovered links a scrape follows, and how a rejected link is reported.

## ADDED Requirements

### Requirement: Pattern syntax and precedence

A pattern wrapped in `/…/` SHALL be a regular expression; any other pattern SHALL be a glob where `*` stays within one path segment and `**` spans segments. A link matching any exclude pattern SHALL be rejected, even when it also matches an include pattern. With no include patterns, every link not excluded SHALL be accepted.

#### Scenario: Exclude takes precedence
- **GIVEN** include pattern `/users/*` and exclude pattern `/users/admin*`
- **WHEN** the link `https://example.com/users/admin-panel` is discovered
- **THEN** it is rejected

#### Scenario: Regex pattern
- **GIVEN** exclude pattern `/\/v[0-9]+\//`
- **WHEN** the link `https://example.com/docs/v2/intro` is discovered
- **THEN** it is rejected

### Requirement: Default exclusions apply only without user exclude patterns

When the caller supplies no `excludePatterns`, the scraper SHALL apply the built-in default exclusions (changelogs, licenses, test, build, archive and non-English locale folders, and similar). When the caller supplies `excludePatterns`, including an empty list, those patterns SHALL replace the defaults entirely.

#### Scenario: Defaults without user patterns
- **WHEN** a scrape without `excludePatterns` discovers `https://example.com/docs/CHANGELOG.md`
- **THEN** the link is rejected

#### Scenario: Empty list disables defaults
- **WHEN** a scrape with `excludePatterns: []` discovers `https://example.com/docs/CHANGELOG.md`
- **THEN** the link is accepted

### Requirement: The scrape tool describes the default exclusions

The `scrape_docs` MCP tool description SHALL state that built-in default exclude patterns apply unless `excludePatterns` is supplied, and that any supplied value, including an empty list, replaces them.

#### Scenario: Tool listing
- **WHEN** an MCP client lists the server's tools
- **THEN** the `scrape_docs` description mentions the default exclude patterns and how `excludePatterns` replaces them

### Requirement: Anchored patterns match the full URL or the absolute path

A regex, and a glob that does not begin with `**/`, SHALL match when it matches the link's full URL, its absolute path with query, or, for `file://` links, its file name. This applies to include and exclude patterns alike.

#### Scenario: Full-URL glob
- **GIVEN** include pattern `https://example.com/docs/v3/**`
- **WHEN** the link `https://example.com/docs/v3/guide` is discovered
- **THEN** it matches

#### Scenario: Absolute-path glob
- **GIVEN** include pattern `/docs/v3/**`
- **WHEN** the link `https://example.com/docs/v3/guide` is discovered
- **THEN** it matches

#### Scenario: Scheme-anchored regex
- **GIVEN** include pattern `/^https:\/\/docs\.python\.org\/3\/library\//`
- **WHEN** the link `https://docs.python.org/3/library/os.html` is discovered
- **THEN** it matches

### Requirement: Match-anywhere exclude globs match only below the scrape root

An exclude glob that begins with `**/` SHALL be matched against the link's path relative to the scrape root directory, with query, and, for `file://` links, its file name. It SHALL NOT match folder names at or above the root. A link outside the root directory SHALL use its whole path. The root directory is the start URL's directory after any depth-0 redirect: the URL itself when it names a folder, its parent when it names a page or file.

#### Scenario: Local folder named like a default exclusion
- **GIVEN** the scrape root `file:///docs-inbox/test` is a folder holding `page.md`
- **AND** no `excludePatterns` are supplied
- **WHEN** the link `file:///docs-inbox/test/page.md` is discovered
- **THEN** it is accepted

#### Scenario: Web root under a default-excluded folder
- **GIVEN** the scrape root `https://example.com/legacy/docs/`
- **AND** no `excludePatterns` are supplied
- **WHEN** the link `https://example.com/legacy/docs/intro` is discovered
- **THEN** it is accepted

#### Scenario: Excluded folder below the root
- **GIVEN** the scrape root `file:///docs-inbox/test`
- **AND** no `excludePatterns` are supplied
- **WHEN** the link `file:///docs-inbox/test/archive/old.md` is discovered
- **THEN** it is rejected

#### Scenario: Root given as a file
- **GIVEN** the scrape root `https://example.com/old/guide.html` with scope `hostname`
- **AND** no `excludePatterns` are supplied
- **WHEN** the link `https://example.com/old/setup.html` is discovered
- **THEN** it is accepted

#### Scenario: Link outside the root keeps its whole path
- **GIVEN** the scrape root `https://example.com/docs/` with scope `hostname`
- **AND** no `excludePatterns` are supplied
- **WHEN** the link `https://example.com/archive/2019.html` is discovered
- **THEN** it is rejected

#### Scenario: User pattern of the same form
- **GIVEN** the scrape root `https://example.com/blog/`
- **AND** `excludePatterns` is `["**/blog/**"]`
- **WHEN** the link `https://example.com/blog/post-1` is discovered
- **THEN** it is accepted

### Requirement: Include patterns do not keep a local crawl out of folders

For a local `file://` crawl, a folder or archive SHALL be judged by the exclude patterns only, because include patterns name the files to index. A refresh SHALL judge stored files the same way, so it keeps what a fresh scrape stores.

#### Scenario: Nested file matching an include pattern
- **GIVEN** a local folder holding `top.md` and `sub/deep.md`
- **AND** `includePatterns` is `["**/*.md"]`
- **WHEN** the folder is scraped and then refreshed
- **THEN** both files are stored after each run

#### Scenario: Excluded folder
- **GIVEN** a local folder holding `private/guide.md`
- **AND** `excludePatterns` is `["**/private"]`
- **WHEN** the folder is scraped
- **THEN** `private/guide.md` is not stored

### Requirement: Repository files match by repository path

For a GitHub repository scrape, include and exclude patterns SHALL match a file's path in the repository, not its blob URL. Match-anywhere exclude globs SHALL be measured from the folder a `/tree/<branch>/<path>` start URL names.

#### Scenario: Include pattern on a repository path
- **GIVEN** a scrape of `https://github.com/owner/repo` with `includePatterns: ["docs/**"]`
- **WHEN** the repository holds `docs/guide.md` and `src/index.ts`
- **THEN** only `docs/guide.md` is indexed

#### Scenario: Tree URL into a default-excluded folder
- **GIVEN** a scrape of `https://github.com/owner/repo/tree/main/test` without `excludePatterns`
- **WHEN** the repository holds `test/fixtures.md` and `test/archive/old.md`
- **THEN** `test/fixtures.md` is indexed and `test/archive/old.md` is not

### Requirement: Rejected links name the check that rejected them

Each discovered link rejected by the scope check or the pattern check SHALL be logged at debug level with its reason: out of scope (naming the scope mode), excluded (naming the matching pattern), or matching no include pattern.

#### Scenario: Exclude pattern named
- **GIVEN** the scrape root `file:///docs` and no `excludePatterns`
- **WHEN** the link `file:///docs/test/page.md` is rejected
- **THEN** the debug log names the pattern `**/test/**`
- **AND** does not call the link out of scope

#### Scenario: Scope rejection
- **GIVEN** the scrape root `https://example.com/api/` with scope `subpages`
- **WHEN** the link `https://example.com/blog/post` is rejected
- **THEN** the debug log says it is outside the `subpages` scope
