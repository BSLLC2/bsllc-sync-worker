/**
 * OP splitAdGroup: where one ad group mixes two confirmed services, give one of
 * them its own ad group in the same campaign and budget, from its live keywords
 * and the group's own running ad lines. The old keywords stay live until the new
 * group has measured no worse; only then may a second step pause them.
 * Not granted by default (`ad_group_split`). Never for healthcare.
 */
import { enums } from "google-ads-api";
import { ENTITY_STATUS, enumName } from "../google-ads-adapter.js";
import type { PriorValue } from "../../apply-ads-changes.js";
import type { ConfirmedService } from "../service-relevance.js";
import { checkRn, emptyResult, gaqlString, guardPersonChange, items, recentChanges, refuse, requireClient, type OpCtx, type OpResult, type OpsFacts } from "./common.js";
import { pageRefusal, readAds, type LiveAd } from "./create-rsa.js";
import { foldedTokens } from "./service-cover.js";
import { retryRefusal, testRefusal, type Test } from "./change-limits.js";

export const SPLIT_TYPE = "ad_group_split";
export const MIN_KEYWORDS_PER_SERVICE = 2;
export const MAX_SPLIT_KEYWORDS = 10;
/** The service being moved needs enough traffic that the new group can be read. */
export const MIN_SERVICE_CLICKS = 50;
export const RETIRE_MIN_DAYS = 28;
export const RETIRE_MIN_CLICKS = 50;
const WINDOW_DAYS = 30;

export interface Spend { clicks: number; costMicros: number; conversions: number }
export interface GroupKeyword extends Spend { criterionResourceName: string; text: string; matchType: string; cpcBidMicros: number; finalUrls: number }
export interface Group { resourceName: string; campaignId: string; cpcBidMicros: number; keywords: GroupKeyword[] }
export interface SplitItem {
  step: "create" | "retire";
  campaignId: string;
  adGroupResourceName: string;
  service: string;
  name: string;
  keywords: { criterionResourceName: string; text: string; matchType: string; cpcBidMicros: number }[];
  headlines: string[];
  descriptions: string[];
  finalUrl: string;
  /** What those keywords did before the split: what the new group is held against. */
  baseline: Spend;
  newAdGroupResourceName?: string;
  changeKey: string;
  hypothesis: string;
  conditions: Record<string, string | number>;
  test?: Test;
}

/** The one confirmed service whose every word the keyword holds. None, or more than one, is null. */
export function serviceOf(text: string, services: readonly ConfirmedService[]): string | null {
  const have = new Set(foldedTokens(text));
  const hits = services.filter((s) => { const want = foldedTokens(s.name); return want.length > 0 && want.every((w) => have.has(w)); });
  return hits.length === 1 ? hits[0]!.name : null;
}

const total = (rows: readonly Spend[]): Spend => rows.reduce((s, r) => ({ clicks: s.clicks + r.clicks, costMicros: s.costMicros + r.costMicros, conversions: s.conversions + r.conversions }), { clicks: 0, costMicros: 0, conversions: 0 });

