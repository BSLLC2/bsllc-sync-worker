/** The apply-time 20% rule on budget raises. Invented data, no database, no account.   npm run verify-ads-budget-raise */
import { googleRaiseRefusal } from "./ads/budget-position.js";
import { applyChangeSet, rollbackChangeSet } from "./apply-ads-changes.js";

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

  // ── A move: both written together, or neither ─────────────────────────
  /** `spend` = what A spends a day, over `days` of the window; null = that read fails. */
  const account = (over: { shared?: boolean; fail?: boolean; spend?: number | null; days?: number } = {}) => {
    const held: Record<string, number> = { A: 100_000_000, B: 50_000_000 };
    const writes: { resource_name: string; amount_micros: number }[][] = [];
    return { held, writes, api: {
      query: async (q: string) => {
        if (/customer\.time_zone/.test(q)) return [{ customer: { time_zone: "UTC" } }];
        if (/segments\.date/.test(q)) {
          if (over.spend === null) throw new Error("down");
          const days = over.days ?? 30;
          return Array.from({ length: days }, (_, n) => ({ campaign: { id: "A" }, segments: { date: `2026-11-${String(n + 1).padStart(2, "0")}` }, metrics: { cost_micros: (over.spend ?? 99_000_000) * 30 / days } }));
        }
        const id = /campaign\.name = '(\w)'/.exec(q)?.[1] ?? /resource_name = '(\w)'/.exec(q)?.[1]!;
        return [{ campaign: { id, name: id }, campaign_budget: { resource_name: id, amount_micros: held[id], explicitly_shared: over.shared ?? false } }];
      },
      campaignBudgets: { update: async (p: { resource_name: string; amount_micros: number }[], o?: { validate_only?: boolean }) => {
        if (o?.validate_only) return {};
        if (over.fail) throw new Error("mutate failed");
        writes.push(p);
        for (const x of p) held[x.resource_name] = x.amount_micros;
        return {};
      } },
    } };
  };
  const item = (campaign: string, from: number, to: number) => ({ campaign, fromDailyMicros: from, newDailyUsd: to / 1e6, reason: "r" });
  const pair = [item("A", 100_000_000, 90_000_000), item("B", 50_000_000, 59_000_000)];
  const apply = (w: ReturnType<typeof account>, budgets: ReturnType<typeof item>[]) => applyChangeSet(w.api, "1", { client: "t", budgets }, { apply: true, onLog: () => {} });
  const w = account();
  const out = await apply(w, pair);
  ok("a move is one call with the reduction first", w.writes.length === 1 && w.writes[0]!.map((x) => x.resource_name).join() === "A,B");
  ok("and is read back", out.log.some((l) => l.includes("APPLIED and read back")));
  await rollbackChangeSet(w.api, out.priorValues, { apply: true, onLog: () => {} });
  ok("undo takes the raise back first and restores both", w.writes[1]![0]!.resource_name === "B" && w.held.A === 100_000_000 && w.held.B === 50_000_000);
  const refusedMove = async (name: string, x: ReturnType<typeof account>, budgets: ReturnType<typeof item>[]) => {
    const threw = await apply(x, budgets).then(() => false, () => true);
    ok(`move refused, nothing written: ${name}`, threw && x.writes.length === 0);
  };
  await refusedMove("the total would rise", account(), [item("A", 100_000_000, 95_000_000), item("B", 50_000_000, 59_000_000)]);
  await refusedMove("a shared budget", account({ shared: true }), pair);
  await refusedMove("a budget that moved since", account(), [item("A", 120_000_000, 110_000_000), item("B", 50_000_000, 59_000_000)]);
  await refusedMove("over 15% off the donor", account(), [item("A", 100_000_000, 80_000_000), item("B", 50_000_000, 59_000_000)]);
  await refusedMove("20% on the receiver", account(), [item("A", 100_000_000, 90_000_000), item("B", 50_000_000, 60_000_000)]);
  await refusedMove("a third item", account(), [...pair, item("B", 50_000_000, 51_000_000)]);
  await refusedMove("a failed write", account({ fail: true }), pair);
  await refusedMove("a donor that does not spend what it lost", account({ spend: 85_000_000 }), pair);
  await refusedMove("a raise over the real reduction", account({ spend: 98_000_000 }), pair);
  await refusedMove("thin spend days", account({ days: 13 }), pair);
  await refusedMove("unread spend", account({ spend: null }), pair);

  // ── The month check: only a move proved live adds nothing ─────────────
  // $127/day against $100 a day approved: already 27% over.
  const month = async (body: unknown, live: ReturnType<typeof account>) => {
    const over = world({ approved: 304_000, spentMicros: 2_800_000_000 });
    return googleRaiseRefusal(over.c, { findingId: "f", clientId: "c", accountId: "1", body, now: new Date("2026-12-23T12:00:00Z"),
      customerFor: async () => ({ query: async (q: string) => (/campaign\.status = 'ENABLED'$/.test(q.trim()) && !/campaign\.name|segments/.test(q)
        ? [{ campaign_budget: { resource_name: "b", amount_micros: 127_000_000 } }] : live.api.query(q)) }) });
  };
  ok("27% over: a verified move applies", (await month(pair, account())) === null);
  ok("27% over: a move the donor's spend does not cover is refused", /permission/.test((await month(pair, account({ spend: 85_000_000 }))) ?? ""));
  ok("27% over: a move whose spend cannot be read is refused", /permission/.test((await month(pair, account({ spend: null }))) ?? ""));
  ok("27% over: a plain raise is refused", /permission/.test((await month([pair[1]], account())) ?? ""));

  if (failures) process.exit(1);
  console.log("\nAll checks passed.");
}
main().catch((e) => { console.error(e); process.exit(1); });
