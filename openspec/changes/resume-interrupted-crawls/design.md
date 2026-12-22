# Design: resume interrupted crawls from persisted checkpoints

## What a checkpoint is

The crawl keeps three things in memory that recovery needs: the queue of found URLs not yet fetched, the `visited` set that keeps the queue free of duplicates, and the counters that bound the crawl (`pagesIndexed` against `maxPages`, plus the progress totals). Stored pages are already durable.

A **checkpoint** is one row per URL the crawl has admitted, kept per version:

| Column | Meaning |
|---|---|
| `url_key` | The normalized URL, the dedup key. |
| `url`, `depth` | The queue item as it was admitted. |
| `state` | `pending` or `done`. |
| `stored_url` | The identity of the page this row stored, or NULL. Set in the same write as the page. |

`visited` is rebuilt from every `url_key` and every `stored_url` (a redirect stores a page under a URL other than the queued one, and the crawl registers both). `queue` is the `pending` rows in `depth, rowid` order, which keeps the resumed crawl breadth-first. `pagesIndexed` is the count of rows with a `stored_url`, `pageCount` the count of `done` rows, and the identities already stored this run are the `stored_url` values.

## Decisions

### The checkpoint is written with the page, in one transaction

A crash between "page stored" and "links recorded" is the failure that matters:

| Crash leaves | Effect on resume |
|---|---|
| Page stored, row not done, links not recorded | The page is fetched again and the links are found again. Harmless. |
| Links recorded, page not stored, row not done | The page is fetched again. Harmless. |
| Row done, page not stored | **Gap**: the page is never stored. |
| Row done, links not recorded | **Gap**: the page's subtree is never reached. |

Only the last two are harmful, and one transaction that writes the page, marks the row done and inserts the discovered links excludes both. Everything else degrades to repeated work.

This puts the checkpoint write inside the store write the worker already makes (`addScrapeResultByVersionId`, `addEmptyPageByVersionId`). An outcome that stores nothing but may find links (`Empty` for a directory listing or an empty page, `Failed` under `ignoreErrors`, `Unchanged`, `Skipped`) writes its checkpoint in a transaction of its own. An item that ends in an abort or a cancellation records nothing and stays `pending`.

### Discovered links travel with the outcome

Today `processQueueItem` reports the outcome, and only afterwards computes the links the item offers. The worker therefore cannot know the links when it stores the page. The link filtering moves ahead of `report()`, and the filtered items ride on the progress event (`discovered`). Filtering reads nothing that `report()` changes, so the admitted set is unchanged; what changes is the order of two steps inside one function.

The in-memory `visited` check stays authoritative for the live crawl. The table deduplicates on its own key (`INSERT ... ON CONFLICT DO NOTHING`, with `depth` lowered when a shallower offer arrives), because items finish in completion order while the live crawl admits in dequeue order.

### Resume is a recovery action, not an option

Resume is not a scraper option. `ScraperOptions` is stored with the version and reachable from the CLI, the MCP tools and the tRPC API, and a caller must not be able to name the URLs a crawl skips. The worker loads the checkpoint from the store and hands it to the strategy as a separate argument.

A job resumes when and only when `PipelineManager` recovers an interrupted version and that version has checkpoint rows. Every other entry point runs from its own input:

- A new scrape deletes the version's checkpoint when it is registered. A user who starts a scrape means a fresh crawl, so a changed set of scrape options cannot meet a stale checkpoint.
- A refresh of a completed version never has one: it is cleared at completion.
- A manual retry of a failed or cancelled version finds none: it was cleared when the job ended.

Recovery uses the stored scraper options, as it does today, so a resume runs under the options of the interrupted crawl.

### The checkpoint lives exactly as long as a job can resume

The checkpoint is deleted in the same call that moves the version to `COMPLETED`, `FAILED` or `CANCELLED`, and by version removal and the clean step. A process that dies reaches none of these, which is precisely the case the checkpoint exists for. One rule in one place means no path can forget it.

This is slightly stricter than clearing on completion and removal alone: a failed version keeps no checkpoint. Keeping it would give a manual retry of a failed version something to resume, but the failure may have come from the options or the source, and resuming past it would hide a problem a fresh crawl surfaces. See the open question below.

### Archive members are not checkpointed

Queue items that carry `internalAllowedFileRoots` point into a temporary extraction directory that does not survive a restart. Such items are not written as rows, and an item whose offered links include one stays `pending` instead of `done`. After a restart the archive is fetched and extracted again and its members are processed again; re-storing a page replaces it by identity, so the repeated work cannot duplicate content. The cost is one archive, not the crawl.

### Strategy-specific discovery