export function planSplit(group: Group, ads: readonly LiveAd[], services: readonly ConfirmedService[]): { ok: true; item: SplitItem } | { ok: false; why: string } {
  const no = (why: string) => ({ ok: false as const, why });
  const by = new Map<string, GroupKeyword[]>();
  for (const k of group.keywords) {
    const s = serviceOf(k.text, services);
    if (s) by.set(s, [...(by.get(s) ?? []), k]);
  }
  const mixed = Array.from(by).filter(([, ks]) => ks.length >= MIN_KEYWORDS_PER_SERVICE).map(([service, ks]) => ({ service, ks, sum: total(ks) }));
  if (mixed.length < 2) return no("it does not mix two confirmed services with two or more keywords each");
  mixed.sort((a, b) => a.sum.clicks - b.sum.clicks || a.service.localeCompare(b.service));
  const move = mixed.find((m) => m.sum.clicks >= MIN_SERVICE_CLICKS);
  if (!move) return no(`no service in it has ${MIN_SERVICE_CLICKS} clicks, too few to measure a new group`);
  if (move.ks.length > MAX_SPLIT_KEYWORDS) return no("too many keywords to move in one step");
  if (move.ks.some((k) => k.finalUrls > 0)) return no("a keyword has its own landing page, so a person splits it");
  const running = ads.filter((a) => a.adGroupRn === group.resourceName && a.rsa && a.status === "ENABLED" && a.approved);
  if (running.some((a) => a.pinned)) return no("its ads pin lines to positions, so a person writes the new one");
  const ad = running.find((a) => a.finalUrls.length);
  if (!ad) return no("it has no running approved ad to take lines from");
  const words = new Set(foldedTokens(move.service));
  const about = (line: string) => foldedTokens(line).some((w) => words.has(w));
  const lines = (pick: (a: LiveAd) => string[], max: number) => Array.from(new Set(running.flatMap(pick))).sort((a, b) => Number(about(b)) - Number(about(a))).slice(0, max);
  const headlines = lines((a) => a.headlines, 15), descriptions = lines((a) => a.descriptions, 4);
  if (headlines.length < 3 || descriptions.length < 2) return no("its running ads do not hold three headlines and two descriptions");
  if (!headlines.some(about)) return no("no running headline is about that service");
  const groupId = group.resourceName.split("/").pop()!;
  return { ok: true, item: {
    step: "create", campaignId: group.campaignId, adGroupResourceName: group.resourceName, service: move.service,
    name: `${move.service} (split from ${groupId})`,
    keywords: move.ks.map((k) => ({ criterionResourceName: k.criterionResourceName, text: k.text, matchType: k.matchType, cpcBidMicros: k.cpcBidMicros })),
    headlines, descriptions, finalUrl: ad.finalUrls[0]!, baseline: move.sum,
    changeKey: `split:${group.resourceName}:${move.service}`, hypothesis: `"${move.service}" does better in its own ad group`,
    conditions: { keywords: move.ks.length, clicks: Math.round(move.sum.clicks / 50) * 50 },
    test: { type: "keyword", entities: [group.resourceName, ...move.ks.map((k) => k.criterionResourceName)], adGroups: [group.resourceName],
      monthlySpendCents: Math.round(move.sum.costMicros / 10_000) },
  } };
}

const between = (from: string, to: string) => `segments.date BETWEEN '${from}' AND '${to}'`;
const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** Live Search ad groups with their live keywords over 30 days. THROWS on a failed read. */
export async function readGroups(customer: any, now: Date, only?: string): Promise<Group[]> {
  const rows = await customer.query(`
    SELECT ad_group.resource_name, ad_group.cpc_bid_micros, campaign.id, ad_group_criterion.resource_name, ad_group_criterion.keyword.text,
           ad_group_criterion.keyword.match_type, ad_group_criterion.cpc_bid_micros, ad_group_criterion.final_urls,
           metrics.clicks, metrics.cost_micros, metrics.conversions
      FROM keyword_view
     WHERE ${between(day(now.getTime() - WINDOW_DAYS * 86_400_000), day(now.getTime() - 86_400_000))}
       AND campaign.status = 'ENABLED' AND campaign.advertising_channel_type = 'SEARCH' AND ad_group.status = 'ENABLED'
       AND ad_group_criterion.status = 'ENABLED' AND ad_group_criterion.negative = FALSE
       ${only ? `AND ad_group.resource_name = ${gaqlString(only)}` : ""}`);
  const out = new Map<string, Group>();
  for (const r of rows as any[]) {
    const rn = String(r.ad_group?.resource_name ?? "");
    const k = r.ad_group_criterion;
    if (!rn || !k?.keyword?.text) continue;
    const g = out.get(rn) ?? { resourceName: rn, campaignId: String(r.campaign?.id ?? ""), cpcBidMicros: Number(r.ad_group?.cpc_bid_micros ?? 0), keywords: [] };
    g.keywords.push({
      criterionResourceName: String(k.resource_name), text: String(k.keyword.text), matchType: enumName(enums.KeywordMatchType as any, k.keyword.match_type) ?? "",
      cpcBidMicros: Number(k.cpc_bid_micros ?? 0), finalUrls: (k.final_urls ?? []).length,
      clicks: Number(r.metrics?.clicks ?? 0), costMicros: Number(r.metrics?.cost_micros ?? 0), conversions: Number(r.metrics?.conversions ?? 0),
    });
    out.set(rn, g);
  }
  return Array.from(out.values());
}

