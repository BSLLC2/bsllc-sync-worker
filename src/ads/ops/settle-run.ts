/** Settles every write whose result is not known, before anything else is sent. See settle.ts. */
import type pg from "pg";
import { logEvent, type Actor } from "../store.js";
import { matchedWindows } from "../matched-windows.js";
import { UNRESOLVED } from "./change-limits.js";
import { judge, SETTLE_MIN_AGE_MS, type Target } from "./settle.js";

interface Args { customerFor: (accountId: string) => Promise<any>; actor: Actor; now: Date; log?: (line: string) => void }

const PENDING = `SELECT e.finding_id, e.detail_json, e.at, f.platform, f.account_id, f.status
  FROM ads_finding_events e JOIN ads_findings f ON f.id = e.finding_id WHERE ${UNRESOLVED}`;

export async function settleUnclear(c: pg.Client, a: Args): Promise<{ applied: number; cleared: number; held: number }> {
  const tally = { applied: 0, cleared: 0, held: 0 };
  const { rows } = await c.query(`SELECT DISTINCT finding_id FROM (${PENDING}) p`);
  for (const { finding_id: id } of rows as { finding_id: string }[]) {
    // A run still writing this finding holds its lock: it is not unclear yet.
    const key = `ads-apply:${id}`;
    if (!(await c.query(`SELECT pg_try_advisory_lock(hashtext($1)) AS ok`, [key])).rows[0]?.ok) continue;
    try {
      const x = (await c.query(`${PENDING} AND e.finding_id = $1 ORDER BY e.at DESC LIMIT 1`, [id])).rows[0] as any;
      if (!x) continue;
      const hold = async (found: string) => {
        const why = `Not sent again: an earlier run started this change and its result was not known. Found: ${found}. Check the account, then approve it again if it is still needed.`;
        const last = (await c.query(`SELECT action, note FROM ads_finding_events WHERE finding_id = $1 ORDER BY at DESC LIMIT 1`, [id])).rows[0] as any;
        if (last?.action !== "apply_unconfirmed" || last.note !== why) await logEvent(c, id, "apply_unconfirmed", a.actor, why, null);
        await c.query(`UPDATE ads_findings SET status = 'proposed', approved_by = NULL, approved_at = NULL WHERE id = $1 AND status = 'approved'`, [id]);
        tally.held++;
        a.log?.(`held for a person: ${found}`);
      };
      try {
        const sent = JSON.parse(x.detail_json) as { payload: { op: string; body: unknown }; prior: Target[] | null; before: string };
        if (x.platform !== "google_ads") { await hold("this platform's account cannot be read back here"); continue; }
        const customer = await a.customerFor(String(x.account_id).replace(/\D/g, ""));
        const since = new Date(x.at);
        const v = await judge(customer, sent.payload.op, sent.payload.body, sent.prior, since, a.now);
        if (v.kind === "hold") await hold(v.found);
        else if (v.kind === "unchanged") {
          if (a.now.getTime() - since.getTime() < SETTLE_MIN_AGE_MS) continue;
          await logEvent(c, id, "apply_failed", a.actor, "The account still holds what it held before, so nothing was applied. It will be judged again.", null);
          await c.query(`UPDATE ads_findings SET status = 'proposed', approved_by = NULL, approved_at = NULL WHERE id = $1 AND status = 'approved'`, [id]);
          tally.cleared++;
        } else {
          await c.query(
            `UPDATE ads_findings SET status = 'verifying', applied_by = $2, applied_at = $3::timestamptz, applied_result_json = '{"confirmedFromAccount":true}',
               rollback_json = $4, before_metrics_json = $5, verify_at_14 = $3::timestamptz + interval '14 days', verify_at_28 = $3::timestamptz + interval '28 days'
             WHERE id = $1`, [id, a.actor, since, JSON.stringify(v.priorValues), sent.before]);
          await logEvent(c, id, "applied", a.actor, "Confirmed from the account: what was sent is live and was made through the API. 14- and 28-day checks scheduled.", null);
          tally.applied++;
        }
      } catch (e) {
        await hold(`the account could not be read (${(e instanceof Error ? e.message : String(e)).slice(0, 120)})`);
      }
    } finally {
      await c.query(`SELECT pg_advisory_unlock(hashtext($1))`, [key]);
    }
  }
  return tally;
}

/** What the start event carries, so a later run can tell what happened. */
export const startDetail = (moves: unknown, payload: unknown, prior: Target[] | null, before: object, anchor: Date) =>
  JSON.stringify({ intent: moves, payload, prior, before: JSON.stringify({ ...before, anchor: matchedWindows(anchor, 14).anchor }) });
