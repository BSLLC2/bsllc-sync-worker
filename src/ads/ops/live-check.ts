/**
 * The controlled live check, in two stages. Run through verify-ads-write.ts.
 *
 * Stage 1 asks the platform to validate one request per operation and can send
 * nothing: its only way to the account adds validate_only.
 * Stage 2 makes the smallest reversible change per operation, reads it back,
 * undoes it and reads again. It refuses unless the release is authorized.
 */
import type pg from "pg";
import { enums } from "google-ads-api";
import { ENTITY_STATUS, enumName } from "../google-ads-adapter.js";
import { switchRefusal, type SwitchRow } from "../autonomy/recheck.js";
import { gaqlString } from "./common.js";
import { liveTarget } from "./bid-targets.js";
import { readAds } from "./create-rsa.js";
import { limitedWrite } from "./limits-apply.js";

export interface Req { service: string; method: "create" | "update" | "remove" | "mutate"; payload: any[] }

const call = (customer: any, r: Req, options?: { validate_only: true }) => (r.method === "mutate"
  ? customer.mutateResources(r.payload, options) : options ? customer[r.service][r.method](r.payload, options) : customer[r.service][r.method](r.payload));

/** Stage 1's only way to an account. */
export const validateOnly = (customer: any, r: Req) => call(customer, r, { validate_only: true });

interface Live {
  what: string;
  send: Req;
  before: string;
  after: string;
  /** `made` is what the platform named in its answer. */
  read: (made: string[]) => Promise<string>;
  back: (made: string[]) => Req;
  /** The change as the limits read it. Absent where no limit applies. */
  limited?: { op: string; body: unknown[] };
}
export interface Planned { validate: Req[]; live?: Live }
export interface Op {
  op: string;
  /** Permissions an enabled actor must hold before stage 2 may touch this operation. */
  grants: string[];
  /** Null = the account has nothing to build the request from. */
  plan: (customer: any) => Promise<Planned | null>;
}

const req = (service: string, method: Req["method"], payload: any[]): Req => ({ service, method, payload });
const mutate = (payload: any[]): Req => req("googleAds", "mutate", payload);
const one = async (customer: any, q: string) => (await customer.query(q))[0];
/** "present" or "absent". A removed row counts as absent. */
const exists = async (customer: any, table: string, rn: string | undefined, status = true) => {
  if (!rn) return "unknown";
  const row = (await one(customer, `SELECT ${table}.resource_name${status ? `, ${table}.status` : ""} FROM ${table} WHERE ${table}.resource_name = ${gaqlString(rn)}`))?.[table];
  return row && (!status || enumName(ENTITY_STATUS, row.status) !== "REMOVED") ? "present" : "absent";
};
const amount = async (customer: any, table: string, field: string, rn: string) =>
  String(Number((await one(customer, `SELECT ${table}.resource_name, ${table}.${field} FROM ${table} WHERE ${table}.resource_name = ${gaqlString(rn)}`))?.[table]?.[field] ?? NaN));

const searchCampaign = (customer: any) => one(customer, `SELECT campaign.id, campaign.name, campaign.resource_name, campaign.bidding_strategy_type, campaign.targeting_setting.target_restrictions,
  campaign_budget.resource_name, campaign_budget.amount_micros, campaign_budget.explicitly_shared FROM campaign
  WHERE campaign.status = 'ENABLED' AND campaign.advertising_channel_type = 'SEARCH' AND campaign_budget.explicitly_shared = FALSE`);
const liveKeywords = (customer: any) => customer.query(`SELECT ad_group_criterion.resource_name, ad_group_criterion.status, ad_group_criterion.cpc_bid_micros, ad_group_criterion.final_urls,
  ad_group_criterion.keyword.text, ad_group.resource_name, campaign.resource_name FROM ad_group_criterion WHERE ad_group_criterion.type = 'KEYWORD' AND ad_group_criterion.negative = FALSE
  AND ad_group_criterion.status = 'ENABLED' AND ad_group.status = 'ENABLED' AND campaign.status = 'ENABLED'`);

/** A phrase nobody searches, so a keyword or negative made from it changes nothing that is served. */
const nonsense = (day: string) => `zzqx live check ${day}`;
const CENT = 10_000;

