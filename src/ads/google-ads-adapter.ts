/**
 * Google Ads adapter — the reference implementation of PlatformAdapter.
 *
 * Reads are the same GAQL the read-only audit has always used (search terms,
 * budgets, keywords, ad strength), normalized into the rules engine's
 * platform-neutral shapes. Writes go through `applyChangeSet` in
 * src/apply-ads-changes.ts — the SAME guarded function the hand-run CLI uses,
 * so approving a finding in the dashboard cannot reach an operation the CLI
 * would refuse.
 *
 * Read the capability block below before promising a client anything: it is the
 * short version of docs/ADS_PLATFORM_CAPABILITIES.md, kept next to the code so
 * it goes stale slower.
 */

import { readDailySpend } from "./budget-move.js";
import { outcomeReads, readOutcomeRows } from "./campaign-compare.js";
import { GoogleAdsApi, enums } from "google-ads-api";
import { enumName as libraryEnumName } from "./serving-status.js";
import {
  applyChangeSet, rollbackChangeSet, openCustomer,
  type ChangeSet, type PriorValue,
} from "../apply-ads-changes.js";
import type { OpsFacts } from "./ops/common.js";
import type {
  PlatformAdapter, PlatformCapabilities, AdapterContext, ValidationResult, ApplyResult, VerifyMetrics,
} from "./platform.js";
import type {
  AuditInput, CampaignRow, SearchTermRow, KeywordRow, AdGroupAdRow,
  ConversionActionRow, TrackingFacts,
} from "./rules.js";
import { VerifyReadError, classifyReadError, assertWindowComplete } from "./read-state.js";
import type { ConversionLagRow } from "./bidding-readiness.js";
import type { DailyConversionRow } from "./tracking-outage.js";
import type { ExistingKeyword } from "./query-promotion.js";
import { decodeQsBucket } from "./qs-components.js";
import { accountDay, addDaysYmd, statusFactsFromRow, type VolumeLimitFacts } from "./volume-limited.js";
import {
  shapeCampaignNegativeRules, shapeSharedNegativeRules, shapeAccountNegativeRules, combineNegativeRules,
  type NegativeRuleFacts,
} from "./negative-match.js";

/** The API returns enums as integers over REST, not their string names, so a
 *  `=== "BROAD"` comparison silently never matches. Map both forms. */
const MATCH_TYPE: Record<string, string> = {
  "2": "EXACT", "3": "PHRASE", "4": "BROAD", EXACT: "EXACT", PHRASE: "PHRASE", BROAD: "BROAD",
};
const matchType = (v: unknown): string => MATCH_TYPE[String(v ?? "")] ?? String(v ?? "?");

/**
 * The same indignity, for the enums the conversion-tracking reading decides on.
 *
 * `trackingReading` refuses to compute money when a counting action's category
 * is a page view, and it decides that by comparing the category to Google's own
 * word for it. Over REST that word arrives as `"3"`. A comparison against
 * `"PAGE_VIEW"` would therefore never match, on every account, silently — the
 * rule would read as "nothing wrong here" forever and nothing would say so.
 * Normalising happens HERE rather than in the rules, because which shape an
 * enum arrives in is one vendor's API and the rules are platform-neutral.
 *
 * Values from the read-only diagnostics that already decode them
 * (src/dump-ads-conversions.ts, src/diagnose-och-ads.ts). A number this map
 * does not know passes through as its own digits rather than being guessed at,
 * and an unknown category reads as ambiguous, which is the safe direction.
 */
export const CONVERSION_CATEGORY: Record<string, string> = {
  "0": "UNSPECIFIED", "1": "UNKNOWN", "2": "DEFAULT", "3": "PAGE_VIEW", "4": "PURCHASE",
  "5": "SIGNUP", "6": "LEAD", "7": "DOWNLOAD", "8": "ADD_TO_CART", "9": "BEGIN_CHECKOUT",
  "10": "SUBSCRIBE_PAID", "11": "PHONE_CALL_LEAD", "12": "IMPORTED_LEAD", "13": "SUBMIT_LEAD_FORM",
  "14": "BOOK_APPOINTMENT", "15": "REQUEST_QUOTE", "16": "GET_DIRECTIONS", "17": "OUTBOUND_CLICK",
  "18": "CONTACT", "19": "ENGAGEMENT", "20": "STORE_VISIT", "21": "STORE_SALE",
  "22": "QUALIFIED_LEAD", "23": "CONVERTED_LEAD",
};
const CONVERSION_STATUS: Record<string, string> = { "2": "ENABLED", "3": "REMOVED", "4": "HIDDEN" };
const CONVERSION_TYPE: Record<string, string> = {
  "2": "AD_CALL", "3": "CLICK_TO_CALL", "4": "GOOGLE_PLAY_DOWNLOAD", "5": "GOOGLE_PLAY_IN_APP_PURCHASE",
  "6": "UPLOAD_CALLS", "7": "UPLOAD_CLICKS", "8": "WEBPAGE", "9": "WEBSITE_CALL",
  "10": "STORE_SALES_DIRECT_UPLOAD", "11": "STORE_SALES", "12": "FIREBASE_ANDROID_FIRST_OPEN",
  "16": "GOOGLE_ANALYTICS_4_CUSTOM", "17": "GOOGLE_ANALYTICS_4_PURCHASE",
};
/**
 * The bidding strategy a campaign is on. The readiness reading turns on this
 * value — a campaign under the published conversion minimum matters where it
 * runs a strategy with a conversion target and does not where it does not —
 * so an undecoded integer here would make every account read as having no
 * target strategy anywhere, silently and forever. Same indignity, same fix.
 */
export const BIDDING_STRATEGY_TYPE: Record<string, string> = {
  "0": "UNSPECIFIED", "1": "UNKNOWN", "2": "ENHANCED_CPC", "3": "MANUAL_CPC", "4": "MANUAL_CPM",
  "5": "PAGE_ONE_PROMOTED", "6": "TARGET_CPA", "7": "TARGET_OUTRANK_SHARE", "8": "TARGET_ROAS",
  "9": "TARGET_SPEND", "10": "MAXIMIZE_CONVERSIONS", "11": "MAXIMIZE_CONVERSION_VALUE",
  "12": "PERCENT_CPC", "13": "MANUAL_CPV", "14": "TARGET_CPM", "15": "TARGET_IMPRESSION_SHARE",
  "16": "COMMISSION", "17": "INVALID", "18": "MANUAL_CPA", "19": "FIXED_CPM",
  "20": "TARGET_CPV", "21": "TARGET_CPC", "22": "FIXED_SHARE_OF_VOICE",
};
/**
 * What kind of campaign it is. Undecoded, a Search campaign arrives as "2",
 * which matches no channel name — so the coverage reading treated EVERY search
 * campaign as one with no search-terms report and skipped the check entirely,
 * while printing "no search-terms report exists for a 2 campaign". Same defect
 * as the conversion-action enums, one field along.
 */
