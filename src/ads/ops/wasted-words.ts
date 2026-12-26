/**
 * Words that waste money across many cheap searches, where no one search has
 * enough to judge. Pure; `phraseFindings` (detect.ts) files what passes.
 *
 * The test is evidence-strength.ts's own zero-conversion reading, on the sum of
 * every search carrying the words. MANY LOOKS: the luck of each phrase's zero
 * comes from its clicks and spend alone, so the line is set where the lucky
 * zeros EXPECTED among everything looked at this run stay at 5% or less.
 */
import { keywordZeroReading, MIN_CLICKS_FOR_WASTED_TERM, ZERO_CHANCE_MAX } from "../evidence-strength.js";
import { negativeBlocks } from "../negative-match.js";
import type { SearchTermRow } from "../rules.js";
import { norm } from "./exact-negatives.js";

export const MIN_SEARCHES_FOR_PHRASE = 3;
export const MAX_PHRASES_PER_CAMPAIGN = 3;

const STOP = new Set(("a an the and or of for in to with at on by from my our your is are be it i me we you do does did how what where when why who which can " +
  "near that this these those as if vs not no").split(" "));

export const wordsOf = (s: string) => norm(s).split(" ").filter(Boolean);
export const meaningful = (w: string) => !STOP.has(w) && !/^\d+$/.test(w);

const stem = (w: string) => { const s = w.replace(/(ings|ing|ers|er|ies|es|ed|s)$/, ""); return s.length >= 3 ? s : w; };
const oneEdit = (a: string, b: string) => {
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  return [[1, 1], [1, 0], [0, 1]].some(([x, y]) => a.slice(i + x!) === b.slice(i + y!));
};
/** Same word, a form of it, or a likely misspelling. */
export const nearWord = (a: string, b: string): boolean =>
  a === b || stem(a) === stem(b) || (Math.min(a.length, b.length) >= 5 && (a.slice(0, 5) === b.slice(0, 5) || oneEdit(a, b)));

export interface WordCandidate { campaignId: string; phrase: string; hits: SearchTermRow[]; costMicros: number; clicks: number; line: string }
export interface WordsReading { passed: WordCandidate[]; tested: number; refused: Map<string, number> }

export function wastedWords(
  terms: readonly SearchTermRow[], exclude: { ours: readonly string[]; places: readonly string[] },
): WordsReading {
  const refused = new Map<string, number>();
  const no = (why: string) => refused.set(why, (refused.get(why) ?? 0) + 1);
  const ours = Array.from(new Set(exclude.ours.flatMap(wordsOf).filter(meaningful)));
  const places = new Set(exclude.places.flatMap(wordsOf));
  const campaigns = new Map<string, SearchTermRow[]>();
  for (const t of terms) campaigns.set(t.campaignId, [...(campaigns.get(t.campaignId) ?? []), t]);

  const looked: (Omit<WordCandidate, "line"> & { line: string; luck: number; converted: boolean })[] = [];
  let tested = 0;
  for (const [campaignId, rows] of Array.from(campaigns)) {
    // Every word and pair, with how many different searches carry it.
    const grams = new Map<string, Set<string>>();
    for (const t of rows) {
      const w = wordsOf(t.term);
      const see = (g: string) => grams.set(g, (grams.get(g) ?? new Set()).add(w.join(" ")));
      w.forEach((x, i) => { see(x); if (w[i + 1]) see(`${x} ${w[i + 1]}`); });
    }
    const sum = (list: SearchTermRow[], k: "clicks" | "costMicros" | "conversions") => list.reduce((s, t) => s + t[k], 0);
    const campaign = { campaignClicks: sum(rows, "clicks"), campaignConversions: sum(rows, "conversions"), campaignCostMicros: sum(rows, "costMicros") };
    for (const [phrase, searches] of Array.from(grams)) {
      const w = phrase.split(" ");
      if (!w.every(meaningful)) { no("a filler word or a number"); continue; }
      if (searches.size < MIN_SEARCHES_FOR_PHRASE) { no(`in fewer than ${MIN_SEARCHES_FOR_PHRASE} searches`); continue; }
      if (w.some((x) => places.has(x))) { no("a location the client serves"); continue; }
      if (w.some((x) => ours.some((o) => nearWord(x, o)))) { no("close to a service or a live keyword"); continue; }
      if (!(campaign.campaignConversions > 0)) { no("the campaign has no conversion to judge against"); continue; }
      const hits = rows.filter((t) => negativeBlocks(t.term, { text: phrase, matchType: "PHRASE", source: "campaign" }));
      const clicks = sum(hits, "clicks"), costMicros = sum(hits, "costMicros");
      const r = keywordZeroReading({ clicks, ...campaign, keywordCostMicros: costMicros });
      tested++;
      if (clicks < MIN_CLICKS_FOR_WASTED_TERM) { no(`under ${MIN_CLICKS_FOR_WASTED_TERM} clicks`); continue; }
      // Two readings are two looks, so where both exist each is charged.
      const best = Math.min(r.chanceOfNothing ?? 1, r.chanceByCost ?? 1);
      looked.push({ campaignId, phrase, hits, clicks, costMicros, line: r.line, luck: Math.min(1, best * (r.chanceByCost == null ? 1 : 2)),
        converted: hits.some((t) => t.conversions > 0 || t.allConversions > 0) });
    }
  }
  let expected = 0, line = -1;
  for (const l of [...looked].sort((a, b) => a.luck - b.luck)) {
    expected += l.luck;
    if (expected > ZERO_CHANCE_MAX) break;
    line = l.luck;
  }
  const passed: WordCandidate[] = [];
  for (const l of looked) {
    if (l.converted) no("a search carrying it converted");
    else if (l.luck > line) no("zero conversions could still be luck");
    else passed.push({ campaignId: l.campaignId, phrase: l.phrase, hits: l.hits, costMicros: l.costMicros, clicks: l.clicks, line: l.line });
  }
  // Largest waste first; on a tie the longer phrase, which blocks less.
  passed.sort((a, b) => b.costMicros - a.costMicros || wordsOf(b.phrase).length - wordsOf(a.phrase).length);
  return { passed, tested, refused };
}
