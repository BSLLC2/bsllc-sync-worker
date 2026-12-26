import { noiseBand, noiseBandLine } from "./outcome-record.js";
import { judgeBudgetIncrease, type LevelReading } from "./budget-outcome.js";

const usd = (cents: number) => `$${Math.round(cents / 100).toLocaleString()}`;

/**
 * Did it work?
 *
 * Judged on the metric the finding was ABOUT, not on a generic "did things get
 * better", because an account improving for unrelated reasons is not evidence
 * that our change did anything.
 *  - waste findings (negatives, dead keywords): spend on the entity should FALL
 *    without conversions falling with it.
 *  - budget findings: conversions should RISE.
 *
 * THE BAND IS `noiseBand()` (2026-09-23), not the flat tenth this used to
 * carry. A tenth of twelve conversions is one conversion, and a coin-flip
 * recorded as a win is worse than no record. `noiseBand` is the Poisson sizing
 * in `src/ads/outcome-record.ts` with the old tenth kept as a floor, so a busy
 * account reaches exactly the verdicts it always did and a small one stops
 * reporting noise as a result. The same function judges the change-feed pass,
 * which is what makes this one job rather than two.
 *
 * A before window holding less than one conversion has no denominator at all —
 * `ads.conversions` is a float — so the verdict is inconclusive and the note
 * says why rather than printing a percentage of nothing.
 *
 * SPEND IS NOT GIVEN A BAND. It is not a sample; it is what was spent. It
 * still gets no causal claim.
 */
const SPEND_MOVE_BAND = 0.10;

export function judge(
  findingType: string,
  before: Record<string, number>,
  after: Record<string, number>,
  predictedCents: number | null,
  cplCeilingCents: number | null = null,
  opts: { levels?: LevelReading[]; competing?: string | null } = {},
): { verdict: "won" | "lost" | "inconclusive"; observedCents: number | null; note: string } {
  const bCost = before.costMicros ?? 0;
  const aCost = after.costMicros ?? 0;
  const bConv = before.conversions ?? 0;
  const aConv = after.conversions ?? 0;
  const costDelta = bCost - aCost;                     // positive = we spent less
  const convDelta = aConv - bConv;                     // positive = more conversions
  const relCost = bCost > 0 ? costDelta / bCost : 0;
  const band = noiseBand(bConv);

  // ANOTHER CHANGE IN EITHER WINDOW: the result cannot be put down to ours.
  // Withheld, with the competing change named.
  if (opts.competing) {
    return {
      verdict: "inconclusive", observedCents: null,
      note: `Verdict withheld: ${opts.competing} Before and after both have to be free of other changes to credit this one.`,
    };
  }

  // Budget increases carry their own sample test, level by level.
  if (findingType === "budget_limited") {
    const l5: LevelReading = {
      level: "L5", label: "platform-reported conversions", before: bConv, after: aConv,
      costBeforeMicros: before.costMicros != null ? bCost : null,
      costAfterMicros: after.costMicros != null ? aCost : null, scope: "campaign",
    };
    const r = judgeBudgetIncrease([...(opts.levels ?? []), l5], cplCeilingCents, predictedCents);
    return { verdict: r.verdict, observedCents: r.verdict === "inconclusive" ? null : Math.round(convDelta * 100), note: r.note };
  }

  // R215: a pull-back keeps the month within the approved budget. It is not an experiment to win or lose.
  if (findingType === "budget_return") {
    return { verdict: "inconclusive", observedCents: null, note: "Lowered to stay within the approved monthly budget, so it is not judged as a test." };
  }

  // Nothing to divide by. Said as its own answer rather than folded into the
  // noise sentence, because "too small to measure" and "measured, no move" are
  // different facts about the account.
  if (band === null) {
    return {
      verdict: "inconclusive",
      observedCents: null,
      note: `This entity recorded ${bConv.toFixed(1)} conversions before the change, which is too few to compare anything against — no percentage is produced.`,
    };
  }
  const relConv = convDelta / bConv;
  const noise = noiseBandLine(bConv, band);

  // Waste-reduction findings.
  if (relCost > SPEND_MOVE_BAND && relConv >= -band) {
    return {
      verdict: "won", observedCents: Math.round(costDelta / 10_000),
      note: `Spend fell ${usd(Math.round(costDelta / 10_000))} (${(relCost * 100).toFixed(0)}%) with conversions holding (${bConv.toFixed(1)} → ${aConv.toFixed(1)}). Predicted ${predictedCents ? usd(predictedCents) : "no figure"}/mo. ${noise}`,
    };
  }
  if (relConv < -band) {
    return {
      verdict: "lost", observedCents: Math.round(costDelta / 10_000),
      note: `Conversions fell from ${bConv.toFixed(1)} to ${aConv.toFixed(1)}. The saving cost us business — this blocked traffic we wanted. Roll back and do not re-propose. ${noise}`,
    };
  }
  return { verdict: "inconclusive", observedCents: null, note: `Spend moved ${(relCost * 100).toFixed(0)}% and conversions ${(relConv * 100).toFixed(0)}%, which is inside the noise band. ${noise}` };
}

