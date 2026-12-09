/**
 * App-wide live cache invalidation driven by server events.
 *
 * Mounted once in the app shell so every view stays current without a manual
 * refresh, regardless of which page is open: job events refresh the job list
 * (Jobs queue, Overview active jobs, sidebar active-job badge), while
 * `LIBRARY_CHANGE` — emitted when a version's status or content changes —
 * refreshes the library list, the system-health snapshot whose totals depend
 * on the corpus (Overview KPIs, Libraries table, sidebar counts/footer), and
 * the Overview activity chart.
 *
 * The timing rules live in `liveInvalidationScheduler.ts`: `JOB_PROGRESS`
 * fires once per scraped page, so it refreshes the job list less often than
 * status and list changes do.
 */
import { useCallback, useEffect, useRef } from "react";
import { EventType } from "../../../events/types";
import { useEventsSubscription } from "../api/hooks";
import { trpc } from "../api/trpc";
import {
  createLiveInvalidationScheduler,
  type LiveInvalidationScheduler,
} from "./liveInvalidationScheduler";

/** Stable subscription filter — module-level so its identity never changes across renders. */
const LIVE_EVENTS_INPUT = {
  events: [
    EventType.JOB_STATUS_CHANGE,
    EventType.JOB_PROGRESS,
    EventType.JOB_LIST_CHANGE,
    EventType.LIBRARY_CHANGE,
  ],
};

/**
 * Subscribes to pipeline/library events and invalidates the affected queries.
 * Call once, high in the tree (see `App.tsx` `Shell`).
 */
export function useLiveInvalidation(): void {
  const utils = trpc.useUtils();
  const scheduler = useRef<LiveInvalidationScheduler | null>(null);

  useEffect(() => {
    const created = createLiveInvalidationScheduler({
      invalidateJobs: () => {
        utils.getJobs.invalidate();
      },
      invalidateLibraries: () => {
        utils.listLibraries.invalidate();
        utils.getSystemHealth.invalidate();
        utils.getActivityHistory.invalidate();
      },
    });
    scheduler.current = created;
    return () => {
      created.dispose();
      if (scheduler.current === created) scheduler.current = null;
    };
  }, [utils]);

  const onEvent = useCallback((event: { type: string; payload: unknown }) => {
    scheduler.current?.handle(event.type);
  }, []);

  useEventsSubscription(LIVE_EVENTS_INPUT, onEvent);
}
