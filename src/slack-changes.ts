#!/usr/bin/env tsx
/**
 * R154: Slack client-channel catch-up for the PM run's one feed.
 *
 * The app's Slack webhook stores channel messages as they arrive, but a
 * missed event (an outage, a reply the event did not carry) was lost for good.
 * This job reads each active client's channel since the newest ts it saved
 * (`slack:<channel>` in change_feed_cursors), plus every thread with a reply
 * since then, and stores them in `client_slack_messages` with their thread
 * root, so each thread attaches to one task. Idempotent on (client, ts).
 *
 * First run per channel: the last SLACK_SEED_DAYS days (default 3).
 * Env: SLACK_BOT_TOKEN, DATABASE_URL. Flags: --dry-run.
 */
import "dotenv/config";
import pg from "pg";
import { randomUUID } from "node:crypto";
import { readCursors, writeCursor } from "./change-feed-cursors.js";

export interface SlackMsg { type?: string; subtype?: string; bot_id?: string; user?: string; text?: string; ts?: string; thread_ts?: string; reply_count?: number; latest_reply?: string }
export interface StoredMsg { slackTs: string; threadTs: string | null; direction: "inbound" | "outbound"; slackUserId: string | null; text: string }

/** A message worth storing: a plain message with text (joins, edits and other subtypes are not conversation). */
export const isPlain = (m: SlackMsg): boolean => m.type === "message" && !m.subtype && !!m.text && !!m.ts;

export function toStored(m: SlackMsg): StoredMsg {
  return {
    slackTs: m.ts!, threadTs: m.thread_ts && m.thread_ts !== m.ts ? m.thread_ts : null,
    direction: m.bot_id ? "outbound" : "inbound", slackUserId: m.user ?? null, text: m.text!,
  };
}

/** Threads whose newest reply is after the cursor: their replies are read too. */
export function threadsToRead(history: readonly SlackMsg[], cursor: string): string[] {
  return history.filter((m) => (m.reply_count ?? 0) > 0 && m.ts && (m.latest_reply ?? "0") > cursor).map((m) => m.ts!);
}

/** The newest ts seen, or the old cursor. Slack ts strings compare correctly as numbers. */
export function newestTs(cursor: string, msgs: readonly StoredMsg[]): string {
  return msgs.reduce((a, m) => (Number(m.slackTs) > Number(a) ? m.slackTs : a), cursor);
}

async function slack(tokenValue: string, method: string, params: Record<string, string>): Promise<any> {
  const qp = new URLSearchParams(params);
  const res = await fetch(`https://slack.com/api/${method}?${qp.toString()}`, { headers: { Authorization: `Bearer ${tokenValue}` } });
  const j: any = await res.json().catch(() => ({}));
  if (!j.ok) throw new Error(`Slack ${method}: ${j.error ?? res.status}`);
  return j;
}

async function main() {
  const dryRun = process.argv.includes("--dry-run");
  const tok = process.env.SLACK_BOT_TOKEN?.trim();
  if (!tok) throw new Error("Missing SLACK_BOT_TOKEN.");
  const url = process.env.DATABASE_URL?.trim();
  if (!url) throw new Error("Missing DATABASE_URL.");
  const seedDays = Math.max(1, Number(process.env.SLACK_SEED_DAYS ?? 3) || 3);
  const db = new pg.Client({ connectionString: url });
  await db.connect();
  try {
    const { cursors, tableMissing } = await readCursors(db, "slack:");
    if (tableMissing) throw new Error("change_feed_cursors is missing: the dashboard has not booted on schema v336 yet. Deploy the app, then re-run.");
    const chans = await db.query<{ id: string; slack_channel_id: string }>(
      "SELECT id, slack_channel_id FROM clients WHERE status <> 'churned' AND slack_channel_id IS NOT NULL AND slack_channel_id <> ''");
    let stored = 0, failed = 0;
    for (const c of chans.rows) {
      const ch = c.slack_channel_id.trim();
      const key = `slack:${ch}`;
      const cursor = cursors.get(key) ?? String((Date.now() - seedDays * 86_400_000) / 1000);
      try {
        const history: SlackMsg[] = [];
        let next: string | undefined;
        let pages = 0;
        do {
          const j = await slack(tok, "conversations.history", { channel: ch, oldest: cursor, limit: "200", ...(next ? { cursor: next } : {}) });
          history.push(...(j.messages ?? []));
          next = j.response_metadata?.next_cursor || undefined;
        } while (next && ++pages < 10);
        const msgs: StoredMsg[] = history.filter(isPlain).map(toStored);
        // Replies newer than the cursor on threads started in the window. A reply on an older thread arrives by the
        // app's webhook, which now stores its thread root too.
        const roots = new Set(threadsToRead(history, cursor));
        for (const root of Array.from(roots)) {
          const j = await slack(tok, "conversations.replies", { channel: ch, ts: root, oldest: cursor, limit: "200" });
          for (const m of (j.messages ?? []) as SlackMsg[]) if (isPlain(m) && m.ts !== root) msgs.push(toStored({ ...m, thread_ts: root }));
        }
        if (!dryRun) {
          for (const m of msgs) {
            const r = await db.query(
              `INSERT INTO client_slack_messages (id, client_id, direction, slack_user_id, text, slack_ts, thread_ts)
               VALUES ($1, $2, $3, $4, $5, $6, $7)
               ON CONFLICT (client_id, slack_ts) DO UPDATE SET thread_ts = COALESCE(client_slack_messages.thread_ts, EXCLUDED.thread_ts)
               RETURNING (xmax = 0) AS inserted`,
              [randomUUID(), c.id, m.direction, m.slackUserId, m.text, m.slackTs, m.threadTs],
            );
            if (r.rows[0]?.inserted) stored++;
          }
          await writeCursor(db, key, newestTs(cursor, msgs));
        }
        console.log(`  channel ${ch}: ${msgs.length} message(s) since the last run`);
      } catch (e) {
        failed++;
        const msg = (e instanceof Error ? e.message : String(e)).slice(0, 200);
        console.error(`  channel ${ch}: ${msg}`);
        if (!dryRun) await writeCursor(db, key, null, msg);
      }
    }
    console.log(`Done: ${chans.rows.length} channel(s), ${stored} new message(s)${dryRun ? " (dry-run: nothing written)" : ""}; ${failed} unreadable.`);
    if (failed && failed === chans.rows.length) process.exit(1);
  } finally {
    await db.end();
  }
}

const isDirectRun = process.argv[1]?.endsWith("slack-changes.ts") || process.argv[1]?.endsWith("slack-changes.js");
if (isDirectRun) main().catch((e) => { console.error(e instanceof Error ? e.message : e); process.exit(1); });
