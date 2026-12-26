/**
 * The findings half of the added operations: puts a payload on the rows the
 * audit raised where the operation's own conditions hold, and raises the two
 * the audit had no row for. Reads only. Nothing here approves or applies, and
 * no payload carries a permission marker.
 *
 * A row without a payload keeps its text; keyword rows say why.
 */
import { ceilingMayJudge, confirmedReturn } from "../campaign-compare.js";
import type pg from "pg";
import type { AuditAccounting, AuditInput, DerivedFinding } from "../rules.js";
import { BIDDING_STRATEGY_TYPE, enumName } from "../google-ads-adapter.js";
import { GAP_MIN_TERM_VOLUME } from "../keyword-gap.js";
import { negativeBlocks, rulesForCampaign, type NegativeMatchType } from "../negative-match.js";
import { keywordCanServe } from "../query-promotion.js";
import { rankImpact } from "../impact-rank.js";
import { norm, cutValueCents, NAMED_CUT_VALUE_SHARE } from "./exact-negatives.js";
import { fitKeywords, fittingAdGroup } from "./ad-group-fit.js";
import { MAX_NEW_KEYWORDS, MAX_RESEARCH_AGE_DAYS, oneWordRefusal, termRefusal, provenRefusal, unknownWordRefusal, NOT_COVERED, type AddKeywordItem } from "./add-keywords.js";
import { wastedWords, wordsOf, MAX_PHRASES_PER_CAMPAIGN } from "./wasted-words.js";
import type { ConfirmedService } from "../service-relevance.js";
import { phraseReads, phraseRefusal } from "./phrase-negatives.js";
import { MANUAL_BID_STRATEGIES } from "./keyword-bids.js";
import { liveTarget } from "./bid-targets.js";
import { planExperiment, BID_EXPERIMENT_TYPE } from "./bid-experiment.js";
import { trackingReading } from "../rules.js";
import { audienceFindings, structureFindings } from "./structure-findings.js";
import { decideBidTarget, TARGET_STEP } from "./bid-decision.js";
import { TARGET_MIN_CONVERSIONS } from "../evidence-strength.js";
import { adKey, keywordKey } from "../list-items.js";
import { factsWriter, reuseOnlyCopy, validateAdCopy, type AdCopyRequests, type AdCopyWriter } from "./ad-copy.js";
import { AD_COPY_PARAMS, healthRefusal } from "./ad-copy-rules.js";
import { QS_COMPONENT_CODE, QS_COMPONENT_METRIC } from "../qs-components.js";
import { copyFactsFor, reusePool, nearCopy, pageRefusal, mayHoldAi, notOurs, pageTextsFor, provableAds, readAds, runningTexts, MAX_RSA_ITEMS, MAX_RSAS_PER_GROUP, type RsaItem } from "./create-rsa.js";
import { gatherOpsFacts } from "./facts.js";
import { EXACT_MATCH, leadTied, ownKeywordRefusal } from "./entity-status.js";
import { ENTITY_STATUS } from "../google-ads-adapter.js";
import { gaqlString, recentChanges, type OpsFacts } from "./common.js";
import { targetedPlaces } from "./targeted-places.js";

/** Ad groups a finding asks the app to write for. The app reads no more. */
export const MAX_COPY_REQUESTS = 5;
export const PHRASE_FINDING_TYPE = "phrase_negative_term";
export const BID_STEP = 0.15;

export interface DetectArgs {
  input: AuditInput;
  findings: DerivedFinding[];
  accounting: Pick<AuditAccounting, "promotions" | "gaps">;
  accountId: string;
  /** Organic searches from stored Search Console months. Null = unread. */
  organic: readonly OrganicQuery[] | null;
  facts: OpsFacts;
  customer: any;
  writer?: AdCopyWriter;
}
export interface OrganicQuery { query: string; clicks: number; impressions: number; position: number | null; readOn: string }

const cap = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-");

function attach(f: DerivedFinding, operation: string, op: string, body: unknown[], plainEnglish: string, guard: string) {
  f.changePayload = { op, body, plainEnglish, guard };
  f.applicability = "api";
  f.evidence = { ...f.evidence, operation } as DerivedFinding["evidence"];
  f.guardNote = guard;
}

const KEYWORD_GUARD = "Exact match, no bid set so it starts at the ad group's bid, no budget change, at most 5 a run. Undo removes only the keyword added.";

/** Why a stored idea gets no keyword, or where it goes. */
function placeIdea(a: DetectArgs, term: string): { item: Pick<AddKeywordItem, "campaignId" | "adGroupResourceName"> } | { why: string } {
  const why = termRefusal(term, a.facts) ?? oneWordRefusal(term);
  if (why) return { why };
  const list = a.input.existingKeywords;
  if (list == null) return { why: "the keyword list could not be read" };
  // Only searches nobody has converted on reach this function.
  const unknown = unknownWordRefusal(term, a.facts, list.filter((k) => keywordCanServe(k) !== "no").map((k) => k.text));
  if (unknown) return { why: unknown };
  const t = norm(term);
  if (list.some((k) => norm(k.text) === t)) return { why: "it is already a keyword" };
  if (list.some((k) => keywordCanServe(k) !== "no" && k.matchType !== "EXACT"
    && negativeBlocks(term, { text: k.text, matchType: (k.matchType ?? "UNKNOWN") as NegativeMatchType, source: "campaign" }))) {
    return { why: "a live keyword already covers it" };
  }
  const fit = fittingAdGroup(term, fitKeywords(list));
  if (!fit) return { why: "no existing ad group clearly fits it" };
  const id = fit.split("/").pop()!;
  const campaignId = list.find((k) => k.criterionResourceName?.includes(`/adGroupCriteria/${id}~`))?.campaignId;
  if (!campaignId) return { why: "the ad group's campaign could not be read" };
  const rules = rulesForCampaign(a.input.negativeRules, campaignId);
  if (!rules || a.input.negativeRules?.unread.length) return { why: "the negative keywords could not all be read" };
  if (rules.some((r) => negativeBlocks(term, r))) return { why: "a negative keyword blocks it" };
  return { item: { campaignId, adGroupResourceName: fit } };
}

