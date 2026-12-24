/**
 * The rules for AI-written Google Ads wording. PURE, no imports: this file is
 * byte for byte the same in both repos (app shared/ad-copy-rules.ts, worker
 * src/ads/ops/ad-copy-rules.ts). `verify:wiring` compares them and each repo's
 * test pins the same hash. Change both together, and raise `version`.
 *
 * The app writes and checks with it; the worker checks again against live facts
 * before the ad is created. A model never has the last word: these do.
 *
 * A line passes only where
 *  - it is plain text in the platform's limits (no symbols, look-alike letters,
 *    phone numbers, markup, shouting or agency words), and names no competitor;
 *  - a number, price, guarantee, superlative, credential, time promise, scope
 *    word or outcome claim is there only inside a WHOLE running ad line or
 *    confirmed service (never the landing page's text);
 *  - in each clause, every meaningful word is stated together in ONE confirmed
 *    fact (so two facts cannot be joined into a third), apart from the client's
 *    own recorded names and places, and the neutral words below.
 */

export const AD_COPY_PARAMS = {
  version: 1,
  headlineMax: 30,
  descriptionMax: 90,
  /** AI-written ads. */
  headlines: [8, 15] as const,
  descriptions: [3, 4] as const,
  /** Headlines on the ad group's theme or keywords. */
  themeHeadlines: 3,
  /** Headlines saying something from the facts beyond the theme. */
  differentiatorHeadlines: 2,
  ctaHeadlines: [1, 2] as const,
  /** Ads that reuse the account's own lines word for word. */
  reused: { headlines: [3, 15] as const, descriptions: [2, 4] as const },
};

export interface GroundedFacts {
  healthcare: boolean | null;
  /** Headlines and descriptions of approved ads running in this account, never ones a model wrote. */
  adTexts: readonly string[];
  /** Confirmed services. */
  services: readonly string[];
  /** Recorded places the client serves. */
  locations: readonly string[];
  /** The client's own name and brand name. */
  brandNames: readonly string[];
  /** The landing page's stored title and headings. Words only, never a claim. */
  pageTexts: readonly string[];
  /** Null = none recorded, which refuses. */
  competitorNames: readonly string[] | null;
}

export type LineKind = "headline" | "description";
export interface AiCopy { headlines: string[]; descriptions: string[] }
export interface Refused { kind: LineKind; line: string; why: string }

/** Says nothing that could be untrue of a business that advertises. */
export const STOCK_CTAS = new Set([
  "call today", "call now", "call us today", "contact us", "contact us today", "get in touch", "get in touch today",
  "learn more", "find out more", "request a quote", "get a quote",
]);

export const NEEDS_WHOLE = /[0-9$%£€]|\b(best|top|number one|leading|fastest|cheapest|lowest|most|only|first|premier|guarantee[ds]?|guaranteed|warranty|risk|free|always|never|proven|certified|licensed|insured|accredited|award|cure[ds]?|heal\w*|treat\w*|recover\w*|relief|safe|safely|pain|results?|success\w*|save[sd]?|savings?|win|wins|trusted|approved|same day|24)\b/i;
/** Held to the same whole-fact rule for model-written lines. */
const NEEDS_WHOLE_AI = /\b(emergency|urgent\w*|day|days|hour|hours|minute|minutes|week|weeks|weekend\w*|tonight|today|now|fast\w*|quick\w*|instant\w*|immediate\w*|overnight|anytime|all|every\w*|any\w*|unlimited|lifetime|full|complete|cheap\w*|affordabl\w*|discount\w*|deals?|off|pric\w+|cost\w*|rates?|low|financ\w*|includ\w*|bonded|registered|vetted|verified|rated|stars?|reviews?|famil\w+|veteran\w*|owned|local\w*|since|years?|experienc\w+|expert\w*|speciali\w+|professional\w*|official|authori[sz]\w*|fix\w*|stop\w*|prevent\w*|eliminat\w*|increas\w*|boost\w*|doubl\w*|grow\w*|improv\w*|protect\w*|lasting|durable|quality|exceptional|superior|great\w*|better|perfect\w*|ultimate|huge|amazing|unbeatable|exclusive|new|no\.? ?1|one)\b/i;
export const NEGATION = /\b(no|not|never|without|cannot)\b|n't\b/i;
/** A fact with one of these says what the client does not do, or sends elsewhere. */
const EXCLUDES = /\b(except|excluding|excludes?|nor|neither|unable|instead|refer(s|red)? out)\b/i;

