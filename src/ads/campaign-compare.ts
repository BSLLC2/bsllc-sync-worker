/**
 * WHEN MAY ONE CAMPAIGN BE RANKED BELOW ANOTHER, AND WHEN MAY MORE SPEND BE SAID? (Owner, 2026-12-26.)
 *
 * A cost per platform conversion compares two campaigns only where they bring the same kind of thing. A $10 class ticket is not
 * "better" than a $43 private-event inquiry. So: rank by return on CONFIRMED value (won CRM sales traced to the campaign's own
 * clicks) where it is read; otherwise rank on cost only where the conversions are alike; otherwise do not rank at all.
 * More spend needs a confirmed return above cost and room in the approved budget. A recorded "at capacity" blocks it. Capacity not
 * recorded blocks only spend past the approved budget, or asking for more of it. Lost impressions alone are never a reason.
 */
import type pg from "pg";
import { INQUIRY_RULES, inquiryReadKey } from "../crm-inquiries.js";

/** "lead", "sale", "mixed", or the platform's own category where it is neither. */
export interface OutcomeRead { kind: string; valuePerConversion: number | null }
export interface ConfirmedRead { valueCents: number; sales: number; costCents: number }
export type Capacity = "yes" | "no" | null;

/** Ours: fewer confirmed sales than this and a return is not read. */
export const MIN_CONFIRMED_SALES = 3;
export const CONFIRMED_WINDOW_DAYS = 90;
/** Ours: platform values per conversion further apart than this are unlike things. */
export const UNLIKE_VALUE_RATIO = 2;
/** A client with a written inquiry rule sells unlike things: its inquiries are not its ticket sales. */
export const UNLIKE_OUTCOME_CLIENTS: ReadonlySet<string> = new Set(Object.keys(INQUIRY_RULES));

const LEAD = new Set(["SUBMIT_LEAD_FORM", "PHONE_CALL_LEAD", "LEAD", "CONTACT", "IMPORTED_LEAD", "QUALIFIED_LEAD", "CONVERTED_LEAD", "REQUEST_QUOTE", "BOOK_APPOINTMENT", "SIGNUP"]);
const SALE = new Set(["PURCHASE", "STORE_SALE", "SUBSCRIBE_PAID"]);

export interface OutcomeRow { campaignId: string; category: string; conversions: number; value: number }

/** Each converting campaign's kind, from its own conversions by category. */
export function outcomeReads(rows: readonly OutcomeRow[]): Map<string, OutcomeRead> {
  const by = new Map<string, { kinds: Set<string>; conv: number; value: number }>();
  for (const r of rows) {
    if (!r.campaignId || !r.category || !(r.conversions > 0)) continue;
    const s = by.get(r.campaignId) ?? { kinds: new Set<string>(), conv: 0, value: 0 };
    s.kinds.add(LEAD.has(r.category) ? "lead" : SALE.has(r.category) ? "sale" : r.category);
    s.conv += r.conversions;
    s.value += Number.isFinite(r.value) ? r.value : 0;
    by.set(r.campaignId, s);
  }
  return new Map(Array.from(by, ([id, s]) => [id, { kind: s.kinds.size === 1 ? [...s.kinds][0]! : "mixed", valuePerConversion: s.value > 0 ? s.value / s.conv : null }]));
}

/** May these be ranked on cost alone? Only where every one is read, of one kind, and no platform value sets them far apart. */
export function comparableOnCost(reads: readonly (OutcomeRead | null | undefined)[]): boolean {
  if (reads.length < 2) return true;
  if (reads.some((r) => !r || r.kind === "mixed" || r.kind !== reads[0]!.kind)) return false;
  const values = reads.map((r) => r!.valuePerConversion).filter((v): v is number => v != null);
  return values.length < 2 || Math.max(...values) <= Math.min(...values) * UNLIKE_VALUE_RATIO;
}

/** Revenue over spend on confirmed sales, or null where too few are traced to say. */
export const confirmedReturn = (r: ConfirmedRead | null | undefined): number | null =>
  r && r.sales >= MIN_CONFIRMED_SALES && r.valueCents > 0 && r.costCents > 0 ? r.valueCents / r.costCents : null;

export const CAPACITY_NOT_RECORDED = "Capacity to take on more work is not recorded.";

/** May a campaign be judged against the cost-per-lead ceiling? Never where kinds are unlike, and a ceiling never condemns a campaign whose confirmed sales pay for it. */
export function ceilingMayJudge(x: { outcomesUnlike?: boolean; kind?: string; confirmedReturn: number | null; costPerConversionCents: number | null; ceilingCents: number | null }): boolean {
  if (x.outcomesUnlike || x.kind === "mixed") return false;
  return !(x.confirmedReturn != null && x.confirmedReturn > 1 && x.costPerConversionCents != null && x.ceilingCents != null && x.costPerConversionCents > x.ceilingCents);
}

/**
 * Why more spend may not be recommended, or null. `room` is null where no approved budget is recorded. `beyondApproved` is spend past
 * the approved budget, or a request to raise it.
 */
