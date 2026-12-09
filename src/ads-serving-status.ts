#!/usr/bin/env tsx
import "dotenv/config";
import pg from "pg";
import { GoogleAdsApi } from "google-ads-api";
import { loadConfig, digitsOnly } from "./config.js";
import { openCustomer } from "./apply-ads-changes.js";
import { mappedAccounts } from "./ads/store.js";
import { emitJobSummary, formatJobSummary } from "./ads-operability.js";
import {
  GAQL_BY_PART, MAX_ROWS, NO_ACCOUNTS_NOTE, PARTS, PLATFORM, buildServingRows, ensureServingTables, recordServingFailure, storeServingRows,
  type ServingPart,
} from "./ads/serving-status.js";

/**
 * Why each campaign, asset group, asset, ad and keyword is or is not serving
 * (status, primary status and its reasons, policy approval). READ-ONLY: every
 * query is a SELECT; nothing is written to any ad platform. Reasoning in
 * src/ads/serving-status.ts. Churned clients are not mapped (mappedAccounts).
 *
 *   npm run ads-serving-status
 *   npm run ads-serving-status -- --client=slug     (one account; stamps no book-wide heartbeat)
 *   npm run ads-serving-status -- --dry-run         (read and print, write nothing)
 */
function arg(name: string): string | undefined {
  const p = `--${name}=`;
  const hit = process.argv.slice(2).find((a) => a.startsWith(p));
  return hit ? hit.slice(p.length) : undefined;
}
const hasFlag = (name: string) => process.argv.slice(2).includes(`--${name}`);

/** Google's client throws plain objects ({ errors: [{ message }] }), which String() turns into "[object Object]". */
function describeError(e: unknown): string {
  if (e instanceof Error && e.message) return e.message;
  const o = e as { message?: unknown; errors?: Array<{ message?: unknown }> } | null;
  const m = o?.errors?.[0]?.message ?? o?.message;
  if (m) return String(m);
  try { return JSON.stringify(o).slice(0, 300); } catch { return String(e); }
}

async function main() {
  const cfg = loadConfig();
  const onlyClient = arg("client") ?? "";
  const dryRun = hasFlag("dry-run");
  const readOn = new Date().toISOString().slice(0, 10);
  const api = new GoogleAdsApi({ client_id: cfg.clientId, client_secret: cfg.clientSecret, developer_token: cfg.developerToken });

  const c = new pg.Client({ connectionString: cfg.databaseUrl });
  await c.connect();
  try {
    if (!dryRun) await ensureServingTables(c);
    const targets = await mappedAccounts(c, PLATFORM, onlyClient || undefined);
    if (!targets.length) {
      console.log(`No mapped ${PLATFORM} accounts${onlyClient ? ` for ${onlyClient}` : ""}.`);
      emitJobSummary(formatJobSummary({ accounts: 0, read: 0, rows: 0, failed: 0 }, NO_ACCOUNTS_NOTE));
      return;
    }
    console.log(`Ads serving status · ${targets.length} account(s) · ${readOn}`);
    console.log("READ-ONLY — every query is a SELECT. Nothing is written to any ad account.\n");

    let read = 0, totalRows = 0, failedParts = 0;
    const problems: string[] = [];

    for (const t of targets) {
      const accountId = digitsOnly(t.accountId);
      let customer: any;
      try {
        customer = await openCustomer(api, cfg, accountId);
      } catch (e) {
        const msg = describeError(e);
        failedParts += PARTS.length;
        problems.push(`${t.clientName} failed: ${msg.slice(0, 200)}`);
        console.log(`  ⚠ ${t.clientName}: ${msg.slice(0, 200)}`);
        if (!dryRun) for (const p of PARTS) await recordServingFailure(c, t.clientId, accountId, p, readOn, msg).catch(() => {});
        continue;
      }
      let okParts = 0;
      const counts: string[] = [];
      for (const part of PARTS as readonly ServingPart[]) {
        try {
          const raw: any[] = await customer.query(GAQL_BY_PART[part]);
          const list = Array.isArray(raw) ? raw : [];
          if (list.length >= MAX_ROWS) throw new Error(`the ${part} read came back at the ${MAX_ROWS}-row ceiling, so it cannot be called complete and nothing was written`);
          const rows = buildServingRows(part, list);
          okParts += 1;
          totalRows += rows.length;
          counts.push(`${part} ${rows.length}`);
          if (!dryRun) await storeServingRows(c, t.clientId, accountId, part, rows, readOn);
        } catch (e) {
          failedParts += 1;
          const msg = describeError(e);
          problems.push(`${t.clientName} ${part} failed: ${msg.slice(0, 200)}`);
          console.log(`  ⚠ ${t.clientName} (${part}): ${msg.slice(0, 200)}`);
          if (!dryRun) await recordServingFailure(c, t.clientId, accountId, part, readOn, msg).catch(() => {});
        }
      }
      console.log(`  ${t.clientName}: ${counts.join(", ") || "nothing read"}${dryRun ? " (dry run, nothing written)" : ""}`);
      if (okParts > 0) read += 1;
    }

    console.log(`\n${"─".repeat(72)}`);
    console.log(`${read}/${targets.length} account(s) read · ${totalRows} row(s)${failedParts ? ` · ${failedParts} part(s) failed` : ""}`);
    for (const p of problems) console.log(`  · ${p}`);
    if (dryRun) { console.log("\nDry run complete — nothing written."); return; }

    emitJobSummary(formatJobSummary(
      { accounts: targets.length, read, rows: totalRows, failed: failedParts },
      read === 0 ? "no account could be read — no serving status was captured for any client today" : `${read}/${targets.length} account(s) read, ${totalRows} rows`,
    ));
    if (read === 0) process.exitCode = 1;
  } finally {
    await c.end();
  }
}

main().catch((e) => { console.error(e instanceof Error ? e.message : e); process.exit(1); });
