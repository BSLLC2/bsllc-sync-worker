#!/usr/bin/env tsx
import "dotenv/config";
import pg from "pg";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { deriveJobCadences, type JobCadence } from "./job-cadence.js";
import { detectFeedStoppage, detectFormStoppages, stoppageLine, stoppageSignature, type FeedCadence, type FeedStoppage, type LeadEvent } from "./lead-cadence.js";

/**
 * Watches data freshness and Slack-alerts when a pipeline stops flowing. Reads
 * per-source last sync from metric_snapshots and per-job heartbeats, classifies
 * each against its SLA, and posts to Slack ONLY when the set of stale/failing
 * pipelines CHANGES (edge-triggered — a heads-up, not a per-run spam). Posts a
 * recovery note when everything returns to fresh.
 *
 *   npm run monitor-freshness            (alerts)
 *   npm run monitor-freshness -- --dry-run
 */
const DASH = (process.env.DASHBOARD_URL || "https://bsllc-account-health.vercel.app").replace(/\/+$/, "");

// Expected freshness (hours) is DERIVED from each workflow's cron by
// job-cadence.ts (1.5× the longest gap between firings, ≥ interval + 2h for
// GitHub's scheduled-run delays): a weekly job gets a weekly SLA, a job with
// no cron at all (workflow_dispatch only) is never "stale", only failed. The
// hand-kept table this replaced fell back to a generic 36h for every job it
// didn't list, which is how the weekly domain-authority import read as "not
// flowing" every Wednesday. The static map below is now only the fallback
// when the workflow files aren't on disk (running outside the checkout).
const SLA_FALLBACK: Record<string, number> = {
  google_ads: 36, ga4: 36, gsc: 36, hubspot: 36, d365: 36, seo: 252, aeo: 252, authority: 252,
  email_import: 3, db_backup: 36, mrr_snapshot: 1116, review_email: 2, comment_notify: 2, seo_import: 252, aeo_import: 252, webops_import: 36,
  domain_authority_import: 252, import_d365: 36, import_ga4: 36, import_gsc: 36, import_hubspot: 36, import_hubspot_metrics: 36, import_och: 36, import_dpg_tracker: 36,
  // Meta paid social. Daily, like the other metric importers; the real value
  // comes from import-meta.yml's own cron via job-cadence.ts.
  import_meta: 36,
  incremental_sync: 36, snapshot_plans: 2, offline_conversions: 36, publish_och_web_leads: 36, slack_users_sync: 36, morning_audit: 108,
  // The ads pipeline. Real values come from each workflow's own cron via
  // job-cadence.ts; these are only the off-checkout fallback.
  ads_findings: 252, ads_apply_approved: 3, ads_verify_outcomes: 36, ads_vendor_briefs: 612,
  // R154 change readers for the PM feed (real values from their workflows' crons).
  drive_changes: 3, slack_changes: 12,
  crm_deals_upload: 36,
};
// Metric sources are refreshed by one importer each; a source's freshness
// SLA is that importer's cadence.
const SOURCE_JOB: Record<string, string> = {
  google_ads: "incremental_sync", meta: "import_meta", ga4: "import_ga4", gsc: "import_gsc", hubspot: "import_hubspot_metrics", d365: "import_d365",
  seo: "seo_import", aeo: "aeo_import", authority: "domain_authority_import",
};
const LABEL: Record<string, string> = {
  google_ads: "Google Ads", meta: "Meta ads", import_meta: "Meta ads import", ga4: "GA4", gsc: "Search Console", hubspot: "HubSpot", d365: "Dynamics 365", seo: "SEO ranks", aeo: "AI visibility", authority: "Domain authority",
  domain_authority_import: "Domain authority import", import_hubspot_metrics: "HubSpot metrics import", hubspot_deals: "HubSpot deals import", slack_users_sync: "Slack user names",
  qbo_financials: "QBO financials", qbo_invoice: "QBO invoice on signature", qbo_invoices_sync: "QBO invoices sync", qbo_items_sync: "QBO catalog sync", qbo_send_invoice: "QBO send invoice",
  research: "Research queue", send_sms: "Client SMS", slack_post: "Slack CRM posts", task_digest: "Task digest", team_notify: "Team notifications", push_notify: "Push notifications", outbound_email: "Outbound email", morning_audit: "Morning audit",
  email_import: "Email import", db_backup: "DB backup", mrr_snapshot: "MRR snapshot", review_email: "Review emails", comment_notify: "Comment alerts", d365_import: "D365 import", incremental_ads: "Ads sync", seo_import: "SEO import", aeo_import: "AEO import", webops_import: "WebOps import",
  import_d365: "D365 import", import_ga4: "GA4 import", import_gsc: "Search Console import", import_hubspot: "HubSpot import", import_och: "OCH admissions import", import_dpg_tracker: "DPG tracker import",
  incremental_sync: "Google Ads sync", snapshot_plans: "Plan snapshots", offline_conversions: "Offline conversions (close-the-loop)",
  publish_och_web_leads: "OCH web-leads tab",
  backfill_client_since: "Contract-start backfill",
  ads_findings: "Ads findings audit (weekly)", ads_apply_approved: "Ads apply-approved drain",
  ads_verify_outcomes: "Ads outcome verification", ads_vendor_briefs: "Ads vendor briefs",
  drive_changes: "Drive changes (PM feed)", slack_changes: "Slack catch-up (PM feed)",
  crm_deals_upload: "BS LLC ads: closed deals and calls",
};
const label = (s: string) => LABEL[s] ?? s;

