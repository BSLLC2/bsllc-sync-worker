/**
 * Refusals the apply job makes BEFORE it touches an account. Pure.
 *
 *  - contradictory pair: two approved findings in one run that move the same
 *    campaign's budget in opposite directions. Neither is applied: a person
 *    decides which one they meant.
 *  - second same-direction budget move on a campaign in one run: the first is
 *    applied, the second waits for the next run, so two +25% steps are never
 *    stacked on one read of the account (cumulative budget control).
 *  - rank-limited budget increase: the finding's own evidence shows more
 *    impressions lost to Ad Rank than to budget, so more budget buys nothing.
 *    Absent rank evidence is unknown and does not block.
 */
export interface ApprovedFinding {
  id: string;
  findingType: string;
  payload: { op: string; body: unknown } | null;
  evidenceMetrics: Record<string, number> | null;
  /** Platform and account, for the per-run cap on new keywords. */
  accountKey?: string;
  /** R215: an automatic budget pull-back. It wins over a raise of the same budget, which waits. */
  pullback?: boolean;
}

export interface BudgetMove { key: string; dir: "up" | "down" | "flat" }

export function budgetMoves(payload: { op: string; body: unknown } | null): BudgetMove[] {
  if (!payload || payload.op !== "budgets" || !Array.isArray(payload.body)) return [];
  const out: BudgetMove[] = [];
  for (const b of payload.body as Array<Record<string, unknown>>) {
    const key = String(b.campaignId ?? b.campaign ?? "");
    const from = Number(b.fromDailyMicros);
    const to = Number(b.newDailyUsd) * 1_000_000;
    if (!key || !Number.isFinite(from) || !Number.isFinite(to)) continue;
    out.push({ key, dir: to > from ? "up" : to < from ? "down" : "flat" });
  }
  return out;
}

/** The things one of the added operations would touch. Two approved findings on
 *  the same thing are never applied from one reading. */
export function touched(payload: { op: string; body: unknown } | null): string[] {
  if (!payload || !Array.isArray(payload.body) || payload.op === "budgets" || payload.op === "campaignNegatives") return [];
  return (payload.body as Array<Record<string, unknown>>)
    .map((b) => payload.op === "addKeywords" ? `${b?.campaignId}|${String(b?.term ?? "").toLowerCase()}` : b?.resourceName ?? b?.campaignResourceName ?? b?.adGroupResourceName ?? (b?.phrase ? `${b.campaignId}|${b.phrase}` : null))
    .filter((k): k is string => typeof k === "string" && !!k);
}

export const MAX_NEW_KEYWORDS_PER_RUN = 5;

export interface GuardResult {
  /** finding id -> reason, for findings that must NOT be applied this run */
  refused: Map<string, { reason: string; kind: "contradiction" | "rank_limited" | "stacked" }>;
}

export function rankLimitedReason(f: ApprovedFinding): string | null {
  if (f.findingType !== "budget_limited" || !f.evidenceMetrics) return null;
  const rank = f.evidenceMetrics.rankLostShare, budget = f.evidenceMetrics.budgetLostShare;
  if (typeof rank !== "number" || typeof budget !== "number" || !Number.isFinite(rank) || !Number.isFinite(budget)) return null;
  if (rank > budget) {
    return `Refused: ${Math.round(rank * 100)}% of impressions are lost to Ad Rank and only ${Math.round(budget * 100)}% to budget, so a bigger budget would not buy the missing impressions.`;
  }
  return null;
}

export function guardApprovedBatch(batch: ApprovedFinding[]): GuardResult {
  const refused: GuardResult["refused"] = new Map();
  const moves = new Map<string, Array<{ id: string; dir: BudgetMove["dir"] }>>();
  for (const f of batch) {
    const rank = rankLimitedReason(f);
    if (rank) { refused.set(f.id, { reason: rank, kind: "rank_limited" }); continue; }
    for (const m of budgetMoves(f.payload)) {
      const list = moves.get(m.key) ?? [];
      list.push({ id: f.id, dir: m.dir });
      moves.set(m.key, list);
    }
  }
  const held = new Set<string>();
  const newKeywords = new Map<string, number>();
  for (const f of batch) {
    if (refused.has(f.id)) continue;
    const keys = touched(f.payload);
    if (keys.some((k) => held.has(k))) {
      refused.set(f.id, { kind: "stacked", reason: "Waiting: another approved change to the same item goes first in this run." });
      continue;
    }
    if (f.payload?.op === "addKeywords" && keys.length) {
      const account = f.accountKey ?? "";
      const total = (newKeywords.get(account) ?? 0) + keys.length;
      if (total > MAX_NEW_KEYWORDS_PER_RUN) {
        refused.set(f.id, { kind: "stacked", reason: `Waiting: at most ${MAX_NEW_KEYWORDS_PER_RUN} new keywords are added to an account in one run.` });
        continue;
      }
      newKeywords.set(account, total);
    }
    for (const k of keys) held.add(k);
  }
  for (const [key, list] of moves) {
    const dirs = new Set(list.filter((x) => x.dir !== "flat").map((x) => x.dir));
    // R215: a pull-back wins its budget. Anything else on it, a move that raises or lowers it included, waits.
    const pulls = new Set(list.filter((x) => batch.some((f) => f.id === x.id && f.pullback)).map((x) => x.id));
    if (pulls.size) {
      for (const x of list) {
        if (!pulls.has(x.id)) refused.set(x.id, { kind: "stacked", reason: `Waiting: the budget of "${key}" is being lowered to stay within the approved month.` });
      }
      continue;
    }
    if (dirs.has("up") && dirs.has("down")) {
      for (const x of list) {
        refused.set(x.id, { kind: "contradiction",
          reason: `Refused: two approved changes move the budget of "${key}" in opposite directions in the same run. Neither was applied; a person has to say which one is meant.` });
      }
      continue;
    }
    // Same direction twice: the first (list order = priority order) goes ahead.
    const seen = new Set<string>();
    for (const x of list) {
      if (seen.has(x.id)) continue;
      seen.add(x.id);
      if (seen.size > 1 && !refused.has(x.id)) {
        refused.set(x.id, { kind: "stacked",
          reason: `Waiting: another approved change to the budget of "${key}" goes first in this run. This one is held for the next run so two steps are never stacked on one reading.` });
      }
    }
  }
  return { refused };
}

/** Is this budgets body a move: one lowered, one raised, and no more in total? */
export function isBudgetMove(body: unknown): boolean {
  if (!Array.isArray(body) || body.length !== 2) return false;
  const deltas = body.map((b: any) => Math.round(Number(b?.newDailyUsd) * 1_000_000) - Number(b?.fromDailyMicros));
  return deltas.every(Number.isFinite) && Math.min(...deltas) < 0 && Math.max(...deltas) > 0 && deltas[0]! + deltas[1]! <= 0;
}
