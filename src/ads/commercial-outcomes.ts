/**
 * Reads the outcome levels a budget verdict is judged on, for one pair of
 * matched windows (see matched-windows.ts, budget-outcome.ts).
 *
 *   L2 closed sales / admissions: lead_attributions rows won inside the window
 *      (won_on), not sample data. Counted at ACCOUNT level: a CRM deal is not
 *      attributed to a campaign.
 *   L3 qualified leads: web_inquiries through COUNTED_LEAD_SQL, the same
 *      junk filter the Website Leads page uses. Account level.
 *   L1 contribution margin: the worker does not read one. Not returned.
 *
 * Every read here THROWS on failure. A failed read is "could not read", never
 * a count of nought, and the caller records no verdict and retries.
 */
import type pg from "pg";
import { COUNTED_LEAD_SQL } from "./lead-filter.js";
import type { LevelReading } from "./budget-outcome.js";
import type { MatchedWindows } from "./matched-windows.js";

const slugify = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

export interface AccountCost { beforeMicros: number; afterMicros: number }

export async function readCommercialLevels(
  c: pg.Client,
  clientId: string,
  w: MatchedWindows,
  accountCost: AccountCost,
): Promise<LevelReading[]> {
  const { rows: cl } = await c.query<{ name: string }>(`SELECT name FROM clients WHERE id = $1`, [clientId]);
  if (!cl[0]) throw new Error(`client ${clientId} not found`);
  const slug = slugify(cl[0].name);

  const count = async (sql: string, params: unknown[]) => {
    const { rows } = await c.query<{ n: string }>(sql, params);
    return Number(rows[0]?.n);
  };
  const leadSql = `SELECT count(*)::text AS n FROM web_inquiries
                    WHERE client_slug = $1 AND submitted_at >= $2::date AND submitted_at < ($3::date + 1)
                      AND ${COUNTED_LEAD_SQL}`;
  // won_on is text, 'YYYY-MM-DD': compared as text, because text >= date is an error in Postgres.
  const wonSql = `SELECT count(*)::text AS n FROM lead_attributions
                   WHERE client_id = $1 AND stage = 'won' AND NOT is_sample
                     AND left(won_on, 10) BETWEEN $2 AND $3`;
  const leadsB = await count(leadSql, [slug, w.beforeStart, w.beforeEnd]);
  const leadsA = await count(leadSql, [slug, w.afterStart, w.afterEnd]);
  const wonB = await count(wonSql, [clientId, w.beforeStart, w.beforeEnd]);
  const wonA = await count(wonSql, [clientId, w.afterStart, w.afterEnd]);
  for (const n of [leadsB, leadsA, wonB, wonA]) {
    if (!Number.isFinite(n)) throw new Error("a commercial count came back unreadable");
  }
  const cost = { costBeforeMicros: accountCost.beforeMicros, costAfterMicros: accountCost.afterMicros, scope: "account" as const };
  // Highest level first.
  return [
    { level: "L2", label: "closed sales or admissions", before: wonB, after: wonA, ...cost },
    { level: "L3", label: "qualified leads", before: leadsB, after: leadsA, ...cost },
  ];
}
