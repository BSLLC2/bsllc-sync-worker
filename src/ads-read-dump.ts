/**
 * One-off READ-ONLY dump for one Google Ads account (no DB writes, no mutations).
 * Every call is a GAQL SELECT. Usage: npx tsx src/ads-read-dump.ts --customer=2926084993 --since=2026-12-16
 */
import "dotenv/config";
import { GoogleAdsApi } from "google-ads-api";
import { loadConfig } from "./config.js";

const arg = (k: string) => process.argv.find((a) => a.startsWith(`--${k}=`))?.split("=")[1] ?? "";
const usd = (m: any) => `$${(Number(m || 0) / 1e6).toFixed(2)}`;

async function q(c: any, label: string, gaql: string): Promise<any[]> {
  console.log(`\n── ${label} ──`);
  try {
    return await c.query(gaql);
  } catch (e: any) {
    console.log(`  could not read: ${String(e?.errors?.[0]?.message ?? e?.message ?? e).slice(0, 200)}`);
    return [];
  }
}

async function main() {
  const cid = arg("customer");
  const since = arg("since");
  const end = new Date().toISOString().slice(0, 10);
  const cfg = loadConfig();
  const api = new GoogleAdsApi({ client_id: cfg.clientId, client_secret: cfg.clientSecret, developer_token: cfg.developerToken });
  let c: any = api.Customer({ customer_id: cid, login_customer_id: cfg.loginCustomerId, refresh_token: cfg.refreshToken });
  try {
    await c.query(`SELECT customer.id FROM customer LIMIT 1`);
  } catch {
    c = api.Customer({ customer_id: cid, refresh_token: cfg.refreshToken });
  }
  const W = `segments.date BETWEEN '${since}' AND '${end}'`;

  for (const r of await q(c, "Days", `SELECT segments.date, metrics.impressions, metrics.clicks, metrics.cost_micros, metrics.conversions FROM campaign WHERE ${W} AND campaign.status='ENABLED' ORDER BY segments.date`))
    console.log(`  ${r.segments.date}  ${r.metrics.impressions} impr · ${r.metrics.clicks} clicks · ${usd(r.metrics.cost_micros)} · ${r.metrics.conversions} conv`);

  for (const r of await q(c, "Ad groups since launch", `SELECT ad_group.name, metrics.impressions, metrics.clicks, metrics.cost_micros, metrics.conversions, metrics.search_impression_share, metrics.search_rank_lost_impression_share, metrics.search_top_impression_share FROM ad_group WHERE ${W}`))
    console.log(`  ${r.ad_group.name}: ${r.metrics.impressions} impr · ${r.metrics.clicks} clicks · ${usd(r.metrics.cost_micros)} · ${r.metrics.conversions} conv · IS ${r.metrics.search_impression_share} · rank-lost ${r.metrics.search_rank_lost_impression_share} · top ${r.metrics.search_top_impression_share}`);

  for (const r of await q(c, "Ad group status now", `SELECT ad_group.name, ad_group.status, ad_group.primary_status, ad_group.primary_status_reasons FROM ad_group WHERE campaign.status='ENABLED'`))
    console.log(`  ${r.ad_group.name}: ${r.ad_group.status} / ${r.ad_group.primary_status} ${JSON.stringify(r.ad_group.primary_status_reasons ?? [])}`);

  for (const r of await q(c, "Ads now", `SELECT ad_group.name, ad_group_ad.ad.id, ad_group_ad.status, ad_group_ad.policy_summary.approval_status, ad_group_ad.ad_strength, ad_group_ad.primary_status FROM ad_group_ad WHERE campaign.status='ENABLED' AND ad_group_ad.status != 'REMOVED'`))
    console.log(`  ${r.ad_group.name} ad ${r.ad_group_ad.ad.id}: ${r.ad_group_ad.status} · approval ${r.ad_group_ad.policy_summary?.approval_status} · strength ${r.ad_group_ad.ad_strength} · ${r.ad_group_ad.primary_status}`);

  for (const r of await q(c, "Keywords with impressions", `SELECT ad_group.name, ad_group_criterion.keyword.text, ad_group_criterion.keyword.match_type, ad_group_criterion.quality_info.quality_score, ad_group_criterion.quality_info.search_predicted_ctr, ad_group_criterion.quality_info.creative_quality_score, ad_group_criterion.quality_info.post_click_quality_score, ad_group_criterion.effective_cpc_bid_micros, metrics.impressions, metrics.clicks, metrics.cost_micros, metrics.conversions, metrics.search_impression_share, metrics.search_rank_lost_impression_share, metrics.average_cpc FROM keyword_view WHERE ${W} AND metrics.impressions > 0 ORDER BY metrics.impressions DESC`)) {
    const qi = r.ad_group_criterion.quality_info ?? {};
    console.log(`  [${r.ad_group.name}] "${r.ad_group_criterion.keyword.text}" ${r.ad_group_criterion.keyword.match_type} · bid ${usd(r.ad_group_criterion.effective_cpc_bid_micros)} · ${r.metrics.impressions} impr · ${r.metrics.clicks} clicks · ${usd(r.metrics.cost_micros)} · avg cpc ${usd(r.metrics.average_cpc)} · ${r.metrics.conversions} conv · IS ${r.metrics.search_impression_share} rank-lost ${r.metrics.search_rank_lost_impression_share} · QS ${qi.quality_score ?? "-"} (ctr ${qi.search_predicted_ctr ?? "-"}, ad ${qi.creative_quality_score ?? "-"}, lp ${qi.post_click_quality_score ?? "-"})`);
  }

  for (const r of await q(c, "Search terms with impressions", `SELECT search_term_view.search_term, search_term_view.status, ad_group.name, segments.keyword.info.text, metrics.impressions, metrics.clicks, metrics.cost_micros, metrics.conversions FROM search_term_view WHERE ${W} AND metrics.impressions > 0 ORDER BY metrics.impressions DESC LIMIT 200`))
    console.log(`  "${r.search_term_view.search_term}" [${r.ad_group.name} <- ${r.segments?.keyword?.info?.text ?? "?"}] ${r.metrics.impressions} impr · ${r.metrics.clicks} clicks · ${usd(r.metrics.cost_micros)} · ${r.metrics.conversions} conv`);

  for (const r of await q(c, "Devices", `SELECT segments.device, metrics.impressions, metrics.clicks, metrics.cost_micros FROM campaign WHERE ${W} AND campaign.status='ENABLED'`))
    console.log(`  ${r.segments.device}: ${r.metrics.impressions} impr · ${r.metrics.clicks} clicks · ${usd(r.metrics.cost_micros)}`);

  for (const r of await q(c, "Locations", `SELECT segments.geo_target_city, segments.geo_target_most_specific_location, metrics.impressions, metrics.clicks, metrics.cost_micros FROM user_location_view WHERE ${W} AND metrics.impressions > 0 ORDER BY metrics.impressions DESC LIMIT 30`))
    console.log(`  ${r.segments?.geo_target_city ?? r.segments?.geo_target_most_specific_location ?? "-"}: ${r.metrics.impressions} impr · ${r.metrics.clicks} clicks · ${usd(r.metrics.cost_micros)}`);

  for (const r of await q(c, "Conversion actions since launch", `SELECT conversion_action.name, conversion_action.status, conversion_action.primary_for_goal, metrics.all_conversions FROM conversion_action WHERE ${W}`))
    console.log(`  ${r.conversion_action.name} [${r.conversion_action.status}, primary ${r.conversion_action.primary_for_goal}] all conv ${r.metrics.all_conversions}`);

  for (const r of await q(c, "Calls from ads", `SELECT call_view.start_call_date_time, call_view.call_duration_seconds, call_view.call_status FROM call_view WHERE call_view.start_call_date_time >= '${since} 00:00:00'`))
    console.log(`  ${r.call_view.start_call_date_time} · ${r.call_view.call_duration_seconds}s · ${r.call_view.call_status}`);
}

main().catch((e) => {
  console.error(e?.message ?? e);
  process.exit(1);
});
