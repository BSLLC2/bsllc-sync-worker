// Run: npm run verify:ads-autonomy
// R210: what stops an automated ads change. Fixtures only, no network, no DB.
import assert from "node:assert/strict";
import { automationRecheck, isAutomationApproval, switchRefusal, type AutomationFacts, type SwitchRow } from "./ads/autonomy/recheck.js";
import { applyRefusal, operationKey, type ChangeToCheck, type Db } from "./ads/autonomy/store.js";
import { collectionOf, writeCollectionRun } from "./ads/autonomy/collection.js";
import { GoogleAdsAdapter } from "./ads/google-ads-adapter.js";
import { MetaAdapter } from "./ads/meta-adapter.js";

let passed = 0;
async function t(name: string, fn: () => void | Promise<void>) {
  try { await fn(); passed++; console.log(`  ok  ${name}`); }
  catch (e) { console.error(`FAIL  ${name}\n      ${e instanceof Error ? e.message : e}`); process.exitCode = 1; }
}
const now = new Date("2026-12-21T12:00:00Z");
const ago = (h: number) => new Date(now.getTime() - h * 3_600_000);
const good: AutomationFacts = {
  mode: "live", operation: "exact_negative", now,
  actor: { enabled: true, permissions: ["exact_negative"] },
  decision: { verdict: "approved", decidedAt: ago(1) },
  collection: { status: "complete", finishedAt: ago(2) },
};
const refused = (why: string | null, has: RegExp) => { assert.match(why ?? "(passed)", has); assert.match(why!, /Nothing was changed\.$/); };
const check = (over: Partial<AutomationFacts>) => automationRecheck({ ...good, ...over });
const sw = (over: Partial<SwitchRow>): SwitchRow => ({ scope: "global", client_id: null, operation: null, stopped: true, covers: "automation", ...over });
const me = { clientId: "c1", operation: "exact_negative", automation: true };

const change: ChangeToCheck = {
  findingId: "f1", clientId: "c1", platform: "google_ads", accountId: "999", approvedBy: "automation:ads-approver", findingType: "exact_negative_term",
  payload: { op: "campaignNegatives", body: [{ campaign: "A", matchType: "EXACT", keywords: ["x"] }] },
};
const person = { ...change, approvedBy: "sam@example.com" };
/** A database answering by table; an Error value is thrown. */
function db(over: Record<string, any[] | Error> = {}): Db {
  const tables: Record<string, any[] | Error> = {
    ads_autonomy_switches: [],
    app_settings: [{ value: "live" }],
    automation_actors: [{ enabled: true, permissions_json: '["exact_negative"]' }],
    ads_autonomy_decisions: [{ verdict: "approved", decided_at: ago(1) }],
    ads_collection_runs: [{ status: "complete", finished_at: ago(2) }],
    ...over,
  };
  return {
    async query(sql: string) {
      const rows = tables[Object.keys(tables).find((k) => sql.includes(k))!]!;
      if (rows instanceof Error) throw rows;
      return { rows };
    },
  };
}
const pgError = (code: string) => Object.assign(new Error(code), { code });
const window = { accountId: "999", windowStart: "2026-09-22", windowEnd: "2026-12-20", protectedPatterns: [] };

