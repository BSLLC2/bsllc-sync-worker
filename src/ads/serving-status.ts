/**
 * Why an ad entity is or is not serving: the platform's own status words for
 * campaigns, Performance Max asset groups, asset-group assets, ads and keywords,
 * read once a day and kept 90 days (R167).
 *
 *  · READ-ONLY. Five SELECTs per account, each its own part, so one refused
 *    field costs one part and never the others.
 *  · ENUMS ARE NAMES. The REST transport returns integers; every enum goes
 *    through `enumName` against the client library's own enums. An integer the
 *    library cannot name is stored as UNRECOGNISED, never as its digits.
 *  · A NULL IS UNANSWERED. A field the platform did not return is NULL.
 *  · A FAILED PART is a dated row (`ads_serving_scans.ok = false`) and keeps the
 *    earlier rows; the dashboard reads it as "could not read".
 *  · ONLY NOT-APPROVED ASSETS are kept for asset-group assets (a PMax account
 *    holds thousands of approved ones that say nothing). Asset text is cut to 120.
 *
 * Pure except the store functions at the foot, which take a client.
 */
import { randomUUID } from "node:crypto";
import type pg from "pg";
import { enums } from "google-ads-api";
import { addDays } from "./daily-metrics.js";

export const PLATFORM = "google_ads";
export const RETAIN_DAYS = 90;
export const MAX_ROWS = 50_000;
export const TEXT_MAX = 120;
export const PARTS = ["campaigns", "asset_groups", "asset_group_assets", "ads", "keywords"] as const;
export type ServingPart = (typeof PARTS)[number];
export const KIND_BY_PART: Record<ServingPart, string> = {
  campaigns: "campaign", asset_groups: "asset_group", asset_group_assets: "asset_group_asset", ads: "ad", keywords: "keyword",
};
export const NO_ACCOUNTS_NOTE = "no Google Ads account is mapped, so no serving status was captured for any client";

export const CAMPAIGNS_GAQL = `
  SELECT campaign.id, campaign.name, campaign.status, campaign.primary_status, campaign.primary_status_reasons,
         campaign.advertising_channel_type
    FROM campaign
   WHERE campaign.status != 'REMOVED'`;

export const ASSET_GROUPS_GAQL = `
  SELECT campaign.id, campaign.advertising_channel_type, asset_group.id, asset_group.name, asset_group.status,
         asset_group.primary_status, asset_group.primary_status_reasons, asset_group.ad_strength
    FROM asset_group
   WHERE asset_group.status != 'REMOVED'`;

export const ASSET_GROUP_ASSETS_GAQL = `
  SELECT campaign.id, campaign.advertising_channel_type, asset_group.id, asset.id, asset.name, asset.text_asset.text,
         asset_group_asset.field_type, asset_group_asset.status,
         asset_group_asset.policy_summary.approval_status, asset_group_asset.policy_summary.review_status,
         asset_group_asset.policy_summary.policy_topic_entries
    FROM asset_group_asset
   WHERE asset_group_asset.status != 'REMOVED'`;

export const ADS_GAQL = `
  SELECT campaign.id, campaign.advertising_channel_type, ad_group.id, ad_group_ad.ad.id, ad_group_ad.status,
         ad_group_ad.ad_strength, ad_group_ad.policy_summary.approval_status, ad_group_ad.policy_summary.review_status,
         ad_group_ad.policy_summary.policy_topic_entries
    FROM ad_group_ad
   WHERE ad_group_ad.status != 'REMOVED' AND campaign.status != 'REMOVED'`;

export const KEYWORDS_GAQL = `
  SELECT campaign.id, campaign.advertising_channel_type, ad_group.id, ad_group_criterion.criterion_id,
         ad_group_criterion.status, ad_group_criterion.primary_status, ad_group_criterion.primary_status_reasons,
         ad_group_criterion.approval_status, ad_group_criterion.cpc_bid_micros, ad_group_criterion.effective_cpc_bid_micros,
         ad_group_criterion.keyword.text, ad_group_criterion.keyword.match_type
    FROM ad_group_criterion
   WHERE ad_group_criterion.type = 'KEYWORD' AND ad_group_criterion.negative = FALSE
     AND ad_group_criterion.status != 'REMOVED' AND campaign.status != 'REMOVED'`;

