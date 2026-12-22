// Run: npm run report-suspect-outcomes [-- --json]
//
// READ-ONLY. Lists recorded outcomes that the measurement defects fixed in
// R207 step 1 may have affected. It changes nothing and proposes nothing to
// the account; see docs/r207-outcome-corrections.md for what happens next.
//
//   A  zero_read       a window with exactly 0 conversions AND 0 cost while the
//                      other window of the same row had spend: the signature
//                      of a failed read stored as a measurement.
//   B  budget_won      a budget_limited finding whose recorded verdict was
//                      "won" under the old conversions-only rule.
//   C  unmatched       a finding outcome with no matched windows recorded (all
//                      outcomes written before the fix), or a change-feed row
//                      for one of our findings whose episode does not start
//                      within a day of the finding's applied_at.
import "dotenv/config";
import pg from "pg";
import { loadConfig } from "./config.js";

const json = process.argv.slice(2).includes("--json");

async function main() {
  const cfg = loadConfig();
  const c = new pg.Client({ connectionString: cfg.databaseUrl });
  await c.connect();
  try {
    const out: Record<string, unknown[]> = {};

    const a = await c.query(
      `SELECT id, client_id, platform, account_id, entity_type, entity_id, horizon_days, verdict,
              conv_before, conv_after, cost_before_micros, cost_after_micros
         FROM ads_change_outcomes
        WHERE (COALESCE(conv_before,0) = 0 AND COALESCE(cost_before_micros,0) = 0 AND COALESCE(cost_after_micros,0) > 0)
           OR (COALESCE(conv_after,0) = 0 AND COALESCE(cost_after_micros,0) = 0 AND COALESCE(cost_before_micros,0) > 0)
        ORDER BY measured_at DESC`,
    );
    out.zero_read = a.rows;

    const b = await c.query(
      `SELECT id, client_id, platform, account_id, entity_id, title, applied_at
         FROM ads_findings
        WHERE finding_type = 'budget_limited' AND outcomes_json LIKE '%"verdict":"won"%'
        ORDER BY applied_at DESC`,
    );
    out.budget_won = b.rows;

    const c1 = await c.query(
      `SELECT id, client_id, platform, account_id, entity_id, title, applied_at, status
         FROM ads_findings
        WHERE outcomes_json IS NOT NULL AND outcomes_json <> '[]' AND outcomes_json NOT LIKE '%"windows":%'
        ORDER BY applied_at DESC`,
    );
    const c2 = await c.query(
      `SELECT o.id, o.our_finding_id, o.horizon_days, o.episode_start, f.applied_at
         FROM ads_change_outcomes o JOIN ads_findings f ON f.id = o.our_finding_id
        WHERE o.our_finding_id IS NOT NULL AND f.applied_at IS NOT NULL
          AND abs(extract(epoch FROM (o.episode_start - f.applied_at))) > 86400
        ORDER BY o.measured_at DESC`,
    );
    out.unmatched_findings = c1.rows;
    out.unmatched_feed_rows = c2.rows;

    if (json) { console.log(JSON.stringify(out, null, 2)); return; }
    for (const [k, rows] of Object.entries(out)) {
      console.log(`${k}: ${rows.length}`);
      for (const r of rows.slice(0, 25)) console.log(`   ${JSON.stringify(r)}`);
      if (rows.length > 25) console.log(`   … ${rows.length - 25} more (use --json)`);
    }
  } finally {
    await c.end();
  }
}
main().catch((e) => { console.error(e instanceof Error ? e.message : e); process.exit(1); });
