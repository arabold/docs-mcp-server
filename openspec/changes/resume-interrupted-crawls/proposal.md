## Why

A crawl that is interrupted (a crash, a restart, a deploy) loses its place. Pages are written to the database while the crawl runs, but the crawl queue (URLs found and not yet fetched) and the set of visited URLs live only in memory. Recovery cannot tell where the crawl stopped, and because the version is not marked complete, it runs a full re-scrape that replaces what was stored. On a large documentation site that repeats hours of work and the request volume the source already served once.

Reusing the refresh path does not fix this. A refresh re-requests stored pages with their ETags, and a `304 Not Modified` response has no body and therefore no links. Pages that were found but not fetched before the interruption would never be reached, and the version would still be marked complete: a silent gap.

Tracked in #642.

## What Changes

- Persist the crawl queue per version: each discovered URL with its depth and a pending or done state, written as links are found.
- Write a page's store, its done marker and the links it discovered in one transaction, so a crash can neither lose a link nor mark a page done that was never stored.
- Recover an interrupted version by resuming from the persisted queue: pending rows seed the queue, all rows seed the visited set, and stored pages are kept rather than cleared.
- Count pages already indexed toward `maxPages`, and continue the progress counters from where the crawl stopped.
- Clear the persisted queue when the job reaches a terminal status and when the version is removed, and discard it when a new scrape of the version is registered, so only an interrupted job has a queue to resume from.
- Recover as before, with a full re-scrape, when an interrupted version has no persisted queue: it was interrupted before its first page, or before this change.
- Leave refresh of a completed version, and the manual retry of a failed one, unchanged.

## Capabilities

### New Capabilities

<!-- None. -->

### Modified Capabilities

- `pipeline-recovery`: recovery of an interrupted job continues the crawl where it stopped instead of re-scraping from the start.

## Impact

- Affected code:
  - `src/scraper/strategies/BaseScraperStrategy.ts` for seeding the crawl from a checkpoint, and for reporting discovered links with each page outcome.
  - `src/scraper/types.ts`, `src/scraper/ScraperService.ts` and the strategies that override `scrape` for the checkpoint plumbing.
  - `src/pipeline/PipelineWorker.ts` and `src/pipeline/PipelineManager.ts` for loading the checkpoint, skipping the clean step on resume, and the recovery path.
  - `src/store/DocumentStore.ts` and `src/store/DocumentManagementService.ts` for the checkpoint writes inside the page-store transactions, clearing, and version removal.
- Adds a database migration with one table.
- No new configuration, CLI flag or MCP parameter: a resume is something recovery does, not something a user requests.
- A job's progress now costs an extra write per processed page, inside a transaction that already exists.
