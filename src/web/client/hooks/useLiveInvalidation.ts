/**
 * App-wide live cache updates driven by server events.
 *
 * Mounted once in the app shell so every view stays current without a manual
 * refresh, regardless of which page is open:
 * - `JOB_PROGRESS` fires once per scraped page and carries the updated job, so
 *   it writes that job straight into the cached job list (Jobs queue, Overview
 *   active jobs, sidebar active-job badge) without a refetch. Progress for a
 *   job the cache does not hold yet falls back to the debounced refetch.
 * - `JOB_STATUS_CHANGE` and `JOB_LIST_CHANGE` refresh the job list after a
 *   short debounce.
 * - `LIBRARY_CHANGE` — emitted when a version's status or content changes —
 *   refreshes the library list, the system-health snapshot whose totals depend
 *   on the corpus (Overview KPIs, Libraries table, sidebar counts/footer), and
 *   the Overview activity chart, after the same debounce.
 */
import { useCallback, useEffect, useRef } from "react";
import { type EventPayloads, EventType } from "../../../events/types";
import type { PipelineJob } from "../../../pipeline/types";
import { useEventsSubscription } from "../api/hooks";
import { trpc } from "../api/trpc";

/** Stable subscription filter — module-level so its identity never changes across renders. */
const LIVE_EVENTS_INPUT = {
  events: [
    EventType.JOB_STATUS_CHANGE,
    EventType.JOB_PROGRESS,
    EventType.JOB_LIST_CHANGE,
    EventType.LIBRARY_CHANGE,
  ],
};

const DEBOUNCE_MS = 250;

/**
 * Replaces one job in a cached `getJobs` result.
 *
 * @param current - The cached job list, or `undefined` when nothing is cached.
 * @param job - The updated job.
 * @returns `current` itself when it holds no job with `job.id`; otherwise a new
 *   object whose `jobs` array has that job replaced, in the same position.
 */
export function replaceJob(
  current: { jobs: PipelineJob[] } | undefined,
  job: PipelineJob,
): { jobs: PipelineJob[] } | undefined {
  if (!current?.jobs.some((j) => j.id === job.id)) return current;
  return { jobs: current.jobs.map((j) => (j.id === job.id ? job : j)) };
}

/**
 * Subscribes to pipeline/library events and updates or invalidates the
 * affected queries. Call once, high in the tree (see `App.tsx` `Shell`).
 */
export function useLiveInvalidation(): void {
  const utils = trpc.useUtils();

  const jobsTimer = useRef<number | null>(null);
  const libraryTimer = useRef<number | null>(null);

  const onEvent = useCallback(
    (event: { type: string; payload: unknown }) => {
      if (event.type === EventType.JOB_PROGRESS) {
        const { job } = event.payload as EventPayloads[EventType.JOB_PROGRESS];
        const cached = utils.getJobs.getData(undefined);
        if (cached?.jobs.some((j) => j.id === job.id)) {
          utils.getJobs.setData(undefined, (current) => replaceJob(current, job));
          return;
        }
        // Unknown job (for example one started while the socket was
        // disconnected): fall through to the debounced refetch below.
      }
      if (event.type === EventType.LIBRARY_CHANGE) {
        if (libraryTimer.current != null) return;
        libraryTimer.current = window.setTimeout(() => {
          libraryTimer.current = null;
          utils.listLibraries.invalidate();
          utils.getSystemHealth.invalidate();
          utils.getActivityHistory.invalidate();
        }, DEBOUNCE_MS);
        return;
      }
      // Every other subscribed event is job-related.
      if (jobsTimer.current != null) return;
      jobsTimer.current = window.setTimeout(() => {
        jobsTimer.current = null;
        utils.getJobs.invalidate();
      }, DEBOUNCE_MS);
    },
    [utils],
  );

  useEffect(
    () => () => {
      if (jobsTimer.current != null) window.clearTimeout(jobsTimer.current);
      if (libraryTimer.current != null) window.clearTimeout(libraryTimer.current);
    },
    [],
  );

  useEventsSubscription(LIVE_EVENTS_INPUT, onEvent);
}
