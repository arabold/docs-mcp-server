import fs from "node:fs";
import path from "node:path";
import envPaths from "env-paths";
import yaml from "yaml";
import { z } from "zod";
import { normalizeEnvValue } from "./env";
import { logger } from "./logger";
import { normalizePublicOrigin, normalizePublicUrl } from "./serverOrigin";

const managedConfigVectorDimensionOmissionMarker =
  "docs-mcp-server-managed-vector-dimension-omitted";
const managedConfigHeader = [
  `# ${managedConfigVectorDimensionOmissionMarker}`,
  "# embeddings.vectorDimension is omitted when it comes from generated defaults.",
  "# Add embeddings.vectorDimension explicitly to override native model dimensions.",
  "",
].join("\n");
const vectorDimensionPath = ["embeddings", "vectorDimension"];

const envStringArray = z
  .union([z.array(z.string()), z.string()])
  .transform((value) => {
    if (Array.isArray(value)) {
      return value;
    }

    const parsed = yaml.parse(value);
    if (Array.isArray(parsed)) {
      return parsed.map((item) => String(item));
    }

    return [value];
  })
  .pipe(z.array(z.string()));

/**
 * Custom zod schema for boolean values that properly handles string representations.
 * Unlike z.coerce.boolean() which treats any non-empty string as true,
 * this schema correctly parses "false", "0", "no", "off" as false.
 */
const envBoolean = z
  .union([z.boolean(), z.string()])
  .transform((val) => {
    if (typeof val === "boolean") return val;
    const lower = val.toLowerCase().trim();
    return (
      lower !== "false" &&
      lower !== "0" &&
      lower !== "no" &&
      lower !== "off" &&
      lower !== ""
    );
  })
  .pipe(z.boolean());

/**
 * Parses a boolean environment variable the way configuration settings are
 * parsed: "false", "0", "no", "off" and blank are false, anything else true.
 * @param value - The variable's value.
 * @returns The boolean, or undefined when the variable is unset.
 */
export function parseEnvBoolean(value: string | undefined): boolean | undefined {
  return value === undefined ? undefined : envBoolean.parse(value);
}

/**
 * Treats blank strings (empty env vars, `--flag ""`) as an absent value so that
 * defaults and fallbacks apply instead of an empty string.
 */
const blankToUndefined = (value: unknown): unknown => {
  if (typeof value !== "string") {
    return value;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
};

/** Report a normalizer's error as the validation issue of the setting. */
function addNormalizationIssue(ctx: z.RefinementCtx, error: unknown): void {
  ctx.addIssue({
    code: z.ZodIssueCode.custom,
    message: error instanceof Error ? error.message : String(error),
  });
}

/**
 * An optional string setting that `normalize` validates and canonicalizes.
 * The normalizer treats empty values as absent and throws a message naming
 * the setting for invalid ones.
 */
function normalizedStringSchema<T>(normalize: (value: string | undefined) => T) {
  return z
    .string()
    .optional()
    .transform((value, ctx) => {
      try {
        return normalize(value);
      } catch (error) {
        addNormalizationIssue(ctx, error);
        return z.NEVER;
      }
    });
}

/**
 * Body fields of an embedding request that the server sets itself. A request
 * parameter setting must not name them.
 */
export const RESERVED_EMBEDDING_REQUEST_PARAMS = [
  "model",
  "input",
  "encoding_format",
  "dimensions",
] as const;

/**
 * Validates an embedding request parameter setting: a JSON object (given as an
 * object or as a JSON string) whose keys are not reserved. Blank values mean
 * no parameters.
 *
 * @param setting - The setting's path, for the error message.
 * @param value - The configured value.
 * @returns The parameters; empty when none are configured.
 * @throws Error naming the setting when the value is not a JSON object or names a reserved key.
 */
function normalizeRequestParams(
  setting: string,
  value: unknown,
): Record<string, unknown> {
  let parsed = value;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed === "") return {};
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new Error(
        `${setting} must be a JSON object, but the value is not valid JSON`,
      );
    }
  } else if (value === undefined || value === null) {
    // An empty key in a YAML file
    return {};
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`${setting} must be a JSON object`);
  }
  const params = parsed as Record<string, unknown>;
  const reserved = RESERVED_EMBEDDING_REQUEST_PARAMS.filter((key) =>
    Object.hasOwn(params, key),
  );
  if (reserved.length > 0) {
    throw new Error(
      `${setting} must not set ${reserved.join(", ")}: model, input, encoding_format and dimensions are reserved`,
    );
  }
  return params;
}

/** An embedding request parameter setting; see {@link normalizeRequestParams}. */
function requestParamsSchema(setting: string) {
  return z.unknown().transform((value, ctx): Record<string, unknown> => {
    try {
      return normalizeRequestParams(setting, value);
    } catch (error) {
      addNormalizationIssue(ctx, error);
      return z.NEVER;
    }
  });
}

const publicOriginSchema = normalizedStringSchema(normalizePublicOrigin);
const publicUrlSchema = normalizedStringSchema(normalizePublicUrl);

/**
 * Browser origins allowed to call the MCP endpoint in addition to loopback and
 * the public URL's origin. Each entry must be an exact origin
 * (`scheme://host[:port]`); a trailing slash is ignored.
 */
const allowedOriginsSchema = envStringArray.transform((values, ctx) => {
  const origins: string[] = [];
  for (const value of values) {
    try {
      const origin = normalizePublicOrigin(value, "server.allowedOrigins");
      if (origin) {
        origins.push(origin);
      }
    } catch (error) {
      addNormalizationIssue(ctx, error);
      return z.NEVER;
    }
  }
  return origins;
});

/** A host name or IP address with an optional port, as written in `scraper.gitea.hosts`. */
const GITEA_HOST_PATTERN =
  /^(?:[a-z0-9_-]+(?:\.[a-z0-9_-]+)*|\[[0-9a-f:.]+\])(?::\d{1,5})?$/i;

/**
 * Hosts whose repositories are scraped as Gitea or Forgejo repositories. Each
 * entry is a host name with an optional port and no scheme, path or user info.
 * Like the other lists, an environment variable may hold a JSON array; it may
 * also list several hosts separated by commas. Entries are lower-cased, since
 * host names compare case-insensitively.
 */
