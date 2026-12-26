/**
 * OP `addKeywords`: a new EXACT keyword in an existing ad group. Three sources:
 * a search that already converted, stored keyword research, or a stored organic
 * search from Search Console. No bid is ever set, so it starts at the ad
 * group's own bid, and no budget is touched.
 */
import { meaningful, nearWord, wordsOf } from "./wasted-words.js";
import { ENTITY_STATUS, enumName, readNegativeRules } from "../google-ads-adapter.js";
import { PROMOTE_MIN_CONVERSIONS } from "../query-promotion.js";
import type { ConfirmedService } from "../service-relevance.js";
import { addCoverage, intentRefusal, namedPlaces, placeRefusal, holdsUnknownWord, COMMERCIAL_FILLER } from "./service-cover.js";
import { targetedPlaces } from "./targeted-places.js";
import { firstBlockingNegative, negativeBlocks, rulesForCampaign, shapeCampaignNegativeRules, type NegativeMatchType, type NegativeRule } from "../negative-match.js";
import { norm, usableAsKeyword } from "./exact-negatives.js";
import { fittingAdGroup, type FitKeyword } from "./ad-group-fit.js";
import {
  emptyResult, gaqlString, items, personEdited, recentChanges, refuse, requireClient, type OpCtx, type OpResult, type OpsFacts,
} from "./common.js";
import type { PriorValue } from "../../apply-ads-changes.js";

export const MAX_NEW_KEYWORDS = 5;
/** Stored research or organic data older than this backs no new keyword. */
export const MAX_RESEARCH_AGE_DAYS = 30;
export type KeywordIdeaSource = "search_term" | "keyword_gap" | "search_console";

export interface AddKeywordItem {
  campaignId: string;
  term: string;
  source: KeywordIdeaSource;
  /** Required for keyword_gap and search_console; a converted search names its own. */
  adGroupResourceName?: string;
  /** YYYY-MM-DD the research or organic data was read. Same two sources. */
  dataDate?: string;
  reason: string;
}

const MATCH: Record<string, NegativeMatchType> = { "2": "EXACT", "3": "PHRASE", "4": "BROAD", EXACT: "EXACT", PHRASE: "PHRASE", BROAD: "BROAD" };
const matchOf = (v: unknown): NegativeMatchType => MATCH[String(v ?? "")] ?? "UNKNOWN";

export const NOT_COVERED = "no confirmed service or chosen SEO keyword covers it";

/** Why this text may not be a keyword for this client, or null. Shared with the
 *  findings run, so a finding and its apply judge a term the same way. */
export function termRefusal(
  term: string,
  facts: Pick<OpsFacts, "protectedPatterns" | "services" | "seoTargets" | "competitorNames" | "healthcare" | "serviceArea" | "places" | "research">,
): string | null {
  const t = norm(term);
  if (!usableAsKeyword(term) || !t) return "it cannot be used as a keyword";
  if (facts.protectedPatterns == null) return "the protected and brand terms could not be read";
  const low = term.toLowerCase();
  if (facts.protectedPatterns.some((p) => p && low.includes(p.toLowerCase()))) return "it carries a protected or brand term";
  if (facts.competitorNames?.some((p) => p && low.includes(p.toLowerCase()))) return "it carries a competitor's name";
  const services = (facts.services ?? []) as ConfirmedService[];
  const intent = intentRefusal(term, services);
  if (intent) return intent;
  if (facts.research?.some((r) => norm(r.keyword) === t && /^navigational$/i.test(r.intent ?? ""))) return "research reads it as a search for another business or site";
  // A keyword a person chose names its own place.
  if (facts.seoTargets?.some((s) => norm(s) === t)) return null;
  const place = placeRefusal(term, [...(facts.places ?? []), ...(facts.serviceArea ? [facts.serviceArea] : [])], services);
  if (place) return place;
  const covered = addCoverage(term, facts);
  if (covered === "chosen_keyword") return null;
  if (facts.services == null) return "the confirmed services could not be read, or none is confirmed";
  return covered ? null : NOT_COVERED;
}

export const UNKNOWN_WORD = "it holds a word found nowhere in what the client sells, bids on, researched or serves";