- `WebScraperStrategy` probes for `llms.txt` before the base crawl and seeds the queue from it. On resume the items it offers deduplicate against the rebuilt `visited` set.
- `GitHubScraperStrategy`, `NpmScraperStrategy` and `PyPiScraperStrategy` go through the base `scrape`; they need only the new argument passed along.
- `LocalFileStrategy` builds its `.gitignore` filter in `scrape` before the base crawl, so a resume rebuilds it from disk like a fresh run.

## Open questions

1. **Does a manual retry of a failed version resume?** This design says no, for the reason above. Resuming would mean keeping the checkpoint on `FAILED`, and retrying from `Refresh` would then continue where the failed job stopped. Maintainer's call.
2. **Does the checkpoint cost too much on very large crawls?** One row per discovered URL, and `maxPages` bounds the pages indexed but not the URLs discovered. Rows are small and the table is cleared at the end, but it should be measured on a crawl of the size that motivated the issue before the batch sizes are chosen.
3. **Should checkpoint writes be batched across pages?** One transaction per page keeps the invariant simple. Batching would trade a window of repeated work (harmless by the table above) for fewer commits, and is worth it only if the measurement above says so.

## Program Design

```
db/migrations/
+ 021-add-crawl-checkpoint.sql        # crawl_checkpoint table; index on (version_id, state, depth)

src/scraper/
~ types.ts                            # ScraperProgressEvent.discovered; CrawlCheckpoint type
~ ScraperService.ts                   # passes the checkpoint through to the strategy
  strategies/
~   BaseScraperStrategy.ts            # seeds queue/visited/counters from a checkpoint; links computed before report()
~   GitHubScraperStrategy.ts          # forwards the checkpoint argument
~   LocalFileStrategy.ts              # forwards the checkpoint argument
~   WebScraperStrategy.ts             # forwards the checkpoint argument
~   NpmScraperStrategy.ts             # forwards the checkpoint argument
~   PyPiScraperStrategy.ts            # forwards the checkpoint argument

src/pipeline/
~ PipelineWorker.ts                   # loads the checkpoint, skips the clean step on resume, writes it with each outcome
~ PipelineManager.ts                  # recovery marks the job as a resume; discards on new registration
~ types.ts                            # InternalPipelineJob.resume

src/store/
~ DocumentStore.ts                    # checkpoint statements; writes inside the page transactions; clear on terminal status, clean and removal
~ DocumentManagementService.ts        # exposes load/clear and the checkpointed writes

test/
+ crawl-resume-e2e.test.ts            # interrupt at each step, recover, compare with an uninterrupted crawl
```

```ts
/** What an interrupted crawl left behind, read back for a resume. */
interface CrawlCheckpoint {
  pending: QueueItem[];          // depth, then insertion order
  seen: string[];                // url_key and stored_url of every row, normalized
  storedIdentities: string[];    // stored_url of every row that stored a page
  processed: number;             // rows in state "done"
}

// ScraperStrategy.scrape gains a trailing argument; absent means a fresh crawl.
scrape(options, progress, signal?, resume?: CrawlCheckpoint): Promise<ScrapeSummary>;

// ScraperProgressEvent gains the links the item found, already filtered.
discovered?: QueueItem[];

// The checkpointed writes extend the existing store calls. A failed write
// rolls back page and checkpoint together and throws what the call throws today.
addScrapeResultByVersionId(versionId, depth, result, previousPageId?, checkpoint?: ItemCheckpoint): Promise<void>;
addEmptyPageByVersionId(versionId, depth, page, previousPageId?, checkpoint?: ItemCheckpoint): void;
recordCheckpoint(versionId: number, checkpoint: ItemCheckpoint): void;   // outcomes that store nothing
loadCheckpoint(versionId: number): CrawlCheckpoint | null;               // null: none recorded
clearCheckpoint(versionId: number): void;
```

```
PipelineManager.recoverPendingJobs()
-   enqueueRefreshJob()                       # full re-scrape of an incomplete version
+   registerScrapeJob({ resume: true })       # from stored options; no checkpoint rows -> resume is false
    PipelineWorker.executeJob()
+     loadCheckpoint(versionId)               # only when job.resume
-     removeAllDocumentsByVersionId()         # skipped on a resume: stored pages are kept
      ScraperService.scrape(options, cb, signal, checkpoint)
        BaseScraperStrategy.processQueueItem()
+         filter discovered links             # moved ahead of report()
          report(outcome, { discovered })
            PipelineWorker.storeResult()
+             one transaction: page + row done + discovered rows   # the invariant
```

`BaseScraperStrategy.scrape` seeds its state from the checkpoint before the root-first step: a resumed crawl still places the start URL first when it is `pending`, and does not queue it again when it is `done`.
