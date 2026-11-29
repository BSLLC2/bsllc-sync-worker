/**
 * The keys that tie a website lead (web_inquiries) to a real admission (the
 * Admission Board sheet). Shared by import-och, import-offline-conversions and
 * import-web-inquiries so all three agree — the DOB key was silently dead
 * before this: the webhook stored "1990-05-06" (→ digits 19900506) while the
 * sheet's formatted cell gave "5/6/1990" (→ 561990), so lastname|dob never
 * matched anything.
 */
import { createHash } from "node:crypto";

// ── R108 / handoff 150: OCH identifiers are hashed before they are written ──
// The block from `digits` to `lastNameOf` is the app's copy in
// shared/admission-close-rate.ts ("copied from bsllc-sync-worker/src/lead-keys.ts"),
// byte for byte; change both together. The keys are SHA-256 hex, so a clear
// value and its stored hash meet on the same key. sha256Hex is node:crypto,
// which gives the same output as the app's shared/sha256.ts (verify-identifier-hash).
const sha256Hex = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");
export const isKeyHash = (s: unknown): s is string => typeof s === "string" && /^[0-9a-f]{64}$/.test(s);

export const digits = (s: unknown): string => String(s ?? "").replace(/[^0-9]/g, "");

/** R108 (OCH patient identifiers are stored hashed): a value is a match key when it is a SHA-256 already, and a stored value
 *  the scrub could not key starts "u:" and is never a key. Both are told apart from clear text here, so a clear row and a
 *  scrubbed row meet on the same key and every figure reads the same before and after the scrub. */
const isUnkeyed = (s: unknown): boolean => typeof s === "string" && /^u:[0-9a-f]{64}$/.test(s);
/** The phone's matching key: SHA-256 of "+1" and the last 10 digits (E.164), or null when there aren't 10 digits. A value
 *  that is already a hash is its own key. Was the bare 10 digits before R108; callers only compare keys. */
export function phone10(s: unknown): string | null {
  if (isKeyHash(s)) return s;
  if (isUnkeyed(s)) return null;
  const d = digits(s).slice(-10);
  return d.length === 10 ? sha256Hex(`+1${d}`) : null;
}

/** Canonical YYYY-MM-DD for a DOB in any of the shapes we see: an HTML date
 *  input (1990-05-06), a typed US date (5/6/1990, 05-06-90), or a spreadsheet
 *  serial-formatted cell. Unknown shapes come back verbatim (trimmed). */
export function normalizeDob(raw: unknown): string | null {
  const s = String(raw ?? "").trim();
  if (!s) return null;
  const pad = (n: number) => String(n).padStart(2, "0");
  let m = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/);
  if (m) return `${m[1]}-${pad(Number(m[2]))}-${pad(Number(m[3]))}`;
  m = s.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})$/);
  if (m) {
    let y = Number(m[3]);
    if (y < 100) y += y < 30 ? 2000 : 1900;
    return `${y}-${pad(Number(m[1]))}-${pad(Number(m[2]))}`;
  }
  const d = new Date(s);
  if (!isNaN(d.getTime())) return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
  return s;
}

/** "lastname|YYYYMMDD" or null — the secondary match key when phone is absent. */
export function lastDobKey(lastName: unknown, dob: unknown): string | null {
  const last = isKeyHash(lastName) ? lastName : isUnkeyed(lastName) ? "" : String(lastName ?? "").trim().toLowerCase();
  if (!last) return null;
  if (isKeyHash(dob)) return `${isKeyHash(last) ? last : sha256Hex(last)}|${dob}`;
  if (isUnkeyed(dob)) return null;
  const d = digits(normalizeDob(dob));
  return d.length === 8 ? `${isKeyHash(last) ? last : sha256Hex(last)}|${sha256Hex(d)}` : null;
}

/** Last word of a full name, lowercased — what the sheet's single Name column
 *  yields; the webhook stores last_name separately. */
export function lastNameOf(fullName: unknown): string {
  const v = String(fullName ?? "").trim();
  // A scrubbed admission name is "<hash of the full name>|<hash of the surname>": the surname's hash is the key part.
  const keyed = v.match(/^[0-9a-f]{64}\|([0-9a-f]{64})$/);
  if (keyed) return keyed[1]!;
  if (/^[0-9a-f]{64}$/.test(v) || isUnkeyed(v)) return "";
  return v.split(/\s+/).pop()?.toLowerCase() ?? "";
}

