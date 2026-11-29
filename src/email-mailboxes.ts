/**
 * Pure logic for the email import's mailbox list and per-mailbox handling.
 * No database, no network: import-email.ts passes the real reads in, and
 * verify-email-mailboxes.ts passes fixtures.
 */

export interface UserRow {
  email: string | null;
  offboarded_at: Date | string | null;
}

/**
 * The mailbox list: active staff from the OS `users` table (an @bsllc.biz
 * address and `offboarded_at IS NULL`; that is the app's "deactivated" flag),
 * UNIONED with EMAIL_LOG_MAILBOXES. The env var only ever adds. Lower-cased,
 * de-duplicated, order kept (users first, then env additions).
 */
export function buildMailboxList(users: UserRow[], envList: string | undefined): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (raw: string | null | undefined) => {
    const e = (raw ?? "").trim().toLowerCase();
    if (e && !seen.has(e)) { seen.add(e); out.push(e); }
  };
  for (const u of users) {
    const e = (u.email ?? "").trim().toLowerCase();
    if (e.endsWith("@bsllc.biz") && (u.offboarded_at === null || u.offboarded_at === undefined)) add(e);
  }
  for (const e of (envList ?? "").split(",")) add(e);
  return out;
}

/** True when a failure means the service account is not delegated for this mailbox. */
export function isDelegationError(e: unknown): boolean {
  const x = e as { status?: number; code?: number | string; response?: { status?: number }; message?: string } | null;
  const status = x?.status ?? x?.response?.status;
  if (status === 401 || status === 403) return true;
  const msg = `${x?.message ?? ""} ${typeof x?.code === "string" ? x.code : ""}`;
  return /unauthorized_client|invalid_grant|access_denied|delegation|\b40[13]\b/i.test(msg);
}

export interface MailboxRunResult<T> {
  items: T[];
  readable: string[];
  unreadable: string[]; // delegation
  failed: string[]; // any other error
}

/** Fetch every mailbox; one mailbox can never fail the run. */
export async function fetchAllMailboxes<T>(
  mailboxes: string[],
  fetchOne: (mailbox: string) => Promise<T[]>,
  log: { info: (s: string) => void; error: (s: string) => void },
): Promise<MailboxRunResult<T>> {
  const res: MailboxRunResult<T> = { items: [], readable: [], unreadable: [], failed: [] };
  for (const mailbox of mailboxes) {
    try {
      const got = await fetchOne(mailbox);
      res.items.push(...got);
      res.readable.push(mailbox);
    } catch (e) {
      if (isDelegationError(e)) {
        res.unreadable.push(mailbox);
        log.error(`could not read ${mailbox}: delegation`);
      } else {
        res.failed.push(mailbox);
        log.error(`  ${mailbox}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
  }
  return res;
}

/**
 * Backfill each readable mailbox that has not been backfilled yet, in one
 * batch. A mailbox is marked done only after the batch succeeds, so a failed
 * batch, or a mailbox that was unreadable this run, is retried on a later run.
 * Returns the mailboxes that were marked.
 */
export async function backfillNewMailboxes(
  readable: string[],
  deps: {
    alreadyDone: () => Promise<Set<string>>;
    backfill: (mailboxes: string[]) => Promise<boolean>;
    markDone: (mailbox: string) => Promise<void>;
  },
  log: { info: (s: string) => void; error: (s: string) => void },
): Promise<string[]> {
  const done = await deps.alreadyDone();
  const fresh = readable.filter((m) => !done.has(m));
  if (!fresh.length) return [];
  log.info(`First time seen: ${fresh.length} mailbox(es) — running the body backfill once.`);
  let ok = false;
  try { ok = await deps.backfill(fresh); } catch (e) { log.error(`  backfill failed: ${e instanceof Error ? e.message : String(e)}`); }
  if (!ok) { log.error("  backfill did not finish; those mailboxes are retried next run."); return []; }
  for (const m of fresh) await deps.markDone(m);
  return fresh;
}
