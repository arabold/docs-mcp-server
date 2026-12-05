# Design

## Context

`shouldIncludeUrl` tests each exclude pattern against three strings: the full URL, the absolute path with query, and for `file://` links the file name. Globs like `**/test/**` therefore match any folder named `test` anywhere in the absolute path, including the scrape root and its ancestors. `BaseScraperStrategy.shouldProcessUrl` folds the llms.txt check, the scope check and the pattern check into one boolean, so `LocalFileStrategy` can only log "out-of-scope". `PipelineManager._runJob` marks every job that does not throw as `completed`; `ScrapeTool` and the CLI then report the processed count, which includes the root folder item, so an empty folder still reads "Successfully scraped 1 pages".

Earlier iterations settled, and this design keeps:
- Defaults apply only when `excludePatterns` is `undefined`; any user list, even `[]`, replaces them (#179, PR #181).
- Exclude beats include; no include patterns means include all (#97).
- Patterns match the full URL and the absolute path, so `https://host/docs/**`, `/docs/**` and `^https://` regexes all work (158eda1c, PR #406).
- `file://` links also match on the file name (`CHANGELOG.md` patterns).
- `excludePatterns` governs crawl shape only (`unprocessable-content-filtering`).

## Goals / Non-Goals

**Goals:**
- A folder name at or above the root never empties a job through a `**/` glob.
- Every rejection reason is visible in the debug log, and the dominant one reaches MCP clients through the job warning.

**Non-Goals:**
- Changing the default pattern list, or the web UI's own pre-filled patterns.
- Changing include-pattern matching. An include glob matching an ancestor only widens the set, which is harmless.
- Persisting the warning in the database. It lives on the job record, which is as long-lived as the completed jobs `list_jobs` returns.
- Showing the warning in the web UI job list (follow-up).

## Decisions

### Root-relative matching only for exclude globs beginning with `**/`

`**/` means "anywhere"; a match on a segment at or above the root can only ever exclude every link, never a useful subset. Restricting just this form to the root-relative path removes the failure without changing the meaning of any other pattern, default or user.

Alternatives:
- *Root-relative for defaults only, user patterns unchanged.* Rejected: copying the defaults into `excludePatterns` to add one entry, the usual way to extend them, would bring the bug back, and the same root `https://example.com/blog/` with a user `**/blog/**` would still empty the job.
- *Root-relative for every unanchored glob (gitignore style).* Rejected: `docs/v3/**` matches the absolute path today; making it root-relative silently stops excluding for any root deeper than `/`.
- *Ignore a pattern that matches the root URL itself.* Rejected: `**/test/**` does not match `/docs-inbox/test` (no segment after it), so the check is fragile and has no regex equivalent.

### Root directory

The root directory is computed from the scope base URL (the start URL, or its depth-0 redirect target). Archive members below an internal root are measured from that root; GitHub files are matched by repository path, measured from the folder a `/tree/<branch>/<path>` start URL names. When `isFileLikePath` says its last segment names a page or file, the parent folder; otherwise `computeBaseDirectory`. A link whose path does not start with the root directory (hostname/domain scope, archive members) uses its whole path. `file:///docs-inbox/test` and `…/test/` both resolve to `/docs-inbox/test/`.

### One admission path that returns a reason

This change builds on PR #645, which adds an admission hook to `BaseScraperStrategy` that also judges stored pages on refresh. Before this change a link passed two overlapping checks: `shouldProcessUrl` (llms.txt rule, scope and patterns) and then the hook (patterns again, plus strategy rules). The patterns ran twice, an override could only make admission stricter, and GitHub include patterns never matched because the second check re-matched the blob URL instead of the repository path.

Now `getScopeRejection` covers only the llms.txt rule and the scope, and `getExclusion` (the #645 hook, renamed because it returns a reason) is the only place patterns apply. `admitLink` runs both, logs the rejection and tallies it. The base link loop and the Web strategy's llms.txt seeds go through `admitLink`; the Web discovered-link filter, `GitHubScraperStrategy.shouldProcessFile` and the unused `GitHubWikiProcessor.shouldProcessUrl` no longer apply patterns.

`getExclusion` returns a `LinkRejection` rather than a boolean, so `LocalFileStrategy` reports hidden files and symlinks as their own reasons.

### Warning decided from the store, reason taken from the scrape

"Empty" means the version holds zero chunks after the scrape (`countChunksByVersionId`, summing the per-page chunk counts), not `pagesIndexed === 0`: a refresh where every page answers 304 indexes nothing yet keeps its content. The reason comes from the strategy's rejection tally, which `scrape()` returns. When nothing was rejected the warning says the source yielded no indexable content.

Alternative: a new `completed_with_warnings` status. Rejected: it ripples into the version status column, the migration set, recovery logic and every status filter, for information that fits in one field.

## Program Design

```
src/scraper/
  utils/
~   patternMatcher.ts            # evaluateUrlPatterns(): verdict with the matching pattern; root-relative `**/` excludes
~   scope.ts                     # patternRootDirectory()
  strategies/
~   BaseScraperStrategy.ts       # getScopeRejection / getExclusion / admitLink; tally; scrape() returns ScrapeSummary
~   LocalFileStrategy.ts         # getExclusion reports hidden and symlink rejections
~   GitHubScraperStrategy.ts     # getExclusion matches repo paths from a /tree/ root; discovery no longer applies patterns
~   GitHubWikiProcessor.ts       # drops its unused pattern check
~   WebScraperStrategy.ts        # llms.txt seeds through admitLink; discovered links leave patterns to the base
~   Npm/PyPiScraperStrategy.ts   # pass the summary through
+   utils/linkRejection.ts       # describeLinkRejection, LinkRejectionTally
~ types.ts                       # LinkRejection, ScrapeSummary; ScraperStrategy.scrape return type
~ ScraperService.ts              # passes ScrapeSummary through
src/pipeline/
~ types.ts                       # PipelineJob.warning
~ PipelineWorker.ts              # executeJob returns the warning (or null)
~ PipelineManager.ts             # stores it on the job before marking completed
src/tools/
~ GetJobInfoTool.ts, ListJobsTool.ts   # JobInfo.warning
~ ScrapeTool.ts                  # ScrapeResult.warning
src/cli/commands/
~ scrape.ts                      # prints ⚠️ warning instead of the success line
src/mcp/
~ mcpServer.ts                   # scrape_docs and excludePatterns descriptions
```

Signatures:

```ts
// patternMatcher.ts
export type PatternVerdict =
  | { included: true }
  | { included: false; reason: "excluded"; pattern: string }
  | { included: false; reason: "not-included" };

export function evaluateUrlPatterns(
  url: string,
  patterns: { includePatterns?: string[]; excludePatterns?: string[]; rootDirectory?: string },
): PatternVerdict;
// shouldIncludeUrl(url, include, exclude, rootDirectory?) stays as the boolean wrapper.
// Without rootDirectory, the input path is the relative path (GitHub repo and wiki callers).

// scope.ts
export function patternRootDirectory(baseUrl: URL): string; // always ends in "/"

// scraper/types.ts
export type LinkRejection =
  | { check: "scope"; scope: "subpages" | "hostname" | "domain" }
  | { check: "exclude"; pattern: string }
  | { check: "include" }
  | { check: "llms-companion" }
  | { check: "hidden" }
  | { check: "symlink" };

// BaseScraperStrategy
protected getScopeRejection(url, options, context): LinkRejection | null;
protected async getExclusion(url, options, context): Promise<LinkRejection | null>; // overridable hook
protected getPatternRejection(target, options, rootDirectory?): LinkRejection | null;
protected async admitLink(url, options, context): Promise<boolean>; // logs and tallies

export interface ScrapeSummary {
  /** Rejection counts, most frequent first. Counts discoveries, not unique URLs. */
  rejections: Array<{ rejection: LinkRejection; count: number }>;
}
```

Call flow on completion:

```
PipelineManager._runJob()
    PipelineWorker.executeJob()
      ScraperService.scrape()               # now returns ScrapeSummary
        BaseScraperStrategy.scrape()
          admitLink()                        # getScopeRejection() ?? getExclusion(); logs "Skipping link excluded by pattern `**/test/**`: …", tallies
+     store.countChunksByVersionId(versionId)
+     → warning | null                       # only when chunkCount === 0
+   job.warning = warning                    # set before updateJobStatus(COMPLETED), so waiters see it
    updateJobStatus(job, COMPLETED)
```

`PipelineJob.warning: string | null` crosses tRPC unchanged; the remote client needs no extra handling. The warning is a log-free string with no binary content, e.g. ``No documents were stored for inbox-test@latest. 1 link was rejected by exclude pattern `**/test/**`; default exclude patterns apply unless excludePatterns is set.``

## Risks / Trade-offs

- [A user `**/` exclude that deliberately named a root ancestor stops matching] → Such a pattern always emptied the job, so no working setup relies on it.
- [A `**/` glob containing a host name (`**/example.com/**`) no longer matches the full URL] → Unusual; anchored full-URL globs still work. Noted in the tool description change.
- [Rejection tally counts the same URL once per page that links to it] → Used only to rank reasons; the warning reports it as "links", not pages.
- [Warning not persisted] → A restart drops it along with the in-memory job; the version's zero document count stays visible in `list_libraries`.

## Migration Plan

No data migration. Behaviour change ships in a patch release; the release notes call out that scrape roots inside folders like `test`, `old` or `build` now index content.
