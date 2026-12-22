/**
 * Canonical tRPC router builder for the merged application API.
 * Combines the health check, pipeline, data store, and events routers into a
 * single router shape. Both the Fastify HTTP mount point and the WebSocket
 * subscription handler in {@link ./trpcService} import from this module so the
 * two transports always expose identical procedures and typing.
 */

import { initTRPC, TRPCError } from "@trpc/server";
import superjson from "superjson";
import { z } from "zod";
import type { EventBusService } from "../events";
import { createEventsRouter, type EventsTrpcContext } from "../events/trpc/router";
import type { IPipeline } from "../pipeline/trpc/interfaces";
import { createPipelineRouter, type PipelineTrpcContext } from "../pipeline/trpc/router";
import type { IDocumentManagement } from "../store/trpc/interfaces";
import {
  createDataRouter,
  type DataTrpcContext,
  nonEmpty,
  optionalVersion,
} from "../store/trpc/router";
import { RemoveTool } from "../tools/RemoveTool";
import { SearchTool } from "../tools/SearchTool";
import type { AppConfig } from "../utils/config";
import {
  createSystemHealthRouter,
  type SystemHealthTrpcContext,
} from "./systemHealthRouter";
import type { SystemInfo } from "./systemInfo";

/**
 * Combined tRPC context required by the merged application router.
 * Satisfied by the unified server (pipeline + document store + event bus all
 * available in a single process) as well as any future adapter that can supply
 * the same dependencies.
 */
export type AppRouterContext = PipelineTrpcContext &
  DataTrpcContext &
  EventsTrpcContext &
  SystemHealthTrpcContext & {
    /** The `search` settings that rank results from several libraries; the defaults when unset. */
    searchConfig?: Pick<AppConfig, "search">;
  };

/** Shape of the values a caller must provide to create a request context. */
export interface AppRouterContextDeps {
  pipeline: IPipeline;
  docService: IDocumentManagement;
  eventBus: EventBusService;
  /** Distilled, serializable snapshot of the server's startup configuration. */
  systemInfo: SystemInfo;
  /** Cheap, synchronous check for remote worker connectivity (remote worker mode only). */
  isWorkerConnected?: () => boolean;
  /** The server's configuration, for the `search` settings. */
  searchConfig?: Pick<AppConfig, "search">;
}

const t = initTRPC.context<AppRouterContext>().create({
  transformer: superjson,
});

/** What a read-only server answers a write with. */
export const READ_ONLY_MESSAGE = "This server is read-only";

/** Mutations that only read, so a read-only server still answers them. */
const READ_ONLY_MUTATIONS: ReadonlySet<string> = new Set(["validateLibraryExists"]);

/**
 * Every procedure of the merged router starts here. On a read-only server it
 * refuses every mutation except {@link READ_ONLY_MUTATIONS}, so the web
 * interface and remote clients get a clear error instead of SQLite's, and a
 * mutation added later is refused until it is listed.
 */
const procedure = t.procedure.use(({ ctx, type, path, next }) => {
  if (type === "mutation" && ctx.systemInfo.readOnly && !READ_ONLY_MUTATIONS.has(path)) {
    throw new TRPCError({ code: "FORBIDDEN", message: READ_ONLY_MESSAGE });
  }
  return next();
});

/** The tRPC instance the feature routers are built from, with {@link procedure}. */
const tt = { ...t, procedure };

/**
 * Builds the merged application tRPC router (health + pipeline + data + events).
 * Kept as a factory (rather than only exporting a singleton) so future
 * transports can construct a fresh router instance if ever needed, while the
 * `appRouter` singleton below remains the single instance shared by the
 * current HTTP and WebSocket mount points.
 * @returns The merged tRPC router.
 */
export function buildAppRouter() {
  // Define a single root-level health check to avoid duplicate keys from feature routers
  const healthRouter = tt.router({
    ping: tt.procedure.query(async () => ({ status: "ok", ts: Date.now() })),
  });

  // Needs both the pipeline and the store, so it lives with neither router
  const removalRouter = tt.router({
    /**
     * Removes a library version as every entry point does: a queued or running
     * job for it is cancelled first, then the version goes, and the library with
     * its last version.
     */
    removeDocs: tt.procedure
      .input(z.object({ library: nonEmpty, version: optionalVersion }))
      .mutation(({ ctx, input }) =>
        new RemoveTool(ctx.docService, ctx.pipeline).execute({
          library: input.library,
          version: input.version ?? undefined,
        }),
      ),
  });

  // Runs the MCP search tool, so the web UI gets what an MCP client gets
  const searchRouter = tt.router({
    /**
     * Searches as `search_docs` does: the version resolves to the best stored
     * match first, and an omitted or empty one to the newest; the library is a
     * name, a list or a prefix glob, and every library when omitted. The data
     * router's `search` stays literal, since remote clients send it a version
     * the tool has already resolved.
     */
    searchDocs: tt.procedure
      .input(
        z.object({
          library: nonEmpty.optional(),
          version: optionalVersion,
          query: nonEmpty,
          limit: z.number().int().positive().max(50).optional(),
          perLibrary: z.number().int().positive().max(50).optional(),
        }),
      )
      .query(({ ctx, input }) =>
        new SearchTool(ctx.docService, ctx.searchConfig).execute({
          library: input.library,
          version: input.version ?? undefined,
          query: input.query,
          limit: input.limit,
          perLibrary: input.perLibrary,
        }),
      ),
  });

  return tt.router({
    ...healthRouter._def.procedures,
    ...createPipelineRouter(tt)._def.procedures,
    ...createDataRouter(tt)._def.procedures,
    ...removalRouter._def.procedures,
    ...searchRouter._def.procedures,
    ...createSystemHealthRouter(tt)._def.procedures,
    events: createEventsRouter(tt),
  });
}

/** The canonical merged application router instance, shared by all transports. */
export const appRouter = buildAppRouter();

/** Type of the merged application router, used for end-to-end client typing. */
export type AppRouter = typeof appRouter;

/**
 * Creates the request context shared by both the HTTP and WebSocket transports.
 * @param deps - The pipeline, document store, event bus, and system info backing this request.
 * @returns The context object passed to every procedure resolver.
 */
export function createAppRouterContext(deps: AppRouterContextDeps): AppRouterContext {
  return {
    pipeline: deps.pipeline,
    docService: deps.docService,
    eventBus: deps.eventBus,
    systemInfo: deps.systemInfo,
    isWorkerConnected: deps.isWorkerConnected,
    searchConfig: deps.searchConfig,
  };
}
