#!/usr/bin/env tsx
import "dotenv/config";
import pg from "pg";
import { randomUUID } from "node:crypto";
import { GoogleAdsApi } from "google-ads-api";
import { loadConfig, digitsOnly } from "./config.js";
import { GoogleAdsAdapter } from "./ads/google-ads-adapter.js";
import type { PlatformAdapter } from "./ads/platform.js";
import { MetaAdapter, loadMetaConfig } from "./ads/meta-adapter.js";
import { logEvent, clientEconomicsFor } from "./ads/store.js";
import { emitJobSummary, formatJobSummary } from "./ads-operability.js";
import { changeWindowReading, OBSERVATIONAL_CAVEAT } from "./ads/change-window.js";
import { judge } from "./ads/outcome-judge.js";
import { matchedWindows, afterCheckDue, afterCheckNotBefore } from "./ads/matched-windows.js";
import { readCommercialLevels } from "./ads/commercial-outcomes.js";
import { competingChangeReason } from "./ads/competing-changes.js";
import { VerifyReadError } from "./ads/read-state.js";
import { appendOutcomeOnce } from "./ads/apply-baseline.js";
import type { LevelReading } from "./ads/budget-outcome.js";
import {
  episodesFrom, episodeKey, episodeDue, outcomeWindows, outcomeReading,
  OUTCOME_HORIZONS, outcomeYmd, type OutcomeEventFact,
} from "./ads/outcome-record.js";

/**
 * The after-check. This is the part that turns a pile of recommendations into
 * an institutional record of what actually works.
 *
 * When a change is applied, the apply job snapshots the 28 days BEFORE it and
 * schedules two checks, at 14 and 28 days. This job re-reads the same entity
 * over the equivalent window after the change and writes the comparison onto
 * the finding. Over a few months that accumulates into the thing no chat
 * session can have: a per-client, per-tactic history of what moved the number
 * and what didn't.
 *
 * A LOSS IS AS VALUABLE AS A WIN and is recorded exactly as plainly. The whole
 * point is to stop re-recommending something that has already been tried and
 * failed here.
 *
 * ── TWO ENTRY POINTS, ONE MEASUREMENT (2026-09-23) ─────────────────────────
 *
 * The paragraph above described a job that had never measured anything. The
 * three statuses it selects on — verifying, won, lost — are written in exactly
 * one place, `src/ads-apply-approved.ts`, after a successful apply, which
 * first asks `adsWriteAuthorityFor`. `clients.ads_write_authority` has no
 * default and is null on every client, so nothing has ever been applied that
 * way and pass one has always found nothing due.
 *
 * `ads_change_events` (v194) records EVERY change to an account, whoever made
 * it, so pass two measures what happened after a change we did not have to
 * make. It is a SECOND PASS OF THIS JOB rather than a second job: the verdict
 * words, the noise band and the caveat all come out of
 * `src/ads/outcome-record.ts`, so the two cannot drift into measuring the same
 * thing differently. Pass one keeps its own before-snapshot, which is better
 * evidence than a window read back off the feed, and it now judges against the
 * same band.
 *
 * Read-only against the platforms.
 *
 *   npm run ads-verify-outcomes
 */

const ACTOR = "ads-verify-outcomes";
const MEASURE_DAYS = 28;
const ymd = (d: Date) => d.toISOString().slice(0, 10);
const daysAgo = (n: number) => ymd(new Date(Date.now() - n * 86_400_000));
/**
 * Who else worked on this thing while we were measuring it.
 *
 * Reads ads_change_events and ads_change_scans — rows the change-history
 * capture job wrote. Both halves matter: the events say what landed, the scan
 * row says whether we were capturing at all, and with no scan row the reading
 * comes back "not known" rather than "clean". See src/ads/change-window.ts.
 *
 * `verify` measures the WHOLE ACCOUNT for any entity that is not a campaign
 * (GoogleAdsAdapter.verify), so the scope widens to match rather than
 * pretending the measurement was narrower than it was.
 */
