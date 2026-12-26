/**
 * OP `newSearchCampaign`: a whole Search campaign from a file, always PAUSED,
 * in one atomic request.
 *
 * NOT A STANDING-AUTOMATION OPERATION. No permission names it and no finding
 * builds it. It runs only from an explicit change set run by the lead after
 * release authorization: it needs `facts.launch`, which only the change-set
 * command loads (launch-facts.ts). Turning a campaign on is a separate
 * `entityStatus` change.
 */
import { enums } from "google-ads-api";
import { enumName, ENTITY_STATUS } from "../google-ads-adapter.js";
import { aiCopyClient, approvalStands, lawAd, lawLine, type LawContext } from "./ad-copy-rules.js";
import { emptyResult, gaqlString, items, refuse, requireClient, type OpCtx, type OpResult, type OpsFacts } from "./common.js";
import { judge, observe, resultUnknown } from "./settle.js";
import type { PriorValue } from "../../apply-ads-changes.js";

export const MAX_CAMPAIGNS = 6;
export const MONTH_DAYS = 30.4;

type Line = string | { text: string; pin?: number };
export interface NewAd { headlines: Line[]; descriptions: Line[]; path1?: string; path2?: string }
export interface NewAdGroup { name: string; maxCpcUsd: number; finalUrl: string; keywords: { exact?: string[]; phrase?: string[] }; ads: NewAd[] }
export interface NewSearchCampaign {
  name: string;
  dailyBudgetUsd: number;
  geo: (string | { id: string })[];
  excludedGeo?: (string | { id: string })[];
  languageId: string;
  tracking?: { finalUrlSuffix?: string; trackingTemplate?: string };
  negatives?: { text: string; match: "EXACT" | "PHRASE" }[];
  sitelinks?: { text: string; line1?: string; line2?: string; url: string }[];
  callouts?: string[];
  snippet?: { header: string; values: string[] };
  adGroups: NewAdGroup[];
}

