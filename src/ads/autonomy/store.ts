// The reads behind recheck.ts, fresh on every call and never cached. The app
// creates these tables (ensureSchema v357), so the worker may run before them.
import { isBudgetMove } from "../apply-guards.js";
import {
  AUTOMATION_PREFIX, automationRecheck, isAutomationApproval, switchRefusal,
  type AutomationFacts, type SwitchRow,
} from "./recheck.js";

export interface Db { query(sql: string, params?: unknown[]): Promise<{ rows: any[] }> }

export interface ChangeToCheck {
  findingId: string;
  clientId: string;
  platform: string;
  accountId: string;
  approvedBy: string | null;
  payload: { op: string; body: unknown };
  evidenceJson?: string | null;
  findingType?: string | null;
}

/** Payload op -> the permission it needs. */
export const ADDED_OPERATION_KEYS: Record<string, string> = {
  keywordBids: "keyword_bid",
  entityStatus: "entity_status",
  bidTargets: "bid_target",
  createRsa: "create_rsa",
  phraseNegatives: "phrase_negative",
  addKeywords: "add_keyword",
  bidExperiment: "bid_experiment",
  splitAdGroup: "ad_group_split",
  audiences: "audience",
};

const kindOf = (evidenceJson?: string | null): unknown => {
  try { return JSON.parse(evidenceJson || "null")?.kind; } catch { return null; }
};
const isMove = (evidenceJson?: string | null) => kindOf(evidenceJson) === "budget_move";

/** Which registered operation a change is. Anything not plainly one of them is
 *  'unregistered', which no automation permission covers. */
export function operationKey(
  payload: { op: string; body: unknown }, evidenceJson?: string | null, findingType?: string | null,
): string {
  const items: any[] = Array.isArray(payload.body) ? payload.body : [];
  // Today's waste finding proposes PHRASE negatives: that is not exact_negative.
  const allExact = items.every((i) => i?.matchType == null || String(i.matchType).toUpperCase() === "EXACT");
  let named: unknown;
  try { named = evidenceJson ? JSON.parse(evidenceJson)?.operation : null; } catch { named = null; }
  // The added operations are named by the payload itself: the evidence may not
  // relabel one as something the approver is already permitted to do.
  const added = ADDED_OPERATION_KEYS[payload.op];
  if (added) return !named || named === added ? added : "unregistered";
  if (typeof named === "string" && Object.values(ADDED_OPERATION_KEYS).includes(named)) return "unregistered";
  if (typeof named === "string" && named) return named === "exact_negative" && !allExact ? "unregistered" : named;
  if (payload.op === "campaignNegatives") {
    return findingType === "exact_negative_term" && items.length && allExact ? "exact_negative" : "unregistered";
  }
  // A move with no increase in the total is recorded as a raise, and needs the
  // pull-back grant too (applyRefusal).
  if (isMove(evidenceJson)) return payload.op === "budgets" && isBudgetMove(items) ? "budget_raise" : "unregistered";
  if (payload.op === "budgets" && items.length) {
    const moves = items.map((i) => {
      const from = Number(i?.fromDailyMicros) / 1_000_000;
      const to = Number(i?.newDailyUsd);
      return !(from > 0) || !(to > 0) || to === from ? null : to > from ? "budget_raise" : "budget_return";
    });
    if (moves[0] && moves.every((m) => m === moves[0])) return moves[0];
  }
  return "unregistered";
}

const couldNot = (what: string) => `Refused: could not read ${what}. Nothing was changed.`;

/**
 * Null when the change may go ahead, otherwise why not. Switches bind every
 * change; the rest binds only automated approvals. A person's approval passes
 * an absent switches table and nothing else.
 */
export async function applyRefusal(db: Db, x: ChangeToCheck, now: Date = new Date()): Promise<string | null> {
  const automation = isAutomationApproval(x.approvedBy);
  const operation = operationKey(x.payload, x.evidenceJson, x.findingType);

  let switches: SwitchRow[] = [];
  try {
    switches = (await db.query(`SELECT scope, client_id, operation, stopped, covers FROM ads_autonomy_switches WHERE stopped`)).rows;
  } catch (e) {
    if (automation || (e as { code?: string })?.code !== "42P01") return couldNot("the stop switches");
  }
  // A move is a raise and a pull-back at once: either switch stops it. So is a restore of the system's own cut.
  const both = isMove(x.evidenceJson) && operation === "budget_raise";
  const restore = operation === "budget_return" && kindOf(x.evidenceJson) === "budget_restore";
  const stopped = switchRefusal(switches, { clientId: x.clientId, operation, automation })
    ?? (both ? switchRefusal(switches, { clientId: x.clientId, operation: "budget_return", automation }) : null)
    ?? (restore ? switchRefusal(switches, { clientId: x.clientId, operation: "budget_raise", automation }) : null);
  if (stopped || !automation) return stopped;

  let what = "the automation mode";
  try {
    const mode = (await db.query(`SELECT value FROM app_settings WHERE key = 'ads_autonomy_mode'`)).rows[0]?.value ?? null;

    what = "the automated approver's permissions";
    const a = (await db.query(
      `SELECT enabled, permissions_json FROM automation_actors WHERE id = $1`,
      [(x.approvedBy ?? "").slice(AUTOMATION_PREFIX.length)],
    )).rows[0];
    let actor: AutomationFacts["actor"] = null;
    if (a) {
      const p = JSON.parse(a.permissions_json || "[]");
      actor = { enabled: a.enabled === true, permissions: Array.isArray(p) ? p : [] };
    }
    if (both && !actor?.permissions.includes("budget_return")) {
      return "The automated approver is not permitted to do budget_return, which moving a budget also needs. Nothing was changed.";
    }

    what = "the decision behind this change";
    const d = (await db.query(
      `SELECT verdict, decided_at FROM ads_autonomy_decisions
        WHERE finding_id = $1 AND client_id = $2 AND operation = $3
        ORDER BY decided_at DESC LIMIT 1`,
      [x.findingId, x.clientId, operation],
    )).rows[0];

    what = "the record of the last account read";
    const r = (await db.query(
      `SELECT status, finished_at FROM ads_collection_runs
        WHERE client_id = $1 AND platform = $2 AND account_id = $3
        ORDER BY started_at DESC LIMIT 1`,
      [x.clientId, x.platform, x.accountId],
    )).rows[0];

    return automationRecheck({
      mode, actor, operation, now,
      decision: d ? { verdict: d.verdict, decidedAt: d.decided_at } : null,
      collection: r ? { status: r.status, finishedAt: r.finished_at } : null,
    });
  } catch {
    return couldNot(what);
  }
}
