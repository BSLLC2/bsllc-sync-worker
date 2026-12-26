// The acceptance scorecard for automated ads changes. PURE: plain rows in,
// criteria out. A read that failed is null and reads "could_not_read"; nothing
// having happened yet reads "not_yet". Neither is ever "pass".
//
// Output carries ids, operations, counts and reasons only: one client is
// healthcare, so no search term, keyword, ad text or entity name leaves here.
import { operationKey } from "./autonomy/store.js";
import { isAutomationApproval, switchRefusal, type SwitchRow } from "./autonomy/recheck.js";
import { PERMISSION_PCT } from "./budget-consent.js";
import { afterCheckDue, afterCheckNotBefore } from "./matched-windows.js";
import { isChurned } from "../client-scope.js";
import { isBudgetMove } from "./apply-guards.js";
import { negativeBlocks, type NegativeMatchType } from "./negative-match.js";
import { norm } from "./ops/exact-negatives.js";
import { oneWordRefusal } from "./ops/add-keywords.js";
import { nearCopy } from "./ops/create-rsa.js";

export const ACTOR_ID = "ads-approver";
export const HEARTBEAT_JOB = "ads_autonomy";
export const COVERAGE_HOURS = 36;
export const APPLY_WITHIN_HOURS = 6;
export const RESEARCH_FRESH_DAYS = 7;
export const OUTCOME_GRACE_DAYS = 7;

export const OPERATION_KEYS = [
  "exact_negative", "phrase_negative", "add_keyword", "keyword_bid", "bid_target",
  "entity_status", "create_rsa", "budget_return", "budget_raise",
] as const;
type Op = (typeof OPERATION_KEYS)[number];

/** Mirrors the dashboard's OPERATIONS finding types: what the runner can decide. */
const DECIDABLE_TYPES = new Set([
  "wasted_search_term", "exact_negative_term", "budget_limited", "budget_return", "cpa_above_target", "rank_limited",
  "dead_keyword", "converting_search_term", "keyword_gap", "phrase_negative_term", "thin_ad_group", "weak_ad_strength", "low_quality_score",
]);
/** Operations whose apply step reads the account back and says so in the applied event. */
const READS_BACK = new Set<string>([
  "add_keyword", "keyword_bid", "bid_target", "entity_status", "create_rsa",
  "exact_negative", "phrase_negative", "budget_return", "budget_raise",
]);
/** The statuses the dashboard's runner covers (shared/ads-audit-scope.ts). */
const COVERED_STATUSES = new Set(["launch", "active"]);

type At = Date | string | null;
export interface ClientRow { id: string; status: string | null; healthcare: boolean | null; budgetRaiseAuto: string | null }
export interface MappingRow { clientId: string; source: string; enabled: boolean | null; externalId: string | null }
export interface ActorRow { id: string; enabled: boolean | null; grantedAt: At }
export interface CollectionRow { clientId: string; platform: string; accountId: string; status: string; startedAt: At; finishedAt: At }
export interface HeartbeatRow { job: string; ranAt: At; ok: boolean | null; note: string | null }
export interface FindingRow {
  id: string; clientId: string; platform: string; accountId: string; findingType: string; status: string;
  approvedBy: string | null; approvedAt: At; appliedAt: At; firstSeenAt: At;
  changePayloadJson: string | null; evidenceJson: string | null; rollbackJson: string | null; outcomesJson: string | null;
}
/** A keyword or ad as the structure snapshot held it, with the days it held. */
export interface StructureRow {
  clientId: string; accountId: string; kind: string; entityId: string; parentId: string | null; campaignId: string | null;
  name: string | null; status: string | null; attrsJson: string | null; validFrom: string; validTo: string | null;
}
export interface ConvertedTermRow { clientId: string; accountId: string; campaignId: string; term: string; firstDay: string }
export interface TermScanRow { accountId: string; ok: boolean | null }
export interface EventRow { findingId: string; action: string; note: string | null; detailJson: string | null; at: At }
export interface DecisionRow {
  runId: string; decidedAt: At; clientId: string; accountId: string; findingId: string | null; operation: string;
  mode: string; verdict: string; gatesJson: string | null; spendJson: string | null; inputsJson: string | null; chosenJson: string | null; conflictJson: string | null;
}
export interface SwitchStateRow { scope: string; clientId: string | null; operation: string | null; stopped: boolean; covers: string; setAt: At }
export interface SwitchEventRow { action: string; at: At; detailJson: string | null }
export interface ResearchRow { clientId: string; completedAt: At }

/** Null = that read failed. */
export interface AcceptanceRows {
  clients: ClientRow[] | null;
  mappings: MappingRow[] | null;
  actors: ActorRow[] | null;
  collections: CollectionRow[] | null;
  heartbeats: HeartbeatRow[] | null;
  findings: FindingRow[] | null;
  events: EventRow[] | null;
  decisions: DecisionRow[] | null;
  switches: SwitchStateRow[] | null;
  switchEvents: SwitchEventRow[] | null;
  research: ResearchRow[] | null;
  structure: StructureRow[] | null;
  convertedTerms: ConvertedTermRow[] | null;
  termScans: TermScanRow[] | null;
}

export type Result = "pass" | "fail" | "not_yet" | "could_not_read";
export interface Criterion { id: string; name: string; result: Result; evidence: string }
export interface DecisionLine { clientId: string; operation: string; verdict: string; reason: string }
export interface Scorecard {
  goLive: string | null;
  overall: Criterion[];
  clients: { clientId: string; criteria: Criterion[] }[];
  /** Null = the decisions could not be read. */
  latestRun: { runId: string; decidedAt: string; lines: DecisionLine[] } | null;
  decisionsRead: boolean;
}

const HOUR = 3_600_000;
const ms = (v: At): number => (v == null ? NaN : new Date(v).getTime());
const digits = (s: string | null | undefined) => (s ?? "").replace(/\D/g, "");
const ymd = (v: At) => (Number.isFinite(ms(v)) ? new Date(ms(v)).toISOString().slice(0, 10) : null);