/** For a search nobody has converted on. The search itself is no evidence for its own words. */
export function unknownWordRefusal(
  term: string, facts: Pick<OpsFacts, "services" | "seoTargets" | "research" | "places" | "serviceArea">, liveKeywords: readonly string[],
): string | null {
  const t = norm(term);
  const known = [
    ...(facts.services ?? []).map((s) => s.name), ...liveKeywords, ...(facts.seoTargets ?? []),
    ...(facts.research ?? []).map((r) => r.keyword).filter((k) => norm(k) !== t),
    ...(facts.places ?? []), ...(facts.serviceArea ? [facts.serviceArea] : []),
  ];
  return holdsUnknownWord(term, known) ? UNKNOWN_WORD : null;
}

/** One word nobody has converted on can mean anything: [MAT] is a treatment, a yoga mat and a door mat. */
export const oneWordRefusal = (term: string): string | null =>
  norm(term).split(" ").filter(Boolean).length < 2 ? "one word on its own can mean something else, and nobody has converted on it" : null;

interface Held { criterionResourceName: string; text: string; matchType: string; adGroupRn: string; campaignId: string; live: boolean }

export async function readKeywords(customer: any): Promise<Held[]> {
  const rows = await customer.query(`
    SELECT ad_group_criterion.resource_name, ad_group_criterion.keyword.text, ad_group_criterion.keyword.match_type,
           ad_group_criterion.status, ad_group.resource_name, ad_group.status, campaign.id, campaign.status
      FROM ad_group_criterion
     WHERE ad_group_criterion.type = 'KEYWORD' AND ad_group_criterion.negative = FALSE
       AND ad_group_criterion.status != 'REMOVED'`);
  return rows.map((r: any) => ({
    criterionResourceName: String(r.ad_group_criterion?.resource_name ?? ""),
    text: String(r.ad_group_criterion?.keyword?.text ?? ""), matchType: matchOf(r.ad_group_criterion?.keyword?.match_type),
    adGroupRn: String(r.ad_group?.resource_name ?? ""), campaignId: String(r.campaign?.id ?? ""),
    live: [r.ad_group_criterion?.status, r.ad_group?.status, r.campaign?.status].every((s) => enumName(ENTITY_STATUS, s) === "ENABLED"),
  }));
}

/** The ad group a converted search converted in most. */
async function provenAdGroup(customer: any, campaignId: string, term: string, now: Date): Promise<string> {
  const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
  const rows = await customer.query(`
    SELECT search_term_view.search_term, ad_group.resource_name, campaign.id, metrics.conversions
      FROM search_term_view
     WHERE segments.date BETWEEN '${day(now.getTime() - 90 * 86_400_000)}' AND '${day(now.getTime())}'
       AND campaign.id = ${campaignId} AND metrics.conversions > 0`);
  const by = new Map<string, number>();
  for (const r of rows) {
    if (norm(String(r.search_term_view?.search_term ?? "")) !== norm(term)) continue;
    const g = String(r.ad_group?.resource_name ?? "");
    by.set(g, (by.get(g) ?? 0) + Number(r.metrics?.conversions ?? 0));
  }
  const total = Array.from(by.values()).reduce((a, b) => a + b, 0);
  if (total < PROMOTE_MIN_CONVERSIONS) refuse(`"${term}" has not converted ${PROMOTE_MIN_CONVERSIONS} times in this campaign in 90 days.`);
  return Array.from(by).sort((a, b) => b[1] - a[1])[0]![0];
}

/**
 * The one way past `NOT_COVERED`: a search that converted 2 or more times, every
 * meaningful word of which (buying words aside, outside healthcare) is in one keyword already converting in the ad group
 * it would join. So it brings no new word, and no other business's name.
 * Brand, competitor and protected terms were refused before this is asked.
 */
export async function provenRefusal(customer: any, campaignId: string, term: string, now: Date, healthcare: boolean | null = null): Promise<string | null> {
  const vague = oneWordRefusal(term);
  if (vague) return vague;
  if (!/^\d+$/.test(campaignId)) return "it names no campaign";
  const group = await provenAdGroup(customer, campaignId, term, now);
  const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
  const rows = await customer.query(`
    SELECT ad_group_criterion.keyword.text, metrics.conversions
      FROM keyword_view
     WHERE segments.date BETWEEN '${day(now.getTime() - 90 * 86_400_000)}' AND '${day(now.getTime())}'
       AND ad_group.resource_name = ${gaqlString(group)} AND metrics.conversions > 0`);
  const words = wordsOf(term).filter((w) => meaningful(w) && (healthcare !== false || !COMMERCIAL_FILLER.has(w)));
  const vouched = words.length > 0 && rows.some((r: any) => {
    const kw = wordsOf(String(r.ad_group_criterion?.keyword?.text ?? ""));
    return Number(r.metrics?.conversions) > 0 && words.every((w) => kw.some((k) => nearWord(w, k)));
  });
  return vouched ? null : "no keyword that converts in its ad group carries all its words";
}

