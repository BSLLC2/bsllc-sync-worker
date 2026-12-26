/**
 * OPs splitAdGroup and audiences over an invented account: acts, refuses, undoes,
 * and is raised only where granted.   npx tsx src/verify-ads-r207-structure.ts
 */
import { enums } from "google-ads-api";
import { applyChangeSet, rollbackChangeSet } from "./apply-ads-changes.js";
import { planSplit, noWorse, serviceOf, readGroups, type SplitItem } from "./ads/ops/structure.js";
import { beyondLuck, marketRefusal, matchInterests, planBid, type AudienceItem } from "./ads/ops/audiences.js";
import { structureFindings, audienceFindings } from "./ads/ops/structure-findings.js";
import { readAds } from "./ads/ops/create-rsa.js";
import { operationKey } from "./ads/autonomy/store.js";
import type { OpsFacts } from "./ads/ops/common.js";
import { CID, NOW, rn, facts, ok, finish, changeRow } from "./verify-ads-ops-fake.js";
import { structureAccount } from "./verify-ads-r207-fake.js";

const AG = rn("adGroups", "55"), NEW = rn("adGroups", "900"), C = rn("campaigns", "9");
const WATCH = rn("campaignCriteria", "9~700"), LIST = rn("userInterests", "1");
const services = ["roof repair", "gutter cleaning"].map((name) => ({ name, note: null }));
const account = () => structureAccount();

const granted = (over: Partial<OpsFacts> = {}) => facts({
  grants: ["ad_group_split", "audience"], services, openTests: [], losses: [], splits: [], observed: [], approvedMonthlyCents: 1_000_000,
  overPace: false, serviceArea: "Cincinnati, OH", ...over,
});
async function apply(a: ReturnType<typeof account>, cs: object, over: Partial<OpsFacts> = {}) {
  try { return { out: await applyChangeSet(a.customer, CID, { client: "t", ...cs }, { apply: true, onLog: () => {}, facts: granted(over) }), error: "" }; }
  catch (e) { return { out: null, error: (e as Error).message }; }
}
const undo = (a: ReturnType<typeof account>, pv: any) => rollbackChangeSet(a.customer, pv, { apply: true, onLog: () => {} });
async function refusedAll(what: string, cs: (a: ReturnType<typeof account>) => object, cases: [string, Partial<OpsFacts>, RegExp, ((a: ReturnType<typeof account>) => void)?][]) {
  for (const [name, over, want, edit] of cases) {
    const a = account();
    edit?.(a);
    const r = await apply(a, cs(a), over);
    ok(`${what} refused: ${name}`, want.test(r.error) && a.s.writes.length === 0, r.error);
  }
}

