/**
 * R108: the one function that turns a patient identifier into the key the OS stores and matches on (SHA-256, hex).
 * Used by the OCH scrub (`server/och-scramble.ts`) and by every matcher through `phone10`, `lastDobKey` and
 * `lastNameOf` in `shared/admission-close-rate.ts`, so a clear value and its hash meet on the same key.
 *
 *  - email: trimmed, lower-cased; for gmail.com and googlemail.com the dots and any plus suffix are removed (the form
 *    Google Ads accepts), then SHA-256.
 *  - phone: E.164 ("+1" and the last 10 digits, as the matcher reads it), then SHA-256. Fewer than 10 digits cannot be a
 *    key: the stored value is "u:" and a hash of the text, which no matcher reads, exactly as it was unmatchable before.
 *  - first name, surname: trimmed, lower-cased, SHA-256. Date of birth: YYYYMMDD digits, SHA-256.
 *  - admission name: "<hash of the full name>|<hash of the surname>": the pair keeps the board's identity unique and keeps
 *    the surname-and-birth-date match working.
 * A hashed value is never hashed again. Pure: no database, no clock, no network.
 * Rules: docs/PATIENT-DATA-RULES.md (PR #323), docs/OFFLINE-CONVERSIONS.md.
 */
import { sha256Hex, isKeyHash } from "./sha256.js";
import { digits, normalizeDob, lastNameOf } from "./lead-keys.js";

export type IdentifierKind = "email" | "phone" | "firstName" | "surname" | "dob" | "admissionName";

const UNKEYED = /^u:[0-9a-f]{64}$/;
const NAME_PAIR = /^[0-9a-f]{64}\|[0-9a-f]{64}$/;

/** True for a value that is already scrubbed: a hash, an unkeyed hash ("u:...") or an admission name pair. */
export function isScrubbed(v: unknown): boolean {
  return typeof v === "string" && (isKeyHash(v) || UNKEYED.test(v) || NAME_PAIR.test(v));
}

export function normalizeEmailKey(raw: string): string {
  const e = raw.trim().toLowerCase();
  const at = e.lastIndexOf("@");
  if (at < 1) return e;
  let local = e.slice(0, at);
  const host = e.slice(at + 1);
  if (host === "gmail.com" || host === "googlemail.com") local = local.split("+")[0]!.replace(/\./g, "");
  return `${local}@${host}`;
}

/** E.164 for a US number as the matcher reads it, or null when there are not 10 digits. */
export function phoneE164(raw: string): string | null {
  const d = digits(raw).slice(-10);
  return d.length === 10 ? `+1${d}` : null;
}

const norm = (s: string): string => s.trim().toLowerCase().replace(/\s+/g, " ");

/** The stored form of one identifier. Empty and null stay as they are (a null is unanswered). Idempotent. */
export function hashIdentifier(kind: IdentifierKind, raw: string | null | undefined): string | null {
  if (raw == null) return null;
  if (isScrubbed(raw)) return raw;
  if (!raw.trim()) return "";
  switch (kind) {
    case "email": return sha256Hex(normalizeEmailKey(raw));
    case "phone": { const e = phoneE164(raw); return e ? sha256Hex(e) : `u:${sha256Hex(norm(raw))}`; }
    case "firstName": case "surname": return sha256Hex(norm(raw));
    case "dob": { const d = digits(normalizeDob(raw)); return d.length === 8 ? sha256Hex(d) : `u:${sha256Hex(norm(raw))}`; }
    case "admissionName": return `${sha256Hex(norm(raw))}|${sha256Hex(lastNameOf(raw))}`;
  }
}

/** The label a screen shows in place of a name once the identifiers are scrubbed. `id` gives a short, stable suffix. */
export function scrubLabel(noun: "Enquiry" | "Admission" | "Record", date: string | null | undefined, id: string): string {
  const day = /^\d{4}-\d{2}-\d{2}/.test(date ?? "") ? date!.slice(0, 10) : "undated";
  return `${noun} ${day} #${id.replace(/[^a-z0-9]/gi, "").slice(-4).toLowerCase() || "0"}`;
}

/** A name for a screen: the name when it is clear text, the label when it was scrubbed (or never held a name). */
export function nameOrLabel(clear: string | null | undefined, noun: "Enquiry" | "Admission" | "Record", date: string | null | undefined, id: string): string {
  const v = (clear ?? "").trim();
  return v && !isScrubbed(v) ? v : scrubLabel(noun, date, id);
}

/** A phone for a screen: the number when clear text; null once scrubbed. */
export const phoneOrNull = (v: string | null | undefined): string | null => (v && !isScrubbed(v) ? v : null);
