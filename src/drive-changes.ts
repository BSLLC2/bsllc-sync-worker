#!/usr/bin/env tsx
/**
 * R154: Google Drive changes reader for the PM run's one feed
 * (BSLLC2/bsllc-account-health docs/handoffs/r154-pm-change-feed.md).
 *
 * For each team mailbox (the same list the email import reads), reads the
 * Drive changes feed from its saved page token and stores each changed file
 * in the dashboard's `change_items` (source "drive"): name, link, who last
 * modified it, when, its folder path and, for Docs and Sheets, a short text
 * excerpt. The app matches each file to a client and a task.
 *
 * Only what changed is read: the first run saves the page token and seeds
 * the last DRIVE_SEED_DAYS days (default 2) from a files.list query; every
 * later run reads changes since the token. Idempotent: one row per file and
 * modified time, whichever mailbox saw it first.
 *
 * Patient data (docs/PATIENT-DATA-RULES.md): a file whose name or folder names
 * a healthcare client keeps no excerpt, only its name, link and who and when.
 *
 * Needs the read-only Drive scope on the service account's domain-wide
 * delegation (https://www.googleapis.com/auth/drive.readonly). Without it the
 * run fails loudly with that line, and the heartbeat shows it broken.
 *
 * Env: GOOGLE_SERVICE_ACCOUNT_JSON, DATABASE_URL, EMAIL_LOG_MAILBOXES (optional),
 * DRIVE_SEED_DAYS (optional). Flags: --dry-run, --mailboxes=a@x,b@x.
 */
import "dotenv/config";
import pg from "pg";
import { JWT } from "google-auth-library";
import { randomUUID } from "node:crypto";
import { serviceAccount, reqEnv } from "./import-email.js";
import { activeStaffEmails, buildMailboxList, isDelegationError } from "./email-mailboxes.js";
import { readCursors, writeCursor } from "./change-feed-cursors.js";

const SCOPE = "https://www.googleapis.com/auth/drive.readonly";
const API = "https://www.googleapis.com/drive/v3";
const TEAM_DOMAINS = ["bsllc.biz"];
export const EXCERPT_CHARS = 1200;
const MAX_CHANGES_PER_MAILBOX = 2000;
const FILE_FIELDS = "id,name,mimeType,webViewLink,modifiedTime,trashed,parents,lastModifyingUser(displayName,emailAddress)";

export const GOOGLE_DOC = "application/vnd.google-apps.document";
export const GOOGLE_SHEET = "application/vnd.google-apps.spreadsheet";
const FOLDER = "application/vnd.google-apps.folder";

export interface DriveFile {
  id: string; name: string; mimeType: string; webViewLink?: string; modifiedTime?: string; trashed?: boolean; parents?: string[];
  lastModifyingUser?: { displayName?: string; emailAddress?: string };
}
export interface DriveChangeRow {
  ref: string; threadKey: string; occurredAt: string; who: string | null; whoEmail: string | null; fromTeam: boolean;
  title: string; link: string | null; excerpt: string | null; folderPath: string | null;
}

/** A change worth storing: a live file (not a folder, not trashed, not removed) with a modified time. */
export function keepChange(c: { removed?: boolean; file?: DriveFile }): c is { file: DriveFile } {
  return !c.removed && !!c.file && !c.file.trashed && c.file.mimeType !== FOLDER && !!c.file.modifiedTime;
}

/** Whole words of a healthcare client's name or alias in the file's name or folder path. */
export function namesHealthcareClient(text: string, healthcareNames: readonly string[]): boolean {
  const hay = ` ${text.toLowerCase().replace(/[^a-z0-9]+/g, " ")} `;
  return healthcareNames.some((n) => {
    const w = n.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
    return w.length >= 3 && hay.includes(` ${w} `);
  });
}

export function excerptAllowed(f: Pick<DriveFile, "mimeType" | "name">, folderPath: string | null, healthcareNames: readonly string[]): boolean {
  if (f.mimeType !== GOOGLE_DOC && f.mimeType !== GOOGLE_SHEET) return false;
  return !namesHealthcareClient(`${folderPath ?? ""} ${f.name}`, healthcareNames);
}

