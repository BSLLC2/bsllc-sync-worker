/** R207 apply-time verdict for a raise above the approved budget. (Detection cases: verify-ads-reflect-actions section 6.)   npm run verify-budget-consent */
import { budgetConsentVerdict, autoApplyRecheck } from "./ads/budget-consent.js";

let failures = 0;
function ok(name: string, cond: boolean, detail = "") {
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${cond ? "" : ` :: ${detail}`}`);
  if (!cond) failures++;
}

// Apply-time verdicts. Approved $3100; layer-1 ceiling at 20% = $3720.
const off = { capPct: null, auto: false, clientCeilingCents: null };
ok("apply: no consent (withdrawn) refuses a raise above approved", /no standing consent/.test(budgetConsentVerdict(330_000, 310_000, off) ?? ""));
ok("apply: layer 1 inside its ceiling is allowed", budgetConsentVerdict(370_000, 310_000, { ...off, capPct: 20 }) === null);
ok("apply: layer 1 above its ceiling, layer 2 off, is refused", /ceiling/.test(budgetConsentVerdict(380_000, 310_000, { ...off, capPct: 20 }) ?? ""));
ok("apply: a pct above 20 is read as 20", /ceiling/.test(budgetConsentVerdict(380_000, 310_000, { ...off, capPct: 50 }) ?? ""));
ok("apply: layer 2 on allows above the layer-1 ceiling", budgetConsentVerdict(450_000, 310_000, { capPct: 20, auto: true, clientCeilingCents: null }) === null);
ok("apply: layer 2 on, within the client ceiling, is allowed", budgetConsentVerdict(450_000, 310_000, { capPct: null, auto: true, clientCeilingCents: 500_000 }) === null);
ok("apply: the client ceiling refuses even with layer 2 on", /maximum the client set/.test(budgetConsentVerdict(520_000, 310_000, { capPct: 20, auto: true, clientCeilingCents: 500_000 }) ?? ""));
ok("apply: layer 2 withdrawn refuses above the layer-1 ceiling", budgetConsentVerdict(450_000, 310_000, { capPct: 20, auto: false, clientCeilingCents: null }) !== null);
ok("apply: at or under approved needs no consent", budgetConsentVerdict(300_000, 310_000, off) === null);

// R207 automatic apply (owner, 2026-12-21): the re-check at the moment of applying an approval nobody pressed.
const now = new Date("2026-12-21T15:00:00Z");
const h = (n: number) => new Date(now.getTime() - n * 3_600_000);
const on1 = { capPct: 20, auto: false, clientCeilingCents: null };
const on2 = { capPct: 20, auto: true, clientCeilingCents: null };
ok("auto: consent on, fresh approval and numbers: applied", autoApplyRecheck({ approvedAt: h(1), lastGoodReadAt: h(5), now, layer: 1, consent: on1 }) === null);
ok("auto: consent withdrawn between approve and apply: not applied", /off now/.test(autoApplyRecheck({ approvedAt: h(1), lastGoodReadAt: h(5), now, layer: 1, consent: off }) ?? ""));
ok("auto: layer 2 withdrawn, layer 1 still on: a layer-2 raise is not applied", /off now/.test(autoApplyRecheck({ approvedAt: h(1), lastGoodReadAt: h(5), now, layer: 2, consent: on1 }) ?? ""));
ok("auto: numbers over 48 hours old: not applied", /days old/.test(autoApplyRecheck({ approvedAt: h(1), lastGoodReadAt: h(49), now, layer: 2, consent: on2 }) ?? ""));
ok("auto: numbers could not be read: not applied", /could not be read/.test(autoApplyRecheck({ approvedAt: h(1), lastGoodReadAt: null, now, layer: 2, consent: on2 }) ?? ""));
ok("auto: approval over 24 hours old: not applied", /hours old/.test(autoApplyRecheck({ approvedAt: h(25), lastGoodReadAt: h(1), now, layer: 2, consent: on2 }) ?? ""));
ok("auto: an unknown layer is never applied", autoApplyRecheck({ approvedAt: h(1), lastGoodReadAt: h(1), now, layer: null, consent: on2 }) !== null);

if (failures) process.exit(1);
console.log("\nAll checks passed.");
