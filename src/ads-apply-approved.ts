#!/usr/bin/env tsx
import "dotenv/config";
import pg from "pg";
import { randomUUID } from "node:crypto";
import { GoogleAdsApi } from "google-ads-api";
import { loadConfig, digitsOnly } from "./config.js";
import { GoogleAdsAdapter } from "./ads/google-ads-adapter.js";
import { MetaAdapter, loadMetaConfig } from "./ads/meta-adapter.js";
import { logEvent, protectedPatternsFor, adsWriteAuthorityFor, budgetRaiseConsentFor, routineFixesConsentFor, personStoppedFinding, clientEconomicsFor } from "./ads/store.js";
import { routineRefusal, cutValueCents, ROUTINE_APPROVER } from "./ads/routine-fixes.js";
import { budgetConsentVerdict } from "./ads/budget-consent.js";
import { emitJobSummary, formatJobSummary } from "./ads-operability.js";

/**
 * Drains human-approved findings, and human-requested rollbacks.
 *
 * THE ONLY WAY A CHANGE REACHES A LIVE AD ACCOUNT. Nothing in this file decides
 * anything: it acts on a status a person set by pressing Approve in the
 * dashboard, and on a rollback a person requested. One exception (R208): a
 * routine class the client consented to is approved by the findings run as
 * 'routine-fixes consent', and that consent is re-read here before any change.
 *
 * The sequence for each approved finding, and every step is load-bearing:
 *   1. re-run validate_only against the live account. The evidence is days old
 *      by now; if the campaign was renamed or the budget already moved, this is
 *      where we find out instead of writing something wrong.
 *   2. snapshot the BEFORE metrics, so the 14/28-day check has something to
 *      compare against. Taken before the mutate, never reconstructed after.
 *   3. apply through the guarded path shared with the hand-run CLI.
 *   4. record the prior values. If the adapter cannot produce them, the change
 *      is treated as FAILED, not as applied — an irreversible change is not one
 *      we make unattended.
 *   5. schedule the after-checks and write the audit row.
 *
 * Step 0, before any of that: THE CLIENT'S OWN WRITE AUTHORITY. Approving is a
 * BS LLC role decision — it says one of our people thinks the change is right.
 * It does not say the client ever agreed to us changing their account, and our
 * manager link grants write either way. An account whose authority is not
 * recorded as "changes" is treated as READ-ONLY here and the approval is
 * refused with the reason on the finding's own timeline. Unrecorded is the
 * state every client starts in, deliberately.
 *
 *   npm run ads-apply-approved                (live — this is the applying job)
 *   npm run ads-apply-approved -- --dry-run   (validate only, apply nothing)
 */

const ACTOR = "ads-apply-approved";

/** Window length used for the before/after comparison, in days. */
const MEASURE_DAYS = 28;
const ymd = (d: Date) => d.toISOString().slice(0, 10);
const daysAgo = (n: number) => ymd(new Date(Date.now() - n * 86_400_000));

/** Counted for the heartbeat note, so a quiet hour is distinguishable from a
 *  dead job (see src/ads-operability.ts). */
const tally = { approved: 0, applied: 0, failed: 0, blocked: 0, rollbacks: 0 };

export interface Pending {
  id: string; client_id: string; platform: string; account_id: string;
  entity_type: string; entity_id: string; title: string;
  change_payload_json: string | null; rollback_json: string | null;
  approved_by: string | null;
  evidence_json?: string | null;
}

/** Null = fine to apply. Otherwise the recorded reason. */
async function budgetConsentRefusal(c: pg.Client, r: Pending): Promise<string | null> {
  let op: string | undefined;
  try { op = (JSON.parse(r.change_payload_json ?? "null") as { op?: string } | null)?.op; } catch { return null; }
  if (op !== "budgets") return null;
  let m: Record<string, number> | undefined;
  try { m = (JSON.parse(r.evidence_json ?? "null") as { metrics?: Record<string, number> } | null)?.metrics; } catch { return null; }
  const after = m?.accountMonthlyAfterCents;
  const approved = m?.approvedBudgetMonthlyCents;
  if (after == null || approved == null || !(after > approved)) return null;
  return budgetConsentVerdict(after, approved, await budgetRaiseConsentFor(c, r.client_id));
}

type Payload = { op: string; body: unknown; routineClass?: string };

