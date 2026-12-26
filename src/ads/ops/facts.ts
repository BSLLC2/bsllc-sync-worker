/** The database half of the added operations' guards. Reads only. */
import { UNLIKE_OUTCOME_CLIENTS } from "../campaign-compare.js";
import type pg from "pg";
import { brandPatternsFor, clientServicesFor, researchFactsFor, seoTargetsFor } from "../store.js";
import { readOverPace } from "./pace.js";
import { readTests } from "./bid-experiment.js";
import { SPLIT_TYPE } from "./structure.js";
import { AUDIENCE_TYPE } from "./audiences.js";
import { AI_COPY_EVER, aiCopyClient, HEALTHCARE_REUSE_ADS, quoted } from "./ad-copy-rules.js";
import { isAutomationApproval } from "../autonomy/recheck.js";
import { recordsFrom, type PersonSet } from "./applied-record.js";
import { readFreshLeads } from "./exact-negatives-read.js";
import type { OpsFacts, OwnKeyword } from "./common.js";
import { norm } from "./exact-negatives.js";

/** A stored page's own title and headings. */
function pageTexts(r: any): string[] {
  let outline: unknown[] = [];
  try { outline = JSON.parse(r.outline_json ?? "[]"); } catch { /* no headings */ }
  return [r.title, r.meta_description, r.h1, ...(Array.isArray(outline) ? outline.map((h) => (Array.isArray(h) ? h[1] : null)) : [])]
    .map((t) => String(t ?? "").trim()).filter(Boolean);
}

