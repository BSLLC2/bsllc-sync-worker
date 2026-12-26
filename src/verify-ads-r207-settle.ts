/**
 * Settling an unclear result, for every operation: landed, not landed, something
 * else.   npx tsx src/verify-ads-r207-settle.ts
 * (The end-to-end path is in verify-ads-r207-apply.ts.)
 */
import { judge, observe, resultUnknown } from "./ads/ops/settle.js";
import { stillToUndo } from "./ads/ops/undo-settle.js";
import { NOW, rn, fakeCustomer, ok, finish, changeRow } from "./verify-ads-ops-fake.js";

const AG = rn("adGroups", "55"), C = rn("campaigns", "9"), KW = rn("adGroupCriteria", "55~1"), LIST = rn("userInterests", "1");
const since = new Date(NOW.getTime() - 3_600_000);
const at = `${since.toISOString().slice(0, 10)} 12:00:00`;

interface Case {
  op: string; name: string; body: unknown[];
  tables: () => Record<string, any[]>;
  /** What the platform does when the request lands. Returns the resources its history would name. */
  land: (t: Record<string, any[]>) => string[];
  /** Something neither we sent nor was there. Absent for creates, which use two copies. */
  other?: (t: Record<string, any[]>) => void;
  kind: string;
}

const campaign = (over: object = {}) => [{ campaign: { id: 9, name: "S", status: 2, resource_name: C, ...over }, campaign_budget: { resource_name: "customers/1/campaignBudgets/1", amount_micros: 100e6 } }];
const keyword = () => [{ campaign: { id: 9, status: 2, bidding_strategy_type: 3 }, ad_group: { resource_name: AG, status: 2, cpc_bid_micros: 1e6 },
  ad_group_criterion: { resource_name: KW, status: 2, negative: false, cpc_bid_micros: 2e6, keyword: { text: "roof repair", match_type: 2 } } }];
const added = (table: string, row: object) => (t: Record<string, any[]>) => { (t[table] ??= []).push(row); return [(row as any)[table].resource_name]; };

