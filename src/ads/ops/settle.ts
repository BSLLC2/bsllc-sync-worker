/**
 * A write whose result is not known: started and never recorded, or answered
 * with a timeout or a dropped connection. Nothing is sent again until the
 * account has been read. Live = what was sent, made by the API: recorded as
 * applied. Live = the earlier value: cleared, to be judged again. Anything
 * else, or an unread account: held for a person, saying what was found.
 *
 * `observe` is read once before the write (stored with the start event) and
 * again here; the two and what was sent are all the judgment uses.
 */
import { enums } from "google-ads-api";
import { ENTITY_STATUS, enumName } from "../google-ads-adapter.js";
import type { PriorValue } from "../../apply-ads-changes.js";
import { gaqlString, recentChanges } from "./common.js";
import { liveTarget } from "./bid-targets.js";
import { liveKeyword } from "./keyword-bids.js";
import { readAds } from "./create-rsa.js";

/** A platform can apply a request after we stopped waiting, so "nothing changed" is not believed sooner than this. */
export const SETTLE_MIN_AGE_MS = 10 * 60_000;

/** A failure that says nothing about whether the platform did it. */
export const resultUnknown = (message: string): boolean =>
  /timed?[ _-]?out|deadline[ _]exceeded|\bunavailable\b|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|ENOTFOUND|EAI_AGAIN|socket hang up|network error|fetch failed|connection (reset|closed|error|dropped)|\bINTERNAL\b|sent but|could not be read back/i.test(message);

export interface Target {
  id: string;
  /** A value, or (for something being created) the resource names that already match it. */
  now: string | number | string[];
  /** The value sent. Absent for a create. */
  sent?: string | number;
  /** What the change history would name. */
  resource?: string;
  /** Carried from the first read into the undo record. */
  extra: Record<string, any>;
}

const statusOf = async (customer: any, table: string, rn: string): Promise<string> => {
  const row = (await customer.query(`SELECT ${table}.resource_name, ${table}.status FROM ${table} WHERE ${table}.resource_name = ${gaqlString(rn)}`))[0]?.[table];
  return row ? enumName(ENTITY_STATUS, row.status) ?? "UNKNOWN" : "REMOVED";
};
const tableOf = (rn: string) => (rn.includes("/adGroupCriteria/") ? "ad_group_criterion" : rn.includes("/adGroupAds/") ? "ad_group_ad" : rn.includes("/adGroups/") ? "ad_group" : "campaign");
// The library answers a number; a name is taken as it is.
const match = (v: unknown) => (/^\d+$/.test(String(v)) ? enumName(enums.KeywordMatchType as any, v) : String(v ?? "").toUpperCase());
const low = (s: unknown) => String(s ?? "").trim().toLowerCase();

async function campaignBy(customer: any, where: string): Promise<{ id: string; name: string }> {
  const rows = await customer.query(`SELECT campaign.id, campaign.name FROM campaign WHERE ${where}`);
  if (rows.length !== 1) throw new Error("the campaign could not be named");
  return { id: String(rows[0].campaign.id), name: String(rows[0].campaign.name) };
}

async function negativesMatching(customer: any, campaignId: string, text: string, matchType: string): Promise<string[]> {
  const rows = await customer.query(`SELECT campaign_criterion.resource_name, campaign_criterion.keyword.text, campaign_criterion.keyword.match_type, campaign.id
    FROM campaign_criterion WHERE campaign_criterion.negative = TRUE AND campaign_criterion.type = 'KEYWORD' AND campaign.id = ${Number(campaignId)}`);
  return (rows as any[]).filter((r) => low(r.campaign_criterion?.keyword?.text) === low(text) && match(r.campaign_criterion?.keyword?.match_type) === matchType)
    .map((r) => String(r.campaign_criterion.resource_name));
}