const giteaHostsSchema = z
  .union([z.array(z.string()), z.string()])
  .transform((value, ctx) => {
    let values: string[];
    try {
      values = envStringArray.parse(value);
    } catch {
      // Text that YAML cannot read, such as `*.example.org`, is one entry, which
      // the host check below judges. `envStringArray` itself is unchanged.
      values = Array.isArray(value) ? value : [value];
    }

    const hosts: string[] = [];
    for (const entry of values.flatMap((item) => item.split(","))) {
      const host = entry.trim();
      if (host === "") {
        continue;
      }
      if (!GITEA_HOST_PATTERN.test(host)) {
        addNormalizationIssue(
          ctx,
          new Error(
            `scraper.gitea.hosts entry "${host}" must be a host name with an optional port, such as git.example.org or git.example.org:3000, without a scheme, path or user info`,
          ),
        );
        return z.NEVER;
      }
      hosts.push(host.toLowerCase());
    }
    return hosts;
  });

/**
 * The name of an environment variable, as written in `scraper.gitea.tokens`.
 * Upper case only, the usual convention: a token pasted in place of a name
 * (lower-case hex, `ghp_...`) does not match, so it fails startup instead of
 * being treated as a name.
 */
const GITEA_ENV_NAME_PATTERN = /^[A-Z_][A-Z0-9_]*$/;

/**
 * Reads the `host -> environment variable name` pairs of `scraper.gitea.tokens`
 * from a JSON object string or a list of `host=ENV_NAME` pairs separated by
 * commas. A malformed entry is reported by its position, never by its text:
 * a token pasted in place of a name must not reach a log.
 *
 * @param value - The string from an environment variable.
 * @returns The raw `[host, name]` entries.
 * @throws Error naming the setting when the string is neither form.
 */
function parseGiteaTokenEntries(value: string): Array<[unknown, unknown]> {
  const setting = "scraper.gitea.tokens";
  const trimmed = value.trim();
  if (trimmed.startsWith("{")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new Error(
        `${setting} must be a JSON object or host=ENV_NAME pairs separated by commas, but the value is not valid JSON`,
      );
    }
    return giteaTokenObjectEntries(parsed);
  }
  const entries: Array<[unknown, unknown]> = [];
  for (const [index, pair] of trimmed
    .split(",")
    .filter((item) => item.trim() !== "")
    .entries()) {
    const separator = pair.indexOf("=");
    if (separator <= 0 || separator === pair.length - 1) {
      throw new Error(
        `${setting} entry ${index + 1} is not a host=ENV_NAME pair, such as git.example.org=GITEA_TOKEN`,
      );
    }
    entries.push([pair.slice(0, separator).trim(), pair.slice(separator + 1).trim()]);
  }
  return entries;
}

/** The entries of a parsed `scraper.gitea.tokens` object. */
function giteaTokenObjectEntries(value: unknown): Array<[unknown, unknown]> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(
      "scraper.gitea.tokens must map hosts to environment variable names, such as git.example.org: GITEA_TOKEN",
    );
  }
  return Object.entries(value);
}

/**
 * Validates the `scraper.gitea.tokens` setting: a map from host to the name of
 * the environment variable that holds that host's token. The token itself never
 * goes in the configuration, so a value that is not a plausible variable name
 * is rejected without being quoted.
 *
 * @param value - The configured value: an object, or a string from an environment variable.
 * @returns The map, with hosts lower-cased; empty when none is configured.
 * @throws Error naming the setting when the value is malformed.
 */
function normalizeGiteaTokens(value: unknown): Record<string, string> {
  const setting = "scraper.gitea.tokens";
  if (value === undefined || value === null) {
    // An empty key in a YAML file
    return {};
  }
  let entries: Array<[unknown, unknown]>;
  if (typeof value === "string") {
    if (value.trim() === "") {
      return {};
    }
    entries = parseGiteaTokenEntries(value);
  } else {
    entries = giteaTokenObjectEntries(value);
  }

  const tokens: Record<string, string> = {};
  for (const [index, [rawHost, rawName]] of entries.entries()) {
    const host = typeof rawHost === "string" ? rawHost.trim().toLowerCase() : "";
    if (!GITEA_HOST_PATTERN.test(host)) {
      throw new Error(
        `${setting} entry ${index + 1} must start with a host name with an optional port, such as git.example.org or git.example.org:3000, without a scheme, path or user info`,
      );
    }
    if (typeof rawName !== "string" || !GITEA_ENV_NAME_PATTERN.test(rawName.trim())) {
      throw new Error(
        `${setting} for host "${host}" must name an environment variable (upper-case letters, digits and underscores, not starting with a digit). The token itself never goes in the configuration`,
      );
    }
    if (Object.hasOwn(tokens, host)) {
      throw new Error(`${setting} lists host "${host}" more than once`);
    }
    tokens[host] = rawName.trim();
  }
  return tokens;
}

/** The `scraper.gitea.tokens` setting; see {@link normalizeGiteaTokens}. */
const giteaTokensSchema = z.unknown().transform((value, ctx): Record<string, string> => {
  try {
    return normalizeGiteaTokens(value);
  } catch (error) {
    addNormalizationIssue(ctx, error);
    return z.NEVER;
  }
});

/** A host as `scraper.gitea.hosts` compares it: the default https port may be written or left out. */
function withoutDefaultHttpsPort(host: string): string {
  return host.endsWith(":443") ? host.slice(0, -":443".length) : host;
}

// --- Default Global Configuration ---

