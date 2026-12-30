import type { ProgressCallback } from "../../types";
import type { AppConfig } from "../../utils/config";
import { ScraperError } from "../../utils/errors";
import { logger } from "../../utils/logger";
import { HttpFetcher } from "../fetcher";
import { FetchStatus, type RawContent } from "../fetcher/types";
import type {
  LinkRejection,
  QueueItem,
  ScraperOptions,
  ScraperProgressEvent,
  ScrapeSummary,
} from "../types";
import { evaluateUrlPatterns } from "../utils/patternMatcher";
import { BaseScraperStrategy, type ProcessItemResult } from "./BaseScraperStrategy";
import {
  type GiteaRefKind,
  GiteaRepoProcessor,
  type GiteaRepoRef,
  type GiteaTreeItem,
  type GiteaTreeResponse,
  giteaApiUrl,
  giteaPageUrl,
  giteaWebPrefix,
} from "./GiteaRepoProcessor";
import {
  giteaNotFoundError,
  resolveGiteaAuth,
  rethrowAsGiteaAuthError,
} from "./gitea-auth";
import { isIndexableRepositoryFile } from "./repositoryFiles";

/** Entries requested per page of the git tree API. Gitea caps the value itself. */
const TREE_PAGE_SIZE = 1000;

/** Upper bound on the pages read for one folder, so a server that never stops reporting `truncated` cannot hold the scrape. */
const MAX_TREE_PAGES = 1000;

/** Branches or tags requested per page of a listing. Gitea caps the value itself. */
const REF_PAGE_SIZE = 50;

/** Upper bound on the pages read when listing branches or tags. */
const MAX_REF_PAGES = 100;

/** A commit SHA, abbreviated or full. */
const COMMIT_SHA_PATTERN = /^[0-9a-f]{7,40}$/i;

/** The parts of a Gitea or Forgejo repository URL. */
export interface GiteaUrlParts {
  /** Scheme and host of the instance, e.g. `https://git.example.org`. */
  origin: string;
  owner: string;
  /** The repository name, without a `.git` suffix. */
  repo: string;
  /** The kind of ref the URL names, when it has a `/src/<kind>/<ref>` part. */
  refKind?: GiteaRefKind;
  /** The ref the URL names. */
  ref?: string;
  /** The folder or file the URL narrows the scrape to. */
  path?: string;
}

/** The repository a request names, without a ref. */
type RepoId = Pick<GiteaRepoRef, "origin" | "owner" | "repo">;

/** A ref the host knows, with the commit it points at. */
type FoundRef = Pick<GiteaRepoRef, "kind" | "ref" | "commitSha">;

/** A branch or tag from a listing. */
interface ListedRef {
  name: string;
  commitSha: string;
}

/** The parts of a branch, tag or commit answer that the strategy reads. */
interface RefAnswer {
  name?: unknown;
  /** A commit's own SHA, in the answer of the commit API. */
  sha?: unknown;
  /** The commit a branch (`id`) or tag (`sha`) points at. */
  commit?: { id?: unknown; sha?: unknown } | null;
}

/** The repository and ref a scrape resolved, with the folder it is narrowed to. */
interface ResolvedRepo {
  target: GiteaRepoRef;
  /** Folder or file the start URL names, measured from the repository root. */
  subPath: string;
  /** Request headers for the host, with the token when one may be sent. */
  headers: Record<string, string>;
}

/** Reads the commit SHA a branch or tag answer points at. */
function commitShaOf(answer: RefAnswer): string | undefined {
  const sha = answer.commit?.id ?? answer.commit?.sha;
  return typeof sha === "string" && sha ? sha : undefined;
}

/** Where a start URL's path leads in the repository tree. */
type LocatedPath =
  { type: "file"; path: string } | { type: "tree"; treeRef: string; prefix: string };

/** Decodes a URL path segment, keeping it as it is when it is not valid percent-encoding. */
function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** Removes leading and trailing slashes from a repository path. */
function trimSlashes(value: string): string {
  return value.replace(/^\/+|\/+$/g, "");
}

/**
 * Tells whether the URL's host is one the operator listed in `scraper.gitea.hosts`.
 *
 * Hosts compare case-insensitively and exactly, with an optional port. The
 * default port of the scheme may be written or left out.
 *
 * @param url The URL to check.
 * @param hosts The configured host names, in lower case.
 * @returns True when the host is listed.
 */
