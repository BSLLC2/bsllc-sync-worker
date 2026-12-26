/**
 * An undo with no answer: started and never recorded, or timed out. Before it is
 * tried again the account is read, and only what is not already back is sent.
 * Nothing is sent twice on the strength of a missing answer. An unread account
 * goes to a person.
 */
import type pg from "pg";
import { enums } from "google-ads-api";
import { ENTITY_STATUS, enumName } from "../google-ads-adapter.js";
import type { PriorValue } from "../../apply-ads-changes.js";
import { gaqlString } from "./common.js";
import { liveTarget } from "./bid-targets.js";
import { liveKeyword } from "./keyword-bids.js";
import { SETTLE_MIN_AGE_MS } from "./settle.js";

const rowsFor = (customer: any, table: string, field: string, rn: string) =>
  customer.query(`SELECT ${table}.resource_name, ${table}.${field} FROM ${table} WHERE ${table}.resource_name = ${gaqlString(rn)}`);
const gone = async (customer: any, table: string, rn: string, status = true): Promise<boolean> => {
  const row = (await rowsFor(customer, table, status ? "status" : "resource_name", rn))[0]?.[table];
  return !row || (status && enumName(ENTITY_STATUS, row.status) === "REMOVED");
};
const every = async <T>(list: readonly T[], test: (x: T) => Promise<boolean>) => {
  for (const x of list) if (!(await test(x))) return false;
  return true;
};

/** The part of one record the account does not yet show as put back. Null = all of it is back. THROWS on a failed read. */
async function left(customer: any, pv: PriorValue): Promise<PriorValue | null> {
  const done = (yes: boolean) => (yes ? null : pv);
  switch (pv.kind) {
    case "budget": return done(Number((await rowsFor(customer, "campaign_budget", "amount_micros", pv.budgetResourceName))[0]?.campaign_budget?.amount_micros) === pv.amountMicros);
    case "keyword_bid": {
      const k = await liveKeyword(customer, pv.resourceName);
      return done(!!k && Number(k.ad_group_criterion?.cpc_bid_micros ?? 0) === pv.priorCpcMicros);
    }
    case "bid_target": return done((await liveTarget(customer, pv.resourceName))?.value === pv.prior);
    case "audience_bid": {
      const row = (await rowsFor(customer, "campaign_criterion", "bid_modifier", pv.resourceName))[0]?.campaign_criterion;
      return done(!!row && Math.round(Number(row.bid_modifier || 1) * 100) === Math.round((pv.prior ?? 1) * 100));
    }
    case "entity_status": {
      const table = pv.resourceName.includes("/adGroupCriteria/") ? "ad_group_criterion" : pv.resourceName.includes("/adGroupAds/") ? "ad_group_ad" : pv.resourceName.includes("/adGroups/") ? "ad_group" : "campaign";
      return done(enumName(ENTITY_STATUS, (await rowsFor(customer, table, "status", pv.resourceName))[0]?.[table]?.status) === pv.from);
    }
    case "keyword_final_urls": {
      const row = (await rowsFor(customer, "ad_group_criterion", "final_urls", pv.resourceName))[0]?.ad_group_criterion;
      return done(!!row && (row.final_urls ?? []).join() === pv.finalUrls.join());
    }
    case "negatives_added": return done(await every(pv.resourceNames, (rn) => gone(customer, "campaign_criterion", rn, false)));
    case "audiences_observed": return done(await every(pv.resourceNames, (rn) => gone(customer, "campaign_criterion", rn, false)));
    case "keywords_added": return done(await every(pv.resourceNames, (rn) => gone(customer, "ad_group_criterion", rn)));
    case "data_exclusion_created": return done(await every(pv.resourceNames, (rn) => gone(customer, "bidding_data_exclusion", rn, false)));
    // The undo pauses these, so paused is back.
    case "ads_created": return done(await every(pv.resourceNames, async (rn) => enumName(ENTITY_STATUS, (await rowsFor(customer, "ad_group_ad", "status", rn))[0]?.ad_group_ad?.status) !== "ENABLED"));
    case "ad_group_created": return done(await gone(customer, "ad_group", pv.resourceName));
    case "campaign_created": return done(await gone(customer, "campaign", pv.resourceName));
    case "bid_experiment": {
      const status = enumName(enums.ExperimentStatus as any, (await rowsFor(customer, "experiment", "status", pv.resourceName))[0]?.experiment?.status);
      return done(status === "HALTED" || status === "REMOVED");
    }
    case "negatives_removed": {
      const rows = await customer.query(`SELECT campaign_criterion.keyword.text, campaign_criterion.keyword.match_type, campaign.resource_name FROM campaign_criterion
        WHERE campaign_criterion.negative = TRUE AND campaign_criterion.type = 'KEYWORD' AND campaign.resource_name = ${gaqlString(pv.campaignResourceName)}`);
      const match = (v: unknown) => (/^\d+$/.test(String(v)) ? enumName(enums.KeywordMatchType as any, v) : String(v ?? "").toUpperCase());
      // Only the ones still missing are added again, so none is added twice.
      const missing = pv.keywords.filter((k) => !(rows as any[]).some((r) => String(r.campaign_criterion?.keyword?.text).toLowerCase() === k.text.toLowerCase()
        && match(r.campaign_criterion?.keyword?.match_type) === k.matchType));
      return missing.length ? { ...pv, keywords: missing } : null;
    }
    // Re-attaching an asset is manual either way.
    default: return pv;
  }
}

export async function stillToUndo(customer: any, priorValues: readonly PriorValue[]): Promise<PriorValue[]> {
  const out: PriorValue[] = [];
  for (const pv of priorValues) {
    const rest = await left(customer, pv);
    if (rest) out.push(rest);
  }
  return out;
}

export type UndoPlan = { kind: "send"; priorValues: PriorValue[] } | { kind: "done" } | { kind: "wait" } | { kind: "hold"; found: string };

/** What to do with a requested undo, given what became of the last attempt. */
export async function planUndo(
  c: pg.Client, a: { findingId: string; platform: string; priorValues: PriorValue[]; customer: () => Promise<any>; now: Date },
): Promise<UndoPlan> {
  const last = (await c.query(`SELECT action, at FROM ads_finding_events WHERE finding_id = $1 AND action IN ('rollback_started','rollback_unclear','rolled_back','apply_failed')
    ORDER BY at DESC LIMIT 1`, [a.findingId])).rows[0] as { action: string; at: string } | undefined;
  if (last?.action !== "rollback_started" && last?.action !== "rollback_unclear") return { kind: "send", priorValues: a.priorValues };
  if (a.platform !== "google_ads") return { kind: "hold", found: "an earlier undo got no answer, and this platform's account cannot be read back here" };
  let rest: PriorValue[];
  try {
    rest = await stillToUndo(await a.customer(), a.priorValues);
  } catch (e) {
    return { kind: "hold", found: `an earlier undo got no answer, and the account could not be read (${(e instanceof Error ? e.message : String(e)).slice(0, 120)})` };
  }
  if (!rest.length) return { kind: "done" };
  return a.now.getTime() - new Date(last.at).getTime() < SETTLE_MIN_AGE_MS ? { kind: "wait" } : { kind: "send", priorValues: rest };
}
