/** OP entityStatus: apply, read back, undo, every refusal. Fake account.   npm run verify-ads-entity-status */
import { applyChangeSet, rollbackChangeSet } from "./apply-ads-changes.js";
import { CID, rn, facts, fakeCustomer, ok, refused, finish, changeRow, type Fake } from "./verify-ads-ops-fake.js";
import type { OpsFacts } from "./ads/ops/common.js";

const AG = rn("adGroups", "55");
const KW = rn("adGroupCriteria", "55~7");
const AD1 = rn("adGroupAds", "55~1");
const AD2 = rn("adGroupAds", "55~2");
const ad = (resource_name: string, status = 2, approval = 4) => ({ ad_group: { resource_name: AG }, ad_group_ad: { resource_name, status, policy_summary: { approval_status: approval } } });
const account = (over: { conv?: number; ads?: any[]; groupStatus?: number; changes?: any[]; unreadable?: string[] } = {}) => fakeCustomer({
  ad_group_criterion: [{ ad_group_criterion: { resource_name: KW, status: 2, negative: false, keyword: { text: "roof leak" } }, ad_group: { id: 55 } }],
  keyword_view: [{ ad_group_criterion: { resource_name: KW }, metrics: { conversions: over.conv ?? 0, all_conversions: over.conv ?? 0 } }],
  ad_group_ad: over.ads ?? [ad(AD1), ad(AD2)],
  ad_group: [{ ad_group: { resource_name: AG, id: 55, status: over.groupStatus ?? 2 }, metrics: { conversions: over.conv ?? 0, all_conversions: over.conv ?? 0 } }],
  change_event: over.changes ?? [],
}, over.unreadable ?? []);
const item = (entity: string, resourceName: string, action = "pause", fromStatus = "ENABLED") => ({ entity, resourceName, action, fromStatus, label: resourceName.split("/").pop()!, reason: "test" });
const run = (f: Fake, body: unknown, over: Partial<OpsFacts> = {}, apply = true) =>
  applyChangeSet(f.customer, CID, { client: "t", entityStatus: body as any }, { apply, onLog: () => {}, facts: facts(over) });
const undo = (f: Fake, pv: any) => rollbackChangeSet(f.customer, pv, { apply: true, onLog: () => {} });
const status = (f: Fake, table: string, i = 0) => String(f.tables[table]![i][table].status);
const paused = (who: string) => changeRow(AG, "2026-12-10 10:00:00", ["status"], { ad_group: { status: 2 } }, { ad_group: { status: 3 } }, who);

async function main() {
  let f = account();
  ok("a dry run writes nothing", (await run(f, [item("keyword", KW)], {}, false)).priorValues.length === 0 && f.writes.length === 0 && f.validated === 1);
  let out = await run(f, [item("keyword", KW)]);
  ok("a dead keyword pauses and reads back", status(f, "ad_group_criterion") === "PAUSED" && out.log.some((l) => l.includes("read back")));
  await undo(f, out.priorValues);
  ok("undo restores the exact prior status", status(f, "ad_group_criterion") === "ENABLED");
  out = await run(f, [item("keyword", KW)]);
  f.tables.ad_group_criterion![0].ad_group_criterion.status = "REMOVED";
  ok("undo leaves a status somebody changed since", (await undo(f, out.priorValues)).manual.length === 1 && status(f, "ad_group_criterion") === "REMOVED");

  f = account({ conv: 1 });
  await refused("a keyword that converted", f, () => run(f, [item("keyword", KW)]), /has converted/);
  f = account();
  await refused("a keyword with a lead", f, () => run(f, [item("keyword", KW)], { leads: [{ submittedOn: "2026-12-01", utmTerm: "Roof Leak", disqualified: false, click: null }] }), /lead is tied/);
  await refused("unread leads", f, () => run(f, [item("keyword", KW)], { leads: null }), /could not be read/);
  await refused("a stale status", f, () => run(f, [item("keyword", KW, "pause", "PAUSED")]), /not what this was worked out from/);
  await refused("enabling a keyword", f, () => run(f, [item("keyword", KW, "enable", "PAUSED")]), /only an ad group/);

  f = account();
  out = await run(f, [item("ad", AD1)]);
  ok("one of two serving ads pauses", status(f, "ad_group_ad", 0) === "PAUSED" && status(f, "ad_group_ad", 1) === "2");
  await undo(f, out.priorValues);
  ok("and comes back", status(f, "ad_group_ad", 0) === "ENABLED");
  f = account();
  await refused("both serving ads at once", f, () => run(f, [item("ad", AD1), item("ad", AD2)]), /no serving ad/);
  f = account({ ads: [ad(AD1), ad(AD2, 2, 2)] });
  await refused("the only approved ad", f, () => run(f, [item("ad", AD1)]), /no serving ad/);

  f = account({ ads: [ad(AD1), ad(AD2, 2, 3)] });
  await run(f, [item("ad", AD1)]);
  ok("approved with limits (3) is serving", status(f, "ad_group_ad", 0) === "PAUSED");
  f = account({ ads: [ad(AD1), ad(AD2, 2, 5)] });
  await refused("area-of-interest only (5) is not", f, () => run(f, [item("ad", AD1)]), /no serving ad/);

  f = account();
  await run(f, [item("adGroup", AG)]);
  ok("an ad group with nothing to lose pauses", status(f, "ad_group") === "PAUSED");
  f = account({ conv: 2 });
  await refused("an ad group that converted", f, () => run(f, [item("adGroup", AG)]), /has converted/);

  const enable = [item("adGroup", AG, "enable", "PAUSED")];
  f = account({ groupStatus: 3, changes: [paused("6")] });
  await refused("enabling what we have no record of pausing", f, () => run(f, enable), /no record of pausing/);
  out = await run(f, enable, { pausedByUs: [AG] });
  ok("what we paused is enabled", status(f, "ad_group") === "ENABLED");
  await undo(f, out.priorValues);
  ok("undo pauses it again", status(f, "ad_group") === "PAUSED");
  f = account({ groupStatus: 3, changes: [paused("6"), changeRow(AG, "2026-12-15 10:00:00", ["status"], { ad_group: { status: 2 } }, { ad_group: { status: 3 } }, "2")] });
  await refused("a person paused it after us", f, () => run(f, enable, { pausedByUs: [AG] }), /person's pause stays/);
  f = account({ groupStatus: 3 });
  await refused("no history of the pause", f, () => run(f, enable, { pausedByUs: [AG] }), /person's pause stays/);
  f = account({ groupStatus: 3, unreadable: ["change_event"] });
  await refused("unread history", f, () => run(f, enable, { pausedByUs: [AG] }), /could not be read/);
  finish("status");
}
main().catch((e) => { console.error(e); process.exit(1); });
