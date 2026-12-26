/**
 * OP audiences: watch Google's own in-market lists that match a confirmed
 * service, on a Search campaign aimed only at served places. Observation changes
 * neither who sees an ad nor what is bid. A bid change comes later, only where
 * observation shows a difference beyond luck, as a bounded test.
 * No customer lists, no remarketing, no personal data. Not granted by default
 * (`audience`). Refused for healthcare or where that is not recorded.
 */
import { enums } from "google-ads-api";
import { ENTITY_STATUS, enumName } from "../google-ads-adapter.js";
import type { PriorValue } from "../../apply-ads-changes.js";
import type { ConfirmedService } from "../service-relevance.js";
import { checkRn, emptyResult, gaqlString, items, recentChanges, refuse, requireClient, personEdited, type OpCtx, type OpResult, type OpsFacts } from "./common.js";
import { MANUAL_BID_STRATEGIES } from "./keyword-bids.js";
import { foldedTokens } from "./service-cover.js";
import { targetedPlaces } from "./targeted-places.js";
import { retryRefusal, testRefusal, type Test } from "./change-limits.js";

export const AUDIENCE_TYPE = "audience";
export const MAX_AUDIENCES = 3;
export const OBSERVE_DAYS = 28;
export const MIN_SEGMENT_CLICKS = 100;
export const BID_STEP = 0.15;
/** Two-sided 5% shared across the most lists watched at once (Bonferroni). */
export const MIN_Z = 2.394;
const GENERIC = new Set(["service", "services", "equipment", "supplies", "products"].flatMap(foldedTokens));

export interface Interest { resourceName: string; name: string }
export interface AudienceItem {
  step: "observe" | "bid";
  campaignResourceName: string;
  campaignName: string;
  /** Observe: the lists to add. */
  interests?: Interest[];
  /** Bid: the watched list and its modifier. 1 = none set. */
  criterionResourceName?: string;
  from?: number;
  to?: number;
  changeKey?: string;
  hypothesis?: string;
  conditions?: Record<string, string | number>;
  test?: Test;
}

/** In-market lists whose own words are all words of a confirmed service. */
export function matchInterests(interests: readonly Interest[], services: readonly ConfirmedService[]): Interest[] {
  const offered = services.map((s) => new Set(foldedTokens(s.name)));
  return interests.filter((i) => {
    const words = foldedTokens(i.name.split("/").pop() ?? "").filter((w) => !GENERIC.has(w));
    return words.length > 0 && offered.some((s) => words.every((w) => s.has(w)));
  }).slice(0, MAX_AUDIENCES);
}

/** Every place the campaign is aimed at is one the client serves. No places aimed at = anywhere, so refused. */
export function marketRefusal(places: readonly string[], serviceArea: string | null | undefined): string | null {
  if (!serviceArea?.trim()) return "the area the client serves is not recorded";
  if (!places.length) return "the campaign is not limited to any place";
  const area = ` ${serviceArea.toLowerCase().replace(/[^a-z0-9]+/g, " ")} `;
  const outside = places.filter((p) => !area.includes(` ${p.split(",")[0]!.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim()} `));
  return outside.length ? "the campaign is aimed at a place not recorded as served" : null;
}

export interface Counts { clicks: number; conversions: number }
/** +1 clearly converts better than the rest of the campaign, -1 clearly worse, 0 could be luck or too little. */
export function beyondLuck(segment: Counts, campaign: Counts): 1 | -1 | 0 {
  const rest = { clicks: campaign.clicks - segment.clicks, conversions: campaign.conversions - segment.conversions };
  if (segment.clicks < MIN_SEGMENT_CLICKS || rest.clicks < MIN_SEGMENT_CLICKS) return 0;
  const a = segment.conversions / segment.clicks, b = rest.conversions / rest.clicks;
  const pooled = campaign.conversions / campaign.clicks;
  const se = Math.sqrt(pooled * (1 - pooled) * (1 / segment.clicks + 1 / rest.clicks));
  if (!(se > 0)) return 0;
  const z = (a - b) / se;
  return z >= MIN_Z ? 1 : z <= -MIN_Z ? -1 : 0;
}

const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const AUDIENCE_CRITERIA = ["USER_LIST", "USER_INTEREST", "CUSTOM_AUDIENCE", "COMBINED_AUDIENCE", "AUDIENCE", "CUSTOM_AFFINITY"];