const CASES: Case[] = [
  { op: "budgets", name: "a budget", body: [{ campaign: "S", newDailyUsd: 90 }], tables: () => ({ campaign: campaign() }), kind: "budget",
    land: (t) => { t.campaign![0].campaign_budget.amount_micros = 90e6; return ["customers/1/campaignBudgets/1"]; }, other: (t) => { t.campaign![0].campaign_budget.amount_micros = 75e6; } },
  { op: "keywordBids", name: "a keyword bid", body: [{ resourceName: KW, keyword: "roof repair", newBidMicros: 2_300_000 }], tables: () => ({ ad_group_criterion: keyword() }), kind: "keyword_bid",
    land: (t) => { t.ad_group_criterion![0].ad_group_criterion.cpc_bid_micros = 2_300_000; return [KW]; }, other: (t) => { t.ad_group_criterion![0].ad_group_criterion.cpc_bid_micros = 9e6; } },
  { op: "bidTargets", name: "a bid target", body: [{ campaignResourceName: C, campaignName: "S", to: 54e6 }], kind: "bid_target",
    tables: () => ({ campaign: campaign({ bidding_strategy_type: 6, target_cpa: { target_cpa_micros: 60e6 } }) }),
    land: (t) => { t.campaign![0].campaign.target_cpa.target_cpa_micros = 54e6; return [C]; }, other: (t) => { t.campaign![0].campaign.target_cpa.target_cpa_micros = 80e6; } },
  { op: "entityStatus", name: "a pause", body: [{ resourceName: KW, entity: "keyword", label: "k", action: "pause" }], tables: () => ({ ad_group_criterion: keyword() }), kind: "entity_status",
    land: (t) => { t.ad_group_criterion![0].ad_group_criterion.status = 3; return [KW]; }, other: (t) => { t.ad_group_criterion![0].ad_group_criterion.status = 4; } },
  { op: "splitAdGroup", name: "pausing the old keywords", body: [{ step: "retire", keywords: [{ criterionResourceName: KW, text: "roof repair" }] }], tables: () => ({ ad_group_criterion: keyword() }), kind: "entity_status",
    land: (t) => { t.ad_group_criterion![0].ad_group_criterion.status = 3; return [KW]; } },
  { op: "phraseNegatives", name: "a phrase negative", body: [{ campaignId: "9", phrase: "free roof" }], tables: () => ({ campaign: campaign() }), kind: "negatives_added",
    land: added("campaign_criterion", { campaign: { id: 9 }, campaign_criterion: { resource_name: rn("campaignCriteria", "9~5"), keyword: { text: "free roof", match_type: 3 } } }) },
  { op: "campaignNegatives", name: "negatives", body: [{ campaign: "S", matchType: "EXACT", keywords: ["free roof"] }], tables: () => ({ campaign: campaign() }), kind: "negatives_added",
    land: added("campaign_criterion", { campaign: { id: 9 }, campaign_criterion: { resource_name: rn("campaignCriteria", "9~6"), keyword: { text: "free roof", match_type: 2 } } }) },
  { op: "addKeywords", name: "a new keyword", body: [{ campaignId: "9", term: "flat roof" }], tables: () => ({}), kind: "keywords_added",
    land: added("ad_group_criterion", { campaign: { id: 9 }, ad_group_criterion: { resource_name: rn("adGroupCriteria", "55~8"), keyword: { text: "flat roof", match_type: 2 } } }) },
  { op: "createRsa", name: "a new ad", body: [{ adGroupResourceName: AG, headlines: ["A"], descriptions: ["B"], finalUrl: "https://example.com" }], tables: () => ({}), kind: "ads_created",
    land: added("ad_group_ad", { ad_group: { resource_name: AG }, ad_group_ad: { resource_name: rn("adGroupAds", "55~8"), status: 2, ad: { type: 15, final_urls: ["https://example.com"], responsive_search_ad: { headlines: [{ text: "A" }], descriptions: [{ text: "B" }] } } } }) },
  { op: "splitAdGroup", name: "a new ad group", body: [{ step: "create", name: "N", campaignId: "9", adGroupResourceName: AG, keywords: [] }], tables: () => ({}), kind: "ad_group_created",
    land: added("ad_group", { campaign: { id: 9 }, ad_group: { resource_name: rn("adGroups", "900"), name: "N", status: 2 } }) },
  { op: "audiences", name: "a watched list", body: [{ step: "observe", campaignResourceName: C, interests: [{ resourceName: LIST }] }], tables: () => ({ campaign: campaign() }), kind: "audiences_observed",
    land: added("campaign_criterion", { campaign: { id: 9 }, campaign_criterion: { resource_name: rn("campaignCriteria", "9~7"), user_interest: { user_interest_category: LIST } } }) },
  { op: "audiences", name: "an audience bid", body: [{ step: "bid", campaignResourceName: C, criterionResourceName: rn("campaignCriteria", "9~7"), to: 1.15 }], kind: "audience_bid",
    tables: () => ({ campaign_criterion: [{ campaign: { id: 9 }, campaign_criterion: { resource_name: rn("campaignCriteria", "9~7"), bid_modifier: 0 } }] }),
    land: (t) => { t.campaign_criterion![0].campaign_criterion.bid_modifier = 1.15; return [rn("campaignCriteria", "9~7")]; }, other: (t) => { t.campaign_criterion![0].campaign_criterion.bid_modifier = 1.4; } },
  { op: "bidExperiment", name: "a bidding test", body: [{ campaignResourceName: C, startDate: "2026-12-22" }], tables: () => ({}), kind: "bid_experiment",
    land: added("experiment", { experiment: { resource_name: rn("experiments", "1"), name: "x" } }) },
  { op: "removeCampaignNegatives", name: "removing a negative", body: [{ campaign: "S", keywords: ["free roof"] }], kind: "negatives_removed",
    tables: () => ({ campaign: campaign(), campaign_criterion: [{ campaign: { id: 9 }, campaign_criterion: { resource_name: rn("campaignCriteria", "9~6"), keyword: { text: "free roof", match_type: 2 } } }] }),
    land: (t) => { t.campaign_criterion!.length = 0; return [rn("campaignCriteria", "9~6")]; } },
  { op: "keywordFinalUrls", name: "a keyword page", body: [{ map: [{ keyword: "roof repair", url: "https://example.com/new" }] }], tables: () => ({ ad_group_criterion: keyword() }), kind: "keyword_final_urls",
    land: (t) => { t.ad_group_criterion![0].ad_group_criterion.final_urls = ["https://example.com/new"]; return [KW]; },
    other: (t) => { t.ad_group_criterion![0].ad_group_criterion.final_urls = ["https://example.com/other"]; } },
  { op: "removeAssets", name: "detaching an asset", body: [{ assetId: "77", label: "a" }], kind: "asset_detached",
    tables: () => ({ campaign_asset: [{ campaign_asset: { resource_name: rn("campaignAssets", "9~77~X"), asset: rn("assets", "77") } }], ad_group_asset: [], customer_asset: [] }),
    land: (t) => { t.campaign_asset!.length = 0; return [rn("campaignAssets", "9~77~X")]; } },
  { op: "dataExclusions", name: "a data exclusion", body: [{ name: "x", startDateTime: "2026-12-01 00:00:00", endDateTime: "2026-12-02 00:00:00" }], tables: () => ({}), kind: "data_exclusion_created",
    land: added("bidding_data_exclusion", { bidding_data_exclusion: { resource_name: rn("biddingDataExclusions", "1"), name: "x" } }) },
];

