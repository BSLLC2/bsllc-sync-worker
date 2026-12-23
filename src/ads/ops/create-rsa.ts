/**
 * OP `createRsa`: one more responsive search ad ALONGSIDE what an ad group runs.
 * Nothing is edited or removed. Copy passes ad-copy.ts against the account's own
 * running ads and the confirmed services, read just before the write; healthcare
 * is always refused. Undo pauses the ad created.
 */
import { ENTITY_STATUS, enumName } from "../google-ads-adapter.js";
import { validateAdCopy, type CopyFacts } from "./ad-copy.js";
import { checkRn, emptyResult, gaqlString, items, refuse, requireClient, type OpCtx, type OpResult } from "./common.js";
import type { PriorValue } from "../../apply-ads-changes.js";

export const MAX_RSA_ITEMS = 3;
/** The platform serves at most three enabled responsive search ads per ad group. */
export const MAX_RSAS_PER_GROUP = 3;

export interface RsaItem {
  adGroupResourceName: string;
  headlines: string[];
  descriptions: string[];
  finalUrl: string;
  reason: string;
}

const isRsa = (t: unknown) => t === "RESPONSIVE_SEARCH_AD" || String(t) === "15";
const APPROVED = new Set(["4", "5", "APPROVED", "APPROVED_LIMITED"]);
const texts = (a: any) => (Array.isArray(a) ? a.map((x: any) => String(x?.text ?? "")).filter(Boolean) : []);

export interface LiveAd {
  adGroupRn: string; resourceName: string; status: string | null; rsa: boolean; approved: boolean;
  finalUrls: string[]; headlines: string[]; descriptions: string[];
}

/** Every ad on the account that is not removed. */
export async function readAds(customer: any): Promise<LiveAd[]> {
  const rows = await customer.query(`
    SELECT ad_group.resource_name, ad_group_ad.resource_name, ad_group_ad.status, ad_group_ad.ad.type,
           ad_group_ad.ad.final_urls, ad_group_ad.policy_summary.approval_status,
           ad_group_ad.ad.responsive_search_ad.headlines, ad_group_ad.ad.responsive_search_ad.descriptions
      FROM ad_group_ad
     WHERE ad_group_ad.status != 'REMOVED'`);
  return rows.map((r: any): LiveAd => ({
    adGroupRn: String(r.ad_group?.resource_name ?? ""),
    resourceName: String(r.ad_group_ad?.resource_name ?? ""),
    status: enumName(ENTITY_STATUS, r.ad_group_ad?.status),
    rsa: isRsa(r.ad_group_ad?.ad?.type),
    approved: APPROVED.has(String(r.ad_group_ad?.policy_summary?.approval_status)),
    finalUrls: (r.ad_group_ad?.ad?.final_urls ?? []).map(String) as string[],
    headlines: texts(r.ad_group_ad?.ad?.responsive_search_ad?.headlines),
    descriptions: texts(r.ad_group_ad?.ad?.responsive_search_ad?.descriptions),
  }));
}

/** Lines that are running and approved. A paused or disapproved ad proves nothing. */
export const runningTexts = (ads: readonly LiveAd[]) =>
  ads.filter((a) => a.status === "ENABLED" && a.approved).flatMap((a) => [...a.headlines, ...a.descriptions]);

export async function applyCreateRsa(ctx: OpCtx, body: unknown): Promise<OpResult> {
  const facts = requireClient(ctx.facts);
  const list = items<RsaItem>(body, MAX_RSA_ITEMS, "new ad");
  const ads = await readAds(ctx.customer);
  const copyFacts: CopyFacts = {
    healthcare: facts.healthcare, adTexts: runningTexts(ads),
    services: (facts.services ?? []).map((s) => s.name), competitorNames: facts.competitorNames,
  };
  const payload: any[] = [];
  const seen = new Set<string>();
  for (const i of list) {
    const group = checkRn(i.adGroupResourceName, ctx.customerId, "adGroups");
    if (seen.has(group)) refuse("one new ad per ad group.");
    seen.add(group);
    const problems = validateAdCopy(i, copyFacts);
    if (problems.length) refuse(`the copy is not supported: ${problems.slice(0, 3).join("; ")}.`);
    const g = await ctx.customer.query(`
      SELECT ad_group.resource_name, ad_group.status, campaign.status
        FROM ad_group WHERE ad_group.resource_name = ${gaqlString(group)}`);
    if (!g.length || [g[0].ad_group?.status, g[0].campaign?.status].some((s) => enumName(ENTITY_STATUS, s) !== "ENABLED")) refuse("the ad group is not live.");
    const own = ads.filter((a: LiveAd) => a.adGroupRn === group);
    if (own.filter((a: LiveAd) => a.rsa && a.status === "ENABLED").length >= MAX_RSAS_PER_GROUP) refuse(`the ad group already runs ${MAX_RSAS_PER_GROUP} responsive search ads.`);
    if (!own.some((a: LiveAd) => a.finalUrls.includes(i.finalUrl))) refuse("the final URL is not one this ad group already uses.");
    if (ctx.brokenUrls?.some((b) => i.finalUrl.startsWith(b))) refuse("the final URL is on the broken-URL list.");
    const same = (a: string[], b: string[]) => a.length === b.length && a.every((x) => b.includes(x));
    if (own.some((a: LiveAd) => same(a.headlines, i.headlines) && same(a.descriptions, i.descriptions))) refuse("the ad group already has this exact ad.");
    payload.push({
      ad_group: group, status: "ENABLED",
      ad: {
        final_urls: [i.finalUrl],
        responsive_search_ad: { headlines: i.headlines.map((text) => ({ text })), descriptions: i.descriptions.map((text) => ({ text })) },
      },
    });
  }

  await ctx.customer.adGroupAds.create(payload, { validate_only: true });
  ctx.say(`  ✅ ${payload.length} new responsive search ad(s) — validated`);
  const out = emptyResult();
  if (!ctx.apply) return out;
  const res: any = await ctx.customer.adGroupAds.create(payload);
  const names: string[] = (res?.results ?? []).map((r: any) => r.resource_name).filter(Boolean);
  if (names.length) {
    out.priorValues = [{ kind: "ads_created", resourceNames: names }];
    out.rollback = names.map((n) => `new ad: pause ${n}`);
    out.results = [{ op: "createRsa", detail: res }];
    const after = await readAds(ctx.customer).catch(() => [] as LiveAd[]);
    ctx.say(names.every((n) => after.some((a: LiveAd) => a.resourceName === n)) ? "     APPLIED and read back" : "     APPLIED, but the read-back did not find the new ad");
  }
  return out;
}

export async function undoCreateRsa(ctx: OpCtx, pv: Extract<PriorValue, { kind: "ads_created" }>): Promise<string | null> {
  const payload = pv.resourceNames.map((resource_name) => ({ resource_name, status: "PAUSED" }));
  await ctx.customer.adGroupAds.update(payload, { validate_only: true });
  if (ctx.apply) await ctx.customer.adGroupAds.update(payload);
  return null;
}
