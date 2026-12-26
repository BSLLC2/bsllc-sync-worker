/**
 * OP `keywordBids`: a keyword's max CPC bid. Manual and enhanced CPC only.
 *
 * An increase of 20% or more needs the permission marker. It is measured against
 * the LOWER of the live bid and the bid 29 days ago, so small steps cannot add
 * up to a large one. Where the earlier bid cannot be established, no increase.
 */
import { BIDDING_STRATEGY_TYPE, ENTITY_STATUS, enumName } from "../google-ads-adapter.js";
import type { CapturedChange } from "../change-history.js";
import {
  PERMISSION_RATIO, changesTo, checkRn, emptyResult, fieldOf, gaqlString, guardPersonChange, items, permitted,
  recentChanges, refuse, requireClient, type OpCtx, type OpResult, type Permission,
} from "./common.js";
import { anchorValue } from "./applied-record.js";
import type { PriorValue } from "../../apply-ads-changes.js";

export const MANUAL_BID_STRATEGIES = new Set(["MANUAL_CPC", "ENHANCED_CPC"]);
export const MAX_BID_FACTOR = 2;
export const MAX_BID_ITEMS = 20;
/** The account stores bids in billing units; a cent of tolerance. */
const TOL = 10_000;

export interface KeywordBidItem {
  resourceName: string;
  keyword: string;
  /** The effective bid the finding was computed from. */
  fromBidMicros: number;
  newBidMicros: number;
  reason: string;
  increasePermission?: Permission | null;
}

export async function liveKeyword(customer: any, rn: string): Promise<any> {
  const rows = await customer.query(`
    SELECT ad_group_criterion.resource_name, ad_group_criterion.keyword.text, ad_group_criterion.status,
           ad_group_criterion.negative, ad_group_criterion.cpc_bid_micros, ad_group.resource_name,
           ad_group.status, ad_group.cpc_bid_micros, campaign.status, campaign.bidding_strategy_type
      FROM ad_group_criterion
     WHERE ad_group_criterion.resource_name = ${gaqlString(rn)}`);
  return rows[0] ?? null;
}

const own = (r: any) => Number(r.ad_group_criterion?.cpc_bid_micros ?? 0);
const group = (r: any) => Number(r.ad_group?.cpc_bid_micros ?? 0);

/** The bid 29 days ago, or the oldest the history shows. Null = cannot be known:
 *  a change whose old figure is missing is never filled in from somewhere else. */
export function baselineBid(events: readonly CapturedChange[], rn: string, adGroupRn: string, ownNow: number, groupNow: number): number | null {
  const first = changesTo(events, rn, "cpc_bid_micros").find((e) => e.operation === "UPDATE" || e.operation === "CREATE");
  if (first) {
    return Number((first.operation === "CREATE"
      ? fieldOf(first.newResourceJson, "ad_group_criterion.cpc_bid_micros")
      : fieldOf(first.oldResourceJson, "ad_group_criterion.cpc_bid_micros")) ?? 0) || null;
  }
  if (ownNow > 0) return ownNow;
  const group = changesTo(events, adGroupRn, "cpc_bid_micros").find((e) => e.operation === "UPDATE");
  return (group ? Number(fieldOf(group.oldResourceJson, "ad_group.cpc_bid_micros") ?? 0) : groupNow) || null;
}