export const DEFAULT_CONFIG = {
  app: {
    storePath: "",
    telemetryEnabled: true,
    readOnly: false,
    embeddingModel: "text-embedding-3-small",
  },
  server: {
    name: "docs-mcp-server",
    title: undefined as string | undefined,
    instructions: undefined as string | undefined,
    instructionsFile: undefined as string | undefined,
    disabledTools: [] as string[],
    protocol: "auto",
    host: "127.0.0.1",
    publicUrl: undefined as string | undefined,
    publicOrigin: undefined as string | undefined,
    allowedOrigins: [] as string[],
    ports: {
      default: 6280,
      worker: 8080,
      mcp: 6280,
      web: 6281,
    },
    heartbeatMs: 30_000,
  },
  auth: {
    enabled: false,
    issuerUrl: "",
    audience: "",
  },
  scraper: {
    maxPages: 1000,
    maxDepth: 3,
    maxConcurrency: 3,
    // How often a pipeline marks its unfinished jobs alive in the store. A
    // server starting on the same store treats a job as interrupted only after
    // four intervals without a mark.
    jobHeartbeatMs: 15_000,
    abortOnFailureRate: 0.5,
    preserveHashes: false,
    skipKnownTrackers: true,
    pageTimeoutMs: 5000,
    browserTimeoutMs: 30_000,
    htmlExtractor: "cheerio",
    fetcher: {
      maxRetries: 3,
      baseDelayMs: 1000,
      // A server that accepts the connection and then stalls would otherwise
      // hold a worker forever: axios has no default timeout, so nothing else
      // bounds the wait. Generous enough for a slow docs host rendering a
      // large page, short enough that one bad URL cannot park a crawl.
      timeoutMs: 30_000,
      maxCacheItems: 200,
      maxCacheItemSizeBytes: 500 * 1024,
    },
    document: {
      maxSize: 10 * 1024 * 1024, // 10MB max size for PDF/Office documents
    },
    gitea: {
      // Hosts scraped as Gitea or Forgejo repositories. Empty: no URL selects
      // the Gitea strategy, so a token is never sent to a host nobody named.
      hosts: [] as string[],
      // Host -> name of the environment variable that holds that host's token.
      // Empty: every listed host is read anonymously.
      tokens: {} as Record<string, string>,
    },
    security: {
      network: {
        mode: "open",
        allowPrivateNetworks: false,
        allowedHosts: [] as string[],
        allowedCidrs: [] as string[],
        allowInvalidTls: false,
      },
      fileAccess: {
        mode: "allowedRoots",
        allowedRoots: ["$DOCUMENTS"] as string[],
        followSymlinks: false,
        includeHidden: false,
      },
    },
  },
  splitter: {
    minChunkSize: 500,
    preferredChunkSize: 1500,
    maxChunkSize: 5000,
    treeSitterSizeLimit: 30_000,
    json: {
      maxNestingDepth: 5,
      maxChunks: 1000,
    },
  },
  embeddings: {
    batchSize: 100,
    batchChars: 50_000,
    requestTimeoutMs: 30_000,
    initTimeoutMs: 30_000,
    vectorDimension: 1536,
    maxTokensPerMinute: undefined as number | undefined,
    rateLimitRetryBudgetMs: 5 * 60 * 1000,
    // Extra body fields of the embedding requests of the openai provider, per
    // kind of text. Empty sends nothing beyond what the provider needs.
    documentRequestParams: {} as Record<string, unknown>,
    queryRequestParams: {} as Record<string, unknown>,
  },
  db: {
    migrationMaxRetries: 5,
    migrationRetryDelayMs: 300,
  },
  search: {
    overfetchFactor: 2,
    weightVec: 1,
    weightFts: 1,
    vectorMultiplier: 10,
  },
  assembly: {
    maxParentChainDepth: 10,
    childLimit: 3,
    precedingSiblingsLimit: 1,
    subsequentSiblingsLimit: 2,
    maxChunkDistance: 3,
  },
} as const;

// --- Configuration Schema (Nested) ---

