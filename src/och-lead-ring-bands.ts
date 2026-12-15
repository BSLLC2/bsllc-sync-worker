/**
 * READ-ONLY. OCH new callers ("lead" calls) by how long the phone rang, for one window.
 * Uses the dashboard's lead rule (bsllc-account-health shared/call-lead-ops.ts, R167/R168), reproduced here:
 *   inbound = coalesce(direction,'inbound')='inbound'; admissions line = tracking_label set;
 *   answered = status 'answered' and talk_seconds >= 60;
 *   ops call = a callback (we called them, or their previous call was answered, within 14 days) or a known caller
 *   (answered at 60s+ before, or called an untracked line); lead = admissions-line call that is not an ops call.
 * Prints counts only: never a number, caller hash or patient detail. SELECT only.
 * Usage: npm run och-lead-ring-bands -- --from=2026-12-01 --to=2026-12-14
 */
import "dotenv/config";
import pg from "pg";
import { withVerifyFull } from "./db-url.js";

const CLIENT = "1bc64fac-f1ef-45ed-9815-f11cbe65cdae";
const SECONDS = 60;
const CALLBACK_MS = 14 * 86_400_000;
const arg = (k: string, d: string) => (process.argv.find((a) => a.startsWith(`--${k}=`)) ?? `--${k}=${d}`).slice(k.length + 3);
const from = arg("from", "2026-12-01");
const to = arg("to", "2026-12-14");

interface Row { at: Date; label: string | null; status: string | null; talk: number | null; ring: number | null; dir: string | null; hash: string | null }
const FMT = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" });
const ymd = (d: Date) => FMT.format(d);
const inbound = (r: Row) => (r.dir ?? "inbound") === "inbound";
const labelled = (r: Row) => r.label != null && r.label.trim() !== "";
const answered = (r: Row) => r.status === "answered" && (r.talk ?? -1) >= SECONDS;

const c = new pg.Client({ connectionString: withVerifyFull(process.env.DATABASE_URL ?? "") });
await c.connect();
try {
  const { rows } = await c.query(
    `SELECT called_at, tracking_label, status, talk_seconds, ring_seconds, direction, caller_hash
       FROM ctm_calls WHERE client_id = $1 AND called_at >= now() - interval '400 days' ORDER BY called_at, id`, [CLIENT]);
  const facts: Row[] = rows.map((r) => ({ at: new Date(r.called_at), label: r.tracking_label, status: r.status, talk: r.talk_seconds, ring: r.ring_seconds, dir: r.direction, hash: r.caller_hash && String(r.caller_hash).trim() !== "" ? r.caller_hash : null }));
  const hist = new Map<string, Row[]>();
  const known = new Map<string, boolean>();
  const kind = new Map<Row, string>();
  for (const f of facts) {
    if (inbound(f)) {
      if (!labelled(f)) kind.set(f, "other_line");
      else {
        const prior = f.hash ? hist.get(f.hash) ?? [] : [];
        const t = f.at.getTime();
        const prev = prior.length ? prior[prior.length - 1]! : null;
        const calledBack = prior.some((p) => (p.dir ?? "inbound") === "outbound" && t - p.at.getTime() <= CALLBACK_MS)
          || (prev != null && t - prev.at.getTime() <= CALLBACK_MS && answered(prev));
        kind.set(f, calledBack ? "callback" : f.hash && known.get(f.hash) ? "known" : "lead");
      }
    }
    if (f.hash) {
      hist.set(f.hash, [...(hist.get(f.hash) ?? []), f]);
      if (answered(f) || (inbound(f) && !labelled(f))) known.set(f.hash, true);
    }
  }
  const lead = facts.filter((f) => kind.get(f) === "lead" && ymd(f.at) >= from && ymd(f.at) <= to);
  const band = (r: Row) => r.ring == null ? "ring time not recorded" : r.ring < 10 ? "rang under 10 seconds" : r.ring < 30 ? "rang 10 to 29 seconds" : "rang 30 seconds or more";
  const order = ["rang under 10 seconds", "rang 10 to 29 seconds", "rang 30 seconds or more", "ring time not recorded"];
  const count = (list: Row[]) => { const m = new Map<string, number>(); for (const r of list) m.set(band(r), (m.get(band(r)) ?? 0) + 1); return order.map((k) => `${k}: ${m.get(k) ?? 0}`).join(" | "); };
  console.log(`OCH new callers ${from} to ${to}: ${lead.length} calls, ${lead.filter(answered).length} answered 60s+`);
  const notAns = lead.filter((r) => !answered(r));
  console.log(`Not answered 60s+ (${notAns.length}) by ring time: ${count(notAns)}`);
  const status = new Map<string, number>(); for (const r of notAns) status.set(r.status ?? "(none)", (status.get(r.status ?? "(none)") ?? 0) + 1);
  console.log(`Not answered 60s+ by status: ${Array.from(status.entries()).map(([k, v]) => `${k}: ${v}`).join(" | ")}`);
  const short = lead.filter((r) => r.status !== "answered" && r.ring != null && r.ring < 10).length;
  const missed = lead.filter((r) => r.status !== "answered");
  console.log(`Never picked up (${missed.length}) by ring time: ${count(missed)}`);
  console.log(`New callers left after dropping never-picked-up calls that rang under 10 seconds: ${lead.length - short} calls`);
  const bySrc = new Map<string, Row[]>(); for (const r of lead) bySrc.set(r.label!.trim(), [...(bySrc.get(r.label!.trim()) ?? []), r]);
  for (const [k, list] of Array.from(bySrc.entries()).sort((a, b) => b[1].length - a[1].length)) {
    const na = list.filter((r) => !answered(r));
    const brief = list.filter((r) => r.status === "answered" && !answered(r)).length;
    const shortHang = na.filter((r) => r.ring != null && r.ring < 10 && r.status !== "answered").length;
    console.log(`  ${k}: ${list.length} calls, ${list.length - na.length} answered 60s+, ${brief} picked up under 60s; left after dropping unanswered under-10-second rings: ${list.length - shortHang}; not answered by ring time: ${count(na)}`);
  }
} finally {
  await c.end();
}