const ageDays = (now: Date, ymd: string | null | undefined) => (ymd ? (now.getTime() - Date.parse(`${ymd}T00:00:00Z`)) / 86_400_000 : NaN);

/** Why searches were passed over, by reason. Reasons only, never a search: one client is healthcare. */
export interface SkipTally { converted: Map<string, number>; organic: Map<string, number>; research: Map<string, number> }
export const skipTally = (): SkipTally => ({ converted: new Map(), organic: new Map(), research: new Map() });
const bump = (m: Map<string, number>, why: string) => m.set(why, (m.get(why) ?? 0) + 1);
export const skipLine = (what: string, m: Map<string, number>) =>
  `${what} not added: ${Array.from(m).sort((a, b) => b[1] - a[1]).map(([why, n]) => `${n} because ${why}`).join(" · ")}`;
const NO_ROOM = `the limit of ${MAX_NEW_KEYWORDS} new keywords a run was reached`;
const ALREADY_PROPOSED = "it is already proposed in this run";
const ADDED_BEFORE = "an earlier change already added it";

function note(f: DerivedFinding, notes: string[]) {
  if (notes.length) f.evidence = { ...f.evidence, notes: [...((f.evidence as { notes?: string[] }).notes ?? []), ...notes.slice(0, 10)] } as DerivedFinding["evidence"];
}

/** Converted searches, then stored research, then organic searches, five a run in all. */
export function addKeywordPayloads(a: DetectArgs, skipped: SkipTally = skipTally(), proven: ReadonlySet<string> = new Set()): DerivedFinding[] {
  let room = MAX_NEW_KEYWORDS;
  const taken = new Set<string>();
  const put = (f: DerivedFinding, list: AddKeywordItem[]) => {
    if (!list.length) return;
    attach(f, "add_keyword", "addKeywords", list, `Add ${list.map((i) => `[${i.term}]`).join(", ")} as exact keywords.`, KEYWORD_GUARD);
  };

  for (const cp of a.accounting.promotions ?? []) {
    const f = a.findings.find((x) => x.findingType === "converting_search_term" && x.entityId === `${cp.campaignId}:promote_terms`);
    if (!f) continue;
    const list: AddKeywordItem[] = [];
    const notes: string[] = [];
    for (const q of cp.queries) {
      let refusal = termRefusal(q.term, a.facts);
      if (refusal === NOT_COVERED && proven.has(`${cp.campaignId}|${norm(q.term)}`)) refusal = null;
      if (a.input.appliedItems?.has(keywordKey(q.term))) refusal = ADDED_BEFORE;
      const why = refusal ?? (taken.has(norm(q.term)) ? ALREADY_PROPOSED : room <= 0 ? NO_ROOM : null);
      if (why) {
        bump(skipped.converted, why);
        notes.push(`"${q.term}" not added: ${why}.`);
        continue;
      }
      list.push({ campaignId: cp.campaignId, term: q.term, source: "search_term", reason: `Converted ${q.conversions} times and is not a keyword.` });
      taken.add(norm(q.term));
      room--;
    }
    note(f, notes);
    put(f, list);
  }

  const research = a.input.research;
  const age = ageDays(a.facts.now, research?.ranAt);
  const fresh = age >= -1 && age <= MAX_RESEARCH_AGE_DAYS;
  for (const g of a.accounting.gaps ?? []) {
    const f = a.findings.find((x) => x.findingType === "keyword_gap" && x.entityId === `${a.accountId}:gap:${cap(g.service)}`);
    if (!f) continue;
    const list: AddKeywordItem[] = [];
    const notes: string[] = [];
    if (!fresh) {
      notes.push(research?.ranAt ? `No keyword is proposed: the research is from ${research.ranAt}, more than ${MAX_RESEARCH_AGE_DAYS} days old.` : "No keyword is proposed: the research carries no date.");
      for (const _ of g.terms) bump(skipped.research, research?.ranAt ? `the research is more than ${MAX_RESEARCH_AGE_DAYS} days old` : "the research carries no date");
    } else {
      for (const t of g.terms) {
        const passed = a.input.appliedItems?.has(keywordKey(t.keyword)) ? ADDED_BEFORE : taken.has(norm(t.keyword)) ? ALREADY_PROPOSED : room <= 0 ? NO_ROOM : null;
        if (passed) { bump(skipped.research, passed); continue; }
        if (t.volume == null || t.volume < GAP_MIN_TERM_VOLUME) {
          bump(skipped.research, `it has under ${GAP_MIN_TERM_VOLUME} searches a month, or none reported`);
          notes.push(`"${t.keyword}" not added: under ${GAP_MIN_TERM_VOLUME} searches a month, or not reported.`);
          continue;
        }
        const p = placeIdea(a, t.keyword);
        if ("why" in p) { bump(skipped.research, p.why); notes.push(`"${t.keyword}" not added: ${p.why}.`); continue; }
        list.push({ ...p.item, campaignId: p.item.campaignId, term: t.keyword, source: "keyword_gap", dataDate: research!.ranAt!, reason: `${t.volume} searches a month and nothing bids on it.` });
        taken.add(norm(t.keyword));
        room--;
      }
    }
    note(f, notes);
    put(f, list);
  }

  // Organic searches the site is found for and no ad bids on.
  const volumes = new Map((research?.keywords ?? []).map((k) => [norm(k.keyword), k.volume]));
  const list: AddKeywordItem[] = [];
  const brand = a.facts.brandPatterns;
  for (const q of brand == null ? [] : a.organic ?? []) {
    if (room <= 0 || taken.has(norm(q.query)) || a.input.appliedItems?.has(keywordKey(q.query))) continue;
    if (brand!.some((b) => q.query.toLowerCase().includes(b.toLowerCase()))) continue;
    if (!(q.clicks > 0 || (q.position != null && q.position >= 5 && q.position <= 20))) continue;
    // Impressions are a floor on searches, so they can stand in where research has no volume.
    if (Math.max(volumes.get(norm(q.query)) ?? 0, q.impressions) < GAP_MIN_TERM_VOLUME) continue;
    if (!(ageDays(a.facts.now, q.readOn) <= MAX_RESEARCH_AGE_DAYS)) continue;
    const p = placeIdea(a, q.query);
    if ("why" in p) { bump(skipped.organic, p.why); continue; }
    list.push({ ...p.item, campaignId: p.item.campaignId, term: q.query, source: "search_console", dataDate: q.readOn, reason: `${q.impressions} organic impressions, ${q.clicks} clicks, and nothing bids on it.` });
    taken.add(norm(q.query));
    room--;
  }
  if (!list.length) return [];
  const f: DerivedFinding = {
    entityType: "account", entityId: `${a.accountId}:gap:search-console`, entityName: "Organic searches", campaignId: null,
    findingType: "keyword_gap", severity: "medium", riskLevel: "low", applicability: "api",
    title: `${list.length} organic search${list.length === 1 ? "" : "es"} the site is found for and no ad bids on`,
    summary: "People find the site for these in unpaid results. Each is covered by what the client sells or tracks, and fits an ad group that already runs.",
    evidence: { metrics: { terms: list.length }, windowStart: a.input.windowStart, windowEnd: a.input.windowEnd, lines: list.map((i) => `"${i.term}": ${i.reason}`) },
    estImpactCents: 0, impactUnit: "usd_month", impactAssumption: "No gain is claimed: what a new keyword will buy is not known before it runs.",
    changePayload: null, guardNote: "",
  };
  put(f, list);
  return [f];
}

