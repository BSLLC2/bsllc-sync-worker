/** What a requested undo leaves on its finding. */
import type pg from "pg";
import { logEvent, type Actor } from "../store.js";
import type { ApplyResult } from "../platform.js";

/** Marks an event that answers an undo request without finishing it. */
export const UNDO_NEEDS_PERSON = "Undo not finished, a person has to do this by hand:";

/** Undo requests nobody has finished or handed to a person. $1 is UNDO_NEEDS_PERSON. */
export const OPEN_ROLLBACKS_SQL = `
  SELECT f.id, f.client_id, f.platform, f.account_id, f.entity_type, f.entity_id, f.title,
         f.change_payload_json, f.rollback_json, f.approved_by
    FROM ads_findings f
   WHERE f.status IN ('applied','verifying','won','lost')
     AND f.rollback_json IS NOT NULL
     AND EXISTS (
       SELECT 1 FROM ads_finding_events e
        WHERE e.finding_id = f.id AND e.action = 'rollback_requested'
          AND e.at > COALESCE((
            SELECT max(e2.at) FROM ads_finding_events e2
             WHERE e2.finding_id = f.id
               AND (e2.action = 'rolled_back' OR (e2.action = 'apply_failed' AND starts_with(e2.note, $1)))
          ), 'epoch'::timestamptz)
     )`;

export async function settleRollback(
  c: pg.Client, findingId: string, actor: Actor, out: Pick<ApplyResult, "ok" | "message" | "result" | "rollbackPlan">,
): Promise<"reverted" | "manual" | "failed"> {
  if (!out.ok) {
    await logEvent(c, findingId, "apply_failed", actor, `Rollback failed: ${out.message.slice(0, 500)}`, null);
    return "failed";
  }
  // Anything skipped or unconfirmed means the prior values are not all back, so
  // the finding is not reverted.
  if (out.rollbackPlan.length) {
    await logEvent(c, findingId, "apply_failed", actor, `${UNDO_NEEDS_PERSON} ${out.rollbackPlan.join(" ")}`.slice(0, 900), JSON.stringify(out.result));
    return "manual";
  }
  await c.query(`UPDATE ads_findings SET status = 'reverted', reverted_by = $2, reverted_at = now() WHERE id = $1`, [findingId, actor]);
  await logEvent(c, findingId, "rolled_back", actor, "Prior values restored.", JSON.stringify(out.result));
  return "reverted";
}
