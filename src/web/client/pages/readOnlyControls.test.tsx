/**
 * Read-only mode in the web interface: the pages leave out every control that
 * would ask the server for a write, which a read-only server refuses.
 */
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { PipelineJobStatus } from "../../../pipeline/types";
import { type LibrarySummary, VersionStatus } from "../../../store/types";
import { Topbar } from "../components/Topbar";
import Jobs from "./Jobs";
import Libraries from "./Libraries";
import LibraryDetail from "./LibraryDetail";
import { ScrapeConfigPanel } from "./library-detail/ScrapeConfigPanel";

const state = vi.hoisted(() => ({ readOnly: false }));

const LIBRARY: LibrarySummary = {
  library: "react",
  versions: [
    {
      id: 1,
      ref: { library: "react", version: "18.0.0" },
      status: VersionStatus.COMPLETED,
      counts: { documents: 3, uniqueUrls: 2 },
      indexedAt: "2026-01-01T00:00:00.000Z",
      sourceUrl: "https://react.dev",
    },
  ],
};

function job(id: string, status: PipelineJobStatus) {
  return {
    id,
    library: "react",
    version: "18.0.0",
    status,
    progress: null,
    error: null,
    errorMessage: status === PipelineJobStatus.FAILED ? "boom" : null,
    createdAt: new Date(0),
    startedAt: new Date(0),
    finishedAt: status === PipelineJobStatus.QUEUED ? null : new Date(0),
    sourceUrl: "https://react.dev",
    scraperOptions: null,
  };
}

vi.mock("../api/hooks", () => {
  const mutation = () => ({ mutate: vi.fn(), mutateAsync: vi.fn(), isPending: false });
  const loading = () => ({ data: undefined, isLoading: true, isError: false });
  return {
    useSystemHealth: () => ({
      data: { readOnly: state.readOnly, worker: { mode: "embedded", maxConcurrency: 1 } },
    }),
    useListLibraries: () => ({ data: [LIBRARY], isLoading: false, isError: false }),
    useGetJobs: () => ({
      data: {
        jobs: [
          job("running", PipelineJobStatus.RUNNING),
          job("queued", PipelineJobStatus.QUEUED),
          job("failed", PipelineJobStatus.FAILED),
          job("done", PipelineJobStatus.COMPLETED),
        ],
      },
      isLoading: false,
      isError: false,
    }),
    useGetScraperOptions: loading,
    useEnqueueScrapeJob: mutation,
    useEnqueueRefreshJob: mutation,
    useCancelJob: mutation,
    useClearCompletedJobs: mutation,
    useRemoveVersion: mutation,
    useRemoveLibrary: mutation,
    useRenameLibrary: mutation,
  };
});
vi.mock("../api/trpc", () => ({ trpc: { useUtils: () => ({}) } }));
vi.mock("../components/AddEditDocumentationDrawer", () => ({
  useDocumentationDrawer: () => ({ open: vi.fn() }),
}));
vi.mock("../components/Toast", () => ({ useToast: () => ({}) }));
vi.mock("../components/ConfirmDialog", () => ({ useConfirm: () => vi.fn() }));
// Parts with state or data of their own, not part of this test
vi.mock("../components/ThemeToggle", () => ({ ThemeToggle: () => null }));
vi.mock("./library-detail/ChunkExplorer", () => ({ ChunkExplorer: () => null }));
vi.mock("./library-detail/ContentTypesPanel", () => ({ ContentTypesPanel: () => null }));

/** Renders `element` at `path`, matched against `route`. */
function render(element: ReactElement, path = "/", route = "*"): string {
  return renderToStaticMarkup(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path={route} element={element} />
      </Routes>
    </MemoryRouter>,
  );
}

/** Each page with the write controls it shows on a writable server. */
const PAGES: Array<[string, () => string, string[]]> = [
  ["topbar", () => render(<Topbar />), ["Add library"]],
  [
    "libraries",
    () => render(<Libraries />, "/libraries"),
    ['title="Refresh"', 'title="Remove"'],
  ],
  [
    "library detail",
    () => render(<LibraryDetail />, "/libraries/react", "/libraries/:library"),
    ["Add version", "Refresh all", "Rename"],
  ],
  [
    "scrape configuration panel",
    () =>
      render(
        <ScrapeConfigPanel
          library="react"
          version={LIBRARY.versions[0]}
          onRemoved={vi.fn()}
        />,
      ),
    ["Refresh (incremental)", "Edit &amp; re-index", "Remove version"],
  ],
  [
    "jobs",
    () => render(<Jobs />, "/jobs"),
    ["Cancel", "Retry", "Edit &amp; retry", "Clear completed"],
  ],
];

describe("write controls in the web interface", () => {
  beforeEach(() => {
    state.readOnly = false;
  });

  it.each(PAGES)(
    "are shown on the %s page of a writable server",
    (_name, page, controls) => {
      const html = page();
      for (const control of controls) {
        expect.soft(html, control).toContain(control);
      }
    },
  );

  it.each(PAGES)(
    "are left out on the %s page of a read-only server",
    (_name, page, controls) => {
      state.readOnly = true;
      const html = page();
      for (const control of controls) {
        expect.soft(html, control).not.toContain(control);
      }
    },
  );
});
