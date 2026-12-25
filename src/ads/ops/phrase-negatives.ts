/**
 * OP `phraseNegatives`: a PHRASE negative on one campaign. Stricter than the
 * exact one, because it stops every search carrying the words: refused where
 * the phrase would have blocked any search that converted or produced a lead,
 * any keyword the account holds, the brand, a confirmed service, a protected
 * term or a competitor campaign's own target. An unread input refuses.
 */
import { ENTITY_STATUS, enumName } from "../google-ads-adapter.js";
import { negativeBlocks } from "../negative-match.js";
import { matchesRecordedName } from "../competitor-names.js";
import { serviceBlockVerdict, type ConfirmedService } from "../service-relevance.js";
import { norm, usableAsKeyword } from "./exact-negatives.js";
import { readTerms, tiedTerms } from "./exact-negatives-read.js";
import { readKeywords } from "./add-keywords.js";
import { emptyResult, items, refuse, requireClient, type OpCtx, type OpResult, type OpsFacts, sayReadBack, missingCriteria } from "./common.js";

export const MAX_PHRASE_ITEMS = 20;
/** Conversions are looked for over a year, leads over ninety days. */
export const PHRASE_CONVERSION_DAYS = 365;
export const PHRASE_LEAD_DAYS = 90;
export const MIN_SINGLE_WORD = 4;

export interface PhraseNegativeItem { campaignId: string; phrase: string; reason: string }

export interface PhraseEvidence {
  campaignName: string;
  converting: readonly string[];
  tied: readonly string[];
  keywords: readonly { text: string }[];
  /** Null = could not be read. */
  facts: Pick<OpsFacts, "brandPatterns" | "protectedPatterns" | "services" | "competitorNames">;
}

/** Why the phrase may not be negated, or null. Also used by the findings run. */
export function phraseRefusal(phrase: string, e: PhraseEvidence): string | null {
  const words = norm(phrase).split(" ").filter(Boolean);
  if (!usableAsKeyword(phrase) || !words.length) return "it cannot be used as a keyword";
  if (words.length === 1 && words[0]!.length < MIN_SINGLE_WORD) return "a single short word matches too much";
  const blocks = (t: string) => negativeBlocks(t, { text: phrase, matchType: "PHRASE", source: "campaign" });
  const f = e.facts;
  if (f.brandPatterns == null || f.protectedPatterns == null) return "the brand and protected terms could not be read";
  const low = phrase.toLowerCase();
  if ([...f.brandPatterns, ...f.protectedPatterns].some((p) => p && (low.includes(p.toLowerCase()) || p.toLowerCase().includes(low)))) {
    return "it collides with the brand or a protected term";
  }
  if (f.services == null) return "the confirmed services could not be read, or none is confirmed";
  if (serviceBlockVerdict(phrase, f.services as ConfirmedService[]) || (f.services as ConfirmedService[]).some((s) => blocks(s.name))) return "it would block a confirmed service";
  const hit = e.converting.find(blocks);
  if (hit) return `it would have blocked "${hit}", which converted`;
  const lead = e.tied.find(blocks);
  if (lead) return `it would have blocked "${lead}", which is tied to a lead`;
  const kw = e.keywords.find((k) => blocks(k.text));
  if (kw) return `it would block the keyword "${kw.text}"`;
  if (/competitor|conquest/i.test(e.campaignName) && f.competitorNames?.some((n) => matchesRecordedName(phrase, [n]))) {
    return "the campaign bids on competitors on purpose";
  }
  return null;
}