/** Dead keywords: pause. */
export function pausePayloads(a: DetectArgs): void {
  for (const f of a.findings) {
    if (f.findingType !== "dead_keyword" || !/\/adGroupCriteria\/\d+~\d+$/.test(f.entityId)) continue;
    const low = f.entityName.toLowerCase();
    if (a.facts.protectedPatterns == null || a.facts.protectedPatterns.some((p) => low.includes(p.toLowerCase()))) continue;
    attach(f, "entity_status", "entityStatus",
      [{ entity: "keyword", resourceName: f.entityId, action: "pause", fromStatus: "ENABLED", label: f.entityName, reason: "Spent with no conversions." }],
      `Pause the keyword "${f.entityName}".`, "Refused if it ever converted or has a lead tied to it. Undo switches it back on.");
  }
}

const OWN_GUARD = "Only a keyword this system added and nobody has touched. Refused if it ever converted or has a lead tied to it. Undo switches it back on.";

/**
 * A keyword the automation added that it would refuse today (one unproven word),
 * filed as a `dead_keyword` pause for the normal approver. `unjudged` = how many
 * could not be judged because a read was missing.
 */
export async function ownKeywordFindings(a: DetectArgs): Promise<{ added: DerivedFinding[]; unjudged: number }> {
  const own = a.facts.ownKeywords;
  const added: DerivedFinding[] = [];
  if (own === null) return { added, unjudged: 1 };
  const names = Array.from(new Set((own ?? []).filter((k) => oneWordRefusal(k.term)).map((k) => k.resourceName)))
    .filter((n) => !a.findings.some((f) => f.findingType === "dead_keyword" && f.entityId === n));
  if (!names.length) return { added, unjudged: 0 };
  if (a.facts.leads == null || a.facts.protectedPatterns == null) return { added, unjudged: names.length };
  const events = await recentChanges(a.customer, a.facts.now);
  let unjudged = 0;
  for (const resourceName of names) {
    if (events == null || own!.some((k) => k.resourceName === resourceName && k.untouched === null)) { unjudged++; continue; }
    // No date filter: whether it ever converted is a lifetime question.
    const r = (await a.customer.query(`
      SELECT ad_group_criterion.resource_name, ad_group_criterion.keyword.text, ad_group_criterion.keyword.match_type,
             ad_group_criterion.status, ad_group_criterion.cpc_bid_micros, ad_group_criterion.final_urls, ad_group.id, campaign.id,
             metrics.clicks, metrics.cost_micros, metrics.conversions, metrics.all_conversions
        FROM keyword_view
       WHERE ad_group_criterion.resource_name = ${gaqlString(resourceName)}`)) as any[];
    const k = r[0]?.ad_group_criterion;
    if (!k || r.some((x) => Number(x.metrics?.conversions ?? 0) > 0 || Number(x.metrics?.all_conversions ?? 0) > 0)) continue;
    const text = String(k.keyword?.text ?? "");
    if (ownKeywordRefusal(own, resourceName, {
      text, matchType: EXACT_MATCH(k.keyword?.match_type), status: enumName(ENTITY_STATUS, k.status),
      bidMicros: Number(k.cpc_bid_micros ?? 0), finalUrls: (k.final_urls ?? []).length,
    }, events)) continue;
    if (a.facts.protectedPatterns.some((p) => text.toLowerCase().includes(p.toLowerCase()))) continue;
    if (leadTied(a.facts, String(r[0].ad_group?.id ?? ""), resourceName.split("~")[1]!, text)) continue;
    const sum = (key: string) => r.reduce((s, x) => s + Number(x.metrics?.[key] ?? 0), 0);
    const f: DerivedFinding = {
      entityType: "keyword", entityId: resourceName, entityName: text, campaignId: String(r[0].campaign?.id ?? "") || null,
      findingType: "dead_keyword", severity: "low", riskLevel: "low", applicability: "api",
      title: `Keyword "${text}" is one unproven word this system added`,
      summary: "It was added as a new keyword, has never converted and no lead is tied to it. One word on its own can mean something else, so it would not be added today.",
      evidence: { metrics: { costMicros: sum("cost_micros"), clicks: sum("clicks"), conversions: 0 }, windowStart: a.input.windowStart, windowEnd: a.input.windowEnd,
        lines: [`$${(sum("cost_micros") / 1e6).toFixed(2)} · ${sum("clicks")} clicks · 0 conversions since it was added`] },
      estImpactCents: 0, impactUnit: "usd_month", impactAssumption: "No saving is claimed.",
      changePayload: null, guardNote: "",
    };
    attach(f, "entity_status", "entityStatus",
      [{ entity: "keyword", resourceName, action: "pause", fromStatus: "ENABLED", label: text, reason: "Added by this system as a single unproven word.", ownAdded: true }],
      `Pause the keyword "${text}".`, OWN_GUARD);
    added.push({ ...f, rank: rankImpact(f, [], a.input.economics, null) });
  }
  return { added, unjudged };
}

