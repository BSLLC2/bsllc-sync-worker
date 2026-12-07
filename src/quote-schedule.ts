/**
 * Which part of a signed designer quote the signing invoice bills.
 *
 * Pure port of the app's shared/quote-payment-schedule.ts (parseScheduleInput,
 * resolveSchedule, paymentExtrasFromStateJson) and the deposit rule of
 * computeQuotePaymentPlan in shared/schema.ts (repo bsllc-account-health).
 * The worker cannot import app code; keep the rounding rules identical.
 */

export interface PlanLine { name: string; description: string | null; amount: number; itemId: string | null; monthly: boolean }
export interface DepositFields {
  depositType?: string | null; depositCents?: number | null; depositPercent?: number | null; paymentMonths?: number | null;
}
export interface ScheduleRow { label: string; percent?: number; amountCents?: number }
export interface ResolvedRow { label: string; amountCents: number }

export type SigningInvoicePlan =
  | { kind: "full"; amountCents: number }
  | { kind: "first-payment"; amountCents: number; label: string; index: 0; count: number; rows: ResolvedRow[]; oneTimeCents: number }
  | { kind: "hold"; reason: string };

const MAX_ROWS = 12;
const money = (cents: number) => `$${(cents / 100).toLocaleString("en-US", { minimumFractionDigits: cents % 100 ? 2 : 0, maximumFractionDigits: 2 })}`;
const toCents = (dollars: number) => Math.round(dollars * 100);

export function oneTimeTotalCents(lines: PlanLine[]): number {
  return lines.filter((l) => !l.monthly).reduce((s, l) => s + toCents(l.amount), 0);
}

/** Reads paymentSchedule out of state_json. `present` is true when the key holds a non-empty value. */
export function readSchedule(stateJson: string | null | undefined): { present: boolean; rows: ScheduleRow[] | null; problems: string[] } {
  let obj: Record<string, unknown> = {};
  try {
    const v = stateJson ? JSON.parse(stateJson) : {};
    if (v && typeof v === "object" && !Array.isArray(v)) obj = v as Record<string, unknown>;
  } catch { /* unreadable blob = no schedule, same as the app */ }
  const raw = obj.paymentSchedule;
  if (raw == null) return { present: false, rows: null, problems: [] };
  if (!Array.isArray(raw)) return { present: true, rows: null, problems: ["The payment schedule is not a list."] };
  if (raw.length === 0) return { present: false, rows: null, problems: [] };
  const problems: string[] = [];
  if (raw.length > MAX_ROWS) problems.push(`The schedule has more than ${MAX_ROWS} payments.`);
  const rows: ScheduleRow[] = [];
  raw.slice(0, MAX_ROWS).forEach((r, i) => {
    const n = i + 1;
    const last = i === Math.min(raw.length, MAX_ROWS) - 1;
    const rec = (r && typeof r === "object" ? r : {}) as Record<string, unknown>;
    const label = typeof rec.label === "string" ? rec.label.trim() : "";
    if (!label) problems.push(`Payment ${n} has no label.`);
    if (last) { rows.push({ label }); return; }
    const hasPct = rec.percent != null && rec.percent !== "";
    const hasAmt = rec.amountCents != null && rec.amountCents !== "";
    if (hasPct === hasAmt) { problems.push(`Payment ${n} needs either a percent or an amount, not both.`); rows.push({ label }); return; }
    if (hasPct) {
      const p = Number(rec.percent);
      if (!Number.isFinite(p) || p <= 0 || p >= 100) problems.push(`Payment ${n}'s percent is not between 0 and 100.`);
      rows.push({ label, percent: p });
    } else {
      const a = Number(rec.amountCents);
      if (!Number.isFinite(a) || a <= 0) problems.push(`Payment ${n}'s amount is not above zero.`);
      rows.push({ label, amountCents: a });
    }
  });
  if (rows.length < 2) problems.push("A schedule needs at least two payments.");
  return { present: true, rows: problems.length ? null : rows, problems };
}

