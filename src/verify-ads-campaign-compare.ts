// Run: npm run verify:ads-autonomy (or tsx src/verify-ads-campaign-compare.ts)
// Campaigns are ranked on confirmed return or like conversions, never a ticket's cost against an inquiry's. Invented accounts.
import assert from "node:assert/strict";
import { ceilingMayJudge, comparableOnCost, confirmedReturn, outcomeReads, spendBasisGap } from "./ads/campaign-compare.js";
import { testRefusal } from "./ads/ops/change-limits.js";
import { decideBidTarget } from "./ads/ops/bid-decision.js";
import { planPullback, pullbackApplyRefusal, pullbackFinding, type PullbackInput } from "./ads/budget-pullback.js";

let passed = 0;
function t(name: string, fn: () => void) {
  try { fn(); passed++; console.log(`  ok  ${name}`); }
  catch (e) { console.error(`FAIL  ${name}\n      ${e instanceof Error ? e.message : e}`); process.exitCode = 1; }
}
const $ = (n: number) => Math.round(n * 1_000_000);
const rn = (id: string) => `customers/999/campaignBudgets/${id}`;
/** Events: $43 a conversion. Classes: $10. Both $20 a day, over an approved month by a little. */
const base = (o: Partial<PullbackInput> = {}): PullbackInput => ({
  today: "2026-12-25",
  approvedCents: 117_000,
  days: [["events", 20 / 43], ["classes", 2]].flatMap(([id, conv]) => Array.from({ length: 24 }, (_, i) => ({
    accountId: "999", campaignId: String(id), day: `2026-12-${String(i + 1).padStart(2, "0")}`, costMicros: $(20), conversions: Number(conv),
  }))),
  avgDaily: { "999:events": $(20), "999:classes": $(20) },
  budgets: ["events", "classes"].map((id) => ({ accountId: "999", budgetResourceName: rn(id), dailyMicros: $(20), campaigns: [{ id, name: id }] })),
  firstCutPrior: {}, personChanged: [], ...o,
});
const cuts = (x: PullbackInput) => Object.fromEntries(planPullback(x).items.map((i) => [i.campaigns[0]!.id, i.toDailyMicros / 1e6]));
const leads = { events: { kind: "lead", valuePerConversion: null }, classes: { kind: "lead", valuePerConversion: null } };
const unlike = { events: { kind: "lead", valuePerConversion: null }, classes: { kind: "sale", valuePerConversion: 281 } };

console.log("campaign comparison");
t("alike conversions: the dearer one is cut first, as before", () => assert.deepEqual(Object.keys(cuts(base({ outcomes: leads }))), ["events"]));
for (const [name, o] of [["unlike kinds", { outcomes: unlike }], ["unread kinds", { outcomes: null }], ["a client with unlike outcomes", { outcomes: leads, outcomesUnlike: true }]] as const) {
  t(`${name}: an equal share, neither ranked below`, () => {
    const c = cuts(base(o));
    assert.equal(c.events, c.classes);
    assert.ok(c.events! >= 10 && c.events! < 20);
  });
}
t("the equal shares bring the month back, and only as far as needed", () => {
  const p = planPullback(base({ outcomes: unlike }));
  assert.equal(p.remainingOverCents, 0);
  const left = p.projection!.monthToDateCents + Math.round(p.items.reduce((s, i) => s + i.toDailyMicros, 0) * p.projection!.daysLeft / 10_000);
  assert.ok(left <= 117_000 && left > 117_000 - 100, String(left));
  const f = pullbackFinding(p, p.items[0]!, "2026-12-25");
  assert.match(JSON.stringify(f.evidence), /cannot be ranked/);
  assert.equal(pullbackApplyRefusal(base({ outcomes: unlike }), (f.changePayload as any).body, JSON.stringify(f.evidence)), null);
});
t("far over: each stops at half, none paused, the rest recorded", () => {
  const p = planPullback(base({ outcomes: unlike, approvedCents: 50_000 }));
  assert.deepEqual(p.items.map((i) => i.toDailyMicros), [$(10), $(10)]);
  assert.ok(p.remainingOverCents! > 0);
});
t("a budget at its floor leaves its share to the other", () =>
  assert.deepEqual(Object.keys(cuts(base({ outcomes: unlike, firstCutPrior: { [rn("classes")]: $(40) } }))), ["events"]));
const paid = (valueCents: number) => ({ valueCents, sales: 4, costCents: 100_000 });
t("confirmed return read for both: the lower return is cut first, whatever the platform counts", () =>
  assert.deepEqual(Object.keys(cuts(base({ outcomes: unlike, confirmed: { events: paid(900_000), classes: paid(120_000) } }))), ["classes"]));
