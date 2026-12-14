/**
 * Command line of the run comparison: `npm run evaluate:accuracy:compare -- <a/run.json> <b/run.json>`.
 *
 * Lives in its own file because vite-node sets `process.argv[1]` to its own
 * binary path, so a main-guard in `compare-runs.ts` could not tell running
 * from importing.
 */

import { compareRuns, IncomparableRunsError, readArm } from "./compare-runs";

const [first, second] = process.argv.slice(2);
if (!first || !second) {
  console.error("Usage: npm run evaluate:accuracy:compare -- <run-a.json> <run-b.json>");
  process.exit(2);
}

try {
  process.stdout.write(compareRuns(readArm(first), readArm(second)));
} catch (error) {
  console.error(
    `❌ ${error instanceof IncomparableRunsError ? error.message : String(error)}`,
  );
  process.exit(1);
}