/** Google's in-market lists. THROWS on a failed read. */
export async function readInterests(customer: any): Promise<Interest[]> {
  const rows = await customer.query(`SELECT user_interest.resource_name, user_interest.name, user_interest.taxonomy_type
    FROM user_interest WHERE user_interest.taxonomy_type = 'IN_MARKET'`);
  return (rows as any[]).filter((r) => enumName(enums.UserInterestTaxonomyType as any, r.user_interest?.taxonomy_type) === "IN_MARKET")
    .map((r) => ({ resourceName: String(r.user_interest.resource_name), name: String(r.user_interest.name) }));
}

async function readCampaign(customer: any, rn: string) {
  const row = (await customer.query(`SELECT campaign.resource_name, campaign.id, campaign.status, campaign.advertising_channel_type,
      campaign.bidding_strategy_type, campaign.targeting_setting.target_restrictions, campaign_budget.amount_micros
    FROM campaign WHERE campaign.resource_name = ${gaqlString(rn)}`))[0];
  if (!row || enumName(ENTITY_STATUS, row.campaign?.status) !== "ENABLED"
    || enumName(enums.AdvertisingChannelType as any, row.campaign?.advertising_channel_type) !== "SEARCH") refuse("the campaign is not a live Search campaign.");
  return row;
}

const audienceRows = async (customer: any, campaignId: string | number) => ((await customer.query(`
  SELECT campaign_criterion.resource_name, campaign_criterion.type, campaign_criterion.user_interest.user_interest_category,
         campaign_criterion.bid_modifier, campaign.id
    FROM campaign_criterion WHERE campaign.id = ${Number(campaignId)}`)) as any[])
  .filter((r) => AUDIENCE_CRITERIA.includes(enumName(enums.CriterionType as any, r.campaign_criterion?.type) ?? "AUDIENCE"));

const isAudience = (r: any) => enumName(enums.TargetingDimension as any, r.targeting_dimension) === "AUDIENCE";

function allowed(facts: OpsFacts): ConfirmedService[] {
  if (!facts.grants?.includes(AUDIENCE_TYPE)) refuse("audience work is not granted.");
  if (facts.healthcare !== false) refuse("this client is healthcare, or that is not recorded: no audiences.");
  if (!facts.services?.length) refuse("the confirmed services could not be read.");
  return [...facts.services!];
}

export async function applyAudiences(ctx: OpCtx, body: unknown): Promise<OpResult> {
  const facts = requireClient(ctx.facts);
  const services = allowed(facts);
  const i = items<AudienceItem>(body, 1, "audience change")[0]!;
  const rn = checkRn(i.campaignResourceName, ctx.customerId, "campaigns");
  const row = await readCampaign(ctx.customer, rn);
  return i.step === "bid" ? bid(ctx, facts, i, rn, row) : observe(ctx, facts, services, i, rn, row);
}

async function observe(ctx: OpCtx, facts: OpsFacts, services: ConfirmedService[], i: AudienceItem, rn: string, row: any): Promise<OpResult> {
  const campaignId = row.campaign.id;
  const market = marketRefusal(await targetedPlaces(ctx.customer, String(campaignId)), facts.serviceArea);
  if (market) refuse(`${market}.`);
  // Only what the platform itself lists as in-market and what matches a service: a customer or remarketing list can never pass.
  const real = matchInterests(await readInterests(ctx.customer), services);
  const wanted = i.interests ?? [];
  if (!wanted.length || wanted.some((w) => !real.some((r) => r.resourceName === w.resourceName))) refuse("that is not an in-market list matching a confirmed service.");
  const held = await audienceRows(ctx.customer, campaignId);
  const restrictions: any[] = row.campaign.targeting_setting?.target_restrictions ?? [];
  if (held.length && restrictions.find(isAudience)?.bid_only !== true) refuse("the campaign already narrows its reach by audience, so it is left alone.");
  const have = new Set(held.map((r) => String(r.campaign_criterion?.user_interest?.user_interest_category ?? "")));
  const add = wanted.filter((w) => !have.has(w.resourceName));
  if (!add.length) refuse("those lists are already watched.");
  if (held.length + add.length > MAX_AUDIENCES) refuse(`at most ${MAX_AUDIENCES} lists are watched on a campaign.`);

  const ops = [
    { entity: "campaign", operation: "update", resource: { resource_name: rn, targeting_setting: {
      target_restrictions: [...restrictions.filter((r) => !isAudience(r)), { targeting_dimension: enums.TargetingDimension.AUDIENCE, bid_only: true }] } } },
    ...add.map((w) => ({ entity: "campaign_criterion", operation: "create", resource: { campaign: rn, user_interest: { user_interest_category: w.resourceName } } })),
  ];
  await ctx.customer.mutateResources(ops, { validate_only: true });
  ctx.say(`  ✅ watch ${add.length} in-market list(s), no change to reach or bids — validated`);
  const out = emptyResult();
  if (!ctx.apply) return out;
  await ctx.customer.mutateResources(ops);
  const made = (await audienceRows(ctx.customer, campaignId))
    .filter((r) => add.some((w) => w.resourceName === r.campaign_criterion?.user_interest?.user_interest_category))
    .map((r) => String(r.campaign_criterion.resource_name));
  if (made.length !== add.length) ctx.say("     APPLIED, but the read-back did not confirm every list");
  else ctx.say("     APPLIED and read back");
  out.priorValues = [{ kind: "audiences_observed", campaign: rn, resourceNames: made, priorRestrictions: restrictions }];
  out.rollback = made.map((m) => `audience: remove ${m}`);
  out.results = [{ op: "audiences", detail: { watched: made.length } }];
  return out;
}

