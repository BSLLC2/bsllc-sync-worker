/**
 * The queries and printing behind `och-call-breakdown.ts`, kept apart so a test can run them
 * against a throwaway table. READ-ONLY: SELECT statements only, counts only, never a phone
 * number, a caller hash or any patient detail.
 *
 * Rows are read with `rowMode: "array"`. The old script read them as objects, and Postgres
 * names every bare `count(*)` column "count", so all but the last count in a row collapsed
 * into one key and only one number printed per line (the totals line showed just 6).
 */
import type pg from "pg";

/**
 * Admissions vs other. OCH's admissions intake (the ORC Queue) is fed by its marketing
 * tracking numbers: every number on the ads, the website, Google Business Profile and the
 * directories carries a tracking label in CallTrackingMetrics. Calls with no tracking label
 * reached OCH some other way (the main line, operations, an untracked number).
 * Rule: an inbound call is an admissions call when its tracking label is set and not blank.
 * The menu key a caller pressed (1 = ORC Queue) is not stored, so it cannot be used here.
 */
export const ADMISSIONS_SQL = `(tracking_label IS NOT NULL AND btrim(tracking_label) <> '')`;
export const isAdmissionsCall = (trackingLabel: string | null | undefined): boolean =>
  trackingLabel != null && trackingLabel.trim() !== "";
const LINE = `CASE WHEN ${ADMISSIONS_SQL} THEN 'admissions (tracking label set)' ELSE 'other (no tracking label)' END`;

const ANSWERED = `(status='answered' AND talk_seconds >= 30)`;
const NOT_ANSWERED = `NOT (status='answered' AND coalesce(talk_seconds,0) >= 30)`;
const ans = `CASE WHEN status='answered' AND talk_seconds >= 30 THEN 'answered 30s+' WHEN status='answered' AND talk_seconds >= 1 THEN 'answered under 30s' WHEN status='answered' THEN 'answered, talk unread' ELSE coalesce(status,'(none)') END`;
const hrs = `CASE WHEN extract(isodow from called_at AT TIME ZONE 'America/New_York') >= 6 THEN 'weekend' WHEN extract(hour from called_at AT TIME ZONE 'America/New_York') < 8 THEN 'weekday before 8' WHEN extract(hour from called_at AT TIME ZONE 'America/New_York') >= 18 THEN 'weekday 6pm+' ELSE 'weekday 8-6' END`;
const base = `FROM ctm_calls WHERE client_id = $1 AND to_char(called_at AT TIME ZONE 'America/New_York','YYYY-MM') = $2`;
const inbound = `${base} AND coalesce(direction,'inbound')='inbound'`;

export const SECTIONS: { title: string; sql: string }[] = [
  { title: "total | inbound | outbound | direction unread", sql: `SELECT count(*), count(*) FILTER (WHERE direction='inbound'), count(*) FILTER (WHERE direction='outbound'), count(*) FILTER (WHERE direction IS NULL) ${base}` },
  { title: "inbound admissions vs other: line | calls | answered 30s+ | not", sql: `SELECT ${LINE}, count(*), count(*) FILTER (WHERE ${ANSWERED}), count(*) FILTER (WHERE ${NOT_ANSWERED}) ${inbound} GROUP BY 1 ORDER BY 1` },
  { title: "inbound admissions vs other by time band: line | band | calls | answered 30s+ | not", sql: `SELECT ${LINE}, ${hrs}, count(*), count(*) FILTER (WHERE ${ANSWERED}), count(*) FILTER (WHERE ${NOT_ANSWERED}) ${inbound} GROUP BY 1, 2 ORDER BY 1, 2` },
  { title: "inbound by outcome: outcome | calls", sql: `SELECT ${ans} AS outcome, count(*) ${inbound} GROUP BY 1 ORDER BY 2 DESC, 1` },
  { title: "inbound unique callers | first-time | repeat-tagged", sql: `SELECT count(DISTINCT caller_hash), count(*) FILTER (WHERE tags_repeat IS NOT TRUE), count(*) FILTER (WHERE tags_repeat) ${inbound}` },
  { title: "unique callers never answered 30s+ in the month", sql: `SELECT count(*) FROM (SELECT caller_hash, bool_or(${ANSWERED}) AS got ${inbound} AND caller_hash IS NOT NULL GROUP BY 1) t WHERE NOT got` },
  { title: "inbound by tracking label: label | calls | answered 30s+ | not", sql: `SELECT coalesce(tracking_label,'(none)'), count(*), count(*) FILTER (WHERE ${ANSWERED}), count(*) FILTER (WHERE ${NOT_ANSWERED}) ${inbound} GROUP BY 1 ORDER BY 2 DESC, 1 LIMIT 25` },
  { title: "inbound by line source: source | calls | answered 30s+", sql: `SELECT coalesce(line_source,'(none)'), count(*), count(*) FILTER (WHERE ${ANSWERED}) ${inbound} GROUP BY 1 ORDER BY 2 DESC, 1` },
  { title: "inbound by time band: band | calls | answered 30s+ | not", sql: `SELECT ${hrs}, count(*), count(*) FILTER (WHERE ${ANSWERED}), count(*) FILTER (WHERE ${NOT_ANSWERED}) ${inbound} GROUP BY 1 ORDER BY 1` },
  { title: "inbound Google Ads (gclid or Google Ads tag): calls | answered 30s+", sql: `SELECT count(*), count(*) FILTER (WHERE ${ANSWERED}) ${inbound} AND (gclid IS NOT NULL OR tags_google_ads_conversion)` },
  { title: "talk-time buckets, all inbound: bucket | calls", sql: `SELECT CASE WHEN talk_seconds IS NULL THEN '(unread)' WHEN talk_seconds=0 THEN '0s' WHEN talk_seconds<30 THEN '1-29s' WHEN talk_seconds<60 THEN '30-59s' ELSE '60s+' END, count(*) ${inbound} GROUP BY 1 ORDER BY 1` },
];

