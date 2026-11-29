/**
 * Pure guards for the Meta write path. No network, no secrets: the adapter
 * calls these, and src/verify-ads-meta-apply.ts drives them over invented data.
 */

/** A budget change may move the daily budget at most this far, either way. */
export const META_BUDGET_MAX_MOVE = 0.2;
/** Same dollar ceiling the Google path uses. */
export const META_BUDGET_MAX_RAISE_USD = 100;

/** Why a budget move is refused, or null when it is inside the rails. */
export function budgetMoveRefusal(priorMinor: number, nextMinor: number): string | null {
  if (!(priorMinor > 0)) return "no current daily budget to compare against";
  if (!(nextMinor > 0)) return "the new daily budget must be positive";
  const move = (nextMinor - priorMinor) / priorMinor;
  // Integer minor units: allow one unit of rounding so exactly 20% passes.
  if (Math.abs(nextMinor - priorMinor) > priorMinor * META_BUDGET_MAX_MOVE + 1) {
    return `moves the budget ${(move * 100).toFixed(1)}%, past the ±${META_BUDGET_MAX_MOVE * 100}% limit`;
  }
  if ((nextMinor - priorMinor) / 100 > META_BUDGET_MAX_RAISE_USD) return `raises it by more than $${META_BUDGET_MAX_RAISE_USD}/day`;
  return null;
}

export interface AdsetPauseItem { adsetId?: string; status?: string; reason?: string }

/** Only PAUSED is ever written. Activating is not a guarded change. */
export function adsetPauseRefusal(it: AdsetPauseItem): string | null {
  if (!it.adsetId || !/^\d+$/.test(String(it.adsetId))) return "Each ad set change needs a numeric adsetId.";
  if (it.status !== "PAUSED") return "Only pausing an ad set (status PAUSED) is a guarded change.";
  return null;
}
