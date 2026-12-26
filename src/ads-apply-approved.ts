#!/usr/bin/env tsx
import "dotenv/config";
import pg from "pg";
import { GoogleAdsApi } from "google-ads-api";
import { loadConfig, digitsOnly } from "./config.js";
import { GoogleAdsAdapter } from "./ads/google-ads-adapter.js";
import { MetaAdapter, loadMetaConfig } from "./ads/meta-adapter.js";
import { logEvent, protectedPatternsFor, adsWriteAuthorityFor, budgetRaiseConsentFor } from "./ads/store.js";
import { googleRaiseRefusal } from "./ads/budget-position.js";
import { isPullback, isRestore, pullbackApplyRefusal, restoreApplyRefusal } from "./ads/budget-pullback.js";
import { readPullbackInput } from "./ads/budget-pullback-run.js";
import { budgetConsentVerdict } from "./ads/budget-consent.js";
import { guardApprovedBatch } from "./ads/apply-guards.js";
import { applyRefusal } from "./ads/autonomy/store.js";
import { limitedWrite } from "./ads/ops/limits-apply.js";
import { unrecordedApply } from "./ads/ops/change-limits.js";
import { observe, resultUnknown, type Target } from "./ads/ops/settle.js";
import { settleUnclear, startDetail } from "./ads/ops/settle-run.js";
import { planUndo } from "./ads/ops/undo-settle.js";
import { autoRequestRefusal, fileAutoUndos, monitorExperiments } from "./ads/ops/undo-run.js";
import { isAutomationApproval } from "./ads/autonomy/recheck.js";
import { gatherOpsFacts } from "./ads/ops/facts.js";
import { OPEN_ROLLBACKS_SQL, settleRollback, UNDO_NEEDS_PERSON } from "./ads/ops/rollback-settle.js";
import { matchedWindows } from "./ads/matched-windows.js";
import { readApplyBaseline } from "./ads/apply-baseline.js";
import { emitJobSummary, formatJobSummary } from "./ads-operability.js";
import { printScorecard, printScorecardSafely } from "./ads/acceptance-load.js";

/**
 * Drains human-approved findings, and human-requested rollbacks.
 *
 * THE ONLY WAY A CHANGE REACHES A LIVE AD ACCOUNT. Nothing in this file decides
 * anything: it acts on a status a person set by pressing Approve in the
 * dashboard, and on a rollback a person requested. An agent cannot put a row
 * into 'approved' — that route is session-authenticated and role-gated.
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
 *   npm run ads-apply-approved -- --dry-run   (validate only, apply nothing; then prints the acceptance scorecard)
 */

const ACTOR = "ads-apply-approved";

/** Window length used for the before/after comparison, in days. */

/** Counted for the heartbeat note, so a quiet hour is distinguishable from a
 *  dead job (see src/ads-operability.ts). */
const tally = { approved: 0, applied: 0, failed: 0, blocked: 0, rollbacks: 0 };

interface Pending {
  id: string; client_id: string; platform: string; account_id: string;
  entity_type: string; entity_id: string; title: string;
  change_payload_json: string | null; rollback_json: string | null;
  approved_by: string | null;
  finding_type?: string; evidence_json?: string | null;
}

