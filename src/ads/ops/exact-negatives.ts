/**
 * OPERATION `exact_negative` (R208): an EXACT negative keyword for one search
 * term, on the campaign that spent on it.
 *
 * PURE. No Postgres, no Google, no status, no approval: facts in, candidates
 * out. exact-negatives-read.ts gathers the facts and files the eligible ones as
 * proposed findings; who approves is not this module's business.
 *
 * NEVER PHRASE, NEVER BROAD. Each candidate is one term judged alone, and
 * `blockedBy` names every reason it may not be written. Empty = eligible.
 * A read that failed blocks; it never clears.
 */
import { negTokens, negativeBlocks, type NegativeMatchType } from "../negative-match.js";

import { MIN_CLICKS_FOR_WASTED_TERM, ZERO_CHANCE_MAX } from "../evidence-strength.js";
import { foldedTokens } from "./service-cover.js";
import { boundedTest, type BoundedTest } from "./test-plan.js";
import { matchesRecordedName } from "../competitor-names.js";
import { serviceBlockVerdict, type ConfirmedService } from "../service-relevance.js";

export const OPERATION = "exact_negative" as const;
export const FINDING_TYPE = "exact_negative_term" as const;

/** Spend on a term must pass this share of the value of one lead, or the
 *  client's approved cost-per-lead ceiling, whichever is smaller. */
export const CUT_VALUE_SHARE = 0.5;
/** …or this smaller share where the term carries another business's recorded name. */
export const NAMED_CUT_VALUE_SHARE = 0.2;
/** Used where nothing held says how long a click takes to become a lead. */
export const DEFAULT_CLICK_TO_LEAD_DAYS = 30;
/** Never judged sooner than this: conversions are restated for days. */
export const MIN_CLICK_TO_LEAD_DAYS = 7;
/** Another client's name shorter than this matches too much to act on. */
export const MIN_OTHER_NAME_LENGTH = 4;
/** A campaign's (or account's) own conversion rate is used from this many conversions. Ours: below it one
 *  conversion moves the rate by more than a fifth. */
export const MIN_RATE_CONVERSIONS = 5;

export type BlockReason =
  | "protected" | "brand" | "service" | "already_negated" | "human_changed" | "not_mature"
  | "economics_unknown" | "converted" | "matches_live_keyword" | "deliberate_target"
  | "tied_to_lead_or_deal" | "lead_data_unread" | "below_spend_share"
  /** One click is one person, not a pattern. */
  | "too_few_clicks"
  /** Something a protection needs could not be read; `evidence.unread` names it. */
  | "inputs_unread";

export interface ExactNegTerm {
  campaignId: string; campaignName: string; term: string;
  clicks: number; costMicros: number; conversions: number; allConversions: number;
  /** First day in the window this term took a click, YYYY-MM-DD. */
  firstSeen: string;
}
export interface HumanChangeEvent {
  campaignId: string | null; operation: string | null;
  /** 'person' | 'api' | 'unknown'. A negative this system added is not a person's. */
  actorKind?: string | null;
  oldResourceJson: string | null; newResourceJson: string | null;
}
export interface ExactNegInput {
  searchTerms: readonly ExactNegTerm[];
  /** By campaign id, shared lists and account level folded in. Null = unread. */
  existingNegatives: ReadonlyMap<string, readonly { text: string; matchType: NegativeMatchType }[]> | null;
  /** Null = unread. */
  protectedPatterns: readonly string[] | null;
  /** The client's own name, aliases, domain. Null = unread. */
  brandPatterns: readonly string[] | null;
  /** Null = no confirmed list, or unread. */
  confirmedServices: readonly ConfirmedService[] | null;
  /** Null = unread. */
  liveKeywords: readonly { text: string; matchType: string | null; campaignId?: string | null }[] | null;
  /** Names and terms the client targets on purpose. */
  deliberateTargets: readonly string[];
  /** Terms a lead or deal may have come from. Null = unread. */
  leadTiedTerms: readonly string[] | null;
  /** Null = not recorded. */
  economics: {
    customerValueCents: number | null; closeRatePct: number | null; clickToLeadDays: number | null; cutValueCents: number | null;
    /** The client's recorded, approved cost-per-lead ceiling. Null or absent = not recorded. */
    cplCeilingCents?: number | null;
    /** The approved monthly ad budget, to size a small test. Null or absent = not recorded. */
    approvedMonthlyCents?: number | null;
    /** Unlike kinds: a conversion does not say a search is worth keeping, so no test is offered. */
    outcomesUnlike?: boolean;
  };
  /** The account's recorded keyword changes. Null = unread or stale. */
  humanChangeEvents: readonly HumanChangeEvent[] | null;
  competitorNames: readonly string[] | null;
  otherClientNames: readonly string[] | null;
  now: Date;
  windowDays?: number;
}

