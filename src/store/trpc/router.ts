/**
 * tRPC router exposing document data store operations via the worker API.
 * Only procedures actually used externally are included to keep surface minimal.
 */
import { initTRPC, TRPCError } from "@trpc/server";
import superjson from "superjson";
import { z } from "zod";
import {
  InvalidLibraryNameError,
  LibraryAlreadyExistsError,
  LibraryBusyError,
  LibraryNotFoundInStoreError,
  VersionNotFoundInStoreError,
} from "../errors";
import { MAX_CONTEXT_LINES } from "../pageLines";
import type {
  DbVersionWithLibrary,
  EmbeddingConfigInfo,
  FindVersionResult,
  ListPagesOptions,
  PageContentOptions,
  StoreSearchResult,
  VersionStatus,
} from "../types";
import type { IDocumentManagement } from "./interfaces";

/**
 * Maps a rename failure a caller can act on to its tRPC code, mirroring the
 * pipeline router's enqueue mapping. Anything else passes through unchanged.
 */
function toRenameError(error: unknown): unknown {
  const code =
    error instanceof LibraryAlreadyExistsError || error instanceof LibraryBusyError
      ? "CONFLICT"
      : error instanceof InvalidLibraryNameError
        ? "BAD_REQUEST"
        : error instanceof LibraryNotFoundInStoreError
          ? "NOT_FOUND"
          : null;
  return code && error instanceof Error
    ? new TRPCError({ code, message: error.message, cause: error })
    : error;
}

/**
 * Maps a missing library or version to a `NOT_FOUND` code, so a remote caller
 * can tell it from a failure. Anything else passes through unchanged.
 */
function toLookupError(error: unknown): unknown {
  return error instanceof LibraryNotFoundInStoreError ||
    error instanceof VersionNotFoundInStoreError
    ? new TRPCError({ code: "NOT_FOUND", message: error.message, cause: error })
    : error;
}

// Context carries the document management API
export interface DataTrpcContext {
  docService: IDocumentManagement;
}

const t = initTRPC.context<DataTrpcContext>().create({
  transformer: superjson,
});

// Common schemas
/** A required name, trimmed. */
export const nonEmpty = z.string().trim().min(1);
/** An optional version label, trimmed; empty means unversioned. */
export const optionalVersion = z
  .string()
  .optional()
  .nullable()
  .transform((v) => (typeof v === "string" ? v.trim() : v));

