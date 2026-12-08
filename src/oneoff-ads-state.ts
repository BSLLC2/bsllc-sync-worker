#!/usr/bin/env tsx
/**
 * READ ONLY. Prints one Google Ads account's live state so a person can build a
 * Google Ads Editor import against it: every campaign's budget, bid strategy and
 * targets, impression share (lost to budget vs rank), month-to-date and 30-day
 * results; ad group bids; keywords with Quality Score and its three parts; top
 * search terms; primary conversion actions. Every call is a GAQL SELECT.
 *
 *   npm run oneoff-ads-state -- --client=ohio-community-health
 *
 * Runs through agent-readonly-run.yml (oneoff-* gets --dry-run appended, which
 * this script ignores: it never writes anything anywhere).
 */
import "dotenv/config";
import pg from "pg";
import { GoogleAdsApi, enums } from "google-ads-api";
import { loadConfig, digitsOnly } from "./config.js";

const slugify = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
const usd = (micros: unknown) => (micros == null ? "-" : `$${(Number(micros) / 1_000_000).toFixed(2)}`);
const pct = (v: unknown) => (v == null || v === "" ? "-" : `${(Number(v) * 100).toFixed(1)}%`);
const n1 = (v: unknown) => (v == null ? "-" : Number(v).toFixed(1));
const name = (e: Record<string | number, string | number>, v: unknown) => String((e as any)[Number(v)] ?? v ?? "-");

async function q(customer: any, label: string, gaql: string): Promise<any[]> {
  try { return await customer.query(gaql); } catch (e: any) {
    const msg = e?.errors?.map((x: any) => x.message).join("; ") || e?.message || String(e);
    console.log(`  [could not read ${label}] ${msg.slice(0, 200)}`);
    return [];
  }
}

function ymd(d: Date) { return d.toISOString().slice(0, 10); }

const PART = (process.argv.slice(2).find((a) => a.startsWith("--part="))?.slice(7) || "all").trim();

