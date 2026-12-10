import { describe, expect, it } from "vitest";
import { type PipelineJob, PipelineJobStatus } from "../../../pipeline/types";
import { replaceJob } from "./useLiveInvalidation";

function makeJob(id: string, overrides: Partial<PipelineJob> = {}): PipelineJob {
  return {
    id,
    library: "lib",
    version: null,
    status: PipelineJobStatus.RUNNING,
    progress: null,
    error: null,
    createdAt: new Date(0),
    startedAt: null,
    finishedAt: null,
    sourceUrl: null,
    scraperOptions: null,
    ...overrides,
  };
}

describe("replaceJob", () => {
  it("replaces the matching job and keeps the order and the other jobs", () => {
    const a = makeJob("a");
    const b = makeJob("b");
    const c = makeJob("c");
    const current = { jobs: [a, b, c] };
    const updated = makeJob("b", { progressPages: 5 });

    const result = replaceJob(current, updated);

    expect(result).not.toBe(current);
    expect(result?.jobs).toEqual([a, updated, c]);
    expect(result?.jobs[0]).toBe(a);
    expect(result?.jobs[1]).toBe(updated);
    expect(result?.jobs[2]).toBe(c);
    expect(current.jobs[1]).toBe(b);
  });

  it("returns current unchanged for an unknown id", () => {
    const current = { jobs: [makeJob("a")] };

    expect(replaceJob(current, makeJob("x"))).toBe(current);
  });

  it("returns undefined when nothing is cached", () => {
    expect(replaceJob(undefined, makeJob("a"))).toBeUndefined();
  });
});
