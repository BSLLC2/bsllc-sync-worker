import assert from "node:assert/strict";
import { fetchAllRows, monthRanges, parseRows, GSC_DETAIL_DDL } from "./gsc-detail.js";

async function main() {
  // pagination: 3 pages of 25k, 25k, 10 -> stops on the short page
  const calls: number[] = [];
  const mk = (n: number, off: number) => Array.from({ length: n }, (_, i) => ({ keys: [`/p${off + i}`], clicks: 1, impressions: 2, ctr: 0.5, position: 3 }));
  const total = 50_010;
  const r = await fetchAllRows(async (b: any) => { calls.push(b.startRow); return { rows: mk(Math.max(0, Math.min(b.rowLimit, total - b.startRow)), b.startRow) }; }, "2026-11-01", "2026-11-30", ["page"], 100_000);
  assert.equal(r.rows.length, total); assert.equal(r.capped, false); assert.deepEqual(calls, [0, 25000, 50000]);
  // cap
  const c = await fetchAllRows(async (b: any) => ({ rows: mk(b.rowLimit, b.startRow) }), "a", "b", ["page"], 25_000);
  assert.equal(c.rows.length, 25_000); assert.equal(c.capped, true);
  // failed read throws (never "nothing found")
  await assert.rejects(fetchAllRows(async () => { throw new Error("boom"); }, "a", "b", ["page"], 10));
  // empty read is zero rows, not an error
  assert.equal((await fetchAllRows(async () => ({}), "a", "b", ["page"], 10)).rows.length, 0);
  // null metrics stay null; bad keys dropped
  const p = parseRows({ rows: [{ keys: ["/a"], clicks: 4 }, { keys: [""], clicks: 1 }, { keys: ["/b", "q"] }] }, 1);
  assert.equal(p.length, 1); assert.equal(p[0]!.impressions, null); assert.equal(p[0]!.position, null);
  // whole months
  const m = monthRanges("2026-11-04", "2026-12-16");
  assert.deepEqual(m.map((x) => [x.month, x.start, x.end]), [["2026-11-01", "2026-11-01", "2026-11-30"], ["2026-12-01", "2026-12-01", "2026-12-16"]]);
  assert.ok(GSC_DETAIL_DDL.every((d) => /IF NOT EXISTS/.test(d)));
  console.log("verify-gsc-detail: ok");
}
main().catch((e) => { console.error(e); process.exit(1); });
