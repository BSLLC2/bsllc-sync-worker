#!/usr/bin/env tsx
import "dotenv/config";
import { randomUUID } from "node:crypto";
import { GoogleAdsApi } from "google-ads-api";
import pg from "pg";
import { phone10, lastDobKey, lastNameOf, parseSheetDate, ymd, isAdmittedStatus, reportUnrecognizedStatuses } from "./lead-keys.js";
// One resolver, two callers: this job and import-och read the same tab and
// must agree about who a row is about. It resolves each column from the
// heading and, when the client has renamed one, from the data underneath.
import { findHeaderRow, resolveAdmissionColumns, describeColumns, contentResolvedNote } from "./och-sheet-columns.js";
import { ochSheetId, pickAdmissionTab, boardRange, rowsCapped, ROW_LIMIT } from "./och-sheet-target.js";
import { accessToken, sheetsBase } from "./och-google.js";
import { getAccessToken as dmToken, buildIngestBody, chunk, ingest, requestStatus, validationAllows, actionFault, tallyBatch, eventIsPast, clickFits, CLICK_WINDOW_DAYS, sentRequestsKey, parseSentRequests, keepSentRequests, sentRequestLine, statusFinal, type DmRow, type DmDestination, type IngestTally, type SentRequest } from "./ads/data-manager.js";
// Enhanced conversions for leads (R25): hashed phone / email ride with each conversion when the gate allows.
// Raw values and hashes stay in memory; only counts are logged or recorded.
import { OCH_SLUG, hashedIdentifiers, identifierGate, identifierCounts, identifierSummary, identifierRecord, identifierRecordKey, identifiersCleanWithin, CHECK_SAMPLE_MAX } from "./ads/user-identifiers.js";
import { statsKey, nextStats, statsLine, type StatsValue } from "./ads/offline-upload-stats.js";

/**
 * CLOSE-THE-LOOP: real admissions → Google Ads offline conversions.
 *
 * The recursive learning loop. Google Ads only knows which clicks turned into
 * FORM FILLS. It doesn't know which of those became actual patients — that lives
 * in OCH's admissions sheet. This job closes that gap:
 *
 *   1. Read web inquiries (each carries the gclid of the ad click that produced
 *      it) from the dashboard DB.
 *   2. Read the admissions sheet (real conversions).
 *   3. Match an admission to an inquiry by phone, else name+DOB.
 *   4. Upload the matched gclid to Google Ads as an "Admission (offline)"
 *      conversion, valued at the client's per-admission value.
 *
 * Now Google's bidding optimizes toward clicks that become PATIENTS, not just
 * form fills — the loop compounds.
 *
 * Everything self-heals so it can run unattended (per "work around roadblocks"):
 *   - OCH Ads customer id: OCH_ADS_CUSTOMER_ID env, else auto-discovered under
 *     the MCC by account name.
 *   - Conversion action: found by name, else CREATED automatically.
 *   - No inquiries yet (gclids not flowing): logs and exits 0 — nothing to do.
 *   - Idempotent: one upload per (client, gclid) — a click converts once,
 *     whichever admission-date column intake happened to fill in first.
 *   - Only conversions Google actually ACCEPTED are recorded; a rejected row
 *     (click outside the window, unknown gclid, time before the click) is
 *     logged and retried on the next run instead of being marked done.
 *
 * Usage:
 *   npm run import-offline-conversions
 *   npm run import-offline-conversions -- --dry-run
 *   npm run import-offline-conversions -- --customer=1234567890 --lookback=120
 */

const DEFAULT_SHEET_ID = ochSheetId();
const DEFAULT_CLIENT_SLUG = "ohio-community-health-och";
const CONVERSION_ACTION_NAME = "Admission (offline)";
// Google only accepts a click conversion inside the conversion action's own
// click-through window — its default for a new action is 30 days, which is
// shorter than the inquiry→admission lag we routinely see. The action is
// created with (and raised to) this window so a 6-week-old click still counts.
const CLICK_LOOKBACK_DAYS = 90;
const DEFAULT_LOOKBACK_DAYS = 90;
const DEFAULT_VALUE_CENTS = 800000; // fallback if the client's Customer value is unset
// The account's reporting timezone. Conversion times are stamped end-of-day
// here so they can never land before the click that produced them.
const ACCOUNT_TZ = "America/New_York";

