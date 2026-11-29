#!/usr/bin/env tsx
/**
 * Guard for handoff 150 (R108): the worker hashes OCH identifiers with the SAME
 * normalise-then-SHA-256 as the app's shared/identifier-hash.ts, so the app's
 * live scrub finds nothing to change in rows the worker writes, and a clear
 * value and its hash meet on one match key.
 *
 * The expected values below were produced by running the app's own
 * shared/identifier-hash.ts, admission-close-rate.ts and och-scramble.ts
 * (branch claude/och-phi-scramble, 2026-11-29). Every name, number and date is
 * invented. Pure: no sheet, no network, no database.
 *
 *   npm run verify-identifier-hash
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { hashIdentifier, isScrubbed, isKeyHash, phone10, lastDobKey, lastNameOf, stripQuery, type IdentifierKind } from "./lead-keys.js";
import { hashedIdentifiers } from "./ads/user-identifiers.js";

let failures = 0;
const ok = (label: string, cond: boolean) => {
  console.log(`  ${cond ? "✅" : "❌"} ${label}`);
  if (!cond) failures++;
};
const sha = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");

console.log("Same output as the app's hashIdentifier");
const GOLDEN: [IdentifierKind, string, string][] = [
  ["email", "  Pat.Doe@Example.COM ", "3a18a879e91b7caee7eaa9872d1b8f6bb5ec2194275ab5ec56362d6a0e64d419"],
  ["email", "P.a.t+x@gmail.com", "7b12e40cc0f399f964e4cb5970116f4c36b9a81dc60d5bd2527fd74d87d8f513"],
  ["phone", "(513) 555-0101", "5c7a9b3c7604759b49762ad94b739e68be2e88ef9d9f6209f20398a27c2af277"],
  ["phone", "555-0101", "u:25e77e5a54d1dfcd640d3c5de2f5311ceffe45f2cb67ca265a9d0697aa0de998"],
  ["firstName", " Ann ", "49915e0d7d4b402e3017d010bc1c0e83cac6c797d6c16e66340fe3268693a6a1"],
  ["surname", "Van  Invented", "9e87ab2813ab8b1ca29f787b39a3ccedc48c1978a97bd94ab3f458c8f232847b"],
  ["dob", "5/6/1990", "e8b0befa7506d8edac9e37fa8fe93e820889ec2d091bdf6b70898c40f0312ca3"],
  ["dob", "not a date", "u:0a26e32e94046ce3822d252f4831429e54f14d603661ce89299645311848f24c"],
  ["admissionName", "Ann  Q. Invented", "d69d1f0cfebab8316db94543f07a5b80b9ff73868bd2ed87db7ded59d5d385a5|80914f0274ced542b3c64fd18666296efc1be86f90fc57f02ac5b46ed46d4489"],
];
for (const [kind, raw, want] of GOLDEN) ok(`${kind} of an invented value matches the app`, hashIdentifier(kind, raw) === want);
ok("phone10 matches the app", phone10("(513) 555-0101") === "5c7a9b3c7604759b49762ad94b739e68be2e88ef9d9f6209f20398a27c2af277");
ok("lastDobKey matches the app", lastDobKey(lastNameOf("Ann Invented"), "1990-05-06") === "80914f0274ced542b3c64fd18666296efc1be86f90fc57f02ac5b46ed46d4489|e8b0befa7506d8edac9e37fa8fe93e820889ec2d091bdf6b70898c40f0312ca3");

console.log("Ported vectors (app tests/pure/och-scramble.test.ts)");
ok("email normalised before hashing", hashIdentifier("email", "  Pat.Doe@Example.COM ") === sha("pat.doe@example.com") && hashIdentifier("email", "P.a.t+x@gmail.com") === sha("pat@gmail.com"));
const e164 = sha("+15135550101");
ok("every phone shape hashes to sha256(+1 and 10 digits)", ["(513) 555-0101", "513.555.0101", "+1 513 555 0101", "1-513-555-0101"].every((p) => hashIdentifier("phone", p) === e164));
const h = hashIdentifier("phone", "5135550101")!;
const n = hashIdentifier("admissionName", "Ann Invented")!;
ok("a hash is never hashed again", hashIdentifier("phone", h) === h && hashIdentifier("admissionName", n) === n && isKeyHash(h));
ok("null stays null, empty stays empty", hashIdentifier("email", null) === null && hashIdentifier("email", "") === "");
const u = hashIdentifier("phone", "555-0101")!;
ok("fewer than 10 digits: unkeyed, no matcher reads it", u.startsWith("u:") && isScrubbed(u) && phone10(u) === null && phone10("555-0101") === null);
ok("clear and hashed phone meet on one key", phone10("(513) 555-0101") === phone10(hashIdentifier("phone", "(513) 555-0101")));
ok("clear and hashed surname+DOB meet on one key", lastDobKey("Invented", "5/6/1990") === lastDobKey(hashIdentifier("surname", "Invented"), hashIdentifier("dob", "1990-05-06")));
ok("admission name pair keeps the surname+DOB match", lastDobKey(lastNameOf("Ann Invented"), "1990-05-06") === lastDobKey(lastNameOf(hashIdentifier("admissionName", "Ann Invented")), hashIdentifier("dob", "5/6/1990")));
ok("no key for a bad date or no surname", lastDobKey("Invented", "not a date") === null && lastDobKey(null, "1990-05-06") === null);
ok("stripQuery drops query and fragment", stripQuery("https://a.example/x?y=1") === "https://a.example/x" && stripQuery("https://a.example/x#y") === "https://a.example/x" && stripQuery(null) === null);

console.log("What the importers write is what the app's scrub would write");
const PI = {"first_name": "49915e0d7d4b402e3017d010bc1c0e83cac6c797d6c16e66340fe3268693a6a1", "last_name": "80914f0274ced542b3c64fd18666296efc1be86f90fc57f02ac5b46ed46d4489", "email": "907d7bf93d60cbe6565458bb0fe7e8fac60dffe3561e27cce320947f1a13ef8b", "phone": "5c7a9b3c7604759b49762ad94b739e68be2e88ef9d9f6209f20398a27c2af277", "dob": "e8b0befa7506d8edac9e37fa8fe93e820889ec2d091bdf6b70898c40f0312ca3", "page_url": "https://och.example/admissions/", "raw_json": null, "heard_detail": null};
ok("web lead: names, email, phone, dob equal the app's planInquiry",
  hashIdentifier("firstName", "Ann") === PI.first_name && hashIdentifier("surname", "Invented") === PI.last_name &&
  hashIdentifier("email", "a@x.org") === PI.email && hashIdentifier("phone", "5135550101") === PI.phone && hashIdentifier("dob", "1990-05-06") === PI.dob);
const PA = {"name": "8c1295d928973857e9e6dc2064ad52ff3a39a1a2d68f140e207d7806aa04d0a4|80914f0274ced542b3c64fd18666296efc1be86f90fc57f02ac5b46ed46d4489", "phone": "5c7a9b3c7604759b49762ad94b739e68be2e88ef9d9f6209f20398a27c2af277", "dob": "e8b0befa7506d8edac9e37fa8fe93e820889ec2d091bdf6b70898c40f0312ca3"};
ok("admission: name, phone, dob equal the app's planAdmission",
  hashIdentifier("admissionName", "Ann Invented") === PA.name && hashIdentifier("phone", "5135550101") === PA.phone && hashIdentifier("dob", "1990-05-06") === PA.dob);

console.log("Google upload (gated off for OCH)");
const ids = hashedIdentifiers({ phone: e164, email: sha("a@x.org") });
ok("a stored hash passes through, not hashed again or read as a number", JSON.stringify(ids) === JSON.stringify([{ emailAddress: sha("a@x.org") }, { phoneNumber: e164 }]));
ok("a clear phone still hashes to the same value", JSON.stringify(hashedIdentifiers({ phone: "(513) 555-0101" })) === JSON.stringify([{ phoneNumber: e164 }]));

console.log("Importers write hashes, never clear text");
const SRC = path.resolve(import.meta.dirname);
const och = readFileSync(path.join(SRC, "import-och.ts"), "utf8");
ok("import-och hashes name, phone and dob in the admission record",
  /name: nameCol >= 0 \? hashIdentifier\("admissionName"/.test(och) && /phone: phoneCol >= 0 \? hashIdentifier\("phone"/.test(och) && /dob: dobCol >= 0 \? hashIdentifier\("dob"/.test(och));
const wi = readFileSync(path.join(SRC, "import-web-inquiries.ts"), "utf8");
ok("import-web-inquiries inserts the hashed row and a null raw_json for OCH",
  /row\.firstName, row\.lastName, row\.email, row\.phone, row\.dob/.test(wi) && /rawJson: null/.test(wi) && /hashIdentifier\("surname", p\.lastName\)/.test(wi));

if (failures > 0) { console.error(`\n${failures} check(s) failed.`); process.exit(1); }
console.log("\nAll identifier-hash checks passed.");
