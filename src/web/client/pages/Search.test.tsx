// @vitest-environment jsdom
/**
 * Search playground: a keyword-only fallback warning from search_docs is
 * shown above the returned results.
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Search from "./Search";

const state = vi.hoisted(() => ({
  data: {
    results: [
      {
        url: "https://example.com/hooks",
        content: "# Hooks\n\nuseEffect runs after render.",
        score: 0.8,
      },
    ],
    warning:
      "Keyword-only results: the embedding provider is rate limiting requests (try again in 20 seconds).",
  },
}));

vi.mock("../api/hooks", () => ({
  useListLibraries: () => ({
    data: [
      {
        library: "react",
        versions: [
          {
            id: 1,
            ref: { library: "react", version: "1.0.0" },
            status: "completed",
            counts: { documents: 1, uniqueUrls: 1 },
            indexedAt: null,
            sourceUrl: null,
          },
        ],
      },
    ],
  }),
  useSearch: () => ({
    data: state.data,
    isLoading: false,
    isError: false,
    error: null,
  }),
}));

function inputValue(element: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    "value",
  )?.set;
  setter?.call(element, value);
  element.dispatchEvent(new Event("input", { bubbles: true }));
}

function selectValue(element: HTMLSelectElement, value: string): void {
  element.value = value;
  element.dispatchEvent(new Event("change", { bubbles: true }));
}

describe("Search page warning", () => {
  let container: HTMLDivElement;
  let root: Root;
  const previousFlag = (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean })
    .IS_REACT_ACT_ENVIRONMENT;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
      true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
      previousFlag;
  });

  it("shows the keyword-only notice above the results", async () => {
    await act(async () => root.render(<Search />));
    const input = container.querySelector("input");
    const library = container.querySelector("select");
    const button = container.querySelector("button");
    if (!input || !library || !button) {
      throw new Error("Search form controls were not rendered");
    }

    await act(async () => {
      inputValue(input, "hooks lifecycle");
      selectValue(library, "react");
    });
    await act(async () => {
      button.click();
    });

    const warning = container.querySelector(".note--warn");
    expect(warning?.textContent).toContain(
      "Keyword-only results: the embedding provider is rate limiting requests (try again in 20 seconds).",
    );
    expect(container.textContent).toContain("https://example.com/hooks");
  });
});