/** "+HH:MM"/"-HH:MM" UTC offset of ACCOUNT_TZ on a given day (DST-aware). */
function tzOffsetOn(day: Date): string {
  const name = new Intl.DateTimeFormat("en-US", { timeZone: ACCOUNT_TZ, timeZoneName: "shortOffset" })
    .formatToParts(day).find((p) => p.type === "timeZoneName")?.value ?? "GMT-5";
  const m = name.match(/GMT([+-])(\d{1,2})(?::(\d{2}))?/);
  return m ? `${m[1]}${m[2]!.padStart(2, "0")}:${m[3] ?? "00"}` : "-05:00";
}

interface Args { dryRun: boolean; customerId: string | null; lookbackDays: number; sheetId: string; clientSlug: string; csvPath: string | null; markUploaded: boolean; api: "validate" | "send"; }
function parseArgs(argv: string[]): Args {
  const a: Args = { dryRun: false, customerId: null, lookbackDays: DEFAULT_LOOKBACK_DAYS, sheetId: DEFAULT_SHEET_ID, clientSlug: DEFAULT_CLIENT_SLUG, csvPath: null, markUploaded: false, api: "validate" };
  for (const x of argv) {
    if (x === "--dry-run") a.dryRun = true;
    else if (x.startsWith("--customer=")) a.customerId = x.slice(11).replace(/[^0-9]/g, "");
    else if (x.startsWith("--lookback=")) a.lookbackDays = Number(x.slice(11)) || DEFAULT_LOOKBACK_DAYS;
    else if (x.startsWith("--sheet=")) a.sheetId = x.slice(8);
    else if (x.startsWith("--client=")) a.clientSlug = x.slice(9);
    else if (x.startsWith("--csv=")) a.csvPath = x.slice(6);
    else if (x === "--mark-uploaded") a.markUploaded = true;
    else if (x === "--api=send") a.api = "send";
    else if (x === "--api=validate") a.api = "validate";
  }
  return a;
}

function env(name: string): string {
  const v = process.env[name];
  if (!v || !v.trim()) throw new Error(`Missing required env var ${name}.`);
  return v.trim();
}
const digits = (s: string) => (s ?? "").replace(/[^0-9]/g, "");
const slugify = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

// ── Google Sheets (service account, read-only) ──
function serviceAccount(): { client_email: string; private_key: string } {
  const raw = env("GOOGLE_SERVICE_ACCOUNT_JSON");
  const json = JSON.parse(raw);
  if (!json.client_email || !json.private_key) throw new Error("Service-account JSON missing client_email / private_key.");
  return json;
}
async function sheetsToken(): Promise<string> {
  const token = await accessToken(serviceAccount(), "https://www.googleapis.com/auth/spreadsheets.readonly");
  if (!token) throw new Error("Failed to mint a Sheets access token.");
  return token;
}
async function sheetsGet(token: string, path: string): Promise<any> {
  // The scheduled run fails intermittently (8 of the last ~22) with no code
  // change in between — the shape of a transient upstream error. Retry the
  // retryable statuses with backoff before giving up; a 403/404 is still
  // immediate.
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(`${sheetsBase()}/${path}`, { headers: { Authorization: `Bearer ${token}` } });
    if (res.ok) return res.json();
    const body = await res.text();
    if ((res.status === 429 || res.status >= 500) && attempt < 4) {
      console.warn(`Sheets GET ${path.slice(0, 60)}… → ${res.status}; retrying in ${5 * (attempt + 1)}s`);
      await new Promise((r) => setTimeout(r, 5000 * (attempt + 1)));
      continue;
    }
    throw new Error(`Sheets GET ${path} → ${res.status} ${body.slice(0, 300)}`);
  }
}
/** Statuses isAdmittedStatus couldn't classify this run — printed once after the scan. */
const unrecognizedStatuses = new Set<string>();
function isAdmitted(cell: string | undefined): boolean {
  return isAdmittedStatus(cell, unrecognizedStatuses); // shared with import-och
}

interface Inquiry { gclid: string; phone10: string | null; phone: string | null; email: string | null; lastDob: string | null; firstName: string | null; submittedAt: Date; }
interface Admission { name: string; phone10: string | null; phone: string | null; lastDob: string | null; date: Date; }

