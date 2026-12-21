// R208: routine Google Ads fixes a client has consented to. Pure.
// Mirrors shared/routine-fixes.ts in the app; verify-routine-fixes pins the list.

export const ROUTINE_AUTO_CLASSES = [
  "negative_brand_name",
  "negative_off_offer",
  "reenable_planned",
  "pause_keyword_past_cut",
] as const;
export type RoutineClass = (typeof ROUTINE_AUTO_CLASSES)[number];

/** `approved_by` on a finding the consent approved, and nothing else. */
export const ROUTINE_APPROVER = "routine-fixes consent";

export interface RoutineFixesConsent { on: boolean; churned: boolean }

export function isAutoClass(v: unknown): v is RoutineClass {
  return typeof v === "string" && (ROUTINE_AUTO_CLASSES as readonly string[]).includes(v);
}

/** Null = the consent covers it; otherwise the reason to record. */
export function routineRefusal(routineClass: unknown, consent: RoutineFixesConsent): string | null {
  if (!isAutoClass(routineClass)) return `"${String(routineClass)}" is not a class the client's consent covers, so it needs a person's Approve.`;
  if (consent.churned) return "The client has churned, so nothing is changed on their account.";
  if (!consent.on) return "The client's consent for routine fixes is not on (none given, or withdrawn). Nothing was changed.";
  return null;
}

export interface FindingEventLite { action: string; actor: string | null; at?: unknown }

/**
 * Did a PERSON already say no, hold, or take this over? Then the consent never
 * approves it again, however the evidence moves. Oldest event first.
 * A machine closure (the sweep) is by a job name, never an email address.
 */
export function personStopped(events: readonly FindingEventLite[]): boolean {
  let held = false;
  for (const e of events) {
    if (e.action === "rollback_requested" || e.action === "rolled_back" || e.action === "done_in_editor") return true;
    if (e.action === "dismissed" && (e.actor ?? "").includes("@")) return true;
    if (e.action === "held_set") held = true;
    if (e.action === "held_cleared") held = false;
  }
  return held;
}

/** Value of one lead (close rate x first-year customer value), the client's "cut value". Null = not recorded. */
export function cutValueCents(e: { customerValueCents?: number | null; closeRatePct?: number | null } | null | undefined): number | null {
  const v = e?.customerValueCents, r = e?.closeRatePct;
  if (v == null || r == null || !(v > 0) || !(r > 0)) return null;
  return Math.round((v * r) / 100);
}

export type OffOfferFamily = "job_search" | "diy_or_free";

// A free consultation or estimate is how a buyer asks, not someone avoiding paying.
const FREE_BUYER = /\b(toll free|free (consultation|consult|estimate|quote|assessment|evaluation|inspection))\b|\b(smoke|alcohol|drug|pain|sugar|gluten) free\b/;
const JOBS = /\b(jobs|careers?|salary|salaries|hiring)\b/;
const DIY = /\b(diy|how to|free|templates?)\b/;

/** The fixed off-offer families. A city outside the targeted locations is not
 *  one here: this worker does not read a campaign's locations. */
export function offOfferFamily(term: string): OffOfferFamily | null {
  const t = term.toLowerCase().replace(/[-_]+/g, " ").replace(/\s+/g, " ").trim();
  if (JOBS.test(t)) return "job_search";
  if (FREE_BUYER.test(t)) return null;
  return DIY.test(t) ? "diy_or_free" : null;
}

/** A search term the platform will accept as a keyword. */
export function usableAsKeyword(term: string): boolean {
  const t = term.trim();
  return t.length > 0 && t.length <= 80 && t.split(/\s+/).length <= 10 && !/[!@%,*^();=\[\]{}<>?\\|~`"]/.test(t);
}