export function liveCheckOps(now: Date): Op[] {
  const day = now.toISOString().slice(0, 10);
  const word = nonsense(day);
  /** An update of one number, undone by writing the earlier one. */
  const step = (c: any, service: string, table: string, field: string, rn: string, was: number, next: number, limited?: Live["limited"]): Planned => ({
    validate: [req(service, "update", [{ resource_name: rn, [field]: was }])],
    live: {
      what: `${table}.${field} on ${rn}: ${was} to ${next} and back`, send: req(service, "update", [{ resource_name: rn, [field]: next }]),
      before: String(was), after: String(next), read: () => amount(c, table, field, rn), back: () => req(service, "update", [{ resource_name: rn, [field]: was }]), limited,
    },
  });
  /** A create, undone by removing what the platform named. */
  const made = (c: any, service: string, table: string, resource: object, what: string, status = true): Planned => ({
    validate: [req(service, "create", [resource])],
    live: {
      what, send: req(service, "create", [resource]), before: "absent", after: "present",
      read: (names) => exists(c, table, names[0], status), back: (names) => req(service, "remove", names),
    },
  });
  const negative = (matchType: "EXACT" | "PHRASE") => async (c: any) => {
    const cam = await searchCampaign(c);
    if (!cam) return null;
    return made(c, "campaignCriteria", "campaign_criterion",
      { campaign: cam.campaign.resource_name, negative: true, keyword: { text: `${word} ${matchType.toLowerCase()}`, match_type: enums.KeywordMatchType[matchType] } },
      `a nonsense ${matchType} negative, then removed`, false);
  };
  const ad = async (c: any) => (await readAds(c)).find((a) => a.finalUrls.length && a.headlines.length >= 3 && a.descriptions.length >= 2);
  const rsa = (group: string, a: { headlines: string[]; descriptions: string[]; finalUrls: string[] }) => ({
    ad_group: group, status: enums.AdGroupAdStatus.PAUSED,
    ad: { final_urls: [a.finalUrls[0]], responsive_search_ad: { headlines: a.headlines.map((text) => ({ text })), descriptions: a.descriptions.map((text) => ({ text })) } },
  });

  return [
    { op: "budgets", grants: ["budget_return", "budget_raise"], plan: async (c) => {
      const cam = await searchCampaign(c);
      if (!cam) return null;
      const was = Number(cam.campaign_budget.amount_micros);
      return step(c, "campaignBudgets", "campaign_budget", "amount_micros", cam.campaign_budget.resource_name, was, was - CENT,
        { op: "budgets", body: [{ campaign: cam.campaign.name, fromDailyMicros: was, newDailyUsd: (was - CENT) / 1_000_000 }] });
    } },
    { op: "keywordBids", grants: ["keyword_bid"], plan: async (c) => {
      const k = (await liveKeywords(c)).find((r: any) => Number(r.ad_group_criterion.cpc_bid_micros) > CENT);
      if (!k) return null;
      const rn = k.ad_group_criterion.resource_name, was = Number(k.ad_group_criterion.cpc_bid_micros);
      return step(c, "adGroupCriteria", "ad_group_criterion", "cpc_bid_micros", rn, was, was - CENT,
        { op: "keywordBids", body: [{ resourceName: rn, fromBidMicros: was, newBidMicros: was - CENT }] });
    } },
    { op: "bidTargets", grants: ["bid_target"], plan: async (c) => {
      const cams = await c.query(`SELECT campaign.resource_name FROM campaign WHERE campaign.status = 'ENABLED' AND campaign.advertising_channel_type = 'SEARCH'`);
      for (const row of cams as any[]) {
        const t = await liveTarget(c, row.campaign.resource_name);
        if (!t?.holder || !t.field || t.portfolio || !t.value) continue;
        const rn = row.campaign.resource_name as string, was = t.value;
        const next = t.field === "targetCpaMicros" ? was - CENT : Math.round((was + 0.01) * 100) / 100;
        const set = (v: number) => req("campaigns", "update", [{ resource_name: rn, [t.holder!]: { [t.leaf]: v } }]);
        return { validate: [set(was)], live: {
          what: `${t.holder}.${t.leaf} on ${rn}: ${was} to ${next} and back`, send: set(next), before: String(was), after: String(next),
          read: async () => String((await liveTarget(c, rn))?.value ?? NaN), back: () => set(was),
          limited: { op: "bidTargets", body: [{ campaignResourceName: rn, field: t.field, from: was, to: next }] },
        } };
      }
      return null;
    } },
    { op: "entityStatus", grants: ["entity_status"], plan: async (c) => {
      const keywords = await liveKeywords(c);
      const served = new Set(((await c.query(`SELECT ad_group_criterion.resource_name, metrics.impressions FROM keyword_view WHERE segments.date DURING LAST_30_DAYS AND metrics.impressions > 0`)) as any[])
        .map((r) => r.ad_group_criterion.resource_name));
      // A keyword nobody has seen in 30 days, so pausing it for a moment costs nothing.
      const quiet = keywords.find((r: any) => !served.has(r.ad_group_criterion.resource_name));
      const k = quiet ?? keywords[0];
      if (!k) return null;
      const rn = k.ad_group_criterion.resource_name as string;
      const set = (status: number) => req("adGroupCriteria", "update", [{ resource_name: rn, status }]);
      return { validate: [set(enums.AdGroupCriterionStatus.ENABLED)], live: quiet ? {
        what: `pause and enable the unseen keyword ${rn}`, send: set(enums.AdGroupCriterionStatus.PAUSED), before: "ENABLED", after: "PAUSED",
        read: async () => enumName(ENTITY_STATUS, (await one(c, `SELECT ad_group_criterion.resource_name, ad_group_criterion.status FROM ad_group_criterion WHERE ad_group_criterion.resource_name = ${gaqlString(rn)}`))?.ad_group_criterion?.status) ?? "unread",
        back: () => set(enums.AdGroupCriterionStatus.ENABLED),
      } : undefined };
    } },
    { op: "campaignNegatives", grants: ["exact_negative"], plan: negative("EXACT") },
    { op: "phraseNegatives", grants: ["phrase_negative"], plan: negative("PHRASE") },
    { op: "addKeywords", grants: ["add_keyword"], plan: async (c) => {
      const k = (await liveKeywords(c))[0];
      return k ? made(c, "adGroupCriteria", "ad_group_criterion", { ad_group: k.ad_group.resource_name, status: enums.AdGroupCriterionStatus.PAUSED,
        keyword: { text: word, match_type: enums.KeywordMatchType.EXACT } }, "a paused nonsense keyword, then removed") : null;
    } },
    { op: "createRsa", grants: ["create_rsa"], plan: async (c) => {
      const a = await ad(c);
      return a ? made(c, "adGroupAds", "ad_group_ad", rsa(a.adGroupRn, a), "a paused copy of a running ad, then removed") : null;
    } },
    { op: "splitAdGroup", grants: ["ad_group_split"], plan: async (c) => {
      const a = await ad(c), cam = await searchCampaign(c);
      if (!a || !cam) return null;
      const temp = `${cam.campaign.resource_name.split("/").slice(0, 2).join("/")}/adGroups/-1`;
      const send = mutate([
        { entity: "ad_group", operation: "create", resource: { resource_name: temp, campaign: cam.campaign.resource_name, name: `BS LLC ${word}`, status: enums.AdGroupStatus.PAUSED,
          type: enums.AdGroupType.SEARCH_STANDARD, cpc_bid_micros: CENT } },
        { entity: "ad_group_criterion", operation: "create", resource: { ad_group: temp, status: enums.AdGroupCriterionStatus.PAUSED, keyword: { text: word, match_type: enums.KeywordMatchType.EXACT } } },
        { entity: "ad_group_ad", operation: "create", resource: rsa(temp, a) },
      ]);
      return { validate: [send], live: { what: "a paused ad group with a keyword and an ad, then removed", send, before: "absent", after: "present",
        read: (names) => exists(c, "ad_group", names.find((n) => n.includes("/adGroups/"))), back: (names) => req("adGroups", "remove", names.filter((n) => n.includes("/adGroups/"))) } };
    } },
    { op: "audiences", grants: ["audience"], plan: async (c) => {
      const cam = await searchCampaign(c);
      const list = await one(c, `SELECT user_interest.resource_name FROM user_interest WHERE user_interest.taxonomy_type = 'IN_MARKET'`);
      if (!cam || !list) return null;
      const rn = cam.campaign.resource_name as string;
      const restrictions = cam.campaign.targeting_setting?.target_restrictions ?? [];
      const watch = { targeting_dimension: enums.TargetingDimension.AUDIENCE, bid_only: true };
      const setting = (target_restrictions: unknown[]) => ({ entity: "campaign", operation: "update", resource: { resource_name: rn, targeting_setting: { target_restrictions } } });
      const send = mutate([setting([...restrictions.filter((r: any) => enumName(enums.TargetingDimension as any, r.targeting_dimension) !== "AUDIENCE"), watch]),
        { entity: "campaign_criterion", operation: "create", resource: { campaign: rn, user_interest: { user_interest_category: list.user_interest.resource_name } } }]);
      const criteria = (names: string[]) => names.filter((n) => n.includes("/campaignCriteria/"));
      const existing = await c.query(`SELECT campaign_criterion.resource_name, campaign_criterion.bid_modifier, campaign.id FROM campaign_criterion
        WHERE campaign.id = ${Number(cam.campaign.id)} AND campaign_criterion.type = 'USER_INTEREST'`);
      const bid = (existing as any[])[0]?.campaign_criterion;
      const bidRequest = bid ? [mutate([{ entity: "campaign_criterion", operation: "update", resource: { resource_name: bid.resource_name, bid_modifier: Number(bid.bid_modifier) || 1 } }])] : [];
      // A list is added only where none is watched, so the removal restores the campaign exactly.
      return { validate: [send, ...bidRequest], live: bid ? undefined : {
        what: `watch one list on ${rn} (observation only), then remove it`, send, before: "absent", after: "present",
        read: (names) => exists(c, "campaign_criterion", criteria(names)[0], false),
        back: (names) => mutate([...criteria(names).map((n) => ({ entity: "campaign_criterion", operation: "remove", resource: n })), setting(restrictions)]),
      } };
    } },
    { op: "bidExperiment", grants: ["bid_experiment"], plan: async (c) => {
      const start = new Date(now.getTime() + 7 * 86_400_000).toISOString().slice(0, 10), end = new Date(now.getTime() + 35 * 86_400_000).toISOString().slice(0, 10);
      const test = { name: `BS LLC ${word}`, suffix: "[live check]", type: enums.ExperimentType.SEARCH_CUSTOM, status: enums.ExperimentStatus.SETUP, start_date: start, end_date: end };
      // Made and removed without arms or scheduling, so no traffic is ever split.
      return made(c, "experiments", "experiment", test, "an unscheduled bidding test, then removed");
    } },
    { op: "removeCampaignNegatives", grants: ["exact_negative"], plan: async (c) => {
      const row = await one(c, `SELECT campaign_criterion.resource_name, campaign.id FROM campaign_criterion WHERE campaign_criterion.negative = TRUE AND campaign_criterion.type = 'KEYWORD' AND campaign.status = 'ENABLED'`);
      return row ? { validate: [req("campaignCriteria", "remove", [row.campaign_criterion.resource_name])] } : null;
    } },
    { op: "keywordFinalUrls", grants: [], plan: async (c) => {
      const k = (await liveKeywords(c))[0];
      const url = k?.ad_group_criterion.final_urls?.[0] ?? (await ad(c))?.finalUrls[0];
      return k && url ? { validate: [req("adGroupCriteria", "update", [{ resource_name: k.ad_group_criterion.resource_name, final_urls: [url] }])] } : null;
    } },
    { op: "removeAssets", grants: [], plan: async (c) => {
      const row = await one(c, `SELECT campaign_asset.resource_name FROM campaign_asset WHERE campaign_asset.status != 'REMOVED'`);
      return row ? { validate: [req("campaignAssets", "remove", [row.campaign_asset.resource_name])] } : null;
    } },
    { op: "dataExclusions", grants: [], plan: async (c) => {
      const cam = await searchCampaign(c);
      const at = (d: number) => `${new Date(now.getTime() - d * 86_400_000).toISOString().slice(0, 10)} 00:00:00`;
      return cam ? { validate: [req("biddingDataExclusions", "create", [{ name: `BS LLC ${word}`, scope: enums.SeasonalityEventScope.CAMPAIGN, start_date_time: at(3), end_date_time: at(2),
        campaigns: [cam.campaign.resource_name], description: "Live check" }])] } : null;
    } },
  ];
}