async function main() {
  const args = parseArgs(process.argv.slice(2));
  console.log(`Offline conversions — client ${args.clientSlug}${args.dryRun ? " (dry-run)" : ""}`);

  const databaseUrl = env("DATABASE_URL");
  const pgc = new pg.Client({ connectionString: databaseUrl });
  await pgc.connect();

  try {
    // Per-admission value (dollars) from the dashboard's editable Customer value.
    const { rows: clientRows } = await pgc.query<{ id: string; name: string; customer_value_cents: number | null }>(
      "SELECT id, name, customer_value_cents FROM clients",
    );
    const matchClient = clientRows.find((r) => slugify(r.name) === args.clientSlug);
    const valueCents = matchClient?.customer_value_cents ?? DEFAULT_VALUE_CENTS;
    const valueDollars = valueCents / 100;
    console.log(`Per-admission value: $${valueDollars.toLocaleString()} (${matchClient?.customer_value_cents != null ? "dashboard Customer value" : "default"})`);

    // 1. Web inquiries with a gclid.
    const { rows: inqRows } = await pgc.query<{ gclid: string | null; phone: string | null; email: string | null; dob: string | null; last_name: string | null; first_name: string | null; submitted_at: Date }>(
      `SELECT gclid, phone, email, dob, last_name, first_name, submitted_at FROM web_inquiries
        WHERE client_slug = $1 AND gclid IS NOT NULL AND gclid <> ''
        ORDER BY submitted_at DESC`,
      [args.clientSlug],
    );
    const inquiries: Inquiry[] = inqRows.map((r) => ({
      gclid: r.gclid!.trim(),
      phone10: phone10(r.phone),
      phone: r.phone, // clear only for a client not yet scrambled; hashedIdentifiers() ignores a scrambled value
      email: r.email,
      lastDob: lastDobKey(r.last_name, r.dob),
      firstName: r.first_name,
      submittedAt: new Date(r.submitted_at),
    }));
    console.log(`Web inquiries with a gclid: ${inquiries.length}`);
    if (inquiries.length === 0) {
      console.log("No gclids captured yet — nothing to match. (Confirm the website form is feeding Web Inquiries.) Exiting cleanly.");
      return;
    }
    // Newest-first lists per key (the query is ordered), so a person who
    // clicked twice resolves deterministically: the latest click that
    // happened BEFORE the admission, else the newest overall.
    const byPhone = new Map<string, Inquiry[]>();
    const byNameDob = new Map<string, Inquiry[]>();
    for (const i of inquiries) {
      if (i.phone10) byPhone.set(i.phone10, [...(byPhone.get(i.phone10) ?? []), i]);
      if (i.lastDob) byNameDob.set(i.lastDob, [...(byNameDob.get(i.lastDob) ?? []), i]);
    }
    // The latest click that fits Google's clock: before the end of the admission day, within 90 days of it and of now
    // (clickFits). A click after the admission, or an older one, cannot be credited, so it is never picked (it used to
    // fall back to the newest click overall, which Google drops after accepting the request).
    const runNow = new Date();
    const pickFor = (list: Inquiry[] | undefined, admitted: Date): Inquiry | undefined =>
      list?.find((i) => clickFits(i.submittedAt, ymd(admitted), runNow));

    // 2. Admissions from the sheet (Admission Board tab).
    const token = await sheetsToken();
    const meta = await sheetsGet(token, `${args.sheetId}?fields=sheets.properties.title`);
    const tabs: string[] = (meta.sheets ?? []).map((s: any) => s.properties?.title).filter(Boolean);
    const named = process.env.OCH_ADMISSIONS_TAB?.trim() ?? null;
    const pick = pickAdmissionTab(tabs, named);
    if (pick.how === "override_missing") throw new Error(`The tab "${named}" is not in the sheet. Tabs now: ${tabs.join(", ") || "none"}.`);
    const tab = pick.tab;
    if (!tab) throw new Error("No sheets found in the spreadsheet.");
    const range = encodeURIComponent(boardRange(tab));
    const values = await sheetsGet(token, `${args.sheetId}/values/${range}?valueRenderOption=FORMATTED_VALUE`);
    const rows: string[][] = values.values ?? [];
    if (rowsCapped(rows.length)) throw new Error(`The board has ${rows.length.toLocaleString("en-US")} rows, the most we read (${ROW_LIMIT.toLocaleString("en-US")}). Raise ROW_LIMIT in och-sheet-target.ts.`);
    const hIdx = findHeaderRow(rows);
    const header = rows[hIdx] ?? [];
    // Columns come from the shared resolver: headings where the client's
    // wording still says what a column holds, the column's own data where it
    // does not. A name here goes into a conversion upload to Google, so a
    // board no signal can read still stops the run with the same message it
    // always printed — but a retitled or truncated heading no longer does.
    // This job needs no Referent column; attribution is not its question.
    const cols = resolveAdmissionColumns(rows, { tab, headerRowIndex: hIdx });
    const { dateCols, statusCol, hasStatusCol, phoneCol, dobCol, nameCol } = cols;
    console.log(`Columns → ${describeColumns(header, cols)}`);
    const resolvedNote = contentResolvedNote(cols);
    if (resolvedNote) console.log(resolvedNote);

    const cutoff = Date.now() - args.lookbackDays * 86_400_000;
    const admissions: Admission[] = [];
    let admittedNoDate = 0;
    for (let r = hIdx + 1; r < rows.length; r++) {
      const row = rows[r] ?? [];
      if (hasStatusCol && !isAdmitted(row[statusCol])) continue;
      let date: Date | null = null;
      for (const dc of dateCols) { date = parseSheetDate(row[dc]); if (date) break; }
      if (!date) { admittedNoDate++; continue; }
      if (date.getTime() < cutoff || date.getTime() > Date.now()) continue; // recent, non-future only
      const name = (row[nameCol] ?? "").toString().trim();
      admissions.push({
        name,
        phone10: phoneCol >= 0 ? phone10(row[phoneCol]) : null,
        phone: phoneCol >= 0 ? (row[phoneCol] ?? "").toString() : null,
        lastDob: dobCol >= 0 ? lastDobKey(lastNameOf(name), row[dobCol]) : null,
        date,
      });
    }
    console.log(`Admissions in the last ${args.lookbackDays}d: ${admissions.length}${admittedNoDate ? ` (${admittedNoDate} admitted row(s) skipped — no admission date filled in)` : ""}`);
    reportUnrecognizedStatuses(unrecognizedStatuses);

    // 3. Match.
    // contactPhone / contactEmail: in memory only, hashed at send time and then dropped (never logged or stored).
    interface Match { gclid: string; date: Date; matchedBy: "phone" | "name_dob"; name: string; contactPhone: string | null; contactEmail: string | null; }
    const matches: Match[] = [];
    let outsideWindow = 0, notYetPast = 0;
    for (const a of admissions) {
      let inq: Inquiry | undefined;
      let by: "phone" | "name_dob" | null = null;
      const known = (a.phone10 && byPhone.has(a.phone10)) || (a.lastDob && byNameDob.has(a.lastDob));
      if (a.phone10 && byPhone.has(a.phone10)) { inq = pickFor(byPhone.get(a.phone10), a.date); by = "phone"; }
      if (!inq && a.lastDob && byNameDob.has(a.lastDob)) { inq = pickFor(byNameDob.get(a.lastDob), a.date); by = "name_dob"; }
      if (!inq && known) { outsideWindow++; continue; }
      if (!inq || !by) continue;
      // Google refuses a conversion whose time is still ahead; an admission dated today goes on the next run.
      if (!eventIsPast(ymd(a.date), runNow)) { notYetPast++; continue; }
      matches.push({ gclid: inq.gclid, date: a.date, matchedBy: by, name: a.name, contactPhone: a.phone10 ? a.phone : inq.phone, contactEmail: inq.email });
    }
    console.log(`Matched admissions ↔ ad clicks: ${matches.length}`);
    if (outsideWindow) console.log(`Matched a form lead but no click Google can credit (click after the admission, or over ${CLICK_WINDOW_DAYS} days old): ${outsideWindow}. Not sent.`);
    if (notYetPast) console.log(`Admission day not over yet (Eastern): ${notYetPast}. Sent on the next run.`);
    if (matches.length === 0) {
      console.log("No admissions matched a gclid inquiry in the window. Exiting cleanly.");
      return;
    }

    // 4. Drop clicks we've already converted (idempotent): one admission per
    // click, regardless of which admission-date column intake filled in when.
    const fresh: Match[] = [];
    for (const m of matches) {
      const { rows: seen } = await pgc.query(
        "SELECT 1 FROM offline_conversion_uploads WHERE client_slug=$1 AND gclid=$2",
        [args.clientSlug, m.gclid],
      );
      if (seen.length === 0) fresh.push(m);
    }
    console.log(`New (not yet uploaded): ${fresh.length}`);
    if (args.api && !args.dryRun && !args.csvPath) await followUpSentRequests(pgc, args.clientSlug);

    // Identifiers (R25): an OCH upload (send or validate) carries them only when OCH_ENHANCED_IDENTIFIERS=send.
    // Without the switch the admissions still go, by click id alone.
    const sending = args.api === "send";
    // Handoff 146 (R97): what this run did, as counts only, for the app's och_freshness check and the heartbeat note.
    // A real send adds its accepted and refused rows to the rolling 7-day totals; a validate-only run adds none.
    const recordStats = async (mode: "send" | "validate", t: { accepted: number; refused: number } | null, error: string | null): Promise<StatsValue> => {
      const key = statsKey(args.clientSlug);
      const { rows: prev } = await pgc.query<{ value: string }>("SELECT value FROM app_settings WHERE key=$1", [key]);
      const run = { mode, at: new Date(), accepted: t ? t.accepted : null, rejected: t ? t.refused : null, error };
      const v = nextStats(prev[0]?.value, run);
      await pgc.query("INSERT INTO app_settings (key, value) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value", [key, JSON.stringify(v)]);
      console.log(statsLine(v, run));
      return v;
    };
    const gate = identifierGate(args.clientSlug, sending, process.env);
    const { rows: idRec } = await pgc.query<{ value: string }>("SELECT value FROM app_settings WHERE key=$1", [identifierRecordKey(args.clientSlug)]);
    const idClean = identifiersCleanWithin(idRec[0]?.value, new Date());

    // Check sample (handoff 143). With nothing new, a validate run (or a scheduled send whose identifiers Google has not
    // yet answered cleanly) still asks Google to check the request, built from the most recent already-sent matches.
    // validateOnly: Google records nothing, and nothing is written to offline_conversion_uploads, so it cannot double-count.
    let batch: Match[] = fresh;
    let checkOnly = false;
    if (fresh.length === 0) {
      const wantCheck = !args.dryRun && !args.csvPath && (!sending || (gate.include && !idClean));
      if (!wantCheck) {
        console.log("All matches already uploaded. Exiting cleanly.");
        if (args.api && !args.dryRun && !args.csvPath) await recordStats(sending ? "send" : "validate", null, null);
        return;
      }
      batch = [...matches].sort((a, b) => b.date.getTime() - a.date.getTime()).slice(0, CHECK_SAMPLE_MAX);
      checkOnly = true;
      console.log(`All matches already uploaded. Asking Google to check the ${batch.length} most recent (validate only: nothing is sent or recorded).`);
    }

    if (args.dryRun) {
      for (const m of fresh.slice(0, 25)) console.log(`  ${ymd(m.date)} · ${args.clientSlug === OCH_SLUG ? "(name withheld)" : m.name} · gclid=${m.gclid.slice(0, 12)}… · via ${m.matchedBy} · $${valueDollars.toLocaleString()}`);
      console.log("Dry run — no upload, nothing recorded.");
      return;
    }

    // ── CSV stopgap: Google closed UploadClickConversions to new integrations
    // (the Data Manager API replaces it). A person uploads this file in Google
    // Ads, Goals, Conversions, Uploads. Nothing is sent from here. The file holds
    // click ids and times only: no name, phone or date of birth. ──
    if (args.csvPath) {
      const { writeFileSync } = await import("node:fs");
      // Data Manager maps columns by name, so the file is plain named columns with
      // the time zone carried on each time. Column names and the event source value
      // are our best reading of its field list and are unverified: check them
      // against the mapping step's dropdowns before uploading.
      const lines = ["gclid,conversion_time,transaction_id,event_source,conversion_value,currency_code"];
      for (const m of fresh) {
        const day = ymd(m.date);
        lines.push(`${m.gclid},${day} 23:59:59${tzOffsetOn(new Date(`${day}T12:00:00Z`))},och-${m.gclid.slice(0, 20)}-${day},OTHER,${valueDollars},USD`);
      }
      writeFileSync(args.csvPath, lines.join("\n") + "\n");
      console.log(`Wrote ${fresh.length} conversion row(s) to the upload file. Nothing was sent to Google.`);
      if (args.markUploaded) {
        for (const m of fresh) {
          await pgc.query(
            `INSERT INTO offline_conversion_uploads (id, client_slug, gclid, conversion_action, admission_date, value_cents, matched_by)
             VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING`,
            [randomUUID(), args.clientSlug, m.gclid, CONVERSION_ACTION_NAME, ymd(m.date), valueCents, `${m.matchedBy}+manual_csv`],
          );
        }
        console.log(`Recorded ${fresh.length} as uploaded by hand, so the daily run will not try them again.`);
      } else {
        console.log("Not recorded as uploaded. After a person uploads the file, run again with --mark-uploaded.");
      }
      return;
    }

    // ── Google Ads: resolve account + conversion action, then upload ──
    const cfg = {
      clientId: env("GOOGLE_ADS_CLIENT_ID"),
      clientSecret: env("GOOGLE_ADS_CLIENT_SECRET"),
      developerToken: env("GOOGLE_ADS_DEVELOPER_TOKEN"),
      refreshToken: env("GOOGLE_ADS_REFRESH_TOKEN"),
      loginCustomerId: digits(env("GOOGLE_ADS_LOGIN_CUSTOMER_ID")),
    };
    const api = new GoogleAdsApi({ client_id: cfg.clientId, client_secret: cfg.clientSecret, developer_token: cfg.developerToken });

    // Resolve OCH's Ads customer id — prefer the exact account the daily sync
    // already uses (Admin → Connectors); accessing it through the MCC login
    // header works, whereas querying the MCC itself for discovery does not.
    let customerId = args.customerId ?? (process.env.OCH_ADS_CUSTOMER_ID ? digits(process.env.OCH_ADS_CUSTOMER_ID) : null);
    if (!customerId && matchClient?.id) {
      const { rows: cm } = await pgc.query<{ external_id: string | null }>(
        "SELECT external_id FROM connector_mappings WHERE client_id=$1 AND source='google_ads' AND enabled=true AND external_id IS NOT NULL LIMIT 1",
        [matchClient.id],
      );
      if (cm[0]?.external_id) { customerId = digits(String(cm[0].external_id)); console.log(`OCH Ads account from Admin → Connectors: ${customerId}`); }
    }
    if (!customerId) {
      console.log("No customer id given/mapped — discovering under the MCC by name…");
      const mcc = api.Customer({ customer_id: cfg.loginCustomerId, login_customer_id: cfg.loginCustomerId, refresh_token: cfg.refreshToken });
      const clients = await mcc.query(`SELECT customer_client.id, customer_client.descriptive_name, customer_client.manager FROM customer_client`);
      const hit = clients.find((c: any) => !c.customer_client?.manager && /ohio community|och/i.test(c.customer_client?.descriptive_name ?? ""));
      customerId = hit?.customer_client?.id ? digits(String(hit.customer_client.id)) : null;
      if (!customerId) {
        console.error(`Could not auto-find OCH's Ads account under MCC ${cfg.loginCustomerId}. Available: ${clients.map((c: any) => `${c.customer_client?.descriptive_name} (${c.customer_client?.id})`).join(", ")}`);
        console.error("Re-run with --customer=<id> or set OCH_ADS_CUSTOMER_ID.");
        process.exit(1);
      }
      console.log(`Discovered OCH Ads account: ${customerId}`);
    }

    const customer = api.Customer({ customer_id: customerId, login_customer_id: cfg.loginCustomerId, refresh_token: cfg.refreshToken });

    // Look up the "Admission (offline)" action. READ ONLY: this job never creates or edits
    // a conversion action (a new one can default to primary and change bidding).
    const existing = await customer.query(
      `SELECT conversion_action.resource_name, conversion_action.id, conversion_action.type, conversion_action.status, conversion_action.primary_for_goal FROM conversion_action WHERE conversion_action.name = '${CONVERSION_ACTION_NAME}'`,
    );
    const ca: any = (existing[0] as any)?.conversion_action ?? null;
    const fault = actionFault(ca, CONVERSION_ACTION_NAME);
    if (fault) { console.error(fault); process.exit(1); }
    const actionId = String(ca.id);
    console.log(`Conversion action ${CONVERSION_ACTION_NAME}: enabled, upload from clicks, secondary.`);

    // Send through the Data Manager API. A real send needs a validate pass on record within 14 days. Before the first send
    // that carries identifiers (none answered cleanly in 14 days) the same job validates them first (handoff 143).
    const candidates = batch.map((m) => hashedIdentifiers({ phone: m.contactPhone, email: m.contactEmail }));
    const idCounts = identifierCounts(candidates.map((userIdentifiers) => ({ userIdentifiers })));
    console.log(identifierSummary(idCounts, gate));
    const buildRows = (withIds: boolean): DmRow[] => batch.map((m, i) => ({
      gclid: m.gclid, closed: ymd(m.date), valueDollars, transactionId: `och-${m.gclid.slice(0, 20)}-${ymd(m.date)}`,
      ...(withIds && candidates[i]!.length ? { userIdentifiers: candidates[i] } : {}),
    }));
    const dest: DmDestination = { accountId: customerId, loginAccountId: cfg.loginCustomerId || null, actionId };
    const vKey = `dm_validated:${args.clientSlug}`;
    let dmTok: string;
    try { dmTok = await dmToken(process.env); } catch (e: any) { console.error(e?.message ?? String(e)); process.exit(1); }
    const saveIdRecord = (api: "validate" | "send", t: IngestTally) =>
      pgc.query("INSERT INTO app_settings (key, value) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value",
        [identifierRecordKey(args.clientSlug), identifierRecord(idCounts, gate, api, new Date(), { accepted: t.accepted, refused: t.refused })]);

    let includeIds = gate.include;
    let idRefusal: string | null = null;
    if (!sending || checkOnly || (gate.include && idCounts.withEither > 0 && !idClean)) {
      const v = await ingestAll(dmTok, dest, buildRows(gate.include), true);
      // Counts only, for the app's Setup row ("Google accepted all 12 on ..."). No hash, no raw value.
      await saveIdRecord("validate", v);
      if (v.failedBatches === 0 && v.refused === 0) {
        await pgc.query("INSERT INTO app_settings (key, value) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value", [vKey, new Date().toISOString()]);
      }
      if (!sending || checkOnly) {
        if (v.failedBatches > 0 || v.refused > 0) {
          await recordStats(sending ? "send" : "validate", null, v.firstReason ?? `Google refused ${v.refused} row(s) in the validate-only check`);
          console.error(`Google refused ${v.refused} of ${batch.length} row(s) in the validate-only check. First reason: ${v.firstReason ?? "not stated"}.`); process.exit(1);
        }
        await recordStats(sending ? "send" : "validate", null, null);
        console.log(`Validate-only pass OK: Google accepted ${v.accepted} of ${batch.length}. Nothing was sent to the account.${checkOnly ? "" : " Run again with --api=send to send."}`);
        return;
      }
      if (v.failedBatches > 0 || v.refused > 0) {
        includeIds = false;
        idRefusal = `Google refused ${v.refused} of ${batch.length} row(s) carrying phone or email in the check before this send. First reason: ${v.firstReason ?? "not stated"}. Sent by click id alone; fix the identifiers before they ride again.`;
        console.error(idRefusal);
      } else {
        console.log(`Identifier check OK: Google accepted ${v.accepted} of ${batch.length}. Sending with phone or email.`);
      }
    }
    const { rows: vr } = await pgc.query<{ value: string }>("SELECT value FROM app_settings WHERE key=$1", [vKey]);
    if (!validationAllows(vr[0]?.value, new Date())) {
      console.error("Not sending: no validate-only pass on record in the last 14 days. Run this job with --api=validate first and read the result.");
      process.exit(1);
    }
    const sentIds: string[] = [];
    const sent = await ingestAll(dmTok, dest, buildRows(includeIds), false, sentIds);
    if (sentIds.length) {
      const key = sentRequestsKey(args.clientSlug);
      const { rows: pr } = await pgc.query<{ value: string }>("SELECT value FROM app_settings WHERE key=$1", [key]);
      const at = new Date().toISOString();
      const list = keepSentRequests([...parseSentRequests(pr[0]?.value), ...sentIds.map((id) => ({ id, at, rows: batch.length }))], new Date());
      await pgc.query("INSERT INTO app_settings (key, value) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value", [key, JSON.stringify(list)]);
    }
    if (sent.failedBatches > 0) { await recordStats("send", sent, sent.firstReason ?? "Data Manager did not take a batch"); console.error(`Data Manager did not take ${sent.failedBatches} batch(es). First reason: ${sent.firstReason ?? "not stated"}.`); process.exit(1); }
    // Keep the refusal on the Setup row when this send went without identifiers.
    if (!idRefusal) await saveIdRecord("send", sent);
    // Accepted by the API (the request status says how many Google then processed).
    for (const m of batch) {
      await pgc.query(
        `INSERT INTO offline_conversion_uploads (id, client_slug, gclid, conversion_action, admission_date, value_cents, matched_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING`,
        [randomUUID(), args.clientSlug, m.gclid, ca.resource_name, ymd(m.date), valueCents, `${m.matchedBy}+data_manager`],
      );
    }
    console.log(`Sent ${sent.accepted} conversion(s) through the Data Manager API and recorded them. Google may take hours to show them in the conversion action.`);
    await recordStats("send", sent, idRefusal);
    if (idRefusal) { console.error(idRefusal); process.exit(1); }
  } finally {
    await pgc.end();
  }
}

