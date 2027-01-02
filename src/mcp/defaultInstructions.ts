/**
 * Built-in instructions sent to MCP clients when no instructions are configured.
 * Tool descriptions each explain one tool; this text explains how the tools work
 * together. Every tool named here must be registered in the matching mode, and
 * `server.disabledTools` leaves out the sentences naming a disabled tool.
 */

const INTRO =
  "This server searches up-to-date documentation for libraries and packages. " +
  "When a question depends on a library's API or behavior, search here before answering from memory.";

const SEARCH =
  "- `search_docs` searches one library. Pass `version` when the project uses a specific version; " +
  "without it, the newest indexed version is searched when there is one.";

const DISCOVER =
  "- Library names must match an indexed library. If a search cannot find the library, " +
  "call `list_libraries` for the exact names and versions.";

const FETCH_URL =
  "`fetch_url` is for libraries that are not indexed: read their documentation to answer now.";

const SCRAPE =
  "`scrape_docs` can index a library so later searches find it. " +
  "Indexing runs in the background: check progress with `get_job_info` and search once the job has completed.";

const READ_ONLY = "- This server is read-only and cannot index new documentation.";

/**
 * Builds the built-in instructions for the given mode.
 * @param readOnly Whether the server runs in read-only mode, where indexing tools are not registered.
 * @param disabledTools Names of tools that are not registered; sentences naming them are left out.
 * @returns The instructions text.
 */
export function buildDefaultInstructions(
  readOnly: boolean,
  disabledTools: readonly string[] = [],
): string {
  const enabled = (name: string) => !disabledTools.includes(name);
  const lines = [INTRO, ""];
  if (enabled("search_docs")) {
    lines.push(SEARCH);
  }
  if (enabled("list_libraries")) {
    lines.push(DISCOVER);
  }
  if (!readOnly) {
    const sentences = [
      enabled("fetch_url") ? FETCH_URL : "",
      enabled("scrape_docs") && enabled("get_job_info") ? SCRAPE : "",
    ].filter(Boolean);
    if (sentences.length > 0) {
      lines.push(`- ${sentences.join(" ")}`);
    }
  } else if (enabled("fetch_url")) {
    lines.push(`${READ_ONLY} ${FETCH_URL}`);
  } else {
    lines.push(READ_ONLY);
  }
  return lines.join("\n");
}
