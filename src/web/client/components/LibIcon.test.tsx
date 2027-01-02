// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LibIcon, type LibIconProps } from "./LibIcon";

describe("LibIcon", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  function render(props: Partial<LibIconProps> = {}) {
    act(() =>
      root.render(<LibIcon name="Docs" url="http://example.com:8080/guide" {...props} />),
    );
  }

  function image(): HTMLImageElement {
    const img = container.querySelector("img");
    if (!img) throw new Error("Expected an icon image");
    return img;
  }

  function event(type: "load" | "error") {
    act(() => {
      image().dispatchEvent(new Event(type));
    });
  }

  it("tries a stored icon that arrives after the origin guess failed", () => {
    render();
    expect(image().src).toBe("http://example.com:8080/favicon.ico");
    event("error");
    expect(container.querySelector("img")).toBeNull();
    expect(container.textContent).toBe("Do");
    render({ faviconUrl: "http://example.com:8080/real.png" });
    expect(image().src).toBe("http://example.com:8080/real.png");
    event("load");
    expect(container.textContent).toBe("");
    expect(image().style.display).toBe("block");
  });

  it("tries the origin when a stored icon fails, then shows the monogram", () => {
    render({ faviconUrl: "https://example.com/old.png" });
    expect(image().src).toBe("https://example.com/old.png");
    event("error");
    expect(image().src).toBe("http://example.com:8080/favicon.ico");
    event("error");
    expect(container.querySelector("img")).toBeNull();
    expect(container.textContent).toBe("Do");
  });

  it("shows a monogram while a replacement icon loads", () => {
    render({ faviconUrl: "https://example.com/old.png" });
    event("load");
    render({ faviconUrl: "https://example.com/new.png" });
    expect(container.textContent).toBe("Do");
    expect(image().style.display).toBe("none");
    event("load");
    expect(container.textContent).toBe("");
  });
});