export const GAQL_BY_PART: Record<ServingPart, string> = {
  campaigns: CAMPAIGNS_GAQL, asset_groups: ASSET_GROUPS_GAQL, asset_group_assets: ASSET_GROUP_ASSETS_GAQL, ads: ADS_GAQL, keywords: KEYWORDS_GAQL,
};

export const UNRECOGNISED = "UNRECOGNISED";

/** One enum value as its NAME. Null in, null out; a name passes through; an integer the library cannot name is UNRECOGNISED. */
export function enumName(e: unknown, v: unknown): string | null {
  if (v == null) return null;
  const raw = String(v).trim();
  if (!raw) return null;
  const table = e as Record<string, unknown>;
  if (/^-?\d+$/.test(raw)) {
    const hit = table[raw];
    return typeof hit === "string" ? hit : UNRECOGNISED;
  }
  const up = raw.toUpperCase();
  return typeof table[up] === "number" ? up : UNRECOGNISED;
}

const enumList = (e: unknown, v: unknown): string | null => {
  if (!Array.isArray(v) || v.length === 0) return null;
  const names = v.map((x) => enumName(e, x)).filter((x): x is string => x !== null);
  return names.length ? JSON.stringify(names) : null;
};
const digits = (v: unknown): string | null => { const s = String(v ?? "").trim(); return /^\d+$/.test(s) ? s : null; };
const clip = (v: unknown, n: number): string | null => { const s = String(v ?? "").trim().slice(0, n); return s ? s : null; };
const micros = (v: unknown): number | null => { if (v == null || v === "") return null; const n = Number(v); return Number.isFinite(n) ? Math.round(n) : null; };
const topics = (summary: any): string | null => {
  const list = Array.isArray(summary?.policy_topic_entries) ? summary.policy_topic_entries : [];
  const t = list.map((x: any) => clip(x?.topic, 120)).filter((x: string | null): x is string => x !== null);
  return t.length ? JSON.stringify(t) : null;
};

export interface ServingRow {
  kind: string;
  entityId: string;
  campaignId: string | null;
  parentId: string | null;
  name: string | null;
  matchType: string | null;
  channelType: string | null;
  status: string | null;
  primaryStatus: string | null;
  primaryStatusReasons: string | null;
  approvalStatus: string | null;
  reviewStatus: string | null;
  policyTopics: string | null;
  adStrength: string | null;
  cpcBidMicros: number | null;
  effectiveCpcBidMicros: number | null;
}

const blank = (kind: string, entityId: string): ServingRow => ({
  kind, entityId, campaignId: null, parentId: null, name: null, matchType: null, channelType: null, status: null,
  primaryStatus: null, primaryStatusReasons: null, approvalStatus: null, reviewStatus: null, policyTopics: null,
  adStrength: null, cpcBidMicros: null, effectiveCpcBidMicros: null,
});
const channel = (row: any) => enumName(enums.AdvertisingChannelType, row?.campaign?.advertising_channel_type);

export function normalizeCampaign(row: any): ServingRow | null {
  const id = digits(row?.campaign?.id);
  if (!id) return null;
  const c = row.campaign;
  return {
    ...blank("campaign", id), campaignId: id, name: clip(c.name, 200), channelType: channel(row),
    status: enumName(enums.CampaignStatus, c.status), primaryStatus: enumName(enums.CampaignPrimaryStatus, c.primary_status),
    primaryStatusReasons: enumList(enums.CampaignPrimaryStatusReason, c.primary_status_reasons),
  };
}

export function normalizeAssetGroup(row: any): ServingRow | null {
  const id = digits(row?.asset_group?.id);
  if (!id) return null;
  const g = row.asset_group;
  return {
    ...blank("asset_group", id), campaignId: digits(row?.campaign?.id), parentId: id, name: clip(g.name, 200), channelType: channel(row),
    status: enumName(enums.AssetGroupStatus, g.status), primaryStatus: enumName(enums.AssetGroupPrimaryStatus, g.primary_status),
    primaryStatusReasons: enumList(enums.AssetGroupPrimaryStatusReason, g.primary_status_reasons),
    adStrength: enumName(enums.AdStrength, g.ad_strength),
  };
}

