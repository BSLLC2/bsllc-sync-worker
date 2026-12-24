/**
 * Automatic ad copy: what may be said. PURE. No model call here.
 *
 * Two sorts of wording, marked `copySource` on the payload: "ai_written" (the
 * app's writer; rules in ad-copy-rules.ts) and "reused" (below).
 *
 * A reused line is accepted only where every part of it is supported by a confirmed
 * fact: an ad already running in the account, or a confirmed service. A part is
 * a stock call to action, or words that appear together, in that order, in one
 * fact. A part carrying a number, a price, a guarantee, a superlative or an
 * outcome or health claim must be a WHOLE fact, so no condition is cut off it.
 * Healthcare copy is never automatic (LegitScript): it goes to a person.
 */
import { matchesRecordedName } from "../competitor-names.js";
import { AD_COPY_PARAMS, NEEDS_WHOLE, NEGATION, STOCK_CTAS } from "./ad-copy-rules.js";

export { STOCK_CTAS };

export interface AdCopy { headlines: string[]; descriptions: string[] }
export interface CopyFacts {
  healthcare: boolean | null;
  /** Headlines and descriptions of ads running in this account. */
  adTexts: readonly string[];
  services: readonly string[];
  competitorNames: readonly string[] | null;
}

export const HEADLINE_MAX = AD_COPY_PARAMS.headlineMax;
export const DESCRIPTION_MAX = AD_COPY_PARAMS.descriptionMax;
export const HEADLINES = AD_COPY_PARAMS.reused.headlines;
export const DESCRIPTIONS = AD_COPY_PARAMS.reused.descriptions;

const words = (s: string) => ` ${s.toLowerCase().replace(/[^\p{L}\p{N}$%£€']+/gu, " ").trim()} `;

/** Null = supported. */
export function unsupported(line: string, facts: CopyFacts): string | null {
  if (/[{}<>]/.test(line)) return "carries a placeholder or markup";
  if (facts.competitorNames?.some((n) => matchesRecordedName(line, [n]))) return "names a competitor";
  const whole = [...facts.adTexts, ...facts.services].filter(Boolean);
  const wholeSet = new Set(whole.flatMap((f) => [words(f), ...f.split(/[.!?|]+/).map(words)]).filter((w) => w.trim()));
  if (wholeSet.has(words(line))) return null;
  const parts = line.split(/[.!?|:;]+|\s[-–—]\s/).map((p) => p.trim()).filter((p) => words(p).trim());
  if (!parts.length) return "says nothing";
  for (const p of parts) {
    const w = words(p);
    if (STOCK_CTAS.has(w.trim()) || wholeSet.has(w)) continue;
    if (NEEDS_WHOLE.test(p)) return `"${p}" makes a claim that is not stated that way in any confirmed fact`;
    // A fact that denies something is only ever quoted whole.
    if (!whole.some((f) => !NEGATION.test(f) && words(f).includes(w))) return `"${p}" is not in any confirmed fact`;
  }
  return null;
}

/** Every reason the copy is refused. Empty = it may be created. */
export function validateAdCopy(copy: AdCopy, facts: CopyFacts): string[] {
  if (facts.healthcare !== false) {
    return [facts.healthcare ? "this is a healthcare client: ad copy goes to a person (LegitScript)" : "whether this is a healthcare client could not be read"];
  }
  const out: string[] = [];
  const check = (list: unknown, what: string, [min, max]: readonly [number, number], chars: number) => {
    if (!Array.isArray(list) || list.length < min || list.length > max) { out.push(`${min} to ${max} ${what}s are needed`); return; }
    if (new Set(list.map((l) => words(String(l)))).size !== list.length) out.push(`a ${what} is repeated`);
    for (const l of list as string[]) {
      if (typeof l !== "string" || !l.trim()) { out.push(`an empty ${what}`); continue; }
      if (l.length > chars) out.push(`${what} "${l}" is over ${chars} characters`);
      const why = unsupported(l, facts);
      if (why) out.push(`${what} "${l}": ${why}`);
    }
  };
  check(copy.headlines, "headline", HEADLINES, HEADLINE_MAX);
  check(copy.descriptions, "description", DESCRIPTIONS, DESCRIPTION_MAX);
  return out;
}

export interface AdCopyRequest {
  adGroupName: string;
  /** This ad group's own running ads, then the rest of the account's. */
  ownHeadlines: readonly string[];
  ownDescriptions: readonly string[];
  services: readonly string[];
}

/** Stored on a new-ad finding as `evidence.copy`, for the app's writer (server/ads-copy-writer.ts).
 *  The app writes; `createRsa` checks again against live facts, so nothing here is trusted later. */
export interface AdCopyRequests {
  paramsVersion: number;
  /** Never ads or lines a model wrote as anything to quote. */
  /** Every running line, for what limits an area or reads like healthcare. Never quoted from here. */
  accountTexts: string[];
  services: string[];
  locations: string[];
  brandNames: string[];
  groups: {
    adGroupResourceName: string; adGroupName: string; keywords: string[]; finalUrl: string;
    /** This ad group's running lines that may be quoted alone. */
    adTexts: string[]; pageTexts: string[]; why: "thin" | "weak";
  }[];
}

/** Whatever reuses copy. Its output is always put through `validateAdCopy`. A
 *  model writes in the app instead (docs/ads-operations.md). */
export interface AdCopyWriter { write(req: AdCopyRequest): Promise<AdCopy | null> }

/** No model: the ad group's own lines plus the services its name carries. Null
 *  where that adds nothing the group does not already say. */
export const factsWriter: AdCopyWriter = {
  async write(req) {
    const title = (s: string) => s.replace(/\b\p{L}/gu, (c) => c.toUpperCase());
    const group = words(req.adGroupName);
    const fresh = req.services.filter((s) => s.length <= HEADLINE_MAX
      && words(s).trim().split(" ").some((w) => w.length > 3 && group.includes(` ${w} `))
      && !req.ownHeadlines.some((h) => words(h) === words(s))).map(title);
    if (!fresh.length) return null;
    const headlines = Array.from(new Set([...fresh, ...req.ownHeadlines])).slice(0, HEADLINES[1]);
    const descriptions = Array.from(new Set(req.ownDescriptions)).slice(0, DESCRIPTIONS[1]);
    return headlines.length >= HEADLINES[0] && descriptions.length >= DESCRIPTIONS[0] ? { headlines, descriptions } : null;
  },
};
