#!/usr/bin/env tsx
/**
 * The email importer's mailbox list comes from the OS, an unreadable mailbox is skipped quietly, and a first-seen mailbox
 * gets a scoped backfill. No Gmail, no database, no credential: fake clients and invented addresses throughout.
 *
 *   npm run verify-email-mailboxes
 */
import { readFileSync } from "node:fs";
import type pg from "pg";
import {
  FIRST_SEEN_BACKFILL_DAYS, SEEN_KEY, activeStaffEmails, buildMailboxList, isDelegationError, loadMailScope, messageInScope,
  readSeen, unreadableLine, writeSeen,
} from "./email-mailboxes.js";

let failures = 0;
const ok = (label: string, cond: boolean, detail = "") => {
  console.log(`  ${cond ? "✅" : "❌"} ${label}${detail ? ` — ${detail}` : ""}`);
  if (!cond) failures++;
};
const fake = (handler: (sql: string, params: unknown[]) => unknown[]) => {
  const seen: string[] = [];
  return { seen, client: { query: async (sql: string, params: unknown[] = []) => { seen.push(sql); return { rows: handler(sql, params) }; } } as unknown as pg.Client };
};

console.log("The list");
const staff = fake(() => [{ email: "Dana@bsllc.biz" }, { email: "sam@bsllc.biz" }, { email: "pat@elsewhere.example" }]);
const got = await activeStaffEmails(staff.client);
ok("only active staff are asked for (offboarded_at IS NULL)", /offboarded_at IS NULL/i.test(staff.seen[0] ?? "") && /FROM users/i.test(staff.seen[0] ?? ""));
const list = buildMailboxList(got, " Extra@bsllc.biz, sam@bsllc.biz , nobody@other.example, ,@bsllc.biz");
ok("the OS list plus EMAIL_LOG_MAILBOXES, lower-cased, @bsllc.biz only, no repeats", JSON.stringify(list) === JSON.stringify(["dana@bsllc.biz", "extra@bsllc.biz", "sam@bsllc.biz"]), list.join(","));
ok("no env value leaves the OS list alone", JSON.stringify(buildMailboxList(["a@bsllc.biz"], undefined)) === JSON.stringify(["a@bsllc.biz"]));

console.log("\nA mailbox that cannot be opened");
const tokenErr = Object.assign(new Error("unauthorized_client: Client is unauthorized to retrieve access tokens using this method"), { response: { status: 401, data: { error: "unauthorized_client" } } });
ok("a token refusal is a delegation error", isDelegationError(tokenErr));
ok("a Gmail 403 is a delegation error", isDelegationError(Object.assign(new Error("x"), { status: 403 })));
ok("a server error is not", !isDelegationError(Object.assign(new Error("boom"), { status: 500 })));
ok("the line is exactly 'could not read <mailbox>: delegation'", unreadableLine("gone@bsllc.biz", tokenErr) === "could not read gone@bsllc.biz: delegation");

console.log("\nFirst seen");
const store: Record<string, string> = {};
const kv = fake((sql, p) => {
  if (/^INSERT INTO app_settings/i.test(sql)) { store[String(p[0])] = String(p[1]); return []; }
  return store[String(p[0])] ? [{ value: store[String(p[0])] }] : [];
});
ok("nothing seen at first", (await readSeen(kv.client)).size === 0);
await writeSeen(kv.client, new Set(["b@bsllc.biz", "a@bsllc.biz"]));
ok("what was written is read back", JSON.stringify([...(await readSeen(kv.client))].sort()) === JSON.stringify(["a@bsllc.biz", "b@bsllc.biz"]) && SEEN_KEY in store);
store[SEEN_KEY] = "{not json";
ok("an unreadable record means nothing is seen (the backfill runs again, idempotent by Gmail id)", (await readSeen(kv.client)).size === 0);
ok("the backfill window is 90 days", FIRST_SEEN_BACKFILL_DAYS === 90);

console.log("\nOnly clients and leads");
const rows = [
  { email: "owner@active-client.example", alt_emails: null, status: "active" },
  { email: "lead@prospect.example", alt_emails: "lead2@prospect.example", status: null },
  { email: "former@churned-client.example", alt_emails: null, status: "churned" },
  { email: "both@mixed.example", alt_emails: null, status: "active" },
  { email: "both@mixed.example", alt_emails: null, status: "churned" },
];
const scope = await loadMailScope(fake(() => rows).client);
const msg = (from: string, to: string[] = [], cc: string[] = []) => ({ from, to, cc });
ok("an active client's contact is kept", messageInScope(msg('"Owner" <owner@active-client.example>', ["dana@bsllc.biz"]), scope));
ok("a lead's contact is kept, by an alternate address too", messageInScope(msg("dana@bsllc.biz", ["Lead Two <lead2@prospect.example>"]), scope));
ok("a churned client's contact is left out", !messageInScope(msg("former@churned-client.example", ["dana@bsllc.biz"]), scope));
ok("an address on file for a churned client is left out even if also on file elsewhere", !messageInScope(msg("both@mixed.example", ["dana@bsllc.biz"]), scope));
ok("a churned contact beside an active one does not drop the message", messageInScope(msg("former@churned-client.example", ["owner@active-client.example"]), scope));
ok("a stranger is left out", !messageInScope(msg("news@stranger.example", ["dana@bsllc.biz"]), scope));
ok("team-only mail is left out", !messageInScope(msg("dana@bsllc.biz", ["sam@bsllc.biz"]), scope));

console.log("\nThe importer");
const src = readFileSync(new URL("./import-email.ts", import.meta.url), "utf8");
const catchBlock = src.slice(src.indexOf("} catch (e) {\n        failed.add"), src.indexOf("    total += msgs.length"));
ok("an unreadable mailbox is logged and skipped: no throw, no exit", /deps\.onUnreadable\(it\.mailbox, e\)/.test(catchBlock) && /unreadableLine\(mailbox, e\)/.test(src) && !/process\.exit|throw /.test(catchBlock));
ok("the list comes from users, not only the env", /activeStaffEmails\(db\)/.test(src) && /buildMailboxList\(await activeStaffEmails\(db\), process\.env\.EMAIL_LOG_MAILBOXES\)/.test(src));
ok("a first-seen mailbox is scoped before anything is handed over", /firstSeen\.has\(mailbox\)/.test(src) && /messageInScope\(m, scope!\)/.test(src));
ok("a mailbox is marked seen only after a clean import, never on a dry run", /!args\.dryRun && read\.size/.test(src) && /failedStatus = res\.status/.test(src));
ok("the import path is unchanged: the dashboard's email-import still writes", /"run", "email-import"/.test(src));
ok("attachment content is still never fetched", !/attachments\//.test(src));

if (failures > 0) { console.error(`\n${failures} check(s) failed.`); process.exit(1); }
console.log("\nAll email mailbox checks passed.");
