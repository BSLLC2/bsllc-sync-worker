/**
 * Where a budget raise would leave the month, read at apply time from the same inputs the dashboard uses:
 * the approved monthly budget, the daily ad record for spend so far, every enabled budget of the client's
 * accounts, and raises approved but not applied. Anything unreadable refuses.
 */
import type pg from "pg";
import { isBudgetMove } from "./apply-guards.js";
import { verifyMove } from "./budget-move.js";
import { raiseRefusal, type RaiseConsentState } from "./budget-consent.js";

const DAYS_PER_MONTH = 30.4;
const MICROS_PER_CENT = 10_000;

interface Move { from: number; to: number }
/** Raises only: a cut in the same finding never makes room for one. */
const raisedBy = (moves: readonly Move[]) => moves.reduce((s, m) => s + Math.max(0, m.to - m.from), 0);
/** Null = an item does not say what it moves from and to. */
function movesOf(body: unknown): Move[] | null {
  if (!Array.isArray(body) || !body.length) return null;
  const out = body.map((b: any) => ({ from: Number(b?.fromDailyMicros), to: Math.round(Number(b?.newDailyUsd) * 1_000_000) }));
  return out.every((m) => m.from > 0 && m.to > 0) ? out : null;
}

export interface RaiseRead {
  findingId: string;
  clientId: string;
  accountId: string;
  body: unknown;
  /** A live handle for one of the client's Google Ads accounts. */
  customerFor: (accountId: string) => Promise<any>;
  now: Date;
}

/** Null = may apply (or not a raise); otherwise the reason to record. */
export async function googleRaiseRefusal(c: pg.Client, a: RaiseRead): Promise<string | null> {
  const moves = movesOf(a.body);
  if (!moves) return "the budget change does not say what it moves from and to. Nothing was changed.";
  if (!moves.some((m) => m.to > m.from)) return null;
  // A move proved live adds nothing to the month. Anything not proved counts its raise in full, below.
  if (isBudgetMove(a.body)) {
    const customer = await a.customerFor(a.accountId).catch(() => null);
    if (customer && (await verifyMove(customer, a.body, a.now)).ok) return null;
  }
  const unread = (what: string) => `could not read ${what}, so the budget was not raised. Nothing was changed.`;
  let what = "the approved budget";
  try {
    const today = a.now.toISOString().slice(0, 10);
    const month = today.slice(0, 7);
    const first = `${month}-01`;
    const yesterday = new Date(a.now.getTime() - 86_400_000).toISOString().slice(0, 10);
    const day = Number(today.slice(8, 10));
    const daysLeft = new Date(Date.UTC(a.now.getUTCFullYear(), a.now.getUTCMonth() + 1, 0)).getUTCDate() - day + 1;

    const target = (await c.query(
      `SELECT ad_budget_cents FROM client_targets WHERE client_id = $1 AND month <= $2 ORDER BY month DESC LIMIT 1`,
      [a.clientId, month])).rows[0];
    // The newest row is the answer, even when it says zero or nothing: an older figure is not approval.
    const approved = Number(target?.ad_budget_cents) || null;

    what = "this month's spend";
    if (day === 1) return unread(`${what} (the first of the month has no finished day yet)`);
    const scan = (await c.query(
      `SELECT min(covered_from) AS covered_from, max(covered_to) AS covered_to FROM ads_daily_scans WHERE client_id = $1 AND platform = 'google_ads' AND ok`,
      [a.clientId])).rows[0];
    if (!scan?.covered_from || String(scan.covered_from) > first || String(scan.covered_to) < yesterday) return unread(`${what} (the daily ad record does not cover it)`);
    const spent = (await c.query(
      `SELECT account_id, COALESCE(sum(cost_micros) FILTER (WHERE metric_date >= $2 AND metric_date <= $3), 0) AS micros
         FROM ads_daily_metrics WHERE client_id = $1 AND platform = 'google_ads' AND metric_date >= $2 GROUP BY account_id`,
      [a.clientId, first, yesterday])).rows;
    const monthToDateCents = spent.reduce((s: number, r: any) => s + Number(r.micros), 0) / MICROS_PER_CENT;

    what = "the live budgets";
    const accounts = new Set<string>([a.accountId, ...spent.map((r: any) => String(r.account_id).replace(/\D/g, ""))]);
    let dailyNow = 0;
    for (const account of accounts) {
      const rows = await (await a.customerFor(account)).query(
        `SELECT campaign_budget.resource_name, campaign_budget.amount_micros FROM campaign WHERE campaign.status = 'ENABLED'`);
      const byBudget = new Map<string, number>(); // a shared budget counts once
      for (const r of rows) {
        const micros = Number(r.campaign_budget?.amount_micros);
        if (!r.campaign_budget?.resource_name || !Number.isFinite(micros)) return unread("a live budget");
        byBudget.set(r.campaign_budget.resource_name, micros);
      }
      for (const m of byBudget.values()) dailyNow += m;
    }

    what = "the approved changes";
    const others = (await c.query(
      `SELECT change_payload_json FROM ads_findings WHERE client_id = $1 AND platform = 'google_ads' AND status = 'approved' AND id <> $2 AND change_payload_json IS NOT NULL`,
      [a.clientId, a.findingId])).rows;
    let pendingCents = 0, pendingDaily = 0;
    for (const o of others) {
      const payload = JSON.parse(o.change_payload_json);
      if (payload?.op !== "budgets") continue;
      const theirs = movesOf(payload.body);
      if (!theirs) return unread("a pending budget change");
      const daily = raisedBy(theirs);
      pendingCents += (daily * daysLeft) / MICROS_PER_CENT;
      pendingDaily += daily;
    }

    what = "what the client agreed to";
    const row = (await c.query(
      `SELECT budget_raise_consent, budget_raise_auto, budget_raise_client_ceiling_cents FROM clients WHERE id = $1`, [a.clientId])).rows[0];
    const ceiling = Number(row?.budget_raise_client_ceiling_cents);
    const consent: RaiseConsentState | null = row ? {
      raise: row.budget_raise_consent ?? null, auto: row.budget_raise_auto ?? null,
      clientCeilingCents: ceiling > 0 ? ceiling : null,
    } : null;

    const delta = raisedBy(moves);
    const committed = Math.round(monthToDateCents + (dailyNow * daysLeft) / MICROS_PER_CENT + pendingCents + (delta * daysLeft) / MICROS_PER_CENT);
    const runRate = Math.round(((dailyNow + pendingDaily + delta) * DAYS_PER_MONTH) / MICROS_PER_CENT);
    return raiseRefusal(Math.max(committed, runRate), approved, consent);
  } catch {
    return unread(what);
  }
}