/**
 * R208: re-checked at apply time, never trusted from approval time. Also
 * re-reads the value of a lead into a keyword pause. Null = fine to apply.
 */
async function routineApplyRefusal(c: pg.Client, r: Pending, payload: Payload | null): Promise<string | null> {
  if (payload?.op === "keywordStatuses") {
    const cut = cutValueCents(await clientEconomicsFor(c, r.client_id, ymd(new Date())));
    if (cut == null) return "The value of a lead is not recorded now, so there is nothing to pause this keyword against. Nothing was changed.";
    for (const k of payload.body as { cutMicros: number }[]) k.cutMicros = cut * 10_000;
  }
  if (r.approved_by !== ROUTINE_APPROVER) return null;
  if (await personStoppedFinding(c, r.id)) return "A person has since rejected, held or undone this. Nothing was changed.";
  return routineRefusal(payload?.routineClass, await routineFixesConsentFor(c, r.client_id));
}

/** One internal activity line for a fix the consent approved. A failure is said, never fatal. */
async function logRoutineActivity(c: pg.Client, r: Pending): Promise<void> {
  try {
    const reason = (JSON.parse(r.evidence_json ?? "null") as { lines?: string[] } | null)?.lines?.join("\n") ?? "";
    await c.query(
      `INSERT INTO client_activity_log (id, client_id, category, title, client_summary, internal_detail, visible_to_client, occurred_at, created_by)
       VALUES ($1, $2, 'google_ads', $3, NULL, $4, false, now(), $5)`,
      [randomUUID(), r.client_id, r.title, `Applied on the client's routine-fixes consent. Undo is on the finding.\n${reason}`, ACTOR],
    );
  } catch (e) {
    console.log(`   ⚠ activity log line not written: ${e instanceof Error ? e.message : e}`);
  }
}

