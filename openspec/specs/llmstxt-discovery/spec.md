# llmstxt-discovery Specification

## Purpose
Defines automatic llms.txt discovery, crawl seeding, the default `Accept` header, and Markdown URL preference behavior for web scraping.

## Requirements
### Requirement: Automatic llms.txt detection

With the web scraper strategy, the system SHALL probe for an `llms.txt` file during scrape and refresh, before the normal BFS crawl begins. It SHALL probe the input URL's parent directory first and then the site root, stopping at the first HTTP 200 with valid llms.txt content. If none is found (HTTP 404, network error, or invalid content), the system SHALL crawl from the original URL without error.

Probes SHALL use the same fetch path and outbound access policy as page fetches.

#### Scenario: Probe candidates derive from the input URL's parent directory
- **WHEN** the input URL is `https://example.com/docs/getting-started` or `https://example.com/docs/`
- **THEN** the first candidate is `https://example.com/docs/llms.txt`, because the last path segment is stripped whether it looks like a file or a directory
- **AND** the fallback candidate is the site root, `https://example.com/llms.txt`

#### Scenario: llms.txt found at subpath
- **WHEN** the user initiates a scrape of `https://docs.example.com/docs/guide`
- **AND** `https://docs.example.com/docs/llms.txt` returns HTTP 200 with valid llms.txt content
- **THEN** the system SHALL parse the llms.txt file and use its URLs as crawl seeds
- **AND** the system SHALL NOT probe `https://docs.example.com/llms.txt`
- **AND** the system SHALL log the discovery at info level

#### Scenario: llms.txt found at site root
- **WHEN** the user initiates a scrape of `https://docs.example.com/docs/guide`
- **AND** `https://docs.example.com/docs/llms.txt` returns HTTP 404
- **AND** `https://docs.example.com/llms.txt` returns HTTP 200 with valid llms.txt content
- **THEN** the system SHALL parse the llms.txt file and use its URLs as crawl seeds
- **AND** the system SHALL log the discovery at info level

#### Scenario: llms.txt not found
- **WHEN** the user initiates a scrape of `https://docs.example.com/docs/guide`
- **AND** both `https://docs.example.com/docs/llms.txt` and `https://docs.example.com/llms.txt` return HTTP 404 or error
- **THEN** the system SHALL proceed with normal BFS crawling from the original URL
- **AND** the system SHALL log the probe failures at debug level

#### Scenario: llms.txt probe during non-web strategy
- **WHEN** the scrape uses a non-web strategy (GitHub, npm, PyPI, local file)
- **THEN** the system SHALL NOT probe for llms.txt

#### Scenario: llms.txt probe during refresh
- **WHEN** the user performs a refresh operation (`isRefresh` is true) with a pre-populated queue
- **THEN** the system SHALL probe for llms.txt
- **AND** accepted llms.txt links SHALL be eligible for queueing after the depth-0 canonical scope base is established

#### Scenario: llms.txt probe blocked by access policy
- **WHEN** a candidate llms.txt URL is blocked by the outbound access policy, which covers redirect-target validation, DNS-resolved IP validation, configured host/CIDR allowlists, private-network blocking, and TLS policy
- **THEN** the system SHALL treat that candidate as a probe failure
- **AND** the system SHALL NOT bypass the configured network policy to fetch it

#### Scenario: llms.txt probe runs before root page processing
- **WHEN** the user initiates a web scrape
- **THEN** the system SHALL probe for llms.txt before fetching the original input URL as a crawl page
- **AND** a successful probe SHALL make accepted llms.txt links available as fallback crawl seeds if the original input URL cannot be indexed

### Requirement: llms.txt Markdown parser

