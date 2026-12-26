/**
 * Every request the bidding test, split, audience and live-check code builds,
 * held against the schema the installed Google library ships. Offline.
 *   npx tsx src/verify-ads-r207-shapes.ts
 *
 * It proves field names, nesting, value types and enum values. It does NOT
 * prove required fields, which combinations the platform accepts, permissions,
 * or anything about an account: stage 1 of the live check does that.
 */
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { applyBidExperiment, undoBidExperiment } from "./ads/ops/bid-experiment.js";
import { applySplitAdGroup, planSplit, readGroups, undoSplitAdGroup } from "./ads/ops/structure.js";
import { applyAudiences, planBid, undoAudiences } from "./ads/ops/audiences.js";
import { readAds } from "./ads/ops/create-rsa.js";
import { liveCheckOps, stageOne, stageTwo, type Req } from "./ads/ops/live-check.js";
import { buildOperations } from "./ads/ops/new-campaign.js";
import { structureAccount } from "./verify-ads-r207-fake.js";
import { CID, NOW, rn, facts, ok, finish } from "./verify-ads-ops-fake.js";

const require = createRequire(import.meta.url);
const protobuf = require("protobufjs");
const schema = JSON.parse(readFileSync(join(dirname(require.resolve("google-ads-node/package.json")), "build/protos/protos.json"), "utf8"));
const root = protobuf.Root.fromJSON(schema).resolveAll();
const version = Object.keys(schema.nested.google.nested.ads.nested.googleads.nested)[0]!;
const type = (name: string): any => root.lookupType(`google.ads.googleads.${version}.${name}`);

/** What is wrong with `value` as this message. Empty = the schema takes it. */
export function misfits(t: any, value: unknown, at: string = t.name): string[] {
  if (!value || typeof value !== "object" || Array.isArray(value)) return [`${at}: not an object`];
  return Object.entries(value).flatMap(([key, v]) => {
    if (v === undefined) return [];
    const field = t.fields[key];
    const here = `${at}.${key}`;
    if (!field) return [`${here}: no such field`];
    if (field.repeated !== Array.isArray(v)) return [`${here}: ${field.repeated ? "wants a list" : "is not a list"}`];
    return (field.repeated ? (v as unknown[]) : [v]).flatMap((x) => {
      const r = field.resolvedType;
      // Null is how a field is cleared: the library names it in the update mask.
      if (x === null) return [];
      if (r instanceof protobuf.Enum) return (typeof x === "number" ? r.valuesById[x] !== undefined : r.values[String(x)] !== undefined) ? [] : [`${here}: ${String(x)} is not a value of ${r.name}`];
      if (r) return misfits(r, x, here);
      const want = field.type === "string" || field.type === "bytes" ? "string" : field.type === "bool" ? "boolean" : "number";
      return typeof x === want ? [] : [`${here}: wants a ${want}`];
    });
  });
}

const RESOURCES: Record<string, string> = { campaigns: "Campaign", campaignBudgets: "CampaignBudget", adGroupCriteria: "AdGroupCriterion", adGroupAds: "AdGroupAd",
  adGroups: "AdGroup", campaignCriteria: "CampaignCriterion", campaignAssets: "CampaignAsset", experiments: "Experiment", experimentArms: "ExperimentArm", biddingDataExclusions: "BiddingDataExclusion" };
const COLLECTIONS: Record<string, string> = { campaigns: "campaigns", campaignBudgets: "campaignBudgets", adGroupCriteria: "adGroupCriteria", adGroupAds: "adGroupAds",
  adGroups: "adGroups", campaignCriteria: "campaignCriteria", campaignAssets: "campaignAssets" };
const pascal = (s: string) => s.replace(/(^|_)([a-z])/g, (_, __, c) => c.toUpperCase());

