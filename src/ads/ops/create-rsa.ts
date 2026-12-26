/**
 * OP `createRsa`: one more responsive search ad ALONGSIDE what an ad group runs.
 * Nothing is edited or removed. Copy passes ad-copy.ts against the account's own
 * running ads and the confirmed services, read just before the write; healthcare
 * is always refused. Undo pauses the ad created.
 */
import { enums } from "google-ads-api";
import { ENTITY_STATUS, enumName } from "../google-ads-adapter.js";
import { validateAdCopy, reuseOnlyRefusals, type CopyFacts } from "./ad-copy.js";
import { aiCopyRefusals, quoted, readLine, PIN_FIELD, type GroundedFacts, type Pin } from "./ad-copy-rules.js";
import { checkRn, emptyResult, gaqlString, items, personEdited, recentChanges, refuse, requireClient, type OpCtx, type OpResult, type OpsFacts } from "./common.js";
import type { PriorValue } from "../../apply-ads-changes.js";

export const MAX_RSA_ITEMS = 3;
/** The platform serves at most three enabled responsive search ads per ad group. */
export const MAX_RSAS_PER_GROUP = 3;

export interface RsaItem {
  /** Fresh lines the second model cleared (app writer). */
  checked?: string[];
  adGroupResourceName: string;
  headlines: string[];
  descriptions: string[];
  finalUrl: string;
  reason: string;
  /** AI-written ads only: checked against requiredPins, then sent to Google as pinned_field. */
  pins?: Pin[];
  /** Unset reads as "reused", the stricter wording rule. */
  copySource?: "ai_written" | "reused";
}

const isRsa = (t: unknown) => t === "RESPONSIVE_SEARCH_AD" || String(t) === "15";
export function isApproved(v: unknown): boolean {
  const name = /^\d+$/.test(String(v ?? "")) ? (enums.PolicyApprovalStatus as unknown as Record<number, string>)[Number(v)] : String(v ?? "");
  return name === "APPROVED" || name === "APPROVED_LIMITED";
}
const pinnedAsset = (x: any) => !["", "0", "1", "UNSPECIFIED", "UNKNOWN"].includes(String(x?.pinned_field ?? ""));
/** The pinned assets of an ad, position by name whichever way the API wrote it. */
const pinsOf = (assets: any[]): Pin[] => assets.filter(pinnedAsset).map((x) => ({ text: String(x?.text ?? ""), field: /^\d+$/.test(String(x.pinned_field)) ? String((enums.ServedAssetFieldType as unknown as Record<number, string>)[Number(x.pinned_field)]) : String(x.pinned_field) }));
const samePins = (a: readonly Pin[], b: readonly Pin[]) => a.length === b.length && a.every((p) => b.some((q) => q.text === p.text && q.field === p.field));
const texts = (a: any) => (Array.isArray(a) ? a.map((x: any) => String(x?.text ?? "")).filter(Boolean) : []);

export interface LiveAd {
  campaignRn?: string;
  adGroupRn: string; resourceName: string; status: string | null; rsa: boolean; approved: boolean;
  /** A headline or description is pinned to a position. */
  pinned: boolean;
  pins: Pin[];
  finalUrls: string[]; headlines: string[]; descriptions: string[];
}

