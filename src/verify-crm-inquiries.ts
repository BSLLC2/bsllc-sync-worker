#!/usr/bin/env tsx
/**
 * Guard for CRM inquiries (src/crm-inquiries.ts). Invented people and ids only: no network, no HubSpot, no database, no ad account.
 *
 *   npm run verify-crm-inquiries
 */
import { INQUIRY_RULES, addCrmInquiries, assertCompleteRead, classifyContact, isCrmOnlyInquiry, inquiryLines } from "./crm-inquiries.js";
import { loadKnownClickIds, crmBackfillOwed, markCrmBackfill } from "./ads/click-map.js";
import { runClient, type RunDeps } from "./ads/offline-upload-run.js";
import { parseAllowList } from "./ads/offline-upload.js";
import type { AttributionRow, HSObj } from "./attribution.js";

let failures = 0;
const ok = (label: string, cond: boolean, detail = "") => {
  console.log(`  ${cond ? "✅" : "❌"} ${label}${cond || !detail ? "" : ` — ${detail}`}`);
  if (!cond) failures++;
};

const TABLESPOON = "01c61562-a890-492c-88db-d658dce4d466";
const rule = INQUIRY_RULES[TABLESPOON]!;
const FORM = "Private Events | Example Kitchen: Private Events Inquiry";
const NEWS = "Home | Example Kitchen: Newsletter Signup";
const ct = (id: string, p: Record<string, string | null>): HSObj => ({ id, properties: { createdate: "2026-09-01T12:00:00Z", ...p } });
const conv = (first: string, on: string, extra: Record<string, string> = {}) => ({ first_conversion_event_name: first, first_conversion_date: `${on}T15:00:00Z`, recent_conversion_event_name: first, recent_conversion_date: `${on}T15:00:00Z`, num_unique_conversion_events: "1", ...extra });
const deal = (id: string, contacts: string[]): HSObj => ({ id, properties: {}, associations: { contacts: { results: contacts.map((c) => ({ id: c })) } } });
const dealRow = (id: string, stage: "won" | "lost" | "open", created: string): AttributionRow => ({
  clientId: TABLESPOON, clientSlug: "tablespoon", crm: "hubspot", recordType: "deal", recordId: id, recordName: null, recordCreatedOn: created,
  sourceValue: null, bucket: "unknown", matchMethod: null, webInquiryId: null, webInquiryAt: null, gclid: null, stage,
  wonOn: stage === "won" ? "2026-10-01" : null, valueCents: 100_00, isSample: false, sampleSuspect: false, sampleReason: null,
});

console.log("\n1. What counts as an inquiry");
ok("a private-events form is an inquiry", classifyContact(conv(FORM, "2026-09-02"), rule)?.kind === "inquiry");
ok("a booked meeting is an inquiry", classifyContact(conv("Meetings Link: example/events", "2026-09-02"), rule)?.kind === "inquiry");
ok("a private class inquiry is not thrown out as a class form", classifyContact(conv("Private Class Inquiry", "2026-09-02"), rule)?.kind === "inquiry");
ok("newsletter only is nothing", classifyContact(conv(NEWS, "2026-09-02"), rule) === null);
ok("class ticket and waiver are nothing", classifyContact(conv("Classes: Class Ticket Waitlist", "2026-09-02"), rule) === null && classifyContact(conv("Kids Waiver", "2026-09-02"), rule) === null);
ok("a waiver for a private event is not an inquiry", classifyContact(conv("Private Event Waiver", "2026-09-02"), rule) === null);
ok("an unnamed form on the private events page is unknown", classifyContact(conv("Private Events | Example Kitchen: #hsForm_1", "2026-09-02"), rule)?.kind === "unknown");
ok("a newsletter form on the private events page is nothing", classifyContact(conv("Private Events | Example Kitchen: Newsletter Signup", "2026-09-02"), rule) === null);
ok("excluded first and recent with forms in between is unknown", classifyContact(conv(NEWS, "2026-09-02", { num_unique_conversion_events: "4" }), rule)?.kind === "unknown");
ok("no form conversion is nothing", classifyContact({ createdate: "2026-09-02" }, rule) === null);
const later = classifyContact(conv(NEWS, "2026-08-02", { recent_conversion_event_name: FORM, recent_conversion_date: "2026-09-09T00:00:00Z" }), rule);
ok("a later private-events form is dated by that form", later?.kind === "inquiry" && later.on === "2026-09-09");

