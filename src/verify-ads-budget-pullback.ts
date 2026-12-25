// Run: npm run verify:ads-autonomy (or tsx src/verify-ads-budget-pullback.ts; add --write to rewrite the sample)
// R215: automatic budget lowering. Fixtures only, no network, no DB.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import {
  planPullback, planRestore, pullbackApplyRefusal, pullbackFinding, restoreApplyRefusal, restoreFinding, type CutRecord, type PullbackBudget, type PullbackInput, type SpendDay,
} from "./ads/budget-pullback.js";
import { filePullbacks, readPullbackInput } from "./ads/budget-pullback-run.js";
import { guardApprovedBatch } from "./ads/apply-guards.js";
import { applyChangeSet, rollbackChangeSet } from "./apply-ads-changes.js";
import { judge } from "./ads/outcome-judge.js";

let passed = 0;
async function t(name: string, fn: () => void | Promise<void>) {
  try { await fn(); passed++; console.log(`  ok  ${name}`); }
  catch (e) { console.error(`FAIL  ${name}\n      ${e instanceof Error ? e.message : e}`); process.exitCode = 1; }
}
const $ = (n: number) => Math.round(n * 1_000_000);
const TODAY = "2026-12-25";
/** `perDay` dollars every day from the 1st (or `from`) to `to`. */
function spend(campaignId: string, perDay: number, conv = 1, from = 1, to = 24): SpendDay[] {
  return Array.from({ length: to - from + 1 }, (_, i) => ({
    accountId: "999", campaignId, day: `2026-12-${String(from + i).padStart(2, "0")}`, costMicros: $(perDay), conversions: conv,
  }));
}
const budget = (id: string, daily: number, campaigns = [id]): PullbackBudget => ({
  accountId: "999", budgetResourceName: `customers/999/campaignBudgets/${id}`, dailyMicros: $(daily), campaigns: campaigns.map((c) => ({ id: c, name: `Campaign ${c}` })),
});
const rn = (id: string) => `customers/999/campaignBudgets/${id}`;
/** The running campaigns' last week, as the live read gives it. */
const weekOf = (days: SpendDay[], off: string[] = ["off"]) => days.filter((r) => r.day >= "2026-12-18" && !off.includes(r.campaignId))
  .reduce<Record<string, number>>((m, r) => ((m[`999:${r.campaignId}`] = (m[`999:${r.campaignId}`] ?? 0) + r.costMicros / 7), m), {});
/** $100 a day against $2,800: 24 days spent, 7 left, $3,100 projected. */
const base = (o: Partial<PullbackInput> = {}): PullbackInput => {
  const days = o.days === undefined ? spend("1", 100) : o.days;
  return { today: TODAY, approvedCents: 280_000, days, avgDaily: weekOf(days ?? []), budgets: [budget("1", 100)], firstCutPrior: {}, personChanged: [], ...o };
};
const to = (x: PullbackInput) => planPullback(x).items.map((i) => [i.budgetResourceName.split("/").pop(), i.toDailyMicros / 1e6]);