const CAMPAIGN_KEYS = ["name", "dailyBudgetUsd", "geo", "excludedGeo", "languageId", "tracking", "negatives", "sitelinks", "callouts", "snippet", "adGroups"];
const GROUP_KEYS = ["name", "maxCpcUsd", "finalUrl", "keywords", "ads"];
const text = (l: Line) => (typeof l === "string" ? l : l.text);
const micros = (usd: number) => Math.round(usd * 100) * 10_000;
const only = (o: object, keys: string[], what: string) => {
  const extra = Object.keys(o).filter((k) => !keys.includes(k));
  if (extra.length) refuse(`${what} has a field this operation does not know: ${extra.join(", ")}.`);
};
const fits = (s: unknown, max: number, what: string): string => {
  if (typeof s !== "string" || !s.trim()) refuse(`${what} is empty.`);
  if ((s as string).length > max) refuse(`${what} "${s}" is over ${max} characters.`);
  return s as string;
};
const keywordText = (s: unknown, what: string): string => {
  const t = fits(s, 80, what);
  if (t.trim().split(/\s+/).length > 10 || /[!@%,*^()={};~`<>?|\[\]"+\\]/.test(t)) refuse(`${what} "${t}" is not a plain keyword of ten words or fewer.`);
  return t;
};

/** Whether this month's approved budget covers these daily budgets. Null = it does. */
export function monthRefusal(dailyMicros: number, approvedMonthlyCents: number | null | undefined): string | null {
  if (approvedMonthlyCents == null || !(approvedMonthlyCents > 0)) return "no approved monthly budget is recorded";
  const month = Math.round((dailyMicros * MONTH_DAYS) / 10_000);
  return month > approvedMonthlyCents
    ? `the enabled Search budgets would come to $${(month / 100).toFixed(2)} a month, above the $${(approvedMonthlyCents / 100).toFixed(2)} approved` : null;
}

/** The daily total of every enabled Search campaign's budget, a shared one counted once. THROWS on a failed read. */
export async function enabledSearchDailyMicros(customer: any, alsoCampaigns: readonly string[] = []): Promise<number> {
  const rows = await customer.query(`SELECT campaign.resource_name, campaign.status, campaign.advertising_channel_type, campaign_budget.resource_name, campaign_budget.amount_micros
    FROM campaign WHERE campaign.status != 'REMOVED'`);
  const budgets = new Map<string, number>();
  for (const r of rows as any[]) {
    const on = enumName(ENTITY_STATUS, r.campaign.status) === "ENABLED" && enumName(enums.AdvertisingChannelType as any, r.campaign.advertising_channel_type) === "SEARCH";
    if (!on && !alsoCampaigns.includes(r.campaign.resource_name)) continue;
    const amount = Number(r.campaign_budget?.amount_micros);
    if (!(amount >= 0)) refuse("an enabled campaign's budget could not be read.");
    budgets.set(String(r.campaign_budget.resource_name), amount);
  }
  return Array.from(budgets.values()).reduce((a, b) => a + b, 0);
}

/** The same client rules for creating and for turning on. */
export function launchClientRefusal(facts: OpsFacts): void {
  // The same two statuses every other ads job works on (store.ts, sweep-plan.ts).
  if (facts.clientStatus !== "launch" && facts.clientStatus !== "active") refuse(`the client's status is ${facts.clientStatus ?? "not recorded"}, not launch or active.`);
  if (facts.healthcare !== false) refuse("this client is healthcare, or that is not recorded.");
}

/** Answers that mean "ask again later": the site host sends 202 to a quick run of automated reads. */
const LATER = new Set([202, 429, 503]);
export const PAGE_RETRY = { tries: 4, waitMs: 12_000 };
const pagesRead = new WeakMap<OpCtx, Map<string, Promise<string>>>();
/** Each page is read once per run, however many ads and links point at it. */
function readPage(ctx: OpCtx, url: string): Promise<string> {
  const seen = pagesRead.get(ctx) ?? new Map<string, Promise<string>>();
  pagesRead.set(ctx, seen);
  if (!seen.has(url)) seen.set(url, fetchPage(ctx, url));
  return seen.get(url)!;
}

/** What the page says, or a refusal where it does not answer 200 at this address. */
async function fetchPage(ctx: OpCtx, url: string): Promise<string> {
  if (!/^https:\/\/[^\s]+$/.test(url)) refuse(`"${url}" is not an https address.`);
  if (ctx.brokenUrls?.some((b) => url.startsWith(b))) refuse(`${url} is on the broken-URL list.`);
  let res: any;
  try {
    for (let n = 1; ; n++) {
      res = await (ctx.fetch ?? fetch)(url, { redirect: "manual", signal: AbortSignal.timeout(20_000) });
      if (!LATER.has(res.status) || n >= PAGE_RETRY.tries) break;
      await new Promise((r) => setTimeout(r, PAGE_RETRY.waitMs));
    }
  } catch {
    return refuse(`${url} could not be read.`);
  }
  if (res.status !== 200) refuse(`${url} answered ${res.status}${res.status >= 300 && res.status < 400 ? ", a redirect" : ""}, not 200.`);
  return String(await res.text()).replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ").replace(/<[^>]+>/g, " ").replace(/&amp;/g, "&").replace(/\s+/g, " ");
}

const squash = (s: string) => s.toLowerCase().replace(/\s*,\s*/g, ",").trim();

/** A canonical place name to its constant. Refused unless exactly one place is meant. */
export async function resolvePlace(ctx: OpCtx, place: string | { id: string }): Promise<string> {
  if (typeof place !== "string") {
    if (!/^\d+$/.test(String(place?.id ?? ""))) refuse("a location id is digits.");
    ctx.say(`     location id ${place.id}`);
    return `geoTargetConstants/${place.id}`;
  }
  // Asked as a query: the suggest call signs in another way and fails on the workflow machine (2026-12-26).
  const rows: any[] = (await ctx.customer.query(`
    SELECT geo_target_constant.resource_name, geo_target_constant.canonical_name, geo_target_constant.target_type, geo_target_constant.status
      FROM geo_target_constant WHERE geo_target_constant.name LIKE ${gaqlString(`${place.split(",")[0]!.trim()}%`)}`)) ?? [];
  const found = rows.map((r: any) => r.geo_target_constant)
    .filter((g: any) => g && (!g.status || enumName(enums.GeoTargetConstantStatus as any, g.status) === "ENABLED"));
  const want = squash(place);
  // Close matches in the same state first, so a refusal shows the name to use.
  const near = (g: any) => Number(squash(String(g.canonical_name)).includes(squash(place.split(",")[1] ?? place)));
  const hits = found.filter((g: any) => [want, `${want},united states`].includes(squash(String(g.canonical_name))));
  if (hits.length !== 1) {
    refuse(`"${place}" is not exactly one location. Matches: ${[...found].sort((a: any, b: any) => near(b) - near(a)).slice(0, 8).map((g: any) => `${g.canonical_name} (${g.target_type}, id ${g.resource_name.split("/")[1]})`).join("; ") || "none"}.`);
  }
  ctx.say(`     location "${place}" matched ${hits[0].canonical_name} (${hits[0].target_type}, id ${String(hits[0].resource_name).split("/")[1]})`);
  return String(hits[0].resource_name);
}

function lawFor(facts: OpsFacts, places: string[]): LawContext {
  if (!facts.competitorNames) refuse("the competitor names could not be read, so no line can be checked.");
  const listed = aiCopyClient(facts.launch!.clientId);
  return {
    healthcare: facts.healthcare,
    points: (listed?.sellingPoints ?? []).filter((p) => approvalStands(p)),
    competitorNames: facts.competitorNames,
    otherClients: facts.launch!.otherClients,
    brandNames: [facts.launch!.clientName, ...(facts.brandPatterns ?? [])],
    services: (facts.services ?? []).map((s) => s.name),
    locations: [...places, ...(facts.serviceArea ? [facts.serviceArea.split(",")[0]!] : [])],
    today: facts.now.toISOString().slice(0, 10),
  };
}
const lawful = (law: LawContext, line: string, kind: "headline" | "description") => {
  const no = lawLine(line, kind, law);
  if (no) refuse(`"${line}" may not run (rule ${no.rule}): it ${no.why}.`);
};

/** Every check that needs no account. THROWS the first refusal. */
export async function checkCampaign(ctx: OpCtx, c: NewSearchCampaign, law: LawContext): Promise<void> {
  only(c, CAMPAIGN_KEYS, "a campaign");
  fits(c.name, 128, "campaign name");
  if (!(c.dailyBudgetUsd > 0)) refuse(`"${c.name}" has no daily budget.`);
  if (!c.geo?.length) refuse(`"${c.name}" names no location, which would be everywhere.`);
  if (!/^\d+$/.test(String(c.languageId ?? ""))) refuse(`"${c.name}" has no language id.`);
  for (const n of c.negatives ?? []) {
    keywordText(n.text, "negative");
    if (n.match !== "EXACT" && n.match !== "PHRASE") refuse(`negative "${n.text}" is broad, or its match type is not stated.`);
  }
  for (const s of c.sitelinks ?? []) {
    lawful(law, fits(s.text, 25, "sitelink"), "headline");
    if (!!s.line1 !== !!s.line2) refuse(`sitelink "${s.text}" has one line of two.`);
    for (const l of [s.line1, s.line2]) if (l) lawful(law, fits(l, 35, "sitelink line"), "description");
    await readPage(ctx, s.url);
  }
  for (const x of c.callouts ?? []) lawful(law, fits(x, 25, "callout"), "headline");
  if (c.snippet) {
    fits(c.snippet.header, 25, "snippet header");
    if (!(c.snippet.values?.length >= 3 && c.snippet.values.length <= 10)) refuse("a structured snippet has 3 to 10 values.");
    for (const v of c.snippet.values) lawful(law, fits(v, 25, "snippet value"), "headline");
  }
  if (!c.adGroups?.length) refuse(`"${c.name}" has no ad group.`);
  if (new Set(c.adGroups.map((g) => g.name)).size !== c.adGroups.length) refuse(`"${c.name}" repeats an ad group name.`);
  for (const g of c.adGroups) {
    only(g, GROUP_KEYS, "an ad group");
    fits(g.name, 255, "ad group name");
    if (!(g.maxCpcUsd > 0)) refuse(`ad group "${g.name}" has no max CPC.`);
    only(g.keywords ?? {}, ["exact", "phrase"], `ad group "${g.name}" keywords (exact and phrase only, never broad)`);
    const words = [...(g.keywords?.exact ?? []), ...(g.keywords?.phrase ?? [])];
    if (!words.length) refuse(`ad group "${g.name}" has no keyword.`);
    words.forEach((k) => keywordText(k, "keyword"));
    if (!(g.ads?.length >= 1 && g.ads.length <= 3)) refuse(`ad group "${g.name}" needs 1 to 3 ads.`);
    const page = await readPage(ctx, g.finalUrl);
    for (const ad of g.ads) {
      if (!(ad.headlines?.length >= 3 && ad.headlines.length <= 15)) refuse(`an ad in "${g.name}" needs 3 to 15 headlines.`);
      if (!(ad.descriptions?.length >= 2 && ad.descriptions.length <= 4)) refuse(`an ad in "${g.name}" needs 2 to 4 descriptions.`);
      for (const [list, max, kind, pins] of [[ad.headlines, 30, "headline", 3], [ad.descriptions, 90, "description", 2]] as const) {
        for (const l of list) {
          lawful(law, fits(text(l), max, kind), kind);
          const pin = typeof l === "string" ? undefined : l.pin;
          if (pin !== undefined && !(Number.isInteger(pin) && pin >= 1 && pin <= pins)) refuse(`"${text(l)}" is pinned to a position that does not exist.`);
        }
      }
      for (const p of [ad.path1, ad.path2]) if (p && (p.length > 15 || /[\s/]/.test(p))) refuse(`path "${p}" is over 15 characters, or has a space or slash.`);
      if (ad.path2 && !ad.path1) refuse("path2 needs path1.");
      const why = lawAd({ headlines: ad.headlines.map(text), descriptions: ad.descriptions.map(text) }, law, [page])[0];
      if (why) refuse(`an ad in "${g.name}" may not run (rule ${why.rule}): it ${why.why}.`);
    }
  }
}

/** The tracking the account's campaigns already use, unless the file states its own. */
async function trackingFor(ctx: OpCtx, c: NewSearchCampaign): Promise<{ final_url_suffix?: string; tracking_url_template?: string }> {
  const shape = (suffix: unknown, template: unknown) => ({ ...(suffix ? { final_url_suffix: String(suffix) } : {}), ...(template ? { tracking_url_template: String(template) } : {}) });
  if (c.tracking) return shape(c.tracking.finalUrlSuffix, c.tracking.trackingTemplate);
  const rows = await ctx.customer.query(`SELECT campaign.name, campaign.final_url_suffix, campaign.tracking_url_template FROM campaign WHERE campaign.status != 'REMOVED'`);
  const used = new Set((rows as any[]).map((r) => JSON.stringify(shape(r.campaign.final_url_suffix, r.campaign.tracking_url_template))));
  if (used.size > 1) refuse(`the account's campaigns track in ${used.size} different ways, so the file must state "tracking".`);
  return used.size ? JSON.parse(Array.from(used)[0]!) : {};
}

const PIN = { headline: ["HEADLINE_1", "HEADLINE_2", "HEADLINE_3"], description: ["DESCRIPTION_1", "DESCRIPTION_2"] } as const;
const asset = (l: Line, kind: "headline" | "description") => (typeof l === "string" || l.pin === undefined ? { text: text(l) }
  : { text: l.text, pinned_field: enums.ServedAssetFieldType[PIN[kind][l.pin - 1]!] });

/** The whole request. Temporary ids are negative and never repeat. */
export function buildOperations(customerId: string, list: NewSearchCampaign[], resolved: { geo: string[]; excluded: string[]; tracking: object }[]): any[] {
  let id = 0;
  const temp = (kind: string) => `customers/${customerId}/${kind}/${--id}`;
  const ops: any[] = [];
  const create = (entity: string, resource: object) => ops.push({ entity, operation: "create", resource });
  const assets = new Map<string, string>();
  list.forEach((c, n) => {
    const budget = temp("campaignBudgets"), campaign = temp("campaigns");
    create("campaign_budget", { resource_name: budget, name: `${c.name} budget`, amount_micros: micros(c.dailyBudgetUsd),
      delivery_method: enums.BudgetDeliveryMethod.STANDARD, explicitly_shared: false });
    create("campaign", {
      resource_name: campaign, name: c.name, status: enums.CampaignStatus.PAUSED, advertising_channel_type: enums.AdvertisingChannelType.SEARCH,
      campaign_budget: budget, manual_cpc: { enhanced_cpc_enabled: false },
      network_settings: { target_google_search: true, target_search_network: false, target_content_network: false, target_partner_search_network: false },
      geo_target_type_setting: { positive_geo_target_type: enums.PositiveGeoTargetType.PRESENCE, negative_geo_target_type: enums.NegativeGeoTargetType.PRESENCE },
      contains_eu_political_advertising: enums.EuPoliticalAdvertisingStatus.DOES_NOT_CONTAIN_EU_POLITICAL_ADVERTISING,
      ...resolved[n]!.tracking,
    });
    for (const g of resolved[n]!.geo) create("campaign_criterion", { campaign, location: { geo_target_constant: g } });
    for (const g of resolved[n]!.excluded) create("campaign_criterion", { campaign, negative: true, location: { geo_target_constant: g } });
    create("campaign_criterion", { campaign, language: { language_constant: `languageConstants/${c.languageId}` } });
    for (const k of c.negatives ?? []) create("campaign_criterion", { campaign, negative: true, keyword: { text: k.text, match_type: enums.KeywordMatchType[k.match] } });
    for (const g of c.adGroups) {
      const group = temp("adGroups");
      create("ad_group", { resource_name: group, campaign, name: g.name, status: enums.AdGroupStatus.ENABLED, type: enums.AdGroupType.SEARCH_STANDARD, cpc_bid_micros: micros(g.maxCpcUsd) });
      for (const [match, words] of [["EXACT", g.keywords.exact ?? []], ["PHRASE", g.keywords.phrase ?? []]] as const) {
        for (const k of words) create("ad_group_criterion", { ad_group: group, status: enums.AdGroupCriterionStatus.ENABLED, keyword: { text: k, match_type: enums.KeywordMatchType[match] } });
      }
      for (const a of g.ads) {
        create("ad_group_ad", { ad_group: group, status: enums.AdGroupAdStatus.ENABLED, ad: { final_urls: [g.finalUrl], responsive_search_ad: {
          headlines: a.headlines.map((l) => asset(l, "headline")), descriptions: a.descriptions.map((l) => asset(l, "description")),
          ...(a.path1 ? { path1: a.path1 } : {}), ...(a.path2 ? { path2: a.path2 } : {}),
        } } });
      }
    }
    const link = (field: "SITELINK" | "CALLOUT" | "STRUCTURED_SNIPPET", body: object) => {
      // One asset per distinct content, linked to every campaign that carries it.
      const key = JSON.stringify(body);
      let rn = assets.get(key);
      if (!rn) { rn = temp("assets"); assets.set(key, rn); create("asset", { resource_name: rn, ...body }); }
      create("campaign_asset", { campaign, asset: rn, field_type: enums.AssetFieldType[field] });
    };
    for (const s of c.sitelinks ?? []) link("SITELINK", { final_urls: [s.url], sitelink_asset: { link_text: s.text, ...(s.line1 ? { description1: s.line1, description2: s.line2 } : {}) } });
    for (const x of c.callouts ?? []) link("CALLOUT", { callout_asset: { callout_text: x } });
    if (c.snippet) link("STRUCTURED_SNIPPET", { structured_snippet_asset: { header: c.snippet.header, values: c.snippet.values } });
  });
  return ops;
}

export async function applyNewSearchCampaign(ctx: OpCtx, body: unknown): Promise<OpResult> {
  const facts = requireClient(ctx.facts);
  if (!facts.launch || facts.automation) refuse("a new campaign runs only from a change set run by hand.");
  launchClientRefusal(facts);
  if (facts.launch!.writeAuthority !== "changes") refuse("no ads change authority is recorded for this client.");
  const list = items<NewSearchCampaign>(body, MAX_CAMPAIGNS, "campaign");
  if (new Set(list.map((c) => c.name)).size !== list.length) refuse("two campaigns share a name.");
  // First, so a repeat run, or one after an unclear send, never makes a second.
  for (const c of list) {
    const there = await ctx.customer.query(`SELECT campaign.resource_name FROM campaign WHERE campaign.name = ${gaqlString(String(c.name))} AND campaign.status != 'REMOVED'`);
    if (there.length) refuse(`a campaign named "${c.name}" already exists (${there[0].campaign.resource_name}).`);
  }
  const law = lawFor(facts, list.flatMap((c) => (c.geo ?? []).filter((g): g is string => typeof g === "string").map((g) => g.split(",")[0]!)));
  for (const c of list) await checkCampaign(ctx, c, law);
  const daily = await enabledSearchDailyMicros(ctx.customer) + list.reduce((s, c) => s + micros(c.dailyBudgetUsd), 0);
  const over = monthRefusal(daily, facts.approvedMonthlyCents);
  if (over) refuse(`${over}.`);

  const resolved = [];
  for (const c of list) {
    const geo = [], excluded = [];
    for (const g of c.geo) geo.push(await resolvePlace(ctx, g));
    for (const g of c.excludedGeo ?? []) excluded.push(await resolvePlace(ctx, g));
    const tracking = await trackingFor(ctx, c);
    ctx.say(`     "${c.name}" tracking: ${JSON.stringify(tracking)}`);
    resolved.push({ geo, excluded, tracking });
  }
  const ops = buildOperations(ctx.customerId, list, resolved);
  await ctx.customer.mutateResources(ops, { validate_only: true });
  for (const c of list) ctx.say(`  ✅ new campaign "${c.name}" $${c.dailyBudgetUsd}/day, ${c.adGroups.length} ad group(s), PAUSED — validated`);
  const out = emptyResult();
  if (!ctx.apply) return out;

  const before = await observe(ctx.customer, "newSearchCampaign", list);
  const since = new Date();
  try {
    await ctx.customer.mutateResources(ops);
  } catch (e: any) {
    const message = e?.errors?.map((x: any) => x.message).join("; ") || String(e?.message ?? e);
    if (!resultUnknown(message)) throw e;
    // Never sent again from here: the account says what happened.
    const verdict = await judge(ctx.customer, "newSearchCampaign", list, before, since, new Date())
      .catch(() => ({ kind: "hold" as const, found: "the account could not be read" }));
    if (verdict.kind !== "applied") {
      refuse(verdict.kind === "unchanged"
        ? "the platform did not answer and no campaign is there yet. Wait ten minutes and run the file again: it cannot make a second one."
        : `the platform did not answer, and ${verdict.found}. Look for the campaigns before running the file again.`);
    }
  }
  for (const c of list) {
    const rows = await ctx.customer.query(`SELECT campaign.resource_name FROM campaign WHERE campaign.name = ${gaqlString(c.name)} AND campaign.status != 'REMOVED'`);
    if (rows.length !== 1) { ctx.say(`     SENT, but "${c.name}" could not be read back. Check the account.`); continue; }
    const rn = String(rows[0].campaign.resource_name);
    out.priorValues.push({ kind: "campaign_created", resourceName: rn, name: c.name });
    out.rollback.push(`campaign "${c.name}": remove ${rn} while it has no spend`);
    ctx.say(`     CREATED PAUSED and read back: ${rn}`);
  }
  out.results = [{ op: "newSearchCampaign", detail: { campaigns: list.length, operations: ops.length } }];
  return out;
}

/** Removes a campaign this created, only while it has never spent. Null = removed. */
export async function undoNewSearchCampaign(ctx: OpCtx, pv: Extract<PriorValue, { kind: "campaign_created" }>): Promise<string | null> {
  const row = (await ctx.customer.query(`SELECT campaign.resource_name, campaign.name, campaign.status, metrics.cost_micros FROM campaign
    WHERE campaign.resource_name = ${gaqlString(pv.resourceName)}`))[0];
  if (!row || enumName(ENTITY_STATUS, row.campaign.status) === "REMOVED") return null;
  const spent = Number(row.metrics?.cost_micros);
  if (!(spent === 0)) return `"${pv.name}" has spent, or its spend could not be read, so it is not removed. Pause it instead.`;
  await ctx.customer.campaigns.remove([pv.resourceName], { validate_only: true });
  if (ctx.apply) await ctx.customer.campaigns.remove([pv.resourceName]);
  return null;
}
