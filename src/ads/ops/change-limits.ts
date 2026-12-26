/**
 * Limits that count across runs (standing authorization, sections 2 and 3).
 * PURE judgments on APPLIED HISTORY, plus the history read and the one lock that
 * keeps two runs from both passing. limits-apply.ts wires them to the apply step.
 */
import type pg from "pg";
import { HISTORY_DAYS } from "./common.js";
import { isPullback, isRestore } from "../budget-pullback.js";

/** Changes to one budget, bid or target add up to under this over the window, unless permission is recorded. */
export const MAX_CUMULATIVE_CHANGE = 0.2;
export const CHANGE_WINDOW_DAYS = 30;
/** All open tests together, as a share of the approved monthly budget. */
export const MAX_OPEN_TEST_SHARE = 0.2;
export const MAX_BIDDING_TESTS_PER_ACCOUNT = 1;
export const MAX_OPEN_TESTS_PER_AD_GROUP = 1;
export const POLICY_PERSON_DAYS = 7;
/** The live guard already leaves a person's change for HISTORY_DAYS, which is stricter, so that is kept. */
export const PERSON_LEFT_ALONE_DAYS = Math.max(POLICY_PERSON_DAYS, HISTORY_DAYS);
const CENT_MICROS = 10_000;

export type ChangeKind = "budget" | "cpc_bid" | "target_cpa" | "target_roas" | "state" | "audience_bid";
export interface Applied {
  entity: string; kind: ChangeKind;
  /** For `state`, 1 = on and 0 = off. */
  before: number; after: number;
  at: string;
  /** Edited directly in the platform by a person. A change a person approved here is not one. */
  personEdit: boolean;
  /** YYYY-MM-DD its result is read. Null = not being measured. */
  measuredUntil: string | null;
  /** A cut for an over-pace month, or the restore of one. Neither uses the allowance. */
  pace: "cut" | "restore" | null;
}
export interface Proposed {
  entity: string; kind: ChangeKind; before: number; after: number;
  /** False where a named person approved it. */
  automation: boolean;
  /** 20% or more carried by the existing permission: a valid marker, or a person approving that very step. */
  permitted?: boolean;
  /** A cut that keeps an over-pace month inside its approval has its own limit (never below half). */
  overPaceCut?: boolean;
  /** Putting back what an over-pace cut lowered. Needs the applied record of that cut. */
  restore?: boolean;
  overPace?: boolean | null;
  /** Putting back a change that measured clearly worse. */
  autoUndo?: boolean;
}

const DAY = 86_400_000;
const ymd = (d: Date) => d.toISOString().slice(0, 10);

/** What the budget stood at before the cuts not yet fully restored. Null = no open cut. */
function cutFrom(history: readonly Applied[]): number | null {
  let from: number | null = null;
  for (const h of [...history].sort((a, b) => Date.parse(a.at) - Date.parse(b.at))) {
    if (h.pace === "cut") from ??= h.before;
    else if (h.pace === "restore" && from != null && h.after >= from - (h.entity.startsWith("meta:") ? 0 : CENT_MICROS)) from = null;
  }
  return from;
}

export function limitRefusal(p: Proposed, history: readonly Applied[] | null, now: Date): string | null {
  if (history == null) return "the applied history could not be read";
  if (!Number.isFinite(p.before) || !Number.isFinite(p.after) || (p.kind !== "state" && !(p.before > 0))) return "the change does not say what it moves from and to";
  const mine = history.filter((h) => h.entity === p.entity);
  const age = (h: Applied) => (now.getTime() - Date.parse(h.at)) / DAY;
  if (p.automation && mine.some((h) => h.personEdit && age(h) <= PERSON_LEFT_ALONE_DAYS)) return `a person changed it in the last ${PERSON_LEFT_ALONE_DAYS} days`;
  if (p.autoUndo || (p.overPaceCut && p.kind === "budget" && p.after < p.before)) return null;
  const same = mine.filter((h) => h.kind === p.kind && !h.personEdit);
  if (p.restore) {
    const from = p.kind === "budget" ? cutFrom(same) : null;
    if (from == null) return "there is no applied cut left to restore";
    if (!(p.after > p.before)) return "a restore only raises";
    // A cent of rounding in micros; Meta is recorded in whole cents already.
    const slack = p.entity.startsWith("meta:") ? 0 : CENT_MICROS;
    if (p.after > from + slack) return "it goes past what the budget was before the cut";
    return p.overPace === true ? "the month is on pace to pass the approved budget" : null;
  }
  const ordinary = same.filter((h) => h.pace == null);
  const direction = Math.sign(p.after - p.before);
  if (ordinary.some((h) => h.measuredUntil != null && h.measuredUntil >= ymd(now) && Math.sign(h.after - h.before) === -direction)) {
    return "it would reverse a change that is still being measured";
  }
  const recent = ordinary.filter((h) => age(h) <= CHANGE_WINDOW_DAYS);
  if (recent.some((h) => h.after === p.after && h.before === p.before)) return "the same change was already made in the window";
  if (p.kind === "state" || p.permitted) return null;
  const total = recent.reduce((s, h) => s + Math.abs(h.after / h.before - 1), 0) + Math.abs(p.after / p.before - 1);
  return total >= MAX_CUMULATIVE_CHANGE - 1e-9
    ? `with the changes already made in ${CHANGE_WINDOW_DAYS} days this reaches ${(total * 100).toFixed(0)}%, and without permission the limit is under ${MAX_CUMULATIVE_CHANGE * 100}%`
    : null;
}