/** Mirrors resolveSchedule: percent = round(oneTime*pct/100), fixed = round(amount), balance = remainder (> 0). */
export function resolveRows(rows: ScheduleRow[], oneTimeCents: number): { ok: true; rows: ResolvedRow[] } | { ok: false; reason: string } {
  const oneTime = Math.max(0, Math.round(oneTimeCents || 0));
  if (oneTime <= 0) return { ok: false, reason: "There is no one-time total to schedule." };
  const out: ResolvedRow[] = [];
  let used = 0;
  rows.forEach((r, i) => {
    if (i === rows.length - 1) return;
    const a = r.percent != null ? Math.round((oneTime * Number(r.percent)) / 100) : Math.max(0, Math.round(Number(r.amountCents) || 0));
    out.push({ label: r.label, amountCents: a }); used += a;
  });
  const balance = oneTime - used;
  if (balance <= 0) return { ok: false, reason: `The payments before the balance come to ${money(used)} against a one-time total of ${money(oneTime)}, so the balance would be ${money(balance)}.` };
  out.push({ label: rows[rows.length - 1]!.label, amountCents: balance });
  return { ok: true, rows: out };
}

/**
 * Legacy deposit rule (computeQuotePaymentPlan): deposit = percent of one-time
 * or deposit_cents, capped at the one-time total; instalments exist when
 * payment_months > 0 and balance after deposit > 0. Either means a plan.
 */
export function hasLegacyPlan(oneTimeCents: number, d: DepositFields): boolean {
  const oneTime = Math.max(0, Math.round(oneTimeCents || 0));
  const months = Math.max(0, Math.floor(Number(d.paymentMonths) || 0));
  const pct = Math.min(100, Math.max(0, Number(d.depositPercent) || 0));
  const raw = d.depositType === "percent" ? Math.round((oneTime * pct) / 100) : Math.max(0, Math.round(Number(d.depositCents) || 0));
  const deposit = Math.min(raw, oneTime);
  const balance = oneTime - deposit;
  return (deposit > 0 && balance > 0) || (months > 0 && balance > 0);
}

export function signingInvoicePlan(oneTimeLines: PlanLine[], stateJson: string | null | undefined, deposit: DepositFields): SigningInvoicePlan {
  const oneTime = oneTimeTotalCents(oneTimeLines);
  const sched = readSchedule(stateJson);
  if (sched.present) {
    if (!sched.rows) return { kind: "hold", reason: `Held: the payment schedule on this quote cannot be read (${sched.problems.join(" ")}) Fix it in the Quote Designer; nothing was invoiced.` };
    const res = resolveRows(sched.rows, oneTime);
    if (!res.ok) return { kind: "hold", reason: `Held: the payment schedule does not fit this quote. ${res.reason} Fix it in the Quote Designer; nothing was invoiced.` };
    return { kind: "first-payment", amountCents: res.rows[0]!.amountCents, label: res.rows[0]!.label, index: 0, count: res.rows.length, rows: res.rows, oneTimeCents: oneTime };
  }
  if (hasLegacyPlan(oneTime, deposit)) {
    return { kind: "hold", reason: "Held: this quote has a deposit or monthly instalment plan and the invoice job cannot bill the later payments. Invoice it by hand in QuickBooks; nothing was invoiced." };
  }
  return { kind: "full", amountCents: oneTime };
}

/** Invoice lines (dollars) for a plan; the caller applies withCcFee after. */
export function signingInvoiceLines(plan: SigningInvoicePlan, oneTimeLines: PlanLine[], quoteNumber: string | null): PlanLine[] {
  if (plan.kind !== "first-payment") return oneTimeLines;
  const prefix = `Payment 1 of ${plan.count}, ${plan.label}`;
  const match = oneTimeLines.filter((l) => toCents(l.amount) === plan.amountCents);
  if (match.length === 1) {
    const l = match[0]!;
    return [{ ...l, description: `${prefix}: ${l.description || l.name}` }];
  }
  const name = `${prefix} (quote ${quoteNumber ?? "n/a"}, ${money(plan.oneTimeCents)} total)`;
  return [{ name, description: name, amount: plan.amountCents / 100, itemId: oneTimeLines[0]?.itemId ?? null, monthly: false }];
}

/** "Next: $7,500 when you approve the name, ..." for the remaining rows. */
export function remainingScheduleMemo(plan: SigningInvoicePlan): string | null {
  if (plan.kind !== "first-payment" || plan.rows.length < 2) return null;
  return "Next: " + plan.rows.slice(1).map((r, i, a) => `${money(r.amountCents)} ${i === a.length - 1 && r.label ? `at ${r.label}` : r.label}`).join(", ") + ".";
}

/** Guard: the pre-fee invoice total must equal what the plan says to bill. */
export function lineTotalCents(lines: PlanLine[]): number {
  return lines.reduce((s, l) => s + toCents(l.amount), 0);
}