t("confirmed return read for one only: the unread one is not ranked below", () => {
  const c = cuts(base({ outcomes: unlike, confirmed: { events: paid(900_000) } }));
  assert.equal(c.events, c.classes);
});
t("spend with no conversion goes first, unless it has confirmed sales", () => {
  const x = base({ outcomes: unlike });
  const days = x.days!.map((d) => d.campaignId === "events" ? { ...d, conversions: 0 } : d);
  assert.deepEqual(Object.keys(cuts({ ...x, days })), ["events"]);
  assert.equal(Object.keys(cuts({ ...x, days, confirmed: { events: paid(900_000) } })).length, 2);
});
t("kinds are read per campaign; a mix or a wide value gap is unlike", () => {
  const m = outcomeReads([
    { campaignId: "1", category: "SUBMIT_LEAD_FORM", conversions: 2, value: 0 }, { campaignId: "1", category: "PHONE_CALL_LEAD", conversions: 1, value: 0 },
    { campaignId: "2", category: "PURCHASE", conversions: 4, value: 1124 }, { campaignId: "3", category: "PURCHASE", conversions: 1, value: 40 },
    { campaignId: "4", category: "PURCHASE", conversions: 1, value: 281 }, { campaignId: "4", category: "LEAD", conversions: 1, value: 0 },
  ]);
  assert.deepEqual(["1", "2", "3", "4"].map((id) => m.get(id)!.kind), ["lead", "sale", "sale", "mixed"]);
  assert.equal(comparableOnCost([m.get("2"), m.get("3")]), false);
  assert.equal(comparableOnCost([m.get("1"), m.get("1")]), true);
  assert.equal(comparableOnCost([m.get("1"), undefined]), false);
});
t("capacity not recorded passes inside the approved budget and blocks past it; at capacity blocks both", () => {
  assert.equal(spendBasisGap({ confirmedReturn: 3, capacity: null, room: true }), null);
  assert.match(spendBasisGap({ confirmedReturn: 3, capacity: null, room: true, beyondApproved: true })!, /not recorded/);
  assert.equal(spendBasisGap({ confirmedReturn: 3, capacity: "yes", room: true, beyondApproved: true }), null);
  for (const beyondApproved of [false, true]) assert.match(spendBasisGap({ confirmedReturn: 3, capacity: "no", room: true, beyondApproved })!, /no capacity/);
});
t("the ceiling does not condemn a campaign whose confirmed sales pay, nor judge unlike kinds", () => {
  const j = { confirmedReturn: null, costPerConversionCents: 5_000, ceilingCents: 4_000 };
  assert.equal(ceilingMayJudge(j), true);
  assert.equal(ceilingMayJudge({ ...j, confirmedReturn: 0.5 }), true);
  for (const x of [{ confirmedReturn: 3 }, { outcomesUnlike: true }, { kind: "mixed" }]) assert.equal(ceilingMayJudge({ ...j, ...x }), false);
});
t("more spend needs a return and room", () => {
  assert.equal(spendBasisGap({ confirmedReturn: 3, capacity: "yes", room: true }), null);
  for (const x of [{ confirmedReturn: null, capacity: "yes" as const, room: true },
    { confirmedReturn: 3, capacity: "yes" as const, room: false }, { confirmedReturn: 3, capacity: "yes" as const, room: null }]) assert.ok(spendBasisGap(x));
  assert.equal(confirmedReturn({ valueCents: 500_000, sales: 2, costCents: 1_000 }), null);
});
const tabletest = { type: "keyword" as const, entities: ["k"], adGroups: ["g"], monthlySpendCents: 1_000 };
t("a bounded test runs inside the budget where outcomes are alike, and never where they are unlike", () => {
  assert.equal(testRefusal(tabletest, [], 100_000, false, false), null);
  assert.match(testRefusal(tabletest, [], 100_000, false, true)!, /unlike kinds/);
  assert.match(testRefusal({ ...tabletest, monthlySpendCents: 20_001 }, [], 100_000, false)!, /20% of the approved month/);
});
t("no target is judged where results are unlike", () => {
  const f = { strategy: "TARGET_CPA", portfolio: false, targetCpaMicros: $(50), conversions: 40, costMicros: $(4_000), ceilingMicros: $(40), rankLostShare: 0, overPace: false };
  assert.equal(decideBidTarget(f).action, "tighten");
  assert.equal(decideBidTarget({ ...f, outcomesUnlike: true }).action, "hold");
});
console.log(`${passed} passed`);