/** One request as the code hands it to the library. */
function requestMisfits(r: Req): string[] {
  if (r.method === "mutate") {
    return r.payload.flatMap((m: any) => {
      const operation = type("services.MutateOperation").fields[`${m.entity}_operation`];
      if (!operation) return [`no ${m.entity}_operation`];
      operation.resolve();
      const verb = m.operation ?? "create";
      if (!operation.resolvedType.fields[verb]) return [`${m.entity}: no ${verb}`];
      return verb === "remove" ? (typeof m.resource === "string" ? [] : [`${m.entity} remove: wants a resource name`]) : misfits(type(`resources.${pascal(m.entity)}`), m.resource);
    });
  }
  if (r.method === "remove") {
    const collection = COLLECTIONS[r.service] ?? r.service;
    return r.payload.filter((n) => typeof n !== "string" || !n.includes(`/${collection}/`)).map((n) => `${r.service}.remove: ${JSON.stringify(n)}`);
  }
  if (r.service === "experiments" && r.method === ("scheduleExperiment" as any)) return misfits(type("services.ScheduleExperimentRequest"), r.payload[0]);
  if (r.service === "experiments" && r.method === ("endExperiment" as any)) return misfits(type("services.EndExperimentRequest"), r.payload[0]);
  const resource = RESOURCES[r.service];
  return resource ? r.payload.flatMap((p) => misfits(type(`resources.${resource}`), p)) : [`${r.service}: not mapped`];
}

/** Notes every mutation a customer is asked for, then lets it run. */
function recorder(customer: any, seen: (Req & { options: any })[]): any {
  return new Proxy(customer, {
    get(target, name: string) {
      if (name === "query") return target.query;
      if (name === "mutateResources") return (ops: any[], options?: any) => { seen.push({ service: "googleAds", method: "mutate", payload: ops, options }); return target.mutateResources(ops, options); };
      return new Proxy({}, { get: (_, method: string) => (payload: any, options?: any) => {
        seen.push({ service: name, method: method as Req["method"], payload: Array.isArray(payload) ? payload : [payload], options });
        return target[name][method](payload, options);
      } });
    },
  });
}

async function check(label: string, seen: (Req & { options: any })[], want: number) {
  const wrong = seen.flatMap(requestMisfits);
  const options = seen.filter((r) => r.options).flatMap((r) => misfits(type(r.method === "mutate" ? "services.MutateGoogleAdsRequest" : `services.Mutate${pascal(r.service === "experimentArms" ? "experiment_arms" : r.service)}Request`), r.options));
  ok(`${label}: ${seen.length} request(s) fit the ${version} schema`, seen.length >= want && !wrong.length && !options.length, [...wrong, ...options].join("; "));
}

