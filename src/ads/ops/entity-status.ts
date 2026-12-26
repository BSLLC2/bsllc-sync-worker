/**
 * OP `entityStatus`: pause a keyword or an ad; pause or enable an ad group.
 *
 * Never pauses the last serving ad in an ad group, a keyword (or ad group) that
 * has ever converted or has a lead tied to it, and never enables anything this
 * system did not itself pause, or that a person paused after us.
 */
import { enums } from "google-ads-api";
import { ENTITY_STATUS, enumName } from "../google-ads-adapter.js";
import { enabledSearchDailyMicros, launchClientRefusal, monthRefusal } from "./new-campaign.js";
import { isApproved } from "./create-rsa.js";
import { norm } from "./exact-negatives.js";
import { oneWordRefusal } from "./add-keywords.js";
import type { CapturedChange } from "../change-history.js";
import {
  HISTORY_DAYS, changesTo, checkRn, emptyResult, fieldOf, gaqlString, guardPersonChange, items, recentChanges, refuse,
  requireClient, personEdited, type OpCtx, type OpResult, type OpsFacts, type OwnKeyword,
} from "./common.js";
import type { PriorValue } from "../../apply-ads-changes.js";

export const MAX_STATUS_ITEMS = 20;
export type EntityKind = "keyword" | "ad" | "adGroup" | "campaign";
type Status = "ENABLED" | "PAUSED";

export interface EntityStatusItem {
  entity: EntityKind;
  resourceName: string;
  action: "pause" | "enable";
  /** The status the finding saw. */
  fromStatus: Status;
  label: string;
  reason: string;
  /** Raised because this system added a keyword it would now refuse: re-proved at apply. */
  ownAdded?: boolean;
}

/** A keyword as the account holds it now. */
export interface LiveKeyword { text: string; matchType: string; status: string | null; bidMicros: number; finalUrls: number }

/**
 * Why a keyword may not be paused as this system's own mistake, or null. Only a
 * keyword the automation added from an unproven idea, one word long, still
 * exactly as it was created, with a history that shows no person on it.
 */
export function ownKeywordRefusal(
  own: readonly OwnKeyword[] | null | undefined, resourceName: string, live: LiveKeyword, events: readonly CapturedChange[] | null,
): string | null {
  if (!own) return "what this system added could not be read";
  const k = own.find((x) => x.resourceName === resourceName && norm(x.term) === norm(live.text));
  if (!k) return "this system has no record of adding it in these words";
  if (k.source !== "keyword_gap" && k.source !== "search_console") return "it was not added from an unproven idea, or where it came from is not recorded";
  if (!oneWordRefusal(live.text)) return "it is not a single unproven word";
  if (live.status !== "ENABLED" || live.matchType !== "EXACT" || live.bidMicros > 0 || live.finalUrls > 0) return "it was changed after it was added";
  if (k.untouched === false) return "a person changed it";
  if (k.untouched !== true || events == null) return "the change history cannot show that nobody has changed it";
  if (personEdited(events, resourceName)) return "a person changed it";
  return null;
}

export const EXACT_MATCH = (v: unknown) => (String(v) === "2" || v === "EXACT" ? "EXACT" : String(v ?? ""));

const KINDS = {
  keyword: { collection: "adGroupCriteria", table: "ad_group_criterion", service: "adGroupCriteria" },
  ad: { collection: "adGroupAds", table: "ad_group_ad", service: "adGroupAds" },
  adGroup: { collection: "adGroups", table: "ad_group", service: "adGroups" },
  campaign: { collection: "campaigns", table: "campaign", service: "campaigns" },
} as const;

async function statusOf(customer: any, entity: EntityKind, rn: string): Promise<{ status: string | null; row: any }> {
  const { table } = KINDS[entity];
  const extra = entity === "keyword" ? ", ad_group_criterion.keyword.text, ad_group_criterion.negative, ad_group.id"
    : entity === "ad" ? ", ad_group.resource_name" : entity === "campaign" ? ", campaign.advertising_channel_type" : ", ad_group.id";
  const rows = await customer.query(`
    SELECT ${table}.resource_name, ${table}.status${extra}
      FROM ${table}
     WHERE ${table}.resource_name = ${gaqlString(rn)}`);
  return { status: rows[0] ? enumName(ENTITY_STATUS, rows[0][table]?.status) : null, row: rows[0] ?? null };
}

