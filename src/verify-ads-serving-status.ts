#!/usr/bin/env tsx
/**
 * Serving status, keyword share, search term status and call length: the pure parts.
 * No ad account, no network, no credential.
 *
 *   npm run verify-ads-serving-status
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { enums } from "google-ads-api";
import {
  ASSET_GROUP_ASSETS_GAQL, TEXT_MAX, UNRECOGNISED, buildServingRows, enumName, normalizeAd, normalizeAssetGroup, normalizeAssetGroupAsset,
  normalizeCampaign, normalizeKeyword, GAQL_BY_PART,
} from "./ads/serving-status.js";
import { KEYWORD_SHARE_GAQL, buildKeywordRows, mergeKeywordShare, shareValue } from "./ads/keyword-metrics.js";
import { normalizeSearchTermDay } from "./ads/search-term-days.js";
import { normalizeConversionAction } from "./ads/structure-snapshot.js";

let failures = 0;
const ok = (label: string, cond: boolean, detail = "") => {
  console.log(`  ${cond ? "✅" : "❌"} ${label}${detail ? ` — ${detail}` : ""}`);
  if (!cond) failures++;
};
const here = dirname(fileURLToPath(import.meta.url));
const e: any = enums;

console.log("\n1. Enums decode to names");
ok("an integer becomes its name", enumName(enums.CampaignPrimaryStatus, e.CampaignPrimaryStatus.LIMITED) === "LIMITED");
ok("a name passes through", enumName(enums.CampaignPrimaryStatus, "ELIGIBLE") === "ELIGIBLE");
ok("an unknown integer is UNRECOGNISED, not its digits", enumName(enums.CampaignPrimaryStatus, 9999) === UNRECOGNISED);
ok("null is null", enumName(enums.CampaignPrimaryStatus, null) === null && enumName(enums.CampaignPrimaryStatus, undefined) === null);

console.log("\n2. Normalizers");
const camp = normalizeCampaign({ campaign: { id: "1", name: "Brand", status: e.CampaignStatus.ENABLED, primary_status: e.CampaignPrimaryStatus.LIMITED, primary_status_reasons: [e.CampaignPrimaryStatusReason.BUDGET_CONSTRAINED], advertising_channel_type: e.AdvertisingChannelType.SEARCH } });
ok("campaign names status, primary status, reasons (JSON of names), channel", camp?.status === "ENABLED" && camp.primaryStatus === "LIMITED" && camp.primaryStatusReasons === '["BUDGET_CONSTRAINED"]' && camp.channelType === "SEARCH");
ok("a campaign with no reasons has NULL reasons", normalizeCampaign({ campaign: { id: "2", primary_status_reasons: [] } })?.primaryStatusReasons === null);
ok("a row with no id is dropped", normalizeCampaign({ campaign: {} }) === null);
ok("asset group", normalizeAssetGroup({ campaign: { id: "1" }, asset_group: { id: "7", name: "G", ad_strength: e.AdStrength.POOR } })?.adStrength === "POOR");
const long = "x".repeat(300);
const asset = normalizeAssetGroupAsset({ campaign: { id: "1" }, asset_group: { id: "7" }, asset: { id: "9", text_asset: { text: long } }, asset_group_asset: { field_type: e.AssetFieldType.HEADLINE, status: e.AssetLinkStatus.ENABLED, policy_summary: { approval_status: e.PolicyApprovalStatus.DISAPPROVED, review_status: e.PolicyReviewStatus.REVIEWED, policy_topic_entries: [{ topic: "HEALTH_IN_PERSONALIZED_ADS" }] } } });
ok("asset text is cut to 120", asset?.name?.length === TEXT_MAX);
ok("asset id shape and topics", asset?.entityId === "7:9:HEADLINE" && asset.policyTopics === '["HEALTH_IN_PERSONALIZED_ADS"]' && asset.approvalStatus === "DISAPPROVED");
ok("an APPROVED asset is not kept", normalizeAssetGroupAsset({ asset_group: { id: "7" }, asset: { id: "9" }, asset_group_asset: { field_type: e.AssetFieldType.HEADLINE, policy_summary: { approval_status: e.PolicyApprovalStatus.APPROVED } } }) === null);
ok("an asset with no approval read is not called approved or kept", normalizeAssetGroupAsset({ asset_group: { id: "7" }, asset: { id: "9" }, asset_group_asset: { field_type: e.AssetFieldType.HEADLINE } }) === null);
ok("ad", normalizeAd({ campaign: { id: "1" }, ad_group: { id: "5" }, ad_group_ad: { ad: { id: "6" }, status: e.AdGroupAdStatus.ENABLED, policy_summary: { approval_status: e.PolicyApprovalStatus.APPROVED_LIMITED } } })?.approvalStatus === "APPROVED_LIMITED");
const kw = normalizeKeyword({ campaign: { id: "1" }, ad_group: { id: "5" }, ad_group_criterion: { criterion_id: "8", keyword: { text: "k", match_type: e.KeywordMatchType.PHRASE }, cpc_bid_micros: "1500000", primary_status: e.AdGroupCriterionPrimaryStatus.NOT_ELIGIBLE, primary_status_reasons: [e.AdGroupCriterionPrimaryStatusReason.AD_GROUP_CRITERION_PAUSED] } });
ok("keyword id shape, match type, bid, absent effective bid is NULL", kw?.entityId === "ag:5:8" && kw.matchType === "PHRASE" && kw.cpcBidMicros === 1_500_000 && kw.effectiveCpcBidMicros === null);
ok("one row per entity", buildServingRows("campaigns", [{ campaign: { id: "1" } }, { campaign: { id: "1" } }]).length === 1);

console.log("\n3. Keyword share");
ok("0.0999 is kept, absent is NULL, '--' is NULL", shareValue(0.0999) === 0.0999 && shareValue(undefined) === null && shareValue("--") === null && shareValue(0) === 0);
const base = buildKeywordRows([{ campaign: { id: "1" }, ad_group: { id: "5" }, ad_group_criterion: { criterion_id: "8", keyword: { text: "k" } }, metrics: { impressions: 3, clicks: 1, cost_micros: 5 } }]);
ok("a keyword before the share read has NULL share", base[0]!.searchImpressionShare === null && base[0]!.searchRankLostIs === null && base[0]!.searchBudgetLostIs === null);
const merged = mergeKeywordShare(base, [{ ad_group: { id: "5" }, ad_group_criterion: { criterion_id: "8" }, metrics: { search_impression_share: 0.42 } }]);
ok("merged on ad group + criterion; absent rank-lost stays NULL, budget-lost NULL", merged[0]!.searchImpressionShare === 0.42 && merged[0]!.searchRankLostIs === null && merged[0]!.searchBudgetLostIs === null);
ok("an unmatched keyword stays NULL", mergeKeywordShare(base, [{ ad_group: { id: "5" }, ad_group_criterion: { criterion_id: "99" }, metrics: { search_impression_share: 0.9 } }])[0]!.searchImpressionShare === null);
ok("the share query is read-only and selects no budget-lost field", /^\s*SELECT/.test(KEYWORD_SHARE_GAQL) && !/budget_lost/.test(KEYWORD_SHARE_GAQL));

console.log("\n4. Search term status and call length");
const term = (status: unknown) => normalizeSearchTermDay({ campaign: { id: "1" }, ad_group: { id: "2" }, search_term_view: { search_term: "a b", status }, segments: { date: "2026-01-01" }, metrics: {} });
ok("term status decodes to a name", term(e.SearchTermTargetingStatus.EXCLUDED)?.termStatus === "EXCLUDED" && term(e.SearchTermTargetingStatus.ADDED_EXCLUDED)?.termStatus === "ADDED_EXCLUDED");
ok("absent term status is NULL", term(undefined)?.termStatus === null);
const ca = (v: unknown) => normalizeConversionAction({ conversion_action: { id: "3", phone_call_duration_seconds: v } })?.attrs.callLengthSeconds;
ok("call length is a number, absent is null", ca(60) === 60 && ca(undefined) === null && ca(null) === null);

console.log("\n5. Read-only");
for (const f of ["ads/serving-status.ts", "ads-serving-status.ts"]) {
  const src = readFileSync(join(here, f), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
  ok(`${f} calls no mutate, apply or remove`, !/\.(mutate|apply|dismiss)\w*\(|mutateResources|\.remove\(/i.test(src));
}
ok("every query is a SELECT", Object.values(GAQL_BY_PART).every((q) => /^\s*SELECT/.test(q)) && /^\s*SELECT/.test(ASSET_GROUP_ASSETS_GAQL));

if (failures) { console.error(`\n${failures} check(s) failed.`); process.exit(1); }
console.log("\nAll checks passed.");
