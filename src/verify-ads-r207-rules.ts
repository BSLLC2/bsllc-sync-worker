/**
 * R207 rules replayed over invented accounts (healthy, small, no data, healthcare).
 *   npx tsx src/verify-ads-r207-rules.ts
 * The database section needs a throwaway database: R207_TEST_DB, or CI's ADS_VERIFY_DATABASE_URL. It makes its own schema.
 */
import pg from "pg";
import { termRefusal, NOT_COVERED } from "./ads/ops/add-keywords.js";
import { intentRefusal, placeRefusal } from "./ads/ops/service-cover.js";
import { serviceBlockVerdict } from "./ads/service-relevance.js";
import { decideBidTarget, type BidDecisionFacts } from "./ads/ops/bid-decision.js";
import { boundedTest, measurementWindows } from "./ads/ops/test-plan.js";
import {
  limitRefusal, testRefusal, retryRefusal, historyFrom, MAX_CUMULATIVE_CHANGE, MAX_OPEN_TEST_SHARE,
  MAX_BIDDING_TESTS_PER_ACCOUNT, MAX_OPEN_TESTS_PER_AD_GROUP, PERSON_LEFT_ALONE_DAYS, POLICY_PERSON_DAYS, CHANGE_WINDOW_DAYS, type Applied, type Proposed, type Test,
} from "./ads/ops/change-limits.js";
import { planExperiment, experimentStop, experimentReadback, applyBidExperiment, undoBidExperiment, EXPERIMENT_SEND, type Experiment, type ExperimentFacts } from "./ads/ops/bid-experiment.js";
import { autoUndoDecision, type UndoFacts } from "./ads/ops/auto-undo.js";
import { readOverPace } from "./ads/ops/pace.js";
import { limitedWrite, proposalsOf } from "./ads/ops/limits-apply.js";
import { fileAutoUndos, grantRefusal, autoRequestRefusal } from "./ads/ops/undo-run.js";
import { candidates, type ExactNegInput, type ExactNegTerm } from "./ads/ops/exact-negatives.js";
import { unknownWordRefusal, UNKNOWN_WORD } from "./ads/ops/add-keywords.js";
import { biddingPayloads } from "./ads/ops/detect.js";
import { applyChangeSet } from "./apply-ads-changes.js";
import { CID, rn, facts, fakeCustomer, ok, finish, NOW } from "./verify-ads-ops-fake.js";

const day = (n: number) => new Date(NOW.getTime() + n * 86_400_000).toISOString();

// ── Exact negatives: two routes, and how many good searches each way blocks ─
const searchTerm = (over: Partial<ExactNegTerm>): ExactNegTerm => ({ campaignId: "1", campaignName: "Search", term: "q", clicks: 3, costMicros: 1_000_000, conversions: 0, allConversions: 0, firstSeen: "2026-10-01", ...over });
const exact = (searchTerms: ExactNegTerm[], over: Partial<ExactNegInput> = {}): ExactNegInput => ({
  searchTerms, existingNegatives: new Map(), protectedPatterns: [], brandPatterns: ["northgate"], confirmedServices: [{ name: "boiler installation", note: null }],
  liveKeywords: [], deliberateTargets: [], leadTiedTerms: [], economics: { customerValueCents: null, closeRatePct: null, clickToLeadDays: 14, cutValueCents: null },
  humanChangeEvents: [], competitorNames: [], otherClientNames: [], now: NOW, ...over,
});
const found = (input: ExactNegInput, name: string) => candidates(input).find((c) => c.term === name)!;

