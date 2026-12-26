/**
 * Automatic budget lowering (R215, owner's rule of 2026-12-25). A client over its approved monthly ad budget, or on
 * pace to be, has its daily budgets lowered by the system. PURE: facts in, a plan out. Reads are in budget-pullback-run.ts.
 * The app repeats the projection from its own records (shared/ads-autonomy/pullback.ts); fixtures/budget-pullback-sample.json
 * is the contract between the two, committed byte-identical in both repos.
 */
import type { DerivedFinding } from "./rules.js";
import { comparableOnCost, confirmedReturn, type ConfirmedRead, type OutcomeRead } from "./campaign-compare.js";

export const PULLBACK_KIND = "budget_pullback";
export const PULLBACK_TYPE = "budget_return";
export const RESTORE_KIND = "budget_restore";
export const FLOOR_SHARE = 0.5;
/** The apply step's own step limits (apply-ads-changes.ts), which a restore stays inside and finishes over several days. */
const STEP_MICROS = 100_000_000;
const STEP_FACTOR = 2;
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
  /** Budget resource name -> last month's cut. null = could not be read; absent = none. */
  lastMonthCuts?: Record<string, CutRecord> | null;
  /** By campaign id, over RANK_DAYS. null or absent = not read: campaigns are then not ranked on cost against each other. */
  outcomes?: Record<string, OutcomeRead> | null;
  /** By campaign id: confirmed sales traced to its clicks. */
  confirmed?: Record<string, ConfirmedRead> | null;
  /** The client's outcomes are known to be of unlike kinds. */
  outcomesUnlike?: boolean;
}

