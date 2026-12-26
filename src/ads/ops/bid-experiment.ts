/**
 * One bidding-strategy test on an account. PURE: eligibility, the payload with
 * the settings to put back, the stop rules and the readback check.
 *
 * NOT GRANTED BY DEFAULT AND NOTHING SENDS IT: `bid_experiment` is its own
 * permission, and `EXPERIMENT_SEND` is off, so only validate_only reaches the
 * platform. Never promoted by the system.
 */
import type pg from "pg";
import { enums } from "google-ads-api";
import { enumName } from "../google-ads-adapter.js";
import { liveTarget } from "./bid-targets.js";
import { checkRn, emptyResult, gaqlString, items, refuse, requireClient, type OpCtx, type OpResult } from "./common.js";
import type { PriorValue } from "../../apply-ads-changes.js";
import { MANUAL_BID_STRATEGIES } from "./keyword-bids.js";
import { retryRefusal, testRefusal, MAX_OPEN_TEST_SHARE, type Loss, type Test } from "./change-limits.js";
import { measurementWindows, TEST_MAX_DAYS } from "./test-plan.js";

/** A month's conversions before a test is worth running: each half then has Google's own 15. */
export const MIN_CONVERSIONS_TO_TEST = 30;
export const MIN_ARM_CONVERSIONS = 15;
/** Under a tenth of traffic an arm learns too slowly to be worth it. Ours. */
export const MIN_SPLIT = 0.1;
export const STOP_ZERO_AT_CEILINGS = 3;
export const STOP_DEARER_THAN_CONTROL = 1.5;
export const STOP_MIN_ARM_CONVERSIONS = 5;

export interface Settings { strategy: string; targetCpaMicros: number | null }
export interface ExperimentFacts {
  /** Only a person may set this. Absent = not granted. */
  granted?: boolean;
  healthcare: boolean | null;
  trackingHealthy: boolean | null;
  campaign: { resourceName: string; strategy: string | null; portfolio: boolean; targetCpaMicros: number | null; conversions: number; costMicros: number; dailyBudgetMicros: number };
  approvedMonthlyCents: number | null;
  overPace: boolean | null;
  ceilingMicros: number | null;
  openTests: readonly Test[] | null;
  outcomesUnlike?: boolean;
  losses: readonly Loss[] | null;
  learned?: string | null;
  clickToLeadDays: number | null;
  leadToSaleDays: number | null;
  now: Date;
}
export interface Experiment {
  kind: "bid_experiment";
  campaignResourceName: string;
  from: Settings; to: Settings;
  /** The settings to restore, kept from before the test. */
  revert: Settings;
  splitPercent: number;
  startDate: string; endDate: string;
  spendCapMicros: number;
  ceilingMicros: number;
  hypothesis: string;
  /** What the retry rule compares after a loss. */
  changeKey: string;
  conditions: Record<string, string | number>;
  windowBasis: string;
  test: Test;
}
export type Plan = { ok: true; experiment: Experiment } | { ok: false; why: string };

