/** OP keywordBids: apply, read back, undo, every refusal. Fake account.   npm run verify-ads-keyword-bids */
import { applyChangeSet, rollbackChangeSet } from "./apply-ads-changes.js";
import { operationKey } from "./ads/autonomy/store.js";
import { guardApprovedBatch } from "./ads/apply-guards.js";
import { CID, NOW, rn, facts, fakeCustomer, ok, refused, finish, changeRow, type Fake } from "./verify-ads-ops-fake.js";
import type { OpsFacts } from "./ads/ops/common.js";

const KW = rn("adGroupCriteria", "55~7");
const AG = rn("adGroups", "55");
const account = (over: { own?: number; strategy?: number; changes?: any[]; unreadable?: string[] } = {}) => fakeCustomer({
  ad_group_criterion: [{
    ad_group_criterion: { resource_name: KW, keyword: { text: "roof repair" }, status: 2, negative: false, cpc_bid_micros: over.own ?? 1_000_000 },
    ad_group: { resource_name: AG, status: 2, cpc_bid_micros: 800_000 }, campaign: { status: 2, bidding_strategy_type: over.strategy ?? 3 },
  }],
  change_event: over.changes ?? [],
}, over.unreadable ?? []);
const item = (newBidMicros: number, over: Record<string, unknown> = {}) => ({ resourceName: KW, keyword: "roof repair", fromBidMicros: 1_000_000, newBidMicros, reason: "test", ...over });
const run = (f: Fake, body: unknown, over: Partial<OpsFacts> = {}, apply = true) =>
  applyChangeSet(f.customer, CID, { client: "t", keywordBids: body as any }, { apply, onLog: () => {}, facts: facts(over) });
const undo = (f: Fake, pv: any) => rollbackChangeSet(f.customer, pv, { apply: true, onLog: () => {} });
const live = (f: Fake) => f.tables.ad_group_criterion![0].ad_group_criterion.cpc_bid_micros;
const grant = (upTo: number, over: Record<string, unknown> = {}) => ({ grantedBy: "owner", grantedAt: NOW.toISOString(), upTo, ...over });
const bidChange = (from: number, to: number, client = "6") => changeRow(KW, "2026-12-01 10:00:00", ["cpc_bid_micros"], { ad_group_criterion: { cpc_bid_micros: from } }, { ad_group_criterion: { cpc_bid_micros: to } }, client);

