/**
 * OP `bidTargets`: the cost or return target on a campaign that already has one.
 * Loosening (a higher target CPA, a lower target ROAS) by 20% or more needs the
 * permission marker, measured against the tighter of today's figure and the one
 * 29 days ago. Refused while the strategy is learning, on a shared strategy, or
 * where either cannot be read. It never sets a first target.
 */
import { enums } from "google-ads-api";
import { BIDDING_STRATEGY_TYPE, ENTITY_STATUS, enumName } from "../google-ads-adapter.js";
import type { CapturedChange } from "../change-history.js";
import {
  PERMISSION_RATIO, changesTo, checkRn, emptyResult, fieldOf, gaqlString, guardPersonChange, items, permitted,
  recentChanges, refuse, requireClient, type OpCtx, type OpResult, type Permission,
} from "./common.js";
import { anchorValue, type RecordedField } from "./applied-record.js";
import type { PriorValue } from "../../apply-ads-changes.js";

export const MAX_TARGET_ITEMS = 5;
export type TargetField = "targetCpaMicros" | "targetRoas";

export interface BidTargetItem {
  campaignResourceName: string;
  campaignName: string;
  field: TargetField;
  from: number;
  to: number;
  reason: string;
  loosenPermission?: Permission | null;
}

/** The library's own names, so a status added later is not read as a safe one. */
const statusName = (v: unknown): string => {
  const name = /^\d+$/.test(String(v ?? "")) ? (enums.BiddingStrategySystemStatus as unknown as Record<number, string>)[Number(v)] : String(v ?? "");
  return name ?? "";
};
/** Settled states. MULTIPLE, MISCONFIGURED and anything unknown are not. */
const SETTLED = (s: string) => s === "ENABLED" || s === "MULTIPLE_LIMITED" || s.startsWith("LIMITED_");

export async function liveTarget(customer: any, rn: string) {
  const rows = await customer.query(`
    SELECT campaign.resource_name, campaign.status, campaign.bidding_strategy, campaign.bidding_strategy_type,
           campaign.bidding_strategy_system_status, campaign.target_cpa.target_cpa_micros, campaign.target_roas.target_roas,
           campaign.maximize_conversions.target_cpa_micros, campaign.maximize_conversion_value.target_roas
      FROM campaign WHERE campaign.resource_name = ${gaqlString(rn)}`);
  const c = rows[0]?.campaign;
  if (!c) return null;
  const strategy = enumName(BIDDING_STRATEGY_TYPE, c.bidding_strategy_type);
  const holder = strategy === "TARGET_CPA" ? "target_cpa" : strategy === "MAXIMIZE_CONVERSIONS" ? "maximize_conversions"
    : strategy === "TARGET_ROAS" ? "target_roas" : strategy === "MAXIMIZE_CONVERSION_VALUE" ? "maximize_conversion_value" : null;
  const field: TargetField | null = holder === "target_cpa" || holder === "maximize_conversions" ? "targetCpaMicros" : holder ? "targetRoas" : null;
  const leaf = field === "targetCpaMicros" ? "target_cpa_micros" : "target_roas";
  const value = holder ? Number(c[holder]?.[leaf] ?? 0) : 0;
  return {
    status: enumName(ENTITY_STATUS, c.status), portfolio: !!c.bidding_strategy, strategy, holder, leaf, field,
    value: value > 0 ? value : null, system: statusName(c.bidding_strategy_system_status),
  };
}

