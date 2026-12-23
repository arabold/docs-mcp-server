# Spec Delta

## Purpose

Defines how repositories on Gitea and Forgejo hosts are scraped: which hosts and URLs select this source, which ref is indexed, how private repositories authenticate, how a refresh behaves and how failures are reported.

## ADDED Requirements

### Requirement: Gitea and Forgejo hosts are opt-in

A URL SHALL be scraped as a Gitea or Forgejo repository only when its host is listed in the `scraper.gitea.hosts` setting and its path names an owner and a repository. With no host listed, every URL SHALL be scraped as it was before this capability existed.

#### Scenario: Listed host
- **GIVEN** `git.example.org` is listed
- **WHEN** a scrape starts at `https://git.example.org/owner/repo`
- **THEN** the repository's files are indexed

#### Scenario: Default configuration
- **GIVEN** no host is listed
- **WHEN** a scrape starts at `https://git.example.org/owner/repo`
- **THEN** it is scraped as a website, as before

#### Scenario: Path without a repository
- **GIVEN** `git.example.org` is listed
- **WHEN** a scrape starts at `https://git.example.org/owner`
- **THEN** it is scraped as a website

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

### Requirement: Versions match ref names in any letter case

Versions are stored in lower case and git ref names are case-sensitive, so a version used as the ref SHALL first be looked up by its exact name, and when no ref has that name SHALL match the one branch or tag whose name equals it in any letter case. Pages SHALL be stored under the ref's real name. Several refs that match only in this way SHALL fail the scrape with an error that names them.

#### Scenario: Version in another letter case than the tag
- **GIVEN** the repository has a tag `Rel-1.0` and the server stores the version as `rel-1.0`
- **WHEN** the repository is scraped, and later refreshed, with version `rel-1.0`
- **THEN** the files at that tag are indexed
- **AND** each page is stored under `https://git.example.org/owner/repo/src/tag/Rel-1.0/<path>`

#### Scenario: Refs that differ only in letter case
- **GIVEN** the repository has a branch `Rel-1.0` and a tag `REL-1.0`
- **WHEN** the repository is scraped with version `rel-1.0`
- **THEN** the scrape fails with an error that names both refs and says to name one in a URL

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

### Requirement: Private repository authentication

A scrape SHALL authenticate with the first of these that is present: an `Authorization` header passed with the scrape, the `GITEA_TOKEN` environment variable, the `FORGEJO_TOKEN` environment variable. A token from the environment SHALL be sent only to an `https:` URL; for an `http:` URL the scrape SHALL run without it and log a warning that does not contain the token. Without any, public repositories SHALL still be scraped.

#### Scenario: Token from the environment
- **GIVEN** `GITEA_TOKEN` is set and the repository is private
- **WHEN** the repository is scraped
- **THEN** every request to the host carries the token and the files are indexed

#### Scenario: Explicit header wins
- **GIVEN** `GITEA_TOKEN` is set
- **WHEN** a scrape passes its own `Authorization` header
- **THEN** that header is sent and the environment token is not

#### Scenario: Plain HTTP
- **GIVEN** `GITEA_TOKEN` is set and the host is listed
- **WHEN** a scrape starts at `http://git.example.org/owner/repo`
- **THEN** no request carries the token
- **AND** a warning says the token was not sent

### Requirement: Credentials stay with the listed host

A credential SHALL be sent only to the listed host and SHALL NOT be sent to another origin that a request is redirected to. A URL that carries a user name, a password or a `token` or `access_token` query parameter SHALL be refused. A token SHALL NOT appear in logs or error messages.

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

A repository that the host answers 404 for SHALL fail the scrape with an error that says it was not found or is not accessible and names the token variables. A 401 SHALL fail with an error that says the token is invalid or expired, and a 403 with an error that says the token may lack permissions or the host may be rate-limiting requests. A response that is not valid JSON SHALL fail with an error that names the repository, not with a raw parser error.

#### Scenario: Private repository without a token
- **WHEN** a private repository is scraped without a token
- **THEN** the scrape fails with an error that says the repository was not found or is not accessible and names `GITEA_TOKEN` and `FORGEJO_TOKEN`

#### Scenario: Invalid token
- **WHEN** the host answers 401
- **THEN** the scrape fails with an error that says the token is invalid or expired

#### Scenario: Token without permission
- **WHEN** the host answers 403
- **THEN** the scrape fails with an error that says the token may lack the required permissions

#### Scenario: Unexpected response
- **WHEN** the host answers an API request with something that is not JSON
- **THEN** the scrape fails with an error that names the repository
