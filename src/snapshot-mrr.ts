#!/usr/bin/env tsx
import "dotenv/config";
import pg from "pg";
import { randomUUID } from "node:crypto";
import { mrrFor } from "./mrr-rule";

/**
 * Records each client's current monthly recurring revenue into `mrr_history`
 * (one row per client per month) so the dashboard can show REAL year-to-date
 * MRR growth instead of just the goal. MRR already lives in the app's own
 * `clients.monthly_retainer_cents` — this is a pure Postgres copy, so it runs
 * in the worker (the deployed app can't run cron) but touches no third party.
 *
 * WHAT IT WRITES FOR A CLIENT WHO IS NOT BILLABLE IS NOUGHT (src/mrr-rule.ts).
 * It used to copy the stored retainer for every client whatever their status, and
 * nothing clears that column when an account churns or pauses, so a client who
 * left in June was written at their last retainer every month after and the
 * dashboard's chart could not draw churn at all. Only the month this runs in is
 * written: an earlier month is history and is never touched here.
 *
 * Idempotent: re-running in the same month overwrites that month's value with
 * the latest retainer, so a mid-month change is captured. The `mrr_history`
 * table is created by the dashboard's ensureSchema (v25); we create it here too
 * so the job never depends on boot order.
 *
 *   npm run snapshot-mrr            (writes)
 *   npm run snapshot-mrr -- --dry-run
 */
function env(n: string): string {
  const v = process.env[n];
  if (!v?.trim()) throw new Error(`Missing ${n}`);
  return v.trim();
}

async function main() {
  const dryRun = process.argv.slice(2).includes("--dry-run");
  const month = new Date().toISOString().slice(0, 7); // YYYY-MM (UTC)
  const c = new pg.Client({ connectionString: env("DATABASE_URL") });
  await c.connect();
  try {
    // Safety net — normally the dashboard's ensureSchema already made this.
    await c.query(`
      CREATE TABLE IF NOT EXISTS mrr_history (
        id TEXT PRIMARY KEY,
        client_id TEXT NOT NULL REFERENCES clients(id),
        month TEXT NOT NULL,
        mrr_cents INTEGER NOT NULL DEFAULT 0,
        captured_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        UNIQUE (client_id, month)
      )`);

    const { rows } = await c.query<{ id: string; name: string; status: string | null; is_internal: boolean | null; retainer: number | null }>(
      `SELECT id, name, status, is_internal, monthly_retainer_cents AS retainer FROM clients`,
    );
    const readings = rows.map((r) => ({
      r,
      m: mrrFor({ id: r.id, name: r.name, status: r.status, isInternal: r.is_internal, retainerCents: r.retainer }),
    }));
    const zeroed = readings.filter((x) => x.m.zeroedBecause);
    const unknown = readings.filter((x) => x.m.unknownStatus);
    console.log(`snapshot-mrr — ${rows.length} clients · month ${month}${dryRun ? " (dry-run)" : ""}`);
    if (dryRun) {
      for (const { r, m } of readings) {
        const note = m.zeroedBecause
          ? ` — written as $0: ${m.zeroedBecause === "internal" ? "internal account" : `status ${r.status ?? "(none)"}`}, and the client record still carries $${Math.round(m.carriedCents / 100).toLocaleString("en-US")}/mo`
          : "";
        console.log(`  ${r.name}: $${Math.round(m.cents / 100).toLocaleString("en-US")}/mo${note}`);
      }
      console.log("Dry run — nothing written.");
      return;
    }

    let written = 0;
    for (const { r, m } of readings) {
      await c.query(
        `INSERT INTO mrr_history (id, client_id, month, mrr_cents, captured_at)
         VALUES ($1, $2, $3, $4, now())
         ON CONFLICT (client_id, month)
         DO UPDATE SET mrr_cents = EXCLUDED.mrr_cents, captured_at = now()`,
        [randomUUID(), r.id, month, m.cents],
      );
      written++;
    }
    console.log(`Done: ${written} MRR snapshot(s) upserted for ${month}.`);
    // Said out loud, because a silent zero is indistinguishable from a client
    // who simply has no retainer: these are the ones the chart will now show
    // stepping down.
    if (zeroed.length) {
      const total = zeroed.reduce((t, x) => t + x.m.carriedCents, 0);
      console.log(`  ${zeroed.length} client(s) written as $0 though the client record still carries a retainer ($${Math.round(total / 100).toLocaleString("en-US")}/mo between them): ${zeroed.map((x) => x.r.name).join(", ")}`);
    }
    if (unknown.length) {
      console.log(`  ${unknown.length} client(s) have a status this job does not recognise and were written as $0: ${unknown.map((x) => `${x.r.name} (${x.r.status ?? "none"})`).join(", ")}`);
    }
  } finally {
    await c.end();
  }
}
main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
