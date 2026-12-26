#!/usr/bin/env tsx
import "dotenv/config";
import pg from "pg";
import { randomUUID } from "node:crypto";
import { GoogleAdsApi } from "google-ads-api";
import { loadConfig, digitsOnly } from "./config.js";
import { evaluateAudit, platformSignals, ADS_RULESET_VERSION, type DerivedFinding } from "./ads/rules.js";
import { accountingLines } from "./ads/run-accounting.js";
import { pairKey, unrecheckableTypes, NOT_AUDITED_PREFIX, type NotRechecked } from "./ads/sweep-plan.js";
import { buildRunSummary, failureReason, type AdsRunSummary, type ClosedRecord, type RunOutcome } from "./ads/run-summary.js";
import { refineNarrative } from "./ads/narrative.js";
import { attachOpFindings, PHRASE_FINDING_TYPE } from "./ads/ops/detect.js";
import { GoogleAdsAdapter } from "./ads/google-ads-adapter.js";
import { MetaAdapter, loadMetaConfig } from "./ads/meta-adapter.js";
import {
  appliedListItems, upsertFinding, sweepResolved, supersedeFindings, mappedAccounts, writeRunRecord, sweepUnauditedAccounts, unauditedMappings, normaliseAccountId, protectedPatternsFor, brandPatternsFor, competitorNamesFor, clientEconomicsFor,
  outcomeFeedFactsFor, clientServicesFor, researchFactsFor, phoneDemandFor, seoTargetsFor,
} from "./ads/store.js";
import type { PlatformAdapter } from "./ads/platform.js";
import { gatherExactNegatives } from "./ads/ops/exact-negatives-read.js";
import { FINDING_TYPE as EXACT_NEGATIVE_TYPE } from "./ads/ops/exact-negatives.js";
import { collectionOf, writeCollectionRun, type Collection } from "./ads/autonomy/collection.js";
import { emitJobSummary, formatJobSummary } from "./ads-operability.js";
import { planSeeds, seedSourceLine } from "./ads/keyword-sourcing.js";

/**
 * The cadenced deep audit — the job that gives the ads analysis a memory.
 *
 * Read-only against the platforms. It pulls evidence through each adapter, runs
 * the DETERMINISTIC rules over it, and upserts the results into ads_findings,
 * where the lifecycle rules in src/ads/store.ts decide what a re-detection
 * means: refresh an open finding, leave a dismissed one alone unless its
 * evidence genuinely moved, never disturb a change that is in flight.
 *
 * Nothing here writes to an ad account. Findings that carry a change payload
 * sit at 'proposed' until a person presses Approve in the dashboard.
 *
 *   npm run ads-findings                                  (every mapped client)
 *   npm run ads-findings -- --client=ohio-community-health
 *   npm run ads-findings -- --dry-run                     (evaluate, write nothing)
 */

const ACTOR = "ads-findings-run";
/** Findings at or above this monthly impact are worth waking someone for. */
const DIGEST_FLOOR_CENTS = 25_000;      // $250/month
/** …and at or above this, they are filed as a task, not just a notification. */
const URGENT_FLOOR_CENTS = 100_000;     // $1,000/month