const AGENCY = /\b(leads?|conversions?|kpis?|ctr|cpc|roi|funnel|landing page|optimi[sz]\w*|synerg\w*|leverage\w*|seamless\w*|elevate\w*|unlock\w*|cutting.edge|world.class|one.stop|game.chang\w*|click here)\b/i;

/** Words that carry no claim of their own. */
const NEUTRAL = new Set(("a an the and or of for in on at to with from by your you our we us is are be it this that here there " +
  "call contact request get book schedule ask learn find out more about talk see visit explore discover choose send start reach " +
  "touch help need needs looking team company service services quote how what who can do let s re").split(" "));
const CTA_VERBS = new Set("call contact request get book schedule ask learn find talk see visit explore discover send start reach".split(" "));
const DANGLING_FIRST = /^(and|or|but|so|also|plus|which|because)\b/i;
const DANGLING_LAST = /\b(and|or|but|for|with|in|to|of|the|a|an|your|our|at|by|from)$/i;

/** Lower case, punctuation gone, padded so whole words can be searched. */
const NOT_WORD = new RegExp("[^\\p{L}\\p{N}$%£€']+", "gu");
export const flat = (s: string) => ` ${s.toLowerCase().replace(/’/g, "'").replace(NOT_WORD, " ").trim()} `;
const stem = (w: string) => {
  const s = w.replace(/'s$|'/g, "");
  if (s.length > 4 && s.endsWith("ies")) return `${s.slice(0, -3)}y`;
  if (s.length > 4 && /(s|x|ch|sh)es$/.test(s)) return s.slice(0, -2);
  return s.length > 3 && s.endsWith("s") && !s.endsWith("ss") ? s.slice(0, -1) : s;
};
const tokens = (s: string) => flat(s).trim().split(" ").filter(Boolean);

const sentences = (s: string) => s.split(/[.!?|]+/).map((x) => x.trim()).filter(Boolean);
/** Where two statements are joined inside one sentence. */
const parts = (s: string) => s.split(/[,;:]|\s[-–—]\s|\s&\s|\band\b|\bor\b/i).map((x) => x.trim()).filter(Boolean);

/** The client's own names and places, longest first, taken out before words are matched. */
function ownPhrases(f: GroundedFacts): string[] {
  const list = [...f.brandNames, ...f.locations, ...f.locations.map((l) => l.split(",")[0]!)];
  return Array.from(new Set(list.map(flat).filter((p) => p.trim().length > 1))).sort((a, b) => b.length - a.length);
}
function claimWords(clause: string, own: readonly string[]): string[] {
  let t = flat(clause);
  for (const p of own) t = t.split(p).join(" ");
  return t.trim().split(" ").filter((w) => w && !NEUTRAL.has(w)).map(stem);
}

/** A line's clauses. "and" splits only where both sides stand on their own. */
function clauses(line: string, own: readonly string[]): string[] {
  return line.split(/[.!?,;:|]+|\s[-–—]\s/).map((x) => x.trim()).filter((x) => flat(x).trim()).flatMap((c) => {
    const sides = c.split(/\s&\s|\sand\s|\sor\s/i);
    return sides.length > 1 && sides.every((s) => claimWords(s, own).length >= 2) ? sides : [c];
  });
}

export interface Fact { id: string; kind: "ad" | "service" | "page" | "place" | "name"; text: string }
export function factList(f: GroundedFacts): Fact[] {
  const out: Fact[] = [];
  const add = (kind: Fact["kind"], list: readonly string[]) => {
    for (const text of Array.from(new Set(list.map((t) => t.trim()).filter(Boolean)))) out.push({ id: `f${out.length + 1}`, kind, text });
  };
  add("service", f.services); add("ad", f.adTexts); add("page", f.pageTexts); add("place", f.locations); add("name", f.brandNames);
  return out;
}

/** Running ad lines and services, and each of their sentences: what may carry a claim. */
const quotable = (f: GroundedFacts) => Array.from(new Set([...f.adTexts, ...f.services].flatMap((t) => [t, ...sentences(t)]).map(flat).filter((w) => w.trim())));
/** Units whose words count as stated together. A sentence that denies something gives nothing. */
const units = (f: GroundedFacts) => [...f.services, ...f.adTexts, ...f.pageTexts].flatMap(sentences)
  .filter((s) => !NEGATION.test(s.replace(/’/g, "'")) && !EXCLUDES.test(s)).flatMap((s) => parts(s).map((p) => ({ text: s, words: new Set(tokens(p).map(stem)) })));

