# Spec Delta

## Purpose

Defines how repositories on Gitea and Forgejo hosts are scraped: which hosts and URLs select this source, which ref is indexed, how private repositories authenticate, how a refresh behaves and how failures are reported.

## ADDED Requirements

### Requirement: Gitea and Forgejo hosts are opt-in

A URL SHALL be scraped as a Gitea or Forgejo repository only when its host is listed in the `scraper.gitea.hosts` setting and it has one of the repository URL forms below. With no host listed, which is the default, every URL SHALL be scraped as it was before this capability existed.

#### Scenario: Listed host
- **GIVEN** `git.example.org` is listed
- **WHEN** a scrape starts at `https://git.example.org/owner/repo`
- **THEN** the repository's files are indexed

#### Scenario: Default configuration
- **GIVEN** no host is listed
- **WHEN** a scrape starts at `https://git.example.org/owner/repo`
- **THEN** it is scraped as a website, as before

#### Scenario: Public host not listed by default
- **GIVEN** the default configuration
- **WHEN** a scrape starts at `https://codeberg.org/owner/repo`
- **THEN** it is scraped as a website

#### Scenario: Path without a repository
- **GIVEN** `git.example.org` is listed
- **WHEN** a scrape starts at `https://git.example.org/owner`
- **THEN** it is scraped as a website

### Requirement: Other pages of a listed host are web pages

A URL on a listed host that is not a repository URL form, such as a wiki, the issues, an owner's page or a path under a name Gitea reserves for its own routes (`explore`, `user`, `api` and the like), SHALL be scraped as a website. A URL that carries credentials SHALL be refused instead, whatever its path, and SHALL NOT be passed to the website source.

#### Scenario: Wiki of a listed host
- **GIVEN** `git.example.org` is listed
- **WHEN** a scrape starts at `https://git.example.org/owner/repo/wiki`
- **THEN** it is scraped as a website

#### Scenario: Reserved route of a listed host
- **GIVEN** `git.example.org` is listed
- **WHEN** a scrape starts at `https://git.example.org/explore/repos`
- **THEN** it is scraped as a website

#### Scenario: Credentials on a path of another kind
- **GIVEN** `git.example.org` is listed
- **WHEN** a scrape starts at `https://git.example.org/owner/repo/wiki?token=secret`
- **THEN** it is refused with an error that does not contain the secret

### Requirement: Host entries name one host exactly

An entry of `scraper.gitea.hosts` SHALL be a host name with an optional port, compared case-insensitively and exactly, without a subdomain wildcard. An entry with a scheme, a path or user info SHALL fail startup with an error that names the setting.

#### Scenario: Subdomain of a listed host
- **GIVEN** `git.example.org` is listed
- **WHEN** a scrape starts at `https://sub.git.example.org/owner/repo`
- **THEN** it is scraped as a website

#### Scenario: Invalid host entry
- **WHEN** the server starts with the entry `https://git.example.org`
- **THEN** startup fails with an error that names `scraper.gitea.hosts`

### Requirement: Repository URL forms

A scrape on a listed host SHALL accept the repository URL, optionally ending in a slash or `.git`, and the host's `src/branch/<ref>`, `src/tag/<ref>` and `src/commit/<sha>` URLs, each optionally followed by a path. A path naming a folder SHALL narrow the scrape to that folder, and a path naming a file SHALL index that file only. Indexed pages SHALL be stored under the host's own web URL for the file at the resolved ref.

#### Scenario: Folder
- **WHEN** a scrape starts at `https://git.example.org/owner/repo/src/branch/main/docs`
- **THEN** only files below `docs` are indexed

#### Scenario: Single file
- **WHEN** a scrape starts at `https://git.example.org/owner/repo/src/branch/main/docs/guide.md`
- **THEN** only that file is indexed

#### Scenario: Unlisted host
- **WHEN** a scrape of a host that is not listed is handed to this source
- **THEN** it is refused before any request is made

### Requirement: Ref selection

The ref SHALL be the one the URL names; otherwise the scrape's version; otherwise the repository's default branch. A version used as the ref SHALL be resolved as a branch, then a tag, then a commit, and refs with slashes SHALL work. A version that is none of them SHALL fail the scrape with an error that names the ref and says that the version is used as the ref.

#### Scenario: Ref in the URL
- **GIVEN** a scrape of `https://git.example.org/owner/repo/src/branch/dev` with version `1.0.0`
- **WHEN** the scrape runs
- **THEN** the files of branch `dev` are indexed

#### Scenario: Tag as version
- **GIVEN** the repository has a tag `v1.2.0`
- **WHEN** `https://git.example.org/owner/repo` is scraped with version `v1.2.0`
- **THEN** the files at that tag are indexed
- **AND** each page is stored under `https://git.example.org/owner/repo/src/tag/v1.2.0/<path>`