export function isListedGiteaHost(url: URL, hosts: readonly string[]): boolean {
  if (hosts.length === 0) {
    return false;
  }
  const candidates = new Set([url.host.toLowerCase()]);
  if (!url.port) {
    candidates.add(
      `${url.hostname.toLowerCase()}:${url.protocol === "https:" ? 443 : 80}`,
    );
  }
  return hosts.some((host) => candidates.has(host.toLowerCase()));
}

/**
 * Tells whether a URL names a repository on a listed Gitea or Forgejo host:
 * an `http:` or `https:` URL whose host is listed and whose path names at
 * least `/<owner>/<repo>`.
 *
 * @param url The URL to check.
 * @param hosts The configured host names.
 * @returns True when {@link GiteaScraperStrategy} should handle the URL.
 */
export function isGiteaRepositoryUrl(url: string, hosts: readonly string[]): boolean {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return false;
    }
    if (!isListedGiteaHost(parsed, hosts)) {
      return false;
    }
    return parsed.pathname.split("/").filter(Boolean).length >= 2;
  } catch {
    return false;
  }
}

/**
 * Parses the URL of a repository on a Gitea or Forgejo host.
 *
 * Accepted forms: `https://<host>/<owner>/<repo>` (with an optional trailing
 * `/` or `.git`) and `https://<host>/<owner>/<repo>/src/<branch|tag|commit>/<ref>[/<path>]`.
 * The ref is one path segment; refs with slashes are reached through the
 * scrape's version.
 *
 * @param url The URL to parse.
 * @returns The repository, and the ref and path when the URL names them.
 * @throws A {@link ScraperError} when the URL has user info or is not one of the accepted forms.
 */
export function parseGiteaUrl(url: string): GiteaUrlParts {
  const parsed = new URL(url);
  // The URL is stored as the source of the library, so a token in it would be
  // stored too, in the user info or in the query Gitea accepts a token in.
  const shown = `${parsed.origin}${parsed.pathname}`;
  if (
    parsed.username ||
    parsed.password ||
    parsed.searchParams.has("token") ||
    parsed.searchParams.has("access_token")
  ) {
    throw new ScraperError(
      `A Gitea repository URL must not contain credentials: ${shown}. Name the environment variable that holds the token in scraper.gitea.tokens instead.`,
      false,
    );
  }

  const segments = parsed.pathname.split("/").filter(Boolean).map(safeDecode);
  if (segments.length < 2) {
    throw new ScraperError(`Invalid Gitea repository URL: ${shown}`, false);
  }

  const owner = segments[0];
  const repo = segments[1].replace(/\.git$/, "");
  const rest = segments.slice(2);
  if (rest.length === 0) {
    return { origin: parsed.origin, owner, repo };
  }

  const [marker, kind, ref, ...pathSegments] = rest;
  if (
    marker === "src" &&
    (kind === "branch" || kind === "tag" || kind === "commit") &&
    ref
  ) {
    return {
      origin: parsed.origin,
      owner,
      repo,
      refKind: kind,
      ref,
      path: pathSegments.length > 0 ? pathSegments.join("/") : undefined,
    };
  }

  throw new ScraperError(
    `Unsupported Gitea repository URL: ${shown}. Use https://<host>/<owner>/<repo> or https://<host>/<owner>/<repo>/src/<branch|tag|commit>/<ref>[/<path>].`,
    false,
  );
}

/**
 * GiteaScraperStrategy indexes repositories on Gitea and Forgejo hosts (Codeberg
 * runs Forgejo) the way {@link GitHubScraperStrategy} indexes GitHub ones. Only
 * hosts the operator lists in `scraper.gitea.hosts` select it, and each host's
 * token goes to that host alone.
 *
 * For a start URL it will:
 *
 * 1. Pick the ref: the one the URL names, else the scrape's version (matched
 *    in any letter case when no ref has that exact name), else the
 *    repository's default branch, and read the commit it points at once
 * 2. Walk the repository tree through the API, folder by folder, and keep the
 *    files the shared repository file filter accepts
 * 3. Queue the host's web URL of each file, which is what the database stores
 * 4. Fetch each file through the raw file API with its stored ETag, at that commit
 *
 * A refresh runs the same way: stored files arrive in the initial queue, the
 * tree is listed again for new files, files that answer 304 are kept, and files
 * that answer 404 or that the patterns no longer admit are deleted.
 *
 * Features:
 * - Handles `https://host/owner/repo` and clone URLs ending in `.git`
 * - Handles `/src/branch|tag|commit/<ref>[/<path>]` URLs, narrowing the scrape to a folder or one file
 * - Uses the scrape's version as the ref, so tags and branches (with slashes too) index as versions
 * - Reads the token of a private repository from the environment variable that `scraper.gitea.tokens` names for the host
 */
