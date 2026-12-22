/**
 * What a budget increase is judged on. Pure.
 *
 * More conversions is what a bigger budget buys by construction, so volume
 * cannot be the test. The test is what the EXTRA spend cost per EXTRA outcome
 * (marginal acquisition cost = change in cost / change in outcomes), at the
 * highest outcome level the client has data for:
 *
 *   L1 contribution margin / closed revenue   (not read by the worker: always null here)
 *   L2 closed sales or admissions             (lead_attributions won)
 *   L3 qualified leads                        (counted leads, after the junk filter)
 *   L5 platform-reported conversions          (observation only; never a win)
 *
 * A "won" needs L1-L3, enough outcomes to read, outcomes up beyond the noise
 * band, and marginal cost at or under the cap: the client's cost-per-lead
 * ceiling at L3, otherwise the before-period average cost per outcome. L5 and
 * thin samples record what was seen and withhold the commercial verdict.
 */
import { noiseBand, noiseBandLine } from "./outcome-record.js";

export type OutcomeLevel = "L1" | "L2" | "L3" | "L5";

export interface LevelReading {
  level: OutcomeLevel;
  /** Plain name, for the note. */
  label: string;
  before: number;
  after: number;
  /** Spend over the same windows, at the scope the outcomes were counted at. */
  costBeforeMicros: number | null;
  costAfterMicros: number | null;
  /** "account" when outcomes cannot be split by campaign. */
  scope: "campaign" | "account";
}

/** Fewest outcomes in the before window at which a level can carry a verdict. */
export const MIN_BEFORE_OUTCOMES: Record<OutcomeLevel, number> = { L1: 5, L2: 5, L3: 10, L5: 0 };

export interface BudgetVerdict {
  verdict: "won" | "lost" | "inconclusive";
  level: OutcomeLevel;
  commercialVerdictWithheld: boolean;
  marginalCostCents: number | null;
  note: string;
}

const usd = (cents: number) => `$${Math.round(cents / 100).toLocaleString()}`;
const pctStr = (x: number) => `${(x * 100).toFixed(0)}%`;

const centsOf = (micros: number) => micros / 10_000;

export function judgeBudgetIncrease(
  levels: LevelReading[],
  cplCeilingCents: number | null,
  predictedCents: number | null,
): BudgetVerdict {
  const basisL5 = "Platform-reported conversions are not sales.";
  const usable = levels.filter((l) => l.level !== "L5"
    && l.before >= MIN_BEFORE_OUTCOMES[l.level] && noiseBand(l.before) !== null);
  const l5 = levels.find((l) => l.level === "L5") ?? null;
  const observation = (l: LevelReading | null) => {
    if (!l) return "No outcome figures were readable.";
    const cb = l.costBeforeMicros, ca = l.costAfterMicros;
    const cpb = cb != null && cb > 0 && l.before > 0 ? usd(centsOf(cb) / l.before) : "unknown";
    const cpa = ca != null && ca > 0 && l.after > 0 ? usd(centsOf(ca) / l.after) : "unknown";
    const marginal = marginalCents(l);
    return `Observed (${l.label}): ${l.before.toFixed(1)} before, ${l.after.toFixed(1)} after; cost ${cb != null ? usd(centsOf(cb)) : "unknown"} to ${ca != null ? usd(centsOf(ca)) : "unknown"}; cost each ${cpb} to ${cpa}; marginal cost ${marginal != null ? usd(marginal) : "unknown"}.`;
  };

  if (!usable.length) {
    const tooFew = levels.filter((l) => l.level !== "L5")
      .map((l) => `${l.label} (${l.before.toFixed(0)} before, needs ${MIN_BEFORE_OUTCOMES[l.level]})`);
    const why = tooFew.length
      ? `Too few ${tooFew.join("; ")} to judge the spend on.`
      : "No sales, admissions or qualified-lead counts were readable for this client.";
    return {
      verdict: "inconclusive", level: "L5", commercialVerdictWithheld: true,
      marginalCostCents: l5 ? marginalCents(l5) : null,
      note: `Commercial verdict withheld: ${why} ${basisL5} ${observation(l5)} Level used: L5 (observation only).`,
    };
  }

  const best = usable[0]!;                  // levels arrive highest first
  const band = noiseBand(best.before) as number;
  const rel = (best.after - best.before) / best.before;
  const noise = noiseBandLine(best.before, band);
  const marginal = marginalCents(best);
  const scopeNote = best.scope === "account" ? " Counted across the whole account, not this campaign alone." : "";
  const common = `Level used: ${best.level} (${best.label}).${scopeNote} ${observation(best)} ${noise}`;

  if (rel < -band) {
    return { verdict: "lost", level: best.level, commercialVerdictWithheld: false, marginalCostCents: marginal,
      note: `${best.label} fell ${pctStr(-rel)} after the budget increase (${best.before.toFixed(1)} to ${best.after.toFixed(1)}). ${common}` };
  }
  if (rel <= band) {
    return { verdict: "inconclusive", level: best.level, commercialVerdictWithheld: false, marginalCostCents: marginal,
      note: `${best.label} moved ${pctStr(Math.abs(rel))}, inside the noise band. ${common}` };
  }
  // Outcomes are up beyond noise. What did the extra ones cost?
  if (best.costBeforeMicros == null || best.costAfterMicros == null || best.costBeforeMicros <= 0) {
    return { verdict: "inconclusive", level: best.level, commercialVerdictWithheld: true, marginalCostCents: null,
      note: `Commercial verdict withheld: ${best.label} rose ${pctStr(rel)} but the spend for the same windows is unknown, so the cost of the extra outcomes cannot be worked out. ${common}` };
  }
  const avgBefore = centsOf(best.costBeforeMicros) / best.before;
  const cap = best.level === "L3" && cplCeilingCents != null ? cplCeilingCents : avgBefore;
  const capWords = best.level === "L3" && cplCeilingCents != null
    ? `the ${usd(cplCeilingCents)} cost-per-lead ceiling`
    : `the before-period average of ${usd(avgBefore)}`;
  // Spend flat or down while outcomes rose: the extra ones cost nothing extra.
  const marginalOk = marginal == null ? true : marginal <= cap;
  if (!marginalOk) {
    return { verdict: "lost", level: best.level, commercialVerdictWithheld: false, marginalCostCents: marginal,
      note: `${best.label} rose ${pctStr(rel)}, but each extra one cost ${usd(marginal as number)}, over ${capWords}. More volume at that price is not a win. ${common}` };
  }
  return { verdict: "won", level: best.level, commercialVerdictWithheld: false, marginalCostCents: marginal,
    note: `${best.label} rose ${pctStr(rel)} and each extra one cost ${marginal != null ? usd(marginal) : "nothing extra"}, within ${capWords}. Predicted ${predictedCents ? usd(predictedCents) : "no figure"}/mo. ${common}` };
}

/** Change in cost over change in outcomes. Null when outcomes did not rise
 *  (no "extra outcome" to price) or a cost is unknown. */
export function marginalCents(l: LevelReading): number | null {
  if (l.costBeforeMicros == null || l.costAfterMicros == null) return null;
  const dOut = l.after - l.before;
  if (dOut <= 0) return null;
  const dCost = centsOf(l.costAfterMicros - l.costBeforeMicros);
  return dCost <= 0 ? 0 : dCost / dOut;
}
