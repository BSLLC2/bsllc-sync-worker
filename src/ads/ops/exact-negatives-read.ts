/**
 * The read layer for `exact_negative` (R208): gathers what exact-negatives.ts
 * judges and turns the eligible candidates into findings for the findings run
 * to file as proposed. Reads only. No approval, no status, no write to Google.
 */
import type pg from "pg";
import type { AuditInput, DerivedFinding } from "../rules.js";
import { COUNTED_LEAD_SQL } from "../lead-filter.js";
import { lagReading } from "../bidding-readiness.js";
import { matchesRecordedName } from "../competitor-names.js";
import { derivedBrandPatterns } from "../store.js";
import { rankImpact } from "../impact-rank.js";
import {
  candidates, cutValueCents, norm, OPERATION, FINDING_TYPE, MIN_OTHER_NAME_LENGTH,
  type ExactNegInput, type ExactNegTerm, type ExactNegCandidate, type HumanChangeEvent,
} from "./exact-negatives.js";

const TERM_ROW_LIMIT = 100_000;
/** Placed click-to-lead pairs needed before their median is used. */
export const MIN_DELAY_SAMPLE = 10;
/** Change history or click record older than this could be missing the latest. */
export const MAX_STALE_DAYS = 2;

export interface TermDay extends ExactNegTerm { adGroupId: string; matchedKeyword: string }
export interface Lead {
  submittedOn: string; utmTerm: string | null; disqualified: boolean;
  click: { date: string; campaignId: string; adGroupId: string | null; criterionId: string | null } | null;
}
type Keyword = NonNullable<AuditInput["existingKeywords"]>[number];

const day = (d: Date) => d.toISOString().slice(0, 10);
const addDays = (ymd: string, n: number) => day(new Date(Date.parse(`${ymd}T00:00:00Z`) + n * 86_400_000));
const orNull = async <T>(f: () => Promise<T>): Promise<T | null> => { try { return await f(); } catch { return null; } };

/** One row per term, day and matched keyword. Null = unread or cut short (a cut report would hide conversions). */
export async function readTerms(customer: any, start: string, end: string): Promise<TermDay[] | null> {
  const rows: any[] | null = await orNull(() => customer.query(`
    SELECT campaign.id, campaign.name, ad_group.id, search_term_view.search_term,
           segments.date, segments.keyword.info.text,
           metrics.clicks, metrics.cost_micros, metrics.conversions, metrics.all_conversions
      FROM search_term_view
     WHERE segments.date BETWEEN '${start}' AND '${end}'
     LIMIT ${TERM_ROW_LIMIT}`));
  if (rows == null || rows.length >= TERM_ROW_LIMIT) return null;
  return rows.map((r: any) => ({
    term: String(r.search_term_view?.search_term ?? ""),
    campaignId: String(r.campaign?.id ?? ""), campaignName: String(r.campaign?.name ?? ""),
    adGroupId: String(r.ad_group?.id ?? ""), matchedKeyword: String(r.segments?.keyword?.info?.text ?? ""),
    firstSeen: String(r.segments?.date ?? ""),
    clicks: Number(r.metrics?.clicks ?? 0), costMicros: Number(r.metrics?.cost_micros ?? 0),
    conversions: Number(r.metrics?.conversions ?? 0), allConversions: Number(r.metrics?.all_conversions ?? 0),
  }));
}

/**
 * The terms a lead may have come from: its keyword text is the term, or its
 * click was in the same ad group, on a day the term was clicked, through the
 * keyword the term matched. The click record does not carry the search itself.
 */
export function tiedTerms(terms: readonly TermDay[], leads: readonly Lead[], keywords: readonly Keyword[]): string[] {
  const keywordOf = new Map<string, string>();
  for (const k of keywords) {
    const m = /\/adGroupCriteria\/(\d+~\d+)$/.exec(k.criterionResourceName ?? "");
    if (m) keywordOf.set(m[1]!, norm(k.text));
  }
  const out = new Set<string>();
  for (const l of leads) {
    if (l.disqualified) continue;
    if (l.utmTerm) out.add(norm(l.utmTerm));
    const c = l.click;
    if (!c) continue;
    for (const r of terms) {
      if (r.campaignId !== c.campaignId || r.firstSeen !== c.date || r.clicks < 1) continue;
      if (c.adGroupId && r.adGroupId !== c.adGroupId) continue;
      const kw = c.criterionId ? keywordOf.get(`${r.adGroupId}~${c.criterionId}`) : undefined;
      if (!kw || !r.matchedKeyword || norm(r.matchedKeyword) === kw) out.add(norm(r.term));
    }
  }
  return Array.from(out);
}

