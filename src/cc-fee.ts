export interface QuoteLine { name: string; description: string | null; amount: number; itemId: string | null; monthly: boolean }

/** Append a processing-fee line item (a % of the given lines' subtotal) when
 *  the client opted into paying by card — the rare exception, so this only
 *  ever adds a line, never touches the base pricing lines. Shared by the
 *  invoice push (import-qbo-invoices.ts) and card-fee-guard.ts. */
export function withCcFee(lines: QuoteLine[], accounting: { paysByCard: boolean; ccFeePct: number | null }): QuoteLine[] {
  if (!accounting.paysByCard || !accounting.ccFeePct) return lines;
  const subtotal = lines.reduce((s, l) => s + l.amount, 0);
  const fee = Math.round(subtotal * (accounting.ccFeePct / 100) * 100) / 100;
  if (fee <= 0) return lines;
  return [...lines, { name: `Credit card processing fee (${accounting.ccFeePct}%)`, description: null, amount: fee, itemId: null, monthly: false }];
}
