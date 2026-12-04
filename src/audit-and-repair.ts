#!/usr/bin/env tsx
import "dotenv/config";
import { appendFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { deriveJobCadences } from "./job-cadence.js";
import { ADS_JOB_NAMES, adsJobFindings } from "./ads-operability.js";

/**
 * Every weekday morning, before the brief: check every heartbeat and every
 * customer integration behind the dashboards, fix what can be fixed without
 * a person, and file everything else as a task in the "Data readiness"
 * project with the exact instruction — then close that task automatically
 * the morning the condition is gone.
 *
 *   --mode=plan   inspect heartbeats; write `rerun=<jobs>` to $GITHUB_OUTPUT so
 *                 the workflow re-runs only the importers that missed or failed
 *   --mode=apply  auto-fixes + audit findings → tasks (after the re-runs)
 *
 *   npm run audit-and-repair -- --mode=apply --dry-run
 */
const arg = (k: string, d = "") => (process.argv.find((a) => a.startsWith(`--${k}=`))?.slice(k.length + 3) ?? d).trim();
const dryRun = process.argv.includes("--dry-run");
const PROJECT_NAME = "Data readiness";
const INTERNAL_CLIENT = "BS LLC (internal)";
const ASSIGNEE = "Sebastien";
const SA_EMAIL = "bsllc-dashboard-sync@bs-llc-internal-tools.iam.gserviceaccount.com";

// heartbeat job → workflow step key, expected cadence in hours
const DAILY: Record<string, { step: string; hours: number }> = {
  incremental_sync: { step: "ads", hours: 26 },
  import_hubspot_metrics: { step: "hubspot_metrics", hours: 26 },
  import_och: { step: "och", hours: 26 },
  import_ga4: { step: "ga4", hours: 26 },
  import_gsc: { step: "gsc", hours: 26 },
  import_d365: { step: "d365", hours: 26 },
  match_web_leads_to_crm: { step: "crm_match", hours: 26 },
  hubspot_deals: { step: "hubspot_deals", hours: 14 },
  qbo_invoices_sync: { step: "qbo", hours: 26 },
  qbo_financials: { step: "qbo_financials", hours: 26 },
  qbo_depth: { step: "qbo_depth", hours: 26 },
  // R155: Chase balances every 3 hours on weekdays; 75 hours covers Friday 23:00 to Monday 11:00 with a run to spare.
  plaid_balances: { step: "plaid_balances", hours: 75 },
  seo_import: { step: "seo", hours: 8 * 24 },
  aeo_import: { step: "aeo", hours: 8 * 24 },
  domain_authority_import: { step: "authority", hours: 8 * 24 },
};
const SOURCE_LABEL: Record<string, string> = { google_ads: "Google Ads", gsc: "Search Console", ga4: "GA4", hubspot: "HubSpot", d365: "Dynamics 365", square: "Square", seo: "SEO rank tracking", aeo: "AEO", authority: "Domain authority" };
const slugify = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");

type Finding = { key: string; title: string; priority: "P1" | "P2" | "P3"; description: string; status?: "blocked" | "not_started" };

function fixHint(source: string, msg: string | null): string {
  const m = msg ?? "";
  if (source === "gsc" && /403|permission/i.test(m)) return `In Search Console → Settings → Users and permissions, add ${SA_EMAIL} as a Full user. If we are not an Owner, the client adds digital@bsllc.biz as Owner first.`;
  if (source === "ga4" && /403|permission/i.test(m)) return `In GA4 Admin → Property access management, add ${SA_EMAIL} as Viewer.`;
  if (source === "google_ads" && /PERMISSION|authorization|USER_PERMISSION_DENIED/i.test(m)) return "The account is not under the BS LLC manager (MCC) or the shared user lost access — re-link it under MCC 214-171-2409.";
  if (source === "hubspot" && /401|403|expired|invalid/i.test(m)) return "The HubSpot private-app token is invalid or access was removed — ask the client admin to restore the app and rotate the token secret.";
  if (source === "d365" && /403/i.test(m)) return "The service principal's security role in dpg-prod lacks read on Opportunity/Contact — flag to the D365 admin.";
  return "Re-ran this morning and it still fails; open Admin → Connectors for the full error text.";
}

async function main() {
  const mode = arg("mode", "apply");
  const c = new pg.Client({ connectionString: (process.env.DATABASE_URL || "").trim() });
  await c.connect();
  try {
    const beats = new Map((await c.query<{ job: string; ran_at: Date; ok: boolean }>(`SELECT job, ran_at, ok FROM job_heartbeats`)).rows.map((r) => [r.job, r]));
    const now = Date.now();
    const staleJobs = Object.entries(DAILY).filter(([job, cfg]) => {
      const b = beats.get(job);
      return !b || !b.ok || now - new Date(b.ran_at).getTime() > cfg.hours * 3_600_000;
    });

    if (mode === "plan") {
      const rerun = staleJobs.map(([, cfg]) => cfg.step).join(",");
      console.log(`heartbeats: ${Object.keys(DAILY).length} daily/weekly jobs, ${staleJobs.length} missed or failed → re-run: ${rerun || "(none)"}`);
      for (const [job] of staleJobs) { const b = beats.get(job); console.log(`  ${job}: ${b ? `${b.ok ? "ok" : "FAILED"} at ${new Date(b.ran_at).toISOString()}` : "never ran"}`); }
      if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `rerun=${rerun}\n`);
      return;
    }

    // ── Auto-fixes (safe, idempotent) ──
    const fixes: string[] = [];
    const badGsc = (await c.query<{ id: string; external_id: string; name: string }>(
      `SELECT m.id, m.external_id, c.name FROM connector_mappings m JOIN clients c ON c.id = m.client_id
        WHERE m.source = 'gsc' AND m.enabled AND m.external_id IS NOT NULL AND m.external_id <> ''
          AND m.external_id NOT LIKE 'sc-domain:%' AND m.external_id NOT LIKE 'http%'`)).rows;
    for (const r of badGsc) {
      const fixed = `sc-domain:${r.external_id.trim().replace(/^www\./, "")}`;
      fixes.push(`${r.name}: Search Console property "${r.external_id}" → "${fixed}"`);
      if (!dryRun) await c.query(`UPDATE connector_mappings SET external_id = $2 WHERE id = $1`, [r.id, fixed]);
    }
    const future = await c.query<{ n: string }>(`SELECT count(*)::text AS n FROM metric_snapshots WHERE period_start > now() + interval '1 day' OR synced_at > now() + interval '1 day'`);
    if (Number(future.rows[0]?.n ?? 0) > 0) {
      fixes.push(`deleted ${future.rows[0]!.n} future-dated metric row(s)`);
      if (!dryRun) await c.query(`DELETE FROM metric_snapshots WHERE period_start > now() + interval '1 day' OR synced_at > now() + interval '1 day'`);
    }

    // ── Findings → tasks ──
    const findings: Finding[] = [];
    // Connectors whose newest error is newer than their newest success
    const conn = (await c.query<{ name: string; source: string; error_message: string | null }>(
      `WITH latest AS (
         SELECT DISTINCT ON (client_id, source, metric_key) client_id, source, metric_key, data_state, error_message, synced_at
           FROM metric_snapshots WHERE (period_end IS NULL OR period_end <= now()) ORDER BY client_id, source, metric_key, synced_at DESC),
       -- a run that answered no_data is a success too: the pipeline worked, the account was empty
       live AS (SELECT client_id, source, max(synced_at) AS m FROM latest WHERE data_state IN ('live', 'no_data') GROUP BY 1, 2),
       err AS (SELECT DISTINCT ON (client_id, source) client_id, source, error_message, synced_at FROM latest WHERE data_state = 'error' ORDER BY client_id, source, synced_at DESC)
       SELECT c.name, e.source, e.error_message FROM err e
         JOIN connector_mappings m ON m.client_id = e.client_id AND m.source = e.source AND m.enabled
         JOIN clients c ON c.id = e.client_id
         LEFT JOIN live ON live.client_id = e.client_id AND live.source = e.source
        WHERE (live.m IS NULL OR e.synced_at > live.m) AND c.status IN ('launch', 'active')`)).rows;
    for (const r of conn) findings.push({
      key: `conn:${slugify(r.name)}:${r.source}`, priority: "P1", status: "blocked",
      title: `${r.name} — ${SOURCE_LABEL[r.source] ?? r.source} is failing`,
      description: `${fixHint(r.source, r.error_message)}\n\nLast error: ${(r.error_message ?? "").slice(0, 300)}`,
    });
    // Heartbeats re-read AFTER the morning re-runs above, so a job that was
    // stale at plan time and has since succeeded is not filed as a problem.
    const beats2 = new Map((await c.query<{ job: string; ran_at: Date; ok: boolean; note: string | null }>(`SELECT job, ran_at, ok, note FROM job_heartbeats`)).rows.map((r) => [r.job, r]));

    // ── The ads pipeline ──
    // Four scheduled jobs that, until now, stamped nothing at all. If the
    // Monday findings audit silently stopped, the Ads decisions queue simply
    // stopped changing — which is indistinguishable from "no issues found this
    // week", and that is the answer people act on. These jobs are NOT in the
    // DAILY re-run table above on purpose: one of them writes to live ad
    // accounts, and the morning audit must never re-run that on its own. It
    // reports, a person re-runs.
    //
    // Cadence comes from each workflow's own cron (job-cadence.ts) rather than
    // a number typed here, so hourly-apply and weekly-findings are judged
    // correctly and the SLA can never drift from the schedule.
    const wfDir = [join(process.cwd(), ".github/workflows"), join(process.cwd(), "worker/.github/workflows")].find((d) => existsSync(d));
    const cadences = wfDir ? deriveJobCadences(wfDir) : new Map();
    if (!wfDir) console.log("Workflow files not on disk — ads jobs judged on failure only, not staleness.");
    const adsBeats = new Map(ADS_JOB_NAMES.map((j) => {
      const b = beats2.get(j);
      return [j, b ? { ok: b.ok, ranAt: new Date(b.ran_at), note: (b as { note?: string | null }).note ?? null } : undefined] as const;
    }));
    // Approvals the apply job refused because the client's write authority was
    // never recorded. The dashboard files these under "Approved — waiting on
    // the worker", which reads as a slow worker rather than a missing
    // permission, so the audit is what names the real reason.
    let blockedOnAuthority: { client: string; findings: number }[] = [];
    try {
      blockedOnAuthority = (await c.query<{ client: string; n: string }>(
        `SELECT cl.name AS client, count(*)::text AS n
           FROM ads_findings f JOIN clients cl ON cl.id = f.client_id
          WHERE f.status = 'approved'
            AND coalesce(cl.ads_write_authority, 'unrecorded') <> 'changes'
          GROUP BY cl.name ORDER BY cl.name`,
      )).rows.map((r) => ({ client: r.client, findings: Number(r.n) }));
    } catch { /* ads_findings or the v163 column not deployed yet */ }
    for (const f of adsJobFindings({
      now: Date.now(),
      beats: adsBeats,
      slaHours: new Map(ADS_JOB_NAMES.map((j) => [j, cadences.get(j)?.slaHours ?? null] as const)),
      blockedOnAuthority,
    })) findings.push(f);

    // Jobs still stale after the morning re-run
    for (const [job, cfg] of Object.entries(DAILY)) {
      const b = beats2.get(job);
      if (!b || !b.ok || Date.now() - new Date(b.ran_at).getTime() > cfg.hours * 3_600_000) findings.push({
        key: `job:${job}`, priority: "P1",
        title: `Worker job "${job}" has not succeeded ${b ? `since ${new Date(b.ran_at).toISOString().slice(0, 10)}` : "yet"}`,
        description: "Re-run this morning and still failing or missing. Open the workflow's last run in GitHub Actions (bsllc-sync-worker) for the error.",
      });
    }
    // Website leads gone quiet / traffic but no leads
    const leads = (await c.query<{ client_slug: string; last_lead: Date; n90: string; n30: string }>(
      `SELECT client_slug, max(submitted_at) AS last_lead,
              count(*) FILTER (WHERE submitted_at > now() - interval '90 days')::text AS n90,
              count(*) FILTER (WHERE submitted_at > now() - interval '30 days')::text AS n30
         FROM web_inquiries
        WHERE (email IS NULL OR (email NOT ILIKE '%@bsllc.biz' AND email NOT IN ('sebastienhue@gmail.com','test-inquiry@bsllc.biz')))
          -- A tracked phone call carries no email, so our own test calls
          -- passed the email tests above. "internal_test" is the marker a
          -- person sets on the Website Leads page; same teeth as junk.
          AND status <> ALL(ARRAY['junk','internal_test'])
        GROUP BY client_slug`)).rows;
    const clients = (await c.query<{ id: string; name: string; status: string; contract_start: string | null; customer_value_cents: number | null; close_rate_pct: number | null; revenue_model: string | null; is_internal: boolean }>(
      `SELECT id, name, status, contract_start, customer_value_cents, close_rate_pct, revenue_model, coalesce(is_internal, false) AS is_internal FROM clients WHERE status IN ('launch','active')`)).rows;
    const bySlug = new Map(clients.map((cl) => [slugify(cl.name), cl]));
    const SLA_H: Record<string, number> = { "ohio-community-health-och": 7 * 24 };
    for (const l of leads) {
      const cl = bySlug.get(l.client_slug); if (!cl || cl.is_internal) continue;
      const ageH = (Date.now() - new Date(l.last_lead).getTime()) / 3_600_000;
      if (Number(l.n90) > 0 && ageH > (SLA_H[l.client_slug] ?? 14 * 24)) findings.push({
        key: `leads-quiet:${l.client_slug}`, priority: "P2",
        title: `${cl.name} — no website leads for ${Math.round(ageH / 24)} days (had ${l.n90} in the last 90)`,
        description: "A form probably lost its webhook action, or WEBFORM_SECRET changed. Submit a test on EACH form on the site; the setup checklist's webform_tracking item lists which forms have posted in the last 30 days.",
      });
    }
    const traffic = (await c.query<{ name: string }>(
      `SELECT c.name FROM clients c WHERE c.status IN ('launch','active') AND NOT coalesce(c.is_internal,false)
          AND EXISTS (SELECT 1 FROM metric_snapshots m WHERE m.client_id = c.id AND m.source = 'ga4' AND m.metric_key = 'ga4.sessions'
                        AND m.data_state = 'live' AND m.value_numeric > 0 AND coalesce(m.period_start, m.synced_at) > now() - interval '45 days')`)).rows;
    const n30 = new Map(leads.map((l) => [l.client_slug, Number(l.n30)]));
    for (const t of traffic) {
      const s = slugify(t.name);
      if ((n30.get(s) ?? 0) === 0) findings.push({
        key: `traffic-no-leads:${s}`, priority: "P2",
        title: `${t.name} — site traffic but zero website leads captured in 30 days`,
        description: "No form on the site posts to /api/webform, or the one that does isn't the form people use. Wire every form (Elementor: Webhook action per form; Gravity Forms: webhook feed) and test each.",
      });
    }
    // Client record gaps that make the case study / lifetime totals wrong
    const enabledBy = new Map<string, number>();
    for (const r of (await c.query<{ client_id: string; n: string }>(`SELECT client_id, count(*)::text AS n FROM connector_mappings WHERE enabled AND external_id IS NOT NULL AND external_id <> '' GROUP BY client_id`)).rows) enabledBy.set(r.client_id, Number(r.n));
    const hasData = new Set((await c.query<{ client_id: string }>(`SELECT DISTINCT client_id FROM metric_snapshots WHERE data_state = 'live'`)).rows.map((r) => r.client_id));
    for (const cl of clients) {
      if (cl.is_internal || cl.name === INTERNAL_CLIENT) continue;
      const s = slugify(cl.name);
      const leadFlow = (n30.get(s) ?? 0) > 0 || Number(leads.find((l) => l.client_slug === s)?.n90 ?? 0) > 0;
      if (!cl.contract_start && hasData.has(cl.id)) findings.push({ key: `contract-start:${s}`, priority: "P2", title: `${cl.name} — no contract start date`, description: "Set it on the client page. Lifetime totals, the case-study window and pre-contract lead trimming all key off it." });
      if (cl.revenue_model !== "retainer" && leadFlow && cl.customer_value_cents == null) findings.push({ key: `value:${s}`, priority: "P2", title: `${cl.name} — leads flowing but no customer value / close rate`, description: "Set Customer value (median won-customer revenue) and Close rate on the client page, or mark the client as retainer on the Marketing tab if there is no per-lead revenue to attribute." });
      if ((enabledBy.get(cl.id) ?? 0) === 0 && !cl.is_internal) findings.push({ key: `no-connectors:${s}`, priority: "P3", title: `${cl.name} — no data connectors enabled`, description: "Decide the scope: GA4 + Search Console at minimum for any site we touch; Ads / CRM where we run them. Admin → Connectors." });
    }

    // ── Fathom intake went quiet? Two tells, both invisible from the app
    // until someone notices Triage is empty: calls are arriving but none of
    // their action items reach intake_items (matcher/handler broken), or no
    // call has arrived in a week while meetings keep being logged by hand
    // (webhook unhooked on Fathom's side). ──
    const fathom = (await c.query<{ calls7: string; items7: string; last_call: Date | null; last_item: Date | null; meetings7: string; items_pending: string }>(
      `SELECT (SELECT count(*)::text FROM fathom_webhook_log WHERE received_at > now() - interval '7 days') AS calls7,
              (SELECT count(*)::text FROM intake_items WHERE source = 'fathom' AND created_at > now() - interval '7 days') AS items7,
              (SELECT max(received_at) FROM fathom_webhook_log) AS last_call,
              (SELECT max(created_at) FROM intake_items WHERE source = 'fathom') AS last_item,
              (SELECT count(*)::text FROM client_meetings WHERE created_at > now() - interval '7 days') AS meetings7,
              (SELECT count(*)::text FROM intake_items WHERE source = 'fathom' AND status = 'pending') AS items_pending`)).rows[0]!;
    const fmt = (d: Date | null) => (d ? new Date(d).toISOString().slice(0, 10) : "never");
    if (Number(fathom.calls7) > 0 && Number(fathom.items7) === 0) findings.push({
      key: "fathom:quiet", priority: "P1",
      title: "Fathom calls arriving but no action items reach Triage",
      description: `${fathom.calls7} webhook call(s) logged in the last 7 days (last ${fmt(fathom.last_call)}), zero intake_items from Fathom (last ${fmt(fathom.last_item)}). The handler is receiving but not queuing. Fix: open Admin → Fathom log, click "View raw payload" on the newest row and "Replay" — if the replay queues items the live handler is fine and the calls just predate the fix; if it queues nothing, the payload shape changed: compare it with scripts/verify-fathom-intake.ts in the dashboard repo and adjust server/fathom.ts.`,
    });
    else if (Number(fathom.calls7) === 0 && Number(fathom.meetings7) > 0) findings.push({
      key: "fathom:quiet", priority: "P1",
      title: "No Fathom webhook call in 7 days while meetings are still being logged",
      description: `Last Fathom call reached /api/fathom-webhook ${fmt(fathom.last_call)}; ${fathom.meetings7} meeting(s) were logged in client_meetings this week without it. The webhook is likely disabled or pointed elsewhere on Fathom's side. Fix: Fathom → Settings → Integrations → Webhooks: confirm the URL is https://work.bsllc.biz/api/fathom-webhook?key=<FATHOM_SECRET> and the subscription is active for the whole team; then record a short test call and check Admin → Fathom log.`,
    });

    // ── Upsert tasks; auto-close resolved ones ──
    const { rows: [internal] } = await c.query<{ id: string }>(`SELECT id FROM clients WHERE name = $1`, [INTERNAL_CLIENT]);
    if (!internal) throw new Error("internal client missing");
    const open = new Map((await c.query<{ external_id: string; status: string }>(`SELECT external_id, status FROM commitments WHERE client_id = $1 AND source = 'data-audit' AND status <> 'complete'`, [internal.id])).rows.map((r) => [r.external_id, r.status]));
    // The unique index uq_commitments_source_external covers (source, external_id)
    // whatever the status, so a task this audit auto-closed earlier still holds
    // its key. When the condition comes back the finding is REOPENED, never
    // inserted again: the duplicate insert used to crash the whole run, and the
    // heartbeat and every later step with it.
    const doneByKey = new Map((await c.query<{ id: string; external_id: string }>(`SELECT id, external_id FROM commitments WHERE source = 'data-audit' AND status = 'complete' AND external_id = ANY($1::text[])`, [findings.map((f) => f.key)])).rows.map((r) => [r.external_id, r.id]));
    let created = 0, refreshed = 0, closed = 0, reopened = 0;
    for (const f of findings) {
      const doneId = doneByKey.get(f.key);
      if (!open.has(f.key) && doneId) {
        reopened++;
        if (!dryRun) await c.query(
          `UPDATE commitments SET status = $2, completed_at = NULL, title = $3, description = $4 || E'\n\nReopened by the morning audit: the condition is back.', priority = $5, due_date = to_char(now() + interval '3 days', 'YYYY-MM-DD'), last_updated_at = now() WHERE id = $1`,
          [doneId, f.status ?? "not_started", f.title, f.description, f.priority]);
      } else if (open.has(f.key)) {
        refreshed++;
        if (!dryRun) await c.query(`UPDATE commitments SET title = $3, description = $4, priority = $5, last_updated_at = now() WHERE client_id = $1 AND source = 'data-audit' AND external_id = $2 AND status <> 'complete'`, [internal.id, f.key, f.title, f.description, f.priority]);
      } else {
        created++;
        if (!dryRun) await c.query(
          `INSERT INTO commitments (id, client_id, priority, title, description, owner_type, owner_name, assignee_name, status, category, workstream, due_date, source, external_id)
           VALUES ($1, $2, $3, $4, $5, 'bs_llc', 'BS LLC', $6, $7, 'setup', $8, to_char(now() + interval '3 days', 'YYYY-MM-DD'), 'data-audit', $9)`,
          [randomUUID(), internal.id, f.priority, f.title, f.description, ASSIGNEE, f.status ?? "not_started", PROJECT_NAME, f.key]);
      }
    }
    // `case-study:` keys are filed and closed by the dashboard's own
    // case-study-needs cron (server/case-study-needs.ts) — never touch them here.
    const live = new Set(findings.map((f) => f.key));
    for (const key of open.keys()) if (!live.has(key) && !key.startsWith("case-study:")) {
      closed++;
      if (!dryRun) await c.query(`UPDATE commitments SET status = 'complete', completed_at = now(), last_updated_at = now(), description = coalesce(description,'') || E'\n\nAuto-resolved by the morning audit: the condition is gone.' WHERE client_id = $1 AND source = 'data-audit' AND external_id = $2 AND status <> 'complete'`, [internal.id, key]);
    }

    console.log(`auto-fixes: ${fixes.length ? fixes.join("; ") : "none needed"}`);
    console.log(`findings: ${findings.length} (${created} new task(s), ${reopened} reopened, ${refreshed} refreshed, ${closed} auto-closed)${dryRun ? " — DRY RUN, nothing written" : ""}`);
    for (const f of findings) console.log(`  ${f.priority}  ${f.title}`);
    if (!dryRun) await c.query(`INSERT INTO job_heartbeats (job, ran_at, ok, note) VALUES ('morning_audit', now(), true, $1) ON CONFLICT (job) DO UPDATE SET ran_at = now(), ok = true, note = EXCLUDED.note`, [`${findings.length} findings, ${fixes.length} fixes`]);
  } finally { await c.end(); }
}
main().catch((e) => { console.error(e instanceof Error ? e.message : e); process.exit(1); });
