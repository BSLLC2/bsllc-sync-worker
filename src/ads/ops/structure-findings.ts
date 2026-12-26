/**
 * The findings for splitAdGroup and audiences. Raised only where the operation
 * is granted (nobody holds either by default), at most one of each step a run.
 * Every read THROWS, so a failed one is "could not judge", never "nothing found".
 */
import { rankImpact } from "../impact-rank.js";
import type { AuditInput, DerivedFinding } from "../rules.js";
import type { OpsFacts } from "./common.js";
import { retryRefusal, testRefusal, type Test } from "./change-limits.js";
import { readAds } from "./create-rsa.js";
import { targetedPlaces } from "./targeted-places.js";
import { noWorse, planSplit, readGroups, readSince, RETIRE_MIN_DAYS, SPLIT_TYPE, type SplitItem } from "./structure.js";
import { AUDIENCE_TYPE, marketRefusal, matchInterests, OBSERVE_DAYS, planBid, readInterests, readSegment, type AudienceItem } from "./audiences.js";

interface Args { customer: any; facts: OpsFacts; input: AuditInput }

const open = (a: Args, test: Test, changeKey: string, hypothesis: string, conditions: Record<string, string | number>) =>
  testRefusal(test, a.facts.openTests ?? null, a.facts.approvedMonthlyCents ?? null, a.facts.healthcare, a.facts.outcomesUnlike)
  ?? retryRefusal({ changeKey, hypothesis, conditions }, a.facts.losses ?? null);

const days = (a: Args, since: string) => Math.floor((a.facts.now.getTime() - Date.parse(since)) / 86_400_000);

function finding(a: Args, x: { type: string; op: string; item: object; campaignId: string; campaignName: string; entity: string; title: string; summary: string; lines: string[]; guard: string }): DerivedFinding {
  const f: DerivedFinding = {
    entityType: "campaign", entityId: x.entity, entityName: x.campaignName, campaignId: x.campaignId,
    findingType: x.type, severity: "low", riskLevel: "medium", applicability: "api",
    title: x.title, summary: x.summary,
    evidence: { operation: x.type, metrics: {}, windowStart: a.input.windowStart, windowEnd: a.input.windowEnd, lines: x.lines } as DerivedFinding["evidence"],
    estImpactCents: 0, impactUnit: "usd_month", impactAssumption: "No gain is claimed until it is measured.",
    changePayload: { op: x.op, body: [x.item], plainEnglish: x.title, guard: x.guard },
    guardNote: x.guard,
  };
  return { ...f, rank: rankImpact(f, [], a.input.economics, null) };
}

export async function structureFindings(a: Args): Promise<DerivedFinding[]> {
  if (!a.facts.grants?.includes(SPLIT_TYPE) || a.facts.healthcare !== false) return [];
  if (!a.facts.services?.length || a.facts.splits == null) throw new Error("the confirmed services or the record of earlier splits could not be read");
  const out: DerivedFinding[] = [];
  const name = (id: string) => a.input.campaigns.find((c) => c.id === id)?.name ?? id;
  const split = (item: SplitItem, title: string, summary: string, lines: string[], guard: string) => finding(a, {
    type: SPLIT_TYPE, op: "splitAdGroup", item, campaignId: item.campaignId, campaignName: name(item.campaignId),
    entity: `${item.campaignId}:split:${item.adGroupResourceName.split("/").pop()}:${item.step}`, title, summary, lines, guard,
  });
  for (const s of a.facts.splits) {
    if (days(a, s.appliedAt) < RETIRE_MIN_DAYS) continue;
    const fresh = await readSince(a.customer, s.newAdGroup, s.appliedAt.slice(0, 10), a.facts.now);
    if (!noWorse(fresh, s.item.baseline)) continue;
    // Nothing left to pause once the old keywords no longer show as live.
    const live = (await readGroups(a.customer, a.facts.now, s.item.adGroupResourceName))[0]?.keywords.map((k) => k.criterionResourceName) ?? [];
    if (!s.item.keywords.some((k) => live.includes(k.criterionResourceName))) continue;
    const { test: _test, ...rest } = s.item;
    out.push(split({ ...rest, step: "retire", newAdGroupResourceName: s.newAdGroup }, `Pause the old "${s.item.service}" keywords`,
      "The new ad group has measured no worse than these keywords did before.",
      [`New ad group since ${s.appliedAt.slice(0, 10)}: ${fresh.clicks} clicks, ${fresh.conversions} conversions.`],
      "Pauses only the keywords the new ad group copied. Undo turns them back on."));
    break;
  }
  const ads = await readAds(a.customer);
  for (const g of await readGroups(a.customer, a.facts.now)) {
    if (a.facts.splits.some((s) => s.item.adGroupResourceName === g.resourceName || s.newAdGroup === g.resourceName)) continue;
    const plan = planSplit(g, ads, a.facts.services);
    if (!plan.ok || open(a, plan.item.test!, plan.item.changeKey, plan.item.hypothesis, plan.item.conditions)) continue;
    const p = plan.item;
    out.push(split(p, `Give "${p.service}" its own ad group`, "One ad group mixes two services you sell, so its ads cannot speak to either.",
      [`Keywords to copy: ${p.keywords.map((k) => k.text).join(", ")}.`, `Last 30 days: ${p.baseline.clicks} clicks, ${p.baseline.conversions} conversions.`],
      "Same campaign and budget, only running ad lines. The old keywords stay live until the new group has measured no worse. Undo removes the new group."));
    break;
  }
  return out;
}