export class GiteaScraperStrategy extends BaseScraperStrategy {
  private readonly httpFetcher: HttpFetcher;
  private readonly repoProcessor: GiteaRepoProcessor;
  private resolving?: { key: string; promise: Promise<ResolvedRepo> };
  private resolved?: ResolvedRepo;
  /** Folder a `/src/<kind>/<ref>/<path>` start URL names, measured from the repo root. */
  private treeRootDirectory?: string;

  constructor(config: AppConfig) {
    super(config);
    this.httpFetcher = new HttpFetcher(config.scraper);
    this.repoProcessor = new GiteaRepoProcessor(config);
  }

  /**
   * Fetches an API URL, replacing a 401 or 403 with a message naming the likely cause.
   */
  private async apiGet(
    url: string,
    repository: string,
    headers: Record<string, string>,
    signal?: AbortSignal,
  ): Promise<RawContent> {
    try {
      return await this.httpFetcher.fetch(url, { signal, headers });
    } catch (error) {
      rethrowAsGiteaAuthError(error, repository, new URL(url).origin);
      throw error;
    }
  }

  /** Parses the JSON body of an API answer, as a {@link ScraperError} when it is not JSON. */
  private parseJson<T>(raw: RawContent, repository: string): T {
    const content =
      typeof raw.content === "string" ? raw.content : raw.content.toString("utf-8");
    try {
      return JSON.parse(content) as T;
    } catch (parseError) {
      throw new ScraperError(
        `Failed to parse Gitea API response for "${repository}". The repository may be inaccessible or the API returned an unexpected response.`,
        false,
        parseError instanceof Error ? parseError : undefined,
      );
    }
  }

  /**
   * Reads a JSON answer of the API.
   *
   * @returns The parsed body, or undefined when the host answers 404.
   */
  private async apiGetJson<T>(
    url: string,
    repository: string,
    headers: Record<string, string>,
    signal?: AbortSignal,
  ): Promise<T | undefined> {
    const raw = await this.apiGet(url, repository, headers, signal);
    if (raw.status === FetchStatus.NOT_FOUND) {
      return undefined;
    }
    return this.parseJson<T>(raw, repository);
  }

  /**
   * Looks a ref up by its exact name and reads the commit it points at.
   *
   * @returns The commit SHA, or undefined when the repository has no such ref.
   * @throws A {@link ScraperError} when the host's answer carries no commit SHA.
   */
  private async lookupRef(
    target: RepoId,
    kind: GiteaRefKind,
    ref: string,
    headers: Record<string, string>,
    signal?: AbortSignal,
  ): Promise<string | undefined> {
    const route = { branch: "branches", tag: "tags", commit: "git/commits" }[kind];
    const repository = `${target.owner}/${target.repo}`;
    const answer = await this.apiGetJson<RefAnswer>(
      giteaApiUrl(target, `/${route}/${encodeURIComponent(ref)}`),
      repository,
      headers,
      signal,
    );
    if (!answer) {
      return undefined;
    }
    const sha = kind === "commit" ? answer.sha : commitShaOf(answer);
    if (typeof sha !== "string" || !sha) {
      throw new ScraperError(
        `The answer for ${kind} "${ref}" in "${repository}" carries no commit SHA, so the repository cannot be read at that ref.`,
        false,
      );
    }
    return sha;
  }

  /**
   * Lists the branches or tags of the repository, page by page.
   *
   * @returns Each ref's name and the commit it points at.
   */
  private async listRefs(
    target: RepoId,
    lookup: "branches" | "tags",
    headers: Record<string, string>,
    signal?: AbortSignal,
  ): Promise<ListedRef[]> {
    const repository = `${target.owner}/${target.repo}`;
    const refs: ListedRef[] = [];
    for (let page = 1; page <= MAX_REF_PAGES; page++) {
      const entries = await this.apiGetJson<RefAnswer[]>(
        giteaApiUrl(target, `/${lookup}?page=${page}&limit=${REF_PAGE_SIZE}`),
        repository,
        headers,
        signal,
      );
      if (!Array.isArray(entries) || entries.length === 0) {
        return refs;
      }
      for (const entry of entries) {
        const commitSha = commitShaOf(entry);
        if (typeof entry.name === "string" && commitSha) {
          refs.push({ name: entry.name, commitSha });
        }
      }
    }
    logger.warn(
      `⚠️  Stopped listing the ${lookup} of ${repository} after ${MAX_REF_PAGES} pages. A ref further down is not found.`,
    );
    return refs;
  }

