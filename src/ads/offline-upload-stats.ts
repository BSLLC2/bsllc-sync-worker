/**
 * What the OCH offline upload says about itself (handoff 146, R97). Pure: no database, no network.
 *
 * The app's daily och_freshness check reads `app_settings` key `offline_upload_stats:<client>` to say whether conversions
 * are reaching Google Ads. The value is counts only: no click id, no person. `sent`, `accepted` and `rejected` are rolling
 * 7-day totals over real sends; a validate-only run sends nothing, so it adds nothing to them. A count the worker does
 * not know is left out of the value, never written as 0. `days` is the small day-by-day tally the totals come from.
 */

export const statsKey = (clientSlug: string): string => `offline_upload_stats:${clientSlug}`;

export const STATS_WINDOW_DAYS = 7;
export const STATS_ERROR_MAX = 300;

export interface StatsDay { d: string; sent: number; accepted: number; rejected: number }
export interface StatsValue {
  mode: "send" | "validate";
  at: string;
  sent?: number;
  accepted?: number;
  rejected?: number;
  error: string | null;
  days?: StatsDay[];
}
export interface StatsRun {
  mode: "send" | "validate";
  at: Date;
  /** Rows Google accepted and refused in this run's real send. Null for a validate-only run: nothing was sent. */
  accepted: number | null;
  rejected: number | null;
  error: string | null;
}

const dayOf = (d: Date): string => d.toISOString().slice(0, 10);
const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0);

function readDays(prev: string | null | undefined): StatsDay[] {
  try {
    const v = JSON.parse(prev ?? "null") as { days?: unknown } | null;
    if (!v || !Array.isArray(v.days)) return [];
    return v.days
      .filter((x): x is Record<string, unknown> => !!x && typeof x === "object" && typeof (x as { d?: unknown }).d === "string")
      .map((x) => ({ d: String(x.d), sent: num(x.sent), accepted: num(x.accepted), rejected: num(x.rejected) }));
  } catch {
    return [];
  }
}

/** The error text kept on the value: one line, at most 300 characters, or null. */
export function cleanError(e: string | null | undefined): string | null {
  const t = (e ?? "").replace(/\s+/g, " ").trim();
  return t ? t.slice(0, STATS_ERROR_MAX) : null;
}

/** The next stored value, from the previous one and this run. */
export function nextStats(prev: string | null | undefined, run: StatsRun): StatsValue {
  const today = dayOf(run.at);
  const oldest = dayOf(new Date(run.at.getTime() - (STATS_WINDOW_DAYS - 1) * 86_400_000));
  let days = readDays(prev).filter((x) => x.d >= oldest && x.d <= today);
  if (run.accepted != null || run.rejected != null) {
    const acc = run.accepted ?? 0, rej = run.rejected ?? 0;
    const mine = days.find((x) => x.d === today);
    if (mine) { mine.accepted += acc; mine.rejected += rej; mine.sent += acc + rej; }
    else days = [...days, { d: today, sent: acc + rej, accepted: acc, rejected: rej }];
  }
  days.sort((a, b) => (a.d < b.d ? -1 : 1));
  const out: StatsValue = { mode: run.mode, at: run.at.toISOString(), error: cleanError(run.error) };
  // Totals exist once at least one real send has been tallied in the window; before that they are unknown, not 0.
  if (days.length) {
    out.sent = days.reduce((s, x) => s + x.sent, 0);
    out.accepted = days.reduce((s, x) => s + x.accepted, 0);
    out.rejected = days.reduce((s, x) => s + x.rejected, 0);
    out.days = days;
  }
  return out;
}

/**
 * `mode=send sent=N accepted=N rejected=N` (rolling 7-day totals) for the run log and the heartbeat note; unknown counts
 * are left out. With `run` from a real send, ` run_sent=N run_rejected=N` follows: what this run alone sent and Google
 * refused. The heartbeat turns red on `run_rejected`, not on the 7-day total, so one refusal that a later run cured does
 * not keep the job red for a week (the app's och_freshness check still reports the 7-day total).
 */
export function statsLine(v: StatsValue, run?: Pick<StatsRun, "accepted" | "rejected">): string {
  const parts = [`mode=${v.mode}`];
  if (v.sent != null) parts.push(`sent=${v.sent}`);
  if (v.accepted != null) parts.push(`accepted=${v.accepted}`);
  if (v.rejected != null) parts.push(`rejected=${v.rejected}`);
  if (run && (run.accepted != null || run.rejected != null)) {
    parts.push(`run_sent=${(run.accepted ?? 0) + (run.rejected ?? 0)}`, `run_rejected=${run.rejected ?? 0}`);
  }
  return parts.join(" ");
}

/** True when the heartbeat note says this run itself had rows refused. */
export const runRejectedInLine = (line: string): boolean => /(^| )run_rejected=[1-9]/.test(line);

/** Red when anything was rejected or Google answered with an error. */
export const statsRed = (v: StatsValue): boolean => (v.rejected ?? 0) > 0 || v.error != null;