export interface NegativeBody { campaign: string; matchType: "EXACT"; reason: string; keywords: string[] }
export interface ExactNegCandidate {
  campaignId: string;
  campaignName: string;
  term: string;
  evidence: { clicks: number; costMicros: number; conversions: number; windowDays: number; matureDays: number; firstSeen: string; unread: string[] };
  thresholdsUsed: {
    spendShare: number; cutValueCents: number | null; spendThresholdMicros: number | null;
    clickToLeadDays: number; clickToLeadSource: "client" | "default"; namedBusiness: boolean;
    /** Which figure set the threshold. Null = neither is recorded. */
    spendBasis: "lead_value" | "cpl_ceiling" | null;
    /** Which route made it eligible. Null = neither passed. */
    route: "spend" | "expected_conversions" | null;
    /** Why the expected-conversions route did not pass. Null = it did. */
    expectedBlock: "not_enough_data" | "too_few_clicks" | "zero_could_be_luck" | null;
    /** The expected-conversions test: close variants together, mature clicks only, brand searches out of the rate. */
    pooledClicks: number; rate: number | null; rateFrom: "campaign" | "account" | null;
    expectedConversions: number | null; chanceOfNothing: number | null;
  };
  /** Where the evidence is thin: the smallest test that would answer it, or why none can. Null otherwise. */
  test: BoundedTest | null;
  blockedBy: BlockReason[];
  expectedEffect: { savedMicrosPer30d: number | null; basis: string };
  payload: { op: "campaignNegatives"; body: NegativeBody[] };
  rollback: { op: "removeCampaignNegatives"; body: NegativeBody[] };
}

/** Letters and digits only, so case, punctuation and a "+" cannot hide a match. */
export const norm = (s: string) => negTokens(s).join(" ");

