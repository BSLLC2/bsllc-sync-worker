/**
 * Where the email importer's mailbox list comes from, and what a first-seen mailbox gets. Pure except for the two
 * functions that take a pg client; no Gmail call is made here.
 *
 *  - The list is the OS's own: active staff in `users` with an @bsllc.biz address. "Active" is `offboarded_at IS NULL`
 *    (the users table has no `active` column; offboarding stamps `offboarded_at`, shared/schema.ts `users.offboardedAt`).
 *    EMAIL_LOG_MAILBOXES, if set, is ADDED to that list (it used to replace it).
 *  - A mailbox the service account cannot open is named once, "could not read <mailbox>: delegation", and skipped.
 *  - A mailbox seen for the first time gets a body backfill (FIRST_SEEN_BACKFILL_DAYS), kept only where a participant is
 *    a contact of an active client or a lead. A contact of a churned client is never kept.
 *  - What counts as "seen" is `app_settings.email_mailboxes_seen`, written only after an import succeeded.
 */
import type pg from "pg";

export const TEAM_DOMAIN = "bsllc.biz";
export const FIRST_SEEN_BACKFILL_DAYS = 90;
export const SEEN_KEY = "email_mailboxes_seen";

const norm = (s: string): string => s.trim().toLowerCase();

/** The mailbox list: active staff, then the env additions. Lower-case, @bsllc.biz only, no repeats, in a stable order. */
export function buildMailboxList(staffEmails: readonly string[], envList: string | undefined): string[] {
  const out = new Set<string>();
  for (const e of [...staffEmails, ...(envList ?? "").split(",")]) {
    const m = norm(e);
    if (m.endsWith(`@${TEAM_DOMAIN}`) && m.indexOf("@") > 0) out.add(m);
  }
  return [...out].sort();
}

export async function activeStaffEmails(db: pg.Client): Promise<string[]> {
  const { rows } = await db.query<{ email: string }>("SELECT email FROM users WHERE email IS NOT NULL AND offboarded_at IS NULL");
  return rows.map((r) => r.email);
}

export async function readSeen(db: pg.Client): Promise<Set<string>> {
  const { rows } = await db.query<{ value: string }>("SELECT value FROM app_settings WHERE key = $1", [SEEN_KEY]);
  try {
    const v = JSON.parse(rows[0]?.value ?? "[]");
    return new Set(Array.isArray(v) ? v.filter((x): x is string => typeof x === "string").map(norm) : []);
  } catch {
    return new Set();
  }
}

export async function writeSeen(db: pg.Client, seen: Set<string>): Promise<void> {
  await db.query("INSERT INTO app_settings (key, value) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value", [SEEN_KEY, JSON.stringify([...seen].sort())]);
}

/** Google's refusal to let the service account act as a user: 401/403 from Gmail, or the token endpoint's own words. */
export function isDelegationError(e: unknown): boolean {
  const x = e as { status?: number; code?: number | string; message?: string; response?: { status?: number; data?: { error?: string } } };
  const status = x?.status ?? x?.response?.status;
  if (status === 401 || status === 403) return true;
  const text = `${x?.response?.data?.error ?? ""} ${x?.message ?? ""}`;
  return /unauthorized_client|invalid_grant|not authorized for any of the scopes|delegation/i.test(text);
}

/** The one line a mailbox gets when it cannot be read. "delegation" is named only when it is the cause. */
export function unreadableLine(mailbox: string, e: unknown): string {
  if (isDelegationError(e)) return `could not read ${mailbox}: delegation`;
  const status = (e as { status?: number })?.status;
  return `could not read ${mailbox}: ${status ? `Gmail ${status}` : "error"}`;
}

// ── who a message is about ──────────────────────────────────────────────────────────────────────────────────────
export interface MailScope { keep: Set<string>; churned: Set<string> }

const ADDR = /[a-z0-9._%+'-]+@[a-z0-9.-]+\.[a-z]{2,}/gi;
export const addressesIn = (v: string | null | undefined): string[] => (v ?? "").toLowerCase().match(ADDR) ?? [];

/** Contacts of a non-churned client, and contacts that belong to no client (leads), against contacts of churned clients. */
export async function loadMailScope(db: pg.Client): Promise<MailScope> {
  const { rows } = await db.query<{ email: string | null; alt_emails: string | null; status: string | null }>(
    `SELECT c.email, c.alt_emails, cl.status
       FROM contacts c
       LEFT JOIN companies co ON co.id = c.company_id
       LEFT JOIN clients cl ON cl.id = co.client_id`,
  );
  const keep = new Set<string>(), churned = new Set<string>();
  for (const r of rows) {
    const into = r.status === "churned" ? churned : keep;
    for (const a of addressesIn(`${r.email ?? ""} ${r.alt_emails ?? ""}`)) into.add(a);
  }
  return { keep, churned };
}

/** Keep a message only when somebody outside the team on it is a client's or a lead's contact. A churned client's contact never
 *  qualifies a message by itself; if an active contact is also on it, it stays. */
export function messageInScope(m: { from: string | null; to: string[]; cc: string[] }, scope: MailScope): boolean {
  const outside = [...addressesIn(m.from), ...m.to.flatMap(addressesIn), ...m.cc.flatMap(addressesIn)].filter((a) => !a.endsWith(`@${TEAM_DOMAIN}`));
  // A churned client's contact never counts, even if the same address is also on file elsewhere.
  return outside.some((a) => scope.keep.has(a) && !scope.churned.has(a));
}
