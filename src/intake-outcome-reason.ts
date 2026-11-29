/**
 * Why an enquiry did not become an admission, as a CODE. Pure: text in, one code out.
 *
 * PATIENT DATA RULE (HIPAA, 42 CFR Part 2). OCH's intake sheet carries a free-text note per lead. That text is about a
 * patient. It is read once, in memory, where it is imported, turned into one of these codes, and dropped. Only the code is
 * ever stored, logged, shown or put in a test. Nothing here returns, keeps or prints any part of the note.
 *
 * COPY RULE. The worker runs a verbatim copy of `intakeOutcomeReason` (docs/worker-handoffs/147-och-intake-reasons.md).
 * The two MUST stay in step: change both together. `tests/pure/intake-outcome-reason.test.ts` pins the rule.
 *
 * Order matters: the first group that matches wins. A note that names none of them but has text is "other". An empty or
 * missing note is null (unanswered), never "other".
 */
export const INTAKE_REASON_CODES = [
  "unreachable", "insurance", "level_of_care", "no_show", "chose_other", "spam", "not_ready", "out_of_area",
] as const;
export type IntakeReasonCode = (typeof INTAKE_REASON_CODES)[number];
export type IntakeReason = IntakeReasonCode | "other";

/** Plain labels. Fixed text only, never built from a note. */
export const INTAKE_REASON_LABEL: Record<IntakeReason, string> = {
  unreachable: "Could not be reached",
  insurance: "Insurance not accepted",
  level_of_care: "Needed a different level of care",
  no_show: "Did not show up",
  chose_other: "Chose another provider",
  spam: "Spam or wrong number",
  not_ready: "Not ready for treatment",
  out_of_area: "Outside the area we serve",
  other: "Another reason",
};

const RULES: ReadonlyArray<readonly [IntakeReasonCode, RegExp]> = [
  ["spam", /\b(spam|robocall|telemarket|sales call|wrong number|prank|fake|solicit)/],
  ["no_show", /\bno[- ]?show|\bdid not (show|arrive|come)|\bdidn'?t (show|arrive|come)|\bfailed to (show|arrive)/],
  ["chose_other", /\b(went|going|chose|choose|picked|decided on|signed up) (to|with|for|elsewhere)\b.*\b(other|another|different|elsewhere|facility|provider|program)|\banother (facility|provider|program|center|centre|rehab)|\bwent elsewhere|\bchose (another|other)/],
  ["insurance", /\binsurance|\bmedicaid|\bmedicare|\bout[- ]of[- ]network|\bnot (covered|accepted)|\bno coverage|\buninsured|\bpayer\b/],
  ["level_of_care", /\blevel of care|\bwrong level|\bneeds? (detox|residential|inpatient|higher|medical)|\bhigher level|\bmedically unstable|\bnot (a )?(good )?fit\b|\bmental health (only|primary)/],
  ["out_of_area", /\bout of (state|area|county)|\btoo far|\bdifferent state|\bnot local|\bdoes not live/],
  ["unreachable", /\bunreachable|\bno answer|\bno response|\bnot responding|\bnever (answered|called back|responded)|\bvoicemail|\bleft (a )?(vm|message)|\bdisconnected|\bcould not (reach|contact)|\bcouldn'?t (reach|contact)|\bunable to (reach|contact)|\bno (call ?back|contact)/],
  ["not_ready", /\bnot ready|\bchanged (his|her|their) mind|\bdeclined|\brefus|\bthinking about it|\bno longer (interested|need)|\bnot interested/],
];

export function intakeOutcomeReason(noteText: string | null | undefined): IntakeReason | null {
  if (typeof noteText !== "string") return null;
  const t = noteText.toLowerCase().replace(/\s+/g, " ").trim();
  if (!t) return null;
  for (const [code, re] of RULES) if (re.test(t)) return code;
  return "other";
}

export function isIntakeReason(v: unknown): v is IntakeReason {
  return v === "other" || (INTAKE_REASON_CODES as readonly string[]).includes(v as string);
}

export interface ReasonCount { reason: IntakeReason; label: string; count: number }

/** Count codes, most common first (ties by code order). Unknown or null values are skipped, not counted. */
export function countIntakeReasons(codes: ReadonlyArray<string | null | undefined>): ReasonCount[] {
  const n = new Map<IntakeReason, number>();
  for (const c of codes) if (isIntakeReason(c)) n.set(c, (n.get(c) ?? 0) + 1);
  const order: IntakeReason[] = [...INTAKE_REASON_CODES, "other"];
  return Array.from(n, ([reason, count]) => ({ reason, label: INTAKE_REASON_LABEL[reason], count }))
    .sort((a, b) => b.count - a.count || order.indexOf(a.reason) - order.indexOf(b.reason));
}

/**
 * The line Marketing's "Dig in" can cite: the top reason and its count. Null when there is no data. "other" is never
 * cited as the top reason when a named one exists. STAFF SCREENS ONLY: anything a client sees must pass small-count
 * suppression first (fewer than 11 reads "fewer than 11"); see docs/PATIENT-DATA-RULES.md.
 */
export function topLossReason(counts: ReadonlyArray<ReasonCount>): ReasonCount | null {
  const named = counts.find((c) => c.reason !== "other");
  return named ?? counts[0] ?? null;
}

/**
 * One reason per lead, so a person who has a sheet note AND a call is counted once. A lead is the last ten digits of the
 * phone; a row with no phone stands alone. The sheet code wins over a call code; otherwise the newest row wins.
 * Returns the codes only.
 */
export function onePerLead(rows: ReadonlyArray<{ key: string | null; reason: string | null; source: string | null; at: Date; id: string }>): string[] {
  const best = new Map<string, (typeof rows)[number]>();
  for (const r of rows) {
    if (!isIntakeReason(r.reason)) continue;
    const k = r.key && r.key.length >= 7 ? `p:${r.key}` : `id:${r.id}`;
    const cur = best.get(k);
    const rank = (x: typeof r) => (x.source === "sheet" ? 1 : 0);
    if (!cur || rank(r) > rank(cur) || (rank(r) === rank(cur) && r.at > cur.at)) best.set(k, r);
  }
  return Array.from(best.values(), (r) => r.reason as string);
}
