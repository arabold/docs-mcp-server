import { CONTROL_CHARACTER } from "./types";

/**
 * Base error class for all store-related errors.
 * Provides consistent error handling with optional cause tracking.
 */
export class StoreError extends Error {
  constructor(
    message: string,
    public readonly cause?: unknown,
  ) {
    super(cause ? `${message} caused by ${cause}` : message);
    this.name = this.constructor.name;

    const causeError =
      cause instanceof Error ? cause : cause ? new Error(String(cause)) : undefined;
    if (causeError?.stack) {
      this.stack = causeError.stack;
    }
  }
}

const CONTROL_CHARACTERS = new RegExp(CONTROL_CHARACTER.source, "gu");

function escapeControlCharacter(char: string): string {
  const code = char.charCodeAt(0);
  // C0 controls get JSON's readable escapes (\n, \t, \u001b); DEL and C1 get \uXXXX
  return code < 0x20
    ? JSON.stringify(char).slice(1, -1)
    : `\\u${code.toString(16).padStart(4, "0")}`;
}

/**
 * Escapes every control character (Unicode Cc) in text that an error message
 * repeats, such as a library name or version, so it cannot carry terminal
 * control sequences or forge log lines. Other characters are left as they are.
 */
export function escapeControlCharacters(text: string): string {
  return text.replace(CONTROL_CHARACTERS, escapeControlCharacter);
}

/**
 * Labels a library version as `name@version` for logs and messages, with
 * control characters escaped in both and unversioned documentation shown as
 * `latest`.
 */
export function formatVersionLabel(library: string, version: string): string {
  return `${escapeControlCharacters(library)}@${escapeControlCharacters(version) || "latest"}`;
}

/**
 * Quotes a library name (or version) for an error message, with quotes,
 * backslashes and every control character escaped.
 */
export function quoteName(name: string): string {
  return escapeControlCharacters(JSON.stringify(name));
}

/**
 * Error thrown when a requested library cannot be found in the store.
 * Includes suggestions for similar library names if available.
 */
export class LibraryNotFoundInStoreError extends StoreError {
  constructor(
    public readonly library: string,
    public readonly similarLibraries: string[] = [],
  ) {
    let text = `Library ${escapeControlCharacters(library)} not found in store.`;
    if (similarLibraries.length > 0) {
      text += ` Did you mean: ${similarLibraries.map(escapeControlCharacters).join(", ")}?`;
    }
    super(text);
  }
}

/**
 * Error thrown when a rename targets a library with an indexing job in flight.
 * The rename is refused rather than letting the job keep writing under the old name.
 */
export class LibraryBusyError extends StoreError {
  constructor(
    public readonly library: string,
    public readonly activeStatuses: string[],
  ) {
    super(
      `Library ${escapeControlCharacters(library)} has an indexing job in flight (${activeStatuses.join(", ")}); retry the rename when it finishes. ` +
        "If no server or scrape command is indexing it anymore, the job was interrupted: starting the server resumes or fails it.",
    );
  }
}

/**
 * Error thrown when a specific version of a library cannot be found in the store.
 * Includes the list of available versions for better context.
 */
export class VersionNotFoundInStoreError extends StoreError {
  constructor(
    public readonly library: string,
    public readonly version: string,
    public readonly availableVersions: string[],
  ) {
    const versionText = version
      ? `Version ${escapeControlCharacters(version)}`
      : "Version";
    let text = `${versionText} for library ${escapeControlCharacters(library)} not found in store.`;
    if (availableVersions.length > 0) {
      text += ` Available versions: ${availableVersions.map(escapeControlCharacters).join(", ")}`;
    }
    super(text);
  }
}

/**
 * Error thrown when a request to create a new library finds that library already exists.
 * Raised only for an explicit "Add library" request.
 */
export class LibraryAlreadyExistsError extends StoreError {
  constructor(
    /** The existing library's stored display name. */
    public readonly library: string,
  ) {
    super(`Library ${quoteName(library)} already exists. Open it to add a version.`);
  }
}

/**
 * Error thrown when a scrape would clear an existing version without requesting replacement.
 */
