import type { Database as DatabaseType } from "better-sqlite3";
import { escapeLikePattern } from "./documentSearch";
import type {
  ActivityHistory,
  ListVersionChunksOptions,
  ListVersionChunksResult,
  VersionChunkListItem,
  VersionChunkStats,
  VersionComposition,
} from "./types";

/**
 * Lists stored chunks for a resolved version with pagination and an optional
 * case-insensitive content filter. Powers the admin dashboard's chunk explorer.
 *
 * Position (`chunkIndex`/`pageChunkCount`) is computed against all stored chunks
 * of each returned chunk's page (ordered by `sort_order, id`) rather than only
 * the filtered subset, so filtering to a single chunk still reports its true
 * position within its page and stays correct even with non-contiguous
 * `sort_order` values. Token counts are never fabricated: the current schema
 * has no per-chunk token column, so every item's `tokenCount` is `null`.
 *
 * @param db - Open better-sqlite3 database handle.
 * @param versionId - Resolved `versions.id`.
 * @param options - Pagination (`limit`/`offset`) and optional content `filter`.
 * @returns The requested page of chunks plus the total count matching the filter.
 */
export function listVersionChunks(
  db: DatabaseType,
  versionId: number,
  options: ListVersionChunksOptions,
): ListVersionChunksResult {
  const offset = options.offset ?? 0;
  const trimmedFilter = options.filter?.trim();

  const whereParams: (string | number)[] = [versionId];
  let whereClause = "WHERE p.version_id = ?";
  if (trimmedFilter) {
    whereClause += " AND LOWER(d.content) LIKE LOWER(?) ESCAPE '\\'";
    whereParams.push(`%${escapeLikePattern(trimmedFilter)}%`);
  }

  const countStmt = db.prepare(
    `SELECT COUNT(*) as count
     FROM documents d
     JOIN pages p ON d.page_id = p.id
     ${whereClause}`,
  );
  const countRow = countStmt.get(...whereParams) as { count: number };
  const total = countRow.count;

  // Paginate first, then compute each returned chunk's 1-based position and
  // page total from `idx_documents_sort_order(page_id, sort_order)` so content
  // filtering never renumbers chunks and unfiltered queries avoid sorting every
  // chunk's content in a window partition.
  const dataStmt = db.prepare(
    `WITH matched AS (
       SELECT
         d.id,
         d.page_id,
         d.content,
         d.sort_order,
         (d.embedding IS NOT NULL) as has_embedding,
         p.url as url,
         p.content_type as mime_type
       FROM documents d
       JOIN pages p ON d.page_id = p.id
       ${whereClause}
       ORDER BY p.url, d.sort_order, d.id
       LIMIT ? OFFSET ?
     )
     SELECT
       m.id,
       m.content,
       m.has_embedding,
       m.url,
       m.mime_type,
       (
         SELECT COUNT(*)
         FROM documents c
         WHERE c.page_id = m.page_id
           AND (c.sort_order < m.sort_order OR (c.sort_order = m.sort_order AND c.id <= m.id))
       ) as chunk_index,
       (
         SELECT COUNT(*)
         FROM documents c
         WHERE c.page_id = m.page_id
       ) as page_chunk_count
     FROM matched m
     ORDER BY m.url, m.sort_order, m.id`,
  );
  const rows = dataStmt.all(...whereParams, options.limit, offset) as Array<{
    id: number;
    content: string;
    has_embedding: number;
    url: string;
    mime_type: string | null;
    chunk_index: number;
    page_chunk_count: number;
  }>;

  const chunks: VersionChunkListItem[] = rows.map((row) => ({
    id: String(row.id),
    url: row.url,
    content: row.content,
    mimeType: row.mime_type,
    chunkIndex: row.chunk_index,
    pageChunkCount: row.page_chunk_count,
    charCount: row.content.length,
    tokenCount: null,
    hasEmbedding: Boolean(row.has_embedding),
  }));

  return { chunks, total };
}

/**
 * Computes aggregate chunk/page/embedding statistics for a resolved version,
 * for the chunk explorer's header strip.
 *
 * `avgTokensPerChunk` is always `null`: the schema does not persist per-chunk
 * token counts, so it is reported as unavailable rather than fabricated.
 *
 * @param db - Open better-sqlite3 database handle.
 * @param versionId - Resolved `versions.id`.
 * @returns Aggregate chunk, page, and embedding counts.
 */