/** How old a page read may be before a new ad is not sent there. */
export const PAGE_MAX_AGE_DAYS = 35;
const pageKey = (u: string) => u.trim().toLowerCase().replace(/[?#].*$/, "").replace(/\/+$/, "");

/** Why a new ad may not land here, or null. */
export function pageRefusal(url: string, pages: readonly { url: string; ok: boolean; readAt: string }[] | null, now: Date): string | null {
  if (pages == null) return "landing page health could not be read";
  const good = pages.some((p) => p.ok && pageKey(p.url) === pageKey(url)
    && (now.getTime() - Date.parse(`${p.readAt}T00:00:00Z`)) / 86_400_000 <= PAGE_MAX_AGE_DAYS);
  return good ? null : `the landing page has not been read as working in the last ${PAGE_MAX_AGE_DAYS} days`;
}

/** How old a page read may be is checked above; this is what a read page says. */
export const pageTextsFor = (url: string, pages: OpsFacts["pages"]) =>
  Array.from(new Set((pages ?? []).filter((p) => p.ok && pageKey(p.url) === pageKey(url)).flatMap((p) => p.texts ?? [])));

/** True for a client that is or ever was on the list: its account may hold AI ads. */
export const mayHoldAi = (facts: OpsFacts) => !!(facts.aiClient || facts.aiEver);
/** Ads a model wrote are never proof. Where which ones those are could not be read, no ad of a client ever listed is;
 *  any other client has none written for it, so its ads are read as before. */
export const provableAds = (ads: readonly LiveAd[], facts: OpsFacts): LiveAd[] => {
  const ours = facts.aiAdNames;
  return ours == null ? (mayHoldAi(facts) ? [] : [...ads]) : ads.filter((a) => !ours.includes(a.resourceName));
};

/** Lines a model composed, wherever they turn up again. */
export const notOurs = (lines: readonly string[], facts: OpsFacts) => lines.filter((l) => !(facts.aiLines ?? []).includes(quoted(l)));

const running = (ads: readonly LiveAd[]) => ads.filter((a) => a.status === "ENABLED" && a.approved);

/** What AI-written wording for one ad group, and whether this is healthcare, is judged on. Running lines are never a source. */
export function groundedFacts(facts: OpsFacts, ads: readonly LiveAd[], adGroupRn: string, finalUrl: string): GroundedFacts {
  const lines = (list: readonly LiveAd[]) => list.flatMap((a) => [...a.headlines, ...a.descriptions]);
  return {
    healthcare: facts.healthcare, listed: facts.aiClient ?? null, adTexts: lines(running(ads).filter((a) => a.adGroupRn === adGroupRn)),
    otherTexts: [...lines(running(ads).filter((a) => a.adGroupRn !== adGroupRn)), ...pageTextsFor(finalUrl, facts.pages)],
    services: (facts.services ?? []).map((s) => s.name), locations: facts.locations ?? [], brandNames: facts.brandNames ?? [],
    industry: facts.industry ?? [], competitorNames: facts.recordedCompetitors ?? null,
    pageTexts: pageTextsFor(finalUrl, facts.pages), otherClients: facts.otherClients,
  };
}

/** Every ad on the account that is not removed. */
export async function readAds(customer: any): Promise<LiveAd[]> {
  const rows = await customer.query(`
    SELECT campaign.resource_name, ad_group.resource_name, ad_group_ad.resource_name, ad_group_ad.status, ad_group_ad.ad.type,
           ad_group_ad.ad.final_urls, ad_group_ad.policy_summary.approval_status,
           ad_group_ad.ad.responsive_search_ad.headlines, ad_group_ad.ad.responsive_search_ad.descriptions
      FROM ad_group_ad
     WHERE ad_group_ad.status != 'REMOVED'`);
  return rows.map((r: any): LiveAd => ({
    adGroupRn: String(r.ad_group?.resource_name ?? ""),
    campaignRn: String(r.campaign?.resource_name ?? ""),
    resourceName: String(r.ad_group_ad?.resource_name ?? ""),
    status: enumName(ENTITY_STATUS, r.ad_group_ad?.status),
    rsa: isRsa(r.ad_group_ad?.ad?.type),
    approved: isApproved(r.ad_group_ad?.policy_summary?.approval_status),
    pinned: [...(r.ad_group_ad?.ad?.responsive_search_ad?.headlines ?? []), ...(r.ad_group_ad?.ad?.responsive_search_ad?.descriptions ?? [])].some(pinnedAsset),
    pins: pinsOf([...(r.ad_group_ad?.ad?.responsive_search_ad?.headlines ?? []), ...(r.ad_group_ad?.ad?.responsive_search_ad?.descriptions ?? [])]),
    finalUrls: (r.ad_group_ad?.ad?.final_urls ?? []).map(String) as string[],
    headlines: texts(r.ad_group_ad?.ad?.responsive_search_ad?.headlines),
    descriptions: texts(r.ad_group_ad?.ad?.responsive_search_ad?.descriptions),
  }));
}

/** Lines that are running and approved. A paused or disapproved ad proves nothing. */
export const runningTexts = (ads: readonly LiveAd[]) =>
  ads.filter((a) => a.status === "ENABLED" && a.approved).flatMap((a) => [...a.headlines, ...a.descriptions]);

/**
 * When a new ad is a copy of one already running. 70% of its headlines: under
 * that, at least three lines in ten that a searcher can see are new. And half of
 * its descriptions: copy may only reuse approved descriptions, so sharing one or
 * two is normal and sharing half beside the same headlines is the same ad.
 * Both, in ONE ad: a fresh mix of lines from several ads is not a copy.
 */
export const NEAR_COPY_HEADLINE_SHARE = 0.7;
export const NEAR_COPY_DESCRIPTION_SHARE = 0.5;
const line = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}$%£€]+/gu, " ").trim();
export function nearCopy(
  copy: { headlines: readonly string[]; descriptions: readonly string[] },
  running: readonly { headlines: readonly string[]; descriptions: readonly string[] }[],
): boolean {
  const share = (mine: readonly string[], theirs: readonly string[]) => {
    const held = new Set(theirs.map(line));
    return mine.length ? mine.filter((x) => held.has(line(x))).length / mine.length : 0;
  };
  return running.some((a) => share(copy.headlines, a.headlines) >= NEAR_COPY_HEADLINE_SHARE
    && share(copy.descriptions, a.descriptions) >= NEAR_COPY_DESCRIPTION_SHARE);
}

