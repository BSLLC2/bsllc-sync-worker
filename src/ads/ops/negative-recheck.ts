/**
 * The last look before a campaign negative is written: converted, lead tied,
 * now a keyword or already negated since the finding was filed. Every read is
 * live, and one that fails refuses. An exact negative is judged by `verify`.
 */
import { readNegativeRules } from "../google-ads-adapter.js";
import { negativeBlocks, shapeCampaignNegativeRules, rulesForCampaign, type NegativeMatchType } from "../negative-match.js";
import { verify, type HumanChangeEvent } from "./exact-negatives.js";
import { phraseReads } from "./phrase-negatives.js";
import { recentChanges, refuse, requireClient, type OpsFacts } from "./common.js";

const MATCH: Record<string, NegativeMatchType> = { "2": "EXACT", "3": "PHRASE", "4": "BROAD", EXACT: "EXACT", PHRASE: "PHRASE", BROAD: "BROAD" };
const matchOf = (v: unknown): NegativeMatchType => MATCH[String(v ?? "")] ?? "UNKNOWN";

const WHY: Record<string, string> = {
  converted: "it has converted", tied_to_lead_or_deal: "a lead is tied to it", matches_live_keyword: "it is now a keyword",
  already_negated: "a negative already blocks it", human_changed: "a person changed it", lead_data_unread: "leads and clicks could not be read",
  inputs_unread: "the account could not all be read",
};

export async function recheckNegatives(
  customer: any, supplied: OpsFacts, campaignId: string, keywords: readonly string[], matchType: string,
): Promise<void> {
  const facts = requireClient(supplied);
  const reads = await phraseReads(customer, facts);
  const negRows = await customer.query(`
    SELECT campaign.id, campaign_criterion.resource_name, campaign_criterion.keyword.text, campaign_criterion.keyword.match_type
      FROM campaign_criterion
     WHERE campaign_criterion.negative = TRUE AND campaign_criterion.type = 'KEYWORD'`);
  const negatives = await readNegativeRules(customer, shapeCampaignNegativeRules(negRows, matchOf), () => {});
  const rules = rulesForCampaign(negatives, campaignId);
  if (negatives.unread.length || !rules) refuse("the account's negative keywords could not all be read.");
  const exact = matchType.toUpperCase() === "EXACT";
  const events = exact ? await recentChanges(customer, facts.now) : null;
  const changes: HumanChangeEvent[] | null = events && events.map((e) => ({
    campaignId: e.campaignId, operation: e.operation, actorKind: e.actorKind, oldResourceJson: e.oldResourceJson, newResourceJson: e.newResourceJson,
  }));
  for (const term of keywords) {
    let why: string | null = null;
    if (exact) {
      // The converting searches read is every one with any conversion, so a term absent from it has none.
      const hit = reads.converting.some((t: string) => negativeBlocks(t, { text: term, matchType: "EXACT", source: "campaign" }));
      const v = verify({ campaignId, term }, {
        existingNegatives: new Map([[campaignId, rules!]]), liveKeywords: reads.keywords, leadTiedTerms: reads.tied,
        humanChangeEvents: changes, termMetrics: { conversions: 0, allConversions: hit ? 1 : 0 },
      });
      if (!v.ok) why = WHY[v.reason] ?? v.reason;
    } else {
      const negative = { text: term, matchType: matchOf(matchType.toUpperCase()), source: "campaign" as const };
      const blocks = (text: string) => negativeBlocks(text, negative);
      why = reads.converting.some(blocks) ? "it would block a search that converted"
        : reads.tied.some(blocks) ? "it would block a search a lead is tied to"
        : reads.keywords.some((k) => k.live && blocks(k.text)) ? "it would block a live keyword"
        : rules!.some((r) => negativeBlocks(term, r)) ? "a negative already blocks it" : null;
    }
    if (why) refuse(`"${term}" is not blocked: ${why}.`);
  }
}
