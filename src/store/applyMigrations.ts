import fs from "node:fs";
import path from "node:path";
import type { Database } from "better-sqlite3";
import { logger } from "../utils/logger";
import { getProjectRoot } from "../utils/paths";
import { StoreError } from "./errors";

// Construct the absolute path to the migrations directory using the project root
const MIGRATIONS_DIR = path.join(getProjectRoot(), "db", "migrations");
const MIGRATIONS_TABLE = "_schema_migrations";
const MIGRATION_STEP_MARKER = /^\s*--\s*@migration-step\s+(.+?)\s*$/;
const VECTOR_PARTITION_MIGRATION = "014-rebuild-vector-partition-keys.sql";
const DEFAULT_VECTOR_DIMENSION = 1536;
const VECTOR_DIMENSION_TOKEN = "__DOCUMENTS_VEC_DIMENSION__";
const WAL_SIZE_LIMIT_BYTES = 64 * 1024 * 1024;

interface MigrationStep {
  label: string;
  sql: string;
}

/**
 * Splits migration SQL into executable blocks using full-line migration markers.
 * SQL before the first marker is treated as an implicit prepare block, and SQL
 * without markers is treated as a single migration block.
 *
 * @param sql The migration SQL file contents.
 * @returns Executable migration steps in source order.
 */
export function parseMigrationSteps(sql: string): MigrationStep[] {
  const lines = sql.split(/\r?\n/);
  const steps: MigrationStep[] = [];
  let currentLabel = "prepare";
  let currentLines: string[] = [];
  let hasMarkers = false;

  const pushCurrentStep = () => {
    const currentSql = currentLines.join("\n").trim();
    if (hasExecutableSql(currentSql)) {
      steps.push({
        label: hasMarkers ? currentLabel : "migration",
        sql: currentSql,
      });
    }
    currentLines = [];
  };

  for (const line of lines) {
    const marker = line.match(MIGRATION_STEP_MARKER);
    if (marker) {
      hasMarkers = true;
      pushCurrentStep();
      currentLabel = marker[1].trim();
      continue;
    }

    currentLines.push(line);
  }

  pushCurrentStep();

  return steps;
}

function hasExecutableSql(sql: string): boolean {
  return sql
    .split(/\r?\n/)
    .some((line) => line.trim() !== "" && !line.trim().startsWith("--"));
}

export function formatDuration(ms: number): string {
  // Round to tenths first, so 59.96s reads "1m 00.0s", not "60.0s" or "0m 60.0s".
  const tenths = Math.round(ms / 100);
  if (tenths < 600) {
    return `${(tenths / 10).toFixed(1)}s`;
  }

  const minutes = Math.floor(tenths / 600);
  const seconds = ((tenths % 600) / 10).toFixed(1).padStart(4, "0");
  return `${minutes}m ${seconds}s`;
}

/**
 * Ensures the migration tracking table exists in the database.
 * @param db The database instance.
 */