export const AppConfigSchema = z.object({
  app: z
    .object({
      storePath: z.string().default(DEFAULT_CONFIG.app.storePath),
      telemetryEnabled: envBoolean.default(DEFAULT_CONFIG.app.telemetryEnabled),
      readOnly: envBoolean.default(DEFAULT_CONFIG.app.readOnly),
      embeddingModel: z.string().default(DEFAULT_CONFIG.app.embeddingModel),
    })
    .default(DEFAULT_CONFIG.app),
  server: z
    .object({
      name: z.preprocess(
        blankToUndefined,
        z.string().default(DEFAULT_CONFIG.server.name),
      ),
      title: z.preprocess(blankToUndefined, z.string().optional()),
      instructions: z.preprocess(blankToUndefined, z.string().optional()),
      instructionsFile: z.preprocess(blankToUndefined, z.string().optional()),
      disabledTools: z.preprocess(
        blankToUndefined,
        envStringArray.default(DEFAULT_CONFIG.server.disabledTools),
      ),
      protocol: z.string().default(DEFAULT_CONFIG.server.protocol),
      host: z.string().default(DEFAULT_CONFIG.server.host),
      publicUrl: publicUrlSchema.optional(),
      publicOrigin: publicOriginSchema.optional(),
      allowedOrigins: allowedOriginsSchema.default(DEFAULT_CONFIG.server.allowedOrigins),
      ports: z
        .object({
          default: z.coerce.number().int().default(DEFAULT_CONFIG.server.ports.default),
          worker: z.coerce.number().int().default(DEFAULT_CONFIG.server.ports.worker),
          mcp: z.coerce.number().int().default(DEFAULT_CONFIG.server.ports.mcp),
          web: z.coerce.number().int().default(DEFAULT_CONFIG.server.ports.web),
        })
        .default(DEFAULT_CONFIG.server.ports),
      heartbeatMs: z.coerce.number().int().default(DEFAULT_CONFIG.server.heartbeatMs),
    })
    .default({
      name: DEFAULT_CONFIG.server.name,
      protocol: DEFAULT_CONFIG.server.protocol,
      host: DEFAULT_CONFIG.server.host,
      allowedOrigins: DEFAULT_CONFIG.server.allowedOrigins,
      disabledTools: DEFAULT_CONFIG.server.disabledTools,
      ports: DEFAULT_CONFIG.server.ports,
      heartbeatMs: DEFAULT_CONFIG.server.heartbeatMs,
    }),
  auth: z
    .object({
      enabled: envBoolean.default(DEFAULT_CONFIG.auth.enabled),
      issuerUrl: z.string().default(DEFAULT_CONFIG.auth.issuerUrl),
      audience: z.string().default(DEFAULT_CONFIG.auth.audience),
    })
    .default(DEFAULT_CONFIG.auth),
  scraper: z
    .object({
      maxPages: z.coerce.number().int().default(DEFAULT_CONFIG.scraper.maxPages),
      maxDepth: z.coerce.number().int().default(DEFAULT_CONFIG.scraper.maxDepth),
      maxConcurrency: z.coerce
        .number()
        .int()
        .default(DEFAULT_CONFIG.scraper.maxConcurrency),
      jobHeartbeatMs: z.coerce
        .number()
        .int()
        .positive()
        .default(DEFAULT_CONFIG.scraper.jobHeartbeatMs),
      abortOnFailureRate: z.coerce
        .number()
        .min(0)
        .max(1)
        .default(DEFAULT_CONFIG.scraper.abortOnFailureRate),
      preserveHashes: envBoolean.default(DEFAULT_CONFIG.scraper.preserveHashes),
      skipKnownTrackers: envBoolean.default(DEFAULT_CONFIG.scraper.skipKnownTrackers),
      pageTimeoutMs: z.coerce
        .number()
        .int()
        .default(DEFAULT_CONFIG.scraper.pageTimeoutMs),
      browserTimeoutMs: z.coerce
        .number()
        .int()
        .default(DEFAULT_CONFIG.scraper.browserTimeoutMs),
      htmlExtractor: z
        .enum(["cheerio", "defuddle"])
        .default(DEFAULT_CONFIG.scraper.htmlExtractor),
      fetcher: z
        .object({
          maxRetries: z.coerce
            .number()
            .int()
            .default(DEFAULT_CONFIG.scraper.fetcher.maxRetries),
          baseDelayMs: z.coerce
            .number()
            .int()
            .default(DEFAULT_CONFIG.scraper.fetcher.baseDelayMs),
          timeoutMs: z.coerce
            .number()
            .int()
            .default(DEFAULT_CONFIG.scraper.fetcher.timeoutMs),
          maxCacheItems: z.coerce
            .number()
            .int()
            .default(DEFAULT_CONFIG.scraper.fetcher.maxCacheItems),
          maxCacheItemSizeBytes: z.coerce
            .number()
            .int()
            .default(DEFAULT_CONFIG.scraper.fetcher.maxCacheItemSizeBytes),
        })
        .default(DEFAULT_CONFIG.scraper.fetcher),
      document: z
        .object({
          maxSize: z.coerce
            .number()
            .int()
            .default(DEFAULT_CONFIG.scraper.document.maxSize),
        })
        .default(DEFAULT_CONFIG.scraper.document),
      gitea: z
        .object({
          hosts: giteaHostsSchema.default(DEFAULT_CONFIG.scraper.gitea.hosts),
          tokens: giteaTokensSchema.default(DEFAULT_CONFIG.scraper.gitea.tokens),
        })
        .superRefine((gitea, ctx) => {
          const listed = new Set(gitea.hosts.map(withoutDefaultHttpsPort));
          for (const host of Object.keys(gitea.tokens)) {
            if (!listed.has(withoutDefaultHttpsPort(host))) {
              ctx.addIssue({
                code: z.ZodIssueCode.custom,
                path: ["tokens"],
                message: `scraper.gitea.tokens names host "${host}", which is not listed in scraper.gitea.hosts`,
              });
            }
          }
        })
        .default(DEFAULT_CONFIG.scraper.gitea),
      security: z
        .object({
          network: z
            .object({
              mode: z
                .enum(["open", "allowlist"])
                .default(DEFAULT_CONFIG.scraper.security.network.mode),
              allowPrivateNetworks: envBoolean.default(
                DEFAULT_CONFIG.scraper.security.network.allowPrivateNetworks,
              ),
              allowedHosts: envStringArray.default(
                DEFAULT_CONFIG.scraper.security.network.allowedHosts,
              ),
              allowedCidrs: envStringArray.default(
                DEFAULT_CONFIG.scraper.security.network.allowedCidrs,
              ),
              allowInvalidTls: envBoolean.default(
                DEFAULT_CONFIG.scraper.security.network.allowInvalidTls,
              ),
            })
            .default(DEFAULT_CONFIG.scraper.security.network),
          fileAccess: z
            .object({
              mode: z
                .enum(["disabled", "allowedRoots", "unrestricted"])
                .default(DEFAULT_CONFIG.scraper.security.fileAccess.mode),
              allowedRoots: envStringArray.default(
                DEFAULT_CONFIG.scraper.security.fileAccess.allowedRoots,
              ),
              followSymlinks: envBoolean.default(
                DEFAULT_CONFIG.scraper.security.fileAccess.followSymlinks,
              ),
              includeHidden: envBoolean.default(
                DEFAULT_CONFIG.scraper.security.fileAccess.includeHidden,
              ),
            })
            .default(DEFAULT_CONFIG.scraper.security.fileAccess),
        })
        .default(DEFAULT_CONFIG.scraper.security),
    })
    .default(DEFAULT_CONFIG.scraper),
  splitter: z
    .object({
      minChunkSize: z.coerce.number().int().default(DEFAULT_CONFIG.splitter.minChunkSize),
      preferredChunkSize: z.coerce
        .number()
        .int()
        .default(DEFAULT_CONFIG.splitter.preferredChunkSize),
      maxChunkSize: z.coerce.number().int().default(DEFAULT_CONFIG.splitter.maxChunkSize),
      treeSitterSizeLimit: z.coerce
        .number()
        .int()
        .default(DEFAULT_CONFIG.splitter.treeSitterSizeLimit),
      json: z
        .object({
          maxNestingDepth: z.coerce
            .number()
            .int()
            .default(DEFAULT_CONFIG.splitter.json.maxNestingDepth),
          maxChunks: z.coerce
            .number()
            .int()
            .default(DEFAULT_CONFIG.splitter.json.maxChunks),
        })
        .default(DEFAULT_CONFIG.splitter.json),
    })
    .default(DEFAULT_CONFIG.splitter),
  embeddings: z
    .object({
      batchSize: z.coerce.number().int().default(DEFAULT_CONFIG.embeddings.batchSize),
      batchChars: z.coerce.number().int().default(DEFAULT_CONFIG.embeddings.batchChars),
      requestTimeoutMs: z.coerce
        .number()
        .int()
        .default(DEFAULT_CONFIG.embeddings.requestTimeoutMs),
      initTimeoutMs: z.coerce
        .number()
        .int()
        .default(DEFAULT_CONFIG.embeddings.initTimeoutMs),
      vectorDimension: z.coerce
        .number()
        .int()
        .min(1, "embedding dimension must be at least 1")
        .default(DEFAULT_CONFIG.embeddings.vectorDimension),
      maxTokensPerMinute: z.coerce.number().int().positive().optional(),
      rateLimitRetryBudgetMs: z.coerce
        .number()
        .int()
        .positive()
        .default(DEFAULT_CONFIG.embeddings.rateLimitRetryBudgetMs),
      documentRequestParams: requestParamsSchema(
        "embeddings.documentRequestParams",
      ).default(DEFAULT_CONFIG.embeddings.documentRequestParams),
      queryRequestParams: requestParamsSchema("embeddings.queryRequestParams").default(
        DEFAULT_CONFIG.embeddings.queryRequestParams,
      ),
    })
    .default(DEFAULT_CONFIG.embeddings),
  db: z
    .object({
      migrationMaxRetries: z.coerce
        .number()
        .int()
        .default(DEFAULT_CONFIG.db.migrationMaxRetries),
      migrationRetryDelayMs: z.coerce
        .number()
        .int()
        .default(DEFAULT_CONFIG.db.migrationRetryDelayMs),
    })
    .default(DEFAULT_CONFIG.db),
  search: z
    .object({
      overfetchFactor: z.coerce.number().default(DEFAULT_CONFIG.search.overfetchFactor),
      weightVec: z.coerce.number().default(DEFAULT_CONFIG.search.weightVec),
      weightFts: z.coerce.number().default(DEFAULT_CONFIG.search.weightFts),
      vectorMultiplier: z.coerce
        .number()
        .int()
        .default(DEFAULT_CONFIG.search.vectorMultiplier),
    })
    .default(DEFAULT_CONFIG.search),
  assembly: z
    .object({
      maxParentChainDepth: z.coerce
        .number()
        .int()
        .default(DEFAULT_CONFIG.assembly.maxParentChainDepth),
      childLimit: z.coerce.number().int().default(DEFAULT_CONFIG.assembly.childLimit),
      precedingSiblingsLimit: z.coerce
        .number()
        .int()
        .default(DEFAULT_CONFIG.assembly.precedingSiblingsLimit),
      subsequentSiblingsLimit: z.coerce
        .number()
        .int()
        .default(DEFAULT_CONFIG.assembly.subsequentSiblingsLimit),
      maxChunkDistance: z.coerce
        .number()
        .int()
        .min(0)
        .default(DEFAULT_CONFIG.assembly.maxChunkDistance),
    })
    .default(DEFAULT_CONFIG.assembly),
});

