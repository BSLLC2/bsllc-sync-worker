#!/usr/bin/env tsx
import "dotenv/config";
import pg from "pg";
import { accessToken, sheetsBase, sheetsFetch } from "./och-google.js";
import { readKey } from "./dpg-tracker-read.js";
import { DPG_CLIENT_SLUG, dpgSheetId, dpgTabGid, pickTrackerTab, ROW_LIMIT, rowsCapped } from "./dpg-tracker.js";
import { parseSheetDate } from "./lead-keys.js";
import {
  countable, groupLeads, LEAD_HEADERS, mapHeaders, mask4, planAppend, readSheetFacts, rowCells, siteHost, etDay, lastRowToCheck,
  type InquiryRow, type LeadField,
} from "./dpg-tracker-append.js";

/**
 * Adds Diesel Power Group's new leads to the "Lead to Closed-Won" sheet so nobody copies them by hand. Owner sign-off
 * 2026-12-16: the worker may WRITE new lead rows there. Everything else about the sheet stays read-only.
 *
 * WRITES: lead columns only (phone, name, email, first contact, last contact, touches, Month, Type, first-touch source,
 * Ad click), found by header name, below the last used row. NEVER the won/lost columns, the formula columns or the
 * summary block: they are not mapped, so they cannot be reached. A lead already in the sheet (phone, then email) is skipped.
 *
 *   npm run append-dpg-tracker -- --dry-run            # print counts and masked last-4 only, write nothing
 *   npm run append-dpg-tracker -- --from=2026-11-01    # backfill from a day (default: the newest Month already in the sheet)
 *
 * Needs the shared service account shared on the sheet as EDITOR. Prints counts and masked last-4 only, never a name,
 * a full phone or an email. Its last line is `DPG-APPEND ok|stop <cause>: sentence` (heartbeat note).
 */
const READ_SCOPE = "https://www.googleapis.com/auth/spreadsheets.readonly";
const WRITE_SCOPE = "https://www.googleapis.com/auth/spreadsheets";
const arg = (n: string) => process.argv.slice(2).find((a) => a.startsWith(`--${n}=`))?.slice(n.length + 3);
const dryRun = process.argv.includes("--dry-run");
const A1 = (tab: string, r: string) => `'${tab.replace(/'/g, "''")}'!${r}`;
const colLetter = (i: number): string => { let n = i + 1, s = ""; while (n > 0) { const m = (n - 1) % 26; s = String.fromCharCode(65 + m) + s; n = Math.floor((n - 1) / 26); } return s; };

function stop(code: string, sentence: string): never {
  console.log(`\nDPG-APPEND stop ${code}: ${sentence}`);
  process.exit(1);
}

async function call(token: string, method: "GET" | "POST", url: string, body?: unknown): Promise<{ status: number; body: any }> {
  const res = await sheetsFetch(url, { method, headers: { Authorization: `Bearer ${token}`, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) }, 3);
  let json: any = null; try { json = await res.json(); } catch { /* empty */ }
  return { status: res.status, body: json };
}