  /**
   * Matches the scrape's version against the branch and tag names regardless
   * of letter case. The server stores versions in lower case, while git refs
   * are case-sensitive, so a tag `Rel-1.0` reaches the strategy as `rel-1.0`.
   *
   * @returns The one ref whose name matches, or undefined when none does.
   * @throws A {@link ScraperError} naming the candidates when several match.
   */
  private async findRefIgnoringCase(
    target: RepoId,
    version: string,
    headers: Record<string, string>,
    signal?: AbortSignal,
  ): Promise<FoundRef | undefined> {
    const wanted = version.toLowerCase();
    const matches: FoundRef[] = [];
    for (const [lookup, kind] of [
      ["branches", "branch"],
      ["tags", "tag"],
    ] as const) {
      for (const entry of await this.listRefs(target, lookup, headers, signal)) {
        if (entry.name.toLowerCase() === wanted) {
          matches.push({ kind, ref: entry.name, commitSha: entry.commitSha });
        }
      }
    }
    if (matches.length > 1) {
      const candidates = matches
        .map((match) => `${match.kind} "${match.ref}"`)
        .join(", ");
      throw new ScraperError(
        `Version "${version}" matches several refs in "${target.owner}/${target.repo}" that differ only in letter case: ${candidates}. Versions are stored in lower case, so name the ref in a ${target.origin}/${target.owner}/${target.repo}/src/<branch|tag>/<ref> URL instead.`,
        false,
      );
    }
    return matches[0];
  }

  /**
   * Fails a scrape whose ref does not exist. A private repository answers 404
   * for everything, which says nothing about the ref, so the repository is read
   * first to tell the two apart.
   *
   * @param unknownRef The error for a ref that is missing from an accessible repository.
   */
  private async failUnknownRef(
    target: RepoId,
    unknownRef: ScraperError,
    headers: Record<string, string>,
    signal?: AbortSignal,
  ): Promise<never> {
    const repository = `${target.owner}/${target.repo}`;
    const info = await this.apiGet(giteaApiUrl(target), repository, headers, signal);
    if (info.status === FetchStatus.NOT_FOUND) {
      throw giteaNotFoundError(repository, target.origin);
    }
    throw unknownRef;
  }

  /**
   * Finds out whether the scrape's version names a branch, a tag or a commit,
   * and which commit it points at. The exact name is tried first, as a branch,
   * then a tag, then a commit SHA; a name that differs only in letter case
   * comes last.
   *
   * @throws A {@link ScraperError} naming the ref when none of them matches.
   */
  private async classifyRef(
    target: RepoId,
    ref: string,
    headers: Record<string, string>,
    signal?: AbortSignal,
  ): Promise<FoundRef> {
    for (const kind of ["branch", "tag"] as const) {
      const commitSha = await this.lookupRef(target, kind, ref, headers, signal);
      if (commitSha) {
        return { kind, ref, commitSha };
      }
    }
    if (COMMIT_SHA_PATTERN.test(ref)) {
      const commitSha = await this.lookupRef(target, "commit", ref, headers, signal);
      if (commitSha) {
        return { kind: "commit", ref, commitSha };
      }
    }
    const found = await this.findRefIgnoringCase(target, ref, headers, signal);
    if (found) {
      return found;
    }
    return this.failUnknownRef(
      target,
      new ScraperError(
        `Ref "${ref}" not found in "${target.owner}/${target.repo}": it is neither a branch, a tag nor a commit. The scrape's version is used as the git ref, so a version label that is not a ref needs a ${target.origin}/${target.owner}/${target.repo}/src/branch/<ref> URL instead.`,
        false,
      ),
      headers,
      signal,
    );
  }