export function planExperiment(f: ExperimentFacts): Plan {
  const no = (why: string): Plan => ({ ok: false, why });
  if (f.granted !== true) return no("bidding tests are not granted");
  if (f.healthcare !== false) return no("this client is healthcare, or that is not recorded: no bidding tests");
  if (f.trackingHealthy !== true) return no("conversion tracking is not confirmed healthy");
  if (f.overPace !== false) return no("the month is over pace, or its pace could not be read");
  const c = f.campaign;
  if (!c.strategy || c.portfolio) return no("the strategy was not read, or is shared");
  if (!(c.conversions >= MIN_CONVERSIONS_TO_TEST)) return no(`not enough data: ${c.conversions} of ${MIN_CONVERSIONS_TO_TEST} conversions in 30 days`);
  if (f.ceilingMicros == null || !(f.ceilingMicros > 0)) return no("no cost-per-lead ceiling is recorded to stop it against");
  const cpa = c.costMicros / c.conversions;
  let to: Settings, hypothesis: string;
  if (c.strategy === "MAXIMIZE_CONVERSIONS" && !c.targetCpaMicros) {
    // A first target near what is paid today, not far enough from it to choke the arm.
    const target = Math.round(Math.max(Math.min(cpa, f.ceilingMicros), cpa * 0.9) / 10_000) * 10_000;
    to = { strategy: c.strategy, targetCpaMicros: target };
    hypothesis = "A cost target holds cost per conversion without losing volume.";
  } else if (MANUAL_BID_STRATEGIES.has(c.strategy) || c.strategy === "TARGET_SPEND") {
    to = { strategy: "MAXIMIZE_CONVERSIONS", targetCpaMicros: null };
    hypothesis = "Bidding for conversions brings more of them for the same spend.";
  } else return no("there is no different strategy to test from this one");

  const monthly = c.dailyBudgetMicros * 30.4;
  if (!(f.approvedMonthlyCents != null && f.approvedMonthlyCents > 0)) return no("no approved monthly budget is recorded, so no test that needs spend");
  if (!(monthly > 0)) return no("the campaign's budget was not read");
  const room = f.approvedMonthlyCents * 10_000 * MAX_OPEN_TEST_SHARE - (f.openTests ?? []).reduce((s, t) => s + t.monthlySpendCents * 10_000, 0);
  // Whole percent, rounded down, so the share is never over.
  const splitPercent = Math.floor(Math.min(0.5, room / monthly) * 100);
  if (splitPercent < MIN_SPLIT * 100) return no("too little of the approved month is left for a test arm that could learn anything");
  const split = splitPercent / 100;
  const test: Test = { type: "bidding_strategy", entities: [c.resourceName], adGroups: [], monthlySpendCents: Math.floor(monthly * split / 10_000) };
  const from: Settings = { strategy: c.strategy, targetCpaMicros: c.targetCpaMicros };
  const changeKey = `bidding:${c.resourceName}:${to.strategy}`;
  const conditions = { from: from.strategy, conversions: Math.round(c.conversions / 10) * 10 };
  const refused = testRefusal(test, f.openTests, f.approvedMonthlyCents, f.healthcare, f.outcomesUnlike)
    ?? retryRefusal({ changeKey, hypothesis, conditions, learned: f.learned }, f.losses);
  if (refused) return no(refused);
  const windows = measurementWindows(f);
  const days = Math.max(windows.verdictDays, Math.ceil(MIN_ARM_CONVERSIONS / ((c.conversions / 30) * split)));
  if (days > TEST_MAX_DAYS) return no(`a test could not learn anything: it would take about ${days} days`);
  const day = (n: number) => new Date(f.now.getTime() + n * 86_400_000).toISOString().slice(0, 10);
  return { ok: true, experiment: {
    kind: "bid_experiment", campaignResourceName: c.resourceName, from, to, revert: { ...from }, splitPercent,
    startDate: day(1), endDate: day(1 + days), spendCapMicros: Math.round(c.dailyBudgetMicros * split * days),
    ceilingMicros: f.ceilingMicros, hypothesis, changeKey, conditions, windowBasis: windows.basis, test,
  } };
}

export interface ArmReading {
  armCostMicros: number; armConversions: number; controlCostMicros: number; controlConversions: number;
  trackingHealthy: boolean | null; overPace: boolean | null; today: string;
}
/** `stop` ends it early and puts nothing of the arm in place; `finish` is the end date reached. */
export function experimentStop(e: Experiment, r: ArmReading): { action: "continue" | "stop" | "finish"; why: string } {
  const stop = (why: string) => ({ action: "stop" as const, why });
  if (r.trackingHealthy !== true) return stop("conversion tracking is not confirmed healthy");
  if (r.overPace !== false) return stop("the month is over pace, or its pace could not be read");
  if (r.armCostMicros >= e.spendCapMicros) return stop("the spend cap is reached");
  if (r.armConversions === 0 && r.armCostMicros >= e.ceilingMicros * STOP_ZERO_AT_CEILINGS) return stop(`spent ${STOP_ZERO_AT_CEILINGS} ceilings with no conversion`);
  if (r.armConversions >= STOP_MIN_ARM_CONVERSIONS && r.controlConversions > 0
    && r.armCostMicros / r.armConversions > STOP_DEARER_THAN_CONTROL * (r.controlCostMicros / r.controlConversions)) return stop("clearly dearer per conversion than the old settings");
  return r.today >= e.endDate ? { action: "finish", why: "the end date is reached" } : { action: "continue", why: "inside its limits" };
}

