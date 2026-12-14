## 1. Storage

- [ ] 1.1 Add migration 021 with the `crawl_checkpoint` table (`version_id`, `url_key`, `url`, `depth`, `state`, `stored_url`) and an index on `(version_id, state, depth)`.
- [ ] 1.2 Add store statements: upsert discovered rows (lowering `depth`), mark a row done with its `stored_url`, load, clear.
- [ ] 1.3 Extend `addScrapeResultByVersionId` and `addEmptyPageByVersionId` to write the item's checkpoint inside their transaction, and add `recordCheckpoint` for outcomes that store nothing.
- [ ] 1.4 Clear the checkpoint in the call that sets a terminal version status, in the clean step, and in version removal. Add the cascade to the removal transaction.
- [ ] 1.5 Expose load, clear and the checkpointed writes through `DocumentManagementService` and its client and tRPC surfaces where the worker reaches the store.

## 2. Crawl

- [ ] 2.1 Add `CrawlCheckpoint` and `ScraperProgressEvent.discovered` to `src/scraper/types.ts`.
- [ ] 2.2 Move link filtering ahead of `report()` in `processQueueItem` and carry the result on the event.
- [ ] 2.3 Seed `queue`, `visited`, `pagesIndexed`, `pageCount`, `storedIdentities` and the progress totals from a checkpoint in `BaseScraperStrategy.scrape`, keeping the start URL first when it is pending.
- [ ] 2.4 Pass the checkpoint through `ScraperService` and the strategies that override `scrape`.
- [ ] 2.5 Keep archive members out of the checkpoint, and leave their parent pending.

## 3. Pipeline

- [ ] 3.1 Load the checkpoint in `PipelineWorker.executeJob` for a resuming job, skip the clean step, and write each outcome's checkpoint with its store call.
- [ ] 3.2 Make `recoverPendingJobs` register a resuming job for an incomplete version, and fall back to the full re-scrape when no checkpoint exists.
- [ ] 3.3 Discard the checkpoint when a new scrape is registered, and make sure a manual retry and a refresh never resume.
- [ ] 3.4 Handle cancellation: a cancelled job clears its checkpoint, and an aborted item stays pending.

## 4. Tests

- [ ] 4.1 End-to-end: interrupt a crawl at each step of an item (before fetch, after store, after the checkpoint) and check the recovered store equals an uninterrupted crawl's, with no stored page fetched twice.
- [ ] 4.2 Fault injection between the page write and the checkpoint write proves the transaction: no row done without its page and links.
- [ ] 4.3 `maxPages` accounting across a resume, and progress counters that continue instead of restarting.
- [ ] 4.4 Recovery with `clean` on keeps stored pages; a new scrape after an interruption starts over; version removal and every terminal status leave no rows.
- [ ] 4.5 An archive crawl interrupted after extraction recovers without duplicate pages.
- [ ] 4.6 Recovery of an interrupted version with no checkpoint still re-scrapes it in full.

## 5. Documentation

- [ ] 5.1 Update `ARCHITECTURE.md` and the pipeline recovery notes under `docs/` to describe the checkpoint.
- [ ] 5.2 Update the `pipeline-recovery` spec when the change is archived.