/** The ceiling in micros where it may judge this campaign: not unlike kinds, and never against a value that is confirmed. */
function judgedCeiling(a: DetectArgs, c: DetectArgs["input"]["campaigns"][number], ceilingCents: number | null): number | null {
  const ok = ceilingMayJudge({
    outcomesUnlike: a.input.economics?.outcomesUnlike, kind: c.outcome?.kind, confirmedReturn: confirmedReturn(a.input.economics?.confirmedByCampaign?.[c.id]),
    costPerConversionCents: c.conversions > 0 ? c.costMicros / 10_000 / c.conversions : null, ceilingCents,
  });
  return ok && ceilingCents != null ? ceilingCents * 10_000 : null;
}

/** Over target: tighten a set target, or lower manual bids. Rank-limited and manual: raise proven keywords under 20%. */
export async function biddingPayloads(a: DetectArgs, log: string[] = []): Promise<void> {
  // Every campaign's strategy is logged, and a set target is judged here.
  const ceilingCents = a.input.economics?.cplCeilingCents ?? null;
  const targeted = new Set<string>();
  for (const c of a.input.campaigns) {
    const strategy = c.bidStrategyType ?? null;
    const live = c.resourceName && (strategy === "MAXIMIZE_CONVERSIONS" || strategy === "TARGET_CPA") ? await liveTarget(a.customer, c.resourceName) : null;
    const unlike = a.input.economics?.outcomesUnlike || c.outcome?.kind === "mixed";
    const d = live && decideBidTarget({
      outcomesUnlike: unlike,
      strategy, portfolio: live.portfolio, targetCpaMicros: live.field === "targetCpaMicros" ? live.value : null,
      conversions: c.conversions, costMicros: c.costMicros, ceilingMicros: judgedCeiling(a, c, ceilingCents),
      rankLostShare: c.rankLostShare, overPace: a.facts.overPace ?? null,
    });
    log.push(`bidding: campaign ${c.id} on ${strategy ?? "an unreported strategy"}${d ? ` · ${d.action}: ${d.reason}` : ""}`);
    if (!d || d.to == null) continue;
    // Over-target wins: a campaign with that finding is never loosened in the same run.
    if (d.action === "loosen" && a.findings.some((x) => x.campaignId === c.id && x.findingType === "cpa_above_target")) continue;
    const f = a.findings.find((x) => x.campaignId === c.id && x.findingType === (d.action === "tighten" ? "cpa_above_target" : "rank_limited"));
    if (!f) continue;
    targeted.add(c.id);
    attach(f, "bid_target", "bidTargets",
      [{ campaignResourceName: c.resourceName!, campaignName: c.name, field: "targetCpaMicros", from: live!.value!, to: d.to, reason: d.reason }],
      `${d.action === "tighten" ? "Lower" : "Raise"} the target cost per conversion on "${c.name}" to $${(d.to / 1e6).toFixed(2)}.`,
      "Refused while bidding is learning. 20% or more looser than a month ago needs permission. Undo restores the old target.");
  }
  for (const f of a.findings) {
    if (f.findingType !== "cpa_above_target" && f.findingType !== "rank_limited") continue;
    const campaign = a.input.campaigns.find((c) => c.id === f.campaignId);
    // Keyword bids are picked by cost per conversion too, so unlike kinds move none.
    if (!campaign || a.input.economics?.outcomesUnlike || campaign.outcome?.kind === "mixed") continue;
    const down = f.findingType === "cpa_above_target";
    const ceiling = down ? Number((f.evidence.metrics as Record<string, number>).targetCents ?? 0) * 10_000 : campaign.conversions > 0 ? campaign.costMicros / campaign.conversions : 0;
    if (!(ceiling > 0)) continue;
    const strategy = campaign.bidStrategyType ?? null;

    // A finding over its own target (stated or modelled) tightens a set target, whatever the ceiling decision above said.
    if (down && campaign.conversions >= TARGET_MIN_CONVERSIONS && campaign.resourceName) {
      const live = await liveTarget(a.customer, campaign.resourceName);
      if (live?.field === "targetCpaMicros" && live.value && !live.portfolio && live.value > ceiling) {
        const to = Math.round(Math.max(ceiling, live.value * (1 - TARGET_STEP)) / 10_000) * 10_000;
        attach(f, "bid_target", "bidTargets",
          [{ campaignResourceName: campaign.resourceName, campaignName: campaign.name, field: "targetCpaMicros", from: live.value, to, reason: "Cost per conversion is over the target." }],
          `Lower the target cost per conversion on "${campaign.name}" to $${(to / 1e6).toFixed(2)}.`, "Refused while bidding is learning. Undo restores the old target.");
        continue;
      }
    }
    if (targeted.has(campaign.id)) continue;
    if (strategy && !MANUAL_BID_STRATEGIES.has(strategy)) continue;
    const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
    const rows = await a.customer.query(`
      SELECT ad_group_criterion.resource_name, ad_group_criterion.keyword.text, ad_group_criterion.cpc_bid_micros,
             ad_group.cpc_bid_micros, campaign.bidding_strategy_type, metrics.conversions, metrics.cost_micros
        FROM keyword_view
       WHERE segments.date BETWEEN '${day(a.facts.now.getTime() - 90 * 86_400_000)}' AND '${day(a.facts.now.getTime())}'
         AND campaign.id = ${Number(campaign.id)}
         AND ad_group_criterion.status = 'ENABLED' AND ad_group.status = 'ENABLED'`);
    const list = rows.flatMap((r: any) => {
      const s = enumName(BIDDING_STRATEGY_TYPE, r.campaign?.bidding_strategy_type);
      const conv = Number(r.metrics?.conversions ?? 0);
      const cpa = conv > 0 ? Number(r.metrics?.cost_micros ?? 0) / conv : null;
      const cur = Number(r.ad_group_criterion?.cpc_bid_micros ?? 0) || Number(r.ad_group?.cpc_bid_micros ?? 0);
      if (!s || !MANUAL_BID_STRATEGIES.has(s) || !cur || conv < 2 || cpa == null) return [];
      if (down ? cpa <= ceiling : cpa > ceiling) return [];
      const next = Math.round((cur * (down ? 1 - BID_STEP : 1 + BID_STEP)) / 10_000) * 10_000;
      return [{ resourceName: String(r.ad_group_criterion.resource_name), keyword: String(r.ad_group_criterion?.keyword?.text ?? ""), fromBidMicros: cur, newBidMicros: next,
        reason: `${conv.toFixed(1)} conversions at $${(cpa / 1e6).toFixed(2)} each.` }];
    }).slice(0, 5);
    if (list.length) {
      attach(f, "keyword_bid", "keywordBids", list, `${down ? "Lower" : "Raise"} ${list.length} keyword bid(s) on "${campaign.name}" by ${BID_STEP * 100}%.`,
        "Manual bidding only. 20% or more over the bid a month ago needs permission. Undo restores each bid.");
    }
  }
}

