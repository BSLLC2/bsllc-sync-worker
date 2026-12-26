/** Does the month project at or past the approved ad budget? From the stored daily spend only. */
import type pg from "pg";

/** Null = no approved budget, no finished day yet, or the record is unread or short: nothing is loosened on it. */
export async function readOverPace(c: pg.Client, clientId: string, now: Date): Promise<boolean | null> {
  try {
    const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
    const today = day(now.getTime());
    const first = `${today.slice(0, 7)}-01`, yesterday = day(now.getTime() - 86_400_000), weekAgo = day(now.getTime() - 7 * 86_400_000);
    const approved = Number((await c.query(`SELECT ad_budget_cents FROM client_targets WHERE client_id = $1 AND month <= $2 ORDER BY month DESC LIMIT 1`,
      [clientId, today.slice(0, 7)])).rows[0]?.ad_budget_cents) || null;
    const scan = (await c.query(`SELECT min(covered_from) AS f, max(covered_to) AS t FROM ads_daily_scans WHERE client_id = $1 AND platform = 'google_ads' AND ok`, [clientId])).rows[0] as any;
    if (!approved || today === first || !scan?.f || String(scan.f) > weekAgo || String(scan.f) > first || String(scan.t) < yesterday) return null;
    const r = (await c.query(
      `SELECT COALESCE(sum(cost_micros) FILTER (WHERE metric_date >= $2), 0) AS month, COALESCE(sum(cost_micros) FILTER (WHERE metric_date >= $3), 0) AS week
         FROM ads_daily_metrics WHERE client_id = $1 AND platform = 'google_ads' AND metric_date < $4 AND metric_date >= LEAST($2, $3)`,
      [clientId, first, weekAgo, today])).rows[0] as any;
    const [y, m, d] = today.split("-").map(Number) as [number, number, number];
    const daysLeft = new Date(Date.UTC(y, m, 0)).getUTCDate() - d + 1;
    return (Number(r.month) + (Number(r.week) / 7) * daysLeft) / 10_000 >= approved;
  } catch {
    return null;
  }
}
