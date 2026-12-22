# R207 step 1: correcting outcomes recorded under the old measurement

Status: proposal. Nothing here has been run, and nothing rewrites a row.

## What was wrong
1. A failed platform read was summed as zero and stored (`ads_findings.before_metrics_json`, `outcomes_json`, `ads_change_outcomes`).
2. The after-check scaled one 28-day baseline down to 14 days and measured "the last N days from the run date", so windows were not matched to the day the change was applied and retries drifted.
3. A budget increase was "won" on conversions alone.

## Find the affected rows (read-only)
`npm run report-suspect-outcomes` (add `-- --json`). It lists: zero-read signatures, budget_limited rows recorded "won", and outcomes with no matched windows. The groups overlap; a row in two groups is more suspect.

## Correct without overwriting
1. **Flag, do not edit.** Add a `ads_outcome_corrections` table (finding_id or outcome_id, horizon, reason code from the groups above, flagged_at, shadow_json, status `suspect | recomputed | reviewed_kept | reviewed_replaced`, reviewed_by). Additive, so it needs the app-side `ensureSchema()` block; **not in this PR** and to be coordinated with the app before it is added. Until then the report script is the flag.
2. **Recompute in shadow.** A job re-reads matched windows from `applied_at` with the new strict `verify`, runs the new `judge`, and writes the result to `shadow_json`. The original verdict stays in place and shown as recorded.
3. **A person reviews** each flagged row: kept, or replaced. A replacement is a new row that points at the old one; the old verdict stays readable.
4. **Show the flag.** Any screen quoting a flagged verdict says "under review"; none quotes a flagged `won` as a result.
5. **Limits.** Platforms keep daily metrics for years, so Google/Meta windows can be re-read; ads_change_events older than 30 days exist only as our own stored rows. A recompute that cannot read stays "could not read".

## After the correction
Learning that consumed old verdicts (budget "won" lessons, ranked impact) should be recomputed from the reviewed set only.
