// R208: the findings behind the routine classes that are not an extension of an
// existing rule. Pure; evaluateAudit calls it.
import type { AuditInput, DerivedFinding, SearchTermRow } from "./rules.js";
import { matchesRecordedName } from "./competitor-names.js";
import { serviceBlockVerdict, type ConfirmedService } from "./service-relevance.js";
import { offOfferFamily, usableAsKeyword } from "./routine-fixes.js";

/** An ad group as it stands live, enabled or paused. */
export interface LiveAdGroup {
  id: string; name: string; status: string;
  campaignId: string; campaignName: string; campaignStatus: string;
}

/** One row of `ads_plan_entities`. */
export interface PlanEntity {
  campaignName: string; adGroupName: string | null; entity: string;
  plannedStatus: string; activeFrom: string | null; source: string | null;
}

/** Other clients' name patterns shorter than this match too much to block on. */
export const MIN_OTHER_BRAND_LENGTH = 4;

export interface RoutineCtx {
  isProtected: (text: string) => boolean;
  negativesFor: (campaignId: string) => ReadonlySet<string>;
  alreadyNegated: (term: string, negatives: ReadonlySet<string>) => boolean;
  confirmedServices: readonly ConfirmedService[];
  /** The conversion column is broken, so its noughts say nothing: nothing is blocked. */
  columnBroken: boolean;
}

