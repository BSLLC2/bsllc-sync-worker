/** A fake Search account for the structure and audience operations, shared by their two checks. */
import { enums } from "google-ads-api";
import { CID, changeRow } from "./verify-ads-ops-fake.js";

export const PAGE = "https://example.com/roof";

export function structureAccount(cid: string = CID) {
  const rn = (kind: string, id: string) => `customers/${cid}/${kind}/${id}`;
  const AG = rn("adGroups", "55"), NEW = rn("adGroups", "900"), C = rn("campaigns", "9"), WATCH = rn("campaignCriteria", "9~700");
  const kw = (id: string, text: string, clicks: number, conversions: number) => ({
    ad_group: { resource_name: AG, cpc_bid_micros: 2_000_000 }, campaign: { id: 9 },
    ad_group_criterion: { resource_name: rn("adGroupCriteria", `55~${id}`), keyword: { text, match_type: 3 }, status: 2, type: 2, negative: false, cpc_bid_micros: 0, final_urls: [] },
    metrics: { clicks, cost_micros: clicks * 2_000_000, conversions },
  });
  const s = {
    keywords: [kw("1", "roof repair", 200, 10), kw("2", "emergency roof repair", 100, 5), kw("3", "gutter cleaning", 40, 2), kw("4", "gutter cleaning service", 30, 1)] as any[],
    negatives: [{ ad_group: { resource_name: AG }, ad_group_criterion: { keyword: { text: "jobs", match_type: 3 }, type: 2, negative: true, status: 2 } }] as any[],
    ads: [{ ad_group: { resource_name: AG }, ad_group_ad: { resource_name: rn("adGroupAds", "55~1"), status: 2, policy_summary: { approval_status: 4 },
      ad: { type: 15, final_urls: [PAGE], responsive_search_ad: { headlines: ["Roof Repair", "Gutter Cleaning", "Call Today"].map((text) => ({ text })), descriptions: ["Roof repair. Call today.", "Gutter cleaning. Get a quote."].map((text) => ({ text })) } } } }],
    groups: [{ resource_name: AG, name: "Services", status: 2 }] as any[],
    fresh: { clicks: 80, cost_micros: 100_000_000, conversions: 6 },
    events: [] as any[], criteria: [] as any[], restrictions: [{ targeting_dimension: enums.TargetingDimension.PLACEMENT, bid_only: false }] as any[],
    strategy: enums.BiddingStrategyType.MANUAL_CPC, place: "Cincinnati,Ohio,United States",
    segment: { clicks: 400, conversions: 60, cost_micros: 800_000_000 }, campaign: { clicks: 2_000, conversions: 120, cost_micros: 4_000_000_000 },
    fail: "", timeout: "" as "" | "before" | "after", writes: [] as string[], validated: 0, sent: [] as any[],
  };
  const eq = (q: string, field: string) => new RegExp(`${field.replace(/\./g, "\\.")} = '?([^'\\s]+)'?`).exec(q)?.[1];
  /** What Google's history would record for our own write. */
  const ours = (resource: string) => s.events.push(changeRow(resource, `${new Date().toISOString().slice(0, 10)} 12:00:00`, ["status"], {}, {}));
  const query = async (q: string) => {
    const table = /FROM\s+(\w+)/.exec(q)![1]!;
    if (s.fail === table) throw new Error(`could not read ${table}`);
    if (table === "keyword_view") return s.keywords.filter((k) => k.ad_group_criterion.status === 2 && (!eq(q, "ad_group.resource_name") || k.ad_group.resource_name === eq(q, "ad_group.resource_name")));
    if (table === "ad_group_ad") return s.ads;
    if (table === "ad_group") {
      const byName = /ad_group\.name = '([^']+)'/.exec(q)?.[1];
      if (/metrics\./.test(q)) return [{ metrics: s.fresh }];
      return s.groups.filter((g) => (byName ? g.name === byName : g.resource_name === eq(q, "ad_group.resource_name")) && !(byName && g.status === 4)).map((ad_group) => ({ ad_group }));
    }
    if (table === "ad_group_criterion") {
      const one = eq(q, "ad_group_criterion.resource_name");
      if (one) return s.keywords.filter((k) => k.ad_group_criterion.resource_name === one);
      return [...s.keywords, ...s.negatives].filter((k) => k.ad_group.resource_name === eq(q, "ad_group.resource_name"));
    }
    if (table === "change_event") return s.events;
    if (table === "campaign") {
      if (/metrics\./.test(q)) return [{ metrics: s.campaign }];
      return [{ campaign: { id: 9, resource_name: C, status: 2, advertising_channel_type: 2, bidding_strategy_type: s.strategy, targeting_setting: { target_restrictions: s.restrictions } } }];
    }
    if (table === "campaign_criterion") {
      if (/LOCATION/.test(q)) return [{ campaign_criterion: { location: { geo_target_constant: "geoTargetConstants/1" } } }];
      const one = eq(q, "campaign_criterion.resource_name");
      return s.criteria.filter((c) => !one || c.campaign_criterion.resource_name === one);
    }
    if (table === "geo_target_constant") return [{ geo_target_constant: { canonical_name: s.place } }];
    if (table === "user_interest") return [["1", "In-market/Home Services/Roofing Services"], ["2", "In-market/Autos/Motorcycles"]]
      .map(([id, name]) => ({ user_interest: { resource_name: rn("userInterests", id!), name, taxonomy_type: enums.UserInterestTaxonomyType.IN_MARKET } }));
    if (table === "campaign_audience_view") return [{ metrics: s.segment }];
    return [];
  };
  const mutateResources = async (ops: any[], o?: { validate_only?: boolean }) => {
    if (o?.validate_only) { s.validated++; return {}; }
    if (s.timeout === "before") throw new Error("DEADLINE_EXCEEDED: the request timed out");
    s.sent.push(...ops);
    for (const op of ops) {
      s.writes.push(`${op.operation} ${op.entity}`);
      if (op.entity === "ad_group") { s.groups.push({ resource_name: NEW, name: op.resource.name, status: 2 }); ours(NEW); }
      if (op.entity === "campaign") s.restrictions = op.resource.targeting_setting.target_restrictions;
      if (op.entity === "campaign_criterion" && op.operation === "create") { s.criteria.push({ campaign: { id: 9 }, campaign_criterion: { ...op.resource, resource_name: WATCH, type: enums.CriterionType.USER_INTEREST } }); ours(WATCH); }
      if (op.entity === "campaign_criterion" && op.operation === "update") s.criteria.find((c) => c.campaign_criterion.resource_name === op.resource.resource_name)!.campaign_criterion.bid_modifier = op.resource.bid_modifier;
      if (op.entity === "campaign_criterion" && op.operation === "update") ours(op.resource.resource_name);
    }
    if (s.timeout === "after") throw new Error("DEADLINE_EXCEEDED: the request timed out");
    return {};
  };
  const write = (name: string, apply: (p: any[]) => void) => async (p: any[], o?: { validate_only?: boolean }) => {
    if (o?.validate_only) { s.validated++; return {}; }
    s.writes.push(name); apply(p); for (const x of p) ours(typeof x === "string" ? x : x.resource_name); return {};
  };
  const customer = {
    query, mutateResources,
    adGroups: { remove: write("remove ad_group", (p) => { for (const g of s.groups) if (p.includes(g.resource_name)) g.status = 4; }) },
    adGroupCriteria: { update: write("update keyword", (p) => { for (const x of p) s.keywords.find((k) => k.ad_group_criterion.resource_name === x.resource_name)!.ad_group_criterion.status = x.status === "ENABLED" || x.status === 2 ? 2 : 3; }) },
    campaignCriteria: { remove: write("remove criterion", (p) => { s.criteria = s.criteria.filter((c) => !p.includes(c.campaign_criterion.resource_name)); }) },
  };
  return { s, customer };
}