/** Null = this operation cannot be read back, so an unclear result goes to a person. THROWS on a failed read. */
export async function observe(customer: any, op: string, body: unknown): Promise<Target[] | null> {
  const list = body as any[];
  if (!Array.isArray(list) || !list.length) return null;
  const out: Target[] = [];
  for (const [n, b] of list.entries()) {
    const id = String(n);
    if (op === "budgets") {
      const rows = await customer.query(`SELECT campaign.id, campaign_budget.resource_name, campaign_budget.amount_micros FROM campaign
        WHERE campaign.name = ${gaqlString(String(b.campaign))} AND campaign.status = 'ENABLED'`);
      if (rows.length !== 1) throw new Error("the budget could not be read");
      out.push({ id, now: Number(rows[0].campaign_budget.amount_micros), sent: Math.round(Number(b.newDailyUsd) * 1_000_000),
        resource: String(rows[0].campaign_budget.resource_name), extra: { campaign: b.campaign } });
    } else if (op === "keywordBids") {
      const k = await liveKeyword(customer, String(b.resourceName));
      if (!k) throw new Error("the keyword could not be read");
      const own = Number(k.ad_group_criterion?.cpc_bid_micros ?? 0);
      out.push({ id, now: own, sent: Number(b.newBidMicros), resource: String(b.resourceName), extra: { keyword: b.keyword, effective: own || Number(k.ad_group?.cpc_bid_micros ?? 0) } });
    } else if (op === "bidTargets") {
      const t = await liveTarget(customer, String(b.campaignResourceName));
      if (!t?.holder) throw new Error("the target could not be read");
      out.push({ id, now: t.value ?? 0, sent: Number(b.to), resource: String(b.campaignResourceName), extra: { campaign: b.campaignName, holder: t.holder, leaf: t.leaf } });
    } else if (op === "entityStatus") {
      const rn = String(b.resourceName);
      out.push({ id, now: await statusOf(customer, tableOf(rn), rn), sent: b.action === "pause" ? "PAUSED" : "ENABLED", resource: rn, extra: { entity: b.entity, label: b.label } });
    } else if (op === "campaignNegatives") {
      const c = await campaignBy(customer, `campaign.name = ${gaqlString(String(b.campaign))} AND campaign.status = 'ENABLED'`);
      for (const [k, text] of (b.keywords as string[]).entries()) {
        out.push({ id: `${n}.${k}`, now: await negativesMatching(customer, c.id, text, String(b.matchType)), extra: { campaign: c.name } });
      }
    } else if (op === "phraseNegatives") {
      const c = await campaignBy(customer, `campaign.id = ${Number(b.campaignId)}`);
      out.push({ id, now: await negativesMatching(customer, c.id, String(b.phrase), "PHRASE"), extra: { campaign: c.name } });
    } else if (op === "addKeywords") {
      const rows = await customer.query(`SELECT ad_group_criterion.resource_name, ad_group_criterion.keyword.text, ad_group_criterion.keyword.match_type,
        ad_group_criterion.status, ad_group_criterion.negative, campaign.id FROM ad_group_criterion
        WHERE campaign.id = ${Number(b.campaignId)} AND ad_group_criterion.type = 'KEYWORD' AND ad_group_criterion.status != 'REMOVED' AND ad_group_criterion.negative = FALSE`);
      out.push({ id, now: (rows as any[]).filter((r) => low(r.ad_group_criterion?.keyword?.text) === low(b.term) && match(r.ad_group_criterion?.keyword?.match_type) === "EXACT")
        .map((r) => String(r.ad_group_criterion.resource_name)), extra: { term: b.term } });
    } else if (op === "createRsa") {
      const same = (a: string[], c: string[]) => a.length === c.length && a.every((x) => c.includes(x));
      const ads = await readAds(customer);
      out.push({ id, now: ads.filter((a) => a.adGroupRn === b.adGroupResourceName && same(a.headlines, b.headlines) && same(a.descriptions, b.descriptions) && a.finalUrls.includes(b.finalUrl))
        .map((a) => a.resourceName), extra: { headlines: b.headlines, descriptions: b.descriptions, finalUrl: b.finalUrl } });
    } else if (op === "splitAdGroup" && b.step === "create") {
      const rows = await customer.query(`SELECT ad_group.resource_name FROM ad_group
        WHERE ad_group.name = ${gaqlString(String(b.name))} AND campaign.id = ${Number(b.campaignId)} AND ad_group.status != 'REMOVED'`);
      out.push({ id, now: (rows as any[]).map((r) => String(r.ad_group.resource_name)), extra: { campaignId: b.campaignId, name: b.name,
        oldAdGroup: b.adGroupResourceName, oldCriteria: (b.keywords as any[]).map((k) => k.criterionResourceName) } });
    } else if (op === "splitAdGroup") {
      for (const [k, kw] of (b.keywords as any[]).entries()) {
        const rn = String(kw.criterionResourceName);
        out.push({ id: `${n}.${k}`, now: await statusOf(customer, "ad_group_criterion", rn), sent: "PAUSED", resource: rn, extra: { entity: "keyword", label: kw.text } });
      }
    } else if (op === "audiences" && b.step === "observe") {
      const campaign = (await customer.query(`SELECT campaign.id, campaign.targeting_setting.target_restrictions FROM campaign
        WHERE campaign.resource_name = ${gaqlString(String(b.campaignResourceName))}`))[0]?.campaign;
      if (!campaign) throw new Error("the campaign could not be read");
      const rows = await customer.query(`SELECT campaign_criterion.resource_name, campaign_criterion.user_interest.user_interest_category, campaign.id
        FROM campaign_criterion WHERE campaign.id = ${Number(campaign.id)}`);
      for (const [k, w] of (b.interests as any[]).entries()) {
        out.push({ id: `${n}.${k}`, now: (rows as any[]).filter((r) => r.campaign_criterion?.user_interest?.user_interest_category === w.resourceName)
          .map((r) => String(r.campaign_criterion.resource_name)), extra: { campaign: b.campaignResourceName, restrictions: campaign.targeting_setting?.target_restrictions ?? [] } });
      }
    } else if (op === "audiences") {
      const row = (await customer.query(`SELECT campaign_criterion.resource_name, campaign_criterion.bid_modifier FROM campaign_criterion
        WHERE campaign_criterion.resource_name = ${gaqlString(String(b.criterionResourceName))}`))[0]?.campaign_criterion;
      if (!row) throw new Error("the audience could not be read");
      out.push({ id, now: Math.round(Number(row.bid_modifier || 1) * 100) / 100, sent: Number(b.to), resource: String(b.criterionResourceName), extra: { campaign: b.campaignResourceName } });
    } else if (op === "bidExperiment") {
      const name = `Bidding test ${String(b.campaignResourceName).split("/").pop()} ${b.startDate}`;
      const rows = await customer.query(`SELECT experiment.resource_name FROM experiment WHERE experiment.name = ${gaqlString(name)} AND experiment.status != 'REMOVED'`);
      out.push({ id, now: (rows as any[]).map((r) => String(r.experiment.resource_name)), extra: { experiment: b } });
    } else if (op === "newSearchCampaign") {
      const rows = await customer.query(`SELECT campaign.resource_name FROM campaign WHERE campaign.name = ${gaqlString(String(b.name))} AND campaign.status != 'REMOVED'`);
      out.push({ id, now: (rows as any[]).map((r) => String(r.campaign.resource_name)), extra: { name: b.name } });
    } else if (op === "removeCampaignNegatives") {
      const c = await campaignBy(customer, `campaign.name = ${gaqlString(String(b.campaign))} AND campaign.status = 'ENABLED'`);
      const rows = await customer.query(`SELECT campaign_criterion.resource_name, campaign_criterion.keyword.text, campaign_criterion.keyword.match_type, campaign.id
        FROM campaign_criterion WHERE campaign_criterion.negative = TRUE AND campaign_criterion.type = 'KEYWORD' AND campaign.id = ${Number(c.id)}`);
      for (const [k, text] of (b.keywords as string[]).entries()) {
        const hits = (rows as any[]).filter((r) => low(r.campaign_criterion?.keyword?.text) === low(text) && (!b.matchType || match(r.campaign_criterion?.keyword?.match_type) === b.matchType));
        const names = hits.map((r) => String(r.campaign_criterion.resource_name)).sort();
        out.push({ id: `${n}.${k}`, now: names.join(), sent: "", extra: { names, campaign: c.name, campaignRn: `customers/${names[0]?.split("/")[1]}/campaigns/${c.id}`,
          keywords: hits.map((r) => ({ text: String(r.campaign_criterion.keyword.text), matchType: match(r.campaign_criterion.keyword.match_type) })) } });
      }
    } else if (op === "keywordFinalUrls") {
      const rows = await customer.query(`SELECT ad_group_criterion.resource_name, ad_group_criterion.keyword.text, ad_group_criterion.final_urls, campaign.name, ad_group.name
        FROM ad_group_criterion WHERE ad_group_criterion.type = 'KEYWORD' AND ad_group_criterion.negative = FALSE AND ad_group_criterion.status = 'ENABLED'
        AND ad_group.status = 'ENABLED' AND campaign.status = 'ENABLED'`);
      for (const [k, m] of (b.map as { keyword: string; url: string }[]).entries()) {
        // The same row the write picks: the last one with that text.
        const row = (rows as any[]).filter((r) => low(r.ad_group_criterion?.keyword?.text) === low(m.keyword)).pop();
        if (!row) continue;
        const urls: string[] = row.ad_group_criterion.final_urls ?? [];
        out.push({ id: `${n}.${k}`, now: urls.join(), sent: m.url, resource: String(row.ad_group_criterion.resource_name), extra: { keyword: m.keyword, urls } });
      }
    } else if (op === "removeAssets") {
      const links: { resourceName: string; level: string }[] = [];
      for (const [table, level] of [["campaign_asset", "campaign"], ["ad_group_asset", "ad group"], ["customer_asset", "account"]] as const) {
        const rows = await customer.query(`SELECT ${table}.resource_name, ${table}.asset FROM ${table} WHERE ${table}.status != 'REMOVED'`);
        for (const r of rows as any[]) if (String(r[table]?.asset).endsWith(`/assets/${b.assetId}`)) links.push({ resourceName: String(r[table].resource_name), level });
      }
      const names = links.map((l) => l.resourceName).sort();
      out.push({ id, now: names.join(), sent: "", extra: { names, links, assetId: b.assetId, label: b.label } });
    } else if (op === "dataExclusions") {
      const rows = await customer.query(`SELECT bidding_data_exclusion.resource_name, bidding_data_exclusion.name FROM bidding_data_exclusion`);
      out.push({ id, now: (rows as any[]).filter((r) => r.bidding_data_exclusion?.name === b.name).map((r) => String(r.bidding_data_exclusion.resource_name)),
        extra: { name: b.name, startDateTime: b.startDateTime, endDateTime: b.endDateTime } });
    } else return null;
  }
  return out;
}