#### Scenario: Branch with a slash as version
- **GIVEN** the repository has a branch `release/1.x`
- **WHEN** the repository is scraped with version `release/1.x`
- **THEN** the files of that branch are indexed

#### Scenario: Default branch
- **WHEN** the repository is scraped with no version and no ref in the URL
- **THEN** the files of its default branch are indexed

#### Scenario: Version that is not a ref
- **WHEN** the repository is scraped with version `nightly`, which is no branch, tag or commit
- **THEN** the scrape fails with an error that names `nightly` and says the version is used as the ref

### Requirement: A version matches a tag with or without a leading v

A version is a free label, so when no branch, tag or commit has the version's exact name, the same text with a leading `v` added, or removed when it has one, SHALL be tried as a branch and then a tag. Nothing else about the name changes, including its letter case. Pages SHALL be stored under the ref that matched. When neither spelling matches, the error SHALL suggest a `src/tag/<ref>` URL.

#### Scenario: Version without the v
- **GIVEN** the repository has a tag `v11.0.0`
- **WHEN** the repository is scraped, and later refreshed, with version `11.0.0`
- **THEN** the files at that tag are indexed
- **AND** each page is stored under `https://git.example.org/owner/repo/src/tag/v11.0.0/<path>`

#### Scenario: Version with the v
- **GIVEN** the repository has a tag `11.0.0`
- **WHEN** the repository is scraped with version `v11.0.0`
- **THEN** the files at that tag are indexed

#### Scenario: Exact name wins
- **GIVEN** the repository has the tags `1.0.0` and `v1.0.0`
- **WHEN** the repository is scraped with version `1.0.0`
- **THEN** the files at the tag `1.0.0` are indexed

#### Scenario: Neither spelling matches
- **WHEN** the repository is scraped with version `11.0.0` and has no ref named `11.0.0` or `v11.0.0`
- **THEN** the scrape fails with an error that suggests a `src/tag/<ref>` URL

### Requirement: Refs are matched by their exact name

A ref SHALL NOT be searched for in another letter case. The server stores versions in lower case, so a ref with capitals that is reached only through the version label SHALL be named in a `src/tag/<ref>` or `src/branch/<ref>` URL. A ref with capitals and a slash cannot be named by either form and is not reachable.

#### Scenario: Tag with capitals
- **GIVEN** the repository has a tag `Rel-1.0` and no ref named `rel-1.0`
- **WHEN** the repository is scraped with version `rel-1.0`
- **THEN** the scrape fails with an error that suggests a `src/tag/<ref>` URL

#### Scenario: Tag with capitals in the URL
- **GIVEN** the repository has a tag `Rel-1.0`
- **WHEN** a scrape starts at `https://git.example.org/owner/repo/src/tag/Rel-1.0`
- **THEN** the files at that tag are indexed

### Requirement: One commit per scrape

The scrape SHALL read the commit the ref points at once, when it starts, and SHALL list the tree and read every file at that commit.

#### Scenario: Branch that moves during a scrape
- **GIVEN** the ref is a branch that receives a commit while the scrape runs
- **WHEN** the scrape lists and reads the files
- **THEN** every request reads the commit the branch pointed at when the scrape started

#### Scenario: Ref with a slash
- **GIVEN** the repository has a branch `release/1.x`
- **WHEN** the repository is scraped with version `release/1.x`
- **THEN** the tree and file requests do not contain the branch name

### Requirement: The tree is listed recursively

The repository tree SHALL be listed at the scrape's commit with one recursive request per page, following the host's pages while it reports the listing as truncated. A start URL that names a folder or a file SHALL be matched against the listed paths. A page that adds no entry SHALL end the listing. When the listing ends while the host still reports it as truncated, a warning SHALL say that the tree may be incomplete.

#### Scenario: Repository with many folders
- **GIVEN** a repository with 22 folders
- **WHEN** it is scraped
- **THEN** the tree is requested once

#### Scenario: Listing with several pages
- **GIVEN** the host reports the first two pages of the listing as truncated
- **WHEN** the repository is scraped
- **THEN** the tree is requested once for each of the three pages

#### Scenario: Folder start URL
- **WHEN** a scrape starts at a `src/branch/<ref>/docs` URL
- **THEN** only the listed files below `docs` are indexed, and no request lists a folder on its own

### Requirement: Tokens are configured for each host

The `scraper.gitea.tokens` setting SHALL map a listed host to the name of the environment variable that holds that host's token. A listed host without an entry SHALL be read anonymously. `GITEA_TOKEN` and `FORGEJO_TOKEN` SHALL NOT be read unless an entry names them. A key that is not a listed host, a value that is not an upper-case environment variable name and a malformed entry SHALL fail startup with an error that names the setting and does not contain the value.