/** The list's own results and the whole campaign's, since `since`. THROWS on a failed read. */
export async function readSegment(customer: any, campaignId: string | number, criterion: string, since: string, now: Date) {
  const range = `segments.date BETWEEN '${since}' AND '${day(now.getTime() - 86_400_000)}'`;
  const sum = (rows: any[]) => rows.reduce((s, r) => ({ clicks: s.clicks + Number(r.metrics?.clicks ?? 0), conversions: s.conversions + Number(r.metrics?.conversions ?? 0),
    costMicros: s.costMicros + Number(r.metrics?.cost_micros ?? 0) }), { clicks: 0, conversions: 0, costMicros: 0 });
  const id = criterion.split("~").pop()!;
  const segment = sum(await customer.query(`SELECT campaign_criterion.criterion_id, metrics.clicks, metrics.conversions, metrics.cost_micros
    FROM campaign_audience_view WHERE campaign.id = ${Number(campaignId)} AND campaign_criterion.criterion_id = ${Number(id)} AND ${range}`));
  const campaign = sum(await customer.query(`SELECT campaign.id, metrics.clicks, metrics.conversions, metrics.cost_micros FROM campaign WHERE campaign.id = ${Number(campaignId)} AND ${range}`));
  return { segment, campaign };
}

/** The test one watched list supports, or why none. */
export function planBid(c: { campaignResourceName: string; campaignName: string; criterionResourceName: string; current: number; segment: Counts & { costMicros: number }; campaign: Counts; days: number }):
  { ok: true; item: AudienceItem } | { ok: false; why: string } {
  if (c.days < OBSERVE_DAYS) return { ok: false, why: `it has not been watched ${OBSERVE_DAYS} days` };
  const direction = beyondLuck(c.segment, c.campaign);
  if (!direction) return { ok: false, why: "the difference could be luck, or there is too little to tell" };
  if (c.current !== 1) return { ok: false, why: "a bid change is already set on it" };
  const to = Math.round((1 + direction * BID_STEP) * 100) / 100;
  return { ok: true, item: {
    step: "bid", campaignResourceName: c.campaignResourceName, campaignName: c.campaignName, criterionResourceName: c.criterionResourceName, from: 1, to,
    changeKey: `audience_bid:${c.criterionResourceName}:${direction}`, hypothesis: `this audience converts ${direction > 0 ? "better" : "worse"} than the rest`,
    conditions: { clicks: Math.round(c.segment.clicks / 100) * 100 },
    test: { type: "audience", entities: [c.criterionResourceName], adGroups: [], monthlySpendCents: Math.round((c.segment.costMicros / c.days) * 30.4 / 10_000) },
  } };
}