  /** Reads the commit a ref that a URL names points at, or fails when the repository has no such ref. */
  private async resolveNamedRef(
    target: RepoId,
    kind: GiteaRefKind,
    ref: string,
    headers: Record<string, string>,
    signal?: AbortSignal,
  ): Promise<FoundRef> {
    const commitSha = await this.lookupRef(target, kind, ref, headers, signal);
    if (commitSha) {
      return { kind, ref, commitSha };
    }
    return this.failUnknownRef(
      target,
      new ScraperError(
        `The ${kind} "${ref}" named by the URL does not exist in "${target.owner}/${target.repo}".`,
        false,
      ),
      headers,
      signal,
    );
  }

  /** Reads the repository's default branch, or falls back to `main` with a warning. */
  private async fetchDefaultBranch(
    target: RepoId,
    headers: Record<string, string>,
    signal?: AbortSignal,
  ): Promise<string> {
    const repository = `${target.owner}/${target.repo}`;
    const info = await this.apiGet(giteaApiUrl(target), repository, headers, signal);
    if (info.status === FetchStatus.NOT_FOUND) {
      throw giteaNotFoundError(repository, target.origin);
    }
    const data = this.parseJson<{ default_branch?: unknown }>(info, repository);
    const defaultBranch =
      typeof data.default_branch === "string" ? data.default_branch.trim() : "";
    if (!defaultBranch) {
      logger.warn(
        `⚠️  Repository info missing default_branch for ${repository}, using 'main'`,
      );
      return "main";
    }
    logger.debug(`Using default branch: ${defaultBranch}`);
    return defaultBranch;
  }

  /**
   * Decides which ref a scrape indexes (the ref the URL names, else the
   * scrape's version, else the default branch) and reads the commit it points
   * at. Every later request uses that commit.
   */
  private async resolveRepo(
    options: ScraperOptions,
    signal?: AbortSignal,
  ): Promise<ResolvedRepo> {
    const parts = parseGiteaUrl(options.url);
    const { origin, owner, repo } = parts;
    const id: RepoId = { origin, owner, repo };
    const headers = resolveGiteaAuth(
      options.headers,
      origin,
      this.config.scraper.gitea.tokens,
    );
    const subPath = trimSlashes(parts.path ?? "");
    this.treeRootDirectory = subPath ? `/${subPath}/` : undefined;

    let found: FoundRef;
    const version = options.version?.trim();
    if (parts.refKind && parts.ref) {
      found = await this.resolveNamedRef(id, parts.refKind, parts.ref, headers, signal);
    } else if (version) {
      found = await this.classifyRef(id, version, headers, signal);
    } else {
      const branch = await this.fetchDefaultBranch(id, headers, signal);
      found = await this.resolveNamedRef(id, "branch", branch, headers, signal);
    }
    logger.debug(
      `Indexing ${owner}/${repo} at ${found.kind} "${found.ref}" (${found.commitSha})`,
    );

    this.resolved = { target: { ...id, ...found }, subPath, headers };
    return this.resolved;
  }

  /** Resolves the repository once per scrape, however many items ask. */
  private async getResolvedRepo(
    options: ScraperOptions,
    signal?: AbortSignal,
  ): Promise<ResolvedRepo> {
    const key = `${options.url}\n${options.version ?? ""}`;
    if (this.resolving?.key === key) {
      return this.resolving.promise;
    }
    const promise = this.resolveRepo(options, signal);
    this.resolving = { key, promise };
    return promise;
  }

  /**
   * Lists the entries of one folder, following the pages the API reports as truncated.
   *
   * @param target The repository.
   * @param treeRef The commit SHA of the repository root, or the SHA of a folder's tree.
   */
  private async listFolder(
    target: GiteaRepoRef,
    treeRef: string,
    headers: Record<string, string>,
    signal?: AbortSignal,
  ): Promise<GiteaTreeItem[]> {
    const repository = `${target.owner}/${target.repo}`;
    const entries: GiteaTreeItem[] = [];
    for (let page = 1; page <= MAX_TREE_PAGES; page++) {
      const url = giteaApiUrl(
        target,
        `/git/trees/${encodeURIComponent(treeRef)}?page=${page}&per_page=${TREE_PAGE_SIZE}`,
      );
      logger.debug(`Fetching repository tree: ${url}`);
      const raw = await this.apiGet(url, repository, headers, signal);
      if (raw.status === FetchStatus.NOT_FOUND) {
        throw giteaNotFoundError(repository, target.origin);
      }
      const data = this.parseJson<GiteaTreeResponse>(raw, repository);
      entries.push(...(data.tree ?? []));
      if (!data.truncated) {
        return entries;
      }
    }
    logger.warn(
      `⚠️  Repository tree was truncated for ${repository}. Some files may be missing.`,
    );
    return entries;
  }

