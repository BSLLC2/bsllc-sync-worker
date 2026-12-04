/**
 * R154: where each change reader got to, in the dashboard's `change_feed_cursors`
 * table (created by the app's ensureSchema, v335). Keys: `drive:<mailbox>`
 * (Drive page token), `gmail:<mailbox>` (Gmail history id), `slack:<channel>`
 * (newest Slack ts read).
 *
 * The table may not exist yet on a database the app has not booted against
 * since v335: reads then return an empty map and writes are skipped, and the
 * caller says so, so a reader never fails a run because of it.
 */
import type pg from "pg";

export const isMissingTable = (e: unknown): boolean => /relation "change_feed_cursors" does not exist|42P01/.test(String((e as { code?: string })?.code ?? "") + String((e as Error)?.message ?? ""));

export async function readCursors(db: pg.Client, prefix: string): Promise<{ cursors: Map<string, string>; tableMissing: boolean }> {
  try {
    const r = await db.query<{ key: string; cursor: string | null }>("SELECT key, cursor FROM change_feed_cursors WHERE key LIKE $1", [`${prefix}%`]);
    return { cursors: new Map(r.rows.filter((x) => x.cursor).map((x) => [x.key, x.cursor!])), tableMissing: false };
  } catch (e) {
    if (isMissingTable(e)) return { cursors: new Map(), tableMissing: true };
    throw e;
  }
}

export async function writeCursor(db: pg.Client, key: string, cursor: string | null, error: string | null = null): Promise<boolean> {
  try {
    await db.query(
      `INSERT INTO change_feed_cursors (key, cursor, last_success_at, last_error, updated_at)
       VALUES ($1, $2, CASE WHEN $3::text IS NULL THEN now() END, $3, now())
       ON CONFLICT (key) DO UPDATE SET
         cursor = COALESCE(EXCLUDED.cursor, change_feed_cursors.cursor),
         last_success_at = CASE WHEN $3::text IS NULL THEN now() ELSE change_feed_cursors.last_success_at END,
         last_error = $3, updated_at = now()`,
      [key, cursor, error ? error.slice(0, 300) : null],
    );
    return true;
  } catch (e) {
    if (isMissingTable(e)) return false;
    throw e;
  }
}
