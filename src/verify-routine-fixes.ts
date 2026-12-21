/** R208: routine fixes on the client's consent. No database, no ad platform.   npm run verify-routine-fixes */
import { evaluate, type AuditInput, type SearchTermRow } from "./ads/rules.js";
import { ROUTINE_AUTO_CLASSES, ROUTINE_APPROVER, offOfferFamily, cutValueCents, personStopped } from "./ads/routine-fixes.js";
import { autoApproveRoutine, routineFixesConsentFor } from "./ads/store.js";
import { GoogleAdsAdapter } from "./ads/google-ads-adapter.js";
import { applyOne, type Pending } from "./ads-apply-approved.js";

let failures = 0;
function ok(name: string, cond: boolean, detail = "") {
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${cond || !detail ? "" : ` :: ${detail}`}`);
  if (!cond) failures++;
}

// ── Detection ──────────────────────────────────────────────────────────────
const term = (t: string, over: Partial<SearchTermRow> = {}): SearchTermRow => ({
  term: t, campaignId: "1", campaignName: "Search", adGroupName: "G", costMicros: 4_000_000, clicks: 1, conversions: 0, allConversions: 0, ...over,
} as SearchTermRow);

const input = (over: Partial<AuditInput> = {}): AuditInput => ({
  platform: "google_ads", accountId: "1", windowStart: "2026-09-22", windowEnd: "2026-12-20",
  campaigns: [], searchTerms: [], keywords: [], ads: [], existingNegatives: new Set(), negativesByCampaign: new Map(),
  protectedPatterns: ["bs llc", "bsllc"], competitorNames: ["Kinetic"], otherClientBrandPatterns: ["empower", "abc"],
  ...over,
});
const classes = (i: AuditInput) => evaluate(i).map((f) => `${f.findingType}:${f.entityName}`);

ok("the auto list is the four classes", ROUTINE_AUTO_CLASSES.join() === "negative_brand_name,negative_off_offer,reenable_planned,pause_keyword_past_cut");
const brand = evaluate(input({ searchTerms: [term("kinetic marketing agency"), term("empower marketing"), term("bs llc empower"), term("abc plumbing")] }));
ok("a recorded competitor name is a negative, with no dollar floor", brand.some((f) => f.entityName === "kinetic marketing agency" && f.changePayload?.routineClass === "negative_brand_name"));
ok("another client's name is a negative", brand.some((f) => f.entityName === "empower marketing"));
ok("the client's own name never is", !brand.some((f) => f.entityName === "bs llc empower"));
ok("another client's name under 4 letters is skipped", !brand.some((f) => f.entityName === "abc plumbing"));
ok("a converting search is never blocked", classes(input({ searchTerms: [term("kinetic marketing", { conversions: 1 })] })).length === 0);
ok("a phrase that would block a converting search is not raised", classes(input({ searchTerms: [term("kinetic marketing"), term("best kinetic marketing", { conversions: 1 })] })).length === 0);
ok("no click, no negative", classes(input({ searchTerms: [term("kinetic marketing", { clicks: 0 })] })).length === 0);
ok("already negated is not raised", classes(input({ searchTerms: [term("kinetic marketing")], negativesByCampaign: new Map([["1", new Set(["kinetic"])]]) })).length === 0);
ok("unread negatives: silent", classes(input({ searchTerms: [term("kinetic marketing")], negativesByCampaign: null, existingNegatives: null })).length === 0);
const off = evaluate(input({ searchTerms: [term("marketing agency jobs"), term("how to run ads"), term("free consultation marketing"), term("seo jobs")],
  services: { services: [{ name: "seo", note: null }], confirmedBy: "a", confirmedAt: "2026-01-01", candidatesWaiting: 0 } }));
ok("job searches and how-to searches are off-offer", off.filter((f) => f.changePayload?.routineClass === "negative_off_offer").length === 2, off.map((f) => f.entityName).join());
ok("a term carrying a confirmed service is never blocked", !off.some((f) => f.entityName === "seo jobs"));
ok("a free consultation is a buyer", offOfferFamily("free consultation") === null && offOfferFamily("free seo template") === "diy_or_free");

ok("a broken conversion column blocks nothing", classes(input({ searchTerms: [term("kinetic marketing")], tracking: { status: "NOT_CONVERSION_TRACKED", actions: [] } as any })).every((c) => !c.startsWith("negative_")));

const plan = [{ campaignName: "Search", adGroupName: "Branding", entity: "ad_group", plannedStatus: "ENABLED", activeFrom: null, source: "checklist" }];
const group = { id: "9", name: "Branding", status: "PAUSED", campaignId: "1", campaignName: "Search", campaignStatus: "ENABLED" };
ok("planned and paused is raised", evaluate(input({ planEntities: plan, adGroups: [group] })).some((f) => f.changePayload?.routineClass === "reenable_planned"));
ok("planned for later is not", classes(input({ planEntities: [{ ...plan[0]!, activeFrom: "2027-01-01" }], adGroups: [group] })).length === 0);
ok("plan unread: silent", classes(input({ planEntities: null, adGroups: [group] })).length === 0);

const kw = { criterionResourceName: "customers/1/adGroupCriteria/2~3", text: "ad agency", matchType: "PHRASE", qualityScore: 7, campaignId: "1", campaignName: "Search", adGroupName: "G", costMicros: 300_000_000, clicks: 10, conversions: 0, finalUrls: [] };
const camp = { id: "1", name: "Search", status: "ENABLED", channelType: "SEARCH", dailyBudgetMicros: 40_000_000, costMicros: 900_000_000, clicks: 200, conversions: 5 } as any;
const tracking = { status: "CONVERSION_TRACKING_MANAGED_BY_SELF", actions: [{ id: "1", name: "Lead", status: "ENABLED", category: "SUBMIT_LEAD_FORM", actionType: "WEBPAGE", primaryForGoal: true, countsIntoConversionsColumn: true, conversionsInWindow: 5 }] } as any;
const econ = (v: number | null) => ({ customerValueCents: v, closeRatePct: v ? 10 : null, cplCeilingCents: null, cplCeilingMonth: null, customerValueFromClient: true }) as any;
const dead = (v: number | null) => evaluate(input({ campaigns: [camp], keywords: [kw], tracking, economics: econ(v) })).find((f) => f.findingType === "dead_keyword");
ok("cut value is close rate times value", cutValueCents({ customerValueCents: 200_000, closeRatePct: 10 }) === 20_000);
ok("keyword past a recorded lead value gets a pause", dead(200_000)?.changePayload?.routineClass === "pause_keyword_past_cut");
ok("no recorded value: no pause proposed", !dead(null)?.changePayload);

ok("a person's rejection, hold or undo stops the consent", personStopped([{ action: "dismissed", actor: "a@b.co" }]) && personStopped([{ action: "held_set", actor: "a@b.co" }]) && personStopped([{ action: "rolled_back", actor: "job" }])
  && !personStopped([{ action: "dismissed", actor: "ads-findings-run" }, { action: "held_set", actor: "a@b.co" }, { action: "held_cleared", actor: "a@b.co" }]));

// ── Consent, approval and apply, on a fake database and a fake account ──────
interface World { consent: string | null; status: string; finding: string; approvedBy: string | null; events: { action: string; actor: string }[]; mutations: string[] }
const world = (over: Partial<World> = {}): World => ({ consent: "on", status: "launch", finding: "proposed", approvedBy: null, events: [], mutations: [], ...over });
const db = (w: World) => ({
  async query(sql: string, p: unknown[] = []) {
    const rows = (r: unknown[]) => ({ rows: r });
    if (/SELECT status FROM clients/.test(sql)) return rows([{ status: w.status }]);
    if (/routine_fixes_consent AS v/.test(sql)) { if (w.consent === "missing") throw new Error("column does not exist"); return rows([{ v: w.consent }]); }
    if (/ads_write_authority|write_authority/.test(sql)) return rows([{ name: "BS LLC", ads_write_authority: "changes", value: "changes" }]);
    if (/FROM ads_finding_events/.test(sql)) return rows(w.events);
    if (/SET status = 'approved'/.test(sql)) { if (w.finding !== "proposed") return rows([]); w.finding = "approved"; w.approvedBy = String(p[1]); return rows([{ id: "f" }]); }
    if (/SET status = 'proposed'/.test(sql)) { w.finding = "proposed"; w.approvedBy = null; return rows([]); }
    if (/status = 'verifying'/.test(sql)) { w.finding = "verifying"; return rows([]); }
    if (/INSERT INTO ads_finding_events/.test(sql)) { w.events.push({ action: String(p[1]), actor: String(p[2]) }); return rows([]); }
    if (/customer_value_cents, customer_value_source/.test(sql)) return rows([{ customer_value_cents: 200_000, close_rate_pct: 10 }]);
    if (/INSERT INTO client_activity_log/.test(sql)) { w.events.push({ action: "activity", actor: "log" }); return rows([]); }
    return rows([]);
  },
}) as any;

const account = (w: World, live: { groupPaused?: boolean; spend?: number; negatives?: string[] } = {}) => {
  const mutate = (name: string) => async (_: unknown, o?: { validate_only?: boolean }) => { if (!o?.validate_only) w.mutations.push(name); return { results: [{ resource_name: "rn" }] }; };
  const customer = {
    async query(q: string) {
      if (/FROM ad_group\s/.test(q)) return live.groupPaused === false ? [] : [{ ad_group: { resource_name: "ag" } }];
      if (/FROM keyword_view/.test(q)) return [{ metrics: { cost_micros: live.spend ?? 300_000_000, conversions: 0 } }];
      if (/FROM ad_group_criterion/.test(q)) return [{ ad_group_criterion: { status: "ENABLED" } }];
      if (/FROM campaign_criterion/.test(q)) return (live.negatives ?? []).map((text) => ({ campaign_criterion: { keyword: { text } } }));
      if (/FROM campaign\b/.test(q)) return [{ campaign: { id: 1, resource_name: "c", name: "Search" } }];
      return [];
    },
    campaignCriteria: { create: mutate("negative") }, adGroups: { update: mutate("adgroup") }, adGroupCriteria: { update: mutate("keyword") },
  };
  const a = new GoogleAdsAdapter({ Customer: () => customer } as any, { loginCustomerId: "1", refreshToken: "x" }, () => {});
  a.verify = async () => ({ metrics: {}, windowStart: "", windowEnd: "" });
  return () => a;
};

const PAYLOADS: Record<string, { op: string; body: unknown; routineClass?: string }> = {
  negative_brand_name: { op: "campaignNegatives", routineClass: "negative_brand_name", body: [{ campaign: "Search", matchType: "PHRASE", reason: "r", keywords: ["kinetic marketing agency"] }] },
  negative_off_offer: { op: "campaignNegatives", routineClass: "negative_off_offer", body: [{ campaign: "Search", matchType: "PHRASE", reason: "r", keywords: ["agency jobs"] }] },
  reenable_planned: { op: "adGroupStatuses", routineClass: "reenable_planned", body: [{ campaign: "Search", adGroup: "Branding", status: "ENABLED", reason: "r" }] },
  pause_keyword_past_cut: { op: "keywordStatuses", routineClass: "pause_keyword_past_cut", body: [{ campaign: "Search", keyword: "ad agency", resourceName: "k", status: "PAUSED", cutMicros: 200_000_000, reason: "r" }] },
};
const pending = (w: World, cls: string): Pending => ({
  id: "f", client_id: "c", platform: "google_ads", account_id: "1", entity_type: "account", entity_id: "e", title: cls,
  change_payload_json: JSON.stringify(PAYLOADS[cls]), rollback_json: null, approved_by: w.approvedBy, evidence_json: null,
});
const quiet = async <T>(fn: () => Promise<T>) => { const l = console.log; console.log = () => {}; try { return await fn(); } finally { console.log = l; } };

for (const cls of ROUTINE_AUTO_CLASSES) {
  const run = async (w: World, between?: () => void, live?: Parameters<typeof account>[1]) => {
    const approved = await autoApproveRoutine(db(w), "f", "c", cls);
    between?.();
    if (approved) await quiet(() => applyOne(db(w), pending(w, cls), account(w, live), false));
    return approved;
  };
  let w = world();
  ok(`${cls}: consent on is approved and applied`, (await run(w)) && w.mutations.length === 1 && w.finding === "verifying" && w.events.some((e) => e.action === "activity"), JSON.stringify(w));
  w = world({ consent: null });
  ok(`${cls}: consent off stays a proposal`, !(await run(w)) && w.finding === "proposed" && !w.mutations.length);
  w = world({ consent: "missing" });
  ok(`${cls}: column not there is off`, !(await run(w)) && !w.mutations.length);
  w = world();
  await run(w, () => { w.consent = "withdrawn"; });
  ok(`${cls}: withdrawn before apply is not applied and goes back`, !w.mutations.length && w.finding === "proposed" && w.approvedBy === null && w.events.some((e) => e.action === "apply_failed"));
  w = world({ status: "churned" });
  ok(`${cls}: churned never`, !(await run(w)) && !w.mutations.length && !(await routineFixesConsentFor(db(w), "c")).on);
  w = world();
  await run(w, () => { w.status = "churned"; });
  ok(`${cls}: churned after approval never`, !w.mutations.length && w.finding === "proposed");
}

for (const cls of ["keyword_add", "ad_text", "bid_step", undefined]) {
  const w = world();
  ok(`${cls ?? "no class"}: needs Approve even with consent on`, !(await autoApproveRoutine(db(w), "f", "c", cls)) && w.finding === "proposed");
}
{
  const w = world({ events: [{ action: "dismissed", actor: "am@bsllc.biz" }] });
  ok("a finding a person rejected is never approved", !(await autoApproveRoutine(db(w), "f", "c", "negative_brand_name")));
}
for (const [cls, live, what] of [
  ["negative_brand_name", { negatives: ["kinetic marketing agency"] }, "negated meanwhile"],
  ["reenable_planned", { groupPaused: false }, "no longer paused"],
  ["pause_keyword_past_cut", { spend: 100_000_000 }, "no longer past the lead value"],
] as const) {
  const w = world({ finding: "approved", approvedBy: ROUTINE_APPROVER });
  await quiet(() => applyOne(db(w), pending(w, cls), account(w, live as any), false));
  ok(`${cls}: ${what} changes nothing and goes back`, !w.mutations.length && w.finding === "proposed");
}

if (failures) process.exit(1);
console.log("\nAll checks passed.");