async function main() {
  console.log(`DPG lead append${dryRun ? " (dry-run)" : ""}`);
  const clientId = process.env.DPG_CLIENT_ID?.trim() || "acf75ff3-fa2c-42ae-9b05-6f40e8c47a8b";
  const fromArg = arg("from");
  if (fromArg && !/^\d{4}-\d{2}-\d{2}$/.test(fromArg)) stop("bad_args", "--from must be YYYY-MM-DD.");

  const url = process.env.DATABASE_URL?.trim();
  if (!url) stop("no_database", "DATABASE_URL is not set, so no leads could be read.");
  const { state, json: key } = readKey(process.env.GOOGLE_SERVICE_ACCOUNT_JSON);
  if (state !== "ok" || !key) stop("key_unusable", `The Google service account key is ${state}.`);

  const c = new pg.Client({ connectionString: url });
  await c.connect();
  let rows: InquiryRow[]; let ownHost: string | null;
  try {
    const cl = await c.query<{ name: string; status: string | null; seo_domain: string | null }>(`SELECT name, status, seo_domain FROM clients WHERE id = $1`, [clientId]);
    if (!cl.rows[0]) stop("client_missing", "Diesel Power Group is not in the OS under that id.");
    if (/churn/i.test(cl.rows[0].status ?? "")) stop("client_churned", "The client is marked churned; nothing is added.");
    ownHost = siteHost(cl.rows[0].seo_domain);
    rows = (await c.query(
      `SELECT submitted_at, first_name, last_name, email, phone, gclid, utm_source, utm_medium, form_name, page_url, status
         FROM web_inquiries WHERE client_slug = $1 ORDER BY submitted_at`, [DPG_CLIENT_SLUG])).rows
      .map((r: any) => ({ submittedAt: new Date(r.submitted_at), firstName: r.first_name, lastName: r.last_name, email: r.email, phone: r.phone, gclid: r.gclid, utmSource: r.utm_source, utmMedium: r.utm_medium, formName: r.form_name, pageUrl: r.page_url, status: r.status }));
  } finally { await c.end(); }

  const counted = countable(rows, ownHost);
  const { leads, noContact } = groupLeads(counted);
  console.log(`OS: ${rows.length} inquiry rows, ${rows.length - counted.length} set aside (test, junk, other site), ${noContact} with no phone or email, ${leads.length} leads (one per person).`);

  // The sheet. A dry run asks for a read-only token, so it cannot write even by mistake.
  const token = await accessToken(key, dryRun ? READ_SCOPE : WRITE_SCOPE).catch(() => null);
  if (!token) stop("token", "Google would not give the worker a token for the sheet.");
  const sheetId = dpgSheetId();
  const meta = await call(token, "GET", `${sheetsBase()}/${sheetId}?fields=sheets.properties(sheetId,title,gridProperties.rowCount)`);
  if (meta.status === 404) stop("sheet_not_found", "The tracker sheet was not found.");
  if (meta.status === 401 || meta.status === 403) stop("access_removed", `The worker cannot open the sheet. Share it with ${key.client_email} as Editor.`);
  if (meta.status !== 200) stop("source_unavailable", `Google answered ${meta.status} for the sheet.`);
  const tabs = (meta.body?.sheets ?? []).map((s: any) => ({ gid: s.properties?.sheetId ?? null, title: String(s.properties?.title ?? ""), rowCount: Number(s.properties?.gridProperties?.rowCount ?? 0) }));
  const pick = pickTrackerTab(tabs, dpgTabGid(), process.env.DPG_TRACKER_TAB?.trim() || null);
  if (!pick.tab) stop("tab_missing", "The tracker tab is gone.");
  const tab = tabs.find((t: any) => t.title === pick.tab)!;
  const vals = await call(token, "GET", `${sheetsBase()}/${sheetId}/values/${encodeURIComponent(A1(tab.title, `A1:AZ${ROW_LIMIT}`))}?valueRenderOption=FORMATTED_VALUE`);
  if (vals.status !== 200) stop("source_unavailable", `Google answered ${vals.status} reading the tab.`);
  const values: string[][] = vals.body?.values ?? [];
  if (rowsCapped(values.length)) stop("sheet_too_long", "The tracker is too long to read in full.");

  const map = mapHeaders(values);
  if (!map.ok) stop("headings", `Headings not found or doubled: missing ${map.missing.join(", ") || "none"}, doubled ${map.duplicate.join(", ") || "none"}. Headings read: ${map.headers.join(" | ")}.`);
  console.log(`Headings mapped: ${(Object.keys(LEAD_HEADERS) as LeadField[]).filter((f) => map.cols[f] >= 0).map((f) => `${f}=${colLetter(map.cols[f])}`).join(", ")}. Not written: ${(Object.keys(LEAD_HEADERS) as LeadField[]).filter((f) => map.cols[f] < 0).join(", ") || "none"}.`);
  console.log(`Headings in the sheet: ${map.headers.join(" | ")}.`);
  const facts = readSheetFacts(values, map, parseSheetDate);
  console.log(`Sheet "${tab.title}": ${facts.dataRows} lead rows, last used row ${facts.lastRow}, ${facts.phones.size} phones, ${facts.emails.size} emails, newest Month ${facts.newestMonth ?? "none"}.`);

  const from = fromArg ?? facts.newestMonth;
  if (!from) stop("no_from", "The sheet has no readable Month, so there is no start day. Pass --from=YYYY-MM-DD.");
  const plan = planAppend(leads, facts, from);
  console.log(`From ${from}: ${plan.beforeFrom} leads began earlier (skipped), ${plan.alreadyThere} already in the sheet, ${plan.add.length} to add.`);
  const byMonth = new Map<string, number>();
  for (const l of plan.add) { const m = etDay(l.first).slice(0, 7); byMonth.set(m, (byMonth.get(m) ?? 0) + 1); }
  for (const [m, n] of [...byMonth].sort()) console.log(`  ${m}: ${n}`);
  for (const l of plan.add.slice(0, 40)) console.log(`  + ${etDay(l.first)} ${l.kind} touches ${l.touches} phone ${mask4(l)}${l.adClick ? " ad click" : ""}`);
  if (plan.add.length > 40) console.log(`  ... and ${plan.add.length - 40} more`);

  if (plan.add.length === 0) { console.log(`\nDPG-APPEND ok nothing_new: no new leads since ${from}.`); return; }
  if (dryRun) { console.log(`\nDPG-APPEND ok dry_run: would add ${plan.add.length} leads from ${from}; nothing written.`); return; }

  // Write below the last used row, one range per mapped column. Refuse if the target cells are not empty.
  const first = facts.lastRow + 1, last = facts.lastRow + plan.add.length;
  const fields = (Object.keys(LEAD_HEADERS) as LeadField[]).filter((f) => map.cols[f] >= 0);
  // Google answers 400 for a range past the end of the tab, and rows that do not exist yet hold nothing, so only the rows already there are read.
  const checkTo = lastRowToCheck(first, last, tab.rowCount);
  if (checkTo !== null) {
    const occupied = await call(token, "GET", `${sheetsBase()}/${sheetId}/values:batchGet?${fields.map((f) => `ranges=${encodeURIComponent(A1(tab.title, `${colLetter(map.cols[f])}${first}:${colLetter(map.cols[f])}${checkTo}`))}`).join("&")}`);
    if (occupied.status !== 200) stop("source_unavailable", `Google answered ${occupied.status} checking the rows to write.`);
    if ((occupied.body?.valueRanges ?? []).some((v: any) => (v.values ?? []).some((r: string[]) => r.some((x) => String(x).trim())))) stop("rows_not_empty", `Rows ${first} to ${checkTo} already hold data in a lead column. Nothing was written.`);
  }
  if (tab.rowCount < last) {
    const g = await call(token, "POST", `${sheetsBase()}/${sheetId}:batchUpdate`, { requests: [{ appendDimension: { sheetId: tab.gid, dimension: "ROWS", length: last - tab.rowCount } }] });
    if (g.status !== 200) stop("grow_failed", `Google answered ${g.status} adding rows to the tab.`);
  }
  const cells = plan.add.map(rowCells);
  const w = await call(token, "POST", `${sheetsBase()}/${sheetId}/values:batchUpdate`, {
    valueInputOption: "USER_ENTERED",
    data: fields.map((f) => ({ range: A1(tab.title, `${colLetter(map.cols[f])}${first}:${colLetter(map.cols[f])}${last}`), majorDimension: "COLUMNS", values: [cells.map((r) => r[f])] })),
  });
  if (w.status === 403) stop("not_editor", `Google refused the write. Share the sheet with ${key.client_email} as Editor, then re-run. Nothing was changed.`);
  if (w.status !== 200) stop("write_failed", `Google answered ${w.status} on the write.`);
  console.log(`\nDPG-APPEND ok added: ${plan.add.length} leads to rows ${first}-${last} from ${from}.`);
}

main().catch((e) => {
  const why = (e instanceof Error ? e.message : String(e)).replace(/\s+/g, " ");
  console.error(`DPG-APPEND stop check_crashed: the append itself failed (${why.slice(0, 150)}).`);
  process.exit(1);
});
