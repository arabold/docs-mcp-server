/**
 * Thoroughly removes all types of whitespace characters from both ends of a string.
 * Handles spaces, tabs, line breaks, and carriage returns.
 */
export const fullTrim = (str: string): string => {
  return str.replace(/^[\s\r\n\t]+|[\s\r\n\t]+$/g, "");
};

/**
 * Formats a byte count as a human-readable size string using binary units.
 *
 * @param bytes Number of bytes
 * @returns Formatted size such as `12.4 MB`
 */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) {
    return "0 B";
  }
  if (Math.round(bytes) < 1024) {
    return `${Math.round(bytes)} B`;
  }

  const units = ["KB", "MB", "GB", "TB"] as const;
  let value = bytes / 1024;
  let unitIndex = 0;
  // Compare the value as it will print, so one that rounds up to 1024.0 moves to the next unit.
  while (Number(value.toFixed(1)) >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex++;
  }
  return `${value.toFixed(1)} ${units[unitIndex]}`;
}

/**
 * Escapes text for use in HTML element content or a double-quoted attribute.
 *
 * @param value Text to escape
 * @returns The text with `&`, `<`, `>` and `"` replaced by entities
 */
export function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

/**
 * Escapes text for use as the link text of a Markdown link (`[text](url)`).
 *
 * The backslash is escaped first: escaping only the brackets leaves a title
 * containing `\[` as an attacker-controlled escape that still closes the
 * link-text span, which is the incomplete-sanitization failure this prevents.
 *
 * @param value Text to escape, typically a scraped page title or link label
 * @returns The text with `\`, `[` and `]` backslash-escaped
 */
export function escapeMarkdownLinkText(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll("[", "\\[").replaceAll("]", "\\]");
}