/** The new group against what its keywords did before. Unmeasured is never "no worse". */
export function noWorse(fresh: Spend, baseline: Spend): boolean {
  if (fresh.clicks < RETIRE_MIN_CLICKS || !(fresh.conversions > 0)) return false;
  return !(baseline.conversions > 0) || fresh.costMicros / fresh.conversions <= baseline.costMicros / baseline.conversions;
}

export async function readSince(customer: any, adGroup: string, since: string, now: Date): Promise<Spend> {
  const rows = await customer.query(`SELECT ad_group.resource_name, metrics.clicks, metrics.cost_micros, metrics.conversions FROM ad_group
    WHERE ad_group.resource_name = ${gaqlString(adGroup)} AND ${between(since, day(now.getTime() - 86_400_000))}`);
  return total((rows as any[]).map((r) => ({ clicks: Number(r.metrics?.clicks ?? 0), costMicros: Number(r.metrics?.cost_micros ?? 0), conversions: Number(r.metrics?.conversions ?? 0) })));
}

function allowed(facts: OpsFacts): ConfirmedService[] {
  if (!facts.grants?.includes(SPLIT_TYPE)) refuse("splitting an ad group is not granted.");
  if (facts.healthcare !== false) refuse("this client is healthcare, or that is not recorded.");
  if (!facts.services?.length) refuse("the confirmed services could not be read.");
  return [...facts.services!];
}

export async function applySplitAdGroup(ctx: OpCtx, body: unknown): Promise<OpResult> {
  const facts = requireClient(ctx.facts);
  const services = allowed(facts);
  const i = items<SplitItem>(body, 1, "ad group split")[0]!;
  const old = checkRn(i.adGroupResourceName, ctx.customerId, "adGroups");
  return i.step === "retire" ? retire(ctx, facts, i, old) : create(ctx, facts, services, i, old);
}