/** One approved finding, start to finish. Exported so verify-routine-fixes can drive it. */
export async function applyOne(
  c: pg.Client,
  r: Pending,
  adapterFor: (platform: string) => GoogleAdsAdapter | MetaAdapter,
  dryRun: boolean,
): Promise<void> {
  // ── 0. Did the client ever agree to us changing this account? ─────────
  // Refused, not deferred: leaving it at 'approved' would park it under
  // "Approved — waiting on the worker" in the dashboard, which reads as a
  // slow worker rather than as a permission nobody ever asked for. Back to
  // 'proposed' with the reason on the timeline, and the morning audit files
  // it as a task naming the client and the fix.
  const authority = await adsWriteAuthorityFor(c, r.client_id);
  if (!authority.allowed) {
    tally.blocked++;
    console.log(`\n⛔ ${r.title}`);
    console.log(`   ${authority.clientName}: ads change authority is "${authority.value}" — the account is read-only. Nothing was applied.`);
    await logEvent(
      c, r.id, "apply_failed", ACTOR,
      `Refused: ${authority.clientName} has no ads change authority recorded (currently "${authority.value}"), so the account is treated as read-only and nothing was changed. Record what the client agreed to on their Paid campaigns tab, then approve again.`,
      null,
    );
    await c.query(`UPDATE ads_findings SET status = 'proposed', approved_by = NULL, approved_at = NULL WHERE id = $1`, [r.id]);
    return;
  }

  // ── 0b. R207: a raise that takes the month above the approved budget
  // needs standing consent that is still 'on', and must stay inside
  // approved + cap. Re-checked here, not trusted from approval time.
  const budgetRefusal = await budgetConsentRefusal(c, r);
  if (budgetRefusal) {
    tally.blocked++;
    console.log(`\n⛔ ${r.title}\n   ${budgetRefusal}`);
    await logEvent(c, r.id, "apply_failed", ACTOR, `Refused: ${budgetRefusal}`, null);
    await c.query(`UPDATE ads_findings SET status = 'proposed', approved_by = NULL, approved_at = NULL WHERE id = $1`, [r.id]);
    return;
  }

  const payload = JSON.parse(r.change_payload_json ?? "null") as Payload | null;

  // ── 0c. R208: routine-fixes consent, re-read right before the change.
  const routine = await routineApplyRefusal(c, r, payload);
  if (routine) {
    tally.blocked++;
    console.log(`\n⛔ ${r.title}\n   ${routine}`);
    await logEvent(c, r.id, "apply_failed", ACTOR, `Refused: ${routine}`, null);
    await c.query(`UPDATE ads_findings SET status = 'proposed', approved_by = NULL, approved_at = NULL WHERE id = $1`, [r.id]);
    return;
  }
  if (!payload?.op) {
    tally.failed++;
    await logEvent(c, r.id, "apply_failed", ACTOR, "No change payload on an approved finding.", null);
    return;
  }
  const adapter = adapterFor(r.platform);
  const accountId = r.platform === "google_ads" ? digitsOnly(r.account_id) : r.account_id;
  (adapter as GoogleAdsAdapter | MetaAdapter).bindAccount(accountId);
  console.log(`\n▶ ${r.title}`);
  console.log(`   approved by ${r.approved_by ?? "?"} · ${r.platform} [${accountId}] · op ${payload.op}`);

  // 1. Re-validate against the live account.
  const v = await adapter.validate(payload.op, payload.body);
  if (!v.ok) {
    tally.failed++;
    console.log(`   ✖ validation failed: ${v.message.slice(0, 400)}`);
    await logEvent(c, r.id, "apply_failed", ACTOR, `Validation failed: ${v.message.slice(0, 500)}`, null);
    // Back to proposed, not dismissed: the account changed under us and a
    // person should see the refreshed evidence, not lose the finding.
    await c.query(`UPDATE ads_findings SET status = 'proposed', approved_by = NULL, approved_at = NULL WHERE id = $1`, [r.id]);
    return;
  }
  console.log(`   ✅ validated${v.serverValidated ? " by the platform" : " locally only (platform has no dry-run endpoint)"}`);

  if (dryRun) { console.log(`   (dry run — not applied)`); return; }

  // 2. Before-metrics, taken BEFORE the mutate.
  const before = await adapter.verify(r.entity_type, r.entity_id, daysAgo(MEASURE_DAYS + 1), daysAgo(1));

  // 3 + 4. Apply, and insist on prior values.
  const protectedPatterns = await protectedPatternsFor(c, r.client_id);
  const out = r.platform === "google_ads"
    ? await (adapter as GoogleAdsAdapter).apply(payload.op, payload.body, protectedPatterns)
    : await adapter.apply(payload.op, payload.body);

  if (!out.ok || !out.priorValues) {
    tally.failed++;
    console.log(`   ✖ apply failed: ${out.message.slice(0, 400)}`);
    await logEvent(c, r.id, "apply_failed", ACTOR, out.priorValues ? out.message.slice(0, 500) : `No prior values were recorded, so the change was not treated as applied. ${out.message.slice(-300)}`, null);
    await c.query(`UPDATE ads_findings SET status = 'proposed', approved_by = NULL, approved_at = NULL WHERE id = $1`, [r.id]);
    return;
  }

  // 5. Record everything, and schedule the after-checks.
  await c.query(
    `UPDATE ads_findings SET
       status = 'verifying', applied_by = $2, applied_at = now(),
       applied_result_json = $3, rollback_json = $4, before_metrics_json = $5,
       verify_at_14 = now() + interval '14 days', verify_at_28 = now() + interval '28 days'
     WHERE id = $1`,
    [r.id, ACTOR, JSON.stringify(out.result), JSON.stringify(out.priorValues), JSON.stringify(before)],
  );
  await logEvent(
    c, r.id, "applied", ACTOR,
    `Applied. Reversal recorded; 14- and 28-day checks scheduled.`,
    JSON.stringify({ rollbackPlan: out.rollbackPlan, log: out.message.split("\n").slice(0, 40) }),
  );
  tally.applied++;
  if (r.approved_by === ROUTINE_APPROVER) await logRoutineActivity(c, r);
  console.log(`   ✅ APPLIED — reversible, after-checks scheduled`);
  for (const line of out.rollbackPlan) console.log(`      reverse: ${line}`);
}

