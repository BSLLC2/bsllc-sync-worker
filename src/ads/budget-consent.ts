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
