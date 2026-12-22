import { crmDailyList, runDaily } from "./ads/crm-deals-daily.js";
import { toAdCall } from "./ads/call-view.js";
import { planCrmDeals, isMarketingLead, dealKey, type DealFact } from "./ads/crm-deals.js";
import { runClient, type Db } from "./ads/offline-upload-run.js";
import { parseAllowList } from "./ads/offline-upload.js";
import { buildIngestBody, type DmAnswer } from "./ads/data-manager.js";

let pass = 0, fail = 0;
const check = (n: string, ok: boolean, d = "") => { if (ok) pass++; else { fail++; console.log(`  FAIL  ${n}${d ? ` (${d})` : ""}`); } };
const TODAY = "2026-12-21";
const deal = (o: Partial<DealFact> = {}): DealFact => ({ id: "d1", closed: "2026-12-10", cents: 3_000_000, gclid: "CLICKID_00000001", gbraid: null, wbraid: null, clickOn: "2026-11-20", firstTouchUrl: null, originalSource: null, email: "planted.person@example.com", phone: "513-555-0142", ...o });
const none = new Set<string>();

console.log("1. which deals go");
let p = planCrmDeals([deal()], TODAY, none, true);
check("a won deal with a click inside 90 days goes on the click id and hashed details", p.counts.ready === 1 && p.rows[0]!.gclid === "CLICKID_00000001" && p.rows[0]!.userIdentifiers.length === 2 && p.counts.byClickId === 1);
check("value is the deal amount and the closed day is kept", p.rows[0]!.valueCents === 3_000_000 && p.rows[0]!.closed === "2026-12-10");
p = planCrmDeals([deal({ clickOn: "2026-08-01" })], TODAY, none, true);
check("a click older than 90 days is not used; the deal goes on hashed details alone", p.counts.byIdentifiersOnly === 1 && !p.rows[0]!.gclid);
p = planCrmDeals([deal({ clickOn: "2026-12-11" })], TODAY, none, true);
check("a click after the close is not used", !p.rows[0]?.gclid && p.counts.byIdentifiersOnly === 1);
p = planCrmDeals([deal({ gclid: null, gbraid: "GBRAID_000001" })], TODAY, none, true);
check("gbraid is used when there is no gclid", p.rows[0]!.gbraid === "GBRAID_000001");
p = planCrmDeals([deal({ gclid: null, gbraid: null, wbraid: "WBRAID_000001" })], TODAY, none, true);
check("wbraid is used when there is neither", p.rows[0]!.wbraid === "WBRAID_000001");
p = planCrmDeals([deal({ clickOn: "2026-08-01", email: null, phone: null })], TODAY, none, true);
check("no usable click and no contact details: skipped, never guessed", p.counts.no_match_key === 1 && p.rows.length === 0);
p = planCrmDeals([deal({ clickOn: "2026-08-01" })], TODAY, none, false);
check("identifiers not allowed and no usable click: skipped", p.counts.no_match_key === 1 && p.rows.length === 0);
p = planCrmDeals([deal({ gclid: null, firstTouchUrl: null, originalSource: "Direct traffic" })], TODAY, none, true);
check("a contact that did not come from marketing is never sent", p.counts.not_marketing_lead === 1 && p.rows.length === 0);
check("a website first touch counts as a marketing lead", isMarketingLead({ gclid: null, gbraid: null, wbraid: null, firstTouchUrl: "https://bsllc.biz/contact/", originalSource: null }));
check("a paid source counts as a marketing lead", isMarketingLead({ gclid: null, gbraid: null, wbraid: null, firstTouchUrl: null, originalSource: "Paid search / brand" }));
p = planCrmDeals([deal({ closed: TODAY })], TODAY, none, true);
check("closed today waits", p.counts.closed_today_or_later === 1);
p = planCrmDeals([deal({ closed: null })], TODAY, none, true);
check("no date is skipped", p.counts.no_date === 1);
p = planCrmDeals([deal({ cents: 0 }), deal({ id: "d2", cents: null })], TODAY, none, true);
check("no amount is skipped, never zero-valued", p.counts.no_amount === 2);
p = planCrmDeals([deal()], TODAY, new Set([`${dealKey("d1")}|2026-12-10`]), true);
check("a deal already sent is skipped", p.counts.already_sent === 1 && p.rows.length === 0);
p = planCrmDeals([deal(), deal()], TODAY, none, true);
check("the same deal twice in one run goes once", p.rows.length === 1);

