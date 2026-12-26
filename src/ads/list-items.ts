/**
 * Findings that carry a LIST (negatives for a campaign, new keywords, new ads).
 * Once a list row's change is applied it is the measurement record and is never
 * rewritten; items not in it go to a further row, `<entity id>#2`, `#3`, …
 * Budget, bid and single-item findings are not lists and keep one row. Pure.
 */
import { norm } from "./ops/exact-negatives.js";
import type { DerivedFinding } from "./rules.js";

type ChangePayload = NonNullable<DerivedFinding["changePayload"]>;

const LIST_TYPES = new Set(["wasted_search_term", "converting_search_term", "keyword_gap", "thin_ad_group", "weak_ad_strength", "low_quality_score"]);
export const isListFinding = (findingType: string) => LIST_TYPES.has(findingType);

export const baseEntityId = (entityId: string) => entityId.replace(/#\d+$/, "");
export const batchOf = (entityId: string) => Number(/#(\d+)$/.exec(entityId)?.[1] ?? 1);

/** A negative belongs to one campaign; a keyword or a new ad counts wherever in the account it was added. */
export const negativeKey = (campaignId: string, term: string) => `neg:${campaignId}:${norm(term)}`;
export const keywordKey = (term: string) => `kw:${norm(term)}`;
export const adKey = (adGroupResourceName: string) => `rsa:${adGroupResourceName}`;

function keysOf(op: string, item: any, campaignId: string): string[] {
  if (op === "campaignNegatives") return (item?.keywords ?? []).map((k: string) => negativeKey(campaignId, k));
  if (op === "addKeywords") return [keywordKey(String(item?.term ?? ""))];
  if (op === "createRsa") return [adKey(String(item?.adGroupResourceName ?? ""))];
  return [];
}

export function payloadKeys(payload: ChangePayload | null, entityId: string): string[] {
  const campaignId = entityId.split(":")[0] ?? "";
  return ((payload?.body ?? []) as any[]).flatMap((i) => keysOf(payload!.op, i, campaignId));
}

/** The payload without what was already applied. Null = nothing new is in it. */
export function withoutApplied(payload: ChangePayload | null, entityId: string, applied: ReadonlySet<string>): ChangePayload | null {
  if (!payload) return null;
  const campaignId = entityId.split(":")[0] ?? "";
  const body = (payload.body as any[]).flatMap((i) => {
    if (payload.op !== "campaignNegatives") return keysOf(payload.op, i, campaignId).some((k) => applied.has(k)) ? [] : [i];
    const keywords = (i.keywords ?? []).filter((k: string) => !applied.has(negativeKey(campaignId, k)));
    return keywords.length ? [{ ...i, keywords }] : [];
  });
  return body.length ? { ...payload, body } as ChangePayload : null;
}
