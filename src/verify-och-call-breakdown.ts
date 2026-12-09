#!/usr/bin/env tsx
/**
 * Guard for the OCH call breakdown (och-call-breakdown-lib.ts):
 * 1. every column of a row prints (the old object read collapsed duplicate "count" columns);
 * 2. the admissions rule: tracking label set = admissions, blank or missing = other;
 * 3. the real SQL on a throwaway schema (CI `ads-store` job, ADS_VERIFY_DATABASE_URL):
 *    the totals line has four numbers, the split adds up, and nothing but counts and labels prints.
 */
import assert from "node:assert/strict";
import pg from "pg";
import { breakdown, CLARITY_SECTIONS, formatRows, isAdmissionsCall, SECTIONS } from "./och-call-breakdown-lib.js";

let n = 0;
const check = async (name: string, fn: () => void | Promise<void>) => { await fn(); n++; console.log(`  ✓ ${name}`); };
console.log("OCH call breakdown");

await check("a row with four counts prints all four, nulls as (none)", () => {
  assert.deepEqual(formatRows([[ "367", "361", "0", "6" ]]), ["  367 | 361 | 0 | 6"]);
  assert.deepEqual(formatRows([[ null, 3 ]]), ["  (none) | 3"]);
});
await check("admissions rule: a tracking label makes it an admissions call; none or blank is other", () => {
  assert.equal(isAdmissionsCall("Treatment Center"), true);
  assert.equal(isAdmissionsCall("ORC-IOP"), true);
  assert.equal(isAdmissionsCall(null), false);
  assert.equal(isAdmissionsCall("   "), false);
});
await check("every query is a SELECT and never writes", () => {
  for (const s of [...SECTIONS, ...CLARITY_SECTIONS]) {
    assert.match(s.sql, /^SELECT /);
    assert.doesNotMatch(s.sql, /\b(INSERT|UPDATE|DELETE|DROP|ALTER)\b/i);
  }
});

await check("the Clarity sections are four, read-only, one client and one month each", () => {
  assert.equal(CLARITY_SECTIONS.length, 4);
  for (const s of CLARITY_SECTIONS) { assert.match(s.sql, /client_id = \$1/); assert.match(s.sql, /\$2/); }
  assert.deepEqual(formatRows([[null, null, 3, null, null]]), ["  (none) | (none) | 3 | (none) | (none)"]);
});