  /**
   * Finds what the start URL's path names: a file, or a folder to walk.
   *
   * The path is followed one folder at a time, so only the folders on the way
   * are listed.
   *
   * @throws A {@link ScraperError} when the path is not in the tree.
   */
  private async locatePath(
    resolved: ResolvedRepo,
    headers: Record<string, string>,
    signal?: AbortSignal,
  ): Promise<LocatedPath> {
    const { target, subPath } = resolved;
    if (!subPath) {
      return { type: "tree", treeRef: target.commitSha, prefix: "" };
    }

    const segments = subPath.split("/");
    let treeRef = target.commitSha;
    for (const [index, segment] of segments.entries()) {
      const entries = await this.listFolder(target, treeRef, headers, signal);
      const entry = entries.find((candidate) => candidate.path === segment);
      const isLast = index === segments.length - 1;
      if (entry?.type === "blob" && isLast) {
        return { type: "file", path: subPath };
      }
      if (entry?.type !== "tree") {
        throw new ScraperError(
          `Path "${subPath}" not found in "${target.owner}/${target.repo}" at ${target.kind} "${target.ref}".`,
          false,
        );
      }
      treeRef = entry.sha;
    }
    return { type: "tree", treeRef, prefix: subPath };
  }

  /**
   * Lists every file below a folder, breadth first, one non-recursive request
   * per folder. Recursive listings truncate at a page limit and report `path`
   * differently across Gitea versions; folder listings do neither.
   *
   * @param prefix The folder's own path, which is put in front of each entry.
   * @returns The paths of the files, from the repository root.
   */
  private async walkTree(
    target: GiteaRepoRef,
    start: { treeRef: string; prefix: string },
    headers: Record<string, string>,
    signal?: AbortSignal,
  ): Promise<string[]> {
    const files: string[] = [];
    const queue = [start];
    for (let next = queue.shift(); next; next = queue.shift()) {
      const entries = await this.listFolder(target, next.treeRef, headers, signal);
      for (const entry of entries) {
        const path = next.prefix ? `${next.prefix}/${entry.path}` : entry.path;
        if (entry.type === "blob") {
          files.push(path);
        } else if (entry.type === "tree") {
          queue.push({ treeRef: entry.sha, prefix: path });
        }
      }
    }
    return files;
  }