export const ADVERTISING_CHANNEL_TYPE: Record<string, string> = {
  "0": "UNSPECIFIED", "1": "UNKNOWN", "2": "SEARCH", "3": "DISPLAY", "4": "SHOPPING",
  "5": "HOTEL", "6": "VIDEO", "7": "MULTI_CHANNEL", "8": "LOCAL", "9": "SMART",
  "10": "PERFORMANCE_MAX", "11": "LOCAL_SERVICES", "12": "DISCOVERY", "13": "TRAVEL",
  "14": "DEMAND_GEN",
};
/** How long after the click a conversion arrived, as the platform buckets it. */
export const CONVERSION_LAG_BUCKET: Record<string, string> = {
  "0": "UNSPECIFIED", "1": "UNKNOWN", "2": "LESS_THAN_ONE_DAY", "3": "ONE_TO_TWO_DAYS",
  "4": "TWO_TO_THREE_DAYS", "5": "THREE_TO_FOUR_DAYS", "6": "FOUR_TO_FIVE_DAYS",
  "7": "FIVE_TO_SIX_DAYS", "8": "SIX_TO_SEVEN_DAYS", "9": "SEVEN_TO_EIGHT_DAYS",
  "10": "EIGHT_TO_NINE_DAYS", "11": "NINE_TO_TEN_DAYS", "12": "TEN_TO_ELEVEN_DAYS",
  "13": "ELEVEN_TO_TWELVE_DAYS", "14": "TWELVE_TO_THIRTEEN_DAYS", "15": "THIRTEEN_TO_FOURTEEN_DAYS",
  "16": "FOURTEEN_TO_TWENTY_ONE_DAYS", "17": "TWENTY_ONE_TO_THIRTY_DAYS",
  "18": "THIRTY_TO_FORTY_FIVE_DAYS", "19": "FORTY_FIVE_TO_SIXTY_DAYS", "20": "SIXTY_TO_NINETY_DAYS",
};
/**
 * ENABLED / PAUSED / REMOVED, for a criterion, an ad group and a campaign
 * alike — the three share one shape in the API and one meaning here.
 *
 * It decides whether a keyword the account holds can serve today, which is
 * what separates "you already bid on this" from "you already decided to bid
 * on this and then switched it off". Undecoded, every keyword on every account
 * would read as not enabled, so the dedupe would call every existing keyword
 * dormant and the quality-score count would be nought forever.
 */
export const ENTITY_STATUS: Record<string, string> = {
  "0": "UNSPECIFIED", "1": "UNKNOWN", "2": "ENABLED", "3": "PAUSED", "4": "REMOVED",
  UNSPECIFIED: "UNSPECIFIED", UNKNOWN: "UNKNOWN", ENABLED: "ENABLED", PAUSED: "PAUSED", REMOVED: "REMOVED",
};

/** Only the value the tracking reading actually branches on. */
export const TRACKING_STATUS: Record<string, string> = {
  "2": "NOT_CONVERSION_TRACKED", "3": "CONVERSION_TRACKING_MANAGED_BY_SELF",
  "4": "CONVERSION_TRACKING_MANAGED_BY_THIS_MANAGER", "5": "CONVERSION_TRACKING_MANAGED_BY_ANY_MANAGER",
};
/** A string already in Google's own words passes through untouched, so the
 *  normalisation is safe whichever shape a future client library returns. */
export function enumName(map: Record<string, string>, v: unknown): string | null {
  if (v == null) return null;
  const raw = String(v);
  if (map[raw]) return map[raw];
  const upper = raw.toUpperCase();
  return Object.values(map).includes(upper) ? upper : raw;
}

/** One ad row from the API. The library returns enums as numbers, so both are read back into names. */
export function adGroupAdRow(r: any): AdGroupAdRow {
  return {
    adGroupId: String(r.ad_group?.id ?? ""),
    adGroupName: String(r.ad_group?.name ?? ""),
    campaignName: String(r.campaign?.name ?? ""),
    adId: String(r.ad_group_ad?.ad?.id ?? ""),
    adType: libraryEnumName(enums.AdType, r.ad_group_ad?.ad?.type),
    adStrength: libraryEnumName(enums.AdStrength, r.ad_group_ad?.ad_strength),
    campaignId: r.campaign?.id != null ? String(r.campaign.id) : null,
    // The first final URL, or null. NULL IS "NOT READ" all the way through:
    // an ad type that carries no final URL of its own (an expanded text ad
    // inheriting one, a PMax asset group) leaves it null, and the reading
    // answers `cant_tell` for that campaign rather than calling its landing
    // pages fine.
    finalUrl: Array.isArray(r.ad_group_ad?.ad?.final_urls) && r.ad_group_ad.ad.final_urls.length > 0
      ? String(r.ad_group_ad.ad.final_urls[0]) : null,
  };
}

/**
 * How many rows the keyword PERFORMANCE pull takes, dearest first.
 *
 * It caps the response on an account with tens of thousands of keywords. It
 * does not cap the settings read above it, which has no limit at all, so what
 * the account HOLDS is always read whole and only what it SPENT is cut.
 */
export const KEYWORD_PERFORMANCE_LIMIT = 300;
/** Rows the search-terms report takes, dearest first. A page this long means
 *  there were probably more behind it. */
export const SEARCH_TERM_ROW_LIMIT = 500;
/** Keywords asked about in the last-spend pull: the dearest that converted
 *  nothing, which are the ones `dead_keyword` can raise a row for. */
export const LAST_SPEND_CANDIDATE_LIMIT = 120;
/** A dated pull this size or larger is treated as cut short and not used,
 *  because a missing day would read as an earlier stop. 120 keywords x 90 days
 *  is 10,800 at the very most. */
export const LAST_SPEND_ROW_LIMIT = 12_000;

/**
 * The negative keywords an account already holds, in the two shapes the rules
 * read them in — and each carrying its own answer to "was this read at all".
 *
 * NEITHER FIELD IS EVER AN EMPTY VALUE STANDING IN FOR A FAILED READ. An empty
 * set is an account that blocks nothing, which is a real state and reads
 * normally everywhere; a null is a run that could not look, which makes the
 * readings on top of it silent. The two used to be the same value and that is
 * the defect this shape exists to make impossible.
 */
export interface AccountNegatives {
  /**
   * Every negative text in the account, as one union, for the growth reading.
   * Null only where the query itself failed, because a text with no campaign
   * on it is still a negative somebody added.
   */
  all: Set<string> | null;
  /**
   * The same texts keyed by CAMPAIGN ID, which is the only scope a
   * `campaign_criterion` negative has, for the waste rule.
   *
   * Null where the query failed, AND where rows came back and not one of them
   * could be placed in a campaign. That second case is the systemic one: if
   * the id field stops arriving, every row drops, the map is empty, and an
   * empty map is indistinguishable from an account that blocks nothing — which
   * is the original defect wearing a different field name. One unplaceable row
   * among many is not that: it is dropped, and the worst it can cost is a
   * duplicate proposal, which is the cheap direction.
   */
  byCampaign: Map<string, Set<string>> | null;
}

/** `customers/{cid}/campaignCriteria/{campaignId}~{criterionId}` */
const CRITERION_RN = /\/campaignCriteria\/(\d+)~/;

/** Pure. Rows in, the two shapes out. Exported so a guard can drive it. */
export function shapeNegatives(rows: any[] | null): AccountNegatives {
  if (rows == null) return { all: null, byCampaign: null };
  const all = new Set<string>();
  const byCampaign = new Map<string, Set<string>>();
  let placed = 0;
  for (const r of rows) {
    const text = String(r?.campaign_criterion?.keyword?.text ?? "").trim().toLowerCase();
    if (!text) continue;
    all.add(text);
    const id = String(r?.campaign?.id ?? "")
      || CRITERION_RN.exec(String(r?.campaign_criterion?.resource_name ?? ""))?.[1]
      || "";
    if (!id) continue;
    placed += 1;
    const seen = byCampaign.get(id);
    if (seen) seen.add(text); else byCampaign.set(id, new Set([text]));
  }
  // Rows arrived and none of them could be placed: the campaign key did not
  // come back at all, so nothing here knows WHERE anything is blocked.
  if (all.size > 0 && placed === 0) return { all, byCampaign: null };
  return { all, byCampaign };
}

/**
 * What the run says about it. "UNREAD" and "0 in place" are different facts and
 * the line that reports them has to say which — the same distinction the
 * keyword-list line already makes a few fields along.
 */
export function negativesLine(n: AccountNegatives): string {
  if (n.all == null) return "    ⚠ negatives UNREAD — nothing will be proposed as a negative this run";
  if (n.byCampaign == null) {
    return `    ⚠ ${n.all.size} negatives read, none placeable in a campaign — nothing will be proposed as a negative this run`;
  }
  return `    · ${n.all.size} negatives in place across ${n.byCampaign.size} campaign(s)`;
}

/** Run a GAQL query, returning [] and logging rather than throwing — one
 *  unsupported field must not sink the whole audit. */
async function safeQuery(customer: any, label: string, gaql: string, onLog?: (s: string) => void): Promise<any[]> {
  try {
    return await customer.query(gaql);
  } catch (e: any) {
    const msg = e?.errors?.map((x: any) => x.message).join("; ") || e?.message || String(e);
    (onLog ?? console.log)(`    ⚠ ${label} query failed: ${msg.slice(0, 200)}`);
    customer.onQueryFailed?.(label);
    return [];
  }
}

