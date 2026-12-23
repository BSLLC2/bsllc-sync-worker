/** OP bidTargets: apply, read back, undo, every refusal. Fake account.   npm run verify-ads-bid-targets */
import { applyChangeSet, rollbackChangeSet } from "./apply-ads-changes.js";
import { CID, NOW, rn, facts, fakeCustomer, ok, refused, finish, changeRow, type Fake } from "./verify-ads-ops-fake.js";
import type { OpsFacts } from "./ads/ops/common.js";

const C = rn("campaigns", "9");
const account = (over: { type?: number; system?: number | undefined; portfolio?: string; changes?: any[]; unreadable?: string[]; roas?: boolean } = {}) => fakeCustomer({
  campaign: [{ campaign: {
    resource_name: C, status: 2, bidding_strategy: over.portfolio, bidding_strategy_type: over.type ?? (over.roas ? 8 : 6),
    bidding_strategy_system_status: "system" in over ? over.system : 2,
    ...(over.roas ? { target_roas: { target_roas: 4 } } : { target_cpa: { target_cpa_micros: 50_000_000 } }),
  } }],
  change_event: over.changes ?? [],
}, over.unreadable ?? []);
const item = (to: number, over: Record<string, unknown> = {}) => ({ campaignResourceName: C, campaignName: "Search", field: "targetCpaMicros", from: 50_000_000, to, reason: "test", ...over });
const run = (f: Fake, body: unknown, over: Partial<OpsFacts> = {}, apply = true) =>
  applyChangeSet(f.customer, CID, { client: "t", bidTargets: body as any }, { apply, onLog: () => {}, facts: facts(over) });
const live = (f: Fake) => f.tables.campaign![0].campaign.target_cpa.target_cpa_micros;
const grant = (upTo: number) => ({ grantedBy: "owner", grantedAt: NOW.toISOString(), upTo });

async function main() {
  let f = account();
  ok("a dry run writes nothing", (await run(f, [item(45_000_000)], {}, false)).priorValues.length === 0 && f.writes.length === 0 && f.validated === 1);
  const out = await run(f, [item(45_000_000)]);
  ok("a tighter target applies and reads back", live(f) === 45_000_000 && out.log.some((l) => l.includes("read back")));
  await rollbackChangeSet(f.customer, out.priorValues, { apply: true, onLog: () => {} });
  ok("undo restores it", live(f) === 50_000_000);

  await refused("20% looser", f, () => run(f, [item(60_000_000)]), /needs permission/);
  await run(f, [item(60_000_000, { loosenPermission: grant(60_000_000) })]);
  ok("with permission it applies", live(f) === 60_000_000);
  f = account({ changes: [changeRow(C, "2026-12-05 10:00:00", ["target_cpa.target_cpa_micros"], { campaign: { target_cpa: { target_cpa_micros: 45_000_000 } } }, {})] });
  await refused("a second step past 20% of 29 days ago", f, () => run(f, [item(55_000_000)]), /needs permission/);
  const roas = account({ roas: true });
  await refused("a 20% lower target ROAS", roas, () => run(roas, [item(3.2, { field: "targetRoas", from: 4 })]), /needs permission/);
  const no = async (name: string, over: Parameters<typeof account>[0], to: number, want: RegExp) => {
    const x = account(over);
    await refused(name, x, () => run(x, [item(to)]), want);
  };
  await no("learning", { system: 4 }, 45_000_000, /learning period/);
  await no("learning state unread", { system: undefined }, 45_000_000, /state is unread/);
  await no("a shared strategy", { portfolio: rn("biddingStrategies", "1") }, 45_000_000, /shared strategy/);
  await no("manual bidding", { type: 3 }, 45_000_000, /no targetCpaMicros/);
  await no("loosening with unread history", { unreadable: ["change_event"] }, 55_000_000, /could not be established/);
  const MULTI = [["several strategies learning", 23], ["several statuses", 26], ["a status nobody knows", 99]] as const;
  for (const [name, system] of MULTI) await no(name, { system }, 45_000_000, /learning|bidding state/);
  const switched = changeRow(C, "2026-12-05 10:00:00", ["target_cpa.target_cpa_micros", "bidding_strategy_type"], { campaign: {} }, {});
  await no("an earlier target the history cannot give", { changes: [switched] }, 59_000_000, /could not be established/);
  const rec = (before: number, after: number) => [{ resourceName: C, field: "target_cpa_micros" as const, before, after, automation: true, at: "2026-10-01T00:00:00Z" }];
  f = account();
  await refused("monthly loosening that adds up to 20%", f, () => run(f, [item(55_000_000)], { applied: rec(45_000_000, 50_000_000) }), /needs permission/);
  await refused("unread applied changes", f, () => run(f, [item(55_000_000)], { applied: null }), /could not be read/);

  f = account();
  await refused("a stale starting target", f, () => run(f, [item(45_000_000, { from: 40_000_000 })]), /no longer the one/);
  finish("bid target");
}
main().catch((e) => { console.error(e); process.exit(1); });
