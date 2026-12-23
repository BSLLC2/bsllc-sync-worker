/** What a requested undo leaves on its finding. */
import type pg from "pg";
import { logEvent, type Actor } from "../store.js";
import type { ApplyResult } from "../platform.js";

/** Marks an event that answers an undo request without finishing it. */
export const UNDO_NEEDS_PERSON = "Undo not finished, a person has to do this by hand:";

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
