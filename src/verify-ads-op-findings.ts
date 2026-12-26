/** The findings that carry a payload for the added operations. Fake account.   npm run verify-ads-op-findings */
import { addKeywordPayloads, detectOps, skipTally, skipLine, type DetectArgs, type OrganicQuery } from "./ads/ops/detect.js";
import { CID, rn, facts, fakeCustomer, ok, finish } from "./verify-ads-ops-fake.js";
import type { DerivedFinding } from "./ads/rules.js";

const AG = rn("adGroups", "55");
const finding = (over: Partial<DerivedFinding>) => ({ changePayload: null, applicability: "vendor", evidence: { metrics: {}, lines: [] }, guardNote: "", ...over }) as unknown as DerivedFinding;
const gapTerm = (keyword: string, volume: number | null = 500) => ({ keyword, volume, source: "research" });
const promo = () => finding({ findingType: "converting_search_term", entityId: "9:promote_terms" });
const gap = () => finding({ findingType: "keyword_gap", entityId: `${CID}:gap:roof-repair` });
const organic = (query: string, over: Partial<OrganicQuery> = {}): OrganicQuery => ({ query, clicks: 3, impressions: 400, position: 8, readOn: "2026-12-20", ...over });

function args(over: { ranAt?: string | null; terms?: any[]; organic?: OrganicQuery[] | null; findings?: DerivedFinding[]; healthcare?: boolean; status?: string } = {}): DetectArgs {
  const findings = over.findings ?? [promo(), gap()];
  return {
    accountId: CID, findings, customer: fakeCustomer({}).customer, organic: over.organic === undefined ? [] : over.organic,
    // The roof kinds these searches name are words the client already tracks; an unrecorded word is refused (R207).
    facts: facts({ healthcare: over.healthcare ?? false, clientStatus: over.status ?? "active", seoTargets: ["flat metal slate tile shingle cedar copper rubber glass roofing"] }),
    input: {
      windowStart: "2026-09-22", windowEnd: "2026-12-21", campaigns: [], searchTerms: [], ads: [], keywords: [],
      existingKeywords: [{ text: "roof repair", matchType: "EXACT", campaignId: "9", criterionResourceName: rn("adGroupCriteria", "55~1"), criterionStatus: "ENABLED", adGroupStatus: "ENABLED", campaignStatus: "ENABLED" }],
      negativeRules: { byCampaign: new Map(), account: [], unread: [] },
      research: { keywords: [], ranAt: over.ranAt === undefined ? "2026-12-10" : over.ranAt, location: null, seeds: [] },
    } as any,
    accounting: {
      promotions: [{ campaignId: "9", queries: [{ term: "emergency roof repair", conversions: 3 }, { term: "cheap flights", conversions: 4 }] }] as any,
      gaps: [{ service: "roof repair", terms: over.terms ?? [gapTerm("flat roof repair"), gapTerm("metal roof repair", 40), gapTerm("roof repair")] }] as any,
    },
  };
}
const terms = (f: DerivedFinding) => ((f.changePayload?.body ?? []) as any[]).map((b) => b.term);
const notes = (f: DerivedFinding) => ((f.evidence as any).notes ?? []).join(" ");