const vectorDimensionExplicit = Symbol("vectorDimensionExplicit");

type ParsedAppConfig = z.infer<typeof AppConfigSchema>;

export type AppConfig = Omit<ParsedAppConfig, "embeddings"> & {
  embeddings: ParsedAppConfig["embeddings"] & {
    [vectorDimensionExplicit]?: boolean;
  };
};

// Get defaults from the schema
export const defaults = AppConfigSchema.parse({}) as AppConfig;

// --- Mapping Configuration ---
// Maps flat env vars and CLI args to the nested config structure

interface ConfigMapping {
  path: string[]; // Path in AppConfig
  env?: string[]; // Environment variables
  cli?: string; // CLI argument name (yargs)
}

const configMappings: ConfigMapping[] = [
  { path: ["server", "protocol"], env: ["DOCS_MCP_PROTOCOL"], cli: "protocol" },
  { path: ["app", "storePath"], env: ["DOCS_MCP_STORE_PATH"], cli: "storePath" },
  { path: ["app", "telemetryEnabled"], env: ["DOCS_MCP_TELEMETRY"] }, // Handled via --no-telemetry in CLI usually
  { path: ["app", "readOnly"], env: ["DOCS_MCP_READ_ONLY"], cli: "readOnly" },
  // Ports - Special handling for shared env vars is done in mapping logic
  {
    path: ["server", "ports", "default"],
    env: ["DOCS_MCP_PORT", "PORT"],
    cli: "port",
  },
  {
    path: ["server", "ports", "worker"],
    env: ["DOCS_MCP_PORT", "PORT"],
    cli: "port",
  },
  {
    path: ["server", "ports", "mcp"],
    env: ["DOCS_MCP_PORT", "PORT"],
    cli: "port",
  },
  {
    path: ["server", "ports", "web"],
    env: ["DOCS_MCP_WEB_PORT", "DOCS_MCP_PORT", "PORT"],
    cli: "port",
  },
  { path: ["server", "host"], env: ["DOCS_MCP_HOST", "HOST"], cli: "host" },
  {
    path: ["server", "publicUrl"],
    env: ["DOCS_MCP_SERVER_PUBLIC_URL"],
    cli: "publicUrl",
  },
  {
    path: ["server", "publicOrigin"],
    env: ["DOCS_MCP_SERVER_PUBLIC_ORIGIN"],
    cli: "publicOrigin",
  },
  { path: ["server", "name"], env: ["DOCS_MCP_SERVER_NAME"], cli: "serverName" },
  { path: ["server", "title"], env: ["DOCS_MCP_SERVER_TITLE"], cli: "serverTitle" },
  {
    path: ["server", "instructions"],
    env: ["DOCS_MCP_SERVER_INSTRUCTIONS"],
    cli: "serverInstructions",
  },
  {
    path: ["server", "instructionsFile"],
    env: ["DOCS_MCP_SERVER_INSTRUCTIONS_FILE"],
    cli: "serverInstructionsFile",
  },
  {
    path: ["app", "embeddingModel"],
    env: ["DOCS_MCP_EMBEDDING_MODEL"],
    cli: "embeddingModel",
  },
  { path: ["auth", "enabled"], env: ["DOCS_MCP_AUTH_ENABLED"], cli: "authEnabled" },
  {
    path: ["auth", "issuerUrl"],
    env: ["DOCS_MCP_AUTH_ISSUER_URL"],
    cli: "authIssuerUrl",
  },
  {
    path: ["auth", "audience"],
    env: ["DOCS_MCP_AUTH_AUDIENCE"],
    cli: "authAudience",
  },
  // The defaults are empty objects, which have no leaf for the generated env vars
  {
    path: ["embeddings", "documentRequestParams"],
    env: ["DOCS_MCP_EMBEDDINGS_DOCUMENT_REQUEST_PARAMS"],
  },
  {
    path: ["embeddings", "queryRequestParams"],
    env: ["DOCS_MCP_EMBEDDINGS_QUERY_REQUEST_PARAMS"],
  },
  // The default is an empty object, which has no leaf for a generated env var
  {
    path: ["scraper", "gitea", "tokens"],
    env: ["DOCS_MCP_SCRAPER_GITEA_TOKENS"],
  },
  // Add other mappings as needed for CLI/Env overrides
];