(async () => {
  console.log("ads autonomy");
  await t("all facts good passes", () => assert.equal(check({}), null));
  await t("only automation: approvals are automated", () => {
    assert.ok(isAutomationApproval("automation:ads-approver"));
    assert.ok(!isAutomationApproval("sam@example.com"));
    assert.ok(!isAutomationApproval(null));
  });
  await t("switch: each scope stops its own change and no other", () => {
    refused(switchRefusal([sw({})], me), /every account/);
    refused(switchRefusal([sw({ scope: "client", client_id: "c1" })], me), /this client/);
    refused(switchRefusal([sw({ scope: "action", operation: "exact_negative" })], me), /exact_negative/);
    refused(switchRefusal([sw({ scope: "client_action", client_id: "c1", operation: "exact_negative" })], me), /on this client/);
    for (const other of [
      sw({ scope: "client", client_id: "c2" }), sw({ scope: "action", operation: "budget_raise" }),
      sw({ scope: "client_action", client_id: "c1", operation: "budget_raise" }),
      sw({ scope: "client_action", client_id: "c2", operation: "exact_negative" }), sw({ stopped: false }),
    ]) assert.equal(switchRefusal([other], me), null);
  });
  await t("switch: 'automation' leaves a person's change, 'all' stops it", () => {
    assert.equal(switchRefusal([sw({})], { ...me, automation: false }), null);
    refused(switchRefusal([sw({ covers: "all" })], { ...me, automation: false }), /stop switch/);
  });
  await t("a budget move needs both budget grants and obeys both switches", async () => {
    const body = [{ campaign: "A", fromDailyMicros: 100_000_000, newDailyUsd: 90 }, { campaign: "B", fromDailyMicros: 50_000_000, newDailyUsd: 59 }];
    const evidenceJson = JSON.stringify({ kind: "budget_move" });
    const moved: ChangeToCheck = { ...change, findingType: "budget_limited", payload: { op: "budgets", body }, evidenceJson };
    assert.equal(operationKey(moved.payload, evidenceJson, "budget_limited"), "budget_raise");
    assert.equal(operationKey(moved.payload, null, "budget_limited"), "unregistered");
    assert.equal(operationKey({ op: "budgets", body: [body[0], { ...body[1], newDailyUsd: 99 }] }, evidenceJson, "budget_limited"), "unregistered");
    const granted = (permissions: string[]) => ({ automation_actors: [{ enabled: true, permissions_json: JSON.stringify(permissions) }] });
    assert.equal(await applyRefusal(db(granted(["budget_raise", "budget_return"])), moved, now), null);
    refused(await applyRefusal(db(granted(["budget_raise"])), moved, now), /budget_return/);
    refused(await applyRefusal(db(granted(["budget_return"])), moved, now), /budget_raise/);
    refused(await applyRefusal(db({ ...granted(["budget_raise", "budget_return"]), ads_autonomy_switches: [sw({ scope: "action", operation: "budget_return" })] }), moved, now), /stop switch/);
  });
  await t("switch: stops at once, with no cached read", async () => {
    const rows: SwitchRow[] = [];
    const live = db({ ads_autonomy_switches: rows });
    assert.equal(await applyRefusal(live, change, now), null);
    rows.push(sw({}));
    refused(await applyRefusal(live, change, now), /stop switch/);
  });
  await t("mode other than live refuses", () => {
    for (const mode of ["off", "shadow", null]) refused(check({ mode }), /not switched on/);
  });
  await t("actor missing, disabled or without the permission refuses", () => {
    refused(check({ actor: null }), /not enabled/);
    refused(check({ actor: { enabled: false, permissions: ["exact_negative"] } }), /not enabled/);
    refused(check({ actor: { enabled: true, permissions: ["budget_raise"] } }), /not permitted/);
  });
  await t("missing, unapproved or 24h old decision refuses", () => {
    refused(check({ decision: null }), /no recorded decision/);
    refused(check({ decision: { verdict: "hold", decidedAt: ago(1) } }), /not approved/);
    refused(check({ decision: { verdict: "approved", decidedAt: ago(24) } }), /24 hours/);
    refused(check({ decision: { verdict: "approved", decidedAt: null } }), /24 hours/);
  });
  await t("missing, partial, unfinished or stale read refuses", () => {
    refused(check({ collection: null }), /no record/);
    refused(check({ collection: { status: "partial", finishedAt: ago(1) } }), /partial/);
    refused(check({ collection: { status: "complete", finishedAt: null } }), /30 hours/);
    refused(check({ collection: { status: "complete", finishedAt: ago(30) } }), /30 hours/);
  });
  await t("a person's change passes a missing switches table and refuses other errors", async () => {
    assert.equal(await applyRefusal(db({ ads_autonomy_switches: pgError("42P01") }), person, now), null);
    refused(await applyRefusal(db({ ads_autonomy_switches: pgError("57014") }), person, now), /could not read/);
  });
  await t("a person's change needs none of the automation tables", async () => {
    const none = db({ app_settings: pgError("x"), automation_actors: [], ads_autonomy_decisions: [], ads_collection_runs: [] });
    assert.equal(await applyRefusal(none, person, now), null);
  });
  await t("an automated change refuses on any read error, missing table included", async () => {
    for (const table of ["ads_autonomy_switches", "app_settings", "automation_actors", "ads_autonomy_decisions", "ads_collection_runs"]) {
      refused(await applyRefusal(db({ [table]: pgError("42P01") }), change, now), /could not read/);
    }
  });
  await t("mode unset reads as shadow", async () => refused(await applyRefusal(db({ app_settings: [] }), change, now), /shadow/));
  await t("operation: exact and budget direction only, the rest unregistered", () => {
    const budget = (from: number, to: number) => ({ op: "budgets", body: [{ fromDailyMicros: from * 1e6, newDailyUsd: to }] });
    assert.equal(operationKey(change.payload, null, "exact_negative_term"), "exact_negative");
    assert.equal(operationKey(change.payload, null, "wasted_search_terms"), "unregistered");
    assert.equal(operationKey(change.payload), "unregistered");
    assert.equal(operationKey(change.payload, '{"operation":"exact_negative"}', "other"), "exact_negative");
    assert.equal(operationKey({ op: "removeCampaignNegatives", body: [{}] }, null, "exact_negative_term"), "unregistered");
    assert.equal(operationKey(budget(40, 50)), "budget_raise");
    assert.equal(operationKey(budget(50, 40)), "budget_return");
    assert.equal(operationKey({ op: "budgets", body: [{ newDailyUsd: 50 }] }), "unregistered");
    assert.equal(operationKey({ op: "removeAssets", body: [] }), "unregistered");
    const phrase = { op: "campaignNegatives", body: [{ matchType: "PHRASE" }] };
    assert.equal(operationKey(phrase), "unregistered");
    assert.equal(operationKey(phrase, '{"operation":"exact_negative"}'), "unregistered");
    assert.equal(operationKey(budget(40, 50), '{"operation":"budget_return"}'), "budget_return");
  });
  await t("google: a swallowed query failure makes the read partial", async () => {
    const g = new GoogleAdsAdapter({} as any, { loginCustomerId: "1", refreshToken: "x" }, () => {});
    let broken = "FROM customer_negative_criterion";
    (g as any).customer = async () => ({ query: async (q: string) => { if (broken && q.includes(broken)) throw new Error("bad field"); return []; } });
    let c = collectionOf({ platform: "google_ads", credentialed: true, input: await g.read(window), failedReads: g.failedReads });
    assert.equal(c.status, "partial");
    assert.equal(c.parts.negatives_account, "failed");
    assert.equal(c.parts.search_terms, "ok");
    broken = "";
    c = collectionOf({ platform: "google_ads", credentialed: true, input: await g.read(window), failedReads: g.failedReads });
    assert.equal(c.status, "complete");
  });
  await t("google: account negatives are read from the list attached to the account", async () => {
    const g = new GoogleAdsAdapter({} as any, { loginCustomerId: "1", refreshToken: "x" }, () => {});
    let list: unknown = "customers/999/sharedSets/7";
    (g as any).customer = async () => ({ query: async (q: string) => {
      if (q.includes("FROM customer_negative_criterion")) return [{ customer_negative_criterion: { negative_keyword_list: { shared_set: list } } }];
      if (q.includes("shared_set.resource_name IN ('customers/999/sharedSets/7')")) return [{ shared_criterion: { keyword: { text: "Free Trial", match_type: 3 } } }];
      return [];
    } });
    const rules = (await g.read(window)).negativeRules!;
    assert.deepEqual(rules.account, [{ text: "free trial", matchType: "PHRASE", source: "account" }]);
    assert.equal(g.failedReads.size, 0);
    list = undefined;
    await g.read(window);
    assert.ok(g.failedReads.has("account-level negative list"));
  });
  await t("a thrown read and a dormant token are 'failed'", async () => {
    assert.equal(collectionOf({ platform: "google_ads", credentialed: true, input: null, failedReads: new Set(), error: "auth" }).status, "failed");
    const m = new MetaAdapter({ accessToken: "" } as any, () => {});
    assert.equal(collectionOf({ platform: "meta", credentialed: false, input: await m.read(window), failedReads: m.failedReads }).status, "failed");
  });
  await t("meta: a failed insights call is 'failed'", async () => {
    const m = new MetaAdapter({ accessToken: "t" } as any, () => {}, (async () => new Response("{}", { status: 500 })) as unknown as typeof fetch);
    assert.equal(collectionOf({ platform: "meta", credentialed: true, input: await m.read(window), failedReads: m.failedReads }).status, "failed");
  });
  await t("a failed insert is reported, never thrown", async () => {
    const why = await writeCollectionRun(db({ ads_collection_runs: pgError("42P01") }), {
      runId: "1", clientId: "c1", platform: "meta", accountId: "1", startedAt: now, status: "failed", parts: {}, note: null,
    });
    assert.match(why ?? "", /not written/);
  });
  console.log(`${passed} passed${process.exitCode ? ", with failures" : ""}`);
})();
