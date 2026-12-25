/** R208 operation `exact_negative`: every block reason, the thresholds, the reads and the rollback. No database, no ad platform.   npm run verify-exact-negatives */
import { candidates, verify, payloadFor, rollbackFor, DEFAULT_CLICK_TO_LEAD_DAYS, type ExactNegLive, type ExactNegInput, type ExactNegTerm, type BlockReason } from "./ads/ops/exact-negatives.js";
import { tiedTerms, clickToLeadDays, gatherExactNegatives, type TermDay, type Lead } from "./ads/ops/exact-negatives-read.js";
import { facts as opsFacts, fakeCustomer as opsAccount } from "./verify-ads-ops-fake.js";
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

// ── No fixed dollar or click floor ───────────────────────────────────────
ok("1 click past the share is one person, not a pattern", one({ searchTerms: [term({ clicks: 1, costMicros: 101_000_000 })] }).blockedBy.join() === "too_few_clicks");
ok("2 clicks past the share and past the delay is eligible", one({ searchTerms: [term({ clicks: 2, costMicros: 101_000_000 })] }).blockedBy.length === 0);
ok("$30 and 5 clicks under the share is blocked", one({ searchTerms: [term({ clicks: 5, costMicros: 30_000_000 })] }).blockedBy.join() === "below_spend_share");
ok("the threshold follows the cut value: a $50 lead makes $30 eligible", one({ searchTerms: [term({ costMicros: 30_000_000 })], economics: { customerValueCents: null, closeRatePct: null, clickToLeadDays: 14, cutValueCents: 5_000 } }).blockedBy.length === 0);
ok("the threshold follows the delay: 60 days blocks what 14 allowed", one({ economics: { customerValueCents: 200_000, closeRatePct: 10, clickToLeadDays: 90, cutValueCents: null } }).blockedBy.join() === "not_mature");

// ── The approved cost-per-lead ceiling ───────────────────────────────────
const econ = (over: Partial<ExactNegInput["economics"]>) => ({ economics: { customerValueCents: 200_000, closeRatePct: 10, clickToLeadDays: 14, cutValueCents: null, ...over } });
const spent = (micros: number, over: Partial<ExactNegInput["economics"]>) => one({ searchTerms: [term({ costMicros: micros })], ...econ(over) });
const low = spent(60_000_000, { cplCeilingCents: 5_000 });
ok("a ceiling under half a lead's value sets the threshold", low.blockedBy.length === 0 && low.thresholdsUsed.spendBasis === "cpl_ceiling" && low.thresholdsUsed.spendThresholdMicros === 50_000_000);
const high = spent(120_000_000, { cplCeilingCents: 90_000 });
ok("a ceiling over half a lead's value leaves the lead value", high.thresholdsUsed.spendBasis === "lead_value" && high.thresholdsUsed.spendThresholdMicros === 100_000_000);
ok("with no close rate the ceiling is enough", spent(60_000_000, { closeRatePct: null, cplCeilingCents: 5_000 }).blockedBy.length === 0);
ok("neither recorded is economics_unknown", spent(60_000_000, { closeRatePct: null, cplCeilingCents: null }).blockedBy.join() === "economics_unknown");
ok("a zero ceiling is unrecorded, never a threshold of nothing", spent(60_000_000, { closeRatePct: null, cplCeilingCents: 0 }).blockedBy.join() === "economics_unknown");
ok("spend at the ceiling is not past it", spent(50_000_000, { cplCeilingCents: 5_000 }).blockedBy.join() === "below_spend_share");

