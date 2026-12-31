# Design

## Context

`GitHubScraperStrategy` discovers a repository's files through the GitHub API and fetches each from a raw host. The base crawl hooks (`getScopeBaseUrl`, `getExclusion`, `processItem`) and the refresh protocol (stored URLs in `initialQueue`, ETags, `NOT_MODIFIED` and `NOT_FOUND` statuses) already carry everything a second git host needs. Gitea and Forgejo expose repositories through `/api/v1`: repository info, a git tree API and a raw file API with a `ref` parameter, and they answer conditional requests for raw files.

## Goals / Non-Goals

**Goals**
- Index the files of a Gitea or Forgejo repository the way GitHub repositories are indexed, including private repositories and incremental refresh.
- Leave every existing URL on the strategy it has today unless the operator opts a host in.

**Non-Goals**
- Refreshing on a push or a new tag. It needs a new unauthenticated route with its own secret, and is proposed separately.
- Wiki pages, issues or releases.
- Changing how the GitHub strategy treats the version.

## Decisions

### Hosts are listed, not detected

A Gitea host cannot be told from a website by its URL without a request, and a `.git` suffix is also used by GitLab and others. The token must also reach only hosts the operator named. `scraper.gitea.hosts` lists them. The registry selects the Gitea strategy after the GitHub check and before the web strategy, for an `http:` or `https:` URL on a listed host that `parseGiteaUrl` accepts: the repository root, with or without `.git`, and the `src/branch|tag|commit/<ref>[/<path>]` forms. Every other URL on a listed host (a wiki, the issues, an owner's page, or a path under a name Gitea reserves for its own routes, such as `explore`, `user` or `api`) is an ordinary web page and goes to the web strategy. A URL that carries credentials is selected whatever its path, so the strategy refuses it; passing it to the web strategy would store the token in the library's source URL. The strategy checks the list again in `scrape()`, so no code path sends a token to an unlisted host. A comma-separated environment value is accepted because a list of host names has no use for YAML.

### The version is the ref

The issue asks for tags and branches to index as versions. A ref named in the URL wins, then a non-empty version, then the default branch. The version's kind is resolved once per scrape, by its exact name, with `branches/<ref>`, then `tags/<ref>`, then, for a 7 to 40 character hexadecimal string, `git/commits/<sha>`. In the rest of the project a version is a free label, and people write `11.0.0` for a tag named `v11.0.0`, so when the exact lookups miss, the same text with a leading `v` added, or removed when it has one, is tried as a branch and then a tag. Nothing else about the name changes. Pages are stored under the ref that matched, so a refresh with the same version finds the same ref. When nothing matches, the scrape fails before it crawls, with an error that names the ref and points to a `src/tag/<ref>` or `src/branch/<ref>` URL for version labels that are not refs. When all lookups answer 404, the repository itself is read once more to tell an unknown ref from an inaccessible repository. A URL ref carries its kind (`src/branch|tag|commit`) and is read the same way, without the guesswork. This differs from the GitHub strategy, where the version is only a label.

The server stores versions in lower case (`normalizeVersionLabel`), while git refs are case-sensitive. The strategy does not search for a ref in another letter case, which took two listings and a rule for several matches, for a rare case. A ref with capitals that is reached only through the version label is named in a `src/tag/<ref>` or `src/branch/<ref>` URL instead. A ref with capitals and a slash cannot be named by either form, since the URL form takes one path segment, and is not reachable.

### The ref resolves to a commit once

Every answer that names a ref carries the commit it points at (`commit.id` for a branch, `commit.sha` for a tag, `sha` for a commit). The strategy keeps that SHA for the scrape and uses it for `git/trees/<sha>` and `raw/<path>?ref=<sha>`. A ref with slashes then never appears in a single-segment route, which depends on how the host and any reverse proxy in front of it treat `%2F`, and a branch that moves during a long scrape does not mix two states. Page URLs and the version label keep the ref name. A default branch costs one more request, `branches/<name>`.

### Recursive tree listing

The tree is read at the scrape's commit with `git/trees/<sha>?recursive=1&page=N&per_page=1000`, and its `truncated` flag drives paging: the next page is read while the host reports the listing as truncated. A page that adds no entry ends the listing, so a host that ignores `page` or answers an empty page cannot hold the scrape (when the host still reports the listing as truncated at that point, or after 1,000 pages, one warning says the tree may be incomplete), and a host that caps `per_page` below the request is followed to the end. Recursive pages were checked on codeberg.org and gitea.com: their paths start at the repository root, which the strategy relies on. Older Gitea versions were not tested. The listing costs one request per page, where a folder-by-folder walk cost one per folder. A start URL's path is matched against the listed paths: a blob with that path is a file, and entries below it make it a folder. The listing replaces `locatePath` and the per-folder walk.

### Web URLs are the page URLs

Pages are stored under `https://<host>/<owner>/<repo>/src/<branch|tag|commit>/<ref>/<path>`. They are clickable and stable across refreshes. Path and ref segments are percent-encoded one by one, so a file named `100%.md` has a URL that opens in the browser, and the strategy reads it back by decoding the segments. On refresh a stored URL maps back to its repository path by comparing its segments with the owner, repository, kind and ref of the current run. A URL that does not match is reported as gone, which removes the stored page.

### Each host has its own token

`scraper.gitea.tokens` maps a host from `scraper.gitea.hosts` to the name of the environment variable that holds that host's token, so the configuration holds no secret and a token cannot reach another host. A listed host without an entry is read anonymously, which also keeps public repositories working on a host that rejects a token it does not know. `resolveGiteaAuth` picks an explicit header, then the token of the variable named for the URL's host, then nothing. `GITEA_TOKEN` and `FORGEJO_TOKEN` are not read unless an entry names them. A variable that is unset or empty at request time means anonymous, with a warning that names the host, not the variable, once per scrape. The token is attached only to an `https:` URL. For an `http:` URL the scrape runs without it and logs a warning, instead of refusing a public repository on a host the operator also uses with a token over https. An explicit `Authorization` header is the operator's own choice and is sent over either scheme. The fetcher already withholds caller headers from other origins after a redirect. A URL with user info or a `token` or `access_token` query parameter is refused, since it would be stored as the library's source URL.

A key that is not a listed host, a value that is not an upper-case environment variable name (so a token pasted in place of a name is refused) and a malformed entry fail startup with an error that names `scraper.gitea.tokens`. The error never quotes a value or a malformed entry, which could be a token pasted in place of a name, and refers to an entry by its position. The same startup check covers `scraper.gitea.hosts`, so a typo does not quietly reset the configuration file.

### Page processing is shared

`GitHubRepoProcessor` and `GiteaRepoProcessor` picked a pipeline, processed the content and built the stored page in the same way. `processRepositoryFile` and `withDetectedMimeType` in `repositoryFileProcessing.ts` hold that part, next to the shared file filter, so a later fix reaches both. The two strategies stay separate, since they find their files in different ways.

### Refresh on push is a separate change

Refreshing when the host reports a push or a new tag needs a shared secret, signature checks and its own review. It is useful on its own, so it follows as its own proposal.

## Program Design

### File-tree diff

```
src/scraper/
~ ScraperRegistry.ts                 # selects GiteaScraperStrategy for listed hosts
  strategies/
+   GiteaScraperStrategy.ts          # URL forms, ref resolution, tree listing, scope, exclusion
+   GiteaRepoProcessor.ts            # raw fetch with ETag, MIME correction, pipelines
+   gitea-auth.ts                    # token resolution and auth error messages
+   repositoryFiles.ts               # shared file filter, moved from GitHubScraperStrategy.ts
+   repositoryFileProcessing.ts      # shared pipeline choice and page building
~   GitHubScraperStrategy.ts         # uses the shared filter
~   GitHubRepoProcessor.ts           # uses the shared page processing
src/utils/
~ config.ts                          # scraper.gitea.hosts and scraper.gitea.tokens
test/
+ gitea-scrape-e2e.test.ts
```

### Signatures

```ts
// config.ts
scraper.gitea.hosts: string[]   // lower-cased; throws a message naming the setting for an invalid entry
scraper.gitea.tokens: Record<string, string>   // host -> environment variable name; every key is a listed host

// gitea-auth.ts
function resolveGiteaAuth(explicitHeaders: Record<string, string> | undefined, targetUrl: string | URL, tokens: Readonly<Record<string, string>>): Record<string, string>   // the host's token, only for https:
function rethrowAsGiteaAuthError(error: unknown, repository: string, origin: string): void   // 401 and 403 become ScraperError
function giteaNotFoundError(repository: string, origin: string): ScraperError

// repositoryFileProcessing.ts
function withDetectedMimeType(rawContent: RawContent, filePath: string): RawContent
function processRepositoryFile(input: RepositoryFileInput): Promise<ProcessItemResult>   // shared with GitHubRepoProcessor

// GiteaScraperStrategy.ts
function isListedGiteaHost(url: URL, hosts: readonly string[]): boolean
function isGiteaRepositoryUrl(url: string, hosts: readonly string[]): boolean   // supported URL forms and credentials only
function parseGiteaUrl(url: string): GiteaUrlParts   // ScraperError for user info or an unsupported form

class GiteaScraperStrategy extends BaseScraperStrategy {
  protected getScopeBaseUrl(options): URL             // the repository root
  protected getExclusion(url, options, context): Promise<LinkRejection | null>   // by repository path
  processItem(item, options, signal): Promise<ProcessItemResult>
  scrape(options, progress, signal): Promise<ScrapeSummary>   // refuses an unlisted host
}

// GiteaRepoProcessor.ts
class GiteaRepoProcessor {
  process(item, target: GiteaRepoRef, filePath, options, headers, signal): Promise<ProcessItemResult>
}
```

Errors are `ScraperError`s that are not retried. A 404 on a repository or tree points at `scraper.gitea.tokens`, a 401 says the token is invalid, a 403 says it lacks permission or the host is rate-limiting, and a body that is not JSON names the repository.

### Call tree of discovery and refresh

```
GiteaScraperStrategy.scrape()
  isListedGiteaHost()                          # refuses an unlisted host before any request
  getResolvedRepo()                            # once per scrape: ref, its kind and its commit
    resolveGiteaAuth()                         # headers for the scrape
    classifyRef()                              # version: exact branch, tag, commit; then the same with a leading v added or removed
      lookupRef()
    resolveNamedRef()                          # URL ref, or the default branch from fetchDefaultBranch()
  BaseScraperStrategy.scrape()                 # on refresh, stored URLs arrive in initialQueue
    processItem(depth 0)
      listTree()                               # one recursive request per page
      locatePath()                             # the start path in the listed paths
      -> links: web URL of each file the shared filter accepts, as a container
    processItem(depth > 0)                     # discovered or stored file
      repoPathOfUrl()                          # not this repository and ref: NOT_FOUND
      GiteaRepoProcessor.process()             # If-None-Match: 304 NOT_MODIFIED, 404 NOT_FOUND
    getExclusion()                             # admission and stored pages: patterns by repository path
```

## Risks / Trade-offs

- The version doubles as the ref only for this strategy. A user who scrapes a repository with a label that is not a ref gets an error that says how to give the ref in the URL instead.
- A refresh lists the whole tree again, as the GitHub strategy does, to find new files.
- The recursive listing reads the whole tree even when a start URL narrows the scrape to a folder or a file, so a small folder of a very large repository costs one request per page of the whole tree. The listing also includes folders the exclude patterns would drop.
- A recursive answer is limited by the host's page size and reports `path` from the repository root on the hosts tested. A host that behaves differently is not handled.
- A ref with capitals is not found through the lower-cased version label, and a ref with capitals and a slash is not reachable. The `src/tag/<ref>` and `src/branch/<ref>` URL forms reach the first.
- A version that matches a ref only without its leading `v` costs two more lookups the first time the exact ones miss.
- An instance that does not answer `If-None-Match` for raw files is refreshed in full, without error.

## Migration Plan

None. The setting defaults to no host, so nothing changes until an operator lists one.