export class VersionAlreadyExistsError extends StoreError {
  constructor(
    /** The library's stored display name. */
    public readonly library: string,
    /** The normalized version label; empty for unversioned documentation. */
    public readonly version: string,
  ) {
    const target = version
      ? `Version ${quoteName(version)} of library ${quoteName(library)}`
      : `Unversioned documentation for library ${quoteName(library)}`;
    super(
      `${target} already exists. To rebuild it, scrape again with --replace (CLI) or replace: true (MCP), or refresh it to update in place.`,
    );
  }
}

/**
 * Error thrown when a scrape claim targets a version another claim has
 * already reserved whose enqueue has not registered its job yet. The claim
 * is refused rather than taking the reservation over: the earlier claim's
 * failure path restores the previous status by its claim id, which a
 * takeover would silently replace.
 */
export class VersionAlreadyClaimedError extends StoreError {
  constructor(
    /** The library's stored display name. */
    public readonly library: string,
    /** The normalized version label; empty for unversioned documentation. */
    public readonly version: string,
  ) {
    const target = version
      ? `Version ${quoteName(version)} of library ${quoteName(library)}`
      : `Unversioned documentation for library ${quoteName(library)}`;
    super(
      `${target} is already reserved by an enqueue that has not registered its job yet. ` +
        "Retry once that enqueue has started or failed. " +
        "If no server or scrape command is enqueueing it anymore, the claim was interrupted: starting the server resumes or fails the job it belonged to.",
    );
  }
}

/**
 * Error thrown when a new library's name breaks a naming rule.
 */
export class InvalidLibraryNameError extends StoreError {
  constructor(
    /** The submitted name. */
    public readonly library: string,
    /** The broken rule, as returned by `describeLibraryNameProblem`. */
    public readonly reason: string,
  ) {
    super(`Invalid library name ${quoteName(library)}: ${reason}.`);
  }
}

/**
 * Error thrown when a requested page cannot be found in the store for a library/version.
 * Includes suggestions for similar page URLs if available.
 */
export class PageNotFoundInStoreError extends StoreError {
  constructor(
    public readonly library: string,
    public readonly version: string,
    public readonly pathOrUrl: string,
    public readonly suggestions: string[] = [],
  ) {
    const versionText = version ? ` (version: ${escapeControlCharacters(version)})` : "";
    let text = `Page '${escapeControlCharacters(pathOrUrl)}' for library '${escapeControlCharacters(library)}'${versionText} not found in store.`;
    if (suggestions.length > 0) {
      text += ` Did you mean: ${suggestions.map(escapeControlCharacters).join(", ")}?`;
    }
    super(text);
  }
}

/**
 * Error thrown when a page path matches more than one stored page.
 * Lists the matching URLs so the caller can pass the full URL of the intended page.
 */
export class AmbiguousPageInStoreError extends StoreError {
  constructor(
    public readonly library: string,
    public readonly version: string,
    public readonly pathOrUrl: string,
    public readonly matches: string[],
  ) {
    const versionText = version ? ` (version: ${escapeControlCharacters(version)})` : "";
    super(
      `Page '${escapeControlCharacters(pathOrUrl)}' for library '${escapeControlCharacters(library)}'${versionText} matches more than one page: ${matches.map(escapeControlCharacters).join(", ")}. Pass the full URL of the page to read.`,
    );
  }
}

/**
 * Error thrown when an embedding model's vector dimension exceeds the database's fixed dimension.
 * This occurs when trying to use a model that produces vectors larger than the database can store.
 */
export class DimensionError extends StoreError {
  constructor(
    public readonly modelName: string,
    public readonly modelDimension: number,
    public readonly dbDimension: number,
  ) {
    super(
      `Model "${modelName}" produces ${modelDimension}-dimensional vectors, ` +
        `which exceeds the database's fixed dimension of ${dbDimension}. ` +
        `Please use a model with dimension ≤ ${dbDimension}.`,
    );
  }
}

/**
 * Error thrown when there's a problem with database connectivity or operations.
 */
export class ConnectionError extends StoreError {}

/**
 * Error thrown when better-sqlite3's compiled binary cannot load. The package
 * ships Node-API binaries for Windows, macOS and Linux (glibc and musl) on x64
 * and arm64, which load under every supported Node.js version and under Bun.
 * On another platform or architecture no binary exists, and on a damaged
 * install the system cannot load it, so the package has to be reinstalled or
 * built from source.
 */