/** Every batch through ingest, tallied. Counts and scrubbed reasons only reach the log. */
async function ingestAll(tok: string, dest: DmDestination, rows: DmRow[], validateOnly: boolean, requestIds?: string[]): Promise<IngestTally> {
  let t: IngestTally = { accepted: 0, refused: 0, failedBatches: 0, firstReason: null };
  for (const part of chunk(rows)) {
    const ans = await ingest(tok, buildIngestBody(dest, part, validateOnly));
    if (!ans.ok) console.error(`Data Manager refused ${part.length} row(s) (HTTP ${ans.status}): ${ans.reason}${ans.scopeProblem ? " The credential needs the Data Manager scope and the account must be linked as a destination." : ""}`);
    const st = ans.ok && ans.requestId ? await requestStatus(tok, ans.requestId) : null;
    if (ans.ok && ans.requestId) console.log(`Request ${ans.requestId}: ${st ? `received ${st.received ?? "?"}, failed ${st.failed ?? "?"}` : "status not readable yet (read again on the next runs)"}.`);
    if (ans.ok && ans.requestId && requestIds) requestIds.push(ans.requestId);
    t = tallyBatch(t, part.length, ans, st);
  }
  return t;
}

/**
 * Read again every request sent in the last 14 days that Google has not finished, and log what it did with the rows
 * (state, received, failed, reason codes: counts and codes only). A request Google finished with failed rows turns the
 * run red once (exit code 1), so Data health shows it; it is then marked final and not reported again.
 */
