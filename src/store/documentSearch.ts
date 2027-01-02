import type { Database as DatabaseType } from "better-sqlite3";
import { recordStoreSearch, type SearchMode, safely } from "../observability/metrics";
import { logger } from "../utils/logger";
import type { DbChunk, DbChunkRank, DbPageChunk } from "./types";

/**
 * How many full-text candidates are sorted by score alone before the
 * deterministic tie-break, as a multiple of the candidates kept. Sorting every
 * match by URL would read each match's page; sorting a window this size reads
 * a few dozen, and only a tie spanning more rows than the window at the
 * cut-off could still fall back to storage order.
 */
const FTS_TIE_WINDOW_FACTOR = 2;

/**
 * Limits a `documents_fts f` scan to one version's chunks. Binds the version id.
 *
 * The id list comes from the covering indexes on `pages(version_id, url)` and
 * `documents(page_id, sort_order)`, so a full-text hit in another library is
 * dropped without reading its row. Joining documents and pages per hit
 * instead costs a lookup for every match in the store (#550).
 *
 * The unary `+` keeps SQLite from handing the `IN` list to FTS5 as a rowid
 * constraint, which would rerun the whole match once per id (the plan shows
 * `INDEX 0:=M4` instead of `0:M4`).
 */
const VERSION_FTS_FILTER = `+f.rowid IN (
  SELECT vd.id FROM pages vp JOIN documents vd ON vd.page_id = vp.id
  WHERE vp.version_id = ?
)`;

/**
 * English stop words that full-text search does not look up on their own.
 *
 * FTS5 has no stop words, so a word like "the" or "to" matches most chunks of
 * every library. Looking it up as its own OR term reads its whole doclist across
 * the store twice (once to match, once for bm25's row counts), yet it barely
 * moves the ranking: bm25 gives a term found in more than half the rows a weight
 * of 1e-6. These words still count inside the exact full-query phrase and inside
 * phrases the user put in quotes.
 *
 * This is the default English stop word list of Apache Lucene
 * (`EnglishAnalyzer.ENGLISH_STOP_WORDS_SET`, also Elasticsearch's `_english_`).
 * Longer lists such as Snowball's also drop "how", "what", "I" and "do". Those
 * are in far fewer chunks, so they still carry real bm25 weight and dropping
 * them reorders results. Entries are compared after lower-casing the query word
 * and trimming punctuation from it.
 */
const FTS_STOP_WORDS: ReadonlySet<string> = new Set(
  (
    "a an and are as at be but by for if in into is it no not of on or such " +
    "that the their then there these they this to was will with"
  ).split(" "),
);

/** Whether a word from an unquoted part of a search query is in `FTS_STOP_WORDS`. */
function isFtsStopWord(word: string): boolean {
  return FTS_STOP_WORDS.has(
    word.toLowerCase().replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, ""),
  );
}

interface RawSearchResult extends DbChunk {
  url?: string;
  title?: string | null;
  source_content_type?: string | null;
  content_type?: string | null;
  content_url?: string | null;
  vec_score?: number | null;
  fts_score?: number | null;
}

interface RankedResult extends RawSearchResult {
  vec_rank?: number;
  fts_rank?: number;
  rrf_score: number;
}

/** Search weighting and overfetch parameters for hybrid and FTS queries. */
export interface SearchConfig {
  weightVec: number;
  weightFts: number;
  overfetchFactor: number;
  vectorMultiplier: number;
}

/** Parameters for searching one resolved library version. */
export interface SearchVersionParams {
  libraryId: number;
  versionId: number;
  query: string;
  limit: number;
  searchConfig: SearchConfig;
  /** When provided, runs hybrid vector + FTS search, falling back to FTS-only if embedding fails. */
  embedQuery?: (query: string) => Promise<number[]>;
}

/**
 * Orders search results that score the same: by page URL, then by position on
 * the page. Without it, ties fall to storage order, which depends on when and
 * how fast each page was indexed.
 *
 * @param a - First search result candidate.
 * @param b - Second search result candidate.
 * @returns Negative if `a` precedes `b`, positive if `b` precedes `a`, or `0`.
 */