/** Error codes only: a platform message can quote a search term. */
const codes = (e: any): string => e?.errors?.map((x: any) => Object.entries(x.error_code ?? {}).map(([k, v]) => `${k}=${v}`).join()).filter(Boolean).join("; ")
  || (/^[A-Z_]+/.exec(String(e?.message ?? ""))?.[0] ?? "no error code");

export interface Line { op: string; result: "ok" | "failed" | "skipped" | "not restored"; detail: string }

export async function stageOne(customer: any, now: Date): Promise<Line[]> {
  const out: Line[] = [];
  for (const o of liveCheckOps(now)) {
    try {
      const planned = await o.plan(customer);
      if (!planned) { out.push({ op: o.op, result: "skipped", detail: "nothing on the account to build the request from" }); continue; }
      for (const r of planned.validate) await validateOnly(customer, r);
      out.push({ op: o.op, result: "ok", detail: "validated, nothing applied" });
    } catch (e) {
      out.push({ op: o.op, result: "failed", detail: codes(e) });
    }
  }
  return out;
}

const namesOf = (answer: any): string[] => (answer?.results ?? answer?.mutate_operation_responses?.map((r: any) => Object.values(r).find((v: any) => v?.resource_name)) ?? [])
  .map((r: any) => r?.resource_name).filter(Boolean);