async function create(ctx: OpCtx, facts: OpsFacts, services: ConfirmedService[], i: SplitItem, old: string): Promise<OpResult> {
  const group = (await readGroups(ctx.customer, facts.now, old))[0];
  if (!group) refuse("the ad group is no longer live.");
  // Worked out again from the live account: what the finding says is only a proposal.
  const plan = planSplit(group!, await readAds(ctx.customer), services);
  if (!plan.ok) refuse(`${plan.why}.`);
  const p = (plan as { item: SplitItem }).item;
  const same = (a: string[], b: string[]) => a.length === b.length && a.every((x) => b.includes(x));
  if (p.service !== i.service || !same(p.keywords.map((k) => k.text), i.keywords.map((k) => k.text))) refuse("the ad group has changed since this was worked out.");
  const page = pageRefusal(p.finalUrl, facts.pages, facts.now);
  if (page) refuse(`${page}.`);
  const why = testRefusal(p.test!, facts.openTests ?? null, facts.approvedMonthlyCents ?? null, facts.healthcare, facts.outcomesUnlike)
    ?? retryRefusal({ changeKey: p.changeKey, hypothesis: p.hypothesis, conditions: p.conditions }, facts.losses ?? null);
  if (why) refuse(`${why}.`);
  const named = () => ctx.customer.query(`SELECT ad_group.resource_name FROM ad_group
    WHERE ad_group.name = ${gaqlString(p.name)} AND campaign.id = ${Number(p.campaignId)} AND ad_group.status != 'REMOVED'`);
  if ((await named()).length) refuse("that ad group already exists.");
  // The group's own negatives go with it, or the new one would match searches the old one blocks.
  const others = await ctx.customer.query(`SELECT ad_group_criterion.keyword.text, ad_group_criterion.keyword.match_type, ad_group_criterion.type, ad_group_criterion.negative
    FROM ad_group_criterion WHERE ad_group.resource_name = ${gaqlString(old)} AND ad_group_criterion.status != 'REMOVED'`);
  if ((others as any[]).some((r) => enumName(enums.CriterionType as any, r.ad_group_criterion?.type) !== "KEYWORD")) {
    refuse("the ad group has targeting of its own besides keywords, so a person splits it.");
  }
  const negatives = (others as any[]).filter((r) => r.ad_group_criterion?.negative === true);

  const temp = `customers/${ctx.customerId}/adGroups/-1`;
  const ops = [
    { entity: "ad_group", operation: "create", resource: { resource_name: temp, campaign: `customers/${ctx.customerId}/campaigns/${Number(p.campaignId)}`,
      name: p.name, status: "ENABLED", type: "SEARCH_STANDARD", ...(group!.cpcBidMicros > 0 ? { cpc_bid_micros: group!.cpcBidMicros } : {}) } },
    ...p.keywords.map((k) => ({ entity: "ad_group_criterion", operation: "create", resource: { ad_group: temp, status: "ENABLED",
      keyword: { text: k.text, match_type: k.matchType }, ...(k.cpcBidMicros > 0 ? { cpc_bid_micros: k.cpcBidMicros } : {}) } })),
    ...negatives.map((r) => ({ entity: "ad_group_criterion", operation: "create", resource: { ad_group: temp, negative: true,
      keyword: { text: r.ad_group_criterion.keyword.text, match_type: r.ad_group_criterion.keyword.match_type } } })),
    { entity: "ad_group_ad", operation: "create", resource: { ad_group: temp, status: "ENABLED", ad: { final_urls: [p.finalUrl],
      responsive_search_ad: { headlines: p.headlines.map((text) => ({ text })), descriptions: p.descriptions.map((text) => ({ text })) } } } },
  ];
  await ctx.customer.mutateResources(ops, { validate_only: true });
  ctx.say(`  ✅ new ad group "${p.name}" with ${p.keywords.length} keywords and one ad — validated`);
  const out = emptyResult();
  if (!ctx.apply) return out;
  await ctx.customer.mutateResources(ops);
  const made = (await named())[0]?.ad_group?.resource_name;
  if (!made) refuse("the new ad group was sent but could not be read back. Check the account.");
  ctx.say("     APPLIED and read back");
  out.priorValues = [{ kind: "ad_group_created", resourceName: String(made), campaignId: p.campaignId, name: p.name, oldAdGroup: old, oldCriteria: p.keywords.map((k) => k.criterionResourceName) }];
  out.rollback = [`new ad group "${p.name}": remove ${made}`];
  out.results = [{ op: "splitAdGroup", detail: { created: made } }];
  return out;
}