export type TestType = "bidding_strategy" | "audience" | "creative" | "keyword" | "landing_page";
export interface Test {
  type: TestType;
  /** Everything it touches. */
  entities: readonly string[];
  adGroups: readonly string[];
  /** The share of a month's spend it puts at risk. */
  monthlySpendCents: number;
}

export function testRefusal(t: Test, open: readonly Test[] | null, approvedMonthlyCents: number | null, healthcare: boolean | null, outcomesUnlike?: boolean): string | null {
  // A test is judged on a count of conversions. Where the kinds are unlike, that count answers nothing.
  if (outcomesUnlike) return "this client's results are of unlike kinds, so no test can be judged on a conversion count";
  if (healthcare !== false && (t.type === "bidding_strategy" || t.type === "audience")) {
    return "this client is healthcare, or that is not recorded: no bidding tests and no audiences";
  }
  if (open == null) return "the open tests could not be read";
  if (t.monthlySpendCents > 0) {
    if (!(approvedMonthlyCents != null && approvedMonthlyCents > 0)) return "no approved monthly budget is recorded, so no test that needs spend";
    const total = open.reduce((s, o) => s + o.monthlySpendCents, 0) + t.monthlySpendCents;
    if (total > approvedMonthlyCents * MAX_OPEN_TEST_SHARE + 1e-6) return `open tests would use more than ${MAX_OPEN_TEST_SHARE * 100}% of the approved month`;
  }
  if (t.type === "bidding_strategy" && open.filter((o) => o.type === "bidding_strategy").length >= MAX_BIDDING_TESTS_PER_ACCOUNT) return "a bidding test is already running on this account";
  if (t.adGroups.some((g) => open.filter((o) => o.adGroups.includes(g)).length >= MAX_OPEN_TESTS_PER_AD_GROUP)) return "a test is already running in that ad group";
  if (t.entities.some((e) => open.some((o) => o.entities.includes(e)))) return "another open test touches the same thing";
  return null;
}

// ── A retry after a loss ────────────────────────────────────────────────────
export interface Attempt { changeKey: string; hypothesis: string; conditions: Readonly<Record<string, string | number>> }
export interface Loss extends Attempt { learned: string }

const words = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
const conditionsKey = (c: Attempt["conditions"]) => JSON.stringify(Object.keys(c).sort().map((k) => [k, c[k]]));

/** The same change stays refused. A new hypothesis or new conditions, with what was learned recorded, is allowed. */
export function retryRefusal(p: Attempt & { learned?: string | null }, losses: readonly Loss[] | null): string | null {
  if (losses == null) return "the earlier results could not be read";
  const lost = losses.filter((l) => l.changeKey === p.changeKey);
  if (!lost.length) return null;
  if (!p.learned?.trim()) return "this change lost before and nothing learned from it is recorded";
  const repeat = lost.some((l) => words(l.hypothesis) === words(p.hypothesis) && conditionsKey(l.conditions) === conditionsKey(p.conditions));
  return repeat ? "it is the same change, hypothesis and conditions that already lost" : null;
}

// ── History and the lock ────────────────────────────────────────────────────
export interface AppliedRow {
  rollback_json: string; change_payload_json: string | null; evidence_json?: string | null;
  applied_at: unknown; verify_at_28: unknown;
}

/** THROWS on a row that cannot be read: an unreadable record is not "nothing changed". */
export function historyFrom(rows: readonly AppliedRow[]): Applied[] {
  const out: Applied[] = [];
  for (const row of rows) {
    const at = new Date(row.applied_at as string).toISOString();
    const pace = isPullback(row.evidence_json) ? "cut" as const : isRestore(row.evidence_json) ? "restore" as const : null;
    // A cut or its restore is not an experiment, so nothing is being measured on it.
    const measuredUntil = !pace && row.verify_at_28 ? ymd(new Date(row.verify_at_28 as string)) : null;
    const body: any[] = JSON.parse(row.change_payload_json ?? "null")?.body ?? [];
    for (const p of JSON.parse(row.rollback_json) as any[]) {
      const add = (entity: unknown, kind: ChangeKind, before: unknown, after: unknown) => {
        const b = Number(before), a = Number(after);
        if (!entity || !Number.isFinite(a) || !Number.isFinite(b) || (kind !== "state" && !(b > 0))) throw new Error("an applied change carries no readable before and after");
        out.push({ entity: String(entity), kind, before: b, after: a, at, measuredUntil, pace, personEdit: false });
      };
      if (p?.kind === "budget") {
        const set = body.find((x) => x?.campaign === p.campaign);
        add(p.budgetResourceName, "budget", p.amountMicros, Math.round(Number(set?.newDailyUsd) * 1_000_000));
      } else if (p?.kind === "keyword_bid") add(p.resourceName, "cpc_bid", p.priorEffectiveMicros, p.newCpcMicros);
      else if (p?.kind === "audience_bid") add(p.resourceName, "audience_bid", p.prior ?? 1, p.next);
      else if (p?.kind === "bid_target") add(p.resourceName, p.leaf === "target_roas" ? "target_roas" : "target_cpa", p.prior, p.next);
      else if (p?.kind === "entity_status") add(p.resourceName, "state", p.from === "ENABLED" ? 1 : 0, p.to === "ENABLED" ? 1 : 0);
      // Meta budgets are recorded without a kind, in minor units.
      else if (p?.campaignId && p?.dailyBudgetMinor != null) {
        const set = body.find((x) => String(x?.campaignId) === String(p.campaignId));
        add(`meta:${p.campaignId}`, "budget", p.dailyBudgetMinor, Math.round(Number(set?.newDailyUsd) * 100));
      }
    }
  }
  return out;
}