// ── Recorded names, and what the client targets on purpose ───────────────
const named = candidates(input({ searchTerms: [term({ term: "kinetic marketing agency", costMicros: 41_000_000 }), term({ term: "Empower marketing", costMicros: 41_000_000 })], competitorNames: ["Kinetic"], otherClientNames: ["empower"] }));
ok("a candidate comes from a recorded competitor name", named.some((c) => c.term === "kinetic marketing agency" && c.thresholdsUsed.namedBusiness && !c.blockedBy.length));
ok("a candidate comes from another client's name (Empower)", named.some((c) => c.term === "Empower marketing" && c.thresholdsUsed.namedBusiness && !c.blockedBy.length));
const rivalTerm = term({ term: "kinetic marketing agency" });
ok("the client's own competitor keyword is protected", one({ searchTerms: [rivalTerm], liveKeywords: [{ text: "kinetic", matchType: "PHRASE", campaignId: "2" }] }).blockedBy.includes("deliberate_target"));
ok("a campaign bidding on rivals is protected", one({ searchTerms: [rivalTerm], competitorNames: ["kinetic", "wpp"], liveKeywords: [{ text: "wpp", matchType: "PHRASE", campaignId: "1" }] }).blockedBy.includes("deliberate_target"));
ok("a competitor campaign by name is protected", one({ searchTerms: [{ ...rivalTerm, campaignName: "Competitors" }] }).blockedBy.includes("deliberate_target"));

// ── 34 phrase negatives added by hand: never a duplicate ─────────────────
const HAND = ["kinetic marketing cincinnati", "mktg cincinnati", "synergistic cincinnati", "wpp cincinnati", "99 exposure cincinnati", "agar cincinnati",
  "ignite marketing solutions reviews", "4th dimension marketing", "mindgruve cincinnati", "valora rise", "wovenworks cincinnati", "8451 cincinnati",
  "pl marketing cincinnati", "empower cincinnati"];
const handInput = { searchTerms: HAND.map((t) => term({ term: t })), competitorNames: ["kinetic", "wpp"] };
ok("control: without the negatives every fixture term is eligible", candidates(input(handInput)).filter((c) => !c.blockedBy.length).length === HAND.length);
const phrased = candidates(input({ ...handInput, existingNegatives: new Map([["1", HAND.map((text) => ({ text, matchType: "PHRASE" as const }))]]) }));
ok("every fixture term is already_negated", phrased.length === HAND.length && phrased.every((c) => c.blockedBy.includes("already_negated")));
ok("no candidate is eligible", phrased.every((c) => c.blockedBy.length > 0));
const broad = candidates(input({ searchTerms: [term({ term: "best mktg firm cincinnati" })], existingNegatives: new Map([["1", [{ text: "cincinnati mktg", matchType: "BROAD" as const }]]]) }));
ok("a broad negative covers it too", broad[0]!.blockedBy.includes("already_negated"));
const event = (operation: string, actorKind: string, text: string) => ({ campaignId: "1", operation, actorKind,
  oldResourceJson: operation === "REMOVE" ? JSON.stringify({ campaignCriterion: { negative: true, keyword: { text, matchType: "PHRASE" } } }) : null,
  newResourceJson: operation === "CREATE" ? JSON.stringify({ campaign_criterion: { negative: true, keyword: { text, match_type: 3 } } }) : null });
const byHand = candidates(input({ ...handInput, humanChangeEvents: HAND.map((t) => event("CREATE", "person", t)) }));
ok("negatives a person added read as human_changed", byHand.every((c) => c.blockedBy.includes("human_changed")));
ok("a negative a person removed reads as human_changed", one({ humanChangeEvents: [event("REMOVE", "person", "widget repair")] }).blockedBy.includes("human_changed"));
ok("a negative this system added is not a person's change", !one({ humanChangeEvents: [event("CREATE", "api", "widget repair")] }).blockedBy.includes("human_changed"));

