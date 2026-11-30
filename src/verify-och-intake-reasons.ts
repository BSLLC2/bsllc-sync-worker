#!/usr/bin/env tsx
/**
 * Guard for handoff 147: OCH intake notes become one reason CODE per web
 * enquiry, and nothing else leaves the importer.
 *
 * Pure: no sheet, no network, no database, no client data. Every note below is
 * invented and generic; none is, or is drawn from, a real patient note.
 *
 *   npm run verify-och-intake-reasons
 */
import { phone10 } from "./lead-keys.js";
import { readFileSync } from "node:fs";
import path from "node:path";
import { INTAKE_REASON_CODES, isIntakeReason } from "./intake-outcome-reason.js";
import { findNotesCol, intakeReasonRecord, onePerInquiry, INTAKE_REASON_RECORD_KEYS } from "./och-intake-reasons.js";
import { buildLeadIndex, matchAdmission } from "./och-lead-match.js";

const SRC = path.resolve(import.meta.dirname);
let failures = 0;
const ok = (label: string, cond: boolean) => {
  console.log(`  ${cond ? "✅" : "❌"} ${label}`);
  if (!cond) failures++;
};

console.log("Payload shape");
const rec = intakeReasonRecord("ohio-community-health", "inq_1", "Left a voicemail, no answer");
ok("payload object has exactly client_id, inquiry_id, reason",
  !!rec && JSON.stringify(Object.keys(rec).sort()) === JSON.stringify([...INTAKE_REASON_RECORD_KEYS].sort()));
ok("the reason is a code", !!rec && isIntakeReason(rec.reason) && rec.reason === "unreachable");
const noteText = "Insurance not accepted, out of network";
const rec2 = intakeReasonRecord("c", "inq_2", noteText);
ok("no part of the note rides in the payload", !!rec2 && !JSON.stringify(rec2).toLowerCase().includes("network"));
ok("an empty note sends nothing", intakeReasonRecord("c", "inq_3", "  ") === null && intakeReasonRecord("c", "inq_3", undefined) === null);
ok("no enquiry id sends nothing", intakeReasonRecord("c", null, "no show") === null);
ok("text naming no rule is 'other'", intakeReasonRecord("c", "inq_4", "called twice")?.reason === "other");
ok("every rule code is one the app accepts", INTAKE_REASON_CODES.every((c) => isIntakeReason(c)));
const dedup = onePerInquiry([
  { client_id: "c", inquiry_id: "a", reason: "unreachable" },
  { client_id: "c", inquiry_id: "a", reason: "insurance" },
  { client_id: "c", inquiry_id: "b", reason: "spam" },
]);
ok("one code per enquiry, the later row wins", dedup.length === 2 && dedup.find((r) => r.inquiry_id === "a")?.reason === "insurance");

console.log("Notes column");
ok("found by its heading", findNotesCol(["Name", "Phone", "Notes"]) === 2);
ok("'Intake Notes' heading is found", findNotesCol(["Name", "Intake Notes", "Comments"]) === 1);
ok("a Comments column is not the note", findNotesCol(["Name", "Comments"]) === -1);
ok("absent column reads -1 (could not read), not a guess", findNotesCol(["Name", "Phone", "Status"]) === -1);

console.log("Enquiry match carries the web_inquiries id");
const idx = buildLeadIndex([{ id: "wi_9", phone: "(614) 555-0100", dob: null, lastName: null, gclid: null, utmSource: null, utmMedium: null, rawJson: null, submittedAt: new Date("2026-10-01") }]);
const v = matchAdmission(idx, { phone: phone10("6145550100"), lastDob: null }, new Date("2026-10-02"));
ok("a held lead is known with its id, even without channel evidence", v.known?.id === "wi_9" && v.attributing === null);

console.log("Patient-data rule in the importer");
const importer = readFileSync(path.join(SRC, "import-och.ts"), "utf8");
const logLines = importer.split("\n").filter((l) => /console\.(log|warn|error)/.test(l));
ok("no log line prints the notes cell", !logLines.some((l) => /notesCol\]/.test(l)));
ok("no log line prints a reason record", !logLines.some((l) => /JSON\.stringify\((intakeReasons|reasonsOut)/.test(l)));
ok("the reasons reach the sync payload", /runDashboardSync\([^)]*reasonsOut\)/.test(importer));
const emit = readFileSync(path.join(SRC, "emit.ts"), "utf8");
ok("emit sends them under intake_reasons", /payload\.intake_reasons = intakeReasons/.test(emit));

console.log("Copy rule");
const copy = readFileSync(path.join(SRC, "intake-outcome-reason.ts"), "utf8");
const app = path.resolve(SRC, "../../bsllc-account-health/shared/intake-outcome-reason.ts");
let appText: string | null = null;
try { appText = readFileSync(app, "utf8"); } catch { /* the app checkout is not beside this one (CI): skip */ }
if (appText != null) ok("intake-outcome-reason.ts is byte-for-byte the app's copy", appText === copy);
else console.log("  - app checkout not found beside this repo: drift check skipped");

if (failures > 0) {
  console.error(`\n${failures} check(s) failed.`);
  process.exit(1);
}
console.log("\nAll OCH intake-reason checks passed.");
