import { gatherOpsFacts } from "./ads/ops/facts.js";
/** OP createRsa and the copy validator: apply, read back, undo, every refusal. Fake account.   npm run verify-ads-create-rsa */
import { detectOps, type DetectArgs } from "./ads/ops/detect.js";
import { nearCopy } from "./ads/ops/create-rsa.js";
import { applyChangeSet, rollbackChangeSet } from "./apply-ads-changes.js";
import { aiRecords } from "./ads/ops/facts.js";
import { validateAdCopy, unsupported, factsWriter, HEADLINES, type CopyFacts } from "./ads/ops/ad-copy.js";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { aiCopyRefusals, aiCopyClient, healthRefusal, lineRefusal, pickCopy, AD_COPY_PARAMS, AI_COPY_CLIENTS, setRefusals, approvalStands } from "./ads/ops/ad-copy-rules.js";
import { APPROVED, BAD, REVIEW, REVIEW2, REVIEW3, ALLOWED3, REVIEW4, ALLOWED4, NOW_REFUSED, REVIEW5, ALLOWED5, CROSSED, TWO_PLACES, DRAFTED_ADS, UNNAMED, SPREAD, COMPOSED_PLACES, PAGE_LIMITS, UNNAMED_POINTS, scoped, listed, HEALTH_WORDS, NOT_HEALTH_WORDS, LIMITED_ADS, GOOD, OTHERS, THEME, base, facts as grounded } from "./verify-ad-copy-fixtures.js";
import { CID, rn, facts, fakeCustomer, ok, refused, finish, type Fake } from "./verify-ads-ops-fake.js";
import type { OpsFacts } from "./ads/ops/common.js";

const AG = rn("adGroups", "55");
const URL_ = "https://example.com/roof";
const HEAD = ["Roof Repair In Austin", "Serving Austin Homes", "Written Roof Quotes"];
const DESC = ["Roof repair for Austin homes. Call today.", "Written quotes come before work starts."];
const ad = (id: string, over: { status?: number; rsa?: boolean } = {}) => ({
  ad_group: { resource_name: AG },
  ad_group_ad: { resource_name: rn("adGroupAds", `55~${id}`), status: over.status ?? 2, policy_summary: { approval_status: 4 },
    ad: { type: over.rsa === false ? 3 : 15, final_urls: [URL_], responsive_search_ad: { headlines: HEAD.map((text) => ({ text })), descriptions: DESC.map((text) => ({ text })) } } },
});
const account = (ads: any[] = [ad("1")]) => fakeCustomer({ ad_group: [{ ad_group: { resource_name: AG, status: 2 }, campaign: { status: 2 } }], ad_group_ad: ads });
const item = (over: Record<string, unknown> = {}) => ({ adGroupResourceName: AG, headlines: ["Roof Repair", "Gutter Cleaning", "Serving Austin Homes"], descriptions: ["Roof repair for Austin homes. Call today.", "Gutter cleaning. Request a quote."], finalUrl: URL_, reason: "test", ...over });
const run = (f: Fake, body: unknown, over: Partial<OpsFacts> = {}, apply = true) =>
  applyChangeSet(f.customer, CID, { client: "t", createRsa: body as any }, { apply, onLog: () => {}, facts: facts(over) });

/** Healthcare reuse-only ads: off by default, and with the switch on only whole lines of the same campaign and page. */
async function healthcare_reuse() {
  const row = (id: string, campaign: string, headlines: string[], descriptions: string[]) => {
    const a = ad(id) as any;
    a.campaign = { resource_name: rn("campaigns", campaign) };
    a.ad_group_ad.ad.responsive_search_ad = { headlines: headlines.map((text) => ({ text })), descriptions: descriptions.map((text) => ({ text })) };
    return a;
  };
  const acct = () => account([row("1", "1", ["Roof Repair", "Serving Austin Homes"], ["Talk with us about roof repair."]),
    row("2", "1", ["Written Roof Quotes"], ["Call us today."]), { ...row("3", "2", ["Gutter Cleaning"], []), ad_group: { resource_name: rn("adGroups", "77") } }]);
  const mine = { adGroupResourceName: AG, headlines: ["Roof Repair", "Serving Austin Homes", "Written Roof Quotes"], descriptions: ["Talk with us about roof repair.", "Call us today."], finalUrl: URL_, reason: "test", copySource: "reused" };
  const on = { healthcare: true, healthcareReuse: true, aiClient: null };
  await refused("healthcare with the switch off", acct(), () => run(acct(), [mine], { healthcare: true }), /LegitScript/);
  const f = acct();
  await run(f, [mine], on);
  ok("with the switch on, whole lines of the same campaign and page are reused", f.tables.ad_group_ad!.length === 4);
  for (const [what, over, why] of [
    ["another campaign's line", { headlines: [...mine.headlines, "Gutter Cleaning"] }, /not a whole line/],
    ["an edited line", { headlines: ["Roof Repairs", ...mine.headlines.slice(1)] }, /not a whole line/],
    ["AI wording", { copySource: "ai_written" }, /LegitScript/],
  ] as const) await refused(`healthcare reuse: ${what}`, acct(), () => run(acct(), [{ ...mine, ...over }], on), why);
}