/** What the platform reports for the arm against what was sent. Unread is not a match. */
export const experimentReadback = (e: Experiment, live: (Settings & { splitPercent: number; endDate: string }) | null): boolean =>
  !!live && live.strategy === e.to.strategy && live.targetCpaMicros === e.to.targetCpaMicros && live.splitPercent === e.splitPercent && live.endDate === e.endDate;

// ── Stored tests, the apply operation and its undo ──────────────────────────
export const BID_EXPERIMENT_TYPE = "bid_experiment";
/** The one switch for writing to the platform. Off: only the validate_only request is ever sent. */
export const EXPERIMENT_SEND = false;

/** Every finding type that can hold an open test. A step with no `test` changes nothing and holds no slot. */
export const TEST_TYPES = [BID_EXPERIMENT_TYPE, "ad_group_split", "audience"];

/** Tests running now, and earlier ones that did not win. THROWS on a failed read. */
export async function readTests(c: pg.Client, clientId: string): Promise<{ open: Test[]; losses: Loss[] }> {
  const { rows } = await c.query(
    `SELECT status, change_payload_json FROM ads_findings WHERE client_id = $1 AND finding_type = ANY($2::text[]) AND applied_at IS NOT NULL`,
    [clientId, TEST_TYPES]);
  const open: Test[] = [], losses: Loss[] = [];
  for (const r of rows as any[]) {
    const e = (JSON.parse(r.change_payload_json).body as Partial<Experiment>[])[0]!;
    if (!e.test) continue;
    if (r.status === "verifying" || r.status === "applied") open.push(e.test);
    // Nothing records what was learned yet, so a retry stays refused until a person writes it.
    else if (r.status === "lost") losses.push({ changeKey: e.changeKey!, hypothesis: e.hypothesis!, conditions: e.conditions!, learned: "" });
  }
  return { open, losses };
}

const liveStrategy = async (customer: any, rn: string): Promise<Settings | null> => {
  const l = await liveTarget(customer, rn);
  return l?.strategy && l.status === "ENABLED" ? { strategy: l.strategy, targetCpaMicros: l.field === "targetCpaMicros" ? l.value : null } : null;
};

