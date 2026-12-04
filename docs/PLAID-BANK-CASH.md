# Real bank cash from Chase via Plaid (R153, owner 2026-12-04)

Owner: "I want the real cash." QuickBooks' posted balance leaves out bank lines still under For review, and
Intuit's API cannot read the bank-feed balance. Typing a balance by hand is rejected. So the OS reads Chase
directly through Plaid, read-only, balances only. Owner signed off on Plaid as a new outside source on
2026-12-04 (CLAUDE.md §3: the worker reads it; the app only creates the Link token, exchanges the token at
link time and removes the item on disconnect).

## Safety rules
- Balances only. Never request Plaid `auth` (account and routing numbers), never payments or transfers.
- Only the accounts the owner picks in the Chase window.
- Plaid's access token is stored encrypted (below). Plaid keys and the encryption key live only in Vercel env
  and the worker's GitHub secrets. Never in code, logs, chat or the database in clear.
- Exec-only routes and screens. Disconnect removes the item at Plaid and marks it revoked here.
- The owner can also revoke from Chase: Security, connected apps.

## Secrets (owner sets, both places unless noted)
`PLAID_CLIENT_ID`, `PLAID_SECRET`, `PLAID_ENV` (`production` or `sandbox`), `PLAID_TOKEN_KEY` (32 random bytes,
base64; `openssl rand -base64 32`). Vercel app project and worker repo secrets.

## Tables (app owns the DDL in `ensureSchema()`; worker writes with raw SQL)
```sql
CREATE TABLE IF NOT EXISTS plaid_items (
  item_id text PRIMARY KEY,
  institution_id text,
  institution_name text,
  access_token_enc text NOT NULL,          -- v1 format below
  account_ids jsonb,                       -- the accounts picked in Link; null = all on the item
  linked_by text,
  linked_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz,
  last_error text,                         -- Plaid error_code, e.g. ITEM_LOGIN_REQUIRED
  last_error_at timestamptz,
  last_read_at timestamptz
);
CREATE TABLE IF NOT EXISTS bank_balances (
  account_id text NOT NULL,
  item_id text NOT NULL,
  read_at timestamptz NOT NULL,
  name text, official_name text, mask text,
  type text, subtype text,                 -- Plaid: depository/checking, depository/savings, credit/credit card, loan/line of credit
  current_cents bigint,                    -- null when Plaid returns null; never 0 for unknown
  available_cents bigint,
  limit_cents bigint,
  iso_currency text,
  PRIMARY KEY (account_id, read_at)
);
CREATE INDEX IF NOT EXISTS idx_bank_balances_latest ON bank_balances (account_id, read_at DESC);
```

## Token encryption (identical in both repos; each has a pure test with the vector below)
AES-256-GCM, key = base64-decoded `PLAID_TOKEN_KEY` (must be 32 bytes, else refuse), random 12-byte IV.
Stored as `v1:<iv base64>:<auth tag base64>:<ciphertext base64>`.
Test vector: key = base64 of 32 bytes 0x01..0x20; iv = 12 bytes 0x00; plaintext `access-sandbox-test`. Each
repo's test asserts encrypt-with-that-iv then decrypt round-trips, and that the other repo's encoded string
(paste it into both tests once computed) decrypts to the plaintext.

Computed v1 string for the vector (worker, 2026-12-04):
```
v1:AAAAAAAAAAAAAAAA:W5uui/5QkduEKbJsG9JbWg==:pxq4fM4mOJZ+RIBuGEiHjq4E/Q==
```

## Flow
1. App, Financials > Set up: "Connect Chase" (exec). `POST /api/financials/bank/link-token` creates a Link
   token (least-sensitive product that allows `/accounts/balance/get`, never `auth`; document the choice).
   Plaid Link JS loads from `https://cdn.plaid.com/link/v2/stable/link-initialize.js`.
2. `POST /api/financials/bank/exchange` `{ public_token, institution, account_ids }`: exchange, encrypt, upsert
   `plaid_items`. No balance read here.
3. Worker `import-plaid-balances` (workflow every 3 hours 11:00-23:00 UTC weekdays, plus manual run): for each
   item with `revoked_at IS NULL`, decrypt, `POST /accounts/balance/get` (filtered to `account_ids`), insert
   one `bank_balances` row per account with `read_at = now()`, set `last_read_at`. On a Plaid error, write
   `last_error`/`last_error_at`, insert nothing for that item, and keep going.
4. `POST /api/financials/bank/disconnect` `{ item_id }`: `/item/remove`, set `revoked_at`.

## How the app uses it
- Cash today: the latest bank read is the anchor (source `bank`), summing depository accounts. Credit and loan
  accounts are owed, never cash. QuickBooks' posted figure sits beside it with the gap. With no bank read, the
  anchor is QuickBooks' posted balance, labelled posted, with one action: Connect Chase.
- A read older than 2 days still leads but says when Chase was last read. `last_error` = ITEM_LOGIN_REQUIRED
  shows "Chase needs you to reconnect" with the Connect button (Link update mode).
- The typed bank balance is retired: no Set up field, no "Today's cash balance" ask, no owner to-do.
- Cash by account (R131 card): Chase accounts first ("from Chase, <time>"), QuickBooks posted below.