/**
 * CLI option keys (camelCase) that map onto a configuration setting.
 *
 * An option with one of these keys must not declare a yargs `default`: yargs
 * would put that value into argv even when the flag is omitted, and it would
 * then override the environment and the config file.
 *
 * @returns The mapped keys, e.g. `authEnabled`, `readOnly`, `protocol`.
 */
export function getConfigMappedCliKeys(): ReadonlySet<string> {
  return new Set(configMappings.flatMap((mapping) => (mapping.cli ? [mapping.cli] : [])));
}

// --- Loader Logic ---

export interface LoadConfigOptions {
  configPath?: string; // Explicit config path
  searchDir?: string; // Search directory (store path)
}

// System-specific paths
const systemPaths = envPaths("docs-mcp-server", { suffix: "" });

export function loadConfig(
  cliArgs: Record<string, unknown> = {},
  options: LoadConfigOptions = {},
): AppConfig {
  // 1. Determine Config File Path & Mode
  // Priority: CLI > Options > Env > Default System Path
  const explicitPath =
    (cliArgs.config as string) || options.configPath || process.env.DOCS_MCP_CONFIG;

  let configPath: string;
  let isReadOnlyConfig = false;

  if (explicitPath) {
    configPath = explicitPath;
    isReadOnlyConfig = true; // User provided specific config, do not overwrite
  } else {
    // Default: strict system config path
    configPath = path.join(systemPaths.config, "config.yaml");
    isReadOnlyConfig = false; // Auto-update default config
  }

  logger.debug(`Using config file: ${configPath}`);

  // 2. Load Config File (if exists) or use empty object
  const fileConfig = loadConfigFile(configPath) || {};
  const hasManagedVectorDimensionOmissionMarker =
    hasManagedConfigVectorDimensionOmissionMarker(configPath);

  // 3. Merge Defaults < File
  const baseConfig = deepMerge(defaults, fileConfig) as ConfigObject;

  // 4. Map Env Vars and CLI Args
  const envConfig = mapEnvToConfig();
  const cliConfig = mapCliToConfig(cliArgs);
  const vectorDimensionWasExplicit = wasVectorDimensionExplicit(
    fileConfig,
    envConfig,
    cliConfig,
    isReadOnlyConfig,
    hasManagedVectorDimensionOmissionMarker,
  );
  const fileVectorDimensionWasExplicit = wasVectorDimensionExplicit(
    fileConfig,
    {},
    {},
    isReadOnlyConfig,
    hasManagedVectorDimensionOmissionMarker,
  );

  // 5. Write back to file (Auto-Update) - ONLY if using default path
  if (!isReadOnlyConfig) {
    try {
      saveConfigFile(configPath, baseConfig, {
        managedDefaultConfig: true,
        omitVectorDimension: !fileVectorDimensionWasExplicit,
      });
    } catch (error) {
      logger.warn(`Failed to save config file to ${configPath}: ${error}`);
    }
  }

  // 6. Merge: Base < Env < CLI
  const mergedInput = deepMerge(
    baseConfig,
    deepMerge(envConfig, cliConfig),
  ) as ConfigObject;

  // Special handling for embedding model fallback
  if (!getAtPath(mergedInput, ["app", "embeddingModel"]) && process.env.OPENAI_API_KEY) {
    setAtPath(mergedInput, ["app", "embeddingModel"], "text-embedding-3-small");
  }

  const parseResult = AppConfigSchema.safeParse(mergedInput);
  if (parseResult.success) {
    return markVectorDimensionSource(
      parseResult.data as AppConfig,
      vectorDimensionWasExplicit,
    );
  }

  // Invalid public-location settings are operator errors, not a corrupted
  // file: fail loudly instead of quietly resetting to defaults below.
  for (const setting of ["publicUrl", "publicOrigin", "allowedOrigins"]) {
    if (hasParseIssueAtPath(parseResult.error, ["server", setting])) {
      throw new Error(
        `Invalid configuration for server.${setting}: ${parseResult.error.message}`,
      );
    }
  }
  // Likewise a request parameter setting that is not a JSON object: the issue's
  // message names the setting and what is wrong with it.
  for (const setting of ["documentRequestParams", "queryRequestParams"]) {
    const issue = parseResult.error.issues.find(
      (candidate) => candidate.path.join(".") === `embeddings.${setting}`,
    );
    if (issue) {
      throw new Error(`Invalid configuration: ${issue.message}`);
    }
  }

  // The same for the Gitea hosts and the tokens named for them: a typo must not
  // quietly scrape a host anonymously, or send a token to the wrong place.
  for (const setting of ["hosts", "tokens"]) {
    const issue = parseResult.error.issues.find(
      (candidate) => candidate.path.join(".") === `scraper.gitea.${setting}`,
    );
    if (issue) {
      throw new Error(
        issue.message.includes(`scraper.gitea.${setting}`)
          ? `Invalid configuration: ${issue.message}`
          : `Invalid configuration for scraper.gitea.${setting}: ${issue.message}`,
      );
    }
  }

  // The file on disk is structurally wrong (e.g., array fields saved as
  // objects by a prior buggy version, or a hand-edit with a typo). Rather
  // than refusing to start, fall back to env-and-CLI-on-defaults and replace
  // the corrupted file so the next load is clean. The original file is moved
  // aside to `<configPath>.invalid-<timestamp>` so hand-edits aren't lost.
  if (!isReadOnlyConfig && fs.existsSync(configPath)) {
    const quarantinePath = `${configPath}.invalid-${Date.now()}`;
    try {
      fs.renameSync(configPath, quarantinePath);
      logger.warn(
        `Configuration file has invalid shape and was moved to ${quarantinePath}; resetting to defaults. Reason: ${parseResult.error.message}`,
      );
    } catch (renameError) {
      logger.warn(
        `Configuration file has invalid shape; resetting to defaults (could not quarantine original: ${renameError}). Reason: ${parseResult.error.message}`,
      );
    }
  } else {
    logger.warn(
      `Configuration file has invalid shape; resetting to defaults. Reason: ${parseResult.error.message}`,
    );
  }
  const fallbackInput = deepMerge(
    defaults,
    deepMerge(envConfig, cliConfig),
  ) as ConfigObject;
  if (
    !getAtPath(fallbackInput, ["app", "embeddingModel"]) &&
    process.env.OPENAI_API_KEY
  ) {
    setAtPath(fallbackInput, ["app", "embeddingModel"], "text-embedding-3-small");
  }
  const fallback = AppConfigSchema.parse(fallbackInput);
  const fallbackConfig = markVectorDimensionSource(
    fallback as AppConfig,
    wasVectorDimensionExplicit({}, envConfig, cliConfig, false, false),
  );
  if (!isReadOnlyConfig) {
    try {
      saveConfigFile(configPath, fallbackConfig as unknown as ConfigObject, {
        managedDefaultConfig: true,
        omitVectorDimension: true,
      });
    } catch (error) {
      logger.warn(`Failed to write fresh config file ${configPath}: ${error}`);
    }
  }
  return fallbackConfig;
}