export function getVersionStats(db: DatabaseType, versionId: number): VersionChunkStats {
  const stmt = db.prepare(
    `SELECT
       COUNT(DISTINCT p.id) as page_count,
       COUNT(d.id) as chunk_count,
       SUM(CASE WHEN d.embedding IS NOT NULL THEN 1 ELSE 0 END) as embedded_chunk_count
     FROM pages p
     LEFT JOIN documents d ON d.page_id = p.id
     WHERE p.version_id = ?`,
  );
  const row = stmt.get(versionId) as {
    page_count: number;
    chunk_count: number;
    embedded_chunk_count: number | null;
  };

  return {
    pageCount: row.page_count,
    chunkCount: row.chunk_count,
    avgChunksPerPage: row.page_count > 0 ? row.chunk_count / row.page_count : null,
    avgTokensPerChunk: null,
    embeddedChunkCount: row.embedded_chunk_count ?? 0,
  };
}

/**
 * Returns per-day indexing activity over the trailing `days`-day window,
 * derived from `pages.created_at`. Days with no activity are zero-filled so
 * the returned series is contiguous.
 *
 * Rows are grouped by UTC calendar day to match SQLite's `date('now')`.
 *
 * @param db - Open better-sqlite3 database handle.
 * @param days - Window length in days; clamped to 1..366.
 * @returns Contiguous daily series and window totals.
 */
export function getActivityHistory(db: DatabaseType, days: number): ActivityHistory {
  const windowDays = Math.max(1, Math.min(366, Math.floor(days) || 1));
  // A recursive calendar drives the zero-fill: every day in the window is
  // emitted even when neither `pages` nor `documents` has a row for it.
  const stmt = db.prepare(
    `WITH RECURSIVE calendar(day) AS (
       SELECT date('now', '-' || (@days - 1) || ' days')
       UNION ALL
       SELECT date(day, '+1 day') FROM calendar WHERE day < date('now')
     )
     SELECT
       calendar.day AS date,
       COALESCE(activity.pages, 0) AS pages,
       COALESCE(activity.chunks, 0) AS chunks
     FROM calendar
     LEFT JOIN (
       SELECT
         date(p.created_at) AS day,
         COUNT(*) AS pages,
         SUM((SELECT COUNT(*) FROM documents c WHERE c.page_id = p.id)) AS chunks
       FROM pages p
       WHERE p.created_at >= date('now', '-' || (@days - 1) || ' days')
       GROUP BY day
     ) activity ON activity.day = calendar.day
     ORDER BY calendar.day`,
  );
  const rows = stmt.all({ days: windowDays }) as Array<{
    date: string;
    pages: number;
    chunks: number;
  }>;

  let totalPages = 0;
  let totalChunks = 0;
  for (const row of rows) {
    totalPages += row.pages;
    totalChunks += row.chunks;
  }

  return {
    days: rows.map((row) => ({
      date: row.date,
      pages: row.pages,
      chunks: row.chunks,
    })),
    since: rows[0]?.date ?? "",
    until: rows[rows.length - 1]?.date ?? "",
    totalPages,
    totalChunks,
  };
}

/**
 * Returns a per-version content-type breakdown: pages grouped by MIME type
 * (`content_type`, falling back to `source_content_type`, else `unknown`),
 * most common first.
 *
 * @param db - Open better-sqlite3 database handle.
 * @param versionId - Resolved `versions.id`.
 * @returns MIME-type page counts ordered by frequency then label.
 */
export function getVersionComposition(
  db: DatabaseType,
  versionId: number,
): VersionComposition {
  const mimeRows = db
    .prepare(
      `SELECT
         COALESCE(NULLIF(p.content_type, ''), NULLIF(p.source_content_type, ''), 'unknown') AS label,
         COUNT(*) AS pages
       FROM pages p
       WHERE p.version_id = ?
       GROUP BY label
       ORDER BY pages DESC, label`,
    )
    .all(versionId) as Array<{ label: string; pages: number }>;

  return {
    mimeTypes: mimeRows.map((row) => ({ label: row.label, pages: row.pages })),
  };
}
