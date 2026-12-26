/**
 * What the added Google Ads operations share: the facts an apply needs from our
 * own database, the refusal, the permission marker and the 29-day change
 * history. PURE apart from the one change_event read.
 *
 * Every op reads and checks EVERY item before it writes anything, then sends one
 * atomic mutate. A refusal therefore throws before the account is touched.
 */
import { CHANGE_ROW_LIMIT, changeGaql, normalizeChangeEvent, readChangeWindow, type CapturedChange } from "../change-history.js";
import type { ConfirmedService } from "../service-relevance.js";
import type { Lead } from "./exact-negatives-read.js";
import type { AppliedRecord, PersonSet } from "./applied-record.js";
import type { PriorValue } from "../../apply-ads-changes.js";
import type { ResearchKeyword } from "../keyword-gap.js";
import type { Loss, Test } from "./change-limits.js";
import type { SplitItem } from "./structure.js";

/** A keyword the automation itself added, from the applied record. */
export interface OwnKeyword {
  resourceName: string;
  term: string;
  /** Where the idea came from, as the finding filed it. Null = not recorded. */
  source: string | null;
  /** True = the stored history covers it since the day it was added and shows
   *  nobody but this system on it. Null = the history cannot say. */
  untouched: boolean | null;
}

/** Gathered by facts.ts just before the write. Null = could not be read, and a
 *  guard that needs it refuses. */
export interface OpsFacts {
  /** The client row's status. */
  clientStatus: string | null;
  healthcare: boolean | null;
  /** Other clients' names, so no ad names one. Null = unread. */
  otherClients: string[] | null;
  /** HEALTHCARE_REUSE_ADS, set where the facts are gathered. */
  healthcareReuse?: boolean;
  protectedPatterns: readonly string[] | null;
  brandPatterns: readonly string[] | null;
  competitorNames: readonly string[] | null;
  /** Confirmed services only. */
  services: readonly ConfirmedService[] | null;
  /** The client's own SEO target keywords. */
  seoTargets: readonly string[] | null;
  leads: readonly Lead[] | null;
  /** Bids and targets this system has applied. Null = unread, so no increase. */
  applied: readonly AppliedRecord[] | null;
  /** When a person last edited a bid or target, from the stored history. */
  personSets: readonly PersonSet[];
  /** Fetched pages and whether each answered. Null = unread. */
  pages: readonly { url: string; ok: boolean; readAt: string; texts?: readonly string[] }[] | null;
  /** For AI-written ads. Competitor names are null where none is recorded. */
  recordedCompetitors?: readonly string[] | null;
  locations?: readonly string[];
  brandNames?: readonly string[];
  /** The client's row on AI_COPY_CLIENTS. Null = not listed: no new ad. */
  aiClient?: import("./ad-copy-rules.js").AiCopyClient | null;
  /** Lines a model composed, as recorded when its ad was added: never proof, under any ad's id. */
  aiLines?: readonly string[];
  /** Recorded industry, from the client's company records. */
  industry?: readonly string[];
  /** Ads a model wrote: never proof for the next one. Null = unread. */
  aiAdNames?: readonly string[] | null;
  /** On AI_COPY_EVER: unread AI records then refuse reuse. */
  aiEver?: boolean;
  /** Resource names this system paused and has not undone. */
  pausedByUs: readonly string[] | null;
  /** Null = unread. Absent = not gathered, so nothing is judged. */
  ownKeywords?: readonly OwnKeyword[] | null;
  /** The client's recorded search location. */
  serviceArea?: string | null;
  /** The places the account's ads target, read just before judging a keyword. */
  places?: readonly string[] | null;
  /** Stored keyword research no older than 30 days. */
  research?: readonly ResearchKeyword[] | null;
  /** The month projects at or past the approved budget. Null = cannot say. */
  overPace?: boolean | null;
  /** What any enabled automation actor is permitted to do. Null = unread. */
  grants?: readonly string[] | null;
  /** The client's results are of unlike kinds: nothing is judged or tested on a conversion count. */
  outcomesUnlike?: boolean;
  openTests?: readonly Test[] | null;
  losses?: readonly Loss[] | null;
  approvedMonthlyCents?: number | null;
  /** Applied ad group splits and watched audience lists, from the record. Null = unread. */
  splits?: readonly { newAdGroup: string; item: SplitItem; appliedAt: string }[] | null;
  observed?: readonly { campaignResourceName: string; resourceNames: readonly string[]; appliedAt: string }[] | null;
  /** Loaded only by the change-set command: what a new campaign is checked against. */
  launch?: { clientId: string; clientName: string; otherClients: readonly string[] | null; writeAuthority: string | null };
  /** True where no person pressed Approve. */
  automation: boolean;
  now: Date;
}

export interface OpCtx {
  customer: any;
  customerId: string;
  apply: boolean;
  say: (line: string) => void;
  facts: OpsFacts;
  /** URLs known to be failing policy review. */
  brokenUrls?: readonly string[];
  /** Reads a landing page. Handed in only by checks. */
  fetch?: (url: string, init?: any) => Promise<{ status: number; text: () => Promise<string> }>;
}

export interface OpResult { priorValues: PriorValue[]; rollback: string[]; results: { op: string; detail: unknown }[] }
export const emptyResult = (): OpResult => ({ priorValues: [], rollback: [], results: [] });

export function refuse(why: string): never {
  throw new Error(`Guard: ${why} Nothing was changed.`);
}