export async function applyAddKeywords(ctx: OpCtx, body: unknown): Promise<OpResult> {
  let facts = requireClient(ctx.facts);
  const list = items<AddKeywordItem>(body, MAX_NEW_KEYWORDS, "new keyword");
  // Read only where a search names a place or has not converted. Unread stays unread, which refuses it.
  if (list.some((i) => i.source !== "search_term" || namedPlaces(String(i.term)).length)) facts = { ...facts, places: await targetedPlaces(ctx.customer).catch(() => null) };
  const held = await readKeywords(ctx.customer);
  const negRows = await ctx.customer.query(`
    SELECT campaign.id, campaign_criterion.resource_name, campaign_criterion.keyword.text, campaign_criterion.keyword.match_type
      FROM campaign_criterion
     WHERE campaign_criterion.negative = TRUE AND campaign_criterion.type = 'KEYWORD'`);
  const negatives = await readNegativeRules(ctx.customer, shapeCampaignNegativeRules(negRows, matchOf), ctx.say);
  if (negatives.unread.length || !negatives.byCampaign) refuse("the account's negative keywords could not all be read.");

  const payload: { ad_group: string; status: "ENABLED"; keyword: { text: string; match_type: "EXACT" } }[] = [];
  const added = new Set<string>();
  const place = async (i: AddKeywordItem) => {
    let why = termRefusal(i.term, facts);
    // Anything short of proof, an unread account included, leaves the first refusal standing.
    if (why === NOT_COVERED && i.source === "search_term"
      && !(await provenRefusal(ctx.customer, String(i.campaignId), i.term, facts.now, facts.healthcare).catch(() => "unread"))) why = null;
    if (why) refuse(`"${i.term}" is not added: ${why}.`);
    if (!/^\d+$/.test(String(i.campaignId))) refuse(`"${i.term}" names no campaign.`);
    const t = norm(i.term);
    if (added.has(t) || held.some((k) => norm(k.text) === t)) refuse(`"${i.term}" is already a keyword.`);
    added.add(t);

    let group: string;
    if (i.source === "search_term") {
      group = await provenAdGroup(ctx.customer, i.campaignId, i.term, facts.now);
    } else if (i.source === "keyword_gap" || i.source === "search_console") {
      const vague = oneWordRefusal(i.term) ?? unknownWordRefusal(i.term, facts, held.filter((k) => k.live).map((k) => k.text));
      if (vague) refuse(`"${i.term}" is not added: ${vague}.`);
      const age = (facts.now.getTime() - Date.parse(`${i.dataDate}T00:00:00Z`)) / 86_400_000;
      if (!(age >= -1 && age <= MAX_RESEARCH_AGE_DAYS)) refuse(`the data behind "${i.term}" is undated or older than ${MAX_RESEARCH_AGE_DAYS} days.`);
      // Nothing bought this search yet, so a keyword already matching it covers it.
      if (held.some((k) => k.live && k.matchType !== "EXACT" && negativeBlocks(i.term, { text: k.text, matchType: k.matchType as NegativeMatchType, source: "campaign" }))) {
        refuse(`a live keyword already covers "${i.term}".`);
      }
      const fit = fittingAdGroup(i.term, held.filter((k) => k.live && k.campaignId === i.campaignId).map((k): FitKeyword => ({ text: k.text, adGroupKey: k.adGroupRn })));
      if (!fit || fit !== i.adGroupResourceName) refuse(`no existing ad group clearly fits "${i.term}" as the finding had it.`);
      group = fit!;
    } else refuse(`"${i.term}" has no known source.`);

    const g = await ctx.customer.query(`
      SELECT ad_group.resource_name, ad_group.status, campaign.status, campaign.id
        FROM ad_group WHERE ad_group.resource_name = ${gaqlString(group!)}`);
    if (!g.length || [g[0].ad_group?.status, g[0].campaign?.status].some((s) => enumName(ENTITY_STATUS, s) !== "ENABLED") || String(g[0].campaign?.id) !== i.campaignId) {
      refuse(`the ad group for "${i.term}" is not live.`);
    }
    const groupNegatives: NegativeRule[] = (await ctx.customer.query(`
      SELECT ad_group_criterion.keyword.text, ad_group_criterion.keyword.match_type, ad_group.resource_name
        FROM ad_group_criterion
       WHERE ad_group_criterion.type = 'KEYWORD' AND ad_group_criterion.negative = TRUE
         AND ad_group.resource_name = ${gaqlString(group!)}`))
      .map((r: any) => ({ text: String(r.ad_group_criterion?.keyword?.text ?? ""), matchType: matchOf(r.ad_group_criterion?.keyword?.match_type), source: "campaign" as const }));
    if (firstBlockingNegative(i.term, [...rulesForCampaign(negatives, i.campaignId)!, ...groupNegatives])) refuse(`a negative keyword blocks "${i.term}".`);
    payload.push({ ad_group: group!, status: "ENABLED", keyword: { text: i.term.trim(), match_type: "EXACT" } });
  };
  // One idea that no longer stands is left out; it does not take the others with it. A failed read still stops them all.
  let first: Error | null = null;
  for (const i of list) {
    try { await place(i); } catch (e) {
      if (!(e instanceof Error) || !e.message.startsWith("Guard: ")) throw e;
      first ??= e;
      ctx.say(`  – [${i.term}] left out: ${e.message.replace(/^Guard: /, "").replace(/ Nothing was changed\.$/, "")}`);
    }
  }
  if (!payload.length) throw first!;

  await ctx.customer.adGroupCriteria.create(payload, { validate_only: true });
  for (const p of payload) ctx.say(`  ✅ new exact keyword [${p.keyword.text}] — validated`);
  const out = emptyResult();
  if (!ctx.apply) return out;
  const res: any = await ctx.customer.adGroupCriteria.create(payload);
  const names: string[] = (res?.results ?? []).map((r: any) => r.resource_name).filter(Boolean);
  if (names.length) {
    out.priorValues = [{ kind: "keywords_added", resourceNames: names, terms: payload.map((p) => p.keyword.text) }];
    out.rollback = names.map((n) => `new keyword: remove ${n}`);
    out.results = [{ op: "addKeywords", detail: res }];
    const after = await readKeywords(ctx.customer).catch(() => []);
    const missing = payload.filter((p) => !after.some((k) => k.adGroupRn === p.ad_group && norm(k.text) === norm(p.keyword.text)));
    ctx.say(missing.length ? `     APPLIED, but the read-back did not find ${missing.map((m) => m.keyword.text).join(", ")}` : `     APPLIED and read back`);
  }
  return out;
}