async function exactNegatives() {
  const usual = searchTerm({ term: "widget fitting", clicks: 200, conversions: 20, allConversions: 20 });
  const waste = searchTerm({ term: "widget museum", clicks: 60 });
  const byRate = found(exact([usual, waste]), "widget museum");
  ok("expected-conversions route: eligible with no economics, and says so", !byRate.blockedBy.length && byRate.thresholdsUsed.route === "expected_conversions", byRate.blockedBy.join());
  const bySpend = found(exact([usual, searchTerm({ term: "widget museum", clicks: 3, costMicros: 300_000_000 })], { economics: { customerValueCents: 200_000, closeRatePct: 10, clickToLeadDays: 14, cutValueCents: null } }), "widget museum");
  ok("spend route: still decides on its own, and says so", !bySpend.blockedBy.length && bySpend.thresholdsUsed.route === "spend", bySpend.blockedBy.join());
  ok("a few clicks with nothing is not eligible by either", found(exact([usual, searchTerm({ term: "widget museum", clicks: 4 })]), "widget museum").blockedBy.length > 0);
  ok("a protected search stays held on the rate route", found(exact([usual, waste], { protectedPatterns: ["museum"] }), "widget museum").blockedBy.includes("protected"));
  const brandOnly = found(exact([searchTerm({ term: "northgate", clicks: 100, conversions: 40, allConversions: 40 }), waste]), "widget museum");
  ok("only a branded rate is not enough data", brandOnly.thresholdsUsed.expectedBlock === "not_enough_data" && brandOnly.blockedBy.length > 0);
  const branded = found(exact([usual, searchTerm({ term: "northgate", clicks: 100, conversions: 80, allConversions: 80 }), waste]), "widget museum");
  ok("brand is left out of the rate", branded.thresholdsUsed.rate === byRate.thresholdsUsed.rate, `${branded.thresholdsUsed.rate} ${byRate.thresholdsUsed.rate}`);
  ok("the judged search is left out of its own rate", byRate.thresholdsUsed.rate === 0.1, String(byRate.thresholdsUsed.rate));

  // Fixed seed. 300 good searches that convert at the campaign's own 5%, and 10 that never do.
  let seed = 20261226;
  const random = () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t ^= t + Math.imul(t ^ (t >>> 7), 61 | t); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const RUNS = 40;
  let before = 0, after = 0, badCaught = 0;
  for (let run = 0; run < RUNS; run++) {
    const terms: ExactNegTerm[] = [];
    for (let i = 0; i < 300; i++) {
      const clicks = 2 + Math.floor(random() * random() * 90);
      let conversions = 0;
      for (let k = 0; k < clicks; k++) if (random() < 0.05) conversions++;
      terms.push(searchTerm({ term: `widget good${i}`, clicks, conversions, allConversions: conversions }));
    }
    for (let i = 0; i < 10; i++) terms.push(searchTerm({ term: `widget bad${i}`, clicks: 200 }));
    for (const c of candidates(exact(terms))) {
      const x = c.thresholdsUsed, good = c.term.includes("good");
      if (good && x.chanceOfNothing != null && x.chanceOfNothing <= 0.05 && !c.blockedBy.includes("converted")) before++;
      if (good && !c.blockedBy.length) after++;
      if (!good && !c.blockedBy.length) badCaught++;
    }
  }
  console.log(`simulation: good searches blocked per run, each on its own 5% line ${(before / RUNS).toFixed(2)}, controlled across the run ${(after / RUNS).toFixed(2)}; bad caught ${(badCaught / RUNS).toFixed(1)} of 10`);
  ok("controlling across the run blocks fewer good searches", after < before && after / RUNS < 1, `${before} ${after}`);
  ok("and still catches the ones that never convert", badCaught / RUNS > 9);
}

async function newKeywordsAndTargets() {
  const F = facts({ places: [], research: [] });
  ok("a word recorded nowhere is refused", unknownWordRefusal("zyxco roof repair", F, ["roof repair"]) === UNKNOWN_WORD);
  ok("words the client has recorded pass", unknownWordRefusal("roof gutter repair", F, ["roof repair"]) === null);
  const C = rn("campaigns", "9");
  const account = () => fakeCustomer({ campaign: [{ campaign: { resource_name: C, status: 2, bidding_strategy_type: 6, bidding_strategy_system_status: 2, target_cpa: { target_cpa_micros: 60e6 } } }] });
  // The finding's own target (modelled, $50) still tightens although the account's ceiling ($100) would not.
  const run = async (targetCents: number) => {
    const a: any = { accountId: CID, customer: account().customer, facts: facts(), findings: [{ findingType: "cpa_above_target", campaignId: "9", evidence: { metrics: { targetCents } }, changePayload: null }],
      input: { campaigns: [{ id: "9", name: "S", resourceName: C, bidStrategyType: "MAXIMIZE_CONVERSIONS", bidTargetMicros: 60e6, conversions: 40, costMicros: 3_200e6, searchRankLostShare: 0.05 }],
        economics: { cplCeilingCents: 10_000 } } };
    await biddingPayloads(a, []);
    return a.findings[0].changePayload?.body?.[0]?.to;
  };
  ok("a modelled target still tightens", await run(5_000) === 54e6);
  ok("a target already inside it is left", await run(7_000) === undefined);
}

function experimentClient() {
  const C = rn("campaigns", "9"), test = rn("experiments", "1"), draft = rn("campaigns", "10");
  const f = fakeCustomer({
    campaign: [{ campaign: { resource_name: C, status: 2, bidding_strategy_type: 10, bidding_strategy_system_status: 2 }, campaign_budget: { amount_micros: 80e6 } },
      { campaign: { resource_name: draft, status: 2, bidding_strategy_type: 10, bidding_strategy_system_status: 2, maximize_conversions: { target_cpa_micros: 40e6 } } }],
    // None until one is made: the write looks for it by name first.
    experiment: [],
  });
  const calls: string[] = [];
  const note = (name: string, out: any) => async (_: any, o?: { validate_only?: boolean }) => { if (o?.validate_only) { calls.push(`${name}:validate`); return {}; } calls.push(name); return out; };
  const create = note("create", { results: [{ resource_name: test }] });
  f.customer.experiments = {
    create: async (rows: any, o?: { validate_only?: boolean }) => {
      if (!o?.validate_only) f.tables.experiment!.push({ experiment: { resource_name: test, status: 7 } });
      return create(rows, o);
    }, scheduleExperiment: note("schedule", {}),
    endExperiment: async () => { calls.push("end"); f.tables.experiment![0].experiment.status = 4; return {}; },
  };
  f.customer.experimentArms = { create: note("arms", { results: [{}, { experiment_arm: { in_design_campaigns: [draft] } }] }) };
  f.customer.campaigns = { update: note("draft", {}) };
  return { f, calls, test, C };
}