async function main() {
  let a = args();
  addKeywordPayloads(a);
  let [p, g] = a.findings as [DerivedFinding, DerivedFinding];
  ok("a converted search that is on service gets a payload, an off-service one does not", terms(p).join() === "emergency roof repair" && p.applicability === "api");
  ok("a research gap gets a payload with its ad group and date", terms(g).join() === "flat roof repair" && (g.changePayload!.body as any[])[0].adGroupResourceName === AG && (g.changePayload!.body as any[])[0].dataDate === "2026-12-10");
  ok("the dropped ones say why", /under 100/.test(notes(g)) && /already a keyword/.test(notes(g)));

  for (const [ranAt, why] of [["2026-11-01", /more than 30 days old/], [null, /no date/]] as const) {
    a = args({ ranAt });
    addKeywordPayloads(a);
    ok(`research ${ranAt ?? "undated"}: no payload, with the reason`, a.findings[1]!.changePayload === null && why.test(notes(a.findings[1]!)));
  }
  a = args({ terms: [gapTerm("gutter cleaning prices")] });
  addKeywordPayloads(a);
  ok("no fitting ad group: the finding stays without a payload", a.findings[1]!.changePayload === null && /ad group clearly fits/.test(notes(a.findings[1]!)));

  a = args({ findings: [], organic: [organic("flat roof repair"), organic("northgate roof repair"), organic("roof repair cost", { clicks: 0, position: 45 }), organic("slate roof repair", { readOn: "2026-10-01" }), organic("tile roof repair", { impressions: 30 })] });
  const added = addKeywordPayloads(a);
  ok("organic searches: non-branded, clicked or position 5-20, fresh and at volume only", added.length === 1 && terms(added[0]!).join() === "flat roof repair");

  a = args({ terms: Array.from({ length: 9 }, (_, n) => gapTerm(`${["flat", "metal", "slate", "tile", "shingle", "cedar", "copper", "rubber", "glass"][n]} roof repair`)) });
  addKeywordPayloads(a);
  ok("five new keywords per account per run", terms(a.findings[0]!).length + terms(a.findings[1]!).length === 5);
  a = args({ terms: Array.from({ length: 9 }, (_, n) => gapTerm(`${["flat", "metal", "slate", "tile", "shingle", "cedar", "copper", "rubber", "glass"][n]} roof repair`)) });
  a.input.appliedItems = new Set(["kw:flat roof repair", "kw:metal roof repair", "kw:emergency roof repair"]);
  addKeywordPayloads(a);
  const fresh = [...terms(a.findings[1]!)];
  ok("a keyword an earlier change added is not proposed again and takes none of the five",
    !terms(a.findings[0]!).includes("emergency roof repair") && fresh.length === 5 && !fresh.includes("flat roof repair") && !fresh.includes("metal roof repair"), fresh.join());

  a = args();
  const tally = skipTally();
  addKeywordPayloads(a, tally);
  ok("a converting search passed over says why on its finding", /"cheap flights" not added: no confirmed service/.test(notes(a.findings[0]!)), notes(a.findings[0]!));
  ok("…and is counted by reason", Array.from(tally.converted.values()).join() === "1");
  a = args({ findings: [], organic: [organic("flat roof repair"), organic("gutter guards")] });
  const skippedOrganic = skipTally();
  addKeywordPayloads(a, skippedOrganic);
  ok("organic searches passed over are counted by reason", skippedOrganic.organic.size === 1);
  a = args({ terms: [gapTerm("flat roof repair"), gapTerm("gutter cleaning prices"), gapTerm("metal roof repair", 20)] });
  const skippedResearch = skipTally();
  addKeywordPayloads(a, skippedResearch);
  ok("SEO-research keywords passed over are counted by reason", Array.from(skippedResearch.research.values()).join() === "1,1", skipLine("x", skippedResearch.research));
  const ran = await detectOps(args());
  const printed = ran.log.join(" ");
  ok("the SEO-research line is in the run log", /SEO-research keywords not added: \d+ because/.test(printed), printed);
  ok("the run log counts by reason and names no search", /converting searches not added: 1 because/.test(printed) && !/flights|roof/.test(printed), printed);
  ok("the line reads as counts", skipLine("x", new Map([["a", 2], ["b", 1]])) === "x not added: 2 because a · 1 because b");

  const dead = () => finding({ findingType: "dead_keyword", entityId: rn("adGroupCriteria", "55~1"), entityName: "roof leak" });
  a = args({ findings: [dead()] });
  await detectOps(a);
  ok("a dead keyword carries a pause", a.findings[0]!.changePayload?.op === "entityStatus");
  a = args({ findings: [dead()], status: "churned" });
  const churned = await detectOps(a);
  ok("a churned client gets nothing", a.findings[0]!.changePayload === null && churned.added.length === 0);
  a = args({ findings: [finding({ findingType: "thin_ad_group", entityId: "x" })], healthcare: true });
  await detectOps(a);
  ok("healthcare gets no ad copy", a.findings[0]!.changePayload === null && /written by a person/.test(notes(a.findings[0]!)));
  // A thin ad group leaves the app's writer what it needs, and never a model-written line as proof.
  const rsa = (id: string, line: string) => ({ ad_group: { resource_name: AG }, ad_group_ad: { resource_name: rn("adGroupAds", `55~${id}`), status: 2, policy_summary: { approval_status: 4 },
    ad: { type: 15, final_urls: ["https://example.com/roof"], responsive_search_ad: { headlines: [{ text: line }], descriptions: [] } } } });
  const thin = () => {
    const x = args({ findings: [finding({ findingType: "thin_ad_group", entityId: "x" })] });
    x.customer = fakeCustomer({ ad_group_ad: [rsa("1", "Roof Repair In Austin"), rsa("2", "Written Last Month")] }).customer;
    x.input.ads = [{ adGroupId: "55", adGroupName: "Roof Repair", adStrength: "GOOD" }] as any;
    x.facts = facts({ aiAdNames: [rn("adGroupAds", "55~2")], locations: ["Austin, TX"] });
    return x;
  };
  a = thin();
  await detectOps(a);
  const copy = (a.findings[0]!.evidence as any).copy;
  ok("a thin ad group asks for wording with its facts", copy?.groups.length === 1 && copy.groups[0].finalUrl === "https://example.com/roof" && copy.groups[0].keywords.join() === "roof repair" && copy.locations.join() === "Austin, TX");
  ok("an ad a model wrote is not offered as a fact", copy.groups[0].adTexts.join() === "Roof Repair In Austin" && copy.accountTexts.includes("Written Last Month") && !JSON.stringify(a.findings[0]!.changePayload).includes("Written Last Month"));
  // Below-average expected click rate or ad relevance is a reason for a new ad (T6), under the same caps.
  const scored = (component: number, bucket: "below" | "average", over: { healthcare?: boolean } = {}) => {
    const x = thin();
    x.findings = [finding({ findingType: "low_quality_score", entityId: `${CID}:low_quality_score:x`, evidence: { metrics: { qsComponent: component }, lines: [], windowStart: "2026-09-22", windowEnd: "2026-12-21" } })];
    x.input.existingKeywords = [{ text: "roof repair", matchType: "EXACT", criterionResourceName: rn("adGroupCriteria", "55~7"), criterionStatus: "ENABLED", adGroupStatus: "ENABLED", campaignStatus: "ENABLED", qsExpectedCtr: bucket, qsAdRelevance: bucket }] as any;
    x.facts = { ...x.facts, ...over };
    return x;
  };
  for (const [name, component] of [["expected click rate", 2], ["ad relevance", 3]] as const) {
    const q = scored(component, "below");
    await detectOps(q);
    ok(`below average ${name} asks for a new ad`, (q.findings[0]!.evidence as any).copy?.groups.map((g: any) => g.why).join() === "quality", JSON.stringify(q.findings[0]!.evidence));
  }
  for (const [name, q] of [["an average score", scored(2, "average")], ["a landing page score", scored(1, "below")], ["a healthcare client", scored(2, "below", { healthcare: true })]] as const) {
    await detectOps(q);
    ok(`${name} asks for no new ad`, (q.findings[0]!.evidence as any).copy == null && q.findings[0]!.changePayload === null);
  }
  const lots = thin();
  lots.input.ads = [1, 2, 3, 4, 5, 6, 7].map((n) => ({ adGroupId: String(n), adGroupName: "Roof Repair", adStrength: "GOOD" })) as any;
  const many = lots.customer.query;
  lots.customer.query = async (q: string) => (await many(q)).flatMap((r: any) => [1, 2, 3, 4, 5, 6, 7].map((n) => ({ ...r, ad_group: { resource_name: rn("adGroups", String(n)) } })));
  lots.facts = facts({ pages: [{ url: "https://example.com/roof", ok: true, readAt: "2026-12-20", texts: ["Roof repair and gutter cleaning in Austin"] }] });
  await detectOps(lots);
  ok("no more ad groups are asked for than the app reads", (lots.findings[0]!.evidence as any).copy.groups.length <= 5);
  // The allowlist gates only AI wording: an unlisted client still gets the reused ad.
  const reusable = (over: Parameters<typeof facts>[0]) => {
    const x = args({ findings: [finding({ findingType: "thin_ad_group", entityId: "x" })] });
    // Two ads share the lines, so the reused mix is not a near copy of either.
    const part = (id: string, headlines: string[], descriptions: string[]) => {
      const row = rsa(id, headlines[0]!);
      row.ad_group_ad.ad.responsive_search_ad = { headlines: headlines.map((text) => ({ text })), descriptions: descriptions.map((text) => ({ text })) } as any;
      return row;
    };
    x.customer = fakeCustomer({ ad_group_ad: [part("1", ["Roof Repair In Austin", "Serving Austin Homes"], ["Roof repair for Austin homes."]), part("2", ["Written Roof Quotes"], ["Call us today."])] }).customer;
    x.input.ads = [{ adGroupId: "55", adGroupName: "Gutter", adStrength: "GOOD" }] as any;
    x.facts = facts({ pages: [{ url: "https://example.com/roof", ok: true, readAt: "2026-12-20", texts: ["Roof repair and gutter cleaning in Austin"] }], ...over });
    return x;
  };
  for (const [who, over, asks] of [
    ["an unlisted client", { aiClient: null }, false], ["an unlisted client that reads like healthcare by its words", { aiClient: null, industry: ["Dental clinic"] }, false],
    ["an unlisted client whose AI records are unread", { aiClient: null, aiAdNames: null }, false], ["a listed client with thin facts", {}, true],
    ["a listed client whose AI records are unread", { aiAdNames: null }, false], ["a once-listed client whose AI records are unread", { aiClient: null, aiEver: true, aiAdNames: null }, false],
    ["a listed client that reads like healthcare", { industry: ["Dental clinic"] }, false],
  ] as const) {
    const x = reusable(over as Parameters<typeof facts>[0]);
    await detectOps(x);
    const body = (x.findings[0]!.changePayload?.body ?? []) as any[];
    const unread = (over as { aiAdNames?: null }).aiAdNames === null && (who.startsWith("a listed") || who.startsWith("a once"));
    ok(`${who} ${unread ? "gets no reused ad" : "gets the reused ad, labelled reused"}`, unread ? body.length === 0 : body.length === 1 && body[0].copySource === "reused" && !!(x.findings[0]!.evidence as any).copy === asks);
  }
  const dark = await detectOps(args({ findings: [], organic: null }));
  ok("a failed Search Console read keeps keyword gap rows from being closed", dark.unreadTypes.has("keyword_gap"));
  ok("a read that worked holds nothing back", !(await detectOps(args({ findings: [] }))).unreadTypes.has("keyword_gap"));
  ok("no payload ever carries a permission marker", !JSON.stringify(args().findings).includes("Permission"));
  finish("op findings");
}
main().catch((e) => { console.error(e); process.exit(1); });