/** Only an asset whose policy approval is not APPROVED is a row; an approved one, or one with no approval read, returns null. */
export function normalizeAssetGroupAsset(row: any): ServingRow | null {
  const groupId = digits(row?.asset_group?.id);
  const assetId = digits(row?.asset?.id);
  const a = row?.asset_group_asset;
  const fieldType = enumName(enums.AssetFieldType, a?.field_type);
  if (!groupId || !assetId || !fieldType) return null;
  const approval = enumName(enums.PolicyApprovalStatus, a?.policy_summary?.approval_status);
  if (approval === null || approval === "APPROVED") return null;
  return {
    ...blank("asset_group_asset", `${groupId}:${assetId}:${fieldType}`),
    campaignId: digits(row?.campaign?.id), parentId: groupId, channelType: channel(row),
    name: clip(row?.asset?.text_asset?.text ?? row?.asset?.name, TEXT_MAX),
    status: enumName(enums.AssetLinkStatus, a.status),
    approvalStatus: approval, reviewStatus: enumName(enums.PolicyReviewStatus, a.policy_summary?.review_status),
    policyTopics: topics(a.policy_summary), adStrength: null,
  };
}

export function normalizeAd(row: any): ServingRow | null {
  const adGroupId = digits(row?.ad_group?.id);
  const adId = digits(row?.ad_group_ad?.ad?.id);
  if (!adGroupId || !adId) return null;
  const a = row.ad_group_ad;
  return {
    ...blank("ad", `${adGroupId}:${adId}`), campaignId: digits(row?.campaign?.id), parentId: adGroupId, name: adId, channelType: channel(row),
    status: enumName(enums.AdGroupAdStatus, a.status), adStrength: enumName(enums.AdStrength, a.ad_strength),
    approvalStatus: enumName(enums.PolicyApprovalStatus, a.policy_summary?.approval_status),
    reviewStatus: enumName(enums.PolicyReviewStatus, a.policy_summary?.review_status), policyTopics: topics(a.policy_summary),
  };
}

export function normalizeKeyword(row: any): ServingRow | null {
  const adGroupId = digits(row?.ad_group?.id);
  const criterionId = digits(row?.ad_group_criterion?.criterion_id);
  if (!adGroupId || !criterionId) return null;
  const k = row.ad_group_criterion;
  return {
    ...blank("keyword", `ag:${adGroupId}:${criterionId}`), campaignId: digits(row?.campaign?.id), parentId: adGroupId,
    name: clip(k.keyword?.text, 200), matchType: enumName(enums.KeywordMatchType, k.keyword?.match_type), channelType: channel(row),
    status: enumName(enums.AdGroupCriterionStatus, k.status), primaryStatus: enumName(enums.AdGroupCriterionPrimaryStatus, k.primary_status),
    primaryStatusReasons: enumList(enums.AdGroupCriterionPrimaryStatusReason, k.primary_status_reasons),
    approvalStatus: enumName(enums.AdGroupCriterionApprovalStatus, k.approval_status),
    cpcBidMicros: micros(k.cpc_bid_micros), effectiveCpcBidMicros: micros(k.effective_cpc_bid_micros),
  };
}

const NORMALIZERS: Record<ServingPart, (row: any) => ServingRow | null> = {
  campaigns: normalizeCampaign, asset_groups: normalizeAssetGroup, asset_group_assets: normalizeAssetGroupAsset, ads: normalizeAd, keywords: normalizeKeyword,
};

/** One row per entity (a repeat is stored once), sorted for a stable write. */
export function buildServingRows(part: ServingPart, raw: readonly any[]): ServingRow[] {
  const by = new Map<string, ServingRow>();
  for (const r of raw) {
    const n = NORMALIZERS[part](r);
    if (n && !by.has(n.entityId)) by.set(n.entityId, n);
  }
  return Array.from(by.values()).sort((a, b) => a.entityId.localeCompare(b.entityId));
}

