/** OP createRsa and the copy validator: apply, read back, undo, every refusal. Fake account.   npm run verify-ads-create-rsa */
import { detectOps, type DetectArgs } from "./ads/ops/detect.js";
import { nearCopy } from "./ads/ops/create-rsa.js";
import { applyChangeSet, rollbackChangeSet } from "./apply-ads-changes.js";
import { validateAdCopy, unsupported, factsWriter, type CopyFacts } from "./ads/ops/ad-copy.js";
import { CID, rn, facts, fakeCustomer, ok, refused, finish, type Fake } from "./verify-ads-ops-fake.js";
import type { OpsFacts } from "./ads/ops/common.js";

const AG = rn("adGroups", "55");
const URL_ = "https://example.com/roof";
const HEAD = ["Roof Repair Experts", "Serving Austin Homes", "Same Week Visits"];
const DESC = ["Roof repair for Austin homes. Call today.", "Free estimates on every roof. No obligation."];
const ad = (id: string, over: { status?: number; rsa?: boolean } = {}) => ({
  ad_group: { resource_name: AG },
  ad_group_ad: { resource_name: rn("adGroupAds", `55~${id}`), status: over.status ?? 2, policy_summary: { approval_status: 4 },
    ad: { type: over.rsa === false ? 3 : 15, final_urls: [URL_], responsive_search_ad: { headlines: HEAD.map((text) => ({ text })), descriptions: DESC.map((text) => ({ text })) } } },
});
const account = (ads: any[] = [ad("1")]) => fakeCustomer({ ad_group: [{ ad_group: { resource_name: AG, status: 2 }, campaign: { status: 2 } }], ad_group_ad: ads });
const item = (over: Record<string, unknown> = {}) => ({ adGroupResourceName: AG, headlines: ["Roof Repair", "Gutter Cleaning", "Serving Austin Homes"], descriptions: ["Roof repair for Austin homes. Call today.", "Gutter cleaning. Request a quote."], finalUrl: URL_, reason: "test", ...over });
const run = (f: Fake, body: unknown, over: Partial<OpsFacts> = {}, apply = true) =>
  applyChangeSet(f.customer, CID, { client: "t", createRsa: body as any }, { apply, onLog: () => {}, facts: facts(over) });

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

  const cf: CopyFacts = { healthcare: false, adTexts: [...HEAD, ...DESC, "We are not licensed for gas work", "Save 10% on first visits"], services: ["roof repair"], competitorNames: ["kinetic"] };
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
  finish("ad copy");
}
main().catch((e) => { console.error(e); process.exit(1); });
