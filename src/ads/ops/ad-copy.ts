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
import { AD_COPY_PARAMS, lawAd, lawLine, NEEDS_WHOLE, NEGATION, STOCK_CTAS, type LawContext, type SellingPoint } from "./ad-copy-rules.js";

export { STOCK_CTAS };

export interface AdCopy { headlines: string[]; descriptions: string[] }
export interface CopyFacts {
  healthcare: boolean | null;
  /** Headlines and descriptions of ads running in this account. */
  adTexts: readonly string[];
  services: readonly string[];
  competitorNames: readonly string[] | null;
  /** For the legal rules: approved points, other clients (null = unread), the client's names and places, and what the landing page says. */
  points: readonly SellingPoint[];
  otherClients: readonly string[] | null;
  brandNames: readonly string[];
  locations: readonly string[];
  pageTexts: readonly string[];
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
  return out.length ? out : lawRefusals(copy, facts);
}

/** shared legal rules (ad-copy-rules.ts, LAW) over every line and the whole ad. */
export function lawRefusals(copy: AdCopy, facts: CopyFacts): string[] {
  const c: LawContext = { healthcare: facts.healthcare, points: facts.points, competitorNames: facts.competitorNames, otherClients: facts.otherClients,
    brandNames: facts.brandNames, services: facts.services, locations: facts.locations };
  const out: string[] = [];
  for (const [list, kind] of [[copy.headlines, "headline"], [copy.descriptions, "description"]] as const) {
    for (const l of list) { const r = lawLine(l, kind, c); if (r) out.push(`${kind} "${l}": ${r.why} (rule ${r.rule})`); }
  }
  for (const r of lawAd(copy, c, facts.pageTexts)) out.push(`${r.why} (rule ${r.rule})`);
  return out;
}

/**
 * Healthcare reuse-only ads. OFF (HEALTHCARE_REUSE_ADS in ad-copy-rules.ts): turning it on needs the owner's
 * policy approval and Codex. No model and no new wording: whole, unedited lines from ads Google approved and
 * that are running in the SAME campaign to the SAME landing page. `pool` is those ads and no others.
 */
export function reuseOnlyCopy(pool: readonly AdCopy[], facts: CopyFacts): AdCopy | null {
  const c: LawContext = { healthcare: true, points: facts.points, competitorNames: facts.competitorNames, otherClients: facts.otherClients,
    brandNames: facts.brandNames, services: facts.services, locations: facts.locations };
  if (!facts.competitorNames?.length) return null;
  const take = (kind: "headline" | "description", [, max]: readonly [number, number]) =>
    Array.from(new Set(pool.flatMap((a) => a[`${kind}s`]))).filter((l) => !lawLine(l, kind, c)).slice(0, max);
  const copy = { headlines: take("headline", HEADLINES), descriptions: take("description", DESCRIPTIONS) };
  return reuseOnlyRefusals(copy, pool, facts).length ? null : copy;
}

export function reuseOnlyRefusals(copy: AdCopy, pool: readonly AdCopy[], facts: CopyFacts): string[] {
  if (!facts.competitorNames?.length) return ["no competitor names are recorded, so the copy cannot be checked for one"];
  const out: string[] = [];
  for (const [kind, [min, max]] of [["headline", HEADLINES], ["description", DESCRIPTIONS]] as const) {
    const list = copy[`${kind}s`];
    const have = new Set(pool.flatMap((a) => a[`${kind}s`]));
    if (list.length < min || list.length > max) out.push(`${min} to ${max} ${kind}s are needed`);
    for (const l of list) if (!have.has(l)) out.push(`${kind} "${l}" is not a whole line already running in this campaign to this page`);
  }
  return out.length ? out : lawRefusals(copy, { ...facts, healthcare: true });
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
  /** Every running line, for what limits an area or reads like healthcare. Never a source for AI wording. */
  accountTexts: string[];
  services: string[];
  locations: string[];
  brandNames: string[];
  groups: {
    adGroupResourceName: string; adGroupName: string; keywords: string[]; finalUrl: string;
    /** This ad group's running lines. Never a source for AI wording. */
    adTexts: string[]; pageTexts: string[]; why: "thin" | "weak" | "quality";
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
