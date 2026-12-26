// Runs with `npm run verify:ads-autonomy`. The acceptance scorecard: every
// criterion in pass, fail, not_yet and unreadable. Fixtures only.
import assert from "node:assert/strict";
import { criteria, formatScorecard, scorecard, OPERATION_KEYS, type AcceptanceRows, type DecisionRow, type FindingRow, type Result } from "./ads/acceptance.js";
import { ACCEPTANCE_QUERIES, loadAcceptanceRows, printScorecardSafely } from "./ads/acceptance-load.js";

let passed = 0;
async function t(name: string, fn: () => void | Promise<void>) {
  try { await fn(); passed++; console.log(`  ok  ${name}`); }
  catch (e) { console.error(`FAIL  ${name}\n      ${e instanceof Error ? e.message : e}`); process.exitCode = 1; }
}
const now = new Date("2026-12-26T12:00:00Z");
const later = new Date("2027-02-01T12:00:00Z");
const GO = "2026-12-24T01:03:00Z";
const ago = (h: number) => new Date(now.getTime() - h * 3_600_000).toISOString();
const j = JSON.stringify;

const OPS: Record<string, string> = { add_keyword: "addKeywords", keyword_bid: "keywordBids", bid_target: "bidTargets", entity_status: "entityStatus", create_rsa: "createRsa", phrase_negative: "phraseNegatives" };
const budgets = j({ op: "budgets", body: [{ campaign: "Secret Campaign", fromDailyMicros: 10_000_000, newDailyUsd: 15 }] });
const keywords = j({ op: "addKeywords", body: [{ term: "secretterm", source: "keyword_gap", dataDate: "2026-12-25" }] });

const finding = (over: Partial<FindingRow> = {}): FindingRow => ({
  id: "f1", clientId: "c1", platform: "google_ads", accountId: "111", findingType: "keyword_gap", status: "verifying",
  approvedBy: "automation:ads-approver", approvedAt: ago(10), appliedAt: ago(9), firstSeenAt: ago(30),
  changePayloadJson: keywords, evidenceJson: null, rollbackJson: j([{ kind: "keywords_added" }]), outcomesJson: null, ...over,
});
const decision = (over: Partial<DecisionRow> = {}): DecisionRow => ({
  runId: "r1", decidedAt: ago(10), clientId: "c1", accountId: "111", findingId: "f1", operation: "add_keyword", mode: "live", verdict: "approved",
  gatesJson: j([{ name: "churned", pass: true, why: "Client is active." }]), spendJson: null,
  inputsJson: j({ month: { approvedMonthlyCents: 100_000, monthToDateSpendCents: { value: 200_000 }, liveBudgets: [], daysLeftInMonth: 6 } }),
  chosenJson: j({ why: "The finding's own rule asks for this change." }), conflictJson: null, ...over,
});
const applied = (log: string[] = ["     APPLIED and read back"], id = "f1", at = ago(9)) => ({ findingId: id, action: "applied", note: "Applied.", detailJson: j({ log }), at });
const approval = (id = "f1", at = ago(10)) => ({ findingId: id, action: "auto_approved", note: null, detailJson: null, at });

const held = (kind: string, entityId: string, over: Record<string, unknown> = {}) => ({
  clientId: "c1", accountId: "111", kind, entityId, parentId: null as string | null, campaignId: "9", name: null as string | null, status: "ENABLED",
  attrsJson: null as string | null, validFrom: "2026-11-01", validTo: null as string | null, ...over,
});
const base = (): AcceptanceRows => ({
  clients: [{ id: "c1", status: "active", healthcare: false, budgetRaiseAuto: null }, { id: "gone", status: "churned", healthcare: false, budgetRaiseAuto: null }],
  mappings: [{ clientId: "c1", source: "google_ads", enabled: true, externalId: "111" }, { clientId: "gone", source: "google_ads", enabled: true, externalId: "999" }],
  actors: [{ id: "ads-approver", enabled: true, grantedAt: GO }],
  collections: [{ clientId: "c1", platform: "google_ads", accountId: "111", status: "complete", startedAt: ago(3), finishedAt: ago(2) }],
  heartbeats: [{ job: "ads_autonomy", ranAt: ago(1), ok: true, note: "live: 1 approved; 0 errors" }],
  findings: [finding()],
  events: [approval(), applied()],
  decisions: [decision()],
  switches: [], switchEvents: [],
  research: [{ clientId: "c1", completedAt: "2026-12-25T00:00:00Z" }],
  structure: [held("campaign", "9", { name: "Secret" }), held("keyword", "ag:7:1", { parentId: "7", name: "secret keyword", attrsJson: j({ negative: false }) }),
    held("ad", "7~1", { parentId: "7", attrsJson: j({ headlines: j(["One", "Two", "Three"]), descriptions: j(["Line a", "Line b"]) }) })],
  convertedTerms: [{ clientId: "c1", accountId: "111", campaignId: "9", term: "secret buyer search", firstDay: "2026-12-01" }],
  termScans: [{ accountId: "111", ok: true }],
});
/** Gone live, nothing done. */
const quiet = (): AcceptanceRows => ({ ...base(), findings: [], events: [], decisions: [], heartbeats: [], actors: base().actors });