/** The shared-list and account-level negatives, folded onto the campaign's own.
 *  Used by the audit and by the added operations just before a write. */
export async function readNegativeRules(
  customer: any, campaignRules: ReturnType<typeof shapeCampaignNegativeRules>, log: (m: string) => void,
): Promise<NegativeRuleFacts> {
  // THE TWO SOURCES THE PULL ABOVE NEVER SAW, both read-only GAQL, and both
  // allowed to fail without costing the first. A negative on a shared list
  // attached to a campaign, or on the account itself, blocks a query exactly
  // as a campaign's own does; leaving them out meant a query the account
  // already refuses was still recommended as a keyword. A failed read of
  // either is NAMED on the result and never read as "nothing is blocked
  // there" — it can only ever leave a blocked query listed, which is clutter.
  const sharedAttachRows = await tryQuery(customer, "shared negative list attachments", `
    SELECT campaign.id, shared_set.id, shared_set.name
      FROM campaign_shared_set
     WHERE shared_set.type = 'NEGATIVE_KEYWORDS'
       AND campaign_shared_set.status = 'ENABLED'`, log);
  const sharedCriterionRows = await tryQuery(customer, "shared negative list keywords", `
    SELECT shared_set.id, shared_set.name,
           shared_criterion.keyword.text, shared_criterion.keyword.match_type
      FROM shared_criterion
     WHERE shared_set.type = 'NEGATIVE_KEYWORDS'
       AND shared_set.status = 'ENABLED'
       AND shared_criterion.type = 'KEYWORD'`, log);
  // Account-level negatives are a LIST attached to the account; the criterion
  // itself has no keyword on it. Null = unread, [] = no list.
  const accountListRows = await tryQuery(customer, "account-level negative list", `
    SELECT customer_negative_criterion.negative_keyword_list.shared_set
      FROM customer_negative_criterion
     WHERE customer_negative_criterion.type = 'NEGATIVE_KEYWORD_LIST'`, log);
  let accountLists: string[] | null = accountListRows && accountListRows
    .map((r: any) => String(r.customer_negative_criterion?.negative_keyword_list?.shared_set ?? ""))
    .filter((rn: string) => /^customers\/\d+\/sharedSets\/\d+$/.test(rn));
  // A list row we cannot name is a list we did not read, never "no list".
  if (accountLists && accountLists.length < accountListRows!.length) {
    customer.onQueryFailed?.("account-level negative list");
    accountLists = null;
  }
  const accountNegRows = accountLists == null ? null : accountLists.length === 0 ? [] : await tryQuery(customer, "account-level negative keywords", `
    SELECT shared_criterion.keyword.text, shared_criterion.keyword.match_type
      FROM shared_criterion
     WHERE shared_criterion.type = 'KEYWORD'
       AND shared_set.resource_name IN (${accountLists.map((rn) => `'${rn}'`).join(", ")})`, log);
  return combineNegativeRules(
    campaignRules,
    shapeSharedNegativeRules(sharedAttachRows, sharedCriterionRows, matchType),
    shapeAccountNegativeRules(accountNegRows, matchType),
  );
}

/**
 * The same query, with the one distinction `safeQuery` cannot make: null when
 * the query threw, an array when it ran. Used only where an empty result is
 * itself a finding — an account with no conversion actions is broken, and a
 * query that failed is not, and the two must never be the same value.
 */
async function tryQuery(customer: any, label: string, gaql: string, onLog?: (s: string) => void): Promise<any[] | null> {
  try {
    return await customer.query(gaql);
  } catch (e: any) {
    const msg = e?.errors?.map((x: any) => x.message).join("; ") || e?.message || String(e);
    (onLog ?? console.log)(`    ⚠ ${label} query failed: ${msg.slice(0, 200)}`);
    customer.onQueryFailed?.(label);
    return null;
  }
}

export class GoogleAdsAdapter implements PlatformAdapter {
  readonly platform = "google_ads" as const;

  constructor(
    private readonly api: GoogleAdsApi,
    private readonly cfg: { loginCustomerId: string; refreshToken: string },
    private readonly onLog: (s: string) => void = console.log,
  ) {}

  private customerCache = new Map<string, any>();
  /** A read handle for readers that are not part of `read` (R208 search terms). */
  handle(accountId: string): Promise<any> { return this.customer(accountId); }
  private async customer(accountId: string): Promise<any> {
    const hit = this.customerCache.get(accountId);
    if (hit) return hit;
    const c = await openCustomer(this.api, this.cfg, accountId);
    this.customerCache.set(accountId, c);
    return c;
  }

  capabilities(): PlatformCapabilities {
    return {
      platform: "google_ads",
      label: "Google Ads",
      credentialed: Boolean(this.cfg.refreshToken),
      canChange: {
        budgets: true,
        bidStrategy: true,          // the API can; we deliberately have no guarded path
        keywords: true,
        negativeKeywords: true,
        audiences: true,
        targeting: true,
        statusChanges: true,
        // A served Google ad is effectively immutable: the API rejects edits to
        // an existing ad's text. "Changing an ad" means creating a new one and
        // pausing the old, which resubmits for policy review. On a
        // LegitScript-certified account that is a risk we do not take unattended.
        creativeEdit: false,
        creativeCreate: true,       // possible; deliberately out of our scope
        finalUrls: true,
        assetDetach: true,
      },
      guardedOps: ["budgets", "campaignNegatives", "removeCampaignNegatives", "keywordFinalUrls", "removeAssets", "dataExclusions"],
      notes: [
        "Ad copy is out of scope by policy, not by API limitation — OCH runs under LegitScript.",
        "Performance Max exposes asset groups, budget and (limited) signals; it does not expose keyword-level control, so PMax findings are budget/asset shaped only.",
        "Bid strategy changes are within the API but have no guarded path here — they become vendor briefs.",
        "A data exclusion tells Smart Bidding to ignore conversion data over a past date range. It is the one guarded operation that changes what the platform LEARNS rather than what it serves, it may cover at most 14 days, and the account is re-read over those exact dates before it is written — conversions backfill, and excluding a range that has since filled in throws real signal away.",
      ],
    };
  }

  // ── Read ───────────────────────────────────────────────────────────────────
  /** Labels of the queries the last `read` could not run. */
  readonly failedReads = new Set<string>();