/** At most one bidding test a run, and only where `bid_experiment` is granted (nobody has it by default). */
export function experimentFindings(a: DetectArgs, log: string[] = []): DerivedFinding[] {
  if (!a.facts.grants?.includes(BID_EXPERIMENT_TYPE)) return [];
  const ceilingCents = a.input.economics?.cplCeilingCents ?? null;
  const total = a.input.campaigns.reduce((s, c) => ({ costMicros: s.costMicros + c.costMicros, clicks: s.clicks + c.clicks, conversions: s.conversions + c.conversions }),
    { costMicros: 0, clicks: 0, conversions: 0 });
  const tracking = a.input.tracking ? trackingReading(a.input.tracking, total) : null;
  const trackingHealthy = tracking ? tracking.countsAnything === "yes" && !tracking.defects.length && !tracking.unread.length : null;
  for (const c of a.input.campaigns) {
    if (!c.resourceName) continue;
    const plan = planExperiment({
      granted: true, healthcare: a.facts.healthcare, trackingHealthy,
      campaign: { resourceName: c.resourceName, strategy: c.bidStrategyType ?? null, portfolio: c.bidTargetRead === false,
        targetCpaMicros: c.bidTargetMicros ?? (c.hasBidTarget === false ? null : 1), conversions: c.conversions, costMicros: c.costMicros, dailyBudgetMicros: c.dailyBudgetMicros },
      approvedMonthlyCents: a.facts.approvedMonthlyCents ?? null, overPace: a.facts.overPace ?? null,
      ceilingMicros: judgedCeiling(a, c, ceilingCents), outcomesUnlike: a.input.economics?.outcomesUnlike || c.outcome?.kind === "mixed",
      openTests: a.facts.openTests ?? null, losses: a.facts.losses ?? null,
      clickToLeadDays: null, leadToSaleDays: null, now: a.facts.now,
    });
    if (!plan.ok) { log.push(`bidding test: campaign ${c.id} none, ${plan.why}`); continue; }
    const e = plan.experiment;
    const f: DerivedFinding = {
      entityType: "campaign", entityId: `${c.id}:bid-test`, entityName: c.name, campaignId: c.id,
      findingType: BID_EXPERIMENT_TYPE, severity: "low", riskLevel: "medium", applicability: "api",
      title: `Test ${e.to.strategy} on part of "${c.name}"`,
      summary: e.hypothesis,
      evidence: { metrics: { splitPercent: e.splitPercent, spendCapMicros: e.spendCapMicros }, windowStart: a.input.windowStart, windowEnd: a.input.windowEnd,
        lines: [`${e.splitPercent}% of this campaign from ${e.startDate} to ${e.endDate}, inside its existing budget.`, `Timing: ${e.windowBasis}.`] },
      estImpactCents: 0, impactUnit: "usd_month", impactAssumption: "No gain is claimed: this is a test.",
      changePayload: null, guardNote: "",
    };
    attach(f, BID_EXPERIMENT_TYPE, "bidExperiment", [e], `Run a bidding test on "${c.name}".`, "No added budget. Ending it keeps the old settings. Never promoted automatically.");
    return [{ ...f, rank: rankImpact(f, [], a.input.economics, null) }];
  }
  return [];
}

/** One more ad for thin or weak ad groups, from confirmed facts only. */
/** The ad groups whose expected click rate or ad relevance Google rates below average. Null = not an ad-wording row. */
function lowScoreGroups(a: DetectArgs, f: DerivedFinding): Set<string> | null {
  if (f.findingType !== "low_quality_score") return null;
  const code = (f.evidence.metrics as Record<string, unknown>)[QS_COMPONENT_METRIC];
  const field = code === QS_COMPONENT_CODE.expected_ctr ? "qsExpectedCtr" : code === QS_COMPONENT_CODE.ad_relevance ? "qsAdRelevance" : null;
  if (!field) return null;
  return new Set((a.input.existingKeywords ?? []).filter((k) => keywordCanServe(k) === "yes" && k[field] === "below")
    .map((k) => /\/adGroupCriteria\/(\d+)~/.exec(k.criterionResourceName ?? "")?.[1] ?? "").filter(Boolean));
}

