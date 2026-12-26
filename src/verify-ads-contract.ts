/**
 * The finding rows the app receives, produced by the real functions from invented
 * accounts and fixed dates, and held in src/ads/fixtures/ads-finding-contract.json
 * so a renamed field cannot pass unnoticed. No database, no ad platform.
 *
 *   npm run verify-ads-contract              compare with the committed file
 *   npm run verify-ads-contract -- --write   regenerate it, after a meant change
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { evaluate, type AuditInput, type CampaignRow, type DerivedFinding } from "./ads/rules.js";
import { candidates, type ExactNegInput } from "./ads/ops/exact-negatives.js";
import { toFinding } from "./ads/ops/exact-negatives-read.js";
import { detectOps, ownKeywordFindings, type DetectArgs, experimentFindings } from "./ads/ops/detect.js";
import { structureAccount } from "./verify-ads-r207-fake.js";
import { structureFindings, audienceFindings } from "./ads/ops/structure-findings.js";
import { CID, rn, facts, fakeCustomer, ok, finish } from "./verify-ads-ops-fake.js";

const FILE = new URL("./ads/fixtures/ads-finding-contract.json", import.meta.url);
const WINDOW = { windowStart: "2026-09-22", windowEnd: "2026-12-20" };
const row = (f: DerivedFinding) => ({
  findingType: f.findingType, entityType: f.entityType, entityId: f.entityId,
  evidence: f.evidence, changePayload: f.changePayload, ...WINDOW,
});

function exactNegative(ceilingCents: number | null): DerivedFinding {
  const input: ExactNegInput = {
    searchTerms: [{ campaignId: "1001", campaignName: "Invented Search", term: "cheap widget repair", clicks: 4, costMicros: 120_000_000, conversions: 0, allConversions: 0, firstSeen: "2026-10-01" }],
    existingNegatives: new Map(), protectedPatterns: [], brandPatterns: ["northgate"], confirmedServices: [{ name: "boiler installation", note: null }],
    liveKeywords: [], deliberateTargets: [], leadTiedTerms: [], humanChangeEvents: [], competitorNames: [], otherClientNames: [],
    economics: { customerValueCents: 200_000, closeRatePct: 10, clickToLeadDays: 14, cutValueCents: null, cplCeilingCents: ceilingCents },
    now: new Date("2026-12-21T12:00:00Z"),
  };
  return toFinding(candidates(input)[0]!, WINDOW.windowStart, WINDOW.windowEnd, undefined);
}

function budgetMove(): DerivedFinding {
  const campaign = (over: Partial<CampaignRow>): CampaignRow => ({
    id: "1001", name: "Invented Search", channelType: "SEARCH", resourceName: rn("campaigns", "1001"), bidStrategyType: "MAXIMIZE_CONVERSIONS", hasBidTarget: false,
    dailyBudgetMicros: 50_000_000, budgetResourceName: rn("campaignBudgets", "2001"), budgetShared: false, costMicros: 600_000_000, clicks: 120, impressions: 9_000,
    conversions: 20, impressionShare: 0.6, budgetLostShare: 0.3, rankLostShare: 0.05, ...over,
  });
  const input = {
    platform: "google_ads", accountId: CID, ...WINDOW,
    campaigns: [campaign({}), campaign({ id: "1002", name: "Invented Broad", resourceName: rn("campaigns", "1002"), budgetResourceName: rn("campaignBudgets", "2002"), dailySpend: { avgMicros: 49_000_000, daysWithData: 30 }, costMicros: 2_000_000_000, clicks: 400, budgetLostShare: 0.01 })],
    searchTerms: [], keywords: [], ads: [], existingNegatives: new Set<string>(), negativesByCampaign: new Map(), protectedPatterns: [],
    tracking: { status: "CONVERSION_TRACKING_MANAGED_BY_SELF", actions: [{ id: "500", name: "Contact form", status: "ENABLED", category: "SUBMIT_LEAD_FORM", actionType: "WEBPAGE", primaryForGoal: true, countsIntoConversionsColumn: true, conversionsInWindow: 40, defaultValue: null, alwaysUseDefaultValue: null }] },
    economics: { customerValueCents: null, customerValueFromClient: false, closeRatePct: null, cplCeilingCents: 4_600, cplCeilingMonth: "2026-12" },
    conversionLag: [], searchTermSpendByCampaign: {}, existingKeywords: [], dailyConversions: [],
  } as unknown as AuditInput;
  return evaluate(input).find((f) => (f.evidence as { kind?: string }).kind === "budget_move")!;
}

const detectArgs = (over: Partial<DetectArgs>): DetectArgs => ({
  accountId: CID, findings: [], organic: [], accounting: { promotions: [], gaps: [] }, customer: fakeCustomer({}).customer, facts: facts(),
  input: { ...WINDOW, campaigns: [], searchTerms: [], keywords: [], ads: [], existingKeywords: [], negativeRules: { byCampaign: new Map(), account: [], unread: [] } },
  ...over,
} as unknown as DetectArgs);

async function ownPause(): Promise<DerivedFinding> {
  const resourceName = rn("adGroupCriteria", "55~7");
  const criterion = { resource_name: resourceName, status: 2, cpc_bid_micros: 0, keyword: { text: "mat", match_type: 2 } };
  const customer = fakeCustomer({
    keyword_view: [{ ad_group_criterion: criterion, ad_group: { id: 55 }, campaign: { id: 1001 }, metrics: { clicks: 4, cost_micros: 8_000_000, conversions: 0, all_conversions: 0 } }],
    change_event: [],
  }).customer;
  const own = [{ resourceName, term: "mat", source: "keyword_gap", untouched: true }];
  return (await ownKeywordFindings(detectArgs({ customer, facts: facts({ ownKeywords: own }) }))).added[0]!;
}

async function newAd(): Promise<DerivedFinding> {
  const group = rn("adGroups", "55");
  const customer = fakeCustomer({ ad_group_ad: [{ ad_group: { resource_name: group }, ad_group_ad: {
    resource_name: rn("adGroupAds", "55~1"), status: 2, policy_summary: { approval_status: 4 },
    ad: { type: 15, final_urls: ["https://example.com/roof"], responsive_search_ad: {
      headlines: ["Invented Roofing Co", "Serving Sample Town", "Same Week Visits"].map((text) => ({ text })),
      descriptions: ["Roof care for Sample Town homes. Call today.", "Free estimates on every visit. No obligation."].map((text) => ({ text })),
    } },
  } }] }).customer;
  const thin = { findingType: "thin_ad_group", entityType: "ad_group", entityId: "55", changePayload: null, applicability: "vendor", evidence: { metrics: {}, lines: [] }, guardNote: "" } as unknown as DerivedFinding;
  const args = detectArgs({ customer, findings: [thin] });
  args.input.ads = [{ adGroupId: "55", adGroupName: "Roof and Gutter", adStrength: "GOOD" }] as unknown as AuditInput["ads"];
  await detectOps(args);
  return thin;
}

const SERVICES = ["roof repair", "gutter cleaning"].map((name) => ({ name, note: null }));
const CAMPAIGN = { id: "9", name: "S", resourceName: rn("campaigns", "9") };
/** Facts for the three test-bearing types: nothing open, nothing lost, nothing watched yet. */
const testFacts = (grant: string) => facts({ grants: [grant], healthcare: false, services: SERVICES, openTests: [], losses: [], splits: [], observed: [],
  approvedMonthlyCents: 10_000_000, overPace: false, serviceArea: "Cincinnati, OH" });