/** Stage 2's refusals, and that what it changes is put back. The database and account are fakes. */
async function stageTwoRules() {
  const client = { status: "active", healthcare: false, ads_write_authority: "changes" };
  const db = (over: { client?: object; mode?: string; held?: string[]; down?: boolean } = {}): any => ({ query: async (q: string) => {
    if (over.down) throw new Error("down");
    if (/FROM clients/.test(q)) return { rows: [{ ...client, ...over.client }] };
    if (/ads_autonomy_mode/.test(q)) return { rows: [{ value: over.mode ?? "live" }] };
    if (/automation_actors/.test(q)) return { rows: [{ permissions_json: JSON.stringify(over.held ?? []) }] };
    return { rows: [] };
  } });
  const held = new Set<string>();
  let writes = 0, timeout = false;
  const made = rn("campaignCriteria", "9~5");
  const account: any = {
    query: async (q: string) => (/campaign_budget/.test(q) ? [{ campaign: { id: 9, resource_name: rn("campaigns", "9") } }]
      : /FROM campaign_criterion/.test(q) ? [...held].filter((n) => q.includes(n)).map((n) => ({ campaign_criterion: { resource_name: n } })) : []),
    campaignCriteria: {
      create: async (_: unknown, o?: any) => { if (o?.validate_only) return {}; writes++; held.add(made); if (timeout) throw new Error("DEADLINE_EXCEEDED"); return { results: [{ resource_name: made }] }; },
      remove: async (names: string[]) => { writes++; for (const n of names) held.delete(n); return {}; },
    },
  };
  const target = { clientId: "c", accountId: CID };
  const yes = { ADS_LIVE_CHECK_STAGE2: "yes" };
  const refused: [string, object, NodeJS.ProcessEnv, RegExp][] = [
    ["not switched on for the run", {}, {}, /not switched on/],
    ["mode not live", { mode: "shadow" }, yes, /not authorized/],
    ["no grant held", {}, yes, /no enabled actor holds it/],
    ["a churned client", { client: { status: "churned" } }, yes, /not active/],
    ["healthcare", { client: { healthcare: true } }, yes, /healthcare/],
    ["healthcare unrecorded", { client: { healthcare: null } }, yes, /healthcare/],
    ["advice only", { client: { ads_write_authority: "advice" } }, yes, /may not make changes/],
    ["an unread database", { down: true }, yes, /could not read/],
  ];
  for (const [what, over, env, want] of refused) {
    const lines = await stageTwo(db(over), account, target, NOW, env, () => {});
    ok(`stage 2 refuses: ${what}`, writes === 0 && lines.every((x) => x.result === "skipped") && lines.some((x) => want.test(x.detail)), lines.map((x) => x.detail)[0]);
  }
  const run = async () => (await stageTwo(db({ held: ["phrase_negative"] }), account, target, NOW, yes, () => {})).find((x) => x.op === "phraseNegatives")!;
  const good = await run();
  ok("authorized: the change is made, read back, removed and read back", good.result === "ok" && writes === 2 && held.size === 0, `${good.result} ${good.detail}`);
  timeout = true;
  const lost = await run();
  ok("a create with no answer is never reported as restored", lost.result === "not restored" && /CHECK BY HAND/.test(lost.detail), `${lost.result} ${lost.detail}`);
}