  async read(ctx: AdapterContext): Promise<AuditInput> {
    this.failedReads.clear();
    const opened = await this.customer(ctx.accountId);
    const customer = {
      query: (q: string) => opened.query(q),
      onQueryFailed: (label: string) => { this.failedReads.add(label); },
    };
    const log = this.onLog;

    // Impression-share metrics are averaged over whatever window you ask for, so
    // a trailing-30 figure and a trailing-7 figure can differ enormously right
    // after a structural change. The rules run on the 30-day figure; the 7-day
    // one is pulled so the evidence lines can show both and nobody has to argue
    // about whose number is right.
    const campaignRows = await safeQuery(customer, "campaign 30d", `
      SELECT campaign.id, campaign.name, campaign.status, campaign.advertising_channel_type,
             campaign.resource_name, campaign.bidding_strategy_type,
             campaign.bidding_strategy,
             campaign.target_cpa.target_cpa_micros, campaign.target_roas.target_roas,
             campaign.maximize_conversions.target_cpa_micros,
             campaign.maximize_conversion_value.target_roas,
             campaign_budget.resource_name, campaign_budget.amount_micros, campaign_budget.explicitly_shared,
             metrics.cost_micros, metrics.clicks, metrics.impressions, metrics.conversions,
             metrics.search_impression_share, metrics.search_budget_lost_impression_share,
             metrics.search_rank_lost_impression_share
        FROM campaign
       WHERE segments.date DURING LAST_30_DAYS AND campaign.status = 'ENABLED'`, log);

    /**
     * PORTFOLIO BID STRATEGIES, and why the campaign fields alone are not
     * enough.
     *
     * A campaign on a SHARED (portfolio) strategy reports its type on
     * `campaign.bidding_strategy_type` and holds its target on the strategy
     * resource, not on the campaign. So a campaign on a portfolio Target CPA
     * returns no `campaign.target_cpa.target_cpa_micros` at all — and reading
     * that absence as "no target is set" would call every portfolio-managed
     * campaign in the book untargeted, which is the confident-and-wrong a
     * bid-target finding must never be.
     *
     * `tryQuery` returns NULL where the query failed, and null all the way
     * through is what makes the reading say it could not look rather than say
     * there is nothing there.
     */
    const strategyRows = await tryQuery(customer, "portfolio bid strategies", `
      SELECT bidding_strategy.id, bidding_strategy.type,
             bidding_strategy.target_cpa.target_cpa_micros,
             bidding_strategy.target_roas.target_roas,
             bidding_strategy.maximize_conversions.target_cpa_micros,
             bidding_strategy.maximize_conversion_value.target_roas
        FROM bidding_strategy`, log);
    const portfolioHasTarget: Map<string, boolean> | null = strategyRows
      ? new Map(strategyRows.map((r: any) => [
          String(r.bidding_strategy?.id ?? ""),
          [
            r.bidding_strategy?.target_cpa?.target_cpa_micros,
            r.bidding_strategy?.target_roas?.target_roas,
            r.bidding_strategy?.maximize_conversions?.target_cpa_micros,
            r.bidding_strategy?.maximize_conversion_value?.target_roas,
          ].some((v) => v != null && Number(v) > 0),
        ]))
      : null;
    /** A COST target's figure in micros: target CPA on the strategy, or the
     *  target CPA a Maximize Conversions strategy carries. A return-on-spend
     *  target is a ratio and is deliberately not a price, so it is not here. */
    const costTargetMicros = (...vals: unknown[]): number | null => {
      for (const v of vals) if (v != null && Number(v) > 0) return Number(v);
      return null;
    };
    const portfolioTargetMicros: Map<string, number | null> | null = strategyRows
      ? new Map(strategyRows.map((r: any) => [
          String(r.bidding_strategy?.id ?? ""),
          costTargetMicros(
            r.bidding_strategy?.target_cpa?.target_cpa_micros,
            r.bidding_strategy?.maximize_conversions?.target_cpa_micros,
          ),
        ]))
      : null;
    /** The digits at the tail of a resource name, or null. */
    const strategyIdOf = (rn: unknown): string | null => {
      const last = String(rn ?? "").trim().split("/").pop() ?? "";
      return /^\d+$/.test(last) ? last : null;
    };

    /** A target figure on the campaign's own strategy. Google returns one of
     *  these fields only where a target is set, so a nought and an absence are
     *  the same answer here: no target. */
    const campaignCarriesTarget = (r: any): boolean => [
      r.campaign?.target_cpa?.target_cpa_micros,
      r.campaign?.target_roas?.target_roas,
      r.campaign?.maximize_conversions?.target_cpa_micros,
      r.campaign?.maximize_conversion_value?.target_roas,
    ].some((v) => v != null && Number(v) > 0);

    /**
     * A target figure on the PORTFOLIO strategy this campaign is on.
     *
     * true  — it is on one and that one carries a target
     * false — it is on one and that one carries none, or it is on none at all
     * null  — it is on one and we could not read the strategies, so nothing
     *         here knows; the reading stays silent rather than guessing
     */
    const portfolioCarriesTarget = (r: any): boolean | null => {
      const id = strategyIdOf(r.campaign?.bidding_strategy);
      if (!id) return false;
      if (!portfolioHasTarget) return null;
      const hit = portfolioHasTarget.get(id);
      return hit == null ? null : hit;
    };

    // Null = unread, so no budget is moved off anything.
    const dailySpend = await readDailySpend(customer, new Date()).catch(() => null);
    // Null = unread, so no campaign is ranked against another on cost.
    const outcomes = await readOutcomeRows(customer, addDaysYmd(new Date().toISOString().slice(0, 10), -30), addDaysYmd(new Date().toISOString().slice(0, 10), -1))
      .then(outcomeReads).catch(() => null);
    const campaigns: CampaignRow[] = campaignRows.map((r: any) => ({
      id: String(r.campaign?.id ?? ""),
      name: String(r.campaign?.name ?? ""),
      // Decoded, not stringified: see ADVERTISING_CHANNEL_TYPE. enumName returns
      // null for a value the map does not know, and null reads as "not read"
      // rather than as "not a search campaign" — an unknown channel must not
      // silently switch the coverage check off.
      channelType: enumName(ADVERTISING_CHANNEL_TYPE, r.campaign?.advertising_channel_type),
      dailyBudgetMicros: Number(r.campaign_budget?.amount_micros ?? 0),
      budgetResourceName: r.campaign_budget?.resource_name ?? null,
      dailySpend: dailySpend?.get(String(r.campaign?.id ?? "")) ?? null,
      outcome: outcomes ? outcomes.get(String(r.campaign?.id ?? "")) : null,
      budgetShared: r.campaign_budget?.explicitly_shared == null ? null : Boolean(r.campaign_budget.explicitly_shared),
      costMicros: Number(r.metrics?.cost_micros ?? 0),
      clicks: Number(r.metrics?.clicks ?? 0),
      impressions: Number(r.metrics?.impressions ?? 0),
      conversions: Number(r.metrics?.conversions ?? 0),
      impressionShare: r.metrics?.search_impression_share != null ? Number(r.metrics.search_impression_share) : null,
      budgetLostShare: r.metrics?.search_budget_lost_impression_share != null ? Number(r.metrics.search_budget_lost_impression_share) : null,
      rankLostShare: r.metrics?.search_rank_lost_impression_share != null ? Number(r.metrics.search_rank_lost_impression_share) : null,
      resourceName: r.campaign?.resource_name ? String(r.campaign.resource_name) : null,
      bidStrategyType: enumName(BIDDING_STRATEGY_TYPE, r.campaign?.bidding_strategy_type),
      // Google returns a target field only where one is set, and a nought where
      // it is not. Both read as "no target", which for a Maximize strategy is
      // the answer that decides whether the conversion floor applies to it at
      // all — so it is computed from the fields that came back rather than left
      // null, and the campaign query either ran for every row or for none.
      hasBidTarget: campaignCarriesTarget(r) || portfolioCarriesTarget(r) === true,
      // Did this run get to LOOK at where the target would be? True where the
      // campaign holds its own strategy, and where it sits on a portfolio
      // strategy we successfully read. False where the strategy query failed
      // or the campaign points at a strategy that query did not return — and a
      // false here is what makes the bid-target reading stay silent instead of
      // reporting a target that may well be set.
      bidTargetRead: portfolioCarriesTarget(r) !== null,
      // The cost target's figure itself, so a target set ABOVE the recorded
      // ceiling can be told apart from no target. The campaign's own wins over
      // a portfolio's; null where neither carries a cost target.
      bidTargetMicros: costTargetMicros(
        r.campaign?.target_cpa?.target_cpa_micros,
        r.campaign?.maximize_conversions?.target_cpa_micros,
        portfolioTargetMicros?.get(strategyIdOf(r.campaign?.bidding_strategy) ?? "") ?? null,
      ),
    }));

    // ── Existing negatives, so we never propose a duplicate ───────────────
    // `tryQuery`, not `safeQuery`, and the distinction is the whole point: a
    // failed read used to arrive as an EMPTY SET, which every rule on top of
    // it read as "nothing is blocked in this account" — so the one check whose
    // job is to see a duplicate went confidently blind and proposed phrase
    // negatives that were already there. Null in, null out, and the readings
    // that depend on it go silent instead. Same call the keyword list two
    // blocks down already makes, and the same one `bidTargetRead` makes above.
    //
    // `campaign.id` rides along because a negative's scope is its own campaign
    // and a campaign is identified by its id. `campaign_criterion.resource_name`
    // is the fallback: it is `.../campaignCriteria/{campaignId}~{criterionId}`,
    // so the id is in it exactly rather than by inference.
    //
    // WHAT THIS PULL STILL DOES NOT SEE, said rather than left to be found:
    // shared negative keyword LISTS (`shared_set`, joined through
    // `campaign_shared_set`) and AD-GROUP level negatives are both absent, and
    // always have been. Both make this rule propose a negative that is already
    // in place, which is clutter — the cheap direction. Neither can cause a
    // false clear, which is the expensive one.
    const negRows = await tryQuery(customer, "negative keywords", `
      SELECT campaign.id, campaign_criterion.resource_name,
             campaign_criterion.keyword.text, campaign_criterion.keyword.match_type
        FROM campaign_criterion
       WHERE campaign_criterion.negative = TRUE AND campaign_criterion.type = 'KEYWORD'`, log);
    // The match type was always selected and never read. It is decoded here so
    // the query-promotion rule can tell an exact negative (blocks one query)
    // from a phrase or a broad one (blocks every query holding the words).
    const campaignRules = shapeCampaignNegativeRules(negRows, matchType);

    const negativeRules = await readNegativeRules(customer, campaignRules, log);
    if (negativeRules.unread.length) log(`    ⚠ could not read ${negativeRules.unread.join(" or ")} — a query one of them blocks can still be listed`);

    // The flat sets the waste rule and the growth reading stand on, with the
    // shared and account texts FOLDED IN so the waste rule stops proposing a
    // negative a shared list already holds. The base read is still the one
    // that decides null: a failed campaign read leaves both null.
    const negatives = shapeNegatives(negRows);
    let existingNegatives = negatives.all;
    let negativesByCampaign = negatives.byCampaign;
    if (existingNegatives && negativesByCampaign && negativeRules.byCampaign) {
      const allTexts = new Set(existingNegatives);
      const byCampaign = new Map<string, Set<string>>();
      for (const [id, set] of negativesByCampaign) byCampaign.set(id, new Set(set));
      for (const [id, rules] of negativeRules.byCampaign) {
        const set = byCampaign.get(id) ?? new Set<string>();
        for (const r of rules) { set.add(r.text); allTexts.add(r.text); }
        byCampaign.set(id, set);
      }
      for (const r of negativeRules.account) {
        allTexts.add(r.text);
        for (const c of campaigns) {
          const set = byCampaign.get(c.id) ?? new Set<string>();
          set.add(r.text);
          byCampaign.set(c.id, set);
        }
      }
      existingNegatives = allTexts;
      negativesByCampaign = byCampaign;
    }
    log(negativesLine({ all: existingNegatives, byCampaign: negativesByCampaign }));

    // ── Every keyword the account holds, as a SETTINGS read ────────────────
    // Not the `keyword_view` pull below: that one is filtered to
    // `cost_micros > 0` and capped at 300 rows, so a keyword that took no
    // clicks in the window is missing from it — and "missing from a
    // performance report" is not "not in the account". The promotion rule
    // proposes adding keywords, so it checks against the whole list or it
    // proposes nothing at all; `tryQuery` returns null on a failed read and
    // null is what makes the rule silent rather than confident.
    //
    // No date segment, so no metrics come back and the row count is the
    // account's keyword count rather than a window's worth of them.
    //
    // ── WHY THIS IS NOT FILTERED TO WHAT SERVES (fixed 2026-09-23) ─────────
    // It used to carry `AND ad_group.status = 'ENABLED' AND campaign.status =
    // 'ENABLED'`, and a reviewer found the consequence on a live account: the
    // rule told somebody to add a keyword the account already held, verbatim
    // and enabled, inside a PAUSED AD GROUP. The one check whose job is to see
    // a duplicate was the one thing that could not see it, while its own
    // evidence line claimed it had checked every keyword in the account.
    //
    // Whether a keyword can serve today does not change whether it exists, and
    // existence is the question the dedupe asks. Widened to paused ad groups
    // and to PAUSED CAMPAIGNS for the same reason: a second copy created
    // beside a paused one becomes a live duplicate the day anybody turns the
    // paused one back on, which is the same fault with a delay on it.
    //
    // REMOVED is left out at all three levels, and that is the one narrowing
    // left. A removed criterion, ad group or campaign cannot be turned back
    // on, so creating the keyword again is the right thing to do and calling
    // it a duplicate would suppress real work. The statuses ride along on
    // every row so the rules can say which of the two any match is.
    const kwListRows = await tryQuery(customer, "keyword list", `
      SELECT ad_group_criterion.resource_name,
             ad_group_criterion.keyword.text, ad_group_criterion.keyword.match_type,
             ad_group_criterion.status, ad_group_criterion.quality_info.quality_score,
             ad_group_criterion.quality_info.post_click_quality_score,
             ad_group_criterion.quality_info.search_predicted_ctr,
             ad_group_criterion.quality_info.creative_quality_score,
             ad_group_criterion.final_urls,
             ad_group.name, ad_group.status, campaign.id, campaign.name, campaign.status
        FROM ad_group_criterion
       WHERE ad_group_criterion.type = 'KEYWORD'
         AND ad_group_criterion.negative = FALSE
         AND ad_group_criterion.status IN ('ENABLED', 'PAUSED')
         AND ad_group.status IN ('ENABLED', 'PAUSED')
         AND campaign.status IN ('ENABLED', 'PAUSED')`, log);
    const existingKeywords: ExistingKeyword[] | null = kwListRows
      ? kwListRows.map((r: any) => ({
          text: String(r.ad_group_criterion?.keyword?.text ?? ""),
          matchType: matchType(r.ad_group_criterion?.keyword?.match_type),
          adGroupName: r.ad_group?.name ? String(r.ad_group.name) : null,
          campaignName: r.campaign?.name ? String(r.campaign.name) : null,
          campaignId: r.campaign?.id != null ? String(r.campaign.id) : null,
          // The keyword's own landing page. An empty list is "it inherits its
          // ad's", and an absent field (the query dropping it) is null — "not
          // read" — so the landing-page reading never mistakes one for the other.
          finalUrls: r.ad_group_criterion && "final_urls" in r.ad_group_criterion
            ? (Array.isArray(r.ad_group_criterion.final_urls) ? r.ad_group_criterion.final_urls.map(String) : [])
            : null,
          criterionResourceName: r.ad_group_criterion?.resource_name ? String(r.ad_group_criterion.resource_name) : null,
          // Over REST these arrive as integers, so an undecoded value would
          // compare equal to no status name and read as "not enabled" on every
          // keyword in every account, silently. Same indignity as the match
          // type above; `enumName` passes an unknown code through as itself.
          criterionStatus: enumName(ENTITY_STATUS, r.ad_group_criterion?.status),
          adGroupStatus: enumName(ENTITY_STATUS, r.ad_group?.status),
          campaignStatus: enumName(ENTITY_STATUS, r.campaign?.status),
          // Google reports no score until a keyword has served enough to earn
          // one. That is UNANSWERED, so it stays null; a nought here would be
          // counted as the worst possible score by anything reading it.
          qualityScore: r.ad_group_criterion?.quality_info?.quality_score != null
            ? Number(r.ad_group_criterion.quality_info.quality_score) : null,
          // The three parts of the score, decoded from Google's own bucket enum.
          // Over REST they are integers; UNKNOWN and UNSPECIFIED are not an
          // answer and read as null, never as "average".
          qsLandingPage: decodeQsBucket(r.ad_group_criterion?.quality_info?.post_click_quality_score),
          qsExpectedCtr: decodeQsBucket(r.ad_group_criterion?.quality_info?.search_predicted_ctr),
          qsAdRelevance: decodeQsBucket(r.ad_group_criterion?.quality_info?.creative_quality_score),
        })).filter((k: ExistingKeyword) => k.text.length > 0)
      : null;

    // GAQL's DURING literals stop at LAST_30_DAYS — there is no LAST_90_DAYS —
    // so the 90-day windows are an explicit BETWEEN range.
    const termRows = await safeQuery(customer, "search terms", `
      SELECT search_term_view.search_term, campaign.id, campaign.name, ad_group.name,
             metrics.cost_micros, metrics.clicks, metrics.impressions,
             metrics.conversions, metrics.all_conversions
        FROM search_term_view
       WHERE segments.date BETWEEN '${ctx.windowStart}' AND '${ctx.windowEnd}' AND metrics.cost_micros > 0
       ORDER BY metrics.cost_micros DESC
       LIMIT ${SEARCH_TERM_ROW_LIMIT}`, log);
    const searchTermsTruncated = termRows.length >= SEARCH_TERM_ROW_LIMIT;

    // The same query row can appear under several ad groups; the rules care
    // about the term's TOTAL cost in a campaign, so fold before evaluating —
    // otherwise a term split across three ad groups reads as three cheap terms
    // and slips under the waste floor.
    const termAcc = new Map<string, SearchTermRow>();
    for (const r of termRows) {
      const term = String(r.search_term_view?.search_term ?? "");
      const campaignId = String(r.campaign?.id ?? "");
      const key = `${campaignId}::${term.toLowerCase()}`;
      const prev = termAcc.get(key);
      const row: SearchTermRow = {
        term, campaignId,
        campaignName: String(r.campaign?.name ?? ""),
        adGroupName: r.ad_group?.name ? String(r.ad_group.name) : null,
        costMicros: Number(r.metrics?.cost_micros ?? 0),
        clicks: Number(r.metrics?.clicks ?? 0),
        conversions: Number(r.metrics?.conversions ?? 0),
        allConversions: Number(r.metrics?.all_conversions ?? 0),
      };
      if (!prev) { termAcc.set(key, row); continue; }
      prev.costMicros += row.costMicros;
      prev.clicks += row.clicks;
      prev.conversions += row.conversions;
      prev.allConversions += row.allConversions;
    }

    // Live criteria only. A keyword paused mid-window still carries its spend
    // for the trailing 90 days, so an unfiltered pull reports keywords that were
    // dealt with weeks ago as though they were open waste.
    const kwRows = await safeQuery(customer, "keywords", `
      SELECT ad_group_criterion.resource_name, ad_group_criterion.keyword.text,
             ad_group_criterion.keyword.match_type,
             ad_group_criterion.quality_info.quality_score,
             ad_group_criterion.final_urls,
             campaign.id, campaign.name, ad_group.name,
             metrics.cost_micros, metrics.clicks, metrics.conversions
        FROM keyword_view
       WHERE segments.date BETWEEN '${ctx.windowStart}' AND '${ctx.windowEnd}' AND metrics.cost_micros > 0
         AND ad_group_criterion.status = 'ENABLED'
         AND campaign.status = 'ENABLED'
       ORDER BY metrics.cost_micros DESC
       LIMIT ${KEYWORD_PERFORMANCE_LIMIT}`, log);

    // Ordered by spend, so what a cut drops is the cheap tail. That is the
    // right tail to lose and it is still a loss, so it is reported rather than
    // left to be assumed: a full page back means there was more behind it.
    // `dead_keyword` is the one rule reading this list, and it raises a row
    // per keyword rather than a total, so a cut costs rows and never makes a
    // count wrong. Quality score used to read this list too, which is how it
    // reported one keyword below the floor on an account holding three.
    const keywordsTruncated = kwRows.length >= KEYWORD_PERFORMANCE_LIMIT;

    const keywords: KeywordRow[] = kwRows.map((r: any) => ({
      criterionResourceName: String(r.ad_group_criterion?.resource_name ?? ""),
      text: String(r.ad_group_criterion?.keyword?.text ?? ""),
      matchType: matchType(r.ad_group_criterion?.keyword?.match_type),
      qualityScore: r.ad_group_criterion?.quality_info?.quality_score != null
        ? Number(r.ad_group_criterion.quality_info.quality_score) : null,
      campaignId: String(r.campaign?.id ?? ""),
      campaignName: String(r.campaign?.name ?? ""),
      adGroupName: r.ad_group?.name ? String(r.ad_group.name) : null,
      costMicros: Number(r.metrics?.cost_micros ?? 0),
      clicks: Number(r.metrics?.clicks ?? 0),
      conversions: Number(r.metrics?.conversions ?? 0),
      finalUrls: Array.isArray(r.ad_group_criterion?.final_urls) ? r.ad_group_criterion.final_urls.map(String) : [],
    }));

    // THE LAST DAY EACH CANDIDATE TOOK SPEND. The 90-day pull above sums the
    // window, so a keyword that stopped spending weeks ago kept the same total
    // on every run until the window rolled past it. Only the keywords the
    // dead-keyword rule can read are asked about (spent, converted nothing),
    // capped, in one dated query. A failed or capped read leaves the date null,
    // which the rule reads as "not read" and never as "still spending".
    const lastSpendCandidates = keywords
      .filter((k) => k.conversions === 0 && k.costMicros > 0 && k.criterionResourceName)
      .slice(0, LAST_SPEND_CANDIDATE_LIMIT);
    if (lastSpendCandidates.length > 0) {
      const names = lastSpendCandidates.map((k) => `'${k.criterionResourceName.replace(/'/g, "\\'")}'`).join(", ");
      const dated = await tryQuery(customer, "keyword last spend", `
        SELECT ad_group_criterion.resource_name, segments.date, metrics.cost_micros
          FROM keyword_view
         WHERE segments.date BETWEEN '${ctx.windowStart}' AND '${ctx.windowEnd}' AND metrics.cost_micros > 0
           AND ad_group_criterion.resource_name IN (${names})`, log);
      if (dated && dated.length < LAST_SPEND_ROW_LIMIT) {
        const last = new Map<string, string>();
        for (const r of dated) {
          const rn = String(r.ad_group_criterion?.resource_name ?? "");
          const d = String(r.segments?.date ?? "");
          if (rn && /^\d{4}-\d{2}-\d{2}$/.test(d) && (last.get(rn) ?? "") < d) last.set(rn, d);
        }
        for (const k of keywords) k.lastSpendOn = last.get(k.criterionResourceName) ?? null;
      } else if (dated) {
        log?.(`keyword last spend: ${dated.length} dated rows came back, at or over the ${LAST_SPEND_ROW_LIMIT} this run reads, so no last-spend date is used this run.`);
      }
    }

    // Scope to live ad groups in live campaigns. Filtering on ad_group_ad.status
    // alone still counts enabled ads sitting inside paused ad groups or paused
    // campaigns, which invents coverage gaps in parts of the account nobody runs.
    // `campaign.id` and `ad_group_ad.ad.final_urls` are here for the
    // landing-page reading: it asks whether every enabled ad in a campaign
    // sends its clicks to the site's front page, which needs the campaign each
    // ad belongs to (by id, never by name — two accounts can run campaigns
    // with the same name) and where the ad actually points.
    const adRows = await safeQuery(customer, "ads", `
      SELECT campaign.id, campaign.name, ad_group.id, ad_group.name,
             ad_group_ad.ad.id, ad_group_ad.ad.type, ad_group_ad.ad.final_urls,
             ad_group_ad.ad_strength, ad_group_ad.status
        FROM ad_group_ad
       WHERE ad_group_ad.status = 'ENABLED'
         AND ad_group.status = 'ENABLED'
         AND campaign.status = 'ENABLED'`, log);

    const ads: AdGroupAdRow[] = adRows.map(adGroupAdRow);

    // ── How much of each campaign's money the search-terms report shows ────
    // The SAME 30-day window the campaign figures above cover. That sameness
    // is the whole point: the 90-day term pull further up is capped at 500
    // rows and covers three months, so dividing it by a one-month campaign
    // cost is two numbers over two windows rather than a coverage share.
    // Zero-cost terms are excluded because they contribute nothing to the
    // numerator and are most of the rows on a large account.
    const coverageRows = await tryQuery(customer, "search term spend 30d", `
      SELECT campaign.id, metrics.cost_micros
        FROM search_term_view
       WHERE segments.date DURING LAST_30_DAYS AND metrics.cost_micros > 0`, log);
    // Null all the way through where the query failed. An empty map would say
    // "the report showed nothing", which on a working account is a finding,
    // and we would not have the evidence for it.
    let searchTermSpendByCampaign: Record<string, number> | null = null;
    if (coverageRows) {
      searchTermSpendByCampaign = {};
      for (const r of coverageRows) {
        const id = String((r as any).campaign?.id ?? "");
        if (!id) continue;
        searchTermSpendByCampaign[id] = (searchTermSpendByCampaign[id] ?? 0) + Number((r as any).metrics?.cost_micros ?? 0);
      }
    }

    // ── How long after the click this account's conversions arrive ─────────
    // The variable the OCH offline-conversion upload foundered on and which
    // nothing here has ever measured. Per campaign, because the readiness
    // reading is per campaign; folded and read in src/ads/bidding-readiness.ts.
    const lagRows = await tryQuery(customer, "conversion lag", `
      SELECT campaign.id, segments.conversion_lag_bucket, metrics.conversions
        FROM campaign
       WHERE segments.date BETWEEN '${ctx.windowStart}' AND '${ctx.windowEnd}'
         AND campaign.status = 'ENABLED'`, log);
    const conversionLag: ConversionLagRow[] | null = lagRows
      ? lagRows.map((r: any) => ({
          campaignId: String(r.campaign?.id ?? ""),
          bucket: enumName(CONVERSION_LAG_BUCKET, r.segments?.conversion_lag_bucket) ?? "UNKNOWN",
          conversions: Number(r.metrics?.conversions ?? 0),
        }))
      : null;

    // ── Day by day, so a silent column can be given a start and an end ─────
    // Without two dates there is nothing to tell the platform to ignore, and
    // the conversion reading below can only ever say the column is quiet now.
    const dailyRows = await tryQuery(customer, "daily conversions", `
      SELECT segments.date, metrics.clicks, metrics.conversions, metrics.cost_micros
        FROM customer
       WHERE segments.date BETWEEN '${ctx.windowStart}' AND '${ctx.windowEnd}'
       ORDER BY segments.date ASC`, log);
    const dailyConversions: DailyConversionRow[] | null = dailyRows
      ? dailyRows.map((r: any) => ({
          date: String(r.segments?.date ?? ""),
          clicks: Number(r.metrics?.clicks ?? 0),
          conversions: Number(r.metrics?.conversions ?? 0),
          costMicros: Number(r.metrics?.cost_micros ?? 0),
        })).filter((d: DailyConversionRow) => d.date.length === 10)
      : null;

    // ── Who the platform calls limited by search volume (ruleset 12) ───────
    const volumeLimit = await this.readVolumeLimit(customer);

    // ── Conversion tracking ────────────────────────────────────────────────
    // Read last and read carefully, because every rule above it judges a
    // campaign on "converted" or "converted nothing" and a failed read here
    // looks exactly like an account with no conversion actions. `tryQuery`
    // exists for that one distinction: it returns null when the query threw
    // and [] when the account genuinely has nothing.
    const tracking = await this.readTracking(customer, ctx);

    return {
      platform: "google_ads",
      accountId: ctx.accountId,
      windowStart: ctx.windowStart,
      windowEnd: ctx.windowEnd,
      campaigns,
      searchTerms: Array.from(termAcc.values()),
      keywords,
      ads,
      existingNegatives,
      negativesByCampaign,
      negativeRules,
      protectedPatterns: ctx.protectedPatterns,
      tracking,
      conversionLag,
      dailyConversions,
      volumeLimit,
      searchTermSpendByCampaign,
      existingKeywords,
      keywordsTruncated,
      searchTermsTruncated,
      // The client's own economics are not the platform's to know. They are
      // read from Postgres by the caller (src/ads-findings-run.ts) and merged
      // onto the input, which keeps this adapter what it is: one vendor's API.
      economics: null,
    };
  }

