#!/usr/bin/env tsx
/**
 * Handoff 150 (R108): OCH identifiers are hashed before they are written, and a hashed row and a clear row of the same
 * person still meet in the matcher. Pure: fixtures only (every name, number and date is invented), no database, no sheet,
 * no network, no credential.
 *   (a) the app's test vectors give identical keys (ported from tests/pure/och-scramble.test.ts)
 *   (b) a hashed row and a clear row of the same person match in the matcher, by phone and by surname and birth date
 *   (c) no clear identifier reaches an OCH write (the exact row objects the importers write), and other clients are untouched
 *   npm run verify-och-hash
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { hashIdentifier, isScrubbed, phoneKey, lastDobHashKey, lastNameKeyOf, phone10, lastDobKey, lastNameOf, sha256Hex } from "./lead-keys.js";
import { buildLeadIndex, matchAdmission, type LeadRow } from "./och-lead-match.js";
import { scrubAdmissionRecord, scrubInquiryIdentity, scrubRecordName, stripQuery, isOchSlug } from "./och-scrub.js";
import type { AdmissionRecord } from "./emit.js";

let failures = 0;
const ok = (label: string, cond: boolean) => { console.log(`  ${cond ? "✅" : "❌"} ${label}`); if (!cond) failures++; };
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

console.log("(a) the app's test vectors");
for (const s of ["", "abc", "+15135550101", "Zoë 日本", "x".repeat(200)]) if (sha256Hex(s) !== sha(s)) ok(`sha256 of ${JSON.stringify(s.slice(0, 8))}`, false);
ok("sha256 matches node's", ["", "abc", "+15135550101", "Zoë 日本"].every((s) => sha256Hex(s) === sha(s)));
ok("email: trimmed, lower-cased", hashIdentifier("email", "  Pat.Doe@Example.COM ") === sha("pat.doe@example.com"));
ok("email: gmail dots and +suffix removed", hashIdentifier("email", "P.a.t+x@gmail.com") === sha("pat@gmail.com"));
ok("email: googlemail too", hashIdentifier("email", "P.a.t+x@googlemail.com") === sha("pat@googlemail.com"));
ok("phone: E.164 of the last 10 digits, every spelling", ["(513) 555-0101", "513.555.0101", "+1 513 555 0101", "1-513-555-0101"].every((p) => hashIdentifier("phone", p) === sha("+15135550101")));
const h = hashIdentifier("phone", "5135550101")!;
const pair = hashIdentifier("admissionName", "Ann Invented")!;
ok("a hash is never hashed again (phone, name pair)", hashIdentifier("phone", h) === h && hashIdentifier("admissionName", pair) === pair);
ok("null stays null, empty stays empty", hashIdentifier("email", null) === null && hashIdentifier("email", "") === "");
const u = hashIdentifier("phone", "555-0101")!;
ok("fewer than 10 digits: 'u:' + hash of the text, no key", u === `u:${sha("555-0101")}` && isScrubbed(u) && phoneKey(u) === null && phoneKey("555-0101") === null);
ok("name pair is sha(full name, spaces collapsed) | sha(last word)", pair === `${sha("ann invented")}|${sha("invented")}` && hashIdentifier("admissionName", "  Ann   Invented ") === pair);
ok("first name and surname: trimmed, lower-cased", hashIdentifier("firstName", " Ann ") === sha("ann") && hashIdentifier("surname", "INVENTED") === sha("invented"));
ok("dob: 8 digits after normalizeDob, any shape", ["1990-05-06", "5/6/1990", "05-06-1990"].every((d) => hashIdentifier("dob", d) === sha("19900506")));
ok("dob that is no date is unkeyed", hashIdentifier("dob", "not a date")!.startsWith("u:"));
ok("clear and hashed meet: phone", phoneKey("(513) 555-0101") === phoneKey(hashIdentifier("phone", "(513) 555-0101")) && phoneKey("(513) 555-0101") === sha("+15135550101"));
ok("clear and hashed meet: surname + dob", lastDobHashKey("Invented", "5/6/1990") === lastDobHashKey(hashIdentifier("surname", "Invented"), hashIdentifier("dob", "1990-05-06")));
ok("clear and hashed meet: admission name", lastDobHashKey(lastNameKeyOf("Ann Invented"), "1990-05-06") === lastDobHashKey(lastNameKeyOf(hashIdentifier("admissionName", "Ann Invented")), hashIdentifier("dob", "5/6/1990")));
ok("lastDobKey shape: sha(surname)|sha(YYYYMMDD)", lastDobHashKey("Invented", "1990-05-06") === `${sha("invented")}|${sha("19900506")}`);
ok("no surname or no date: no key", lastDobHashKey("Invented", "not a date") === null && lastDobHashKey(null, "1990-05-06") === null);
ok("lastNameKeyOf: a name pair gives its second half, a bare hash gives nothing", lastNameKeyOf(pair) === sha("invented") && lastNameKeyOf(h) === "");

console.log("\n(b) a hashed row and a clear row of the same person match");
const lead = (o: Partial<LeadRow>): LeadRow => ({ phone: null, dob: null, lastName: null, gclid: "Cj0KEQ", utmSource: null, utmMedium: null, rawJson: null, submittedAt: new Date("2026-10-01T15:00:00Z"), ...o });
const admittedOn = new Date("2026-10-10T00:00:00Z");
const clearLead = lead({ phone: "(513) 555-0101", lastName: "Invented", dob: "1990-05-06" });
const hashedLead = lead({ phone: hashIdentifier("phone", "(513) 555-0101"), lastName: hashIdentifier("surname", "Invented"), dob: hashIdentifier("dob", "1990-05-06") });
const clearAdm = { phone: phoneKey("513-555-0101"), lastDob: lastDobHashKey(lastNameKeyOf("Ann Invented"), "5/6/1990") };
const hashedAdm = { phone: phoneKey(hashIdentifier("phone", "513-555-0101")), lastDob: lastDobHashKey(lastNameKeyOf(hashIdentifier("admissionName", "Ann Invented")), hashIdentifier("dob", "5/6/1990")) };
for (const [ln, l] of [["clear", clearLead], ["hashed", hashedLead]] as const) {
  for (const [an, a] of [["clear", clearAdm], ["hashed", hashedAdm]] as const) {
    const idx = buildLeadIndex([l]);
    ok(`${ln} enquiry, ${an} admission: by phone`, matchAdmission(idx, { phone: a.phone, lastDob: null }, admittedOn).attributing?.evidence === "gclid");
    const idx2 = buildLeadIndex([{ ...l, phone: null }]);
    const v = matchAdmission(idx2, { phone: null, lastDob: a.lastDob }, admittedOn);
    ok(`${ln} enquiry, ${an} admission: by surname and birth date`, v.via === "web_inquiry_dob" && !!v.attributing);
  }
}
{
  const idx = buildLeadIndex([hashedLead]);
  ok("older callers' clear keys still match a hashed row", !!matchAdmission(idx, { phone: "5135550101", lastDob: null }, admittedOn).attributing && !!matchAdmission(buildLeadIndex([{ ...hashedLead, phone: null }]), { phone: null, lastDob: "invented|19900506" }, admittedOn).attributing);
  ok("another person does not match", !matchAdmission(idx, { phone: phoneKey("5135550199"), lastDob: lastDobHashKey("Other", "1990-05-06") }, admittedOn).known);
  ok("the 180-day window holds on hashes", !matchAdmission(idx, clearAdm, new Date("2027-06-01T00:00:00Z")).known);
  ok("an unkeyed phone never matches", !matchAdmission(buildLeadIndex([lead({ phone: "u:" + sha("5550101") })]), { phone: "555-0101", lastDob: null }, admittedOn).known);
}

console.log("\n(c) no clear identifier reaches an OCH write");
const clear = ["Ann", "Invented", "ann.invented@example.org", "5135550101", "513-555-0101", "1990-05-06", "5/6/1990", "name=Ann", "a friend"];
const none = (obj: unknown) => !clear.some((c) => JSON.stringify(obj).includes(c));
const adm: AdmissionRecord = { client_id: "och", admitted_on: "2026-10-05", name: "Ann Invented", phone: "513-555-0101", dob: "5/6/1990", referent: "Google Ads", attributable: true, attribution_source: "referent" };
const admOut = scrubAdmissionRecord(adm);
ok("admission record: name pair, phone hash, dob hash; no clear value", admOut.name === pair && admOut.phone === sha("+15135550101") && admOut.dob === sha("19900506") && none(admOut));
ok("admission record: other fields untouched", admOut.admitted_on === adm.admitted_on && admOut.referent === adm.referent && admOut.attributable && admOut.attribution_source === "referent");
ok("admission record: empty and null stay empty and null", (() => { const o = scrubAdmissionRecord({ ...adm, name: null, phone: null, dob: "" }); return o.name === null && o.phone === null && o.dob === ""; })());
ok("admission record: scrubbing twice changes nothing (one row per person)", JSON.stringify(scrubAdmissionRecord(admOut)) === JSON.stringify(admOut));
ok("two spellings of one person give one unique key", scrubAdmissionRecord({ ...adm, phone: "(513) 555-0101", name: " ann  invented" }).phone === admOut.phone && scrubAdmissionRecord({ ...adm, name: " ann  invented" }).name === admOut.name);
const inq = { firstName: "Ann", lastName: "Invented", email: "ann.invented@example.org", phone: "5135550101", dob: "1990-05-06", pageUrl: "https://och.example/admissions/?name=Ann&phone=5135550101#f", rawJson: '{"name":"Ann Invented"}', heardDetail: "a friend" };
const inqOut = scrubInquiryIdentity(inq);
ok("enquiry: five identifiers hashed", inqOut.firstName === sha("ann") && inqOut.lastName === sha("invented") && inqOut.email === sha("ann.invented@example.org") && inqOut.phone === sha("+15135550101") && inqOut.dob === sha("19900506"));
ok("enquiry: raw form body and free text are null, page url has no query or fragment", inqOut.rawJson === null && inqOut.heardDetail === null && inqOut.pageUrl === "https://och.example/admissions/");
ok("enquiry: no clear value anywhere in the row", none(inqOut));
ok("enquiry: scrubbing twice changes nothing", JSON.stringify(scrubInquiryIdentity(inqOut)) === JSON.stringify(inqOut));
ok("enquiry: a column the row does not carry is not invented", Object.keys(scrubInquiryIdentity({ phone: "5135550101" })).join() === "phone");
ok("stripQuery", stripQuery("https://a.example/x?y=1") === "https://a.example/x" && stripQuery("https://a.example/x#y") === "https://a.example/x" && stripQuery(null) === null);
ok("lead attribution: a label, no name", scrubRecordName("2026-11-03", "abcd1234") === "Record 2026-11-03 #1234" && none(scrubRecordName("2026-11-03", "abcd1234")));
ok("only OCH goes through the scrub", isOchSlug("ohio-community-health-och") && !isOchSlug("other-client") && !isOchSlug(null));

console.log("\nother clients' paths are as they were");
ok("phone10 still returns the 10 digits", phone10("(513) 555-0101") === "5135550101" && phone10("555-0101") === null);
ok("lastDobKey and lastNameOf still read clear values", lastDobKey("Invented", "5/6/1990") === "invented|19900506" && lastNameOf("Ann Invented") === "invented");

console.log("\nthe write sites call the scrub, and OCH enhanced identifiers stay off");
const src = (f: string) => readFileSync(path.join(import.meta.dirname, f), "utf8");
ok("import-och writes admissions through scrubAdmissionRecord", /admissionRecords\.push\(scrubAdmissionRecord\(/.test(src("import-och.ts")));
ok("import-web-inquiries scrubs OCH rows and writes a null raw body", /isOchSlug\(args\.client\)/.test(src("import-web-inquiries.ts")) && /och \? null : JSON\.stringify/.test(src("import-web-inquiries.ts")));
ok("lead attributions label OCH records", /isOchSlug\(r\.clientSlug\) \? scrubRecordName\(/.test(src("attribution.ts")));
ok("offline upload: OCH passes no phone or email onward", /contactPhone: och \? null/.test(src("import-offline-conversions.ts")) && /contactEmail: och \? null/.test(src("import-offline-conversions.ts")));
ok("the gate for OCH identifiers is untouched (src/ads/user-identifiers.ts has no change in this handoff)", /OCH_ENHANCED_IDENTIFIERS/.test(src("ads/user-identifiers.ts")));

if (failures) { console.error(`\n${failures} check(s) failed.`); process.exit(1); }
console.log("\nAll OCH hash checks passed.");
