/**
 * OFFLINE CONVERSION UPLOAD: one client's run. Decisions are in offline-upload.ts;
 * this gathers, calls Google through an injected customer, and records. Nothing
 * is logged but counts and the client's name. See offline-upload.ts first.
 */
import { randomUUID } from "node:crypto";
import {
  planUpload, parseValueSetting,
  type Plan, type RunMode, type Win, type AllowEntry,
} from "./offline-upload.js";
import {
  buildIngestBody, chunk, validationAllows, actionFault, tallyBatch, scrub,
  type DmRow, type DmDestination, type DmAnswer, type IngestTally,
} from "./data-manager.js";
import { planCrmDeals, crmCountsLine, dealKey, type DealFact } from "./crm-deals.js";
import { hashedIdentifiers, identifierGate, identifierCounts, identifierSummary, identifierRecord, identifierRecordKey } from "./user-identifiers.js";

export interface Db { query(sql: string, params?: unknown[]): Promise<{ rows: any[] }> }
export interface AdsCustomer { query(gaql: string): Promise<any[]> }
/** The Data Manager calls (src/ads/data-manager.ts), injected so the guard can run against a pretend Google. */
export interface DmCalls {
  token(): Promise<string>;
  ingest(token: string, body: Record<string, unknown>): Promise<DmAnswer>;
  requestStatus(token: string, requestId: string): Promise<{ received: number | null; failed: number | null } | null>;
}
export interface RunDeps {
  db: Db;
  today: string;
  now: Date;
  env: Record<string, string | undefined>;
  log: (line: string) => void;
  /** Opened lazily: dry runs never need Google credentials. Used only to read the conversion action. */
  openCustomer: (accountId: string) => Promise<AdsCustomer>;
  dm: DmCalls;
}
export interface ClientOutcome { slug: string; status: "stopped" | "dry" | "validated" | "sent"; stop: string | null; ready: number; accepted: number; rejected: number }

const slugify = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
const digits = (s: string) => s.replace(/\D/g, "");

async function winsFor(db: Db, clientId: string): Promise<Win[] | null> {
  const { rows } = await db.query(
    `SELECT value_text FROM metric_snapshots
      WHERE client_id = $1 AND source = 'manual' AND metric_key = 'manual.tracker_feed_summary' AND data_state = 'live'
      ORDER BY synced_at DESC LIMIT 1`, [clientId]);
  if (!rows[0]?.value_text) return null;
  try {
    const s = JSON.parse(rows[0].value_text);
    if (!s || !Array.isArray(s.counted)) return null;
    return s.counted.map((d: any) => ({ row: Number(d.row), closed: String(d.closed ?? ""), cents: Number(d.cents), gclid: typeof d.gclid === "string" ? d.gclid : null, clickOn: typeof d.clickOn === "string" ? d.clickOn : null }));
  } catch { return null; }
}

interface Item {
  key: string; closed: string; valueCents: number | null; transactionId: string; matchedBy: string;
  gclid?: string; gbraid?: string; wbraid?: string; ids: import("./user-identifiers.js").UserIdentifier[] | null;
}

/**
 * A client's own CRM bookings (lead_attributions, written by match-web-leads-to-crm): won deals linked to a documented inquiry
 * that carries a click id, the deal created and won on or after the inquiry. The click id is the INQUIRY's, never another
 * contact's on the deal. The click date is the platform's own (ads_click_map); a click that record does not hold has no date and
 * is not sent. Null: could not read, or the last CRM read was not whole.
 */