export class NativeModuleUnavailableError extends StoreError {
  constructor() {
    super(
      `The SQLite native module (better-sqlite3) could not load on ${process.platform}-${process.arch}, so the database cannot open. ` +
        "better-sqlite3 ships prebuilt binaries for Windows, macOS and Linux on x64 and arm64. " +
        "On one of those, reinstall the package. On another platform, build it from source with node-gyp: " +
        "https://github.com/WiseLibs/better-sqlite3/blob/master/docs/compilation.md",
    );
  }
}

/**
 * Error thrown when the runtime provides an older Node-API version than
 * better-sqlite3's binaries need. Node.js 22.0 to 22.13 provide Node-API 9,
 * and loading the binary there crashes the process instead of throwing.
 */
export class NodeApiUnsupportedError extends StoreError {
  constructor(
    /** The Node-API version the runtime provides. */
    public readonly available: string,
    /** The Node-API version better-sqlite3's binaries need. */
    public readonly required: number,
  ) {
    super(
      `The SQLite native module (better-sqlite3) needs Node-API ${required}, but this runtime provides Node-API ${escapeControlCharacters(available)}, so the database cannot open. ` +
        "Update Node.js to 22.14 or later.",
    );
  }
}

/**
 * Tells whether an error means better-sqlite3's compiled binary failed to
 * load: no binary exists for the platform, or the system could not load it.
 * Node.js and Bun both report the path of the binary, which is either a
 * compiled `build/Release/better_sqlite3.node` or a prebuilt
 * `prebuilds/<platform>-<arch>.node` inside the package.
 *
 * @param error - The error thrown while opening the database
 * @returns True when the error is about the binary
 */
export function isNativeModuleError(error: unknown): boolean {
  if (!(error instanceof Error) || !("code" in error)) {
    return false;
  }
  return (
    (error.code === "MODULE_NOT_FOUND" || error.code === "ERR_DLOPEN_FAILED") &&
    /better-sqlite3[\\/](?:build|prebuilds)[\\/][^'"\s]*\.node/.test(error.message)
  );
}

/**
 * Error thrown when the embedding provider fails to embed a page's chunks.
 * Nothing of the page is written when this is thrown.
 */
export class EmbeddingError extends ConnectionError {}

/**
 * Error thrown when attempting to retrieve a document that doesn't exist.
 */
export class DocumentNotFoundError extends StoreError {
  constructor(public readonly id: string) {
    super(`Document ${id} not found`);
  }
}

/**
 * Names an embedding model with its vector dimension for model-change messages.
 * @param model - The model specification.
 * @param dimension - The vector dimension, or null when it is not known.
 * @returns The model, followed by its dimension when known.
 */
export function describeEmbeddingModel(model: string, dimension: string | null): string {
  return dimension === null ? model : `${model} (${dimension} dimensions)`;
}

/**
 * Error thrown when the configured embedding model or vector dimension differs from the
 * values stored in the database metadata. This indicates that existing vectors are
 * incompatible with the new configuration and must be invalidated before proceeding.
 *
 * The CLI layer catches this error to accept the change when `--accept-model-change`
 * is set, prompt the user interactively (TTY), or fail startup entirely
 * (non-interactive/MCP/stdio mode). A dimension is null when it is not known.
 */
export class EmbeddingModelChangedError extends StoreError {
  constructor(
    public readonly previousModel: string,
    public readonly previousDimension: string | null,
    public readonly currentModel: string,
    public readonly currentDimension: string | null,
  ) {
    super(
      `Embedding model change detected:\n` +
        `  Previous: ${describeEmbeddingModel(previousModel, previousDimension)}\n` +
        `  Current:  ${describeEmbeddingModel(currentModel, currentDimension)}\n\n` +
        `All existing vectors are incompatible and must be invalidated.\n` +
        `To confirm this change, start the server once with --accept-model-change\n` +
        `(or DOCS_MCP_ACCEPT_MODEL_CHANGE=true), or start it in a terminal and answer the prompt.`,
    );
  }
}

/**
 * Error thrown when required credentials for an embedding provider are missing.
 * This allows the system to gracefully degrade to FTS-only search when vectorization is unavailable.
 */
export class MissingCredentialsError extends StoreError {
  constructor(
    public readonly provider: string,
    missingCredentials: string[],
  ) {
    super(
      `Missing credentials for ${provider} embedding provider. ` +
        `Required: ${missingCredentials.join(", ")}`,
    );
  }
}