export interface Target { clientId: string; accountId: string }

/** Why stage 2 may not touch this client at all. A read that fails is a refusal. */
export async function stageTwoRefusal(c: pg.Client, t: Target, env: NodeJS.ProcessEnv): Promise<string | null> {
  if (env.ADS_LIVE_CHECK_STAGE2 !== "yes") return "stage 2 is not switched on for this run (ADS_LIVE_CHECK_STAGE2)";
  try {
    const client = (await c.query(`SELECT status, healthcare, ads_write_authority FROM clients WHERE id = $1`, [t.clientId])).rows[0] as any;
    if (client?.status !== "active") return "the client is not active, or that is not recorded";
    if (client.healthcare !== false) return "the client is healthcare, or that is not recorded";
    if (client.ads_write_authority !== "changes") return "BS LLC may not make changes on this account";
    const mode = (await c.query(`SELECT value FROM app_settings WHERE key = 'ads_autonomy_mode'`)).rows[0]?.value;
    if (mode !== "live") return "the release is not authorized: automated changes are not live";
  } catch {
    return "could not read whether the release is authorized";
  }
  return null;
}

/** The same question the apply step asks: does an enabled actor hold this operation, and is nothing stopping it. */
async function grantRefusal(c: pg.Client, o: Op, t: Target): Promise<string | null> {
  if (!o.grants.length) return "no permission names this operation, so it is validated only";
  try {
    const held = (await c.query(`SELECT permissions_json FROM automation_actors WHERE enabled = true`)).rows.flatMap((r: any) => JSON.parse(r.permissions_json || "[]") as string[]);
    const switches = (await c.query(`SELECT scope, client_id, operation, stopped, covers FROM ads_autonomy_switches WHERE stopped`)).rows as SwitchRow[];
    for (const key of o.grants) {
      if (!held.includes(key)) return `the release is not authorized for ${key}: no enabled actor holds it`;
      const stopped = switchRefusal(switches, { clientId: t.clientId, operation: key, automation: true });
      if (stopped) return stopped;
    }
  } catch {
    return "could not read the permissions or the stop switches";
  }
  return null;
}

