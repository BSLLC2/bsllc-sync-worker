#!/usr/bin/env tsx
/**
 * Guard for the rule snapshot-mrr writes a month's retainer by.
 *
 * No database, no network: it composes src/mrr-rule.ts over invented clients,
 * then reads src/snapshot-mrr.ts to check the job still goes through it. Runs
 * in CI on every push.
 *
 * WHY. snapshot-mrr copied the stored retainer for every client whatever their
 * status, so a client who churned in June kept being written at their last
 * retainer every month after and the dashboard could not draw churn. Every
 * client and every figure below is invented.
 *
 *   npm run verify-mrr-rule
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { mrrFor, BILLABLE_STATUSES } from "./mrr-rule";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let failures = 0;
const fail = (m: string) => { failures++; console.error(`  ✗ ${m}`); };
const pass = (m: string) => console.log(`  ✓ ${m}`);
const is = (what: string, got: unknown, want: unknown) =>
  got === want ? pass(`${what} — ${String(got)}`) : fail(`${what}: expected ${String(want)}, got ${String(got)}`);
const row = (over: Partial<Parameters<typeof mrrFor>[0]> = {}) =>
  ({ id: "c1", name: "Acme", status: "active", isInternal: false, retainerCents: 500_000, ...over });

console.log("1. A billable account is written at its retainer");
is("active", mrrFor(row()).cents, 500_000);
is("launch", mrrFor(row({ status: "launch" })).cents, 500_000);
is("a case-insensitive status", mrrFor(row({ status: " Active " })).cents, 500_000);

console.log("2. Anything else is written as NOUGHT, with the reason, and the retainer it still carries");
for (const status of ["churned", "paused"]) {
  const m = mrrFor(row({ status }));
  is(`${status} is written as 0`, m.cents, 0);
  is(`${status} says why`, m.zeroedBecause, "not_billable");
  is(`${status} reports the retainer the client record still carries`, m.carriedCents, 500_000);
}
is("an internal account is written as 0", mrrFor(row({ isInternal: true })).cents, 0);
is("and says it is internal", mrrFor(row({ isInternal: true })).zeroedBecause, "internal");

console.log("3. A status nothing here has heard of is not billable, and is NAMED");
const odd = mrrFor(row({ status: "onboarding?" }));
is("written as 0 rather than inventing a retainer", odd.cents, 0);
is("and flagged unrecognised", odd.unknownStatus, true);
is("a recognised status is never flagged", mrrFor(row({ status: "paused" })).unknownStatus, false);
is("a missing status is unrecognised, not billable", mrrFor(row({ status: null })).cents, 0);

console.log("4. A null or junk retainer is nought, never NaN, and a nought is not a reason");
is("null retainer", mrrFor(row({ retainerCents: null })).cents, 0);
is("no reason is given for a client that never had one", mrrFor(row({ retainerCents: null, status: "churned" })).zeroedBecause, null);
is("negative is clamped", mrrFor(row({ retainerCents: -5 })).cents, 0);
is("not a number", mrrFor(row({ retainerCents: Number.NaN })).cents, 0);

console.log("5. The rule is the app's: billable means launch or active, and nothing else");
is("the billable list", JSON.stringify(BILLABLE_STATUSES), JSON.stringify(["launch", "active"]));

console.log("6. The job still goes through the rule, and still touches only this month");
const job = readFileSync(path.join(ROOT, "src/snapshot-mrr.ts"), "utf8");
const code = job.split("\n").filter((l) => !/^\s*(\/\*|\*|\/\/)/.test(l)).join("\n");
if (!/mrrFor\(/.test(code)) fail("snapshot-mrr.ts no longer calls mrrFor, so the stored retainer is written for every status again");
else pass("snapshot-mrr.ts calls mrrFor");
if (/COALESCE\(monthly_retainer_cents, 0\) AS mrr/.test(code)) fail("snapshot-mrr.ts reads the retainer straight into the upsert again");
else pass("the retainer is not read straight into the upsert");
if (/DELETE FROM mrr_history|UPDATE mrr_history/.test(code)) fail("snapshot-mrr.ts rewrites history");
else pass("nothing deletes or updates an earlier month");
if (!/ON CONFLICT \(client_id, month\)/.test(code)) fail("the upsert is no longer keyed on (client, month), so a re-run could add a second row");
else pass("the upsert is still keyed on (client, month)");

console.log(failures ? `\n${failures} check(s) failed` : "\nAll checks passed");
process.exit(failures ? 1 : 0);
