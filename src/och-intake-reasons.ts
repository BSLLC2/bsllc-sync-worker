/**
 * OCH intake notes -> one reason code per web enquiry that did not admit
 * (handoff 147, app schema v324, sync payload key `intake_reasons`).
 *
 * PATIENT DATA RULE (HIPAA, 42 CFR Part 2). The note is about a patient. It is
 * read in memory inside the row loop, classified, and dropped. This module
 * never returns, keeps, logs or prints any part of it: what leaves is a code.
 * Errors and log lines name the tab and a row count only.
 */
import { intakeOutcomeReason, isIntakeReason, type IntakeReason } from "./intake-outcome-reason.js";

/** The exact shape the app's sync contract accepts. Nothing else rides along. */
export interface IntakeReasonRecord { client_id: string; inquiry_id: string; reason: IntakeReason }
export const INTAKE_REASON_RECORD_KEYS = ["client_id", "inquiry_id", "reason"] as const;

/**
 * The intake notes column, found by its heading. "Comments" is excluded on
 * purpose (the board's comment column is not the intake note). -1 = absent:
 * the caller sends nothing and reports "could not read", never zero.
 */
export function findNotesCol(header: ReadonlyArray<string | null | undefined>): number {
  const norm = header.map((h) => (h ?? "").toString().trim().toLowerCase());
  const exact = norm.findIndex((h) => h === "notes" || h === "note" || h === "intake notes" || h === "intake note");
  if (exact >= 0) return exact;
  return norm.findIndex((h) => /\bnotes?\b/.test(h) && !/comment/.test(h));
}

/** One payload object for an enquiry, or null when the note is empty. */
export function intakeReasonRecord(clientId: string, inquiryId: string | null | undefined, note: unknown): IntakeReasonRecord | null {
  if (!inquiryId) return null;
  const reason = intakeOutcomeReason(typeof note === "string" ? note : note == null ? null : String(note));
  if (reason == null || !isIntakeReason(reason)) return null;
  return { client_id: clientId, inquiry_id: inquiryId, reason };
}

/**
 * One code per enquiry. The board can carry the same person twice; the later
 * row (the one lower on the sheet) wins, which is the most recent intake call.
 */
export function onePerInquiry(records: ReadonlyArray<IntakeReasonRecord>): IntakeReasonRecord[] {
  const by = new Map<string, IntakeReasonRecord>();
  for (const r of records) by.set(r.inquiry_id, r);
  return Array.from(by.values());
}