/** Every new operation starts here. */
export function requireClient(facts: OpsFacts | null | undefined): OpsFacts {
  if (!facts) refuse("the client's records were not supplied, so this operation cannot be checked.");
  if (facts.clientStatus == null) refuse("the client's status could not be read.");
  if (facts.clientStatus === "churned") refuse("this client has churned.");
  return facts;
}

/** Reads the account back after a write and says which of the three answers it
 *  got, in the words the acceptance scorecard looks for. Never names an item. */
export async function sayReadBack(say: (line: string) => void, missing: () => Promise<number>): Promise<void> {
  try {
    const n = await missing();
    say(n ? `     APPLIED, but the read-back did not find ${n} item(s) as written` : "     APPLIED and read back");
  } catch {
    say("     APPLIED; the read-back could not be read");
  }
}

/** How many of the criteria just created on one campaign are not there now. THROWS on a failed read. */
export async function missingCriteria(customer: any, campaignId: string | number, names: readonly string[], sent: number): Promise<number> {
  const rows = await customer.query(`
    SELECT campaign_criterion.resource_name, campaign.id
      FROM campaign_criterion
     WHERE campaign_criterion.negative = TRUE AND campaign_criterion.type = 'KEYWORD' AND campaign.id = ${campaignId}`);
  const held = new Set(rows.map((r: any) => String(r.campaign_criterion?.resource_name ?? "")));
  return sent - names.filter((n) => held.has(n)).length;
}

export const gaqlString = (s: string) => `'${s.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;

/** The resource name must be of this kind, on this account. */
export function checkRn(rn: unknown, customerId: string, collection: "adGroupCriteria" | "adGroupAds" | "adGroups" | "campaigns"): string {
  const s = String(rn ?? "");
  const tail = collection === "adGroups" || collection === "campaigns" ? "\\d+" : "\\d+~\\d+";
  if (!new RegExp(`^customers/${customerId}/${collection}/${tail}$`).test(s)) refuse(`"${s}" is not a ${collection} resource on this account.`);
  return s;
}

export function items<T>(body: unknown, max: number, what: string): T[] {
  if (!Array.isArray(body) || !body.length) refuse(`the ${what} payload is empty.`);
  if (body.length > max) refuse(`${body.length} ${what} items is more than the ${max} allowed in one change.`);
  return body as T[];
}

// ── Permission ──────────────────────────────────────────────────────────────
/** An increase (or loosening) of this much or more needs the marker. */
export const PERMISSION_RATIO = 0.2;
export const PERMISSION_MAX_AGE_MS = 14 * 86_400_000;

/** Set by the app when a person gives permission. The worker never writes it. */
export interface Permission { grantedBy: string; grantedAt: string; upTo: number }

export function permitted(p: Permission | null | undefined, value: number, now: Date, direction: "up" | "down" = "up"): boolean {
  if (!p || typeof p.grantedBy !== "string" || !p.grantedBy.trim() || p.grantedBy.startsWith("automation:")) return false;
  const age = now.getTime() - Date.parse(p.grantedAt);
  if (!(age >= -300_000 && age <= PERMISSION_MAX_AGE_MS)) return false;
  if (!Number.isFinite(p.upTo)) return false;
  return direction === "up" ? value <= p.upTo : value >= p.upTo;
}

// ── Change history ──────────────────────────────────────────────────────────
/** change_event holds 30 days; one day inside that edge. */
export const HISTORY_DAYS = 29;

/** Oldest first. Null = unread, or a day came back full. */
export async function recentChanges(customer: any, now: Date): Promise<CapturedChange[] | null> {
  const ymd = (ms: number) => new Date(ms).toISOString().slice(0, 10);
  try {
    const { rows, capped } = await readChangeWindow(
      (from, to) => customer.query(changeGaql(from, to)),
      ymd(now.getTime() - HISTORY_DAYS * 86_400_000), ymd(now.getTime()), CHANGE_ROW_LIMIT,
    );
    if (capped.length) return null;
    return rows.map(normalizeChangeEvent).filter((e): e is CapturedChange => e != null)
      .sort((a, b) => a.changedAt.localeCompare(b.changedAt));
  } catch {
    return null;
  }
}

export function fieldOf(json: string | null, path: string): unknown {
  let o: any;
  try { o = JSON.parse(json ?? "null"); } catch { return undefined; }
  for (const k of path.split(".")) o = o?.[k] ?? o?.[k.replace(/_(\w)/g, (_, c) => c.toUpperCase())];
  return o;
}

/** Events on one resource that touched one field. */
export function changesTo(events: readonly CapturedChange[], resourceName: string, field: string): CapturedChange[] {
  const flat = (s: string) => s.replace(/_/g, "").toLowerCase();
  return events.filter((e) => e.changeResourceName === resourceName
    && (e.changedFields == null || e.changedFields.split(",").some((f) => flat(f).endsWith(flat(field)))));
}

/** Edits a person made to one resource that the platform still shows. */
export const personEdited = (events: readonly CapturedChange[], resourceName: string) =>
  events.some((e) => e.changeResourceName === resourceName && e.actorKind !== "api");

/** An automated change never writes over what a person did in the window. */
export function guardPersonChange(facts: OpsFacts, events: readonly CapturedChange[] | null, resourceName: string, field: string, label: string): void {
  if (!facts.automation) return;
  if (events == null) refuse(`the change history could not be read, so whether a person set ${label} is unknown.`);
  if (changesTo(events, resourceName, field).some((e) => e.actorKind !== "api")) {
    refuse(`a person changed ${label} in the last ${HISTORY_DAYS} days.`);
  }
}