/** Lifetime, not a window: a keyword that ever produced is not paused by a machine. */
async function neverConverted(customer: any, table: "keyword_view" | "ad_group", key: string, rn: string): Promise<boolean> {
  const rows = await customer.query(`
    SELECT ${key}, metrics.conversions, metrics.all_conversions
      FROM ${table}
     WHERE ${key} = ${gaqlString(rn)}`);
  if (!rows.length) return false;
  return rows.every((r: any) => Number(r.metrics?.conversions ?? 0) === 0 && Number(r.metrics?.all_conversions ?? 0) === 0);
}

export function leadTied(facts: OpsFacts, adGroupId: string, criterionId: string | null, text: string | null): boolean {
  if (facts.leads == null) refuse("leads and clicks could not be read, so whether this produced a lead is unknown.");
  return facts.leads.some((l) => !l.disqualified && (
    (text != null && l.utmTerm != null && norm(l.utmTerm) === norm(text))
    || (l.click?.adGroupId === adGroupId && (criterionId == null || l.click.criterionId === criterionId))));
}

/** The serving ads of one ad group: enabled and approved. */
async function servingAds(customer: any, adGroupRn: string): Promise<string[]> {
  const rows = await customer.query(`
    SELECT ad_group_ad.resource_name, ad_group_ad.status, ad_group_ad.policy_summary.approval_status
      FROM ad_group_ad
     WHERE ad_group.resource_name = ${gaqlString(adGroupRn)}`);
  return rows.filter((r: any) => enumName(ENTITY_STATUS, r.ad_group_ad?.status) === "ENABLED"
    && isApproved(r.ad_group_ad?.policy_summary?.approval_status))
    .map((r: any) => String(r.ad_group_ad.resource_name));
}