export async function stageTwo(c: pg.Client, customer: any, t: Target, now: Date, env: NodeJS.ProcessEnv = process.env, say: (line: string) => void = console.log): Promise<Line[]> {
  const blocked = await stageTwoRefusal(c, t, env);
  if (blocked) return [{ op: "all", result: "skipped", detail: blocked }];
  const out: Line[] = [];
  for (const o of liveCheckOps(now)) {
    const line = (result: Line["result"], detail: string): void => { out.push({ op: o.op, result, detail }); };
    const no = await grantRefusal(c, o, t);
    if (no) { line("skipped", no); continue; }
    try {
      const x = (await o.plan(customer))?.live;
      if (!x) { line("skipped", "no smallest reversible change is available on this account"); continue; }
      const run = async (): Promise<void> => {
        if (await x.read([]).then((v) => v !== x.before && x.before !== "absent")) return line("skipped", "the account moved before it could be changed");
        say(`${o.op}: ${x.what}`);
        await validateOnly(customer, x.send);
        let made: string[] = [], failed = "";
        try {
          made = namesOf(await call(customer, x.send));
        } catch (e) {
          failed = codes(e);
        }
        const seen = await x.read(made).catch(() => "unread");
        // Undone whenever it may have landed, whatever the answer said.
        if (seen !== x.before) await call(customer, x.back(made)).catch((e: unknown) => { failed ||= `undo: ${codes(e)}`; });
        const end = await x.read(made).catch(() => "unread");
        if (end !== x.before) return line("not restored", `CHECK BY HAND: ${x.what}; it reads ${end}${failed ? ` (${failed})` : ""}`);
        line(!failed && seen === x.after ? "ok" : "failed", failed || (seen === x.after ? "changed, read back, undone, read back" : `the change read back as ${seen}`));
      };
      if (!x.limited) { await run(); continue; }
      const over = await limitedWrite(c, { clientId: t.clientId, payload: x.limited as any, approvedBy: "automation:live-check", evidenceJson: null, platform: "google_ads", customer: async () => customer, now } as any, run);
      if (over) line("skipped", over);
    } catch (e) {
      line("failed", codes(e));
    }
  }
  return out;
}