function bidTest(): DerivedFinding {
  const campaign = { ...CAMPAIGN, bidStrategyType: "MAXIMIZE_CONVERSIONS", hasBidTarget: false, conversions: 60, clicks: 900, costMicros: 2_400_000_000, dailyBudgetMicros: 100_000_000 };
  const tracking = { status: "CONVERSION_TRACKING_MANAGED_BY_SELF", actions: [{ id: "500", name: "Contact form", status: "ENABLED", category: "SUBMIT_LEAD_FORM", actionType: "WEBPAGE",
    primaryForGoal: true, countsIntoConversionsColumn: true, conversionsInWindow: 60, defaultValue: null, alwaysUseDefaultValue: null }] };
  const args = detectArgs({ facts: testFacts("bid_experiment") });
  Object.assign(args.input, { campaigns: [campaign], tracking, economics: { customerValueCents: null, customerValueFromClient: false, closeRatePct: null, cplCeilingCents: 4_600, cplCeilingMonth: "2026-12" } });
  return experimentFindings(args)[0]!;
}

async function structural(build: typeof structureFindings, grant: string): Promise<DerivedFinding> {
  const args = detectArgs({ customer: structureAccount().customer, facts: testFacts(grant) });
  args.input.campaigns = [CAMPAIGN] as unknown as AuditInput["campaigns"];
  return (await build(args))[0]!;
}

async function main() {
  const rows = {
    exactNegativeCplCeiling: row(exactNegative(5_000)),
    exactNegativeLeadValue: row(exactNegative(null)),
    budgetMove: row(budgetMove()),
    deadKeywordOwnAdded: row(await ownPause()),
    createRsa: row(await newAd()),
    bidExperiment: row(bidTest()),
    adGroupSplit: row(await structural(structureFindings, "ad_group_split")),
    audienceObserve: row(await structural(audienceFindings, "audience")),
  };
  const made = `${JSON.stringify(rows, null, 2)}\n`;
  if (process.argv.includes("--write")) {
    mkdirSync(new URL("./", FILE), { recursive: true });
    writeFileSync(FILE, made);
  }
  ok("the ceiling sample is judged on the ceiling", (rows.exactNegativeCplCeiling.evidence as { spendBasis?: string }).spendBasis === "cpl_ceiling");
  ok("the lead-value sample is judged on lead value", (rows.exactNegativeLeadValue.evidence as { spendBasis?: string }).spendBasis === "lead_value");
  ok("every sample carries its change", Object.values(rows).every((r) => !!r.changePayload));
  let held: string | null = null;
  try { held = readFileSync(FILE, "utf8"); } catch { held = null; }
  ok("the committed contract is what the code produces", held === made, "run with --write if the change is meant, and tell the app side");
  finish("finding contract");
}
main().catch((e) => { console.error(e); process.exit(1); });