#### Scenario: Two hosts, one token
- **GIVEN** `git.example.org` and `codeberg.org` are listed and only `git.example.org` has an entry
- **WHEN** each host is scraped
- **THEN** every request to `git.example.org` carries its token
- **AND** no request to `codeberg.org` carries an `Authorization` header

#### Scenario: Unset variable
- **GIVEN** the variable named for a host is unset
- **WHEN** the host is scraped
- **THEN** the scrape runs without a token and a warning names the host, not the variable

#### Scenario: Token variables are not read implicitly
- **GIVEN** `GITEA_TOKEN` is set and no entry names it
- **WHEN** a listed host is scraped
- **THEN** no request carries a token

#### Scenario: Key of an unlisted host
- **WHEN** the server starts with a token entry for a host that is not in `scraper.gitea.hosts`
- **THEN** startup fails with an error that names `scraper.gitea.tokens`

#### Scenario: A token in place of a name
- **WHEN** the server starts with an entry whose value is not an environment variable name
- **THEN** startup fails with an error that names the setting and does not contain the value

### Requirement: Private repository authentication

A scrape SHALL authenticate with the first of these that is present: an `Authorization` header passed with the scrape, or the token in the variable that `scraper.gitea.tokens` names for the start URL's host. A token SHALL be sent only to an `https:` URL; for an `http:` URL the scrape SHALL run without it and log a warning that does not contain the token. Without a token, public repositories SHALL still be scraped.

#### Scenario: Token of the host
- **GIVEN** the host has an entry whose variable is set and the repository is private
- **WHEN** the repository is scraped
- **THEN** every request to the host carries the token and the files are indexed

#### Scenario: Explicit header wins
- **GIVEN** the host's variable is set
- **WHEN** a scrape passes its own `Authorization` header
- **THEN** that header is sent and the host's token is not

#### Scenario: Plain HTTP
- **GIVEN** the host's variable is set
- **WHEN** a scrape starts at `http://git.example.org/owner/repo`
- **THEN** no request carries the token
- **AND** a warning says the token was not sent

### Requirement: Credentials stay with the listed host

A token SHALL be sent only to the exact origin it is configured for. It SHALL NOT be sent to another listed host or to another origin that a request is redirected to. A URL that carries a user name, a password or a `token` or `access_token` query parameter SHALL be refused. A token SHALL NOT appear in logs or error messages.

#### Scenario: Redirect to another origin
- **WHEN** a file request is redirected to another origin
- **THEN** the redirected request carries no `Authorization` header

#### Scenario: Credentials in the URL
- **WHEN** a scrape starts at `https://user:secret@git.example.org/owner/repo`
- **THEN** it is refused with an error that does not contain the secret

### Requirement: Incremental refresh

A refresh SHALL request each stored file with its stored ETag and keep the files the host reports as unchanged. It SHALL index files that are new in the repository, delete stored files that no longer exist, and delete stored files that the current include and exclude patterns no longer admit, without requesting them.

#### Scenario: Nothing changed
- **WHEN** a repository is refreshed and no file changed
- **THEN** every file is reported unchanged and every stored page is kept

#### Scenario: Files changed, added and removed
- **GIVEN** one file changed, one was added and one was removed since the last scrape
- **WHEN** the version is refreshed
- **THEN** the changed file is stored again, the new file is stored and the removed file is deleted

#### Scenario: Exclude pattern added
- **GIVEN** a stored file under `docs/internal/`
- **WHEN** the version is refreshed with the exclude pattern `docs/internal/**`
- **THEN** the file is deleted without being requested

### Requirement: User-friendly errors for inaccessible repositories

A repository that the host answers 404 for SHALL fail the scrape with an error that says it was not found or is not accessible and points at `scraper.gitea.tokens`. A 401 SHALL fail with an error that says the token is invalid or expired, and a 403 with an error that says the token may lack permissions or the host may be rate-limiting requests. A response that is not valid JSON SHALL fail with an error that names the repository, not with a raw parser error.

#### Scenario: Private repository without a token
- **WHEN** a private repository is scraped without a token
- **THEN** the scrape fails with an error that says the repository was not found or is not accessible and points at `scraper.gitea.tokens`

#### Scenario: Invalid token
- **WHEN** the host answers 401
- **THEN** the scrape fails with an error that says the token is invalid or expired

#### Scenario: Token without permission
- **WHEN** the host answers 403
- **THEN** the scrape fails with an error that says the token may lack the required permissions

#### Scenario: Unexpected response
- **WHEN** the host answers an API request with something that is not JSON
- **THEN** the scrape fails with an error that names the repository
