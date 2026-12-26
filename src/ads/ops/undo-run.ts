/**
 * The run that asks for undos on the system's own account: a change that
 * measured clearly worse (needs the `auto_undo` grant), and a bidding test that
 * hit a stop rule or its end. Both only file `rollback_requested`; the existing
 * rollback path does the writing. Nobody holds either grant by default.
 */
import type pg from "pg";
import { logEvent, type Actor } from "../store.js";
import { switchRefusal } from "../autonomy/recheck.js";
import { ENTITY_STATUS, enumName } from "../google-ads-adapter.js";
import type { PriorValue } from "../../apply-ads-changes.js";
import { gaqlString, recentChanges } from "./common.js";
import { liveTarget } from "./bid-targets.js";
import { readOverPace } from "./pace.js";
import { autoUndoDecision, type UndoItem } from "./auto-undo.js";
import { experimentStop, BID_EXPERIMENT_TYPE, type Experiment } from "./bid-experiment.js";

export const AUTO_UNDO = "auto_undo";
export const AUTO_UNDO_NOTE = "Automatic undo:";

interface Args { customerFor: (accountId: string) => Promise<any>; actor: Actor; now: Date; log?: (line: string) => void }

/** Null = the automation may do `operation` for this client now. THROWS on a failed read. */
export async function grantRefusal(c: pg.Client, clientId: string, operation: string): Promise<string | null> {
  const switches = (await c.query(`SELECT scope, client_id, operation, stopped, covers FROM ads_autonomy_switches WHERE stopped`)).rows as any[];
  const stopped = switchRefusal(switches, { clientId, operation, automation: true });
  if (stopped) return stopped;
  const mode = (await c.query(`SELECT value FROM app_settings WHERE key = 'ads_autonomy_mode'`)).rows[0]?.value;
  if (mode !== "live") return "automated changes are not switched on";
  const actors = (await c.query(`SELECT permissions_json FROM automation_actors WHERE enabled = true`)).rows as any[];
  return actors.some((a) => (JSON.parse(a.permissions_json || "[]") as string[]).includes(operation)) ? null : `${operation} is not granted`;
}

const OPEN_REQUEST = `NOT EXISTS (SELECT 1 FROM ads_finding_events e WHERE e.finding_id = f.id AND e.action = 'rollback_requested')`;