export type Verdict = { kind: "applied"; priorValues: PriorValue[] } | { kind: "unchanged" } | { kind: "hold"; found: string };

const fresh = (t: Target, before: Target) => (t.now as string[]).filter((rn) => !(before.now as string[]).includes(rn));

function undoRecords(op: string, body: any[], pairs: { before: Target; now: Target }[]): PriorValue[] {
  const names = () => pairs.flatMap((p) => fresh(p.now, p.before));
  const e = (p: { before: Target }) => p.before.extra;
  if (op === "budgets") return pairs.map((p) => ({ kind: "budget", campaign: e(p).campaign, budgetResourceName: p.before.resource!, amountMicros: p.before.now as number }));
  if (op === "keywordBids") return pairs.map((p) => ({ kind: "keyword_bid", keyword: e(p).keyword, resourceName: p.before.resource!, priorCpcMicros: p.before.now as number,
    priorEffectiveMicros: e(p).effective, newCpcMicros: p.before.sent as number, permissionUsed: false }));
  if (op === "bidTargets") return pairs.map((p) => ({ kind: "bid_target", campaign: e(p).campaign, resourceName: p.before.resource!, holder: e(p).holder, leaf: e(p).leaf,
    prior: p.before.now as number, next: p.before.sent as number, permissionUsed: false }));
  if (op === "entityStatus" || (op === "splitAdGroup" && body[0].step === "retire")) return pairs.map((p) => ({ kind: "entity_status", entity: e(p).entity, label: e(p).label,
    resourceName: p.before.resource!, from: p.before.now as "ENABLED" | "PAUSED", to: p.before.sent as "ENABLED" | "PAUSED" }));
  if (op === "campaignNegatives" || op === "phraseNegatives") return [{ kind: "negatives_added", campaign: Array.from(new Set(pairs.map((p) => e(p).campaign))).join(", "), resourceNames: names() }];
  if (op === "addKeywords") return [{ kind: "keywords_added", resourceNames: names(), terms: pairs.map((p) => e(p).term) }];
  if (op === "createRsa") return [{ kind: "ads_created", resourceNames: names(), created: pairs.map((p) => ({ headlines: e(p).headlines, descriptions: e(p).descriptions, finalUrl: e(p).finalUrl })) }];
  if (op === "removeCampaignNegatives") return Array.from(new Set(pairs.map((p) => e(p).campaignRn as string))).map((rn) => {
    const mine = pairs.filter((p) => e(p).campaignRn === rn);
    return { kind: "negatives_removed", campaign: e(mine[0]!).campaign, campaignResourceName: rn, keywords: mine.flatMap((p) => e(p).keywords) };
  });
  if (op === "keywordFinalUrls") return pairs.map((p) => ({ kind: "keyword_final_urls", keyword: e(p).keyword, resourceName: p.before.resource!, finalUrls: e(p).urls }));
  if (op === "removeAssets") return pairs.flatMap((p) => (e(p).links as { resourceName: string; level: string }[])
    .map((l) => ({ kind: "asset_detached" as const, assetId: e(p).assetId, label: e(p).label, level: l.level, resourceName: l.resourceName })));
  if (op === "newSearchCampaign") return pairs.flatMap((p) => fresh(p.now, p.before).map((resourceName) => ({ kind: "campaign_created" as const, resourceName, name: e(p).name })));
  const first = e(pairs[0]!);
  if (op === "dataExclusions") return [{ kind: "data_exclusion_created", name: first.name, startDateTime: first.startDateTime, endDateTime: first.endDateTime, resourceNames: names() }];
  if (op === "splitAdGroup") return [{ kind: "ad_group_created", resourceName: names()[0]!, campaignId: first.campaignId, name: first.name, oldAdGroup: first.oldAdGroup, oldCriteria: first.oldCriteria }];
  if (op === "audiences" && body[0].step === "observe") return [{ kind: "audiences_observed", campaign: first.campaign, resourceNames: names(), priorRestrictions: first.restrictions }];
  if (op === "audiences") return pairs.map((p) => ({ kind: "audience_bid", campaign: e(p).campaign, resourceName: p.before.resource!, prior: p.before.now === 1 ? null : (p.before.now as number), next: p.before.sent as number }));
  return [{ kind: "bid_experiment", campaign: body[0].campaignResourceName, resourceName: names()[0]!, experiment: first.experiment }];
}