/** What the legal rules and the reuse rule read for one landing page. */
export const copyFactsFor = (facts: OpsFacts, adTexts: readonly string[], finalUrl: string): CopyFacts => ({
  healthcare: facts.healthcare, adTexts, services: (facts.services ?? []).map((s) => s.name), competitorNames: facts.competitorNames,
  points: facts.aiClient?.sellingPoints ?? [], otherClients: facts.otherClients, brandNames: facts.brandNames ?? [],
  locations: facts.locations ?? [], pageTexts: pageTextsFor(finalUrl, facts.pages),
});

/** Running, Google-approved ads of one campaign that send to one landing page, and no AI-written one. */
export const reusePool = (ads: readonly LiveAd[], facts: OpsFacts, adGroupRn: string, finalUrl: string): LiveAd[] => {
  const campaign = ads.find((a) => a.adGroupRn === adGroupRn)?.campaignRn;
  return campaign ? provableAds(ads, facts).filter((a) => a.campaignRn === campaign && a.status === "ENABLED" && a.approved && a.finalUrls.includes(finalUrl)) : [];
};

export async function applyCreateRsa(ctx: OpCtx, body: unknown): Promise<OpResult> {
  const facts = requireClient(ctx.facts);
  const list = items<RsaItem>(body, MAX_RSA_ITEMS, "new ad");
  const ads = await readAds(ctx.customer);
  const reuseOnly = facts.healthcare === true && facts.healthcareReuse === true;
  const payload: any[] = [];
  const composed: string[][] = [];
  const pins: Pin[][] = [];
  const seen = new Set<string>();
  for (const i of list) {
    const group = checkRn(i.adGroupResourceName, ctx.customerId, "adGroups");
    if (seen.has(group)) refuse("one new ad per ad group.");
    seen.add(group);
    const ai = i.copySource === "ai_written";
    if (facts.aiAdNames == null && (ai || mayHoldAi(facts))) refuse("which ads a model wrote could not be read, so no new ad is added.");
    if (ai && !["launch", "active"].includes(String(facts.clientStatus))) refuse("this client is paused or not live, so no written ad is added.");
    const g = await ctx.customer.query(`
      SELECT ad_group.resource_name, ad_group.status, campaign.status
        FROM ad_group WHERE ad_group.resource_name = ${gaqlString(group)}`);
    if (!g.length || [g[0].ad_group?.status, g[0].campaign?.status].some((s) => enumName(ENTITY_STATUS, s) !== "ENABLED")) refuse("the ad group is not live.");
    const own = ads.filter((a: LiveAd) => a.adGroupRn === group);
    // A new ad carries no pins, so a group that pins would get its lines in any order.
    if (own.some((a: LiveAd) => a.status === "ENABLED" && a.pinned)) refuse("the ad group pins headlines or descriptions to positions, so a person writes its next ad.");
    if (own.filter((a: LiveAd) => a.rsa && a.status === "ENABLED").length >= MAX_RSAS_PER_GROUP) refuse(`the ad group already runs ${MAX_RSAS_PER_GROUP} responsive search ads.`);
    if (!own.some((a: LiveAd) => a.finalUrls.includes(i.finalUrl))) refuse("the final URL is not one this ad group already uses.");
    if (ctx.brokenUrls?.some((b) => i.finalUrl.startsWith(b))) refuse("the final URL is on the broken-URL list.");
    const page = pageRefusal(i.finalUrl, facts.pages, facts.now);
    if (page) refuse(`${page}.`);
    const grounded = { ...groundedFacts(facts, ads, group, i.finalUrl), checked: i.checked ?? [] };
    const copyFacts = copyFactsFor(facts, notOurs(runningTexts(provableAds(ads, facts)), facts), i.finalUrl);
    const problems = ai ? aiCopyRefusals(i, grounded)
      : reuseOnly ? reuseOnlyRefusals(i, reusePool(ads, facts, group, i.finalUrl), copyFacts) : validateAdCopy(i, copyFacts);
    composed.push(ai ? [...i.headlines.filter((l) => !readLine(l, "headline", grounded).quote), ...i.descriptions.filter((l) => !readLine(l, "description", grounded).quote)] : []);
    if (problems.length) refuse(`the copy is not supported: ${problems.slice(0, 3).join("; ")}.`);
    // Reused wording is never pinned. An AI item's pins passed the rules above.
    const held = ai ? (i.pins ?? []).map((p) => ({ text: p.text, field: p.field })) : [];
    pins.push(held);
    const same = (a: string[], b: string[]) => a.length === b.length && a.every((x) => b.includes(x));
    if (own.some((a: LiveAd) => same(a.headlines, i.headlines) && same(a.descriptions, i.descriptions))) refuse("the ad group already has this exact ad.");
    if (nearCopy(i, own.filter((a: LiveAd) => a.status === "ENABLED"))) refuse("most of the new ad already runs together in one ad of this ad group.");
    payload.push({
      ad_group: group, status: "ENABLED",
      ad: {
        final_urls: [i.finalUrl],
        responsive_search_ad: {
          headlines: i.headlines.map((text) => (held.some((p) => p.text === text && p.field === PIN_FIELD) ? { text, pinned_field: enums.ServedAssetFieldType.HEADLINE_1 } : { text })),
          descriptions: i.descriptions.map((text) => ({ text })),
        },
      },
    });
  }

  await ctx.customer.adGroupAds.create(payload, { validate_only: true });
  ctx.say(`  ✅ ${payload.length} new responsive search ad(s) — validated`);
  const out = emptyResult();
  if (!ctx.apply) return out;
  const res: any = await ctx.customer.adGroupAds.create(payload);
  const names: string[] = (res?.results ?? []).map((r: any) => r.resource_name).filter(Boolean);
  if (names.length) {
    out.priorValues = [{ kind: "ads_created", resourceNames: names,
      created: list.map((i, n) => ({ headlines: i.headlines, descriptions: i.descriptions, finalUrl: i.finalUrl, copySource: i.copySource ?? "reused", composed: composed[n] ?? [], ...(pins[n]?.length ? { pins: pins[n] } : {}) })) }];
    out.rollback = names.map((n) => `new ad: pause ${n}`);
    out.results = [{ op: "createRsa", detail: res }];
    const after = await readAds(ctx.customer).catch(() => [] as LiveAd[]);
    ctx.say(names.every((n) => after.some((a: LiveAd) => a.resourceName === n)) ? "     APPLIED and read back" : "     APPLIED, but the read-back did not find the new ad");
    // A pinned ad that does not come back pinned as sent is not one that was approved.
    const loose = names.filter((n, k) => pins[k]?.length && !samePins(after.find((a) => a.resourceName === n)?.pins ?? [], pins[k]!));
    if (loose.length) await pauseAndFail(ctx, loose, out.priorValues);
  }
  return out;
}