export async function rsaPayloads(a: DetectArgs): Promise<void> {
  // Thin and weak groups first: each ad group gets one new ad a run, whatever the reason.
  const rows = [...a.findings.filter((f) => f.findingType === "thin_ad_group" || f.findingType === "weak_ad_strength"),
    ...a.findings.filter((f) => !!lowScoreGroups(a, f)?.size)];
  if (!rows.length) return;
  const reuseOnly = a.facts.healthcare === true && a.facts.healthcareReuse === true;
  if (a.facts.healthcare !== false && !reuseOnly) {
    for (const f of rows) f.evidence = { ...f.evidence, notes: ["New ad copy for this client is written by a person (healthcare, or not recorded)."] } as DerivedFinding["evidence"];
    return;
  }
  const writer = a.writer ?? factsWriter;
  const ads = await readAds(a.customer);
  const services = (a.facts.services ?? []).map((s) => s.name);
  // An ad a model wrote is never proof.
  const proof = provableAds(ads, a.facts);
  // The allowlist gates only AI wording: reused wording is raised for every client as before.
  const noAi = healthRefusal({ healthcare: a.facts.healthcare, listed: a.facts.aiClient ?? null, brandNames: a.facts.brandNames ?? [], industry: a.facts.industry ?? [], services,
    adTexts: runningTexts(ads), otherTexts: (a.facts.pages ?? []).flatMap((p) => p.texts ?? []) });
  if (noAi && a.facts.aiClient) {
    for (const f of rows) f.evidence = { ...f.evidence, notes: [`AI wording is not asked for: ${noAi}.`] } as DerivedFinding["evidence"];
  }
  const done = new Set<string>();
  for (const f of rows) {
    const thin = f.findingType === "thin_ad_group";
    const scored = lowScoreGroups(a, f);
    const why = thin ? "thin" : scored ? "quality" : "weak";
    const reasonOf = (name: string) => `"${name}" has ${thin ? "one ad" : scored ? "a below average click rate or ad relevance score" : "weak ad strength"}.`;
    const list: RsaItem[] = [];
    const asked: AdCopyRequests["groups"] = [];
    const notes: string[] = [];
    for (const row of a.input.ads) {
      if (list.length >= MAX_RSA_ITEMS) break;
      if (scored ? !scored.has(String(row.adGroupId)) : !thin && !["POOR", "AVERAGE"].includes(String(row.adStrength ?? "").toUpperCase())) continue;
      if (thin && a.input.ads.filter((x) => x.adGroupId === row.adGroupId).length >= 2) continue;
      const group = `customers/${a.accountId}/adGroups/${row.adGroupId}`;
      if (done.has(group) || a.input.appliedItems?.has(adKey(group))) continue;
      done.add(group);
      const own = ads.filter((x) => x.adGroupRn === group);
      if (own.some((x) => x.status === "ENABLED" && x.pinned)) continue;
      if (own.filter((x) => x.rsa && x.status === "ENABLED").length >= MAX_RSAS_PER_GROUP) continue;
      const running = own.filter((x) => x.status === "ENABLED" && x.approved);
      const finalUrl = running[0]?.finalUrls[0];
      if (!finalUrl || pageRefusal(finalUrl, a.facts.pages, a.facts.now)) continue;
      if (reuseOnly) {
        const pool = reusePool(ads, a.facts, group, finalUrl);
        const got = reuseOnlyCopy(pool, copyFactsFor(a.facts, runningTexts(pool), finalUrl));
        if (got && !nearCopy(got, own.filter((x) => x.status === "ENABLED"))) list.push({ adGroupResourceName: group, ...got, finalUrl, copySource: "reused", reason: reasonOf(row.adGroupName) });
        continue;
      }
      const mine = running.filter((x) => proof.includes(x));
      const ownHeadlines = notOurs(mine.flatMap((x) => x.headlines), a.facts);
      const ownDescriptions = notOurs(mine.flatMap((x) => x.descriptions), a.facts);
      if (!noAi && a.facts.aiAdNames != null && asked.length < MAX_COPY_REQUESTS) {
        asked.push({ adGroupResourceName: group, adGroupName: row.adGroupName, finalUrl,
          adTexts: notOurs(mine.flatMap((x) => [...x.headlines, ...x.descriptions]), a.facts).slice(0, 100),
          pageTexts: pageTextsFor(finalUrl, a.facts.pages).slice(0, 40), why,
          keywords: Array.from(new Set((a.input.existingKeywords ?? []).filter((k) => k.criterionResourceName?.includes(`/adGroupCriteria/${row.adGroupId}~`)).map((k) => k.text))).slice(0, 30) });
      }
      const copy = await writer.write({ adGroupName: row.adGroupName, services, ownHeadlines, ownDescriptions });
      if (!copy || (a.facts.aiAdNames == null && mayHoldAi(a.facts))) continue;
      if (validateAdCopy(copy, copyFactsFor(a.facts, notOurs(runningTexts(proof), a.facts), finalUrl)).length) continue;
      if (nearCopy(copy, own.filter((x) => x.status === "ENABLED"))) {
        notes.push(`"${row.adGroupName}" gets no new ad: most of its headlines and descriptions already run together in one ad there.`);
        continue;
      }
      list.push({ adGroupResourceName: group, ...copy, finalUrl, copySource: "reused", reason: reasonOf(row.adGroupName) });
    }
    if (asked.length) {
      f.evidence = { ...f.evidence, copy: { paramsVersion: AD_COPY_PARAMS.version, accountTexts: Array.from(new Set(runningTexts(ads))).slice(0, 400), services,
        locations: [...(a.facts.locations ?? [])], brandNames: [...(a.facts.brandNames ?? [])], groups: asked } };
    }
    note(f, notes);
    if (list.length) {
      attach(f, "create_rsa", "createRsa", list, `Add one responsive search ad to ${list.length} ad group(s), alongside what runs.`,
        "Nothing is edited. Every line comes from a running ad or a confirmed service. Undo pauses the new ad.");
    }
  }
}

/**
 * Phrase negatives: a recorded competitor's name that spent with nothing to
 * show, then any word or pair of words wasting money across many searches.
 * `log` gets counts and reasons only, never a search: one client is healthcare.
 */