/** The app's tests pin the same hash: change both copies and both pins together. */
const RULES_SHA = "36d3450ad1a84b9b34f5ba6a1032c4ab1f3588208d4bf6accdaed58f39d89217";

/** The pin, from payload to read-back and undo. */
async function pinned_ads() {
  const point = "$99 Flat Visit";
  const listedPin = scoped(...SPREAD.facts.listed!.sellingPoints.map((p): [string, string] => [p.text, p.scope]), [point, "drain cleaning"]);
  const over: Partial<OpsFacts> = { services: [{ name: "drain cleaning", note: null }], recordedCompetitors: ["kinetic"], aiClient: listedPin, aiAdNames: [], aiLines: [], brandNames: ["Hill Plumbing"], locations: [], industry: [],
    pages: [{ url: URL_, ok: true, readAt: "2026-12-20", texts: ["Drain Cleaning from a $99 visit"] }] };
  const pins = [{ text: "Drain Cleaning", field: "HEADLINE_1" }];
  const good = { adGroupResourceName: AG, headlines: [...SPREAD.ad.headlines, point], descriptions: SPREAD.ad.descriptions, pins, finalUrl: URL_, reason: "test", copySource: "ai_written" };
  /** An account that keeps what each create call was sent, and may change what Google keeps. */
  const sent = (keep: (headlines: any[]) => any[] = (h) => h) => {
    const x = account();
    const calls: { headlines: any[]; validate: boolean }[] = [];
    const create = x.customer.adGroupAds.create;
    x.customer.adGroupAds.create = async (payload: any[], o?: { validate_only?: boolean }) => {
      calls.push({ headlines: structuredClone(payload[0].ad.responsive_search_ad.headlines), validate: !!o?.validate_only });
      if (!o?.validate_only) payload = structuredClone(payload).map((p: any) => (p.ad.responsive_search_ad.headlines = keep(p.ad.responsive_search_ad.headlines), p));
      return create(payload, o);
    };
    return { x, calls };
  };
  const { x, calls } = sent();
  const out = await run(x, [good], over);
  const held = (h: any[]) => h.filter((a) => a.pinned_field != null).map((a) => `${a.text}:${a.pinned_field}`).join();
  ok("the validate-only call and the create call both carry the pin", calls.length === 2 && calls[0]!.validate && !calls[1]!.validate && calls.every((c) => held(c.headlines) === "Drain Cleaning:2"));
  ok("the undo record carries the pin", JSON.stringify((out.priorValues[0] as any).created[0].pins) === JSON.stringify(pins));
  await rollbackChangeSet(x.customer, out.priorValues, { apply: true, onLog: () => {} });
  ok("undo pauses the pinned ad it made", x.tables.ad_group_ad![1].ad_group_ad.status === "PAUSED");
  const edited = sent();
  const made = await run(edited.x, [good], over);
  delete edited.x.tables.ad_group_ad![1].ad_group_ad.ad.responsive_search_ad.headlines.find((h: any) => h.pinned_field).pinned_field;
  await rollbackChangeSet(edited.x.customer, made.priorValues, { apply: true, onLog: () => {} });
  ok("undo leaves an ad whose pin a person removed", edited.x.tables.ad_group_ad![1].ad_group_ad.status === "ENABLED");
  for (const [name, bad] of [["missing", undefined], ["empty", []], ["in another position", [{ text: "Drain Cleaning", field: "HEADLINE_2" }]], ["on another headline", [{ text: "Hill Plumbing", field: "HEADLINE_1" }]],
    ["with a second pin", [...pins, { text: "Hill Plumbing", field: "HEADLINE_1" }]], ["not a list", "HEADLINE_1"]] as const) {
    const y = sent();
    await refused(`a pin ${name} in the payload`, y.x, () => run(y.x, [{ ...good, pins: bad }], over), /pinned headline is missing or altered/);
  }
  for (const [name, keep] of [["unpinned", (h: any[]) => h.map((a) => ({ text: a.text }))], ["pinned elsewhere", (h: any[]) => h.map((a) => (a.pinned_field ? { ...a, pinned_field: 3 } : a))],
    ["with another headline pinned too", (h: any[]) => h.map((a, i) => (i === 1 ? { ...a, pinned_field: 2 } : a))]] as const) {
    const y = sent(keep);
    const error = await run(y.x, [good], over).then(() => null, (e) => e);
    ok(`a read-back ${name} fails, pauses the ad and keeps it on record`, /did not show the pinned headline/.test(error?.message) && /were paused/.test(error?.message)
      && y.x.tables.ad_group_ad![1].ad_group_ad.status === "PAUSED" && error.createdAds?.[0]?.created[0].pins?.length === 1, error?.message ?? "applied");
  }
  const named = sent((h) => h.map((a) => ({ ...a, pinned_field: a.pinned_field === 2 ? "HEADLINE_1" : a.pinned_field })));
  ok("a read-back naming the position in words passes", (await run(named.x, [good], over)).priorValues.length === 1);
  const reused = sent();
  const plain = await run(reused.x, [item()]);
  ok("a reused ad is sent without a pin, as before", reused.calls.every((c) => c.headlines.every((h) => Object.keys(h).join() === "text")) && !("pins" in (plain.priorValues[0] as any).created[0]));
  const smuggled = sent();
  await run(smuggled.x, [item({ pins: [{ text: "Roof Repair", field: "HEADLINE_1" }] })]);
  ok("a pin on a reused item is never sent", smuggled.calls.every((c) => c.headlines.every((h) => h.pinned_field == null)));
}
async function written_by_ai() {
  const sha = createHash("sha256").update(readFileSync(new URL("./ads/ops/ad-copy-rules.ts", import.meta.url))).digest("hex");
  ok("the rules file is the one the app has", sha === RULES_SHA, sha);
  ok("the parameters are the agreed ones", AD_COPY_PARAMS.headlines.join() === "8,15" && AD_COPY_PARAMS.descriptions.join() === "3,4" && HEADLINES.join() === "3,15");
  for (const word of HEALTH_WORDS) ok(`the word list backs the allowlist up on ${word}`, healthRefusal(grounded({ services: [word] })) != null);
  for (const word of NOT_HEALTH_WORDS) ok(`a listed client is not blocked on ${word}`, healthRefusal(grounded({ adTexts: [word], industry: [word] })) == null);
  for (const [a, b] of LIMITED_ADS) ok(`nothing is taken from a running ad with ${a} / ${b}`, [a!, b!].every((l) => lineRefusal(l, "headline", base({ services: ["roof repair"], adTexts: [a!, b!] })) != null));
  ok("three clients are listed, and each approved point names who, when and the record", AI_COPY_CLIENTS.length === 3 && AI_COPY_CLIENTS.map((c) => c.sellingPoints.length).join() === "6,0,19"
    && AI_COPY_CLIENTS.every((c) => c.sellingPoints.every((p) => approvalStands(p, "2026-12-26"))) && aiCopyClient("lbl-law") === null);
  ok("each client has its own frozen list", new Set(AI_COPY_CLIENTS.map((c) => c.sellingPoints)).size === 3 && AI_COPY_CLIENTS.every((c) => Object.isFrozen(c.sellingPoints)));
  const filled = AI_COPY_CLIENTS.map((c, n) => (n === 0 ? { ...c, sellingPoints: [...c.sellingPoints, { text: "A line", scope: "business", ...APPROVED }] } : c));
  ok("filling one does not change the others", filled.slice(1).map((c) => c.sellingPoints.length).join() === "0,19");
  for (const [what, lines, f] of CROSSED) ok(`a point for one service is kept from ${what}`, /approved for one service/.test(setRefusals({ headlines: lines, descriptions: [] }, null, base(f)).join()));
  for (const [lines, f] of TWO_PLACES) ok(`one place per ad: ${lines.join(" / ")}`, /more than one place/.test(setRefusals({ headlines: lines, descriptions: [] }, null, base(f)).join()));
  for (const b of DRAFTED_ADS.slice(0, 3)) ok(`drafted points fill an ad: ${b.name} ${b.theme[0]}`, pickCopy(b.draft, b.theme, b.facts).copy != null);
  ok("the install and repair case is refused without repair's name", /needs that service's recorded name/.test(aiCopyRefusals(UNNAMED.ad, base(UNNAMED.facts), UNNAMED.theme).join()));
  ok("the control ad passes", aiCopyRefusals(SPREAD.ad, base(SPREAD.facts), SPREAD.theme).length === 0);
  for (const line of COMPOSED_PLACES) ok(`no place is composed: ${line}`, PAGE_LIMITS.every((t) => lineRefusal(line, line.length > 30 ? "description" : "headline", base({ ...SPREAD.facts, otherTexts: [t] })) != null));
  await pinned_ads();
  ok("no ad without approved points", pickCopy(GOOD, THEME, grounded({ listed: listed() })).copy == null);
  for (const [line, f] of [...ALLOWED3, ...ALLOWED4, ...ALLOWED5]) ok(`allowed: ${line}`, lineRefusal(line, "headline", base(f)) == null, lineRefusal(line, "headline", base(f)) ?? "");
  for (const [list, make] of [[REVIEW, base], [REVIEW2, base], [REVIEW3, base], [REVIEW4, base], [REVIEW5, base], [NOW_REFUSED, base], [BAD, grounded]] as const) {
    for (const x of list) ok(`AI line refused: ${x.line}`, lineRefusal(x.line, x.kind ?? "headline", make(x.with)) != null);
  }
  for (const b of OTHERS) ok(`a composed draft makes an ad: ${b.facts.brandNames[0]}`, pickCopy(b.draft, b.theme, b.facts).copy != null);
  const picked = pickCopy(GOOD, THEME, grounded()).copy!;
  ok("a composed draft makes an ad", !!picked && aiCopyRefusals(picked, grounded(), THEME).length === 0);

  const live = (id: string, lines: string[]) => ({ ad_group: { resource_name: AG }, ad_group_ad: { resource_name: rn("adGroupAds", `55~${id}`), status: 2, policy_summary: { approval_status: 4 },
    ad: { type: 15, final_urls: [URL_], responsive_search_ad: { headlines: lines.map((text) => ({ text })), descriptions: [] } } } });
  const g = grounded();
  const acct = (extra: any[] = []) => account([live("1", [...g.adTexts]), ...extra]);
  const over: Partial<OpsFacts> = {
    services: g.services.map((name) => ({ name, note: null })), industry: g.industry, recordedCompetitors: g.competitorNames, aiClient: g.listed, aiLines: [], locations: g.locations, brandNames: g.brandNames,
    aiAdNames: [], pages: [{ url: URL_, ok: true, readAt: "2026-12-20", texts: [...(g.pageTexts ?? []), ...g.services, "Roof Repair and Gutter Cleaning in Austin"] }],
  };
  const ai = { adGroupResourceName: AG, ...picked, finalUrl: URL_, reason: "test", copySource: "ai_written" };
  let f = acct();
  const out = await run(f, [ai], over);
  ok("an AI-written ad is added and marked as such", f.tables.ad_group_ad!.length === 2 && JSON.stringify(out.priorValues).includes('"copySource":"ai_written"'));
  await refused("the same wording without the AI mark is held to the reuse rule", acct(), () => run(acct(), [{ ...ai, copySource: "reused" }], over), /not supported/);
  for (const [name, change, why] of [
    ["approved points since removed", { aiClient: listed() }, /not supported/],
    ["a service since removed", { services: [{ name: "roof repair", note: null }] }, /not supported/],
    ["no competitor names left", { recordedCompetitors: [] }, /no competitor names/],
    ["a record that reads like healthcare", { industry: ["Addiction treatment center"] }, /LegitScript/],
    ["competitors no longer recorded", { recordedCompetitors: null }, /no competitor names/],
    ["a competitor since recorded", { recordedCompetitors: ["northgate"] }, /competitor/],
    ["the list of our own ads unread", { aiAdNames: null }, /could not be read/],
    ["a paused client", { clientStatus: "paused" }, /paused/],
    ["healthcare", { healthcare: true }, /LegitScript/],
    ["a client not on the list", { aiClient: null }, /not on the list/],
  ] as const) {
    f = acct();
    await refused(`AI copy at apply: ${name}`, f, () => run(f, [ai], { ...over, ...(change as Partial<OpsFacts>) }), why);
  }
  for (const [who, over] of [["an unlisted client", { aiClient: null }], ["an unlisted client with health words on record", { aiClient: null, industry: ["Dental clinic"] }],
    ["an unlisted client with nothing on industry", { aiClient: null, industry: [], aiAdNames: null }]] as const) {
    for (const i of [item(), item({ copySource: "reused" })]) {
      const x = account();
      ok(`reused and unmarked wording is added for ${who} as before`, (await run(x, [i], over as Partial<OpsFacts>)).priorValues.length === 1 && x.tables.ad_group_ad!.length === 2);
    }
  }
  for (const over of [{ aiAdNames: null }, { aiAdNames: null, aiClient: null, aiEver: true }] as const) {
    const x = account();
    await refused("reuse with unread AI records for a client ever listed", x, () => run(x, [item()], over as Partial<OpsFacts>), /could not be read/);
  }
  const asked: { sql: string; params: unknown[] }[] = [];
  await gatherOpsFacts({ query: async (sql: string, params: unknown[] = []) => { asked.push({ sql, params }); return { rows: [] }; } } as any, { clientId: "c1", accountId: "111", automation: true });
  const record = asked.find((q) => q.sql.includes("createdAds"))!;
  ok("AI records are read by ad account, whichever client holds it", !record.sql.includes("client_id") && JSON.stringify(record.params) === '["111"]');
  const un = acct();
  await refused("AI copy for an unlisted client", un, () => run(un, [ai], { ...over, aiClient: null }), /not on the list/);
  // Only the ad group's own lines are quoted: another group's offer never travels.
  const other = { ad_group: { resource_name: rn("adGroups", "66") }, ad_group_ad: { ...live("8", ["Starting at $99"]).ad_group_ad, resource_name: rn("adGroupAds", "66~8") } };
  const two = acct([other]);
  await refused("another ad group's line", two, () => run(two, [{ ...ai, headlines: [...ai.headlines.slice(0, -1), "Starting at $99"] }], over), /not an approved selling point|not part of a whole|not an approved point/);
  // What a model composed is recorded, and is not proof wherever it turns up again.
  const made = (out.priorValues[0] as any).created[0];
  ok("the composed lines are recorded", made.composed.includes("Plan Your Roof Repair") && !made.composed.includes("Same Week Visits"));
  const records = aiRecords([JSON.stringify([{ kind: "ads_created", resourceNames: ["a1"], created: [{ copySource: "ai_written", composed: ["Old AI Line"] }] }]),
    JSON.stringify([{ kind: "ads_created", resourceNames: ["a2"], created: [{ copySource: "ai_written", composed: ["New AI Line"] }] }]), "null"]);
  ok("an earlier AI ad stays on record beside a later one", records.names.join() === "a1,a2" && records.lines.join() === "old ai line,new ai line");
  const copied = account([live("1", [...HEAD]), live("77", ["Family Owned Since 1990", ...HEAD])]);
  await refused("an AI ad copied under a new id", copied, () => run(copied, [item({ headlines: ["Roof Repair", "Family Owned Since 1990", "Serving Austin Homes"] })], { aiLines: ["family owned since 1990"] }), /not supported/);
  // Lines only a model-written ad carries are not proof for reused copy either.
  const mine = account([live("1", [...HEAD]), live("9", ["Family Owned Since 1990", ...HEAD])]);
  await refused("reused copy drawn from an AI-written ad", mine, () => run(mine, [item({ headlines: ["Roof Repair", "Family Owned Since 1990", "Serving Austin Homes"] })], { aiAdNames: [rn("adGroupAds", "55~9")] }), /not supported/);
  // Running lines are never a source, so what the account runs today changes nothing about AI wording.
  const bare = account([live("1", ["Northgate Roofing"])]);
  ok("an AI ad stands on services and approved points, not on running ads", (await run(bare, [ai], over)).priorValues.length === 1);
  const quoting = account([live("1", [...g.adTexts, "Family Owned Since 1990"])]);
  await refused("a running line in AI wording", quoting, () => run(quoting, [{ ...ai, headlines: [...ai.headlines.slice(0, -1), "Family Owned Since 1990"] }], over), /not supported/);
}

async function main() {
  let f = account();
  ok("a dry run writes nothing", (await run(f, [item()], {}, false)).priorValues.length === 0 && f.writes.length === 0 && f.validated === 1);
  const before = JSON.stringify(f.tables.ad_group_ad![0]);
  const out = await run(f, [item()]);
  ok("an ad is added alongside and reads back", f.tables.ad_group_ad!.length === 2 && JSON.stringify(f.tables.ad_group_ad![0]) === before && out.log.some((l) => l.includes("read back")));
  await rollbackChangeSet(f.customer, out.priorValues, { apply: true, onLog: () => {} });
  ok("undo pauses the new ad only", f.tables.ad_group_ad![1].ad_group_ad.status === "PAUSED" && JSON.stringify(f.tables.ad_group_ad![0]) === before);
  const undo = (x: Fake, pv: any) => rollbackChangeSet(x.customer, pv, { apply: true, onLog: () => {} });
  f = account();
  let made = await run(f, [item()]);
  f.tables.ad_group_ad![1].ad_group_ad.ad.responsive_search_ad.headlines[0] = { text: "A person's own line" };
  ok("undo leaves an ad somebody edited, and says so", (await undo(f, made.priorValues)).manual.length === 1 && f.tables.ad_group_ad![1].ad_group_ad.status === "ENABLED");
  f = account();
  made = await run(f, [item()]);
  f.customer.adGroupAds.update = async () => ({});
  ok("an undo the read-back does not confirm is manual", (await undo(f, made.priorValues)).manual.length === 1);

  const blind = (x: Fake) => { const q = x.customer.query; x.customer.query = async (s: string) => { if (/change_/.test(s)) throw new Error("down"); return q(s); }; return x; };
  f = account();
  made = await run(f, [item()]);
  Object.assign(f.tables.ad_group_ad![1].ad_group_ad, { policy_summary: { approval_status: 4 } });
  f.tables.ad_group_ad![0].ad_group_ad.status = "PAUSED";
  const r = await undo(blind(f), made.priorValues);
  ok("unread history never pauses the last serving ad", f.tables.ad_group_ad![1].ad_group_ad.status === "ENABLED" && /last serving ad/.test(r.manual.join(" ")), r.manual.join(" "));

  const pinned = account();
  pinned.tables.ad_group_ad![0].ad_group_ad.ad.responsive_search_ad.headlines[0].pinned_field = 2;
  await refused("a group that pins headlines", pinned, () => run(pinned, [item()]), /pins/);
  f = account();
  await refused("a page never read", f, () => run(f, [item()], { pages: [] }), /not been read as working/);
  await refused("unread page health", f, () => run(f, [item()], { pages: null }), /could not be read/);
  await refused("a page read as broken", f, () => run(f, [item()], { pages: [{ url: URL_, ok: false, readAt: "2026-12-20" }] }), /not been read as working/);

  f = account();
  await refused("healthcare", f, () => run(f, [item()], { healthcare: true }), /LegitScript/);
  await refused("healthcare unread", f, () => run(f, [item()], { healthcare: null }), /could not be read/);
  await refused("an unused final URL", f, () => run(f, [item({ finalUrl: "https://example.com/other" })]), /already uses/);
  await refused("two headlines", f, () => run(f, [item({ headlines: ["Roof Repair", "Gutter Cleaning"] })]), /3 to 15/);
  await refused("a long headline", f, () => run(f, [item({ headlines: ["Roof Repair", "Gutter Cleaning", "Serving Austin Homes And Beyond Today"] })]), /over 30/);
  await refused("five descriptions", f, () => run(f, [item({ descriptions: Array(5).fill("Call today.") })]), /2 to 4/);
  await refused("an invented claim", f, () => run(f, [item({ headlines: ["Roof Repair", "Gutter Cleaning", "Family Owned"] })]), /not in any confirmed fact/);
  const three = account([ad("1"), ad("2"), ad("3")]);
  await refused("a fourth responsive ad", three, () => run(three, [item()]), /already runs 3/);
  const onlyPaused = account([ad("1", { status: 3 })]);
  await refused("a paused ad is not a fact", onlyPaused, () => run(onlyPaused, [item()]), /not supported/);
  await refused("a broken URL", f, () => applyChangeSet(f.customer, CID, { client: "t", brokenUrls: [URL_], createRsa: [item()] }, { apply: true, onLog: () => {}, facts: facts() }), /broken-URL/);

  // ── A near copy of an ad already running ───────────────────────────────
  const same = { headlines: HEAD, descriptions: DESC };
  ok("one new headline beside three old ones is a near copy", nearCopy({ headlines: [...HEAD, "Gutter Cleaning"], descriptions: DESC }, [same]));
  ok("two new headlines in four is not", !nearCopy({ headlines: [HEAD[0]!, HEAD[1]!, "Gutter Cleaning", "Roof Repair"], descriptions: DESC }, [same]));
  ok("new descriptions are not a copy", !nearCopy({ headlines: HEAD, descriptions: ["One new line.", "Another new line."] }, [same]));
  ok("lines mixed from two ads are not a copy", !nearCopy({ headlines: ["a", "b", "c", "d"], descriptions: DESC }, [{ headlines: ["a", "b"], descriptions: DESC }, { headlines: ["c", "d"], descriptions: DESC }]));
  f = account();
  await refused("a near copy of a running ad", f, () => run(f, [item({ headlines: [...HEAD, "Gutter Cleaning"], descriptions: DESC })]), /already runs together/);

  const thin = { findingType: "thin_ad_group", entityId: "x", changePayload: null, applicability: "vendor", evidence: { metrics: {}, lines: [] }, guardNote: "" } as any;
  await detectOps({
    accountId: CID, findings: [thin], organic: [], accounting: { promotions: [], gaps: [] }, customer: account().customer, facts: facts(),
    input: { windowStart: "2026-09-22", windowEnd: "2026-12-21", campaigns: [], searchTerms: [], keywords: [], ads: [{ adGroupId: "55", adGroupName: "Gutter", adStrength: "GOOD" }],
      existingKeywords: [], negativeRules: { byCampaign: new Map(), account: [], unread: [] } } as any,
    writer: { write: async () => ({ headlines: [...HEAD, "Gutter Cleaning"], descriptions: DESC }) },
  } as DetectArgs);
  ok("detection proposes no near copy and says why on the row", thin.changePayload === null && /already run together/.test((thin.evidence.notes ?? []).join(" ")), JSON.stringify(thin.evidence.notes));

  const cf: CopyFacts = { healthcare: false, adTexts: [...HEAD, ...DESC, "Free estimates on every roof. No obligation.", "We are not licensed for gas work", "Save 10% on first visits"], services: ["roof repair"], competitorNames: ["kinetic"], points: [], otherClients: [], brandNames: [], locations: [], pageTexts: ["Roof repair and gutter cleaning in Austin"] };
  const no = (name: string, line: string) => ok(`copy refused: ${name}`, unsupported(line, cf) !== null, line);
  no("a number", "Roofs from $99"); no("a number cut from its condition", "Save 10%"); no("a guarantee", "Guaranteed Roof Repair");
  no("a superlative", "Best Roof Repair"); no("an outcome claim", "Stop Leaks, Proven Results"); no("a competitor", "Better Than Kinetic");
  no("words cut out of a denial", "licensed for gas work"); no("a claim cut from a sentence", "Free estimates");
  ok("a whole stated claim is accepted", unsupported("Free estimates on every roof.", cf) === null && unsupported("Save 10% on first visits", cf) === null);
  ok("a phrase plus a stock call to action is accepted", unsupported("Austin homes. Call today.", cf) === null);
  ok("healthcare copy is refused whatever it says", validateAdCopy(item(), { ...cf, healthcare: true }).length === 1);
  const written = await factsWriter.write({ adGroupName: "Gutter", ownHeadlines: HEAD, ownDescriptions: DESC, services: ["gutter cleaning", "roof repair"] });
  ok("the no-model writer only adds a matching service", written?.headlines[0] === "Gutter Cleaning" && written.headlines.length === 4
    && validateAdCopy(written, { ...cf, services: ["gutter cleaning"] }).length === 0);
  ok("and writes nothing when it has nothing new", (await factsWriter.write({ adGroupName: "Boilers", ownHeadlines: HEAD, ownDescriptions: DESC, services: ["gutter cleaning"] })) === null);
  await written_by_ai();
  await healthcare_reuse();
  finish("ad copy");
}
main().catch((e) => { console.error(e); process.exit(1); });
