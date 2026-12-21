import { defineConfig } from "vitest/config";
import { randomUUID } from 'crypto';
import os from 'os';
import path from 'path';
import fs from 'fs';
import packageJson from "./package.json";

// A directory named afresh for each test run and never created, so no leftover
// file can be waiting at a path inside it.
const missingTestDir = path.join(os.tmpdir(), `docs-mcp-server-tests-${randomUUID()}`);

export default defineConfig({
  plugins: [
    // Plugin to preserve shebang in the built file
    {
      name: 'preserve-shebang',
      generateBundle(options, bundle) {
        const indexBundle = bundle['index.js'];
        if (indexBundle && indexBundle.type === 'chunk' && indexBundle.code) {
          // Add shebang to the beginning of the file
          indexBundle.code = '#!/usr/bin/env node\n' + indexBundle.code;
        }
      },
      writeBundle(options) {
        // Make the index.js file executable after writing
        const indexPath = path.join(options.dir || 'dist', 'index.js');
        if (fs.existsSync(indexPath)) {
          fs.chmodSync(indexPath, 0o755);
        }
      }
    }
  ],
  define: {
    // Inject environment variables at build time - MUST be set during CI/CD
    '__POSTHOG_API_KEY__': JSON.stringify(process.env.POSTHOG_API_KEY || ''),
    '__APP_VERSION__': JSON.stringify(process.env.APP_VERSION || packageJson.version),
  },
  resolve: {
    // Keep existing resolve extensions
    extensions: [".ts", ".tsx", ".js", ".jsx", ".json"],
  },
  optimizeDeps: {
    force: true
  },
  build: {
    outDir: 'dist', // Output directory
    sourcemap: true, // Generate sourcemaps
    emptyOutDir: true, // Clean the output directory before build (replaces tsup clean:true)
    lib: {
      // Define entry points using path.resolve for robustness
      entry: {
        index: path.resolve(__dirname, 'src/index.ts'),
      },
      formats: ['es'], // Output ESM format only
      // Output filename will be based on the entry key (index.js)
      // fileName: (format, entryName) => `${entryName}.js`,
    },
    rollupOptions: {
      // Externalize dependencies and node built-ins
      external: [
        /^node:/, // Externalize all node built-ins (e.g., 'node:fs', 'node:path')
        ...Object.keys(packageJson.dependencies || {}),
        // Explicitly externalize potentially problematic packages if needed
        'fingerprint-generator',
        'header-generator',
        'better-sqlite3', // Often needs to be external due to native bindings
        'playwright', // Playwright should definitely be external
        'sqlite-vec', // Likely involves native bindings
      ],
      
      output: {
        // Optional: Configure output further if needed
        // preserveModules: true, // Uncomment if you need to preserve source file structure
        // entryFileNames: '[name].js', // Adjust naming if needed
      },
    },
    // The oldest Node.js in package.json's `engines`, whatever Node runs the
    // build (the release job builds on Node 26).
    target: 'node22',
    ssr: true, // Explicitly mark this as an SSR/Node build
  },
  test: {
    globals: true,
    environment: "node",
    testTimeout: 30000, // 30 seconds for network operations
    // Every test file runs in a fresh child process. The browser suites count
    // the Chromium processes this process launched (`chromiumPids`), which
    // only works while no other file shares it.
    pool: "forks",
    isolate: true,
    // Include both unit tests and e2e tests
    include: [
      "src/**/*.test.ts",
      "src/**/*.test.tsx",
      "test/**/*.test.ts",
      // The search-eval tooling under tests/ (plural) ships its own logic —
      // the baseline comparator, the metric aggregator — which is worth
      // covering even though the benchmark itself is run by hand.
      "tests/**/*.test.ts",
      "scripts/**/*.test.ts",
    ],
    // Exclude live e2e tests by default (they can be run manually)
    exclude: ["test/**/*-live-e2e.test.ts"],
    // Builds the web UI once when it is missing; the E2E suites load its shell.
    globalSetup: ["test/global-setup.ts"],
    // Use the e2e setup which includes both logger mock and mock server
    setupFiles: ["test/setup-env.ts", "test/setup-e2e.ts"],
    // Suppress stdout/stderr from passing tests. Failed tests still show
    // their output so debugging information is preserved. Set
    // ENABLE_TEST_LOGS=1 (or pass --silent=false) to surface logs for all tests.
    silent: process.env.ENABLE_TEST_LOGS === "1" ? false : "passed-only",
    env: {
      // Silence dotenv v17 "injected env" banners during test runs.
      DOTENV_CONFIG_QUIET: "true",
      // Without an explicit path, loadConfig() reads the developer's own system
      // config.yaml and writes defaults back into it. An explicit path is
      // read-only, and this one never exists. loadConfig() in tests (and in the
      // CLIs the E2E suites spawn, which inherit the variable) therefore starts
      // from the built-in defaults unless a test passes a config of its own.
      DOCS_MCP_CONFIG: path.join(missingTestDir, "no-config.yaml"),
      // `import "dotenv/config"` in the CLI reads `.env` from its working
      // directory, which for a spawned CLI is the checkout. A developer's
      // `OPENAI_API_KEY` there would turn embeddings on and send requests to
      // OpenAI that no MSW handler sees. Pointing dotenv at a file that never
      // exists keeps every test process and spawned CLI off `.env`. Suites that
      // need it call dotenv's `config()`, which ignores this variable.
      DOTENV_CONFIG_PATH: path.join(missingTestDir, "no.env"),
    },
  },
});
