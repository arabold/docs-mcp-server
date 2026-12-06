# Proposal

## Why

Scraping a folder or site section whose own path contains a default-excluded folder name (`file:///docs-inbox/test`, `https://example.com/legacy/docs/`) indexes nothing: the "match anywhere" exclude globs such as `**/test/**` also match the folders at and above the scrape root, so every link is rejected. The debug log calls each rejection "out-of-scope", the job reports a plain success, and an MCP client cannot see why its library is empty (issue #624).

## What Changes

- Exclude globs that begin with `**/` (all default folder exclusions, and user patterns of the same form) match only the part of a link's path below the scrape root. They can no longer reject every link because of the root's own folder names. Anchored globs (`/docs/v3/**`, `https://example.com/docs/**`) and regex patterns keep matching the full URL and the absolute path, as settled in #97, #179 and #406.
- A rejected discovered link is logged with the check that rejected it: scope (with the scope mode), an exclude pattern (naming the pattern), or no matching include pattern.
- A scrape or refresh job that ends with no searchable content for its version still completes, but carries a warning that says so and names the most frequent rejection reason. `get_job_info`, `list_jobs` and the CLI `scrape` output show the warning; the CLI no longer prints "Successfully scraped" for such a job.
- The `scrape_docs` tool description and the `excludePatterns` parameter description state that the default exclusions apply unless `excludePatterns` is set, and that any value, even an empty list, replaces them.
- Patterns are applied in exactly one admission hook (introduced by PR #645, which this change builds on). As a result GitHub `includePatterns` work: they match repository paths such as `docs/**`, where before every file was dropped.
- Behaviour change users notice: scrapes rooted inside a folder named like a default exclusion (`test`, `old`, `archive`, `legacy`, `dist`, `build`, …) now index content. Folders with those names *below* the root are still excluded.

## Capabilities

### New Capabilities
- `scrape-url-patterns`: how include and exclude patterns are resolved and matched against discovered links, including the default exclusions, the scrape-root boundary, and how rejections are reported.
- `scrape-job-warnings`: completed jobs that produced no searchable content carry a warning that every job-reporting surface shows.

### Modified Capabilities

None. `scraping-scope` keeps its filter order; its pattern step points at the new capability without a requirement change.

## Impact

- `src/scraper/utils/patternMatcher.ts`, `src/scraper/strategies/BaseScraperStrategy.ts`, `src/scraper/strategies/LocalFileStrategy.ts`, `src/scraper/strategies/WebScraperStrategy.ts` — root-relative matching and rejection reasons.
- `src/pipeline/PipelineManager.ts`, `src/pipeline/PipelineWorker.ts`, `src/pipeline/types.ts` — job warning on completion; travels through tRPC to remote workers.
- `src/tools/GetJobInfoTool.ts`, `src/tools/ListJobsTool.ts`, `src/tools/ScrapeTool.ts`, `src/cli/commands/scrape.ts`, `src/mcp/mcpServer.ts` — surface the warning and the default-exclusion note.
- `src/scraper/strategies/GitHubScraperStrategy.ts`, `GitHubWikiProcessor.ts` — patterns applied once, by repository path.
- `src/store/DocumentStore.ts`, `DocumentManagementService.ts` — count a version's chunks by id.
- No schema migration, no new dependency. Depends on PR #645.
