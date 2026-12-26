#!/usr/bin/env tsx
import "dotenv/config";
import pg from "pg";
import { GoogleAdsApi } from "google-ads-api";
import { loadConfig, digitsOnly } from "./config.js";
import { stageOne, stageTwo } from "./ads/ops/live-check.js";

/**
 * Proves whether this token can WRITE to each mapped account — without writing.
 *
 * verify-all.ts runs `SELECT customer.id`, which only proves read access; a
 * read-only manager link or a Read-only MCC user passes it cleanly and then
 * fails on the first mutate. Google validates permissions on a mutate submitted
 * with validate_only, then returns without applying anything, so this submits a
 * no-op campaign update (setting each campaign's name to the name it already
 * has) and reports what came back.
 *
 *   npm run verify-ads-write -- --client=ohio-community-health
 *
 * Stage 1 of the live check also runs here: one validate-only request per
 * operation on every account that is not churned (ads/ops/live-check.ts).
 * `--stage=2 --client=<one>` makes and undoes real changes. It is run by the
 * lead only, after the release is authorized, with ADS_LIVE_CHECK_STAGE2=yes.
 */

const slugify = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

async function main() {
  const argv = process.argv.slice(2);
  const onlyClient = (argv.find((a) => a.startsWith("--client="))?.slice(9) || "").trim();
  const stageTwoAsked = argv.includes("--stage=2");
  if (stageTwoAsked && !onlyClient) throw new Error("Stage 2 runs on one client at a time: add --client=.");
  const cfg = loadConfig();
  const api = new GoogleAdsApi({ client_id: cfg.clientId, client_secret: cfg.clientSecret, developer_token: cfg.developerToken });

  const pgc = new pg.Client({ connectionString: cfg.databaseUrl });
  await pgc.connect();
  try {
    const { rows } = await pgc.query<{ id: string; name: string; status: string | null; external_id: string }>(
      `SELECT c.id, c.name, c.status, cm.external_id FROM clients c
         JOIN connector_mappings cm ON cm.client_id = c.id AND cm.source='google_ads' AND cm.enabled = true
        WHERE cm.external_id IS NOT NULL AND btrim(cm.external_id) <> '' ORDER BY c.name`);
    const want = slugify(onlyClient);
    const targets = rows.filter((r) => r.status && r.status !== "churned").filter((r) => !onlyClient || slugify(r.name).startsWith(want) || digitsOnly(r.external_id) === digitsOnly(onlyClient));

    if (stageTwoAsked && targets.length !== 1) throw new Error(`Stage 2 needs exactly one account; ${targets.length} match.`);

    console.log(`\n=== Google Ads WRITE capability (validate_only — nothing is changed) ===\n`);
    for (const t of targets) {
      const cid = digitsOnly(t.external_id);
      let customer: any;
      try {
        customer = api.Customer({ customer_id: cid, login_customer_id: cfg.loginCustomerId, refresh_token: cfg.refreshToken });
        await customer.query(`SELECT customer.id FROM customer LIMIT 1`);
      } catch {
        customer = api.Customer({ customer_id: cid, refresh_token: cfg.refreshToken });
      }

      let campaigns: any[] = [];
      try {
        campaigns = await customer.query(`SELECT campaign.resource_name, campaign.name FROM campaign WHERE campaign.status != 'REMOVED' LIMIT 1`);
      } catch (e: any) {
        console.log(`  ❓ ${t.name} [${cid}]: could not read campaigns — ${(e?.message ?? e).toString().slice(0, 120)}`);
        continue;
      }
      if (!campaigns.length) { console.log(`  ·  ${t.name} [${cid}]: no campaigns to test against`); continue; }

      for (const line of stageTwoAsked
        ? await stageTwo(pgc, customer, { clientId: t.id, accountId: cid }, new Date())
        : await stageOne(customer, new Date())) {
        console.log(`     stage ${stageTwoAsked ? 2 : 1} ${line.op}: ${line.result} (${line.detail})`);
        if (line.result === "failed" || line.result === "not restored") process.exitCode = 1;
      }
      if (stageTwoAsked) continue;

      // No-op: set the name to the name it already has, validate only.
      const c0 = campaigns[0];
      try {
        await customer.campaigns.update(
          [{ resource_name: c0.campaign.resource_name, name: c0.campaign.name }],
          { validate_only: true },
        );
        console.log(`  ✅ ${t.name} [${cid}]: WRITE OK (validated, not applied)`);
      } catch (e: any) {
        const code = e?.errors?.[0]?.error_code ? Object.values(e.errors[0].error_code)[0] : null;
        const msg = e?.errors?.map((x: any) => x.message).join("; ") || e?.message || String(e);
        const denied = /PERMISSION|NOT_ADMIN|USER_PERMISSION_DENIED|READ_ONLY/i.test(`${code} ${msg}`);
        console.log(`  ${denied ? "🚫" : "⚠️ "} ${t.name} [${cid}]: ${denied ? "WRITE DENIED" : "validate failed"} — ${code ? code + ": " : ""}${msg.slice(0, 160)}`);
      }
    }
    console.log("");
  } finally {
    await pgc.end();
  }
}

main().catch((e) => { console.error(e instanceof Error ? e.message : e); process.exit(1); });