const usd = (cents: number) => `$${Math.round(cents / 100).toLocaleString()}`;
/** Mirrors shared/schema.ts clientSlug(): web_inquiries is keyed by it. */
/** A phrase finding's title quotes words people searched, which the run log never prints. */
const logTitle = (f: { findingType: string; title: string }) => (f.findingType === "phrase_negative_term" ? f.title.replace(/"[^"]*" in/, "a phrase in") : f.title);
/** A `leads_month` impact is enquiries x 100, so it is never printed as money. */
const impactPerMonth = (f: { estImpactCents: number; impactUnit: string }) =>
  (f.impactUnit === "leads_month" ? `${(f.estImpactCents / 100).toFixed(1)} enquiries/mo` : `${usd(f.estImpactCents)}/mo`);
const slugify = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

function ninetyDayWindow(): { start: string; end: string } {
  const d = (offsetDays: number) => new Date(Date.now() - offsetDays * 86_400_000).toISOString().slice(0, 10);
  return { start: d(90), end: d(1) };
}

/** What one account's audit did, kept so the run can write its receipt. */
interface AuditedAccount {
  findings: DerivedFinding[];
  created: number;
  reopened: number;
  startedAt: Date;
  /** read | read_nothing. A failure never gets this far: it throws. */
  outcome: Extract<RunOutcome, "read" | "read_nothing">;
  reason: string | null;
  summary: AdsRunSummary;
}

async function auditOne(
  c: pg.Client,
  adapter: PlatformAdapter,
  platform: string,
  clientId: string,
  clientName: string,
  accountId: string,
  dryRun: boolean,
  collected: (read: Parameters<typeof collectionOf>[0]["input"]) => Promise<void>,
): Promise<AuditedAccount> {
  const startedAt = new Date();
  const { start, end } = ninetyDayWindow();
  const protectedPatterns = await protectedPatternsFor(c, clientId);
  console.log(`\n${"═".repeat(72)}\n${clientName} · ${platform} [${accountId}]\n${"═".repeat(72)}`);
  if (protectedPatterns.length) console.log(`  protected terms: ${protectedPatterns.join(", ")}`);

  const platformInput = await adapter.read({ accountId, windowStart: start, windowEnd: end, protectedPatterns });
  await collected(platformInput);
  // Two keyword numbers, because they are two different lists and one of them
  // used to stand in for the other. `keywords` is what SPENT in the window, cut
  // at the top spenders; `existingKeywords` is what the account HOLDS, read
  // whole. A run where the second is missing is a run where the dedupe and the
  // quality-score count are both working from the first, which is why it says
  // so rather than printing one figure.
  const held = platformInput.existingKeywords;
  console.log(`  read: ${platformInput.campaigns.length} campaigns · ${platformInput.searchTerms.length} search terms`
    + ` · ${platformInput.keywords.length} keywords with spend${platformInput.keywordsTruncated ? " (cut — the pull came back full)" : ""}`
    + ` · ${held == null ? "keyword list UNREAD" : `${held.length} keywords held`}`
    // "UNREAD" and "0 in place" are different facts and the line says which.
    // A failed negatives read makes the waste rule silent for this account, so
    // a run that reports no negative-keyword findings has two possible causes
    // and this is the only thing that tells them apart.
    + ` · ${platformInput.existingNegatives == null ? "negatives UNREAD"
      : platformInput.negativesByCampaign == null ? `${platformInput.existingNegatives.size} negatives, NONE PLACEABLE`
      : `${platformInput.existingNegatives.size} negatives in place`}`
    + ` · ${platformInput.ads.length} ads`);

  // What the CLIENT has recorded about what a customer is worth. The adapter
  // does not read it and should not: it is not the ad platform's to know, and
  // keeping it out of the adapter keeps that file one vendor's API. Merged on
  // here so the rules see one input, which is what keeps them pure.
  const economics = await clientEconomicsFor(c, clientId, end);
  // And what the record already holds about those leads becoming customers —
  // also Postgres, also nothing to do with the ad platform.
  //
  // ONLY WHERE THIS SYSTEM CAPTURES THIS PLATFORM'S CLICK IDENTIFIER.
  // `outcomeFeedFactsFor` counts `web_inquiries.gclid`, which is Google's. No
  // column anywhere holds Meta's, so gathering these facts on a Meta account
  // would hand the rules a chain that is empty because it does not exist, and
  // the reading would report "not one lead carries a click id" on every Meta
  // account and send somebody to fix the wrong platform's tagging. Not
  // gathered is the honest input and the reading already handles it.
  const signals = platformSignals(platform);
  const outcomes = signals.clickIdOnLead
    ? await outcomeFeedFactsFor(c, clientId, slugify(clientName), start, end)
    : null;
  // What this client actually SELLS, what demand has already been researched
  // for them, and how their enquiries arrive. All three are Postgres reads and
  // none of them is the ad platform's to know — the same reason `economics`
  // is merged on here rather than pulled inside an adapter.
  //
  // The services list is the gate on the keyword-gap reading: a derived
  // candidate is never returned by `clientServicesFor`, so an unconfirmed list
  // produces no gap rows and the reading says which answer is missing.
  const services = await clientServicesFor(c, clientId);
  const research = await researchFactsFor(c, clientId);
  // THE KEYWORDS SOMEBODY ALREADY CHOSE FOR THIS CLIENT, and they go in first.
  // Null here is a read that failed, [] is a client who has chosen none, and
  // the gap reading says which — they lead to different acts.
  const seoTargets = await seoTargetsFor(c, clientId);
  const phone = await phoneDemandFor(c, slugify(clientName), start, end);
  // The client's own name, for the landing-page check only: the front page is
  // right for a search for the company. Null where unread, and then no keyword
  // is let through as a brand.
  const brandPatterns = await brandPatternsFor(c, clientId);
  // Other providers' names somebody typed for this client; the quality-score
  // row judges a keyword on one of them on its cost instead. Null = none typed.
  const competitorNames = await competitorNamesFor(c, clientId);
  const appliedItems = await appliedListItems(c, clientId, platform, accountId);
  const input = { ...platformInput, appliedItems, economics, outcomes, services, research, seoTargets, phone, brandPatterns, competitorNames };
  console.log(
    `  goal: ${economics.cplCeilingCents != null ? `$${(economics.cplCeilingCents / 100).toFixed(2)} cost-per-lead ceiling (${economics.cplCeilingMonth})` : "no cost-per-lead ceiling recorded"}`
    + ` · ${economics.customerValueCents != null ? `$${(economics.customerValueCents / 100).toFixed(2)} a customer` : "no customer value recorded"}`
    + ` · ${economics.closeRatePct != null ? `${economics.closeRatePct}% close rate` : "no close rate recorded"}`,
  );
  console.log(
    `  outcomes: ${outcomes == null
      ? (signals.clickIdOnLead ? "not gathered" : `not asked — nothing here captures a ${platform} click id on a lead`)
      : `${outcomes.gclidLeadsInWindow}/${outcomes.leadsInWindow} leads carry a click id · ${outcomes.crmRowsInWindow} reached the CRM · ${outcomes.wonInWindow} won over ${outcomes.wonWindowMonths} month(s)`}`,
  );
  console.log(
    `  bidding: ${platformInput.conversionLag == null
      ? "conversion lag not read by this adapter"
      : `${platformInput.conversionLag.length} lag bucket row(s)`}`
    + ` · ${platformInput.dailyConversions == null
      ? "no day-by-day series, so a tracking break cannot be dated"
      : `${platformInput.dailyConversions.length} day(s) of series`}`
    + ` · ${platformInput.searchTermSpendByCampaign == null
      ? "search-term coverage unread"
      : `${Object.keys(platformInput.searchTermSpendByCampaign).length} campaign(s) with search-term spend`}`,
  );
  const t = platformInput.tracking;
  console.log(
    `  tracking: ${t == null
      ? (signals.conversionConfig
          ? "not read by this adapter"
          : "no conversion-action configuration exists on this platform to read")
      : `${t.status ?? "status unread"} · ${t.actions == null ? "conversion actions unread" : `${t.actions.length} conversion action(s)`}`}`,
  );
  if (platformInput.adSets?.length) {
    const limited = platformInput.adSets.filter((a) => /LIMITED/i.test(a.learningStatus ?? "")).length;
    console.log(`  learning: ${platformInput.adSets.length} ad set(s) read · ${limited} the platform says it does not expect to settle`);
  }

  // Deterministic first. The rules decide everything true about the account.
  console.log(
    `  services: ${services.services == null
      ? `none confirmed${services.candidatesWaiting ? ` (${services.candidatesWaiting} candidate(s) waiting to be ticked)` : ""} — no keyword-gap reading`
      : `${services.services.length} confirmed${services.confirmedBy ? ` by ${services.confirmedBy}` : ""}${services.confirmedAt ? ` on ${services.confirmedAt}` : ""}`}`,
  );
  // WHICH OF THOSE MAY SEED RESEARCH, and every one held back named. A
  // recorded service that is too broad to expand from is skipped for SEEDING
  // and for nothing else — it stays on the record and still rules out what it
  // rules out. A seed dropped with nobody told is the failure this prints
  // against.
  if (services.services != null && research?.keywords != null) {
    const plan = planSeeds({
      targets: seoTargets,
      services: services.services,
      accountTerms: [
        ...platformInput.searchTerms.filter((t) => t.conversions > 0).map((t) => t.term),
        ...(seoTargets ?? []).map((t) => t.keyword),
      ],
      research: research.keywords.map((k) => ({ keyword: k.keyword, intent: k.intent, volume: k.volume })),
    });
    console.log(`  seeds: ${seedSourceLine(plan) ?? "nothing on this client's record can seed research"}`);
    for (const sd of plan.seeds.slice(0, 12)) {
      console.log(`    · ${sd.source === "target" ? "their list" : "a service"} "${sd.phrase}" — ${sd.band}`);
    }
    if (plan.seeds.length > 12) console.log(`    · …and ${plan.seeds.length - 12} more`);
    for (const sk of plan.heldBack) console.log(`    · skipped "${sk.service}" — ${sk.mark}: ${sk.basis}`);
    if (plan.duplicateServices > 0) {
      console.log(`    · ${plan.duplicateServices} recorded service(s) say the same phrase as a keyword already on their list, so were not seeded twice`);
    }
  }
  console.log(
    `  their own list: ${seoTargets == null
      ? "could not be read this run"
      : seoTargets.length === 0
        ? "nobody has put a keyword on this client's tracking list"
        : `${seoTargets.length} recorded keyword(s)`}`,
  );
  console.log(
    `  research: ${research?.keywords == null
      ? "none stored for this client"
      : `${research.keywords.length} keyword(s) from the run of ${research.ranAt ?? "an unknown date"}`}`
    + ` · enquiries: ${phone == null || phone.totalLeads == null
      ? "lead feed not read"
      : `${phone.phoneLeads}/${phone.totalLeads} by phone`}`,
  );

  const { findings: rulesFindings, accounting } = evaluateAudit(input);
  // WHAT WAS DROPPED OR ROUTED, BY NAME. A finding that stops appearing because
  // the account already handled it is the point; one that stops appearing with
  // nobody told is the failure. Every drop is printed here.
  for (const l of accountingLines(accounting)) console.log(`  ${l}`);
  // Then, and only then, the language seam — which today is identity.
  const refined = refineNarrative(rulesFindings);
  const { engine } = refined;
  // R208: exact negatives, one finding per term, filed as proposed like any other.
  let exactUnread: string | null = null;
  let exactFindings: DerivedFinding[] = [];
  if (platform === "google_ads" && platformInput.campaigns.length > 0) {
    try {
      const exact = await gatherExactNegatives({
        c, customer: await (adapter as GoogleAdsAdapter).handle(accountId), clientId, clientName, accountId,
        platformInput: { ...platformInput, economics, services },
      });
      exactFindings = exact.findings;
      exactUnread = exact.unread;
      const tally = new Map<string, number>();
      for (const x of exact.candidates) for (const b of x.blockedBy) tally.set(b, (tally.get(b) ?? 0) + 1);
      for (const x of exact.candidates) if (x.thresholdsUsed.expectedBlock === "not_enough_data") tally.set("not_enough_data", (tally.get("not_enough_data") ?? 0) + 1);
      console.log(`  exact negatives: ${exact.candidates.length} term(s) judged, ${exactFindings.length} eligible`
        + (tally.size ? ` · blocked: ${Array.from(tally, ([k, n]) => `${k} ${n}`).join(", ")}` : "")
        + (exactUnread ? ` · ${exactUnread}` : ""));
    } catch (e) {
      exactUnread = `could not read: ${e instanceof Error ? e.message : e}`;
      console.log(`  exact negatives: ${exactUnread}`);
    }
  }
  // The findings that carry a payload for the added operations (docs/ads-operations.md).
  let opFindings: DerivedFinding[] = [];
  let opUnread = new Map<string, string>();
  if (platform === "google_ads" && platformInput.campaigns.length > 0) {
    try {
      const ops = await attachOpFindings({
        c, customer: await (adapter as GoogleAdsAdapter).handle(accountId), clientId, accountId,
        input, findings: refined.findings, accounting,
      });
      opFindings = ops.added;
      opUnread = ops.unreadTypes;
      for (const l of ops.log) console.log(`  ${l}`);
    } catch (e) {
      const why = `could not read: ${e instanceof Error ? e.message : e}`;
      opUnread = new Map([[PHRASE_FINDING_TYPE, why], ["keyword_gap", why]]);
      console.log(`  ads operations: ${why}`);
    }
  }
  const findings = [...refined.findings, ...exactFindings, ...opFindings];
  console.log(`  rules v${ADS_RULESET_VERSION} produced ${findings.length} finding(s) · narrative engine: ${engine}`);

  const present = new Set<string>();
  const upserts: { id: string; title: string; outcome: "created" | "refreshed" | "reopened" | "left_dismissed" | "left_in_flight" }[] = [];
  let created = 0, reopened = 0;
  for (const f of findings) {
    const impact = f.estImpactCents ? ` (${impactPerMonth(f)})` : "";
    if (dryRun) {
      console.log(`    · [${f.findingType}] ${logTitle(f)}${impact}`);
      continue;
    }
    const r = await upsertFinding(c, clientId, platform, accountId, f, ACTOR);
    // The PAIR is the key a finding lives under. The sweep used to compare the
    // entity id alone, and three rules share the bare campaign id.
    present.add(pairKey(r.entityId, f.findingType));
    upserts.push({ id: r.id, title: f.title, outcome: r.outcome });
    if (r.outcome === "created") created++;
    if (r.outcome === "reopened") reopened++;
    console.log(`    · ${r.outcome.padEnd(16)} [${f.findingType}] ${logTitle(f)}${impact}`);
    if (engine !== "rules") {
      await c.query(`UPDATE ads_findings SET narrative_engine = $2 WHERE id = $1`, [r.id, engine]);
    }
  }

  const closed: ClosedRecord[] = [];
  let notRechecked: NotRechecked[] = [];

  // A sharper reading of a fact closes the weaker row it replaced, BY NAME and
  // BEFORE the sweep. The sweep's own sentence is "the condition cleared on its
  // own", which is false here: the condition did not clear, it got a better
  // explanation, and a row somebody is working must never disappear under a
  // reason that is not true. Going first means the sweep finds it already
  // closed and leaves it alone.
  if (!dryRun) {
    const items = findings.flatMap((f) => f.supersedes ?? []);
    if (items.length) {
      const replaced = await supersedeFindings(c, clientId, platform, accountId, items, ACTOR);
      closed.push(...replaced);
      if (replaced.length) console.log(`    · ${replaced.length} finding(s) replaced by a sharper reading of the same campaign`);
    }
  }

  // Only sweep when we actually SAW the account. A read that returns nothing,
  // from a dormant adapter, an expired token or a permissions change, is
  // indistinguishable from an account with no problems, and sweeping on it
  // would close every open finding the client has. Requiring at least one
  // campaign makes "we looked and it's clean" the only case that sweeps.
  let outcome: AuditedAccount["outcome"] = "read";
  let reason: string | null = null;
  if (!dryRun && input.campaigns.length > 0) {
    // A rule that could not run is not a rule that found nothing: rows of a type
    // whose input was unread or cut short are left, and said to be.
    const unrecheckable = unrecheckableTypes({
      negativesRead: accounting.negativesRead,
      keywordsTruncated: platformInput.keywordsTruncated,
      searchTermsTruncated: platformInput.searchTermsTruncated,
    });
    if (exactUnread) unrecheckable.set(EXACT_NEGATIVE_TYPE, exactUnread);
    for (const [type, why] of opUnread) unrecheckable.set(type, why);
    // Filed and closed by the daily spend read (ads/budget-pullback-run.ts), not by this audit.
    unrecheckable.set("budget_return", "worked out by the daily spend read");
    const swept = await sweepResolved(c, clientId, platform, accountId, present, ACTOR, { currentRuleset: ADS_RULESET_VERSION, unrecheckable });
    closed.push(...swept.closed);
    notRechecked = swept.notRechecked;
    const byKind = (w: string) => swept.closed.filter((x) => x.why === w).length;
    if (swept.closed.length) {
      console.log(`    · ${swept.closed.length} finding(s) closed: ${byKind("cleared")} the audit no longer finds them`
        + `${byKind("rule_update") ? `, ${byKind("rule_update")} after a rule update (ruleset ${ADS_RULESET_VERSION})` : ""}`);
    }
    for (const n of notRechecked) {
      console.log(`    · ${n.count} ${n.findingType} row(s) left open and NOT re-checked this run: ${n.why}`);
    }
  } else if (!dryRun) {
    outcome = "read_nothing";
    reason = "The read came back with no campaigns, so nothing was closed. Rows from earlier runs stay as they were.";
    console.log(`    · read returned no campaigns, so not sweeping: that is indistinguishable from a failed read`);
  }

  const summary = buildRunSummary({ upserts, closed, accounting, notRechecked });
  return { findings, created, reopened, startedAt, outcome, reason, summary };
}

/**
 * File the genuinely urgent ones as tasks in the same "Data readiness" project
 * the morning audit already uses, keyed so a re-run updates rather than
 * duplicates. Deliberately NOT one task per finding: the review screen is where
 * findings live, and a task is only for the ones big enough that nobody should
 * be able to not notice them.
 */
async function fileUrgentTasks(c: pg.Client, clientId: string, clientName: string): Promise<number> {
  const { rows } = await c.query<{ id: string; title: string; est_impact_cents: number; finding_type: string }>(
    // `impact_unit = 'usd_month'` is not a tidy-up: URGENT_FLOOR_CENTS is a
    // DOLLAR floor and est_impact_cents holds leads x 100 on a leads_month
    // row, so without it a growth finding would be compared against a money
    // threshold and, if it ever cleared one, described as "$N/month" below.
    // Two units in one column need the unit in the WHERE.
    `SELECT id, title, est_impact_cents, finding_type FROM ads_findings
      WHERE client_id = $1 AND status IN ('open','proposed') AND est_impact_cents >= $2
        AND impact_unit = 'usd_month'
      ORDER BY est_impact_cents DESC`,
    [clientId, URGENT_FLOOR_CENTS],
  );
  let filed = 0;
  for (const r of rows) {
    const key = `ads-finding:${r.id}`;
    const { rows: exists } = await c.query(
      `SELECT id FROM commitments WHERE client_id = $1 AND source = 'ads-audit' AND external_id = $2`,
      [clientId, key],
    );
    const title = `Ads: ${r.title}`;
    const description = `Estimated ${usd(r.est_impact_cents)}/month. Review the evidence and the proposed change on ${clientName}'s Ads tab, then Approve or Dismiss with a reason.\n\nThis task closes itself when the finding is actioned.`;
    if (exists.length) {
      await c.query(
        `UPDATE commitments SET title = $3, description = $4, last_updated_at = now()
          WHERE client_id = $1 AND source = 'ads-audit' AND external_id = $2 AND status <> 'complete'`,
        [clientId, key, title, description],
      );
      // The finding has always carried a `task_id` column and this job never
      // wrote it, so the task it filed was only ever derivable by rebuilding
      // the external_id. The dashboard's queue reads `task_id` to say who is
      // holding the work, so a row filed before this stamp reads as never
      // written up. Backfilled here on every run rather than migrated.
      await c.query(`UPDATE ads_findings SET task_id = $2 WHERE id = $1 AND task_id IS DISTINCT FROM $2`,
        [r.id, (exists[0] as { id: string }).id]);
      continue;
    }
    const taskId = randomUUID();
    await c.query(
      `INSERT INTO commitments (id, client_id, priority, title, description, owner_type, owner_name, status, category, workstream, due_date, source, external_id)
       VALUES ($1, $2, 'P1', $3, $4, 'bs_llc', 'BS LLC', 'not_started', 'ongoing', 'Paid Search', to_char(now() + interval '5 days', 'YYYY-MM-DD'), 'ads-audit', $5)`,
      [taskId, clientId, title, description, key],
    );
    await c.query(`UPDATE ads_findings SET task_id = $2 WHERE id = $1`, [r.id, taskId]);
    filed++;
  }

  // Close the task the moment its finding leaves the review queue — the same
  // self-healing the morning audit does, so nobody chases something already done.
  await c.query(
    `UPDATE commitments SET status = 'complete', completed_at = now(), last_updated_at = now(),
            description = coalesce(description,'') || E'\n\nAuto-closed: the finding has been actioned.'
      WHERE client_id = $1 AND source = 'ads-audit' AND status <> 'complete'
        -- Scoped to finding-keyed tasks only. 'ads-audit' also carries the
        -- vendor-brief tasks (external_id 'ads-brief:…'), which close on their
        -- own verification check, not on this one.
        AND external_id LIKE 'ads-finding:%'
        AND external_id NOT IN (
          SELECT 'ads-finding:' || id FROM ads_findings
           WHERE client_id = $1 AND status IN ('open','proposed'))`,
    [clientId],
  );
  return filed;
}

/**
 * Queue a digest through the team-notification path that already exists, rather
 * than inventing a second one. Never emails a client — these go to the internal
 * roster only.
 */
async function queueDigest(c: pg.Client, lines: string[]): Promise<number> {
  if (!lines.length) return 0;
  const { rows: recipients } = await c.query<{ email: string }>(
    `SELECT email FROM users WHERE role IN ('exec','am_lead') AND email IS NOT NULL AND btrim(email) <> ''`,
  );
  if (!recipients.length) return 0;
  const body = lines.join("\n");
  for (const r of recipients) {
    await c.query(
      `INSERT INTO team_notifications (id, user_email, kind, title, body, url, status)
       VALUES ($1, $2, 'digest', $3, $4, '/#/clients', 'pending')`,
      [randomUUID(), r.email, `Ads findings: ${lines.length} above ${usd(DIGEST_FLOOR_CENTS)}/mo`, body],
    );
  }
  return recipients.length;
}

async function main() {
  const argv = process.argv.slice(2);
  const onlyClient = (argv.find((a) => a.startsWith("--client="))?.slice(9) || "").trim();
  const dryRun = argv.includes("--dry-run");
  const cfg = loadConfig();
  const runStartedAt = new Date();
  const runId = process.env.GITHUB_RUN_ID || randomUUID();

  const api = new GoogleAdsApi({ client_id: cfg.clientId, client_secret: cfg.clientSecret, developer_token: cfg.developerToken });
  const google = new GoogleAdsAdapter(api, cfg);
  const meta = new MetaAdapter(loadMetaConfig());

  const c = new pg.Client({ connectionString: cfg.databaseUrl });
  await c.connect();
  try {
    console.log(dryRun
      ? "DRY RUN — evidence is pulled and rules evaluated, but nothing is written."
      : "Running the ads findings audit. READ-ONLY against every ad platform; nothing is applied.");
    console.log(`Meta adapter: ${meta.capabilities().credentialed ? "credentialed" : "dormant (no META_ACCESS_TOKEN)"}`);

    const digest: string[] = [];
    let totalCreated = 0, totalReopened = 0;
    // Counted so the heartbeat can say what this run actually looked at. A run
    // that succeeded across ZERO accounts produces the same empty screen as a
    // clean week and means nothing at all — `accounts` and `read` are what let
    // the morning audit tell those apart (src/ads-operability.ts).
    let accounts = 0, accountsRead = 0, totalFindings = 0, totalClosed = 0, accountsFailed = 0;
    /** Every account this run ATTEMPTED, whether or not the read worked. A
     *  failed account is still an audited one: its rows are not orphans. */
    const audited = new Set<string>();
    /** Accounts the run did not audit, and why, so each gets a receipt. */
    const skipped = new Map<string, { clientId: string; platform: string; accountId: string; reason: string; closed: ClosedRecord[] }>();
    const skipKey = (platform: string, clientId: string, accountId: string) => `${platform}\u0000${clientId}\u0000${normaliseAccountId(accountId)}`;

    for (const [platform, adapter, source] of [
      ["google_ads", google as PlatformAdapter, "google_ads"],
      ["meta", meta as PlatformAdapter, "meta"],
    ] as const) {
      const credentialed = adapter.capabilities().credentialed;
      for (const u of await unauditedMappings(c, source, onlyClient || undefined)) {
        skipped.set(skipKey(platform, u.clientId, u.accountId), {
          clientId: u.clientId, platform, accountId: u.accountId, reason: `Not audited this run: ${u.why}.`, closed: [],
        });
      }
      const targets = await mappedAccounts(c, source, onlyClient || undefined);
      if (!targets.length) { console.log(`\nNo mapped ${platform} accounts${onlyClient ? ` for ${onlyClient}` : ""}.`); continue; }
      accounts += targets.length;

      for (const t of targets) {
        const accountId = platform === "google_ads" ? digitsOnly(t.accountId) : t.accountId;
        audited.add(skipKey(platform, t.clientId, accountId));
        const accountStart = new Date();
        // One row per account attempted, whether or not the read worked.
        let recorded = false;
        const record = async (input: Parameters<typeof collectionOf>[0]["input"], error?: string) => {
          if (dryRun || recorded) return;
          recorded = true;
          const read: Collection = collectionOf({ platform, credentialed, input, failedReads: input ? adapter.failedReads ?? new Set() : new Set(), error });
          const failed = await writeCollectionRun(c, { runId, clientId: t.clientId, platform, accountId, startedAt: accountStart, ...read });
          if (failed) console.log(`    ⚠ ${failed}`);
        };
        try {
          const r = await auditOne(c, adapter, platform, t.clientId, t.clientName, accountId, dryRun, record);
          accountsRead++;
          totalCreated += r.created; totalReopened += r.reopened;
          totalFindings += r.findings.length;
          totalClosed += r.summary.counts.closedCleared + r.summary.counts.closedRuleUpdate + r.summary.counts.closedReplaced;
          for (const f of r.findings) {
            if (f.estImpactCents >= DIGEST_FLOOR_CENTS) {
              digest.push(`${t.clientName} · ${impactPerMonth(f)} · ${f.title}`);
            }
          }
          if (!dryRun) {
            const filed = await fileUrgentTasks(c, t.clientId, t.clientName);
            if (filed) console.log(`    · ${filed} urgent finding(s) filed as P1 tasks`);
            // A platform with no credential reads nothing by design: that is a
            // skip with a reason, not a quiet account.
            const dormant = !credentialed && r.outcome === "read_nothing";
            const failed = await writeRunRecord(c, {
              clientId: t.clientId, platform, accountId, startedAt: r.startedAt, scoped: Boolean(onlyClient),
              ruleset: ADS_RULESET_VERSION,
              outcome: dormant ? "skipped" : r.outcome,
              reason: dormant ? `Not audited this run: no ${platform === "meta" ? "Meta" : platform} access token on the worker.` : r.reason,
              summary: r.summary,
            });
            if (failed) console.log(`    ⚠ ${failed}`);
          }
        } catch (e) {
          // One account's credentials or API hiccup must not take the whole
          // weekly run down for every other client.
          accountsFailed++;
          console.log(`  ⚠ ${t.clientName} [${accountId}] failed: ${e instanceof Error ? e.message : e}`);
          await record(null, failureReason(e));
          if (!dryRun) {
            const failed = await writeRunRecord(c, {
              clientId: t.clientId, platform, accountId, startedAt: accountStart, scoped: Boolean(onlyClient),
              ruleset: ADS_RULESET_VERSION, outcome: "failed", reason: failureReason(e), summary: null,
            });
            if (failed) console.log(`    ⚠ ${failed}`);
          }
        }
      }
    }

    // Accounts the audit no longer reads keep whatever they had open, and
    // nothing ever looks at those rows again. Closed here, by name, behind a
    // breaker. Only on a full run that read at least one account: a scoped run
    // proves nothing about the rest of the book, and a run that read nothing
    // proves nothing about the mappings.
    if (!dryRun && !onlyClient && accountsRead > 0) {
      const { plan, closedByGroup } = await sweepUnauditedAccounts(c, audited, ACTOR);
      if (plan.refused) console.log(`\n⚠ ${plan.refusal}`);
      for (const g of closedByGroup) {
        totalClosed += g.closed.length;
        console.log(`\n${g.closed.length} row(s) closed on ${g.group.platform} account ${g.group.accountId} (${g.group.clientId}): ${g.reason}`);
        const k = skipKey(g.group.platform, g.group.clientId, g.group.accountId);
        const prev = skipped.get(k);
        skipped.set(k, {
          clientId: g.group.clientId, platform: g.group.platform, accountId: g.group.accountId,
          reason: prev?.reason ?? g.reason.split(". ")[0]!.replace(NOT_AUDITED_PREFIX, "Not audited") + ".",
          closed: g.closed,
        });
      }
    }
    if (!dryRun) {
      for (const sk of Array.from(skipped.values())) {
        if (audited.has(skipKey(sk.platform, sk.clientId, sk.accountId))) continue;
        const summary = buildRunSummary({
          upserts: [], closed: sk.closed,
          accounting: {
            promotionsBlocked: [], negativesRead: false, negativeSourcesUnread: [], landing: [], coreSearchesNotBlocked: [],
            wasteRowsNotRaised: [], budgetRoutedToClient: [], targetHeld: [], competitorKeywords: [], keywordsStopped: [],
          },
          notRechecked: [],
        });
        const failed = await writeRunRecord(c, {
          clientId: sk.clientId, platform: sk.platform, accountId: sk.accountId, startedAt: runStartedAt,
          scoped: Boolean(onlyClient), ruleset: ADS_RULESET_VERSION, outcome: "skipped", reason: sk.reason, summary,
        });
        if (failed) console.log(`    ⚠ ${failed}`);
      }
    }

    if (!dryRun) {
      // No weekly ads email (retired 2026-10-08 in the app, still written here
      // until 2026-10-25). The queue and the roundup's one line carry it.
      const sent = 0;
      void queueDigest;
      console.log(`\n${"─".repeat(72)}`);
      console.log(`${totalCreated} new · ${totalReopened} re-opened on changed evidence · ${totalClosed} closed · ${digest.length} above ${usd(DIGEST_FLOOR_CENTS)}/mo · digest queued for ${sent} teammate(s)`);
      emitJobSummary(formatJobSummary(
        { accounts, read: accountsRead, findings: totalFindings, new: totalCreated, reopened: totalReopened, closed: totalClosed, failed: accountsFailed, skipped: skipped.size },
        accounts === 0
          ? "no mapped ad account to read — \"no findings\" says nothing about anyone's spend"
          : `${accountsRead}/${accounts} account(s) read, ${totalFindings} finding(s)${totalFindings === 0 && accountsRead > 0 ? " — looked and found nothing" : ""}`,
      ));
    } else {
      console.log(`\n${"─".repeat(72)}\nDry run complete — nothing written.`);
    }
  } finally {
    await c.end();
  }
}

main().catch((e) => { console.error(e instanceof Error ? e.message : e); process.exit(1); });
