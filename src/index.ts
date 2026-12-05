import module from "node:module";

// Source maps for this package's own code. process.setSourceMapsEnabled(true) implies
// { nodeModules: true }, which parses the source map of every dependency as it loads;
// module.setSourceMapsSupport, added in Node 22.14, leaves node_modules out by default.
if (typeof module.setSourceMapsSupport === "function") {
  module.setSourceMapsSupport(true);
} else {
  process.setSourceMapsEnabled(true);
}

import "dotenv/config";
import { sanitizeEnvironment } from "./utils/env";
import { logger } from "./utils/logger";

sanitizeEnvironment();

// Commands that can launch a browser make sure one is installed themselves.
const { runCli } = await import("./cli/main");

// Run the CLI
runCli().catch((error) => {
  logger.error(`🔥 Fatal error in main execution: ${error}`);
  process.exit(1);
});