async function experimentAndUndo(x: Experiment | null) {
  if (!x) return ok("there is a planned test to apply", false);
  const apply = async (over: Parameters<typeof facts>[0], send?: boolean) => {
    const c = experimentClient();
    let error = "", out: any;
    const ctx = { customer: c.f.customer, customerId: CID, apply: true, say: () => {}, facts: facts({ grants: ["bid_experiment"], overPace: false, openTests: [], approvedMonthlyCents: 300_000, ...over }) };
    try { out = await applyBidExperiment(ctx, [x], send); } catch (e) { error = (e as Error).message; }
    return { ...c, out, error, ctx };
  };
  ok("sending is off in the code", EXPERIMENT_SEND === false);
  const off = await apply({});
  ok("as shipped only the validate_only request is sent", off.calls.join() === "create:validate" && /not switched on/.test(off.error), off.calls.join());
  for (const [name, over] of [["not granted", { grants: [] }], ["healthcare", { healthcare: true }], ["over pace", { overPace: true }], ["another test running", { openTests: [x.test] }], ["budget unread", { approvedMonthlyCents: null }]] as const) {
    const r = await apply(over as any, true);
    ok(`no test sent: ${name}`, !!r.error && !r.calls.length, r.error);
  }
  const on = await apply({}, true);
  ok("with sending on (fake client) it is created, split, set and started", on.calls.join() === "create:validate,create,arms,draft,schedule" && on.out.priorValues[0].kind === "bid_experiment", `${on.calls} ${on.error}`);
  if (on.out) {
    const again = await applyBidExperiment(on.ctx, [x], true).then(() => "", (e: Error) => e.message);
    ok("the same test is not made twice", /already exists/.test(again) && on.calls.filter((c) => c === "create").length === 1, again);
    ok("undo ends it and promotes nothing", await undoBidExperiment(on.ctx, on.out.priorValues[0]) === null && on.calls.at(-1) === "end");
    on.f.tables.experiment![0].experiment.status = 7;
  }
}