console.log("2. the request");
const dest = { accountId: "2926084993", loginAccountId: null, actionId: "9" };
const idOnly = planCrmDeals([deal({ clickOn: null })], TODAY, none, true).rows[0]!;
const body = buildIngestBody(dest, [{ closed: idOnly.closed, valueDollars: 30000, transactionId: idOnly.dealId, userIdentifiers: idOnly.userIdentifiers }], true) as any;
check("an identifier-only event carries no adIdentifiers and says HEX", body.events[0].adIdentifiers === undefined && body.encoding === "HEX" && body.validateOnly === true);
check("the order id is the deal id", body.events[0].transactionId === "d1");
check("no raw email or phone in the request", !/planted|555|example\.com/.test(JSON.stringify(body)));
const gb = buildIngestBody(dest, [{ gbraid: "GBRAID_000001", closed: "2026-12-10", valueDollars: 1, transactionId: "x" }], false) as any;
check("a gbraid goes as adIdentifiers.gbraid", gb.events[0].adIdentifiers.gbraid === "GBRAID_000001" && gb.events[0].adIdentifiers.gclid === undefined);
check("the allow-list takes source crm_deals and refuses any other", parseAllowList('{"bs-llc-internal":{"action":"Closed deal (offline)","source":"crm_deals"}}').list["bs-llc-internal"]?.source === "crm_deals" && !!parseAllowList('{"a-b":{"action":"Closed deal","source":"x"}}').fault);

console.log("3. the job end to end, against a pretend database and Google");
function fake(o: { deals?: any[] | "fail"; sent?: boolean } = {}) {
  const store: Record<string, string> = {}; const recorded: any[][] = []; const bodies: any[] = []; const logs: string[] = [];
  const db: Db = { async query(sql: string, params: unknown[] = []) {
    if (/FROM deals d/.test(sql)) { if (o.deals === "fail") throw new Error("down"); return { rows: o.deals ?? [{ id: "d1", amount_cents: 3_000_000, closed: "2026-12-10", gclid: "CLICKID_00000001", gbraid: null, wbraid: null, click_on: "2026-11-20", first_touch_url: "https://bsllc.biz/contact/", original_source: null, email: "planted.person@example.com", phone: "513-555-0142" }, { id: "d2", amount_cents: 500000, closed: "2026-12-11", gclid: null, gbraid: null, wbraid: null, click_on: null, first_touch_url: null, original_source: "Direct traffic", email: "x@example.com", phone: null }] }; }
    if (/FROM clients/.test(sql) && !/connector_mappings/.test(sql)) return { rows: [{ id: "c1", name: "BS LLC Internal" }] };
    if (/FROM offline_conversion_uploads/.test(sql)) return { rows: o.sent ? [{ gclid: "deal:d1", admission_date: "2026-12-10" }] : [] };
    if (/FROM app_settings/.test(sql)) return { rows: store[String(params[0])] ? [{ value: store[String(params[0])] }] : [] };
    if (/INSERT INTO app_settings/.test(sql)) { store[String(params[0])] = String(params[1]); return { rows: [] }; }
    if (/INSERT INTO offline_conversion_uploads/.test(sql)) { recorded.push(params); return { rows: [] }; }
    if (/connector_mappings/.test(sql)) return { rows: [{ external_id: "292-608-4993" }] };
    throw new Error(`unexpected sql: ${sql.slice(0, 60)}`);
  } };
  const customer = { async query() { return [{ conversion_action: { resource_name: "customers/1/conversionActions/9", id: 9, type: 7, status: 2, primary_for_goal: false } }]; } };
  const dm = { async token() { return "tok"; }, async ingest(_t: string, b: Record<string, unknown>): Promise<DmAnswer> { bodies.push(b); return { ok: true, status: 200, requestId: "r1", reason: null, scopeProblem: false, closedApi: false }; }, async requestStatus() { return { received: 1, failed: 0 }; } };
  let opened = 0;
  const now = new Date("2026-12-21T15:00:00Z");
  return { store, recorded, bodies, logs, opened: () => opened, deps: { db, today: TODAY, now, env: {} as Record<string, string | undefined>, log: (l: string) => logs.push(l), openCustomer: async () => { opened++; return customer as any; }, dm } };
}
const entry = { action: "Closed deal (offline)", source: "crm_deals" as const };
let f = fake();
let o = await runClient("bs-llc-internal", entry, "dry", f.deps);
check("dry: nothing sent, recorded or opened; one deal ready, the non-marketing deal left out", f.bodies.length === 0 && f.recorded.length === 0 && f.opened() === 0 && o.status === "dry" && o.ready === 1);
check("dry: only counts in the output", !/CLICKID|planted|555|@|3000000|30000/.test(f.logs.join("\n")));
f = fake(); o = await runClient("bs-llc-internal", entry, "send", f.deps);
check("send without a validate pass stops before Google is opened", o.status === "stopped" && f.opened() === 0 && f.bodies.length === 0);
f = fake(); o = await runClient("bs-llc-internal", entry, "validate", f.deps);
check("validate: one request, validateOnly, nothing recorded, deal id is the order id, click id and hashes ride", f.bodies.length === 1 && f.bodies[0].validateOnly === true && f.recorded.length === 0 && f.bodies[0].events[0].transactionId === "d1" && f.bodies[0].events[0].adIdentifiers.gclid === "CLICKID_00000001" && f.bodies[0].events[0].userData.userIdentifiers.length === 2 && f.bodies[0].events[0].conversionValue === 30000);
check("validate: the destination is Google Ads 2926084993", f.bodies[0].destinations[0].operatingAccount.accountId === "2926084993");
check("validate: no raw detail in the output", !/CLICKID|planted|555|@/.test(f.logs.join("\n") + JSON.stringify(f.store)));
const g = fake(); Object.assign(g.store, f.store);
o = await runClient("bs-llc-internal", entry, "send", g.deps);
check("send after a pass: recorded under deal:<id> with the closed day", o.status === "sent" && g.recorded.length === 1 && g.recorded[0]![2] === "deal:d1" && g.recorded[0]![4] === "2026-12-10" && g.recorded[0]![6] === "crm_deal+data_manager");
const h = fake({ sent: true }); Object.assign(h.store, f.store);
await runClient("bs-llc-internal", entry, "send", h.deps);
check("send again: an already-sent deal is not sent twice", h.bodies.length === 0);
f = fake({ deals: "fail" }); o = await runClient("bs-llc-internal", entry, "dry", f.deps);
check("a failed read of the CRM stops the run, never reads as no deals", o.status === "stopped" && /could not be read/.test(o.stop ?? ""));
f = fake({ deals: [] }); o = await runClient("bs-llc-internal", entry, "validate", f.deps);
check("no deals: nothing sent, no Google call", o.ready === 0 && f.bodies.length === 0);

