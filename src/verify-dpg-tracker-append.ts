#!/usr/bin/env tsx
/** Guard for the DPG lead append (pure half). Invented people only. No network, no database. */
import { contactKey, countable, groupLeads, lastRowToCheck, mapHeaders, planAppend, readSheetFacts, rowCells, safeText, type InquiryRow } from "./dpg-tracker-append.js";
import { parseSheetDate } from "./lead-keys.js";

let bad = 0;
const check = (name: string, ok: boolean, detail?: unknown) => { if (ok) console.log(`ok ${name}`); else { bad++; console.error(`FAIL ${name}${detail !== undefined ? ` ${JSON.stringify(detail)}` : ""}`); } };
const row = (o: Partial<InquiryRow>): InquiryRow => ({ submittedAt: new Date("2026-11-10T15:00:00Z"), firstName: null, lastName: null, email: null, phone: null, gclid: null, utmSource: null, utmMedium: null, formName: "Contact", pageUrl: null, status: "new", ...o });

check("phone key: last ten digits, phone first", contactKey("+1 (555) 010-0100", "A@B.com") === "p:5550100100");
check("email key when no phone", contactKey("12", "A@B.com") === "e:a@b.com");
check("no contact", contactKey(null, "nope") === null);

const rows = [
  row({ phone: "5550100100", formName: "Phone: Google Ads", gclid: null, submittedAt: new Date("2026-11-02T15:00:00Z") }),
  row({ phone: "(555) 010-0100", firstName: "Ann", lastName: "Test", email: "ann@example.com", gclid: "x", submittedAt: new Date("2026-11-20T15:00:00Z") }),
  row({ email: "bob@example.com", firstName: "Bob", submittedAt: new Date("2026-12-01T15:00:00Z") }),
  row({ email: "x@bsllc.biz" }), row({ email: "j@example.com", status: "junk" }),
  row({ email: "far@example.com", pageUrl: "https://other.example/x" }),
  row({ firstName: "Nobody" }),
];
const kept = countable(rows, "dpg.example");
check("test, junk and other-site rows set aside", kept.length === 4, kept.length);
const { leads, noContact } = groupLeads(kept);
check("a call and a form from one number are one lead", leads.length === 2 && leads[0]!.touches === 2, leads.map((l) => l.touches));
check("row with no phone or email is counted apart", noContact === 1);
check("first touch drives type and source", leads[0]!.kind === "call" && leads[0]!.source === "Paid Search" && !leads[0]!.adClick);
const cells = rowCells(leads[0]!);
check("cells", cells.phone === "(555) 010-0100" && cells.month === "2026-11-01" && cells.firstContact === "2026-11-02" && cells.lastContact === "2026-11-20" && cells.touches === "2" && cells.type === "call", cells);
check("formula-looking text is guarded", safeText("=1+1") === "'=1+1");

const HEAD = ["Phone", "Name on file", "Email", "First contact", "Last contact", "Touches", "Month", "Type", "First-touch source", "Ad click", "Status", "Closed date", "Amount"];
const sheet = [HEAD, ["(555) 010-0100", "Ann", "", "2026-11-02", "", "1", "2026-11-01", "call", "", ""], ["", "", "", "", "", "", "", "", "", "", "Won"]];
const m = mapHeaders(sheet);
check("headers found by name", m.ok && m.cols.phone === 0 && m.cols.adClick === 9, m);
const reordered = mapHeaders([["Email", "Month", "Phone", "Name on file", "First contact", "Status"], []]);
check("reordered headers still map", reordered.ok && reordered.cols.phone === 2 && reordered.cols.email === 0);
check("a missing heading is a stop", !mapHeaders([["Phone", "Email", "Status"]]).ok);
check("a doubled heading is a stop", !mapHeaders([["Phone", "Phone", "Name on file", "Email", "First contact", "Month"]]).ok);
const facts = readSheetFacts(sheet, m as any, parseSheetDate);
check("sheet facts: last used row ignores a row with only a status", facts.lastRow === 2 && facts.dataRows === 1 && facts.newestMonth === "2026-11-01", facts);
const plan = planAppend(leads, facts, "2026-11-01");
check("lead already in the sheet by phone is skipped; the other is added", plan.alreadyThere === 1 && plan.add.length === 1 && plan.add[0]!.key === "e:bob@example.com", plan);
check("from cuts earlier leads", planAppend(leads, { phones: new Set(), emails: new Set() }, "2026-11-25").add.length === 1);
check("a second run adds nothing", planAppend(leads, { phones: new Set(["5550100100"]), emails: new Set(["bob@example.com"]) }, "2026-11-01").add.length === 0);
check("rows past the end of the tab are not read (Google answers 400)", lastRowToCheck(101, 120, 100) === null);
check("a write that runs off the end reads only the rows there", lastRowToCheck(95, 120, 100) === 100);
check("a write inside the tab reads every target row", lastRowToCheck(50, 60, 100) === 60);
if (bad) { console.error(`${bad} failed`); process.exit(1); }
console.log("all passed");