export async function applyEntityStatus(ctx: OpCtx, body: unknown): Promise<OpResult> {
  const facts = requireClient(ctx.facts);
  const list = items<EntityStatusItem>(body, MAX_STATUS_ITEMS, "status");
  const events = await recentChanges(ctx.customer, facts.now);
  const payloads = new Map<string, { resource_name: string; status: Status }[]>();
  const prior: Extract<PriorValue, { kind: "entity_status" }>[] = [];
  const seen = new Set<string>();
  const pausingAds = new Set(list.filter((i) => i.entity === "ad" && i.action === "pause").map((i) => i.resourceName));

  for (const i of list) {
    const k = KINDS[i.entity];
    if (!k || (i.action !== "pause" && i.action !== "enable")) refuse("unknown status change.");
    const rn = checkRn(i.resourceName, ctx.customerId, k.collection);
    if (seen.has(rn)) refuse(`"${i.label}" appears twice.`);
    seen.add(rn);
    if (i.entity === "campaign") {
      // Turning a campaign on is asked for by hand; pausing one stays a person's own call.
      if (i.action !== "enable") refuse("a campaign is only turned on here.");
      if (facts.automation) refuse("a campaign is turned on only by a person's change.");
      launchClientRefusal(facts);
    }
    if (i.action === "enable" && i.entity !== "adGroup" && i.entity !== "campaign") refuse("only an ad group or a campaign can be enabled.");
    const to: Status = i.action === "pause" ? "PAUSED" : "ENABLED";
    const { status, row } = await statusOf(ctx.customer, i.entity, rn);
    if (!status) refuse(`"${i.label}" could not be read.`);
    if (status !== i.fromStatus || status === to) refuse(`"${i.label}" is ${status}, not what this was worked out from.`);
    guardPersonChange(facts, events, rn, "status", `"${i.label}"`);

    if (i.entity === "keyword") {
      if (row.ad_group_criterion?.negative) refuse(`"${i.label}" is a negative keyword.`);
      if (i.ownAdded) {
        const now = (await ctx.customer.query(`
          SELECT ad_group_criterion.resource_name, ad_group_criterion.keyword.match_type, ad_group_criterion.cpc_bid_micros, ad_group_criterion.final_urls
            FROM ad_group_criterion
           WHERE ad_group_criterion.resource_name = ${gaqlString(rn)}`))[0]?.ad_group_criterion;
        const why = ownKeywordRefusal(facts.ownKeywords, rn, {
          text: String(row.ad_group_criterion?.keyword?.text ?? ""), matchType: EXACT_MATCH(now?.keyword?.match_type),
          status, bidMicros: Number(now?.cpc_bid_micros ?? 0), finalUrls: (now?.final_urls ?? []).length,
        }, events);
        if (why) refuse(`"${i.label}" is not paused: ${why}.`);
      }
      if (!(await neverConverted(ctx.customer, "keyword_view", "ad_group_criterion.resource_name", rn))) {
        refuse(`"${i.label}" has converted, or its conversions could not be read.`);
      }
      if (leadTied(facts, String(row.ad_group?.id ?? ""), rn.split("~")[1]!, String(row.ad_group_criterion?.keyword?.text ?? ""))) {
        refuse(`a lead is tied to "${i.label}".`);
      }
    } else if (i.entity === "ad") {
      const serving = await servingAds(ctx.customer, String(row.ad_group?.resource_name ?? ""));
      if (!serving.some((s) => !pausingAds.has(s))) refuse(`"${i.label}" would leave its ad group with no serving ad.`);
    } else if (i.action === "pause") {
      if (!(await neverConverted(ctx.customer, "ad_group", "ad_group.resource_name", rn))) {
        refuse(`"${i.label}" has converted, or its conversions could not be read.`);
      }
      if (leadTied(facts, String(row.ad_group?.id ?? ""), null, null)) refuse(`a lead is tied to "${i.label}".`);
    } else if (i.entity === "campaign") {
      if (enumName(enums.AdvertisingChannelType as any, row.campaign?.advertising_channel_type) !== "SEARCH") refuse("only a Search campaign is turned on here.");
      // Checked here, where the money starts: every enabled Search budget plus those this change turns on.
      const on = list.filter((x) => x.entity === "campaign").map((x) => x.resourceName);
      const over = monthRefusal(await enabledSearchDailyMicros(ctx.customer, on), facts.approvedMonthlyCents);
      if (over) refuse(`${over}.`);
    } else {
      // ENABLE: only what we paused, and only while the history still shows it was us.
      if (!facts.pausedByUs?.includes(rn)) refuse(`this system has no record of pausing "${i.label}".`);
      if (events == null) refuse("the change history could not be read, so who paused it is unknown.");
      const last = changesTo(events, rn, "status").filter((e) => e.operation === "UPDATE").at(-1);
      if (!last || last.actorKind !== "api" || enumName(ENTITY_STATUS, fieldOf(last.newResourceJson, "ad_group.status")) !== "PAUSED") {
        refuse(`the last ${HISTORY_DAYS} days do not show that "${i.label}" is paused because this system paused it. A person's pause stays.`);
      }
    }
    payloads.set(k.service, [...(payloads.get(k.service) ?? []), { resource_name: rn, status: to }]);
    prior.push({ kind: "entity_status", entity: i.entity, label: i.label, resourceName: rn, from: i.fromStatus, to });
  }
  // One kind per change, so the write is one atomic call.
  if (payloads.size > 1) refuse("keywords, ads and ad groups are changed in separate findings.");
  const [service, payload] = Array.from(payloads)[0]!;
  await ctx.customer[service].update(payload, { validate_only: true });
  for (const p of prior) ctx.say(`  ✅ ${p.to === "PAUSED" ? "pause" : "enable"} ${p.entity} "${p.label}" — validated`);
  const out = emptyResult();
  if (!ctx.apply) return out;
  const res = await ctx.customer[service].update(payload);
  out.priorValues = prior;
  out.results = [{ op: "entityStatus", detail: res }];
  for (const p of prior) {
    out.rollback.push(`${p.entity} "${p.label}": set back to ${p.from}`);
    const after = await statusOf(ctx.customer, p.entity, p.resourceName).catch(() => null);
    ctx.say(after?.status === p.to ? `     APPLIED and read back: "${p.label}"` : `     APPLIED, but the read-back did not confirm "${p.label}"`);
  }
  return out;
}

export async function undoEntityStatus(ctx: OpCtx, pv: Extract<PriorValue, { kind: "entity_status" }>): Promise<string | null> {
  const now = await statusOf(ctx.customer, pv.entity, pv.resourceName);
  if (now.status === pv.from) return null;
  if (now.status !== pv.to) return `"${pv.label}" is ${now.status ?? "unreadable"}, not what was set here, so it was left alone.`;
  const service = ctx.customer[KINDS[pv.entity].service];
  const payload = [{ resource_name: pv.resourceName, status: pv.from }];
  await service.update(payload, { validate_only: true });
  if (!ctx.apply) return null;
  await service.update(payload);
  return (await statusOf(ctx.customer, pv.entity, pv.resourceName)).status === pv.from
    ? null : `"${pv.label}": the undo was sent but the read-back did not confirm it.`;
}