function hasManagedConfigVectorDimensionOmissionMarker(filePath: string): boolean {
  if (!fs.existsSync(filePath)) return false;

  try {
    return fs
      .readFileSync(filePath, "utf8")
      .includes(managedConfigVectorDimensionOmissionMarker);
  } catch {
    return false;
  }
}

/**
 * Returns true when the embedding vector dimension was set by user config,
 * environment, or CLI rather than coming from generated defaults.
 */
export function isVectorDimensionExplicit(config: AppConfig): boolean {
  return config.embeddings[vectorDimensionExplicit] === true;
}

/**
 * Marks an AppConfig as having an explicit or default-derived vector dimension.
 */
export function markVectorDimensionSource(
  config: AppConfig,
  explicit: boolean,
): AppConfig {
  Object.defineProperty(config.embeddings, vectorDimensionExplicit, {
    value: explicit,
    enumerable: false,
    configurable: true,
  });
  return config;
}

function loadConfigFile(filePath: string): Record<string, unknown> | null {
  if (!fs.existsSync(filePath)) return null;

  try {
    const content = fs.readFileSync(filePath, "utf8");
    if (filePath.endsWith(".json")) {
      return JSON.parse(content);
    }

    return yaml.parse(content) || {};
  } catch (error) {
    logger.warn(`Failed to parse config file ${filePath}: ${error}`);
    return null;
  }
}

function wasVectorDimensionExplicit(
  fileConfig: ConfigObject,
  envConfig: ConfigObject,
  cliConfig: ConfigObject,
  isReadOnlyConfig: boolean,
  hasManagedVectorDimensionOmissionMarker: boolean,
): boolean {
  if (
    getAtPath(envConfig, vectorDimensionPath) !== undefined ||
    getAtPath(cliConfig, vectorDimensionPath) !== undefined
  ) {
    return true;
  }

  const fileValue = getAtPath(fileConfig, vectorDimensionPath);
  if (fileValue === undefined) {
    return false;
  }

  if (
    isReadOnlyConfig ||
    fileValue !== DEFAULT_CONFIG.embeddings.vectorDimension ||
    hasManagedVectorDimensionOmissionMarker
  ) {
    return true;
  }

  return !looksLikeLegacyGeneratedEmbeddingDefaults(fileConfig);
}

/** `embeddings` settings that legacy generated config files contain. */
const LEGACY_EMBEDDINGS_KEYS = [
  "batchSize",
  "batchChars",
  "requestTimeoutMs",
  "initTimeoutMs",
  "vectorDimension",
];

function looksLikeLegacyGeneratedEmbeddingDefaults(fileConfig: ConfigObject): boolean {
  const embeddings = fileConfig.embeddings;
  if (
    typeof embeddings !== "object" ||
    embeddings === null ||
    Array.isArray(embeddings)
  ) {
    return false;
  }

  // A generated file from before the rate-limit and request param settings
  // existed has exactly these keys, so later additions to the defaults must
  // not extend this list.
  return LEGACY_EMBEDDINGS_KEYS.every((key) => Object.hasOwn(embeddings, key));
}

interface SaveConfigOptions {
  managedDefaultConfig?: boolean;
  omitVectorDimension?: boolean;
}

function saveConfigFile(
  filePath: string,
  config: Record<string, unknown>,
  options: SaveConfigOptions = {},
): void {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }

  const configToWrite = cloneConfigValue(config) as ConfigObject;
  if (options.omitVectorDimension) {
    unsetAtPath(configToWrite, vectorDimensionPath);
  }

  let content: string;
  if (filePath.endsWith(".json")) {
    content = JSON.stringify(configToWrite, null, 2);
  } else {
    // Default to YAML
    content = yaml.stringify(configToWrite);
    if (options.managedDefaultConfig) {
      content = `${managedConfigHeader}${content}`;
    }
  }

  logger.debug(`Updating config file at ${filePath}`);
  fs.writeFileSync(filePath, content, "utf8");
}

function mapEnvToConfig(): Record<string, unknown> {
  const config: Record<string, unknown> = {};

  // 1. Apply explicit mappings first (for aliases like PORT, HOST)
  for (const mapping of configMappings) {
    if (mapping.env) {
      for (const envVar of mapping.env) {
        if (process.env[envVar] !== undefined) {
          setAtPath(
            config,
            mapping.path,
            normalizeEnvValue(process.env[envVar] as string),
          );
          break; // First match wins
        }
      }
    }
  }

  // 2. Apply auto-generated env vars (takes precedence over explicit mappings)
  for (const pathArr of ALL_CONFIG_LEAF_PATHS) {
    const envVar = pathToEnvVar(pathArr);
    if (process.env[envVar] !== undefined) {
      setAtPath(config, pathArr, normalizeEnvValue(process.env[envVar] as string));
    }
  }

  return config;
}

function mapCliToConfig(args: Record<string, unknown>): Record<string, unknown> {
  const config: Record<string, unknown> = {};
  for (const mapping of configMappings) {
    if (mapping.cli && args[mapping.cli] !== undefined) {
      setAtPath(config, mapping.path, args[mapping.cli]);
    }
  }
  return config;
}

// --- Helpers ---

// Helper type for nested objects
type ConfigObject = Record<string, unknown>;