/** Which ads a model wrote and what it composed, from rollback_json and applied events. */
export function aiRecords(records: readonly string[]): { names: string[]; lines: string[] } {
  const names = new Set<string>();
  const lines = new Set<string>();
  for (const p of records.flatMap((r) => (JSON.parse(r) ?? []) as any[])) {
    if (p?.kind !== "ads_created") continue;
    (p.resourceNames as string[]).forEach((n, i) => {
      if (p.created?.[i]?.copySource !== "ai_written") return;
      names.add(n);
      for (const l of p.created[i].composed ?? []) lines.add(quoted(String(l)));
    });
  }
  return { names: Array.from(names), lines: Array.from(lines) };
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
  // Read from the applied events too: a reopened finding applied again replaces rollback_json.
  const ai = await orNull(async () => aiRecords((await c.query(
    `SELECT rollback_json AS record FROM ads_findings WHERE account_id = $1 AND rollback_json IS NOT NULL
     UNION ALL
     SELECT (e.detail_json::jsonb -> 'createdAds')::text AS record FROM ads_finding_events e JOIN ads_findings f ON f.id = e.finding_id
      WHERE f.account_id = $1 AND e.action IN ('applied','apply_failed') AND e.detail_json LIKE '%"createdAds"%'`,
    [args.accountId])).rows.map((r: any) => String(r.record))));
  const pausedByUs = await orNull(async () => {
    const { rows } = await c.query(
      `SELECT rollback_json FROM ads_findings WHERE client_id = $1 AND account_id = $2 AND status IN ('applied','verifying','won','lost') AND rollback_json IS NOT NULL`,
      [args.clientId, args.accountId]);
    return (rows as any[]).flatMap((r) => (JSON.parse(r.rollback_json) as any[])
      .filter((p) => p?.kind === "entity_status" && p.to === "PAUSED").map((p) => String(p.resourceName)));
  });
  const industry = await orNull(async () => (await c.query(
    `SELECT industry FROM companies WHERE client_id = $1 AND industry IS NOT NULL`, [args.clientId])).rows.map((r: any) => String(r.industry)));
  const ownKeywords = await orNull(async (): Promise<OwnKeyword[]> => {
    const { rows } = await c.query(
      `SELECT rollback_json, change_payload_json, approved_by, applied_at FROM ads_findings
        WHERE client_id = $1 AND account_id = $2 AND rollback_json LIKE '%keywords_added%' AND status IN ('applied','verifying','won','lost')`,
      [args.clientId, args.accountId]);
    const mine = (rows as any[]).filter((r) => isAutomationApproval(r.approved_by));
    if (!mine.length) return [];
    const scan = (await c.query(`SELECT covered_from, covered_to, ok FROM ads_change_scans WHERE platform = 'google_ads' AND account_id = $1`, [args.accountId])).rows[0] as any;
    // 'unknown' is not this system: it is read as a person.
    const others = new Set(((await c.query(
      `SELECT change_resource_name FROM ads_change_events
        WHERE platform = 'google_ads' AND account_id = $1 AND actor_kind IS DISTINCT FROM 'api' AND change_resource_name IS NOT NULL`,
      [args.accountId])).rows as any[]).map((r) => String(r.change_resource_name)));
    const recent = new Date(now.getTime() - 2 * 86_400_000).toISOString().slice(0, 10);
    return mine.flatMap((r) => {
      const since = new Date(r.applied_at).toISOString().slice(0, 10);
      const covered = !!scan?.ok && String(scan.covered_from) <= since && String(scan.covered_to) >= recent;
      const ideas: any[] = JSON.parse(r.change_payload_json ?? "null")?.body ?? [];
      return (JSON.parse(r.rollback_json) as any[]).filter((p) => p?.kind === "keywords_added").flatMap((p) =>
        (p.resourceNames as string[]).flatMap((resourceName) =>
          // The record lists names and words side by side, not paired: each name is matched to its word on the live read.
          (p.terms as string[]).map((term) => ({
            resourceName, term, source: ideas.find((i) => norm(String(i?.term ?? "")) === norm(term))?.source ?? null,
            untouched: others.has(resourceName) ? false : covered ? true : null,
          }))));
    });
  });
  const research = await researchFactsFor(c, args.clientId);
  const researchAge = (now.getTime() - Date.parse(`${research?.ranAt}T00:00:00Z`)) / 86_400_000;
  const grants = await orNull(async () => (await c.query(`SELECT permissions_json FROM automation_actors WHERE enabled = true`)).rows
    .flatMap((r: any) => JSON.parse(r.permissions_json || "[]") as string[]));
  const tests = await orNull(() => readTests(c, args.clientId));
  const approvedMonthlyCents = await orNull(async () => Number((await c.query(
    `SELECT ad_budget_cents FROM client_targets WHERE client_id = $1 AND month <= $2 ORDER BY month DESC LIMIT 1`,
    [args.clientId, now.toISOString().slice(0, 7)])).rows[0]?.ad_budget_cents) || null);
  const made = await orNull(async () => (await c.query(
    `SELECT rollback_json, change_payload_json, applied_at FROM ads_findings
      WHERE client_id = $1 AND account_id = $2 AND finding_type = ANY($3::text[]) AND rollback_json IS NOT NULL AND status IN ('applied','verifying','won','lost')`,
    [args.clientId, args.accountId, [SPLIT_TYPE, AUDIENCE_TYPE]])).rows.flatMap((r: any) => (JSON.parse(r.rollback_json) as any[]).map((pv) => ({
    pv, item: JSON.parse(r.change_payload_json).body[0], appliedAt: new Date(r.applied_at).toISOString(),
  }))));
  const splits = made?.filter((m) => m.pv.kind === "ad_group_created").map((m) => ({ newAdGroup: String(m.pv.resourceName), item: m.item, appliedAt: m.appliedAt })) ?? null;
  const observed = made?.filter((m) => m.pv.kind === "audiences_observed").map((m) => ({ campaignResourceName: String(m.pv.campaign), resourceNames: m.pv.resourceNames as string[], appliedAt: m.appliedAt })) ?? null;
  const otherClients = await orNull(async () => (await c.query(
    `SELECT name FROM clients WHERE id <> $1`, [args.clientId])).rows.map((r: any) => String(r.name ?? "")).filter(Boolean));
  return {
    splits, observed,
    outcomesUnlike: UNLIKE_OUTCOME_CLIENTS.has(args.clientId),
    grants, openTests: tests?.open ?? null, losses: tests?.losses ?? null, approvedMonthlyCents,
    otherClients,
    healthcareReuse: HEALTHCARE_REUSE_ADS,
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
    aiAdNames: ai?.names ?? null,
    aiLines: ai?.lines ?? [],
    aiClient: aiCopyClient(args.clientId),
    aiEver: AI_COPY_EVER.includes(args.clientId),
    leads,
    pausedByUs,
    ownKeywords,
    serviceArea: row?.seo_location ?? null,
    research: researchAge <= 30 ? research!.keywords : null,
    overPace: await readOverPace(c, args.clientId, now),
    automation: args.automation,
    now,
  };
}