/** The searches that converted and that are tied to a lead. Throws where unread. */
export async function phraseReads(customer: any, facts: OpsFacts) {
  const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
  const from = (n: number) => day(facts.now.getTime() - n * 86_400_000);
  const rows = await customer.query(`
    SELECT search_term_view.search_term, metrics.all_conversions, metrics.conversions
      FROM search_term_view
     WHERE segments.date BETWEEN '${from(PHRASE_CONVERSION_DAYS)}' AND '${day(facts.now.getTime())}'
       AND metrics.all_conversions > 0
     LIMIT 10000`);
  if (rows.length >= 10_000) refuse("the converting searches came back cut short.");
  const keywords = await readKeywords(customer);
  if (facts.leads == null) refuse("leads and clicks could not be read.");
  const terms = await readTerms(customer, from(PHRASE_LEAD_DAYS), day(facts.now.getTime()));
  if (terms == null) refuse("the search terms could not be read.");
  return {
    converting: rows.map((r: any) => String(r.search_term_view?.search_term ?? "")),
    tied: tiedTerms(terms!, facts.leads!, keywords as any),
    keywords,
  };
}

export async function applyPhraseNegatives(ctx: OpCtx, body: unknown): Promise<OpResult> {
  const facts = requireClient(ctx.facts);
  const list = items<PhraseNegativeItem>(body, MAX_PHRASE_ITEMS, "phrase negative");
  const reads = await phraseReads(ctx.customer, facts);
  const campaigns = new Map<string, any>();
  const payload: { campaign: string; negative: true; keyword: { text: string; match_type: "PHRASE" } }[] = [];
  const names = new Set<string>();

  for (const i of list) {
    if (!/^\d+$/.test(String(i.campaignId))) refuse(`"${i.phrase}" names no campaign.`);
    const rows = await ctx.customer.query(`
      SELECT campaign.id, campaign.name, campaign.status, campaign.resource_name
        FROM campaign WHERE campaign.id = ${i.campaignId}`);
    const camp = rows[0]?.campaign;
    if (!camp || enumName(ENTITY_STATUS, camp.status) !== "ENABLED") refuse(`the campaign for "${i.phrase}" is not live.`);
    campaigns.set(i.campaignId, camp);
    const why = phraseRefusal(i.phrase, { campaignName: String(camp.name), ...reads, facts });
    if (why) refuse(`"${i.phrase}" is not blocked: ${why}.`);
    const existing = await ctx.customer.query(`
      SELECT campaign_criterion.keyword.text, campaign.id
        FROM campaign_criterion
       WHERE campaign_criterion.negative = TRUE AND campaign_criterion.type = 'KEYWORD' AND campaign.id = ${i.campaignId}`);
    const key = `${i.campaignId}|${norm(i.phrase)}`;
    if (names.has(key) || existing.some((r: any) => norm(String(r.campaign_criterion?.keyword?.text ?? "")) === norm(i.phrase))) {
      refuse(`"${i.phrase}" is already a negative on this campaign.`);
    }
    names.add(key);
    payload.push({ campaign: String(camp.resource_name), negative: true, keyword: { text: i.phrase.trim(), match_type: "PHRASE" } });
  }

  await ctx.customer.campaignCriteria.create(payload, { validate_only: true });
  for (const p of payload) ctx.say(`  ✅ phrase negative "${p.keyword.text}" — validated`);
  const out = emptyResult();
  if (!ctx.apply) return out;
  const res: any = await ctx.customer.campaignCriteria.create(payload);
  const created: string[] = (res?.results ?? []).map((r: any) => r.resource_name).filter(Boolean);
  if (created.length) {
    // The kind the existing rollback already removes by name.
    out.priorValues = [{ kind: "negatives_added", campaign: Array.from(campaigns.values(), (c) => c.name).join(", "), resourceNames: created }];
    out.rollback = created.map((n) => `phrase negative: remove ${n}`);
    out.results = [{ op: "phraseNegatives", detail: res }];
    ctx.say(`     APPLIED — ${created.length} criteria created`);
    await sayReadBack(ctx.say, async () => {
      let found = 0;
      for (const [id] of campaigns) found += created.length - await missingCriteria(ctx.customer, id, created, created.length);
      return payload.length - found;
    });
  }
  return out;
}