async function followUpSentRequests(pgc: pg.Client, slug: string): Promise<void> {
  const key = sentRequestsKey(slug);
  const { rows } = await pgc.query<{ value: string }>("SELECT value FROM app_settings WHERE key=$1", [key]);
  const list: SentRequest[] = keepSentRequests(parseSentRequests(rows[0]?.value), new Date());
  const open = list.filter((r) => !r.final);
  if (!open.length) { if (list.length) console.log(`Sent requests in the last 14 days: ${list.length}, all answered by Google.`); return; }
  let tok: string;
  try { tok = await dmToken(process.env); } catch { console.log(`Sent requests waiting on Google: ${open.length}. Could not read them (no Data Manager token).`); return; }
  let dropped = 0;
  for (const r of open) {
    const s = await requestStatus(tok, r.id);
    console.log(sentRequestLine(r, s));
    if (s && statusFinal(s)) {
      r.final = true; r.state = s.state ?? null; r.received = s.received; r.failed = s.failed;
      if ((s.failed ?? 0) > 0 || s.state === "FAILED") dropped += s.failed ?? r.rows;
    }
  }
  await pgc.query("INSERT INTO app_settings (key, value) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value", [key, JSON.stringify(list)]);
  if (dropped) {
    console.error(`Google accepted the request but did not record ${dropped} admission(s). Read the reason codes above.`);
    process.exitCode = 1;
  }
}

main().catch((e) => { console.error(e instanceof Error ? e.message : e); process.exit(1); });
