#!/usr/bin/env tsx
import { mapLimit } from "./map-limit.js";
import "dotenv/config";
import pg from "pg";
import { randomUUID } from "node:crypto";
import { runDashboardSync, type SyncEntry } from "./emit.js";
import { credsFromEnv, aeoCheck, AEO_PROVIDERS, type AeoResult } from "./dataforseo.js";
import { summarizeAeo, excludeChurned } from "./aeo-summary.js";

/**
 * Weekly AEO (Answer Engine Optimization) visibility tracking via DataForSEO's
 * AI Optimization API. For each client's tracked prompts (aeo_prompts), asks each
 * configured AI engine the prompt and records whether the brand is mentioned and
 * whether its domain is cited — then writes aggregate metrics through the sync
 * contract (source 'aeo'). This is the "are we showing up in ChatGPT / AI
 * Overviews / Perplexity / Gemini?" signal for the client report + health score.
 *
 *   npm run import-aeo            (live)
 *   npm run import-aeo -- --dry-run
 *   npm run import-aeo -- --client=some-slug
 *
 * Providers default to chatgpt,gemini,perplexity; override with AEO_PROVIDERS
 * (comma-separated). Cost scales with prompts × providers, so keep prompt lists
 * tight and cadence weekly.
 */

/** Same normalisation as the app's promptKey (shared/aeo-answers.ts). */
const promptKey = (text: string): string => String(text ?? "").toLowerCase().replace(/\s+/g, " ").trim();

const slugify = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

interface ClientRow { id: string; name: string; brand_name: string | null; seo_domain: string | null; status: string | null; }

function req(name: string): string {
  const v = process.env[name];
  if (!v || !v.trim()) throw new Error(`Missing required env var ${name}.`);
  return v.trim();
}

async function main() {
  const argv = process.argv.slice(2);
  const dryRun = argv.includes("--dry-run");
  const onlyClient = (argv.find((a) => a.startsWith("--client="))?.slice(9) || "").trim();
  const dashboardDir = req("DASHBOARD_DIR");
  const databaseUrl = req("DATABASE_URL");
  const creds = credsFromEnv();

  const providers = (process.env.AEO_PROVIDERS || "chatgpt,gemini,perplexity")
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean)
    .filter((p) => AEO_PROVIDERS[p]);
  if (!providers.length) throw new Error("No valid AEO providers configured.");

  // The provider calls below take minutes. A database connection held open across them is dropped by the host
  // ("Connection terminated unexpectedly", 2026-12-15, the whole run lost), so everything is read first and the connection closed.
  const c = new pg.Client({ connectionString: databaseUrl });
  c.on("error", (e) => console.error(`database connection error (ignored, nothing is read from it after the first step): ${e.message}`));
  await c.connect();
  const syncs: SyncEntry[] = [];
  const work: Array<{ client: ClientRow; prompts: Array<{ id: string; prompt: string }> }> = [];
  try {
    const clients = (await c.query<ClientRow>(
      `SELECT id, name, brand_name, seo_domain, status FROM clients`,
    )).rows;

    // A churned client is never read. If the client list cannot be read the query throws and nothing runs.
    const { toRead, skipped } = excludeChurned(clients);
    for (const k of skipped) console.log(`Skipping ${k.name}: the account is churned.`);
    for (const client of toRead) {
      const slug = slugify(client.name);
      if (onlyClient && slug !== onlyClient && client.id !== onlyClient) continue;
      const prompts = (await c.query<{ id: string; prompt: string }>(
        `SELECT id, prompt FROM aeo_prompts WHERE client_id = $1 AND active = true`,
        [client.id],
      )).rows;
      if (prompts.length) work.push({ client, prompts });
    }
  } finally {
    await c.end().catch(() => {});
  }
  {
    for (const { client, prompts } of work) {
      const slug = slugify(client.name);

      const brand = (client.brand_name?.trim() || client.name).trim();
      const domain = client.seo_domain?.trim() ? client.seo_domain.trim().replace(/^https?:\/\//, "").replace(/\/.*$/, "") : null;

      // For each prompt, ask every provider. A failed call is NOT "brand not named": it is left out of
      // every rate (see summarizeAeo) and reported as unchecked.
      const perPrompt: AeoResult[][] = [];
      const checkedAt = new Date();
      const toStore: Array<{ promptId: string; prompt: string; r: AeoResult }> = [];
      // Five questions at a time (R186): each engine call is a long wait, and one
      // question at a time billed that wait end to end.
      const answered = await mapLimit(prompts, 5, async ({ prompt }) => Promise.all(providers.map((p) => aeoCheck(creds, p, prompt, brand, domain))));
      answered.forEach((results, i) => {
        const { id: promptId, prompt } = prompts[i]!;
        perPrompt.push(results);
        for (const r of results) toStore.push({ promptId, prompt, r });
      });
      const sum = summarizeAeo(providers, perPrompt);
      const { errors, calls, mentionedPrompts, citedPrompts } = sum;

      // The app's per-question answers read aeo_prompt_results, not the metric snapshot. Written on a short
      // connection after the provider calls, so none is held open across them.
      if (!dryRun && toStore.length) {
        const w = new pg.Client({ connectionString: databaseUrl });
        w.on("error", () => {});
        try {
          await w.connect();
          for (const { promptId, prompt, r } of toStore) {
            await w.query(
              `INSERT INTO aeo_prompt_results (id, client_id, prompt_id, prompt_key, provider, checked_at, mentioned, cited, cited_url, error)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
               ON CONFLICT (client_id, prompt_key, provider, checked_at) DO NOTHING`,
              [randomUUID(), client.id, promptId, promptKey(prompt), r.provider, checkedAt,
               r.error ? null : r.mentioned, r.error ? null : r.cited, r.error ? null : (r.citedUrl ?? null), r.error ? r.error.slice(0, 300) : null],
            );
          }
          console.log(`  stored ${toStore.length} per-question results for ${slug}`);
        } catch (e) {
          console.error(`  could not store per-question results for ${slug}: ${e instanceof Error ? e.message : String(e)}`);
        } finally { await w.end().catch(() => {}); }
      }

      const now = new Date();
      const periodStart = new Date(now.getTime() - 7 * 86_400_000);
      const base = {
        client_id: slug,
        source: "aeo" as const,
        period_start: periodStart.toISOString(),
        period_end: now.toISOString(),
      };

      const total = prompts.length;
      if (sum.checkedPrompts === 0) {
        const why = perPrompt.flat().find((r) => r.error)?.error ?? "no answers";
        syncs.push({ ...base, data_state: "error", error_message: `could not read: all ${calls} AI-engine calls failed (${String(why).slice(0, 120)})`, metrics: {} });
        console.log(`✗ ${slug}: all ${calls} AEO calls errored`);
        continue;
      }

      syncs.push({
        ...base,
        data_state: "live",
        error_message: errors ? `${errors}/${calls} engine call(s) could not be read; those are not counted as "not named"` : null,
        metrics: sum.metrics,
      });
      console.log(`✓ ${slug}: mentioned in ${mentionedPrompts}/${sum.checkedPrompts} prompts · cited ${citedPrompts}/${sum.checkedPrompts} (checked ${sum.checkedPrompts}/${total}, ${errors} failed) · providers ${providers.join(",")}`);
    }
  }

  if (!syncs.length) { console.log("No clients with AEO prompts — nothing to sync."); return; }
  const code = runDashboardSync({ dashboardDir, databaseUrl }, syncs, { dryRun });
  process.exit(code);
}

main().catch((e) => { console.error(e instanceof Error ? e.message : e); process.exit(1); });
