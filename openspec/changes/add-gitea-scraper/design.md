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

A Gitea host cannot be told from a website by its URL without a request, and a `.git` suffix is also used by GitLab and others. The token must also reach only hosts the operator named. `scraper.gitea.hosts` lists them. The registry selects the Gitea strategy after the GitHub check and before the web strategy, for an `http:` or `https:` URL on a listed host whose path names `/<owner>/<repo>`. The strategy checks the list again in `scrape()`, so no code path sends a token to an unlisted host. A comma-separated environment value is accepted because a list of host names has no use for YAML.

### The version is the ref

The issue asks for tags and branches to index as versions. A ref named in the URL wins, then a non-empty version, then the default branch. The version's kind is resolved once per scrape, by its exact name, with `branches/<ref>`, then `tags/<ref>`, then, for a 7 to 40 character hexadecimal string, `git/commits/<sha>`. The server stores versions in lower case (`normalizeVersionLabel`), and a refresh passes the stored version again, while git refs are case-sensitive. When no ref has the exact name, the branches and tags are listed page by page and the version matches the one ref whose name equals it in any letter case; several matches fail the scrape and name the candidates. This costs requests only when the exact lookups miss. When nothing matches, the scrape fails before it crawls, with an error that names the ref and points to a `src/branch/...` URL for version labels that are not refs. When all lookups answer 404, the repository itself is read once more to tell an unknown ref from an inaccessible repository. A URL ref carries its kind (`src/branch|tag|commit`) and is read the same way, without the guesswork. This differs from the GitHub strategy, where the version is only a label.

### The ref resolves to a commit once

Every answer that names a ref carries the commit it points at (`commit.id` for a branch, `commit.sha` for a tag, `sha` for a commit). The strategy keeps that SHA for the scrape and uses it for `git/trees/<sha>` and `raw/<path>?ref=<sha>`. A ref with slashes then never appears in a single-segment route, which depends on how the host and any reverse proxy in front of it treat `%2F`, and a branch that moves during a long scrape does not mix two states. Page URLs and the version label keep the ref name. A default branch costs one more request, `branches/<name>`.

### Non-recursive tree walk

Each folder is read with `git/trees/<sha>?page=N&per_page=…` and its `truncated` flag drives paging. A breadth-first walk costs one request per folder, avoids the entry limit of recursive listings and the differing meaning of `path` in recursive answers across Gitea versions. A start URL with a path walks only the folders on the way to it. A path that is a blob in its folder's listing indexes that file only.

### Web URLs are the page URLs

Pages are stored under `https://<host>/<owner>/<repo>/src/<branch|tag|commit>/<ref>/<path>`. They are clickable and stable across refreshes. Path and ref segments are percent-encoded one by one, so a file named `100%.md` has a URL that opens in the browser, and the strategy reads it back by decoding the segments. On refresh a stored URL maps back to its repository path by comparing its segments with the owner, repository, kind and ref of the current run. A URL that does not match is reported as gone, which removes the stored page.

### Authentication is scoped by the host list

`resolveGiteaAuth` picks an explicit header, then `GITEA_TOKEN`, then `FORGEJO_TOKEN`. A token from the environment is attached only to an `https:` URL. For an `http:` URL the scrape runs without it and logs a warning, which is how a missing token already behaves (public repositories work anonymously), instead of refusing a public repository on a host the operator also uses with a token over https. An explicit `Authorization` header is the operator's own choice and is sent over either scheme. The GitHub strategy has no such case, since it only calls `https://api.github.com`. The fetcher already withholds caller headers from other origins after a redirect. A URL with user info or a `token` or `access_token` query parameter is refused, since it would be stored as the library's source URL.

### Refresh on push is a separate change

Refreshing when the host reports a push or a new tag needs a shared secret, signature checks and its own review. It is useful on its own, so it follows as its own proposal.

## Program Design

### File-tree diff

```
src/scraper/
~ ScraperRegistry.ts                 # selects GiteaScraperStrategy for listed hosts
  strategies/
+   GiteaScraperStrategy.ts          # URL forms, ref resolution, tree walk, scope, exclusion
+   GiteaRepoProcessor.ts            # raw fetch with ETag, MIME correction, pipelines
+   gitea-auth.ts                    # token resolution and auth error messages
+   repositoryFiles.ts               # shared file filter, moved from GitHubScraperStrategy.ts
~   GitHubScraperStrategy.ts         # uses the shared filter
src/utils/
~ config.ts                          # scraper.gitea.hosts
test/
+ gitea-scrape-e2e.test.ts
```

### Signatures

```ts
// config.ts
scraper.gitea.hosts: string[]   // lower-cased; throws a message naming the setting for an invalid entry

// gitea-auth.ts
function resolveGiteaAuth(explicitHeaders: Record<string, string> | undefined, targetUrl: string | URL): Record<string, string>   // environment tokens only for https:
function rethrowAsGiteaAuthError(error: unknown, repository: string): void   // 401 and 403 become ScraperError
function giteaNotFoundError(repository: string): ScraperError

// GiteaScraperStrategy.ts
function isListedGiteaHost(url: URL, hosts: readonly string[]): boolean
function isGiteaRepositoryUrl(url: string, hosts: readonly string[]): boolean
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

Errors are `ScraperError`s that are not retried. A 404 on a repository or tree names the token variables, a 401 says the token is invalid, a 403 says it lacks permission or the host is rate-limiting, and a body that is not JSON names the repository.

### Call tree of discovery and refresh

```
GiteaScraperStrategy.scrape()
  isListedGiteaHost()                          # refuses an unlisted host before any request
  getResolvedRepo()                            # once per scrape: ref, its kind and its commit
    resolveGiteaAuth()                         # headers for the scrape
    classifyRef()                              # version: exact branch, tag, commit; then any letter case
      lookupRef() | findRefIgnoringCase()      # the latter lists branches and tags
    resolveNamedRef()                          # URL ref, or the default branch from fetchDefaultBranch()
  BaseScraperStrategy.scrape()                 # on refresh, stored URLs arrive in initialQueue
    processItem(depth 0)
      locatePath()                             # folders on the way to the start path
      walkTree()                               # one request per folder, breadth first
      -> links: web URL of each file the shared filter accepts, as a container
    processItem(depth > 0)                     # discovered or stored file
      repoPathOfUrl()                          # not this repository and ref: NOT_FOUND
      GiteaRepoProcessor.process()             # If-None-Match: 304 NOT_MODIFIED, 404 NOT_FOUND
    getExclusion()                             # admission and stored pages: patterns by repository path
```

## Risks / Trade-offs

- The version doubles as the ref only for this strategy. A user who scrapes a repository with a label that is not a ref gets an error that says how to give the ref in the URL instead.
- A refresh lists the whole tree again, as the GitHub strategy does, to find new files.
- The folder-by-folder walk makes one request per folder, including folders the exclude patterns would drop, where a recursive listing makes one request. That matters on hosts with tight rate limits. Skipping excluded folders during the walk is a possible follow-up.
- A version that differs from its ref in letter case costs two listings the first time the exact lookups miss. Two refs that differ only in case cannot both be reached through a version; the URL forms reach either.
- An instance that does not answer `If-None-Match` for raw files is refreshed in full, without error.

## Migration Plan

None. The setting defaults to no host, so nothing changes until an operator lists one.