/** `since` is when the write was started. THROWS on a failed read. */
export async function judge(customer: any, op: string, body: unknown, before: readonly Target[] | null, since: Date, now: Date): Promise<Verdict> {
  const after = before ? await observe(customer, op, body) : null;
  if (!before || !after) return { kind: "hold", found: "this kind of change cannot be read back" };
  const pairs = before.map((b) => ({ before: b, now: after.find((a) => a.id === b.id)! }));
  // What was already as wanted, or already existed, was never going to be written.
  const moved = pairs.filter((p) => (p.before.sent !== undefined ? p.before.now !== p.before.sent : !(p.before.now as string[]).length));
  const states = moved.map((p) => {
    if (p.before.sent !== undefined) return p.now.now === p.before.now ? "prior" : p.now.now === p.before.sent ? "sent" : "other";
    const made = fresh(p.now, p.before).length;
    return made === 1 ? "sent" : made === 0 ? "prior" : "other";
  });
  if (states.length && states.every((s) => s === "prior")) return { kind: "unchanged" };
  if (!states.length || states.some((s) => s !== "sent")) {
    return { kind: "hold", found: states.includes("sent") ? "only part of it is in the account" : "the account holds neither the earlier value nor the one sent, or holds it twice" };
  }
  const events = await recentChanges(customer, now);
  if (!events) return { kind: "hold", found: "what was sent is in the account, but the change history could not be read to say who made it" };
  // The history is stamped in the account's own time zone, so a day either side is allowed.
  const from = new Date(since.getTime() - 86_400_000).toISOString().slice(0, 10);
  const touched = moved.flatMap((p) => (p.before.sent !== undefined ? (p.before.extra.names as string[] | undefined) ?? [p.before.resource!] : fresh(p.now, p.before)));
  for (const rn of touched) {
    const mine = events.filter((ev) => ev.changeResourceName === rn && ev.changedAt.slice(0, 10) >= from);
    if (mine.some((ev) => ev.actorKind !== "api")) return { kind: "hold", found: "what was sent is in the account, but a person has edited it since" };
    if (!mine.length) return { kind: "hold", found: "what was sent is in the account, but the change history does not yet show our API making it" };
  }
  return { kind: "applied", priorValues: undoRecords(op, body as any[], moved) };
}