export async function phraseFindings(a: DetectArgs, log: string[] = []): Promise<DerivedFinding[]> {
  if (a.facts.leads == null) return [];
  const value = a.input.economics;
  const reads = await phraseReads(a.customer, a.facts);
  const out: DerivedFinding[] = [];
  const perCampaign = new Map<string, { words: Set<string>; searches: Set<string>; n: number }>();
  const slot = (id: string) => {
    if (!perCampaign.has(id)) perCampaign.set(id, { words: new Set(), searches: new Set(), n: 0 });
    return perCampaign.get(id)!;
  };
  const hitsOf = (campaignId: string, phrase: string) =>
    a.input.searchTerms.filter((t) => t.campaignId === campaignId && negativeBlocks(t.term, { text: phrase, matchType: "PHRASE", source: "campaign" }));
  const negated = (campaignId: string, phrase: string) =>
    rulesForCampaign(a.input.negativeRules, campaignId)?.some((r) => negativeBlocks(phrase, r)) !== false;

  const file = (c: { id: string; name: string }, phrase: string, hits: AuditInput["searchTerms"], summary: (usd: string) => string, extra: string[]) => {
    const cost = hits.reduce((s, t) => s + t.costMicros, 0);
    const usd = `$${(cost / 1e6).toFixed(2)}`;
    const f: DerivedFinding = {
      entityType: "campaign", entityId: `${c.id}:phrase:${norm(phrase)}`, entityName: phrase, campaignId: c.id,
      findingType: PHRASE_FINDING_TYPE, severity: "medium", riskLevel: "medium", applicability: "api",
      title: `Block searches containing "${phrase}" in "${c.name}"`,
      summary: summary(usd),
      evidence: { metrics: { costMicros: cost, clicks: hits.reduce((s, t) => s + t.clicks, 0), conversions: 0 }, windowStart: a.input.windowStart, windowEnd: a.input.windowEnd,
        lines: [...extra, ...hits.slice(0, 20).map((t) => `"${t.term}": $${(t.costMicros / 1e6).toFixed(2)}`)] },
      estImpactCents: Math.round(cost / 30_000), impactUnit: "usd_month", impactAssumption: "A month of what these searches cost.",
      changePayload: null, guardNote: "",
    };
    attach(f, "phrase_negative", "phraseNegatives", [{ campaignId: c.id, phrase, reason: `${usd} with no conversion.` }],
      `Add "${phrase}" as a phrase negative on ${c.name}.`, "Refused if it would block anything that converted or produced a lead. Undo removes it.");
    out.push({ ...f, rank: rankImpact(f, [], value, null) });
    const s = slot(c.id);
    s.n++;
    wordsOf(phrase).forEach((w) => s.words.add(w));
    hits.forEach((t) => s.searches.add(t.term));
  };

  for (const phrase of a.facts.competitorNames ?? []) {
    for (const c of a.input.campaigns) {
      const hits = hitsOf(c.id, phrase);
      const cost = hits.reduce((s, t) => s + t.costMicros, 0);
      // The same share of one lead's value the exact negative uses for a named business; $25 where unrecorded.
      const lead = value && cutValueCents({ customerValueCents: value.customerValueCents, closeRatePct: value.closeRatePct });
      const floor = lead ? lead * 10_000 * NAMED_CUT_VALUE_SHARE : 25_000_000;
      if (cost < floor || negated(c.id, phrase)) continue;
      if (phraseRefusal(phrase, { campaignName: c.name, ...reads, facts: a.facts })) continue;
      file(c, phrase, hits, (usd) => `Searches with this competitor's name spent ${usd} with no conversion and no lead. The phrase blocks nothing that has converted and no keyword held.`, []);
    }
  }

  if (a.facts.services == null) {
    log.push("wasted words: not judged, the confirmed services could not be read");
    return out;
  }
  const places = [
    ...(await targetedPlaces(a.customer)),
    ...(a.facts.serviceArea ? [a.facts.serviceArea] : []),
  ];
  const ours = [
    ...(a.facts.services as ConfirmedService[]).map((s) => s.name), ...(a.facts.seoTargets ?? []),
    ...reads.keywords.filter((k) => k.live).map((k) => k.text),
  ];
  const read = wastedWords(a.input.searchTerms.filter((t) => a.input.campaigns.some((c) => c.id === t.campaignId)), { ours, places });
  const refused = read.refused;
  const no = (why: string) => refused.set(why, (refused.get(why) ?? 0) + 1);
  let proposed = 0;
  for (const w of read.passed) {
    const c = a.input.campaigns.find((x) => x.id === w.campaignId)!;
    const s = slot(c.id);
    // A refusal quotes the search it protects, which is not for the log.
    const why = negated(c.id, w.phrase) ? "already blocked, or the negatives could not be read"
      : phraseRefusal(w.phrase, { campaignName: c.name, ...reads, facts: a.facts })?.replace(/"[^"]*"/, "a search or keyword")
        ?? (s.n >= MAX_PHRASES_PER_CAMPAIGN ? `the limit of ${MAX_PHRASES_PER_CAMPAIGN} a campaign`
          : wordsOf(w.phrase).some((x) => s.words.has(x)) || w.hits.some((t) => s.searches.has(t.term)) ? "it overlaps a larger phrase" : null);
    if (why) { no(why); continue; }
    file(c, w.phrase, w.hits, (usd) => `${w.hits.length} different searches with these words spent ${usd} with no conversion and no lead. The phrase blocks nothing that has converted and no keyword held.`, [w.line]);
    proposed++;
  }
  log.push(`wasted words: ${read.tested} phrase(s) tested · ${read.passed.length} passed the luck test · ${proposed} proposed${refused.size
    ? ` · refused: ${Array.from(refused).sort((x, y) => y[1] - x[1]).map(([why, n]) => `${n} ${why}`).join(" · ")}` : ""}`);
  return out;
}