async function main() {
  ok("each is its own operation", operationKey({ op: "splitAdGroup", body: [] }) === "ad_group_split" && operationKey({ op: "audiences", body: [] }) === "audience"
    && operationKey({ op: "audiences", body: [] }, '{"operation":"budget_raise"}') === "unregistered");

  // ── Splitting an ad group ──────────────────────────────────────────────
  ok("a keyword naming two services or none is neither", serviceOf("roof repair and gutter cleaning", services) === null && serviceOf("roof", services) === null);
  const base = account();
  const groups = await readGroups(base.customer, NOW), ads = await readAds(base.customer);
  const plan = planSplit(groups[0]!, ads, services);
  if (!plan.ok) { ok("a mixed ad group is planned", false, plan.why); return finish("R207 structure"); }
  const item: SplitItem = plan.item;
  ok("the smaller service moves, led by its own running lines", item.service === "gutter cleaning" && item.keywords.length === 2 && item.headlines[0] === "Gutter Cleaning"
    && item.headlines.every((h) => ["Roof Repair", "Gutter Cleaning", "Call Today"].includes(h)));
  ok("one service only is left alone", !planSplit({ ...groups[0]!, keywords: groups[0]!.keywords.slice(0, 2) }, ads, services).ok);
  ok("no running approved ad, no split", !planSplit(groups[0]!, ads.map((x) => ({ ...x, approved: false })), services).ok);
  ok("too little traffic to measure, no split", !planSplit({ ...groups[0]!, keywords: groups[0]!.keywords.map((k) => ({ ...k, clicks: 5 })) }, ads, services).ok);

  const cs = () => ({ splitAdGroup: [item] });
  const a = account();
  const made = await apply(a, cs());
  const pv = made.out?.priorValues[0] as any;
  ok("granted: a new ad group, in the same campaign, with the keywords, the group's negative and one ad", pv?.kind === "ad_group_created"
    && a.s.writes.join() === "create ad_group,create ad_group_criterion,create ad_group_criterion,create ad_group_criterion,create ad_group_ad"
    && a.s.sent[0].resource.campaign === C && a.s.sent.some((o) => o.resource.negative === true && o.resource.keyword.text === "jobs"), made.error || a.s.writes.join());
  ok("no old keyword is touched and no budget", a.s.keywords.every((k) => k.ad_group_criterion.status === 2) && !a.s.writes.some((w) => /budget|update/.test(w)));
  const back = await undo(a, made.out!.priorValues);
  ok("undo removes the new group and nothing else", a.s.groups[1].status === 4 && a.s.groups[0].status === 2 && back.manual.length === 0, back.manual.join());
  const touched = account();
  const t = await apply(touched, cs());
  touched.s.events = [changeRow(NEW, "2026-12-21 10:00:00", ["name"], {}, {}, "2")];
  ok("undo leaves a group a person changed", (await undo(touched, t.out!.priorValues)).manual.length === 1 && touched.s.groups[1].status === 2);

  await refusedAll("split", cs, [
    ["not granted by default", { grants: [] }, /not granted/],
    ["healthcare", { healthcare: true }, /healthcare/],
    ["healthcare unrecorded", { healthcare: null }, /healthcare/],
    ["services unread", { services: null }, /could not be read/],
    ["page unread", { pages: null }, /health could not be read/],
    ["open tests unread", { openTests: null }, /open tests could not be read/],
    ["no approved budget", { approvedMonthlyCents: null }, /no approved monthly budget/],
    ["over the 20% of open tests", { approvedMonthlyCents: 40_000 }, /20%/],
    ["another test in the ad group", { openTests: [{ type: "creative", entities: ["x"], adGroups: [AG], monthlySpendCents: 1 }] }, /already running/],
    ["lost before", { losses: [{ changeKey: item.changeKey, hypothesis: item.hypothesis, conditions: item.conditions, learned: "" }] }, /lost before/],
    ["the group changed", {}, /does not mix/, (x) => { x.s.keywords.splice(3, 1); }],
    ["keyword read fails", {}, /could not read keyword_view/, (x) => { x.s.fail = "keyword_view"; }],
    ["negative read fails", {}, /could not read ad_group_criterion/, (x) => { x.s.fail = "ad_group_criterion"; }],
  ]);

  // The second step: only once the new group has measured no worse.
  ok("unmeasured is never no worse", !noWorse({ clicks: 10, costMicros: 1, conversions: 3 }, item.baseline) && !noWorse({ clicks: 90, costMicros: 1, conversions: 0 }, item.baseline));
  const record = { newAdGroup: NEW, item, appliedAt: "2026-11-01T00:00:00Z" };
  const retire = () => ({ splitAdGroup: [{ ...item, step: "retire", newAdGroupResourceName: NEW }] });
  const r = account();
  r.s.groups.push({ resource_name: NEW, name: item.name, status: 2 });
  const paused = await apply(r, retire(), { splits: [record] });
  ok("measured no worse: only the copied keywords are paused", !paused.error && r.s.keywords.map((k) => k.ad_group_criterion.status).join() === "2,2,3,3", paused.error);
  await undo(r, paused.out!.priorValues);
  ok("undo turns them back on", r.s.keywords.every((k) => k.ad_group_criterion.status === 2));
  const running = (x: ReturnType<typeof account>) => { x.s.groups.push({ resource_name: NEW, name: item.name, status: 2 }); };
  await refusedAll("pause of the old keywords", retire, [
    ["no record", {}, /no applied record/, running],
    ["too soon", { splits: [{ ...record, appliedAt: "2026-12-15T00:00:00Z" }] }, /28 days/, running],
    ["measured worse", { splits: [record] }, /no worse/, (x) => { running(x); x.s.fresh = { clicks: 80, cost_micros: 900_000_000, conversions: 1 }; }],
    ["result unread", { splits: [record] }, /could not read ad_group/, (x) => { running(x); x.s.fail = "ad_group"; }],
  ]);
  const early = account();
  const e = await apply(early, cs());
  early.s.keywords[2].ad_group_criterion.status = 3;
  ok("the new group is not removed while an old keyword is paused", /Undo that first/.test((await undo(early, e.out!.priorValues)).manual.join()));

  // ── Audiences ──────────────────────────────────────────────────────────
  const lists = [{ resourceName: LIST, name: "In-market/Home Services/Roofing Services" }, { resourceName: rn("userInterests", "2"), name: "In-market/Autos/Motorcycles" }];
  ok("only lists that match a service", matchInterests(lists, [{ name: "commercial roofing", note: null }]).map((l) => l.resourceName).join() === LIST);
  ok("served places only, and never anywhere", marketRefusal(["Cincinnati,Ohio,United States"], "Cincinnati, OH") === null
    && !!marketRefusal(["Ohio,United States"], "Cincinnati, OH") && !!marketRefusal([], "Cincinnati, OH") && !!marketRefusal(["Cincinnati"], null));
  const watch = (): { audiences: AudienceItem[] } => ({ audiences: [{ step: "observe", campaignResourceName: C, campaignName: "S", interests: [lists[0]!] }] });
  const roofing = { services: [{ name: "roofing", note: null }] };
  const w = account();
  const seen = await apply(w, watch(), roofing);
  ok("granted: the list is watched, with no bid and no narrowing", w.s.criteria.length === 1 && w.s.criteria[0].campaign_criterion.bid_modifier === undefined
    && w.s.restrictions.some((x) => x.targeting_dimension === enums.TargetingDimension.AUDIENCE && x.bid_only === true)
    && w.s.restrictions.some((x) => x.targeting_dimension === enums.TargetingDimension.PLACEMENT), seen.error);
  const gone = await undo(w, seen.out!.priorValues);
  ok("undo removes it and restores the earlier setting", w.s.criteria.length === 0 && w.s.restrictions.length === 1 && gone.manual.length === 0, gone.manual.join());
  await refusedAll("watching", watch, [
    ["not granted by default", { ...roofing, grants: ["ad_group_split"] }, /not granted/],
    ["healthcare", { ...roofing, healthcare: true }, /healthcare/],
    ["healthcare unrecorded", { ...roofing, healthcare: null }, /healthcare/],
    ["services unread", { services: null }, /could not be read/],
    ["served area unrecorded", { ...roofing, serviceArea: null }, /not recorded/],
    ["aimed outside it", roofing, /not recorded as served/, (x) => { x.s.place = "Austin,Texas,United States"; }],
    ["places unread", roofing, /could not read geo_target_constant/, (x) => { x.s.fail = "geo_target_constant"; }],
    ["list read fails", roofing, /could not read user_interest/, (x) => { x.s.fail = "user_interest"; }],
    ["a list that matches no service", { services: [{ name: "boiler installation", note: null }] }, /not an in-market list/],
    ["already narrowed by a list", roofing, /already narrows/, (x) => { x.s.criteria.push({ campaign_criterion: { resource_name: "r", type: enums.CriterionType.USER_LIST } }); }],
  ]);
  const customerList = await apply(account(), { audiences: [{ step: "observe", campaignResourceName: C, campaignName: "S", interests: [{ resourceName: rn("userLists", "1"), name: "Past customers" }] }] }, roofing);
  ok("a customer list can never be added", /not an in-market list/.test(customerList.error));

  ok("a real difference is told from luck", beyondLuck({ clicks: 400, conversions: 60 }, { clicks: 2000, conversions: 120 }) === 1
    && beyondLuck({ clicks: 400, conversions: 26 }, { clicks: 2000, conversions: 120 }) === 0 && beyondLuck({ clicks: 40, conversions: 20 }, { clicks: 2000, conversions: 120 }) === 0);
  const observed = [{ campaignResourceName: C, resourceNames: [WATCH], appliedAt: "2026-11-01T00:00:00Z" }];
  const seeded = (x: ReturnType<typeof account>) => { x.s.criteria.push({ campaign: { id: 9 }, campaign_criterion: { resource_name: WATCH, type: enums.CriterionType.USER_INTEREST, bid_modifier: 0 } }); };
  const bidItem = planBid({ campaignResourceName: C, campaignName: "S", criterionResourceName: WATCH, current: 1, segment: { clicks: 400, conversions: 60, costMicros: 800_000_000 }, campaign: { clicks: 2000, conversions: 120 }, days: 40 });
  if (!bidItem.ok) { ok("a bid test is planned", false, bidItem.why); return finish("R207 structure"); }
  const bidSet = () => ({ audiences: [bidItem.item] });
  const b = account();
  seeded(b);
  const up = await apply(b, bidSet(), { observed });
  ok("beyond luck, manual bidding: a 15% test", !up.error && b.s.criteria[0].campaign_criterion.bid_modifier === 1.15, up.error);
  await undo(b, up.out!.priorValues);
  ok("undo clears it", !b.s.criteria[0].campaign_criterion.bid_modifier);
  await refusedAll("audience bid", bidSet, [
    ["not observed by us", {}, /no applied record/, seeded],
    ["healthcare", { observed, healthcare: true }, /healthcare/, seeded],
    ["automatic bidding", { observed }, /sets bids itself/, (x) => { seeded(x); x.s.strategy = enums.BiddingStrategyType.MAXIMIZE_CONVERSIONS; }],
    ["could be luck now", { observed }, /luck/, (x) => { seeded(x); x.s.segment = { clicks: 400, conversions: 26, cost_micros: 1 }; }],
    ["over pace", { observed, overPace: true }, /over pace/, seeded],
    ["result unread", { observed }, /could not read campaign_audience_view/, (x) => { seeded(x); x.s.fail = "campaign_audience_view"; }],
    ["too much spend under test", { observed, approvedMonthlyCents: 100_000 }, /20%/, seeded],
  ]);

  // ── Findings ───────────────────────────────────────────────────────────
  const args = (x: ReturnType<typeof account>, over: Partial<OpsFacts> = {}) => ({ customer: x.customer, facts: granted(over),
    input: { campaigns: [{ id: "9", name: "S", resourceName: C }], economics: null, windowStart: "2026-09-22", windowEnd: "2026-12-21" } as any });
  const found = await structureFindings(args(account()));
  ok("granted: one split is raised, ready for the registry", found.length === 1 && found[0]!.changePayload?.op === "splitAdGroup" && found[0]!.findingType === "ad_group_split");
  ok("not granted or healthcare: none", (await structureFindings(args(account(), { grants: [] }))).length === 0 && (await audienceFindings(args(account(), { grants: [] }))).length === 0
    && (await structureFindings(args(account(), { healthcare: true }))).length === 0 && (await audienceFindings(args(account(), { healthcare: null }))).length === 0);
  const aud = await audienceFindings(args(account(), roofing));
  ok("granted: watching is raised first", aud.length === 1 && (aud[0]!.changePayload!.body as AudienceItem[])[0]!.step === "observe");
  const dark = account();
  dark.s.fail = "keyword_view";
  ok("a failed read throws, so it is not read as nothing found", await structureFindings(args(dark)).then(() => false, () => true));
  finish("R207 structure");
}
main().catch((e) => { console.error(e); process.exit(1); });
