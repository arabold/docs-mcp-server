import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventType } from "../../../events/types";
import {
  createLiveInvalidationScheduler,
  type LiveInvalidationScheduler,
} from "./liveInvalidationScheduler";

describe("createLiveInvalidationScheduler", () => {
  let invalidateJobs: ReturnType<typeof vi.fn<() => void>>;
  let invalidateLibraries: ReturnType<typeof vi.fn<() => void>>;
  let scheduler: LiveInvalidationScheduler;

  beforeEach(() => {
    vi.useFakeTimers();
    invalidateJobs = vi.fn<() => void>();
    invalidateLibraries = vi.fn<() => void>();
    scheduler = createLiveInvalidationScheduler({ invalidateJobs, invalidateLibraries });
  });

  afterEach(() => {
    scheduler.dispose();
    vi.useRealTimers();
  });

  /** Sends `count` events of `type`, evenly spread over `durationMs`. */
  function sendSpread(type: EventType, count: number, durationMs: number): void {
    const step = durationMs / count;
    for (let i = 0; i < count; i++) {
      scheduler.handle(type);
      vi.advanceTimersByTime(step);
    }
  }

  it("refetches the job list at most once for 20 progress events in one second", () => {
    sendSpread(EventType.JOB_PROGRESS, 20, 1000);

    expect(invalidateJobs.mock.calls.length).toBeLessThanOrEqual(1);
  });

  it("refetches the job list within 250 ms of a status change", () => {
    scheduler.handle(EventType.JOB_STATUS_CHANGE);
    vi.advanceTimersByTime(250);

    expect(invalidateJobs).toHaveBeenCalledTimes(1);
  });

  it("refetches the job list within 250 ms of a list change", () => {
    scheduler.handle(EventType.JOB_LIST_CHANGE);
    vi.advanceTimersByTime(250);

    expect(invalidateJobs).toHaveBeenCalledTimes(1);
  });

  it("folds a pending progress refetch into a status-change refetch", () => {
    scheduler.handle(EventType.JOB_PROGRESS);
    scheduler.handle(EventType.JOB_STATUS_CHANGE);
    vi.advanceTimersByTime(250);
    vi.runAllTimers();

    expect(invalidateJobs).toHaveBeenCalledTimes(1);
  });

  it("still refetches the job list while progress events keep arriving", () => {
    sendSpread(EventType.JOB_PROGRESS, 100, 10_000);

    expect(invalidateJobs.mock.calls.length).toBeGreaterThanOrEqual(4);
  });

  it("refetches the library data once, 250 ms after a burst of library changes", () => {
    sendSpread(EventType.LIBRARY_CHANGE, 5, 200);
    vi.advanceTimersByTime(50);

    expect(invalidateLibraries).toHaveBeenCalledTimes(1);
  });

  it("drops pending refetches when disposed", () => {
    scheduler.handle(EventType.JOB_PROGRESS);
    scheduler.handle(EventType.LIBRARY_CHANGE);
    scheduler.dispose();
    vi.runAllTimers();

    expect(invalidateJobs).not.toHaveBeenCalled();
    expect(invalidateLibraries).not.toHaveBeenCalled();
  });
});