export async function applyBidTargets(ctx: OpCtx, body: unknown): Promise<OpResult> {
  const facts = requireClient(ctx.facts);
  if (facts.automation && facts.outcomesUnlike) refuse("this client's results are of unlike kinds, so no bid is moved on cost per conversion without a person.");
  const list = items<BidTargetItem>(body, MAX_TARGET_ITEMS, "bid target");
  const events = await recentChanges(ctx.customer, facts.now);
  const payload: any[] = [];
  const prior: Extract<PriorValue, { kind: "bid_target" }>[] = [];
  const seen = new Set<string>();
  for (const i of list) {
    const rn = checkRn(i.campaignResourceName, ctx.customerId, "campaigns");
    const name = `"${i.campaignName}"`;
    if (seen.has(rn)) refuse(`${name} appears twice.`);
    seen.add(rn);
    const live = await liveTarget(ctx.customer, rn);
    if (!live || live.status !== "ENABLED") refuse(`${name} is not a live campaign.`);
    const l = live!;
    if (l.portfolio) refuse(`${name} bids through a shared strategy.`);
    if (!l.holder || l.field !== i.field) refuse(`${name} has no ${i.field} to change (${l.strategy ?? "strategy unread"}).`);
    // R215: the learning a budget change starts does not delay a tightening. A loosening still waits.
    const tightening = i.field === "targetRoas" ? i.to >= (l.value ?? Infinity) : i.to <= (l.value ?? 0);
    const budgetLearning = l.system === "LEARNING_BUDGET_CHANGE" && tightening;
    if (l.system.includes("LEARNING") && !budgetLearning) refuse(`${name} is in its learning period.`);
    if (!SETTLED(l.system) && !budgetLearning) refuse(`${name}: the bidding state is ${l.system || "unread"}, so it cannot be told that learning is over.`);
    if (l.value == null) refuse(`${name} has no target set.`);
    const cur = l.value!;
    if (Math.abs(cur - i.from) > (i.field === "targetRoas" ? 0.005 : 10_000)) refuse(`${name}: the target is no longer the one this was worked out from.`);
    if (!(i.to > 0) || !Number.isFinite(i.to) || i.to === cur) refuse(`${name}: the new target is not a change to a positive figure.`);
    if (i.field === "targetCpaMicros" && !Number.isInteger(i.to / 10_000)) refuse(`${name}: the new target is not a whole number of cents.`);
    const path = `campaign.${l.holder}.${l.leaf}`;
    let permissionUsed = false;
    guardPersonChange(facts, events, rn, l.leaf, `the target on ${name}`);
    const up = i.field === "targetCpaMicros";
    if (up ? i.to > cur : i.to < cur) {
      if (i.to > cur * 2 || i.to < cur / 2) refuse(`${name}: more than 2x in one step.`);
      // A looser target is a raise: none while the month runs at or over the approved budget, and the automation needs to know it does not.
      if (facts.overPace === true || (facts.automation && facts.overPace !== false)) {
        refuse(`${name}: the month is on pace to pass the approved budget, or its pace could not be read, so it cannot be loosened.`);
      }
      if (events == null) refuse(`${name}: the earlier target could not be established, so it cannot be loosened.`);
      const base = baselineTarget(events!, rn, l.leaf, path, cur);
      if (base == null) refuse(`${name}: the earlier target could not be established, so it cannot be loosened.`);
      if (facts.applied == null) refuse(`${name}: the changes already applied could not be read, so it cannot be loosened.`);
      const anchor = anchorValue(facts.applied!, facts.personSets, rn, l.leaf as RecordedField, (was, to) => (up ? to > was : to < was));
      const tight = (up ? Math.min : Math.max)(base!, cur, anchor ?? cur);
      if (up ? i.to >= tight * (1 + PERMISSION_RATIO) - 1e-9 : i.to <= tight * (1 - PERMISSION_RATIO) + 1e-9) {
        if (!permitted(i.loosenPermission, i.to, facts.now, up ? "up" : "down")) refuse(`${name}: loosening the target by 20% or more needs permission.`);
        permissionUsed = true;
      }
    }
    payload.push({ resource_name: rn, [l.holder!]: { [l.leaf]: i.to } });
    prior.push({ kind: "bid_target", campaign: i.campaignName, resourceName: rn, holder: l.holder!, leaf: l.leaf, prior: cur, next: i.to, permissionUsed });
  }

  await ctx.customer.campaigns.update(payload, { validate_only: true });
  for (const p of prior) ctx.say(`  ✅ bid target on "${p.campaign}" — validated`);
  const out = emptyResult();
  if (!ctx.apply) return out;
  const res = await ctx.customer.campaigns.update(payload);
  out.priorValues = prior;
  out.results = [{ op: "bidTargets", detail: res }];
  for (const p of prior) {
    out.rollback.push(`campaign "${p.campaign}": set ${p.holder}.${p.leaf} back to ${p.prior}`);
    const after = await liveTarget(ctx.customer, p.resourceName).catch(() => null);
    ctx.say(after?.value === p.next ? `     APPLIED and read back: "${p.campaign}"` : `     APPLIED, but the read-back did not confirm "${p.campaign}"`);
  }
  return out;
}

/** The oldest figure the history shows, today's where nothing changed, null where
 *  a change (a strategy switch among them) does not give the old one. */
function baselineTarget(events: readonly CapturedChange[], rn: string, leaf: string, path: string, today: number): number | null {
  const first = changesTo(events, rn, leaf).concat(changesTo(events, rn, "bidding_strategy_type"))
    .filter((e) => e.operation === "UPDATE").sort((a, b) => a.changedAt.localeCompare(b.changedAt))[0];
  return first ? Number(fieldOf(first.oldResourceJson, path) ?? 0) || null : today;
}

export async function undoBidTarget(ctx: OpCtx, pv: Extract<PriorValue, { kind: "bid_target" }>): Promise<string | null> {
  const live = await liveTarget(ctx.customer, pv.resourceName);
  if (live && live.value === pv.prior) return null;
  if (!live || live.value !== pv.next) return `"${pv.campaign}": the target has changed since, so it was left alone.`;
  const payload = [{ resource_name: pv.resourceName, [pv.holder]: { [pv.leaf]: pv.prior } }];
  await ctx.customer.campaigns.update(payload, { validate_only: true });
  if (!ctx.apply) return null;
  await ctx.customer.campaigns.update(payload);
  return (await liveTarget(ctx.customer, pv.resourceName))?.value === pv.prior ? null : `"${pv.campaign}": the undo was sent but the read-back did not confirm it.`;
}