  /**
   * What the platform says about each campaign's status, and what each campaign
   * spent on the last weekdays, for the "limited by search volume" reading.
   *
   * THREE SEPARATE READS, each allowed to fail without costing the others, and
   * each failure arriving as NULL (never as an empty set, which would read as
   * "nothing is limited"):
   *   1. the account's time zone, because "the last seven weekdays" is a
   *      statement about the account's own calendar and a day still in progress
   *      there would count as under-spending;
   *   2. the campaigns' primary status and its reasons, in a query of their own
   *      so an API version that lacks the fields costs this reading and not the
   *      campaign query every other rule stands on;
   *   3. the daily spend by campaign over the fortnight ending the last complete
   *      day, which is every weekday the reading can reach.
   */
  private async readVolumeLimit(customer: any): Promise<VolumeLimitFacts> {
    const log = this.onLog;
    const tzRows = await tryQuery(customer, "account time zone", `SELECT customer.time_zone FROM customer LIMIT 1`, log);
    const today = accountDay(new Date(), tzRows?.[0]?.customer?.time_zone ? String(tzRows[0].customer.time_zone) : null);
    const throughDate = today ? addDaysYmd(today, -1) : null;

    const statusRows = await tryQuery(customer, "campaign status reasons", `
      SELECT campaign.id, campaign.primary_status, campaign.primary_status_reasons, campaign.start_date_time,
             campaign_budget.explicitly_shared
        FROM campaign
       WHERE campaign.status = 'ENABLED'`, log);
    const status: VolumeLimitFacts["status"] = statusRows
      ? Object.fromEntries(statusRows.map((r: any) => [String(r.campaign?.id ?? ""), statusFactsFromRow(r)]))
      : null;

    let dailySpend: VolumeLimitFacts["dailySpend"] = null;
    if (throughDate) {
      const rows = await tryQuery(customer, "daily spend by campaign", `
        SELECT campaign.id, segments.date, metrics.cost_micros
          FROM campaign
         WHERE segments.date BETWEEN '${addDaysYmd(throughDate, -13)}' AND '${throughDate}'
           AND campaign.status = 'ENABLED'`, log);
      if (rows) {
        dailySpend = {};
        for (const r of rows as any[]) {
          const id = String(r.campaign?.id ?? "");
          const date = String(r.segments?.date ?? "");
          if (!id || date.length !== 10) continue;
          (dailySpend[id] ??= []).push({ date, costMicros: Number(r.metrics?.cost_micros ?? 0) });
        }
      }
    }
    return { throughDate, status, dailySpend };
  }

