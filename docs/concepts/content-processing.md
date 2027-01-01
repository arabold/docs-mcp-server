# Content Processing

Content processing turns a documentation source into chunks ready to embed. A scraper strategy walks the source, a fetcher retrieves each item, a content pipeline turns the raw bytes into text and chunks, and the pipeline worker stores the result.

[ARCHITECTURE.md](../../ARCHITECTURE.md#content-processing) gives the overview. It also covers the [browser lifecycle](../../ARCHITECTURE.md#browser-lifecycle), the [sub-resource blocklist](../../ARCHITECTURE.md#sub-resource-blocklist), [unprocessable-content filtering](../../ARCHITECTURE.md#unprocessable-content-filtering), `llms.txt` probing and the `Accept` header. This document describes how the parts fit together and why they are divided the way they are. [Supported Formats](supported-formats.md) lists which formats each pipeline reads.

## Flow

```mermaid
graph LR
    WORKER[PipelineWorker] -->|scrape| SVC[ScraperService]
    SVC --> REG[ScraperRegistry]
    REG -->|new strategy per scrape| STRAT[Scraper strategy]
    STRAT -->|queue item| FETCH[Fetcher]
    FETCH -->|RawContent| SEL{Pipeline selection}
    SEL -->|first match| PIPE[Content pipeline]
    PIPE -->|text, chunks, links| STRAT
    STRAT -->|progress event| WORKER
    WORKER --> DMS[DocumentManagementService]
    DMS -->|embed and write| STORE[DocumentStore]
```

The links a pipeline finds go back to the strategy, which decides which of them to queue.

## Scraper strategies

`ScraperRegistry` ([src/scraper/ScraperRegistry.ts](../../src/scraper/ScraperRegistry.ts)) picks a strategy from the URL and creates a new instance for every scrape, so parallel jobs share no crawl state. `ScraperService` runs the strategy and cleans it up when the scrape ends.

`BaseScraperStrategy` owns the crawl: the queue, deduplication, scope and pattern checks, concurrency, the page limit, progress counters and the failure-rate abort. A subclass implements `processItem`, which turns one queue item into a result.

- `WebScraperStrategy` crawls HTTP and HTTPS sites. When the start URL is an archive, it downloads the archive and hands it to `LocalFileStrategy`.
- `LocalFileStrategy` walks `file://` directories and opens archives it meets as containers of more files.
- `GitHubScraperStrategy` lists a repository's files through the GitHub API, keeps the ones its extension filter accepts, and fetches each from `raw.githubusercontent.com`. `GitHubRepoProcessor` handles repository files and `GitHubWikiProcessor` handles wiki pages. The repository or `/tree/<branch>` URL is a container that lists the files and the wiki, not a stored page, and scope is measured from the repository root, which covers both.
- `GiteaScraperStrategy` does the same for repositories on the Gitea and Forgejo hosts listed in `scraper.gitea.hosts`. It lists the repository through the API with one recursive tree request per page, keeps the files the same extension filter accepts, and fetches each through the raw file API with `GiteaRepoProcessor`. `GitHubRepoProcessor` and `GiteaRepoProcessor` share `processRepositoryFile`, which picks the pipeline and builds the stored page. Pages are stored under the host's `/src/<branch|tag|commit>/<ref>/<path>` web URLs, and the repository URL is a container, not a stored page.
- `NpmScraperStrategy` and `PyPiScraperStrategy` wrap a `WebScraperStrategy` that also strips query strings from package-page URLs.

Every strategy builds its pipelines with `PipelineFactory.createStandardPipelines()` and selects among them the same way, so a format reads the same whatever its source. `FetchUrlTool` uses the same pipelines to convert a single URL.

## Fetchers

A fetcher returns `RawContent`: the bytes, the MIME type and charset, and the `ETag` and `Last-Modified` values a refresh sends back (see [Refresh Architecture](refresh-architecture.md)).

- `HttpFetcher` makes plain HTTP requests with retries. It follows redirects itself so it can check every hop against the access policy.
- `BrowserFetcher` loads the page in Chromium. It checks every request the page makes against the access policy, and the browser `ManagedBrowser` launches checks every redirect Chromium follows.
- `AutoDetectFetcher` routes by URL scheme and falls back from `HttpFetcher` to `BrowserFetcher` when a request meets a challenge, a TLS certificate failure, or a 403 or 429 response. `WebScraperStrategy` uses it.
- `FileFetcher` reads local files and takes the MIME type from the file extension.

Headers passed with a scrape, such as `Authorization`, go only to the site the scrape starts on: the origin of its URL, or the HTTPS version of the same host and port (`isCustomHeaderTarget` in [src/scraper/fetcher/headers.ts](../../src/scraper/fetcher/headers.ts)). Third-party resources a page loads get none of them. Once a redirect leaves the site, the rest of the chain goes without them and without any credential header, even if it comes back; only cookies return, as described below. A page on another site is fetched and rendered without them, whether a redirect or a link in a crawl led there. When the start URL itself redirects to another site, the crawl continues there without them and logs a warning. Chromium follows a page's redirects itself, so `ManagedBrowser` takes the headers off those hops. A route cannot set `Cookie`, so `BrowserFetcher` and the renderer put the caller's cookies in the browser context's cookie jar for the page's host, as HttpOnly cookies the page's scripts cannot read. From there they follow browser rules: Chromium sends them to that host on any port, and again when a redirect chain comes back to it. Credentials in a page's URL answer Basic authentication from that page's origin only.

Some challenges answer with status 200, such as Fastly's client challenge on pypi.org. `HttpFetcher` and `BrowserFetcher` both check the HTML they return against the known challenge pages ([src/scraper/fetcher/challenge.ts](../../src/scraper/fetcher/challenge.ts)) and throw a `ChallengeError` on a match, so a page the browser fallback cannot get past either fails with an error that names the challenge and stores nothing. The HTML pipeline needs no check of its own: it renders the HTML a fetcher returned and does not request the page again.

### Throttling

A server throttles a client with status 429, or with 503 and a `Retry-After` header. `HttpFetcher` then pauses the whole host ([src/scraper/fetcher/HostBackoff.ts](../../src/scraper/fetcher/HostBackoff.ts)): every request it sends there, the retry included, waits until the pause ends, so the other pages of the crawl stop requesting the host as well. The pause is the `Retry-After` delay, given either in seconds or as an HTTP-date. Without the header it starts at five times `scraper.fetcher.baseDelayMs`, doubles with each throttled response in a row and is jittered down by up to half. It never exceeds 60 seconds, and it resets once the host answers a request sent after the last throttle. A 503 without `Retry-After` is an ordinary server error and is retried on the usual schedule.

Cloudflare answers a client it rate limits with its challenge page and status 429. `HttpFetcher` recognizes that challenge by the `cf-mitigated: challenge` header or the markers of the challenge page, pauses the host and throws a `ChallengeError` without retrying. `AutoDetectFetcher` waits out the pause before it tries the browser, so a challenged page costs two requests. When a redirect led to another host, the error names the URL that answered, and the fallback waits for that host's pause too.

## Content pipelines

A pipeline ([src/scraper/pipelines/](../../src/scraper/pipelines/)) does two jobs: it converts raw content into text, and it splits that text into chunks. Splitting lives in the pipeline so each content type can use the splitter that understands its structure.

The strategy tries the pipelines in a fixed order and uses the first whose `canProcess()` accepts the item's MIME type. Content that no pipeline accepts is skipped. The same `canProcess()` methods decide what a web crawl downloads at all, so support for a format is declared in one place.

The HTML and Markdown pipelines preprocess content with a middleware chain (`BasePipeline.executeMiddlewareStack`). Each middleware reads and updates a shared `MiddlewareContext` (content, title, links, errors) and calls the next one. An error that a middleware throws goes into the context's `errors` instead of stopping the pipeline, and the pipeline splits whatever content is left. A `ScraperError` is the exception: it fails the page, like an error while fetching it. `WebScraperStrategy` treats a run that produced errors and no text as a failed extraction, not an empty page, so the stored page survives it (see [Scrape progress counters](../../ARCHITECTURE.md#scrape-progress-counters)).

### HTML

`HtmlPipeline` decodes the bytes with the charset the page's `<meta>` tag declares, or else the one in the response header, runs the middleware chain below, and splits the resulting Markdown.

```mermaid
graph LR
    R[HtmlPlaywrightMiddleware, playwright and auto modes only] --> P[HtmlCheerioParserMiddleware]
    P --> M[HtmlMetadataExtractorMiddleware]
    M --> L[HtmlLinkExtractorMiddleware]
    L --> X[HtmlSanitizerMiddleware or HtmlDefuddleMiddleware]
    X --> N[HtmlNormalizationMiddleware]
    N --> MD[HtmlToMarkdownMiddleware]
    MD --> S[GreedySplitter over SemanticMarkdownSplitter]
```

- Rendering comes first and runs only in the `playwright` and `auto` scrape modes. When the browser cannot render a page, `auto` mode continues with the HTML as fetched, while `playwright` mode fails the page, so a scrape whose start page cannot be rendered fails. GitHub repository files always use `fetch` mode, since a raw file's scripts and styles are not served next to it. GitHub wiki pages use `fetch` mode too.
- The title and the links come from the whole page, before extraction. The title is the `<title>` text, or the first `<h1>` when that is empty. Links in navigation and sidebars still reach the crawler, even though extraction removes their text from the indexed content.
- Extraction removes page chrome. `scraper.htmlExtractor` selects the extractor. The default, `cheerio`, runs `HtmlSanitizerMiddleware`: it removes known chrome by selector, plus any `excludeSelectors` from the scrape options, and then narrows the page to its `<main>` or `role="main"` region when that region holds most of the remaining text. This catches site-specific promo banners and sponsor blocks that no selector list can name. `defuddle` runs `HtmlDefuddleMiddleware`, which the pipeline imports only on first use, so the default path never loads Defuddle and its dependencies.
- Normalization works on what remains. It makes relative link and image URLs absolute, and unwraps fragment-only and non-HTTP links (`javascript:`, `mailto:`) to their text.
- `HtmlToMarkdownMiddleware` converts the cleaned DOM to Markdown with Turndown, so HTML pages and Markdown files share one splitter.

### Markdown

`MarkdownPipeline` takes the title from the front matter `title` field, or else from the first `#` heading. Front matter is read as YAML or JSON data through `parseFrontmatter`; JavaScript front matter (`---js`) is set aside unread rather than run, and the page is indexed without it. It collects inline and reference-style link targets for the crawler and splits the text with the same splitters as HTML. A Markdown response, from a `.md` URL or a caller's own `Accept` header, skips the HTML chain entirely.

### Documents

`DocumentPipeline` passes PDF, Office, OpenDocument, RTF, EPUB, FictionBook and Jupyter files to [Xberg](https://github.com/xberg-io/xberg), which renders them as Markdown. From there they split like Markdown. [Supported Formats](supported-formats.md#documents) covers the size limit and the title.

### JSON

`JsonPipeline` runs no middleware. It takes the title from a top-level `title`, `name`, `displayName` or `label` string. `JsonDocumentSplitter` descends into a node only when it does not fit: an object, array or property that fits within `splitter.preferredChunkSize` becomes one chunk, so a small document is a single chunk. When a property does not fit with its key but its value does, the key joins the value's chunk up to `splitter.maxChunkSize`. A larger node is cut into an opening chunk, its members and a closing chunk, and adjacent small members are merged up to the preferred size. Every chunk carries the path of the node it holds, built from the keys; a merged chunk carries the path of the node that holds its members. The chunks are designed so that, joined in order, they form valid JSON again. Numbers keep the spelling of the document, so `9223372036854775807` and `1.10` are not rounded or shortened. A value nested deeper than `splitter.json.maxNestingDepth` stays one serialized chunk at its path instead of being broken down further. A document that would yield more than `splitter.json.maxChunks` chunks falls back to plain text splitting, and content that does not parse is cut at line boundaries into chunks at the path `invalid-json`. A property key longer than `splitter.maxChunkSize` is cut with the text splitter, so no JSON chunk grows with its input.

### Source code

`SourceCodePipeline` runs no middleware and splits with `TreesitterSourceCodeSplitter`. [Source Code Splitter](source-code-splitter.md) describes it.

### Plain text

`TextPipeline` is the fallback for any other `text/*` content, and refuses content that contains a null byte. `TextDocumentSplitter` cuts the text at paragraphs, then lines, then words.

## Two-phase splitting

Splitting has two phases. The first follows the structure of the content type: headings for Markdown, keys for JSON, declarations for source code, paragraphs and lines for plain text. `SemanticMarkdownSplitter` also keeps code blocks, tables and lists whole where it can, and splits them with type-aware splitters where it cannot. Every chunk carries a section `level` and `path`; [Splitter Hierarchy](splitter-hierarchy.md) describes them, including how merging combines paths.

The second phase, `GreedySplitter`, merges small neighboring chunks toward `splitter.preferredChunkSize`, never merges past `splitter.maxChunkSize`, and keeps a break before an H1 or H2 section once the current chunk reaches `splitter.minChunkSize`. [Configuration](../setup/configuration.md#splitter-splitter) describes the three settings.

| Pipeline | First phase | Second phase |
|:---------|:------------|:-------------|
| `HtmlPipeline`, `MarkdownPipeline`, `DocumentPipeline` | `SemanticMarkdownSplitter` | `GreedySplitter` |
| `TextPipeline` | `TextDocumentSplitter` | `GreedySplitter` |
| `JsonPipeline` | `JsonDocumentSplitter` | none |
| `SourceCodePipeline` | `TreesitterSourceCodeSplitter` | none |

JSON and source code skip the second phase on purpose. Their chunks are structural units that `HierarchicalAssemblyStrategy` puts back together at search time, for example the whole class around a matched method, and merging neighbors would blur those units. The JSON splitter merges only small members of the same parent, as described above. [Search Result Reassembly](search-result-reassembly.md) describes how.

The splitters cut anything larger than `maxChunkSize`. `TextContentSplitter` keeps a fenced code block whole up to `maxChunkSize`, even inside Markdown where it splits prose at `preferredChunkSize`. It cuts a larger one at line boundaries: inside Markdown each piece is re-wrapped in the block's own fences, while plain text and source code get plain cuts that join back to the input, as the fence-balance note in [ARCHITECTURE.md](../../ARCHITECTURE.md#content-processing) describes.

## Storage

The worker passes each result to `DocumentManagementService.addScrapeResult`, and `DocumentStore.addDocuments` embeds and writes the chunks. Before embedding, the store puts a short header with the page title, URL and section path in front of each chunk's text. The header does not count against `maxChunkSize`. [Data Storage](data-storage.md) covers the schema, and [Search Result Reassembly](search-result-reassembly.md) covers how stored chunks become search results.