export function cleanExcerpt(text: string, max = EXCERPT_CHARS): string {
  const flat = text.replace(/\r/g, "").replace(/[ \t]+/g, " ").replace(/\n{2,}/g, "\n").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

export function toRow(f: DriveFile, folderPath: string | null, excerpt: string | null): DriveChangeRow {
  const email = f.lastModifyingUser?.emailAddress?.toLowerCase() ?? null;
  return {
    ref: `${f.id}@${f.modifiedTime}`, threadKey: f.id, occurredAt: f.modifiedTime!, who: f.lastModifyingUser?.displayName ?? email,
    whoEmail: email, fromTeam: !!email && TEAM_DOMAINS.some((d) => email.endsWith(`@${d}`)), title: f.name.slice(0, 300),
    link: f.webViewLink ?? null, excerpt, folderPath,
  };
}

async function token(sa: { client_email: string; private_key: string }, subject: string): Promise<string> {
  const jwt = new JWT({ email: sa.client_email, key: sa.private_key, scopes: [SCOPE], subject });
  const { token: t } = await jwt.getAccessToken();
  if (!t) throw new Error(`No Drive token for ${subject}.`);
  return t;
}

async function get(tok: string, path: string, asText = false): Promise<any> {
  const res = await fetch(`${API}${path}`, { headers: { Authorization: `Bearer ${tok}` } });
  if (!res.ok) {
    const body = await res.text();
    const e = new Error(`Drive GET ${path.split("?")[0]} → ${res.status} ${body.slice(0, 200)}`);
    (e as any).status = res.status;
    throw e;
  }
  return asText ? res.text() : res.json();
}

async function folderPathOf(tok: string, parents: string[] | undefined, cache: Map<string, { name: string; parent: string | null }>): Promise<string | null> {
  const names: string[] = [];
  let id = parents?.[0] ?? null;
  for (let depth = 0; id && depth < 4; depth++) {
    let hit = cache.get(id);
    if (!hit) {
      try {
        const f = await get(tok, `/files/${id}?fields=id,name,parents&supportsAllDrives=true`);
        hit = { name: f.name ?? "", parent: f.parents?.[0] ?? null };
      } catch { hit = { name: "", parent: null }; }
      cache.set(id, hit);
    }
    if (hit.name) names.unshift(hit.name);
    id = hit.parent;
  }
  return names.length ? names.join(" / ") : null;
}

async function excerptOf(tok: string, f: DriveFile): Promise<string | null> {
  const mime = f.mimeType === GOOGLE_SHEET ? "text/csv" : "text/plain";
  try {
    const text: string = await get(tok, `/files/${f.id}/export?mimeType=${encodeURIComponent(mime)}`, true);
    return cleanExcerpt(text) || null;
  } catch { return null; } // a file too large to export, or no access: the row is still stored, without text
}

async function main() {
  const dryRun = process.argv.includes("--dry-run");
  const only = process.argv.find((a) => a.startsWith("--mailboxes="))?.slice(12).split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  const seedDays = Math.max(1, Number(process.env.DRIVE_SEED_DAYS ?? 2) || 2);
  const sa = serviceAccount();
  const db = new pg.Client({ connectionString: reqEnv("DATABASE_URL") });
  await db.connect();
  try {
    const mailboxes = only?.length ? only : buildMailboxList(await activeStaffEmails(db), process.env.EMAIL_LOG_MAILBOXES);
    const hc = await db.query<{ name: string; aliases: string | null }>("SELECT name, aliases FROM clients WHERE healthcare = true AND status <> 'churned'");
    const healthcareNames = hc.rows.flatMap((r) => [r.name, ...(r.aliases ?? "").split(/[,;\n]/)]).map((s) => s.trim()).filter(Boolean);
    const { cursors, tableMissing } = await readCursors(db, "drive:");
    if (tableMissing) throw new Error("change_feed_cursors is missing: the dashboard has not booted on schema v336 yet. Deploy the app, then re-run.");
    console.log(`Drive changes — ${mailboxes.length} mailbox(es)${dryRun ? " (dry-run)" : ""}`);

    let stored = 0, seen = 0, failed = 0;
    for (const mailbox of mailboxes) {
      const key = `drive:${mailbox}`;
      try {
        const tok = await token(sa, mailbox);
        const cache = new Map<string, { name: string; parent: string | null }>();
        const files: DriveFile[] = [];
        let next = cursors.get(key) ?? null;
        let newToken: string | null = null;
        if (!next) {
          // First run: remember where "now" is, then seed the last few days from a plain query.
          newToken = (await get(tok, "/changes/startPageToken?supportsAllDrives=true")).startPageToken;
          const since = new Date(Date.now() - seedDays * 86_400_000).toISOString();
          let pt: string | undefined;
          do {
            const q = encodeURIComponent(`modifiedTime > '${since}' and trashed = false and mimeType != '${FOLDER}'`);
            const r = await get(tok, `/files?q=${q}&fields=nextPageToken,files(${FILE_FIELDS})&pageSize=200&supportsAllDrives=true&includeItemsFromAllDrives=true&corpora=allDrives${pt ? `&pageToken=${pt}` : ""}`);
            files.push(...(r.files ?? []));
            pt = r.nextPageToken;
          } while (pt && files.length < MAX_CHANGES_PER_MAILBOX);
        } else {
          while (next && files.length < MAX_CHANGES_PER_MAILBOX) {
            const r = await get(tok, `/changes?pageToken=${encodeURIComponent(next)}&pageSize=200&supportsAllDrives=true&includeItemsFromAllDrives=true&fields=nextPageToken,newStartPageToken,changes(removed,file(${FILE_FIELDS}))`);
            for (const c of r.changes ?? []) if (keepChange(c)) files.push(c.file);
            if (r.newStartPageToken) { newToken = r.newStartPageToken; next = null; } else next = r.nextPageToken ?? null;
          }
          if (next) newToken = next; // capped: carry on from here next run
        }
        seen += files.length;
        for (const f of files) {
          if (f.mimeType === FOLDER || f.trashed || !f.modifiedTime) continue;
          const path = await folderPathOf(tok, f.parents, cache);
          const excerpt = excerptAllowed(f, path, healthcareNames) ? await excerptOf(tok, f) : null;
          const row = toRow(f, path, excerpt);
          if (dryRun) { stored++; continue; }
          const r = await db.query(
            `INSERT INTO change_items (id, source, ref, thread_key, occurred_at, who, who_email, from_team, title, link, excerpt, folder_path)
             VALUES ($1, 'drive', $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) ON CONFLICT (source, ref) DO NOTHING`,
            [randomUUID(), row.ref, row.threadKey, row.occurredAt, row.who, row.whoEmail, row.fromTeam, row.title, row.link, row.excerpt, row.folderPath],
          );
          stored += r.rowCount ?? 0;
        }
        if (!dryRun && newToken) await writeCursor(db, key, newToken);
        console.log(`  ${mailbox}: ${files.length} changed file(s)`);
      } catch (e) {
        failed++;
        const msg = isDelegationError(e) || (e as any)?.status === 403
          ? "Drive read refused: add https://www.googleapis.com/auth/drive.readonly to the service account's domain-wide delegation"
          : (e instanceof Error ? e.message : String(e)).slice(0, 200);
        console.error(`  ${mailbox}: ${msg}`);
        if (!dryRun) await writeCursor(db, key, null, msg);
      }
    }
    console.log(`Done: ${seen} changed file(s) read, ${stored} new row(s)${dryRun ? " (dry-run: nothing written)" : ""}; ${failed} mailbox(es) unreadable.`);
    if (failed && failed === mailboxes.length) process.exit(1);
  } finally {
    await db.end();
  }
}

const isDirectRun = process.argv[1]?.endsWith("drive-changes.ts") || process.argv[1]?.endsWith("drive-changes.js");
if (isDirectRun) main().catch((e) => { console.error(e instanceof Error ? e.message : e); process.exit(1); });
