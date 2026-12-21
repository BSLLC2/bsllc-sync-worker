/** R207 apply-time verdict for a raise above the approved budget. (Detection cases: verify-ads-reflect-actions section 6.)   npm run verify-budget-consent */
import { budgetConsentVerdict } from "./ads/budget-consent.js";

let failures = 0;
function ok(name: string, cond: boolean, detail = "") {
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${cond ? "" : ` :: ${detail}`}`);
  if (!cond) failures++;
}

// Apply-time verdicts.
ok("apply: consent withdrawn (null cap) refuses a raise above approved", /no standing consent/.test(budgetConsentVerdict(330_000, 310_000, null) ?? ""));
ok("apply: raise above approved + cap is refused", /ceiling/.test(budgetConsentVerdict(420_000, 310_000, 100_000) ?? ""));
ok("apply: raise inside the ceiling with consent is allowed", budgetConsentVerdict(400_000, 310_000, 100_000) === null);
ok("apply: raise at or under approved needs no consent", budgetConsentVerdict(300_000, 310_000, null) === null);

if (failures) process.exit(1);
console.log("\nAll checks passed.");