async function database(x: Experiment | null) {
  const url = process.env.R207_TEST_DB ?? process.env.ADS_VERIFY_DATABASE_URL;
  if (!url) return ok("the database checks ran (set R207_TEST_DB to a throwaway database)", false);
  const schema = `r207_${Date.now()}`;
  const open = async () => { const c = new pg.Client({ connectionString: url }); await c.connect(); await c.query(`CREATE SCHEMA IF NOT EXISTS ${schema}; SET search_path = ${schema}`); return c; };
  const a = await open(), b = await open();
  await a.query(`CREATE TABLE ads_findings (id text, client_id text, account_id text, platform text, finding_type text, status text, rollback_json text, change_payload_json text,
      evidence_json text, applied_at timestamptz, verify_at_28 timestamptz);
    CREATE TABLE ads_change_events (actor_kind text, change_resource_name text, changed_fields text, changed_at timestamptz);
    CREATE TABLE ads_finding_events (id text, finding_id text, action text, actor text, note text, detail_json text, at timestamptz DEFAULT now());
    ALTER TABLE ads_findings ADD approved_at timestamptz, ADD approved_by text;
    CREATE TABLE ads_autonomy_switches (scope text, client_id text, operation text, stopped boolean, covers text);
    CREATE TABLE app_settings (key text, value text); CREATE TABLE automation_actors (enabled boolean, permissions_json text);
    CREATE TABLE clients (id text, status text, healthcare boolean);
    CREATE TABLE client_targets (client_id text, month text, ad_budget_cents int); CREATE TABLE ads_daily_scans (client_id text, platform text, ok boolean, covered_from text, covered_to text);
    CREATE TABLE ads_daily_metrics (client_id text, platform text, metric_date text, cost_micros bigint, conversions numeric);
    INSERT INTO ads_daily_scans VALUES ('c','google_ads',true,'2026-11-01','2026-12-21'); INSERT INTO client_targets VALUES ('c','2026-12',300000);
    INSERT INTO clients VALUES ('c','active',false);
    INSERT INTO ads_daily_metrics SELECT 'c','google_ads', to_char(d,'YYYY-MM-DD'), 50000000, 1 FROM generate_series('2026-12-01'::date,'2026-12-21','1 day') d`);

  const TARGET = rn("campaigns", "9");
  let value = 100e6;
  const attempt = (c: pg.Client, factor: number) => {
    const before = value, after = before * factor;
    const payload = { op: "bidTargets", body: [{ campaignResourceName: TARGET, field: "targetCpaMicros", from: before, to: after }] };
    return limitedWrite(c, { clientId: "c", payload, approvedBy: "automation:x", platform: "google_ads", customer: async () => null, now: NOW }, async () => {
      await new Promise((r) => setTimeout(r, 100));
      value = after;
      await c.query(`INSERT INTO ads_findings (client_id, rollback_json, change_payload_json, applied_at) VALUES ('c',$1,$2,$3)`,
        [JSON.stringify([{ kind: "bid_target", resourceName: TARGET, leaf: "target_cpa_micros", prior: before, next: after }]), JSON.stringify(payload), day(0)]);
    });
  };
  const results = await Promise.all([attempt(a, 1.15), attempt(b, 1.12)]);
  ok("two applies at once: only one passes the limit", results.filter((r) => r === null).length === 1 && /30 days/.test(results.join()), JSON.stringify(results));
  let wrote = false;
  await a.query(`ALTER TABLE ads_change_events RENAME TO gone`);
  const unread = await limitedWrite(a, { clientId: "c", payload: { op: "bidTargets", body: [{ campaignResourceName: "other", field: "targetCpaMicros", from: 10, to: 11 }] },
    approvedBy: "u1", platform: "google_ads", customer: async () => null, now: NOW }, async () => { wrote = true; });
  await a.query(`ALTER TABLE gone RENAME TO ads_change_events`);
  ok("a failed history read refuses and writes nothing", /could not read/.test(unread ?? "") && !wrote, String(unread));

  ok("pace: $50 a day is inside $3,000", await readOverPace(a, "c", NOW) === false);
  await a.query(`UPDATE ads_daily_metrics SET cost_micros = 150000000`);
  ok("pace: $150 a day is over it", await readOverPace(a, "c", NOW) === true);
  await a.query(`UPDATE ads_daily_metrics SET cost_micros = 50000000`);

  // Automatic undo: nothing without its own grant, one request with it, re-checked before it is written.
  const kwRn = rn("adGroupCriteria", "55~1");
  await a.query(`INSERT INTO ads_findings (id, client_id, account_id, platform, finding_type, status, rollback_json, change_payload_json)
    VALUES ('f1','c',$1,'google_ads','dead_keyword','lost',$2,'{"body":[]}')`,
    [CID, JSON.stringify([{ kind: "entity_status", entity: "keyword", label: "k", resourceName: kwRn, from: "ENABLED", to: "PAUSED" }])]);
  const customer = fakeCustomer({ ad_group_criterion: [{ ad_group_criterion: { resource_name: kwRn, status: 3 } }], change_event: [] }).customer;
  let reads = 0;
  const args = { customerFor: async () => { reads++; return customer; }, actor: "automation:x" as any, now: NOW, log: () => {} };
  await a.query(`INSERT INTO app_settings VALUES ('ads_autonomy_mode','live'); INSERT INTO automation_actors VALUES (true,'["budget","add_keyword"]')`);
  ok("auto undo is not granted by default: nothing asked, account not read", await fileAutoUndos(a, args) === 0 && reads === 0);
  await a.query(`UPDATE automation_actors SET permissions_json = '["auto_undo"]'`);
  ok("granted: a clear loss still as we set it is asked for once", await fileAutoUndos(a, args) === 1 && await fileAutoUndos(a, args) === 0);
  ok("the request is still allowed while granted", await autoRequestRefusal(a, "f1", "c") === null);
  await a.query(`INSERT INTO ads_autonomy_switches VALUES ('client','c',NULL,true,'automation')`);
  ok("a switch pressed later stops it", await autoRequestRefusal(a, "f1", "c") !== null);
  ok("a grant for one operation is not one for another", await grantRefusal(a, "c", "bid_experiment") !== null);

  if (x) {
    // A month large enough that only the one-per-account rule can refuse the second.
    await a.query(`UPDATE client_targets SET ad_budget_cents = 30000000`);
    const send = () => limitedWrite(a, { clientId: "c", payload: { op: "bidExperiment", body: [x] }, approvedBy: "u1", platform: "google_ads", customer: async () => null, now: NOW }, async () => {
      await a.query(`INSERT INTO ads_findings (client_id, finding_type, status, change_payload_json, applied_at) VALUES ('c','bid_experiment','verifying',$1,$2)`, [JSON.stringify({ body: [x] }), day(0)]);
    });
    const first = await send(), second = await send();
    ok("one bidding test per account at the apply step", first === null && /already running/.test(second ?? ""), `${first} ${second}`);
  }

  // The added structure and audience steps go through the same lock and limits.
  const adGroup = rn("adGroups", "55");
  const split = { step: "create", test: { type: "keyword", entities: [adGroup], adGroups: [adGroup], monthlySpendCents: 100 } };
  const open2 = () => limitedWrite(a, { clientId: "c", payload: { op: "splitAdGroup", body: [split] }, approvedBy: "u1", platform: "google_ads", customer: async () => null, now: NOW }, async () => {
    await a.query(`INSERT INTO ads_findings (client_id, finding_type, status, change_payload_json, applied_at) VALUES ('c','ad_group_split','verifying',$1,$2)`, [JSON.stringify({ body: [split] }), day(0)]);
  });
  const one = await open2(), two = await open2();
  ok("one open test per ad group at the apply step, for a split too", one === null && /ad group/.test(two ?? ""), `${one} ${two}`);
  const bidStep = await proposalsOf({ clientId: "c", approvedBy: "u1", platform: "google_ads", customer: async () => null, now: NOW,
    payload: { op: "audiences", body: [{ step: "bid", criterionResourceName: "k", from: 1, to: 1.15 }] } });
  ok("an audience bid is a bid change under the limit", bidStep![0]!.kind === "audience_bid" && limitRefusal(bidStep![0]!, [], NOW) === null
    && !!limitRefusal(bidStep![0]!, [{ entity: "k", kind: "audience_bid", before: 1, after: 1.1, at: day(-1), personEdit: false, measuredUntil: null, pace: null }], NOW));

  // Automatic undo knows the new kinds: a lost split is asked for only while the new group is as we left it.
  await a.query(`DELETE FROM ads_autonomy_switches`);
  const group = rn("adGroups", "900");
  await a.query(`INSERT INTO ads_findings (id, client_id, account_id, platform, finding_type, status, rollback_json, change_payload_json) VALUES ('f2','c',$1,'google_ads','ad_group_split','lost',$2,'{"body":[]}')`,
    [CID, JSON.stringify([{ kind: "ad_group_created", resourceName: group, campaignId: "9", name: "n", oldAdGroup: adGroup, oldCriteria: [] }])]);
  const at = (status: number) => ({ ...args, customerFor: async () => fakeCustomer({ ad_group: [{ ad_group: { resource_name: group, status } }], change_event: [] }).customer });
  ok("a paused new group is not what we set, so it is left", await fileAutoUndos(a, at(3)) === 0);
  ok("a live one is asked to be removed", await fileAutoUndos(a, at(2)) === 1);
  await a.end(); await b.end();
}

