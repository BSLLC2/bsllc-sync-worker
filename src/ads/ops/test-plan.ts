/**
 * How long a change is left before it is judged, and what small test answers a
 * question the evidence cannot yet answer. PURE.
 */
import { ZERO_CHANCE_MAX } from "../evidence-strength.js";

export interface Windows { earlyDays: number; verdictDays: number; salesCheckDays: number | null; basis: string }

/** Today's 14 and 28 where the delay is unknown; longer where the client's own record says so, never shorter. */
export function measurementWindows(d: { clickToLeadDays: number | null; leadToSaleDays: number | null }): Windows {
  const lead = d.clickToLeadDays;
  const earlyDays = lead == null ? 14 : Math.max(14, Math.ceil(lead) * 2);
  const verdictDays = lead == null ? 28 : Math.max(28, earlyDays + Math.ceil(lead));
  const salesCheckDays = d.leadToSaleDays == null ? null : verdictDays + Math.ceil(d.leadToSaleDays);
  const basis = (lead == null ? "click-to-lead delay not measured: the standard 14 and 28 days are used" : `measured click-to-lead delay of ${Math.ceil(lead)} days`)
    + (d.leadToSaleDays == null ? "; lead-to-sale delay not measured, so no sales check is set" : `; measured lead-to-sale delay of ${Math.ceil(d.leadToSaleDays)} days`);
  return { earlyDays, verdictDays, salesCheckDays, basis };
}

/** A small test may risk at most this share of the approved month. Ours. */
export const TEST_MAX_SHARE = 0.05;
export const TEST_MAX_DAYS = 90;

export type BoundedTest =
  | { canLearn: true; clicks: number; capMicros: number; days: number; endDate: string; success: string; basis: string }
  | { canLearn: false; why: string };

/** How many more clicks would answer "do these clicks ever convert?", what that costs and by when. */
export function boundedTest(f: {
  /** Conversions per click to hold it against. Null = not measurable. */
  rate: number | null;
  clicksSoFar: number; costSoFarMicros: number; windowDays: number;
  approvedMonthlyCents: number | null; now: Date; clickToLeadDays: number;
}): BoundedTest {
  const no = (why: string): BoundedTest => ({ canLearn: false, why: `A small test could not learn anything: ${why}.` });
  if (f.rate == null || !(f.rate > 0)) return no("there is no conversion rate to hold it against");
  if (!(f.clicksSoFar > 0) || !(f.costSoFarMicros > 0) || !(f.windowDays > 0)) return no("it has no clicks to project from");
  if (!f.approvedMonthlyCents) return no("no approved monthly budget is recorded to size it against");
  const needed = Math.ceil(Math.log(ZERO_CHANCE_MAX) / Math.log(1 - Math.min(f.rate, 0.99)));
  const clicks = Math.max(1, needed - f.clicksSoFar);
  const capMicros = Math.round(clicks * (f.costSoFarMicros / f.clicksSoFar));
  const limit = f.approvedMonthlyCents * 10_000 * TEST_MAX_SHARE;
  if (capMicros > limit) return no(`it needs about ${clicks} more clicks, more than ${TEST_MAX_SHARE * 100}% of the approved month`);
  const days = Math.ceil(clicks / (f.clicksSoFar / f.windowDays)) + Math.ceil(f.clickToLeadDays);
  if (days > TEST_MAX_DAYS) return no(`at this volume it would take about ${days} days`);
  return { canLearn: true, clicks, capMicros, days, endDate: new Date(f.now.getTime() + days * 86_400_000).toISOString().slice(0, 10),
    success: `A conversion within ${clicks} more clicks keeps it; none makes it waste.`,
    basis: `${needed} clicks with nothing happens by chance ${ZERO_CHANCE_MAX * 100}% of the time at this rate.` };
}