console.log("\n2. One chain: inquiry, deal, booking");
const contacts = [
  ct("100", { email: "pat@example.com", hs_analytics_source: "PAID_SEARCH", hs_google_click_id: "CLICK-PAT-0001", firstname: "Pat", lastname: "Example", ...conv(FORM, "2026-09-02") }),
  ct("101", { email: "PAT@example.com", ...conv(FORM, "2026-09-05") }), // the same person twice
  ct("200", { email: "lee@example.com", hs_analytics_source: null, ...conv(FORM, "2026-09-03") }), // no deal
  ct("300", { email: "kim@example.com", ...conv(NEWS, "2026-09-03") }),
  ct("400", { email: "old@example.com", ...conv(FORM, "2026-01-03") }), // before the window
  ct("500", { email: "demo@example.com", firstname: "Sample", lastname: "Contact", ...conv(FORM, "2026-09-03") }),
  ct("600", { email: "staff@bsllc.biz", ...conv(FORM, "2026-09-03") }),
  ct("700", { email: "bill@example.com" }), // on a deal, never filled in a form
];
const dealRows = [dealRow("d1", "lost", "2026-09-04"), dealRow("d2", "won", "2026-09-20"), dealRow("d3", "won", "2026-09-10"), dealRow("d4", "won", "2026-09-11")];
const deals = [deal("d1", ["101"]), deal("d2", ["700", "100"]), deal("d3", ["700"]), deal("d4", [])];
const before = JSON.stringify(dealRows);
const { rows, counts } = addCrmInquiries(dealRows, contacts, deals, rule, { id: TABLESPOON, slug: "tablespoon" }, "2026-08-01");
const leads = rows.filter((r) => r.recordType === "lead");
const of = (id: string) => rows.find((r) => r.recordId === id);
ok("the duplicate contact is one inquiry", counts.inquiries === 3 && counts.duplicates === 1 && !of("101"), JSON.stringify([counts.inquiries, counts.duplicates]));
ok("a deal on the other copy of a shared email is left unlinked with the reason", of("d1")!.contactId === null && of("d1")!.linkNote === "shared_contact_detail");
ok("paid click, inquiry, booking: the deal the CRM links to the contact hangs on the inquiry", of("d2")!.contactId === "100" && of("100")!.gclid === "CLICK-PAT-0001" && of("100")!.bucket === "bsllc");
ok("an inquiry with no deal is still a row", of("200")?.inquiryKind === "inquiry" && of("200")?.bucket === "unknown" && of("200")?.sourceValue === null);
ok("a deal with no inquiry keeps its own contact and makes no inquiry", of("d3")!.contactId === "700" && !of("700") && of("d4")!.contactId === null);
ok("newsletter, before the window and our own staff are not stored", !of("300") && !of("400") && !of("600"));
ok("a sample record is flagged", of("500")?.isSample === true);
ok("no name, email or phone is stored on an inquiry row", leads.every((r) => r.recordName === null) && !/@|Example|Pat/.test(JSON.stringify(leads)));
ok("an inquiry row carries no value and no won stage, so money is never counted twice", leads.every((r) => r.valueCents === null && r.stage === "open"));
ok("the input rows are not changed", JSON.stringify(dealRows) === before);
ok("inquiry rows are not counted as web leads we captured", leads.every(isCrmOnlyInquiry));
const webRow: AttributionRow = { ...dealRow("100", "open", "2026-09-01"), recordType: "lead", recordName: "Pat Example", webInquiryId: "w1", webInquiryAt: "2026-09-02", matchMethod: "email" };
const merged = addCrmInquiries([webRow], contacts, [], rule, { id: TABLESPOON, slug: "tablespoon" }, "2026-08-01").rows.filter((r) => r.recordId === "100");
ok("a web-matched contact keeps one row, with the inquiry on it", merged.length === 1 && merged[0]!.webInquiryId === "w1" && merged[0]!.inquiryKind === "inquiry" && !isCrmOnlyInquiry(merged[0]!));
ok("the run log carries form names and counts, no person", !/@example|Pat/.test(inquiryLines(counts, rule)) && inquiryLines(counts, rule).includes("Private Events Inquiry"));