export async function applyBidExperiment(ctx: OpCtx, body: unknown, send: boolean = EXPERIMENT_SEND): Promise<OpResult> {
  const facts = requireClient(ctx.facts);
  const [e] = items<Experiment>(body, 1, "bidding test");
  const x = e!;
  if (!facts.grants?.includes(BID_EXPERIMENT_TYPE)) refuse("bidding tests are not granted.");
  if (facts.healthcare !== false) refuse("this client is healthcare, or that is not recorded: no bidding tests.");
  if (facts.overPace !== false) refuse("the month is over pace, or its pace could not be read.");
  const rn = checkRn(x.campaignResourceName, ctx.customerId, "campaigns");
  const now = await liveStrategy(ctx.customer, rn);
  if (!now || now.strategy !== x.from.strategy || now.targetCpaMicros !== x.from.targetCpaMicros) refuse("the campaign no longer bids the way the test was worked out from.");
  const budget = Number((await ctx.customer.query(
    `SELECT campaign_budget.amount_micros FROM campaign WHERE campaign.resource_name = ${gaqlString(rn)}`))[0]?.campaign_budget?.amount_micros);
  if (!(budget > 0)) refuse("the campaign's budget could not be read.");
  const why = testRefusal({ ...x.test, monthlySpendCents: Math.floor((budget * 30.4 * x.splitPercent) / 1_000_000) },
    facts.openTests ?? null, facts.approvedMonthlyCents ?? null, facts.healthcare, facts.outcomesUnlike);
  if (why) refuse(`${why}.`);

  const experiment = {
    name: `Bidding test ${rn.split("/").pop()} ${x.startDate}`, suffix: "[bid test]", type: enums.ExperimentType.SEARCH_CUSTOM,
    status: enums.ExperimentStatus.SETUP, start_date: x.startDate, end_date: x.endDate,
  };
  if ((await ctx.customer.query(`SELECT experiment.resource_name FROM experiment WHERE experiment.name = ${gaqlString(experiment.name)} AND experiment.status != 'REMOVED'`)).length) {
    refuse("that bidding test already exists.");
  }
  await ctx.customer.experiments.create([experiment], { validate_only: true });
  ctx.say("  ✅ bidding test — validated");
  const out = emptyResult();
  if (!ctx.apply) return out;
  if (!send) refuse("sending a bidding test to the platform is not switched on.");
  const made: any = await ctx.customer.experiments.create([experiment]);
  const test = made?.results?.[0]?.resource_name;
  if (!test) refuse("the platform did not return the test.");
  const arms: any = await ctx.customer.experimentArms.create([
    { experiment: test, name: "current", control: true, campaigns: [rn], traffic_split: 100 - x.splitPercent },
    { experiment: test, name: "test", control: false, traffic_split: x.splitPercent },
  ], { response_content_type: enums.ResponseContentType.MUTABLE_RESOURCE });
  const draft = arms?.results?.[1]?.experiment_arm?.in_design_campaigns?.[0];
  out.priorValues = [{ kind: "bid_experiment", campaign: rn, resourceName: test, experiment: x }];
  out.rollback = [`bidding test: end ${test}; the campaign keeps ${x.revert.strategy}`];
  out.results = [{ op: "bidExperiment", detail: made }];
  // From here the test exists, so what was made is recorded even where a later step fails: it can then be ended.
  try {
    if (!draft) throw new Error("no draft campaign came back");
    await ctx.customer.campaigns.update([{ resource_name: draft, maximize_conversions: { target_cpa_micros: x.to.targetCpaMicros ?? 0 } }]);
    await ctx.customer.experiments.scheduleExperiment({ resource_name: test });
    const back = await liveStrategy(ctx.customer, draft);
    ctx.say(back?.strategy === x.to.strategy && back.targetCpaMicros === x.to.targetCpaMicros
      ? "     APPLIED and read back" : "     APPLIED, but the read-back did not confirm the test settings");
  } catch (err) {
    ctx.say(`     the test was created but not started: ${err instanceof Error ? err.message : err}. End it by hand or undo it.`);
  }
  return out;
}

/** Ends the test and promotes nothing, so the campaign keeps the settings it had. */
export async function undoBidExperiment(ctx: OpCtx, pv: Extract<PriorValue, { kind: "bid_experiment" }>): Promise<string | null> {
  const status = async () => enumName(enums.ExperimentStatus as unknown as Record<number, string>, (await ctx.customer.query(
    `SELECT experiment.resource_name, experiment.status FROM experiment WHERE experiment.resource_name = ${gaqlString(pv.resourceName)}`))[0]?.experiment?.status);
  const now = await status().catch(() => null);
  if (now === "PROMOTED" || now === "GRADUATED") return "the bidding test was applied by a person, so it was left as it is.";
  if (now === "HALTED" || now === "REMOVED") return null;
  if (now == null) return "the bidding test could not be read, so it was not ended. End it by hand.";
  if (!ctx.apply) return null;
  await ctx.customer.experiments.endExperiment({ experiment: pv.resourceName });
  return (await status().catch(() => null)) === "HALTED" ? null : "the end was sent but the read-back did not confirm it.";
}
