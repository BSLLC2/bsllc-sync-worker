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

/**
 * R214 (owner, 2026-12-23): a budget raise needs no permission while the month stays BELOW 20% over the
 * approved monthly budget; at 20% or more it does. The dashboard's rule is
 * shared/ads-autonomy/permission.ts. It is RESTATED here, not copied: that file imports the dashboard's
 * consent and return-facts modules. One difference: the automatic-raise conditions rest on confirmed
 * revenue this job does not read, so at 20% or more it asks only that the client's automatic-raise
 * consent is on (as before R214); the dashboard checks the conditions before it approves.
 */
export const PERMISSION_PCT = 20;

/** Each state is the client's column as stored. Null object = the record could not be read. */
export interface RaiseConsentState { raise: string | null; auto: string | null; clientCeilingCents: number | null }

/** Null = may apply; otherwise the reason to record. Google Ads raises only. */
export function raiseRefusal(resultingMonthlyCents: number, approvedMonthlyCents: number | null, consent: RaiseConsentState | null): string | null {
  const usd = (n: number) => `$${(n / 100).toFixed(2)}`;
  if (approvedMonthlyCents == null || !(approvedMonthlyCents > 0)) return "no approved monthly budget is recorded. Nothing was changed.";
  if (!consent) return "what the client agreed to could not be read. Nothing was changed.";
  const after = resultingMonthlyCents;
  const needs = after >= Math.round((approvedMonthlyCents * (100 + PERMISSION_PCT)) / 100);
  const head = `this raise takes the month to about ${usd(after)} against the ${usd(approvedMonthlyCents)} the client approved`;
  if (consent.clientCeilingCents != null && after > consent.clientCeilingCents) {
    return `${head}, above the ${usd(consent.clientCeilingCents)} maximum the client set. Nothing was changed.`;
  }
  const withdrawn = consent.raise === "withdrawn" || (consent.auto === "withdrawn" && (needs || consent.raise !== "on"));
  if (withdrawn && after > approvedMonthlyCents) return `${head}, and the client withdrew consent to spend above the approved budget. Nothing was changed.`;
  if (needs && consent.auto !== "on") return `${head}, ${PERMISSION_PCT}% or more over, which needs the client's permission. Nothing was changed.`;
  return null;
}