  /**
   * Maps a stored page URL back to the file's path in the repository, or
   * undefined when the URL is not a file of this repository at this ref.
   */
  private repoPathOfUrl(url: string, target: GiteaRepoRef): string | undefined {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return undefined;
    }
    if (parsed.origin !== target.origin) {
      return undefined;
    }
    const prefix = [
      target.owner,
      target.repo,
      "src",
      target.kind,
      ...target.ref.split("/"),
    ];
    const segments = parsed.pathname.split("/").filter(Boolean).map(safeDecode);
    if (
      segments.length <= prefix.length ||
      prefix.some((segment, index) => segments[index] !== segment)
    ) {
      return undefined;
    }
    return segments.slice(prefix.length).join("/");
  }

  /**
   * Measures scope from the repository root rather than the URL the scrape
   * started from.
   *
   * A `/src/<kind>/<ref>` URL names a branch, tag or commit, but the files
   * discovered under it live below the repository root too, and so does the
   * start URL's own folder, so the repository root is the one base that admits
   * them all.
   *
   * @param options Scraper options naming the URL the scrape started from.
   * @returns The repository root URL.
   */
  protected override getScopeBaseUrl(options: ScraperOptions): URL {
    try {
      const { origin, owner, repo } = parseGiteaUrl(options.url);
      return new URL(`/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`, origin);
    } catch {
      return super.getScopeBaseUrl(options);
    }
  }

  /**
   * Judges repository files by their path in the repository, as discovery
   * does, rather than by their web URL: a pattern such as `docs/internal/**`
   * names `docs/internal/guide.md`, not the URL it is stored under. An exclude
   * pattern that names the stored URL excludes the file too.
   *
   * Match-anywhere exclude globs are measured from the folder a start URL
   * names, so scraping `src/branch/main/test` is not emptied by `**\/test/**`.
   *
   * @param url The URL to judge.
   * @param options Scraper options for this crawl.
   * @param context Internal allowlist roots the item carries.
   * @returns Why the crawl must not admit the URL, or null when it may.
   */
  protected override async getExclusion(
    url: string,
    options: ScraperOptions,
    context: { internalAllowedFileRoots?: string[] },
  ): Promise<LinkRejection | null> {
    const target = this.resolved?.target;
    const filePath = target ? this.repoPathOfUrl(url, target) : undefined;
    if (!target || filePath === undefined) {
      return super.getExclusion(url, options, context);
    }
    // Exclude patterns may also name the stored URL, as a crawl checks the URL
    // of every link it queues. Include patterns name repository paths only.
    // Match-anywhere globs are measured from the URL of the tree root.
    const urlRoot = `${new URL(giteaWebPrefix(target)).pathname}${this.treeRootDirectory?.slice(1) ?? ""}`;
    return (
      evaluateUrlPatterns(filePath, {
        includePatterns: options.includePatterns,
        excludePatterns: options.excludePatterns,
        rootDirectory: this.treeRootDirectory,
      }) ??
      evaluateUrlPatterns(url, {
        excludePatterns: options.excludePatterns,
        rootDirectory: urlRoot,
      })
    );
  }

  async processItem(
    item: QueueItem,
    options: ScraperOptions,
    signal?: AbortSignal,
  ): Promise<ProcessItemResult> {
    const resolved = await this.getResolvedRepo(options, signal);
    const { target, headers } = resolved;

    // For the start URL (depth 0), perform discovery
    if (item.depth === 0) {
      logger.debug(`Discovering Gitea repository ${target.owner}/${target.repo}`);
      const located = await this.locatePath(resolved, headers, signal);

      // A single file URL is scoped strictly to that file, so the root item is
      // the file itself. Returning its URL as a link instead would index
      // nothing: the crawl has already marked the root URL as visited.
      if (located.type === "file") {
        logger.debug(`Single file URL detected: ${located.path} - indexing file only`);
        return await this.repoProcessor.process(
          item,
          target,
          located.path,
          options,
          headers,
          signal,
        );
      }

      const paths = (await this.walkTree(target, located, headers, signal)).filter(
        isIndexableRepositoryFile,
      );
      logger.debug(
        `Discovered ${paths.length} processable files in repository (${target.kind}: ${target.ref})`,
      );

      // The start URL only lists what to index; it is not a page.
      return {
        url: item.url,
        links: paths.map((path) => giteaPageUrl(target, path)),
        isContainer: true,
        status: FetchStatus.SUCCESS,
      };
    }

    // Stored URLs of a refresh and discovered files: fetch the file named by the URL.
    const filePath = this.repoPathOfUrl(item.url, target);
    if (filePath === undefined) {
      // Not a file of this repository at this ref, so nothing this scrape
      // indexes. Reporting it as gone lets a refresh remove the stored page.
      logger.debug(
        `Not a file of ${target.owner}/${target.repo} at depth ${item.depth}: ${item.url}`,
      );
      return { url: item.url, links: [], status: FetchStatus.NOT_FOUND };
    }
    return await this.repoProcessor.process(
      item,
      target,
      filePath,
      options,
      headers,
      signal,
    );
  }

  async scrape(
    options: ScraperOptions,
    progressCallback: ProgressCallback<ScraperProgressEvent>,
    signal?: AbortSignal,
  ): Promise<ScrapeSummary> {
    const url = new URL(options.url);
    // Only hosts the operator listed: this gate decides whether the token is
    // attached to the scrape's requests.
    if (!isListedGiteaHost(url, this.config.scraper.gitea.hosts)) {
      throw new ScraperError(
        `Host "${url.host}" is not listed in scraper.gitea.hosts (DOCS_MCP_SCRAPER_GITEA_HOSTS), so it is not scraped as a Gitea or Forgejo repository.`,
        false,
      );
    }

    try {
      // Resolve the ref first, so a wrong ref fails the scrape before any crawling.
      await this.getResolvedRepo(options, signal);
      return await super.scrape(options, progressCallback, signal);
    } finally {
      this.resolving = undefined;
      this.resolved = undefined;
    }
  }

  async cleanup(): Promise<void> {
    await this.repoProcessor.cleanup();
  }
}
