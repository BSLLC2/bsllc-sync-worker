#!/usr/bin/env tsx
import assert from "node:assert/strict";
import { encryptToken, decryptToken, parseKey } from "./plaid-token.js";
import { run, toCents, type Db } from "./import-plaid-balances.js";
import { PlaidError } from "./plaid.js";

const KEY = Buffer.from(Array.from({ length: 32 }, (_, i) => i + 1)).toString("base64");
const IV = Buffer.alloc(12);
const VECTOR = "v1:AAAAAAAAAAAAAAAA:W5uui/5QkduEKbJsG9JbWg==:pxq4fM4mOJZ+RIBuGEiHjq4E/Q==";

// token
const enc = encryptToken("access-sandbox-test", KEY, IV);
assert.equal(enc, VECTOR, "v1 vector string");
assert.equal(decryptToken(enc, KEY), "access-sandbox-test");
assert.equal(decryptToken(encryptToken("x", KEY), KEY), "x");
assert.throws(() => parseKey(Buffer.alloc(16).toString("base64")));
assert.throws(() => parseKey(undefined));
assert.throws(() => decryptToken(enc.replace(/.$/, "A").replace("v1", "v2"), KEY));

// cents
assert.equal(toCents(12.34), 1234);
assert.equal(toCents(0), 0);
assert.equal(toCents(null), null);
assert.equal(toCents(undefined), null);
assert.equal(toCents(-5.1), -510);

// importer with fakes
const creds = { clientId: "c", secret: "s", env: "sandbox" };
function fakeDb(items: any[]) {
  const calls: { sql: string; params?: unknown[] }[] = [];
  const db: Db = {
    async query(sql, params) {
      calls.push({ sql, params });
      if (sql.includes("to_regclass")) return { rows: [{ a: "plaid_items", b: "bank_balances" }] };
      if (sql.includes("FROM plaid_items")) return { rows: items };
      return { rows: [] };
    },
  };
  return { db, calls };
}
const okFetch = (async (_u: any, init: any) => {
  const b = JSON.parse(init.body);
  assert.equal(b.access_token, "tok-ok");
  assert.deepEqual(b.options, { account_ids: ["a1"] });
  return new Response(JSON.stringify({ accounts: [
    { account_id: "a1", name: "Chk", balances: { current: 100.5, available: null, limit: null, iso_currency_code: "USD" } },
  ] }), { status: 200 });
}) as typeof fetch;
{
  const { db, calls } = fakeDb([{ item_id: "i1", access_token_enc: encryptToken("tok-ok", KEY), account_ids: ["a1"] }]);
  const s = await run(db, creds, KEY, okFetch);
  assert.deepEqual(s, { items: 1, accounts: 1, errors: {} });
  const ins = calls.find((c) => c.sql.includes("INSERT INTO bank_balances"))!;
  assert.equal(ins.params![8], 10050);
  assert.equal(ins.params![9], null);
  assert.equal(ins.params![10], null);
  assert.ok(calls.some((c) => c.sql.includes("last_read_at = now(), last_error = NULL")));
}
{
  const errFetch = (async () => new Response(JSON.stringify({ error_code: "ITEM_LOGIN_REQUIRED" }), { status: 400 })) as typeof fetch;
  const { db, calls } = fakeDb([{ item_id: "i2", access_token_enc: encryptToken("tok", KEY), account_ids: null }]);
  const s = await run(db, creds, KEY, errFetch);
  assert.deepEqual(s, { items: 0, accounts: 0, errors: { ITEM_LOGIN_REQUIRED: 1 } });
  assert.equal(calls.some((c) => c.sql.includes("INSERT INTO bank_balances")), false);
  const upd = calls.find((c) => c.sql.includes("SET last_error = $2"))!;
  assert.deepEqual(upd.params, ["i2", "ITEM_LOGIN_REQUIRED"]);
}
{
  // missing tables
  const db: Db = { async query() { return { rows: [{ a: null, b: null }] }; } };
  await assert.rejects(run(db, creds, KEY, okFetch), /missing/);
}
assert.ok(new PlaidError("X", 1) instanceof Error);
console.log("verify-plaid: ok");
