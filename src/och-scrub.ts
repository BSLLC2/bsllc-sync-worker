/**
 * Handoff 150 (R108): what an OCH row looks like at the moment the worker writes it. Pure: no database, no network.
 * Name, phone, email and date of birth go out as the hashed key (hashIdentifier in lead-keys.ts, the app's function),
 * free text and the raw form body as null, and the landing page without its query string or fragment.
 * Only OCH goes through here; every other client's rows are written exactly as before.
 * Logs: counts only. Rules: docs/PATIENT-DATA-RULES.md.
 */
import { hashIdentifier } from "./lead-keys.js";
import type { AdmissionRecord } from "./emit.js";

export const OCH_CLIENT_SLUG = "ohio-community-health-och";
export const isOchSlug = (slug: string | null | undefined): boolean => slug === OCH_CLIENT_SLUG;

/** `https://host/path?x=1#y` becomes `https://host/path`. Null stays null; text that is not a URL loses anything after ? or #. */
export function stripQuery(url: string | null | undefined): string | null {
  if (url == null) return null;
  const i = url.search(/[?#]/);
  return i < 0 ? url : url.slice(0, i);
}

/** An admissions row as the import writes it: name pair, phone hash, dob hash. */
export function scrubAdmissionRecord(r: AdmissionRecord): AdmissionRecord {
  return { ...r, name: hashIdentifier("admissionName", r.name), phone: hashIdentifier("phone", r.phone), dob: hashIdentifier("dob", r.dob) };
}

export interface InquiryIdentity {
  firstName: string | null; lastName: string | null; email: string | null; phone: string | null; dob: string | null;
  rawJson: string | null; heardDetail: string | null; pageUrl: string | null;
}
/** A web enquiry's personal columns as written. The raw body keeps its provenance marker only when it is a bare backfill tag. */
export function scrubInquiryIdentity<T extends Partial<InquiryIdentity>>(r: T): T {
  const out: Record<string, unknown> = { ...r };
  if ("firstName" in r) out.firstName = hashIdentifier("firstName", r.firstName);
  if ("lastName" in r) out.lastName = hashIdentifier("surname", r.lastName);
  if ("email" in r) out.email = hashIdentifier("email", r.email);
  if ("phone" in r) out.phone = hashIdentifier("phone", r.phone);
  if ("dob" in r) out.dob = hashIdentifier("dob", r.dob);
  if ("rawJson" in r) out.rawJson = null;
  if ("heardDetail" in r) out.heardDetail = null;
  if ("pageUrl" in r) out.pageUrl = stripQuery(r.pageUrl);
  return out as T;
}

/** A CRM record's display name for lead_attributions, replaced by a label that names nobody. */
export function scrubRecordName(date: string | null | undefined, recordId: string): string {
  const day = /^\d{4}-\d{2}-\d{2}/.test(date ?? "") ? date!.slice(0, 10) : "undated";
  return `Record ${day} #${recordId.replace(/[^a-z0-9]/gi, "").slice(-4).toLowerCase() || "0"}`;
}