async function main() {
  const dryRun = process.argv.slice(2).includes("--dry-run");
  const webhook = process.env.SLACK_WEBHOOK_URL?.trim();
  const c = new pg.Client({ connectionString: (process.env.DATABASE_URL || "").trim() });
  await c.connect();
  try {
    await c.query(`CREATE TABLE IF NOT EXISTS job_heartbeats (job TEXT PRIMARY KEY, ran_at TIMESTAMPTZ NOT NULL DEFAULT now(), ok BOOLEAN NOT NULL DEFAULT true, note TEXT)`);

    // Judge each source by the LATEST reading per (client, metric) so a source
    // that errored earlier but has since synced clean isn't flagged. Two distinct
    // problems, kept separate so the alert is honest:
    //   • DOWN   — the pipeline isn't flowing: nothing fresher than its SLA, or
    //              its last job run failed. This is "an integration is broken".
    //   • ERRORS — the pipeline IS flowing (fresh) but some client accounts have
    //              an erroring latest reading, e.g. Google Ads fine for 6/8 but
    //              2 accounts can't be pulled. Real, but not a dead integration.
    const metric = await c.query<{ source: string; last_sync: Date | null; recent_errors: string; recent_total: string }>(
      `WITH latest AS (
         SELECT DISTINCT ON (client_id, metric_key) source, data_state, synced_at
           FROM metric_snapshots WHERE source <> 'manual'
          ORDER BY client_id, metric_key, synced_at DESC
       )
       SELECT source, MAX(synced_at) AS last_sync,
              -- Only recent errors count. A weeks-old error is a retired metric
              -- key no importer refreshes any more (e.g. ads.*_cents), not a live
              -- failure — otherwise it inflates the error rate forever.
              COUNT(*) FILTER (WHERE data_state='error' AND synced_at > now() - interval '8 days') AS recent_errors,
              COUNT(*) FILTER (WHERE synced_at > now() - interval '8 days') AS recent_total
         FROM latest GROUP BY source`,
    );
    // Which specific client/metric readings are erroring — printed for diagnosis.
    const errDetail = await c.query<{ source: string; client_id: string | null; metric_key: string; error_message: string | null }>(
      `SELECT source, client_id, metric_key, error_message FROM (
         SELECT DISTINCT ON (client_id, metric_key) source, client_id, metric_key, data_state, error_message, synced_at
           FROM metric_snapshots WHERE source <> 'manual'
          ORDER BY client_id, metric_key, synced_at DESC
       ) t WHERE data_state='error' AND synced_at > now() - interval '8 days' ORDER BY source, client_id`,
    );
    const beats = await c.query<{ job: string; ran_at: Date; ok: boolean }>(`SELECT job, ran_at, ok FROM job_heartbeats WHERE job <> 'freshness_monitor'`);

    // Per-job cadence from the workflow files (see job-cadence.ts).
    const wfDir = [join(process.cwd(), ".github/workflows"), join(process.cwd(), "worker/.github/workflows")].find((d) => existsSync(d));
    const cadence: Map<string, JobCadence> = wfDir ? deriveJobCadences(wfDir) : new Map();
    if (!wfDir) console.log("Workflow files not found — using the static SLA fallback table.");
    // null = on demand (never stale); undefined = unknown job.
    const slaFor = (job: string): number | null | undefined => {
      const cad = cadence.get(job);
      if (cad) return cad.slaHours;
      return SLA_FALLBACK[job];
    };
    const sourceSla = (source: string): number => slaFor(SOURCE_JOB[source] ?? source) ?? SLA_FALLBACK[source] ?? 36;
    // Publish the derived SLA next to each heartbeat so the dashboard's Data
    // health page judges jobs by the same cadence instead of its own table.
    if (!dryRun && cadence.size) {
      await c.query(`ALTER TABLE job_heartbeats ADD COLUMN IF NOT EXISTS sla_hours DOUBLE PRECISION`);
      // 0 = on demand only (workflow_dispatch), which the page reads as "never stale".
      for (const [job, cad] of cadence) await c.query(`UPDATE job_heartbeats SET sla_hours = $2 WHERE job = $1`, [job, cad.slaHours ?? 0]);
    }

    // Website leads per client. Every importer above reports "ok" on an empty
    // input, so a client's form losing its webhook action (or a rotated
    // WEBFORM_SECRET) never showed up anywhere — OCH ran that way for weeks.
    // A client that has had leads in the last 90 days and none inside its
    // SLA is "not flowing"; the same for ad-click leads that stop turning
    // into offline-conversion uploads. Internal test submissions excluded.
    const LEAD_SLA_H: Record<string, number> = { "ohio-community-health-och": 7 * 24 };
    const LEAD_DEFAULT_SLA_H = 14 * 24;
    const UPLOAD_SLA_H = 45 * 24;
    let leadRows: { client_slug: string; last_lead: Date; n90: string; n30: string; gclid30: string }[] = [];
    try {
      leadRows = (await c.query<{ client_slug: string; last_lead: Date; n90: string; n30: string; gclid30: string }>(
        `SELECT client_slug, MAX(submitted_at) AS last_lead,
                COUNT(*) FILTER (WHERE submitted_at > now() - interval '90 days') AS n90,
                COUNT(*) FILTER (WHERE submitted_at > now() - interval '30 days') AS n30,
                COUNT(*) FILTER (WHERE gclid IS NOT NULL AND gclid <> '' AND submitted_at > now() - interval '30 days') AS gclid30
           FROM web_inquiries
          WHERE (email IS NULL OR (email NOT ILIKE '%@bsllc.biz' AND email NOT IN ('sebastienhue@gmail.com', 'test-inquiry@bsllc.biz')))
            -- A tracked phone call has no email to test. "internal_test" is
            -- the marker a person sets for a call our own team placed.
            AND status <> ALL(ARRAY['junk','internal_test'])
          GROUP BY client_slug`,
      )).rows;
    } catch { /* table not present yet */ }
    // "Connected but empty": an active client whose site has GA4 traffic in
    // the last 45 days and not one website lead in 30. Either no form on the
    // site posts to the webhook or the site genuinely produces no inquiries;
    // both need a human to look, and neither shows up as an error anywhere.
    // This is the gap 18 of 19 clients sat in for weeks with nothing firing.
    let trafficNoLeads: string[] = [];
    try {
      const withTraffic = (await c.query<{ name: string }>(
        `SELECT c.name FROM clients c
          WHERE c.status IN ('launch', 'active') AND NOT c.is_internal
            AND EXISTS (SELECT 1 FROM metric_snapshots m
                         WHERE m.client_id = c.id AND m.source = 'ga4' AND m.metric_key = 'ga4.sessions'
                           AND m.data_state = 'live' AND m.value_numeric > 0
                           AND COALESCE(m.period_start, m.synced_at) > now() - interval '45 days')`,
      )).rows;
      const slugify = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
      const n30 = new Map(leadRows.map((r) => [r.client_slug, Number(r.n30)]));
      trafficNoLeads = withTraffic.map((r) => slugify(r.name)).filter((slug) => (n30.get(slug) ?? 0) === 0).sort();
    } catch { /* columns not present yet */ }
    const lastUpload = new Map<string, Date>();
    try {
      const col = (await c.query<{ column_name: string }>(
        `SELECT column_name FROM information_schema.columns WHERE table_name = 'offline_conversion_uploads' AND column_name IN ('uploaded_at', 'created_at') ORDER BY column_name DESC LIMIT 1`,
      )).rows[0]?.column_name;
      if (col) {
        for (const r of (await c.query<{ client_slug: string; last: Date }>(`SELECT client_slug, MAX(${col}) AS last FROM offline_conversion_uploads GROUP BY client_slug`)).rows) lastUpload.set(r.client_slug, r.last);
      }
    } catch { /* table not present yet */ }
    const clientNames = new Map<string, string>();
    // Slugs of the clients we still run. The cadence alarm below is sized to
    // repeat until it clears, so a churned client whose feed stopped when the
    // contract did would nag forever; the fixed-window checks age out on their
    // own and do not need this. Empty = the read failed, so nothing is filtered.
    const liveSlugs = new Set<string>();
    try {
      const slugify = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
      for (const r of (await c.query<{ name: string; status: string | null; is_internal: boolean | null }>(`SELECT name, status, is_internal FROM clients`)).rows) {
        const slug = slugify(r.name);
        clientNames.set(slug, r.name);
        if (!r.is_internal && (r.status === "launch" || r.status === "active")) liveSlugs.add(slug);
      }
    } catch { /* ignore */ }
    const clientLabel = (slug: string) => clientNames.get(slug) ?? slug;

    // Subcontractor insurance (COI) expiring within 30 days or already lapsed —
    // so a sub never works uninsured. Table may not exist yet on older DBs.
    let coiRows: { name: string; expires_at: string; days: number }[] = [];
    try {
      coiRows = (await c.query<{ name: string; expires_at: string; days: number }>(
        `SELECT s.name, d.expires_at, (d.expires_at::date - now()::date) AS days
           FROM subcontractor_docs d JOIN subcontractors s ON s.id = d.subcontractor_id
          WHERE d.kind='coi' AND d.expires_at IS NOT NULL AND d.expires_at <> ''
            AND d.expires_at::date <= (now() + interval '30 days')::date
          ORDER BY d.expires_at`,
      )).rows;
    } catch { /* table not present yet */ }

    const now = Date.now();
    // Tolerance for ordinary clock skew between the runner and Postgres before a
    // future timestamp counts as bad data rather than rounding.
    const FUTURE_SKEW_H = 2;
    const down: string[] = [];
    const erroring: { src: string; n: number; m: number }[] = [];
    for (const r of metric.rows) {
      const ageH = r.last_sync ? (now - r.last_sync.getTime()) / 3_600_000 : Infinity;
      // A future-dated synced_at makes ageH negative, which is never > SLA — so a
      // single bad row would mark the source permanently healthy and silence every
      // staleness alert for it (the query takes MAX(synced_at), so one row is all
      // it takes). Treat it as down: the data cannot be trusted either way.
      if (ageH < -FUTURE_SKEW_H) { down.push(r.source); continue; }
      if (ageH > sourceSla(r.source)) { down.push(r.source); continue; } // dark → down, regardless of errors
      const n = Number(r.recent_errors);
      if (n > 0) erroring.push({ src: r.source, n, m: Number(r.recent_total) });
    }
    const orphans: string[] = [];
    for (const b of beats.rows) {
      const sla = slaFor(b.job);
      // A heartbeat row no workflow stamps any more (the job was renamed or
      // retired — qbo_estimate became qbo_invoice) is not a pipeline, just a
      // leftover row: never alert on it, name it so someone deletes it.
      if (sla === undefined) { orphans.push(b.job); continue; }
      const ageH = b.ran_at ? (now - b.ran_at.getTime()) / 3_600_000 : Infinity;
      if (!b.ok || ageH < -FUTURE_SKEW_H) { down.push(b.job); continue; }
      if (sla !== null && ageH > sla) down.push(b.job); // on-demand jobs (sla null) can't be stale
    }
    if (orphans.length) console.log(`Heartbeat rows with no workflow behind them (retired jobs — remove with \`npm run oneoff-retire-heartbeat -- --job=<name>\`): ${orphans.join(", ")}`);
    const noLeads: { slug: string; ageH: number }[] = [];
    const noUploads: { slug: string; gclid30: number; lastUpload: Date | null }[] = [];
    for (const r of leadRows) {
      if (Number(r.n90) === 0) continue; // never had leads recently — nothing to expect
      const ageH = (now - new Date(r.last_lead).getTime()) / 3_600_000;
      if (ageH < -FUTURE_SKEW_H || ageH > (LEAD_SLA_H[r.client_slug] ?? LEAD_DEFAULT_SLA_H)) noLeads.push({ slug: r.client_slug, ageH });
      const gclid30 = Number(r.gclid30);
      if (gclid30 > 0) {
        const lu = lastUpload.get(r.client_slug) ?? null;
        const upAgeH = lu ? (now - new Date(lu).getTime()) / 3_600_000 : Infinity;
        if (upAgeH > UPLOAD_SLA_H) noUploads.push({ slug: r.client_slug, gclid30, lastUpload: lu });
      }
    }
    // A busy feed that STOPS is invisible to the windows above: OCH took 114
    // leads in ten days and then nothing for five, and 30/45/90 days all read
    // healthy the whole time. lead-cadence.ts sizes the expectation to each
    // client's own rate instead, per feed, on a business-day clock.
    const stoppages: { slug: string; report: FeedStoppage }[] = [];
    const formStoppages: { slug: string; cadence: FeedCadence }[] = [];
    try {
      const events = new Map<string, LeadEvent[]>();
      for (const r of (await c.query<{ client_slug: string; form_name: string | null; submitted_at: Date }>(
        `SELECT client_slug, form_name, submitted_at FROM web_inquiries
          WHERE submitted_at > now() - interval '70 days'
            AND (email IS NULL OR (email NOT ILIKE '%@bsllc.biz' AND email NOT IN ('sebastienhue@gmail.com', 'test-inquiry@bsllc.biz')))
            AND status <> ALL(ARRAY['junk','internal_test'])
          ORDER BY submitted_at`,
      )).rows) {
        const list = events.get(r.client_slug) ?? [];
        list.push({ at: new Date(r.submitted_at), formName: r.form_name });
        events.set(r.client_slug, list);
      }
      for (const [slug, history] of events) {
        if (liveSlugs.size && !liveSlugs.has(slug)) continue;
        const report = detectFeedStoppage(history, new Date(now));
        if (report) stoppages.push({ slug, report });
        // Each form is wired to the webhook separately, so they fail
        // separately — and the feed-level check above cannot see one go while
        // another still posts. OCH lost nine forms one at a time over ten weeks
        // underneath a "forms" feed that read healthy the whole way down.
        for (const f of detectFormStoppages(history, new Date(now))) formStoppages.push({ slug, cadence: f });
      }
      stoppages.sort((a, b) => a.slug.localeCompare(b.slug));
      formStoppages.sort((a, b) => a.slug.localeCompare(b.slug) || b.cadence.expectedMissed - a.cadence.expectedMissed);
    } catch { /* table not present yet */ }

    // One client, one line. Where the cadence alarm has every feed, it says
    // everything the fixed-window line would and says it with a rate, so the
    // older line stands down for that client rather than repeating it.
    const totallyStopped = new Set(stoppages.filter((x) => x.report.total).map((x) => x.slug));
    for (let i = noLeads.length - 1; i >= 0; i--) if (totallyStopped.has(noLeads[i]!.slug)) noLeads.splice(i, 1);
    if (stoppages.length) {
      console.log("Lead feed stopped (rate derived from the client's own history):");
      for (const x of stoppages) console.log(`  ${stoppageLine(clientLabel(x.slug), x.report)}`);
    }
    if (formStoppages.length) {
      console.log("Individual forms stopped (each is wired to the webhook separately):");
      for (const x of formStoppages) console.log(`  ${clientLabel(x.slug)} — "${x.cadence.formName}" last posted ${x.cadence.lastAt.toISOString().slice(0, 10)}, ${Math.round(x.cadence.businessDaysSilent)} business days ago; it was running about ${x.cadence.perBusinessDay.toFixed(1)} a business day.`);
    }
    if (noLeads.length) console.log(`No new website leads: ${noLeads.map((l) => `${clientLabel(l.slug)} (${Math.round(l.ageH / 24)}d)`).join(", ")}`);
    if (trafficNoLeads.length) console.log(`Site traffic but no website leads captured (30d): ${trafficNoLeads.map(clientLabel).join(", ")}`);
    if (noUploads.length) console.log(`Ad-click leads without offline-conversion uploads: ${noUploads.map((u) => `${clientLabel(u.slug)} (${u.gclid30} gclid leads/30d, last upload ${u.lastUpload ? `${Math.round((now - new Date(u.lastUpload).getTime()) / 86_400_000)}d ago` : "never"})`).join(", ")}`);

    if (errDetail.rows.length) {
      console.log("Erroring client readings (latest per client/metric):");
      for (const e of errDetail.rows) console.log(`  ${e.source} · ${e.client_id ?? "—"} · ${e.metric_key}: ${(e.error_message ?? "").slice(0, 120)}`);
    }

    const coiAlerts = coiRows.map((r) => ({ name: r.name, days: Number(r.days) }));
    if (coiAlerts.length) {
      console.log("COI expiring/expired:");
      for (const r of coiAlerts) console.log(`  ${r.name}: ${r.days < 0 ? `EXPIRED ${-r.days}d ago` : `${r.days}d left`}`);
    }

    const signature = [
      ...down.map((s) => `D:${s}`),
      ...erroring.map((e) => `E:${e.src}`),
      ...coiAlerts.map((r) => `C:${r.name}:${r.days < 0 ? "exp" : r.days <= 7 ? "7" : "30"}`),
      ...noLeads.map((l) => `L:${l.slug}`),
      ...stoppages.map((x) => stoppageSignature(x.slug, x.report)),
      ...formStoppages.map((x) => `F:${x.slug}:${x.cadence.formName}`),
      ...noUploads.map((u) => `U:${u.slug}`),
      ...trafficNoLeads.map((s) => `W:${s}`),
    ].sort().join(",");
    // WHEN SOMEBODY WAS LAST TOLD, which is not the same as when this last ran.
    // See the reminder block below for why that distinction cost 20 days.
    await c.query(`ALTER TABLE job_heartbeats ADD COLUMN IF NOT EXISTS alerted_at TIMESTAMPTZ`);
    const prevRow = (await c.query<{ note: string | null; ran_at: Date; alerted_at: Date | null }>(`SELECT note, ran_at, alerted_at FROM job_heartbeats WHERE job = 'freshness_monitor'`)).rows[0];
    const prev = prevRow?.note ?? "";
    console.log(`Freshness: ${down.length} down, ${erroring.length} with errors. signature="${signature}" prev="${prev}"`);

    // Edge-triggered avoids per-run spam, but a genuinely unresolved outage
    // (the exact db_backup case: alerted once, then six silent days while it
    // stayed broken) needs a periodic nudge, not permanent silence just
    // because nothing about the failure changed. Re-alert on an unchanged bad
    // signature once it's been sitting for a day.
    //
    // THIS REMINDER NEVER FIRED ONCE, AND IT COST TWENTY DAYS OF A CLIENT'S
    // LEADS. It measured `now - ran_at`, and `ran_at` is stamped by EVERY run
    // of this monitor — which is hourly. So the age was always about one hour,
    // never the 24 it was compared against, and `dueForReminder` was false on
    // every run since the day it was written. OCH's feed stopped on 2026-09-10
    // and this job detected it correctly, printed the diagnosis and the exact
    // command to run, and then logged "No change — no alert" every hour for
    // twenty days while the client kept taking calls we never saw.
    //
    // The lesson is the bug: it timed the wrong event. What matters is how long
    // since a HUMAN was last told, so that is what is stored and compared now.
    // `alerted_at` moves only when a post actually succeeds — not when the job
    // runs, and not when Slack refuses it, so a failing webhook retries next
    // hour instead of going quiet for a day.
    const REMIND_AFTER_H = 24;
    const prevAgeH = prevRow?.alerted_at ? (now - new Date(prevRow.alerted_at).getTime()) / 3_600_000 : Infinity;
    const unchanged = signature === prev;
    const stillDown = down.length > 0 || erroring.length > 0 || coiAlerts.length > 0 || noLeads.length > 0 || noUploads.length > 0 || trafficNoLeads.length > 0 || stoppages.length > 0 || formStoppages.length > 0;
    const dueForReminder = unchanged && stillDown && prevAgeH >= REMIND_AFTER_H;
    if (unchanged && !dueForReminder) { console.log("No change — no alert."); return; }

    const coiLine = coiAlerts.length
      ? `:shield: *Insurance expiring:* ${coiAlerts.map((r) => `${r.name} (${r.days < 0 ? `expired ${-r.days}d ago` : `${r.days}d`})`).join(", ")}`
      : "";

    let text: string | null = null;
    if (down.length || erroring.length || coiAlerts.length || noLeads.length || noUploads.length || trafficNoLeads.length || stoppages.length || formStoppages.length) {
      const parts: string[] = [];
      // First, because a feed that was producing and stopped is losing leads now.
      for (const x of stoppages) parts.push(`:rotating_light: *Lead feed stopped:* ${stoppageLine(clientLabel(x.slug), x.report)}`);
      if (formStoppages.length) parts.push(`:memo: *Form stopped posting:* ${formStoppages.map((x) => `${clientLabel(x.slug)} — "${x.cadence.formName}" (${Math.round(x.cadence.businessDaysSilent)}d, was ~${x.cadence.perBusinessDay.toFixed(1)}/day)`).join(", ")} — every form is wired to the webhook separately, so re-add the action on that form and test it`);
      if (down.length) parts.push(`:red_circle: *Not flowing:* ${down.map(label).join(", ")}`);
      if (erroring.length) parts.push(`:large_orange_circle: *Account errors:* ${erroring.map((e) => `${label(e.src)} (${e.n}/${e.m})`).join(", ")}`);
      if (noLeads.length) parts.push(`:mailbox_with_no_mail: *No new website leads:* ${noLeads.map((l) => `${clientLabel(l.slug)} (last ${Math.round(l.ageH / 24)}d ago — check every form on the site still posts to the webhook)`).join(", ")}`);
      if (noUploads.length) parts.push(`:repeat: *Ad-click leads not reaching Google as admissions:* ${noUploads.map((u) => `${clientLabel(u.slug)} (${u.gclid30} gclid leads in 30d, last upload ${u.lastUpload ? `${Math.round((now - new Date(u.lastUpload).getTime()) / 86_400_000)}d ago` : "never"})`).join(", ")}`);
      if (trafficNoLeads.length) parts.push(`:mag: *Site traffic, zero leads captured (30d):* ${trafficNoLeads.map(clientLabel).join(", ")} — no form on the site is posting to the webhook, or one needs wiring`);
      if (coiLine) parts.push(coiLine);
      const headline = dueForReminder ? ":satellite: *Data health — still unresolved*" : ":satellite: *Data health changed*";
      text = `${headline}\n${parts.join("\n")}\n<${DASH}/#/admin/data-health|Open Data health →>`;
    } else if (prev) {
      text = `:white_check_mark: *Data pipelines recovered* — everything is flowing again.`;
    }

    let posted = false;
    if (text && !dryRun && webhook) {
      const res = await fetch(webhook, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text }) });
      posted = res.ok;
      console.log(res.ok ? "Alert posted to Slack." : `Slack post failed (${res.status}).`);
    } else if (text) {
      console.log(dryRun ? `[dry-run] would post:\n${text}` : "SLACK_WEBHOOK_URL not set — skipping post.");
    }

    // Record the new signature so we only alert on the next change. Not in a
    // dry run: recording it there would make the next REAL run see "no
    // change" and swallow the alert the dry run only pretended to post.
    // ok=true: this row means "the monitor ran"; what it FOUND lives in the
    // signature. Writing ok=false whenever something was down made the
    // dashboard's Data health page list the monitor itself as "1/1 erroring"
    // with the signature string as the error.
    if (dryRun) { console.log("[dry-run] signature not recorded."); return; }
    // `alerted_at` moves ONLY on a post that Slack accepted. A run that found
    // nothing to say leaves it alone, and so does a post Slack refused -- which
    // is what makes a failing webhook retry in an hour rather than resetting
    // the reminder clock and going quiet for a day.
    await c.query(
      `INSERT INTO job_heartbeats (job, ran_at, ok, note, alerted_at) VALUES ('freshness_monitor', now(), true, $1, CASE WHEN $2::boolean THEN now() ELSE NULL END)
       ON CONFLICT (job) DO UPDATE SET ran_at = now(), ok = true, note = EXCLUDED.note,
         alerted_at = CASE WHEN $2::boolean THEN now() ELSE job_heartbeats.alerted_at END`,
      [signature, posted],
    );
  } finally {
    await c.end();
  }
}
main().catch((e) => { console.error(e instanceof Error ? e.message : e); process.exit(1); });