/** What is left of an undo, per kind of record. */
async function undos() {
  const C9 = rn("campaigns", "9"), crit = rn("campaignCriteria", "9~6");
  const f = fakeCustomer({
    campaign_budget: [{ campaign_budget: { resource_name: "b", amount_micros: 100e6 } }],
    campaign_criterion: [{ campaign: { resource_name: C9 }, campaign_criterion: { resource_name: crit, keyword: { text: "free roof", match_type: 2 } } }],
    campaign: [], ad_group: [], ad_group_criterion: [], ad_group_ad: [], experiment: [{ experiment: { resource_name: "e", status: 2 } }],
  });
  const left = async (pv: any) => (await stillToUndo(f.customer, [pv])) as any[];
  ok("a restored budget is not sent again", !(await left({ kind: "budget", budgetResourceName: "b", amountMicros: 100e6 })).length);
  ok("an unrestored one still is", (await left({ kind: "budget", budgetResourceName: "b", amountMicros: 90e6 })).length === 1);
  const again = await left({ kind: "negatives_removed", campaign: "S", campaignResourceName: C9, keywords: [{ text: "free roof", matchType: "EXACT" }, { text: "roof job", matchType: "EXACT" }] });
  ok("only the negatives still missing are added back", again[0]?.keywords.length === 1 && again[0].keywords[0].text === "roof job", JSON.stringify(again));
  ok("removed negatives, ads, groups and campaigns read as undone", !(await left({ kind: "negatives_added", resourceNames: ["gone"] })).length
    && !(await left({ kind: "ad_group_created", resourceName: "gone" })).length && !(await left({ kind: "campaign_created", resourceName: "gone" })).length);
  ok("a negative still there is still to remove", (await left({ kind: "negatives_added", resourceNames: [crit] })).length === 1);
  ok("a running experiment is still to end", (await left({ kind: "bid_experiment", resourceName: "e" })).length === 1);
  const dark = fakeCustomer({}, ["campaign_budget"]);
  ok("an unread account throws", await stillToUndo(dark.customer, [{ kind: "budget", budgetResourceName: "b", amountMicros: 1 } as any]).then(() => false, () => true));
}

async function main() {
  ok("timeouts and dropped connections are unclear", ["DEADLINE_EXCEEDED", "read ECONNRESET", "socket hang up", "The request timed out", "14 UNAVAILABLE: x"].every(resultUnknown));
  ok("a refusal by the platform is not", !["Budget amount is too small", "Guard: the month is over pace", "duplicate keyword"].some(resultUnknown));
  for (const c of CASES) {
    const run = async (edit: (t: Record<string, any[]>) => string[] | void, actor = "6") => {
      const f = fakeCustomer({ ...c.tables(), change_event: [] });
      const before = await observe(f.customer, c.op, c.body);
      for (const resource of edit(f.tables) ?? []) f.tables.change_event!.push(changeRow(resource, at, ["status"], {}, {}, actor));
      return judge(f.customer, c.op, c.body, before, since, NOW);
    };
    const done = await run(c.land);
    ok(`${c.name}, landed: recorded as applied`, done.kind === "applied" && done.priorValues[0]!.kind === c.kind, JSON.stringify(done));
    ok(`${c.name}, not landed: cleared`, (await run(() => {})).kind === "unchanged");
    ok(`${c.name}, landed but by a person: held`, (await run(c.land, "2")).kind === "hold");
    if (c.other) ok(`${c.name}, something else there: held`, (await run(c.other)).kind === "hold");
    else if (["phraseNegatives", "campaignNegatives", "addKeywords", "createRsa", "audiences", "bidExperiment", "dataExclusions"].includes(c.op) || c.kind === "ad_group_created") {
      const twice = await run((t) => {
        const names = c.land(t);
        const table = Object.keys(t).find((k) => k !== "change_event" && t[k]!.some((r) => r[k]?.resource_name === names[0]))!;
        const copy = structuredClone(t[table]!.find((r) => r[table]?.resource_name === names[0]));
        copy[table].resource_name = `${names[0]}9`;
        t[table]!.push(copy);
        return [...names, `${names[0]}9`];
      });
      ok(`${c.name}, in the account twice: held`, twice.kind === "hold", JSON.stringify(twice));
    }
  }
  await undos();
  const f = fakeCustomer({ campaign: campaign() });
  const before = await observe(f.customer, "budgets", CASES[0]!.body);
  const dark = fakeCustomer({ campaign: campaign() }, ["campaign"]);
  ok("an unread account throws, so it is held", await judge(dark.customer, "budgets", CASES[0]!.body, before, since, NOW).then(() => false, () => true));
  ok("an operation that cannot be read back is held", (await judge(f.customer, "somethingElse", [{}], null, since, NOW)).kind === "hold" && (await observe(f.customer, "somethingElse", [{}])) === null);
  finish("R207 settle");
}
main().catch((e) => { console.error(e); process.exit(1); });
