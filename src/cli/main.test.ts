/** Tests for how runCli reports a command that fails and how it shuts down on a signal */

import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  type MockInstance,
  vi,
} from "vitest";
import type { AppServer } from "../app";
import type { Backend } from "../services/backend";
import { ModelConfigurationError } from "../store/embeddings/EmbeddingFactory";
import { logger } from "../utils/logger";
import { CliUsageError, createCli } from "./index";
import { cleanupCliCommand, runCli } from "./main";
import {
  closeActiveBackend,
  registerGlobalServices,
  setActiveAppServer,
} from "./services";

vi.mock("./index", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./index")>()),
  createCli: vi.fn(),
}));

describe("runCli", () => {
  let exitSpy: MockInstance<typeof process.exit>;
  const signals: NodeJS.Signals[] = ["SIGINT", "SIGTERM"];
  let originalListeners = new Map<string, unknown[]>();

  beforeEach(() => {
    vi.clearAllMocks();
    exitSpy = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    originalListeners = new Map(signals.map((s) => [s, process.listeners(s)]));
  });

  afterEach(async () => {
    exitSpy.mockRestore();
    setActiveAppServer(null);
    await closeActiveBackend();
    // runCli installs its own signal handlers; leave the worker's handlers as they were
    for (const signal of signals) {
      for (const listener of process.listeners(signal)) {
        if (!originalListeners.get(signal)?.includes(listener)) {
          process.removeListener(signal, listener);
        }
      }
    }
  });

  function failWith(error: Error): void {
    vi.mocked(createCli).mockReturnValue({
      parse: () => Promise.reject(error),
    } as unknown as ReturnType<typeof createCli>);
  }

  it("keeps the stack of an embedding configuration error for debug output", async () => {
    const error = new ModelConfigurationError(
      "Failed to connect to openai embedding service",
    );
    failWith(error);

    await runCli();

    expect(logger.error).toHaveBeenCalledWith(error.message);
    expect(logger.debug).toHaveBeenCalledWith(error.stack);
  });

  it("adds nothing to a usage error, whose help and reason are already printed", async () => {
    failWith(new CliUsageError("Unknown argument: unknown-flag"));

    await runCli();

    expect(logger.error).not.toHaveBeenCalled();
    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  describe("shutdown on a signal", () => {
    let stop: ReturnType<typeof vi.fn>;
    let closeBackend: ReturnType<typeof vi.fn>;

    /** Starts runCli with a fake long-running server, so the signal handlers stay installed */
    async function runWithServer(): Promise<void> {
      stop = vi.fn().mockResolvedValue(undefined);
      closeBackend = vi.fn().mockResolvedValue(undefined);
      registerGlobalServices({
        appServer: { stop } as unknown as AppServer,
        backend: { close: closeBackend } as unknown as Backend,
      });
      vi.mocked(createCli).mockReturnValue({
        parse: () => Promise.resolve(),
      } as unknown as ReturnType<typeof createCli>);
      await runCli();
    }

    function listenerCount(signal: (typeof signals)[number]): number {
      return (
        process.listeners(signal).length - (originalListeners.get(signal)?.length ?? 0)
      );
    }

    it.each(signals)(
      "stops the server, closes the backend and exits 0 on %s",
      async (signal) => {
        await runWithServer();

        process.emit(signal, signal);
        await vi.waitFor(() => expect(exitSpy).toHaveBeenCalled(), { timeout: 1000 });

        expect(stop).toHaveBeenCalledTimes(1);
        expect(closeBackend).toHaveBeenCalledTimes(1);
        expect(exitSpy).toHaveBeenCalledWith(0);
        expect(logger.debug).toHaveBeenCalledWith(
          `Received ${signal}. Shutting down gracefully...`,
        );
      },
    );

    it("runs the shutdown once when a second signal arrives while it runs", async () => {
      await runWithServer();

      process.emit("SIGTERM", "SIGTERM");
      process.emit("SIGINT", "SIGINT");
      process.emit("SIGTERM", "SIGTERM");
      await vi.waitFor(() => expect(exitSpy).toHaveBeenCalled(), { timeout: 1000 });
      await new Promise((resolve) => setImmediate(resolve));

      expect(stop).toHaveBeenCalledTimes(1);
      expect(closeBackend).toHaveBeenCalledTimes(1);
      expect(exitSpy).toHaveBeenCalledTimes(1);
      expect(logger.debug).toHaveBeenCalledWith(
        "Received SIGTERM. Shutting down gracefully...",
      );
      expect(logger.debug).not.toHaveBeenCalledWith(
        "Received SIGINT. Shutting down gracefully...",
      );
    });

    it("installs one handler per signal, even when runCli runs twice", async () => {
      await runWithServer();
      await runCli();

      expect(listenerCount("SIGINT")).toBe(1);
      expect(listenerCount("SIGTERM")).toBe(1);
    });

    it("removes the handler for both signals when a command finishes", async () => {
      await runWithServer();
      expect(listenerCount("SIGINT")).toBe(1);
      expect(listenerCount("SIGTERM")).toBe(1);

      setActiveAppServer(null);
      await cleanupCliCommand();

      expect(listenerCount("SIGINT")).toBe(0);
      expect(listenerCount("SIGTERM")).toBe(0);
    });
  });
});