/** Typical click-to-lead delay from what is held; the longer of the two readings. Null = neither. */
export function clickToLeadDays(leads: readonly Lead[] | null, lag: AuditInput["conversionLag"]): number | null {
  const pairs = (leads ?? []).filter((l) => l.click)
    .map((l) => Math.max(0, Math.round((Date.parse(`${l.submittedOn}T00:00:00Z`) - Date.parse(`${l.click!.date}T00:00:00Z`)) / 86_400_000)))
    .sort((a, b) => a - b);
  const known = [pairs.length >= MIN_DELAY_SAMPLE ? pairs[Math.floor(pairs.length / 2)]! : null, lagReading(lag).medianDays]
    .filter((n): n is number => n != null);
  return known.length ? Math.max(...known) : null;
}

/** Enquiries, tracked calls and CRM records that carry a click, with where the click map placed it. THROWS on a failed read. */
export async function readLeads(c: pg.Client, clientId: string, slug: string, accountId: string, since: string): Promise<Lead[]> {
  const web = (await c.query(
    `SELECT id, btrim(gclid) AS gclid, utm_term, to_char(submitted_at, 'YYYY-MM-DD') AS on_day
       FROM web_inquiries WHERE client_slug = $1 AND submitted_at >= $2::date AND ${COUNTED_LEAD_SQL}`, [slug, since])).rows as any[];
  const crm = (await c.query(
    `SELECT web_inquiry_id, btrim(gclid) AS gclid, stage, coalesce(web_inquiry_at, record_created_on) AS on_day
       FROM lead_attributions WHERE client_id = $1 AND NOT is_sample`, [clientId])).rows as any[];
  const hasCalls = (await c.query(`SELECT to_regclass('ctm_calls') IS NOT NULL AS ok`)).rows[0]?.ok;
  const calls = hasCalls ? (await c.query(
    `SELECT btrim(gclid) AS gclid, to_char(called_at, 'YYYY-MM-DD') AS on_day FROM ctm_calls
      WHERE client_id = $1 AND called_at >= $2::date AND gclid IS NOT NULL AND btrim(gclid) <> ''`, [clientId, since])).rows as any[] : [];
  const placed = new Map<string, Lead["click"]>(((await c.query(
    `SELECT gclid, click_date, campaign_id, ad_group_id, criterion_id FROM ads_click_map
      WHERE platform = 'google_ads' AND account_id = $1`, [accountId])).rows as any[])
    .map((r) => [r.gclid, { date: r.click_date, campaignId: r.campaign_id, adGroupId: r.ad_group_id, criterionId: r.criterion_id }]));

  // Disqualified only where every CRM record for that enquiry says so.
  const stages = new Map<string, string[]>();
  for (const r of crm) for (const k of [r.web_inquiry_id, r.gclid]) if (k) stages.set(k, [...(stages.get(k) ?? []), r.stage]);
  const out = (keys: (string | null)[]) => keys.some((k) => {
    const s = k ? stages.get(k) : undefined;
    return !!s && s.every((x) => x === "disqualified");
  });
  const click = (g: string | null) => (g ? placed.get(g) ?? null : null);
  return [
    ...web.map((r) => ({ submittedOn: r.on_day, utmTerm: r.utm_term ?? null, disqualified: out([r.id, r.gclid]), click: click(r.gclid) })),
    ...calls.map((r) => ({ submittedOn: r.on_day, utmTerm: null, disqualified: out([r.gclid]), click: click(r.gclid) })),
    ...crm.filter((r) => r.gclid).map((r) => ({
      submittedOn: r.on_day ?? since, utmTerm: null, disqualified: r.stage === "disqualified", click: click(r.gclid),
    })),
  ];
}

/** `readLeads`, refused where the click record does not cover the window. THROWS. `since` may be a day count. */
export async function readFreshLeads(c: pg.Client, clientId: string, slug: string, accountId: string, since: string | number, now: Date): Promise<Lead[]> {
  const today = day(now);
  const from = typeof since === "number" ? addDays(today, -since) : since;
  const scan = (await c.query(`SELECT covered_from, covered_to, ok FROM ads_click_scans WHERE platform = 'google_ads' AND account_id = $1`, [accountId])).rows[0] as any;
  if (!scan?.ok || scan.covered_from > addDays(from, MAX_STALE_DAYS) || scan.covered_to < addDays(today, -MAX_STALE_DAYS - 1)) {
    throw new Error("click record unread, short or stale");
  }
  return readLeads(c, clientId, slug, accountId, from);
}

