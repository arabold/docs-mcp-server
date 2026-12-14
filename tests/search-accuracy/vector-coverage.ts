/**
 * Tells whether an indexed store can answer vector and hybrid searches.
 */

import * as sqliteVec from "sqlite-vec";
import { openDatabase } from "../../src/store/openDatabase";

/**
 * Whether every chunk in a store has a vector in its vector index.
 *
 * A store built without embedding credentials holds chunks and no vectors, and
 * searching it by vector finds nothing, so a run that reuses a store checks
 * this first.
 *
 * @param dbPath Path of the store's database file.
 * @returns True when the store holds at least one chunk and every chunk has a vector.
 */
export function holdsVectorForEveryChunk(dbPath: string): boolean {
  const db = openDatabase(dbPath, { readonly: true });
  sqliteVec.load(db);
  try {
    const chunks = db
      .prepare("SELECT COUNT(*) AS n FROM documents")
      .pluck()
      .get() as number;
    const vectors = db
      .prepare(
        "SELECT COUNT(*) AS n FROM documents d JOIN documents_vec v ON v.rowid = d.id",
      )
      .pluck()
      .get() as number;
    return chunks > 0 && vectors === chunks;
  } finally {
    db.close();
  }
}