async function account(api: GoogleAdsApi, cfg: ReturnType<typeof loadConfig>, label: string, id: string) {
  console.log(`\n${"=".repeat(80)}\n${label} [${id}]  READ ONLY\n${"=".repeat(80)}`);
  let c: any;
  try { c = api.Customer({ customer_id: id, login_customer_id: cfg.loginCustomerId, refresh_token: cfg.refreshToken }); await c.query(`SELECT customer.id FROM customer LIMIT 1`); }
  catch { c = api.Customer({ customer_id: id, refresh_token: cfg.refreshToken }); }

  const now = new Date();
  const mStart = ymd(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)));
  const yday = ymd(new Date(Date.now() - 86_400_000));

  if (PART === "7") {
    const ag = await q(c, "ad groups", `SELECT campaign.name, ad_group.name, ad_group.status, ad_group.primary_status FROM ad_group WHERE campaign.status = 'ENABLED' AND ad_group.status != 'REMOVED'`);
    for (const r of ag) console.log(`adgroup "${r.campaign.name}" > "${r.ad_group.name}" ${name(enums.AdGroupStatus, r.ad_group.status)} ${name(enums.AdGroupPrimaryStatus, r.ad_group.primary_status)}`);
    const kw = await q(c, "dayton keywords", `SELECT ad_group.name, ad_group_criterion.keyword.text, ad_group_criterion.status, ad_group_criterion.approval_status FROM keyword_view WHERE ad_group.name = 'Dayton & Middletown'`);
    for (const r of kw) console.log(`dkw "${r.ad_group_criterion.keyword?.text}" ${name(enums.AdGroupCriterionStatus, r.ad_group_criterion.status)} ${name(enums.AdGroupCriterionApprovalStatus, r.ad_group_criterion.approval_status)}`);
    const ads = await q(c, "dayton ads", `SELECT ad_group.name, ad_group_ad.status, ad_group_ad.policy_summary.approval_status, ad_group_ad.policy_summary.review_status, ad_group_ad.ad.final_urls FROM ad_group_ad WHERE ad_group.name = 'Dayton & Middletown'`);
    for (const r of ads) console.log(`dad ${name(enums.AdGroupAdStatus, r.ad_group_ad.status)} ${name(enums.PolicyApprovalStatus, r.ad_group_ad.policy_summary?.approval_status)} ${name(enums.PolicyReviewStatus, r.ad_group_ad.policy_summary?.review_status)} ${(r.ad_group_ad.ad?.final_urls || []).join(",")}`);
    const cs = await q(c, "budgets", `SELECT campaign.name, campaign.primary_status, campaign_budget.amount_micros FROM campaign WHERE campaign.status = 'ENABLED'`);
    for (const r of cs) console.log(`camp "${r.campaign.name}" ${name(enums.CampaignPrimaryStatus, r.campaign.primary_status)} ${usd(r.campaign_budget.amount_micros)}`);
    return;
  }
  if (PART === "6") {
    const os = await q(c, "opt score", `SELECT customer.optimization_score FROM customer`);
    for (const r of os) console.log(`optscore account ${pct(r.customer.optimization_score)}`);
    const cs = await q(c, "campaigns now", `SELECT campaign.name, campaign.status, campaign.primary_status, campaign.primary_status_reasons, campaign.optimization_score, campaign.bidding_strategy_type, campaign.target_cpa.target_cpa_micros, campaign.maximize_conversions.target_cpa_micros, campaign_budget.amount_micros FROM campaign WHERE campaign.status = 'ENABLED'`);
    for (const r of cs) console.log(`camp "${r.campaign.name}" ${name(enums.CampaignPrimaryStatus, r.campaign.primary_status)} [${(r.campaign.primary_status_reasons || []).map((x: any) => name(enums.CampaignPrimaryStatusReason, x)).join(",")}] budget ${usd(r.campaign_budget.amount_micros)} ${name(enums.BiddingStrategyType, r.campaign.bidding_strategy_type)} tcpa ${usd(r.campaign.target_cpa?.target_cpa_micros ?? r.campaign.maximize_conversions?.target_cpa_micros)} opt ${pct(r.campaign.optimization_score)}`);
    const ag = await q(c, "asset groups now", `SELECT campaign.name, asset_group.name, asset_group.status, asset_group.primary_status, asset_group.primary_status_reasons, asset_group.ad_strength FROM asset_group WHERE asset_group.status != 'REMOVED'`);
    for (const r of ag) console.log(`ag "${r.campaign.name}" > "${r.asset_group.name}" ${name(enums.AssetGroupStatus, r.asset_group.status)} ${name(enums.AssetGroupPrimaryStatus, r.asset_group.primary_status)} [${(r.asset_group.primary_status_reasons || []).map((x: any) => name(enums.AssetGroupPrimaryStatusReason, x)).join(",")}] strength ${name(enums.AdStrength, r.asset_group.ad_strength)}`);
    const rec = await q(c, "recommendations", `SELECT recommendation.type, recommendation.campaign, recommendation.dismissed FROM recommendation`);
    const camps: Record<string, string> = {};
    for (const r of await q(c, "campaign names", `SELECT campaign.resource_name, campaign.name FROM campaign`)) camps[r.campaign.resource_name] = r.campaign.name;
    for (const r of rec) { const i = r.recommendation.impact; console.log(`rec ${name(enums.RecommendationType, r.recommendation.type)} "${camps[r.recommendation.campaign] ?? "account"}" dismissed=${!!r.recommendation.dismissed}`); void i; }
    if (!rec.length) console.log("rec none returned");
    return;
  }
  if (PART === "5") {
    const ag = await q(c, "all asset groups", `SELECT campaign.id, campaign.name, asset_group.id, asset_group.name, asset_group.status FROM asset_group WHERE campaign.id = 23174695410`);
    for (const r of ag) console.log(`ag "${r.campaign.name}" > "${r.asset_group.name}" id=${r.asset_group.id} ${name(enums.AssetGroupStatus, r.asset_group.status)}`);
    if (!ag.length) console.log("ag none, not even removed");
    const ev = await q(c, "recent events", `SELECT change_event.change_date_time, change_event.change_resource_type, change_event.resource_change_operation, change_event.client_type, change_event.change_resource_name, campaign.name FROM change_event WHERE change_event.change_date_time >= '${ymd(new Date(Date.now() - 29 * 86_400_000))}' AND change_event.change_date_time <= '${ymd(now)} 23:59:59' AND campaign.id = 23174695410 ORDER BY change_event.change_date_time DESC LIMIT 200`);
    for (const r of ev) { const e = r.change_event; console.log(`event ${e.change_date_time} ${name(enums.ChangeEventResourceType, e.change_resource_type)} ${name(enums.ResourceChangeOperation, e.resource_change_operation)} by ${name(enums.ChangeClientType, e.client_type)} ${e.change_resource_name}`); }
    if (!ev.length) console.log("event none in 29 days for this campaign");
    return;
  }
  if (PART === "4") {
    const m = await q(c, "spend by campaign id", `SELECT campaign.id, campaign.name, campaign.status, segments.date, metrics.cost_micros FROM campaign WHERE segments.date BETWEEN '2026-11-01' AND '${ymd(now)}' AND metrics.cost_micros > 0 AND campaign.advertising_channel_type = 'PERFORMANCE_MAX' ORDER BY segments.date`);
    for (const r of m) console.log(`spend ${r.segments.date} id=${r.campaign.id} "${r.campaign.name}" ${name(enums.CampaignStatus, r.campaign.status)} ${usd(r.metrics.cost_micros)}`);
    const live = await q(c, "pmax ids", `SELECT campaign.id, campaign.name, campaign.status, campaign.start_date_time FROM campaign WHERE campaign.advertising_channel_type = 'PERFORMANCE_MAX'`);
    for (const r of live) console.log(`pmax id=${r.campaign.id} "${r.campaign.name}" ${name(enums.CampaignStatus, r.campaign.status)} start ${r.campaign.start_date_time ?? "-"}`);
    const ev = await q(c, "campaign events", `SELECT change_event.change_date_time, change_event.change_resource_type, change_event.resource_change_operation, change_event.client_type, change_event.changed_fields, change_event.change_resource_name, campaign.name FROM change_event WHERE change_event.change_date_time >= '${ymd(new Date(Date.now() - 29 * 86_400_000))}' AND change_event.change_date_time <= '${ymd(now)} 23:59:59' AND change_event.change_resource_type = 'CAMPAIGN' ORDER BY change_event.change_date_time DESC LIMIT 200`);
    for (const r of ev) { const e = r.change_event; console.log(`event ${e.change_date_time} ${name(enums.ResourceChangeOperation, e.resource_change_operation)} by ${name(enums.ChangeClientType, e.client_type)} "${r.campaign?.name ?? ""}" ${e.change_resource_name} ${JSON.stringify(e.changed_fields ?? "").slice(0, 160)}`); }
    return;
  }
  if (PART === "3") {
    const from = ymd(new Date(Date.now() - 29 * 86_400_000));
    const ev = await q(c, "change events", `SELECT change_event.change_date_time, change_event.change_resource_type, change_event.resource_change_operation, change_event.client_type, change_event.changed_fields, change_event.campaign, change_event.change_resource_name, campaign.name FROM change_event WHERE change_event.change_date_time >= '${from}' AND change_event.change_date_time <= '${ymd(now)} 23:59:59' ORDER BY change_event.change_date_time ASC LIMIT 2000`);
    for (const r of ev.filter((x: any) => !/AD_GROUP_CRITERION|CAMPAIGN_CRITERION/.test(name(enums.ChangeEventResourceType, x.change_event.change_resource_type)))) { const e = r.change_event; console.log(`- ${e.change_date_time} ${name(enums.ChangeEventResourceType, e.change_resource_type)} ${name(enums.ResourceChangeOperation, e.resource_change_operation)} by ${name(enums.ChangeClientType, e.client_type)} campaign "${r.campaign?.name ?? e.campaign ?? ""}" ${e.change_resource_name ?? ""} fields ${JSON.stringify(e.changed_fields ?? "").slice(0, 160)}`); }
    const removed = await q(c, "removed campaigns", `SELECT campaign.id, campaign.name, campaign.status, campaign.end_date_time, campaign.advertising_channel_type FROM campaign WHERE campaign.status = 'REMOVED'`);
    for (const r of removed) console.log(`REMOVED "${r.campaign.name}" id=${r.campaign.id} ${name(enums.AdvertisingChannelType, r.campaign.advertising_channel_type)} end ${r.campaign.end_date_time ?? "-"}`);
    return;
  }
  if (PART === "0") {
    const camps0 = await q(c, "campaigns", `SELECT campaign.name, campaign.bidding_strategy_type, campaign.target_cpa.target_cpa_micros, campaign.maximize_conversions.target_cpa_micros, campaign.bidding_strategy, campaign_budget.amount_micros FROM campaign WHERE campaign.status != 'REMOVED'`);
    for (const r of camps0) console.log(JSON.stringify({ name: r.campaign.name, type: name(enums.BiddingStrategyType, r.campaign.bidding_strategy_type), tcpa: r.campaign.target_cpa, maxconv: r.campaign.maximize_conversions, portfolio: r.campaign.bidding_strategy, budget: r.campaign_budget?.amount_micros }));
    const bs = await q(c, "portfolio strategies", `SELECT bidding_strategy.name, bidding_strategy.type, bidding_strategy.maximize_conversions.target_cpa_micros, bidding_strategy.target_cpa.target_cpa_micros FROM bidding_strategy`);
    for (const r of bs) console.log("portfolio", JSON.stringify(r.bidding_strategy));
    return;
  }
  if (PART !== "2") {
  console.log(`\nCAMPAIGNS (settings now)`);
  const camps = await q(c, "campaigns", `SELECT campaign.id, campaign.name, campaign.status, campaign.advertising_channel_type,
      campaign.bidding_strategy_type, campaign.target_cpa.target_cpa_micros, campaign.maximize_conversions.target_cpa_micros,
      campaign.target_impression_share.location, campaign.target_impression_share.location_fraction_micros,
      campaign.target_impression_share.cpc_bid_ceiling_micros, campaign.manual_cpc.enhanced_cpc_enabled,
      campaign.target_spend.cpc_bid_ceiling_micros, campaign.maximize_conversion_value.target_roas, campaign.bidding_strategy, campaign_budget.name, campaign_budget.amount_micros,
      campaign_budget.explicitly_shared, campaign.network_settings.target_search_network, campaign.network_settings.target_content_network
    FROM campaign WHERE campaign.status != 'REMOVED' ORDER BY campaign.name`);
  for (const r of camps) {
    const k = r.campaign;
    console.log(`- "${k.name}" id=${k.id} ${name(enums.CampaignStatus, k.status)} ${name(enums.AdvertisingChannelType, k.advertising_channel_type)}`
      + ` | budget "${r.campaign_budget?.name}" ${usd(r.campaign_budget?.amount_micros)}/day${r.campaign_budget?.explicitly_shared ? " SHARED" : ""}`
      + ` | bid ${name(enums.BiddingStrategyType, k.bidding_strategy_type)}`
      + (k.target_cpa?.target_cpa_micros ? ` tCPA ${usd(k.target_cpa.target_cpa_micros)}` : "")
      + (k.maximize_conversions?.target_cpa_micros ? ` maxConv tCPA ${usd(k.maximize_conversions.target_cpa_micros)}` : "")
      + (k.target_impression_share?.location_fraction_micros ? ` tIS ${(Number(k.target_impression_share.location_fraction_micros) / 10_000).toFixed(0)}% ${name(enums.TargetImpressionShareLocation, k.target_impression_share.location)} ceiling ${usd(k.target_impression_share.cpc_bid_ceiling_micros)}` : "")
      + (k.target_spend?.cpc_bid_ceiling_micros ? ` maxClicks ceiling ${usd(k.target_spend.cpc_bid_ceiling_micros)}` : "") + (k.bidding_strategy ? ` portfolio ${k.bidding_strategy}` : "")
      + ` | search partners ${k.network_settings?.target_search_network ? "on" : "off"}, display ${k.network_settings?.target_content_network ? "on" : "off"}`);
  }

  for (const [win, where] of [["MONTH TO DATE", `segments.date BETWEEN '${mStart}' AND '${yday}'`], ["LAST 30 DAYS", `segments.date DURING LAST_30_DAYS`]] as const) {
    console.log(`\nCAMPAIGN RESULTS, ${win}`);
    const rows = await q(c, `results ${win}`, `SELECT campaign.name, metrics.cost_micros, metrics.impressions, metrics.clicks, metrics.conversions,
        metrics.all_conversions, metrics.search_impression_share, metrics.search_budget_lost_impression_share,
        metrics.search_rank_lost_impression_share, metrics.search_top_impression_share, metrics.average_cpc
      FROM campaign WHERE ${where} AND campaign.status != 'REMOVED' ORDER BY metrics.cost_micros DESC`);
    for (const r of rows) {
      const m = r.metrics;
      console.log(`- "${r.campaign.name}" cost ${usd(m.cost_micros)} impr ${m.impressions ?? 0} clicks ${m.clicks ?? 0} cpc ${usd(m.average_cpc)} conv ${n1(m.conversions)} allconv ${n1(m.all_conversions)}`
        + ` | IS ${pct(m.search_impression_share)} lostBudget ${pct(m.search_budget_lost_impression_share)} lostRank ${pct(m.search_rank_lost_impression_share)} top ${pct(m.search_top_impression_share)}`);
    }
  }

  console.log(`\nAD GROUPS (enabled campaigns)`);
  const ags = await q(c, "ad groups", `SELECT campaign.name, ad_group.name, ad_group.status, ad_group.cpc_bid_micros, ad_group.target_cpa_micros,
      metrics.cost_micros, metrics.conversions, metrics.search_impression_share, metrics.search_rank_lost_impression_share
    FROM ad_group WHERE campaign.status = 'ENABLED' AND ad_group.status != 'REMOVED' AND segments.date DURING LAST_30_DAYS ORDER BY campaign.name`);
  for (const r of ags) console.log(`- "${r.campaign.name}" > "${r.ad_group.name}" ${name(enums.AdGroupStatus, r.ad_group.status)} maxCPC ${usd(r.ad_group.cpc_bid_micros)}${r.ad_group.target_cpa_micros ? ` tCPA ${usd(r.ad_group.target_cpa_micros)}` : ""} | 30d cost ${usd(r.metrics.cost_micros)} conv ${n1(r.metrics.conversions)} IS ${pct(r.metrics.search_impression_share)} lostRank ${pct(r.metrics.search_rank_lost_impression_share)}`);

  console.log(`\nKEYWORDS (enabled campaigns, 30 days, by cost; QS = quality score, exp CTR / ad relevance / landing page)`);
  const kws = await q(c, "keywords", `SELECT campaign.name, ad_group.name, ad_group_criterion.keyword.text, ad_group_criterion.keyword.match_type,
      ad_group_criterion.status, ad_group_criterion.negative, ad_group_criterion.cpc_bid_micros, ad_group_criterion.effective_cpc_bid_micros,
      ad_group_criterion.quality_info.quality_score, ad_group_criterion.quality_info.search_predicted_ctr,
      ad_group_criterion.quality_info.creative_quality_score, ad_group_criterion.quality_info.post_click_quality_score,
      metrics.cost_micros, metrics.impressions, metrics.clicks, metrics.conversions, metrics.search_impression_share, metrics.search_rank_lost_impression_share
    FROM keyword_view WHERE campaign.status = 'ENABLED' AND ad_group_criterion.status != 'REMOVED' AND segments.date DURING LAST_30_DAYS
    ORDER BY metrics.cost_micros DESC LIMIT 150`);
  const qc = enums.QualityScoreBucket as any;
  for (const r of kws) {
    const a = r.ad_group_criterion; const m = r.metrics; const qi = a.quality_info ?? {};
    console.log(`- "${r.campaign.name}" > "${r.ad_group.name}" [${name(enums.KeywordMatchType, a.keyword?.match_type)}] "${a.keyword?.text}" ${name(enums.AdGroupCriterionStatus, a.status)}`
      + ` bid ${usd(a.cpc_bid_micros)} eff ${usd(a.effective_cpc_bid_micros)} QS ${qi.quality_score ?? "-"} (${name(qc, qi.search_predicted_ctr)}/${name(qc, qi.creative_quality_score)}/${name(qc, qi.post_click_quality_score)})`
      + ` | cost ${usd(m.cost_micros)} impr ${m.impressions ?? 0} clicks ${m.clicks ?? 0} conv ${n1(m.conversions)} IS ${pct(m.search_impression_share)} lostRank ${pct(m.search_rank_lost_impression_share)}`);
  }

  console.log(`\nKEYWORDS WITH BELOW-AVERAGE AD RELEVANCE (any status, no date filter)`);
  const low = await q(c, "ad relevance", `SELECT campaign.name, ad_group.name, ad_group_criterion.keyword.text, ad_group_criterion.keyword.match_type, ad_group_criterion.status
    FROM keyword_view WHERE campaign.status = 'ENABLED' AND ad_group_criterion.status = 'ENABLED' AND ad_group_criterion.quality_info.creative_quality_score = 'BELOW_AVERAGE'`);
  for (const r of low) console.log(`- "${r.campaign.name}" > "${r.ad_group.name}" [${name(enums.KeywordMatchType, r.ad_group_criterion.keyword?.match_type)}] "${r.ad_group_criterion.keyword?.text}"`);
  if (!low.length) console.log(`  none`);

  console.log(`\nSEARCH TERMS, LAST 30 DAYS, TOP 80 BY COST`);
  const st = await q(c, "search terms", `SELECT campaign.name, ad_group.name, search_term_view.search_term, search_term_view.status,
      metrics.cost_micros, metrics.clicks, metrics.conversions, metrics.impressions
    FROM search_term_view WHERE segments.date DURING LAST_30_DAYS ORDER BY metrics.cost_micros DESC LIMIT 80`);
  for (const r of st) console.log(`- "${r.campaign.name}" > "${r.ad_group.name}" "${r.search_term_view.search_term}" ${name(enums.SearchTermTargetingStatus, r.search_term_view.status)} cost ${usd(r.metrics.cost_micros)} clicks ${r.metrics.clicks ?? 0} conv ${n1(r.metrics.conversions)}`);

  console.log(`\nSEARCH TERMS WITH CONVERSIONS, LAST 30 DAYS`);
  const stc = await q(c, "converting terms", `SELECT campaign.name, ad_group.name, search_term_view.search_term, search_term_view.status, metrics.cost_micros, metrics.conversions
    FROM search_term_view WHERE segments.date DURING LAST_30_DAYS AND metrics.conversions > 0 ORDER BY metrics.conversions DESC LIMIT 60`);
  for (const r of stc) console.log(`- "${r.campaign.name}" > "${r.ad_group.name}" "${r.search_term_view.search_term}" ${name(enums.SearchTermTargetingStatus, r.search_term_view.status)} cost ${usd(r.metrics.cost_micros)} conv ${n1(r.metrics.conversions)}`);

  console.log(`\nCONVERSION ACTIONS`);
  const ca = await q(c, "conversion actions", `SELECT conversion_action.name, conversion_action.status, conversion_action.primary_for_goal, conversion_action.category, conversion_action.type, conversion_action.value_settings.default_value
    FROM conversion_action WHERE conversion_action.status = 'ENABLED'`);
  for (const r of ca) { const a = r.conversion_action; console.log(`- "${a.name}" ${a.primary_for_goal ? "PRIMARY" : "secondary"} ${name(enums.ConversionActionCategory, a.category)} ${name(enums.ConversionActionType, a.type)} default value ${a.value_settings?.default_value ?? "-"}`); }

  console.log(`\nCONVERSIONS BY ACTION AND CAMPAIGN, MONTH TO DATE`);
  const cb = await q(c, "conversions by action", `SELECT campaign.name, segments.conversion_action_name, metrics.conversions, metrics.all_conversions
    FROM campaign WHERE segments.date BETWEEN '${mStart}' AND '${yday}' AND metrics.all_conversions > 0`);
  for (const r of cb) console.log(`- "${r.campaign.name}" "${r.segments.conversion_action_name}" conv ${n1(r.metrics.conversions)} allconv ${n1(r.metrics.all_conversions)}`);
  console.log(`\nWHY EACH CAMPAIGN IS OR IS NOT SERVING (primary status and reasons)`);
  const ps = await q(c, "campaign status", `SELECT campaign.name, campaign.primary_status, campaign.primary_status_reasons, campaign.serving_status FROM campaign WHERE campaign.status != 'REMOVED'`);
  for (const r of ps) console.log(`- "${r.campaign.name}" ${name(enums.CampaignPrimaryStatus, r.campaign.primary_status)} serving ${name(enums.CampaignServingStatus, r.campaign.serving_status)} reasons: ${(r.campaign.primary_status_reasons ?? []).map((x: unknown) => name(enums.CampaignPrimaryStatusReason, x)).join(", ") || "-"}`);

  console.log(`\nPERFORMANCE MAX ASSET GROUPS`);
  const ag = await q(c, "asset groups", `SELECT campaign.name, asset_group.name, asset_group.status, asset_group.primary_status, asset_group.primary_status_reasons, asset_group.ad_strength, asset_group.final_urls FROM asset_group WHERE asset_group.status != 'REMOVED'`);
  for (const r of ag) console.log(`- "${r.campaign.name}" > "${r.asset_group.name}" ${name(enums.AssetGroupStatus, r.asset_group.status)} ${name(enums.AssetGroupPrimaryStatus, r.asset_group.primary_status)} reasons: ${(r.asset_group.primary_status_reasons ?? []).map((x: unknown) => name(enums.AssetGroupPrimaryStatusReason, x)).join(", ") || "-"} strength ${name(enums.AdStrength, r.asset_group.ad_strength)} urls ${(r.asset_group.final_urls ?? []).join(" ")}`);
  const aga = await q(c, "asset group assets", `SELECT campaign.name, asset_group.name, asset_group_asset.field_type, asset_group_asset.status, asset_group_asset.policy_summary.approval_status, asset_group_asset.policy_summary.review_status, asset_group_asset.policy_summary.policy_topic_entries, asset.name, asset.text_asset.text FROM asset_group_asset WHERE asset_group_asset.status != 'REMOVED'`);
  const bad = aga.filter((r: any) => { const a = name(enums.PolicyApprovalStatus, r.asset_group_asset?.policy_summary?.approval_status); return a !== "APPROVED"; });
  console.log(`  ${aga.length} assets, ${bad.length} not plainly approved:`);
  for (const r of bad.slice(0, 40)) console.log(`  - ${name(enums.AssetFieldType, r.asset_group_asset.field_type)} "${(r.asset?.text_asset?.text ?? r.asset?.name ?? "").slice(0, 60)}" ${name(enums.PolicyApprovalStatus, r.asset_group_asset.policy_summary?.approval_status)} ${name(enums.PolicyReviewStatus, r.asset_group_asset.policy_summary?.review_status)} topics: ${(r.asset_group_asset.policy_summary?.policy_topic_entries ?? []).map((t: any) => t.topic).join(", ")}`);

  console.log(`\nSEARCH ADS: APPROVAL AND STRENGTH`);
  const ads = await q(c, "ads", `SELECT campaign.name, ad_group.name, ad_group_ad.ad.id, ad_group_ad.status, ad_group_ad.ad_strength, ad_group_ad.policy_summary.approval_status, ad_group_ad.policy_summary.policy_topic_entries, ad_group_ad.ad.final_urls FROM ad_group_ad WHERE campaign.status = 'ENABLED' AND ad_group_ad.status != 'REMOVED'`);
  for (const r of ads) console.log(`- "${r.campaign.name}" > "${r.ad_group.name}" ad ${r.ad_group_ad.ad.id} ${name(enums.AdGroupAdStatus, r.ad_group_ad.status)} strength ${name(enums.AdStrength, r.ad_group_ad.ad_strength)} ${name(enums.PolicyApprovalStatus, r.ad_group_ad.policy_summary?.approval_status)} topics: ${(r.ad_group_ad.policy_summary?.policy_topic_entries ?? []).map((t: any) => t.topic).join(", ") || "-"} url ${(r.ad_group_ad.ad.final_urls ?? []).join(" ")}`);

  console.log(`\nKEYWORD STATUS REASONS (enabled keywords not plainly eligible)`);
  const kst = await q(c, "keyword status", `SELECT campaign.name, ad_group.name, ad_group_criterion.keyword.text, ad_group_criterion.keyword.match_type, ad_group_criterion.primary_status, ad_group_criterion.primary_status_reasons, ad_group_criterion.approval_status FROM ad_group_criterion WHERE ad_group_criterion.type = 'KEYWORD' AND ad_group_criterion.negative = FALSE AND ad_group_criterion.status = 'ENABLED' AND campaign.status = 'ENABLED'`);
  for (const r of kst) { const st = name(enums.AdGroupCriterionPrimaryStatus, r.ad_group_criterion.primary_status); if (st === "ELIGIBLE") continue; console.log(`- "${r.campaign.name}" > "${r.ad_group.name}" "${r.ad_group_criterion.keyword?.text}" [${name(enums.KeywordMatchType, r.ad_group_criterion.keyword?.match_type)}] ${st} reasons: ${(r.ad_group_criterion.primary_status_reasons ?? []).map((x: unknown) => name(enums.AdGroupCriterionPrimaryStatusReason, x)).join(", ") || "-"} approval ${name(enums.AdGroupCriterionApprovalStatus, r.ad_group_criterion.approval_status)}`); }

  }
  if (PART === "1") return;
  console.log(`\nNEGATIVE KEYWORDS (campaign level, then ad group level, then shared lists)`);
  const cn = await q(c, "campaign negatives", `SELECT campaign.name, campaign_criterion.keyword.text, campaign_criterion.keyword.match_type FROM campaign_criterion WHERE campaign_criterion.negative = TRUE AND campaign_criterion.type = 'KEYWORD' AND campaign.status != 'REMOVED'`);
  for (const r of cn) console.log(`- C "${r.campaign.name}" [${name(enums.KeywordMatchType, r.campaign_criterion.keyword?.match_type)}] "${r.campaign_criterion.keyword?.text}"`);
  const an = await q(c, "ad group negatives", `SELECT campaign.name, ad_group.name, ad_group_criterion.keyword.text, ad_group_criterion.keyword.match_type FROM ad_group_criterion WHERE ad_group_criterion.negative = TRUE AND ad_group_criterion.type = 'KEYWORD' AND campaign.status != 'REMOVED'`);
  for (const r of an) console.log(`- AG "${r.campaign.name}" > "${r.ad_group.name}" [${name(enums.KeywordMatchType, r.ad_group_criterion.keyword?.match_type)}] "${r.ad_group_criterion.keyword?.text}"`);
  const sn = await q(c, "shared negatives", `SELECT shared_set.name, shared_criterion.keyword.text, shared_criterion.keyword.match_type FROM shared_criterion WHERE shared_set.type = 'NEGATIVE_KEYWORDS'`);
  for (const r of sn) console.log(`- S "${r.shared_set.name}" [${name(enums.KeywordMatchType, r.shared_criterion.keyword?.match_type)}] "${r.shared_criterion.keyword?.text}"`);

  console.log(`\nLOCATIONS TARGETED`);
  const geo = await q(c, "locations", `SELECT campaign.name, campaign_criterion.location.geo_target_constant, campaign_criterion.proximity.radius, campaign_criterion.proximity.address.city_name, campaign_criterion.negative, campaign_criterion.type FROM campaign_criterion WHERE campaign_criterion.type IN ('LOCATION','PROXIMITY') AND campaign.status != 'REMOVED'`);
  for (const r of geo) console.log(`- "${r.campaign.name}" ${r.campaign_criterion.negative ? "EXCLUDE" : "target"} ${r.campaign_criterion.location?.geo_target_constant ?? ""} ${r.campaign_criterion.proximity?.radius ? `${r.campaign_criterion.proximity.radius} around ${r.campaign_criterion.proximity.address?.city_name ?? "?"}` : ""}`);
}

