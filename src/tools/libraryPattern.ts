import { libraryNamesMatch, normalizeLibraryName } from "../store/types";
import { ValidationError } from "./errors";

/**
 * Whether `library` names more than one library, or leaves the choice to the index.
 *
 * @param library The `library` argument of a search, if any.
 * @returns `true` for a comma list, a prefix glob or an omitted library.
 */
export function isLibraryPattern(library: string | undefined): boolean {
  return library === undefined || library.includes(",") || library.trim().endsWith("*");
}

/** Orders library names the way the library lookup compares them. */
function byLookupName(a: string, b: string): number {
  const x = normalizeLibraryName(a);
  const y = normalizeLibraryName(b);
  return x < y ? -1 : x > y ? 1 : 0;
}

/**
 * Resolves the `library` argument of a search to indexed library names.
 *
 * - Omitted: every library.
 * - A name, compared like every library lookup.
 * - A comma-separated list of names and prefix globs, in the order given.
 * - A prefix glob: a name ending in `*` matches the names that start with the
 *   text before it, so `@tanstack/*` matches `@tanstack/query` and `*` matches all.
 *
 * Library names are opaque, so a library whose own name contains a comma or
 * ends in `*` is found by its whole name first. Globs expand in name order.
 *
 * @param library The caller's argument, or `undefined` for every library.
 * @param indexed The names of the indexed libraries.
 * @param toolName The tool to name in a validation error.
 * @returns The matched library names, each once.
 * @throws {ValidationError} When nothing is indexed, or a part matches no library.
 */
export function resolveLibraries(
  library: string | undefined,
  indexed: string[],
  toolName: string,
): string[] {
  const sorted = [...indexed].sort(byLookupName);
  if (library === undefined) {
    if (sorted.length === 0) {
      throw new ValidationError("No libraries are indexed.", toolName);
    }
    return sorted;
  }

  const whole = indexed.find((name) => libraryNamesMatch(name, library));
  if (whole !== undefined) {
    return [whole];
  }

  const parts = library
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part !== "");
  if (parts.length === 0) {
    throw new ValidationError(
      "Library must not be empty. Omit it to search every library.",
      toolName,
    );
  }

  const resolved: string[] = [];
  for (const part of parts) {
    const matches = part.endsWith("*")
      ? sorted.filter((name) =>
          normalizeLibraryName(name).startsWith(normalizeLibraryName(part.slice(0, -1))),
        )
      : indexed.filter((name) => libraryNamesMatch(name, part));
    if (matches.length === 0) {
      throw new ValidationError(`No indexed library matches '${part}'.`, toolName);
    }
    for (const name of matches) {
      if (!resolved.includes(name)) {
        resolved.push(name);
      }
    }
  }
  return resolved;
}