const url = process.env.ADS_VERIFY_DATABASE_URL;
if (!url) {
  console.log("  ⏭  real SQL skipped: ADS_VERIFY_DATABASE_URL is not set (CI runs it in the ads-store job).");
} else {
  const schema = `och_calls_${Math.random().toString(36).slice(2, 10)}`;
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  try {
    await c.query(`CREATE SCHEMA ${schema}`);
    await c.query(`SET search_path TO ${schema}`);
    await c.query(`CREATE TABLE ctm_calls (id TEXT PRIMARY KEY, client_id TEXT NOT NULL, called_at TIMESTAMPTZ NOT NULL, tracking_label TEXT, status TEXT, talk_seconds INT,
      direction TEXT, gclid TEXT, tags_google_ads_conversion BOOLEAN, tags_repeat BOOLEAN, caller_hash TEXT, line_source TEXT)`);
    const rows: [string | null, string, number, string | null, string | null, string][] = [
      // label, status, talk, direction, called_at (UTC)
      ["Treatment Center", "answered", 120, "inbound", "caller-a", "2026-11-03T15:00:00Z"],
      ["Treatment Center", "no_answer", 0, "inbound", "caller-b", "2026-11-08T15:00:00Z"],
      ["Local SERP", "answered", 10, null, "caller-c", "2026-11-04T23:30:00Z"],
      [null, "answered", 90, "inbound", "caller-d", "2026-11-05T15:00:00Z"],
      ["  ", "hangup", 0, "inbound", "caller-e", "2026-11-05T16:00:00Z"],
      ["Treatment Center", "answered", 60, "outbound", null, "2026-11-06T15:00:00Z"],
      ["Treatment Center", "answered", 60, "inbound", "caller-f", "2026-10-31T15:00:00Z"], // October: excluded
      ["Treatment Center", "answered", 60, "inbound", "caller-g", "2026-11-06T15:00:00Z"],
    ];
    let i = 0;
    for (const [label, status, talk, dir, hash, at] of rows) {
      const client = ++i === 8 ? "other-client" : "och";
      await c.query(`INSERT INTO ctm_calls (id, client_id, called_at, tracking_label, status, talk_seconds, direction, caller_hash) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [`r${i}`, client, at, label, status, talk, dir, hash]);
    }
    await c.query(`CREATE TABLE seo_clarity_days (client_id TEXT, page_path TEXT, day TEXT, sessions INT, bot_sessions INT, engagement_seconds REAL, total_time_seconds REAL)`);
    await c.query(`CREATE TABLE seo_clarity_account_days (client_id TEXT, day TEXT, human_sessions INT, bot_sessions INT)`);
    await c.query(`CREATE TABLE seo_clarity_segment_days (client_id TEXT, page_path TEXT, day TEXT, dim TEXT, value TEXT, sessions INT, bot_sessions INT, active_time_seconds REAL, total_time_seconds REAL)`);
    await c.query(`INSERT INTO seo_clarity_days VALUES ('och','/a','2026-11-03',10,2,30,60),('och','/a','2026-11-04',30,0,10,20),('och','/b','2026-11-03',5,NULL,NULL,NULL),('och','/a','2026-10-31',99,0,1,1),('x','/a','2026-11-03',99,0,1,1)`);
    await c.query(`INSERT INTO seo_clarity_account_days VALUES ('och','2026-11-03',15,2),('och','2026-11-04',30,NULL),('nh','2026-11-03',NULL,5)`);
    await c.query(`INSERT INTO seo_clarity_segment_days VALUES ('och','','2026-11-03','device','Mobile',10,1,20,40),('och','','2026-11-03','device','Desktop',3,NULL,NULL,NULL),('och','/a','2026-11-03','device','Mobile',8,1,20,40),('och','/b','2026-11-03','device','Mobile',2,NULL,NULL,NULL),('och','','2026-11-03','referrer','google.com',9,NULL,NULL,NULL),('och','','2026-11-03','channel','Direct',4,NULL,NULL,NULL),('och','/a','2026-11-03','channel','Direct',99,NULL,NULL,NULL)`);
    const out = await breakdown(c, "och", "2026-11");
    const after = (title: string) => out[out.findIndex((l) => l.startsWith(`## ${title}`)) + 1]!;
    const block = (title: string) => { const s = out.findIndex((l) => l.startsWith(`## ${title}`)) + 1; const e = out.indexOf("", s); return out.slice(s, e === -1 ? undefined : e); };
    await check("real SQL: the totals line prints all four numbers", () => assert.equal(after("total |"), "  6 | 4 | 1 | 1"));
    await check("real SQL: admissions 3 calls (1 answered 30s+), other 2 (1 answered 30s+)", () => {
      assert.deepEqual(block("inbound admissions vs other:"), ["  admissions (tracking label set) | 3 | 1 | 2", "  other (no tracking label) | 2 | 1 | 1"]);
    });
    await check("real SQL: split by time band adds back to the split", () => {
      const lines = block("inbound admissions vs other by time band");
      const sum = (k: string) => lines.filter((l) => l.includes(k)).reduce((a, l) => a + Number(l.split(" | ")[2]), 0);
      assert.equal(sum("admissions"), 3); assert.equal(sum("other"), 2);
      assert.ok(lines.some((l) => l.includes("admissions (tracking label set) | weekend | 1 | 0 | 1")));
    });
    await check("real SQL: tracking-label rows print label and three counts", () => assert.ok(block("inbound by tracking label").includes("  Treatment Center | 2 | 1 | 1")));
    await check("real SQL: Clarity device, channel, day totals and top pages", () => {
      assert.deepEqual(block("Clarity by device"), ["  Mobile | 10 | 1 | 20.0 | 40.0", "  Desktop | 3 | (none) | (none) | (none)"]);
      assert.deepEqual(block("Clarity by channel"), ["  Direct | 4 | (none) | (none) | (none)"]);
      assert.deepEqual(block("Clarity project day totals"), ["  2 | 45 | 2 | 4.3"]);
      assert.deepEqual(block("Clarity top 10 pages by sessions, per page"), ["  /a | 40 | 2 | 15.0 | 30.0", "  /b | 5 | (none) | (none) | (none)"]);
    });
    await check("real SQL: a null human count gives a null bot share, never a made-up one", async () => {
      const r = await c.query({ text: CLARITY_SECTIONS[2]!.sql, values: ["nh", "2026-11"], rowMode: "array" });
      assert.deepEqual(formatRows(r.rows as unknown[][]), ["  1 | (none) | 5 | (none)"]);
    });
    await check("real SQL: no caller hash appears in the output", () => assert.ok(!out.some((l) => /caller-/.test(l))));
  } finally {
    await c.query(`DROP SCHEMA ${schema} CASCADE`).catch(() => {});
    await c.end();
  }
}
console.log(`${n} checks passed`);