const usd = (micros: number) => `$${(micros / 1_000_000).toFixed(2)}`;
export const claimKey = (campaignId: string, term: string) => `${campaignId}|${term.toLowerCase().trim()}`;
const nextDay = (ymd: string) => new Date(Date.parse(`${ymd}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);

export function routineFindings(input: AuditInput, ctx: RoutineCtx): { findings: DerivedFinding[]; claimed: Set<string> } {
  const findings: DerivedFinding[] = [];
  const claimed = new Set<string>();
  const win = { windowStart: input.windowStart, windowEnd: input.windowEnd };
  const competitors = (input.competitorNames ?? []).map((n) => n.trim()).filter(Boolean);
  const others = (input.otherClientBrandPatterns ?? []).filter((p) => p.trim().length >= MIN_OTHER_BRAND_LENGTH);

  // Unread negatives: silent, like the waste rule.
  if (input.negativesByCampaign != null && !ctx.columnBroken) {
    const terms = new Map<string, SearchTermRow>();
    for (const t of input.searchTerms) {
      const k = claimKey(t.campaignId, t.term);
      const prev = terms.get(k);
      if (!prev) { terms.set(k, { ...t }); continue; }
      prev.costMicros += t.costMicros; prev.clicks += t.clicks;
      prev.conversions += t.conversions; prev.allConversions += t.allConversions;
    }
    const converting = Array.from(terms.values()).filter((t) => t.conversions > 0 || t.allConversions > 0);
    // A name the account bids on with a live keyword is bid on deliberately.
    const bidOn = (input.existingKeywords ?? []).filter((k) => k.criterionStatus === "ENABLED").map((k) => k.text);

    for (const [key, t] of terms) {
      if (t.clicks < 1 || t.conversions > 0 || t.allConversions > 0) continue;
      if (ctx.isProtected(t.term) || !usableAsKeyword(t.term)) continue;
      if (ctx.alreadyNegated(t.term, ctx.negativesFor(t.campaignId))) continue;
      // A phrase negative must never block a search that already converted.
      if (converting.some((c) => c.campaignId === t.campaignId && ctx.alreadyNegated(c.term, new Set([t.term])))) continue;

      const rival = competitors.find((n) => matchesRecordedName(t.term, [n]));
      const other = rival ? undefined : others.find((n) => matchesRecordedName(t.term, [n]));
      const name = rival ?? other;
      let family: ReturnType<typeof offOfferFamily> = null;
      if (name) {
        if (bidOn.some((k) => matchesRecordedName(k, [name]))) continue;
      } else {
        family = offOfferFamily(t.term);
        if (!family || serviceBlockVerdict(t.term, ctx.confirmedServices)) continue;
      }
      claimed.add(key);
      const routineClass = name ? "negative_brand_name" : "negative_off_offer";
      // Never another client's name in words a person reads: the term is enough.
      const why = name
        ? "carries another business's name"
        : family === "job_search" ? "is a job search" : "asks for something free or do-it-yourself";
      const reason = `"${t.term}" ${why}: ${t.clicks} click${t.clicks === 1 ? "" : "s"}, ${usd(t.costMicros)}, no conversions over 90 days.`;
      const monthlyCents = Math.round(t.costMicros / 10_000 / 3);
      findings.push({
        entityType: "search_term", entityId: `${t.campaignId}:${routineClass}:${t.term.toLowerCase().trim()}`,
        entityName: t.term, campaignId: t.campaignId,
        findingType: routineClass, severity: "medium", riskLevel: "low", applicability: "api",
        title: `Block the search "${t.term}" in "${t.campaignName}": it ${why}`,
        summary: `${reason} A phrase negative on the campaign stops it without touching bids, budgets or ad copy.`,
        evidence: {
          metrics: { costMicros: t.costMicros, clicks: t.clicks, conversions: 0 },
          ...win,
          lines: [`${usd(t.costMicros)} · ${t.clicks} clicks · "${t.term}"`],
        },
        estImpactCents: Math.round(monthlyCents * 0.7), impactUnit: "usd_month",
        impactAssumption: "Seventy percent of what this search cost a month over the last 90 days.",
        changePayload: {
          op: "campaignNegatives",
          body: [{ campaign: t.campaignName, matchType: "PHRASE", reason, keywords: [t.term] }],
          plainEnglish: `Add "${t.term}" as a phrase negative on ${t.campaignName}.`,
          guard: "Validated before it is written. Protected terms are refused.",
          routineClass,
        },
        guardNote: "Protected terms are refused, and a negative already there is skipped.",
      });
    }
  }

  // ── The recorded plan says it runs, and it is paused ─────────────────────
  if (input.adGroups && input.planEntities) {
    const today = nextDay(input.windowEnd);
    const low = (s: string) => s.trim().toLowerCase();
    for (const p of input.planEntities) {
      if (p.entity !== "ad_group" || !p.adGroupName || p.plannedStatus !== "ENABLED") continue;
      if (p.activeFrom && p.activeFrom > today) continue;
      const g = input.adGroups.find((a) => low(a.name) === low(p.adGroupName!) && low(a.campaignName) === low(p.campaignName));
      // A paused campaign is a different decision: enabling its ad group would serve nothing.
      if (!g || g.status !== "PAUSED" || g.campaignStatus !== "ENABLED") continue;
      const reason = `The recorded plan has ad group "${g.name}" running${p.activeFrom ? ` from ${p.activeFrom}` : ""}, and it is paused.`;
      findings.push({
        entityType: "ad_group", entityId: `${g.id}:plan`, entityName: g.name, campaignId: g.campaignId,
        findingType: "plan_mismatch", severity: "high", riskLevel: "low", applicability: "api",
        title: `"${g.name}" in "${g.campaignName}" is paused and the plan says it runs`,
        summary: reason,
        evidence: {
          metrics: { plannedEnabled: 1 }, ...win,
          lines: [`${g.campaignName} › ${g.name}: paused now, planned enabled${p.source ? ` (${p.source})` : ""}`],
        },
        estImpactCents: 0, impactUnit: "usd_month",
        impactAssumption: "No dollar estimate: the ad group has not been running.",
        changePayload: {
          op: "adGroupStatuses",
          body: [{ campaign: g.campaignName, adGroup: g.name, status: "ENABLED", reason }],
          plainEnglish: `Turn ad group ${g.name} back on in ${g.campaignName}.`,
          guard: "Only an ad group that is still paused in a running campaign is changed.",
          routineClass: "reenable_planned",
        },
        guardNote: "Only a paused ad group is enabled. Undo pauses it again.",
      });
    }
  }
  return { findings, claimed };
}
