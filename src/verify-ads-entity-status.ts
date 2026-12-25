/** OP entityStatus: apply, read back, undo, every refusal. Fake account.   npm run verify-ads-entity-status */
import { gatherOpsFacts } from "./ads/ops/facts.js";
import { ownKeywordFindings } from "./ads/ops/detect.js";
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
  // ── The automation's own bad keyword ────────────────────────────────────
  const own = (over: Record<string, unknown> = {}) => [{ resourceName: KW, term: "mat", source: "keyword_gap", untouched: true, ...over }] as OpsFacts["ownKeywords"];
  const word = (over: Record<string, unknown> = {}, extra: { changes?: any[]; conv?: number; unreadable?: string[] } = {}) => {
    const crit = { resource_name: KW, status: 2, negative: false, keyword: { text: "mat", match_type: 2 }, ...over };
    return fakeCustomer({
      ad_group_criterion: [{ ad_group_criterion: crit, ad_group: { id: 55 } }],
      keyword_view: [{ ad_group_criterion: crit, ad_group: { id: 55 }, campaign: { id: 9 }, metrics: { clicks: 4, cost_micros: 8_000_000, conversions: extra.conv ?? 0, all_conversions: extra.conv ?? 0 } }],
      change_event: extra.changes ?? [],
    }, extra.unreadable ?? []);
  };
  const detect = async (c: Fake, over: Partial<OpsFacts> = {}) => ownKeywordFindings({ findings: [], customer: c.customer, facts: facts({ ownKeywords: own(), ...over }),
    input: { windowStart: "2026-09-22", windowEnd: "2026-12-21", economics: undefined } as any } as any);
  let w = word();
  const found = await detect(w);
  const payload = found.added[0]?.changePayload;
  ok("one unproven word this system added is raised as a dead keyword pause",
    found.added[0]?.findingType === "dead_keyword" && payload?.op === "entityStatus" && (payload.body as any[])[0].ownAdded === true && (found.added[0]!.evidence as any).operation === "entity_status");
  const none = async (name: string, c: Fake, over: Partial<OpsFacts> = {}) => ok(`never raised: ${name}`, (await detect(c, over)).added.length === 0);
  await none("a keyword with no record of us adding it", word(), { ownKeywords: [] });
  await none("one from a converted search", word(), { ownKeywords: own({ source: "search_term" }) });
  await none("a source not recorded", word(), { ownKeywords: own({ source: null }) });
  await none("a person in the stored history", word(), { ownKeywords: own({ untouched: false }) });
  await none("history that does not cover it", word(), { ownKeywords: own({ untouched: null }) });
  await none("a person's recent change", word({}, { changes: [changeRow(KW, "2026-12-10 10:00:00", ["cpc_bid_micros"], { ad_group_criterion: {} }, { ad_group_criterion: {} }, "2")] }));
  await none("unread change history", word({}, { unreadable: ["change_event"] }));
  await none("a bid set on it since", word({ cpc_bid_micros: 2_000_000 }));
  await none("its words changed", word({ keyword: { text: "yoga mat", match_type: 2 } }));
  await none("it converted", word({}, { conv: 1 }));
  await none("a lead is tied", word(), { leads: [{ submittedOn: "2026-12-01", utmTerm: "mat", disqualified: false, click: null }] });
  await none("unread leads", word(), { leads: null });
  ok("an unread record is counted as not judged", (await detect(word(), { ownKeywords: null })).unjudged === 1);
  const pause = payload!.body as any[];
  w = word();
  await run(w, pause, { ownKeywords: own() });
  ok("the approved pause applies", status(w, "ad_group_criterion") === "PAUSED");
  w = word({ cpc_bid_micros: 2_000_000 });
  await refused("a person changed the bid before the apply", w, () => run(w, pause, { ownKeywords: own() }), /changed after it was added/);
  w = word();
  await refused("the record unread at apply", w, () => run(w, pause, { ownKeywords: null }), /could not be read/);
  // The record the guard reads: only the automation's own, and 'unknown' or a person is not us.
  const db = (by: string, others: string[] = [], coveredFrom = "2026-09-01") => ({ query: async (sql: string) => {
    if (/keywords_added%/.test(sql)) return { rows: [{ approved_by: by, applied_at: "2026-12-01T00:00:00Z",
      change_payload_json: JSON.stringify({ body: [{ term: "mat", source: "keyword_gap" }] }),
      rollback_json: JSON.stringify([{ kind: "keywords_added", resourceNames: [KW], terms: ["mat"] }]) }] };
    if (/ads_change_scans/.test(sql)) return { rows: [{ covered_from: coveredFrom, covered_to: "2026-12-21", ok: true }] };
    if (/IS DISTINCT FROM 'api'/.test(sql)) return { rows: others.map((change_resource_name) => ({ change_resource_name })) };
    return { rows: [] };
  } }) as any;
  const read = async (c: any) => (await gatherOpsFacts(c, { clientId: "c", accountId: CID, automation: true, now: new Date("2026-12-22T12:00:00Z") })).ownKeywords;
  const mine = await read(db("automation:ads-approver"));
  ok("the automation's applied keyword is on record", mine?.length === 1 && mine[0]!.source === "keyword_gap" && mine[0]!.untouched === true);
  ok("one a person approved is not", (await read(db("sam@example.com")))?.length === 0);
  ok("a person in the history marks it", (await read(db("automation:ads-approver", [KW])))?.[0]!.untouched === false);
  ok("history starting after it was added cannot say", (await read(db("automation:ads-approver", [], "2026-12-10")))?.[0]!.untouched === null);
  finish("status");
}
main().catch((e) => { console.error(e); process.exit(1); });