/** Null = the line may run. */
export function lineRefusal(line: string, kind: LineKind, f: GroundedFacts): string | null {
  const max = kind === "headline" ? AD_COPY_PARAMS.headlineMax : AD_COPY_PARAMS.descriptionMax;
  if (typeof line !== "string" || !flat(line).trim()) return "says nothing";
  if (line.length > max) return `is over ${max} characters`;
  if (line !== line.trim() || /\s{2}/.test(line)) return "has stray spaces";
  if (line !== line.normalize("NFKC") || !/^[A-Za-z0-9À-ÖØ-öø-ÿ .,'’&?!$%-]+$/.test(line)) return "carries a symbol, markup, emoji or look-alike letter";
  if (/(\d[\s.-]?){7,}/.test(line)) return "carries a phone number";
  if (/[.,'&?!$%-]{2,}/.test(line)) return "repeats punctuation";
  if (kind === "headline" && line.includes("!")) return "has an exclamation mark in a headline";
  if ((line.match(/!/g) ?? []).length > 1) return "has more than one exclamation mark";
  if (DANGLING_FIRST.test(line) || DANGLING_LAST.test(line.replace(/[.!?]+$/, ""))) return "does not stand on its own";
  if (AGENCY.test(line)) return "uses agency words";
  if (f.competitorNames == null) return "no competitor names are recorded, so it cannot be checked for one";
  const squashed = flat(line).replace(/ /g, "");
  if (f.competitorNames.some((n) => { const c = flat(n); return c.trim().length >= 3 && (flat(line).includes(c) || (c.replace(/ /g, "").length >= 6 && squashed.includes(c.replace(/ /g, "")))); })) return "names a competitor";
  const caps = [...f.adTexts, ...f.services, ...f.brandNames, ...f.locations].join(" ");
  const shout = (line.match(/\b[A-Z]{3,}\b/g) ?? []).find((w) => !new RegExp(`\\b${w}\\b`).test(caps));
  if (shout) return `shouts "${shout}"`;

  const quotes = quotable(f);
  if (quotes.includes(flat(line))) return null;
  const own = ownPhrases(f);
  const stated = units(f);
  for (const c of clauses(line, own)) {
    const w = flat(c);
    if (STOCK_CTAS.has(w.trim()) || quotes.includes(w)) continue;
    let rest = w;
    for (const q of quotes.filter((x) => x.trim().includes(" ")).sort((a, b) => b.length - a.length)) rest = rest.split(q).join(" ");
    for (const p of own) rest = rest.split(p).join(" ");
    if (NEEDS_WHOLE.test(rest) || NEEDS_WHOLE_AI.test(rest)) return `"${c}" makes a claim that is not stated that way in a running ad or confirmed service`;
    if (NEGATION.test(w)) return `"${c}" denies something, which is only ever quoted whole`;
    // A whole sentence of one fact is that fact, even where it joins two things with "and".
    if (stated.some((u) => flat(u.text) === w)) continue;
    const words = claimWords(c, own);
    if (!words.length || stated.some((u) => words.every((x) => u.words.has(x)))) continue;
    const missing = words.find((x) => !stated.some((u) => u.words.has(x)));
    return missing ? `"${tokens(c).find((t) => stem(t) === missing) ?? missing}" is not in any confirmed fact` : `"${c}" joins words that no one confirmed fact states together`;
  }
  return null;
}

/** The facts whose words a line uses, for the record. */
export function supportingFacts(line: string, f: GroundedFacts): string[] {
  const words = new Set(claimWords(line, ownPhrases(f)));
  const out = factList(f).filter((x) => {
    if (x.kind === "place" || x.kind === "name") return flat(line).includes(flat(x.text.split(",")[0]!));
    return tokens(x.text).map(stem).some((w) => words.has(w));
  });
  return out.slice(0, 4).map((x) => x.text);
}

const isCta = (line: string) => CTA_VERBS.has(tokens(line)[0] ?? "");
const bag = (line: string) => new Set(tokens(line).map(stem).filter((w) => !/^(a|an|the|your|our|in|for|of|to|at|on|with)$/.test(w)));
export function nearDuplicate(a: string, b: string): boolean {
  const x = bag(a), y = bag(b);
  const both = Array.from(x).filter((w) => y.has(w)).length;
  return both / Math.max(1, x.size + y.size - both) >= 0.8;
}

/** True where the account's running headlines are mostly in title case. */
const titleLine = (s: string) => s.split(" ").filter((w) => w.length > 3).every((w) => !/^[a-z]/.test(w));
export function titleCaseAccount(adTexts: readonly string[]): boolean {
  const heads = adTexts.filter((t) => t.length <= AD_COPY_PARAMS.headlineMax && t.split(" ").filter((w) => w.length > 3).length >= 2);
  return heads.length > 0 && heads.filter(titleLine).length / heads.length > 0.6;
}

/** What the set as a whole still lacks. `theme` null skips the theme counts (they are checked when it is written). */
export function setRefusals(copy: AiCopy, theme: readonly string[] | null, f: GroundedFacts): string[] {
  const out: string[] = [];
  const P = AD_COPY_PARAMS;
  for (const [list, what, [min, max]] of [[copy.headlines, "headline", P.headlines], [copy.descriptions, "description", P.descriptions]] as const) {
    if (list.length < min || list.length > max) out.push(`${min} to ${max} ${what}s are needed, and ${list.length} passed`);
    if (list.some((l, i) => list.slice(0, i).some((m) => nearDuplicate(l, m)))) out.push(`a ${what} is repeated`);
  }
  const ctas = copy.headlines.filter(isCta).length;
  if (ctas < P.ctaHeadlines[0] || ctas > P.ctaHeadlines[1]) out.push(`${P.ctaHeadlines[0]} to ${P.ctaHeadlines[1]} headlines must be calls to action`);
  if (theme) {
    const own = ownPhrases(f);
    const words = new Set(theme.flatMap((t) => claimWords(t, own)));
    const on = copy.headlines.filter((h) => claimWords(h, own).some((w) => words.has(w))).length;
    const apart = copy.headlines.filter((h) => !isCta(h) && claimWords(h, []).some((w) => !words.has(w))).length;
    if (on < P.themeHeadlines) out.push(`${P.themeHeadlines} headlines on the ad group's theme are needed`);
    if (apart < P.differentiatorHeadlines) out.push(`${P.differentiatorHeadlines} headlines on what sets the client apart are needed`);
  }
  return out;
}

/** Every reason the ad is refused. Empty = it may be created. */
export function aiCopyRefusals(copy: AiCopy, f: GroundedFacts, theme: readonly string[] | null = null): string[] {
  if (f.healthcare !== false) return [f.healthcare ? "this is a healthcare client: ad copy goes to a person (LegitScript)" : "whether this is a healthcare client could not be read"];
  if (f.competitorNames == null) return ["no competitor names are recorded, so the copy cannot be checked for one"];
  if (!Array.isArray(copy.headlines) || !Array.isArray(copy.descriptions)) return ["headlines and descriptions are needed"];
  const out: string[] = [];
  for (const [list, kind] of [[copy.headlines, "headline"], [copy.descriptions, "description"]] as const) {
    for (const l of list) { const why = lineRefusal(l, kind, f); if (why) out.push(`${kind} "${l}": ${why}`); }
  }
  return out.length ? out : setRefusals(copy, theme, f);
}

/** Drops the lines that fail, then asks whether what is left is still an ad. */
export function pickCopy(draft: AiCopy, theme: readonly string[], f: GroundedFacts): { copy: AiCopy | null; refused: Refused[]; lacking: string[] } {
  const refused: Refused[] = [];
  const title = titleCaseAccount(f.adTexts);
  const keep = (list: readonly string[], kind: LineKind, max: number) => {
    const out: string[] = [];
    let ctas = 0;
    for (const line of list) {
      let why = f.healthcare !== false ? "healthcare copy goes to a person" : lineRefusal(line, kind, f);
      if (!why && kind === "headline" && title && !titleLine(line)) why = "is not in the title case the running ads use";
      if (!why && out.some((m) => nearDuplicate(line, m))) why = "repeats another line";
      if (!why && kind === "headline" && isCta(line) && ++ctas > AD_COPY_PARAMS.ctaHeadlines[1]) why = "is one call to action too many";
      if (!why && out.length >= max) why = "is over the number an ad takes";
      if (why) refused.push({ kind, line, why }); else out.push(line);
    }
    return out;
  };
  const copy = { headlines: keep(draft.headlines, "headline", AD_COPY_PARAMS.headlines[1]), descriptions: keep(draft.descriptions, "description", AD_COPY_PARAMS.descriptions[1]) };
  const lacking = f.healthcare !== false ? ["healthcare"] : setRefusals(copy, theme, f);
  return { copy: lacking.length ? null : copy, refused, lacking };
}