async function bid(ctx: OpCtx, facts: OpsFacts, i: AudienceItem, rn: string, row: any): Promise<OpResult> {
  const record = facts.observed?.find((o) => o.campaignResourceName === rn && o.resourceNames.includes(String(i.criterionResourceName)));
  if (!record) refuse("there is no applied record of watching that list.");
  if (!MANUAL_BID_STRATEGIES.has(enumName(enums.BiddingStrategyType as any, row.campaign.bidding_strategy_type) ?? "")) refuse("the campaign's bidding sets bids itself and ignores an audience change.");
  const held = (await audienceRows(ctx.customer, row.campaign.id)).find((r) => r.campaign_criterion.resource_name === i.criterionResourceName);
  if (!held) refuse("the list is no longer on the campaign.");
  const { segment, campaign } = await readSegment(ctx.customer, row.campaign.id, String(i.criterionResourceName), record!.appliedAt.slice(0, 10), facts.now);
  const plan = planBid({ campaignResourceName: rn, campaignName: i.campaignName, criterionResourceName: String(i.criterionResourceName),
    current: Number(held!.campaign_criterion.bid_modifier || 1), segment, campaign, days: Math.floor((facts.now.getTime() - Date.parse(record!.appliedAt)) / 86_400_000) });
  if (!plan.ok) refuse(`${plan.why}.`);
  const p = (plan as { item: AudienceItem }).item;
  if (p.to !== i.to) refuse("what was observed no longer supports that change.");
  if (p.to! > 1 && facts.overPace !== false) refuse("the month is over pace, or its pace could not be read.");
  const why = testRefusal(p.test!, facts.openTests ?? null, facts.approvedMonthlyCents ?? null, facts.healthcare, facts.outcomesUnlike)
    ?? retryRefusal({ changeKey: p.changeKey!, hypothesis: p.hypothesis!, conditions: p.conditions! }, facts.losses ?? null);
  if (why) refuse(`${why}.`);
  const ops = [{ entity: "campaign_criterion", operation: "update", resource: { resource_name: i.criterionResourceName, bid_modifier: p.to } }];
  await ctx.customer.mutateResources(ops, { validate_only: true });
  ctx.say(`  ✅ audience bid ${p.to! > 1 ? "up" : "down"} ${BID_STEP * 100}% — validated`);
  const out = emptyResult();
  if (!ctx.apply) return out;
  await ctx.customer.mutateResources(ops);
  ctx.say("     APPLIED");
  out.priorValues = [{ kind: "audience_bid", resourceName: String(i.criterionResourceName), campaign: rn, prior: null, next: p.to! }];
  out.rollback = [`audience bid: clear on ${i.criterionResourceName}`];
  out.results = [{ op: "audiences", detail: { modifier: p.to } }];
  return out;
}

const criterion = async (customer: any, rn: string) => (await customer.query(`SELECT campaign_criterion.resource_name, campaign_criterion.bid_modifier
  FROM campaign_criterion WHERE campaign_criterion.resource_name = ${gaqlString(rn)}`))[0]?.campaign_criterion ?? null;

export async function undoAudiences(ctx: OpCtx, pv: Extract<PriorValue, { kind: "audiences_observed" | "audience_bid" }>): Promise<string | null> {
  const names = pv.kind === "audience_bid" ? [pv.resourceName] : pv.resourceNames;
  const events = await recentChanges(ctx.customer, new Date());
  if (!events) return "the change history could not be read, so a person may have edited it. It was left.";
  if (names.some((n) => personEdited(events, n))) return "a person changed it, so it was left as it is.";
  if (pv.kind === "audience_bid") {
    const now = await criterion(ctx.customer, pv.resourceName);
    if (!now || Math.abs(Number(now.bid_modifier || 1) - pv.next) > 1e-6) return "the audience bid is no longer what was set, so it was left.";
    const ops = [{ entity: "campaign_criterion", operation: "update", resource: { resource_name: pv.resourceName, bid_modifier: pv.prior } }];
    await ctx.customer.mutateResources(ops, { validate_only: true });
    if (!ctx.apply) return null;
    await ctx.customer.mutateResources(ops);
    const after = await criterion(ctx.customer, pv.resourceName);
    return Math.abs(Number(after?.bid_modifier || 1) - (pv.prior ?? 1)) > 1e-6 ? "the undo was sent but the read-back did not confirm it." : null;
  }
  const still: string[] = [];
  for (const n of names) {
    const now = await criterion(ctx.customer, n);
    // A later bid test on it is undone first.
    if (now && Number(now.bid_modifier || 1) !== 1) return "a bid change sits on a watched list. Undo that first.";
    if (now) still.push(n);
  }
  const restore = [{ entity: "campaign", operation: "update", resource: { resource_name: pv.campaign, targeting_setting: { target_restrictions: pv.priorRestrictions } } }];
  if (still.length) await ctx.customer.campaignCriteria.remove(still, { validate_only: true });
  if (!ctx.apply) return null;
  if (still.length) await ctx.customer.campaignCriteria.remove(still);
  await ctx.customer.mutateResources(restore);
  for (const n of still) if (await criterion(ctx.customer, n)) return "the removal was sent but the read-back did not confirm it.";
  return null;
}
