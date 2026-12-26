#!/usr/bin/env tsx
import "dotenv/config";
import { writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { JWT } from "google-auth-library";
import pg from "pg";
import { redactOrNull } from "./secret-redact.js";
import { readCursors, writeCursor } from "./change-feed-cursors.js";
import {
  FIRST_SEEN_BACKFILL_DAYS, activeStaffEmails, buildMailboxList, isDelegationError, loadMailScope, messageInScope, readSeen, unreadableLine, writeSeen,
} from "./email-mailboxes.js";

/**
 * Gmail → dashboard email-activity import. The worker holds the Google
 * Workspace credential (a service account with DOMAIN-WIDE DELEGATION), reads
 * each team mailbox's recent traffic, and hands the raw messages to the
 * dashboard's `npm run email-import`, which applies the admin "never log"
 * list, matches participants to CRM contacts/companies, and upserts one
 * activity per Gmail message id (dedup — safe to re-run).
 *
 * Gmail and Superhuman share the same Google mailbox, so both are captured.
 *
 * Prereqs (one-time, Workspace admin):
 *   Admin console → Security → API controls → Domain-wide delegation → add the
 *   service account's client_id with scope
 *     https://www.googleapis.com/auth/gmail.readonly
 *
 * Mailboxes: every active staff member with an @bsllc.biz address in the
 * dashboard `users` table (offboarded_at IS NULL); EMAIL_LOG_MAILBOXES
 * (comma-separated), if set, is ADDED to that list. A mailbox the service
 * account cannot open is logged once ("could not read <mailbox>: delegation")
 * and skipped; the run does not fail. A mailbox seen for the first time gets a
 * FIRST_SEEN_BACKFILL_DAYS body backfill, kept only where a participant is a
 * contact of an active client or a lead (never a churned client's). See
 * src/email-mailboxes.ts.
 *
 * What each message carries: From, To, Cc, Subject, Date, the RFC Message-ID
 * (same in every mailbox that holds a copy, so the dashboard logs one row per
 * email, not one per teammate Cc'd), the Gmail label ids (SENT is a direct
 * "we sent this" signal), snippet, thread.
 *
 * AND, SINCE 2026-09-28, THE MESSAGE BODY. This used to fetch
 * `format=metadata`, which returns no body at all, so the dashboard could
 * only ever store Gmail's ~200-character snippet and "open email" on a CRM
 * timeline had to be a link OUT to Gmail. It fetches `format=full` now and
 * emits the text/plain and text/html parts.
 *
 *   • QUOTA IS UNCHANGED. messages.get costs the same units at either format;
 *     what grows is the RESPONSE SIZE, and therefore the temporary JSON file
 *     this writes. MAX_BODY_CHARS bounds that file — it is a TRANSPORT bound,
 *     not a decision about what is kept. The dashboard owns the real rule
 *     (shared/email-body.ts) and its ceiling is deliberately lower, so the
 *     binding limit is always the one in the repo that owns the business
 *     logic.
 *   • ATTACHMENT BYTES ARE NEVER FETCHED. `format=full` returns an attachment
 *     part's filename, type and size but NOT its content — that needs a
 *     separate messages.attachments.get call, which this file does not make
 *     and must not start making. Only how many there were is emitted.
 *   • WHAT TO DO WITH A BODY IS NOT DECIDED HERE. Plain text is preferred
 *     over HTML, HTML is converted to text, a quoted chain is never trimmed —
 *     all of it dashboard-side, in one pure, unit-tested module. This file
 *     hands over what Gmail returned and nothing else.
 *
 * Direction, aliases, the "never log" list and CRM matching are all decided
 * dashboard-side (shared/email-identity.ts) — this file only fetches.
 *
 * Window & caps: the 30-minute cron scans `newer_than:2d`. Anything wider
 * than 7 days (or --backfill) is fetched ONE DAY AT A TIME with Gmail
 * `after:`/`before:` epoch bounds, so a busy mailbox can never lose older
 * messages to a per-query cap — the cap (MAX_PER_WINDOW) is per day-window,
 * and hitting it prints a loud warning naming the day.
 *
 * Usage:
 *   npm run import-email                     # last 2 days, all mailboxes
 *   npm run import-email -- --days=30        # wider window (paged by day)
 *   npm run import-email -- --backfill=90    # 90-day re-import, paged by day, idempotent by Gmail id
 *   npm run import-email -- --dry-run
 *   npm run import-email -- --mailboxes=a@bsllc.biz,b@bsllc.biz
 */

const GMAIL = "https://gmail.googleapis.com/gmail/v1";
const SCOPE = "https://www.googleapis.com/auth/gmail.readonly";
/** Per day-window (or per whole window when ≤ 7 days). 2 000 messages in a
 *  2-day rolling window is far above any real mailbox; for a backfill the
 *  window is a single day. */
const MAX_PER_WINDOW = 2000;
/** Windows wider than this are split into one-day queries. */
const PAGE_BY_DAY_OVER = 7;
const METADATA_HEADERS = ["From", "To", "Cc", "Subject", "Date", "Message-ID"];
/** A TRANSPORT bound on one message's emitted body, in characters — it keeps
 *  a 20MB newsletter out of the JSON file this writes. It is NOT the rule for
 *  what gets stored: the dashboard's own MAX_STORED_BODY_CHARS is lower and is
 *  what decides, in the repo that owns the business logic. Deliberately larger
 *  than it, so this can never be the limit that binds. */
const MAX_BODY_CHARS = 400_000;

interface Args {
  days: number;
  mailboxes: string[] | null;
  dryRun: boolean;
  backfill: boolean;
}

function parseArgs(argv: string[]): Args {
  let days = 2;
  let mailboxes: string[] | null = null;
  let dryRun = false;
  let backfill = false;
  for (const a of argv) {
    if (a.startsWith("--days=")) days = Math.max(1, Number(a.slice("--days=".length)) || 2);
    else if (a.startsWith("--backfill=")) { days = Math.max(1, Number(a.slice("--backfill=".length)) || 90); backfill = true; }
    else if (a === "--backfill") { days = 90; backfill = true; }
    else if (a.startsWith("--mailboxes=")) mailboxes = a.slice("--mailboxes=".length).split(",").map((s) => s.trim()).filter(Boolean);
    else if (a === "--dry-run") dryRun = true;
  }
  return { days, mailboxes, dryRun, backfill };
}

export function reqEnv(name: string): string {
  const v = process.env[name];
  if (!v || !v.trim()) throw new Error(`Missing required env var ${name}.`);
  return v.trim();
}

export function serviceAccount(): { client_email: string; private_key: string } {
  const raw = reqEnv("GOOGLE_SERVICE_ACCOUNT_JSON");
  let json: any;
  try {
    json = JSON.parse(raw);
  } catch {
    throw new Error("GOOGLE_SERVICE_ACCOUNT_JSON is not valid JSON.");
  }
  if (!json.client_email || !json.private_key) throw new Error("Service-account JSON missing client_email / private_key.");
  return json;
}

/** A delegated access token for one impersonated mailbox. */
export async function tokenFor(sa: { client_email: string; private_key: string }, subject: string): Promise<string> {
  const jwt = new JWT({ email: sa.client_email, key: sa.private_key, scopes: [SCOPE], subject });
  const { token } = await jwt.getAccessToken();
  if (!token) throw new Error(`Failed to mint a Gmail token for ${subject}.`);
  return token;
}

export async function gmailGet(token: string, path: string): Promise<any> {
  const res = await fetch(`${GMAIL}${path}`, { headers: { Authorization: `Bearer ${token}` } });
  if (!res.ok) {
    const body = await res.text();
    const err = new Error(`Gmail GET ${path} → ${res.status} ${body}`);
    (err as any).status = res.status;
    throw err;
  }
  return res.json();
}

export function header(headers: any[], name: string): string | null {
  const h = headers?.find((x) => x.name?.toLowerCase() === name.toLowerCase());
  return h?.value ?? null;
}
/** Split a To/Cc header into individual address strings. Commas inside a
 *  quoted display name ('"Doe, Jane" <j@x.com>') don't split. */
export function splitAddrs(v: string | null): string[] {
  if (!v) return [];
  const out: string[] = [];
  let cur = "";
  let inQuote = false;
  for (const ch of v) {
    if (ch === '"') inQuote = !inQuote;
    if (ch === "," && !inQuote) {
      if (cur.trim()) out.push(cur.trim());
      cur = "";
    } else cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

/** One fetched message in the shape the dashboard's email-import expects. */
export interface FetchedMessage {
  mailbox: string;
  id: string;
  threadId: string | null;
  from: string | null;
  to: string[];
  cc: string[];
  subject: string | null;
  snippet: string | null;
  internalDate: string | null;
  messageId: string | null;
  labelIds: string[];
  date: string | null;
  /** The text/plain part, decoded. Null when the message had none. */
  bodyText: string | null;
  /** The text/html part, decoded. The dashboard converts it; nothing here
   *  renders it and nothing here sanitises it. */
  bodyHtml: string | null;
  /** How many attachment parts the message carried. Never their content. */
  attachmentCount: number;
}

/** Gmail's base64url, decoded as UTF-8. Anything that is not decodable comes
 *  back empty rather than as mojibake somebody later has to read. */
export function decodeBody(data: string | null | undefined): string {
  if (!data) return "";
  try {
    return Buffer.from(data.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
  } catch {
    return "";
  }
}

/**
 * Walk a Gmail payload and pull out the two body parts and the attachment
 * count. Exported and pure so it can be driven with no credential and no
 * network — src/verify-email-body.ts does exactly that.
 *
 * Rules, each deliberate:
 *   • The FIRST text/plain and the FIRST text/html win. A multipart/alternative
 *     lists the same content twice and a forwarded chain nests more of it;
 *     concatenating every match prints the message several times over.
 *   • A part with a filename, or one carrying an attachmentId, is an
 *     ATTACHMENT — counted, never read. `format=full` does not return its
 *     bytes anyway, and fetching them would be a separate call this file does
 *     not make.
 *   • An inline image (a Content-ID part with no filename) is counted as an
 *     attachment for the same reason: it is a file, not words.
 *   • Depth is bounded. A malformed or hostile payload must not spin.
 */
export function extractBody(payload: any): { bodyText: string | null; bodyHtml: string | null; attachmentCount: number } {
  let text: string | null = null;
  let html: string | null = null;
  let attachments = 0;
  const walk = (part: any, depth: number): void => {
    if (!part || depth > 20) return;
    const mime = String(part.mimeType ?? "").toLowerCase();
    const isAttachment = Boolean(part.filename) || Boolean(part.body?.attachmentId);
    if (isAttachment) {
      attachments += 1;
      // Still descend: a forwarded message/rfc822 part carries real body
      // parts under it, and losing those loses the forwarded email.
    } else if (mime === "text/plain" && text === null) {
      text = decodeBody(part.body?.data);
    } else if (mime === "text/html" && html === null) {
      html = decodeBody(part.body?.data);
    }
    for (const child of Array.isArray(part.parts) ? part.parts : []) walk(child, depth + 1);
  };
  walk(payload, 0);
  const cap = (v: string | null): string | null => (v === null ? null : v.slice(0, MAX_BODY_CHARS) || null);
  return { bodyText: cap(text), bodyHtml: cap(html), attachmentCount: attachments };
}

export function toFetched(mailbox: string, msg: any): FetchedMessage {
  const headers = msg.payload?.headers ?? [];
  return {
    mailbox,
    id: msg.id,
    threadId: msg.threadId ?? null,
    from: header(headers, "From"),
    to: splitAddrs(header(headers, "To")),
    cc: splitAddrs(header(headers, "Cc")),
    subject: redactOrNull(header(headers, "Subject")),
    snippet: redactOrNull(msg.snippet ?? null),
    internalDate: msg.internalDate ?? null, // epoch-ms string
    messageId: header(headers, "Message-ID"),
    labelIds: Array.isArray(msg.labelIds) ? msg.labelIds : [],
    date: header(headers, "Date"),
    ...redactedBody(msg.payload),
  };
}

/** R203: passwords and keys leave the body before it is written anywhere. Both import paths build messages here. */
function redactedBody(payload: unknown): ReturnType<typeof extractBody> {
  const b = extractBody(payload);
  return { ...b, bodyText: redactOrNull(b.bodyText), bodyHtml: redactOrNull(b.bodyHtml) };
}

/** Drafts are excluded (-in:drafts): a draft was never sent, and the app also drops any DRAFT-labelled message.
 *  The Gmail queries that cover `days` back from now: one query for a short
 *  window, one per day for a long one (newest day first). */
export function windowQueries(days: number, now: Date = new Date()): Array<{ label: string; q: string }> {
  if (days <= PAGE_BY_DAY_OVER) return [{ label: `last ${days}d`, q: `newer_than:${days}d -in:chats -in:drafts` }];
  const out: Array<{ label: string; q: string }> = [];
  const DAY = 86_400;
  const end = Math.floor(now.getTime() / 1000) + 3600; // an hour of slack past "now"
  for (let i = 0; i < days; i++) {
    const before = end - i * DAY;
    const after = before - DAY;
    out.push({ label: new Date(after * 1000).toISOString().slice(0, 10), q: `after:${after} before:${before} -in:chats -in:drafts` });
  }
  return out;
}

/**
 * R154: incremental reads by Gmail history id. A mailbox read cleanly last run
 * has its history id saved (`gmail:<mailbox>` in change_feed_cursors); the
 * next scheduled run asks Gmail only for messages added since then, instead
 * of re-listing two days of mail every 30 minutes. A backfill, a wider
 * --days, a first-seen mailbox, or a history id Gmail no longer holds (404)
 * all fall back to the window queries above.
 */
export const HISTORY_PREFIX = "history:";
export const HISTORY_LABEL = "since last run";
export const historyQuery = (historyId: string): string => `${HISTORY_PREFIX}${historyId}`;
export const isHistoryQuery = (q: string): boolean => q.startsWith(HISTORY_PREFIX);

/** The queries for one mailbox: its history id when it has one and the run is a plain scheduled one, else the windows. */
export function mailboxQueries(
  opts: { days: number; backfill: boolean; firstSeen: boolean; historyId: string | null; now?: Date },
): Array<{ label: string; q: string }> {
  if (opts.historyId && !opts.backfill && !opts.firstSeen && opts.days <= PAGE_BY_DAY_OVER) return [{ label: HISTORY_LABEL, q: historyQuery(opts.historyId) }];
  return windowQueries(opts.days, opts.now);
}

/** Message ids added since the history id, in order, de-duplicated; drafts and chats left out (as the window queries do). */
export function idsFromHistory(pages: ReadonlyArray<{ history?: Array<{ messagesAdded?: Array<{ message?: { id?: string; labelIds?: string[] } }> }> }>): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const p of pages) for (const h of p.history ?? []) for (const a of h.messagesAdded ?? []) {
    const id = a.message?.id;
    const labels = a.message?.labelIds ?? [];
    if (!id || seen.has(id) || labels.includes("DRAFT") || labels.includes("CHAT")) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

/** Messages added since `historyId`. Throws with status 404 when Gmail no longer holds that history. */
export async function fetchHistory(token: string, mailbox: string, historyId: string, cap: number = MAX_PER_WINDOW): Promise<{ messages: FetchedMessage[]; capped: boolean }> {
  const pages: any[] = [];
  let pageToken: string | undefined;
  do {
    const pt = pageToken ? `&pageToken=${pageToken}` : "";
    const page = await gmailGet(token, `/users/me/history?startHistoryId=${encodeURIComponent(historyId)}&historyTypes=messageAdded&maxResults=500${pt}`);
    pages.push(page);
    pageToken = page.nextPageToken;
  } while (pageToken);
  const ids = idsFromHistory(pages);
  const out: FetchedMessage[] = [];
  for (const id of ids) {
    try { out.push(await fetchMessage(token, mailbox, id)); } catch (e) { if ((e as any)?.status !== 404) throw e; } // deleted since
    if (out.length >= cap) return { messages: out, capped: true };
  }
  return { messages: out, capped: false };
}

/** The mailbox's current history id: read BEFORE fetching, so nothing that arrives during the run is skipped next time. */
export async function currentHistoryId(token: string): Promise<string | null> {
  const p = await gmailGet(token, "/users/me/profile");
  return p?.historyId ? String(p.historyId) : null;
}

/**
 * Fetch ONE message, headers and body.
 *
 * `format=full` rather than `format=metadata`: the metadata form returns no
 * body, which is why the dashboard could only ever store Gmail's snippet. It
 * costs the same quota; it returns more bytes. It does NOT return attachment
 * content — that is a separate call, and this file does not make it.
 *
 * METADATA_HEADERS is still the list the dashboard reads off each message; it
 * is documentation of that contract now rather than a query parameter,
 * because `format=full` returns every header and toFetched picks these out.
 */
export async function fetchMessage(token: string, mailbox: string, id: string): Promise<FetchedMessage> {
  const msg = await gmailGet(token, `/users/me/messages/${id}?format=full`);
  return toFetched(mailbox, msg);
}

/** List + fetch every message matching one Gmail query, up to the cap. */
export async function fetchQuery(token: string, mailbox: string, q: string, cap: number = MAX_PER_WINDOW): Promise<{ messages: FetchedMessage[]; capped: boolean }> {
  const out: FetchedMessage[] = [];
  let pageToken: string | undefined;
  do {
    const pt = pageToken ? `&pageToken=${pageToken}` : "";
    const list = await gmailGet(token, `/users/me/messages?q=${encodeURIComponent(q)}&maxResults=100${pt}`);
    const ids: string[] = (list.messages ?? []).map((m: any) => m.id);
    for (const id of ids) {
      out.push(await fetchMessage(token, mailbox, id));
      if (out.length >= cap) return { messages: out, capped: true };
    }
    pageToken = list.nextPageToken;
  } while (pageToken);
  return { messages: out, capped: false };
}

/** One day (or the one short window) across every mailbox that has a query for it. */
export interface Batch { label: string; items: Array<{ mailbox: string; q: string }> }

/**
 * Group per-mailbox queries by window label, oldest-first order of first
 * appearance kept. A first-seen mailbox asks for a wider window than the
 * rest; its extra days simply become batches of their own. Pure.
 */
export function planBatches(perMailbox: Array<{ mailbox: string; queries: Array<{ label: string; q: string }> }>): Batch[] {
  const byLabel = new Map<string, Batch>();
  for (const { mailbox, queries } of perMailbox) {
    for (const w of queries) {
      let b = byLabel.get(w.label);
      if (!b) { b = { label: w.label, items: [] }; byLabel.set(w.label, b); }
      b.items.push({ mailbox, q: w.q });
    }
  }
  return [...byLabel.values()];
}

/** Counts read off one dashboard run. Never holds a body or an address. */
export interface DayCounts { logged: number; byContact: number; byCompany: number; unmatched: number }

/**
 * Read the counts out of the dashboard importer's stdout. Only numbers are
 * kept: `--verbose` lines carry addresses and subjects, so they are counted
 * (contact=<id> vs company-only) and dropped, never printed or stored.
 */
export function parseImportCounts(stdout: string): DayCounts {
  const c: DayCounts = { logged: 0, byContact: 0, byCompany: 0, unmatched: 0 };
  for (const line of stdout.split("\n")) {
    const m = /^\s+log\s.*\scontact=(\S+)\scompany=(\S+)/.exec(line);
    if (m) { c.logged++; if (m[1] !== "-") c.byContact++; else if (m[2] !== "-") c.byCompany++; continue; }
    const u = /^email-import[^:]*:.*?(\d+) unmatched/.exec(line);
    if (u) c.unmatched = Number(u[1]);
  }
  return c;
}

export function dayLine(label: string, mailboxes: number, messages: number, c: DayCounts | null): string {
  const tail = c ? `matched by contact ${c.byContact} · matched by company ${c.byCompany} · unmatched ${c.unmatched}` : "not imported";
  return `  day ${label} · ${mailboxes} mailbox(es) · ${messages} messages · ${tail}`;
}

export interface BatchDeps {
  /** Fetch one mailbox for one window. May throw (mailbox unreadable). */
  fetchWindow(mailbox: string, q: string, label: string): Promise<FetchedMessage[]>;
  /** Write/sync ONE batch and return its counts. Throws to stop the run. */
  importBatch(messages: FetchedMessage[], label: string): Promise<DayCounts | null>;
  onUnreadable(mailbox: string, e: unknown): void;
  log(line: string): void;
}

/**
 * The run loop. Memory stays flat because exactly one batch is alive at a
 * time: fetch the day across mailboxes, hand it on, print its line, let go.
 * Returns the mailboxes that were read cleanly all the way through.
 */
export async function runBatches(batches: Batch[], deps: BatchDeps): Promise<{ read: Set<string>; messages: number }> {
  const failed = new Set<string>();
  const touched = new Set<string>();
  let total = 0;
  for (const b of batches) {
    let msgs: FetchedMessage[] = [];
    let boxes = 0;
    for (const it of b.items) {
      if (failed.has(it.mailbox)) continue;
      try {
        const got = await deps.fetchWindow(it.mailbox, it.q, b.label);
        boxes++; touched.add(it.mailbox);
        for (const m of got) msgs.push(m);
      } catch (e) {
        failed.add(it.mailbox);
        deps.onUnreadable(it.mailbox, e);
      }
    }
    total += msgs.length;
    const counts = msgs.length ? await deps.importBatch(msgs, b.label) : null;
    deps.log(msgs.length ? dayLine(b.label, boxes, msgs.length, counts) : `  day ${b.label} · ${boxes} mailbox(es) · 0 messages`);
    msgs = []; // release before the next day
  }
  return { read: new Set([...touched].filter((m) => !failed.has(m))), messages: total };
}

/** Delegated tokens last an hour; reuse one per mailbox for 45 minutes. */
function tokenCache(sa: { client_email: string; private_key: string }) {
  const cache = new Map<string, { t: string; at: number }>();
  return async (mailbox: string): Promise<string> => {
    const hit = cache.get(mailbox);
    if (hit && Date.now() - hit.at < 45 * 60_000) return hit.t;
    const t = await tokenFor(sa, mailbox);
    cache.set(mailbox, { t, at: Date.now() });
    return t;
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const sa = serviceAccount();
  const databaseUrl = reqEnv("DATABASE_URL");
  const dashboardDir = reqEnv("DASHBOARD_DIR");

  const db = new pg.Client({ connectionString: databaseUrl });
  await db.connect();
  let mailboxes: string[];
  let seen = new Set<string>();
  let scope: Awaited<ReturnType<typeof loadMailScope>> | null = null;
  let historyIds = new Map<string, string>();
  let cursorTableMissing = false;
  try {
    mailboxes = args.mailboxes ?? buildMailboxList(await activeStaffEmails(db), process.env.EMAIL_LOG_MAILBOXES);
    seen = await readSeen(db);
    if (mailboxes.some((m) => !seen.has(m))) scope = await loadMailScope(db);
    const c = await readCursors(db, "gmail:");
    cursorTableMissing = c.tableMissing;
    for (const [k, v] of Array.from(c.cursors)) historyIds.set(k.slice("gmail:".length), v);
  } finally {
    await db.end();
  }
  if (!mailboxes.length) throw new Error("No mailboxes to sync (add an active @bsllc.biz user, or set EMAIL_LOG_MAILBOXES).");
  const firstSeen = new Set(mailboxes.filter((m) => !seen.has(m)));

  console.log(`Email import — ${mailboxes.length} mailbox(es)${firstSeen.size ? ` (${firstSeen.size} first seen: ${FIRST_SEEN_BACKFILL_DAYS}d body backfill)` : ""}: ${mailboxes.join(", ")} · last ${args.days}d${args.days > PAGE_BY_DAY_OVER ? " (paged by day)" : ""}${args.backfill ? " · BACKFILL" : ""}${args.dryRun ? " (dry-run)" : ""}`);
  const now = new Date();
  const getToken = tokenCache(sa);
  // R154: each mailbox's history id as of now, read before any fetch, saved once the mailbox is read cleanly.
  const startIds = new Map<string, string>();
  if (!args.dryRun && !cursorTableMissing) {
    for (const m of mailboxes) {
      try { const h = await currentHistoryId(await getToken(m)); if (h) startIds.set(m, h); } catch { /* unreadable: the window read below reports it */ }
    }
  }
  const batches = planBatches(mailboxes.map((mailbox) => ({
    mailbox,
    queries: mailboxQueries({
      days: firstSeen.has(mailbox) ? Math.max(args.days, FIRST_SEEN_BACKFILL_DAYS) : args.days,
      backfill: args.backfill, firstSeen: firstSeen.has(mailbox), historyId: historyIds.get(mailbox) ?? null, now,
    }),
  })));
  const byHistory = batches.filter((b) => b.label === HISTORY_LABEL).reduce((n, b) => n + b.items.length, 0);
  if (byHistory) console.log(`  ${byHistory} mailbox(es) read by Gmail history id (only what arrived since the last run)`);
  if (cursorTableMissing) console.log("  change_feed_cursors not there yet (dashboard below schema v336): reading by window, as before");

  const aliases: Record<string, string> = {};
  for (const pair of (process.env.EMAIL_ALIASES ?? "").split(",")) {
    const [alias, user] = pair.split("=").map((s) => s?.trim().toLowerCase());
    if (alias && user) aliases[alias] = user;
  }
  const dir = mkdtempSync(join(tmpdir(), "emailimport-"));
  const file = join(dir, "emails.json");
  let failedStatus: number | null = null;

  const { read, messages } = await runBatches(batches, {
    async fetchWindow(mailbox, q, label) {
      const token = await getToken(mailbox);
      let res: { messages: FetchedMessage[]; capped: boolean };
      if (isHistoryQuery(q)) {
        try {
          res = await fetchHistory(token, mailbox, q.slice(HISTORY_PREFIX.length));
        } catch (e) {
          if ((e as any)?.status !== 404) throw e;
          // Gmail no longer holds that history (it keeps about a week): read the window instead, once.
          console.warn(`  ${mailbox}: saved history id expired; reading the last ${args.days}d instead`);
          const all: FetchedMessage[] = [];
          let capped = false;
          for (const w of windowQueries(args.days, now)) { const r = await fetchQuery(token, mailbox, w.q); all.push(...r.messages); capped ||= r.capped; }
          res = { messages: all, capped };
        }
      } else res = await fetchQuery(token, mailbox, q);
      const { messages: got, capped } = res;
      if (capped) console.warn(`  ${mailbox}: window ${label} hit the ${MAX_PER_WINDOW}-message cap — narrow the window or raise MAX_PER_WINDOW; some messages in that window were NOT fetched.`);
      return firstSeen.has(mailbox) && scope ? got.filter((m) => messageInScope(m, scope!)) : got;
    },
    async importBatch(msgs, label) {
      // One day on disk at a time, overwritten each loop, removed at the end.
      writeFileSync(file, JSON.stringify({ messages: msgs, aliases }));
      const cliArgs = ["run", "email-import", "--", `--input=${file}`, "--verbose", ...(args.dryRun ? ["--dry-run"] : [])];
      const res = spawnSync("npm", cliArgs, {
        cwd: dashboardDir,
        stdio: ["ignore", "pipe", "inherit"],
        encoding: "utf8",
        maxBuffer: 256 * 1024 * 1024,
        env: { ...process.env, DATABASE_URL: databaseUrl },
      });
      if (res.error) { console.error(`Failed to run email-import in ${dashboardDir}:`, res.error.message); failedStatus = 1; throw res.error; }
      if (res.status !== 0) { failedStatus = res.status ?? 1; throw new Error(`email-import failed on ${label} (exit ${failedStatus})`); }
      return parseImportCounts(res.stdout ?? "");
    },
    onUnreadable: (mailbox, e) => console.error(`  ${unreadableLine(mailbox, e)}${isDelegationError(e) ? "" : ` — ${e instanceof Error ? e.message.slice(0, 200) : e}`}`),
    log: (l) => console.log(l),
  }).catch((e) => {
    rmSync(dir, { recursive: true, force: true });
    console.error(e instanceof Error ? e.message : e);
    process.exit(failedStatus ?? 1);
  });
  rmSync(dir, { recursive: true, force: true });

  if (!messages) console.log("No messages fetched — nothing to import.");
  else console.log(`Done: ${messages} messages across ${batches.length} window(s)${args.dryRun ? " (dry-run: nothing written)" : ""}.`);

  // A mailbox is "seen" only once it was read and every import did not fail; a dry run marks nothing.
  if (!args.dryRun && read.size) {
    const wr = new pg.Client({ connectionString: databaseUrl });
    await wr.connect();
    try {
      await writeSeen(wr, new Set([...seen, ...read]));
      // R154: the next run reads only what arrived after the history id taken at the start of this one.
      for (const m of Array.from(read)) { const h = startIds.get(m); if (h) await writeCursor(wr, `gmail:${m}`, h); }
    } finally { await wr.end(); }
  }
  process.exit(0);
}

const isDirectRun = process.argv[1]?.endsWith("import-email.ts") || process.argv[1]?.endsWith("import-email.js");
if (isDirectRun) {
  main().catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  });
}