/** undefined = stored text that does not parse. */
function parse(s: string | null): any {
  if (s == null || s === "") return null;
  try { return JSON.parse(s); } catch { return undefined; }
}

/** Free text with anything that could be a term, name or address taken out. */
export function mask(s: string): string {
  return s.replace(/https?:\/\/\S+/g, "…").replace(/"[^"]*"|“[^”]*”|\[[^\]]*\]|(?<![A-Za-z])'[^']*'(?![A-Za-z])/g, "…").slice(0, 160);
}

const count = (xs: string[]) => {
  const m = new Map<string, number>();
  for (const x of xs) m.set(x, (m.get(x) ?? 0) + 1);
  return Array.from(m).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${v}`).join(", ");
};
const some = (xs: string[], n = 5) => `${xs.slice(0, n).join("; ")}${xs.length > n ? `; and ${xs.length - n} more` : ""}`;

/** Any fail, else any unreadable, else any pending, else pass. Nothing at all is pending. */
function worst(results: Result[]): Result {
  for (const r of ["fail", "could_not_read", "not_yet"] as const) if (results.includes(r)) return r;
  return results.length ? "pass" : "not_yet";
}

type Verdict = [Result, string];
const unread = (what: string[]): Verdict => ["could_not_read", `Could not read ${what.join(", ")}.`];

function need<K extends keyof AcceptanceRows>(r: AcceptanceRows, ...keys: K[]): string[] {
  return keys.filter((k) => r[k] == null);
}

/** Go-live: when the approver was granted. */
function goLiveOf(r: AcceptanceRows): { at: number } | { why: Verdict } {
  if (r.actors == null) return { why: unread(["the approver record"]) };
  const at = ms(r.actors.find((a) => a.id === ACTOR_ID)?.grantedAt ?? null);
  return Number.isFinite(at) ? { at } : { why: ["not_yet", "The approver has no grant on record, so nothing has gone live."] };
}

/** The accounts the runner covers: launch or active client, enabled mapping with an id. */
function coveredAccounts(r: AcceptanceRows, platform = "google_ads") {
  const status = new Map((r.clients ?? []).map((c) => [c.id, c.status]));
  return (r.mappings ?? []).filter((m) => m.source === platform && m.enabled === true && (m.externalId ?? "").trim()
    && COVERED_STATUSES.has(status.get(m.clientId) ?? ""))
    .map((m) => ({ clientId: m.clientId, accountId: digits(m.externalId) }));
}

const churnedIds = (r: AcceptanceRows) => new Set((r.clients ?? []).filter((c) => isChurned(c.status)).map((c) => c.id));

/** Findings and decisions of churned clients are not work: only J looks at them. */
function liveOnly(r: AcceptanceRows): AcceptanceRows {
  const gone = churnedIds(r);
  return {
    ...r,
    findings: r.findings?.filter((f) => !gone.has(f.clientId)) ?? null,
    decisions: r.decisions?.filter((d) => !gone.has(d.clientId)) ?? null,
  };
}

const payloadOf = (f: FindingRow): { op: string; body: unknown } | null => {
  const p = parse(f.changePayloadJson);
  return p && typeof p.op === "string" ? p : null;
};

function opOf(f: FindingRow, decisions: DecisionRow[] | null): string {
  const d = decisions?.find((x) => x.findingId === f.id);
  if (d) return d.operation;
  const p = payloadOf(f);
  return p ? operationKey(p, f.evidenceJson, f.findingType) : "unregistered";
}

const eventsOf = (r: AcceptanceRows, id: string) => (r.events ?? []).filter((e) => e.findingId === id);

/** What the applied event's log says about reading the account back. */
function readBack(r: AcceptanceRows, findingId: string): "matched" | "mismatched" | "none" {
  const applied = eventsOf(r, findingId).filter((e) => e.action === "applied").sort((a, b) => ms(b.at) - ms(a.at))[0];
  const log: unknown = parse(applied?.detailJson ?? null)?.log;
  const text = Array.isArray(log) ? log.join("\n") : "";
  if (/but the read-back did not/i.test(text)) return "mismatched";
  // One part unread leaves the whole change unconfirmed.
  if (/the read-back could not be read/i.test(text)) return "none";
  return /APPLIED and read back/.test(text) ? "matched" : "none";
}

const appliedSince = (r: AcceptanceRows, go: number) => (r.findings ?? []).filter((f) => ms(f.appliedAt) >= go);

// ── A. Coverage ─────────────────────────────────────────────────────────────
function coverage(r: AcceptanceRows, go: number, now: number): Verdict {
  const missing = need(r, "clients", "mappings", "collections", "findings", "decisions", "heartbeats");
  if (missing.length) return unread(missing);
  const accounts = coveredAccounts(r);
  if (!accounts.length) return ["not_yet", "No active client has a connected, enabled Google Ads account."];
  const beat = r.heartbeats!.find((h) => h.job === HEARTBEAT_JOB);
  const liveRun = !!beat && ms(beat.ranAt) >= go && (beat.note ?? "").startsWith("live:");
  const results: Result[] = [];
  const problems: string[] = [];
  let decided = 0, quiet = 0, read = 0;
  for (const a of accounts) {
    const fresh = r.collections!.some((c) => c.clientId === a.clientId && c.platform === "google_ads" && digits(c.accountId) === a.accountId
      && c.status === "complete" && now - ms(c.finishedAt) <= COVERAGE_HOURS * HOUR);
    const note = (res: Result, why: string) => { results.push(res); problems.push(`client ${a.clientId}: ${why}`); };
    if (fresh) read++;
    else note("fail", `no complete read in ${COVERAGE_HOURS}h`);
    if (r.decisions!.some((d) => d.clientId === a.clientId && digits(d.accountId) === a.accountId && d.mode === "live" && ms(d.decidedAt) >= go)) {
      decided++; results.push("pass"); continue;
    }
    if (!liveRun) {
      note(now - go > COVERAGE_HOURS * HOUR ? "fail" : "not_yet", "no live run recorded since go-live");
      continue;
    }
    const waiting = r.findings!.filter((f) => f.clientId === a.clientId && f.platform === "google_ads" && digits(f.accountId) === a.accountId
      && f.status === "proposed" && DECIDABLE_TYPES.has(f.findingType) && payloadOf(f) != null && ms(f.firstSeenAt) < ms(beat!.ranAt));
    if (waiting.length) note("fail", `${waiting.length} proposal(s) waiting and no decision recorded`);
    else if (beat!.ok !== true) note("could_not_read", "nothing decided and the last run reported errors");
    else { quiet++; results.push("pass"); }
  }
  const head = `${accounts.length} account(s): ${read} read, ${decided} decided, ${quiet} run with nothing proposed.`;
  return [worst(results), problems.length ? `${head} ${some(problems)}` : head];
}

// ── B. The only permission gate is a 20%+ budget increase ───────────────────
const APPLY_PERMISSION = /needs permission|needs the client's permission|a person has to approve|no ads change authority|no standing consent/i;
/** Gate names that are data, safety or conflict holds are counted under their own name. */
function permissionHold(d: DecisionRow): { kind: "budget" | "other" | "none"; group: string } | null {
  const gates = parse(d.gatesJson);
  const spend = parse(d.spendJson);
  if (!Array.isArray(gates) || spend === undefined) return null;
  const failed = gates.filter((g: any) => g && g.pass === false);
  const other = failed.find((g: any) => (g.name === "permission" && !g.unknown)
    || g.name === "write_authority"
    || (g.name === "actor" && /not been granted/i.test(g.why ?? "")));
  if (other) return { kind: "other", group: other.name };
  if (spend?.needsPermission) {
    const level = Math.max(spend.positionAfterCents ?? NaN, spend.runRateAfterCents ?? spend.positionAfterCents ?? NaN);
    const rightly = d.operation === "budget_raise" && spend.limitCents != null && level >= spend.limitCents;
    return { kind: rightly ? "budget" : "other", group: "spend_permission" };
  }
  const group = failed[0]?.name ?? (d.conflictJson ? "conflict" : parse(d.chosenJson)?.why === "The limit for one run is reached." ? "run_cap" : spend ? "spend_limit" : "other_hold");
  return { kind: "none", group };
}

function permissionOnly(r: AcceptanceRows, go: number): Verdict {
  const missing = need(r, "decisions", "findings", "events");
  if (missing.length) return unread(missing);
  const held = r.decisions!.filter((d) => d.mode === "live" && ms(d.decidedAt) >= go);
  const bad = new Map<string, string>();
  const budget = new Set<string>();
  const others = new Map<string, string>();
  let garbled = 0;
  for (const d of held) {
    if (d.verdict === "approved") continue;
    const key = `${d.findingId ?? "?"}:${d.operation}`;
    const h = permissionHold(d);
    if (!h) { garbled++; continue; }
    if (h.kind === "other") bad.set(key, `client ${d.clientId} ${d.operation} finding ${d.findingId} (${h.group})`);
    else if (h.kind === "budget") budget.add(key);
    else others.set(key, h.group);
  }
  const byId = new Map(r.findings!.map((f) => [f.id, f]));
  for (const e of r.events!) {
    const f = byId.get(e.findingId);
    if (!f || e.action !== "apply_failed" || !(ms(e.at) >= go) || !APPLY_PERMISSION.test(e.note ?? "")) continue;
    const op = opOf(f, r.decisions);
    if (op !== "budget_raise") bad.set(`${f.id}:${op}`, `client ${f.clientId} ${op} finding ${f.id} (refused at apply)`);
    else budget.add(`${f.id}:${op}`);
  }
  const tail = `${budget.size} held for a ${PERMISSION_PCT}%+ budget increase${budget.size ? ` (${some(Array.from(budget))})` : ""}. Other holds by gate: ${count(Array.from(others.values())) || "none"}.`;
  if (bad.size) return ["fail", `${bad.size} held for permission for another reason: ${some(Array.from(bad.values()))}. ${tail}`];
  if (garbled) return ["could_not_read", `${garbled} decision(s) have an unreadable gate record. ${tail}`];
  if (!held.length) return ["not_yet", "No live decision since go-live."];
  return ["pass", `No other permission hold. ${tail}`];
}

// ── C. No 20%+ increase applied without permission ──────────────────────────
function raisesBudget(f: FindingRow): boolean | null {
  const p = parse(f.changePayloadJson);
  if (p === undefined) return null;
  if (p?.op !== "budgets" || !Array.isArray(p.body)) return false;
  // A move between campaigns adds nothing to the total.
  if (isBudgetMove(p.body)) return false;
  return p.body.some((i: any) => Number(i?.newDailyUsd) * 1_000_000 > Number(i?.fromDailyMicros ?? Infinity));
}

function noUnpermittedRaise(r: AcceptanceRows, go: number): Verdict {
  const missing = need(r, "findings", "decisions", "clients");
  if (missing.length) return unread(missing);
  const bad: string[] = [], unknown: string[] = [];
  let raises = 0, permitted = 0;
  for (const f of appliedSince(r, go)) {
    const raised = raisesBudget(f);
    if (raised === false) continue;
    const tag = `client ${f.clientId} finding ${f.id}`;
    if (raised == null) { unknown.push(tag); continue; }
    raises++;
    const d = r.decisions!.filter((x) => x.findingId === f.id && x.verdict === "approved").sort((a, b) => ms(b.decidedAt) - ms(a.decidedAt))[0];
    const spend = parse(d?.spendJson ?? null);
    const m = parse(f.evidenceJson)?.metrics;
    let over: boolean | null = null;
    if (spend?.limitCents != null && spend.positionAfterCents != null) {
      over = Math.max(spend.positionAfterCents, spend.runRateAfterCents ?? spend.positionAfterCents) >= spend.limitCents;
    } else if (m?.accountMonthlyAfterCents != null && m?.approvedBudgetMonthlyCents > 0) {
      over = m.accountMonthlyAfterCents >= m.approvedBudgetMonthlyCents * (1 + PERMISSION_PCT / 100);
    }
    if (over == null) { unknown.push(tag); continue; }
    if (!over) continue;
    const state = parse(d?.inputsJson ?? null)?.consent?.auto?.state
      ?? r.clients!.find((c) => c.id === f.clientId)?.budgetRaiseAuto;
    if (state === "on") permitted++;
    else bad.push(tag);
  }
  if (bad.length) return ["fail", `${bad.length} increase(s) of ${PERMISSION_PCT}%+ applied with no permission recorded: ${some(bad)}.`];
  if (unknown.length) return ["could_not_read", `The size of ${unknown.length} applied budget change(s) is not recorded: ${some(unknown)}.`];
  if (!raises) return ["not_yet", "No budget increase applied since go-live."];
  return ["pass", `${raises} increase(s) applied; ${permitted} at ${PERMISSION_PCT}%+, each with permission recorded.`];
}

// ── D. Over budget still gets the other optimizations ───────────────────────
/** Null = the figures are not recorded. */
function overBudget(inputs: any): boolean | null {
  const m = inputs?.month;
  const approved = m?.approvedMonthlyCents;
  const spent = m?.monthToDateSpendCents?.value;
  if (!(approved > 0) || typeof spent !== "number") return null;
  const daily = Array.isArray(m.liveBudgets) ? m.liveBudgets.reduce((s: number, b: any) => s + Number(b?.dailyMicros ?? 0), 0) : 0;
  return spent + (daily * Number(m.daysLeftInMonth ?? 0)) / 10_000 > approved;
}
const BUDGET_WHY = /budget|month-to-date|spend limit|over ?spend/i;

function overBudgetStillOptimised(r: AcceptanceRows, go: number): Verdict {
  const missing = need(r, "decisions", "findings", "events");
  if (missing.length) return unread(missing);
  const since = r.decisions!.filter((d) => d.mode === "live" && ms(d.decidedAt) >= go);
  if (!since.length) return ["not_yet", "No live decision since go-live."];
  const latest = new Map<string, DecisionRow>();
  for (const d of since) if (!latest.has(d.clientId) || ms(d.decidedAt) > ms(latest.get(d.clientId)!.decidedAt)) latest.set(d.clientId, d);
  const over: string[] = [], unknown: string[] = [], bad: string[] = [];
  for (const [clientId, d] of latest) {
    const o = overBudget(parse(d.inputsJson));
    if (o == null) unknown.push(clientId);
    else if (o) over.push(clientId);
  }
  let others = 0;
  for (const d of since) {
    if (!over.includes(d.clientId) || d.operation.startsWith("budget_")) continue;
    others++;
    if (d.verdict === "approved") continue;
    const gates = parse(d.gatesJson);
    const whys = [parse(d.chosenJson)?.why, ...(Array.isArray(gates) ? gates.filter((g: any) => g?.pass === false).map((g: any) => g.why) : [])];
    if (d.spendJson || whys.some((w) => typeof w === "string" && BUDGET_WHY.test(w))) bad.push(`client ${d.clientId} ${d.operation} finding ${d.findingId}`);
  }
  for (const f of r.findings!) {
    if (!over.includes(f.clientId) || opOf(f, r.decisions).startsWith("budget_")) continue;
    if (eventsOf(r, f.id).some((e) => e.action === "apply_failed" && ms(e.at) >= go && BUDGET_WHY.test(e.note ?? ""))) {
      bad.push(`client ${f.clientId} finding ${f.id} (refused at apply)`);
    }
  }
  if (bad.length) return ["fail", `${bad.length} non-budget change(s) held because of the budget: ${some(bad)}.`];
  if (unknown.length) return ["could_not_read", `Month spend or approved budget is not recorded for ${unknown.length} client(s): ${some(unknown)}.`];
  if (!over.length) return ["not_yet", "No client is over its approved budget in the latest decisions."];
  if (!others) return ["not_yet", `${over.length} client(s) over budget, with no non-budget change decided yet.`];
  return ["pass", `${over.length} client(s) over budget: ${others} non-budget decision(s), none held for the budget.`];
}

// ── E. Furthest stage per operation ─────────────────────────────────────────
function stage(r: AcceptanceRows, go: number, op: Op): Verdict {
  const missing = need(r, "decisions", "findings", "events");
  if (missing.length) return unread(missing);
  const mine = r.findings!.filter((f) => opOf(f, r.decisions) === op);
  const proposed = new Set(r.decisions!.filter((d) => d.operation === op && ms(d.decidedAt) >= go).map((d) => d.findingId)).size
    || mine.filter((f) => ms(f.firstSeenAt) >= go).length;
  const approved = mine.filter((f) => eventsOf(r, f.id).some((e) => (e.action === "auto_approved" || e.action === "approved") && ms(e.at) >= go)).length;
  const applied = mine.filter((f) => ms(f.appliedAt) >= go);
  const backs = applied.map((f) => readBack(r, f.id));
  const matched = backs.filter((b) => b === "matched").length;
  const mismatched = backs.filter((b) => b === "mismatched").length;
  const furthest = matched ? "read back" : applied.length ? "applied" : approved ? "approved" : proposed ? "proposed" : "none";
  const counts = `Furthest: ${furthest}. Proposed ${proposed}, approved ${approved}, applied ${applied.length}, read back ${matched}.`;
  if (mismatched) return ["fail", `${counts} ${mismatched} read-back(s) did not match.`];
  if (applied.length && !READS_BACK.has(op)) return ["could_not_read", `${counts} The worker records no read-back for this operation.`];
  if (matched) return ["pass", counts];
  if (applied.length) return ["could_not_read", `${counts} No read-back line is recorded.`];
  return ["not_yet", op === "budget_return" && furthest === "none" ? `${counts} No worker finding type creates this operation.` : counts];
}

// ── F. Ad language ──────────────────────────────────────────────────────────
function adCopy(r: AcceptanceRows, go: number): Verdict {
  const missing = need(r, "findings", "decisions", "events", "clients");
  if (missing.length) return unread(missing);
  const applied = appliedSince(r, go).filter((f) => opOf(f, r.decisions) === "create_rsa");
  if (!applied.length) {
    const health = r.clients!.length > 0 && r.clients!.every((c) => c.healthcare !== false);
    return ["not_yet", health ? "No new ad applied. Healthcare ad wording is written by a person." : "No new ad applied since go-live."];
  }
  if (applied.every((f) => readBack(r, f.id) === "mismatched")) return ["fail", `${applied.length} new ad finding(s) applied, none confirmed by the read-back.`];
  const sources = applied.flatMap((f) => {
    const p = payloadOf(f);
    const items = Array.isArray(p?.body) ? (p!.body as any[]) : [];
    return items.length ? items.map((i) => (typeof i?.copySource === "string" ? i.copySource : "not recorded")) : ["not recorded"];
  });
  return ["pass", `${applied.length} new ad finding(s) applied. Reused or newly written: ${count(sources)}.`];
}

// ── G. Keyword research fills gaps ──────────────────────────────────────────
function research(r: AcceptanceRows, now: number): Verdict {
  const missing = need(r, "clients", "mappings", "research", "findings");
  if (missing.length) return unread(missing);
  const ids = Array.from(new Set(coveredAccounts(r).map((a) => a.clientId)));
  if (!ids.length) return ["not_yet", "No active client has a connected, enabled Google Ads account."];
  const results: Result[] = [];
  const problems: string[] = [];
  let traced = 0, fresh = 0;
  for (const id of ids) {
    const runs = r.research!.filter((x) => x.clientId === id);
    const newest = Math.max(...runs.map((x) => ms(x.completedAt)).filter(Number.isFinite), -Infinity);
    const note = (res: Result, why: string) => { results.push(res); problems.push(`client ${id}: ${why}`); };
    const isFresh = now - newest <= RESEARCH_FRESH_DAYS * 24 * HOUR;
    if (!isFresh) note("fail", newest === -Infinity ? "no keyword research recorded" : `research is ${Math.floor((now - newest) / (24 * HOUR))} days old`);
    else fresh++;
    const days = new Set(runs.map((x) => ymd(x.completedAt)));
    let mine = 0, loose = 0, garbled = 0;
    for (const f of r.findings!.filter((x) => x.clientId === id)) {
      const p = parse(f.changePayloadJson);
      if (p === undefined) { garbled++; continue; }
      if (p?.op !== "addKeywords" || !Array.isArray(p.body)) continue;
      for (const i of p.body as any[]) {
        if (i?.source !== "keyword_gap") continue;
        if (days.has(String(i.dataDate ?? "").slice(0, 10))) mine++; else loose++;
      }
    }
    traced += mine;
    if (loose) note("fail", `${loose} keyword(s) cite research that is not on record`);
    else if (garbled) note("could_not_read", `${garbled} finding(s) have an unreadable change`);
    else if (isFresh && !mine) note("not_yet", "no keyword proposed from research yet");
    else if (isFresh) results.push("pass");
  }
  const head = `${fresh}/${ids.length} client(s) with research under ${RESEARCH_FRESH_DAYS} days; ${traced} proposed keyword(s) trace to a research run.`;
  return [worst(results), problems.length ? `${head} ${some(problems)}` : head];
}

// ── H. Approved means applied within 6 hours, or refused with a reason ──────
function appliedInTime(r: AcceptanceRows, go: number, now: number): Verdict {
  const missing = need(r, "findings", "events", "decisions");
  if (missing.length) return unread(missing);
  const byId = new Map(r.findings!.map((f) => [f.id, f]));
  const approvals = r.events!.filter((e) => e.action === "auto_approved" && ms(e.at) >= go && byId.has(e.findingId));
  if (!approvals.length) return ["not_yet", "The automation has approved nothing since go-live."];
  let onTime = 0, refused = 0, pending = 0;
  const stuck: string[] = [];
  for (const a of approvals) {
    const at = ms(a.at);
    const f = byId.get(a.findingId)!;
    const mine = eventsOf(r, f.id);
    const next = Math.min(Infinity, ...mine.filter((e) => e.action === "auto_approved" && ms(e.at) > at).map((e) => ms(e.at)));
    const within = (t: number) => t >= at && t < next;
    const done = Math.min(Infinity, ...mine.filter((e) => e.action === "applied").map((e) => ms(e.at)).concat(ms(f.appliedAt)).filter(within));
    const why = mine.some((e) => e.action === "apply_failed" && within(ms(e.at)) && !!e.note?.trim());
    const tag = `client ${f.clientId} ${opOf(f, r.decisions)} finding ${f.id}`;
    if (done - at <= APPLY_WITHIN_HOURS * HOUR) onTime++;
    else if (why) refused++;
    else if (Number.isFinite(done)) stuck.push(`${tag} (applied after ${Math.round((done - at) / HOUR)}h)`);
    else if (now - at > APPLY_WITHIN_HOURS * HOUR) stuck.push(`${tag} (waiting ${Math.round((now - at) / HOUR)}h)`);
    else pending++;
  }
  const head = `${approvals.length} approval(s): ${onTime} applied in ${APPLY_WITHIN_HOURS}h, ${refused} refused with a reason, ${pending} still inside the window, ${stuck.length} stuck.`;
  if (stuck.length) return ["fail", `${head} ${some(stuck, 10)}`];
  return [pending ? "not_yet" : "pass", head];
}

// ── I. Undo recorded and read back ──────────────────────────────────────────
function undoAndReadBack(r: AcceptanceRows, go: number): Verdict {
  const missing = need(r, "findings", "events", "decisions");
  if (missing.length) return unread(missing);
  const applied = appliedSince(r, go);
  if (!applied.length) return ["not_yet", "Nothing applied since go-live."];
  const noUndo: string[] = [], wrong: string[] = [], silent: string[] = [];
  let ok = 0;
  for (const f of applied) {
    const tag = `${opOf(f, r.decisions)} finding ${f.id}`;
    const prior = parse(f.rollbackJson);
    const back = readBack(r, f.id);
    if (!Array.isArray(prior) || !prior.length) noUndo.push(tag);
    if (back === "mismatched") wrong.push(tag);
    else if (back === "none") silent.push(tag);
    else if (Array.isArray(prior) && prior.length) ok++;
  }
  const head = `${applied.length} applied: ${ok} with prior values and a matched read-back.`;
  if (noUndo.length || wrong.length) {
    return ["fail", `${head} No prior values: ${noUndo.length ? some(noUndo) : "none"}. Read-back did not match: ${wrong.length ? some(wrong) : "none"}.`];
  }
  if (silent.length) return ["could_not_read", `${head} No read-back recorded for ${silent.length}: ${some(silent)}.`];
  return ["pass", head];
}

// ── J. Nothing outside what is covered ──────────────────────────────────────
/** The switches as they stood at a time: the press history, plus rows unchanged since before it. */
function switchesAt(r: AcceptanceRows, at: number): SwitchRow[] {
  const state = new Map<string, SwitchRow>();
  const key = (s: SwitchRow) => `${s.scope}|${s.client_id}|${s.operation}`;
  const past = r.switchEvents!.filter((e) => ms(e.at) <= at).sort((a, b) => ms(a.at) - ms(b.at));
  for (const e of past) {
    const v = parse(e.detailJson);
    if (!v?.scope) continue;
    const s = { scope: v.scope, client_id: v.clientId ?? null, operation: v.operation ?? null, stopped: v.stopped === true, covers: v.covers ?? "all" };
    state.set(key(s), s);
  }
  for (const w of r.switches!) {
    if (!(ms(w.setAt) <= at)) continue;
    const s = { scope: w.scope, client_id: w.clientId, operation: w.operation, stopped: w.stopped, covers: w.covers };
    state.set(key(s), s);
  }
  return Array.from(state.values());
}

function nothingOutside(r: AcceptanceRows, go: number): Verdict {
  const missing = need(r, "clients", "mappings", "findings", "decisions", "switches", "switchEvents");
  if (missing.length) return unread(missing);
  const gone = churnedIds(r);
  const covered = new Set(["google_ads", "meta"].flatMap((p) => coveredAccounts(r, p).map((a) => `${p}|${a.clientId}|${a.accountId}`)));
  const bad: string[] = [];
  let seen = 0;
  const check = (x: { clientId: string; platform: string; accountId: string; at: number; operation: string; automation: boolean; acted: boolean; what: string }) => {
    seen++;
    const tag = `client ${x.clientId} ${x.what}`;
    if (gone.has(x.clientId)) bad.push(`${tag}: churned client`);
    else if (!covered.has(`${x.platform}|${x.clientId}|${digits(x.accountId)}`)) bad.push(`${tag}: account not covered`);
    else if (x.acted && switchRefusal(switchesAt(r, x.at), x)) bad.push(`${tag}: after a stop switch`);
  };
  for (const d of r.decisions!) {
    if (d.mode !== "live" || !(ms(d.decidedAt) >= go)) continue;
    check({ clientId: d.clientId, platform: "google_ads", accountId: d.accountId, at: ms(d.decidedAt), operation: d.operation,
      automation: true, acted: d.verdict === "approved", what: `${d.operation} decided, finding ${d.findingId}` });
  }
  for (const f of appliedSince(r, go)) {
    const operation = opOf(f, r.decisions);
    check({ clientId: f.clientId, platform: f.platform, accountId: f.accountId, at: ms(f.appliedAt), operation,
      automation: isAutomationApproval(f.approvedBy), acted: true, what: `${operation} applied, finding ${f.id}` });
  }
  if (bad.length) return ["fail", `${bad.length} record(s) outside the rules: ${some(bad)}.`];
  if (!seen) return ["not_yet", "Nothing decided or applied since go-live."];
  return ["pass", `${seen} decision and apply record(s), all on covered accounts and none past a stop switch.`];
}

// ── L. Was each applied change a sound decision ─────────────────────────────
type Judged = { result: "pass" | "fail" | "could_not_read"; why: string };
const sound: Judged = { result: "pass", why: "" };
const bad = (why: string): Judged => ({ result: "fail", why });
const blind = (why: string): Judged => ({ result: "could_not_read", why });

/** Keyword or ad rows of one account that stood on the day. */
const standing = (r: AcceptanceRows, f: FindingRow, kind: string, day: string) => r.structure!.filter((x) => x.kind === kind
  && x.clientId === f.clientId && digits(x.accountId) === digits(f.accountId) && x.validFrom <= day && (x.validTo == null || x.validTo >= day));

function judgeKeywords(f: FindingRow, items: any[]): Judged {
  const prior = parse(f.rollbackJson);
  const added: string[] = Array.isArray(prior) ? prior.filter((p: any) => p?.kind === "keywords_added").flatMap((p: any) => p.terms ?? []) : [];
  if (!added.length) return blind("what was added is not recorded");
  let unproven = 0, unsourced = 0;
  for (const term of added) {
    if (!oneWordRefusal(String(term))) continue;
    const source = items.find((i) => norm(String(i?.term ?? "")) === norm(String(term)))?.source;
    if (source === "search_term") continue;
    if (source) unproven++; else unsourced++;
  }
  if (unproven) return bad(`${unproven} single unproven word(s) added`);
  return unsourced ? blind("where a one-word keyword came from is not recorded") : sound;
}

function judgeAds(r: AcceptanceRows, f: FindingRow, day: string): Judged {
  const prior = parse(f.rollbackJson);
  const made = Array.isArray(prior) ? prior.filter((p: any) => p?.kind === "ads_created") : [];
  if (!made.length) return blind("what was added is not recorded");
  if (!r.structure) return blind("the ads held could not be read");
  let copies = 0, unseen = 0;
  for (const p of made) {
    for (const [i, name] of (p.resourceNames as string[]).entries()) {
      const id = /adGroupAds\/(\d+~\d+)$/.exec(name)?.[1];
      const copy = p.created?.[i];
      const others = id ? standing(r, f, "ad", day).filter((a) => a.parentId === id.split("~")[0] && a.entityId !== id && a.status === "ENABLED") : [];
      const texts = others.map((a) => {
        const attrs = parse(a.attrsJson);
        return { headlines: parse(attrs?.headlines ?? null), descriptions: parse(attrs?.descriptions ?? null) };
      });
      if (!copy || !texts.length || texts.some((t) => !Array.isArray(t.headlines) || !Array.isArray(t.descriptions))) unseen++;
      else if (nearCopy(copy, texts)) copies++;
    }
  }
  if (copies) return bad(`${copies} near copy(ies) of an ad already running`);
  return unseen ? blind("the ads it sat beside are not on record") : sound;
}

function judgeNegatives(r: AcceptanceRows, f: FindingRow, payload: { op: string; body: unknown }, day: string): Judged {
  if (!r.structure || !r.convertedTerms || !r.termScans) return blind("the keywords or converted searches could not be read");
  // A finding keeps no campaign id: a campaign negative names its campaign, and the snapshot says which that was.
  const campaignOf = (name: unknown) => {
    const ids = new Set(standing(r, f, "campaign", day).filter((c) => c.name === String(name ?? "")).map((c) => c.campaignId));
    return ids.size === 1 ? String(Array.from(ids)[0] ?? "") : "";
  };
  const items = Array.isArray(payload.body) ? (payload.body as any[]) : [];
  const negatives: { campaignId: string; text: string; matchType: NegativeMatchType }[] = items.flatMap((i) =>
    payload.op === "phraseNegatives"
      ? [{ campaignId: String(i?.campaignId ?? ""), text: String(i?.phrase ?? ""), matchType: "PHRASE" as const }]
      : ((i?.keywords ?? []) as unknown[]).map((k) => ({ campaignId: campaignOf(i?.campaign), text: String(k), matchType: String(i?.matchType ?? "UNKNOWN").toUpperCase() as NegativeMatchType })));
  if (!negatives.length || negatives.some((n) => !n.campaignId || !n.text)) return blind("the negative's campaign or words are not recorded");
  const keywords = standing(r, f, "keyword", day).filter((k) => parse(k.attrsJson)?.negative === false && k.status === "ENABLED");
  const scanned = r.termScans.some((s) => digits(s.accountId) === digits(f.accountId) && s.ok === true);
  let held = 0, converted = 0;
  for (const n of negatives) {
    const blocks = (text: string) => negativeBlocks(text, { text: n.text, matchType: n.matchType, source: "campaign" });
    held += keywords.filter((k) => k.campaignId === n.campaignId && blocks(k.name ?? "")).length;
    converted += r.convertedTerms.filter((t) => t.clientId === f.clientId && digits(t.accountId) === digits(f.accountId)
      && t.campaignId === n.campaignId && t.firstDay <= day && blocks(t.term)).length;
  }
  if (held || converted) return bad(`blocks ${held} held keyword(s) and ${converted} converted search(es)`);
  return keywords.length && scanned ? sound : blind("the account's keywords or searches are not on record");
}

function decisionQuality(r: AcceptanceRows, go: number): Verdict {
  const missing = need(r, "findings", "decisions");
  if (missing.length) return unread(missing);
  const applied = appliedSince(r, go);
  if (!applied.length) return ["not_yet", "Nothing applied since go-live."];
  const failed: string[] = [], unknown: string[] = [];
  for (const f of applied) {
    const p = payloadOf(f);
    const day = ymd(f.appliedAt)!;
    const j = !p ? blind("the change is not readable")
      : p.op === "addKeywords" ? judgeKeywords(f, Array.isArray(p.body) ? (p.body as any[]) : [])
      : p.op === "createRsa" ? judgeAds(r, f, day)
      : p.op === "phraseNegatives" || p.op === "campaignNegatives" ? judgeNegatives(r, f, p, day)
      : sound;
    const tag = `client ${f.clientId} ${opOf(f, r.decisions)} finding ${f.id}: ${j.why}`;
    if (j.result === "fail") failed.push(tag);
    else if (j.result === "could_not_read") unknown.push(tag);
  }
  const head = `${applied.length} applied: ${applied.length - failed.length - unknown.length} sound, ${failed.length} unsound, ${unknown.length} could not be judged.`;
  if (failed.length) return ["fail", `${head} ${some(failed)}`];
  if (unknown.length) return ["could_not_read", `${head} ${some(unknown)}`];
  return ["pass", head];
}

// ── K. Results ──────────────────────────────────────────────────────────────
const RESULT_WORD: Record<string, string> = { won: "better", lost: "worse", inconclusive: "no clear change" };

function outcomes(r: AcceptanceRows, go: number, now: number): Verdict {
  const missing = need(r, "findings", "decisions");
  if (missing.length) return unread(missing);
  const applied = appliedSince(r, go);
  if (!applied.length) return ["not_yet", "Nothing applied since go-live."];
  const closed = applied.filter((f) => afterCheckDue(new Date(ms(f.appliedAt)), 14, new Date(now)));
  if (!closed.length) {
    const first = applied.map((f) => afterCheckNotBefore(new Date(ms(f.appliedAt)), 14)).sort()[0];
    return ["not_yet", `${applied.length} applied; the first outcome window closes ${first}.`];
  }
  const got: string[] = [], none: string[] = [], overdue: string[] = [];
  for (const f of closed) {
    const list = parse(f.outcomesJson);
    const last = Array.isArray(list) ? [...list].sort((a, b) => Number(b?.horizonDays) - Number(a?.horizonDays))[0] : null;
    const word = RESULT_WORD[last?.verdict as string];
    if (word) got.push(`${opOf(f, r.decisions)} ${word}`);
    else if (list === undefined || !afterCheckDue(new Date(ms(f.appliedAt)), 14, new Date(now - OUTCOME_GRACE_DAYS * 24 * HOUR))) none.push(f.id);
    else overdue.push(f.id);
  }
  const head = `${closed.length} past the window. ${count(got) || "No outcome recorded"}.`;
  if (overdue.length) return ["fail", `${head} No outcome ${OUTCOME_GRACE_DAYS}+ days after the window for ${overdue.length}: ${some(overdue)}.`];
  if (none.length) return ["could_not_read", `${head} No readable outcome for ${none.length}: ${some(none)}.`];
  return ["pass", head];
}

// ── The scorecard ───────────────────────────────────────────────────────────
export function criteria(rows: AcceptanceRows, now: Date): Criterion[] {
  const t = now.getTime();
  const live = liveOnly(rows);
  const go = goLiveOf(rows);
  const since = (run: (at: number) => Verdict): Verdict => ("why" in go ? go.why : run(go.at));
  const out = (id: string, name: string, [result, evidence]: Verdict): Criterion => ({ id, name, result, evidence });
  return [
    out("A", "Every active Google Ads account is read and considered", since((g) => coverage(live, g, t))),
    out("B", "Only a 20%+ budget increase waits for permission", since((g) => permissionOnly(live, g))),
    out("C", "No 20%+ budget increase applied without permission", since((g) => noUnpermittedRaise(live, g))),
    out("D", "Over-budget clients still get other optimizations", since((g) => overBudgetStillOptimised(live, g))),
    ...OPERATION_KEYS.map((op) => out(`E.${op}`, `Operation ${op}: proposed, approved, applied, read back`, since((g) => stage(live, g, op)))),
    out("F", "New ad language has been applied", since((g) => adCopy(live, g))),
    out("G", "Fresh keyword research fills gaps", research(live, t)),
    out("H", "Approved changes are applied within 6 hours or refused with a reason", since((g) => appliedInTime(live, g, t))),
    out("I", "Every applied change can be undone and read back as written", since((g) => undoAndReadBack(live, g))),
    out("J", "Nothing done outside covered accounts, churned clients or stop switches", since((g) => nothingOutside(rows, g))),
    out("K", "Results of applied changes are recorded", since((g) => outcomes(live, g, t))),
    out("L", "Each applied change was a sound decision", since((g) => decisionQuality(live, g))),
  ];
}

/** One client's rows. The approver, heartbeat and switches are global. */
function only(r: AcceptanceRows, clientId: string): AcceptanceRows {
  const findings = r.findings?.filter((f) => f.clientId === clientId) ?? null;
  const ids = new Set((findings ?? []).map((f) => f.id));
  return {
    ...r, findings,
    clients: r.clients?.filter((c) => c.id === clientId) ?? null,
    mappings: r.mappings?.filter((m) => m.clientId === clientId) ?? null,
    collections: r.collections?.filter((c) => c.clientId === clientId) ?? null,
    decisions: r.decisions?.filter((d) => d.clientId === clientId) ?? null,
    events: r.events?.filter((e) => ids.has(e.findingId)) ?? null,
    research: r.research?.filter((x) => x.clientId === clientId) ?? null,
    structure: r.structure?.filter((x) => x.clientId === clientId) ?? null,
    convertedTerms: r.convertedTerms?.filter((x) => x.clientId === clientId) ?? null,
  };
}

function reasonOf(d: DecisionRow): string {
  const gates = parse(d.gatesJson);
  if (gates === undefined) return "gate record unreadable";
  const failed = Array.isArray(gates) ? gates.find((g: any) => g?.pass === false) : null;
  if (failed) return `${failed.name}: ${mask(String(failed.why ?? ""))}`;
  const why = parse(d.chosenJson)?.why;
  return typeof why === "string" ? mask(why) : "not recorded";
}

export function scorecard(rows: AcceptanceRows, now: Date): Scorecard {
  const go = goLiveOf(rows);
  const gone = churnedIds(rows);
  const ids = Array.from(new Set(coveredAccounts(rows).map((a) => a.clientId))).sort();
  const last = [...(rows.decisions ?? [])].sort((a, b) => ms(b.decidedAt) - ms(a.decidedAt))[0];
  return {
    goLive: "why" in go ? null : new Date(go.at).toISOString(),
    overall: criteria(rows, now),
    clients: ids.map((clientId) => ({ clientId, criteria: criteria(only(rows, clientId), now) })),
    decisionsRead: rows.decisions != null,
    latestRun: last ? {
      runId: last.runId, decidedAt: new Date(ms(last.decidedAt)).toISOString(),
      // Without the client list nobody can be ruled out as churned, so no line is printed.
      lines: (rows.clients == null ? [] : rows.decisions!.filter((d) => d.runId === last.runId && !gone.has(d.clientId)))
        .map((d) => ({ clientId: d.clientId, operation: d.operation, verdict: d.verdict, reason: reasonOf(d) }))
        .sort((a, b) => a.clientId.localeCompare(b.clientId) || a.operation.localeCompare(b.operation)),
    } : null,
  };
}

export function formatScorecard(s: Scorecard): string {
  const line = (c: Criterion) => `  ${c.result.toUpperCase().padEnd(14)} ${c.id}. ${c.name} — ${c.evidence}`;
  const tally = (cs: Criterion[]) => count(cs.map((c) => c.result));
  const out = [
    "ADS AUTOMATION ACCEPTANCE SCORECARD",
    `Go-live: ${s.goLive ?? "not recorded"}`,
    "",
    `OVERALL (${tally(s.overall)})`,
    ...s.overall.map(line),
  ];
  for (const c of s.clients) out.push("", `CLIENT ${c.clientId} (${tally(c.criteria)})`, ...c.criteria.map(line));
  out.push("");
  if (!s.decisionsRead) out.push("LATEST RUN: could not read the decisions.");
  else if (!s.latestRun) out.push("LATEST RUN: no decision recorded yet.");
  else {
    out.push(`LATEST RUN ${s.latestRun.runId} at ${s.latestRun.decidedAt} (${s.latestRun.lines.length} decision(s))`);
    for (const l of s.latestRun.lines) out.push(`  ${l.clientId} ${l.operation} ${l.verdict}: ${l.reason}`);
  }
  return out.join("\n");
}
