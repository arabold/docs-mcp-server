/**
 * Timing rules for the app-wide live cache invalidation (`useLiveInvalidation`).
 *
 * Kept free of React so the rules can be tested with fake timers:
 * - `JOB_STATUS_CHANGE` and `JOB_LIST_CHANGE` refresh the job list within
 *   {@link DEBOUNCE_MS}, so state changes show up promptly.
 * - `JOB_PROGRESS` fires once per scraped page; it refreshes the job list at
 *   most once per {@link PROGRESS_REFETCH_MS}. A status or list change that
 *   arrives while a progress refresh is pending pulls it forward, so the two
 *   share one refetch.
 * - `LIBRARY_CHANGE` refreshes the library data within {@link DEBOUNCE_MS}.
 */
import { EventType } from "../../../events/types";

/** Delay before a status, list or library change refreshes its queries. */
export const DEBOUNCE_MS = 250;

/**
 * Longest delay before progress events refresh the job list. The job list
 * shows page counts; refreshing them every two seconds still reads as live,
 * and keeps a fast crawl to one refetch every two seconds instead of four
 * per second.
 */
export const PROGRESS_REFETCH_MS = 2000;

/** The cache invalidations the scheduler triggers. */
export interface LiveInvalidationActions {
  /** Refreshes the job list (`getJobs`). */
  invalidateJobs(): void;
  /** Refreshes the library list, system health and activity history. */
  invalidateLibraries(): void;
}

/** Turns server events into delayed, coalesced cache invalidations. */
export interface LiveInvalidationScheduler {
  /** Schedules the invalidation for one server event, by its type. */
  handle(eventType: string): void;
  /** Cancels every pending invalidation. Call on unmount. */
  dispose(): void;
}

type Timer = ReturnType<typeof globalThis.setTimeout>;

/**
 * Creates a scheduler that coalesces server events into cache invalidations.
 *
 * @param actions - The invalidations to run when a timer fires.
 * @returns The scheduler; call `dispose()` when it is no longer needed.
 */
export function createLiveInvalidationScheduler(
  actions: LiveInvalidationActions,
): LiveInvalidationScheduler {
  let jobsTimer: Timer | null = null;
  let jobsDueAt = 0;
  let libraryTimer: Timer | null = null;

  function scheduleJobs(delayMs: number): void {
    const dueAt = Date.now() + delayMs;
    // A pending refetch that fires no later already covers this event.
    if (jobsTimer != null) {
      if (jobsDueAt <= dueAt) return;
      globalThis.clearTimeout(jobsTimer);
    }
    jobsDueAt = dueAt;
    jobsTimer = globalThis.setTimeout(() => {
      jobsTimer = null;
      actions.invalidateJobs();
    }, delayMs);
  }

  return {
    handle(eventType) {
      if (eventType === EventType.LIBRARY_CHANGE) {
        if (libraryTimer != null) return;
        libraryTimer = globalThis.setTimeout(() => {
          libraryTimer = null;
          actions.invalidateLibraries();
        }, DEBOUNCE_MS);
        return;
      }
      // Every other subscribed event is job-related.
      scheduleJobs(
        eventType === EventType.JOB_PROGRESS ? PROGRESS_REFETCH_MS : DEBOUNCE_MS,
      );
    },
    dispose() {
      if (jobsTimer != null) globalThis.clearTimeout(jobsTimer);
      if (libraryTimer != null) globalThis.clearTimeout(libraryTimer);
      jobsTimer = null;
      libraryTimer = null;
    },
  };
}