async function retire(ctx: OpCtx, facts: OpsFacts, i: SplitItem, old: string): Promise<OpResult> {
  const record = facts.splits?.find((s) => s.newAdGroup === i.newAdGroupResourceName && s.item.adGroupResourceName === old);
  if (!record) refuse("there is no applied record of that split.");
  if (facts.now.getTime() - Date.parse(record!.appliedAt) < RETIRE_MIN_DAYS * 86_400_000) refuse(`the new ad group has not run ${RETIRE_MIN_DAYS} days.`);
  const live = await ctx.customer.query(`SELECT ad_group.resource_name, ad_group.status FROM ad_group WHERE ad_group.resource_name = ${gaqlString(record!.newAdGroup)}`);
  if (enumName(ENTITY_STATUS, live[0]?.ad_group?.status) !== "ENABLED") refuse("the new ad group is not live.");
  if (!noWorse(await readSince(ctx.customer, record!.newAdGroup, record!.appliedAt.slice(0, 10), facts.now), record!.item.baseline)) {
    refuse("the new ad group has not measured no worse than the keywords did before.");
  }
  const events = await recentChanges(ctx.customer, facts.now);
  const payload: any[] = [];
  const priors: PriorValue[] = [];
  for (const k of record!.item.keywords) {
    const rn = checkRn(k.criterionResourceName, ctx.customerId, "adGroupCriteria");
    const row = await ctx.customer.query(`SELECT ad_group_criterion.resource_name, ad_group_criterion.status FROM ad_group_criterion WHERE ad_group_criterion.resource_name = ${gaqlString(rn)}`);
    if (enumName(ENTITY_STATUS, row[0]?.ad_group_criterion?.status) !== "ENABLED") continue;
    guardPersonChange(facts, events, rn, "status", `"${k.text}"`);
    payload.push({ resource_name: rn, status: enums.AdGroupCriterionStatus.PAUSED });
    priors.push({ kind: "entity_status", entity: "keyword", label: k.text, resourceName: rn, from: "ENABLED", to: "PAUSED" });
  }
  if (!payload.length) refuse("none of the old keywords is still live.");
  await ctx.customer.adGroupCriteria.update(payload, { validate_only: true });
  ctx.say(`  ✅ pause ${payload.length} old keyword(s) now served by the new ad group — validated`);
  const out = emptyResult();
  if (!ctx.apply) return out;
  await ctx.customer.adGroupCriteria.update(payload);
  ctx.say("     APPLIED");
  out.priorValues = priors;
  out.rollback = priors.map((p) => `keyword ${(p as { label: string }).label}: enable`);
  out.results = [{ op: "splitAdGroup", detail: { paused: payload.length } }];
  return out;
}

/** Removes the new group, which puts the account back as it was. Left alone where a person touched it. */
export async function undoSplitAdGroup(ctx: OpCtx, pv: Extract<PriorValue, { kind: "ad_group_created" }>): Promise<string | null> {
  const status = async (table: "ad_group" | "ad_group_criterion", rn: string) => enumName(ENTITY_STATUS,
    (await ctx.customer.query(`SELECT ${table}.resource_name, ${table}.status FROM ${table} WHERE ${table}.resource_name = ${gaqlString(rn)}`))[0]?.[table]?.status);
  const now = await status("ad_group", pv.resourceName);
  if (now === "REMOVED") return null;
  for (const rn of pv.oldCriteria) {
    if (await status("ad_group_criterion", rn) !== "ENABLED") return "an old keyword is paused or gone, so removing the new ad group would leave the service unserved. Undo that first.";
  }
  const events = await recentChanges(ctx.customer, new Date());
  if (!events) return "the change history could not be read, so a person may have edited the new ad group. It was left.";
  const id = pv.resourceName.split("/").pop()!;
  const ours = (rn: string | null) => !!rn && (rn === pv.resourceName || rn.includes(`/adGroupCriteria/${id}~`) || rn.includes(`/adGroupAds/${id}~`));
  if (events.some((e) => e.actorKind !== "api" && ours(e.changeResourceName))) return "a person changed the new ad group, so it was left as it is.";
  await ctx.customer.adGroups.remove([pv.resourceName], { validate_only: true });
  if (!ctx.apply) return null;
  await ctx.customer.adGroups.remove([pv.resourceName]);
  const after = await status("ad_group", pv.resourceName);
  return after === "ENABLED" || after === "PAUSED" ? "the removal was sent but the read-back did not confirm it." : null;
}
