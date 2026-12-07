// Run: npx tsx src/quote-schedule.test.ts
import assert from "node:assert/strict";
import { signingInvoicePlan, signingInvoiceLines, oneTimeTotalCents, remainingScheduleMemo, lineTotalCents, type PlanLine } from "./quote-schedule.js";

const L = (name: string, dollars: number, monthly = false): PlanLine => ({ name, description: null, amount: dollars, itemId: "9", monthly });
const none = {};
const sched = (rows: unknown[]) => JSON.stringify({ paymentSchedule: rows });

// HighTec Q-1021
const hightec = [L("Purpose and Position", 4000), L("Name", 9000), L("Logo", 12000)];
const hs = sched([
  { label: "At signing", amountCents: 400000 }, { label: "When you approve the name", amountCents: 750000 },
  { label: "When you pick the logo direction", amountCents: 675000 }, { label: "Delivery" },
]);
assert.equal(oneTimeTotalCents(hightec), 2500000);
const p = signingInvoicePlan(hightec, hs, none);
assert.equal(p.kind, "first-payment");
if (p.kind === "first-payment") {
  assert.equal(p.amountCents, 400000); assert.equal(p.count, 4);
  const lines = signingInvoiceLines(p, hightec, "Q-1021");
  assert.equal(lines.length, 1); assert.equal(lines[0]!.name, "Purpose and Position");
  assert.ok(lines[0]!.description!.startsWith("Payment 1 of 4, At signing: "));
  assert.equal(lineTotalCents(lines), p.amountCents);
  assert.equal(p.rows[3]!.amountCents, 2500000 - 400000 - 750000 - 675000);
  assert.ok(remainingScheduleMemo(p)!.startsWith("Next: $7,500 When you approve the name"));
}

// Percent schedule: 40% of 14,000 = 5,600; no single matching line -> one combined line
const pl = [L("A", 8000), L("B", 6000)];
const pp = signingInvoicePlan(pl, sched([{ label: "Deposit", percent: 40 }, { label: "Delivery" }]), none);
assert.equal(pp.kind, "first-payment");
if (pp.kind === "first-payment") {
  assert.equal(pp.amountCents, 560000);
  const lines = signingInvoiceLines(pp, pl, "Q-1");
  assert.equal(lines.length, 1); assert.equal(lineTotalCents(lines), 560000);
  assert.ok(lines[0]!.name.startsWith("Payment 1 of 2, Deposit (quote Q-1, $14,000 total)"));
}

// Invalid: rows exceed total
assert.equal(signingInvoicePlan(pl, sched([{ label: "a", amountCents: 1500000 }, { label: "b" }]), none).kind, "hold");
// Unparseable shapes
assert.equal(signingInvoicePlan(pl, sched([{ label: "a" }, { label: "b" }]), none).kind, "hold");
assert.equal(signingInvoicePlan(pl, JSON.stringify({ paymentSchedule: "x" }), none).kind, "hold");

// No schedule, no deposit -> full; unreadable/empty state_json too
const f = signingInvoicePlan(pl, null, none);
assert.deepEqual(f, { kind: "full", amountCents: 1400000 });
assert.equal(signingInvoicePlan(pl, "not json", none).kind, "full");
assert.equal(signingInvoicePlan(pl, sched([]), none).kind, "full");

// Legacy deposit / instalments -> hold
assert.equal(signingInvoicePlan(pl, null, { depositType: "fixed", depositCents: 100000 }).kind, "hold");
assert.equal(signingInvoicePlan(pl, null, { depositType: "percent", depositPercent: 50 }).kind, "hold");
assert.equal(signingInvoicePlan(pl, null, { paymentMonths: 3 }).kind, "hold");
// Deposit covering the whole total is just a full bill
assert.equal(signingInvoicePlan(pl, null, { depositType: "fixed", depositCents: 1400000 }).kind, "full");

// Monthly lines excluded
const mixed = [L("Build", 5000), L("Retainer", 2000, true)];
assert.equal(oneTimeTotalCents(mixed), 500000);

console.log("quote-schedule tests passed");