  /**
   * What the account says about its own conversion tracking.
   *
   * Three reads, in falling order of how much they tell us, and each one is
   * allowed to fail without costing the others:
   *   1. the account-level tracking status — the one field that answers
   *      "is anything configured at all";
   *   2. the conversion actions WITH what each has recorded over the window;
   *   3. the same actions without metrics, where (2) is not available on this
   *      API version — in which case every count comes back null and the rules
   *      refuse to argue from a nought they did not read.
   */
  private async readTracking(customer: any, ctx: AdapterContext): Promise<TrackingFacts> {
    const log = this.onLog;

    const statusRows = await safeQuery(customer, "conversion tracking status", `
      SELECT customer.id, customer.conversion_tracking_setting.conversion_tracking_status
        FROM customer LIMIT 1`, log);
    const status = enumName(TRACKING_STATUS, statusRows[0]?.customer?.conversion_tracking_setting?.conversion_tracking_status);

    const map = (r: any, recorded: number | null): ConversionActionRow => ({
      id: String(r.conversion_action?.id ?? ""),
      name: String(r.conversion_action?.name ?? ""),
      status: enumName(CONVERSION_STATUS, r.conversion_action?.status),
      category: enumName(CONVERSION_CATEGORY, r.conversion_action?.category),
      actionType: enumName(CONVERSION_TYPE, r.conversion_action?.type),
      primaryForGoal: r.conversion_action?.primary_for_goal != null
        ? Boolean(r.conversion_action.primary_for_goal) : null,
      countsIntoConversionsColumn: r.conversion_action?.include_in_conversions_metric != null
        ? Boolean(r.conversion_action.include_in_conversions_metric) : null,
      conversionsInWindow: recorded,
      // What the account already says a conversion on this action is worth.
      // Read so the proxy-value reading can tell an account with no value from
      // one that already has a better figure than anything we could model.
      defaultValue: r.conversion_action?.value_settings?.default_value != null
        ? Number(r.conversion_action.value_settings.default_value) : null,
      alwaysUseDefaultValue: r.conversion_action?.value_settings?.always_use_default_value != null
        ? Boolean(r.conversion_action.value_settings.always_use_default_value) : null,
    });

    const withMetrics = await tryQuery(customer, "conversion actions (with metrics)", `
      SELECT conversion_action.id, conversion_action.name, conversion_action.status,
             conversion_action.category, conversion_action.type,
             conversion_action.primary_for_goal, conversion_action.include_in_conversions_metric,
             conversion_action.value_settings.default_value,
             conversion_action.value_settings.always_use_default_value,
             metrics.all_conversions
        FROM conversion_action
       WHERE segments.date BETWEEN '${ctx.windowStart}' AND '${ctx.windowEnd}'`, log);

    if (withMetrics) {
      // The resource returns one row per action per segment on some versions,
      // so fold by action id rather than trusting one row each.
      const acc = new Map<string, ConversionActionRow>();
      for (const r of withMetrics) {
        const row = map(r, Number(r.metrics?.all_conversions ?? 0));
        const prev = acc.get(row.id);
        if (!prev) { acc.set(row.id, row); continue; }
        prev.conversionsInWindow = (prev.conversionsInWindow ?? 0) + (row.conversionsInWindow ?? 0);
      }
      return { status, actions: Array.from(acc.values()) };
    }

    const settingsOnly = await tryQuery(customer, "conversion actions (settings only)", `
      SELECT conversion_action.id, conversion_action.name, conversion_action.status,
             conversion_action.category, conversion_action.type,
             conversion_action.primary_for_goal, conversion_action.include_in_conversions_metric,
             conversion_action.value_settings.default_value,
             conversion_action.value_settings.always_use_default_value
        FROM conversion_action`, log);

    // Null all the way through where nothing came back. An empty array here
    // would say "this account has no conversion actions", which is a finding,
    // and we do not have the evidence for it.
    return { status, actions: settingsOnly ? settingsOnly.map((r: any) => map(r, null)) : null };
  }

