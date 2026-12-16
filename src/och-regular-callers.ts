/**
 * READ-ONLY. OCH lead calls from repeat ("regular") callers the lead rule does not already drop. Counts only.
 * Uses the dashboard's lead rule (bsllc-account-health shared/call-lead-ops.ts, R167/R168), reproduced here:
 *   inbound = coalesce(direction,'inbound')='inbound'; admissions line = tracking_label set;
 *   answered = status 'answered' and talk_seconds >= 60;
 *   ops call = a callback (we called them, or their previous call was answered, within 14 days) or a known caller
 *   (answered at 60s+ before, or called an untracked line); lead = admissions-line call that is not an ops call.
 * Prints counts only: never a number, caller hash or patient detail. SELECT only.
 * Usage: npm run och-regular-callers -- --from=2026-11-01 --to=2026-12-15
 */
import "dotenv/config";
import pg from "pg";
import { withVerifyFull } from "./db-url.js";

const CLIENT = "1bc64fac-f1ef-45ed-9815-f11cbe65cdae";
const SECONDS = 60;
const CALLBACK_MS = 14 * 86_400_000;
const arg = (k: string, d: string) => (process.argv.find((a) => a.startsWith(`--${k}=`)) ?? `--${k}=${d}`).slice(k.length + 3);
const from = arg("from", "2026-11-01");
const to = arg("to", "2026-12-15");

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
  const withHash = lead.filter((r) => r.hash);
  const byHash = new Map<string, Row[]>();
  for (const r of withHash) byHash.set(r.hash!, [...(byHash.get(r.hash!) ?? []), r]);
  console.log(`OCH lead calls ${from} to ${to}: ${lead.length} calls, ${byHash.size} distinct callers, ${lead.length - withHash.length} calls with no caller id`);
  const DAY30 = 30 * 86_400_000;
  const burst = (list: Row[], n: number) => { const t = list.map((r) => r.at.getTime()).sort((a, b) => a - b); for (let i = 0; i + n - 1 < t.length; i++) if (t[i + n - 1]! - t[i]! <= DAY30) return true; return false; };
  const tally = (list: Row[]) => { const m = new Map<string, number>(); for (const r of list) m.set(r.status ?? "(none)", (m.get(r.status ?? "(none)") ?? 0) + 1); return Array.from(m.entries()).map(([k, v]) => `${k}: ${v}`).join(" | ") || "none"; };
  const groups = new Map<number, Row[][]>();
  for (const n of [3, 5]) {
    const hs = Array.from(byHash.values()).filter((l) => burst(l, n));
    groups.set(n, hs);
    const calls = hs.flat();
    const anyAns = hs.filter((l) => l.some(answered));
    const short = calls.filter((r) => !answered(r));
    console.log(`${n}+ calls in 30 days: ${hs.length} callers, ${calls.length} lead calls (${(100 * calls.length / Math.max(1, lead.length)).toFixed(1)}% of lead calls)`);
    console.log(`  callers with any call answered 60s+: ${anyAns.length}; lead calls answered 60s+: ${calls.length - short.length}`);
    console.log(`  by status: ${tally(calls)}`);
    console.log(`  under 60s talk or never picked up: ${short.length} calls; by status: ${tally(short)}`);
  }
  const dist = new Map<string, [number, number]>();
  for (const l of byHash.values()) { const k = l.length === 1 ? "1" : l.length === 2 ? "2" : l.length <= 4 ? "3-4" : l.length <= 9 ? "5-9" : "10+"; const v = dist.get(k) ?? [0, 0]; dist.set(k, [v[0] + 1, v[1] + l.length]); }
  console.log(`Lead calls per caller (callers / calls): ${["1", "2", "3-4", "5-9", "10+"].map((k) => `${k}: ${dist.get(k)?.[0] ?? 0} / ${dist.get(k)?.[1] ?? 0}`).join(" | ")}`);
  const rung = lead.filter((r) => r.status !== "answered" && r.ring != null && r.ring >= 30);
  const set3 = new Set(groups.get(3)!.flat());
  console.log(`Never picked up, rang 30s or more: ${rung.length} lead calls; from callers with 3+ calls in 30 days: ${rung.filter((r) => set3.has(r)).length}`);
} finally {
  await c.end();
}
