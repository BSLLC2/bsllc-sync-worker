/**
 * The reads behind budget-pullback.ts, and the daily filing of its findings. Read-only against the ad platform.
 * Run by ads-daily-metrics, straight after yesterday's spend is stored and before the app's daily decision.
 */
import type pg from "pg";
import { mappedAccounts, upsertFinding, supersedeFindings } from "./store.js";
import { recentChanges, changesTo } from "./ops/common.js";
import { readDailySpend } from "./budget-move.js";
import { outcomeReads, readConfirmedByCampaign, readOutcomeRows, UNLIKE_OUTCOME_CLIENTS } from "./campaign-compare.js";
import {
  PERSON_DAYS, PULLBACK_TYPE, RANK_DAYS, AVERAGE_DAYS, planPullback, planRestore, pullbackFinding, restoreFinding,
  type CutRecord, type PullbackBudget, type PullbackInput, type SpendDay,
} from "./budget-pullback.js";

const PLATFORM = "google_ads";
const MAX_SCAN_AGE_HOURS = 30;
const digits = (s: string) => s.replace(/\D/g, "");
const addDays = (ymd: string, n: number) => new Date(Date.parse(`${ymd}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const orNull = async <T>(f: () => Promise<T>): Promise<T | null> => { try { return await f(); } catch { return null; } };
/** The same day the app reads (todayYmdEt). */
export const clientDay = (now: Date) => new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(now);

export async function readPullbackInput(
  c: pg.Client, args: { clientId: string; accountIds: string[]; customerFor: (accountId: string) => Promise<any>; now: Date },
): Promise<PullbackInput> {
  const today = clientDay(args.now);
  const first = `${today.slice(0, 7)}-01`;
  const need = [first, addDays(today, -AVERAGE_DAYS)].sort()[0]!;
  const from = [first, addDays(today, -RANK_DAYS)].sort()[0]!;
  const accounts = args.accountIds.map(digits);

  const approved = await orNull(async () => {
    // The newest row is the answer, even when it says zero or nothing: an older figure is not approval.
    const row = (await c.query(`SELECT ad_budget_cents FROM client_targets WHERE client_id = $1 AND month <= $2 ORDER BY month DESC LIMIT 1`,
      [args.clientId, today.slice(0, 7)])).rows[0];
    return { cents: Number(row?.ad_budget_cents) || null };
  });
  const days = await orNull(async (): Promise<SpendDay[] | null> => {
    const scans = (await c.query(`SELECT account_id, covered_from, covered_to, ok, last_scan_at FROM ads_daily_scans WHERE client_id = $1 AND platform = $2`,
      [args.clientId, PLATFORM])).rows;
    const fresh = accounts.every((a) => scans.some((s: any) => digits(String(s.account_id)) === a && s.ok
      && String(s.covered_from) <= need && String(s.covered_to) >= addDays(today, -1)
      && args.now.getTime() - new Date(s.last_scan_at).getTime() <= MAX_SCAN_AGE_HOURS * 3_600_000));
    if (!fresh) return null;
    const rows = (await c.query(`SELECT account_id, campaign_id, metric_date, cost_micros, conversions FROM ads_daily_metrics
        WHERE client_id = $1 AND platform = $2 AND metric_date >= $3 AND metric_date < $4`, [args.clientId, PLATFORM, from, today])).rows;
    return rows.map((r: any) => ({
      accountId: digits(String(r.account_id)), campaignId: String(r.campaign_id), day: String(r.metric_date),
      costMicros: Number(r.cost_micros), conversions: r.conversions == null ? null : Number(r.conversions),
    }));
  });
  const avgDaily = await orNull(async () => {
    const out: Record<string, number> = {};
    for (const accountId of accounts) {
      const spend = await readDailySpend(await args.customerFor(accountId), args.now, AVERAGE_DAYS);
      for (const [campaignId, s] of spend) out[`${accountId}:${campaignId}`] = s.avgMicros;
    }
    return out;
  });
  const personChanged: string[] = [];
  const personEdits: { budget: string; day: string }[] = [];
  let historyRead = true;
  const budgets = await orNull(async (): Promise<PullbackBudget[] | null> => {
    const out = new Map<string, PullbackBudget>();
    for (const accountId of accounts) {
      const customer = await args.customerFor(accountId);
      const rows = await customer.query(
        `SELECT campaign.id, campaign.name, campaign_budget.resource_name, campaign_budget.amount_micros FROM campaign WHERE campaign.status = 'ENABLED'`);
      for (const r of rows) {
        const rn = r.campaign_budget?.resource_name;
        const micros = Number(r.campaign_budget?.amount_micros);
        if (!rn || !(micros > 0)) return null;
        const b = out.get(rn) ?? { accountId, budgetResourceName: String(rn), dailyMicros: micros, campaigns: [] };
        b.campaigns.push({ id: String(r.campaign.id), name: String(r.campaign.name) });
        out.set(rn, b);
      }
      const events = await recentChanges(customer, args.now);
      if (!events) { historyRead = false; continue; }
      const since = addDays(today, -PERSON_DAYS);
      for (const b of out.values()) {
        if (b.accountId !== accountId) continue;
        const edits = changesTo(events, b.budgetResourceName, "amount_micros").filter((e) => e.actorKind !== "api");
        for (const e of edits) personEdits.push({ budget: b.budgetResourceName, day: e.changedAt.slice(0, 10) });
        if (edits.some((e) => e.changedAt.slice(0, 10) >= since)) personChanged.push(b.budgetResourceName);
      }
    }
    return Array.from(out.values());
  });
  const cuts = await orNull(async () => {
    const lastFirst = `${addDays(first, -1).slice(0, 7)}-01`;
    const rows = (await c.query(`SELECT entity_id, rollback_json, change_payload_json, evidence_json, applied_at FROM ads_findings
        WHERE client_id = $1 AND platform = $2 AND finding_type = $3 AND (entity_id LIKE '%:pullback:%' OR entity_id LIKE '%:restore:%')
          AND rollback_json IS NOT NULL AND applied_at >= $4 ORDER BY applied_at`,
      [args.clientId, PLATFORM, PULLBACK_TYPE, lastFirst])).rows;
    const thisMonth: Record<string, number> = {};
    const last: Record<string, CutRecord & { since: string }> = {};
    for (const r of rows) {
      const day = clientDay(new Date(r.applied_at));
      const restore = String(r.entity_id).includes(":restore:");
      const wrote = Math.round(Number(JSON.parse(r.change_payload_json).body[0].newDailyUsd) * 1_000_000);
      const evidence = JSON.parse(r.evidence_json);
      for (const p of JSON.parse(r.rollback_json) as any[]) {
        if (p?.kind !== "budget") continue;
        const rn = String(p.budgetResourceName);
        if (restore) {
          const cut = last[rn];
          if (cut && day >= first) { cut.lastWrittenMicros = wrote; cut.restored = evidence?.restore?.final === true; }
        } else if (day >= first) {
          thisMonth[rn] ??= Number(p.amountMicros);
        } else {
          const avg = evidence?.pullback?.avgDailyMicros;
          last[rn] ??= { priorMicros: Number(p.amountMicros), lastWrittenMicros: wrote, preCutAvgMicros: typeof avg === "number" ? avg : null, restored: false, personSince: false, since: day };
          last[rn]!.lastWrittenMicros = wrote;
        }
      }
    }
    return { thisMonth, last };
  });
  // What each campaign's conversions are, and what is confirmed to have sold. Unread = no ranking on cost.
  const outcomes = await orNull(async () => {
    const out: Parameters<typeof outcomeReads>[0][number][] = [];
    for (const accountId of accounts) out.push(...await readOutcomeRows(await args.customerFor(accountId), addDays(today, -RANK_DAYS), addDays(today, -1)));
    return Object.fromEntries(outcomeReads(out));
  });
  const confirmed = await readConfirmedByCampaign(c, args.clientId, today);
  // A person's change since the first cut, not only in the last week.
  if (cuts && budgets && historyRead) {
    for (const [rn, cut] of Object.entries(cuts.last)) {
      cut.personSince = personEdits.some((e) => e.budget === rn && e.day >= cut.since);
    }
  }
  return {
    outcomes, confirmed, outcomesUnlike: UNLIKE_OUTCOME_CLIENTS.has(args.clientId),
    today, approvedCents: approved ? approved.cents : undefined, days, avgDaily, budgets,
    firstCutPrior: cuts?.thisMonth ?? null, lastMonthCuts: cuts?.last ?? null, personChanged: budgets && historyRead ? personChanged : null,
  };
}

/** File today's pull-backs for every client, and close earlier unapplied ones. Never fatal for another client. */
export async function filePullbacks(
  c: pg.Client, args: { customerFor: (accountId: string) => Promise<any>; actor: string; now: Date; dryRun: boolean; onlyClient?: string; log?: (line: string) => void },
): Promise<void> {
  const log = args.log ?? console.log;
  // Every mapped account of a client, whichever one the run was limited to: the approved budget is the client's.
  const all = await mappedAccounts(c, PLATFORM);
  const wanted = new Set((await mappedAccounts(c, PLATFORM, args.onlyClient)).map((t) => t.clientId));
  for (const clientId of wanted) {
    const mine = all.filter((t) => t.clientId === clientId);
    const name = mine[0]!.clientName;
    try {
      const input = await readPullbackInput(c, { clientId, accountIds: mine.map((t) => t.accountId), customerFor: args.customerFor, now: args.now });
      const restore = planRestore(input);
      const plan = planPullback(input, restore.items.map((i) => i.budgetResourceName));
      if (restore.items.length || restore.left.length) {
        log(`  budget restore · ${name}: ${restore.why} ${restore.items.length} to put back${restore.left.map((l) => ` · left: ${l.why}`).join("")}`);
      }
      log(`  budget pull-back · ${name}: ${plan.why}${plan.items.length ? ` ${plan.items.length} budget(s) to lower.` : ""}`);
      // Unread changes nothing, today's or earlier: the app and the apply job re-check every figure.
      if (args.dryRun || plan.state === "unread") continue;
      const present = new Set<string>();
      const findings = [
        ...plan.items.map((i) => ({ i, f: pullbackFinding(plan, i, input.today) })),
        ...restore.items.map((i) => ({ i, f: restoreFinding(restore, i, { today: input.today, approvedCents: input.approvedCents! }) })),
      ];
      for (const { i, f } of findings) {
        const accountId = mine.find((t) => digits(t.accountId) === i.accountId)!.accountId;
        await upsertFinding(c, clientId, PLATFORM, accountId, f, args.actor);
        present.add(`${accountId}|${f.entityId}`);
      }
      const open = (await c.query(`SELECT account_id, entity_id FROM ads_findings WHERE client_id = $1 AND platform = $2 AND finding_type = $3
          AND status IN ('open','proposed') AND (entity_id LIKE '%:pullback:%' OR entity_id LIKE '%:restore:%')`, [clientId, PLATFORM, PULLBACK_TYPE])).rows;
      for (const r of open) {
        if (present.has(`${r.account_id}|${r.entity_id}`)) continue;
        await supersedeFindings(c, clientId, PLATFORM, r.account_id, [{ entityId: r.entity_id, findingType: PULLBACK_TYPE, reason: "Replaced by today's reading of the month." }], args.actor);
      }
    } catch (e) {
      log(`  ⚠ budget pull-back · ${name}: ${e instanceof Error ? e.message.slice(0, 200) : e}`);
    }
  }
}
