#!/usr/bin/env tsx
/**
 * Handoff 150: OCH patient identifiers are stored scrambled (SHA-256) and the matchers read clear and scrambled values.
 * Pure: no sheet, no network, no database, no credential. Every name, number and date below is invented.
 *
 *   npm run verify-och-scramble
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { sha256Hex, isKeyHash } from "./sha256.js";
import { hashIdentifier, isScrubbed } from "./identifier-hash.js";
import { phone10, lastDobKey, lastNameOf } from "./lead-keys.js";
import { buildLeadIndex, matchAdmission, type LeadRow } from "./och-lead-match.js";
import { hashedIdentifiers } from "./ads/user-identifiers.js";
import { stripQuery } from "./och-scramble.js";

const read = (f: string) => readFileSync(path.join(import.meta.dirname, f), "utf8");
let failures = 0;
const ok = (label: string, cond: boolean, detail = "") => {
  console.log(`  ${cond ? "✅" : "❌"} ${label}${detail ? ` — ${detail}` : ""}`);
  if (!cond) failures++;
};

console.log("The key");
for (const s of ["", "abc", "+15135550101", "Zoë 日本", "x".repeat(200)]) ok(`sha256 of ${JSON.stringify(s.slice(0, 8))} is SHA-256`, sha256Hex(s) === createHash("sha256").update(s).digest("hex"));
ok("email: trimmed, lower-cased", hashIdentifier("email", "  Pat.Doe@Example.COM ") === sha256Hex("pat.doe@example.com"));
ok("email: gmail dots and +suffix removed", hashIdentifier("email", "P.a.t+x@gmail.com") === sha256Hex("pat@gmail.com"));
const e164 = sha256Hex("+15135550101");
ok("phone: every spelling is one key", ["(513) 555-0101", "513.555.0101", "+1 513 555 0101", "1-513-555-0101"].every((p) => hashIdentifier("phone", p) === e164));
ok("first name and surname: trimmed, lower-cased", hashIdentifier("surname", " Invented ") === sha256Hex("invented") && hashIdentifier("firstName", "ANN") === sha256Hex("ann"));
ok("date of birth: the 8 digits", hashIdentifier("dob", "5/6/1990") === sha256Hex("19900506") && hashIdentifier("dob", "1990-05-06") === sha256Hex("19900506"));
ok("admission name: full-name hash | surname hash", hashIdentifier("admissionName", "Ann  Invented") === `${sha256Hex("ann invented")}|${sha256Hex("invented")}`);
const h = hashIdentifier("phone", "5135550101")!;
ok("a hash is never hashed again", hashIdentifier("phone", h) === h && isKeyHash(h) && hashIdentifier("admissionName", hashIdentifier("admissionName", "Ann Invented")) === hashIdentifier("admissionName", "Ann Invented"));
ok("null stays null, empty stays empty", hashIdentifier("email", null) === null && hashIdentifier("email", "") === "");
const u = hashIdentifier("phone", "555-0101")!;
ok("fewer than 10 digits is an unkeyed value no matcher reads", u.startsWith("u:") && isScrubbed(u) && phone10(u) === null && phone10("555-0101") === null);

console.log("\nClear and scrambled meet on one key");
ok("phone", phone10("(513) 555-0101") === phone10(hashIdentifier("phone", "(513) 555-0101")));
ok("surname + birth date", lastDobKey("Invented", "5/6/1990") === lastDobKey(hashIdentifier("surname", "Invented"), hashIdentifier("dob", "1990-05-06")));
ok("admission name pair gives the surname hash", lastDobKey(lastNameOf("Ann Invented"), "1990-05-06") === lastDobKey(lastNameOf(hashIdentifier("admissionName", "Ann Invented")), hashIdentifier("dob", "5/6/1990")));
ok("no surname or no date is no key", lastDobKey("Invented", "not a date") === null && lastDobKey(null, "1990-05-06") === null);

console.log("\nThe matcher accepts both");
const lead = (over: Partial<LeadRow>): LeadRow => ({ phone: null, dob: null, lastName: null, gclid: "g1", utmSource: null, utmMedium: null, rawJson: null, submittedAt: new Date("2026-09-01T00:00:00Z"), ...over });
const admitted = new Date("2026-09-20T00:00:00Z");
const clearLead = lead({ phone: "(513) 555-0101", dob: "1990-05-06", lastName: "Invented" });
const hashLead = lead({ phone: hashIdentifier("phone", "5135550101"), dob: hashIdentifier("dob", "1990-05-06"), lastName: hashIdentifier("surname", "Invented") });
for (const [label, l] of [["clear lead", clearLead], ["scrambled lead", hashLead]] as const) {
  const idx = buildLeadIndex([l]);
  const byClearPhone = matchAdmission(idx, { phone: phone10("513-555-0101"), lastDob: null }, admitted);
  const byHashPhone = matchAdmission(idx, { phone: phone10(hashIdentifier("phone", "513-555-0101")), lastDob: null }, admitted);
  ok(`${label}: phone from a clear or scrambled admission`, byClearPhone.via === "web_inquiry_phone" && byHashPhone.via === "web_inquiry_phone");
  const clearDob = lastDobKey(lastNameOf("Ann Invented"), "5/6/1990");
  const hashDob = lastDobKey(lastNameOf(hashIdentifier("admissionName", "Ann Invented")), hashIdentifier("dob", "5/6/1990"));
  const a = matchAdmission(idx, { phone: null, lastDob: clearDob }, admitted), b = matchAdmission(idx, { phone: null, lastDob: hashDob }, admitted);
  ok(`${label}: surname + birth date from a clear or scrambled admission`, a.via === "web_inquiry_dob" && b.via === "web_inquiry_dob");
  ok(`${label}: still inside 180 days only`, !matchAdmission(idx, { phone: phone10("5135550101"), lastDob: null }, new Date("2027-06-01T00:00:00Z")).attributing);
}

console.log("\nGoogle never gets a scrambled value as if it were a phone or email");
ok("a stored hash makes no identifier", hashedIdentifiers({ phone: h, email: hashIdentifier("email", "a@x.org") }).length === 0);
ok("a clear phone and email still do (other clients)", hashedIdentifiers({ phone: "5135550101", email: "a@x.org" }).length === 2);

console.log("\nPage links");
ok("query string and fragment removed", stripQuery("https://och.example/admissions/?name=Ann&phone=5135550101#f") === "https://och.example/admissions/" && stripQuery("https://a.example/x#y") === "https://a.example/x" && stripQuery(null) === null);

console.log("\nThe writers");
const och = read("import-och.ts"), web = read("import-web-inquiries.ts"), attr = read("attribution.ts");
ok("admissions: name, phone and dob go through hashIdentifier, gated to OCH", /keyOf\("admissionName"/.test(och) && /keyOf\("phone"/.test(och) && /keyOf\("dob"/.test(och) && /args\.client === OCH_SLUG/.test(och));
ok("admissions: no phone digits in the run log", !/last4/.test(och));
ok("web enquiries: five identifiers hashed, raw_json null for OCH", /kind\("firstName"/.test(web) && /kind\("surname"/.test(web) && /kind\("email"/.test(web) && /kind\("phone"/.test(web) && /kind\("dob"/.test(web) && /scramble \? null : JSON\.stringify/.test(web));
ok("web enquiries: dry run logs counts only", !/p\.email \?\? "\(no email\)"/.test(web));
ok("attributions: an OCH record is stored under a label", /scrubLabel\("Record"/.test(attr));

if (failures > 0) { console.error(`\n${failures} check(s) failed.`); process.exit(1); }
console.log("\nAll OCH scramble checks passed.");
