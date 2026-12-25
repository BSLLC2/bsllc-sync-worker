/**
 * CRM CLOSED DEALS (R208): the decisions, pure. Not a second pipeline: it feeds the same job, the same Data Manager
 * request (src/ads/data-manager.ts), the same hashing (src/ads/user-identifiers.ts) and the same record table
 * (offline_conversion_uploads) as the sales-sheet and OCH uploads. Only the source of the wins differs.
 *
 * Owner sign-off 2026-12-21 (R208): BS LLC's own won deals may go to its Google Ads account as a SECONDARY conversion.
 * Every safeguard is a function here so a test can fail it:
 *   - only a deal that is won, new business, closed before today (Eastern)
 *   - only a deal whose contact came from a marketing lead: an ad click id, a website form first touch, or a paid source
 *   - the click id (gclid, else gbraid, else wbraid) goes only when the click was at most 90 days before the close;
 *     otherwise the deal goes on hashed email and phone alone; with neither it is skipped, never guessed
 *   - value is the deal amount; order id (transaction id) is the deal id, so a repeat is the same conversion
 *   - nothing here returns a name, an amount per person or an address to a log: only counts
 */
import { GOOGLE_CLICK_WINDOW_DAYS, MAX_VALUE_CAP_CENTS } from "./offline-upload.js";
import { hashedIdentifiers, type UserIdentifier } from "./user-identifiers.js";

export const CRM_DEALS_SOURCE = "crm_deals";
export const CRM_DEALS_SLUG = "bs-llc-internal";
/** The conversion action the daily run looks up by name (never by a typed id). `CRM_DEALS_ACTION` overrides it. */
export const CRM_DEALS_DEFAULT_ACTION = "Closed deal (offline)";
/** The key stored in offline_conversion_uploads.gclid for a deal: it is the idempotency key, not a click id. */
export const dealKey = (dealId: string): string => `deal:${dealId}`;

export interface DealFact {
  id: string; closed: string | null; cents: number | null;
  gclid: string | null; gbraid: string | null; wbraid: string | null; clickOn: string | null;
  firstTouchUrl: string | null; originalSource: string | null;
  email: unknown; phone: unknown;
}
export const CRM_VERDICTS = ["ready", "not_marketing_lead", "no_date", "closed_today_or_later", "no_amount", "no_match_key", "already_sent"] as const;
export type CrmVerdict = (typeof CRM_VERDICTS)[number];
export interface CrmRow {
  dealId: string; closed: string; valueCents: number;
  gclid?: string; gbraid?: string; wbraid?: string;
  userIdentifiers: UserIdentifier[];
}
export interface CrmPlan { rows: CrmRow[]; counts: Record<CrmVerdict, number> & { total: number; byClickId: number; byIdentifiersOnly: number } }

const plainId = (v: string | null): string | null => (v && /^[A-Za-z0-9_\-.]{8,200}$/.test(v.trim()) ? v.trim() : null);
const ymd = (s: string | null | undefined): number | null => {
  const m = s ? /^(\d{4})-(\d{2})-(\d{2})/.exec(s) : null;
  if (!m) return null;
  const ms = Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!);
  return new Date(ms).toISOString().slice(0, 10) === s!.slice(0, 10) ? ms : null;
};

/** A contact came from marketing when it carries an ad click id, a website form first touch, or a paid source. */
export function isMarketingLead(f: Pick<DealFact, "gclid" | "gbraid" | "wbraid" | "firstTouchUrl" | "originalSource">): boolean {
  return !!(f.gclid?.trim() || f.gbraid?.trim() || f.wbraid?.trim() || f.firstTouchUrl?.trim() || (f.originalSource && /paid|ppc|cpc|google ads/i.test(f.originalSource)));
}

export function planCrmDeals(deals: readonly DealFact[], today: string, sent: ReadonlySet<string>, identifiersAllowed: boolean): CrmPlan {
  const counts = { ready: 0, not_marketing_lead: 0, no_date: 0, closed_today_or_later: 0, no_amount: 0, no_match_key: 0, already_sent: 0, total: deals.length, byClickId: 0, byIdentifiersOnly: 0 } as CrmPlan["counts"];
  const rows: CrmRow[] = [];
  const seen = new Set<string>();
  const now = ymd(today);
  for (const d of deals) {
    const verdict = ((): CrmVerdict => {
      if (!isMarketingLead(d)) return "not_marketing_lead";
      const closed = ymd(d.closed);
      if (closed == null) return "no_date";
      if (now != null && closed >= now) return "closed_today_or_later";
      if (d.cents == null || !Number.isFinite(d.cents) || d.cents <= 0 || d.cents > MAX_VALUE_CAP_CENTS) return "no_amount";
      if (sent.has(`${dealKey(d.id)}|${d.closed!.slice(0, 10)}`) || seen.has(d.id)) return "already_sent";
      return "ready";
    })();
    if (verdict !== "ready") { counts[verdict] += 1; continue; }
    const closedMs = ymd(d.closed)!;
    const clickMs = ymd(d.clickOn);
    const inWindow = clickMs != null && closedMs >= clickMs && (closedMs - clickMs) / 86_400_000 <= GOOGLE_CLICK_WINDOW_DAYS;
    const row: CrmRow = { dealId: d.id, closed: d.closed!.slice(0, 10), valueCents: d.cents!, userIdentifiers: identifiersAllowed ? hashedIdentifiers({ phone: d.phone, email: d.email }) : [] };
    if (inWindow) {
      const g = plainId(d.gclid), b = plainId(d.gbraid), w = plainId(d.wbraid);
      if (g) row.gclid = g; else if (b) row.gbraid = b; else if (w) row.wbraid = w;
    }
    const hasClick = !!(row.gclid || row.gbraid || row.wbraid);
    if (!hasClick && row.userIdentifiers.length === 0) { counts.no_match_key += 1; continue; }
    counts.ready += 1;
    if (hasClick) counts.byClickId += 1; else counts.byIdentifiersOnly += 1;
    seen.add(d.id);
    rows.push(row);
  }
  return { rows, counts };
}

/** The log line. Counts only. */
export function crmCountsLine(c: CrmPlan["counts"]): string {
  return `  deals ${c.total}: ready ${c.ready} (${c.byClickId} by click id, ${c.byIdentifiersOnly} by hashed contact details), not from a marketing lead ${c.not_marketing_lead}, no usable date ${c.no_date}, closed today or later ${c.closed_today_or_later}, no amount ${c.no_amount}, nothing to match on ${c.no_match_key}, already sent ${c.already_sent}`;
}