/** A budget the system lowered last month. */
export interface CutRecord {
  /** Before the first cut. */
  priorMicros: number;
  /** What the system last wrote; anything else live means somebody else moved it. */
  lastWrittenMicros: number;
  /** Real spend a day before the cut. */
  preCutAvgMicros: number | null;
  /** A restore has reached its target. */
  restored: boolean;
  /** A person changed it since the first cut. */
  personSince: boolean;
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
  /** Cut by the same share as others, because nothing here can rank them. */
  equalShare?: true;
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

/**
 * The order to cut in, as groups: a group of one is cut as far as needed before the next; a larger group shares its cut by the
 * same share of what each spends. Spend with nothing to show goes first. Then the lowest confirmed return, where every one left
 * has one; else dearest per conversion, only where the conversions are alike; else all that are left, together.
 */
function ranked(x: PullbackInput, budgets: readonly PullbackBudget[]): PullbackBudget[][] {
  const from = addDays(x.today, -RANK_DAYS);
  const window = x.days!.filter((r) => r.day >= from && r.day < x.today);
  const stats = budgets.map((b) => {
    const ids = new Set(b.campaigns.map((c) => key(b.accountId, c.id)));
    const mine = window.filter((r) => ids.has(key(r.accountId, r.campaignId)));
    const answered = mine.filter((r) => r.conversions != null);
    const sales = b.campaigns.map((c) => x.confirmed?.[c.id]).filter((s): s is ConfirmedRead => !!s);
    const back = confirmedReturn(sales.length ? {
      sales: sum(sales, (s) => s.sales), valueCents: sum(sales, (s) => s.valueCents), costCents: sum(sales, (s) => s.costCents),
    } : null);
    return { b, cost: sum(mine, (r) => r.costMicros), conv: answered.length ? sum(answered, (r) => r.conversions!) : null, sold: sales.length > 0, back };
  });
  const converting = stats.filter((s) => s.conv != null && s.conv > 0);
  const average = converting.length ? sum(stats, (s) => s.cost) / sum(converting, (s) => s.conv!) : null;
  const alike = !x.outcomesUnlike && (converting.length < 2 || (!!x.outcomes && comparableOnCost(
    // On a shared budget, a campaign with no read converted nothing and has nothing to compare.
    converting.flatMap((s) => s.b.campaigns.map((c) => x.outcomes![c.id]).filter((r) => r !== undefined || s.b.campaigns.length === 1)))));
  // Across unlike things an average cost per conversion says nothing about how much spend should have brought one.
  const bar = alike ? average ?? MEANINGFUL_MICROS : Math.max(average ?? 0, MEANINGFUL_MICROS);
  type S = (typeof stats)[number];
  const nothing = (s: S) => s.conv === 0 && !s.sold && s.cost >= bar;
  const tie = (a: S, b: S) => a.b.budgetResourceName.localeCompare(b.b.budgetResourceName);
  const first = stats.filter(nothing).sort((a, b) => b.cost - a.cost || tie(a, b)).map((s) => [s.b]);
  const rest = stats.filter((s) => !nothing(s));
  if (rest.length && rest.every((s) => s.back != null)) return [...first, ...rest.sort((a, b) => a.back! - b.back! || tie(a, b)).map((s) => [s.b])];
  if (!alike || rest.some((s) => s.sold)) return rest.length ? [...first, rest.sort(tie).map((s) => s.b)] : first;
  const scored = rest.map((s) => {
    if (s.conv == null || s.conv === 0) return { ...s, tier: 2, score: s.cost };
    const cpa = s.cost / s.conv;
    return { ...s, tier: cpa > average! ? 1 : 3, score: cpa };
  });
  return [...first, ...scored.sort((a, b) => a.tier - b.tier || b.score - a.score || tie(a, b)).map((s) => [s.b])];
}

const stop = (state: PullbackPlan["state"], why: string, projection: Projection | null = null): PullbackPlan =>
  ({ state, why, projection, items: [], remainingOverCents: null, skipped: [] });

/** Last month's cut where nothing has happened to the budget since. */
const carried = (x: PullbackInput, b: PullbackBudget): CutRecord | null => {
  const c = x.lastMonthCuts?.[b.budgetResourceName];
  return c && !c.restored && !c.personSince && Math.abs(b.dailyMicros - c.lastWrittenMicros) <= CENT ? c : null;
};

export interface RestoreItem {
  accountId: string;
  budgetResourceName: string;
  campaigns: { id: string; name: string }[];
  priorBudgetMicros: number;
  preCutAvgMicros: number;
  fromDailyMicros: number;
  toDailyMicros: number;
  /** Where this restore ends; `toDailyMicros` is one step toward it. */
  targetMicros: number;
  final: boolean;
}
export interface RestorePlan { why: string; items: RestoreItem[]; left: { budgetResourceName: string; why: string }[]; monthToDateCents: number | null }

/** R215: in a new month, what the system lowered last month goes back, as far as the approved month allows. */
export function planRestore(x: PullbackInput): RestorePlan {
  const none = (why: string, left: RestorePlan["left"] = []): RestorePlan => ({ why, items: [], left, monthToDateCents: null });
  if (x.lastMonthCuts === null) return none("Could not read last month's cuts.");
  const cuts = x.lastMonthCuts ?? {};
  const open = Object.keys(cuts).filter((rn) => !cuts[rn]!.restored && !(rn in (x.firstCutPrior ?? {})));
  if (!open.length) return none("Nothing from last month is waiting to be restored.");
  const all = (why: string) => none(why, open.map((budgetResourceName) => ({ budgetResourceName, why })));
  if (x.approvedCents === undefined) return all("Could not read the approved budget.");
  if (x.approvedCents === null || !(x.approvedCents > 0)) return all("No approved monthly ad budget is recorded.");
  if (!x.days || !x.avgDaily || !x.budgets || !x.firstCutPrior) return all("Could not read this month's spend and budgets in full.");
  const left: RestorePlan["left"] = [];
  const eligible: (PullbackBudget & { cut: CutRecord })[] = [];
  for (const rn of open) {
    const cut = cuts[rn]!, b = x.budgets.find((y) => y.budgetResourceName === rn);
    const skip = (why: string) => left.push({ budgetResourceName: rn, why });
    if (!b) skip("No running campaign uses this budget.");
    else if (cut.personSince || Math.abs(b.dailyMicros - cut.lastWrittenMicros) > CENT) skip("A person changed this budget since it was lowered.");
    else if (cut.preCutAvgMicros == null) skip("What it spent before the cut is not recorded.");
    else if (cut.priorMicros - b.dailyMicros < MIN_CHANGE_MICROS) skip("It is already back.");
    else eligible.push({ ...b, cut });
  }
  if (!eligible.length) return none("Nothing to restore.", left);

  const p = project({ today: x.today, approvedCents: x.approvedCents, days: x.days, budgets: x.budgets, avgDaily: x.avgDaily });
  const at = (b: PullbackBudget & { cut: CutRecord }, f: number) => b.dailyMicros + f * (b.cut.priorMicros - b.dailyMicros);
  const projected = (f: number) => p.monthToDateCents + Math.round((sum(x.budgets!, (b) => {
    const mine = eligible.find((e) => e.budgetResourceName === b.budgetResourceName);
    const cut = cuts[b.budgetResourceName];
    // A budget lowered last month is expected to spend what it did before the cut, never more than its budget.
    if (cut?.preCutAvgMicros != null) return Math.min(mine ? at(mine, f) : b.dailyMicros, cut.preCutAvgMicros);
    return Math.min(b.dailyMicros, sum(b.campaigns, (c) => x.avgDaily![key(b.accountId, c.id)] ?? 0));
  }) * p.daysLeft) / CENT);
  let factor = 1;
  if (projected(1) > x.approvedCents) {
    let low = 0, high = 1;
    for (let n = 0; n < 40; n++) { const mid = (low + high) / 2; if (projected(mid) <= x.approvedCents) low = mid; else high = mid; }
    factor = low;
  }
  const items: RestoreItem[] = [];
  for (const b of eligible) {
    const targetMicros = Math.min(b.cut.priorMicros, Math.floor(at(b, factor) / CENT) * CENT);
    const to = Math.min(targetMicros, b.dailyMicros + STEP_MICROS, b.dailyMicros * STEP_FACTOR);
    if (to - b.dailyMicros < MIN_CHANGE_MICROS) { left.push({ budgetResourceName: b.budgetResourceName, why: "The approved month has no room to raise it." }); continue; }
    items.push({
      accountId: b.accountId, budgetResourceName: b.budgetResourceName, campaigns: b.campaigns, priorBudgetMicros: b.cut.priorMicros,
      preCutAvgMicros: b.cut.preCutAvgMicros!, fromDailyMicros: b.dailyMicros, toDailyMicros: to, targetMicros, final: to >= targetMicros,
    });
  }
  return { why: items.length ? "Restoring what was lowered last month." : "Nothing to restore.", items, left, monthToDateCents: p.monthToDateCents };
}

export function restoreFinding(plan: RestorePlan, i: RestoreItem, x: { today: string; approvedCents: number }): DerivedFinding {
  const c = i.campaigns[0]!;
  return {
    entityType: "campaign", entityId: `${c.id}:restore:${x.today}`, entityName: c.name, campaignId: c.id,
    findingType: PULLBACK_TYPE, severity: "medium", riskLevel: "low", applicability: "api",
    title: `Put the daily budget on "${c.name}" back from ${usd(i.fromDailyMicros)} to ${usd(i.toDailyMicros)}`,
    summary: `It was lowered to stay within last month's approved budget. A new month has started.`,
    evidence: {
      kind: RESTORE_KIND, operation: PULLBACK_TYPE, campaignId: c.id, campaignIds: i.campaigns.map((y) => y.id),
      metrics: {
        approvedCents: x.approvedCents, monthToDateCents: plan.monthToDateCents ?? 0, priorBudgetMicros: i.priorBudgetMicros,
        preCutAvgMicros: i.preCutAvgMicros, targetMicros: i.targetMicros,
      },
      // The whole run's targets, so each restore is checked against them together.
      restore: { today: x.today, targets: plan.items.map((y) => ({ campaignId: y.campaigns[0]!.id, toDailyMicros: y.toDailyMicros })), ...i },
      windowStart: addDays(x.today, -AVERAGE_DAYS), windowEnd: addDays(x.today, -1),
      lines: [
        `Before last month's cut: ${usd(i.priorBudgetMicros)} a day, spending ${usd(i.preCutAvgMicros)}. Approved for this month: ${money(x.approvedCents)}.`,
        ...(i.targetMicros < i.priorBudgetMicros - CENT ? [`It goes back only to ${usd(i.targetMicros)} a day, so the restored budgets fit the approved month.`] : []),
        ...(i.final ? [] : [`It goes back in steps of no more than ${usd(STEP_MICROS)} a day.`]),
      ],
    },
    estImpactCents: 0, impactUnit: "usd_month", impactAssumption: "No gain is claimed: this undoes the system's own cut.",
    changePayload: {
      op: "budgets", plainEnglish: `Set the daily budget on "${c.name}" to ${usd(i.toDailyMicros)}.`,
      guard: "Never above the budget before the cut or past the approved month. Refused if the budget moved or a person changed it.",
      body: [{ campaign: c.name, newDailyUsd: i.toDailyMicros / 1_000_000, fromDailyMicros: i.fromDailyMicros, reason: "Undoes last month's cut within the approved budget." }],
    },
    guardNote: "An undo of the system's own cut, not a raise on performance.",
  };
}

export const isRestore = (evidenceJson: string | null | undefined): boolean => {
  try { return JSON.parse(evidenceJson ?? "null")?.kind === RESTORE_KIND; } catch { return false; }
};

/** At apply, on a fresh read: the restore is worked out again from the recorded cuts, whatever the finding says. */
export function restoreApplyRefusal(x: PullbackInput, body: unknown, evidenceJson: string | null | undefined): string | null {
  const no = (why: string) => `${why} Nothing was changed.`;
  let budget: string | undefined;
  try { budget = JSON.parse(evidenceJson ?? "null")?.restore?.budgetResourceName; } catch { /* refused below */ }
  const item = Array.isArray(body) && body.length === 1 ? (body[0] as { fromDailyMicros?: number; newDailyUsd?: number }) : null;
  if (!budget || !item) return no("The record of this budget change could not be read.");
  if (!x.personChanged || !x.lastMonthCuts) return no("Could not read the change history and last month's cuts.");
  const plan = planRestore(x);
  const now = plan.items.find((i) => i.budgetResourceName === budget);
  if (!now) return no(plan.left.find((l) => l.budgetResourceName === budget)?.why ?? plan.why);
  const to = Math.round(Number(item.newDailyUsd) * 1_000_000);
  if (Math.abs(now.fromDailyMicros - Number(item.fromDailyMicros)) > CENT) return no("The budget is not what it was when this was worked out.");
  if (x.personChanged.includes(budget)) return no("A person changed this budget in the last 7 days.");
  return to > now.fromDailyMicros && to <= now.toDailyMicros + 5 * CENT ? null : no("This is more than the approved month now allows.");
}

export function planPullback(x: PullbackInput, restoring: readonly string[] = []): PullbackPlan {
  if (x.approvedCents === undefined) return stop("unread", "Could not read the approved budget.");
  if (x.approvedCents === null || !(x.approvedCents > 0)) return stop("no_budget", "No approved monthly ad budget is recorded.");
  if (!x.days || !x.avgDaily) return stop("unread", "Could not read this month's spend in full.");
  if (!x.budgets) return stop("unread", "Could not read the live budgets.");
  if (!x.firstCutPrior) return stop("unread", "Could not read the earlier cuts.");
  if (!x.personChanged) return stop("unread", "Could not read the change history.");
  if (x.lastMonthCuts === null) return stop("unread", "Could not read last month's cuts.");
  const p = project({ today: x.today, approvedCents: x.approvedCents, days: x.days, budgets: x.budgets, avgDaily: x.avgDaily });
  const over = p.projectionCents - p.approvedCents;
  if (over <= 0) return stop("within", "The month projects within the approved budget.", p);
  if (over < p.approvedCents * MIN_OVERRUN_SHARE) return stop("within", "The projected overrun is under 2% of the approved budget.", p);

  const avg = x.avgDaily;
  const person = new Set(x.personChanged);
  const items: PullbackItem[] = [];
  const skipped: PullbackPlan["skipped"] = [];
  let need = Math.ceil((over * CENT) / p.daysLeft);
  for (const group of ranked(x, x.budgets)) {
    if (need < CENT) break;
    const pool: { b: PullbackBudget; campaigns: PullbackItem["campaigns"]; spend: number; rate: number; prior: number; floor: number }[] = [];
    for (const b of group) {
      const skip = (why: string) => skipped.push({ budgetResourceName: b.budgetResourceName, why });
      if (restoring.includes(b.budgetResourceName)) { skip("It is being put back after last month's cut."); continue; }
      if (person.has(b.budgetResourceName)) { skip("A person changed this budget in the last 7 days."); continue; }
      const campaigns = b.campaigns.map((c) => ({ ...c, avgDailyMicros: Math.round(avg[key(b.accountId, c.id)] ?? 0) }));
      const spend = sum(campaigns, (c) => c.avgDailyMicros);
      const rate = Math.min(b.dailyMicros, spend);
      // A cut of last month that was never restored still sets the floor.
      const prior = x.firstCutPrior[b.budgetResourceName] ?? carried(x, b)?.priorMicros ?? b.dailyMicros;
      const floor = Math.max(CENT, Math.ceil((prior * FLOOR_SHARE) / CENT) * CENT);
      if (rate <= floor) { skip("Lowering it to half would save nothing."); continue; }
      pool.push({ b, campaigns, spend, rate, prior, floor });
    }
    if (!pool.length) continue;
    // The smallest same share of each one's spend that covers what is still needed, none below its floor.
    let low = 0, share = 1;
    if (pool.length > 1) for (let n = 0; n < 50; n++) {
      const mid = (low + share) / 2;
      if (sum(pool, (m) => Math.min(mid * m.rate, m.rate - m.floor)) >= need) share = mid; else low = mid;
    }
    const wanted = need;
    for (const m of pool) {
      if (need < CENT) break;
      const cut = pool.length === 1 ? need : Math.min(share * m.rate, m.rate - m.floor, wanted);
      // Below what it really spends: a budget above that saves nothing.
      const to = Math.max(m.floor, Math.floor((m.rate - cut) / CENT) * CENT);
      if (m.b.dailyMicros - to < MIN_CHANGE_MICROS) { skipped.push({ budgetResourceName: m.b.budgetResourceName, why: "The change would be under $1 a day." }); continue; }
      items.push({
        accountId: m.b.accountId, budgetResourceName: m.b.budgetResourceName, campaigns: m.campaigns, avgDailyMicros: m.spend,
        priorBudgetMicros: m.prior, floorMicros: m.floor, fromDailyMicros: m.b.dailyMicros, toDailyMicros: to,
        ...(pool.length > 1 ? { equalShare: true as const } : {}),
      });
      need -= m.rate - to;
    }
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
    ...(i.equalShare ? ["These campaigns cannot be ranked against each other on what is recorded, so each is lowered by the same share."] : []),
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
  const floor = (x.firstCutPrior[budget] ?? carried(x, live)?.priorMicros ?? live.dailyMicros) * FLOOR_SHARE;
  if (!(to > 0) || to < floor || to >= live.dailyMicros) return no("The new budget is not a reduction that stays at or above half of where it started.");
  const p = project({ today: x.today, approvedCents: x.approvedCents, days: x.days, budgets: x.budgets, avgDaily: x.avgDaily });
  return p.projectionCents > p.approvedCents ? null : no("The month no longer projects over the approved budget.");
}