const asked = [ct("800", { email: "a@example.com", budget_q: "Yes, that works", ...conv(FORM, "2026-09-02") }),
  ct("801", { email: "b@example.com", budget_q: "Not sure", ...conv(FORM, "2026-09-02") }), ct("802", { email: "c@example.com", ...conv(FORM, "2026-09-02") })];
const q = (prop: string | null) => addCrmInquiries([], asked, [], rule, { id: TABLESPOON, slug: "tablespoon" }, "2026-08-01", prop).rows.map((r) => r.qualified);
ok("the qualifying answer is yes, not yes, or not known", JSON.stringify(q("budget_q")) === "[true,false,null]", JSON.stringify(q("budget_q")));
ok("with the question not found nobody is called unqualified", q(null).every((v) => v === null));
ok("the rule finds the question by its amount", rule.qualifyingQuestion!.test("Does $975 work for your group?") && !rule.qualifyingQuestion!.test("Group size"));

console.log("\n2b. Ambiguity, partial reads and order");
const share = [
  ct("100", { email: "a@kv.invalid", phone: "513-555-0100", ...conv(FORM, "2026-09-02") }),
  ct("200", { email: "b@kv.invalid", ...conv(FORM, "2026-09-03") }),
  ct("900", { email: "colleague@kv.invalid", phone: "(513) 555-0100" }),
];
const amb = addCrmInquiries([dealRow("p", "won", "2026-09-09"), dealRow("q", "won", "2026-09-09")], share, [deal("p", ["900"]), deal("q", ["200", "100"])], rule, { id: TABLESPOON, slug: "tablespoon" }, "2026-08-01").rows;
ok("a colleague sharing a phone is not credited to the inquiry", amb.find((r) => r.recordId === "p")!.contactId === null && amb.find((r) => r.recordId === "p")!.linkNote === "shared_contact_detail");
ok("a deal naming two inquiries is left unlinked", amb.find((r) => r.recordId === "q")!.contactId === null && amb.find((r) => r.recordId === "q")!.linkNote === "two_inquiries");
const throws = (f: () => void) => { try { f(); return false; } catch { return true; } };
ok("a contact the read did not return makes the read partial", throws(() => assertCompleteRead([], [deal("p", ["900"])])));
ok("a second page of deal contacts makes the read partial", throws(() => assertCompleteRead(share, [{ id: "p", properties: {}, associations: { contacts: { results: [], paging: { next: { after: "1" } } } } } as any])));
ok("a whole read passes", !throws(() => assertCompleteRead(contacts, deals)));
const shuffled = <T,>(xs: T[], seed: number): T[] => { const a = [...xs]; let s = seed; for (let i = a.length - 1; i > 0; i--) { s = (s * 48271) % 2147483647; const j = s % (i + 1); [a[i], a[j]] = [a[j]!, a[i]!]; } return a; };
const run = (seed: number) => {
  const mess = (seed ? shuffled : <T,>(x: T[]) => x);
  const cs = mess([...contacts, contacts[0]!], seed);
  const ds = mess([...deals, deals[1]!], seed + 1).map((d) => ({ ...d, associations: { contacts: { results: mess([...d.associations!.contacts!.results!, ...d.associations!.contacts!.results!], seed + 2) } } }));
  return JSON.stringify(addCrmInquiries(mess([...dealRows, dealRows[0]!], seed + 3), cs, ds, rule, { id: TABLESPOON, slug: "tablespoon" }, "2026-08-01").rows);
};
ok("duplicates and order change nothing", [1, 7, 99, 1234, 5555].every((n) => run(n) === run(0)));

console.log("\n3. Rules are per client");
ok("only Tablespoon has a rule, and it names its source", Object.keys(INQUIRY_RULES).length === 1 && rule.source.length > 20);

