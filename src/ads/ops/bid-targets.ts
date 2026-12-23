/**
 * OP `bidTargets`: the cost or return target on a campaign that already has one.
 * Loosening (a higher target CPA, a lower target ROAS) by 20% or more needs the
 * permission marker, measured against the tighter of today's figure and the one
 * 29 days ago. Refused while the strategy is learning, on a shared strategy, or
 * where either cannot be read. It never sets a first target.
 */
import { BIDDING_STRATEGY_TYPE, ENTITY_STATUS, enumName } from "../google-ads-adapter.js";
import type { CapturedChange } from "../change-history.js";
import {
  PERMISSION_RATIO, changesTo, checkRn, emptyResult, fieldOf, gaqlString, guardPersonChange, items, permitted,
  recentChanges, refuse, requireClient, type OpCtx, type OpResult, type Permission,
} from "./common.js";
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

const STATUS = ["UNSPECIFIED", "UNKNOWN", "ENABLED", "LEARNING_NEW", "LEARNING_SETTING_CHANGE", "LEARNING_BUDGET_CHANGE",
  "LEARNING_COMPOSITION_CHANGE", "LEARNING_CONVERSION_TYPE_CHANGE", "LEARNING_CONVERSION_SETTING_CHANGE"];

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
  const raw = String(c.bidding_strategy_system_status ?? "");
  return {
    status: enumName(ENTITY_STATUS, c.status), portfolio: !!c.bidding_strategy, strategy, holder, leaf, field,
    value: value > 0 ? value : null, system: /^\d+$/.test(raw) ? STATUS[Number(raw)] ?? "LIMITED" : raw,
  };
}

export async function applyBidTargets(ctx: OpCtx, body: unknown): Promise<OpResult> {
  const facts = requireClient(ctx.facts);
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
    if (!l.system || l.system === "UNSPECIFIED" || l.system === "UNKNOWN") refuse(`${name}: whether bidding is still learning could not be read.`);
    if (l.system.startsWith("LEARNING")) refuse(`${name} is in its learning period.`);
    if (l.value == null) refuse(`${name} has no target set.`);
    const cur = l.value!;
    if (Math.abs(cur - i.from) > (i.field === "targetRoas" ? 0.005 : 10_000)) refuse(`${name}: the target is no longer the one this was worked out from.`);
    if (!(i.to > 0) || !Number.isFinite(i.to) || i.to === cur) refuse(`${name}: the new target is not a change to a positive figure.`);
    if (i.field === "targetCpaMicros" && !Number.isInteger(i.to / 10_000)) refuse(`${name}: the new target is not a whole number of cents.`);
    const path = `campaign.${l.holder}.${l.leaf}`;
    guardPersonChange(facts, events, rn, l.leaf, `the target on ${name}`);
    const up = i.field === "targetCpaMicros";
    if (up ? i.to > cur : i.to < cur) {
      if (i.to > cur * 2 || i.to < cur / 2) refuse(`${name}: more than 2x in one step.`);
      if (events == null) refuse(`${name}: the earlier target could not be established, so it cannot be loosened.`);
      const base = baselineTarget(events!, rn, l.leaf, path) ?? cur;
      const tight = up ? Math.min(base, cur) : Math.max(base, cur);
      const big = up ? i.to >= tight * (1 + PERMISSION_RATIO) - 1e-9 : i.to <= tight * (1 - PERMISSION_RATIO) + 1e-9;
      if (big && !permitted(i.loosenPermission, i.to, facts.now, up ? "up" : "down")) refuse(`${name}: loosening the target by 20% or more needs permission.`);
    }
    payload.push({ resource_name: rn, [l.holder!]: { [l.leaf]: i.to } });
    prior.push({ kind: "bid_target", campaign: i.campaignName, resourceName: rn, holder: l.holder!, leaf: l.leaf, prior: cur, next: i.to });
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

function baselineTarget(events: readonly CapturedChange[], rn: string, leaf: string, path: string): number | null {
  const first = changesTo(events, rn, leaf).find((e) => e.operation === "UPDATE");
  return first ? Number(fieldOf(first.oldResourceJson, path) ?? 0) || null : null;
}

export async function undoBidTarget(ctx: OpCtx, pv: Extract<PriorValue, { kind: "bid_target" }>): Promise<string | null> {
  const live = await liveTarget(ctx.customer, pv.resourceName);
  if (!live || live.value !== pv.next) return `"${pv.campaign}": the target has changed since, so it was left alone.`;
  const payload = [{ resource_name: pv.resourceName, [pv.holder]: { [pv.leaf]: pv.prior } }];
  await ctx.customer.campaigns.update(payload, { validate_only: true });
  if (!ctx.apply) return null;
  await ctx.customer.campaigns.update(payload);
  return (await liveTarget(ctx.customer, pv.resourceName))?.value === pv.prior ? null : `"${pv.campaign}": the undo was sent but the read-back did not confirm it.`;
}