const COLUMN: [RegExp, string][] = [[/\/adGroupCriteria\//, "ad_group_criterion"], [/\/adGroupAds\//, "ad_group_ad"], [/\/campaignCriteria\//, "campaign_criterion"],
  [/\/adGroups\//, "ad_group"], [/\/campaigns\//, "campaign"], [/\/campaignBudgets\//, "campaign_budget"]];

async function row(customer: any, rn: string, fields: string): Promise<any | null> {
  const table = COLUMN.find(([re]) => re.test(rn))?.[1];
  if (!table) return null;
  const rows = await customer.query(`SELECT ${table}.resource_name${fields.split(",").map((f) => `, ${table}.${f}`).join("")} FROM ${table} WHERE ${table}.resource_name = ${gaqlString(rn)}`);
  return rows[0]?.[table] ?? null;
}

/** What was set, what is there now, the resources to look for a person on, and whether undoing spends more. */
async function liveItems(customer: any, rollback: PriorValue[], body: any[]): Promise<{ items: UndoItem[]; names: string[]; undoRaises: boolean }> {
  const items: UndoItem[] = [], names: string[] = [];
  let undoRaises = false;
  const read = async (f: () => Promise<string | number | null | undefined>) => { try { return (await f()) ?? null; } catch { return null; } };
  const push = async (kind: string, name: string, set: string | number, f: () => Promise<string | number | null | undefined>) => {
    names.push(name);
    items.push({ kind, set, live: await read(f) });
  };
  const status = (rn: string) => async () => { const r = await row(customer, rn, "status"); return r ? enumName(ENTITY_STATUS, r.status) : "gone"; };
  for (const p of rollback) {
    if (p.kind === "budget") {
      const set = Math.round(Number(body.find((b) => b?.campaign === p.campaign)?.newDailyUsd) * 1_000_000);
      undoRaises ||= p.amountMicros > set;
      await push(p.kind, p.budgetResourceName, set, async () => Number((await row(customer, p.budgetResourceName, "amount_micros"))?.amount_micros));
    } else if (p.kind === "keyword_bid") {
      undoRaises ||= p.priorEffectiveMicros > p.newCpcMicros;
      await push(p.kind, p.resourceName, p.newCpcMicros, async () => Number((await row(customer, p.resourceName, "cpc_bid_micros"))?.cpc_bid_micros));
    } else if (p.kind === "bid_target") {
      undoRaises ||= p.leaf === "target_roas" ? p.prior < p.next : p.prior > p.next;
      await push(p.kind, p.resourceName, p.next, async () => (await liveTarget(customer, p.resourceName))?.value);
    } else if (p.kind === "entity_status") {
      undoRaises ||= p.from === "ENABLED";
      await push(p.kind, p.resourceName, p.to, status(p.resourceName));
    } else if (p.kind === "keywords_added" || p.kind === "ads_created") {
      for (const n of p.resourceNames) await push(p.kind, n, "ENABLED", status(n));
    } else if (p.kind === "ad_group_created") {
      await push(p.kind, p.resourceName, "ENABLED", status(p.resourceName));
    } else if (p.kind === "audiences_observed") {
      for (const n of p.resourceNames) await push(p.kind, n, "present", async () => ((await row(customer, n, "type")) ? "present" : "gone"));
    } else if (p.kind === "audience_bid") {
      undoRaises ||= (p.prior ?? 1) > p.next;
      await push(p.kind, p.resourceName, p.next, async () => Number((await row(customer, p.resourceName, "bid_modifier"))?.bid_modifier));
    } else if (p.kind === "negatives_added") {
      undoRaises = true;
      for (const n of p.resourceNames) await push(p.kind, n, "present", async () => ((await row(customer, n, "negative")) ? "present" : "gone"));
    } else items.push({ kind: (p as { kind?: string }).kind ?? "unknown", set: "", live: null });
  }
  return { items, names, undoRaises };
}

export async function fileAutoUndos(c: pg.Client, a: Args): Promise<number> {
  const { rows } = await c.query(
    `SELECT f.id, f.client_id, f.account_id, f.finding_type, f.rollback_json, f.change_payload_json, cl.healthcare
       FROM ads_findings f JOIN clients cl ON cl.id = f.client_id
      WHERE f.platform = 'google_ads' AND f.status = 'lost' AND f.rollback_json IS NOT NULL
        AND cl.status IS DISTINCT FROM 'churned' AND ${OPEN_REQUEST}`);
  let filed = 0;
  for (const f of rows as any[]) {
    try {
      // No grant, no reads of the account.
      if (await grantRefusal(c, f.client_id, AUTO_UNDO)) continue;
      const customer = await a.customerFor(String(f.account_id).replace(/\D/g, ""));
      const live = await liveItems(customer, JSON.parse(f.rollback_json), JSON.parse(f.change_payload_json ?? "null")?.body ?? []);
      const recent = await recentChanges(customer, a.now);
      // The platform holds 30 days; the stored history goes further back. Either unread = unknown.
      const stored = (await c.query(`SELECT 1 FROM ads_change_events WHERE actor_kind = 'person' AND change_resource_name = ANY($1::text[]) LIMIT 1`, [live.names])).rows;
      const d = autoUndoDecision({
        granted: true, healthcare: typeof f.healthcare === "boolean" ? f.healthcare : null, findingType: f.finding_type, verdict: "lost",
        items: live.items, undoRaises: live.undoRaises, overPace: await readOverPace(c, f.client_id, a.now),
        personEdited: recent == null ? null : stored.length > 0 || recent.some((e) => e.actorKind !== "api" && live.names.includes(e.changeResourceName ?? "")),
      });
      if (!d.undo) { a.log?.(`automatic undo not asked for: ${d.why}`); continue; }
      await logEvent(c, f.id, "rollback_requested", a.actor, `${AUTO_UNDO_NOTE} ${d.why}.`, null);
      filed++;
    } catch (e) {
      a.log?.(`automatic undo: could not read: ${e instanceof Error ? e.message : e}`);
    }
  }
  return filed;
}

/** An automatic request is re-checked before every try, so a switch pressed later still stops it. THROWS on a failed read. */
export async function autoRequestRefusal(c: pg.Client, findingId: string, clientId: string): Promise<string | null> {
  const last = (await c.query(`SELECT note FROM ads_finding_events WHERE finding_id = $1 AND action = 'rollback_requested' ORDER BY at DESC LIMIT 1`, [findingId])).rows[0] as any;
  return String(last?.note ?? "").startsWith(AUTO_UNDO_NOTE) ? grantRefusal(c, clientId, AUTO_UNDO) : null;
}

/** Stopping needs no grant: it puts nothing new in place. A reading that fails stops the test. */
export async function monitorExperiments(c: pg.Client, a: Args): Promise<number> {
  const { rows } = await c.query(
    `SELECT f.id, f.client_id, f.account_id, f.rollback_json FROM ads_findings f
      WHERE f.finding_type = $1 AND f.status IN ('applied','verifying') AND f.rollback_json IS NOT NULL AND ${OPEN_REQUEST}`, [BID_EXPERIMENT_TYPE]);
  let ended = 0;
  const today = a.now.toISOString().slice(0, 10);
  for (const f of rows as any[]) {
    const pv = (JSON.parse(f.rollback_json) as PriorValue[]).find((p) => p.kind === "bid_experiment");
    if (!pv || pv.kind !== "bid_experiment") continue;
    const e: Experiment = pv.experiment;
    let verdict: { action: string; why: string };
    try {
      const customer = await a.customerFor(String(f.account_id).replace(/\D/g, ""));
      const arms = await customer.query(`SELECT experiment_arm.control, experiment_arm.campaigns FROM experiment_arm WHERE experiment_arm.experiment = ${gaqlString(pv.resourceName)}`);
      const sum = async (control: boolean) => {
        const rn = arms.find((r: any) => !!r.experiment_arm?.control === control)?.experiment_arm?.campaigns?.[0];
        if (!rn) throw new Error("an arm names no campaign");
        const days = await customer.query(`SELECT campaign.resource_name, metrics.cost_micros, metrics.conversions FROM campaign
          WHERE campaign.resource_name = ${gaqlString(rn)} AND segments.date BETWEEN '${e.startDate}' AND '${today}'`);
        return days.reduce((s: { cost: number; conv: number }, r: any) => ({ cost: s.cost + Number(r.metrics?.cost_micros ?? 0), conv: s.conv + Number(r.metrics?.conversions ?? 0) }), { cost: 0, conv: 0 });
      };
      const arm = await sum(false), control = await sum(true);
      const recorded = Number((await c.query(`SELECT COALESCE(sum(conversions), 0) AS n FROM ads_daily_metrics WHERE client_id = $1 AND metric_date >= $2`,
        [f.client_id, new Date(a.now.getTime() - 14 * 86_400_000).toISOString().slice(0, 10)])).rows[0]?.n);
      verdict = experimentStop(e, {
        armCostMicros: arm.cost, armConversions: arm.conv, controlCostMicros: control.cost, controlConversions: control.conv,
        trackingHealthy: recorded > 0 ? true : null, overPace: await readOverPace(c, f.client_id, a.now), today,
      });
    } catch (err) {
      verdict = { action: "stop", why: `the test could not be read (${err instanceof Error ? err.message : err})` };
    }
    if (verdict.action === "continue") continue;
    await logEvent(c, f.id, "rollback_requested", a.actor, `Bidding test ended: ${verdict.why}.`, null);
    ended++;
  }
  return ended;
}