/**
 * Convert camelCase to UPPER_SNAKE_CASE
 * Example: "maxSize" → "MAX_SIZE", "maxNestingDepth" → "MAX_NESTING_DEPTH"
 */
function camelToUpperSnake(str: string): string {
  return str.replace(/([a-z])([A-Z])/g, "$1_$2").toUpperCase();
}

/**
 * Convert config path to environment variable name
 * Example: ["scraper", "document", "maxSize"] → "DOCS_MCP_SCRAPER_DOCUMENT_MAX_SIZE"
 */
function pathToEnvVar(pathArr: string[]): string {
  return `DOCS_MCP_${pathArr.map(camelToUpperSnake).join("_")}`;
}

/**
 * Recursively collect all leaf paths from a config object
 */
function collectLeafPaths(obj: object, prefix: string[] = []): string[][] {
  const paths: string[][] = [];
  for (const [key, value] of Object.entries(obj)) {
    const currentPath = [...prefix, key];
    if (value !== null && typeof value === "object" && !Array.isArray(value)) {
      paths.push(...collectLeafPaths(value, currentPath));
    } else {
      paths.push(currentPath);
    }
  }
  return paths;
}

// Cache leaf paths at module init since DEFAULT_CONFIG is constant
const ALL_CONFIG_LEAF_PATHS = collectLeafPaths(DEFAULT_CONFIG);

function setAtPath(obj: ConfigObject, pathArr: string[], value: unknown) {
  let current = obj;
  for (let i = 0; i < pathArr.length - 1; i++) {
    const key = pathArr[i];
    if (
      current[key] === undefined ||
      typeof current[key] !== "object" ||
      current[key] === null
    ) {
      current[key] = {};
    }
    current = current[key] as ConfigObject;
  }
  current[pathArr[pathArr.length - 1]] = value;
}

function getAtPath(obj: ConfigObject, pathArr: string[]): unknown {
  let current: unknown = obj;
  for (const key of pathArr) {
    if (typeof current !== "object" || current === null) return undefined;
    current = (current as ConfigObject)[key];
  }
  return current;
}

function unsetAtPath(obj: ConfigObject, pathArr: string[]): void {
  let current: unknown = obj;
  for (const key of pathArr.slice(0, -1)) {
    if (typeof current !== "object" || current === null) {
      return;
    }
    current = (current as ConfigObject)[key];
  }

  if (typeof current === "object" && current !== null) {
    delete (current as ConfigObject)[pathArr[pathArr.length - 1]];
  }
}

function cloneConfigValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => cloneConfigValue(item));
  }

  if (typeof value === "object" && value !== null) {
    const output: ConfigObject = {};
    for (const [key, child] of Object.entries(value)) {
      output[key] = cloneConfigValue(child);
    }
    return output;
  }

  return value;
}

function hasPath(obj: ConfigObject, pathArr: string[]): boolean {
  let current: unknown = obj;
  for (const key of pathArr) {
    if (typeof current !== "object" || current === null || !Object.hasOwn(current, key)) {
      return false;
    }
    current = (current as ConfigObject)[key];
  }
  return true;
}
function hasParseIssueAtPath(error: z.ZodError, pathArr: string[]): boolean {
  return error.issues.some((issue) => issue.path.join(".") === pathArr.join("."));
}

function deepMerge(target: unknown, source: unknown): unknown {
  if (typeof target !== "object" || target === null) return source;
  if (typeof source !== "object" || source === null) return target;
  // Arrays are scalars from a merge standpoint: source replaces target entirely.
  // Recursing into arrays would either splice into a wrong shape (spreading an
  // array into a plain object) or silently union by index, neither of which
  // matches user expectations for list-shaped config values.
  if (Array.isArray(target) || Array.isArray(source)) return source;

  const t = target as ConfigObject;
  const s = source as ConfigObject;
  const output = { ...t };

  for (const key of Object.keys(s)) {
    const sValue = s[key];
    const tValue = t[key];

    if (
      typeof sValue === "object" &&
      sValue !== null &&
      !Array.isArray(sValue) &&
      typeof tValue === "object" &&
      tValue !== null &&
      !Array.isArray(tValue) &&
      key in t
    ) {
      output[key] = deepMerge(tValue, sValue);
    } else {
      output[key] = sValue;
    }
  }
  return output;
}

// --- CLI Helper Functions ---

/**
 * Check if a config path is valid by verifying it exists in DEFAULT_CONFIG
 */
export function isValidConfigPath(path: string): boolean {
  const pathArr = path.split(".");
  return hasPath(DEFAULT_CONFIG as ConfigObject, pathArr);
}

/**
 * Get a config value by dot-separated path
 */
export function getConfigValue(config: AppConfig, path: string): unknown {
  const pathArr = path.split(".");
  return getAtPath(config as unknown as ConfigObject, pathArr);
}

/**
 * Parse a string value to the appropriate type (number, boolean, or string)
 */
export function parseConfigValue(value: string): unknown {
  // Try number first
  const num = Number(value);
  if (!Number.isNaN(num) && value.trim() !== "") {
    return num;
  }

  // Try boolean
  const lower = value.toLowerCase();
  if (lower === "true") return true;
  if (lower === "false") return false;

  // Default to string
  return value;
}

/**
 * Set a config value and persist to file.
 * Returns the path to the config file that was updated.
 * Validates the updated config against the schema before saving.
 */
export function setConfigValue(path: string, value: string): string {
  const configPath = getDefaultConfigPath();
  const fileConfig = loadConfigFile(configPath) || {};
  const pathArr = path.split(".");
  const parsedValue = parseConfigValue(value);

  // Apply change to a copy so we can validate before persisting
  const updatedConfig = JSON.parse(JSON.stringify(fileConfig));
  setAtPath(updatedConfig, pathArr, parsedValue);

  // Validate against schema before saving
  try {
    AppConfigSchema.parse(updatedConfig);
  } catch (err) {
    const errorMsg = err instanceof Error ? err.message : String(err);
    throw new Error(`Invalid config value for "${path}": ${errorMsg}`);
  }

  saveConfigFile(configPath, updatedConfig);

  return configPath;
}

/**
 * Get the default system config path
 */
export function getDefaultConfigPath(): string {
  return path.join(systemPaths.config, "config.yaml");
}