export async function audienceFindings(a: Args): Promise<DerivedFinding[]> {
  if (!a.facts.grants?.includes(AUDIENCE_TYPE) || a.facts.healthcare !== false) return [];
  if (!a.facts.services?.length || a.facts.observed == null) throw new Error("the confirmed services or the record of watched lists could not be read");
  const out: DerivedFinding[] = [];
  const raise = (item: AudienceItem, campaignId: string, title: string, summary: string, lines: string[], guard: string) => out.push(finding(a, {
    type: AUDIENCE_TYPE, op: "audiences", item, campaignId, campaignName: item.campaignName,
    entity: `${campaignId}:audience:${item.step}`, title, summary, lines, guard,
  }));
  const watched = new Set(a.facts.observed.map((o) => o.campaignResourceName));
  for (const c of a.input.campaigns) {
    const o = a.facts.observed.find((x) => x.campaignResourceName === c.resourceName);
    if (!o || days(a, o.appliedAt) < OBSERVE_DAYS) continue;
    for (const criterion of o.resourceNames) {
      const { segment, campaign } = await readSegment(a.customer, c.id, criterion, o.appliedAt.slice(0, 10), a.facts.now);
      const plan = planBid({ campaignResourceName: c.resourceName!, campaignName: c.name, criterionResourceName: criterion, current: 1, segment, campaign, days: days(a, o.appliedAt) });
      if (!plan.ok || open(a, plan.item.test!, plan.item.changeKey!, plan.item.hypothesis!, plan.item.conditions!)) continue;
      raise(plan.item, c.id, `Test a ${plan.item.to! > 1 ? "higher" : "lower"} bid for one audience on "${c.name}"`, plan.item.hypothesis!,
        [`Watched since ${o.appliedAt.slice(0, 10)}: ${segment.conversions} conversions on ${segment.clicks} clicks, against ${campaign.conversions} on ${campaign.clicks} for the campaign.`],
        "Manual bidding only. A 15% test inside the open test limits. Undo clears it.");
      break;
    }
    if (out.length) break;
  }
  let lists: Awaited<ReturnType<typeof readInterests>> | null = null;
  for (const c of a.input.campaigns) {
    if (!c.resourceName || watched.has(c.resourceName)) continue;
    lists ??= matchInterests(await readInterests(a.customer), a.facts.services);
    if (!lists.length || marketRefusal(await targetedPlaces(a.customer, c.id), a.facts.serviceArea)) continue;
    raise({ step: "observe", campaignResourceName: c.resourceName, campaignName: c.name, interests: lists }, c.id,
      `Watch ${lists.length} in-market audience(s) on "${c.name}"`, "See whether these people convert differently. Nothing about who sees your ads or what is bid changes.",
      lists.map((l) => l.name), "Observation only. Undo removes the lists.");
    break;
  }
  return out;
}