/**
 * Microsoft Clarity for the month (read-only; counts and averages, no visitor). Averages are weighted by
 * sessions, and only over days that have the figure, so a day with no timing does not pull the average to 0.
 * A null prints "(none)". Device and channel read the project-level rows (page_path ''), never a sum across pages; the top-pages section is per page.
 */
const CLARITY_MONTH = `to_char(day::date, 'YYYY-MM') = $2`;
const wavg = (col: string) => `round((sum(${col} * sessions) FILTER (WHERE ${col} IS NOT NULL AND sessions IS NOT NULL) / nullif(sum(sessions) FILTER (WHERE ${col} IS NOT NULL AND sessions IS NOT NULL), 0))::numeric, 1)`;
const segment = (dim: string) =>
  `SELECT value, sum(sessions), sum(bot_sessions), ${wavg("active_time_seconds")}, ${wavg("total_time_seconds")} FROM seo_clarity_segment_days WHERE client_id = $1 AND ${CLARITY_MONTH} AND dim = '${dim}' AND page_path = '' GROUP BY 1 ORDER BY 2 DESC NULLS LAST, 1 LIMIT 25`;
export const CLARITY_SECTIONS: { title: string; sql: string }[] = [
  { title: "Clarity by device: device | sessions | bot sessions | avg active s | avg total s", sql: segment("device") },
  { title: "Clarity by channel: channel | sessions | bot sessions | avg active s | avg total s", sql: segment("channel") },
  { title: "Clarity project day totals: days | human sessions | bot sessions | bot share % of all", sql: `SELECT count(*), sum(human_sessions), sum(bot_sessions), CASE WHEN count(*) FILTER (WHERE human_sessions IS NULL) > 0 THEN NULL ELSE round((100.0 * sum(bot_sessions) / nullif(sum(human_sessions) + sum(bot_sessions), 0))::numeric, 1) END FROM seo_clarity_account_days WHERE client_id = $1 AND ${CLARITY_MONTH}` },
  { title: "Clarity top 10 pages by sessions, per page: page | sessions | bot sessions | avg active s | avg total s", sql: `SELECT page_path, sum(sessions), sum(bot_sessions), ${wavg("engagement_seconds")}, ${wavg("total_time_seconds")} FROM seo_clarity_days WHERE client_id = $1 AND ${CLARITY_MONTH} GROUP BY 1 ORDER BY 2 DESC NULLS LAST, 1 LIMIT 10` },
];

/** One printed line per row, every column in order, `(none)` for a null. */
export function formatRows(rows: unknown[][]): string[] {
  return rows.map((row) => "  " + row.map((v) => (v === null || v === undefined ? "(none)" : String(v))).join(" | "));
}

export async function breakdown(c: pg.Client, clientId: string, month: string): Promise<string[]> {
  if (!/^\d{4}-\d{2}$/.test(month)) throw new Error("--month must be YYYY-MM");
  const out = [`OCH calls, ${month} (America/New_York). Counts only.`, `Admissions rule: an inbound call whose tracking label is set (OCH's marketing tracking numbers feed admissions); other = no tracking label.`];
  for (const s of SECTIONS) {
    const r = await c.query({ text: s.sql, values: [clientId, month], rowMode: "array" });
    out.push("", `## ${s.title}`, ...formatRows(r.rows as unknown[][]));
  }
  for (const s of CLARITY_SECTIONS) {
    const r = await c.query({ text: s.sql, values: [clientId, month], rowMode: "array" });
    out.push("", `## ${s.title}`, ...formatRows(r.rows as unknown[][]));
  }
  return out;
}