(async () => {
  console.log("ads budget pull-back");
  await t("over pace: lowered just enough", () => {
    const p = planPullback(base());
    assert.deepEqual([p.projection!.projectionCents, p.projection!.daysLeft, p.remainingOverCents], [310_000, 7, 0]);
    assert.deepEqual(to(base()), [["1", 57.14]]);
  });
  await t("already over approved: down to the floor, never zero, the rest recorded", () => {
    const p = planPullback(base({ approvedCents: 200_000 }));
    assert.equal(p.items[0]!.toDailyMicros, $(50));
    assert.equal(p.remainingOverCents, 240_000 + 70_000 - 200_000 - 35_000);
  });
  await t("under pace: nothing", () => assert.equal(planPullback(base({ approvedCents: 400_000 })).state, "within"));
  await t("overrun under 2% of approved: nothing", () => assert.equal(planPullback(base({ approvedCents: 305_000 })).state, "within"));
  await t("approved missing: nothing", () => assert.equal(planPullback(base({ approvedCents: null })).state, "no_budget"));
  await t("any unread figure: nothing", () => {
    for (const k of ["days", "avgDaily", "budgets", "firstCutPrior", "personChanged"] as const) {
      const p = planPullback(base({ [k]: null }));
      assert.deepEqual([p.state, p.items.length], ["unread", 0], k);
    }
  });
  await t("a campaign switched off mid-month still counts in what was spent", () => {
    const p = planPullback(base({ days: [...spend("1", 100), ...spend("off", 50, 0, 1, 10)] }));
    assert.equal(p.projection!.monthToDateCents, 290_000);
    assert.equal(p.projection!.dailyRateMicros, $(100));
  });
  const two = (approved: number, o: Partial<PullbackInput> = {}) => base({
    approvedCents: approved, days: [...spend("good", 100, 2), ...spend("poor", 100, 0)], budgets: [budget("good", 100), budget("poor", 100)], ...o,
  });
  await t("the poor campaign is cut first and the good one left", () => assert.deepEqual(to(two(590_000)), [["poor", 57.14]]));
  await t("the good one is cut when still needed", () => assert.deepEqual(to(two(560_000)), [["poor", 50], ["good", 64.28]]));
  await t("the floor is half of the budget before the first cut, across days", () => {
    const next = base({ approvedCents: 200_000, budgets: [budget("1", 60)], firstCutPrior: { [rn("1")]: $(100) } });
    assert.deepEqual(to(next), [["1", 50]]);
    assert.equal(planPullback({ ...next, budgets: [budget("1", 50)] }).state, "nothing_to_cut");
  });
  await t("after a cut the lower budget is the pace, so the next day does not cut again", () =>
    assert.equal(planPullback(base({ budgets: [budget("1", 57.14)], firstCutPrior: { [rn("1")]: $(100) } })).state, "within"));
  await t("a budget a person changed is left and the others used", () =>
    assert.deepEqual(to(two(590_000, { personChanged: [rn("poor")] })), [["good", 57.14]]));
  await t("a shared budget is one budget", () => {
    const p = planPullback(base({ days: [...spend("1", 60), ...spend("2", 40)], budgets: [budget("s", 100, ["1", "2"])] }));
    assert.equal(p.items.length, 1);
    assert.equal(p.items[0]!.avgDailyMicros, $(100));
    assert.equal(p.items[0]!.toDailyMicros, $(57.14));
  });
  await t("a budget far above what is spent is set below the spend", () => assert.deepEqual(to(base({ budgets: [budget("1", 500)], firstCutPrior: { [rn("1")]: $(100) } })), [["1", 57.14]]));
  await t("a change under $1 a day is not made", () =>
    assert.equal(planPullback(base({ days: spend("1", 2), approvedCents: 5_800, budgets: [budget("1", 2)] })).items.length, 0));

  const plan = planPullback(base());
  const f = pullbackFinding(plan, plan.items[0]!, TODAY);
  const body = (f.changePayload as { body: unknown[] }).body;
  const ev = JSON.stringify(f.evidence);
  await t("apply: unchanged and still over passes", () => assert.equal(pullbackApplyRefusal(base(), body, ev), null));
  await t("apply: a moved budget, a person, an unread figure or a month back inside refuses", () => {
    for (const x of [base({ budgets: [budget("1", 90)] }), base({ personChanged: [rn("1")] }), base({ days: null }), base({ approvedCents: 400_000 })]) {
      assert.match(pullbackApplyRefusal(x, body, ev) ?? "(passed)", /Nothing was changed\.$/);
    }
  });
  await t("apply, read back, undo restores the prior budget", async () => {
    let amount = $(100);
    const writes: number[] = [];
    const customer = {
      query: async () => [{ campaign: { id: "1", name: "Campaign 1" }, campaign_budget: { resource_name: rn("1"), amount_micros: amount } }],
      campaignBudgets: { update: async (p: any[], o?: { validate_only?: boolean }) => { if (!o?.validate_only) { amount = p[0].amount_micros; writes.push(amount); } return {}; } },
    };
    const out = await applyChangeSet(customer, "999", { client: "x", budgets: body as any }, { apply: true, onLog: () => {} });
    assert.ok(!out.log.some((l) => l.includes("⚠")));
    await rollbackChangeSet(customer, out.priorValues, { apply: true, onLog: () => {} });
    assert.deepEqual(writes, [$(57.14), $(100)]);
  });
  await t("a raise of the same budget waits and the cut applies", () => {
    const g = guardApprovedBatch([
      { id: "raise", findingType: "budget_limited", evidenceMetrics: null, payload: { op: "budgets", body: [{ campaign: "Campaign 1", newDailyUsd: 120, fromDailyMicros: $(100) }] } },
      { id: "cut", findingType: "budget_return", evidenceMetrics: null, pullback: true, payload: f.changePayload as any },
    ]);
    assert.deepEqual([g.refused.get("raise")?.kind, g.refused.has("cut")], ["stacked", false]);
  });
  await t("a move that raises or lowers a pulled-back budget waits; the cut applies, whatever the order", () => {
    const move = (donor: string, receiver: string) => ({ id: "move", findingType: "budget_limited", evidenceMetrics: null, payload: { op: "budgets", body: [
      { campaign: donor, newDailyUsd: 90, fromDailyMicros: $(100) }, { campaign: receiver, newDailyUsd: 110, fromDailyMicros: $(100) }] } });
    const cut = { id: "cut", findingType: "budget_return", evidenceMetrics: null, pullback: true, payload: f.changePayload as any };
    for (const m of [move("Other", "Campaign 1"), move("Campaign 1", "Other")]) {
      const g = guardApprovedBatch([m, cut]);
      assert.deepEqual([g.refused.has("move"), g.refused.has("cut")], [true, false]);
    }
  });
  await t("a pull-back is never judged lost", () =>
    assert.equal(judge("budget_return", { conversions: 30, costMicros: $(900) } as any, { conversions: 1, costMicros: $(100) } as any, 0, null).verdict, "inconclusive"));

  /** The loader on a stub database and account. */
  const scan = { account_id: "999", covered_from: "2026-11-01", covered_to: "2026-12-24", ok: true, last_scan_at: new Date("2026-12-25T10:00:00Z") };
  const db = (over: { scans?: any[]; priors?: any[] } = {}) => ({
    async query(sql: string) {
      if (sql.includes("client_targets")) return { rows: [{ ad_budget_cents: 280_000 }] };
      if (sql.includes("ads_daily_scans")) return { rows: over.scans ?? [scan] };
      if (sql.includes("ads_daily_metrics")) return { rows: spend("1", 100).map((r) => ({ account_id: "999", campaign_id: "1", metric_date: r.day, cost_micros: r.costMicros, conversions: 1 })) };
      return { rows: over.priors ?? [] };
    },
  }) as any;
  const account = (events: any[] = []) => async () => ({
    query: async (sql: string) => sql.includes("change_event") ? events
      : sql.includes("time_zone") ? [{ customer: { time_zone: "America/New_York" } }]
      : sql.includes("segments.date") ? spend("1", 100, 1, 18).map((r) => ({ campaign: { id: 1 }, segments: { date: r.day }, metrics: { cost_micros: r.costMicros } }))
      : [{ campaign: { id: 1, name: "Campaign 1" }, campaign_budget: { resource_name: rn("1"), amount_micros: $(100) } }],
  });
  const read = (d: any, now = "2026-12-25T10:10:00Z", events: any[] = []) =>
    readPullbackInput(d, { clientId: "c1", accountIds: ["999"], customerFor: account(events), now: new Date(now) });
  await t("the reads give the plan; stale or short spend is unread, never zero", async () => {
    assert.equal(planPullback(await read(db())).state, "cut");
    for (const s of [{ ...scan, ok: false }, { ...scan, covered_to: "2026-12-23" }, { ...scan, covered_from: "2026-12-20" }, { ...scan, last_scan_at: new Date("2026-12-23T10:00:00Z") }]) {
      assert.equal((await read(db({ scans: [s] }))).days, null);
    }
    assert.equal((await read(db({ scans: [] }))).days, null);
  });
  await t("the first cut's prior budget is read from the undo record", async () => {
    const x = await read(db({ priors: [{ entity_id: "1:pullback:2026-12-20", applied_at: new Date("2026-12-20T16:00:00Z"), change_payload_json: JSON.stringify({ body: [{ newDailyUsd: 100 }] }),
      evidence_json: "{}", rollback_json: JSON.stringify([{ kind: "budget", budgetResourceName: rn("1"), amountMicros: $(160) }]) }] }));
    assert.equal(x.firstCutPrior![rn("1")], $(160));
  });
  await t("last month's cut and this month's restore are read from the undo records", async () => {
    const rec = (entity: string, at: string, wrote: number, prior: number, evidence: object) => ({
      entity_id: entity, applied_at: new Date(at), change_payload_json: JSON.stringify({ body: [{ newDailyUsd: wrote }] }), evidence_json: JSON.stringify(evidence),
      rollback_json: JSON.stringify([{ kind: "budget", budgetResourceName: rn("1"), amountMicros: $(prior) }]),
    });
    const priors = [rec("1:pullback:2026-12-24", "2026-12-24T16:00:00Z", 100, 160, { pullback: { avgDailyMicros: $(150) } })];
    const one = await read(db({ priors }));
    assert.deepEqual(one.lastMonthCuts, {});
    const janRead = await read(db({ priors, scans: [{ ...scan, covered_to: "2027-01-01", last_scan_at: new Date("2027-01-02T09:00:00Z") }] }), "2027-01-02T10:00:00Z");
    assert.deepEqual([janRead.lastMonthCuts![rn("1")]!.priorMicros, janRead.lastMonthCuts![rn("1")]!.preCutAvgMicros, janRead.lastMonthCuts![rn("1")]!.restored], [$(160), $(150), false]);
    const done = await read(db({ priors: [...priors, rec("1:restore:2027-01-01", "2027-01-01T16:00:00Z", 160, 100, { restore: { final: true } })] }), "2027-01-02T10:00:00Z");
    assert.equal(done.lastMonthCuts![rn("1")]!.restored, true);
  });
  await t("filing is skipped for a client whose read failed, and nothing is thrown", async () => {
    const log: string[] = [];
    await filePullbacks({ query: async (s: string) => { if (s.includes("connector_mappings")) return { rows: [{ id: "c1", name: "A", external_id: "999" }] }; throw new Error("down"); } } as any,
      { customerFor: account(), actor: "t", now: new Date("2026-12-25T10:10:00Z"), dryRun: false, log: (l) => log.push(l) });
    assert.match(log[0]!, /Could not read/);
  });

  // Restore on the 1st. December cut: A from $102.48 to $51.24, B from $199.24 to $159.75.
  const cut = (prior: number, to: number, o: Partial<CutRecord> = {}): CutRecord =>
    ({ priorMicros: $(prior), lastWrittenMicros: $(to), preCutAvgMicros: $(prior), restored: false, personSince: false, ...o });
  const jan = (approved: number, budgets: PullbackBudget[], cuts: Record<string, CutRecord>, o: Partial<PullbackInput> = {}): PullbackInput => ({
    today: "2027-01-01", approvedCents: approved, days: [], avgDaily: Object.fromEntries(budgets.map((b) => [`999:${b.campaigns[0]!.id}`, b.dailyMicros])),
    budgets, firstCutPrior: {}, personChanged: [], lastMonthCuts: cuts, ...o,
  });
  const back = (x: PullbackInput) => planRestore(x).items.map((i) => [i.toDailyMicros / 1e6, i.targetMicros / 1e6, i.final]);
  const a = () => jan(250_000, [budget("1", 51.24)], { [rn("1")]: cut(102.48, 51.24) });
  const b = () => jan(590_000, [budget("1", 159.75)], { [rn("1")]: cut(199.24, 159.75) });
  await t("a December cut is restored on January 1, within the approved month", () => {
    assert.deepEqual(back(a()), [[80.64, 80.64, true]]);
    assert.deepEqual(back(b()), [[190.32, 190.32, true]]);
  });
  await t("with room it goes back to what it was, never above, and the 1st may be missed", () => {
    assert.deepEqual(back({ ...a(), approvedCents: 400_000 }), [[102.48, 102.48, true]]);
    assert.deepEqual(back({ ...a(), approvedCents: 400_000, today: "2027-01-09" }), [[102.48, 102.48, true]]);
  });
  await t("several budgets are restored proportionally so they fit together", () => {
    const x = jan(400_000, [budget("1", 50), budget("2", 25)], { [rn("1")]: cut(100, 50), [rn("2")]: cut(50, 25) });
    assert.deepEqual(back(x), [[86.02, 86.02, true], [43.01, 43.01, true]]);
  });
  await t("a big restore goes in steps the apply limits allow, then stops when done", () => {
    const x = jan(3_000_000, [budget("1", 300)], { [rn("1")]: cut(600, 300) });
    assert.deepEqual(back(x), [[400, 600, false]]);
    assert.deepEqual(back({ ...x, lastMonthCuts: { [rn("1")]: cut(600, 600, { restored: true }) } }), []);
  });
  await t("left alone: a person since, a different live budget, no approval, unread, or cut again this month", () => {
    const x = a();
    for (const y of [
      { ...x, lastMonthCuts: { [rn("1")]: cut(102.48, 51.24, { personSince: true }) } }, { ...x, budgets: [budget("1", 70)] },
      { ...x, approvedCents: null }, { ...x, approvedCents: undefined }, { ...x, days: null }, { ...x, lastMonthCuts: null }, { ...x, firstCutPrior: { [rn("1")]: $(51.24) } },
    ]) assert.deepEqual(back(y), []);
    assert.match(planRestore({ ...x, approvedCents: null }).left[0]!.why, /No approved monthly ad budget/);
  });
  await t("while it is put back it is not cut; unrestored, the floor stays half of the original", () => {
    const hot = { ...a(), approvedCents: 100_000 };
    assert.deepEqual(back(hot), []);
    assert.equal(planPullback(hot).state, "nothing_to_cut");
    assert.equal(planPullback(a(), [rn("1")]).items.length, 0);
  });
  await t("apply: the restore is worked out again from the recorded cuts", () => {
    const x = a();
    const plan = planRestore(x);
    const found = restoreFinding(plan, plan.items[0]!, { today: x.today, approvedCents: x.approvedCents! });
    const body = (found.changePayload as { body: any[] }).body;
    const ev = JSON.stringify(found.evidence);
    assert.equal(restoreApplyRefusal(x, body, ev), null);
    for (const y of [{ ...x, lastMonthCuts: {} }, { ...x, approvedCents: 200_000 }, { ...x, budgets: [budget("1", 60)] }, { ...x, personChanged: [rn("1")] }]) {
      assert.match(restoreApplyRefusal(y, body, ev) ?? "(passed)", /Nothing was changed\.$/);
    }
    assert.match(restoreApplyRefusal(x, [{ ...body[0], newDailyUsd: 100 }], ev) ?? "(passed)", /more than the approved month/);
  });

  // The contract with the app: what the real functions produce, byte for byte.
  const sampleInput = two(560_000);
  const sp = planPullback(sampleInput);
  const restoreInput = jan(400_000, [budget("1", 50), budget("2", 25)], { [rn("1")]: cut(100, 50), [rn("2")]: cut(50, 25) });
  const rp = planRestore(restoreInput);
  const sample = JSON.stringify({
    input: sampleInput, findings: sp.items.map((i) => pullbackFinding(sp, i, TODAY)),
    restore: { input: restoreInput, findings: rp.items.map((i) => restoreFinding(rp, i, { today: restoreInput.today, approvedCents: 400_000 })) },
  }, null, 2) + "\n";
  const path = new URL("../fixtures/budget-pullback-sample.json", import.meta.url);
  if (process.argv.includes("--write")) writeFileSync(path, sample);
  await t("the committed contract sample is what the worker produces", () => assert.equal(readFileSync(path, "utf8"), sample));
  console.log(`${passed} passed${process.exitCode ? ", with failures" : ""}`);
})();