async function windowSharedWith(
  c: pg.Client,
  platform: string,
  accountId: string,
  entityType: string,
  entityId: string,
  windowStart: Date,
  windowEnd: Date,
) {
  const wholeAccount = entityType !== "campaign";
  const campaignId = wholeAccount ? null : (entityId.split(":")[0] ?? "");
  const { rows: scans } = await c.query<{ covered_from: string }>(
    `SELECT covered_from FROM ads_change_scans WHERE platform = $1 AND account_id = $2`,
    [platform, accountId],
  );
  const { rows: events } = await c.query<{
    changed_at: Date; actor_kind: string; actor_internal: boolean | null; actor_email: string | null;
  }>(
    `SELECT changed_at, actor_kind, actor_internal, actor_email
       FROM ads_change_events
      WHERE platform = $1 AND account_id = $2
        AND changed_at >= $3 AND changed_at <= $4
        AND ($5::text IS NULL OR campaign_id = $5)`,
    [platform, accountId, windowStart, windowEnd, campaignId && /^\d+$/.test(campaignId) ? campaignId : null],
  );
  return changeWindowReading({
    coveredFrom: scans[0]?.covered_from ? new Date(`${scans[0].covered_from}T00:00:00.000Z`) : null,
    windowStart,
    windowEnd,
    wholeAccount,
    events: events.map((e) => ({
      changedAt: e.changed_at,
      actorKind: e.actor_kind,
      actorInternal: e.actor_internal,
      actorEmail: e.actor_email,
    })),
  });
}

/**
 * ── PASS TWO: what happened after every change, not only after ours ────────
 *
 * How many measurements one run may take. Each is two platform reads, and a
 * first run on an account with a month of captured history could otherwise
 * try several hundred in one go. Whatever is left is REPORTED and picked up
 * tomorrow — a cap that hides its own backlog is a job that looks finished.
 */
const MAX_OUTCOME_READS = 40;

/** How far back this reads its own stored events. The platform keeps
 *  change_event for 30 days, but OUR rows persist, so the record deepens past
 *  that on its own and an episode that has just reached its 28-day horizon is
 *  still in range. */
const EPISODE_LOOKBACK_DAYS = 120;

interface OutcomeAccount { clientId: string; platform: string; accountId: string }