The system SHALL parse the llms.txt Markdown format defined by the [llms.txt specification](https://llmstxt.org/), extracting:
- Project name (H1 heading) - required
- Project summary (blockquote right after the H1) - optional
- Sections (H2 headings) with their link lists - optional
- Each link: URL and title (required), description (optional), and whether it is in the `## Optional` section

Content with no valid H1 heading or no link lists SHALL yield no URLs.

#### Scenario: Parse complete llms.txt
- **WHEN** the parser receives valid llms.txt content with an H1, blockquote, and multiple H2 sections containing link lists
- **THEN** the parser SHALL return the project name, summary, all sections with their links, and flag links under `## Optional` as optional

#### Scenario: Parse minimal llms.txt
- **WHEN** the parser receives content containing only an H1 heading and one link
- **THEN** the parser SHALL return the project name and the single link URL

#### Scenario: Parse invalid content
- **WHEN** the parser receives content that is not valid llms.txt (no H1 heading, no link lists, HTML content, or binary data)
- **THEN** the parser SHALL return an empty result with no URLs

#### Scenario: Resolve relative links during crawl seeding
- **WHEN** llms.txt at `https://docs.example.com/docs/llms.txt` contains a link target `guide/intro`
- **THEN** the web strategy SHALL resolve it against the discovered llms.txt URL, to `https://docs.example.com/docs/guide/intro`, before filtering and queueing

#### Scenario: Non-HTTP(S) link targets are ignored during crawl seeding
- **WHEN** llms.txt contains a link target that does not resolve to an HTTP(S) URL
- **THEN** the web crawl SHALL ignore it when seeding

### Requirement: llms.txt URL seeding

The system SHALL add URLs from a detected llms.txt to the crawl queue at depth 0, beside the input URL, after scope and include/exclude pattern filtering; URLs failing it SHALL be silently dropped. Crawling SHALL continue normally from seeded pages under `maxPages`, `maxDepth`, and all other constraints.

When the input URL is processed, filtering and enqueueing SHALL wait for the depth-0 canonical scope base, so the start URL's redirect applies to llms.txt URLs as it does to discovered links.

#### Scenario: URLs seeded and crawled with link following
- **WHEN** llms.txt lists 5 documentation URLs
- **AND** 3 of those URLs are within the configured scope
- **THEN** the system SHALL add the 3 in-scope URLs to the crawl queue at depth 0
- **AND** the system SHALL follow links discovered on those pages (normal BFS behavior)
- **AND** the original input URL SHALL also remain in the queue

#### Scenario: llms.txt URLs respect maxPages
- **WHEN** llms.txt lists 50 URLs
- **AND** `maxPages` is set to 10
- **THEN** the system SHALL process at most 10 pages total (including the original URL and any llms.txt-seeded URLs)

#### Scenario: Duplicate URL deduplication
- **WHEN** llms.txt lists a URL that is the same as the original input URL (after normalization)
- **THEN** the system SHALL not add a duplicate entry to the crawl queue

#### Scenario: llms.txt URLs outside subpages scope are dropped
- **WHEN** the user scrapes `https://docs.example.com/docs/guide` with default scope `subpages`
- **AND** llms.txt lists `https://docs.example.com/api/reference` (outside the `/docs/` subpath)
- **THEN** the system SHALL silently drop the out-of-scope URL
- **AND** only seed URLs that pass the existing `shouldProcessUrl()` check

#### Scenario: llms.txt URLs use post-redirect scope base
- **WHEN** the user scrapes `http://example.com/docs`
- **AND** the depth-0 response redirects to `https://www.example.com/docs/`
- **AND** llms.txt lists `https://www.example.com/docs/guide`
- **THEN** the listed URL SHALL be evaluated against the post-redirect protocol and host
- **AND** the user-provided path SHALL remain the scope anchor
- **AND** it SHALL be eligible for queueing when it otherwise passes scope and pattern filters

### Requirement: llms.txt URLs stand in for a missing start page

If the original input URL returns `NOT_FOUND` but a valid llms.txt probe produced accepted URLs, the system SHALL continue crawling those URLs instead of failing the scrape immediately. In that case, filtering SHALL use the user-provided input URL as the scope base.

#### Scenario: Root page not found but llms.txt contains crawlable URLs
- **WHEN** the llms.txt probe returns valid content with at least one URL that passes scope and pattern filtering
- **AND** fetching the original input URL returns `NOT_FOUND`
- **THEN** the system SHALL continue crawling the accepted llms.txt URLs
- **AND** the scrape SHALL NOT fail with a root-page-not-found error solely because the original input URL was not found

#### Scenario: Root page not found and llms.txt has no accepted URLs
- **WHEN** the llms.txt probe finds no valid file or no URLs that pass scope and pattern filtering
- **AND** fetching the original input URL returns `NOT_FOUND`
- **THEN** the system SHALL fail the normal scrape with a root-page-not-found error

### Requirement: HTML-first Accept header

The web scraper SHALL NOT ask for Markdown through content negotiation by default: Markdown a server converts on request leaves out the site's navigation, where a crawl finds most links, while Markdown a site publishes is reached by its own URL. HTTP(S) page fetches SHALL carry the generated browser fingerprint's `Accept` header, which lists `text/html` first, unless the caller supplied an explicit `Accept` or `accept` header.

#### Scenario: Default request asks for HTML first
- **WHEN** fetching any web page without a caller-supplied `Accept` header
- **THEN** the request's `Accept` header SHALL list `text/html` first
- **AND** it SHALL NOT list `text/markdown`

#### Scenario: Every web fetch uses the HTML-first default
- **WHEN** the system sends an llms.txt probe, the original input URL request, an llms.txt `.md` variant attempt, an llms.txt original-URL fallback, or a normal BFS page fetch
- **THEN** the request SHALL carry the HTML-first default `Accept` header unless the caller supplied one

#### Scenario: Caller-supplied Accept header is preserved
- **WHEN** a web scrape is invoked with a custom `Accept` header in `ScraperOptions.headers`
- **THEN** the system SHALL preserve the caller-provided value
- **AND** it SHALL NOT overwrite it with the generated Accept header

### Requirement: Response Content-Type selects the pipeline

Whatever the request asked for, when a server responds with a Markdown MIME type (`text/markdown`, `text/x-markdown`, `text/mdx`, or `text/x-gfm`), the system SHALL treat the response body as Markdown and bypass HTML-to-Markdown conversion. When it responds with `Content-Type: text/html`, the system SHALL process the response through the normal HTML pipeline.

#### Scenario: Server returns Markdown
- **WHEN** fetching any web page
- **AND** the server responds with HTTP 200 and `Content-Type: text/markdown`
- **THEN** the system SHALL use the response body as Markdown directly
- **AND** the content SHALL be processed through the Markdown pipeline (not the HTML pipeline)

#### Scenario: Server returns HTML
- **WHEN** fetching any web page
- **AND** the server responds with HTTP 200 and `Content-Type: text/html`
- **THEN** the system SHALL process the response through the normal HTML-to-Markdown pipeline

#### Scenario: Generic text/plain remains plain text
- **WHEN** fetching a normal web page
- **AND** the server responds with HTTP 200 and `Content-Type: text/plain`
- **THEN** the system SHALL process the response through the normal text pipeline unless the implementation can conservatively identify it as Markdown content

### Requirement: Markdown URL preference for llms.txt pages

When fetching a page discovered via llms.txt, the system SHALL first try the URL's `.md` variant, accepting it only with HTTP 200 and a Markdown MIME type listed above or `text/plain`. If the variant fails, the system SHALL fetch the original URL. The variant request SHALL use the default `Accept` header unless the caller supplied one: the URL, not the header, asks for Markdown. Pages found by normal BFS link-following SHALL NOT try the variant.

#### Scenario: Successful .md fetch
- **WHEN** fetching a page listed in llms.txt at `https://example.com/docs/guide.html`
- **AND** `https://example.com/docs/guide.html.md` returns HTTP 200 with `Content-Type: text/markdown`
- **THEN** the system SHALL use the Markdown content from the `.md` URL
- **AND** the content SHALL be processed through the Markdown pipeline (not the HTML pipeline)

#### Scenario: .md URL not available, fallback fetches the original URL
- **WHEN** fetching a page listed in llms.txt at `https://example.com/docs/guide.html`
- **AND** `https://example.com/docs/guide.html.md` returns HTTP 404
- **THEN** the system SHALL fall back to fetching `https://example.com/docs/guide.html` with the default `Accept` header
- **AND** if the server responds with `Content-Type: text/markdown`, use the Markdown content directly
- **AND** if the server responds with `Content-Type: text/html`, process it through the normal HTML pipeline

#### Scenario: .md URL returns HTML (misconfigured server)
- **WHEN** fetching a page listed in llms.txt at `https://example.com/docs/guide.html`
- **AND** `https://example.com/docs/guide.html.md` returns HTTP 200 but with `Content-Type: text/html`
- **THEN** the system SHALL reject the `.md` response
- **AND** fall back to fetching the original URL

#### Scenario: .md URL returns non-Markdown text
- **WHEN** fetching a page listed in llms.txt at `https://example.com/docs/styles.css`
- **AND** `https://example.com/docs/styles.css.md` returns HTTP 200 but with `Content-Type: text/css`
- **THEN** the system SHALL reject the `.md` response
- **AND** fall back to fetching the original URL

#### Scenario: .md URL blocked or unreachable
- **WHEN** fetching a page listed in llms.txt
- **AND** its `.md` variant is rejected by the access policy or fails with a network error
- **THEN** the system SHALL fall back to fetching the original URL

#### Scenario: Non-llms.txt pages skip .md attempt
- **WHEN** fetching a page discovered via normal BFS link-following (not from llms.txt)
- **THEN** the system SHALL NOT attempt the `.md` URL variant
- **AND** the system SHALL fetch the page's own URL with the default HTML-first `Accept` header

### Requirement: Markdown variant URL construction

The `.md` variant of a URL SHALL be built from its path: a path ending in `/` appends `index.html.md`; a path whose last segment has no `.` appends `/index.html.md`; a path whose last segment contains `.` appends `.md`. For example, `/guide/` and `/guide` both become `/guide/index.html.md`, while `/guide.html` becomes `/guide.html.md`.

#### Scenario: .md URL for directory-like URL
- **WHEN** fetching a page listed in llms.txt at `https://example.com/docs/guide/`
- **AND** `https://example.com/docs/guide/index.html.md` returns HTTP 200 with `Content-Type: text/markdown`
- **THEN** the system SHALL use the Markdown content from the `index.html.md` URL

#### Scenario: .md URL for extensionless directory-like URL
- **WHEN** fetching a page listed in llms.txt at `https://example.com/docs/guide`
- **AND** `https://example.com/docs/guide/index.html.md` returns HTTP 200 with `Content-Type: text/markdown`
- **THEN** the system SHALL use the Markdown content from the `index.html.md` URL

### Requirement: llms.txt file exclusion from indexing

The llms.txt file itself, a meta-file for URL discovery rather than documentation, SHALL NOT be indexed. When an in-scope crawl discovers it, it SHALL be excluded from content processing and storage. The exclusion SHALL be built into URL filtering, not the configurable default exclude patterns, so it stays active with custom `excludePatterns`. It SHALL match URLs whose pathname basename is exactly `llms.txt`, case-insensitive, ignoring query strings and hash fragments.

#### Scenario: llms.txt excluded from indexing
- **WHEN** the BFS crawl encounters the llms.txt file URL during link following
- **THEN** the system SHALL skip processing and storing it as a document
- **AND** the system SHALL not count it toward the `maxPages` limit

#### Scenario: llms.txt excluded even with custom excludePatterns
- **WHEN** the user provides custom `excludePatterns` (overriding default patterns)
- **AND** the BFS crawl encounters the llms.txt file URL
- **THEN** the system SHALL still exclude llms.txt from indexing

### Requirement: llms.txt companion file handling

Companions join a site's docs into one Markdown document by generator convention, outside the llms.txt proposal; a crawl already reaches that content under each page's own URL. The system SHALL NOT follow a link to a companion, whether a page links it or an llms.txt index lists it. The exclusion SHALL be built into URL filtering beside the llms.txt exclusion, matching a pathname basename of `llms-`, at least one character, then `.txt`, case-insensitive, ignoring query strings and hash fragments.

#### Scenario: Known companions are excluded
- **WHEN** a link targets `llms-full.txt` (the complete docs), `llms-medium.txt` or `llms-small.txt` (abridged docs), or `llms-ctx.txt` or `llms-ctx-full.txt` (the index with each linked page's content expanded, which can include other sites' docs)
- **THEN** the system SHALL treat it as a companion and not follow it

#### Scenario: A companion linked from a page or an index is not followed
- **WHEN** a crawled page links `/docs/llms-full.txt` or `/docs/kit/llms-small.txt`, or the detected llms.txt lists `/docs/llms-medium.txt`
- **THEN** the system SHALL NOT request any of them
- **AND** they SHALL NOT count toward the `maxPages` limit

### Requirement: A companion file as the start URL is indexed

The companion exclusion SHALL NOT apply to the start URL: a companion the user asks for SHALL be fetched and indexed. Its body SHALL be treated as Markdown when the server answers `text/plain` or a Markdown MIME type, and it SHALL keep its own URL as its page identity. Other `.txt` responses served as `text/plain` SHALL remain plain text.

#### Scenario: A companion as the start URL is indexed as Markdown
- **WHEN** the user scrapes `https://example.com/docs/llms-full.txt`
- **AND** the server responds with HTTP 200 and `Content-Type: text/plain`
- **THEN** the system SHALL process the body through the Markdown pipeline
- **AND** the page SHALL be recorded under `https://example.com/docs/llms-full.txt`
