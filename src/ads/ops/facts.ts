/** The database half of the added operations' guards. Reads only. */
import type pg from "pg";
import { brandPatternsFor, clientServicesFor } from "../store.js";
import { readFreshLeads } from "./exact-negatives-read.js";
import type { OpsFacts } from "./common.js";

const orNull = async <T>(f: () => Promise<T>): Promise<T | null> => { try { return await f(); } catch { return null; } };

export async function gatherOpsFacts(
  c: pg.Client, args: { clientId: string; accountId: string; automation: boolean; now?: Date },
): Promise<OpsFacts> {
  const now = args.now ?? new Date();
  const list = (s: unknown) => String(s ?? "").split(/[\n,;]+/).map((x) => x.trim().toLowerCase()).filter((x) => x.length >= 3);
  const row = await orNull(async () => (await c.query(
    `SELECT name, status, healthcare, ads_protected_terms, ads_competitor_terms FROM clients WHERE id = $1`, [args.clientId])).rows[0] as any);
  const brand = await brandPatternsFor(c, args.clientId);
  const services = await clientServicesFor(c, args.clientId);
  const slug = String(row?.name ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  const leads = row ? await orNull(() => readFreshLeads(c, args.clientId, slug, args.accountId, 90, now)) : null;
  const seoTargets = await orNull(async () => (await c.query(
    `SELECT keyword FROM seo_targets WHERE client_id = $1`, [args.clientId])).rows.map((r: any) => String(r.keyword)));
  const pausedByUs = await orNull(async () => {
    const { rows } = await c.query(
      `SELECT rollback_json FROM ads_findings WHERE client_id = $1 AND account_id = $2 AND status IN ('applied','verifying','won','lost') AND rollback_json IS NOT NULL`,
      [args.clientId, args.accountId]);
    return (rows as any[]).flatMap((r) => (JSON.parse(r.rollback_json) as any[])
      .filter((p) => p?.kind === "entity_status" && p.to === "PAUSED").map((p) => String(p.resourceName)));
  });
  return {
    clientStatus: row?.status ?? null,
    healthcare: typeof row?.healthcare === "boolean" ? row.healthcare : null,
    protectedPatterns: row ? Array.from(new Set([...(brand ?? []), ...list(row.ads_protected_terms)])) : null,
    brandPatterns: brand,
    competitorNames: row ? list(row.ads_competitor_terms) : null,
    services: services.services,
    seoTargets,
    leads,
    pausedByUs,
    automation: args.automation,
    now,
  };
}
