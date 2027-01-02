/**
 * Library "avatar" matching the mockup's `.lib-ico`: a two-letter monogram
 * derived from the library name, upgraded to a stored favicon when one is
 * available, or to the site's `/favicon.ico` if the stored icon is absent or fails.
 * The monogram is the always-present fallback.
 */
import { useState } from "react";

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

function originFor(url: string | null | undefined): URL | null {
  if (!url) return null;
  try {
    const source = new URL(url.includes("://") ? url : `https://${url}`);
    return source.protocol === "http:" || source.protocol === "https:" ? source : null;
  } catch {
    return null;
  }
}

/**
 * @example <LibIcon name="react" url="https://react.dev/reference" />
 */
export function LibIcon({ name, url, faviconUrl, big = false, className }: LibIconProps) {
  const source = originFor(url);
  const [failed, setFailed] = useState<string[]>([]);
  const [loaded, setLoaded] = useState<string | null>(null);
  const imageSrc = [faviconUrl, source ? `${source.origin}/favicon.ico` : null].find(
    (candidate): candidate is string => Boolean(candidate && !failed.includes(candidate)),
  );
  const showLoaded = Boolean(imageSrc && loaded === imageSrc);
  const classes = [
    "lib-ico",
    big ? "big" : "",
    showLoaded ? "lib-ico--fav" : "",
    className ?? "",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <div className={classes} data-host={source?.hostname}>
      {imageSrc ? (
        <img
          key={imageSrc}
          src={imageSrc}
          alt=""
          style={{ display: showLoaded ? "block" : "none" }}
          onLoad={() => setLoaded(imageSrc)}
          onError={() => setFailed((previous) => [...previous, imageSrc])}
        />
      ) : null}
      {!showLoaded ? monogramFor(name) : null}
    </div>
  );
}
