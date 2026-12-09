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
const A60 = `(status='answered' AND talk_seconds >= 60)`;
const NOPICK = `(status IS NULL OR status <> 'answered')`;
const HOUR = `lpad(extract(hour from called_at AT TIME ZONE 'America/New_York')::int::text, 2, '0')`;
const DOW = `to_char(called_at AT TIME ZONE 'America/New_York', 'ID Dy')`;
const base = `FROM ctm_calls WHERE client_id = $1 AND to_char(called_at AT TIME ZONE 'America/New_York','YYYY-MM') = $2`;
const inbound = `${base} AND coalesce(direction,'inbound')='inbound'`;

export const SECTIONS: { title: string; sql: string }[] = [
  { title: "first and last call in the month (ET): first | last", sql: `SELECT min(called_at AT TIME ZONE 'America/New_York'), max(called_at AT TIME ZONE 'America/New_York') ${base}` },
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
  { title: "inbound admissions vs other at JB's rule (60 seconds of talk): line | calls | answered 60s+ | not", sql: `SELECT ${LINE}, count(*), count(*) FILTER (WHERE status='answered' AND talk_seconds >= 60), count(*) FILTER (WHERE NOT (status='answered' AND coalesce(talk_seconds,0) >= 60)) ${inbound} GROUP BY 1 ORDER BY 1` },
  { title: "admissions calls at 60s by time band: band | calls | answered 60s+", sql: `SELECT ${hrs}, count(*), count(*) FILTER (WHERE status='answered' AND talk_seconds >= 60) ${inbound} AND ${ADMISSIONS_SQL} GROUP BY 1 ORDER BY 1` },
  { title: "admissions by band and outcome: band | calls | answered 60s+ | answered under 60s | rang, no pickup", sql: `SELECT ${hrs}, count(*), count(*) FILTER (WHERE ${A60}), count(*) FILTER (WHERE status='answered' AND coalesce(talk_seconds,0) < 60), count(*) FILTER (WHERE ${NOPICK}) ${inbound} AND ${ADMISSIONS_SQL} GROUP BY 1 ORDER BY 1` },
  { title: "admissions, weekday 8-6, by hour: hour | calls | answered 60s+ | answered under 60s | rang, no pickup", sql: `SELECT ${HOUR}, count(*), count(*) FILTER (WHERE ${A60}), count(*) FILTER (WHERE status='answered' AND coalesce(talk_seconds,0) < 60), count(*) FILTER (WHERE ${NOPICK}) ${inbound} AND ${ADMISSIONS_SQL} AND ${hrs} = 'weekday 8-6' GROUP BY 1 ORDER BY 1` },
  { title: "admissions, weekday 8-6, by day: day | calls | answered 60s+ | rang, no pickup", sql: `SELECT ${DOW}, count(*), count(*) FILTER (WHERE ${A60}), count(*) FILTER (WHERE ${NOPICK}) ${inbound} AND ${ADMISSIONS_SQL} AND ${hrs} = 'weekday 8-6' GROUP BY 1 ORDER BY 1` },
  { title: "admissions no-pickup status words: status | calls", sql: `SELECT coalesce(status,'(none)'), count(*) ${inbound} AND ${ADMISSIONS_SQL} AND ${NOPICK} GROUP BY 1 ORDER BY 2 DESC` },
  { title: "admissions callers: callers | reached 60s+ at least once | never reached | never reached, tried only after hours | never reached, tried in business hours", sql: `SELECT count(*), count(*) FILTER (WHERE got), count(*) FILTER (WHERE NOT got), count(*) FILTER (WHERE NOT got AND NOT biz), count(*) FILTER (WHERE NOT got AND biz) FROM (SELECT caller_hash, bool_or(${A60}) AS got, bool_or(${hrs} = 'weekday 8-6') AS biz ${inbound} AND ${ADMISSIONS_SQL} AND caller_hash IS NOT NULL GROUP BY 1) t` },
  { title: "admissions callers never reached, by calls made: calls made | callers", sql: `SELECT CASE WHEN n >= 3 THEN '3+' ELSE n::text END, count(*) FROM (SELECT caller_hash, count(*) AS n, bool_or(${A60}) AS got ${inbound} AND ${ADMISSIONS_SQL} AND caller_hash IS NOT NULL GROUP BY 1) t WHERE NOT got GROUP BY 1 ORDER BY 1` },
  { title: "admissions calls from Google Ads: calls | answered 60s+ | rang, no pickup", sql: `SELECT count(*), count(*) FILTER (WHERE ${A60}), count(*) FILTER (WHERE ${NOPICK}) ${inbound} AND ${ADMISSIONS_SQL} AND (gclid IS NOT NULL OR tags_google_ads_conversion)` },
  { title: "admissions no-pickup by how long it rang: ring time | calls | hung up | rang out", sql: `SELECT CASE WHEN ring_seconds IS NULL THEN '(unread)' WHEN ring_seconds < 10 THEN '0-9s' WHEN ring_seconds < 30 THEN '10-29s' WHEN ring_seconds < 60 THEN '30-59s' ELSE '60s+' END, count(*), count(*) FILTER (WHERE status='hangup'), count(*) FILTER (WHERE status='no_answer') ${inbound} AND ${ADMISSIONS_SQL} AND ${NOPICK} GROUP BY 1 ORDER BY 1` },
  { title: "admissions by source: source | calls | answered 60s+ | rang, no pickup", sql: `SELECT coalesce(tracking_source,'(none)'), count(*), count(*) FILTER (WHERE ${A60}), count(*) FILTER (WHERE ${NOPICK}) ${inbound} AND ${ADMISSIONS_SQL} GROUP BY 1 ORDER BY 2 DESC LIMIT 12` },
  { title: "admissions answered under 60s, talk length: bucket | calls", sql: `SELECT CASE WHEN coalesce(talk_seconds,0)=0 THEN '0s' WHEN talk_seconds<15 THEN '1-14s' WHEN talk_seconds<30 THEN '15-29s' ELSE '30-59s' END, count(*) ${inbound} AND ${ADMISSIONS_SQL} AND status='answered' AND coalesce(talk_seconds,0) < 60 GROUP BY 1 ORDER BY 1` },
  { title: "CTM history held for this client: earliest call (ET)", sql: `SELECT min(called_at AT TIME ZONE 'America/New_York') FROM ctm_calls WHERE client_id = $1 AND $2::text IS NOT NULL` },
  { title: "admissions callers sorted by what the call log shows about them: kind | callers | never reached | of those, from Google Ads", sql: `SELECT kind, count(*), count(*) FILTER (WHERE NOT got), count(*) FILTER (WHERE NOT got AND ad) FROM (SELECT CASE WHEN m.caller_hash IN (SELECT caller_hash FROM ctm_calls WHERE client_id = $1 AND caller_hash IS NOT NULL AND called_at < ($2::text || '-01')::date AND called_at >= ($2::text || '-01')::date - interval '180 days') THEN '1 known number: called OCH in the 180 days before' WHEN m.caller_hash IN (SELECT caller_hash ${base} AND caller_hash IS NOT NULL AND NOT ${ADMISSIONS_SQL}) THEN '2 also called the main or other lines this month' WHEN m.n >= 2 OR m.maxring >= 30 THEN '3 new number, kept trying (2+ calls or rang 30s+)' WHEN m.maxring < 10 THEN '5 new number, one call, gone in under 10s' ELSE '4 new number, one call, rang 10-29s' END AS kind, m.got, m.ad FROM (SELECT caller_hash, bool_or(${A60}) AS got, max(coalesce(ring_seconds, 0)) AS maxring, count(*) AS n, bool_or(gclid IS NOT NULL OR tags_google_ads_conversion OR tracking_source = 'Google Ads') AS ad ${inbound} AND ${ADMISSIONS_SQL} AND caller_hash IS NOT NULL GROUP BY 1) m) t GROUP BY 1 ORDER BY 1` },
  { title: "phone menu key the call tracker sent to the OS (web_inquiries, call rows): key | calls | with a menu path", sql: `SELECT coalesce(call_menu_key, '(not sent)'), count(*), count(*) FILTER (WHERE call_menu_path IS NOT NULL) FROM web_inquiries WHERE client_slug = (SELECT trim(both '-' from regexp_replace(lower(name), '[^a-z0-9]+', '-', 'g')) FROM clients WHERE id = $1) AND call_status IS NOT NULL AND to_char(submitted_at AT TIME ZONE 'America/New_York','YYYY-MM') = $2 GROUP BY 1 ORDER BY 2 DESC` },
  { title: "Clarity site visits by day (seo_clarity_account_days): day | human sessions | bot sessions", sql: `SELECT day, human_sessions, bot_sessions FROM seo_clarity_account_days WHERE client_id = $1 AND day LIKE $2::text || '-%' ORDER BY day` },
  { title: "Clarity by page, month so far, session-weighted (seo_clarity_days): page | sessions | scroll depth % | engaged seconds | dead click % | rage click % | quick back %", sql: `SELECT page_path, sum(sessions), round((sum(scroll_depth_avg * sessions) / nullif(sum(sessions) FILTER (WHERE scroll_depth_avg IS NOT NULL), 0))::numeric, 1), round((sum(engagement_seconds * sessions) / nullif(sum(sessions) FILTER (WHERE engagement_seconds IS NOT NULL), 0))::numeric, 0), round((sum(dead_click_pct * sessions) / nullif(sum(sessions) FILTER (WHERE dead_click_pct IS NOT NULL), 0))::numeric, 1), round((sum(rage_click_pct * sessions) / nullif(sum(sessions) FILTER (WHERE rage_click_pct IS NOT NULL), 0))::numeric, 1), round((sum(quickback_pct * sessions) / nullif(sum(sessions) FILTER (WHERE quickback_pct IS NOT NULL), 0))::numeric, 1) FROM seo_clarity_days WHERE client_id = $1 AND day LIKE $2::text || '-%' GROUP BY 1 ORDER BY 2 DESC NULLS LAST LIMIT 20` },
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
  return out;
}
