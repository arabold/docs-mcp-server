# Tasks

## 1. Shared file filter

- [x] 1.1 Move the extension, file-name and MIME-type filter of `GitHubScraperStrategy.ts` to `src/scraper/strategies/repositoryFiles.ts` without a behaviour change; verify `GitHubScraperStrategy.test.ts` and `test/github-scrape-e2e.test.ts` pass unchanged

## 2. Configuration and selection

- [x] 2.1 Add `scraper.gitea.hosts` to `src/utils/config.ts`, with comma-separated environment values and an error that names the setting for a value with a scheme, path or user info; verify in `config.test.ts` the default, the environment variable and the rejected values
- [x] 2.2 Select `GiteaScraperStrategy` in `ScraperRegistry` after GitHub and before the web strategy, for listed hosts only; verify in `ScraperRegistry.test.ts` that listed hosts select it and that with the default empty list every URL selects the strategy it did before

## 3. Strategy

- [x] 3.1 Add `gitea-auth.ts` with the token order, the `https:`-only rule for environment tokens and the friendly error messages; verify the order, the `token` scheme, the explicit header and the plain-HTTP case in `gitea-auth.test.ts`
- [x] 3.2 Add `GiteaScraperStrategy` and `GiteaRepoProcessor`: URL forms, ref resolution to a commit (exact name, then any letter case), non-recursive tree walk with paging, web URLs as page URLs, pattern judging by repository path, single file start URLs; verify in `GiteaScraperStrategy.test.ts` with a mock site
- [x] 3.3 Refuse unlisted hosts, user info in the URL, and send no `Authorization` header to another origin; verify in the unit tests and in `test/gitea-scrape-e2e.test.ts`

## 4. End to end

- [x] 4.1 Add `test/gitea-scrape-e2e.test.ts`: scrape, unchanged refresh with `If-None-Match`, refresh after a change, an addition and a removal, refresh after a new exclude pattern, two tags as two versions, a tag with capitals scraped and refreshed under its lower-case version, a private repository with and without a token, and a redirect to another origin

## 5. Docs

- [x] 5.1 Document `gitea.hosts`, `GITEA_TOKEN`, `FORGEJO_TOKEN` and the authentication order in `docs/setup/configuration.md`, the URL forms and ref rule in `docs/concepts/supported-formats.md`, and name Gitea and Forgejo in `README.md`, `ARCHITECTURE.md`, `docs/concepts/content-processing.md` and `docs/concepts/refresh-architecture.md`