// ── The re-check just before the write ───────────────────────────────────
const live: ExactNegLive = { existingNegatives: new Map(), liveKeywords: [], leadTiedTerms: [], humanChangeEvents: [], termMetrics: { conversions: 0, allConversions: 0 } };
ok("verify passes when nothing changed", verify(clean, live).ok);
const rejects = (name: string, reason: BlockReason, over: Partial<ExactNegLive>) => {
  const v = verify(clean, { ...live, ...over });
  ok(`verify rejects: ${name}`, !v.ok && v.reason === reason, JSON.stringify(v));
};
rejects("newly negated", "already_negated", { existingNegatives: new Map([["1", [{ text: "cheap widget repair", matchType: "EXACT" as const }]]]) });
rejects("converted since", "converted", { termMetrics: { conversions: 0, allConversions: 1 } });
rejects("became a keyword", "matches_live_keyword", { liveKeywords: [{ text: "cheap widget repair", matchType: "EXACT" }] });
rejects("tied to a lead", "tied_to_lead_or_deal", { leadTiedTerms: ["Cheap widget repair"] });
rejects("a person changed it", "human_changed", { humanChangeEvents: [event("REMOVE", "person", "cheap widget repair")] });
rejects("lead data unread", "lead_data_unread", { leadTiedTerms: null });
rejects("metrics unread", "inputs_unread", { termMetrics: null });
rejects("negatives unread", "inputs_unread", { existingNegatives: null });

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
ok("the negative is read back", applied.log.some((l) => l.includes("APPLIED and read back")));
const blindAds = (answer: () => unknown[]) => {
  let written = false;
  return {
    query: async (q: string) => (written && /FROM campaign_criterion/.test(q) ? answer() : ads.query(q)),
    campaignCriteria: { create: async (p: any[], o?: { validate_only?: boolean }) => { if (!o?.validate_only) written = true; return o?.validate_only ? {} : { results: p.map(() => ({ resource_name: "customers/9/campaignCriteria/1~700" })) }; } },
  };
};
const twice = async (answer: () => unknown[]) => { account.length = 0; const r = await applyChangeSet(blindAds(answer), "9", cs, quiet); account.length = 0; return r.log.join("\n"); };
ok("a criterion that is not there reads as not confirmed", /but the read-back did not find/.test(await twice(() => [])));
ok("a failed read-back is said to be unread, not confirmed", /could not be read/.test(await twice(() => { throw new Error("down"); })));
account.length = 0;
const budgetAds = (held: number) => ({
  query: async (q: string) => (/FROM campaign_budget/.test(q) ? [{ campaign_budget: { resource_name: "customers/9/campaignBudgets/1", amount_micros: held } }]
    : [{ campaign: { id: 1, name: "Search" }, campaign_budget: { resource_name: "customers/9/campaignBudgets/1", amount_micros: 100_000_000 } }]),
  campaignBudgets: { update: async () => ({}) },
});
const raise = { client: "x", budgets: [{ campaign: "Search", newDailyUsd: 110, fromDailyMicros: 100_000_000, reason: "r" }] };
ok("a budget is read back", (await applyChangeSet(budgetAds(110_000_000), "9", raise, quiet)).log.some((l) => l.includes("APPLIED and read back")));
ok("a budget that did not land says so", (await applyChangeSet(budgetAds(100_000_000), "9", raise, quiet)).log.some((l) => l.includes("but the read-back did not")));
const again = await applyChangeSet(ads, "9", cs, quiet);
account.push({ rn: "customers/9/campaignCriteria/1~99", text: "cheap widget repair", type: "PHRASE" });
await rollbackChangeSet(ads, again.priorValues, quiet);
ok("rollback removes only the criterion apply recorded", account.length === 1 && account[0]!.type === "PHRASE");
account.push({ rn: "customers/9/campaignCriteria/1~100", text: "cheap widget repair", type: "EXACT" });
await applyChangeSet(ads, "9", { client: "x", removeCampaignNegatives: clean.rollback.body }, quiet);
ok("the candidate's rollback op removes the exact one and leaves the phrase", account.length === 1 && account[0]!.type === "PHRASE");

// payloadFor -> apply -> rollbackFor -> rollback
account.length = 0;
account.push({ rn: "customers/9/campaignCriteria/1~500", text: "something else", type: "PHRASE" });
const payload = payloadFor(clean);
ok("payloadFor is the existing add op, one exact term", payload.op === "campaignNegatives" && payload.body[0]!.matchType === "EXACT" && payload.body[0]!.keywords.length === 1);
const wrote = await applyChangeSet(ads, "9", { client: "x", [payload.op]: payload.body }, quiet);
const made = wrote.priorValues[0] as { resourceNames: string[] };
const undo = rollbackFor({ campaignName: clean.campaignName, criterionResourceName: made.resourceNames[0]! });
ok("rollbackFor matches what apply records", JSON.stringify(undo) === JSON.stringify(wrote.priorValues));
await rollbackChangeSet(ads, JSON.parse(JSON.stringify(undo)), quiet);
ok("the round trip leaves the account as it was", account.length === 1 && account[0]!.text === "something else");
let refused = false;
try { rollbackFor({ campaignName: "Search", criterionResourceName: "" }); } catch { refused = true; }
ok("rollbackFor refuses without a recorded criterion", refused);
const unreadAccount = await gatherExactNegatives({
  c: fakeDb(null), customer: fakeCustomer, clientId: "c", clientName: "Northgate", accountId: "9", now: new Date("2026-12-21T12:00:00Z"),
  platformInput: { ...platformInput, negativeRules: { byCampaign: new Map(), account: [], unread: ["account-level negatives"] } },
});
ok("account-level negatives unread: inputs_unread, nothing filed", unreadAccount.findings.length === 0 && unreadAccount.candidates[0]!.blockedBy.includes("inputs_unread"));