export function createDataRouter(trpc: unknown) {
  const tt = trpc as typeof t;
  return tt.router({
    ping: tt.procedure.query(async () => ({ status: "ok", ts: Date.now() })),

    listLibraries: tt.procedure.query(async ({ ctx }: { ctx: DataTrpcContext }) => {
      return await ctx.docService.listLibraries(); // LibrarySummary[]
    }),

    findBestVersion: tt.procedure
      .input(z.object({ library: nonEmpty, targetVersion: z.string().optional() }))
      .query(
        async ({
          ctx,
          input,
        }: {
          ctx: DataTrpcContext;
          input: { library: string; targetVersion?: string };
        }) => {
          try {
            const result = await ctx.docService.findBestVersion(
              input.library,
              input.targetVersion,
            );
            return result as FindVersionResult;
          } catch (error) {
            throw toLookupError(error);
          }
        },
      ),

    validateLibraryExists: tt.procedure
      .input(z.object({ library: nonEmpty }))
      .mutation(
        async ({ ctx, input }: { ctx: DataTrpcContext; input: { library: string } }) => {
          try {
            await ctx.docService.validateLibraryExists(input.library);
          } catch (error) {
            throw toLookupError(error);
          }
          return { ok: true } as const;
        },
      ),

    // Searches the given version bucket as is, with "" meaning unversioned.
    // Remote clients send it versions that are already resolved, so CLI
    // `--exact-match` keeps working; the web UI uses `searchDocs` instead.
    search: tt.procedure
      .input(
        z.object({
          library: nonEmpty,
          version: optionalVersion,
          query: nonEmpty,
          limit: z.number().int().positive().max(50).optional(),
        }),
      )
      .query(
        async ({
          ctx,
          input,
        }: {
          ctx: DataTrpcContext;
          input: {
            library: string;
            version: string | null | undefined;
            query: string;
            limit?: number;
          };
        }) => {
          const results = await ctx.docService.searchStore(
            input.library,
            input.version ?? null,
            input.query,
            input.limit ?? 5,
          );

          return results as StoreSearchResult[];
        },
      ),

    getPageContent: tt.procedure
      .input(
        z.object({
          library: nonEmpty,
          version: optionalVersion,
          pathOrUrl: nonEmpty,
          options: z
            .object({
              startChunk: z.number().int().nonnegative().optional(),
              maxChars: z.number().positive().optional(),
              lineStart: z.number().int().min(1).optional(),
              lineEnd: z.number().int().min(1).optional(),
              contains: z.string().min(1).optional(),
              contextLines: z.number().int().min(0).max(MAX_CONTEXT_LINES).optional(),
            })
            .refine(
              (options) =>
                options.lineStart === undefined ||
                options.lineEnd === undefined ||
                options.lineEnd >= options.lineStart,
              "lineEnd must not be less than lineStart",
            )
            .refine(
              (options) => options.contextLines === undefined || options.contains,
              "contextLines requires contains",
            )
            .refine(
              (options) =>
                !options.startChunk ||
                (options.lineStart === undefined &&
                  options.lineEnd === undefined &&
                  options.contains === undefined),
              "startChunk cannot be combined with lineStart, lineEnd or contains",
            )
            .optional(),
        }),
      )
      .query(
        async ({
          ctx,
          input,
        }: {
          ctx: DataTrpcContext;
          input: {
            library: string;
            version: string | null | undefined;
            pathOrUrl: string;
            options?: PageContentOptions;
          };
        }) => {
          return await ctx.docService.getPageContent(
            input.library,
            input.version ?? null,
            input.pathOrUrl,
            input.options,
          );
        },
      ),

    listPages: tt.procedure
      .input(
        z.object({
          library: nonEmpty,
          version: optionalVersion,
          options: z
            .object({
              contains: z.string().optional(),
              limit: z.number().int().positive().max(200).optional(),
              offset: z.number().int().nonnegative().optional(),
            })
            .optional(),
        }),
      )
      .query(
        async ({
          ctx,
          input,
        }: {
          ctx: DataTrpcContext;
          input: {
            library: string;
            version: string | null | undefined;
            options?: ListPagesOptions;
          };
        }) => {
          return await ctx.docService.listPages(
            input.library,
            input.version ?? null,
            input.options,
          );
        },
      ),

    compact: tt.procedure
      .input(
        z
          .object({ force: z.boolean().optional(), vacuum: z.boolean().optional() })
          .optional(),
      )
      .mutation(
        async ({
          ctx,
          input,
        }: {
          ctx: DataTrpcContext;
          input: { force?: boolean; vacuum?: boolean } | undefined;
        }) => {
          return await ctx.docService.compact(input);
        },
      ),

    renameLibrary: tt.procedure
      .input(z.object({ library: nonEmpty, newName: nonEmpty }))
      .mutation(
        async ({
          ctx,
          input,
        }: {
          ctx: DataTrpcContext;
          input: { library: string; newName: string };
        }) => {
          try {
            return await ctx.docService.renameLibrary(input.library, input.newName);
          } catch (error) {
            throw toRenameError(error);
          }
        },
      ),

    // Status and version helpers

    getVersionsByStatus: tt.procedure
      .input(z.object({ statuses: z.array(z.string()) }))
      .query(
        async ({
          ctx,
          input,
        }: {
          ctx: DataTrpcContext;
          input: { statuses: string[] };
        }) => {
          // Cast trusting caller to pass valid VersionStatus strings
          const statuses = input.statuses as unknown as VersionStatus[];
          return (await ctx.docService.getVersionsByStatus(
            statuses,
          )) as DbVersionWithLibrary[];
        },
      ),

    findVersionsBySourceUrl: tt.procedure
      .input(z.object({ url: nonEmpty }))
      .query(async ({ ctx, input }: { ctx: DataTrpcContext; input: { url: string } }) => {
        return (await ctx.docService.findVersionsBySourceUrl(
          input.url,
        )) as DbVersionWithLibrary[];
      }),

    getScraperOptions: tt.procedure
      .input(z.object({ versionId: z.number().int().positive() }))
      .query(
        async ({
          ctx,
          input,
        }: {
          ctx: DataTrpcContext;
          input: { versionId: number };
        }) => {
          return await ctx.docService.getScraperOptions(input.versionId);
        },
      ),

    updateVersionStatus: tt.procedure
      .input(
        z.object({
          versionId: z.number().int().positive(),
          status: z.string(),
          errorMessage: z.string().optional().nullable(),
        }),
      )
      .mutation(
        async ({
          ctx,
          input,
        }: {
          ctx: DataTrpcContext;
          input: { versionId: number; status: string; errorMessage?: string | null };
        }) => {
          await ctx.docService.updateVersionStatus(
            input.versionId,
            input.status as VersionStatus,
            input.errorMessage ?? undefined,
          );
          return { ok: true } as const;
        },
      ),

    updateVersionProgress: tt.procedure
      .input(
        z.object({
          versionId: z.number().int().positive(),
          pages: z.number().int().nonnegative(),
          maxPages: z.number().int().positive(),
        }),
      )
      .mutation(
        async ({
          ctx,
          input,
        }: {
          ctx: DataTrpcContext;
          input: { versionId: number; pages: number; maxPages: number };
        }) => {
          await ctx.docService.updateVersionProgress(
            input.versionId,
            input.pages,
            input.maxPages,
          );
          return { ok: true } as const;
        },
      ),

    storeScraperOptions: tt.procedure
      .input(
        z.object({
          versionId: z.number().int().positive(),
          options: z.unknown(),
        }),
      )
      .mutation(
        async ({
          ctx,
          input,
        }: {
          ctx: DataTrpcContext;
          input: { versionId: number; options: unknown };
        }) => {
          // options conforms to ScraperOptions at the caller; keep as unknown here
          await ctx.docService.storeScraperOptions(
            input.versionId,
            input.options as unknown as Parameters<
              IDocumentManagement["storeScraperOptions"]
            >[1],
          );
          return { ok: true } as const;
        },
      ),

    // Chunk explorer support (admin UI)

    listVersionChunks: tt.procedure
      .input(
        z.object({
          library: nonEmpty,
          version: optionalVersion,
          limit: z.number().int().positive().max(200).optional(),
          offset: z.number().int().nonnegative().optional(),
          filter: z.string().optional(),
        }),
      )
      .query(
        async ({
          ctx,
          input,
        }: {
          ctx: DataTrpcContext;
          input: {
            library: string;
            version: string | null | undefined;
            limit?: number;
            offset?: number;
            filter?: string;
          };
        }) => {
          return await ctx.docService.listVersionChunks(
            { library: input.library, version: input.version ?? "" },
            { limit: input.limit ?? 50, offset: input.offset, filter: input.filter },
          );
        },
      ),

    getVersionStats: tt.procedure
      .input(z.object({ library: nonEmpty, version: optionalVersion }))
      .query(
        async ({
          ctx,
          input,
        }: {
          ctx: DataTrpcContext;
          input: { library: string; version: string | null | undefined };
        }) => {
          return await ctx.docService.getVersionStats({
            library: input.library,
            version: input.version ?? "",
          });
        },
      ),

    getActivityHistory: tt.procedure
      .input(z.object({ days: z.number().int().min(1).max(366).optional() }).optional())
      .query(
        async ({
          ctx,
          input,
        }: {
          ctx: DataTrpcContext;
          input: { days?: number } | undefined;
        }) => {
          return await ctx.docService.getActivityHistory(input?.days);
        },
      ),

    getVersionComposition: tt.procedure
      .input(z.object({ library: nonEmpty, version: optionalVersion }))
      .query(
        async ({
          ctx,
          input,
        }: {
          ctx: DataTrpcContext;
          input: { library: string; version: string | null | undefined };
        }) => {
          return await ctx.docService.getVersionComposition({
            library: input.library,
            version: input.version ?? "",
          });
        },
      ),

    // Lets a web process report its remote worker's embedding config in the
    // system-health snapshot (the worker, not the web process, holds it).
    getEmbeddingConfig: tt.procedure.query(
      async ({ ctx }: { ctx: DataTrpcContext }): Promise<EmbeddingConfigInfo | null> => {
        return ctx.docService.getEmbeddingConfigInfo();
      },
    ),
  });
}

// Default router for standalone usage
export const dataRouter = createDataRouter(t);
export type DataRouter = typeof dataRouter;