/** Null = fine to apply. Otherwise the recorded reason. */
async function budgetConsentRefusal(c: pg.Client, r: Pending, google: GoogleAdsAdapter): Promise<string | null> {
  let payload: { op?: string; body?: unknown } | null;
  try { payload = JSON.parse(r.change_payload_json ?? "null"); } catch { return null; }
  if (payload?.op !== "budgets") return null;
  // R215: a pull-back is re-read live: the budget unchanged and the month still over.
  // A restore of the system's own cut has its own check, from the recorded cuts; every other raise goes on below.
  if (isPullback(r.evidence_json) || isRestore(r.evidence_json)) {
    if (r.platform !== "google_ads") return "only Google Ads budgets are lowered automatically. Nothing was changed.";
    try {
      const { rows } = await c.query<{ external_id: string }>(
        `SELECT external_id FROM connector_mappings WHERE client_id = $1 AND source = 'google_ads' AND enabled = true AND btrim(COALESCE(external_id,'')) <> ''`, [r.client_id]);
      const input = await readPullbackInput(c, { clientId: r.client_id, accountIds: rows.map((m) => m.external_id), customerFor: (id) => google.handle(id), now: new Date() });
      return (isRestore(r.evidence_json) ? restoreApplyRefusal : pullbackApplyRefusal)(input, payload.body, r.evidence_json);
    } catch {
      return "could not read the month again, so the budget was not lowered. Nothing was changed.";
    }
  }
  if (r.platform === "google_ads") {
    return googleRaiseRefusal(c, {
      findingId: r.id, clientId: r.client_id, accountId: digitsOnly(r.account_id), body: payload.body,
      customerFor: (id) => google.handle(id), now: new Date(),
    });
  }
  let m: Record<string, number> | undefined;
  try { m = (JSON.parse(r.evidence_json ?? "null") as { metrics?: Record<string, number> } | null)?.metrics; } catch { return null; }
  const after = m?.accountMonthlyAfterCents;
  const approved = m?.approvedBudgetMonthlyCents;
  if (after == null || approved == null || !(after > approved)) return null;
  return budgetConsentVerdict(after, approved, await budgetRaiseConsentFor(c, r.client_id));
}