async function main() {
  let f = account();
  ok("a dry run writes nothing", (await run(f, [item(1_100_000)], {}, false)).priorValues.length === 0 && f.writes.length === 0 && f.validated === 1);
  const out = await run(f, [item(1_100_000)]);
  ok("a 10% raise applies and reads back", live(f) === 1_100_000 && out.log.some((l) => l.includes("read back")));
  const back = await undo(f, out.priorValues);
  ok("undo restores the bid", live(f) === 1_000_000 && back.manual.length === 0);

  f = account({ own: 0 });
  const inherited = await run(f, [item(880_000, { fromBidMicros: 800_000 })]);
  await undo(f, inherited.priorValues);
  ok("undo of an inherited bid clears the keyword's own bid", !live(f));

  f = account();
  const moved = await run(f, [item(1_100_000)]);
  f.tables.ad_group_criterion![0].ad_group_criterion.cpc_bid_micros = 1_500_000;
  const kept = await undo(f, moved.priorValues);
  ok("undo leaves a bid somebody changed since", live(f) === 1_500_000 && kept.manual.length === 1);

  f = account({ changes: [bidChange(0, 1_000_000)] });
  await refused("an earlier bid the history cannot give", f, () => run(f, [item(1_100_000)]), /could not be established/);
  const lowered = changeRow(AG, "2026-12-20 10:00:00", ["cpc_bid_micros"], { ad_group: { cpc_bid_micros: 1_000_000 } }, { ad_group: { cpc_bid_micros: 800_000 } }, "2");
  f = account({ own: 0, changes: [lowered] });
  await refused("automation over a bid a person lowered on the ad group", f, () => run(f, [item(900_000, { fromBidMicros: 800_000 })], { automation: true }), /a person changed/);

  const rec = (before: number, after: number, at: string, automation = true) => ({ resourceName: KW, field: "cpc_bid_micros" as const, before, after, automation, at });
  f = account();
  await refused("monthly raises that add up to 20%", f, () => run(f, [item(1_150_000)], { applied: [rec(870_000, 1_000_000, "2026-10-01T00:00:00Z")] }), /needs permission/);
  await refused("unread applied changes", f, () => run(f, [item(1_100_000)], { applied: null }), /could not be read/);
  await run(f, [item(1_150_000)], { applied: [rec(870_000, 950_000, "2026-09-01T00:00:00Z"), rec(950_000, 1_000_000, "2026-10-01T00:00:00Z", false)] });
  ok("a person's approval starts the count again", live(f) === 1_150_000);
  f = account();
  await run(f, [item(1_150_000)], { applied: [rec(870_000, 1_000_000, "2026-09-01T00:00:00Z")], personSets: [{ resourceName: KW, field: "cpc_bid_micros", at: "2026-10-05T00:00:00Z" }] });
  ok("so does a person setting the bid", live(f) === 1_150_000);
  f = account();
  const marked = await run(f, [item(1_100_000)]);
  ok("the record keeps the effective bid before", (marked.priorValues[0] as any).priorEffectiveMicros === 1_000_000);
  await undo(f, marked.priorValues);
  ok("an undo run twice reports restored, not left alone", (await undo(f, marked.priorValues)).manual.length === 0);

  f = account();
  await refused("20% up without permission", f, () => run(f, [item(1_200_000)]), /needs permission/);
  await refused("an approver's own permission", f, () => run(f, [item(1_300_000, { increasePermission: grant(1_300_000, { grantedBy: "automation:bot" }) })]), /needs permission/);
  await refused("permission for a smaller figure", f, () => run(f, [item(1_300_000, { increasePermission: grant(1_250_000) })]), /needs permission/);
  await refused("old permission", f, () => run(f, [item(1_300_000, { increasePermission: grant(1_300_000, { grantedAt: "2026-11-01T00:00:00Z" }) })]), /needs permission/);
  await refused("more than 2x even with permission", f, () => run(f, [item(2_100_000, { increasePermission: grant(2_100_000) })]), /2x/);
  await run(f, [item(1_300_000, { increasePermission: grant(1_300_000) })]);
  ok("with permission the raise applies", live(f) === 1_300_000);

  f = account({ changes: [bidChange(900_000, 1_000_000)] });
  await refused("a second step that compounds past 20%", f, () => run(f, [item(1_100_000)]), /needs permission/);
  f = account({ unreadable: ["change_event"] });
  await refused("a raise with unread history", f, () => run(f, [item(1_050_000)]), /could not be established/);
  await run(f, [item(900_000)]);
  ok("a decrease does not need the history", live(f) === 900_000);
  f = account({ changes: [bidChange(900_000, 1_000_000, "2")] });
  await refused("automation over a person's bid", f, () => run(f, [item(950_000)], { automation: true }), /a person changed/);
  f = account({ strategy: 10 });
  await refused("automated bidding", f, () => run(f, [item(1_100_000)]), /bids automatically/);
  f = account();
  await refused("a stale starting bid", f, () => run(f, [item(1_100_000, { fromBidMicros: 900_000 })]), /no longer the one/);
  await refused("a churned client", f, () => run(f, [item(1_100_000)], { clientStatus: "churned" }), /churned/);
  await refused("no records supplied", f, () => applyChangeSet(f.customer, CID, { client: "t", keywordBids: [item(1_100_000)] }, { apply: true, onLog: () => {} }), /not supplied/);
  await refused("another account's keyword", f, () => run(f, [item(1_100_000, { resourceName: "customers/1/adGroupCriteria/55~7" })]), /not a adGroupCriteria resource/);
  await refused("one bad item refuses the batch", f, () => run(f, [item(1_100_000), item(1_100_000)]), /twice/);

  ok("the payload names the permission", operationKey({ op: "keywordBids", body: [] }) === "keyword_bid");
  ok("evidence cannot relabel it", operationKey({ op: "keywordBids", body: [] }, JSON.stringify({ operation: "exact_negative" })) === "unregistered");
  ok("nor borrow the label", operationKey({ op: "budgets", body: [] }, JSON.stringify({ operation: "keyword_bid" })) === "unregistered");
  const g = guardApprovedBatch(["a", "b"].map((id) => ({ id, findingType: "x", evidenceMetrics: null, payload: { op: "keywordBids", body: [item(1_100_000)] } })));
  ok("two findings on one keyword are never stacked", g.refused.get("b")?.kind === "stacked" && !g.refused.has("a"));
  finish("keyword bid");
}
main().catch((e) => { console.error(e); process.exit(1); });
