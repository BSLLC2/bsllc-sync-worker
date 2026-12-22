import type pg from "pg";

/**
 * Many rows in one statement (R186). A query per row costs a full round trip to
 * Neon, about 70 ms, so 44,000 rows billed 50 runner minutes of waiting.
 *
 * jsonb_populate_recordset takes every column's type from the table itself, so a
 * null stays null and no type list can drift from the schema. Do not use it for a
 * json/jsonb column that is passed as an already-serialised string.
 */
export const BULK_ROWS = 1000;

export interface BulkSpec {
  table: string;
  columns: readonly string[];
  /** Columns written as now(). */
  nowColumns?: readonly string[];
  /** The whole ON CONFLICT clause, or blank. */
  onConflict?: string;
  /** The columns ON CONFLICT names. One statement may not touch a row twice, so
   *  the last row per key wins, as it did when rows were written one by one. */
  key?: readonly string[];
}

export function bulkSql(spec: BulkSpec): string {
  const now = spec.nowColumns ?? [];
  const cols = spec.columns.join(", ");
  return `INSERT INTO ${spec.table} (${[...spec.columns, ...now].join(", ")})
SELECT ${[cols, ...now.map(() => "now()")].join(", ")} FROM jsonb_populate_recordset(NULL::${spec.table}, $1::jsonb)
${spec.onConflict ?? ""}`;
}

export function bulkRecords(spec: BulkSpec, rows: readonly (readonly unknown[])[]): Record<string, unknown>[] {
  const records = rows.map((r) => {
    if (r.length !== spec.columns.length) throw new Error(`${spec.table}: ${r.length} values for ${spec.columns.length} columns`);
    return Object.fromEntries(spec.columns.map((c, i) => [c, r[i]]));
  });
  if (!spec.key) return records;
  const byKey = new Map<string, Record<string, unknown>>();
  for (const rec of records) byKey.set(JSON.stringify(spec.key.map((k) => rec[k])), rec);
  return Array.from(byKey.values());
}

export async function bulkInsert(c: pg.Client, spec: BulkSpec, rows: readonly (readonly unknown[])[]): Promise<void> {
  const records = bulkRecords(spec, rows);
  const sql = bulkSql(spec);
  for (let i = 0; i < records.length; i += BULK_ROWS) {
    // jsonb refuses a half of a surrogate pair (a name cut mid-emoji); a text
    // parameter would have stored the replacement character, so do the same.
    const json = JSON.stringify(records.slice(i, i + BULK_ROWS), (_k, v) => (typeof v === "string" ? new TextDecoder().decode(new TextEncoder().encode(v)) : v));
    await c.query(sql, [json]);
  }
}