// ── Looked at again just before the write ────────────────────────────────
const TERM = "cheap widget repair";
const world = (o: { converting?: string[]; terms?: string[]; keyword?: string; negative?: string; changes?: any[]; unreadable?: string[] } = {}) => {
  const f = opsAccount({
    campaign: [{ campaign: { id: 1, name: "Search", status: 2, resource_name: "customers/1234567890/campaigns/1" } }],
    ad_group_criterion: o.keyword ? [{ ad_group_criterion: { resource_name: "customers/1234567890/adGroupCriteria/7~1", keyword: { text: o.keyword, match_type: 2 }, status: 2 }, ad_group: { status: 2 }, campaign: { id: 1, status: 2 } }] : [],
    campaign_criterion: o.negative ? [{ campaign: { id: 1 }, campaign_criterion: { resource_name: "customers/1234567890/campaignCriteria/1~5", keyword: { text: o.negative, match_type: 3 } } }] : [],
    change_event: o.changes ?? [],
  }, o.unreadable ?? []);
  const query = f.customer.query;
  f.customer.query = async (q: string) => {
    if (!/FROM search_term_view/.test(q)) return query(q);
    if (o.unreadable?.includes("search_term_view")) throw new Error("down");
    return /all_conversions > 0/.test(q) ? (o.converting ?? []).map((t) => ({ search_term_view: { search_term: t }, metrics: { all_conversions: 1 } }))
      : (o.terms ?? []).map((t) => ({ search_term_view: { search_term: t }, campaign: { id: 1 }, ad_group: { id: 7 }, segments: { date: "2026-12-01" }, metrics: { clicks: 1 } }));
  };
  return f;
};
const write = (f: ReturnType<typeof world>, matchType: string, over: Parameters<typeof opsFacts>[0] = {}) => applyChangeSet(f.customer, "1234567890",
  { client: "x", campaignNegatives: [{ campaign: "Search", matchType, reason: "r", keywords: [TERM] }] }, { apply: true, onLog: () => {}, facts: opsFacts(over) });
const lead1 = { submittedOn: "2026-12-01", utmTerm: TERM, disqualified: false, click: null };
for (const type of ["EXACT", "PHRASE"]) {
  const still = world();
  await write(still, type);
  ok(`${type}: nothing changed since, so it is written`, still.writes.length === 1);
  for (const [name, f, want, over] of [
    ["converted since", world({ converting: [TERM] }), /converted/, {}],
    ["tied to a lead since", world(), /lead/, { leads: [lead1] }],
    ["now a live keyword", world({ keyword: TERM }), /keyword/, {}],
    ["already negated", world({ negative: "widget repair" }), /already blocks/, {}],
    ["unread leads", world(), /could not be read/, { leads: null }],
    ["unread searches", world({ unreadable: ["search_term_view"] }), /down/, {}],
    ["unread keywords", world({ unreadable: ["ad_group_criterion"] }), /could not read/, {}],
    ["unread negatives", world({ unreadable: ["campaign_criterion"] }), /could not read/, {}],
    ["churned", world(), /churned/, { clientStatus: "churned" }],
  ] as const) {
    const said = await write(f, type, over as Parameters<typeof opsFacts>[0]).then(() => "written", (e) => String(e.message));
    ok(`${type}: refused, ${name}`, f.writes.length === 0 && want.test(said), said);
  }
}
const noHistory = world({ unreadable: ["change_event"] });
ok("EXACT: an unread change history refuses", await write(noHistory, "EXACT").then(() => false, () => noHistory.writes.length === 0));

if (failures) process.exit(1);
console.log("\nAll checks passed.");
