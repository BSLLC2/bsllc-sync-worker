/**
 * Automatic budget lowering (R215, owner's rule of 2026-12-25). A client over its approved monthly ad budget, or on
 * pace to be, has its daily budgets lowered by the system. PURE: facts in, a plan out. Reads are in budget-pullback-run.ts.
 * The app repeats the projection from its own records (shared/ads-autonomy/pullback.ts); fixtures/budget-pullback-sample.json
 * is the contract between the two, committed byte-identical in both repos.
 */
import type { DerivedFinding } from "./rules.js";

export const PULLBACK_KIND = "budget_pullback";
export const PULLBACK_TYPE = "budget_return";
export const FLOOR_SHARE = 0.5;
export const MIN_OVERRUN_SHARE = 0.02;
export const MIN_CHANGE_MICROS = 1_000_000;
export const PERSON_DAYS = 7;
export const AVERAGE_DAYS = 7;
export const RANK_DAYS = 30;
/** Cost with no conversion that counts as meaningful where the client has no cost per conversion at all. */
const MEANINGFUL_MICROS = 100_000_000;
const CENT = 10_000;

export interface SpendDay { accountId: string; campaignId: string; day: string; costMicros: number; conversions: number | null }
export interface PullbackBudget { accountId: string; budgetResourceName: string; dailyMicros: number; campaigns: { id: string; name: string }[] }
/** Null anywhere = could not be read or not recorded. Never zero, and nothing is changed. */
export interface PullbackInput {
  /** The client's day, YYYY-MM-DD. */
  today: string;
  /** null = none recorded; undefined = could not be read. */
  approvedCents: number | null | undefined;
  /** Every campaign-day of the client since the earlier of the 1st and RANK_DAYS ago. Null also when not fresh. */
  days: SpendDay[] | null;
  /** "account:campaign" -> its average day over the last AVERAGE_DAYS, running campaigns only (budget-move.ts readDailySpend). */
  avgDaily: Record<string, number> | null;
  /** Every budget of an enabled campaign, read live. */
  budgets: PullbackBudget[] | null;
  /** Budget resource name -> what it was before the system's first cut this month. */
  firstCutPrior: Record<string, number> | null;
  /** Budgets a person changed in the last PERSON_DAYS. */
  personChanged: string[] | null;
}

export interface Projection {
  approvedCents: number;
  monthToDateCents: number;
  /** The last 7 complete days, every campaign that spent. */
  last7DailyMicros: number;
  /** What the running budgets really spend in a day: each one's 7-day average, no higher than the budget. */
  dailyRateMicros: number;
  daysLeft: number;
  projectionCents: number;
}

export interface PullbackItem {
  accountId: string;
  budgetResourceName: string;
  campaigns: { id: string; name: string; avgDailyMicros: number }[];
  avgDailyMicros: number;
  priorBudgetMicros: number;
  floorMicros: number;
  fromDailyMicros: number;
  toDailyMicros: number;
}

export interface PullbackPlan {
  state: "cut" | "within" | "unread" | "no_budget" | "nothing_to_cut";
  why: string;
  projection: Projection | null;
  items: PullbackItem[];
  /** How far over the month still projects after these cuts. */
  remainingOverCents: number | null;
  skipped: { budgetResourceName: string; why: string }[];
}

