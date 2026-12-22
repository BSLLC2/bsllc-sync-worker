// Run: npm run verify-r207-measurement
// Planted failures for the R207 step 1 measurement fixes. No network, no DB.
import assert from "node:assert/strict";
import { MetaAdapter } from "./ads/meta-adapter.js";
import { GoogleAdsAdapter } from "./ads/google-ads-adapter.js";
import { VerifyReadError } from "./ads/read-state.js";
import { readApplyBaseline, appendOutcomeOnce } from "./ads/apply-baseline.js";
import { matchedWindows, afterCheckDue, afterCheckNotBefore } from "./ads/matched-windows.js";
import { judge } from "./ads/outcome-judge.js";
import type { LevelReading } from "./ads/budget-outcome.js";
import { competingChangeReason } from "./ads/competing-changes.js";
import { guardApprovedBatch, type ApprovedFinding } from "./ads/apply-guards.js";

let passed = 0;
async function t(name: string, fn: () => void | Promise<void>) {
  try { await fn(); passed++; console.log(`  ok  ${name}`); }
  catch (e) { console.error(`FAIL  ${name}\n      ${e instanceof Error ? e.message : e}`); process.exitCode = 1; }
}
const quiet = () => {};
const mkMeta = (impl: typeof fetch, token = "tok") => {
  const m = new MetaAdapter({ accessToken: token } as any, quiet, impl);
  m.bindAccount("123");
  return m;
};
const mkGoogle = (query: (q: string) => Promise<any[]>) => {
  const g = new GoogleAdsAdapter({} as any, { loginCustomerId: "1", refreshToken: "x" }, quiet);
  g.bindAccount("999");
  (g as any).customer = async () => ({ query });
  return g;
};
const json = (body: unknown, status = 200) => (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;
const kindOf = async (p: Promise<unknown>) => { try { await p; return "no error"; } catch (e) { return e instanceof VerifyReadError ? e.kind : `other:${e}`; } };

const long_ago = ["2026-01-01", "2026-01-14"] as const;

(async () => {
  console.log("measurement integrity");
  await t("google: a query that errors throws 'failed', never zeros", async () => {
    const g = mkGoogle(async () => { throw new Error("deadline exceeded"); });
    assert.equal(await kindOf(g.verify("campaign", "5", ...long_ago)), "failed");
  });
  await t("google: no access is 'unavailable'", async () => {
    const g = mkGoogle(async () => { throw new Error("USER_PERMISSION_DENIED"); });
    assert.equal(await kindOf(g.verify("campaign", "5", ...long_ago)), "unavailable");
  });
  await t("google: an unfinished window is 'partial'", async () => {
    const g = mkGoogle(async () => []);
    const today = new Date().toISOString().slice(0, 10);
    assert.equal(await kindOf(g.verify("campaign", "5", "2026-01-01", today)), "partial");
  });
  await t("google: a real empty window is a genuine zero", async () => {
    const g = mkGoogle(async () => []);
    const r = await g.verify("campaign", "5", ...long_ago);
    assert.equal(r.metrics.conversions, 0);
  });
  await t("meta: HTTP 500 throws 'failed'", async () => {
    assert.equal(await kindOf(mkMeta(json({ error: { message: "temporarily unavailable" } }, 500)).verify("campaign", "7", ...long_ago)), "failed");
  });
  await t("meta: entity gone is 'unavailable'", async () => {
    assert.equal(await kindOf(mkMeta(json({ error: { message: "Object with ID '7' does not exist" } }, 400)).verify("campaign", "7", ...long_ago)), "unavailable");
  });
  await t("meta: no token is 'unavailable', not zeros", async () => {
    assert.equal(await kindOf(mkMeta(json({}), "").verify("campaign", "7", ...long_ago)), "unavailable");
  });
  await t("meta: a partial window is 'partial'", async () => {
    const today = new Date().toISOString().slice(0, 10);
    assert.equal(await kindOf(mkMeta(json({ data: [] })).verify("campaign", "7", "2026-01-01", today)), "partial");
  });

  console.log("apply is blocked without a baseline");
  await t("unreadable baseline: ok:false, nothing to store", async () => {
    const g = mkGoogle(async () => { throw new Error("quota"); });
    const r = await readApplyBaseline(g, "campaign", "5", new Date("2026-03-10T12:00:00Z"));
    assert.equal(r.ok, false);
    if (!r.ok) { assert.equal(r.kind, "failed"); assert.match(r.reason, /not made/); }
  });
  await t("readable baseline: two matched windows ending the day before", async () => {
    const g = mkGoogle(async () => [{ metrics: { cost_micros: 5_000_000, clicks: 3, impressions: 40, conversions: 2 } }]);
    const r = await readApplyBaseline(g, "campaign", "5", new Date("2026-03-10T12:00:00Z"));
    assert.ok(r.ok);
    if (r.ok) {
      assert.equal(r.windows["14"]!.windowEnd, "2026-03-09"); assert.equal(r.windows["14"]!.windowStart, "2026-02-24");
      assert.equal(r.windows["28"]!.windowStart, "2026-02-10"); assert.equal(r.anchor, "2026-03-10");
    }
  });

  console.log("matched windows and lag");
  const applied = new Date("2026-03-10T15:00:00Z");
  await t("windows are N days either side of the change day, which is in neither", () => {
    const w = matchedWindows(applied, 14);
    assert.deepEqual([w.beforeStart, w.beforeEnd, w.afterStart, w.afterEnd], ["2026-02-24", "2026-03-09", "2026-03-11", "2026-03-24"]);
  });
  await t("after-check waits for window end plus 7 days of lag", () => {
    assert.equal(afterCheckNotBefore(applied, 14), "2026-04-01");
    assert.equal(afterCheckDue(applied, 14, new Date("2026-03-25T00:00:00Z")), false);
    assert.equal(afterCheckDue(applied, 14, new Date("2026-03-31T23:00:00Z")), false);
    assert.equal(afterCheckDue(applied, 14, new Date("2026-04-01T01:00:00Z")), true);
  });
  await t("a retry weeks late reads the same dates", () => {
    assert.deepEqual(matchedWindows(applied, 28), matchedWindows(new Date("2026-03-10T01:00:00Z"), 28));
  });

  console.log("budget verdicts");
  const M = (n: number) => n * 1_000_000;
  const lvl = (level: "L2" | "L3", b: number, a: number, cb: number, ca: number): LevelReading =>
    ({ level, label: level === "L3" ? "qualified leads" : "closed sales", before: b, after: a, costBeforeMicros: M(cb), costAfterMicros: M(ca), scope: "account" });
  const bm = { costMicros: M(1000), conversions: 20 }, am = { costMicros: M(1500), conversions: 28 };
  await t("L5 only, conversions +40%: inconclusive, commercial verdict withheld, never won", () => {
    const r = judge("budget_limited", bm, am, null, 15000);
    assert.equal(r.verdict, "inconclusive"); assert.match(r.note, /Commercial verdict withheld/); assert.match(r.note, /not sales/); assert.match(r.note, /L5/);
  });
  // The noise band is wide on small counts by design (100 leads: 40%), so the
  // commercial cases use counts a verdict can actually stand on.
  await t("L3 leads +45% at $40 marginal under a $60 ceiling: won", () => {
    const r = judge("budget_limited", bm, am, null, 6000, { levels: [lvl("L3", 100, 145, 5000, 6800)] });
    assert.equal(r.verdict, "won"); assert.match(r.note, /Level used: L3/);
  });
  await t("L3 leads +45% but marginal $100 over a $60 ceiling: lost", () => {
    const r = judge("budget_limited", bm, am, null, 6000, { levels: [lvl("L3", 100, 145, 5000, 9500)] });
    assert.equal(r.verdict, "lost"); assert.match(r.note, /ceiling/);
  });
  await t("no ceiling: marginal above the before-period average ($50) is lost, at or under is won", () => {
    assert.equal(judge("budget_limited", bm, am, null, null, { levels: [lvl("L3", 100, 145, 5000, 9500)] }).verdict, "lost");
    assert.equal(judge("budget_limited", bm, am, null, null, { levels: [lvl("L3", 100, 145, 5000, 6800)] }).verdict, "won");
  });
  await t("L2 sales used when the sample allows it, ahead of leads", () => {
    const r = judge("budget_limited", bm, am, null, null, { levels: [lvl("L2", 50, 80, 5000, 6000), lvl("L3", 100, 145, 5000, 6800)] });
    assert.equal(r.verdict, "won"); assert.match(r.note, /Level used: L2/);
  });
  await t("insufficient sample at L2/L3 (4 leads): withheld, falls to observation", () => {
    const r = judge("budget_limited", bm, am, null, 5000, { levels: [lvl("L2", 1, 3, 1000, 1500), lvl("L3", 4, 7, 1000, 1500)] });
    assert.equal(r.verdict, "inconclusive"); assert.match(r.note, /withheld/); assert.match(r.note, /Too few/);
  });
  await t("cost for the windows unknown: inconclusive, withheld", () => {
    const r = judge("budget_limited", bm, am, null, 5000, { levels: [{ ...lvl("L3", 100, 145, 5000, 6800), costAfterMicros: null }] });
    assert.equal(r.verdict, "inconclusive"); assert.match(r.note, /unknown/);
  });
  await t("leads inside the noise band: inconclusive", () => {
    assert.equal(judge("budget_limited", bm, am, null, 5000, { levels: [lvl("L3", 100, 110, 5000, 5500)] }).verdict, "inconclusive");
  });
  await t("a failed read upstream never reaches judge: zeros before are 'too few', not a win", () => {
    const r = judge("budget_limited", { costMicros: 0, conversions: 0 }, am, null, 5000);
    assert.equal(r.verdict, "inconclusive");
  });

  console.log("competing changes and duplicates");
  await t("another finding applied in the windows withholds the verdict and names it", () => {
    const why = competingChangeReason({ otherFinding: { title: "Add negatives to Brand", appliedAt: new Date("2026-03-15") }, beforeShared: false, afterShared: false });
    assert.ok(why);
    const r = judge("budget_limited", bm, am, null, 5000, { levels: [lvl("L3", 100, 145, 5000, 6800)], competing: why });
    assert.equal(r.verdict, "inconclusive"); assert.match(r.note, /Add negatives to Brand/);
  });
  await t("an observed change in the before window withholds; an unseeable history does not claim a change", () => {
    assert.match(competingChangeReason({ otherFinding: null, beforeShared: true, afterShared: false }) ?? "", /before window/);
    assert.equal(competingChangeReason({ otherFinding: null, beforeShared: null, afterShared: null }), null);
  });
  await t("re-running does not add a second row or flip the recorded verdict", () => {
    const first = [{ horizonDays: 14, verdict: "won" }];
    const again = appendOutcomeOnce(first, { horizonDays: 14, verdict: "lost" });
    assert.deepEqual(again, first);
    assert.equal(appendOutcomeOnce(first, { horizonDays: 28, verdict: "lost" }).length, 2);
  });

  console.log("contradictory and rank-limited applies");
  const bud = (id: string, from: number, toUsd: number, ev: Record<string, number> | null = null): ApprovedFinding => ({
    id, findingType: "budget_limited", evidenceMetrics: ev,
    payload: { op: "budgets", body: [{ campaign: "Brand", fromDailyMicros: from, newDailyUsd: toUsd }] },
  });
  await t("budget up and budget down on one campaign: neither applied", () => {
    const g = guardApprovedBatch([bud("a", 50_000_000, 62.5), bud("b", 50_000_000, 40)]);
    assert.equal(g.refused.get("a")?.kind, "contradiction"); assert.equal(g.refused.get("b")?.kind, "contradiction");
  });
  await t("two raises on one campaign: the first goes, the second waits", () => {
    const g = guardApprovedBatch([bud("a", 50_000_000, 62.5), bud("b", 50_000_000, 62.5)]);
    assert.equal(g.refused.has("a"), false); assert.equal(g.refused.get("b")?.kind, "stacked");
  });
  await t("rank loss above budget loss: increase refused", () => {
    const g = guardApprovedBatch([bud("a", 50_000_000, 62.5, { budgetLostShare: 0.2, rankLostShare: 0.5 })]);
    assert.equal(g.refused.get("a")?.kind, "rank_limited");
  });
  await t("rank loss absent (unknown) or smaller: not refused", () => {
    assert.equal(guardApprovedBatch([bud("a", 50_000_000, 62.5, { budgetLostShare: 0.2 })]).refused.size, 0);
    assert.equal(guardApprovedBatch([bud("a", 50_000_000, 62.5, { budgetLostShare: 0.4, rankLostShare: 0.1 })]).refused.size, 0);
  });
  await t("different campaigns are independent", () => {
    const other = bud("b", 50_000_000, 40); (other.payload!.body as any[])[0].campaign = "Other";
    assert.equal(guardApprovedBatch([bud("a", 50_000_000, 62.5), other]).refused.size, 0);
  });

  console.log(`\n${passed} passed${process.exitCode ? ", some FAILED" : ""}`);
})();
