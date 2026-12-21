/** Pure decision for card-fee-guard: what to do with one open invoice or recurring template. */
export type GuardAction = "skip-churned" | "none" | "turn-off-card" | "add-fee" | "report-missing-fee";

export interface GuardInput {
  kind: "invoice" | "template";
  /** Card payment is on. An unset flag falls back to the company default (on), so callers pass `flag !== false`. */
  cardOn: boolean;
  hasFeeLine: boolean;
  /** Latest accounting_setup_requests row says pays_by_card. */
  optedIn: boolean;
  churned: boolean;
}

export function decideCardFeeAction(i: GuardInput): GuardAction {
  if (i.churned) return "skip-churned";
  const opted = i.optedIn || i.hasFeeLine; // an invoice already carrying a fee line counts as opted in
  if (!opted) return i.cardOn ? "turn-off-card" : "none";
  if (i.hasFeeLine) return "none";
  if (i.kind === "template") return "add-fee";
  return i.cardOn ? "report-missing-fee" : "none";
}

/** A line is the card fee when its description mentions a processing fee or its item name mentions card processing. */
export function isFeeLine(l: { Description?: string; SalesItemLineDetail?: { ItemRef?: { name?: string } } }): boolean {
  return /processing fee/i.test(l.Description ?? "") || /card processing/i.test(l.SalesItemLineDetail?.ItemRef?.name ?? "");
}