/** `api` is handed in only by the end-to-end check, which gives it a fake platform. */
export async function main(argv: string[] = process.argv.slice(2), api?: GoogleAdsApi) {
  const dryRun = argv.includes("--dry-run");
  const cfg = loadConfig();
  api ??= new GoogleAdsApi({ client_id: cfg.clientId, client_secret: cfg.clientSecret, developer_token: cfg.developerToken });
  const google = new GoogleAdsAdapter(api, cfg);
  const meta = new MetaAdapter(loadMetaConfig());
  const adapterFor = (platform: string) => (platform === "meta" ? meta : google);

  const c = new pg.Client({ connectionString: cfg.databaseUrl });
  await c.connect();
  try {
    console.log(dryRun ? "DRY RUN — validating only, nothing will be applied.\n" : "Applying human-approved ads changes.\n");

    // ── 0. Undos the system asks for itself. Each needs its own grant, which nobody has by default; both file a
    // request on the same path a person's undo takes, just below.
    if (!dryRun) {
      const customerFor = (id: string) => google.handle(id);
      await fileAutoUndos(c, { customerFor, actor: ACTOR, now: new Date(), log: (l) => console.log(l) }).catch((e) => console.log(`automatic undo: could not read: ${e.message}`));
      await monitorExperiments(c, { customerFor, actor: ACTOR, now: new Date(), log: (l) => console.log(l) }).catch((e) => console.log(`bidding tests: could not read: ${e.message}`));
    }

    // Before anything is sent: what became of writes whose result is not known.
    if (!dryRun) {
      await settleUnclear(c, { customerFor: (id) => google.handle(id), actor: ACTOR, now: new Date(), log: (l) => console.log(l) })
        .catch((e) => console.log(`unclear writes: could not read: ${e.message}`));
    }

    // ── 1. Rollbacks first ──────────────────────────────────────────────────
    // A person asking to undo something is more urgent than a person asking to
    // do something new, and doing rollbacks first means a bad apply from this
    // same run can be reversed on the next one without queueing behind it.
    const { rows: rollbacks } = await c.query<Pending>(OPEN_ROLLBACKS_SQL, [UNDO_NEEDS_PERSON]);
    for (const r of rollbacks) {
      const adapter = adapterFor(r.platform);
      const accountId = r.platform === "google_ads" ? digitsOnly(r.account_id) : r.account_id;
      (adapter as GoogleAdsAdapter | MetaAdapter).bindAccount(accountId);
      console.log(`↩ rollback: ${r.title}`);
      if (dryRun) { console.log(`   (dry run — skipped)`); continue; }
      // One run at a time: an undo another run is still sending is not one that got no answer.
      const key = `ads-apply:${r.id}`;
      if (!(await c.query<{ ok: boolean }>(`SELECT pg_try_advisory_lock(hashtext($1)) AS ok`, [key])).rows[0]?.ok) continue;
      try {
        const held = await autoRequestRefusal(c, r.id, r.client_id).catch(() => "could not read whether the automatic undo is still allowed");
        if (held) { console.log(`   ⛔ ${held}`); continue; }
        const plan = await planUndo(c, { findingId: r.id, platform: r.platform, priorValues: JSON.parse(r.rollback_json ?? "[]"), customer: () => google.handle(accountId), now: new Date() });
        if (plan.kind === "wait") { console.log(`   ⏳ the last undo got no answer, too soon to try again`); continue; }
        if (plan.kind === "hold") {
          await settleRollback(c, r.id, ACTOR, { ok: true, message: "", result: null, rollbackPlan: [`${plan.found}. Check the account.`] });
          console.log(`   ⚠ held for a person: ${plan.found}`);
          continue;
        }
        let out = { ok: true, message: "", result: { confirmedFromAccount: true } as unknown, rollbackPlan: [] as string[] };
        if (plan.kind === "send") {
          await logEvent(c, r.id, "rollback_started", ACTOR, "Sending the undo to the platform.", null);
          out = await adapter.rollback(plan.priorValues);
          if (!out.ok && resultUnknown(out.message)) {
            await logEvent(c, r.id, "rollback_unclear", ACTOR, `The platform did not say whether the undo happened: ${out.message.slice(0, 300)}`, null);
            console.log(`   ? result unknown, a later run reads the account: ${out.message.slice(0, 300)}`);
            continue;
          }
        }
        const settled = await settleRollback(c, r.id, ACTOR, out);
        if (settled === "failed") console.log(`   ✖ failed: ${out.message.slice(0, 300)}`);
        else if (settled === "manual") console.log(`   ⚠ not finished, needs a person: ${out.rollbackPlan.join(" · ")}`);
        else console.log(`   ✅ restored`);
      } finally {
        await c.query(`SELECT pg_advisory_unlock(hashtext($1))`, [key]);
      }
    }

    // ── 2. Approved changes ─────────────────────────────────────────────────
    const { rows: approved } = await c.query<Pending>(
      `SELECT id, client_id, platform, account_id, entity_type, entity_id, title,
              change_payload_json, rollback_json, approved_by, finding_type, evidence_json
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

    // Refusals that look across the whole batch, before anything is touched.
    const parse = (t: string | null | undefined) => { try { return t ? JSON.parse(t) : null; } catch { return null; } };
    const guards = guardApprovedBatch(approved.map((r) => ({
      id: r.id, findingType: r.finding_type ?? "", accountKey: `${r.platform}:${r.account_id}`,
      payload: parse(r.change_payload_json),
      evidenceMetrics: parse(r.evidence_json)?.metrics ?? null,
      pullback: isPullback(r.evidence_json),
    })));

    for (const r of approved) {
      // ── 00. Not another run's finding. Two overlapping runs read the same
      // approved rows; a session-level advisory lock per finding plus a fresh
      // status read means only one of them applies it.
      const lockKey = `ads-apply:${r.id}`;
      const { rows: lk } = await c.query<{ ok: boolean }>(`SELECT pg_try_advisory_lock(hashtext($1)) AS ok`, [lockKey]);
      if (!lk[0]?.ok) { console.log(`\n⏭ ${r.title}: another run holds this finding — skipped`); continue; }
      try {
        const { rows: still } = await c.query(`SELECT 1 FROM ads_findings WHERE id = $1 AND status = 'approved'`, [r.id]);
        if (!still.length) { console.log(`\n⏭ ${r.title}: no longer approved (another run got there first) — skipped`); continue; }
        await applyOne(r);
      } finally {
        await c.query(`SELECT pg_advisory_unlock(hashtext($1))`, [lockKey]);
      }
    }

    async function applyOne(r: Pending) {
      // Sent by an earlier run and not yet settled from the account: never sent again meanwhile.
      if (!dryRun && await unrecordedApply(c, r.id)) {
        tally.blocked++;
        console.log(`\n⏳ ${r.title}: an earlier send is not settled yet — skipped`);
        return;
      }

      // ── 000. Batch guards: contradiction, stacked budget, rank-limited.
      const g = guards.refused.get(r.id);
      if (g) {
        tally.blocked++;
        console.log(`\n⛔ ${r.title}\n   ${g.reason}`);
        await logEvent(c, r.id, "apply_failed", ACTOR, g.reason, null);
        // Contradictions and rank-limited go back to 'proposed' so a person
        // sees them; a stacked step simply stays approved for the next run.
        if (g.kind !== "stacked") {
          await c.query(`UPDATE ads_findings SET status = 'proposed', approved_by = NULL, approved_at = NULL WHERE id = $1`, [r.id]);
        }
        return;
      }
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
      const budgetRefusal = await budgetConsentRefusal(c, r, google);
      if (budgetRefusal) {
        tally.blocked++;
        console.log(`\n⛔ ${r.title}\n   ${budgetRefusal}`);
        await logEvent(c, r.id, "apply_failed", ACTOR, `Refused: ${budgetRefusal}`, null);
        await c.query(`UPDATE ads_findings SET status = 'proposed', approved_by = NULL, approved_at = NULL WHERE id = $1`, [r.id]);
        return;
      }

      const payload = JSON.parse(r.change_payload_json ?? "null") as { op: string; body: unknown } | null;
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

      // The added operations are checked against the client's own records.
      const facts = r.platform === "google_ads"
        ? await gatherOpsFacts(c, { clientId: r.client_id, accountId, automation: isAutomationApproval(r.approved_by) })
        : null;

      // 1. Re-validate against the live account.
      const v = r.platform === "google_ads"
        ? await google.validate(payload.op, payload.body, [], facts)
        : await adapter.validate(payload.op, payload.body);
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

      // Stop switches bind every change; an automated approval is also
      // re-checked. Read fresh each time it is called.
      const recheck = () => applyRefusal(c, {
        findingId: r.id, clientId: r.client_id, platform: r.platform, accountId,
        approvedBy: r.approved_by, payload, evidenceJson: r.evidence_json, findingType: r.finding_type,
      });

      if (dryRun) {
        console.log(`   autonomy check: ${(await recheck()) ?? "would pass"}`);
        console.log(`   (dry run — not applied)`);
        return;
      }

      // 2. Before-metrics, taken BEFORE the mutate.
      // A failed read is "could not read", never a window of zeros: with no
      // baseline the change is not made, the finding stays approved, and the
      // next run tries again.
      // Matched baselines for the 14- and 28-day checks, anchored to the day
      // of the change: the N days ending yesterday. Both are read now, so the
      // after-check compares like with like instead of scaling 28 days down.
      const anchorAt = new Date();
      const base = await readApplyBaseline(adapter, r.entity_type, r.entity_id, anchorAt);
      if (!base.ok) {
        tally.failed++;
        console.log(`   ✖ ${base.reason}`);
        // One line per distinct reason, not one per hourly retry.
        const { rows: last } = await c.query<{ detail: string | null }>(
          `SELECT note AS detail FROM ads_finding_events WHERE finding_id = $1 AND action = 'apply_failed' ORDER BY at DESC LIMIT 1`, [r.id],
        ).catch(() => ({ rows: [] as { detail: string | null }[] }));
        if (last[0]?.detail !== base.reason) await logEvent(c, r.id, "apply_failed", ACTOR, base.reason, null);
        return;
      }
      const w28 = base.windows["28"]!;
      const before = { metrics: w28.metrics, windowStart: w28.windowStart, windowEnd: w28.windowEnd };
      const baselineWindows = base.windows;

      // 3 + 4. Apply, and insist on prior values.
      const protectedPatterns = await protectedPatternsFor(c, r.client_id);

      // Last thing before the mutate, so a switch pressed a second ago counts.
      const refusal = await recheck();
      if (refusal) {
        tally.blocked++;
        console.log(`   ⛔ ${refusal}`);
        await logEvent(c, r.id, "apply_failed", ACTOR, refusal, null);
        await c.query(`UPDATE ads_findings SET status = 'proposed', approved_by = NULL, approved_at = NULL WHERE id = $1`, [r.id]);
        return;
      }

      // R207: budgets, bids and targets are also held to the limits that count across runs, under the
      // client's lock, so the write and its record (steps 3 to 5) happen before anyone else reads them.
      const limited = await limitedWrite(c, {
        clientId: r.client_id, payload, approvedBy: r.approved_by, evidenceJson: r.evidence_json, platform: r.platform,
        customer: () => google.handle(accountId), now: new Date(),
      }, async (moves) => {
      // Written first: if the record after the platform write fails, this is what stops a second send.
      // With what the account holds now, so an unclear result can be settled by reading it again.
      let prior: Target[] | null = null;
      try {
        prior = r.platform === "google_ads" ? await observe(await google.handle(accountId), payload.op, payload.body) : null;
      } catch (e) {
        tally.failed++;
        await logEvent(c, r.id, "apply_failed", ACTOR, `Could not read the account before writing, so nothing was sent: ${(e instanceof Error ? e.message : String(e)).slice(0, 200)}`, null);
        return;
      }
      await logEvent(c, r.id, "apply_started", ACTOR, "Sending this change to the platform.",
        startDetail(moves, payload, prior, { ...before, windows: baselineWindows }, anchorAt));
      const out = r.platform === "google_ads"
        ? await (adapter as GoogleAdsAdapter).apply(payload.op, payload.body, protectedPatterns, facts)
        : await adapter.apply(payload.op, payload.body);

      if ((!out.ok || !out.priorValues) && resultUnknown(out.message)) {
        tally.failed++;
        console.log(`   ? result unknown, a later run reads the account: ${out.message.slice(0, 300)}`);
        await logEvent(c, r.id, "apply_unclear", ACTOR, `The platform did not say whether this happened: ${out.message.slice(0, 300)}`, null);
        return;
      }

      if (!out.ok || !out.priorValues) {
        tally.failed++;
        console.log(`   ✖ apply failed: ${out.message.slice(0, 400)}`);
        await logEvent(c, r.id, "apply_failed", ACTOR, out.priorValues || out.createdAds ? out.message.slice(0, 500) : "No prior values were recorded, so the change was not treated as applied.",
          out.createdAds ? JSON.stringify({ createdAds: out.createdAds }) : null);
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
        [r.id, ACTOR, JSON.stringify(out.result), JSON.stringify(out.priorValues), JSON.stringify({ ...before, anchor: matchedWindows(anchorAt, 14).anchor, windows: baselineWindows })],
      );
      await logEvent(
        c, r.id, "applied", ACTOR,
        `Applied. Reversal recorded; 14- and 28-day checks scheduled.`,
        // Kept here as well: applying a reopened finding again replaces rollback_json, and what a model wrote must stay on record.
        JSON.stringify({ rollbackPlan: out.rollbackPlan, log: out.message.split("\n").slice(0, 40), createdAds: (out.priorValues as { kind?: string }[]).filter((p) => p.kind === "ads_created") }),
      );
      tally.applied++;
      console.log(`   ✅ APPLIED — reversible, after-checks scheduled`);
      for (const line of out.rollbackPlan) console.log(`      reverse: ${line}`);
      });
      if (limited) {
        tally.blocked++;
        console.log(`   ⛔ ${limited}`);
        await logEvent(c, r.id, "apply_failed", ACTOR, limited, null);
        await c.query(`UPDATE ads_findings SET status = 'proposed', approved_by = NULL, approved_at = NULL WHERE id = $1`, [r.id]);
      }
    }
    emitJobSummary(formatJobSummary(
      { approved: tally.approved, applied: tally.applied, failed: tally.failed, blocked: tally.blocked, rollbacks: tally.rollbacks },
      dryRun
        ? `dry run — ${tally.approved} approved change(s) validated, nothing applied`
        : `${tally.applied} applied, ${tally.failed} failed, ${tally.blocked} refused before any change`,
    ));
  } finally {
    await c.end();
    // Dry run only: the acceptance scorecard, read-only and unable to change the result.
    if (dryRun) await printScorecardSafely(() => printScorecard(cfg.databaseUrl));
  }
}

if (process.argv[1] && /ads-apply-approved\.(ts|js)$/.test(process.argv[1])) {
  main().catch((e) => {
    const msg = e?.errors?.map((x: any) => x.message).join("; ") || (e instanceof Error ? e.message : String(e));
    console.error(msg);
    process.exit(1);
  });
}