function ensureMigrationsTable(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ${MIGRATIONS_TABLE} (
      id TEXT PRIMARY KEY,
      applied_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
  `);
}

/**
 * Retrieves the set of already applied migration IDs (filenames) from the tracking table.
 * @param db The database instance.
 * @returns A Set containing the IDs of applied migrations.
 */
function getAppliedMigrations(db: Database): Set<string> {
  const stmt = db.prepare(`SELECT id FROM ${MIGRATIONS_TABLE}`);
  const rows = stmt.all() as Array<{ id: string }>;
  return new Set(rows.map((row) => row.id));
}

function executeMigrationSql(
  db: Database,
  filename: string,
  sql: string,
  migrationIndex: number,
  migrationTotal: number,
): void {
  const steps = parseMigrationSteps(sql);
  const migrationStartedAt = Date.now();

  logger.info(`🔄 Applying migration ${migrationIndex}/${migrationTotal} ${filename}`);

  try {
    if (steps.length === 0) {
      logger.info("  . no executable SQL (0.0s)");
    }

    for (const step of steps) {
      const stepStartedAt = Date.now();
      db.exec(step.sql);
      logger.info(`  . ${step.label} (${formatDuration(Date.now() - stepStartedAt)})`);
    }

    logger.info(
      `✅ Completed migration ${migrationIndex}/${migrationTotal} ${filename} in ${formatDuration(
        Date.now() - migrationStartedAt,
      )}`,
    );
  } catch (error) {
    logger.error(
      `❌ Failed migration ${migrationIndex}/${migrationTotal} ${filename} after ${formatDuration(
        Date.now() - migrationStartedAt,
      )}`,
    );
    throw error;
  }
}

function getCurrentVectorDimension(db: Database): number {
  const row = db
    .prepare(
      "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'documents_vec';",
    )
    .get() as { sql: string } | undefined;
  const match = row?.sql.match(/embedding\s+FLOAT\s*\[\s*(\d+)\s*]/i);
  const dimension = match ? Number(match[1]) : DEFAULT_VECTOR_DIMENSION;

  if (!Number.isInteger(dimension) || dimension < 1) {
    throw new StoreError(
      `Invalid documents_vec embedding dimension in schema: ${row?.sql ?? "missing"}`,
    );
  }

  return dimension;
}

function prepareMigrationSql(db: Database, filename: string, sql: string): string {
  if (filename !== VECTOR_PARTITION_MIGRATION) {
    return sql;
  }

  return sql.replaceAll(VECTOR_DIMENSION_TOKEN, String(getCurrentVectorDimension(db)));
}

/**
 * Lists the migration files in the order they apply.
 * @returns The migration filenames, sorted by their numeric prefix.
 */
function listMigrationFiles(): string[] {
  if (!fs.existsSync(MIGRATIONS_DIR)) {
    throw new StoreError("Migrations directory not found");
  }
  return fs
    .readdirSync(MIGRATIONS_DIR)
    .filter((file) => file.endsWith(".sql"))
    .sort(); // Sort alphabetically, relying on naming convention (001-, 002-)
}

/**
 * Checks, without writing, that every migration has been applied. A read-only
 * server uses this instead of {@link applyMigrations}, since it cannot migrate
 * the store itself.
 *
 * @param db The better-sqlite3 database instance, which may be read-only.
 * @throws {StoreError} If the store has no migration table or a migration is pending.
 */
export function assertMigrationsApplied(db: Database): void {
  const startHint =
    "Start the worker or a server without read-only mode once to migrate it, then restart this one.";
  const hasTable = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(MIGRATIONS_TABLE);
  if (!hasTable) {
    throw new StoreError(`The store has not been initialized yet. ${startHint}`);
  }

  const applied = getAppliedMigrations(db);
  const pending = listMigrationFiles().filter((filename) => !applied.has(filename));
  if (pending.length > 0) {
    throw new StoreError(
      `The store has ${pending.length} pending migration(s) (${pending.join(", ")}), ` +
        `which a read-only server cannot apply. ${startHint}`,
    );
  }
}

/**
 * Applies pending database migrations found in the migrations directory.
 * Migrations are expected to be .sql files with sequential prefixes (e.g., 001-, 002-).
 * It tracks applied migrations in the _schema_migrations table.
 *
 * @param db The better-sqlite3 database instance.
 * @param options Optional runtime configuration.
 * @throws {StoreError} If any migration fails.
 */
export async function applyMigrations(
  db: Database,
  options?: {
    maxRetries?: number;
    retryDelayMs?: number;
  },
): Promise<void> {
  const maxRetries = options?.maxRetries ?? 5;
  const retryDelayMs = options?.retryDelayMs ?? 300;
  // Keep journaling enabled so schema migrations can roll back if any DDL step fails.
  try {
    db.pragma("synchronous = NORMAL");
    db.pragma("mmap_size = 268435456"); // 256MB memory mapping
    db.pragma("cache_size = -64000"); // 64MB cache (default is ~2MB)
    // temp_store stays at SQLite's file default: the VACUUM below copies the
    // whole store into temp storage, which in memory exhausts RAM on large stores.
    logger.debug("Applied safe migration pragmas");
  } catch (_error) {
    logger.warn("⚠️  Could not apply all migration pragmas");
  }

  const overallTransaction = db.transaction(() => {
    logger.debug("Checking database migrations...");
    ensureMigrationsTable(db);
    const appliedMigrations = getAppliedMigrations(db);
    const migrationFiles = listMigrationFiles();

    const pendingMigrations = migrationFiles.filter(
      (filename) => !appliedMigrations.has(filename),
    );

    if (pendingMigrations.length > 0) {
      logger.info(`🔄 Applying ${pendingMigrations.length} database migration(s)...`);
    }

    let appliedCount = 0;
    for (const [index, filename] of pendingMigrations.entries()) {
      const filePath = path.join(MIGRATIONS_DIR, filename);
      const sql = prepareMigrationSql(db, filename, fs.readFileSync(filePath, "utf8"));

      // Execute migration and record it directly within the overall transaction.
      // executeMigrationSql() already logs progress and failure with timing info,
      // so avoid re-logging the same event here.
      try {
        executeMigrationSql(db, filename, sql, index + 1, pendingMigrations.length);
        const insertStmt = db.prepare(`INSERT INTO ${MIGRATIONS_TABLE} (id) VALUES (?)`);
        insertStmt.run(filename);
        appliedCount++;
      } catch (error) {
        // Re-throw to ensure the overall transaction rolls back
        throw new StoreError(`Migration failed: ${filename}`, error);
      }
    }

    if (appliedCount > 0) {
      logger.info(`✅ Successfully applied ${appliedCount} migration(s)`);
    } else {
      logger.debug("Database schema is up to date");
    }

    // Return the count of applied migrations so we know if VACUUM is needed
    return appliedCount;
  });

  let retries = 0;
  let appliedMigrationsCount = 0;

  while (true) {
    try {
      // Start a single IMMEDIATE transaction for the entire migration process
      appliedMigrationsCount = overallTransaction.immediate(); // Execute the encompassing transaction
      logger.debug("Database migrations completed successfully");

      // Only run VACUUM if migrations were actually applied
      if (appliedMigrationsCount > 0) {
        try {
          logger.debug(
            `Running VACUUM after applying ${appliedMigrationsCount} migration(s)...`,
          );
          db.exec("VACUUM");
          logger.debug("Database vacuum completed successfully");
        } catch (error) {
          logger.warn(`⚠️  Could not vacuum database after migrations: ${error}`);
          // Don't fail the migration process if vacuum fails
        }
      } else {
        logger.debug("Skipping VACUUM - no migrations were applied");
      }

      break; // Success
    } catch (error) {
      // biome-ignore lint/suspicious/noExplicitAny: error can be any
      if ((error as any)?.code === "SQLITE_BUSY" && retries < maxRetries) {
        retries++;
        logger.warn(
          `⚠️  Migrations busy (SQLITE_BUSY), retrying attempt ${retries}/${maxRetries} in ${retryDelayMs}ms...`,
        );
        await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
      } else {
        // biome-ignore lint/suspicious/noExplicitAny: error can be any
        if ((error as any)?.code === "SQLITE_BUSY") {
          logger.error(
            `❌ Migrations still busy after ${maxRetries} retries. Giving up: ${error}`,
          );
        }
        // Ensure StoreError is thrown for consistent handling
        if (error instanceof StoreError) {
          throw error;
        }
        throw new StoreError("Failed during migration process", error);
      }
    }
  }

  // Configure production-ready settings after migrations
  try {
    // Enable WAL mode for better concurrency (allows readers while writing)
    db.pragma("journal_mode = WAL");

    // Configure WAL autocheckpoint to prevent unbounded growth
    db.pragma("wal_autocheckpoint = 1000"); // Checkpoint every 1000 pages (~4MB)

    // SQLite reuses the WAL file after a checkpoint but never shrinks it, so one
    // large write (a bulk scrape, a migration, VACUUM) would leave it at its peak
    // size until the last connection closes. Trim it back once the WAL resets.
    db.pragma(`journal_size_limit = ${WAL_SIZE_LIMIT_BYTES}`);

    // Set busy timeout for better handling of concurrent access
    db.pragma("busy_timeout = 30000"); // 30 seconds

    // Enable foreign key constraints for data integrity
    db.pragma("foreign_keys = ON");

    // Set synchronous to NORMAL for good balance of safety and performance
    db.pragma("synchronous = NORMAL");

    logger.debug(
      "Applied production database configuration (WAL mode, autocheckpoint, WAL size limit, foreign keys, busy timeout)",
    );
  } catch (_error) {
    logger.warn("⚠️  Could not apply all production database settings");
  }
}
