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
import { breakdown, formatRows, isAdmissionsCall, SECTIONS } from "./och-call-breakdown-lib.js";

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
  for (const s of SECTIONS) {
    assert.match(s.sql, /^SELECT /);
    assert.doesNotMatch(s.sql, /\b(INSERT|UPDATE|DELETE|DROP|ALTER)\b/i);
  }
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
      direction TEXT, gclid TEXT, tags_google_ads_conversion BOOLEAN, tags_repeat BOOLEAN, caller_hash TEXT, line_source TEXT, ring_seconds INT, tracking_source TEXT)`);
    await c.query(`CREATE TABLE clients (id TEXT PRIMARY KEY, name TEXT NOT NULL)`);
    await c.query(`INSERT INTO clients (id, name) VALUES ('och', 'Ohio Community Health')`);
    await c.query(`CREATE TABLE web_inquiries (id TEXT PRIMARY KEY, client_slug TEXT NOT NULL, submitted_at TIMESTAMPTZ NOT NULL, call_status TEXT, call_menu_key TEXT, call_menu_path TEXT)`);
    await c.query(`INSERT INTO web_inquiries (id, client_slug, submitted_at, call_status, call_menu_key) VALUES ('w1', 'ohio-community-health', '2026-11-03T15:00:00Z', 'answered', '1'), ('w2', 'ohio-community-health', '2026-11-04T15:00:00Z', 'hangup', NULL)`);
    await c.query(`CREATE TABLE seo_clarity_account_days (client_id TEXT NOT NULL, day TEXT NOT NULL, human_sessions INT, bot_sessions INT)`);
    await c.query(`INSERT INTO seo_clarity_account_days VALUES ('och', '2026-11-02', 40, 3), ('och', '2026-10-31', 9, 0)`);
    await c.query(`CREATE TABLE seo_clarity_days (client_id TEXT NOT NULL, page_path TEXT NOT NULL, day TEXT NOT NULL, sessions INT, scroll_depth_avg DOUBLE PRECISION, engagement_seconds DOUBLE PRECISION, dead_click_pct DOUBLE PRECISION, rage_click_pct DOUBLE PRECISION, quickback_pct DOUBLE PRECISION)`);
    await c.query(`INSERT INTO seo_clarity_days VALUES ('och', '/', '2026-11-02', 10, 40, 30, 10, 0, 20), ('och', '/', '2026-11-03', 30, 60, 50, 2, 0, 10), ('other-client', '/', '2026-11-03', 99, 1, 1, 1, 1, 1)`);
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
    await check("real SQL: menu keys are counted from web_inquiries, a missing key as not sent", () => {
      const lines = block("phone menu key");
      assert.ok(lines.includes("  1 | 1 | 0") && lines.includes("  (not sent) | 1 | 0"), lines.join("/"));
    });
    await check("real SQL: Clarity days are this client's month only", () => assert.deepEqual(block("Clarity site visits by day"), ["  2026-11-02 | 40 | 3"]));
    await check("real SQL: Clarity page figures are weighted by sessions", () => assert.deepEqual(block("Clarity by page"), ["  / | 40 | 55.0 | 45 | 4.0 | 0.0 | 12.5"]));
    await check("real SQL: no caller hash appears in the output", () => assert.ok(!out.some((l) => /caller-/.test(l))));
  } finally {
    await c.query(`DROP SCHEMA ${schema} CASCADE`).catch(() => {});
    await c.end();
  }
}
console.log(`${n} checks passed`);