/** A search term the platform will accept as a keyword. */
export function usableAsKeyword(term: string): boolean {
  const t = term.trim();
  return t.length > 0 && t.length <= 80 && t.split(/\s+/).length <= 10 && !/[!@%,*^();=\[\]{}<>?\\|~`"]/.test(t);
}

/** Value of one lead (close rate x first-year customer value). Null = not recorded. */
export function cutValueCents(e: { customerValueCents: number | null; closeRatePct: number | null }): number | null {
  const v = e.customerValueCents, r = e.closeRatePct;
  return v != null && r != null && v > 0 && r > 0 ? Math.round((v * r) / 100) : null;
}

const CRITERION_BRANCHES = ["campaign_criterion", "campaignCriterion", "ad_group_criterion", "adGroupCriterion", "shared_criterion", "sharedCriterion"];

const MATCH_TYPES: Record<string, NegativeMatchType> = { "2": "EXACT", "3": "PHRASE", "4": "BROAD", EXACT: "EXACT", PHRASE: "PHRASE", BROAD: "BROAD" };

/** The keyword a change event was about. `text` null = its words were not given. */
function changedKeyword(json: string | null): { text: string | null; negative: boolean; matchType: NegativeMatchType } | null {
  let o: any;
  try { o = JSON.parse(json ?? "null"); } catch { return null; }
  for (const k of CRITERION_BRANCHES) {
    const b = o?.[k];
    if (b) return {
      text: b.keyword?.text ? String(b.keyword.text) : null,
      negative: k.startsWith("shared") || b.negative === true,
      matchType: MATCH_TYPES[String(b.keyword?.match_type ?? b.keyword?.matchType)] ?? "UNKNOWN",
    };
  }
  return null;
}

/**
 * A person added or removed a negative covering this term, or the term was added
 * as a keyword. Left as it was left.
 */
export function humanChanged(events: readonly HumanChangeEvent[], campaignId: string, term: string): boolean {
  return events.some((e) => {
    if (e.campaignId && e.campaignId !== campaignId) return false;
    const k = changedKeyword(e.operation === "REMOVE" ? e.oldResourceJson : e.operation === "CREATE" ? e.newResourceJson : null);
    if (!k?.text) return false;
    const covers = () => negativeBlocks(term, { text: k.text!, matchType: k.matchType, source: "campaign" });
    // Any removal counts: an undo through the API is a person asking for it.
    if (e.operation === "REMOVE") return k.negative && covers();
    if (k.negative) return e.actorKind !== "api" && covers();
    return norm(k.text) === norm(term);
  });
}

const negativeBody = (campaign: string, term: string, reason: string): NegativeBody[] =>
  [{ campaign, matchType: "EXACT", reason, keywords: [term] }];

/** The change for the existing adapter op. Always one term, always EXACT. */
export function payloadFor(c: Pick<ExactNegCandidate, "campaignName" | "term"> & { payload?: ExactNegCandidate["payload"] }): ExactNegCandidate["payload"] {
  const reason = c.payload?.body[0]?.reason ?? `"${c.term}" spent with no conversions.`;
  return { op: "campaignNegatives", body: negativeBody(c.campaignName, c.term, reason) };
}

/** What the facts look like just before the write. Null = could not read. */
export interface ExactNegLive {
  existingNegatives: ExactNegInput["existingNegatives"];
  liveKeywords: ExactNegInput["liveKeywords"];
  leadTiedTerms: ExactNegInput["leadTiedTerms"];
  humanChangeEvents: ExactNegInput["humanChangeEvents"];
  /** This term over the window, every campaign added together. */
  termMetrics: { conversions: number; allConversions: number } | null;
}

/** Re-judges what can change between propose and apply. A found reason wins over an unread one. */
export function verify(candidate: Pick<ExactNegCandidate, "campaignId" | "term">, live: ExactNegLive): { ok: true } | { ok: false; reason: BlockReason } {
  const no = (reason: BlockReason) => ({ ok: false as const, reason });
  const t = norm(candidate.term);
  const m = live.termMetrics;
  if (m && (m.conversions > 0 || m.allConversions > 0)) return no("converted");
  if (live.existingNegatives?.get(candidate.campaignId)?.some((n) => negativeBlocks(candidate.term, { ...n, source: "campaign" }))) return no("already_negated");
  if (live.liveKeywords?.some((k) => norm(k.text) === t)) return no("matches_live_keyword");
  if (live.leadTiedTerms?.some((x) => norm(x) === t)) return no("tied_to_lead_or_deal");
  if (live.humanChangeEvents && humanChanged(live.humanChangeEvents, candidate.campaignId, candidate.term)) return no("human_changed");
  if (live.leadTiedTerms == null) return no("lead_data_unread");
  if (!m || !live.existingNegatives || !live.liveKeywords || !live.humanChangeEvents) return no("inputs_unread");
  return { ok: true };
}

/** What `apply` of the payload created. */
export interface ExactNegApplied { campaignName: string; criterionResourceName: string }

/** The `rollback_json` of the existing rollback path: removes that one criterion and nothing else. */
export function rollbackFor(applied: ExactNegApplied): { kind: "negatives_added"; campaign: string; resourceNames: string[] }[] {
  if (!/^customers\/\d+\/campaignCriteria\/\d+~\d+$/.test(applied.criterionResourceName)) {
    throw new Error("No campaign criterion was recorded, so there is nothing exact to remove.");
  }
  return [{ kind: "negatives_added", campaign: applied.campaignName, resourceNames: [applied.criterionResourceName] }];
}

/**
 * What a term must have spent, and which figure said so: the smaller of the
 * share of one lead's value and the approved cost-per-lead ceiling, from
 * whichever is recorded. Null = neither is, which is unanswered, never zero.
 */
export function spendThreshold(cut: number | null, share: number, ceilingCents: number | null | undefined):
  { micros: number | null; basis: "lead_value" | "cpl_ceiling" | null } {
  const byValue = cut == null ? null : Math.round(cut * 10_000 * share);
  const byCeiling = ceilingCents != null && ceilingCents > 0 ? ceilingCents * 10_000 : null;
  if (byCeiling != null && (byValue == null || byCeiling < byValue)) return { micros: byCeiling, basis: "cpl_ceiling" };
  return byValue == null ? { micros: null, basis: null } : { micros: byValue, basis: "lead_value" };
}

/** Every clicked term, judged. The eligible ones have an empty `blockedBy`. */
export function candidates(input: ExactNegInput): ExactNegCandidate[] {
  const windowDays = input.windowDays ?? 90;
  const today = input.now.toISOString().slice(0, 10);
  const cut = input.economics.cutValueCents ?? cutValueCents(input.economics);
  const known = input.economics.clickToLeadDays;
  const delay = known == null ? DEFAULT_CLICK_TO_LEAD_DAYS : Math.max(MIN_CLICK_TO_LEAD_DAYS, known);
  const todayMs = Date.parse(`${today}T00:00:00Z`);
  const mature = (ymd: string) => Math.round((todayMs - Date.parse(`${ymd}T00:00:00Z`)) / 86_400_000) > delay;
  /** Plurals, word order and filler folded: the same search said another way. */
  const variantKey = (s: string) => foldedTokens(s).sort().join(" ");
  const carries = (term: string, list: readonly string[] | null) => !!list?.some((p) => {
    const low = term.toLowerCase(), q = p.trim().toLowerCase();
    return !!q && (low.includes(q) || q.includes(low));
  });
  // Clicks too recent to have become a lead are left out of the rates and the pool.
  type Count = { clicks: number; conversions: number };
  const none = (): Count => ({ clicks: 0, conversions: 0 });
  const add = (m: Map<string, Count>, k: string, r: ExactNegTerm) => {
    const x = m.get(k) ?? none();
    x.clicks += r.clicks; x.conversions += r.conversions;
    m.set(k, x);
  };
  // Brand traffic converts far better than the rest, so it is no part of the rate a generic search is held to.
  const rates = new Map<string, Count>(), account = new Map<string, Count>();
  const pools = new Map<string, Count>(), poolRated = new Map<string, Count>(), variantRated = new Map<string, Count>();
  const rows = new Map<string, ExactNegTerm>();
  const converted = new Set<string>();
  for (const r of input.searchTerms) {
    const t = norm(r.term);
    // Anywhere in the account: a term that converts in one campaign is a buyer's search.
    if (r.conversions > 0 || r.allConversions > 0) converted.add(variantKey(r.term));
    if (mature(r.firstSeen)) {
      const v = variantKey(r.term), p = `${r.campaignId}|${v}`;
      add(pools, p, r);
      if (!carries(r.term, input.brandPatterns)) {
        add(rates, r.campaignId, r); add(account, "", r);
        add(poolRated, p, r); add(variantRated, v, r);
      }
    }
    const k = `${r.campaignId}|${t}`;
    const prev = rows.get(k);
    if (!prev) { rows.set(k, { ...r }); continue; }
    prev.clicks += r.clicks; prev.costMicros += r.costMicros; prev.conversions += r.conversions; prev.allConversions += r.allConversions;
    if (r.firstSeen < prev.firstSeen) prev.firstSeen = r.firstSeen;
  }

  // Each pool is held against everyone else's traffic: the search being judged is taken out of both rates.
  const rateOf = (x: Count | undefined, own: Count | undefined) => {
    const clicks = (x?.clicks ?? 0) - (own?.clicks ?? 0), conversions = (x?.conversions ?? 0) - (own?.conversions ?? 0);
    return conversions >= MIN_RATE_CONVERSIONS && clicks > conversions ? conversions / clicks : null;
  };
  const judged = new Map<string, { clicks: number; rate: number | null; from: "campaign" | "account" | null; chance: number | null; converted: boolean }>();
  for (const [p, pool] of pools) {
    const at = p.indexOf("|"), campaignId = p.slice(0, at), v = p.slice(at + 1);
    const own = rateOf(rates.get(campaignId), poolRated.get(p)), whole = rateOf(account.get(""), variantRated.get(v));
    const rate = own ?? whole;
    judged.set(p, {
      clicks: pool.clicks, rate, from: own != null ? "campaign" : whole != null ? "account" : null,
      chance: rate == null ? null : Math.pow(1 - rate, pool.clicks), converted: converted.has(v),
    });
  }
  // HUNDREDS OF SEARCHES ARE LOOKED AT, so a 5% line on each would block good ones by luck. Benjamini-Hochberg:
  // of those passed, at most 5% are expected to be searches that do convert at the usual rate.
  const chances = Array.from(judged.values()).filter((x) => x.clicks >= MIN_CLICKS_FOR_WASTED_TERM && x.chance != null)
    .map((x) => (x.converted ? 1 : x.chance!)).sort((a, b) => a - b);
  let line = -1;
  chances.forEach((p, i) => { if (p <= ((i + 1) / chances.length) * ZERO_CHANCE_MAX) line = p; });
  const tied = input.leadTiedTerms && new Set(input.leadTiedTerms.map(variantKey));
  const keywords = input.liveKeywords && new Set(input.liveKeywords.map((k) => variantKey(k.text)));
  const foldedServices = input.confirmedServices?.map((s) => ({ name: foldedTokens(s.name).join(" "), note: s.note }));

  const out: ExactNegCandidate[] = [];
  for (const [key, r] of rows) {
    if (r.clicks < 1 || !usableAsKeyword(r.term)) continue;
    const t = key.slice(r.campaignId.length + 1);
    const rival = (input.competitorNames ?? []).find((n) => matchesRecordedName(r.term, [n]));
    const other = rival ? undefined : (input.otherClientNames ?? []).find((n) => n.trim().length >= MIN_OTHER_NAME_LENGTH && matchesRecordedName(r.term, [n]));
    const name = rival ?? other;
    const share = name ? NAMED_CUT_VALUE_SHARE : CUT_VALUE_SHARE;
    const { micros: spendThresholdMicros, basis: spendBasis } = spendThreshold(cut, share, input.economics.cplCeilingCents);

    const blocked: BlockReason[] = [];
    const unread: string[] = [];
    const v = variantKey(r.term);
    if (converted.has(v)) blocked.push("converted");
    if (carries(r.term, input.brandPatterns)) blocked.push("brand");
    else if (carries(r.term, input.protectedPatterns)) blocked.push("protected");
    if (keywords?.has(v)) blocked.push("matches_live_keyword");
    // A campaign that bids on rivals (by its name or its keywords) wants rivals' searches.
    const rivalCampaign = !!rival && (/competitor|conquest/i.test(r.campaignName)
      || !!input.liveKeywords?.some((k) => k.campaignId === r.campaignId && (input.competitorNames ?? []).some((n) => matchesRecordedName(k.text, [n]))));
    if (rivalCampaign || input.deliberateTargets.some((d) => matchesRecordedName(r.term, [d]))
      || (name && input.liveKeywords?.some((k) => matchesRecordedName(k.text, [name])))) blocked.push("deliberate_target");
    // A recorded business name is not judged against the client's services: an
    // agency's rival carries every word of the service it sells.
    if (!name) {
      if (input.confirmedServices == null) unread.push("confirmed services");
      // Folded too, so a plural of a service is held as well. Only ever holds more back.
      else if (serviceBlockVerdict(r.term, input.confirmedServices)
        || serviceBlockVerdict(foldedTokens(r.term).join(" "), foldedServices!)) blocked.push("service");
    }
    if (input.existingNegatives?.get(r.campaignId)?.some((n) => negativeBlocks(r.term, { ...n, source: "campaign" }))) blocked.push("already_negated");
    if (input.humanChangeEvents && humanChanged(input.humanChangeEvents, r.campaignId, r.term)) blocked.push("human_changed");
    if (tied == null) blocked.push("lead_data_unread");
    else if (tied.has(v)) blocked.push("tied_to_lead_or_deal");
    if (!mature(r.firstSeen)) blocked.push("not_mature");
    // EITHER ROUTE: spend past the bar with its two clicks, or more clicks with nothing than the rate allows.
    const bySpend: BlockReason[] = [];
    if (spendThresholdMicros == null) bySpend.push("economics_unknown");
    else if (!(r.costMicros > spendThresholdMicros)) bySpend.push("below_spend_share");
    if (r.clicks < MIN_CLICKS_FOR_WASTED_TERM) bySpend.push("too_few_clicks");
    const j = judged.get(`${r.campaignId}|${v}`);
    const rate = j?.rate ?? null, pooledClicks = j?.clicks ?? 0, chanceOfNothing = j?.chance ?? null;
    const expectedBlock = rate == null ? "not_enough_data" as const
      : pooledClicks < MIN_CLICKS_FOR_WASTED_TERM ? "too_few_clicks" as const
      : chanceOfNothing! > line ? "zero_could_be_luck" as const : null;
    const route = !bySpend.length ? "spend" as const : !expectedBlock ? "expected_conversions" as const : null;
    if (!route) blocked.push(...bySpend);
    if (input.existingNegatives == null) unread.push("negative keywords");
    if (input.liveKeywords == null) unread.push("keywords");
    if (input.protectedPatterns == null || input.brandPatterns == null) unread.push("protected terms");
    if (input.humanChangeEvents == null) unread.push("change history");
    if (unread.length) blocked.push("inputs_unread");

    const per30 = Math.round((r.costMicros * 30) / windowDays);
    const reason = `"${r.term}" spent $${(r.costMicros / 1_000_000).toFixed(2)} on ${r.clicks} click${r.clicks === 1 ? "" : "s"} with no conversions, first clicked ${r.firstSeen}.`;
    // Offered only where thin evidence is the one thing in the way.
    const thin = !input.economics.outcomesUnlike && !route && blocked.length === bySpend.length;
    const test = thin ? boundedTest({ rate, clicksSoFar: r.clicks, costSoFarMicros: r.costMicros, windowDays,
      approvedMonthlyCents: input.economics.approvedMonthlyCents ?? null, now: input.now, clickToLeadDays: delay }) : null;
    out.push({
      test,
      campaignId: r.campaignId, campaignName: r.campaignName, term: r.term,
      evidence: { clicks: r.clicks, costMicros: r.costMicros, conversions: r.conversions, windowDays, matureDays: delay, firstSeen: r.firstSeen, unread },
      thresholdsUsed: {
        spendShare: share, cutValueCents: cut, spendThresholdMicros,
        clickToLeadDays: delay, clickToLeadSource: known == null ? "default" : "client", namedBusiness: !!name, spendBasis,
        route, expectedBlock, pooledClicks, rate, rateFrom: j?.from ?? null, chanceOfNothing, expectedConversions: rate == null ? null : pooledClicks * rate,
      },
      blockedBy: blocked,
      expectedEffect: { savedMicrosPer30d: per30, basis: `What this exact search cost over the last ${windowDays} days, per 30 days. Other searches are not affected.` },
      payload: payloadFor({ campaignName: r.campaignName, term: r.term, payload: { op: "campaignNegatives", body: negativeBody(r.campaignName, r.term, reason) } }),
      rollback: { op: "removeCampaignNegatives", body: negativeBody(r.campaignName, r.term, reason) },
    });
  }
  return out.sort((a, b) => b.evidence.costMicros - a.evidence.costMicros);
}