async function crmBookings(db: Db, clientId: string): Promise<Win[] | null> {
  try {
    const mark = (await db.query(`SELECT value FROM app_settings WHERE key = $1`, [`crm_inquiry_read:${clientId}`])).rows[0];
    if (!mark?.value || JSON.parse(mark.value).ok !== true) return null;
    const { rows } = await db.query(
      `SELECT la.won_on, la.value_cents, btrim(i.gclid) AS gclid, m.click_date
         FROM lead_attributions la
         JOIN lead_attributions i ON i.client_id = la.client_id AND i.crm = la.crm AND i.record_type = 'lead'
          AND i.contact_id = la.contact_id AND i.inquiry_kind = 'inquiry' AND NOT i.is_sample
          AND i.inquiry_on <= la.record_created_on AND i.inquiry_on <= la.won_on
         LEFT JOIN ads_click_map m ON m.client_id = la.client_id AND m.platform = 'google_ads' AND m.gclid = btrim(i.gclid)
        WHERE la.client_id = $1 AND la.record_type = 'deal' AND la.stage = 'won' AND NOT la.is_sample AND NOT la.sample_suspect
        ORDER BY la.won_on, la.record_id`, [clientId]);
    return rows.map((r: any, i: number) => ({ row: i + 1, closed: String(r.won_on ?? ""), cents: r.value_cents == null ? NaN : Number(r.value_cents), gclid: r.gclid || null, clickOn: r.click_date ?? null }));
  } catch { return null; }
}

/** Won, new-business deals with their contact. Read only; the contact's details stay in memory (hashed or dropped by planCrmDeals). Null: could not read. */
async function crmDeals(db: Db): Promise<DealFact[] | null> {
  try {
    const { rows } = await db.query(
      `SELECT d.id, d.amount_cents, COALESCE(to_char(d.closed_at AT TIME ZONE 'America/New_York', 'YYYY-MM-DD'), d.close_date) AS closed,
              c.gclid, c.gbraid, c.wbraid, to_char(c.click_id_at AT TIME ZONE 'America/New_York', 'YYYY-MM-DD') AS click_on,
              c.first_touch_url, c.original_source, c.email, c.phone
         FROM deals d JOIN contacts c ON c.id = d.contact_id
        WHERE d.status = 'won' AND coalesce(d.deal_type, '') NOT ILIKE 'existing%'`);
    return rows.map((r: any) => ({
      id: String(r.id), closed: r.closed ?? null, cents: r.amount_cents == null ? null : Number(r.amount_cents),
      gclid: r.gclid ?? null, gbraid: r.gbraid ?? null, wbraid: r.wbraid ?? null, clickOn: r.click_on ?? null,
      firstTouchUrl: r.first_touch_url ?? null, originalSource: r.original_source ?? null, email: r.email ?? null, phone: r.phone ?? null,
    }));
  } catch { return null; }
}

