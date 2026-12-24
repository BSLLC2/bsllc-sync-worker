/** The database half of the added operations' guards. Reads only. */
import type pg from "pg";
import { brandPatternsFor, clientServicesFor, seoTargetsFor } from "../store.js";
import { isAutomationApproval } from "../autonomy/recheck.js";
import { recordsFrom, type PersonSet } from "./applied-record.js";
import { readFreshLeads } from "./exact-negatives-read.js";
import type { OpsFacts } from "./common.js";

/** A stored page's own title and headings. */
function pageTexts(r: any): string[] {
  let outline: unknown[] = [];
  try { outline = JSON.parse(r.outline_json ?? "[]"); } catch { /* no headings */ }
  return [r.title, r.meta_description, r.h1, ...(Array.isArray(outline) ? outline.map((h) => (Array.isArray(h) ? h[1] : null)) : [])]
    .map((t) => String(t ?? "").trim()).filter(Boolean);
}

const orNull = async <T>(f: () => Promise<T>): Promise<T | null> => { try { return await f(); } catch { return null; } };

export async function gatherOpsFacts(
  c: pg.Client, args: { clientId: string; accountId: string; automation: boolean; now?: Date },
): Promise<OpsFacts> {
  const now = args.now ?? new Date();
  const list = (s: unknown) => String(s ?? "").split(/[\n,;]+/).map((x) => x.trim().toLowerCase()).filter((x) => x.length >= 3);
  const row = await orNull(async () => (await c.query(
    `SELECT name, status, healthcare, ads_protected_terms, ads_competitor_terms, brand_name, seo_location FROM clients WHERE id = $1`, [args.clientId])).rows[0] as any);
  const brand = await brandPatternsFor(c, args.clientId);
  const services = await clientServicesFor(c, args.clientId);
  const slug = String(row?.name ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  const leads = row ? await orNull(() => readFreshLeads(c, args.clientId, slug, args.accountId, 90, now)) : null;
  const targets = await seoTargetsFor(c, args.clientId);
  const applied = await orNull(async () => recordsFrom((await c.query(
    `SELECT rollback_json, approved_by, applied_at FROM ads_findings
      WHERE client_id = $1 AND account_id = $2 AND rollback_json IS NOT NULL AND status IN ('applied','verifying','won','lost')`,
    [args.clientId, args.accountId])).rows as any[],
    // No approver on record is never read as a person: a cleared one must not restart the 20% count.
    (by) => !by || isAutomationApproval(by)));
  // A person's edits from the stored change history, which goes back further than the platform's.
  // Unread = none known, which only makes the measure stricter.
  const personSets = await orNull(async () => (await c.query(
    `SELECT change_resource_name, changed_fields, changed_at FROM ads_change_events
      WHERE platform = 'google_ads' AND account_id = $1 AND actor_kind = 'person' AND change_resource_name IS NOT NULL`,
    [args.accountId])).rows.flatMap((r: any): PersonSet[] => {
    const fields = String(r.changed_fields ?? "");
    return (["cpc_bid_micros", "target_cpa_micros", "target_roas"] as const).filter((f) => fields.includes(f))
      .map((field) => ({ resourceName: String(r.change_resource_name), field, at: new Date(r.changed_at).toISOString() }));
  }));
  // Pages the page reader has fetched, for where a new ad may land.
  const pages = await orNull(async () => (await c.query(
    `SELECT url, final_url, state, status_code, title, meta_description, h1, outline_json, to_char(fetched_at, 'YYYY-MM-DD') AS on_day FROM seo_page_facts WHERE client_id = $1`,
    [args.clientId])).rows.flatMap((r: any) => [r.url, r.final_url].filter(Boolean).map((url: string) => ({
    url: String(url), ok: r.state === "read" && !(Number(r.status_code) >= 400), readAt: String(r.on_day), texts: pageTexts(r),
  }))));
  const aiAdNames = await orNull(async () => (await c.query(
    `SELECT rollback_json FROM ads_findings WHERE client_id = $1 AND account_id = $2 AND rollback_json IS NOT NULL`,
    [args.clientId, args.accountId])).rows.flatMap((r: any) => (JSON.parse(r.rollback_json) as any[])
    .filter((p) => p?.kind === "ads_created")
    .flatMap((p) => (p.resourceNames as string[]).filter((_, i) => p.created?.[i]?.copySource === "ai_written"))));
  const pausedByUs = await orNull(async () => {
    const { rows } = await c.query(
      `SELECT rollback_json FROM ads_findings WHERE client_id = $1 AND account_id = $2 AND status IN ('applied','verifying','won','lost') AND rollback_json IS NOT NULL`,
      [args.clientId, args.accountId]);
    return (rows as any[]).flatMap((r) => (JSON.parse(r.rollback_json) as any[])
      .filter((p) => p?.kind === "entity_status" && p.to === "PAUSED").map((p) => String(p.resourceName)));
  });
  const industry = await orNull(async () => (await c.query(
    `SELECT industry FROM companies WHERE client_id = $1 AND industry IS NOT NULL`, [args.clientId])).rows.map((r: any) => String(r.industry)));
  return {
    clientStatus: row?.status ?? null,
    industry: industry ?? [],
    healthcare: typeof row?.healthcare === "boolean" ? row.healthcare : null,
    protectedPatterns: row ? Array.from(new Set([...(brand ?? []), ...list(row.ads_protected_terms)])) : null,
    brandPatterns: brand,
    competitorNames: row ? list(row.ads_competitor_terms) : null,
    services: services.services,
    seoTargets: targets && targets.map((t) => t.keyword),
    applied,
    personSets: personSets ?? [],
    pages,
    recordedCompetitors: row?.ads_competitor_terms == null ? null : list(row.ads_competitor_terms),
    // "United States" is where research searches, not a place the client serves.
    locations: [String(row?.seo_location ?? "").trim()].filter((l) => l && !/^(united states|usa?)$/i.test(l)),
    brandNames: [row?.name, row?.brand_name].map((n) => String(n ?? "").trim()).filter(Boolean),
    aiAdNames,
    leads,
    pausedByUs,
    automation: args.automation,
    now,
  };
}