/** Every ad of a change whose read-back shows a pin missing or altered is paused, and the change fails. */
async function pauseAndFail(ctx: OpCtx, loose: string[], created: PriorValue[]): Promise<never> {
  const all = created.flatMap((p) => (p.kind === "ads_created" ? p.resourceNames : []));
  let paused = false;
  try {
    await ctx.customer.adGroupAds.update(all.map((resource_name) => ({ resource_name, status: "PAUSED" })));
    const after = await readAds(ctx.customer);
    paused = all.every((n) => after.find((a) => a.resourceName === n)?.status === "PAUSED");
  } catch { /* said below */ }
  const why = `The read-back did not show the pinned headline on ${loose.join(", ")}. ${paused ? "The new ad(s) were paused." : `PAUSE BY HAND, the pause was not confirmed: ${all.join(", ")}.`}`;
  // What was created stays on record, so its lines are never taken as proof.
  throw Object.assign(new Error(why), { createdAds: created });
}

/** Pauses the ads this created, leaving any a person has since edited. */
export async function undoCreateRsa(ctx: OpCtx, pv: Extract<PriorValue, { kind: "ads_created" }>): Promise<string | null> {
  const events = await recentChanges(ctx.customer, new Date());
  const ads = await readAds(ctx.customer);
  const same = (a: string[], b: string[]) => a.length === b.length && a.every((x) => b.includes(x));
  const left: string[] = [];
  const pause: string[] = [];
  pv.resourceNames.forEach((n, i) => {
    const live = ads.find((a) => a.resourceName === n);
    const made = pv.created?.[i];
    if (!live || live.status === "PAUSED") return;
    if (!made || !samePins(live.pins, made.pins ?? []) || !same(live.headlines, made.headlines) || !same(live.descriptions, made.descriptions)
      || !live.finalUrls.includes(made.finalUrl) || (events && personEdited(events, n))) {
      left.push(`${n} was edited after it was added, so it was left running.`);
    } else pause.push(n);
  });
  // With no history to check against, the ad group is never left with nothing serving.
  if (!events) {
    for (const n of [...pause]) {
      const live = ads.find((a) => a.resourceName === n)!;
      const serving = (a: LiveAd) => a.status === "ENABLED" && a.approved;
      if (serving(live) && !ads.some((a) => a.adGroupRn === live.adGroupRn && !pause.includes(a.resourceName) && serving(a))) {
        pause.splice(pause.indexOf(n), 1);
        left.push(`${n} is the last serving ad in its ad group and the change history could not be read, so it was left running.`);
      }
    }
  }
  if (pause.length) {
    const payload = pause.map((resource_name) => ({ resource_name, status: "PAUSED" }));
    await ctx.customer.adGroupAds.update(payload, { validate_only: true });
    if (ctx.apply) {
      await ctx.customer.adGroupAds.update(payload);
      const after = await readAds(ctx.customer);
      for (const n of pause) if (after.find((a) => a.resourceName === n)?.status === "ENABLED") left.push(`${n}: the pause was sent but the read-back did not confirm it.`);
    }
  }
  return left.length ? left.join(" ") : null;
}
