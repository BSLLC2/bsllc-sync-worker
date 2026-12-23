/** The apply-time 20% rule on budget raises. Invented data, no database, no account.   npm run verify-ads-budget-raise */
import { googleRaiseRefusal } from "./ads/budget-position.js";

let failures = 0;
function ok(name: string, cond: boolean, detail = "") {
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${cond ? "" : ` :: ${detail}`}`);
  if (!cond) failures++;
}

/** Approved $3,000, so 20% over is $3,600. One budget at $100/day. */
function world(o: { client?: object | null; approved?: number | null; scan?: object; pending?: unknown[]; spentMicros?: number; live?: number; months?: number[] } = {}) {
  const c = { query: async (q: string) => ({ rows:
    /client_targets/.test(q) ? (o.months ? o.months.filter((v) => !/ad_budget_cents > 0/.test(q) || v > 0).slice(0, 1).map((v) => ({ ad_budget_cents: v })) : o.approved === null ? [] : [{ ad_budget_cents: o.approved ?? 300_000 }])
    : /ads_daily_scans/.test(q) ? [o.scan ?? { covered_from: "2026-10-01", covered_to: "2026-12-22" }]
    : /ads_daily_metrics/.test(q) ? [{ account_id: "1", micros: o.spentMicros ?? 1_000_000_000 }]
    : /FROM ads_findings/.test(q) ? (o.pending ?? []).map((p) => ({ change_payload_json: JSON.stringify(p) }))
    : o.client === null ? [] : [o.client ?? {}] }) } as any;
  const customer = { query: async () => [{ campaign_budget: { resource_name: "b", amount_micros: o.live ?? 100_000_000 } }] };
  return { c, customer };
}
const move = (from: number, to: number) => [{ campaign: "Search", fromDailyMicros: from, newDailyUsd: to / 1e6 }];
const run = (w: ReturnType<typeof world>, body: unknown, now = "2026-12-23T12:00:00Z") =>
  googleRaiseRefusal(w.c, { findingId: "f", clientId: "c", accountId: "1", body, customerFor: async () => w.customer, now: new Date(now) });
// Run rate is daily x 30.4, so these daily figures land the month on $3,597 and $3,600.
const UNDER = 118_322_368, AT = 118_421_053;

async function main() {
  ok("119.9% with no consent on record applies", (await run(world(), move(100_000_000, UNDER))) === null);
  ok("exactly 120% needs permission", /needs the client's permission/.test((await run(world(), move(100_000_000, AT))) ?? ""));
  ok("120% with automatic raises on applies", (await run(world({ client: { budget_raise_auto: "on" } }), move(100_000_000, AT))) === null);
  ok("a 10% consent does not lower the line", (await run(world({ client: { budget_raise_consent: "on" } }), move(100_000_000, UNDER))) === null);
  ok("over the client's maximum refuses", /maximum the client set/.test((await run(world({ client: { budget_raise_auto: "on", budget_raise_client_ceiling_cents: 320_000 } }), move(100_000_000, 110_000_000))) ?? ""));
  ok("withdrawn consent refuses above approved", /withdrew/.test((await run(world({ client: { budget_raise_consent: "withdrawn" } }), move(100_000_000, 110_000_000))) ?? ""));
  ok("spend so far plus committed counts, not only the run rate", /permission/.test((await run(world({ spentMicros: 2_600_000_000 }), move(100_000_000, 115_000_000))) ?? ""));
  ok("no approved budget refuses", /no approved monthly budget/.test((await run(world({ approved: null }), move(100_000_000, 110_000_000))) ?? ""));
  for (const [name, w] of [
    ["spend", world({ scan: { covered_from: "2026-12-05", covered_to: "2026-12-22" } })],
    ["a pending change", world({ pending: [{ op: "budgets", body: [{ campaign: "x" }] }] })],
  ] as const) ok(`unread ${name} refuses`, /could not read/.test((await run(w, move(100_000_000, 110_000_000))) ?? ""));
  const dark = world();
  dark.customer.query = async () => { throw new Error("down"); };
  ok("unread live budgets refuse", /could not read the live budgets/.test((await run(dark, move(100_000_000, 110_000_000))) ?? ""));
  ok("an unread client row refuses", /could not be read/.test((await run(world({ client: null }), move(100_000_000, 110_000_000))) ?? ""));
  ok("the first of the month refuses", /could not read/.test((await run(world(), move(100_000_000, 110_000_000), "2026-12-01T12:00:00Z")) ?? ""));
  ok("a newer zero budget is not skipped for an older one", /no approved monthly budget/.test((await run(world({ months: [0, 300_000] }), move(100_000_000, 110_000_000))) ?? ""));
  const mixed = [...move(100_000_000, AT), ...move(50_000_000, 20_000_000)];
  ok("a cut in the same finding does not hide a raise", /permission/.test((await run(world(), mixed)) ?? ""));
  ok("nor in a pending one", /permission/.test((await run(world({ pending: [{ op: "budgets", body: [...move(100_000_000, 112_000_000), ...move(50_000_000, 20_000_000)] }] }), move(100_000_000, 112_000_000))) ?? ""));
  ok("a reduction is never refused", (await run(world({ approved: null }), move(100_000_000, 80_000_000))) === null);

  // Two raises in one run, +$12/day each on $100: one fits, both do not.
  const body = move(100_000_000, 112_000_000);
  const first = await run(world({ pending: [{ op: "budgets", body }] }), body);
  ok("two raises: the first is held while the second is still approved", /permission/.test(first ?? ""), String(first));
  ok("two raises: the second then fits alone", (await run(world(), body)) === null);
  const after = await run(world({ live: 112_000_000 }), move(112_000_000, 124_000_000));
  ok("two raises: once one has applied, the next is measured on the approved budget, not on it", /permission/.test(after ?? ""), String(after));

  if (failures) process.exit(1);
  console.log("\nAll checks passed.");
}
main().catch((e) => { console.error(e); process.exit(1); });
