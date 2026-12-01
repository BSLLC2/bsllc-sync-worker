#!/usr/bin/env tsx
import { providerLocationName } from "./research-location.js";
import "dotenv/config";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { runDashboardSync, type SyncEntry } from "./emit.js";
import { credsFromEnv, serpRanks, type SerpTask, type SerpResult } from "./dataforseo.js";
import { serpTableExists, writeSerpCapture } from "./serp-results.js";
import { blindCheck, redLinesFor } from "./rank-check-health.js";

/**
 * Weekly SEO rank tracking via DataForSEO's SERP API. Reads each client's
 * keyword list (seo_targets) + tracked domain (clients.seo_domain) straight from
 * Postgres, looks up the domain's organic position for every keyword, and writes
 * aggregate metrics back through the dashboard sync contract (source 'seo').
 *
 * Replaces routine SEMrush position-tracking (which was burning metered API
 * units). National vs local is just the location on each keyword.
 *
 *   npm run import-seo            (live)
 *   npm run import-seo -- --dry-run
 *   npm run import-seo -- --client=some-slug   (limit to one client)
 */

const slugify = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
const chunk = <T>(arr: T[], n: number): T[][] => {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n));
  return out;
};

interface ClientRow { id: string; name: string; seo_domain: string | null; seo_location: string | null; }
interface TargetRow { id: string; keyword: string; scope: string; location_name: string | null; device: string | null; report_status: string; }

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

  const c = new pg.Client({ connectionString: databaseUrl });
  await c.connect();
  const syncs: SyncEntry[] = [];
  const redLines: string[] = [];
  try {
    // The ranking address is kept only where the app's schema has the column
    // (v240). The weekly rank pull must never fail because a deploy order was
    // wrong, so the older INSERT is the fallback and the run says which it used.
    const hasRankingUrl = (await c.query(
      `SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'seo_rank_history' AND column_name = 'ranking_url'`,
    )).rowCount === 1;
    if (!hasRankingUrl) console.log("· seo_rank_history has no ranking_url column yet; positions are kept without the address");
    // How the check was made (v256): the place asked about and how many organic
    // results came back. Kept only where both columns exist, so a deploy order that
    // is wrong costs the detail and never the position.
    const hasCheckDetail = (await c.query(
      `SELECT count(*)::int AS n FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'seo_rank_history' AND column_name IN ('location_name', 'items_returned')`,
    )).rows[0]?.n === 2;
    if (!hasCheckDetail) console.log("· seo_rank_history has no location_name / items_returned columns yet; checks are kept without how they were made");
    const hasSerpTable = await serpTableExists(c);
    if (!hasSerpTable) console.log("· seo_serp_results does not exist yet; the top results are not kept");
    const clients = (await c.query<ClientRow>(
      `SELECT id, name, seo_domain, seo_location FROM clients WHERE seo_domain IS NOT NULL AND btrim(seo_domain) <> '' AND status <> 'churned' AND coalesce(is_internal, false) = false`,
    )).rows;

    // A client with tracked keywords and no website is never pulled, and used to
    // be skipped without a word. Name each one so the run log says what is
    // missing and where to add it (the client's SEO tab, "Domain to track").
    const noSite = (await c.query<{ id: string; name: string; n: number }>(
      `SELECT c.id, c.name, count(t.id)::int AS n
         FROM clients c JOIN seo_targets t ON t.client_id = c.id AND t.active = true
        WHERE (c.seo_domain IS NULL OR btrim(c.seo_domain) = '') AND c.status <> 'churned'
        GROUP BY c.id, c.name ORDER BY c.name`,
    )).rows;
    for (const x of noSite) {
      if (onlyClient && slugify(x.name) !== onlyClient && x.id !== onlyClient) continue;
      console.log(`! ${slugify(x.name)}: ${x.n} active keywords but NO WEBSITE recorded, so no positions can be pulled. Add the website on the client's SEO tab.`);
    }

    for (const client of clients) {
      const slug = slugify(client.name);
      if (onlyClient && slug !== onlyClient && client.id !== onlyClient) continue;
      const domain = (client.seo_domain || "").trim().replace(/^https?:\/\//, "").replace(/\/.*$/, "");
      // Pull EVERY active target (core + baseline) — baseline keywords (e.g.
      // pre-launch service terms) still get tracked weekly to build history,
      // they just don't count toward the aggregate metrics below until
      // promoted to 'core'.
      const targets = (await c.query<TargetRow>(
        `SELECT id, keyword, scope, location_name, device, report_status FROM seo_targets WHERE client_id = $1 AND active = true`,
        [client.id],
      )).rows;
      if (!targets.length) { console.log(`· ${slug}: no active keywords, skipping`); continue; }

      // The provider takes one spelling of a place only ("Cincinnati,Ohio,United States"). "Cincinnati, OH" and
      // form example text are rejected, so a place is sent in the provider's form or, where it cannot be read, not at all.
      const sendable = (raw: string | null | undefined): string | null => {
        const v = (raw ?? "").trim();
        if (!v || /(^|,)\s*(city|state|town)\s*(,|$)/i.test(v)) return null;
        return providerLocationName(v);
      };
      const defaultLoc = sendable(client.seo_location) ?? "United States";
      const tasks: SerpTask[] = targets.map((t) => ({
        keyword: t.keyword,
        locationName: t.scope === "local" ? (sendable(t.location_name) ?? defaultLoc) : defaultLoc,
        device: (t.device === "mobile" ? "mobile" : "desktop"),
      }));

      const results: SerpResult[] = [];
      let hardError: string | null = null;
      for (const batch of chunk(tasks, 100)) {
        try {
          results.push(...(await serpRanks(creds, domain, batch)));
        } catch (e) {
          hardError = e instanceof Error ? e.message : String(e);
          break;
        }
      }

      const now = new Date();
      const periodStart = new Date(now.getTime() - 7 * 86_400_000);
      const base = {
        client_id: slug,
        source: "seo" as const,
        period_start: periodStart.toISOString(),
        period_end: now.toISOString(),
      };

      // Persist the raw per-keyword ranks (append-only) — additive to the
      // aggregate metric_snapshot writes below, never a replacement. serpRanks
      // returns one result per task in order, so results[i] aligns by index with
      // the source target (tasks were built as targets.map, same order).
      if (!dryRun && results.length) {
        for (let i = 0; i < results.length; i++) {
          const r = results[i];
          if (!r) continue;
          const tgt = targets[i];
          if (hasRankingUrl && hasCheckDetail) {
            await c.query(
              `INSERT INTO seo_rank_history
                 (id, seo_target_id, client_id, keyword, rank, ai_overview, device, scope, error, captured_at, ranking_url, location_name, items_returned)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
              [randomUUID(), tgt?.id ?? null, client.id, r.keyword, r.rank, r.aiOverview, tgt?.device ?? null, tgt?.scope ?? null, r.error, now, r.rank != null ? (r.url ?? null) : null,
                tasks[i]?.locationName ?? null, r.error ? null : (r.itemsReturned ?? null)],
            );
          } else if (hasRankingUrl) {
            await c.query(
              `INSERT INTO seo_rank_history
                 (id, seo_target_id, client_id, keyword, rank, ai_overview, device, scope, error, captured_at, ranking_url)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
              [randomUUID(), tgt?.id ?? null, client.id, r.keyword, r.rank, r.aiOverview, tgt?.device ?? null, tgt?.scope ?? null, r.error, now, r.rank != null ? (r.url ?? null) : null],
            );
          } else {
            await c.query(
              `INSERT INTO seo_rank_history
                 (id, seo_target_id, client_id, keyword, rank, ai_overview, device, scope, error, captured_at)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
              [randomUUID(), tgt?.id ?? null, client.id, r.keyword, r.rank, r.aiOverview, tgt?.device ?? null, tgt?.scope ?? null, r.error, now],
            );
          }
        }
        // The organic results the same response carried, kept for the dashboard's
        // "who ranks above this page". No extra provider call; a failed check keeps none.
        if (hasSerpTable) {
          let kept = 0;
          for (let i = 0; i < results.length; i++) {
            const r = results[i];
            if (!r || r.error || !r.organic?.length) continue;
            kept += await writeSerpCapture(c, { clientId: client.id, targetId: targets[i]?.id ?? null, keyword: r.keyword, device: targets[i]?.device ?? "desktop", capturedAt: now, organic: r.organic });
          }
          console.log(`  kept ${kept} top results for ${slug}`);
        }
        console.log(`  persisted ${results.length} keyword ranks for ${slug}`);
      }

      if (hardError && results.length === 0) {
        syncs.push({ ...base, data_state: "error", error_message: hardError.slice(0, 300), metrics: {} });
        console.log(`✗ ${slug}: SERP call failed — ${hardError.slice(0, 120)}`);
        continue;
      }

      // Aggregate metrics (health score / client report headline) only count
      // 'core' targets. 'baseline' keywords (e.g. terms for a service that
      // hasn't launched yet) still got a rank pulled and persisted above —
      // they just don't move the reported numbers until promoted to 'core'.
      // results[i] aligns with targets[i] (same order the tasks were built).
      const coreResults = results.filter((_, i) => targets[i]?.report_status !== "baseline");
      const skippedBaseline = results.length - coreResults.length;

      // A check can finish and still have read nothing. Say so in the log, on the sync and on the job's heartbeat, so it is never a green week.
      redLines.push(...redLinesFor(slug, results));
      const blind = blindCheck(domain, results);
      // Not found in any answered search is a finding (a measured 0 of N), never a failed job: the reads completed. Only failed reads turn the run red.
      if (blind) console.log(`! finding ${slug}: ${blind}`);

      const tracked = coreResults.length;
      const ranked = coreResults.filter((r) => r.rank != null);
      const okErrors = coreResults.filter((r) => r.error).length;
      if (tracked === 0) { syncs.push({ ...base, data_state: "no_data", error_message: null, metrics: {} }); continue; }

      const avgPos = ranked.length ? ranked.reduce((s, r) => s + (r.rank as number), 0) / ranked.length : null;
      const top3 = ranked.filter((r) => (r.rank as number) <= 3).length;
      const top10 = ranked.filter((r) => (r.rank as number) <= 10).length;
      // Visibility: mean over ALL tracked of max(0,(101-rank))/100 (unranked = 0). 0..1.
      const visibility = coreResults.reduce((s, r) => s + (r.rank != null ? Math.max(0, 101 - (r.rank as number)) / 100 : 0), 0) / tracked;
      const aiOverview = coreResults.filter((r) => r.aiOverview).length;

      syncs.push({
        ...base,
        data_state: "live",
        error_message: (okErrors ? `${okErrors}/${tracked} keyword(s) errored` : null),
        metrics: {
          "seo.keywords_tracked": tracked,
          "seo.keywords_ranked": ranked.length,
          "seo.avg_position": avgPos,
          "seo.top3_share": top3 / tracked,
          "seo.top10_share": top10 / tracked,
          "seo.visibility": visibility,
          "seo.ai_overview_share": aiOverview / tracked,
        },
      });
      console.log(
        `✓ ${slug}: ${ranked.length}/${tracked} ranked · avg pos ${avgPos ? avgPos.toFixed(1) : "—"} · top10 ${top10}/${tracked}` +
          (skippedBaseline ? ` (+${skippedBaseline} baseline, tracked but not reported)` : ""),
      );
    }
  } finally {
    await c.end();
  }

  if (!syncs.length) { console.log("No clients with SEO targets — nothing to sync."); return; }
  const code = runDashboardSync({ dashboardDir, databaseUrl }, syncs, { dryRun });
  // The positions are kept either way. The run itself is red only when a client's checks mostly failed to read; a site found in none of its searches is a saved 0, not a failure, so the heartbeat says so.
  if (redLines.length) { console.error(`Position checks need a look:\n${redLines.join("\n")}`); process.exit(code || 1); }
  process.exit(code);
}

main().catch((e) => { console.error(e instanceof Error ? e.message : e); process.exit(1); });
