#!/usr/bin/env tsx
/**
 * R154 guard: the pure parts of the change readers (Drive changes, Slack
 * catch-up, Gmail history ids). No network, no database. Run in CI.
 */
import assert from "node:assert/strict";
import { excerptAllowed, keepChange, namesHealthcareClient, toRow, cleanExcerpt, GOOGLE_DOC, GOOGLE_SHEET } from "./drive-changes.js";
import { isPlain, newestTs, threadsToRead, toStored } from "./slack-changes.js";
import { HISTORY_LABEL, idsFromHistory, isHistoryQuery, mailboxQueries } from "./import-email.js";

let n = 0;
const check = (name: string, fn: () => void) => { fn(); n++; console.log(`  ✓ ${name}`); };

console.log("Change readers (R154)");

check("Drive: folders, trashed, removed and undated changes are skipped", () => {
  assert.equal(keepChange({ removed: true }), false);
  assert.equal(keepChange({ file: { id: "1", name: "x", mimeType: "application/vnd.google-apps.folder", modifiedTime: "2026-12-01T00:00:00Z" } }), false);
  assert.equal(keepChange({ file: { id: "1", name: "x", mimeType: GOOGLE_DOC, trashed: true, modifiedTime: "2026-12-01T00:00:00Z" } }), false);
  assert.equal(keepChange({ file: { id: "1", name: "x", mimeType: GOOGLE_DOC } }), false);
  assert.equal(keepChange({ file: { id: "1", name: "x", mimeType: GOOGLE_DOC, modifiedTime: "2026-12-01T00:00:00Z" } }), true);
});

check("Drive: excerpts only for Docs and Sheets, never for a healthcare client's file", () => {
  const hc = ["OCH", "Ohio Community Health"];
  assert.equal(excerptAllowed({ mimeType: GOOGLE_DOC, name: "DPG spring copy" }, "Clients / DPG", hc), true);
  assert.equal(excerptAllowed({ mimeType: GOOGLE_SHEET, name: "Admissions" }, "Clients / OCH", hc), false);
  assert.equal(excerptAllowed({ mimeType: GOOGLE_SHEET, name: "Ohio Community Health intake" }, null, hc), false);
  assert.equal(excerptAllowed({ mimeType: "application/pdf", name: "x" }, null, hc), false);
  assert.equal(namesHealthcareClient("Brochure", hc), false); // "och" inside a word is not OCH
});

check("Drive: one row per file and modified time; team edits marked", () => {
  const r = toRow({ id: "f1", name: "Plan", mimeType: GOOGLE_DOC, modifiedTime: "2026-12-02T10:00:00Z", webViewLink: "https://docs/x", lastModifyingUser: { displayName: "Quinn", emailAddress: "Quinn@bsllc.biz" } }, "A / B", "text");
  assert.deepEqual([r.ref, r.threadKey, r.fromTeam, r.whoEmail], ["f1@2026-12-02T10:00:00Z", "f1", true, "quinn@bsllc.biz"]);
  assert.equal(cleanExcerpt("a".repeat(2000)).length, 1200);
});

check("Slack: plain messages only; replies keep their thread root; newest ts moves the cursor", () => {
  assert.equal(isPlain({ type: "message", subtype: "channel_join", text: "x", ts: "1" }), false);
  assert.equal(isPlain({ type: "message", text: "hi", ts: "1" }), true);
  assert.equal(toStored({ type: "message", text: "r", ts: "2", thread_ts: "1" }).threadTs, "1");
  assert.equal(toStored({ type: "message", text: "root", ts: "1", thread_ts: "1" }).threadTs, null);
  assert.equal(toStored({ type: "message", text: "b", ts: "3", bot_id: "B1" }).direction, "outbound");
  assert.deepEqual(threadsToRead([{ ts: "1", reply_count: 2, latest_reply: "9" }, { ts: "2", reply_count: 1, latest_reply: "4" }, { ts: "3" }], "5"), ["1"]);
  assert.equal(newestTs("5.0", [toStored({ type: "message", text: "x", ts: "10.5" }), toStored({ type: "message", text: "y", ts: "7.1" })]), "10.5");
  assert.equal(newestTs("5.0", []), "5.0");
});

check("Gmail: a saved history id is used only for a plain scheduled run", () => {
  assert.deepEqual(mailboxQueries({ days: 2, backfill: false, firstSeen: false, historyId: "123" }).map((q) => q.label), [HISTORY_LABEL]);
  assert.ok(isHistoryQuery(mailboxQueries({ days: 2, backfill: false, firstSeen: false, historyId: "123" })[0]!.q));
  assert.notEqual(mailboxQueries({ days: 2, backfill: true, firstSeen: false, historyId: "123" })[0]!.label, HISTORY_LABEL);
  assert.notEqual(mailboxQueries({ days: 2, backfill: false, firstSeen: true, historyId: "123" })[0]!.label, HISTORY_LABEL);
  assert.notEqual(mailboxQueries({ days: 2, backfill: false, firstSeen: false, historyId: null })[0]!.label, HISTORY_LABEL);
  assert.notEqual(mailboxQueries({ days: 60, backfill: false, firstSeen: false, historyId: "123" })[0]!.label, HISTORY_LABEL);
});

check("Gmail: history gives each added message once, drafts and chats left out", () => {
  const ids = idsFromHistory([
    { history: [{ messagesAdded: [{ message: { id: "a", labelIds: ["INBOX"] } }, { message: { id: "d", labelIds: ["DRAFT"] } }] }] },
    { history: [{ messagesAdded: [{ message: { id: "a" } }, { message: { id: "b", labelIds: ["SENT"] } }, { message: { id: "c", labelIds: ["CHAT"] } }] }] },
    {},
  ]);
  assert.deepEqual(ids, ["a", "b"]);
});

console.log(`${n} checks passed.`);