async function measureChangeFeed(
  c: pg.Client,
  adapterFor: (platform: string) => PlatformAdapter & { bindAccount(id: string): void },
): Promise<{ accounts: number; episodes: number; measured: number; deferred: number }> {
  const since = new Date(Date.now() - EPISODE_LOOKBACK_DAYS * 86_400_000);
  const { rows: accounts } = await c.query<OutcomeAccount>(
    `SELECT DISTINCT client_id AS "clientId", platform, account_id AS "accountId"
       FROM ads_change_events WHERE changed_at >= $1`,
    [since],
  );
  let episodes = 0;
  let measured = 0;
  let deferred = 0;

  for (const acct of accounts) {
    // Everything captured for the account, in one read. The episode grouping
    // is pure and lives in src/ads/outcome-record.ts.
    const { rows: evs } = await c.query<{
      changed_at: Date; campaign_id: string | null; resource_type: string | null;
      operation: string | null; actor_kind: string; actor_internal: boolean | null; actor_email: string | null;
    }>(
      `SELECT changed_at, campaign_id, resource_type, operation, actor_kind, actor_internal, actor_email
         FROM ads_change_events
        WHERE platform = $1 AND account_id = $2 AND changed_at >= $3
        ORDER BY changed_at ASC`,
      [acct.platform, acct.accountId, since],
    );
    const { rows: scans } = await c.query<{ covered_from: string }>(
      `SELECT covered_from FROM ads_change_scans WHERE platform = $1 AND account_id = $2`,
      [acct.platform, acct.accountId],
    );
    const coveredFrom = scans[0]?.covered_from ? new Date(`${scans[0].covered_from}T00:00:00.000Z`) : null;

    const facts: OutcomeEventFact[] = evs.map((e) => ({
      changedAt: e.changed_at,
      campaignId: e.campaign_id,
      resourceType: e.resource_type,
      operation: e.operation,
      actorKind: e.actor_kind,
      actorInternal: e.actor_internal,
    }));
    const eps = episodesFrom(facts);
    episodes += eps.length;

    // What we already measured, so a second run writes nothing and costs no
    // platform read at all.
    const { rows: doneRows } = await c.query<{ episode_key: string; horizon_days: number }>(
      `SELECT episode_key, horizon_days FROM ads_change_outcomes WHERE platform = $1 AND account_id = $2`,
      [acct.platform, acct.accountId],
    );
    const done = new Set(doneRows.map((d) => `${d.episode_key}|${d.horizon_days}`));

    const now = new Date();
    for (const ep of eps) {
      const key = episodeKey(acct.accountId, ep.campaignId, ep.start);
      for (const horizon of OUTCOME_HORIZONS) {
        if (done.has(`${key}|${horizon}`)) continue;
        if (!episodeDue(ep, horizon, now)) continue;
        if (measured >= MAX_OUTCOME_READS) { deferred += 1; continue; }

        const windows = outcomeWindows(ep, horizon);
        // A campaign episode measures that campaign; an account-level one
        // measures the account, which is also what the adapter does for any
        // entity that is not a campaign.
        const wholeAccount = !ep.campaignId;
        const entityType = wholeAccount ? "account" : "campaign";
        const entityId = ep.campaignId || "";

        // Every other captured change on the same entity inside the after
        // window — an account-level change touches every campaign, so it
        // counts against a campaign episode too.
        const otherAfter = facts
          .filter((e) => !ep.events.includes(e))
          .filter((e) => wholeAccount || e.campaignId === ep.campaignId || e.campaignId === null)
          .filter((e) => e.changedAt >= windows.afterStart && e.changedAt <= windows.afterEnd)
          .map((e) => ({ changedAt: e.changedAt, actorKind: e.actorKind, actorInternal: e.actorInternal, actorEmail: null }));

        // OUR OWN APPLIED FINDING IS THE SPECIAL CASE THAT KNOWS WHAT IT
        // CHANGED. Where one landed inside the episode on the same entity, the
        // record says so and names the finding, rather than reporting our own
        // work back to us as somebody else's.
        const { rows: ours } = await c.query<{ id: string; title: string }>(
          `SELECT id, title FROM ads_findings
            WHERE platform = $1 AND account_id = $2 AND applied_at IS NOT NULL
              AND applied_at >= $3 AND applied_at <= $4
              AND ($5::text = '' OR entity_id LIKE $5 || '%')
            ORDER BY applied_at ASC LIMIT 1`,
          [acct.platform, acct.accountId, ep.start, ep.end, entityId],
        );

        let before: { conversions: number; costMicros: number } | null = null;
        let after: { conversions: number; costMicros: number } | null = null;
        try {
          const adapter = adapterFor(acct.platform);
          adapter.bindAccount(acct.accountId);
          const b = await adapter.verify(entityType, entityId, outcomeYmd(windows.beforeStart), outcomeYmd(windows.beforeEnd));
          const a = await adapter.verify(entityType, entityId, outcomeYmd(windows.afterStart), outcomeYmd(windows.afterEnd));
          before = { conversions: Number(b.metrics.conversions ?? 0), costMicros: Number(b.metrics.costMicros ?? 0) };
          after = { conversions: Number(a.metrics.conversions ?? 0), costMicros: Number(a.metrics.costMicros ?? 0) };
        } catch (e) {
          // A read that failed is not a window with no figures in it. The
          // reading says it could not be measured; nothing is stored as a
          // nought, and tomorrow's run tries again because nothing was written.
          console.log(`   could not read the window: ${e instanceof Error ? e.message : String(e)}`);
          continue;
        }
        measured += 1;

        const reading = outcomeReading({
          episode: ep, horizonDays: horizon, windows, before, after,
          coveredFrom, otherChangesAfter: otherAfter, wholeAccount,
          ourFindingTitle: ours[0]?.title ?? null, now,
        });

        // NO ADDRESS IS STORED HERE. ads_change_events keeps actor_email
        // because the cadence sentence is made of "one person working steadily
        // against two people working past each other"; this table is a record
        // somebody may quote months later, so it holds counts and no
        // identities at all.
        await c.query(
          `INSERT INTO ads_change_outcomes (
             id, client_id, platform, account_id, episode_key, entity_type, entity_id, horizon_days,
             episode_start, episode_end, change_count, by_hand, by_api, from_outside, resource_types,
             our_finding_id, verdict, conv_before, conv_after, cost_before_micros, cost_after_micros,
             relative_change, noise_band, window_shared, other_changes_after, what, headline, basis, measured_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28, now())
           ON CONFLICT (platform, account_id, episode_key, horizon_days) DO NOTHING`,
          [
            randomUUID(), acct.clientId, acct.platform, acct.accountId, key, entityType, entityId, horizon,
            ep.start, ep.end, ep.events.length, ep.byHand, ep.byApi, ep.fromOutside,
            ep.resourceTypes.join(",") || null, ours[0]?.id ?? null, reading.verdict,
            before.conversions, after.conversions, before.costMicros, after.costMicros,
            reading.relativeChange, reading.mde, reading.shared, reading.otherChangesAfter,
            reading.what, reading.headline, reading.basis,
          ],
        );
        console.log(`   ${horizon}d ${reading.verdict.toUpperCase()} — ${reading.what} ${reading.headline}`);
      }
    }
  }
  return { accounts: accounts.length, episodes, measured, deferred };
}

