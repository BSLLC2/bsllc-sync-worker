/** OP addKeywords: the three sources, read back, undo, every refusal. Fake account.   npm run verify-ads-add-keywords */
import { applyChangeSet, rollbackChangeSet } from "./apply-ads-changes.js";
import { fittingAdGroup } from "./ads/ops/ad-group-fit.js";
import { guardApprovedBatch } from "./ads/apply-guards.js";
import { CID, rn, facts, fakeCustomer, ok, refused, finish, type Fake } from "./verify-ads-ops-fake.js";
import type { OpsFacts } from "./ads/ops/common.js";

const AG = rn("adGroups", "55");
const kw = (text: string, match = 2, group = AG, id = "1") => ({
  ad_group_criterion: { resource_name: rn("adGroupCriteria", `55~${id}`), keyword: { text, match_type: match }, status: 2, negative: false },
  ad_group: { resource_name: group, status: 2 }, campaign: { id: 9, status: 2 },
});
const account = (over: { keywords?: any[]; negatives?: string[]; conv?: number; unreadable?: string[] } = {}) => fakeCustomer({
  ad_group_criterion: over.keywords ?? [kw("roof repair")],
  search_term_view: [{ search_term_view: { search_term: "emergency roof repair" }, ad_group: { resource_name: AG }, campaign: { id: 9 }, metrics: { conversions: over.conv ?? 3 } }],
  campaign_criterion: (over.negatives ?? []).map((text) => ({ campaign: { id: 9 }, campaign_criterion: { resource_name: rn("campaignCriteria", "9~1"), keyword: { text, match_type: 3 } } })),
  ad_group: [{ ad_group: { resource_name: AG, status: 2 }, campaign: { id: 9, status: 2 } }],
}, over.unreadable ?? []);
// ad_group_criterion holds positives only here; the ops' negative read is filtered below.
function scoped(f: Fake): Fake {
  const query = f.customer.query;
  f.customer.query = async (q: string) => (/negative = TRUE/.test(q) && /FROM ad_group_criterion/.test(q) ? [] : query(q));
  return f;
}
const term = (over: Record<string, unknown> = {}) => ({ campaignId: "9", term: "emergency roof repair", source: "search_term", reason: "test", ...over });
const gap = (over: Record<string, unknown> = {}) => term({ term: "flat roof repair", source: "keyword_gap", adGroupResourceName: AG, dataDate: "2026-12-10", ...over });
const run = (f: Fake, body: unknown, over: Partial<OpsFacts> = {}, apply = true) =>
  applyChangeSet(f.customer, CID, { client: "t", addKeywords: body as any }, // "flat" is a word the client already tracks; an unrecorded word is refused (R207).
  { apply, onLog: () => {}, facts: facts({ seoTargets: ["flat roofing"], ...over }) });
const count = (f: Fake) => f.tables.ad_group_criterion!.length;