export function compareTies(
  a: { url?: string; sort_order?: number },
  b: { url?: string; sort_order?: number },
): number {
  const urlA = a.url ?? "";
  const urlB = b.url ?? "";
  if (urlA !== urlB) return urlA < urlB ? -1 : 1;
  return (a.sort_order ?? 0) - (b.sort_order ?? 0);
}

/**
 * Generates a safe FTS5 query by tokenizing the input into quoted phrases and
 * individual terms, escaping embedded double quotes, and dropping unquoted
 * English stop words from the individual OR terms.
 *
 * Examples:
 * - `foo bar` -> `"foo bar" OR "foo" OR "bar"`
 * - `"hello world"` -> `"hello world"`
 * - `how to use the hooks` -> `"how to use the hooks" OR "how" OR "use" OR "hooks"`
 * - `is it in the` -> `"is it in the" OR "is" OR "it" OR "in" OR "the"`
 *
 * @param query - Raw user search query.
 * @returns Escaped FTS5 MATCH expression.
 */
export function escapeFtsQuery(query: string): string {
  const tokens: { text: string; quoted: boolean }[] = [];
  let currentToken = "";
  let inQuote = false;

  for (let i = 0; i < query.length; i++) {
    const char = query[i];

    if (char === '"') {
      if (currentToken.length > 0) {
        tokens.push({ text: currentToken, quoted: inQuote });
        currentToken = "";
      }
      inQuote = !inQuote;
    } else if (char === " " && !inQuote) {
      if (currentToken.length > 0) {
        tokens.push({ text: currentToken, quoted: false });
        currentToken = "";
      }
    } else {
      currentToken += char;
    }
  }

  if (currentToken.length > 0) {
    tokens.push({ text: currentToken, quoted: inQuote });
  }

  if (tokens.length === 0) {
    return '""';
  }

  const quote = (text: string) => `"${text.replace(/"/g, '""')}"`;

  if (tokens.length === 1) {
    return quote(tokens[0].text);
  }

  const exactMatch = quote(tokens.map((token) => token.text).join(" "));
  const keptTokens = tokens.filter((token) => token.quoted || !isFtsStopWord(token.text));
  // FTS5 ignores tokens without letters or digits (`?`, `/`), so they don't
  // count as something left to search for.
  const hasSearchableTerm = keptTokens.some((token) => /[\p{L}\p{N}]/u.test(token.text));
  const termTokens = hasSearchableTerm ? keptTokens : tokens;
  const termsQuery = termTokens.map((token) => quote(token.text)).join(" OR ");

  return `${exactMatch} OR ${termsQuery}`;
}

/**
 * Escapes SQL LIKE wildcard characters (`%`, `_`) and the escape character
 * itself so a user-supplied filter is matched as a literal substring.
 * Pair with `LIKE ? ESCAPE '\'`.
 *
 * @param value - Literal substring to escape.
 * @returns Escaped LIKE pattern value.
 */
export function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, (match) => `\\${match}`);
}

/**
 * Parses the `metadata` field of a SQLite row from a JSON string to an object.
 * Required because better-sqlite3 returns SQLite `json(...)` columns as strings.
 *
 * @param row - Row whose `metadata` property may be a JSON string.
 * @returns The same row with `metadata` parsed.
 */
export function parseMetadata<M extends object, T extends { metadata: M }>(row: T): T {
  if (row.metadata && typeof row.metadata === "string") {
    try {
      row.metadata = JSON.parse(row.metadata);
    } catch (error) {
      logger.warn(`Failed to parse metadata JSON: ${error}`);
      row.metadata = {} as M;
    }
  }
  return row;
}

/**
 * Parses `metadata` JSON for an array of SQLite rows.
 *
 * @param rows - Rows to parse.
 * @returns Array of rows with parsed `metadata`.
 */
export function parseMetadataArray<M extends object, T extends { metadata: M }>(
  rows: T[],
): T[] {
  return rows.map((row) => parseMetadata(row));
}