export function toFinding(c: ExactNegCandidate, windowStart: string, windowEnd: string, economics: AuditInput["economics"]): DerivedFinding {
  const campaign = c.payload.body[0]!.campaign;
  const usd = (micros: number) => `$${(micros / 1_000_000).toFixed(2)}`;
  const f: DerivedFinding = {
    entityType: "search_term", entityId: `${c.campaignId}:exact:${norm(c.term)}`, entityName: c.term, campaignId: c.campaignId,
    findingType: FINDING_TYPE, severity: "medium", riskLevel: "low", applicability: "api",
    title: `Block the exact search "${c.term}" in "${campaign}"`,
    summary: `${c.payload.body[0]!.reason} An exact negative stops this one search and no other.`,
    evidence: {
      operation: OPERATION,
      // Outside `metrics`, which feed the evidence hash and would re-raise dismissed rows.
      spendBasis: c.thresholdsUsed.spendBasis, spendThresholdMicros: c.thresholdsUsed.spendThresholdMicros, route: c.thresholdsUsed.route,
      metrics: { costMicros: c.evidence.costMicros, clicks: c.evidence.clicks, conversions: c.evidence.conversions },
      windowStart, windowEnd,
      lines: [
        `"${c.term}" in ${campaign}: ${usd(c.evidence.costMicros)}, ${c.evidence.clicks} clicks, no conversions, first click ${c.evidence.firstSeen}`,
        c.thresholdsUsed.route === "expected_conversions"
          ? `${c.thresholdsUsed.pooledClicks} mature clicks on this search and its close variants. At the ${c.thresholdsUsed.rateFrom}'s own conversion rate `
            + `without brand searches (${(c.thresholdsUsed.rate! * 100).toFixed(1)}%) that should have brought ${c.thresholdsUsed.expectedConversions!.toFixed(1)} conversions.`
          : c.thresholdsUsed.spendBasis === "cpl_ceiling"
            ? `Spend passed the approved cost-per-lead ceiling (${usd(c.thresholdsUsed.spendThresholdMicros ?? 0)}).`
            : `Spend passed ${Math.round(c.thresholdsUsed.spendShare * 100)}% of the value of one lead (${usd(c.thresholdsUsed.spendThresholdMicros ?? 0)}).`,
        c.thresholdsUsed.clickToLeadSource === "default"
          ? `How long a click takes to become a lead is not known for this client, so ${c.thresholdsUsed.clickToLeadDays} days was allowed.`
          : `A lead was allowed ${c.thresholdsUsed.clickToLeadDays} days to arrive, from this client's own record.`,
      ],
    } as DerivedFinding["evidence"],
    estImpactCents: Math.round((c.expectedEffect.savedMicrosPer30d ?? 0) / 10_000),
    impactUnit: "usd_month",
    impactAssumption: c.expectedEffect.basis,
    changePayload: {
      ...c.payload,
      plainEnglish: `Add [${c.term}] as an exact negative on ${campaign}.`,
      guard: "Validated before it is written. Undo removes only this negative.",
    },
    guardNote: "Exact match only. Undo removes only the negative this added.",
  };
  return { ...f, rank: rankImpact(f, [], economics, null) };
}

export interface ExactNegRead {
  findings: DerivedFinding[];
  candidates: ExactNegCandidate[];
  /** Null = every input was read. Otherwise why rows must not be closed as cleared. */
  unread: string | null;
}