export async function runClient(slug: string, entry: AllowEntry, mode: RunMode, d: RunDeps): Promise<ClientOutcome> {
  const stop = (why: string): ClientOutcome => { d.log(`  stopped: ${why}`); return { slug, status: "stopped", stop: why, ready: 0, accepted: 0, rejected: 0 }; };
  d.log(`${slug} (${mode})`);
  const clients = (await d.db.query(`SELECT id, name FROM clients`)).rows as { id: string; name: string }[];
  const client = clients.filter((c) => slugify(c.name) === slug);
  if (client.length !== 1) return stop(client.length === 0 ? "No client has that name." : "More than one client has that name.");
  const clientId = client[0]!.id;

  const crm = entry.source === "crm_deals";
  const bookings = entry.source === "crm_bookings";
  // The CRM deals read is BS LLC's own sales board with no client filter: under any other name it would send our sales to their account.
  if (crm && slug !== "bs-llc-internal") return stop("The CRM deals source is BS LLC's own sales and is not allowed for another client.");
  const sentRows = (await d.db.query(`SELECT gclid, admission_date FROM offline_conversion_uploads WHERE client_slug = $1`, [slug])).rows as { gclid: string; admission_date: string }[];
  const sent = new Set(sentRows.map((r) => `${r.gclid}|${String(r.admission_date).slice(0, 10)}`));
  // One shape for both sources: the key recorded as sent, the closed day, the value, the order id, the ad identifiers and,
  // for a CRM deal, the hashed contact details already worked out (null: look them up by click id, as a sheet needs).
  let items: Item[];
  if (crm) {
    const deals = await crmDeals(d.db);
    if (!deals) return stop("The CRM deals could not be read.");
    const gate0 = identifierGate(slug, mode === "send", d.env);
    const cp = planCrmDeals(deals, d.today, sent, gate0.include);
    d.log(crmCountsLine(cp.counts));
    items = cp.rows.map((r) => ({ key: dealKey(r.dealId), closed: r.closed, valueCents: r.valueCents, transactionId: r.dealId, gclid: r.gclid, gbraid: r.gbraid, wbraid: r.wbraid, ids: r.userIdentifiers, matchedBy: "crm_deal+data_manager" }));
  } else {
    const wins = bookings ? await crmBookings(d.db, clientId) : await winsFor(d.db, clientId);
    if (!wins) return stop(bookings ? "The CRM bookings could not be read." : "The sales sheet has not been read, or its stored reading cannot be read.");
    const setRow = (await d.db.query(`SELECT value FROM app_settings WHERE key = $1`, [`offline_value:${clientId}`])).rows[0];
    const plan: Plan = planUpload(wins, d.today, sent, parseValueSetting(setRow?.value));
    if (!plan.ok) return stop(plan.refusal!);
    const c = plan.counts;
    d.log(`  wins ${c.total}: ready ${c.ready}, no click id ${c.no_click_id + c.bad_click_id}, no click date ${c.no_click_date}, outside 90 days ${c.too_late + c.before_click}, closed today or later ${c.future_or_today}, already sent ${c.already_sent}, cut to ceiling ${c.cut}`);
    items = plan.rows.map((r) => ({ key: r.gclid, closed: r.closed, valueCents: r.valueCents, transactionId: r.transactionId, gclid: r.gclid, ids: bookings ? [] : null, matchedBy: bookings ? "crm_booking+data_manager" : "tracker_sheet+data_manager" }));
  }
  if (mode === "dry") { d.log("  dry run: nothing sent, nothing recorded."); return { slug, status: "dry", stop: null, ready: items.length, accepted: 0, rejected: 0 }; }
  if (items.length === 0) { d.log("  nothing is ready."); return { slug, status: mode === "validate" ? "validated" : "sent", stop: null, ready: 0, accepted: 0, rejected: 0 }; }

  const validatedKey = `dm_validated:${slug}`;
  if (mode === "send") {
    const v = (await d.db.query(`SELECT value FROM app_settings WHERE key = $1`, [validatedKey])).rows[0];
    if (!validationAllows(v?.value, d.now)) return stop("No recent validate-only pass is recorded. Run mode validate first, read the answer, then send.");
  }

  const accts = (await d.db.query(
    `SELECT cm.external_id FROM clients c JOIN connector_mappings cm ON cm.client_id = c.id AND cm.source = 'google_ads' AND cm.enabled = true
      WHERE c.id = $1 AND cm.external_id IS NOT NULL AND btrim(cm.external_id) <> ''`, [clientId])).rows as { external_id: string }[];
  if (accts.length !== 1) return stop(accts.length === 0 ? "No Google Ads account is switched on for this client." : "More than one Google Ads account is switched on, so nothing is sent.");
  const accountId = digits(accts[0]!.external_id);

  const customer = await d.openCustomer(accountId);
  const actionName = entry.action.split(String.fromCharCode(39)).join("");
  const found = await customer.query(
    `SELECT conversion_action.resource_name, conversion_action.id, conversion_action.name, conversion_action.type, conversion_action.status, conversion_action.primary_for_goal FROM conversion_action WHERE conversion_action.name = '${actionName}'`);
  const action = found.length === 1 ? (found[0] as any).conversion_action : null;
  if (found.length > 1) return stop(`More than one conversion action is named "${entry.action}".`);
  const fault = actionFault(action, entry.action);
  if (fault) return stop(fault);

  // Phone and email come from the web_inquiries row of this client with the same click id. No row, no identifier.
  const gate = identifierGate(slug, mode === "send", d.env);
  const contacts = new Map<string, { phone: unknown; email: unknown }>();
  if (gate.include && !crm) {
    const clickIds = items.map((r) => r.gclid!);
    const found2 = (await d.db.query(
      `SELECT gclid, phone, email FROM web_inquiries WHERE client_slug = $1 AND gclid = ANY($2) ORDER BY submitted_at DESC`, [slug, clickIds])).rows as any[];
    for (const w of found2) {
      const g = String(w.gclid ?? "").trim();
      const cur = contacts.get(g) ?? { phone: null, email: null };
      contacts.set(g, { phone: cur.phone ?? w.phone ?? null, email: cur.email ?? w.email ?? null });
    }
  }
  const hashed = items.map((r) => (r.ids ?? (gate.include ? hashedIdentifiers(contacts.get(r.gclid ?? "") ?? {}) : [])));
  const rows: DmRow[] = items.map((r, i) => ({
    ...(r.gclid ? { gclid: r.gclid } : {}), ...(r.gbraid ? { gbraid: r.gbraid } : {}), ...(r.wbraid ? { wbraid: r.wbraid } : {}),
    closed: r.closed, valueDollars: r.valueCents != null ? r.valueCents / 100 : null, transactionId: r.transactionId,
    ...(hashed[i]!.length ? { userIdentifiers: hashed[i] } : {}),
  }));
  const idCounts = identifierCounts(rows);
  d.log(`  ${identifierSummary(idCounts, gate)}`);

  const dest: DmDestination = { accountId, loginAccountId: digits(d.env.GOOGLE_ADS_LOGIN_CUSTOMER_ID ?? "") || null, actionId: String(action.id) };
  const validateOnly = mode === "validate";
  const tok = await d.dm.token();
  let tally: IngestTally = { accepted: 0, refused: 0, failedBatches: 0, firstReason: null };
  const okChunks: number[] = [];
  let at = 0;
  for (const part of chunk(rows)) {
    const ans = await d.dm.ingest(tok, buildIngestBody(dest, part, validateOnly));
    if (!ans.ok) d.log(`  Data Manager refused ${part.length} row(s) (HTTP ${ans.status}): ${scrub(ans.reason ?? "no reason")}`);
    const st = ans.ok && ans.requestId ? await d.dm.requestStatus(tok, ans.requestId) : null;
    if (ans.ok && ans.requestId) d.log(`  request ${ans.requestId}: ${st ? `received ${st.received ?? "?"}, failed ${st.failed ?? "?"}` : "status not readable yet"}.`);
    tally = tallyBatch(tally, part.length, ans, st);
    if (ans.ok) for (let i = 0; i < part.length; i++) okChunks.push(at + i);
    at += part.length;
  }
  await d.db.query(`INSERT INTO app_settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
    [identifierRecordKey(slug), identifierRecord(idCounts, gate, validateOnly ? "validate" : "send", d.now, { accepted: tally.accepted, refused: tally.refused })]);
  if (validateOnly) {
    d.log(`  validate only: Google would accept ${tally.accepted}, refuse ${tally.refused}. Nothing was sent.${tally.firstReason ? ` First reason: ${tally.firstReason}` : ""}`);
    if (tally.failedBatches === 0 && tally.refused === 0) {
      await d.db.query(`INSERT INTO app_settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [validatedKey, d.now.toISOString()]);
    }
    return { slug, status: "validated", stop: null, ready: items.length, accepted: tally.accepted, rejected: tally.refused };
  }
  for (const i of okChunks) {
    const r = items[i]!;
    await d.db.query(
      `INSERT INTO offline_conversion_uploads (id, client_slug, gclid, conversion_action, admission_date, value_cents, matched_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING`,
      [randomUUID(), slug, r.key, action.resource_name, r.closed, r.valueCents, r.matchedBy]);
  }
  d.log(`  sent ${items.length}: Google accepted ${tally.accepted}, refused ${tally.refused}, ${okChunks.length} recorded.`);
  if (tally.accepted === 0) return { slug, status: "stopped", stop: "Google accepted none of the rows.", ready: items.length, accepted: 0, rejected: tally.refused };
  return { slug, status: "sent", stop: null, ready: items.length, accepted: tally.accepted, rejected: tally.refused };
}
