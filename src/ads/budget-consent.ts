// R207: the apply-time verdict on a budget raise that goes above the approved budget.
export function budgetConsentVerdict(afterMonthlyCents: number, approvedMonthlyCents: number, capCents: number | null): string | null {
  if (!(afterMonthlyCents > approvedMonthlyCents)) return null;
  const usd = (n: number) => `$${(n / 100).toFixed(2)}`;
  if (capCents == null || !(capCents > 0)) {
    return `this raise takes the account to about ${usd(afterMonthlyCents)} a month, above the ${usd(approvedMonthlyCents)} the client approved, and the client has no standing consent to raise spend on record (none given, or withdrawn). Nothing was changed. Ask the client, or record their consent, then approve again.`;
  }
  if (afterMonthlyCents > approvedMonthlyCents + capCents) {
    return `this raise takes the account to about ${usd(afterMonthlyCents)} a month, above the ${usd(approvedMonthlyCents + capCents)} ceiling (approved ${usd(approvedMonthlyCents)} plus the ${usd(capCents)} cap the client agreed to). Nothing was changed.`;
  }
  return null;
}