async function main() {
  ok("the check catches a wrong name, a wrong enum, a wrong type and a list",
    misfits(type("resources.AdGroup"), { nmae: "x" }).length === 1 && misfits(type("resources.AdGroup"), { status: "ON" }).length === 1
    && misfits(type("resources.AdGroup"), { cpc_bid_micros: "5" }).length === 1 && misfits(type("resources.AdGroup"), { name: ["x"] }).length === 1
    && misfits(type("resources.AdGroup"), { status: "PAUSED", name: "x" }).length === 0);

  const items = async (s: ReturnType<typeof structureAccount>) => {
    const plan = planSplit((await readGroups(s.customer, NOW))[0]!, await readAds(s.customer), [{ name: "roof repair", note: null }, { name: "gutter cleaning", note: null }]);
    if (!plan.ok) throw new Error(plan.why);
    return plan.item;
  };
  const granted = facts({ grants: ["ad_group_split", "audience", "bid_experiment"], healthcare: false, openTests: [], approvedMonthlyCents: 10_000_000,
    services: ["roof repair", "gutter cleaning"].map((name) => ({ name, note: null })), serviceArea: "Cincinnati, OH", overPace: false, observed: [], losses: [], splits: [] } as any);
  const ctx = (customer: any) => ({ customer, customerId: CID, apply: true, say: () => {}, facts: granted }) as any;

  // Split: create, read back, undo.
  let seen: (Req & { options: any })[] = [];
  const s = structureAccount();
  const made = await applySplitAdGroup(ctx(recorder(s.customer, seen)), [await items(s)]);
  await undoSplitAdGroup(ctx(recorder(s.customer, seen)), made.priorValues[0] as any);
  await check("split", seen, 3);

  // Audiences: watch, bid, undo both.
  seen = [];
  const w = structureAccount();
  const watch = { step: "observe", campaignResourceName: rn("campaigns", "9"), campaignName: "S", interests: [{ resourceName: rn("userInterests", "1"), name: "In-market/Home Services/Roofing Services" }] };
  const watched = await applyAudiences(ctx(recorder(w.customer, seen)), [watch]);
  const bid = planBid({ campaignResourceName: rn("campaigns", "9"), campaignName: "S", criterionResourceName: rn("campaignCriteria", "9~700"), current: 1,
    segment: { clicks: 400, conversions: 60, costMicros: 800_000_000 }, campaign: { clicks: 2000, conversions: 120 }, days: 40 });
  if (!bid.ok) throw new Error(bid.why);
  (granted as any).observed = [{ campaignResourceName: rn("campaigns", "9"), resourceNames: [rn("campaignCriteria", "9~700")], appliedAt: new Date(NOW.getTime() - 40 * 86_400_000).toISOString() }];
  const raised = await applyAudiences(ctx(recorder(w.customer, seen)), [bid.item]);
  await undoAudiences(ctx(recorder(w.customer, seen)), raised.priorValues[0] as any);
  await undoAudiences(ctx(recorder(w.customer, seen)), watched.priorValues[0] as any);
  await check("audiences", seen, 5);

  // Bidding test: create, arms, draft settings, schedule, end. Sent only to this fake.
  seen = [];
  const C = rn("campaigns", "9");
  let status = 2, created = false;
  const fake: any = {
    query: async (q: string) => {
      if (/FROM experiment WHERE experiment.name/.test(q)) return created ? [{}] : [];
      if (/FROM experiment/.test(q)) return [{ experiment: { resource_name: rn("experiments", "1"), status } }];
      if (/amount_micros/.test(q)) return [{ campaign_budget: { amount_micros: 100e6 } }];
      return [{ campaign: { resource_name: C, status: 2, bidding_strategy_type: 10, maximize_conversions: { target_cpa_micros: q.includes("9~") || q.includes("/900") ? 50e6 : 0 } } }];
    },
    experiments: { create: async (_: unknown, o?: any) => { created ||= !o?.validate_only; return { results: [{ resource_name: rn("experiments", "1") }] }; },
      scheduleExperiment: async () => ({}), endExperiment: async () => { status = 5; return {}; } },
    experimentArms: { create: async () => ({ results: [{}, { experiment_arm: { in_design_campaigns: [rn("campaigns", "900")] } }] }) },
    campaigns: { update: async () => ({}) },
  };
  const test = { campaignResourceName: C, campaignName: "S", startDate: "2027-01-05", endDate: "2027-02-02", splitPercent: 20,
    from: { strategy: "MAXIMIZE_CONVERSIONS", targetCpaMicros: null }, to: { strategy: "MAXIMIZE_CONVERSIONS", targetCpaMicros: 50e6 },
    revert: { strategy: "MAXIMIZE_CONVERSIONS", targetCpaMicros: null },
    test: { type: "bidding_strategy", changeKey: `bid:${C}`, adGroups: [], entities: [C], monthlySpendCents: 0, hypothesis: "h", conditions: "c" } };
  const started = await applyBidExperiment(ctx(recorder(fake, seen)), [test], true);
  status = 2;
  await undoBidExperiment(ctx(recorder(fake, seen)), started.priorValues[0] as any);
  await check("bidding test", seen, 5);
  ok("the bidding test reached arms, settings, schedule and end", ["create", "update", "scheduleExperiment", "endExperiment"].every((m) => seen.some((r) => r.method === (m as any))),
    seen.map((r) => `${r.service}.${r.method}`).join());

  // The live check: every operation it plans, and stage 1 adds validate_only to all of it.
  seen = [];
  const l = structureAccount();
  const extra = l.customer.query;
  const account: any = {
    query: async (q: string) => {
      if (/FROM user_interest/.test(q)) return [{ user_interest: { resource_name: rn("userInterests", "1") } }];
      if (/campaign_budget/.test(q)) return [{ campaign: { id: 9, name: "S", resource_name: C, status: 2, targeting_setting: { target_restrictions: [] } },
        campaign_budget: { resource_name: rn("campaignBudgets", "1"), amount_micros: 100e6, explicitly_shared: false } }];
      if (/FROM campaign_asset/.test(q)) return [{ campaign_asset: { resource_name: rn("campaignAssets", "9~1~X") } }];
      if (/negative = TRUE/.test(q)) return [{ campaign_criterion: { resource_name: rn("campaignCriteria", "9~3") } }];
      if (/campaign.status = 'ENABLED' AND campaign.advertising/.test(q)) return [{ campaign: { resource_name: C } }];
      if (/FROM campaign WHERE campaign.resource_name/.test(q)) return [{ campaign: { resource_name: C, status: 2, bidding_strategy_type: 6, target_cpa: { target_cpa_micros: 60e6 } } }];
      if (/FROM ad_group_criterion WHERE ad_group_criterion.type/.test(q)) return [{ ad_group_criterion: { resource_name: rn("adGroupCriteria", "55~1"), cpc_bid_micros: 2e6, final_urls: [] }, ad_group: { resource_name: rn("adGroups", "55") } }];
      return extra(q);
    },
    mutateResources: async () => ({}),
  };
  for (const service of Object.keys(RESOURCES)) account[service] = { create: async () => ({}), update: async () => ({}), remove: async () => ({}) };
  const lines = await stageOne(recorder(account, seen), NOW);
  ok("stage 1 builds a request for every operation", lines.every((x) => x.result === "ok") && lines.length === liveCheckOps(NOW).length, lines.filter((x) => x.result !== "ok").map((x) => `${x.op}:${x.result}:${x.detail}`).join());
  ok("and every one of them is validate_only", seen.length >= lines.length && seen.every((r) => r.options?.validate_only === true));
  await check("stage 1", seen, lines.length);
  // The changes stage 2 would send, and their undo, as shapes only: nothing is run.
  const planned = (await Promise.all(liveCheckOps(NOW).map((o) => o.plan(account)))).flatMap((p) => (p?.live ? [p.live] : []));
  const madeName: Record<string, string> = { campaignCriteria: "campaignCriteria/9~5", adGroupCriteria: "adGroupCriteria/55~9", adGroupAds: "adGroupAds/55~9", experiments: "experiments/1", googleAds: "adGroups/900" };
  const shapes = planned.flatMap((x) => [x.send, x.back(x.send.service === "googleAds" ? [rn("adGroups", "900"), rn("campaignCriteria", "9~700")] : [rn(...((madeName[x.send.service] ?? "x/1").split("/") as [string, string]))])]).map((r) => ({ ...r, options: undefined }));
  await check("stage 2 changes and undos", shapes, 16);

  const launch = buildOperations(CID, [{ name: "n", dailyBudgetUsd: 10, geo: ["x"], languageId: "1000", negatives: [{ text: "course", match: "PHRASE" }],
    sitelinks: [{ text: "Work", line1: "One", line2: "Two", url: "https://example.com" }], callouts: ["Naming"], snippet: { header: "Services", values: ["A", "B", "C"] },
    adGroups: [{ name: "g", maxCpcUsd: 2, finalUrl: "https://example.com", keywords: { exact: ["a"], phrase: ["b"] },
      ads: [{ headlines: [{ text: "A", pin: 1 }, "B", "C"], descriptions: [{ text: "D", pin: 2 }, "E"], path1: "p", path2: "q" }] }] }],
    [{ geo: ["geoTargetConstants/1"], excluded: ["geoTargetConstants/2"], tracking: { final_url_suffix: "a=b", tracking_url_template: "{lpurl}" } }]);
  await check("new campaign", [{ service: "googleAds", method: "mutate", payload: launch, options: undefined }], 1);

  const refuses = await stageOne({ query: async () => { throw Object.assign(new Error("secret term"), { errors: [{ error_code: { query_error: 1 }, message: "secret term" }] }); } }, NOW);
  ok("a failed read is reported by code, without the platform's words", refuses.every((x) => x.result === "failed" && !x.detail.includes("secret")));
  await stageTwoRules();
  finish("R207 shapes");
}
main().catch((e) => { console.error(e); process.exit(1); });