async function main() {
  const onlyClient = (process.argv.slice(2).find((a) => a.startsWith("--client="))?.slice(9) || "").trim();
  if (!onlyClient) { console.log("Pass --client=<slug prefix>."); return; }
  const cfg = loadConfig();
  const api = new GoogleAdsApi({ client_id: cfg.clientId, client_secret: cfg.clientSecret, developer_token: cfg.developerToken });
  const pgc = new pg.Client({ connectionString: cfg.databaseUrl });
  await pgc.connect();
  try {
    const { rows } = await pgc.query<{ name: string; external_id: string; status: string }>(
      `SELECT c.name, c.status, cm.external_id FROM clients c JOIN connector_mappings cm ON cm.client_id = c.id AND cm.source='google_ads' AND cm.enabled = true
        WHERE cm.external_id IS NOT NULL AND btrim(cm.external_id) <> '' ORDER BY c.name`);
    const want = slugify(onlyClient);
    const targets = rows.filter((r) => r.status !== "churned" && (slugify(r.name).startsWith(want) || digitsOnly(r.external_id) === digitsOnly(onlyClient)));
    if (!targets.length) { console.log(`No mapped Google Ads account matched ${onlyClient}. Available: ${rows.filter((r) => r.status !== "churned").map((r) => slugify(r.name)).join(", ")}`); return; }
    for (const t of targets) await account(api, cfg, t.name, digitsOnly(t.external_id));
  } finally { await pgc.end(); }
}

main().catch((e) => { console.error(e instanceof Error ? e.message : e); process.exit(1); });