const FIELD_KIND: [string, ChangeKind][] = [["amount_micros", "budget"], ["cpc_bid_micros", "cpc_bid"], ["target_cpa_micros", "target_cpa"], ["target_roas", "target_roas"]];

/**
 * A write that was started and never recorded: the platform may or may not hold it. A person approving the
 * finding again after it was handed to them is their record that they looked. Needs `e` (the event) and `f`.
 */
export const UNRESOLVED = `e.action = 'apply_started' AND (f.applied_at IS NULL OR f.applied_at < e.at)
  AND NOT EXISTS (SELECT 1 FROM ads_finding_events d WHERE d.finding_id = e.finding_id AND d.action IN ('applied','apply_failed') AND d.at > e.at)
  AND NOT COALESCE(f.approved_by NOT LIKE 'automation:%' AND f.approved_at > (SELECT max(u.at) FROM ads_finding_events u
    WHERE u.finding_id = e.finding_id AND u.action = 'apply_unconfirmed' AND u.at > e.at), false)`;

/** True where this finding has such a write. THROWS on a failed read. */
export async function unrecordedApply(c: pg.Client, findingId: string): Promise<boolean> {
  return (await c.query(`SELECT 1 FROM ads_finding_events e JOIN ads_findings f ON f.id = e.finding_id WHERE e.finding_id = $1 AND ${UNRESOLVED} LIMIT 1`, [findingId])).rows.length > 0;
}

/** The client's applied changes, writes that may have happened, and platform edits by a person to `entities`. THROWS on a failed read. */
export async function readHistory(c: pg.Client, clientId: string, entities: readonly string[]): Promise<Applied[]> {
  // Reverted rows stay in: undoing a change does not give its allowance back.
  const { rows } = await c.query(
    `SELECT rollback_json, change_payload_json, evidence_json, applied_at, verify_at_28 FROM ads_findings
      WHERE client_id = $1 AND rollback_json IS NOT NULL AND applied_at IS NOT NULL`, [clientId]);
  // Counted as if they happened: the cautious reading of "we do not know".
  const unsure = (await c.query(`SELECT e.detail_json, e.at, f.evidence_json FROM ads_finding_events e JOIN ads_findings f ON f.id = e.finding_id
      WHERE f.client_id = $1 AND ${UNRESOLVED}`, [clientId])).rows as any[];
  const people = (await c.query(
    `SELECT change_resource_name, changed_fields, changed_at FROM ads_change_events
      WHERE actor_kind = 'person' AND change_resource_name = ANY($1::text[])`, [entities])).rows as any[];
  return [
    ...historyFrom(rows as AppliedRow[]),
    ...unsure.flatMap((r) => (JSON.parse(r.detail_json).intent as Proposed[]).map((m): Applied => ({
      entity: m.entity, kind: m.kind, before: m.before, after: m.after, at: new Date(r.at).toISOString(), personEdit: false, measuredUntil: null,
      pace: isPullback(r.evidence_json) ? "cut" : isRestore(r.evidence_json) ? "restore" : null,
    }))),
    ...people.flatMap((r) => FIELD_KIND.filter(([f]) => String(r.changed_fields ?? "").includes(f)).map(([, kind]): Applied => ({
      entity: String(r.change_resource_name), kind, before: 1, after: 1, at: new Date(r.changed_at).toISOString(), personEdit: true, measuredUntil: null, pace: null,
    }))),
  ];
}

/** Holds the client while `run` reads the history, judges, writes and records. A second run waits, then sees it. */
export async function underClientLock<T>(c: pg.Client, clientId: string, run: () => Promise<T>): Promise<T> {
  const key = `ads-limits:${clientId}`;
  await c.query(`SELECT pg_advisory_lock(hashtext($1))`, [key]);
  try {
    return await run();
  } finally {
    await c.query(`SELECT pg_advisory_unlock(hashtext($1))`, [key]);
  }
}