// ── ported from the app's shared/identifier-hash.ts (R108) ──────────────────
// The stored form of each OCH identifier. One function, no second variant.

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

/** A page address without its query string or fragment (where a form can put a name or a number). */
export function stripQuery(url: string | null): string | null {
  if (url == null) return url;
  const cut = url.search(/[?#]/);
  return cut < 0 ? url : url.slice(0, cut);
}

/** A sheet date cell → a UTC Date at midnight, or null. Explicit M/D/YYYY
 *  first so the result never depends on the runner's local timezone (a bare
 *  `new Date("9/1/2026")` is local time and, read back as UTC, can land on
 *  8/31 in a UTC+ zone). */
export function parseSheetDate(v: unknown): Date | null {
  const s = String(v ?? "").trim();
  if (!s) return null;
  let m = s.match(/^(\d{1,2})[/\-.](\d{1,2})[/\-.](\d{2,4})/);
  if (m) {
    let y = Number(m[3]);
    if (y < 100) y += 2000;
    return new Date(Date.UTC(y, Number(m[1]) - 1, Number(m[2])));
  }
  m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (m) return new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  const d = new Date(s);
  if (isNaN(d.getTime())) return null;
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
}

// ── Admission status classification ─────────────────────────────────────
// Shared by import-och and import-offline-conversions so both agree on
// which sheet rows count as an admission. Whole-word tokens, not substring
// matches: the old regexes turned "Admitted (no insurance)" into a denial
// via the "no" inside the parenthetical and treated "Discharged" (an
// admission that already ended) as not admitted. OCH's live vocabulary —
// "Admitted", "Did Not Admit", "Not Qualified", "Referred Out", "Potential"
// — all classify correctly here. "Pending" (not admitted yet) and a blank
// status (no disposition written) are non-admissions too; both turned up live.
const STATUS_DENY = new Set(["not", "no", "denied", "lost", "inactive", "potential", "referred", "qualified", "tbd", "pending"]);
const STATUS_DENY_PREFIXES = ["declin", "reject"];
const STATUS_ALLOW = new Set(["admitted", "enrolled", "accepted", "active", "discharged", "won", "y", "yes", "1"]);
const STATUS_ALLOW_PREFIXES = ["admit", "complete"];

/** True only when the status carries an ALLOW word and no DENY word.
 *  Parenthetical qualifiers ("Admitted (no insurance)") are dropped before
 *  tokenizing so a note never negates the disposition. Anything with
 *  neither kind of word is NOT admitted, and is collected into
 *  `unrecognized` (when given) so the run can print it once at the end —
 *  a new label appearing on the sheet should be visible, not silently
 *  dropped. */
export function isAdmittedStatus(cell: unknown, unrecognized?: Set<string>): boolean {
  const raw = String(cell ?? "").trim();
  // A blank status is nobody having written a disposition yet. It is not a new
  // word, so it is not reported as one; it is simply not an admission.
  if (!raw) return false;
  const tokens = raw.toLowerCase().replace(/\([^)]*\)/g, " ").split(/[^a-z0-9]+/).filter(Boolean);
  const deny = tokens.some((t) => STATUS_DENY.has(t) || STATUS_DENY_PREFIXES.some((p) => t.startsWith(p)));
  const allow = tokens.some((t) => STATUS_ALLOW.has(t) || STATUS_ALLOW_PREFIXES.some((p) => t.startsWith(p)));
  if (allow && !deny) return true;
  if (!deny && !allow) unrecognized?.add(raw);
  return false;
}

/** Print the statuses isAdmittedStatus couldn't classify — once, at the end
 *  of a run — so a new sheet label gets added to the lists above instead of
 *  quietly zeroing out admissions. */
export function reportUnrecognizedStatuses(unrecognized: Set<string>): void {
  if (!unrecognized.size) return;
  console.warn(
    `Unrecognized status value(s) treated as NOT admitted — add to lead-keys.ts if any is a real admission: ${Array.from(unrecognized).map((s) => `"${s}"`).join(", ")}`,
  );
}

export const ymd = (d: Date): string => d.toISOString().slice(0, 10);
export const ym = (d: Date): string => d.toISOString().slice(0, 7);