async function main() {
  let f = scoped(account());
  ok("a dry run writes nothing", (await run(f, [term()], {}, false)).priorValues.length === 0 && f.writes.length === 0 && f.validated === 1);
  let out = await run(f, [term()]);
  const sent = f.writes[0]!.payload[0];
  ok("a converted search becomes an exact keyword with no bid", count(f) === 2 && sent.keyword.match_type === "EXACT" && sent.cpc_bid_micros === undefined && sent.ad_group === AG);
  ok("it reads back", out.log.some((l) => l.includes("read back")));
  await rollbackChangeSet(f.customer, out.priorValues, { apply: true, onLog: () => {} });
  ok("undo removes only what it created", count(f) === 1 && f.tables.ad_group_criterion![0].ad_group_criterion.keyword.text === "roof repair");

  const undo = (x: Fake, pv: any) => rollbackChangeSet(x.customer, pv, { apply: true, onLog: () => {} });
  for (const [name, edit] of [["paused", { status: 3 }], ["given a bid", { cpc_bid_micros: 500_000 }]] as const) {
    f = scoped(account());
    out = await run(f, [term()]);
    Object.assign(f.tables.ad_group_criterion![1].ad_group_criterion, edit);
    const r = await undo(f, out.priorValues);
    ok(`undo leaves a keyword somebody ${name}, and says so`, count(f) === 2 && r.manual.length === 1);
  }
  f = scoped(account());
  out = await run(f, [term()]);
  f.customer.adGroupCriteria.remove = async () => ({});
  ok("an undo the read-back does not confirm is manual", (await undo(f, out.priorValues)).manual.length === 1);

  f = scoped(account());
  out = await run(f, [term()]);
  const read = f.customer.query;
  f.customer.query = async (q: string) => { if (/change_/.test(q)) throw new Error("down"); return read(q); };
  const blind = await undo(f, out.priorValues);
  ok("unread history leaves added keywords, and says so", count(f) === 2 && /change history could not be read/.test(blind.manual.join(" ")));

  const urls = (x: Fake) => x.tables.ad_group_criterion![0].ad_group_criterion.final_urls;
  const pv = [{ kind: "keyword_final_urls" as const, keyword: "roof repair", resourceName: rn("adGroupCriteria", "55~1"), finalUrls: [] }];
  f = scoped(account());
  f.tables.ad_group_criterion![0].ad_group_criterion.final_urls = ["https://example.com/a"];
  const cleared = await undo(f, pv);
  ok("undo really clears a keyword's own URL", urls(f).length === 0 && cleared.restored.length === 1, JSON.stringify(urls(f)));
  f.tables.ad_group_criterion![0].ad_group_criterion.final_urls = ["https://example.com/a"];
  f.customer.mutateResources = async () => ({});
  f.customer.adGroupCriteria.update = async () => ({});
  const stuck = await undo(f, pv);
  ok("an unconfirmed URL undo is not reported restored", stuck.restored.length === 0 && stuck.manual.length === 1);

  for (const source of ["keyword_gap", "search_console"]) {
    f = scoped(account());
    await run(f, [gap({ source })]);
    ok(`${source}: a covered, fresh idea is added to the fitting ad group`, count(f) === 2);
  }
  f = scoped(account({ keywords: [kw("roof replacement")] }));
  await run(f, [gap({ term: "roof replacement cost" })], { services: [], seoTargets: ["roof replacement cost"] });
  ok("a chosen SEO keyword counts without a confirmed service", count(f) === 2);

  f = scoped(account());
  await refused("not converted enough", scoped(account({ conv: 1 })), () => run(scoped(account({ conv: 1 })), [term()]), /has not converted/);
  await refused("off service", f, () => run(f, [term({ term: "cheap flights" })]), /no confirmed service/);
  await refused("protected", f, () => run(f, [term({ term: "northgate roof repair" })]), /protected or brand/);
  await refused("competitor", f, () => run(f, [term({ term: "kinetic roof repair" })]), /competitor/);
  await refused("unread services", f, () => run(f, [term()], { services: null }), /could not be read/);
  await refused("duplicate", f, () => run(f, [term({ term: "Roof Repair" })]), /already a keyword/);
  await refused("stale research", f, () => run(f, [gap({ dataDate: "2026-11-01" })]), /older than 30/);
  await refused("undated research", f, () => run(f, [gap({ dataDate: undefined })]), /undated/);
  await refused("no clear ad group", f, () => run(f, [gap({ term: "gutter cleaning prices" })]), /ad group clearly fits/);
  await refused("six at once", f, () => run(f, Array.from({ length: 6 }, () => term())), /more than the 5/);
  for (const source of ["keyword_gap", "search_console"]) {
    const one = scoped(account({ keywords: [kw("roof repair")] }));
    await refused(`${source}: one word on its own`, one, () => run(one, [gap({ term: "Roof", source })], { seoTargets: ["roof"] }), /one word on its own/);
  }
  f = scoped(account());
  out = await run(f, [gap({ term: "gutter cleaning prices" }), gap(), gap({ term: "roof" })], { seoTargets: ["roof", "gutter cleaning prices", "flat roofing"] });
  ok("an idea that no longer stands is left out and the good one is still added", count(f) === 2 && f.writes.length === 1 && f.writes[0]!.payload.length === 1
    && f.writes[0]!.payload[0].keyword.text === "flat roof repair" && out.log.filter((l) => l.includes("left out")).length === 2, out.log.join(" | "));
  ok("what is recorded names only what was added", JSON.stringify((out.priorValues[0] as any).terms) === JSON.stringify(["flat roof repair"]));
  const broken = scoped(account());
  const q0 = broken.customer.query;
  broken.customer.query = async (q: string) => { if (/FROM ad_group WHERE/.test(q)) throw new Error("read down"); return q0(q); };
  let stopped = "";
  try { await run(broken, [gap({ term: "gutter cleaning prices" }), gap()]); } catch (e) { stopped = (e as Error).message; }
  ok("a failed read stops the whole change", /read down/.test(stopped) && broken.writes.length === 0, stopped);
  const covered = scoped(account({ keywords: [kw("roof repair", 4)] }));
  await refused("a live broad keyword already covers it", covered, () => run(covered, [gap()]), /already covers/);
  const neg = scoped(account({ negatives: ["flat roof"] }));
  await refused("a negative blocks it", neg, () => run(neg, [gap()]), /negative keyword blocks/);
  const dark = scoped(account({ unreadable: ["shared_criterion"] }));
  await refused("unread negative lists", dark, () => run(dark, [gap()]), /could not all be read/);

  ok("a tie between ad groups names none", fittingAdGroup("flat roof repair", [{ text: "roof repair", adGroupKey: "a" }, { text: "flat roof", adGroupKey: "b" }]) === null);
  ok("one shared word of several is not a fit", fittingAdGroup("flat roof repair", [{ text: "boiler repair", adGroupKey: "a" }]) === null);
  const batch = ["a", "b"].map((id) => ({ id, findingType: "x", evidenceMetrics: null, accountKey: "acct",
    payload: { op: "addKeywords", body: Array.from({ length: 3 }, (_, n) => term({ term: `${id}${n}` })) } }));
  ok("no more than five new keywords per account per run", guardApprovedBatch(batch).refused.get("b")?.kind === "stacked");
  finish("add keyword");
}
main().catch((e) => { console.error(e); process.exit(1); });