  // ── Validate / apply / rollback ────────────────────────────────────────────
  // All three go through the CLI's own guarded function. `validate` is
  // applyChangeSet with apply:false, which is exactly the dry run the CLI does —
  // every operation is sent to Google with validate_only and nothing is written.
  private accountForOps = "";
  /** Set before validate/apply/rollback — these verbs carry no account in their
   *  signature (the interface is deliberately narrow), so the caller binds one. */
  bindAccount(accountId: string) { this.accountForOps = accountId; }

  private changeSetFor(op: string, body: unknown, protectedPatterns: string[] = []): ChangeSet {
    const cs: ChangeSet = { client: "(bound)", protectedPatterns };
    // The op name comes from a finding's stored payload, which the rules engine
    // wrote from a fixed set — but cast through unknown rather than asserting a
    // ChangeSet has an index signature, so a typo lands as an ignored key
    // instead of a type error nobody reads.
    (cs as unknown as Record<string, unknown>)[op] = body;
    return cs;
  }

  /** `facts` are the client's records the added operations are checked against. */
  async validate(op: string, body: unknown, protectedPatterns: string[] = [], facts: OpsFacts | null = null): Promise<ValidationResult> {
    if (!this.accountForOps) throw new Error("bindAccount() first.");
    const customer = await this.customer(this.accountForOps);
    try {
      const out = await applyChangeSet(customer, this.accountForOps, this.changeSetFor(op, body, protectedPatterns), { apply: false, onLog: this.onLog, facts });
      return { ok: true, serverValidated: true, message: out.log.join("\n") };
    } catch (e: any) {
      const msg = e?.errors?.map((x: any) => x.message).join("; ") || (e instanceof Error ? e.message : String(e));
      return { ok: false, serverValidated: true, message: msg };
    }
  }