export async function applyKeywordBids(ctx: OpCtx, body: unknown): Promise<OpResult> {
  const facts = requireClient(ctx.facts);
  if (facts.automation && facts.outcomesUnlike) refuse("this client's results are of unlike kinds, so no bid is moved on cost per conversion without a person.");
  const list = items<KeywordBidItem>(body, MAX_BID_ITEMS, "keyword bid");
  const events = await recentChanges(ctx.customer, facts.now);
  const payload: { resource_name: string; cpc_bid_micros: number }[] = [];
  const prior: Extract<PriorValue, { kind: "keyword_bid" }>[] = [];
  const seen = new Set<string>();

  for (const b of list) {
    const rn = checkRn(b.resourceName, ctx.customerId, "adGroupCriteria");
    if (seen.has(rn)) refuse(`"${b.keyword}" appears twice.`);
    seen.add(rn);
    const next = b.newBidMicros, from = b.fromBidMicros;
    if (!Number.isInteger(next) || next <= 0 || next % TOL !== 0) refuse(`the new bid for "${b.keyword}" is not a positive whole number of cents.`);
    const r = await liveKeyword(ctx.customer, rn);
    if (!r || r.ad_group_criterion?.negative) refuse(`"${b.keyword}" is not a keyword on this account.`);
    if ([r.ad_group_criterion?.status, r.ad_group?.status, r.campaign?.status].some((s) => enumName(ENTITY_STATUS, s) !== "ENABLED")) {
      refuse(`"${b.keyword}" is not live.`);
    }
    const strategy = enumName(BIDDING_STRATEGY_TYPE, r.campaign?.bidding_strategy_type);
    if (!strategy || !MANUAL_BID_STRATEGIES.has(strategy)) refuse(`the campaign bids automatically (${strategy ?? "unread"}), so a keyword bid does not apply.`);
    const cur = own(r) || group(r);
    if (!cur) refuse(`the live bid for "${b.keyword}" could not be read.`);
    if (!(from > 0) || Math.abs(cur - from) > TOL) refuse(`the bid for "${b.keyword}" is no longer the one this was worked out from.`);
    if (next === cur) refuse(`"${b.keyword}" already bids that.`);
    const adGroupRn = String(r.ad_group?.resource_name ?? "");
    guardPersonChange(facts, events, rn, "cpc_bid_micros", `the bid on "${b.keyword}"`);
    guardPersonChange(facts, events, adGroupRn, "cpc_bid_micros", `the ad group bid behind "${b.keyword}"`);
    let permissionUsed = false;
    if (next > cur) {
      if (next > cur * MAX_BID_FACTOR) refuse(`more than ${MAX_BID_FACTOR}x the bid on "${b.keyword}".`);
      const base = events && baselineBid(events, rn, adGroupRn, own(r), group(r));
      if (!base) refuse(`the earlier bid for "${b.keyword}" could not be established, so it cannot be raised.`);
      if (facts.applied == null) refuse(`the changes already applied could not be read, so "${b.keyword}" cannot be raised.`);
      const anchor = anchorValue(facts.applied!, facts.personSets, rn, "cpc_bid_micros", (was, to) => to > was);
      const floor = Math.min(base, cur, anchor ?? cur);
      if (next >= floor * (1 + PERMISSION_RATIO) - 0.5) {
        if (!permitted(b.increasePermission, next, facts.now)) {
          refuse(`raising "${b.keyword}" to $${(next / 1e6).toFixed(2)} is 20% or more over $${(floor / 1e6).toFixed(2)} and needs permission.`);
        }
        permissionUsed = true;
      }
    }
    payload.push({ resource_name: rn, cpc_bid_micros: next });
    prior.push({ kind: "keyword_bid", keyword: b.keyword, resourceName: rn, priorCpcMicros: own(r), priorEffectiveMicros: cur, newCpcMicros: next, permissionUsed });
  }

  await ctx.customer.adGroupCriteria.update(payload, { validate_only: true });
  for (const p of prior) ctx.say(`  ✅ keyword bid: "${p.keyword}" → $${(p.newCpcMicros / 1e6).toFixed(2)} — validated`);
  const out = emptyResult();
  if (!ctx.apply) return out;
  const res = await ctx.customer.adGroupCriteria.update(payload);
  out.priorValues = prior;
  out.results = [{ op: "keywordBids", detail: res }];
  for (const p of prior) {
    out.rollback.push(`keyword "${p.keyword}": ${p.priorCpcMicros ? `set the bid back to $${(p.priorCpcMicros / 1e6).toFixed(2)}` : "clear its own bid so it uses the ad group's"}`);
    const after = await liveKeyword(ctx.customer, p.resourceName).catch(() => null);
    ctx.say(after && own(after) === p.newCpcMicros ? `     APPLIED and read back: "${p.keyword}"` : `     APPLIED, but the read-back did not confirm "${p.keyword}"`);
  }
  return out;
}

export async function undoKeywordBid(ctx: OpCtx, pv: Extract<PriorValue, { kind: "keyword_bid" }>): Promise<string | null> {
  const r = await liveKeyword(ctx.customer, pv.resourceName);
  if (r && own(r) === pv.priorCpcMicros) return null;
  if (!r || own(r) !== pv.newCpcMicros) return `"${pv.keyword}": the bid has changed since, so it was left alone.`;
  // The raw mutate builds its mask from the resource as given. The typed update
  // drops a null, which would leave the raised bid in place.
  const ops = [{ entity: "ad_group_criterion", operation: "update", resource: { resource_name: pv.resourceName, cpc_bid_micros: pv.priorCpcMicros || null } }];
  await ctx.customer.mutateResources(ops, { validate_only: true });
  if (!ctx.apply) return null;
  await ctx.customer.mutateResources(ops);
  const after = await liveKeyword(ctx.customer, pv.resourceName);
  return after && own(after) === pv.priorCpcMicros ? null : `"${pv.keyword}": the undo was sent but the read-back did not confirm it. Check the bid in the account.`;
}
