/**
 * READ-ONLY. Breaks down OCH's tracked calls for one month so the "367 calls, 150 answered"
 * figure can be explained: inbound vs outbound, answered by talk time, tracking line,
 * business hours vs after hours, unique callers and repeats. Prints counts only:
 * never a phone number, a caller hash or any patient detail. SELECT statements only.
 */
import "dotenv/config";
import pg from "pg";
import { withVerifyFull } from "./db-url.js";

const CLIENT = "1bc64fac-f1ef-45ed-9815-f11cbe65cdae";
const month = (process.argv.find((a) => a.startsWith("--month=")) ?? "--month=2026-11").slice(8);
if (!/^\d{4}-\d{2}$/.test(month)) throw new Error("--month must be YYYY-MM");

const c = new pg.Client({ connectionString: withVerifyFull(process.env.DATABASE_URL ?? "") });
await c.connect();
const base = `FROM ctm_calls WHERE client_id = $1 AND to_char(called_at AT TIME ZONE 'America/New_York','YYYY-MM') = $2`;
const p = [CLIENT, month];
async function show(title: string, sql: string) {
  const r = await c.query(sql, p);
  console.log(`\n## ${title}`);
  for (const row of r.rows) console.log("  " + Object.values(row).map((v) => (v === null ? "(none)" : String(v))).join(" | "));
}
const ans = `CASE WHEN status='answered' AND talk_seconds >= 30 THEN 'answered 30s+' WHEN status='answered' AND talk_seconds >= 1 THEN 'answered under 30s' WHEN status='answered' THEN 'answered, talk unread' ELSE coalesce(status,'(none)') END`;
const hrs = `CASE WHEN extract(isodow from called_at AT TIME ZONE 'America/New_York') >= 6 THEN 'weekend' WHEN extract(hour from called_at AT TIME ZONE 'America/New_York') < 8 THEN 'weekday before 8' WHEN extract(hour from called_at AT TIME ZONE 'America/New_York') >= 18 THEN 'weekday 6pm+' ELSE 'weekday 8-6' END`;
console.log(`OCH calls, ${month} (America/New_York). Counts only.`);
await show("total | inbound | outbound | direction unread", `SELECT count(*), count(*) FILTER (WHERE direction='inbound'), count(*) FILTER (WHERE direction='outbound'), count(*) FILTER (WHERE direction IS NULL) ${base}`);
await show("inbound by outcome", `SELECT ${ans} AS outcome, count(*) ${base} AND coalesce(direction,'inbound')='inbound' GROUP BY 1 ORDER BY 2 DESC`);
await show("inbound unique callers | first-time | repeat-tagged", `SELECT count(DISTINCT caller_hash), count(*) FILTER (WHERE tags_repeat IS NOT TRUE), count(*) FILTER (WHERE tags_repeat) ${base} AND coalesce(direction,'inbound')='inbound'`);
await show("unique callers never answered 30s+ in the month", `SELECT count(*) FROM (SELECT caller_hash, bool_or(status='answered' AND talk_seconds>=30) AS got ${base} AND coalesce(direction,'inbound')='inbound' AND caller_hash IS NOT NULL GROUP BY 1) t WHERE NOT got`);
await show("inbound by tracking label: calls | answered 30s+ | not", `SELECT coalesce(tracking_label,'(none)'), count(*), count(*) FILTER (WHERE status='answered' AND talk_seconds>=30), count(*) FILTER (WHERE NOT (status='answered' AND coalesce(talk_seconds,0)>=30)) ${base} AND coalesce(direction,'inbound')='inbound' GROUP BY 1 ORDER BY 2 DESC LIMIT 25`);
await show("inbound by line source: calls | answered 30s+", `SELECT coalesce(line_source,'(none)'), count(*), count(*) FILTER (WHERE status='answered' AND talk_seconds>=30) ${base} AND coalesce(direction,'inbound')='inbound' GROUP BY 1 ORDER BY 2 DESC`);
await show("inbound by time band: calls | answered 30s+ | not", `SELECT ${hrs}, count(*), count(*) FILTER (WHERE status='answered' AND talk_seconds>=30), count(*) FILTER (WHERE NOT (status='answered' AND coalesce(talk_seconds,0)>=30)) ${base} AND coalesce(direction,'inbound')='inbound' GROUP BY 1 ORDER BY 1`);
await show("inbound Google Ads (gclid or Google Ads tag): calls | answered 30s+", `SELECT count(*), count(*) FILTER (WHERE status='answered' AND talk_seconds>=30) ${base} AND coalesce(direction,'inbound')='inbound' AND (gclid IS NOT NULL OR tags_google_ads_conversion)`);
await show("talk-time buckets, all inbound", `SELECT CASE WHEN talk_seconds IS NULL THEN '(unread)' WHEN talk_seconds=0 THEN '0s' WHEN talk_seconds<30 THEN '1-29s' WHEN talk_seconds<60 THEN '30-59s' ELSE '60s+' END, count(*) ${base} AND coalesce(direction,'inbound')='inbound' GROUP BY 1 ORDER BY 1`);
await c.end();