/** The named criteria that are still there, as they stand now. */
async function liveCriteria(customer: any, names: readonly string[]) {
  const found: { resourceName: string; status: string | null; bid: number; urls: number }[] = [];
  for (const rn of names) {
    const rows = await customer.query(`
      SELECT ad_group_criterion.resource_name, ad_group_criterion.status, ad_group_criterion.cpc_bid_micros, ad_group_criterion.final_urls
        FROM ad_group_criterion
       WHERE ad_group_criterion.resource_name = ${gaqlString(rn)}`);
    const k = rows[0]?.ad_group_criterion;
    const status = k ? enumName(ENTITY_STATUS, k.status) : null;
    if (k && status !== "REMOVED") found.push({ resourceName: rn, status, bid: Number(k.cpc_bid_micros ?? 0), urls: (k.final_urls ?? []).length });
  }
  return found;
}

/** Removes only the criteria this created, and none a person has since changed. */
export async function undoAddKeywords(ctx: OpCtx, pv: Extract<PriorValue, { kind: "keywords_added" }>): Promise<string | null> {
  const events = await recentChanges(ctx.customer, new Date());
  const left: string[] = [];
  const remove: string[] = [];
  for (const k of await liveCriteria(ctx.customer, pv.resourceNames)) {
    if (!events) {
      left.push(`${k.resourceName}: the change history could not be read, so a person may have edited it. It was left; remove it by hand if nobody has.`);
    } else if (k.status !== "ENABLED" || k.bid > 0 || k.urls > 0 || personEdited(events, k.resourceName)) {
      left.push(`${k.resourceName} was changed after it was added, so it was left as it is.`);
    } else remove.push(k.resourceName);
  }
  if (remove.length) {
    await ctx.customer.adGroupCriteria.remove(remove, { validate_only: true });
    if (ctx.apply) {
      await ctx.customer.adGroupCriteria.remove(remove);
      for (const k of await liveCriteria(ctx.customer, remove)) left.push(`${k.resourceName}: the removal was sent but the read-back did not confirm it.`);
    }
  }
  return left.length ? left.join(" ") : null;
}
