/**
 * What a budget move may raise. Lowering a budget a campaign does not spend
 * saves nothing, so the raise is at most what the donor really stops spending:
 * its average daily spend less its new daily budget. One reading, used by the
 * audit, the apply step and the month check.
 */
import { isBudgetMove } from "./apply-guards.js";
import { accountDay, addDaysYmd } from "./volume-limited.js";

export const SPEND_WINDOW_DAYS = 30;
/** Fewer days with data than this and the average is not trusted. */
export const MIN_SPEND_DAYS = 14;

export interface DailySpend {
  /** Over every day of the window, a day with nothing counted as zero. */
  avgMicros: number;
  daysWithData: number;
}

/** By campaign id, over the last `windowDays` (30 unless said) complete days in the account's time zone.
 *  A campaign with no row is absent. THROWS on a failed read. */
export async function readDailySpend(customer: any, now: Date, windowDays: number = SPEND_WINDOW_DAYS): Promise<Map<string, DailySpend>> {
  const tz = (await customer.query(`SELECT customer.time_zone FROM customer LIMIT 1`))[0]?.customer?.time_zone;
  const today = accountDay(now, tz ? String(tz) : null);
  if (!today) throw new Error("the account's day could not be read");
  const rows = await customer.query(`
    SELECT campaign.id, segments.date, metrics.cost_micros
      FROM campaign
     WHERE segments.date BETWEEN '${addDaysYmd(today, -windowDays)}' AND '${addDaysYmd(today, -1)}'
       AND campaign.status = 'ENABLED'`);
  const sums = new Map<string, { micros: number; days: Set<string> }>();
  for (const r of rows as any[]) {
    const id = String(r.campaign?.id ?? ""), date = String(r.segments?.date ?? ""), micros = Number(r.metrics?.cost_micros);
    if (!id || date.length !== 10 || !Number.isFinite(micros)) continue;
    const s = sums.get(id) ?? { micros: 0, days: new Set<string>() };
    s.micros += micros;
    s.days.add(date);
    sums.set(id, s);
  }
  return new Map(Array.from(sums, ([id, s]) => [id, { avgMicros: Math.round(s.micros / windowDays), daysWithData: s.days.size }]));
}

/** What a donor lowered to `newDailyMicros` really stops spending a day. Unread or thin = nothing. */
export function realReductionMicros(spend: DailySpend | null | undefined, newDailyMicros: number): number {
  return spend && spend.daysWithData >= MIN_SPEND_DAYS ? Math.max(0, spend.avgMicros - newDailyMicros) : 0;
}

export type MoveCheck = { ok: true; donor: DailySpend } | { ok: false; why: string };

/** Re-proves a move against the live account: both budgets as worked out, neither shared, and the raise covered. */
export async function verifyMove(customer: any, body: unknown, now: Date): Promise<MoveCheck> {
  const no = (why: string): MoveCheck => ({ ok: false, why });
  if (!isBudgetMove(body)) return no("it is not one reduction and one raise that adds nothing to the total");
  try {
    let donor: { id: string; next: number } | null = null, raise = 0;
    for (const b of body as { campaign: string; newDailyUsd: number; fromDailyMicros: number }[]) {
      const rows = await customer.query(`
        SELECT campaign.id, campaign_budget.amount_micros, campaign_budget.explicitly_shared
          FROM campaign
         WHERE campaign.name = '${b.campaign.replace(/'/g, "\\'")}' AND campaign.status = 'ENABLED'`);
      const cur = Number(rows[0]?.campaign_budget?.amount_micros);
      if (rows.length !== 1 || rows[0].campaign_budget?.explicitly_shared !== false || !(Math.abs(cur - b.fromDailyMicros) <= 10_000)) {
        return no(`the budget of "${b.campaign}" is shared, has moved or could not be read`);
      }
      const next = Math.round(b.newDailyUsd * 1_000_000);
      if (next < cur) donor = { id: String(rows[0].campaign.id), next };
      else raise = next - cur;
    }
    const spend = donor && (await readDailySpend(customer, now)).get(donor.id);
    if (!donor || !spend) return no("the donor's daily spend could not be read");
    if (spend.daysWithData < MIN_SPEND_DAYS) return no(`the donor has fewer than ${MIN_SPEND_DAYS} days of spend`);
    if (raise > realReductionMicros(spend, donor.next)) return no("the raise is more than the donor would really stop spending");
    return { ok: true, donor: spend };
  } catch {
    return no("the live budgets or the donor's daily spend could not be read");
  }
}
