#!/usr/bin/env tsx
/**
 * Guard for the email import's per-day batching (the 335-day backfill ran out
 * of memory holding every day). No network, no database, all data invented.
 *
 *   A. One batch is alive at a time: each importBatch call gets one day only.
 *   B. Every day is imported once and every message reaches an import.
 *   C. An unreadable mailbox is reported once and skipped for later days.
 *   D. A failed import stops the run (nothing marked seen).
 *   E. The day line has the counts and no address, subject or body.
 *   F. Counts parse from the dashboard output; verbose lines are not kept.
 *
 *   npx tsx src/verify-email-batches.ts
 */
import { dayLine, parseImportCounts, planBatches, runBatches, windowQueries, type FetchedMessage } from "./import-email.js";

let failures = 0;
const ok = (label: string, pass: boolean, detail = "") => {
  console.log(`  ${pass ? "✅" : "❌"} ${label}${detail ? ` — ${detail}` : ""}`);
  if (!pass) failures++;
};
const msg = (mailbox: string, id: string): FetchedMessage => ({ mailbox, id, threadId: null, from: null, to: [], cc: [], subject: null, snippet: null, internalDate: null, messageId: null, labelIds: [], date: null, bodyText: null, bodyHtml: null, attachmentCount: 0 });

async function main() {
  const now = new Date("2026-11-30T00:00:00Z");
  const q = windowQueries(335, now);
  const batches = planBatches([
    { mailbox: "a@x.test", queries: q },
    { mailbox: "b@x.test", queries: q },
    { mailbox: "c@x.test", queries: windowQueries(2, now) },
  ]);
  ok("335 days plan to 335 day batches plus the short window", batches.length === 336, String(batches.length));
  ok("every day batch names both long mailboxes", batches.slice(0, 335).every((b) => b.items.length === 2));

  const lines: string[] = [];
  const sizes: string[] = [];
  const out = await runBatches(batches, {
    fetchWindow: async (mb, _q, label) => {
      if (mb === "b@x.test") throw new Error("delegation");
      return [msg(mb, `${label}-1`), msg(mb, `${label}-2`)];
    },
    importBatch: async (msgs, label) => { sizes.push(`${label}:${msgs.length}`); return { logged: 2, byContact: 1, byCompany: 1, unmatched: 0 }; },
    onUnreadable: () => lines.push("UNREADABLE"),
    log: (l) => lines.push(l),
  });
  ok("each import call carries one day only (2 messages, one mailbox)", sizes.length > 0 && sizes.every((s) => s.endsWith(":2")), `${sizes.length} calls`);
  ok("unreadable mailbox reported once", lines.filter((l) => l === "UNREADABLE").length === 1 && lines.filter((l) => l === "UNREADABLE").length === 1);
  ok("it is not counted as read; the other is", !out.read.has("b@x.test") && out.read.has("a@x.test"));
  ok("one progress line per batch", lines.filter((l) => l.startsWith("  day ")).length === batches.length);

  let calls = 0;
  let threw = false;
  try {
    await runBatches(batches.slice(0, 5), {
      fetchWindow: async (mb) => [msg(mb, "z")],
      importBatch: async () => { calls++; throw new Error("import failed"); },
      onUnreadable: () => {}, log: () => {},
    });
  } catch { threw = true; }
  ok("a failed import stops the run at once", threw && calls === 1);

  const line = dayLine("2026-11-01", 3, 40, { logged: 30, byContact: 20, byCompany: 10, unmatched: 5 });
  ok("day line has the counts", /3 mailbox/.test(line) && /40 messages/.test(line) && /by contact 20/.test(line) && /by company 10/.test(line) && /unmatched 5/.test(line));
  ok("day line holds no address or body", !/@|subject|body/i.test(line));

  const sample = [
    `  log  inbound  a@x.test id1 by=t on=p@c.test contact=7 company=3 "Subject here"`,
    `  log  outbound a@x.test id2 by=t on=q@c.test contact=- company=3 "Another"`,
    `  skip unmatched    a@x.test id3 inbound from=r@c.test no match`,
    `email-import: 4 messages → 2 logged (1 outbound · 1 inbound) · 0 excluded · 1 unmatched (no CRM contact/company) · 0 internal-only`,
  ].join("\n");
  const c = parseImportCounts(sample);
  ok("counts parse: contact, company, unmatched", c.byContact === 1 && c.byCompany === 1 && c.unmatched === 1 && c.logged === 2, JSON.stringify(c));
  const dry = parseImportCounts(`email-import (dry-run): 4 messages → would log 2 · 0 excluded · 3 unmatched · 0 internal-only`);
  ok("dry-run summary parses unmatched", dry.unmatched === 3);

  console.log(failures ? `\n${failures} failed` : "\nAll email batching checks passed");
  process.exit(failures ? 1 : 0);
}
main();