const get = (r: AcceptanceRows, id: string, at = now) => criteria(r, at).find((c) => c.id === id)!;
function is(r: AcceptanceRows, id: string, want: Result, at = now) {
  const c = get(r, id, at);
  assert.equal(c.result, want, `${id}: ${c.result} — ${c.evidence}`);
  return c.evidence;
}
const held_ = (over: Partial<DecisionRow>, gates: unknown[] = []) => decision({ verdict: "hold", gatesJson: j(gates), ...over });
const bidFinding = finding({ changePayloadJson: j({ op: "keywordBids", body: [] }), findingType: "rank_limited" });
const raise = finding({ changePayloadJson: budgets, findingType: "budget_limited" });
const spend = (after: number, needs = false) => j({ positionAfterCents: after, limitCents: 120_000, needsPermission: needs });
const withOp = (op: string, log?: string[]): AcceptanceRows => ({
  ...base(),
  findings: [finding({ changePayloadJson: op.startsWith("budget") ? budgets : j({ op: OPS[op] ?? "campaignNegatives", body: [] }), findingType: "x" })],
  decisions: [decision({ operation: op })], events: [approval(), applied(log)],
});

async function main() {
  await t("A pass, not_yet, fail", () => {
    is(base(), "A", "pass");
    is({ ...base(), decisions: [], findings: [] }, "A", "pass"); // live run, nothing proposed
    is(quiet(), "A", "not_yet", new Date("2026-12-24T06:00:00Z"));
    is({ ...base(), collections: [] }, "A", "fail");
    is({ ...base(), decisions: [], findings: [finding({ status: "proposed", appliedAt: null })] }, "A", "fail");
    is({ ...base(), decisions: [], findings: [], heartbeats: [{ job: "ads_autonomy", ranAt: ago(1), ok: false, note: "live: no decisions; 1 errors" }] }, "A", "could_not_read");
    is({ ...base(), mappings: [] }, "A", "not_yet");
  });
  await t("B only the 20% budget raise waits for permission", () => {
    is(base(), "B", "pass");
    is({ ...base(), findings: [raise], decisions: [held_({ operation: "budget_raise", spendJson: spend(130_000, true) })] }, "B", "pass");
    assert.match(is({ ...base(), decisions: [held_({}, [{ name: "human_change", pass: false, why: "A person changed this." }])] }, "B", "pass"), /human_change 1/);
    is({ ...base(), decisions: [held_({ operation: "keyword_bid" }, [{ name: "permission", pass: false, why: "20% or more." }])] }, "B", "fail");
    is({ ...base(), decisions: [held_({ verdict: "blocked" }, [{ name: "actor", pass: false, why: "The approver has not been granted this operation." }])] }, "B", "fail");
    is({ ...base(), decisions: [held_({ operation: "budget_raise", spendJson: spend(110_000, true) })] }, "B", "fail");
    is({ ...base(), findings: [bidFinding], decisions: [], events: [{ findingId: "f1", action: "apply_failed", note: "raising it needs permission.", detailJson: null, at: ago(2) }] }, "B", "fail");
    is({ ...base(), decisions: [decision({ gatesJson: "{", verdict: "hold" })] }, "B", "could_not_read");
    is(quiet(), "B", "not_yet");
  });
  await t("C no unpermitted 20% raise", () => {
    const r = (after: number, auto: string | null): AcceptanceRows => ({
      ...base(), findings: [raise], decisions: [decision({ operation: "budget_raise", spendJson: spend(after) })],
      clients: [{ id: "c1", status: "active", healthcare: false, budgetRaiseAuto: auto }],
    });
    is(r(110_000, null), "C", "pass");
    is(r(120_000, "on"), "C", "pass");
    is(r(120_000, null), "C", "fail");
    is({ ...r(110_000, null), decisions: [] }, "C", "could_not_read");
    is(base(), "C", "not_yet");
  });
  await t("D over budget still gets the rest", () => {
    is(base(), "D", "pass");
    is({ ...base(), decisions: [held_({}, [{ name: "x", pass: false, why: "Over the budget." }])] }, "D", "fail");
    is({ ...base(), decisions: [decision({ inputsJson: j({ month: { approvedMonthlyCents: 900_000, monthToDateSpendCents: { value: 1 }, liveBudgets: [], daysLeftInMonth: 6 } }) })] }, "D", "not_yet");
    is({ ...base(), decisions: [decision({ inputsJson: null })] }, "D", "could_not_read");
    is(quiet(), "D", "not_yet");
  });
  await t("E each operation: pass, fail, not_yet", () => {
    for (const op of OPERATION_KEYS) {
      is(withOp(op), `E.${op}`, "pass");
      is(withOp(op, ["     APPLIED"]), `E.${op}`, "could_not_read");
      is(withOp(op, ["     APPLIED and read back", "     APPLIED; the read-back could not be read"]), `E.${op}`, "could_not_read");
      is(withOp(op, ["     APPLIED, but the read-back did not confirm it"]), `E.${op}`, "fail");
      is(quiet(), `E.${op}`, "not_yet");
    }
    assert.match(is({ ...base(), findings: [finding({ appliedAt: null, status: "approved" })], events: [approval()] }, "E.add_keyword", "not_yet"), /Furthest: approved/);
  });
  await t("F new ad applied", () => {
    assert.match(is(withOp("create_rsa"), "F", "pass"), /not recorded/);
    is(base(), "F", "not_yet");
    is(withOp("create_rsa", ["APPLIED, but the read-back did not find the new ad"]), "F", "fail");
  });
  await t("L decision quality", () => {
    const one = (payload: unknown, rollback: unknown, over: Partial<FindingRow> = {}): AcceptanceRows =>
      ({ ...base(), findings: [finding({ changePayloadJson: j(payload), rollbackJson: j(rollback), ...over })] });
    const kw = (term: string, source: string) => one({ op: "addKeywords", body: [{ term, source }] }, [{ kind: "keywords_added", terms: [term] }]);
    is(kw("secret two words", "keyword_gap"), "L", "pass");
    is(kw("secretword", "search_term"), "L", "pass");
    assert.doesNotMatch(is(kw("secretword", "keyword_gap"), "L", "fail"), /secretword/);
    is(one({ op: "addKeywords", body: [] }, [{ kind: "keywords_added" }]), "L", "could_not_read");
    const ad = (headlines: string[], descriptions: string[]) => one({ op: "createRsa", body: [] },
      [{ kind: "ads_created", resourceNames: ["customers/111/adGroupAds/7~2"], created: [{ headlines, descriptions }] }]);
    is(ad(["One", "Four", "Five"], ["Line c", "Line d"]), "L", "pass");
    is(ad(["One", "Two", "Three"], ["Line a", "Line b"]), "L", "fail");
    is({ ...ad(["One"], ["Line a"]), structure: [] }, "L", "could_not_read");
    const neg = (text: string, matchType = "EXACT") => one({ op: "campaignNegatives", body: [{ campaign: "Secret", matchType, keywords: [text] }] }, [{ kind: "negatives_added" }]);
    is(neg("something else"), "L", "pass");
    assert.match(is(neg("secret keyword"), "L", "fail"), /1 held keyword/);
    assert.match(is(neg("buyer search", "PHRASE"), "L", "fail"), /1 converted/);
    is({ ...neg("something else"), structure: null }, "L", "could_not_read");
    is({ ...neg("something else"), termScans: [] }, "L", "could_not_read");
    is({ ...neg("something else"), structure: base().structure!.filter((x) => x.kind !== "campaign") }, "L", "could_not_read");
    is(one({ op: "phraseNegatives", body: [{ campaignId: "9", phrase: "secret" }] }, []), "L", "fail");
    is(one({ op: "keywordBids", body: [] }, []), "L", "pass");
    is(quiet(), "L", "not_yet");
  });
  await t("G research fresh and traced", () => {
    is(base(), "G", "pass");
    is({ ...base(), research: [] }, "G", "fail");
    is({ ...base(), research: [{ clientId: "c1", completedAt: "2026-12-01T00:00:00Z" }] }, "G", "fail");
    is({ ...base(), research: [{ clientId: "c1", completedAt: "2026-12-23T00:00:00Z" }] }, "G", "fail"); // cites a run not on record
    is({ ...base(), findings: [] }, "G", "not_yet");
  });
  await t("H applied in 6 hours or refused", () => {
    is(base(), "H", "pass");
    const waiting = finding({ appliedAt: null, status: "approved" });
    is({ ...base(), findings: [waiting], events: [approval("f1", ago(2))] }, "H", "not_yet");
    assert.match(is({ ...base(), findings: [waiting], events: [approval()] }, "H", "fail"), /finding f1/);
    is({ ...base(), findings: [waiting], events: [approval(), { findingId: "f1", action: "apply_failed", note: "Refused.", detailJson: null, at: ago(9) }] }, "H", "pass");
    is({ ...base(), findings: [finding({ appliedAt: ago(1) })], events: [approval(), applied(undefined, "f1", ago(1))] }, "H", "fail");
    is(quiet(), "H", "not_yet");
  });
  await t("I prior values and read-back", () => {
    is(base(), "I", "pass");
    is({ ...base(), findings: [finding({ rollbackJson: null })] }, "I", "fail");
    is({ ...base(), events: [applied(["APPLIED, but the read-back did not find it"])] }, "I", "fail");
    is({ ...base(), events: [applied(["APPLIED"])] }, "I", "could_not_read");
    is(quiet(), "I", "not_yet");
  });
  await t("J nothing outside", () => {
    is(base(), "J", "pass");
    is(quiet(), "J", "not_yet");
    is({ ...base(), decisions: [decision({ clientId: "gone", accountId: "999" })] }, "J", "fail");
    is({ ...base(), decisions: [decision({ accountId: "222" })] }, "J", "fail");
    const stop = { scope: "global", clientId: null, operation: null, stopped: true, covers: "automation", setAt: ago(20) };
    is({ ...base(), switches: [stop] }, "J", "fail");
    // Released since: the press history still shows it was on at the time.
    const press = (action: string, stopped: boolean, at: string) => ({ action, at, detailJson: j({ scope: "global", clientId: null, operation: null, stopped, covers: "automation" }) });
    is({ ...base(), switches: [{ ...stop, stopped: false, setAt: ago(1) }], switchEvents: [press("switch_stopped", true, ago(20)), press("switch_released", false, ago(1))] }, "J", "fail");
    is({ ...base(), switches: [{ ...stop, setAt: ago(1) }] }, "J", "pass");
  });
  await t("K results by operation", () => {
    const done = finding({ outcomesJson: j([{ horizonDays: 14, verdict: "lost" }, { horizonDays: 28, verdict: "won" }]) });
    assert.match(is({ ...base(), findings: [done] }, "K", "pass", later), /add_keyword better 1/);
    is(base(), "K", "not_yet");
    is(base(), "K", "fail", later);
    is(base(), "K", "could_not_read", new Date("2027-01-18T12:00:00Z"));
    is({ ...base(), findings: [finding({ outcomesJson: "{" })] }, "K", "could_not_read", later);
    is(quiet(), "K", "not_yet");
    is({ ...base(), findings: null }, "K", "could_not_read", later);
  });
  await t("a failed read is never pass", () => {
    const all: AcceptanceRows = { clients: null, mappings: null, actors: null, collections: null, heartbeats: null, findings: null, events: null, decisions: null, switches: null, switchEvents: null, research: null, structure: null, convertedTerms: null, termScans: null };
    for (const c of criteria(all, now)) assert.equal(c.result, "could_not_read", c.id);
    for (const key of Object.keys(base()) as (keyof AcceptanceRows)[]) {
      const used = criteria({ ...base(), [key]: null }, now).filter((c) => c.result === "could_not_read");
      assert.ok(used.length > 0, `${key} unread changes nothing`);
    }
  });
  await t("nothing before go-live counts", () => {
    const old = { ...base(), actors: [{ id: "ads-approver", enabled: true, grantedAt: ago(1) }] };
    for (const id of ["B", "F", "H", "I", "J", "K", "E.add_keyword"]) is(old, id, "not_yet");
    is({ ...base(), actors: [] }, "B", "not_yet");
  });
  await t("the print carries no term or campaign name and no churned client", () => {
    const r = { ...base(), findings: [finding(), raise, finding({ id: "f2", clientId: "gone" })], decisions: [decision({ chosenJson: j({ why: 'Blocked "secretterm" today.' }), verdict: "hold" })] };
    const text = formatScorecard(scorecard(r, now));
    assert.ok(!/secretterm|Secret Campaign/i.test(text));
    assert.ok(!text.includes("CLIENT gone"));
    assert.match(text, /LATEST RUN r1/);
    assert.match(formatScorecard(scorecard({ ...base(), decisions: null }, now)), /could not read the decisions/);
  });
  await t("the loader only selects, and a failed query is null", async () => {
    for (const sql of Object.values(ACCEPTANCE_QUERIES)) assert.match(sql.trim(), /^SELECT\b/);
    const rows = await loadAcceptanceRows({ query: async (sql) => { if (sql.includes("ads_findings")) throw new Error("boom"); return { rows: [] }; } }, () => {});
    assert.equal(rows.findings, null);
    assert.deepEqual(rows.decisions, []);
  });
  await t("a scorecard failure never throws", async () => {
    await printScorecardSafely(async () => { throw new Error("down"); });
  });
  console.log(`\n${passed} acceptance checks passed${process.exitCode ? ", with failures" : ""}.`);
}
main();