function calculateRRF(
  weightVec: number,
  weightFts: number,
  vecRank?: number,
  ftsRank?: number,
  k = 60,
): number {
  let rrf = 0;
  if (vecRank !== undefined) {
    rrf += weightVec / (k + vecRank);
  }
  if (ftsRank !== undefined) {
    rrf += weightFts / (k + ftsRank);
  }
  return rrf;
}

function assignRanks(
  results: RawSearchResult[],
  weightVec: number,
  weightFts: number,
): RankedResult[] {
  const vecRanks = new Map<number, number>();
  const ftsRanks = new Map<number, number>();

  results
    .filter((r) => r.vec_score != null)
    .sort((a, b) => (b.vec_score ?? 0) - (a.vec_score ?? 0) || compareTies(a, b))
    .forEach((result, index) => {
      vecRanks.set(Number(result.id), index + 1);
    });

  results
    .filter((r) => r.fts_score != null)
    .sort((a, b) => (b.fts_score ?? 0) - (a.fts_score ?? 0) || compareTies(a, b))
    .forEach((result, index) => {
      ftsRanks.set(Number(result.id), index + 1);
    });

  return results.map((result) => ({
    ...result,
    vec_rank: vecRanks.get(Number(result.id)),
    fts_rank: ftsRanks.get(Number(result.id)),
    rrf_score: calculateRRF(
      weightVec,
      weightFts,
      vecRanks.get(Number(result.id)),
      ftsRanks.get(Number(result.id)),
    ),
  }));
}

/**
 * Searches one resolved library version using hybrid vector + FTS5 Reciprocal
 * Rank Fusion when `embedQuery` is supplied, falling back to FTS5-only ranking
 * when `embedQuery` is omitted or fails.
 *
 * @param db - Open better-sqlite3 database handle.
 * @param params - Version identifiers, query text, limit, search weights, and optional embedder.
 * @returns Ranked page chunks matching the query.
 */
export async function searchVersionContent(
  db: DatabaseType,
  params: SearchVersionParams,
): Promise<(DbPageChunk & DbChunkRank)[]> {
  const startedAt = performance.now();
  const run: { mode: SearchMode } = { mode: "fts" };
  let outcome: "ok" | "error" = "error";
  try {
    const results = await rankVersionContent(db, params, run);
    outcome = "ok";
    return results;
  } finally {
    safely(() =>
      recordStoreSearch(run.mode, outcome, (performance.now() - startedAt) / 1000),
    );
  }
}

/**
 * Runs the search of {@link searchVersionContent}.
 *
 * @param db - Open better-sqlite3 database handle.
 * @param params - Version identifiers, query text, limit, search weights, and optional embedder.
 * @param run - Receives the mode the search ended up using.
 */