console.log("\n4. Click ids: this client's only");
const store: Record<string, string[]> = { [TABLESPOON]: ["CLICK-PAT-0001"], other: ["CLICK-OTHER-0001"] };
const fake = { query: async (sql: string, params: any[] = []) => {
  if (sql.includes("to_regclass('lead_attributions')")) return { rows: [{ ok: true }] };
  if (sql.includes("to_regclass")) return { rows: [{ ok: false }] };
  if (sql.includes("FROM lead_attributions")) return { rows: (/client_id = \$1/.test(sql) ? store[params[0]] ?? [] : Object.values(store).flat()).map((gclid) => ({ gclid })) };
  return { rows: [] };
} } as any;
const known = await loadKnownClickIds(fake, "tablespoon", "2026-10-01", TABLESPOON);
ok("a CRM click id is known to the click map", known.has("CLICK-PAT-0001"));
ok("another client's click id is not", !known.has("CLICK-OTHER-0001"));

console.log("\n5. Sending bookings to Google Ads is off until a person allows it");
ok("the allow-list takes crm_bookings", parseAllowList('{"tablespoon":{"action":"Booking (offline)","source":"crm_bookings"}}').list.tablespoon?.source === "crm_bookings");
const logs: string[] = [];
let whole = true;
let sent = 0;
const deps: RunDeps = {
  today: "2026-10-20", now: new Date("2026-10-20T00:00:00Z"), env: {}, log: (l) => logs.push(l),
  openCustomer: async () => { sent++; return { query: async () => [] }; },
  dm: { token: async () => { sent++; return "t"; }, ingest: async () => { sent++; return { ok: true } as any; }, requestStatus: async () => null },
  db: { query: async (sql: string, params?: unknown[]) => {
    if (String(params?.[0] ?? "").startsWith("crm_inquiry_read:")) return { rows: whole ? [{ value: '{"ok":true}' }] : [] };
    if (/FROM clients/.test(sql) && !/JOIN/.test(sql)) return { rows: [{ id: TABLESPOON, name: "Tablespoon" }] };
    if (/FROM lead_attributions/.test(sql)) return { rows: [{ won_on: "2026-10-01", value_cents: 230000, gclid: "CLICK-PAT-0001", click_date: "2026-09-02" }, { won_on: "2026-10-01", value_cents: 100000, gclid: "CLICK-NOT-PLACED-1", click_date: null }] };
    if (/app_settings/.test(sql)) return { rows: [{ value: '{"mode":"count"}' }] };
    return { rows: [] };
  } },
};
const dry = await runClient("tablespoon", { action: "Booking (offline)", source: "crm_bookings" }, "dry", deps);
ok("a dry run reads one booking ready, the unplaced click is not sent", dry.status === "dry" && dry.ready === 1 && sent === 0, JSON.stringify(dry));
whole = false;
const partial = await runClient("tablespoon", { action: "Booking (offline)", source: "crm_bookings" }, "dry", deps);
ok("after a failed or partial CRM read nothing is sent", partial.status === "stopped" && sent === 0);
const wrong = await runClient("tablespoon", { action: "Closed deal (offline)", source: "crm_deals" }, "dry", deps);
ok("BS LLC's own deals are refused under a client's name", wrong.status === "stopped" && sent === 0);

console.log("\n6. Older days are read again once, when the CRM's click ids first arrive");
const settings = new Set<string>();
const db = (ids: number) => ({ query: async (sql: string, params: any[] = []) => {
  if (sql.includes("to_regclass")) return { rows: [{ ok: true }] };
  if (sql.includes("FROM lead_attributions")) return { rows: Array(ids).fill({}) };
  if (sql.startsWith("INSERT INTO app_settings")) { settings.add(params[0]); return { rows: [] }; }
  return { rows: settings.has(params[0]) ? [{}] : [] };
} }) as any;
ok("nothing is owed with no CRM click id", !(await crmBackfillOwed(db(0), TABLESPOON, "1")));
await markCrmBackfill(db(0), TABLESPOON, "1");
ok("the full window is owed when ids arrive, even after an empty read", await crmBackfillOwed(db(1), TABLESPOON, "1"));
await markCrmBackfill(db(1), TABLESPOON, "1");
ok("…once only", !(await crmBackfillOwed(db(1), TABLESPOON, "1")));

console.log(failures ? `\n${failures} failure(s)` : "\nAll CRM inquiry checks passed.");
process.exit(failures ? 1 : 0);
