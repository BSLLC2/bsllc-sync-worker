// R207: the apply-time verdict on a budget raise that goes above the approved budget.
import type { BudgetRaiseConsent } from "./store.js";

/** Null = fine to apply; otherwise the reason to record. */
export function budgetConsentVerdict(afterMonthlyCents: number, approvedMonthlyCents: number, consent: BudgetRaiseConsent): string | null {
  if (!(afterMonthlyCents > approvedMonthlyCents)) return null;
  const usd = (n: number) => `$${(n / 100).toFixed(2)}`;
  const head = `this raise takes the account to about ${usd(afterMonthlyCents)} a month, above the ${usd(approvedMonthlyCents)} the client approved`;
  if (consent.clientCeilingCents != null && afterMonthlyCents > consent.clientCeilingCents) {
    return `${head}, and above the ${usd(consent.clientCeilingCents)} maximum the client set. Nothing was changed.`;
  }
  const l1 = consent.capPct != null ? Math.round(approvedMonthlyCents * (1 + Math.min(20, consent.capPct) / 100)) : null;
  if (l1 != null && afterMonthlyCents <= l1) return null;
  if (consent.auto) return null;
  if (l1 == null) {
    return `${head}, and the client has no standing consent to raise spend on record (none given, or withdrawn). Nothing was changed. Ask the client, or record their consent, then approve again.`;
  }
  return `${head} and past the ${usd(l1)} ceiling (${Math.min(20, consent.capPct as number)}% over approved) the client agreed to, with automatic raises off. Nothing was changed.`;
}

/** R207 (owner, 2026-12-21): the event the app writes when a budget change is approved with no person's Approve. */
export const AUTO_APPLY_EVENT = "auto_approved_under_consent";
export const AUTO_APPLY_MAX_AGE_HOURS = 24;
export const MAX_READ_AGE_HOURS = 48;

/**
 * The check at the moment of applying an automatic approval. Null = apply. The app ran every Approve gate and the
 * return tests when it approved; here the consent must still be on, the approval fresh and the account's numbers
 * under 48 hours old. Mirrors autoApplyRecheck in the app's shared/budget-consent.ts.
 */
export function autoApplyRecheck(f: { approvedAt: Date | null; lastGoodReadAt: Date | null; now: Date; layer: 1 | 2 | null; consent: BudgetRaiseConsent }): string | null {
  const hours = (d: Date) => (f.now.getTime() - d.getTime()) / 3_600_000;
  const layerOn = f.layer === 1 ? f.consent.capPct != null : f.layer === 2 ? f.consent.auto : false;
  if (!layerOn) return "applied with no person's Approve on the client's consent, which is off now. Nothing was changed.";
  if (!f.approvedAt || hours(f.approvedAt) > AUTO_APPLY_MAX_AGE_HOURS) return `the automatic approval is more than ${AUTO_APPLY_MAX_AGE_HOURS} hours old. Nothing was changed; the next run decides again.`;
  if (!f.lastGoodReadAt || hours(f.lastGoodReadAt) > MAX_READ_AGE_HOURS) return `the account's numbers are more than ${MAX_READ_AGE_HOURS / 24} days old, or could not be read. Nothing was changed.`;
  return null;
}