async function main() {
  const cfg = loadConfig();
  const api = new GoogleAdsApi({ client_id: cfg.clientId, client_secret: cfg.clientSecret, developer_token: cfg.developerToken });
  const google = new GoogleAdsAdapter(api, cfg);
  const meta = new MetaAdapter(loadMetaConfig());

  const c = new pg.Client({ connectionString: cfg.databaseUrl });
  await c.connect();
  try {
    // Both horizons in one pass: a row is due at 14 days and again at 28, and
    // outcomes_json holds one entry per horizon so both are kept.
    const { rows } = await c.query<{
      id: string; platform: string; account_id: string; entity_type: string; entity_id: string;
      client_id: string; finding_type: string; title: string; est_impact_cents: number | null;
      before_metrics_json: string | null; outcomes_json: string | null;
      verify_at_14: Date | null; verify_at_28: Date | null; applied_at: Date | null;
    }>(
      `SELECT id, client_id, platform, account_id, entity_type, entity_id, finding_type, title, est_impact_cents,
              before_metrics_json, outcomes_json, verify_at_14, verify_at_28, applied_at
         FROM ads_findings
        WHERE status IN ('verifying','won','lost')
          AND (verify_at_14 <= now() OR verify_at_28 <= now())`,
    );
    if (!rows.length) {
      // Nothing applied through our own queue is the NORMAL state and always
      // has been — see the header. It is no longer the end of the run: pass
      // two below measures what happened after every captured change.
      console.log("No finding after-check is due.");
    } else {
      console.log(`${rows.length} finding(s) with an after-check due. READ-ONLY — nothing is changed in any account.\n`);
    }

    let checked = 0;
    for (const r of rows) {
      const existing: any[] = r.outcomes_json ? JSON.parse(r.outcomes_json) : [];
      const outcomesBefore = r.outcomes_json;
      const done = new Set(existing.map((o) => o.horizonDays));
      const appliedAt = r.applied_at;
      if (!appliedAt) { console.log(`▶ ${r.title}\n   no applied_at on record, so no matched window can be drawn — skipped, nothing recorded`); continue; }
      const now = new Date();
      const due: number[] = [];
      for (const h of OUTCOME_HORIZONS) {
        if (done.has(h)) continue;
        // Due only once the after-window AND the conversion-lag allowance have
        // passed, counted from the day the change was applied. Never from today.
        if (afterCheckDue(appliedAt, h, now)) due.push(h);
        else console.log(`   ${r.title}: ${h}d check waits until ${afterCheckNotBefore(appliedAt, h)} (after-window plus conversion lag)`);
      }
      if (!due.length) continue;

      const adapter = r.platform === "meta" ? meta : google;
      const accountId = r.platform === "google_ads" ? digitsOnly(r.account_id) : r.account_id;
      adapter.bindAccount(accountId);

      const stored = r.before_metrics_json ? JSON.parse(r.before_metrics_json) : {};
      console.log(`▶ ${r.title}`);

      for (const horizon of due) {
        // MATCHED WINDOWS, anchored to the day it was applied: the N days
        // ending the day before, the N days starting the day after. Retries
        // derive the same dates because nothing here reads today's date.
        const w = matchedWindows(appliedAt, horizon);
        let before: { metrics: Record<string, number> }, after: { metrics: Record<string, number> };
        let levels: LevelReading[] = [];
        let baselineSource = "read again for the matched dates";
        try {
          // The baseline taken at apply time for this horizon, where it was
          // taken for the same anchor. Rows applied before that was recorded
          // are re-read for the matched dates rather than scaled from 28 days.
          const sb = stored?.windows?.[String(horizon)];
          if (sb && stored.anchor === w.anchor && sb.metrics) baselineSource = "taken at apply time";
          before = sb && stored.anchor === w.anchor && sb.metrics
            ? { metrics: sb.metrics }
            : await adapter.verify(r.entity_type, r.entity_id, w.beforeStart, w.beforeEnd);
          after = await adapter.verify(r.entity_type, r.entity_id, w.afterStart, w.afterEnd);
          if (r.finding_type === "budget_limited") {
            const accB = await adapter.verify("account", accountId, w.beforeStart, w.beforeEnd);
            const accA = await adapter.verify("account", accountId, w.afterStart, w.afterEnd);
            levels = await readCommercialLevels(c, r.client_id, w, {
              beforeMicros: Number(accB.metrics.costMicros), afterMicros: Number(accA.metrics.costMicros),
            });
          }
        } catch (e) {
          // Failed, partial or unavailable: NO verdict and NOTHING stored for
          // this horizon, so the next run retries the same dates.
          const kind = e instanceof VerifyReadError ? e.kind : "failed";
          console.log(`   ${horizon}d: could not read (${kind}): ${e instanceof Error ? e.message : String(e)} — no verdict recorded, will retry`);
          continue;
        }
        const beforeScaled: Record<string, number> = { ...before.metrics };

        // The client's cost ceiling, where one is on record. null means none
        // recorded (unknown), never "no limit".
        const econ = await clientEconomicsFor(c, r.client_id, w.afterEnd);

        // WAS THE WINDOW OURS ALONE? Another change inside the before or after
        // window (an observed change-history event, or another finding we
        // applied to the same campaign) withholds the verdict, and names it.
        const sharedAfter = await windowSharedWith(
          c, r.platform, accountId, r.entity_type, r.entity_id,
          new Date(`${w.afterStart}T00:00:00.000Z`), new Date(`${w.afterEnd}T23:59:59.000Z`),
        );
        const sharedBefore = await windowSharedWith(
          c, r.platform, accountId, r.entity_type, r.entity_id,
          new Date(`${w.beforeStart}T00:00:00.000Z`), new Date(`${w.beforeEnd}T23:59:59.000Z`),
        );
        const shared = sharedAfter;
        const campaignKey = r.entity_id.split(":")[0] ?? "";
        const { rows: rivals } = await c.query<{ title: string; applied_at: Date }>(
          `SELECT title, applied_at FROM ads_findings
            WHERE client_id = $1 AND platform = $2 AND account_id = $3 AND id <> $4
              AND applied_at IS NOT NULL AND applied_at >= $5::date AND applied_at < ($6::date + 1)
              AND ($7::text = '' OR entity_id LIKE $7 || '%' OR entity_type <> 'campaign')
            ORDER BY applied_at ASC LIMIT 1`,
          [r.client_id, r.platform, r.account_id, r.id, w.beforeStart, w.afterEnd, r.entity_type === "campaign" ? campaignKey : ""],
        );
        const competing = competingChangeReason({
          otherFinding: rivals[0] ? { title: rivals[0].title, appliedAt: rivals[0].applied_at } : null,
          beforeShared: sharedBefore.contaminated, afterShared: sharedAfter.contaminated,
        });
        const { verdict, observedCents, note } = judge(r.finding_type, beforeScaled, after.metrics, r.est_impact_cents, econ.cplCeilingCents, { levels, competing });

        // The caveat rides on EVERY verdict, clean window or not: a pre/post
        // comparison with nothing held back observes, it does not prove.
        const fullNote = `${note} ${shared.note} ${OBSERVATIONAL_CAVEAT}`;
        const entry = {
          checkedAt: new Date().toISOString(), horizonDays: horizon,
          windows: w, baselineSource,
          before: beforeScaled, after: after.metrics,
          predictedCents: r.est_impact_cents, observedCents, verdict, note: fullNote,
          windowContaminated: shared.contaminated === true || sharedBefore.contaminated === true ? true : (shared.contaminated === null || sharedBefore.contaminated === null ? null : false),
          otherChangesInWindow: shared.otherChanges,
          otherChangesByHand: shared.byHand,
          otherChangesFromOutside: shared.fromOutsideTheCompany,
          otherChangeActors: shared.actors,
        };
        existing.splice(0, existing.length, ...appendOutcomeOnce(existing, entry));
        console.log(`   ${horizon}d: ${verdict.toUpperCase()} — ${fullNote}`);
        await logEvent(c, r.id, "verified", ACTOR, `${horizon}-day check: ${verdict}. ${fullNote}`, JSON.stringify({ horizon, windows: w, before: beforeScaled, after: after.metrics, sharedWindow: { contaminated: shared.contaminated, otherChanges: shared.otherChanges } }));
      }

      // The 28-day verdict is the one that settles it; before that a 14-day
      // read is a progress note, not a conclusion.
      const settled = existing.find((o) => o.horizonDays === 28);
      const status = settled ? (settled.verdict === "inconclusive" ? "applied" : settled.verdict) : "verifying";
      // Idempotent per (finding, window): the write only lands if nobody else
      // wrote outcomes since this run read them, so an overlapping run cannot
      // add a second row or change a verdict already recorded.
      if (existing.length > (outcomesBefore ? JSON.parse(outcomesBefore).length : 0)) {
        const res = await c.query(
          `UPDATE ads_findings SET outcomes_json = $2, status = $3 WHERE id = $1 AND outcomes_json IS NOT DISTINCT FROM $4`,
          [r.id, JSON.stringify(existing), status, outcomesBefore],
        );
        if (!res.rowCount) { console.log("   another run recorded an outcome first — this one is dropped, nothing overwritten"); continue; }
      }
      checked++;
    }
    // ── Pass two. Every captured change, not only the ones we made. ──
    const feed = await measureChangeFeed(c, (platform) => (platform === "meta" ? meta : google));
    const prose = feed.measured > 0 || checked > 0
      ? `${checked} of ${rows.length} due finding(s) given an after-check; ${feed.measured} change episode(s) measured across ${feed.accounts} account(s)`
      : feed.episodes > 0
        ? `ran; nothing was due — ${feed.episodes} captured episode(s) are either already measured or not yet old enough`
        : "ran; no change history has been captured yet, so there is nothing to measure";
    emitJobSummary(formatJobSummary({
      due: rows.length, checked,
      accounts: feed.accounts, episodes: feed.episodes, measured: feed.measured, deferred: feed.deferred,
    }, feed.deferred > 0 ? `${prose}; ${feed.deferred} left for tomorrow (one run's cap)` : prose));
  } finally {
    await c.end();
  }
}

main().catch((e) => { console.error(e instanceof Error ? e.message : e); process.exit(1); });