export function spendBasisGap(x: { confirmedReturn: number | null; capacity: Capacity | undefined; room: boolean | null; beyondApproved?: boolean }): string | null {
  const gaps = [
    x.confirmedReturn == null ? "no confirmed return is recorded for it" : x.confirmedReturn <= 1 ? "its confirmed sales do not exceed what it costs" : null,
    x.capacity === "no" ? "there is no capacity to take on more work" : x.capacity !== "yes" && x.beyondApproved ? "capacity to take on more work is not recorded" : null,
    x.room === null ? "no approved ad budget is recorded" : !x.room ? "there is no room in the approved budget" : null,
  ].filter(Boolean) as string[];
  return gaps.length ? gaps.join(", ") : null;
}

export async function readOutcomeRows(customer: any, from: string, to: string): Promise<OutcomeRow[]> {
  const { enums } = await import("google-ads-api");
  const rows = await customer.query(`
    SELECT campaign.id, segments.conversion_action_category, metrics.conversions, metrics.conversions_value
      FROM campaign
     WHERE segments.date BETWEEN '${from}' AND '${to}' AND campaign.status = 'ENABLED'`);
  return (rows as any[]).map((r) => {
    const c = r.segments?.conversion_action_category;
    return {
      campaignId: String(r.campaign?.id ?? ""),
      category: typeof c === "number" ? String((enums.ConversionActionCategory as any)[c] ?? "") : String(c ?? ""),
      conversions: Number(r.metrics?.conversions ?? 0), value: Number(r.metrics?.conversions_value ?? 0),
    };
  });
}

const addDays = (ymd: string, n: number) => new Date(Date.parse(`${ymd}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

/**
 * By campaign id: won CRM sales whose click the platform's click record places on that campaign, against the campaign's cost, over
 * the same window. Null = could not be read, the daily record does not cover the window, or a healthcare client (not read).
 * A campaign with no traced sale is ABSENT: that is not a return of nought.
 */
export async function readConfirmedByCampaign(c: pg.Client, clientId: string, today: string): Promise<Record<string, ConfirmedRead> | null> {
  const from = addDays(today, -CONFIRMED_WINDOW_DAYS);
  try {
    const client = (await c.query(`SELECT healthcare FROM clients WHERE id = $1`, [clientId])).rows[0];
    if (!client || client.healthcare !== false) return null;
    const covered = (await c.query(
      `SELECT count(*) > 0 AND bool_and(ok AND covered_from <= $2) AS ok FROM ads_daily_scans WHERE client_id = $1 AND platform = 'google_ads'`,
      [clientId, from])).rows[0];
    if (!covered?.ok) return null;
    // A client with an inquiry rule is joined only through the CRM's own contact: the linked inquiry's click id.
    const viaInquiry = UNLIKE_OUTCOME_CLIENTS.has(clientId);
    if (viaInquiry) {
      const mark = (await c.query(`SELECT value FROM app_settings WHERE key = $1`, [inquiryReadKey(clientId)])).rows[0];
      if (!mark?.value || JSON.parse(mark.value).ok !== true) return null;
    }
    const link = viaInquiry
      ? `JOIN lead_attributions i ON i.client_id = la.client_id AND i.crm = la.crm AND i.record_type = 'lead' AND i.contact_id = la.contact_id
           AND i.inquiry_kind = 'inquiry' AND NOT i.is_sample AND i.inquiry_on <= la.record_created_on AND i.inquiry_on <= la.won_on`
      : "";
    const sales = (await c.query(
      `SELECT m.campaign_id, count(*)::int AS sales, sum(la.value_cents)::bigint AS cents
         FROM lead_attributions la
         ${link}
         JOIN ads_click_map m ON m.client_id = la.client_id AND m.platform = 'google_ads' AND m.gclid = btrim(${viaInquiry ? "i" : "la"}.gclid)
        WHERE la.client_id = $1 AND la.record_type = 'deal' AND la.stage = 'won' AND NOT la.is_sample AND NOT la.sample_suspect
          AND la.value_cents > 0 AND m.click_date >= $2
        GROUP BY m.campaign_id`, [clientId, from])).rows;
    const cost = (await c.query(
      `SELECT campaign_id, sum(cost_micros)::bigint AS micros FROM ads_daily_metrics
        WHERE client_id = $1 AND platform = 'google_ads' AND metric_date >= $2 AND metric_date < $3 GROUP BY campaign_id`,
      [clientId, from, today])).rows;
    const spent = new Map(cost.map((r: any) => [String(r.campaign_id), Number(r.micros) / 10_000]));
    const out: Record<string, ConfirmedRead> = {};
    for (const s of sales as any[]) {
      const costCents = spent.get(String(s.campaign_id));
      if (costCents) out[String(s.campaign_id)] = { valueCents: Number(s.cents), sales: Number(s.sales), costCents: Math.round(costCents) };
    }
    return out;
  } catch { return null; }
}