  async apply(op: string, body: unknown, protectedPatterns: string[] = [], facts: OpsFacts | null = null): Promise<ApplyResult> {
    if (!this.accountForOps) throw new Error("bindAccount() first.");
    const customer = await this.customer(this.accountForOps);
    try {
      const out = await applyChangeSet(
        customer, this.accountForOps, this.changeSetFor(op, body, protectedPatterns),
        { apply: true, onLog: this.onLog, facts },
      );
      // No prior values means nothing was actually changed, or something was
      // changed we cannot reverse. Either way, do not report success — the
      // caller treats a null here as a hard failure and will not mark the
      // finding applied.
      const priorValues = out.priorValues.length ? out.priorValues : null;
      return {
        ok: priorValues != null,
        message: out.log.join("\n"),
        result: out.results,
        priorValues,
        rollbackPlan: out.rollback,
      };
    } catch (e: any) {
      const msg = e?.errors?.map((x: any) => x.message).join("; ") || (e instanceof Error ? e.message : String(e));
      return { ok: false, message: msg, result: null, priorValues: null, rollbackPlan: [], createdAds: e?.createdAds };
    }
  }

  async rollback(priorValues: unknown): Promise<ApplyResult> {
    if (!this.accountForOps) throw new Error("bindAccount() first.");
    const customer = await this.customer(this.accountForOps);
    const pv = (Array.isArray(priorValues) ? priorValues : []) as PriorValue[];
    try {
      const out = await rollbackChangeSet(customer, pv, { apply: true, onLog: this.onLog });
      return {
        ok: true,
        message: out.log.join("\n"),
        result: { restored: out.restored, manual: out.manual },
        priorValues: null,
        rollbackPlan: out.manual,
      };
    } catch (e: any) {
      const msg = e?.errors?.map((x: any) => x.message).join("; ") || (e instanceof Error ? e.message : String(e));
      return { ok: false, message: msg, result: null, priorValues: null, rollbackPlan: [] };
    }
  }

  // ── Verify ─────────────────────────────────────────────────────────────────
  /**
   * Re-read the metrics for the entity a change was made to, over an explicit
   * window. The 14/28-day after-check calls this twice — once for the window
   * before the change, once after — so a result is a comparison, not a snapshot.
   */
  async verify(entityType: string, entityId: string, windowStart: string, windowEnd: string): Promise<VerifyMetrics> {
    const accountId = this.accountForOps;
    if (!accountId) throw new Error("bindAccount() first.");
    const customer = await this.customer(accountId);
    const between = `segments.date BETWEEN '${windowStart}' AND '${windowEnd}'`;

    // A campaign-scoped finding measures that campaign. Anything account-scoped
    // (or an entity whose id is a synthetic key like "<campaign>:wasted_terms")
    // measures the account, because that is the level the change actually moved.
    const campaignId = entityType === "campaign" ? entityId.split(":")[0] : "";
    const gaql = campaignId
      ? `SELECT metrics.cost_micros, metrics.clicks, metrics.impressions, metrics.conversions
           FROM campaign WHERE ${between} AND campaign.id = ${campaignId}`
      : `SELECT metrics.cost_micros, metrics.clicks, metrics.impressions, metrics.conversions
           FROM customer WHERE ${between}`;

    // STRICT, unlike the audit reads: a failed query throws, because [] summed
    // is a window of zeros and callers store it as a measurement.
    assertWindowComplete(windowEnd);
    let rows: any[];
    try {
      rows = await customer.query(gaql);
    } catch (e: any) {
      const msg = e?.errors?.map((x: any) => x.message).join("; ") || e?.message || String(e);
      this.onLog(`    ⚠ verify ${entityType} query failed: ${String(msg).slice(0, 200)}`);
      throw new VerifyReadError(classifyReadError(String(msg)), `Google Ads verify ${entityType} ${windowStart}..${windowEnd}: ${String(msg).slice(0, 200)}`);
    }
    const metrics = rows.reduce(
      (acc, r: any) => ({
        costMicros: acc.costMicros + Number(r.metrics?.cost_micros ?? 0),
        clicks: acc.clicks + Number(r.metrics?.clicks ?? 0),
        impressions: acc.impressions + Number(r.metrics?.impressions ?? 0),
        conversions: acc.conversions + Number(r.metrics?.conversions ?? 0),
      }),
      { costMicros: 0, clicks: 0, impressions: 0, conversions: 0 },
    );
    return { metrics, windowStart, windowEnd };
  }
}