export async function gatherExactNegatives(args: {
  c: pg.Client; customer: any; clientId: string; clientName: string; accountId: string;
  platformInput: AuditInput; now?: Date;
}): Promise<ExactNegRead> {
  const { c, customer, clientId, accountId, platformInput: p } = args;
  const now = args.now ?? new Date();
  const today = day(now);
  const { windowStart, windowEnd } = p;
  const slug = args.clientName.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

  const client = await orNull(async () => (await c.query(`SELECT status FROM clients WHERE id = $1`, [clientId])).rows[0] as { status: string | null } | undefined);
  // Churned clients are not work.
  if (!client || client.status === "churned") return { findings: [], candidates: [], unread: client ? "the client has churned" : "the client row could not be read" };

  const terms = await readTerms(customer, windowStart, windowEnd);
  const keywords = p.existingKeywords ?? null;
  const leads = await orNull(() => readFreshLeads(c, clientId, slug, accountId, windowStart, now));
  const changes = await orNull(async (): Promise<HumanChangeEvent[]> => {
    const scan = (await c.query(`SELECT covered_to, ok FROM ads_change_scans WHERE platform = 'google_ads' AND account_id = $1`, [accountId])).rows[0] as any;
    if (!scan?.ok || scan.covered_to < addDays(today, -MAX_STALE_DAYS)) throw new Error("change history unread or stale");
    const { rows } = await c.query(
      `SELECT campaign_id, operation, actor_kind, old_resource_json, new_resource_json FROM ads_change_events
        WHERE platform = 'google_ads' AND account_id = $1 AND operation IN ('CREATE','REMOVE')`, [accountId]);
    return (rows as any[]).map((r) => ({ campaignId: r.campaign_id, operation: r.operation, actorKind: r.actor_kind, oldResourceJson: r.old_resource_json, newResourceJson: r.new_resource_json }));
  });
  const settings = await orNull(async () => (await c.query(
    `SELECT ads_protected_terms, ads_competitor_terms, name, aliases, seo_domain FROM clients WHERE id = $1`, [clientId])).rows[0] as any);
  const others = await orNull(async () => (await c.query(
    `SELECT name, aliases, seo_domain FROM clients WHERE id <> $1 AND status IS DISTINCT FROM 'churned'`, [clientId])).rows as any[]);
  const list = (s: unknown) => String(s ?? "").split(/[\n,;]+/).map((x) => x.trim().toLowerCase()).filter((x) => x.length >= 3);
  const competitorNames = settings ? list(settings.ads_competitor_terms) : null;

  const rules = p.negativeRules;
  const negativesRead = !!rules?.byCampaign && rules.unread.length === 0;
  const campaignIds = new Set((terms ?? []).map((t) => t.campaignId));
  const running = new Set(p.campaigns.map((x) => x.id));

  const input: ExactNegInput = {
    searchTerms: (terms ?? []).filter((t) => running.has(t.campaignId)),
    existingNegatives: negativesRead
      ? new Map(Array.from(campaignIds, (id) => [id, [...(rules!.byCampaign!.get(id) ?? []), ...rules!.account]]))
      : null,
    protectedPatterns: settings ? list(settings.ads_protected_terms) : null,
    brandPatterns: settings ? derivedBrandPatterns(settings) : null,
    confirmedServices: p.services?.services ?? null,
    liveKeywords: keywords,
    // A competitor name the client runs a live keyword on is bid on purpose.
    deliberateTargets: (competitorNames ?? []).filter((n) => keywords?.some((k) => k.criterionStatus === "ENABLED" && matchesRecordedName(k.text, [n]))),
    leadTiedTerms: leads && terms && keywords ? tiedTerms(terms, leads, keywords) : null,
    economics: {
      customerValueCents: p.economics?.customerValueCents ?? null,
      closeRatePct: p.economics?.closeRatePct ?? null,
      clickToLeadDays: clickToLeadDays(leads, p.conversionLag),
      cplCeilingCents: p.economics?.cplCeilingCents ?? null,
      approvedMonthlyCents: p.economics?.adBudgetMonthlyCents ?? null,
      outcomesUnlike: p.economics?.outcomesUnlike,
      cutValueCents: cutValueCents({ customerValueCents: p.economics?.customerValueCents ?? null, closeRatePct: p.economics?.closeRatePct ?? null }),
    },
    humanChangeEvents: changes,
    competitorNames,
    otherClientNames: others && Array.from(new Set(others.flatMap((r) => derivedBrandPatterns(r)).filter((n) => n.length >= MIN_OTHER_NAME_LENGTH))),
    now,
  };
  const all = candidates(input);
  const unread = [
    !terms && "search terms", !keywords && "keywords", !negativesRead && "negative keywords", !leads && "leads and clicks",
    !changes && "change history", !settings && "client settings",
  ].filter(Boolean).join(", ");
  return {
    candidates: all,
    findings: all.filter((x) => !x.blockedBy.length).map((x) => toFinding(x, windowStart, windowEnd, p.economics)),
    unread: unread ? `could not read ${unread}` : null,
  };
}