console.log("3b. the daily run (R213)");
check("daily list: BS LLC's CRM only, never a sheet client; the action name is config", JSON.stringify(crmDailyList({ "diesel-power-group": { action: "Sale" } }, "")) === JSON.stringify({ "bs-llc-internal": { action: "Closed deal (offline)", source: "crm_deals" } }) && crmDailyList({}, "Other name")["bs-llc-internal"]!.action === "Other name");
f = fake(); o = await runClient("diesel-power-group", entry, "dry", f.deps);
check("BS LLC's deals are sent for no other client", o.status === "stopped");
f = fake(); o = await runDaily(entry, "validate", f.deps);
check("daily validate: click id only, no contact details, nothing recorded", o.status === "validated" && f.bodies.length === 1 && f.bodies[0].validateOnly === true && !f.bodies[0].events[0].userData && f.recorded.length === 0);
f = fake(); o = await runDaily(entry, "send", f.deps);
check("daily send: checks first, then sends once", o.status === "sent" && f.bodies.length === 2 && f.bodies[0].validateOnly === true && f.bodies[1].validateOnly === false && f.recorded.length === 1);
f = fake({ deals: [{ id: "d3", amount_cents: 500000, closed: "2026-12-11", gclid: null, gbraid: null, wbraid: null, click_on: null, first_touch_url: "https://bsllc.biz/", original_source: null, email: "x@example.com", phone: null }] }); o = await runDaily(entry, "send", f.deps);
check("daily: a deal with no click id is not sent", o.ready === 0 && f.bodies.length === 0 && f.recorded.length === 0);
const sentAlready = fake({ sent: true }); o = await runDaily(entry, "send", sentAlready.deps);
check("daily: a retry never sends the same deal twice", sentAlready.bodies.length === 0);
check("call_view row: kept by resource name; a row without one is dropped; area code only", toAdCall({ call_view: { resource_name: "customers/1/callViews/a", start_call_date_time: "2026-12-22 10:00:00", call_duration_seconds: 75, call_status: 3, caller_area_code: "513" }, campaign: { name: "C" } })?.areaCode === "513" && toAdCall({ call_view: {} }) === null);

console.log("4. the files");
import { readFileSync } from "node:fs";
const src = readFileSync(new URL("./ads/crm-deals.ts", import.meta.url), "utf8");
const code = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
check("the CRM planner never logs, prints or fetches", !/console\.|fetch\(|process\.env/.test(code));
check("no second uploader: the CRM module has no Google call", !/googleapis|datamanager|ingest/i.test(code));

console.log(fail ? `FAIL: ${fail} failed, ${pass} passed` : `PASS: ${pass} checks passed, 0 failed`);
process.exit(fail ? 1 : 0);
