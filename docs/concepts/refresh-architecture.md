# Refresh Architecture

A refresh re-indexes a library version that is already indexed and processes only the pages that changed. It is an ordinary scrape job with two additions: a queue that starts with every stored page, and the validator (ETag) each page was stored with. Scrapes and refreshes share the strategies, fetchers, pipelines and store writes.

`RefreshVersionTool` (the CLI `refresh` command and the MCP `refresh_version` tool), the web UI's refresh buttons and [job recovery](pipeline-architecture.md#interrupted-jobs) all start a refresh through the pipeline's `enqueueRefreshJob`.

## Starting a Refresh

`PipelineManager.enqueueRefreshJob` ([src/pipeline/PipelineManager.ts](../../src/pipeline/PipelineManager.ts)) decides what kind of job to run:

- A library or version that is not indexed fails with an error.
- A completed version with no stored pages runs again from its original source with its saved options. Without a stored source URL, the refresh fails.
- A completed version with stored pages gets a refresh job. Its queue holds each stored page with its URL, crawl depth, page ID and ETag. The job reuses the options the version was scraped with, such as headers, URL patterns and scrape mode, and is marked as a refresh, so the worker does not clear the version first.
- A version whose last job failed, was cancelled or was interrupted gets the same refresh job without the ETags, whether that job was a scrape or a refresh. Its stored pages stay, so a refresh that fails while the site is down loses nothing. Every page is fetched in full, because an unchanged page yields no links (see [Discovering Pages](#discovering-pages)) and the refresh would never reach the pages the last job missed.
- Such a version is scraped from scratch with its stored options when there is nothing to keep: it has no pages, or its pages are those a replacing scrape was enqueued to clear and that scrape never started. The stored options carry a `clearPending` mark from the enqueue of a scrape that clears the version until it has cleared it.
- If the stored options are those of a scrape that adds to the version (`--no-clean`), that scrape runs again and clears nothing. Its URL and patterns do not fit the version's other pages, so a refresh with them would delete those pages.

The crawl ([src/scraper/strategies/BaseScraperStrategy.ts](../../src/scraper/strategies/BaseScraperStrategy.ts)) starts from that queue and adds the root URL at depth 0 when no stored page has it.

## Change Detection

Each source tells "unchanged" in its own way:

- Web pages, including npm and PyPI documentation and GitHub wiki pages: `HttpFetcher` sends the stored ETag as `If-None-Match`, and a `304` means unchanged. `Last-Modified` is stored but not sent. A page that needs the browser fallback is fetched without a validator, so it comes back in full every time.
- GitHub repository files: stored under their `github.com` blob URL, and fetched with their ETag from `raw.githubusercontent.com`.
- Local files: `FileFetcher` derives the ETag from the file's modification time and compares it without reading the file.
- A stored page without an ETag, such as a file inside a local archive, is always fetched in full.

## Page Outcomes

Every queue item reaches exactly one outcome (`PageOutcome` in [src/scraper/types.ts](../../src/scraper/types.ts)), and `PipelineWorker` turns it into a store action.

```mermaid
flowchart TD
    Q[Stored page from the queue] --> A{Admitted by the current options?}
    A -->|No| X[Excluded: delete the page and its chunks without fetching it]
    A -->|Yes| F[Fetch with the stored ETag]
    F -->|304 or same modification time| U[Unchanged: keep the page and follow no links]
    F -->|200 with chunks| S[Stored: replace chunks and metadata, then follow links]
    F -->|200 without chunks| E[Empty: delete chunks and keep the page row]
    F -->|Content type no pipeline reads| K[Skipped: keep the page]
    F -->|404| R{Content came from another URL?}
    R -->|Yes| I[Fetch the page's own URL without an ETag]
    R -->|No| D[Absent: delete the page and its chunks]
```

- Unchanged: nothing is written. The body is not downloaded, so the page's links are not followed.
- Stored: the store embeds the new chunks, reusing the vectors already stored for the same text ([Writing a page](data-storage.md#writing-a-page)), then in one transaction deletes the page's old chunks, updates the page row with the new ETag, and inserts the new chunks (`DocumentStore.addDocuments`). When a redirect moved the page, the same transaction removes the row under the old URL.
- Empty: the page exists and holds nothing to index, so its chunks are deleted and its new ETag is stored. That includes a page whose text splits into no chunks, such as a Markdown file holding only an empty front matter block or an HTML comment. When the pipeline failed rather than finding no text, the stored page stays as it was, old ETag included, so the next refresh fetches it again.
- Absent: the page row and its chunks are deleted (`DocumentStore.deletePage`). A `404` for a stored page is a deletion, not a failure, so it does not count toward `scraper.abortOnFailureRate`. A failed deletion fails the job. When the stored content came from another URL than the page's own, such as a Markdown file recorded under its HTML page, the refresh asks the page's own URL before it deletes anything.
- Excluded: the crawl's current options no longer admit the page, so it is deleted like an absent page, without being fetched. Like a `404`, it does not count toward `scraper.abortOnFailureRate`. See [Admission](#admission).
- Skipped, or failed under `ignoreErrors`: nothing changes, and the stored page stays.

Only a `404` or an exclusion removes a page. Other errors leave stored content alone.

## Admission

Stored pages enter the queue without passing the filters a crawl applies to the links it discovers. Before a stored page is fetched, the crawl asks the strategy's admission hook, `getExclusion`, whether the options of this run still admit it. The same hook filters discovered links when they are queued, after the scope check, and it is the only place the patterns apply, so a page is admitted by one rule whether a scrape finds it or a refresh replays it. The hook returns the reason it rejects a page, which the debug log and the empty-job warning report:

- The base strategy applies the include and exclude patterns, including the default exclusions. Exclude globs that start with `**/` are measured from the scrape root. Scope is left out: it is measured from the root after its redirects, which a refresh only knows once the root has been fetched.
- `GitHubScraperStrategy` matches the patterns against a repository file's path in the repository, measuring `**/` exclude globs from the folder a `/tree/` start URL names. Exclude patterns that name the blob URL apply as well.
- `GiteaScraperStrategy` does the same for a Gitea or Forgejo repository: patterns judge a file's path in the repository, `**/` exclude globs are measured from the folder a `/src/<kind>/<ref>/<path>` start URL names, and exclude patterns that name the stored URL apply as well. A stored file is requested with its ETag, so an unchanged file answers 304.
- `LocalFileStrategy` also excludes files inside a folder or archive that an exclude pattern names, such as `**/private`, since a crawl does not enter it. It excludes paths below the crawl root that have a hidden segment unless `scraper.security.fileAccess.includeHidden` is on, and paths that pass through a symlink below the crawl root unless `scraper.security.fileAccess.followSymlinks` is on.

A page whose content came from another URL, such as a Markdown variant, is excluded only when the options admit neither that URL nor the page's own, because the crawl may have admitted it by either. A link that redirects is stored under its target, so a crawl judges the target by the same rule before storing it; otherwise the next refresh would delete what the crawl stored. The start page is never excluded, under the URL the scrape started from or the URL it redirected to. The root is processed first, and other pages wait for it before they are judged, so a redirect is known by then. A refresh reuses the stored options, so a stored page becomes excluded when those options change, when the default exclusions change, or when a file-access setting is turned off.

## Discovering Pages

Every stored page is checked directly, because the queue starts with all of them. New pages come only from links, and only a page fetched in full yields links. For a website this is enough: a page that gains a link has changed, so the server sends it in full and the crawl follows the new link.

Sources with listings read them again on every refresh:

- A local directory is a listing, not a stored page, so it is listed again and its new files are queued.
- A GitHub repository's root reads the repository tree through the GitHub API on every run.
- A website's `llms.txt` is probed again, as in a scrape.

Stored pages keep the depth they were found at, and a new link gets its parent's depth plus one, so `maxDepth` limits a refresh as it limits a scrape. `maxPages` counts the pages a run stores, so unchanged pages do not use it up. A refresh without ETags stores every page again: it adds new pages only as long as the stored ones leave room under `maxPages`.

A page that still exists but that nothing links to any more stays indexed, since it is in the queue and answers `304` or `200`.

## Design Decisions

- The queue starts with every stored page. Unchanged pages yield no links, so a crawl from the root alone would stop at the first unchanged page. Checking each stored page with a conditional request costs one small request per unchanged page and finds every deletion.
- Exclusion is a named outcome, not a fake `404`. Strategies report a page they would no longer admit through the admission hook, and the crawl skips the fetch and does not count it as a failure.
- Deletion is immediate and complete. A `404` removes the page row and its chunks at once, so deleted content leaves search results right away. No history of deleted pages is kept.
- The ETag lives on the page row ([Data Storage](data-storage.md) has the schema) and is written in the same transaction as the page's chunks. A stored ETag therefore always describes the content the store holds, and a page whose processing failed keeps the ETag of the content that is still stored.

The E2E suites `test/refresh-pipeline-e2e.test.ts`, `test/local-file-refresh-e2e.test.ts`, `test/empty-page-refresh-e2e.test.ts` and `test/markdown-identity-e2e.test.ts` pin these behaviors.