const addDays = (ymd: string, n: number) => new Date(Date.parse(`${ymd}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
export const monthDaysLeft = (today: string) => {
  const [y, m, d] = today.split("-").map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m, 0)).getUTCDate() - d + 1; // today is not in the month-to-date spend
};

const sum = <T>(list: readonly T[], of: (t: T) => number) => list.reduce((s, t) => s + of(t), 0);
const key = (accountId: string, campaignId: string) => `${accountId}:${campaignId}`;

export function project(x: {
  today: string; approvedCents: number; days: readonly SpendDay[]; budgets: readonly PullbackBudget[]; avgDaily: Record<string, number>;
}): Projection {
  const first = `${x.today.slice(0, 7)}-01`;
  const lastWeek = x.days.filter((r) => r.day >= addDays(x.today, -AVERAGE_DAYS) && r.day < x.today);
  const monthToDateCents = Math.round(sum(x.days.filter((r) => r.day >= first && r.day < x.today), (r) => r.costMicros) / CENT);
  const dailyRateMicros = Math.round(sum(x.budgets, (b) => Math.min(b.dailyMicros, sum(b.campaigns, (c) => x.avgDaily[key(b.accountId, c.id)] ?? 0))));
  const daysLeft = monthDaysLeft(x.today);
  return {
    approvedCents: x.approvedCents, monthToDateCents, last7DailyMicros: Math.round(sum(lastWeek, (r) => r.costMicros) / AVERAGE_DAYS),
    dailyRateMicros, daysLeft, projectionCents: monthToDateCents + Math.round((dailyRateMicros * daysLeft) / CENT),
  };
}

/** Worst first: spend with nothing to show, then dearer than the client's average, then too little data by spend, then good ones. */
function ranked(budgets: readonly PullbackBudget[], days: readonly SpendDay[], today: string): PullbackBudget[] {
  const from = addDays(today, -RANK_DAYS);
  const window = days.filter((r) => r.day >= from && r.day < today);
  const stats = budgets.map((b) => {
    const ids = new Set(b.campaigns.map((c) => key(b.accountId, c.id)));
    const mine = window.filter((r) => ids.has(key(r.accountId, r.campaignId)));
    const answered = mine.filter((r) => r.conversions != null);
    return { b, cost: sum(mine, (r) => r.costMicros), conv: answered.length ? sum(answered, (r) => r.conversions!) : null };
  });
  const converting = stats.filter((s) => s.conv != null && s.conv > 0);
  const average = converting.length ? sum(stats, (s) => s.cost) / sum(converting, (s) => s.conv!) : null;
  const scored = stats.map((s) => {
    if (s.conv === 0 && s.cost >= (average ?? MEANINGFUL_MICROS)) return { ...s, tier: 0, score: s.cost };
    if (s.conv == null || s.conv === 0) return { ...s, tier: 2, score: s.cost };
    const cpa = s.cost / s.conv;
    return { ...s, tier: cpa > average! ? 1 : 3, score: cpa };
  });
  return scored.sort((a, b) => a.tier - b.tier || b.score - a.score || a.b.budgetResourceName.localeCompare(b.b.budgetResourceName)).map((s) => s.b);
}

const stop = (state: PullbackPlan["state"], why: string, projection: Projection | null = null): PullbackPlan =>
  ({ state, why, projection, items: [], remainingOverCents: null, skipped: [] });

export function planPullback(x: PullbackInput): PullbackPlan {
  if (x.approvedCents === undefined) return stop("unread", "Could not read the approved budget.");
  if (x.approvedCents === null || !(x.approvedCents > 0)) return stop("no_budget", "No approved monthly ad budget is recorded.");
  if (!x.days || !x.avgDaily) return stop("unread", "Could not read this month's spend in full.");
  if (!x.budgets) return stop("unread", "Could not read the live budgets.");
  if (!x.firstCutPrior) return stop("unread", "Could not read the earlier cuts.");
  if (!x.personChanged) return stop("unread", "Could not read the change history.");
  const p = project({ today: x.today, approvedCents: x.approvedCents, days: x.days, budgets: x.budgets, avgDaily: x.avgDaily });
  const over = p.projectionCents - p.approvedCents;
  if (over <= 0) return stop("within", "The month projects within the approved budget.", p);
  if (over < p.approvedCents * MIN_OVERRUN_SHARE) return stop("within", "The projected overrun is under 2% of the approved budget.", p);

  const avg = x.avgDaily;
  const person = new Set(x.personChanged);
  const items: PullbackItem[] = [];
  const skipped: PullbackPlan["skipped"] = [];
  let need = Math.ceil((over * CENT) / p.daysLeft);
  for (const b of ranked(x.budgets, x.days, x.today)) {
    if (need < CENT) break;
    const skip = (why: string) => skipped.push({ budgetResourceName: b.budgetResourceName, why });
    if (person.has(b.budgetResourceName)) { skip("A person changed this budget in the last 7 days."); continue; }
    const campaigns = b.campaigns.map((c) => ({ ...c, avgDailyMicros: Math.round(avg[key(b.accountId, c.id)] ?? 0) }));
    const spend = sum(campaigns, (c) => c.avgDailyMicros);
    const rate = Math.min(b.dailyMicros, spend);
    const prior = x.firstCutPrior[b.budgetResourceName] ?? b.dailyMicros;
    const floor = Math.max(CENT, Math.ceil((prior * FLOOR_SHARE) / CENT) * CENT);
    if (rate <= floor) { skip("Lowering it to half would save nothing."); continue; }
    // Below what it really spends: a budget above that saves nothing.
    const to = Math.max(floor, Math.floor((rate - need) / CENT) * CENT);
    if (b.dailyMicros - to < MIN_CHANGE_MICROS) { skip("The change would be under $1 a day."); continue; }
    items.push({
      accountId: b.accountId, budgetResourceName: b.budgetResourceName, campaigns, avgDailyMicros: spend,
      priorBudgetMicros: prior, floorMicros: floor, fromDailyMicros: b.dailyMicros, toDailyMicros: to,
    });
    need -= rate - to;
  }
  const saved = sum(items, (i) => Math.min(i.fromDailyMicros, i.avgDailyMicros) - i.toDailyMicros);
  const remainingOverCents = Math.max(0, over - Math.round((saved * p.daysLeft) / CENT));
  if (!items.length) return { ...stop("nothing_to_cut", "Over the approved budget, and no budget can be lowered further.", p), remainingOverCents, skipped };
  return { state: "cut", why: "The month projects over the approved budget.", projection: p, items, remainingOverCents, skipped };
}

export const pullbackEntityId = (i: PullbackItem, today: string) => `${i.campaigns[0]!.id}:pullback:${today}`;
const usd = (micros: number) => `$${(micros / 1_000_000).toFixed(2)}`;
const money = (cents: number) => usd(cents * CENT);

/** One finding per budget per day, so an applied, lost or undone cut never stops the next one. */
export function pullbackFinding(plan: PullbackPlan, i: PullbackItem, today: string): DerivedFinding {
  const p = plan.projection!;
  const c = i.campaigns[0]!;
  const lines = [
    `Approved for the month: ${money(p.approvedCents)}. Spent so far: ${money(p.monthToDateCents)}.`,
    `At ${usd(p.dailyRateMicros)} a day for ${p.daysLeft} more day(s) the month reaches ${money(p.projectionCents)}.`,
    `This budget spent ${usd(i.avgDailyMicros)} a day over the last ${AVERAGE_DAYS} days.`,
    ...(plan.remainingOverCents ? [`Even after today's changes the month projects ${money(plan.remainingOverCents)} over: no budget goes below half of where it started.`] : []),
  ];
  return {
    entityType: "campaign", entityId: pullbackEntityId(i, today), entityName: c.name, campaignId: c.id,
    findingType: PULLBACK_TYPE, severity: "high", riskLevel: "low", applicability: "api",
    title: `Lower the daily budget on "${c.name}" from ${usd(i.fromDailyMicros)} to ${usd(i.toDailyMicros)}`,
    summary: `This month is on pace to pass the approved ad budget, so the daily budget comes down to ${usd(i.toDailyMicros)}.`,
    evidence: {
      kind: PULLBACK_KIND, operation: PULLBACK_TYPE, campaignId: c.id, campaignIds: i.campaigns.map((x) => x.id),
      metrics: {
        approvedCents: p.approvedCents, monthToDateCents: p.monthToDateCents, projectionCents: p.projectionCents,
        last7DailyMicros: p.last7DailyMicros, dailyRateMicros: p.dailyRateMicros, daysLeft: p.daysLeft,
        avgDailyMicros: i.avgDailyMicros, priorBudgetMicros: i.priorBudgetMicros, remainingOverCents: plan.remainingOverCents ?? 0,
      },
      pullback: { ...p, today, remainingOverCents: plan.remainingOverCents, ...i },
      windowStart: addDays(today, -AVERAGE_DAYS), windowEnd: addDays(today, -1), lines,
    },
    estImpactCents: 0, impactUnit: "usd_month", impactAssumption: "No saving is claimed: this keeps the month within the approved budget.",
    changePayload: {
      op: "budgets", plainEnglish: `Set the daily budget on "${c.name}" to ${usd(i.toDailyMicros)}.`,
      guard: "Refused if the budget moved, a person changed it, or the month no longer projects over.", body: [{ campaign: c.name, newDailyUsd: i.toDailyMicros / 1_000_000, fromDailyMicros: i.fromDailyMicros, reason: "Keeps this month within the approved ad budget." }],
    },
    guardNote: "Never below half of the budget before the first cut this month. Never paused. Undo restores the earlier budget.",
  };
}