// ── Store ───────────────────────────────────────────────────────────────────
/** Idempotent. The dashboard's ensureSchema() makes the same tables (v342); keep the columns identical to server/db.ts. */
export async function ensureServingTables(c: pg.Client): Promise<void> {
  await c.query(`
    CREATE TABLE IF NOT EXISTS ads_serving_status (
      id TEXT PRIMARY KEY, client_id TEXT NOT NULL, platform TEXT NOT NULL, account_id TEXT NOT NULL,
      entity_kind TEXT NOT NULL, entity_id TEXT NOT NULL, campaign_id TEXT, parent_id TEXT, name TEXT,
      match_type TEXT, channel_type TEXT, status TEXT, primary_status TEXT, primary_status_reasons TEXT,
      approval_status TEXT, review_status TEXT, policy_topics TEXT, ad_strength TEXT,
      cpc_bid_micros BIGINT, effective_cpc_bid_micros BIGINT, read_on TEXT NOT NULL,
      synced_at TIMESTAMPTZ NOT NULL DEFAULT now());
    CREATE UNIQUE INDEX IF NOT EXISTS uq_ads_serving_status_key ON ads_serving_status (platform, account_id, entity_kind, entity_id, read_on);
    CREATE INDEX IF NOT EXISTS idx_ads_serving_status_client ON ads_serving_status (client_id, read_on);
    CREATE TABLE IF NOT EXISTS ads_serving_scans (
      platform TEXT NOT NULL, account_id TEXT NOT NULL, client_id TEXT NOT NULL, part TEXT NOT NULL,
      read_on TEXT NOT NULL, last_scan_at TIMESTAMPTZ NOT NULL DEFAULT now(), ok BOOLEAN NOT NULL,
      rows_read INTEGER, note TEXT, PRIMARY KEY (platform, account_id, part));`);
}

const COLS = 21;
const CHUNK = 200;

async function writeScan(c: pg.Client, clientId: string, accountId: string, part: ServingPart, readOn: string, ok: boolean, rows: number | null, note: string): Promise<void> {
  await c.query(
    `INSERT INTO ads_serving_scans (platform, account_id, client_id, part, read_on, last_scan_at, ok, rows_read, note)
     VALUES ($1,$2,$3,$4,$5, now(), $6, $7, $8)
     ON CONFLICT (platform, account_id, part) DO UPDATE SET
       client_id = EXCLUDED.client_id, read_on = EXCLUDED.read_on, last_scan_at = now(), ok = EXCLUDED.ok,
       rows_read = EXCLUDED.rows_read, note = EXCLUDED.note`,
    [PLATFORM, accountId, clientId, part, readOn, ok, rows, note.slice(0, 400)],
  );
}

/** Replace today's rows of this kind for the account and move the scan, in one transaction; prune past retention. */
export async function storeServingRows(
  c: pg.Client, clientId: string, accountId: string, part: ServingPart, rows: readonly ServingRow[], readOn: string,
): Promise<void> {
  await c.query("BEGIN");
  try {
    await c.query(`DELETE FROM ads_serving_status WHERE platform = $1 AND account_id = $2 AND entity_kind = $3 AND read_on = $4`, [PLATFORM, accountId, KIND_BY_PART[part], readOn]);
    for (let i = 0; i < rows.length; i += CHUNK) {
      const slice = rows.slice(i, i + CHUNK);
      const params: unknown[] = [];
      const tuples = slice.map((r, j) => {
        params.push(
          randomUUID(), clientId, PLATFORM, accountId, r.kind, r.entityId, r.campaignId, r.parentId, r.name, r.matchType, r.channelType,
          r.status, r.primaryStatus, r.primaryStatusReasons, r.approvalStatus, r.reviewStatus, r.policyTopics, r.adStrength,
          r.cpcBidMicros, r.effectiveCpcBidMicros, readOn,
        );
        const b = j * COLS;
        return `(${Array.from({ length: COLS }, (_, k) => `$${b + k + 1}`).join(",")}, now())`;
      });
      await c.query(
        `INSERT INTO ads_serving_status (id, client_id, platform, account_id, entity_kind, entity_id, campaign_id, parent_id, name, match_type, channel_type,
           status, primary_status, primary_status_reasons, approval_status, review_status, policy_topics, ad_strength, cpc_bid_micros, effective_cpc_bid_micros, read_on, synced_at)
         VALUES ${tuples.join(",")}`,
        params,
      );
    }
    await c.query(`DELETE FROM ads_serving_status WHERE platform = $1 AND account_id = $2 AND read_on < $3`, [PLATFORM, accountId, addDays(readOn, -RETAIN_DAYS)]);
    await writeScan(c, clientId, accountId, part, readOn, true, rows.length, `${rows.length} ${KIND_BY_PART[part]} rows, ${readOn}`);
    await c.query("COMMIT");
  } catch (e) {
    await c.query("ROLLBACK").catch(() => {});
    throw e;
  }
}

/** A failed read: the scan row says so and the earlier rows stay as the last good run left them. */
export async function recordServingFailure(c: pg.Client, clientId: string, accountId: string, part: ServingPart, readOn: string, why: string): Promise<void> {
  await writeScan(c, clientId, accountId, part, readOn, false, null, `read failed: ${why}`);
}
