/**
 * Should a campaign's EXISTING cost target be tightened or loosened? PURE.
 * It never sets a first target or switches strategy; both are answered
 * `needs_decision` (the audit's `bid_target_absent` row carries that).
 * `applyBidTargets` re-checks the 20%, stacked and over-pace rules live.
 */
import { gapAgainstNoise, TARGET_MIN_CONVERSIONS } from "../evidence-strength.js";

export const TARGET_STEP = 0.1;
/** Share of searches lost to ad rank from which a target is called too tight. Ours. */
export const RANK_LOST_TO_LOOSEN = 0.2;
/** A target is never tightened below this share of the ceiling: past it volume stops. Ours. */
export const TARGET_FLOOR_SHARE = 0.7;

export interface BidDecisionFacts {
  /** Null = not reported. */
  strategy: string | null;
  portfolio: boolean;
  targetCpaMicros: number | null;
  conversions: number;
  costMicros: number;
  ceilingMicros: number | null;
  rankLostShare: number | null;
  overPace: boolean | null;
  /** Conversions of unlike kinds: their cost is not judged. */
  outcomesUnlike?: boolean;
}
export interface BidDecision { action: "tighten" | "loosen" | "hold" | "needs_decision"; to: number | null; reason: string }

const cents = (micros: number) => Math.round(micros / 10_000) * 10_000;
const usd = (micros: number) => `$${(micros / 1e6).toFixed(2)}`;

export function decideBidTarget(f: BidDecisionFacts): BidDecision {
  const out = (action: BidDecision["action"], reason: string, to: number | null = null): BidDecision => ({ action, to, reason });
  if (f.outcomesUnlike) return out("hold", "its results are of unlike kinds, so cost per conversion is not judged");
  if (f.strategy !== "MAXIMIZE_CONVERSIONS" && f.strategy !== "TARGET_CPA") return out("hold", f.strategy ? "not on cost-per-conversion bidding" : "the bidding strategy was not reported");
  if (f.portfolio) return out("hold", "it bids through a shared strategy");
  if (!f.targetCpaMicros) return out("needs_decision", "no target is set, and a first target is a person's decision");
  if (f.ceilingMicros == null || !(f.ceilingMicros > 0)) return out("hold", "no cost-per-lead ceiling is recorded");
  if (!(f.conversions >= TARGET_MIN_CONVERSIONS)) return out("hold", `not enough data: ${f.conversions} of ${TARGET_MIN_CONVERSIONS} conversions in 30 days`);
  const cpa = f.costMicros / f.conversions;
  const target = f.targetCpaMicros;
  const gap = gapAgainstNoise({ costPerConversionCents: cpa / 10_000, targetCents: f.ceilingMicros / 10_000, conversions: f.conversions })!;
  if (cpa > f.ceilingMicros) {
    if (gap.withinNoise) return out("hold", "over the ceiling, but inside what chance alone moves at this volume");
    // Above the ceiling it comes down to it at most; at or under it, one step, not below the floor.
    const to = cents(Math.max(target * (1 - TARGET_STEP), target > f.ceilingMicros ? f.ceilingMicros : f.ceilingMicros * TARGET_FLOOR_SHARE));
    return to < target ? out("tighten", `cost per conversion ${usd(cpa)} is over the ${usd(f.ceilingMicros)} ceiling`, to)
      : out("hold", "the target is already as tight as it goes");
  }
  if (-gap.gapShare <= gap.bandShare) return out("hold", "cost per conversion is within chance of the ceiling");
  if (!(f.rankLostShare != null && f.rankLostShare >= RANK_LOST_TO_LOOSEN)) return out("hold", "not losing enough searches to ad rank to justify a looser target");
  if (target >= f.ceilingMicros) return out("hold", "the target is already at the ceiling");
  if (f.overPace !== false) return out("hold", f.overPace ? "the month is on pace to pass the approved budget" : "the month's pace could not be read");
  return out("loosen", `cost per conversion ${usd(cpa)} is well under the ${usd(f.ceilingMicros)} ceiling and searches are lost to ad rank`,
    cents(Math.min(f.ceilingMicros, target * (1 + TARGET_STEP))));
}
