// No DB, no network: fixtures only. npm run verify-email-mailboxes
import assert from "node:assert/strict";
import { buildMailboxList, isDelegationError, fetchAllMailboxes, backfillNewMailboxes } from "./email-mailboxes.js";

const quiet = () => { const lines: string[] = []; return { lines, log: { info: (s: string) => lines.push(s), error: (s: string) => lines.push(s) } }; };
const gone = new Date("2026-01-01");

async function main() {
  // List: offboarded and non-bsllc excluded; case and duplicates folded.
  const users = [
    { email: "A@bsllc.biz", offboarded_at: null },
    { email: "a@BSLLC.biz ", offboarded_at: null },
    { email: "left@bsllc.biz", offboarded_at: gone },
    { email: "x@example.com", offboarded_at: null },
    { email: null, offboarded_at: null },
    { email: "b@bsllc.biz", offboarded_at: null },
  ];
  assert.deepEqual(buildMailboxList(users, undefined), ["a@bsllc.biz", "b@bsllc.biz"]);
  // Env adds, never replaces; dedupes against users; offboarded user in env is still added (explicit).
  assert.deepEqual(buildMailboxList(users, "B@bsllc.biz, shared@bsllc.biz,,"), ["a@bsllc.biz", "b@bsllc.biz", "shared@bsllc.biz"]);
  assert.deepEqual(buildMailboxList([], "only@bsllc.biz"), ["only@bsllc.biz"]);
  assert.deepEqual(buildMailboxList([], ""), []);

  // Delegation classification.
  assert.ok(isDelegationError({ status: 403 }));
  assert.ok(isDelegationError({ status: 401 }));
  assert.ok(isDelegationError(new Error("unauthorized_client: Client is unauthorized")));
  assert.ok(isDelegationError(new Error("invalid_grant")));
  assert.ok(!isDelegationError(new Error("ETIMEDOUT")));
  assert.ok(!isDelegationError({ status: 500, message: "boom" }));

  // Delegation failure logs exactly one line, run continues; other errors logged, run continues.
  {
    const { lines, log } = quiet();
    const r = await fetchAllMailboxes(["ok@bsllc.biz", "nodel@bsllc.biz", "bad@bsllc.biz", "ok2@bsllc.biz"], async (m) => {
      if (m === "nodel@bsllc.biz") throw Object.assign(new Error("Gmail GET → 403"), { status: 403 });
      if (m === "bad@bsllc.biz") throw new Error("socket hang up");
      return [m + "-msg"];
    }, log);
    assert.deepEqual(r.items, ["ok@bsllc.biz-msg", "ok2@bsllc.biz-msg"]);
    assert.deepEqual(r.readable, ["ok@bsllc.biz", "ok2@bsllc.biz"]);
    assert.deepEqual(r.unreadable, ["nodel@bsllc.biz"]);
    assert.deepEqual(r.failed, ["bad@bsllc.biz"]);
    assert.equal(lines.filter((l) => l.includes("nodel@bsllc.biz")).length, 1);
    assert.ok(lines.includes("could not read nodel@bsllc.biz: delegation"));
    assert.ok(lines.some((l) => l.includes("bad@bsllc.biz") && l.includes("socket hang up")));
  }

  // Backfill: once per new mailbox, never for an unreadable one, retried after failure.
  {
    const done = new Set<string>(["old@bsllc.biz"]);
    const ran: string[][] = [];
    const deps = (ok: boolean) => ({
      alreadyDone: async () => new Set(done),
      backfill: async (m: string[]) => { ran.push(m); return ok; },
      markDone: async (m: string) => { done.add(m); },
    });
    const { log } = quiet();
    // run 1: new is readable, nodel unreadable (not in the readable list)
    let marked = await backfillNewMailboxes(["old@bsllc.biz", "new@bsllc.biz"], deps(true), log);
    assert.deepEqual(marked, ["new@bsllc.biz"]);
    assert.deepEqual(ran, [["new@bsllc.biz"]]);
    assert.ok(!done.has("nodel@bsllc.biz"));
    // run 2: nothing new, no backfill
    marked = await backfillNewMailboxes(["old@bsllc.biz", "new@bsllc.biz"], deps(true), log);
    assert.deepEqual(marked, []);
    assert.equal(ran.length, 1);
    // nodel becomes readable later: backfilled then
    marked = await backfillNewMailboxes(["new@bsllc.biz", "nodel@bsllc.biz"], deps(true), log);
    assert.deepEqual(marked, ["nodel@bsllc.biz"]);
    // failed backfill: not marked, retried
    marked = await backfillNewMailboxes(["z@bsllc.biz"], deps(false), log);
    assert.deepEqual(marked, []);
    assert.ok(!done.has("z@bsllc.biz"));
    marked = await backfillNewMailboxes(["z@bsllc.biz"], deps(true), log);
    assert.deepEqual(marked, ["z@bsllc.biz"]);
  }
  console.log("verify-email-mailboxes: all checks passed");
}
main().catch((e) => { console.error(e); process.exit(1); });
