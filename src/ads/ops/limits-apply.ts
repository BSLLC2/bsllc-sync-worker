/**
 * The cumulative limits at the apply step: under the client's lock, read the
 * applied history just before the write, then write and record. Every change to
 * a budget, bid or target passes here, whoever approved it. Only ever refuses
 * more; no grant or permission rule is changed.
 */
import type pg from "pg";
import { isPullback, isRestore } from "../budget-pullback.js";
import { isAutomationApproval } from "../autonomy/recheck.js";
import { gaqlString, permitted } from "./common.js";
import { limitRefusal, readHistory, testRefusal, underClientLock, type Applied, type Proposed } from "./change-limits.js";
import { readTests, type Experiment } from "./bid-experiment.js";
import { readOverPace } from "./pace.js";

export interface LimitedChange {
  clientId: string;
  payload: { op: string; body: unknown };
  approvedBy: string | null;
  evidenceJson?: string | null;
  platform: string;
  /** The Google handle, to name the budget behind a campaign. */
  customer: () => Promise<any>;
  now: Date;
}

/** What the change moves, from the change itself. Null = not a budget, bid or target change. THROWS where unreadable. */
export async function proposalsOf(x: LimitedChange): Promise<Proposed[] | null> {
  const { op } = x.payload;
  if (!["budgets", "keywordBids", "bidTargets"].includes(op)) return null;
  const body = x.payload.body as any[];
  if (!Array.isArray(body) || !body.length) return [];
  const automation = isAutomationApproval(x.approvedBy) || !x.approvedBy;
  const out: Proposed[] = [];
  for (const b of body) {
    if (op === "keywordBids") {
      out.push({ entity: String(b.resourceName), kind: "cpc_bid", before: Number(b.fromBidMicros), after: Number(b.newBidMicros), automation,
        permitted: permitted(b.increasePermission, Number(b.newBidMicros), x.now) });
    } else if (op === "bidTargets") {
      const roas = b.field === "targetRoas", to = Number(b.to);
      out.push({ entity: String(b.campaignResourceName), kind: roas ? "target_roas" : "target_cpa", before: Number(b.from), after: to, automation,
        permitted: permitted(b.loosenPermission, to, x.now, roas ? "down" : "up") });
    } else {
      let entity: string, before: number, after: number;
      if (x.platform === "meta") {
        entity = `meta:${b.campaignId}`; before = Number(b.fromDailyMinor); after = Math.round(Number(b.newDailyUsd) * 100);
      } else {
        const rows = await (await x.customer()).query(
          `SELECT campaign_budget.resource_name FROM campaign WHERE campaign.name = ${gaqlString(String(b.campaign))} AND campaign.status = 'ENABLED'`);
        if (rows.length !== 1 || !rows[0].campaign_budget?.resource_name) throw new Error(`the budget of "${b.campaign}" could not be named`);
        entity = String(rows[0].campaign_budget.resource_name); before = Number(b.fromDailyMicros); after = Math.round(Number(b.newDailyUsd) * 1_000_000);
      }
      // A budget step has no marker: the recorded permission is a named person approving that step of 20% or more.
      out.push({ entity, kind: "budget", before, after, automation,
        permitted: !automation && before > 0 && Math.abs(after / before - 1) >= 0.2,
        overPaceCut: isPullback(x.evidenceJson), restore: isRestore(x.evidenceJson) });
    }
  }
  return out;
}

/**
 * `write` must apply AND record the change before it returns, so the next holder
 * of the lock sees it. A refusal or a failed read means `write` is never called.
 */
export async function limitedWrite(c: pg.Client, x: LimitedChange, write: (moves: Proposed[]) => Promise<void>): Promise<string | null> {
  if (x.payload.op === "bidExperiment") {
    // One test per account and the share of the month, judged again with the tests read under the lock.
    return underClientLock(c, x.clientId, async () => {
      try {
        const e = (x.payload.body as Experiment[])[0]!;
        const { open } = await readTests(c, x.clientId);
        const approved = Number((await c.query(`SELECT ad_budget_cents FROM client_targets WHERE client_id = $1 AND month <= $2 ORDER BY month DESC LIMIT 1`,
          [x.clientId, x.now.toISOString().slice(0, 7)])).rows[0]?.ad_budget_cents) || null;
        const healthcare = (await c.query(`SELECT healthcare FROM clients WHERE id = $1`, [x.clientId])).rows[0]?.healthcare;
        const why = testRefusal(e.test, open, approved, typeof healthcare === "boolean" ? healthcare : null);
        if (why) return `Refused: ${why}. Nothing was changed.`;
      } catch {
        return "Refused: could not read the tests already running. Nothing was changed.";
      }
      await write([]);
      return null;
    });
  }
  if (!["budgets", "keywordBids", "bidTargets"].includes(x.payload.op)) {
    await write([]);
    return null;
  }
  return underClientLock(c, x.clientId, async () => {
    let proposals: Proposed[];
    let history: Applied[];
    let overPace: boolean | null;
    try {
      proposals = (await proposalsOf(x))!;
      history = await readHistory(c, x.clientId, proposals.map((p) => p.entity));
      overPace = await readOverPace(c, x.clientId, x.now);
    } catch {
      return "Refused: could not read the changes already made, so the limits cannot be checked. Nothing was changed.";
    }
    for (const p of proposals) {
      const why = limitRefusal({ ...p, overPace }, history, x.now);
      if (why) return `Refused: ${why}. Nothing was changed.`;
    }
    await write(proposals);
    return null;
  });
}