async function main() {
  // ── T3: covering a new keyword ──────────────────────────────────────────
  const services = ["Cooking Classes", "CAT C15 engines", "commercial roofing", "roof repair"].map((name) => ({ name, note: null }));
  const F = facts({ services, serviceArea: "Cincinnati, OH", places: ["Cincinnati,Ohio,United States"],
    research: [{ keyword: "c15 engine for sale", intent: "transactional", volume: 500, cpcDollars: 2, difficulty: 1, clientRank: null, competitorRank: null },
      { keyword: "c15 engine manual", intent: "informational", volume: 500, cpcDollars: 2, difficulty: 1, clientRank: null, competitorRank: null },
      { keyword: "acme roof login", intent: "navigational", volume: 500, cpcDollars: 2, difficulty: 1, clientRank: null, competitorRank: null }] });
  const says = (term: string, want: string | null, over: Partial<typeof F> = {}) => {
    const got = termRefusal(term, { ...F, ...over });
    ok(`keyword [${term}]: ${want ?? "accepted"}`, want === null ? got === null : !!got?.includes(want), String(got));
  };
  says("cooking class", null);
  says("cooking class", NOT_COVERED, { healthcare: true });
  says("cooking class", NOT_COVERED, { healthcare: null });
  says("roof repairs", null);
  says("c15 engine for sale", null);
  says("c15 engine for sale", NOT_COVERED, { research: null });
  says("c15 engine manual", NOT_COVERED);
  says("cat c15 jacket", NOT_COVERED);
  says("residential roofing", NOT_COVERED);
  says("free cooking class", "free");
  says("cooking class jobs", "job");
  says("diy roof repair", "do-it-yourself");
  says("how to do roof repair", "do-it-yourself");
  says("roof repair free estimate", null);
  says("roof repair cincinnati", null);
  says("roof repair ohio", null);
  says("roof repair cleveland", "not recorded as serving");
  says("roof repair texas", "not recorded as serving");
  says("roof repair dayton", "not recorded", { places: null, serviceArea: null });
  says("roof repair columbus", null, { seoTargets: ["roof repair columbus"] });
  says("kinetic roof repair", "competitor");
  says("acme roof login", "another business");
  ok("a service that carries the word is not read as intent", intentRefusal("job placement help", [{ name: "job placement", note: null }]) === null);
  ok("a country-wide account serves any place", placeRefusal("roofing texas", ["United States"], []) === null);
  // Negatives are not loosened: a job or free search carrying a service is still held.
  for (const t of ["roof repair job", "roof repair jobs", "roof repair free estimate"]) ok(`negative still held: ${t}`, serviceBlockVerdict(t, services) !== null);

  // ── T5: an existing target ─────────────────────────────────────────────
  const base: BidDecisionFacts = { strategy: "MAXIMIZE_CONVERSIONS", portfolio: false, targetCpaMicros: 60e6, conversions: 40, costMicros: 3_200e6, ceilingMicros: 50e6, rankLostShare: 0.05, overPace: false };
  const low = { costMicros: 1_200e6, targetCpaMicros: 35e6, rankLostShare: 0.4 };
  for (const [name, over, action, to] of [
    ["healthy, dearer than the ceiling", {}, "tighten", 54e6],
    ["healthy, cheap and losing on rank", low, "loosen", 38.5e6],
    ["cheap but over pace", { ...low, overPace: true }, "hold", null],
    ["cheap but pace unread", { ...low, overPace: null }, "hold", null],
    ["inside chance", { costMicros: 2_100e6 }, "hold", null],
    ["small account", { conversions: 6, costMicros: 600e6 }, "hold", null],
    ["no ceiling", { ceilingMicros: null }, "hold", null],
    ["no target", { targetCpaMicros: null }, "needs_decision", null],
    ["no data", { strategy: null }, "hold", null],
    ["manual bidding", { strategy: "MANUAL_CPC" }, "hold", null],
  ] as const) {
    const d = decideBidTarget({ ...base, ...over });
    ok(`target, ${name}: ${action}`, d.action === action && d.to === to, JSON.stringify(d));
  }
  // The apply step refuses a looser target while over pace, whoever approved it.
  const C = rn("campaigns", "9");
  const account = () => fakeCustomer({ campaign: [{ campaign: { resource_name: C, status: 2, bidding_strategy_type: 6, bidding_strategy_system_status: 2, target_cpa: { target_cpa_micros: 50e6 } } }], change_event: [] });
  const loosen = async (over: Parameters<typeof facts>[0]) => {
    const f = account();
    await applyChangeSet(f.customer, CID, { client: "t", bidTargets: [{ campaignResourceName: C, campaignName: "S", field: "targetCpaMicros", from: 50e6, to: 55e6, reason: "r" }] },
      { apply: true, onLog: () => {}, facts: facts(over) }).catch(() => {});
    return f.writes.length;
  };
  ok("apply: over pace refuses a looser target", await loosen({ overPace: true }) === 0);
  ok("apply: the automation refuses with pace unread", await loosen({ automation: true, overPace: null }) === 0);
  ok("apply: within the month it is written", await loosen({ automation: true, overPace: false }) === 1);

  // ── Small tests and windows ────────────────────────────────────────────
  const t = { rate: 0.1, clicksSoFar: 10, costSoFarMicros: 20e6, windowDays: 30, approvedMonthlyCents: 200_000, now: NOW, clickToLeadDays: 14 };
  const small = boundedTest(t);
  ok("healthy: a test has a size, a cap, an end and a measure", small.canLearn && small.clicks === 19 && small.capMicros === 38e6 && !!small.success);
  for (const [name, over] of [["no rate", { rate: null }], ["no budget", { approvedMonthlyCents: null }], ["too slow", { clicksSoFar: 1, costSoFarMicros: 2e6 }], ["too dear", { costSoFarMicros: 2_000e6 }]] as const) {
    ok(`no test can learn: ${name}`, boundedTest({ ...t, ...over }).canLearn === false);
  }
  const std = measurementWindows({ clickToLeadDays: null, leadToSaleDays: null });
  ok("unknown delay: 14 and 28, and says so", std.earlyDays === 14 && std.verdictDays === 28 && std.salesCheckDays === null && /not measured/.test(std.basis));
  const long = measurementWindows({ clickToLeadDays: 20, leadToSaleDays: 60 });
  ok("a measured delay lengthens them", long.earlyDays === 40 && long.verdictDays === 60 && long.salesCheckDays === 120);

  // ── Limits across runs ─────────────────────────────────────────────────
  ok("the policy's numbers", MAX_CUMULATIVE_CHANGE === 0.2 && CHANGE_WINDOW_DAYS === 30 && MAX_OPEN_TEST_SHARE === 0.2 && MAX_BIDDING_TESTS_PER_ACCOUNT === 1
    && MAX_OPEN_TESTS_PER_AD_GROUP === 1 && POLICY_PERSON_DAYS === 7 && PERSON_LEFT_ALONE_DAYS === 29);
  const h = (before: number, after: number, over: Partial<Applied> = {}): Applied => ({ entity: "b", kind: "budget", before, after, at: day(-5), personEdit: false, measuredUntil: null, pace: null, ...over });
  const step = (history: Applied[], before: number, after: number, over: Partial<Proposed> = {}) =>
    limitRefusal({ entity: "b", kind: "budget", before, after, automation: true, ...over }, history, NOW);
  const runs: Applied[] = [];
  let value = 100, refusedAt = 0;
  for (let i = 1; i <= 10; i++) {
    if (step(runs, value, value * 1.05)) { refusedAt = i; break; }
    runs.push(h(value, value * 1.05)); value *= 1.05;
  }
  ok("repeated 5% runs stop before 20%", refusedAt === 4 && value / 100 < 1.2, `${refusedAt} ${value}`);
  ok("down then up does not reset the sum", !!step([h(100, 90), h(90, 99)], 99, 100));
  ok("outside the window the allowance returns", step([h(100, 115, { at: day(-40) })], 115, 125) === null);
  ok("no reversal while measured", /measured/.test(step([h(100, 110, { measuredUntil: "2027-01-10" })], 110, 100) ?? ""));
  ok("an automatic undo of a clear loss may reverse", step([h(100, 110, { measuredUntil: "2027-01-10" })], 110, 100, { autoUndo: true }) === null);
  const person = h(1, 1, { personEdit: true, at: day(-6) });
  ok("a person's edit is left alone, even from an undo", !!step([person], 110, 100, { autoUndo: true }) && !!step([person], 100, 105));
  ok("a person approving their own change is not held by that", step([person], 100, 105, { automation: false }) === null);
  ok("the same change is not made twice", /already made/.test(step([h(100, 105)], 100, 105) ?? ""));
  ok("unread history refuses", !!limitRefusal({ entity: "b", kind: "budget", before: 100, after: 101, automation: true }, null, NOW));

  // ── Recorded permission, and the over-pace cut and its restore ──────────
  ok("a permitted raise of 25% passes", step([], 100, 125, { permitted: true }) === null);
  ok("the same raise without permission is refused", !!step([], 100, 125));
  const cut = h(100e6, 70e6, { pace: "cut" });
  ok("an over-pace cut is not held to the 20%", step([h(100e6, 85e6)], 85e6, 50e6, { overPaceCut: true }) === null);
  ok("an over-pace flag does not free a raise", !!step([h(100e6, 115e6)], 115e6, 125e6, { overPaceCut: true }));
  ok("the cut does not use up the allowance", step([cut], 70e6, 80e6) === null);
  ok("a restore up to the earlier amount passes", step([cut], 70e6, 100e6, { restore: true }) === null);
  const back = [cut, h(70e6, 100e6, { pace: "restore", at: day(-2) })];
  ok("a second restore is refused", !!step(back, 100e6, 120e6, { restore: true }));
  ok("a restore above the earlier amount is refused", /before the cut/.test(step([cut], 70e6, 101e6, { restore: true }) ?? ""));
  ok("a restore in two steps passes each, and stops at the earlier amount", step([cut], 70e6, 85e6, { restore: true }) === null
    && step([cut, h(70e6, 85e6, { pace: "restore" })], 85e6, 100e6, { restore: true }) === null);
  ok("a restore with no applied cut is refused", !!step([], 70e6, 100e6, { restore: true }));
  ok("a restore while over pace is refused", !!step([cut], 70e6, 100e6, { restore: true, overPace: true }));
  ok("after a restore an ordinary raise still counts", step(back, 100e6, 115e6) === null && !!step([...back, h(100e6, 115e6)], 115e6, 125e6));

  const change = (op: string, item: object, approvedBy: string, evidenceJson?: string) =>
    proposalsOf({ clientId: "c", payload: { op, body: [item] }, approvedBy, evidenceJson, platform: "google_ads", now: NOW,
      customer: async () => fakeCustomer({ campaign: [{ campaign: { name: "S" }, campaign_budget: { resource_name: "b" } }] }).customer });
  const budget = { campaign: "S", fromDailyMicros: 100e6, newDailyUsd: 130 };
  ok("a person approving a 30% budget step is the recorded permission", (await change("budgets", budget, "u1"))![0]!.permitted === true);
  ok("the automation has none", (await change("budgets", budget, "automation:x"))![0]!.permitted === false);
  const marker = { grantedBy: "u1", grantedAt: day(-1), upTo: 80e6 };
  const target = { campaignResourceName: "c9", field: "targetCpaMicros", from: 60e6, to: 75e6 };
  ok("a target loosened with a valid marker is permitted", (await change("bidTargets", { ...target, loosenPermission: marker }, "automation:x"))![0]!.permitted === true);
  ok("without it, it is not", (await change("bidTargets", target, "automation:x"))![0]!.permitted === false);
  ok("a pullback is marked from its evidence", (await change("budgets", budget, "u1", '{"kind":"budget_pullback"}'))![0]!.overPaceCut === true
    && (await change("budgets", budget, "u1", '{"kind":"budget_restore"}'))![0]!.restore === true);
  ok("a change that moves no budget, bid or target is not judged", await change("addKeywords", {}, "u1") === null);

  const bid = (over: Partial<Test> = {}): Test => ({ type: "bidding_strategy", entities: ["c1"], adGroups: [], monthlySpendCents: 10_000, ...over });
  const ad = (over: Partial<Test> = {}): Test => ({ type: "creative", entities: ["a1"], adGroups: ["g1"], monthlySpendCents: 10_000, ...over });
  ok("a test inside the share is allowed", testRefusal(bid(), [], 100_000, false) === null);
  ok("all tests together stop at 20%", !!testRefusal(ad(), [bid({ monthlySpendCents: 15_000 })], 100_000, false));
  ok("no approved budget, no test that needs spend", !!testRefusal(bid(), [], null, false));
  ok("one bidding test per account", !!testRefusal(bid({ entities: ["c2"] }), [bid()], 1_000_000, false));
  ok("one test per ad group", !!testRefusal(ad({ entities: ["a2"] }), [ad()], 1_000_000, false));
  ok("two tests never touch one thing", !!testRefusal(ad({ adGroups: ["g2"] }), [ad()], 1_000_000, false));
  ok("healthcare: no bidding test, no audience", !!testRefusal(bid(), [], 100_000, true) && !!testRefusal(ad({ type: "audience" }), [], 100_000, null));
  const lost = [{ changeKey: "k", hypothesis: "Cheaper leads", conditions: { conv: 30 }, learned: "volume fell" }];
  const retry = (over: object) => retryRefusal({ changeKey: "k", hypothesis: "cheaper leads", conditions: { conv: 30 }, learned: "volume fell", ...over }, lost);
  ok("the same change after a loss is refused", !!retry({}));
  ok("new conditions with a lesson is allowed", retry({ conditions: { conv: 60 } }) === null);
  ok("new hypothesis without a lesson is refused", !!retry({ hypothesis: "other", learned: "" }));
  const row = (rollback: object[], body: object[] = [], evidence_json: string | null = null) =>
    ({ rollback_json: JSON.stringify(rollback), change_payload_json: JSON.stringify({ body }), evidence_json, applied_at: day(-1), verify_at_28: day(27) });
  const cutRow = [{ kind: "budget", campaign: "S", budgetResourceName: "b", amountMicros: 100e6 }];
  const read = historyFrom([row(cutRow, [{ campaign: "S", newDailyUsd: 110 }])]);
  ok("history reads a budget's before and after", read[0]!.before === 100e6 && read[0]!.after === 110e6 && read[0]!.personEdit === false);
  const pulled = historyFrom([row(cutRow, [{ campaign: "S", newDailyUsd: 70 }], '{"kind":"budget_pullback"}')])[0]!;
  ok("a cut is tagged and is not being measured", pulled.pace === "cut" && pulled.measuredUntil === null);
  const meta = historyFrom([row([{ campaignId: "77", dailyBudgetMinor: 1000 }], [{ campaignId: "77", newDailyUsd: 12 }])])[0]!;
  ok("a Meta budget is read in minor units", meta.entity === "meta:77" && meta.before === 1000 && meta.after === 1200);
  let threw = false;
  try { historyFrom([row(cutRow)]); } catch { threw = true; }
  ok("an unreadable record is not nothing changed", threw);

  // ── The bidding test ───────────────────────────────────────────────────
  const e: ExperimentFacts = { granted: true, healthcare: false, trackingHealthy: true, approvedMonthlyCents: 300_000, overPace: false, ceilingMicros: 50e6,
    campaign: { resourceName: C, strategy: "MAXIMIZE_CONVERSIONS", portfolio: false, targetCpaMicros: null, conversions: 60, costMicros: 2_400e6, dailyBudgetMicros: 80e6 },
    openTests: [], losses: [], clickToLeadDays: null, leadToSaleDays: null, now: NOW };
  const plan = planExperiment(e);
  ok("healthy: one test, within the share, with the old settings kept", plan.ok && plan.experiment.splitPercent === 24 && plan.experiment.test.monthlySpendCents <= 60_000
    && plan.experiment.revert.targetCpaMicros === null && plan.experiment.to.targetCpaMicros === 40e6, JSON.stringify(plan));
  for (const [name, over] of [["not granted by default", { granted: undefined }], ["healthcare", { healthcare: true }], ["healthcare unrecorded", { healthcare: null }],
    ["tracking unread", { trackingHealthy: null }], ["small account", { campaign: { ...e.campaign, conversions: 8 } }], ["no approved budget", { approvedMonthlyCents: null }],
    ["over pace", { overPace: true }], ["a test already running", { openTests: [bid()] }], ["budget too small to learn", { approvedMonthlyCents: 100_000 }]] as const) {
    ok(`no bidding test: ${name}`, !planExperiment({ ...e, ...over } as ExperimentFacts).ok);
  }
  if (plan.ok) {
    const x = plan.experiment;
    const reading = { armCostMicros: 100e6, armConversions: 3, controlCostMicros: 300e6, controlConversions: 8, trackingHealthy: true, overPace: false, today: x.startDate };
    ok("it runs inside its limits", experimentStop(x, reading).action === "continue");
    for (const [name, over] of [["no conversion at 3 ceilings", { armCostMicros: 150e6, armConversions: 0 }], ["clearly dearer", { armCostMicros: 400e6, armConversions: 5 }],
      ["cap reached", { armCostMicros: x.spendCapMicros }], ["tracking lost", { trackingHealthy: null }], ["over pace", { overPace: true }]] as const) {
      ok(`it stops: ${name}`, experimentStop(x, { ...reading, ...over }).action === "stop");
    }
    ok("it finishes on its end date", experimentStop(x, { ...reading, today: x.endDate }).action === "finish");
    ok("readback", experimentReadback(x, { ...x.to, splitPercent: x.splitPercent, endDate: x.endDate }) && !experimentReadback(x, null));
  }

  // ── Automatic undo ─────────────────────────────────────────────────────
  const u: UndoFacts = { granted: true, healthcare: false, findingType: "dead_keyword", verdict: "lost", items: [{ kind: "entity_status", set: "PAUSED", live: "PAUSED" }], personEdited: false, undoRaises: false, overPace: false };
  ok("a clear loss still as we set it is undone", autoUndoDecision(u).undo);
  for (const [name, over] of [["not granted", { granted: undefined }], ["healthcare", { healthcare: true }], ["inconclusive", { verdict: "inconclusive" }],
    ["a person edited it", { personEdited: true }], ["history unread", { personEdited: null }], ["live moved", { items: [{ kind: "entity_status", set: "PAUSED", live: "ENABLED" }] }],
    ["live unread", { items: [{ kind: "entity_status", set: "PAUSED", live: null }] }], ["an approved-budget cut", { findingType: "budget_return" }], ["a raise while over pace", { undoRaises: true, overPace: true }]] as const) {
    ok(`not undone: ${name}`, !autoUndoDecision({ ...u, ...over } as UndoFacts).undo);
  }

  await exactNegatives();
  await newKeywordsAndTargets();
  await experimentAndUndo(plan.ok ? plan.experiment : null);
  await database(plan.ok ? plan.experiment : null);
  finish("R207 rules");
}
main().catch((e) => { console.error(e); process.exit(1); });
