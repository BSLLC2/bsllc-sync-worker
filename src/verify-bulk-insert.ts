/** R186: the multi-row write. Needs a real Postgres (ADS_VERIFY_DATABASE_URL). */
import assert from "node:assert/strict";
import pg from "pg";
import { bulkInsert, BULK_ROWS, type BulkSpec } from "./bulk-insert.js";
import { mapLimit } from "./map-limit.js";

const url = process.env.ADS_VERIFY_DATABASE_URL;
if (!url) throw new Error("ADS_VERIFY_DATABASE_URL is not set.");
const c = new pg.Client({ connectionString: url });
await c.connect();
try {
  await c.query(`CREATE TEMP TABLE bulk_t (id TEXT PRIMARY KEY, n INTEGER, big BIGINT, f DOUBLE PRECISION, ok BOOLEAN, day DATE, at TIMESTAMPTZ,
    note TEXT DEFAULT 'kept default', synced_at TIMESTAMPTZ)`);
  const spec: BulkSpec = {
    table: "bulk_t", columns: ["id", "n", "big", "f", "ok", "day", "at"], nowColumns: ["synced_at"], key: ["id"],
    onConflict: "ON CONFLICT (id) DO UPDATE SET n = EXCLUDED.n",
  };
  const at = new Date("2026-12-22T10:11:12.345Z");
  const many = Array.from({ length: BULK_ROWS * 2 + 5 }, (_, i) => [`r${i}`, i, 5_000_000_000, 1.5, true, "2026-12-22", at]);
  await bulkInsert(c, spec, [...many, ["x", null, null, null, null, null, null], ["r0", 99, 1, 1, false, null, null], ["half\ud800", 1, 1, 1, true, null, null]]);
  assert.equal((await c.query("SELECT count(*)::int AS n FROM bulk_t")).rows[0].n, many.length + 2);
  const r0 = (await c.query("SELECT n, ok, synced_at FROM bulk_t WHERE id = 'r0'")).rows[0];
  assert.deepEqual([r0.n, r0.ok, r0.synced_at instanceof Date], [99, false, true], "the last row per key wins");
  const x = (await c.query("SELECT n, f, ok, day, at, note FROM bulk_t WHERE id = 'x'")).rows[0];
  assert.deepEqual(x, { n: null, f: null, ok: null, day: null, at: null, note: "kept default" }, "null stays null, never zero");
  const r1 = (await c.query("SELECT big::text AS big, day::text AS day, at FROM bulk_t WHERE id = 'r1'")).rows[0];
  assert.deepEqual([r1.big, r1.day, r1.at.toISOString()], ["5000000000", "2026-12-22", at.toISOString()]);
  await bulkInsert(c, spec, []);
  await assert.rejects(bulkInsert(c, spec, [["short"]]), /1 values for 7 columns/);
  let live = 0, peak = 0;
  const out = await mapLimit([30, 10, 20, 5, 1], 2, async (ms) => { peak = Math.max(peak, ++live); await new Promise((r) => setTimeout(r, ms)); live--; return ms; });
  assert.deepEqual([out, peak], [[30, 10, 20, 5, 1], 2]);
  console.log("bulk insert and limited parallel: all checks passed");
} finally {
  await c.end();
}
