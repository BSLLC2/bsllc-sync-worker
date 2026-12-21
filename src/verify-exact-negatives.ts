/** R208 operation `exact_negative`: every block reason, the thresholds, the reads and the rollback. No database, no ad platform.   npm run verify-exact-negatives */
import { candidates, DEFAULT_CLICK_TO_LEAD_DAYS, type ExactNegInput, type ExactNegTerm, type BlockReason } from "./ads/ops/exact-negatives.js";
import { tiedTerms, clickToLeadDays, gatherExactNegatives, type TermDay, type Lead } from "./ads/ops/exact-negatives-read.js";
import { applyChangeSet, rollbackChangeSet } from "./apply-ads-changes.js";

let failures = 0;
function ok(name: string, cond: boolean, detail = "") {
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${cond || !detail ? "" : ` :: ${detail}`}`);
  if (!cond) failures++;
}

const term = (over: Partial<ExactNegTerm> = {}): ExactNegTerm => ({
  campaignId: "1", campaignName: "Search", term: "cheap widget repair", clicks: 3, costMicros: 120_000_000,
  conversions: 0, allConversions: 0, firstSeen: "2026-10-01", ...over,
});
// Value of one lead: $2,000 x 10% = $200. Half is $100, a fifth is $40.
const input = (over: Partial<ExactNegInput> = {}): ExactNegInput => ({
  searchTerms: [term()], existingNegatives: new Map(), protectedPatterns: [], brandPatterns: ["northgate"],
  confirmedServices: [{ name: "boiler installation", note: null }], liveKeywords: [{ text: "boiler fitter", matchType: "PHRASE" }],
  deliberateTargets: [], leadTiedTerms: [], economics: { customerValueCents: 200_000, closeRatePct: 10, clickToLeadDays: 14, cutValueCents: null },
  humanChangeEvents: [], competitorNames: ["kinetic"], otherClientNames: ["empower", "abc"], now: new Date("2026-12-21T12:00:00Z"), ...over,
});
const one = (over: Partial<ExactNegInput> = {}) => candidates(input(over))[0]!;
const blocked = (reason: BlockReason, over: Partial<ExactNegInput>) => {
  const b = one(over).blockedBy;
  ok(`blocked: ${reason}`, b.includes(reason), b.join());
};

const clean = one();
ok("a term past the share, mature and unprotected is eligible", clean.blockedBy.length === 0, clean.blockedBy.join());
ok("the payload is an exact negative on the spending campaign", clean.payload.op === "campaignNegatives" && clean.payload.body[0]!.matchType === "EXACT"
  && clean.payload.body[0]!.campaign === "Search" && clean.payload.body[0]!.keywords.join() === "cheap widget repair");
ok("the rollback names that term, exact, on that campaign", clean.rollback.op === "removeCampaignNegatives" && clean.rollback.body[0]!.matchType === "EXACT");
ok("the saving is this term's spend per 30 days", clean.expectedEffect.savedMicrosPer30d === 40_000_000);

blocked("protected", { protectedPatterns: ["widget"] });
blocked("brand", { searchTerms: [term({ term: "northgate repair" })] });
blocked("service", { searchTerms: [term({ term: "boiler installation cost" })] });
blocked("already_negated", { existingNegatives: new Map([["1", [{ text: "widget", matchType: "PHRASE" as const }]]]) });
blocked("human_changed", { humanChangeEvents: [{ campaignId: "1", operation: "REMOVE", oldResourceJson: JSON.stringify({ campaignCriterion: { negative: true, keyword: { text: "Cheap Widget Repair" } } }), newResourceJson: null }] });
blocked("human_changed", { humanChangeEvents: [{ campaignId: "1", operation: "CREATE", oldResourceJson: null, newResourceJson: JSON.stringify({ ad_group_criterion: { keyword: { text: "cheap widget repair" } } }) }] });
blocked("not_mature", { searchTerms: [term({ firstSeen: "2026-12-10" })] });
blocked("economics_unknown", { economics: { customerValueCents: null, closeRatePct: 10, clickToLeadDays: 14, cutValueCents: null } });
blocked("converted", { searchTerms: [term(), term({ campaignId: "2", allConversions: 0.5 })] });
blocked("converted", { searchTerms: [term({ conversions: 1 })] });
blocked("matches_live_keyword", { liveKeywords: [{ text: "+cheap +widget repair", matchType: "BROAD" }] });
blocked("deliberate_target", { deliberateTargets: ["widget repair"] });
blocked("deliberate_target", { searchTerms: [term({ term: "kinetic repair" })], liveKeywords: [{ text: "kinetic", matchType: "EXACT" }] });
blocked("tied_to_lead_or_deal", { leadTiedTerms: ["cheap widget repair"] });
blocked("lead_data_unread", { leadTiedTerms: null });
blocked("below_spend_share", { searchTerms: [term({ costMicros: 100_000_000 })] });
blocked("inputs_unread", { humanChangeEvents: null });
blocked("inputs_unread", { existingNegatives: null });
blocked("inputs_unread", { confirmedServices: null });

const at = (t: string, cost: number) => one({ searchTerms: [term({ term: t, costMicros: cost })] });
ok("a competitor's name passes at the lower share", at("kinetic marketing", 41_000_000).blockedBy.length === 0);
ok("another client's name passes at the lower share", at("empower marketing", 41_000_000).blockedBy.length === 0);
ok("below the lower share a name is still blocked", at("kinetic marketing", 40_000_000).blockedBy.includes("below_spend_share"));
ok("another client's name under 4 letters gets the normal share", at("abc repair", 41_000_000).blockedBy.includes("below_spend_share"));
ok("a name still has to be mature", one({ searchTerms: [term({ term: "kinetic marketing", firstSeen: "2026-12-10" })] }).blockedBy.includes("not_mature"));
const noDelay = { economics: { customerValueCents: 200_000, closeRatePct: 10, clickToLeadDays: null, cutValueCents: null } };
const d = one({ ...noDelay, searchTerms: [term({ firstSeen: "2026-11-22" })] });
ok("unknown delay uses the default and says so", d.thresholdsUsed.clickToLeadDays === DEFAULT_CLICK_TO_LEAD_DAYS && d.thresholdsUsed.clickToLeadSource === "default" && d.blockedBy.includes("not_mature"));
ok("past the default it is mature", one({ ...noDelay, searchTerms: [term({ firstSeen: "2026-11-20" })] }).blockedBy.length === 0);
ok("a term nobody clicked is not a candidate", candidates(input({ searchTerms: [term({ clicks: 0 })] })).length === 0);

// ── Lead ties and the delay, from the lead record ────────────────────────
const tday: TermDay = { ...term(), adGroupId: "7", matchedKeyword: "boiler fitter", firstSeen: "2026-10-01" };
const kws = [{ text: "boiler fitter", criterionResourceName: "customers/9/adGroupCriteria/7~55" }, { text: "plumber", criterionResourceName: "customers/9/adGroupCriteria/7~56" }] as any;
const lead = (over: Partial<NonNullable<Lead["click"]>> = {}, more: Partial<Lead> = {}): Lead => ({
  submittedOn: "2026-10-03", utmTerm: null, disqualified: false, click: { date: "2026-10-01", campaignId: "1", adGroupId: "7", criterionId: "55", ...over }, ...more,
});
ok("a lead's click on that day through that keyword ties the term", tiedTerms([tday], [lead()], kws).length === 1);
ok("another keyword, day or ad group does not", tiedTerms([tday], [lead({ criterionId: "56" }), lead({ date: "2026-10-02" }), lead({ adGroupId: "8" })], kws).length === 0);
ok("a disqualified lead does not", tiedTerms([tday], [lead({}, { disqualified: true })], kws).length === 0);
ok("too few leads say nothing about delay", clickToLeadDays([lead()], null) === null);
ok("ten placed leads give their median delay", clickToLeadDays(Array.from({ length: 10 }, () => lead()), null) === 2);

// ── The read layer: what cannot be read holds everything ─────────────────
const platformInput = {
  windowStart: "2026-09-22", windowEnd: "2026-12-20", campaigns: [{ id: "1" }], existingKeywords: [],
  negativeRules: { byCampaign: new Map(), account: [], unread: [] }, services: { services: [] }, conversionLag: null,
  economics: { customerValueCents: 200_000, closeRatePct: 10 },
} as any;
const fakeCustomer = { query: async () => [{ campaign: { id: 1, name: "Search" }, ad_group: { id: 7 }, search_term_view: { search_term: "cheap widget repair" }, segments: { date: "2026-10-01" }, metrics: { clicks: 3, cost_micros: 120_000_000, conversions: 0, all_conversions: 0 } }] };
const fakeDb = (fail: RegExp | null, status = "active") => ({
  async query(sql: string) {
    if (fail?.test(sql)) throw new Error("read failed");
    if (/SELECT status FROM clients/.test(sql)) return { rows: [{ status }] };
    if (/FROM ads_click_scans/.test(sql)) return { rows: [{ covered_from: "2026-09-22", covered_to: "2026-12-20", ok: true }] };
    if (/FROM ads_change_scans/.test(sql)) return { rows: [{ covered_to: "2026-12-21", ok: true }] };
    if (/ads_protected_terms, ads_competitor_terms/.test(sql)) return { rows: [{ name: "Northgate", aliases: null, seo_domain: null, ads_protected_terms: null, ads_competitor_terms: null }] };
    return { rows: [] };
  },
}) as any;
const gather = (fail: RegExp | null, status?: string) => gatherExactNegatives({
  c: fakeDb(fail, status), customer: fakeCustomer, clientId: "c", clientName: "Northgate", accountId: "9", platformInput, now: new Date("2026-12-21T12:00:00Z"),
});
const good = await gather(null);
ok("read whole: one finding, typed and carrying the operation", good.unread === null && good.findings.length === 1
  && good.findings[0]!.findingType === "exact_negative_term" && good.findings[0]!.evidence.operation === "exact_negative", JSON.stringify(good.candidates[0]?.blockedBy));
for (const [what, re] of [["leads", /FROM web_inquiries/], ["CRM records", /FROM lead_attributions/], ["the click map", /FROM ads_click_map/], ["change history", /FROM ads_change_events/]] as const) {
  const r = await gather(re);
  ok(`could not read ${what}: held, not cleared`, r.findings.length === 0 && /could not read/.test(r.unread ?? ""));
}
ok("a churned client gets nothing", (await gather(null, "churned")).findings.length === 0);

// ── Write and undo, through the guarded apply path ───────────────────────
const account: { rn: string; text: string; type: string }[] = [{ rn: "customers/9/campaignCriteria/1~1", text: "cheap widget repair", type: "PHRASE_KEPT" }];
let next = 2;
const ads = {
  async query(q: string) {
    if (/FROM campaign_criterion/.test(q)) return account.map((a) => ({ campaign_criterion: { resource_name: a.rn, keyword: { text: a.text, match_type: a.type } } }));
    return [{ campaign: { id: 1, name: "Search", resource_name: "customers/9/campaigns/1" } }];
  },
  campaignCriteria: {
    async create(p: any[], o?: { validate_only?: boolean }) {
      if (o?.validate_only) return {};
      return { results: p.map((x) => { const rn = `customers/9/campaignCriteria/1~${next++}`; account.push({ rn, text: x.keyword.text, type: x.keyword.match_type }); return { resource_name: rn }; }) };
    },
    async remove(names: string[], o?: { validate_only?: boolean }) {
      if (!o?.validate_only) for (const n of names) account.splice(account.findIndex((a) => a.rn === n), 1);
      return {};
    },
  },
};
const quiet = { apply: true, onLog: () => {} };
account.length = 0;
const cs = { client: "x", campaignNegatives: clean.payload.body };
await applyChangeSet(ads, "9", cs, { apply: false, onLog: () => {} });
ok("a dry run writes nothing", account.length === 0);
const applied = await applyChangeSet(ads, "9", cs, quiet);
ok("apply writes one exact negative", account.length === 1 && account[0]!.type === "EXACT");
account.push({ rn: "customers/9/campaignCriteria/1~99", text: "cheap widget repair", type: "PHRASE" });
await rollbackChangeSet(ads, applied.priorValues, quiet);
ok("rollback removes only the criterion apply recorded", account.length === 1 && account[0]!.type === "PHRASE");
account.push({ rn: "customers/9/campaignCriteria/1~100", text: "cheap widget repair", type: "EXACT" });
await applyChangeSet(ads, "9", { client: "x", removeCampaignNegatives: clean.rollback.body }, quiet);
ok("the candidate's rollback op removes the exact one and leaves the phrase", account.length === 1 && account[0]!.type === "PHRASE");

if (failures) process.exit(1);
console.log("\nAll checks passed.");
