# Tasks

## 1. Root-relative exclude matching

- [x] 1.1 Add `patternRootDirectory()` to `src/scraper/utils/scope.ts` and verify with `scope.test.ts` cases for a folder URL, a folder URL with trailing slash, a page URL (`/old/guide.html` → `/old/`) and `/`
- [x] 1.2 Add `evaluateUrlPatterns()` to `patternMatcher.ts`, matching `**/` exclude globs against the root-relative path and file name only; verify in `patternMatcher.test.ts` that full-URL globs, absolute-path globs, `^https://` regexes, the empty-list override and include precedence behave as before, and that `**/test/**` accepts `file:///docs-inbox/test/page.md` under root `/docs-inbox/test/` but rejects `…/test/archive/old.md`
- [x] 1.3 Pass the root directory from `BaseScraperStrategy.shouldProcessUrl` and verify with a `test/scrape-patterns-e2e.test.ts` reproduction: a temp folder named `test` holding `page.md` is crawled and the page stored with default patterns
- [x] 1.4 Verify the web-root case in `test/scrape-patterns-e2e.test.ts` with the mock site: root `https://example.com/legacy/docs/` follows `…/legacy/docs/intro`, and with scope `hostname` still rejects `/archive/…`

## 2. Rejection reasons

- [x] 2.1 Add `LinkRejection` and `ScrapeSummary` to `src/scraper/types.ts`; split `shouldProcessUrl` into `evaluateUrl()` plus a wrapper that logs the reason at debug level and tallies it; remove the "out-of-scope" log from `LocalFileStrategy`; verify a test asserts the log names `**/test/**` for an excluded link and the scope mode for a scope rejection
- [x] 2.2 Return `ScrapeSummary` from `BaseScraperStrategy.scrape()` and `ScraperService.scrape()`, resetting the tally per scrape; verify `npm run typecheck` passes with a cold cache

## 3. Empty-job warning

- [x] 3.1 Add `warning: string | null` to `PipelineJob`; have `PipelineWorker.executeJob` build it from `getVersionStats` and the summary, and `PipelineManager._runJob` set it before marking the job completed; verify in `test/scrape-patterns-e2e.test.ts` that an all-excluded job completes with a warning naming the pattern and a refresh with unchanged pages gets none
- [x] 3.2 Add `warning` to `JobInfo` in `GetJobInfoTool` and `ListJobsTool` and to `ScrapeResult` in `ScrapeTool`; verify in their tests that the warning is returned
- [x] 3.3 Print the warning in `src/cli/commands/scrape.ts` instead of "Successfully scraped"; verify with an E2E test in `test/` that scraping a folder of only excluded files prints the warning

## 4. Tool description and docs

- [x] 4.1 Update the `scrape_docs` description and the `excludePatterns` parameter description in `src/mcp/mcpServer.ts`, and the `ScrapeToolOptions.excludePatterns` TSDoc; verify `mcpServer.test.ts` (or the tool-listing test) sees the default-exclusion note
- [x] 4.2 Document root-relative `**/` matching where README or `docs/` describe patterns, and verify the wording matches the spec

## 5. Single admission path (on top of PR #645)

- [x] 5.1 Make `getExclusion` (the #645 hook) the only place patterns apply; drop the pattern checks in `WebScraperStrategy`, `GitHubScraperStrategy.shouldProcessFile` and `GitHubWikiProcessor`; route llms.txt seeds through `admitLink`; verify with a `test/github-scrape-e2e.test.ts` case where `includePatterns: ["docs/**"]` indexes `docs/` files

- [x] 5.2 Judge local folders and archives by exclude patterns only in `LocalFileStrategy.getExclusion`; verify in `test/local-file-refresh-e2e.test.ts` that `includePatterns: ["**/*.md"]` stores `sub/deep.md` and a zip member, and a refresh keeps them

## 6. Integration checks

- [x] 6.1 Run `npm run lint`, delete `.tsbuildinfo` and run `npm run typecheck`, then `npm run build` and `npm test`; all pass

## Workflow follow-up

- Archive the change after review and merge.
