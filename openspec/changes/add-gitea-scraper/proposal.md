# Proposal

## Why

Repositories on Gitea and Forgejo hosts (Codeberg runs Forgejo) can only be scraped as websites today, which indexes their HTML pages instead of their documentation files, and a private repository cannot be reached at all (issue #704). GitHub repositories get a dedicated strategy that lists the files through the API, fetches them raw and refreshes them with conditional requests. Gitea hosts deserve the same.

## What Changes

- A scrape of `https://<host>/<owner>/<repo>`, or of a `/src/branch|tag|commit/<ref>[/<path>]` URL, on a host the operator lists indexes the repository's files, using the same file filter as GitHub.
- Hosts are opt-in through the new setting `scraper.gitea.hosts` (`DOCS_MCP_SCRAPER_GITEA_HOSTS`). With the default empty list every URL is scraped exactly as before.
- The scrape's version is the git ref, so tags and branches, with slashes too, index as versions, also when the server's lower-cased version differs from the ref's letter case (a unique case-insensitive match is used). A ref in the URL wins, and without either the default branch is used. The ref is resolved to its commit once, and the whole scrape reads that commit.
- Private repositories authenticate with an `Authorization` header, `GITEA_TOKEN` or `FORGEJO_TOKEN`, sent only to listed hosts. An environment token is sent only over `https:`.
- A refresh requests every stored file with its ETag, keeps unchanged files, indexes new files and deletes removed ones, and applies changed include and exclude patterns.
- The GitHub file filter moves to a shared module so both git hosts index the same files. GitHub scrapes select the same files as before.
- Refreshing on a push or a new tag is not part of this change. It adds an unauthenticated HTTP route and a shared secret of its own, and is proposed separately.

## Capabilities

### New Capabilities
- `gitea-scraper`: scraping Gitea and Forgejo repositories, their URL forms and ref selection, private repository authentication, incremental refresh and error messages.

### Modified Capabilities

None. `github-scraper` is unchanged.

## Impact

- `src/scraper/strategies/GiteaScraperStrategy.ts`, `GiteaRepoProcessor.ts`, `gitea-auth.ts` — new.
- `src/scraper/strategies/repositoryFiles.ts` — the file filter, moved out of `GitHubScraperStrategy.ts`.
- `src/scraper/ScraperRegistry.ts`, `src/utils/config.ts` — strategy selection and the `scraper.gitea.hosts` setting.
- `docs/setup/configuration.md`, `docs/concepts/supported-formats.md`, `README.md`, `ARCHITECTURE.md`.
- No schema migration, no new dependency.
