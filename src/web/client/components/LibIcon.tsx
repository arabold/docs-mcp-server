/**
 * Library "avatar" matching the mockup's `.lib-ico`: a two-letter monogram
 * derived from the library name, upgraded to a stored favicon when one is
 * available, or to the site's `/favicon.ico` when the scrape has not stored
 * one yet. The monogram is the always-present fallback.
 */
import { useMemo, useState } from "react";

export interface LibIconProps {
  /** Library name, used to derive the two-letter monogram (e.g. "react" -> "Re"). */
  name: string;
  /** Source URL or hostname to try a favicon for. Omit to always show the monogram. */
  url?: string | null;
  /** Favicon stored at scrape time. Preferred over guessing `/favicon.ico`. */
  faviconUrl?: string | null;
  /** Larger `.lib-ico.big` variant (library detail header). */
  big?: boolean;
  className?: string;
}

function monogramFor(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) return "?";
  return (trimmed[0]?.toUpperCase() ?? "?") + (trimmed[1]?.toLowerCase() ?? "");
}

function hostFor(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    return new URL(url.includes("://") ? url : `https://${url}`).hostname;
  } catch {
    return null;
  }
}

/**
 * @example <LibIcon name="react" url="https://react.dev/reference" />
 */
export function LibIcon({ name, url, faviconUrl, big = false, className }: LibIconProps) {
  const host = useMemo(() => hostFor(url), [url]);
  const imageSrc = faviconUrl || (host ? `https://${host}/favicon.ico` : null);
  const [state, setState] = useState<"loading" | "loaded" | "failed">("loading");

  const showImage = imageSrc !== null && state !== "failed";
  const classes = [
    "lib-ico",
    big ? "big" : "",
    state === "loaded" ? "lib-ico--fav" : "",
    className ?? "",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <div className={classes} data-host={host ?? undefined}>
      {showImage ? (
        <img
          src={imageSrc ?? undefined}
          alt=""
          style={{ display: state === "loaded" ? "block" : "none" }}
          onLoad={() => setState("loaded")}
          onError={() => setState("failed")}
        />
      ) : null}
      {state !== "loaded" ? monogramFor(name) : null}
    </div>
  );
}
