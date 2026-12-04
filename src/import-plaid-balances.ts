#!/usr/bin/env tsx
import "dotenv/config";
import { pathToFileURL } from "node:url";
import pg from "pg";
import { decryptToken } from "./plaid-token.js";
import { getBalances, PlaidError, type PlaidCreds } from "./plaid.js";

/**
 * Reads Chase balances through Plaid (docs/PLAID-BANK-CASH.md). Balances only.
 * The app's ensureSchema owns the tables; this never creates them.
 */
export type Db = { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> };

/** Dollars (float) to integer cents. Null/undefined/non-finite stay null, never 0. */
export function toCents(v: number | null | undefined): number | null {
  if (v === null || v === undefined || typeof v !== "number" || !Number.isFinite(v)) return null;
  return Math.round(v * 100);
}

export type Summary = { items: number; accounts: number; errors: Record<string, number> };

export async function run(db: Db, creds: PlaidCreds, tokenKey: string | undefined, fetchFn: typeof fetch = fetch): Promise<Summary> {
  const have = await db.query(`SELECT to_regclass('plaid_items') AS a, to_regclass('bank_balances') AS b`);
  if (!have.rows[0]?.a || !have.rows[0]?.b) {
    throw new Error("plaid_items / bank_balances are missing. Deploy the app (ensureSchema creates them) and run again.");
  }
  const items = await db.query(`SELECT item_id, access_token_enc, account_ids FROM plaid_items WHERE revoked_at IS NULL`);
  const out: Summary = { items: 0, accounts: 0, errors: {} };
  const fail = async (itemId: string, code: string) => {
    out.errors[code] = (out.errors[code] ?? 0) + 1;
    await db.query(`UPDATE plaid_items SET last_error = $2, last_error_at = now() WHERE item_id = $1`, [itemId, code]);
  };
  for (const it of items.rows) {
    let accounts;
    try {
      const token = decryptToken(String(it.access_token_enc), tokenKey);
      const ids = Array.isArray(it.account_ids) && it.account_ids.length ? (it.account_ids as string[]) : null;
      accounts = await getBalances(creds, token, ids, fetchFn);
    } catch (e) {
      await fail(it.item_id, e instanceof PlaidError ? e.code : "TOKEN_DECRYPT_FAILED");
      continue;
    }
    const readAt = new Date().toISOString();
    for (const a of accounts) {
      const b = a.balances ?? {};
      await db.query(
        `INSERT INTO bank_balances (account_id, item_id, read_at, name, official_name, mask, type, subtype, current_cents, available_cents, limit_cents, iso_currency)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT (account_id, read_at) DO NOTHING`,
        [a.account_id, it.item_id, readAt, a.name ?? null, a.official_name ?? null, a.mask ?? null, a.type ?? null, a.subtype ?? null,
          toCents(b.current), toCents(b.available), toCents(b.limit), b.iso_currency_code ?? null],
      );
      out.accounts++;
    }
    await db.query(`UPDATE plaid_items SET last_read_at = now(), last_error = NULL, last_error_at = NULL WHERE item_id = $1`, [it.item_id]);
    out.items++;
  }
  return out;
}

function env(n: string): string { const v = process.env[n]; if (!v?.trim()) throw new Error(`Missing ${n}`); return v.trim(); }

async function main() {
  // Until the owner adds the Plaid keys, the job says so and stops cleanly rather than failing every run.
  const missing = ["PLAID_CLIENT_ID", "PLAID_SECRET", "PLAID_ENV", "PLAID_TOKEN_KEY"].filter((n) => !process.env[n]?.trim());
  if (missing.length) { console.log(`import-plaid-balances: Plaid is not set up yet (missing ${missing.join(", ")}). Nothing read.`); return; }
  const creds: PlaidCreds = { clientId: env("PLAID_CLIENT_ID"), secret: env("PLAID_SECRET"), env: env("PLAID_ENV") };
  const c = new pg.Client({ connectionString: env("DATABASE_URL") });
  await c.connect();
  try {
    const s = await run(c, creds, env("PLAID_TOKEN_KEY"));
    const errs = Object.entries(s.errors).map(([k, n]) => `${k}=${n}`).join(", ") || "none";
    console.log(`import-plaid-balances: ${s.items} item(s) read, ${s.accounts} account(s), errors: ${errs}`);
  } finally { await c.end(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => { console.error(`import-plaid-balances failed: ${e instanceof Error ? e.message : "error"}`); process.exit(1); });
}
