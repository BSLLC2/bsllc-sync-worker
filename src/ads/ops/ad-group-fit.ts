/**
 * Which existing ad group a new keyword belongs in. PURE.
 *
 * The same rule as the app's `chooseAdGroup` (shared/ads-service-coverage.ts):
 * the live keyword sharing the most significant words names the ad group, and a
 * tie or nothing in common names none. NOT a mirrored file: the app's function
 * sits in a module with imports, which the byte-for-byte convention does not
 * carry. This one is stricter: at least two shared words, or all of a one-word
 * phrase.
 */
import { ideaWords } from "../idea-relevance.js";
import { keywordCanServe, type ExistingKeyword } from "../query-promotion.js";

export interface FitKeyword { text: string; adGroupKey: string }

export function fittingAdGroup(phrase: string, keywords: readonly FitKeyword[]): string | null {
  const wanted = new Set(ideaWords(phrase));
  if (!wanted.size) return null;
  const score = new Map<string, number>();
  for (const k of keywords) {
    const shared = Array.from(new Set(ideaWords(k.text))).filter((w) => wanted.has(w)).length;
    if (shared > (score.get(k.adGroupKey) ?? 0)) score.set(k.adGroupKey, shared);
  }
  const best = Math.max(0, ...score.values());
  if (best < Math.min(2, wanted.size)) return null;
  const top = Array.from(score).filter(([, n]) => n === best);
  return top.length === 1 ? top[0]![0] : null;
}

/** The serving keywords of the audit's list, keyed to their ad group's id. */
export function fitKeywords(list: readonly ExistingKeyword[]): FitKeyword[] {
  return list.flatMap((k) => {
    const m = /^customers\/(\d+)\/adGroupCriteria\/(\d+)~/.exec(k.criterionResourceName ?? "");
    return m && keywordCanServe(k) === "yes" ? [{ text: k.text, adGroupKey: `customers/${m[1]}/adGroups/${m[2]}` }] : [];
  });
}