export const isPullback = (evidenceJson: string | null | undefined): boolean => {
  try { return JSON.parse(evidenceJson ?? "null")?.kind === PULLBACK_KIND; } catch { return false; }
};

/** The last word at apply, on a fresh read: null = may apply. */
export function pullbackApplyRefusal(x: PullbackInput, body: unknown, evidenceJson: string | null | undefined): string | null {
  const no = (why: string) => `${why} Nothing was changed.`;
  let budget: string | undefined;
  try { budget = JSON.parse(evidenceJson ?? "null")?.pullback?.budgetResourceName; } catch { /* refused below */ }
  const item = Array.isArray(body) && body.length === 1 ? (body[0] as { fromDailyMicros?: number; newDailyUsd?: number }) : null;
  if (!budget || !item) return no("The record of this budget change could not be read.");
  if (x.approvedCents == null || !x.days || !x.avgDaily || !x.budgets || !x.firstCutPrior || !x.personChanged) return no("Could not read the month's spend, budgets and change history in full.");
  const live = x.budgets.find((b) => b.budgetResourceName === budget);
  if (!live || Math.abs(live.dailyMicros - Number(item.fromDailyMicros)) > CENT) return no("The budget is not what it was when this was worked out.");
  if (x.personChanged.includes(budget)) return no("A person changed this budget in the last 7 days.");
  const to = Math.round(Number(item.newDailyUsd) * 1_000_000);
  const floor = (x.firstCutPrior[budget] ?? live.dailyMicros) * FLOOR_SHARE;
  if (!(to > 0) || to < floor || to >= live.dailyMicros) return no("The new budget is not a reduction that stays at or above half of where it started.");
  const p = project({ today: x.today, approvedCents: x.approvedCents, days: x.days, budgets: x.budgets, avgDaily: x.avgDaily });
  return p.projectionCents > p.approvedCents ? null : no("The month no longer projects over the approved budget.");
}