async function rankVersionContent(
  db: DatabaseType,
  params: SearchVersionParams,
  run: { mode: SearchMode },
): Promise<(DbPageChunk & DbChunkRank)[]> {
  const { libraryId, versionId, query, limit, searchConfig, embedQuery } = params;
  const ftsQuery = escapeFtsQuery(query);

  let embedding: number[] | null = null;
  if (embedQuery) {
    try {
      embedding = await embedQuery(query);
    } catch (error) {
      logger.warn(
        `⚠️  Query embedding failed; falling back to full-text search: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  if (embedding !== null) {
    run.mode = "hybrid";
    const overfetchLimit = Math.max(1, limit * searchConfig.overfetchFactor);
    const vectorSearchK = overfetchLimit * searchConfig.vectorMultiplier;

    const stmt = db.prepare(`
      WITH vec_distances AS MATERIALIZED (
        SELECT
          dv.rowid as id,
          dv.distance as vec_distance
        FROM documents_vec dv
        WHERE dv.library_id = ?
          AND dv.version_id = ?
          AND dv.embedding MATCH ?
          AND dv.k = ?
        ORDER BY dv.distance
      ),
      fts_window AS MATERIALIZED (
        -- No join here; see VERSION_FTS_FILTER.
        SELECT
          f.rowid as id,
          bm25(documents_fts, 10.0, 1.0, 5.0, 1.0) as fts_score
        FROM documents_fts f
        WHERE ${VERSION_FTS_FILTER}
          AND documents_fts MATCH ?
        ORDER BY fts_score
        LIMIT ?
      ),
      fts_scores AS MATERIALIZED (
        -- Ties at the cut-off go by URL and chunk position, not storage
        -- order; see FTS_TIE_WINDOW_FACTOR.
        SELECT w.id, w.fts_score
        FROM fts_window w
        JOIN documents d ON d.id = w.id
        JOIN pages p ON p.id = d.page_id
        ORDER BY w.fts_score, p.url, d.sort_order
        LIMIT ?
      ),
      candidates AS (
        -- Union of vector and full-text candidate ids so the final query is
        -- driven by the small match set instead of scanning the entire
        -- documents table. Both source CTEs are referenced twice and pinned
        -- with MATERIALIZED so they are evaluated once (#454).
        SELECT id FROM vec_distances
        UNION
        SELECT id FROM fts_scores
      )
      SELECT
        d.id,
        d.content,
        d.metadata,
        d.sort_order,
        p.url as url,
        p.title as title,
        p.source_content_type as source_content_type,
        p.content_type as content_type,
        p.content_url as content_url,
        -- NULL when the method did not return the chunk, so it gets no
        -- rank from that method (see assignRanks).
        1 / (1 + v.vec_distance) as vec_score,
        -MIN(f.fts_score, 0) as fts_score
      FROM candidates c
      JOIN documents d ON d.id = c.id
      JOIN pages p ON d.page_id = p.id
      LEFT JOIN vec_distances v ON d.id = v.id
      LEFT JOIN fts_scores f ON d.id = f.id
      WHERE NOT EXISTS (
        SELECT 1 FROM json_each(json_extract(d.metadata, '$.types')) je
        WHERE je.value = 'structural'
      )
    `);

    const rawResults = stmt.all(
      libraryId,
      versionId,
      JSON.stringify(embedding),
      vectorSearchK,
      versionId,
      ftsQuery,
      overfetchLimit * FTS_TIE_WINDOW_FACTOR,
      overfetchLimit,
    ) as RawSearchResult[];

    const rankedResults = assignRanks(
      rawResults,
      searchConfig.weightVec,
      searchConfig.weightFts,
    );

    const topResults = rankedResults
      .sort((a, b) => b.rrf_score - a.rrf_score || compareTies(a, b))
      .slice(0, limit);

    return topResults.map((row) => {
      const result: DbPageChunk = {
        ...parseMetadata(row),
        url: row.url || "",
        title: row.title || null,
        source_content_type: row.source_content_type || null,
        content_type: row.content_type || null,
      };
      return Object.assign(result, {
        score: row.rrf_score,
        vec_rank: row.vec_rank,
        fts_rank: row.fts_rank,
      });
    });
  }

  const stmt = db.prepare(`
    SELECT
      d.id,
      d.content,
      d.metadata,
      d.sort_order,
      p.url as url,
      p.title as title,
      p.source_content_type as source_content_type,
      p.content_type as content_type,
      p.content_url as content_url,
      bm25(documents_fts, 10.0, 1.0, 5.0, 1.0) as fts_score
    FROM documents_fts f
    JOIN documents d ON f.rowid = d.id
    JOIN pages p ON d.page_id = p.id
    WHERE ${VERSION_FTS_FILTER}
      AND documents_fts MATCH ?
      AND NOT EXISTS (
        SELECT 1 FROM json_each(json_extract(d.metadata, '$.types')) je
        WHERE je.value = 'structural'
      )
    ORDER BY fts_score, p.url, d.sort_order
    LIMIT ?
  `);

  const rawResults = stmt.all(versionId, ftsQuery, limit) as (RawSearchResult & {
    fts_score: number;
  })[];

  return rawResults.map((row, index) => {
    const result: DbPageChunk = {
      ...parseMetadata(row),
      url: row.url || "",
      title: row.title || null,
      source_content_type: row.source_content_type || null,
      content_type: row.content_type || null,
    };
    return Object.assign(result, {
      score: -row.fts_score,
      fts_rank: index + 1,
    });
  });
}
