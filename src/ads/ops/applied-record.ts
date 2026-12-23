/**
 * What this system has already raised or loosened, from our own applied
 * findings, so monthly steps under 20% cannot add up past it. PURE.
 */
export type RecordedField = "cpc_bid_micros" | "target_cpa_micros" | "target_roas";

export interface AppliedRecord {
  resourceName: string;
  field: RecordedField;
  /** The effective value before and after. */
  before: number;
  after: number;
  /** False where a person approved it, or gave the permission marker. */
  automation: boolean;
  at: string;
}
export interface PersonSet { resourceName: string; field: RecordedField; at: string }

/**
 * The value before the first automated raise (or loosening) since a person last
 * set or approved this figure. Null = there is none to measure against.
 */
export function anchorValue(
  applied: readonly AppliedRecord[], personSets: readonly PersonSet[], resourceName: string, field: RecordedField,
  loosens: (before: number, after: number) => boolean,
): number | null {
  const mine = applied.filter((r) => r.resourceName === resourceName && r.field === field);
  const times = [...mine.filter((r) => !r.automation), ...personSets.filter((p) => p.resourceName === resourceName && p.field === field)]
    .map((x) => Date.parse(x.at));
  const since = Math.max(0, ...times);
  const first = mine.filter((r) => r.automation && Date.parse(r.at) > since && loosens(r.before, r.after))
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at))[0];
  return first ? first.before : null;
}

/** THROWS on a row that cannot be read: an unreadable record is not "no raise". */
export function recordsFrom(rows: readonly { rollback_json: string; approved_by: string | null; applied_at: unknown }[], isAutomation: (by: string | null) => boolean): AppliedRecord[] {
  const out: AppliedRecord[] = [];
  for (const row of rows) {
    for (const p of JSON.parse(row.rollback_json) as any[]) {
      if (p?.kind !== "keyword_bid" && p?.kind !== "bid_target") continue;
      const bid = p.kind === "keyword_bid";
      const before = Number(bid ? p.priorEffectiveMicros : p.prior), after = Number(bid ? p.newCpcMicros : p.next);
      const at = new Date(row.applied_at as string).toISOString();
      if (!(before > 0) || !(after > 0)) throw new Error("an applied change carries no readable before and after");
      out.push({
        resourceName: String(p.resourceName), before, after, at,
        field: bid ? "cpc_bid_micros" : p.leaf === "target_roas" ? "target_roas" : "target_cpa_micros",
        automation: isAutomation(row.approved_by) && !p.permissionUsed,
      });
    }
  }
  return out;
}