/** Converted searches nothing confirmed covers, that a keyword already converting in their ad group vouches for. */
export async function provenTerms(a: DetectArgs, why: Map<string, number> = new Map()): Promise<Set<string>> {
  const ok = new Set<string>();
  const count = (w: string) => why.set(w, (why.get(w) ?? 0) + 1);
  for (const cp of a.accounting.promotions ?? []) {
    for (const q of cp.queries) {
      if (termRefusal(q.term, a.facts) !== NOT_COVERED) continue;
      try {
        const no = await provenRefusal(a.customer, cp.campaignId, q.term, a.facts.now, a.facts.healthcare);
        if (!no) ok.add(`${cp.campaignId}|${norm(q.term)}`);
        // Counts and reasons only: a refusal may quote the search, which is not for the log.
        else count(no.replace(/"[^"]*"/g, "a search"));
      } catch (e) { count((e instanceof Error ? e.message : "unread").replace(/"[^"]*"/g, "a search")); } // stays refused
    }
  }
  return ok;
}

/** The last two stored months. Null = unread. */
export async function organicQueries(c: pg.Client, clientId: string, now: Date): Promise<OrganicQuery[] | null> {
  try {
    const since = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1)).toISOString().slice(0, 10);
    const { rows } = await c.query(
      `SELECT DISTINCT ON (query) query, clicks, impressions, position, to_char(synced_at, 'YYYY-MM-DD') AS read_on
         FROM gsc_query_month WHERE client_id = $1 AND month >= $2::date
        ORDER BY query, month DESC`, [clientId, since]);
    return (rows as any[]).map((r) => ({ query: String(r.query), clicks: Number(r.clicks ?? 0), impressions: Number(r.impressions ?? 0),
      position: r.position == null ? null : Number(r.position), readOn: String(r.read_on) }))
      .sort((a, b) => b.clicks - a.clicks || b.impressions - a.impressions || a.query.localeCompare(b.query));
  } catch {
    return null;
  }
}

/** `unreadTypes`: finding types this run could not judge, so none is closed as cleared. */
export async function detectOps(a: DetectArgs): Promise<{ added: DerivedFinding[]; unreadTypes: Map<string, string>; log: string[] }> {
  if (a.facts.clientStatus == null || a.facts.clientStatus === "churned") {
    return { added: [], unreadTypes: new Map([[PHRASE_FINDING_TYPE, "the client is churned or could not be read"]]), log: ["ads operations: no payloads (churned or unread client)."] };
  }
  const added: DerivedFinding[] = [];
  const failed: string[] = [];
  const step = async (what: string, run: () => void | Promise<void>) => {
    try { await run(); } catch (e) { failed.push(`${what}: ${e instanceof Error ? e.message : e}`); }
  };
  const skipped = skipTally();
  const unproven = new Map<string, number>();
  // Where the ads are aimed, for searches that name a place. Unread = only the recorded location counts.
  a.facts = { ...a.facts, places: await targetedPlaces(a.customer).catch(() => null) };
  await step("new keywords", async () => { added.push(...addKeywordPayloads(a, skipped, await provenTerms(a, unproven))); });
  await step("pauses", () => pausePayloads(a));
  let ownUnjudged = 0, ownRaised = 0;
  await step("our own keywords", async () => {
    const own = await ownKeywordFindings(a);
    added.push(...own.added);
    ownRaised = own.added.length;
    ownUnjudged = own.unjudged;
  });
  const bidding: string[] = [];
  await step("bidding", () => biddingPayloads(a, bidding));
  await step("new ads", () => rsaPayloads(a));
  await step("bidding test", () => { added.push(...experimentFindings(a, bidding)); });
  await step("structure", async () => { added.push(...await structureFindings(a)); });
  await step("audiences", async () => { added.push(...await audienceFindings(a)); });
  const words: string[] = [];
  await step("phrase negatives", async () => { added.push(...await phraseFindings(a, words)); });
  const withPayload = [...a.findings, ...added].filter((f) => f.changePayload && f.changePayload.op !== "budgets" && f.changePayload.op !== "campaignNegatives").length;
  const unreadTypes = new Map<string, string>();
  if (failed.length || a.facts.leads == null || a.facts.services == null) unreadTypes.set(PHRASE_FINDING_TYPE, `could not read: ${failed.join("; ") || "leads, clicks or confirmed services"}`);
  // A read that failed is not the finding clearing.
  for (const [step, type] of [["structure", "ad_group_split"], ["audiences", "audience"]] as const) {
    if (failed.some((f) => f.startsWith(step))) unreadTypes.set(type, `could not read: ${failed.join("; ")}`);
  }
  // Our own bad keywords are dead_keyword rows too: one not judged this run is not one that cleared.
  if (ownUnjudged || failed.some((f) => f.startsWith("our own keywords"))) unreadTypes.set("dead_keyword", "could not judge the keywords this system added");
  // The organic-search row is a keyword_gap row: a read it depends on failing is not the gap closing.
  if (a.organic == null || a.facts.brandPatterns == null || a.input.existingKeywords == null || a.input.negativeRules?.byCampaign == null || failed.some((f) => f.startsWith("new keywords"))) {
    unreadTypes.set("keyword_gap", "could not read what the organic searches are judged against");
  }
  return {
    added, unreadTypes,
    log: [
      `ads operations: ${withPayload} finding(s) carry a payload${a.organic == null ? " · organic searches not read" : ""}${failed.length ? ` · ${failed.join("; ")}` : ""}`,
      ...(ownRaised || ownUnjudged ? [`keywords this system added: ${ownRaised} to pause · ${ownUnjudged} could not be judged`] : []),
      ...words,
      ...bidding,
      ...(unproven.size ? [`converted searches no service covers: ${Array.from(unproven, ([w, n]) => `${n} ${w}`).join(" · ")}`] : []),
      ...(skipped.converted.size ? [skipLine("converting searches", skipped.converted)] : []),
      ...(skipped.organic.size ? [skipLine("organic searches", skipped.organic)] : []),
      ...(skipped.research.size ? [skipLine("SEO-research keywords", skipped.research)] : []),
    ],
  };
}

export async function attachOpFindings(args: Omit<DetectArgs, "facts" | "organic"> & { c: pg.Client; clientId: string }) {
  const facts = await gatherOpsFacts(args.c, { clientId: args.clientId, accountId: args.accountId, automation: false });
  return detectOps({ ...args, facts, organic: await organicQueries(args.c, args.clientId, facts.now) });
}
