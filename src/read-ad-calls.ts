#!/usr/bin/env tsx
/**
 * BS LLC's own Google Ads calls (R213): reads `call_view` (the reader in src/ads/call-view.ts) and keeps each call once
 * in `ad_calls` for staff to match to a CRM contact in the dashboard. Time, length and area code only: Google gives no
 * number. A re-read never touches what a person confirmed. Prints counts only.
 */
import "dotenv/config";
import pg from "pg";
import { GoogleAdsApi } from "google-ads-api";
import { loadConfig } from "./config.js";
import { openCustomer } from "./apply-ads-changes.js";
import { CALL_VIEW_GAQL, toAdCall, type AdCall } from "./ads/call-view.js";
import { CRM_DEALS_SLUG } from "./ads/crm-deals.js";

export const UPSERT_AD_CALL = `INSERT INTO ad_calls (id, client_slug, account_id, started_at, duration_seconds, area_code, country_code, status, campaign_name)
  VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
  ON CONFLICT (id) DO UPDATE SET duration_seconds = EXCLUDED.duration_seconds, status = EXCLUDED.status, campaign_name = EXCLUDED.campaign_name, synced_at = now()`;

async function main() {
  const db = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await db.connect();
  try {
    // The table is made by the dashboard's schema step. Before that lands there is nowhere to keep a call.
    if (!(await db.query(`SELECT to_regclass('public.ad_calls') AS t`)).rows[0]?.t) { console.log("Calls not read: the dashboard has not made the ad_calls table yet."); return; }
    const clients = (await db.query(`SELECT id, name FROM clients`)).rows as { id: string; name: string }[];
    const own = clients.filter((c) => c.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") === CRM_DEALS_SLUG);
    if (own.length !== 1) throw new Error("BS LLC (internal) is not one client in the dashboard.");
    const accts = (await db.query(
      `SELECT external_id FROM connector_mappings WHERE client_id = $1 AND source = 'google_ads' AND enabled = true AND external_id IS NOT NULL AND btrim(external_id) <> ''`, [own[0]!.id])).rows as { external_id: string }[];
    if (accts.length !== 1) throw new Error("Exactly one Google Ads account must be switched on for BS LLC (internal).");
    const accountId = accts[0]!.external_id.replace(/\D/g, "");
    const cfg = loadConfig();
    const api = new GoogleAdsApi({ client_id: cfg.clientId, client_secret: cfg.clientSecret, developer_token: cfg.developerToken });
    const customer = (await openCustomer(api, cfg, accountId)) as any;
    const calls = ((await customer.query(CALL_VIEW_GAQL)) as any[]).map(toAdCall).filter((c): c is AdCall => !!c);
    for (const c of calls) {
      await db.query(UPSERT_AD_CALL, [c.id, CRM_DEALS_SLUG, accountId, c.startedAt, c.durationSeconds, c.areaCode, c.countryCode, c.status, c.campaignName]);
    }
    console.log(`Calls read for BS LLC: ${calls.length} kept.`);
  } finally { await db.end(); }
}
main().catch((e) => {
  const m = e?.errors?.map((x: any) => x.message).join("; ") || e?.message || String(e);
  console.error(`Calls could not be read: ${String(m).replace(/[A-Za-z0-9_\-.]{20,}/g, "[token]").slice(0, 300)}`);
  process.exit(1);
});