async function main() {
  const dryRun = process.argv.slice(2).includes("--dry-run");
  const cfg = loadConfig();
  const api = new GoogleAdsApi({ client_id: cfg.clientId, client_secret: cfg.clientSecret, developer_token: cfg.developerToken });
  const google = new GoogleAdsAdapter(api, cfg);
  const meta = new MetaAdapter(loadMetaConfig());
  const adapterFor = (platform: string) => (platform === "meta" ? meta : google);

  const c = new pg.Client({ connectionString: cfg.databaseUrl });
  await c.connect();
  try {
    console.log(dryRun ? "DRY RUN — validating only, nothing will be applied.\n" : "Applying human-approved ads changes.\n");

    // ── 1. Rollbacks first ──────────────────────────────────────────────────
    // A person asking to undo something is more urgent than a person asking to
    // do something new, and doing rollbacks first means a bad apply from this
    // same run can be reversed on the next one without queueing behind it.
    const { rows: rollbacks } = await c.query<Pending>(
      `SELECT f.id, f.client_id, f.platform, f.account_id, f.entity_type, f.entity_id, f.title,
              f.change_payload_json, f.rollback_json, f.approved_by
         FROM ads_findings f
        WHERE f.status IN ('applied','verifying','won','lost')
          AND f.rollback_json IS NOT NULL
          AND EXISTS (
            SELECT 1 FROM ads_finding_events e
             WHERE e.finding_id = f.id AND e.action = 'rollback_requested'
               AND e.at > COALESCE((SELECT max(e2.at) FROM ads_finding_events e2
                                     WHERE e2.finding_id = f.id AND e2.action = 'rolled_back'), 'epoch'::timestamptz))`,
    );
    for (const r of rollbacks) {
      const adapter = adapterFor(r.platform);
      const accountId = r.platform === "google_ads" ? digitsOnly(r.account_id) : r.account_id;
      (adapter as GoogleAdsAdapter | MetaAdapter).bindAccount(accountId);
      console.log(`↩ rollback: ${r.title}`);
      if (dryRun) { console.log(`   (dry run — skipped)`); continue; }
      const out = await adapter.rollback(JSON.parse(r.rollback_json ?? "[]"));
      if (!out.ok) {
        console.log(`   ✖ failed: ${out.message.slice(0, 300)}`);
        await logEvent(c, r.id, "apply_failed", ACTOR, `Rollback failed: ${out.message.slice(0, 500)}`, null);
        continue;
      }
      await c.query(
        `UPDATE ads_findings SET status = 'reverted', reverted_by = $2, reverted_at = now() WHERE id = $1`,
        [r.id, ACTOR],
      );
      await logEvent(c, r.id, "rolled_back", ACTOR, "Prior values restored.", JSON.stringify(out.result));
      console.log(`   ✅ restored`);
      if (out.rollbackPlan.length) {
        console.log(`   ⚠ needs a person: ${out.rollbackPlan.join(" · ")}`);
      }
    }

    // ── 2. Approved changes ─────────────────────────────────────────────────
    const { rows: approved } = await c.query<Pending>(
      `SELECT id, client_id, platform, account_id, entity_type, entity_id, title,
              change_payload_json, rollback_json, approved_by, evidence_json
         FROM ads_findings
        WHERE status = 'approved' AND change_payload_json IS NOT NULL
        ORDER BY est_impact_cents DESC NULLS LAST`,
    );
    if (!approved.length && !rollbacks.length) {
      console.log("Nothing approved and nothing to roll back.");
      emitJobSummary(formatJobSummary({ approved: 0, applied: 0, failed: 0, blocked: 0, rollbacks: rollbacks.length }, "ran, nothing was waiting"));
      return;
    }

    tally.approved = approved.length;
    tally.rollbacks = rollbacks.length;

    for (const r of approved) await applyOne(c, r, adapterFor, dryRun);

    emitJobSummary(formatJobSummary(
      { approved: tally.approved, applied: tally.applied, failed: tally.failed, blocked: tally.blocked, rollbacks: tally.rollbacks },
      dryRun
        ? `dry run — ${tally.approved} approved change(s) validated, nothing applied`
        : `${tally.applied} applied, ${tally.failed} failed, ${tally.blocked} refused (no write authority or consent)`,
    ));
  } finally {
    await c.end();
  }
}

// Importing this (verify-routine-fixes) must not start a run.
if (process.argv[1] && /ads-apply-approved\.[tj]s$/.test(process.argv[1])) main().catch((e) => {
  const msg = e?.errors?.map((x: any) => x.message).join("; ") || (e instanceof Error ? e.message : String(e));
  console.error(msg);
  process.exit(1);
});
