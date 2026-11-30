/**
 * src/mrr-rule.ts — what a client's row in mrr_history says this month. Pure:
 * no database, no clock, no network.
 *
 * THE DEFECT THIS ENDS. snapshot-mrr copied `clients.monthly_retainer_cents`
 * into mrr_history for EVERY client, every month, with no look at status. Nothing
 * clears that column when an account churns or pauses, so a client who left in
 * June kept being written at their last retainer every month after, and the
 * dashboard's chart could never draw churn at all: the line stayed flat where it
 * should have stepped down. The app now names those accounts under the
 * Contracted retainers tile (`snapshotOnly`), but a name beside a wrong figure is
 * a patch over a wrong figure. The figure is written here.
 *
 * THE RULE IS THE APP'S, AND THE TWO MUST STAY THE SAME. The Financials overview
 * counts an account as billable when it is not internal and its status is
 * `launch` or `active` (server/storage.ts, `billable`). A month's snapshot is
 * that same question asked at snapshot time, so an account that is not billable
 * is written as NOUGHT, not skipped: a missing row would read as "nobody
 * recorded this month", which is the opposite of "we recorded that they pay us
 * nothing".
 *
 * WHAT IT DELIBERATELY DOES NOT DO.
 *   - It never edits a month that is already written. A client who churned in
 *     June WAS a real retainer client in January, and applying today's status to
 *     the past would erase them from every month they paid us. Only the month
 *     the job runs in is written, and an earlier month is only ever repaired by
 *     somebody naming the client and the month on the command line.
 *   - It never changes `clients.monthly_retainer_cents`. That is the app's
 *     record of the contract. The snapshot reports what was BILLABLE.
 *   - It does not guess at a status it does not recognise. An unknown status is
 *     treated as not billable and named in the run's output, because inventing a
 *     retainer for a status nothing here has heard of is the worse error.
 */
export const BILLABLE_STATUSES: readonly string[] = ["launch", "active"];

export interface MrrClientRow {
  id: string;
  name: string;
  status: string | null;
  isInternal: boolean | null;
  /** clients.monthly_retainer_cents, null where nobody recorded one. */
  retainerCents: number | null;
}

export interface MrrReading {
  /** What mrr_history gets for the month. */
  cents: number;
  /** Why it is not the stored retainer, or null when it is. */
  zeroedBecause: "internal" | "not_billable" | null;
  /** The retainer the client record still carries while the snapshot says nought. */
  carriedCents: number;
  /** A status this rule did not recognise at all. */
  unknownStatus: boolean;
}

const KNOWN_STATUSES = ["launch", "active", "paused", "churned"];

export function mrrFor(row: MrrClientRow): MrrReading {
  const stored = Math.max(0, Math.round(Number(row.retainerCents) || 0));
  if (row.isInternal) return { cents: 0, zeroedBecause: stored > 0 ? "internal" : null, carriedCents: stored, unknownStatus: false };
  const status = (row.status ?? "").trim().toLowerCase();
  if (BILLABLE_STATUSES.includes(status)) return { cents: stored, zeroedBecause: null, carriedCents: 0, unknownStatus: false };
  return {
    cents: 0,
    zeroedBecause: stored > 0 ? "not_billable" : null,
    carriedCents: stored,
    unknownStatus: !KNOWN_STATUSES.includes(status),
  };
}
