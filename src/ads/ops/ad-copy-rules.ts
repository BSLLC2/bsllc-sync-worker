/**
 * The rules for AI-written Google Ads wording. PURE, no imports: this file is
 * byte for byte the same in both repos (app shared/ad-copy-rules.ts, worker
 * src/ads/ops/ad-copy-rules.ts), and each repo's test pins the same hash.
 * Change both together, and raise `version`.
 *
 * The app writes and checks with it; the worker checks again against live facts
 * before the ad is created. A model never has the last word: these do.
 *
 * A written line is COMPOSED, never paraphrased. It is either one whole running
 * ad line, or made only of
 *  - whole confirmed service names, every qualifier kept;
 *  - whole confirmed places (not beside a service where anything recorded limits
 *    an area or a service);
 *  - the client's own name;
 *  - the reviewed neutral words and phrases below, none of which says anything
 *    about quality, price, speed, availability, scope or results.
 * Landing-page text supplies no words.
 */

export const AD_COPY_PARAMS = {
  version: 2,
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
  /** Running ad lines that may be quoted alone (splitAds), never ones a model wrote. */
  adTexts: readonly string[];
  /** Confirmed services. */
  services: readonly string[];
  /** Recorded places the client serves. */
  locations: readonly string[];
  /** The client's own name and brand name. */
  brandNames: readonly string[];
  /** Recorded industry. */
  industry: readonly string[];
  /** Page text and ad lines that may not be quoted: they only ever limit, never supply. */
  otherTexts: readonly string[];
  /** Null or empty = none recorded, which refuses. */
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

/** The reuse rule's claim words. */
export const NEEDS_WHOLE = /[0-9$%£€]|\b(best|top|number one|leading|fastest|cheapest|lowest|most|only|first|premier|guarantee[ds]?|guaranteed|warranty|risk|free|always|never|proven|certified|licensed|insured|accredited|award|cure[ds]?|heal\w*|treat\w*|recover\w*|relief|safe|safely|pain|results?|success\w*|save[sd]?|savings?|win|wins|trusted|approved|same day|24)\b/i;
export const NEGATION = /\b(no|not|never|without|cannot)\b|n['’]t\b/i;

/** Neutral phrases, reviewed by hand. Nothing here may assert anything. */
export const NEUTRAL_PHRASES: readonly string[] = [
  "ask about", "ask us about", "ask our team about", "talk with our team", "talk to our team", "talk with our team about",
  "talk with us about", "talk to us about", "talk with us", "let's talk", "plan your", "plan a", "see how it works",
  "book a call", "schedule a call", "call", "call us", "call today", "call now", "call us today", "contact us", "contact us today",
  "contact our team", "get in touch", "get in touch today", "learn more", "learn about", "find out more", "request a quote",
  "get a quote", "explore", "see our services", "our services", "our team", "serving", "need", "looking for", "start here",
  "how can we help", "visit",
];
/** Small joining words. A line needs more than these. */
const JOINERS: readonly string[] = ["a", "an", "our", "your", "for", "in", "and", "or", "from", "by", "at", "about"];
const HOMES = ["home", "homes"];
const BUSINESSES = ["business", "businesses"];
const SAYS_HOMES = /\b(homes?|homeowners?|house\w*|residential)\b/i;
const SAYS_BUSINESS = /\b(business\w*|commercial|office\w*|industrial|fleets?|compan(y|ies))\b/i;
/** Anything recorded with one of these limits where or what. */
const LIMITS = /\b(only|outside|except|excluding|excludes?|limited|within \d|not (available|offered|serving)|(do|does) not|don['’]t|doesn['’]t|no longer)\b/i;

/** Judged on everything recorded: the flag alone defaults to false. */
const HEALTH = /\b(health\w*|medic\w*|clinic\w*|dental|dentist\w*|orthodont\w*|doctor\w*|physician\w*|surg(ery|ical|eon)\w*|patients?|hospital\w*|hospice|pharm\w*|prescription\w*|drugs?|rehab\w*|recovery|detox\w*|addict\w*|sober\w*|sobriety|therap\w*|counsel+(ing|or)\w*|psych\w*|mental|behaviou?ral|wellness|chiropract\w*|optometr\w*|dermatolog\w*|med ?spa|nursing|(home|senior|memory|urgent|primary) care|assisted living|veterinar\w*|hearing aid\w*|fertility|weight loss|botox|infusion\w*|cbd|supplements?|pediatric\w*|physio\w*|massage\w*|treatment (center|program)s?)\b/i;

/** Why this client's wording is a person's job, or null. */
export function healthRefusal(f: Pick<GroundedFacts, "healthcare" | "brandNames" | "industry" | "services" | "adTexts" | "otherTexts">): string | null {
  if (f.healthcare !== false) return f.healthcare ? "this is a healthcare client: ad copy goes to a person (LegitScript)" : "whether this is a healthcare client could not be read";
  const hit = [...f.brandNames, ...f.industry, ...f.services, ...f.adTexts, ...f.otherTexts].find((t) => HEALTH.test(t));
  if (hit) return `what is recorded reads like healthcare ("${hit.match(HEALTH)![0]}"): ad copy goes to a person (LegitScript)`;
  if (!f.industry.some((t) => t.trim()) && !f.services.some((t) => t.trim())) return "no industry or service is recorded, so whether this is healthcare cannot be judged";
  return null;
}

const QUALIFIER_START = /^\s*(with|only|when|if|after|on (orders|any|select)|for new|terms|conditions|restrictions|some|excluding|except|subject|valid|limited|up to|offer|plus|\*|\()/i;
const QUALIFIER = /[*†‡]|\b(terms|conditions|restrictions|only|apply|applies|excl\w+|when you|with (any|a|purchase|every))\b/i;

/** Each ad is its headlines then its descriptions. A line qualified by a later one, or by terms anywhere in its ad, is never quoted alone. */
export function splitAds(ads: readonly (readonly string[])[]): { quotable: string[]; other: string[] } {
  const quotable = new Set<string>();
  const other = new Set<string>();
  for (const lines of ads) {
    const terms = lines.some((l) => /[*†‡]|\b(terms|conditions|restrictions)\b/i.test(l));
    lines.forEach((l, i) => {
      const qualified = terms || QUALIFIER_START.test(l) || lines.slice(i + 1).some((x) => QUALIFIER_START.test(x) || QUALIFIER.test(x));
      (qualified ? other : quotable).add(l);
    });
  }
  // Qualified in any one ad is qualified.
  return { quotable: Array.from(quotable).filter((l) => !other.has(l)), other: Array.from(other) };
}

const TOKEN = new RegExp("[$£€]?\\d+(?:[.,:/]\\d+)*%?|[\\p{L}\\p{N}']+|[$%£€]", "gu");
export const tokens = (s: string): string[] => s.toLowerCase().replace(/’/g, "'").replace(/&/g, " and ").match(TOKEN) ?? [];
/** A whole line as quoted: case and a closing stop aside, every mark kept. */
const quoted = (s: string) => s.toLowerCase().replace(/’/g, "'").replace(/\s+/g, " ").trim().replace(/[.!]+$/, "");
const stem = (w: string) => (w.length > 4 && w.endsWith("ies") ? `${w.slice(0, -3)}y` : w.length > 4 && /(s|x|ch|sh)es$/.test(w) ? w.slice(0, -2) : w.length > 3 && w.endsWith("s") && !w.endsWith("ss") ? w.slice(0, -1) : w);

export interface Fact { id: string; kind: "ad" | "service" | "place" | "name"; text: string }
export function factList(f: GroundedFacts): Fact[] {
  const out: Fact[] = [];
  const add = (kind: Fact["kind"], list: readonly string[]) => {
    for (const text of Array.from(new Set(list.map((t) => t.trim()).filter(Boolean)))) out.push({ id: `f${out.length + 1}`, kind, text });
  };
  add("service", f.services); add("place", f.locations); add("name", f.brandNames); add("ad", f.adTexts);
  return out;
}

interface Piece { words: string[]; kind: "service" | "place" | "name" | "phrase" | "joiner" | "home" | "business"; text: string }
function pieces(f: GroundedFacts): Piece[] {
  const said = [...f.services, ...f.adTexts];
  const make = (kind: Piece["kind"], list: readonly string[]) => list.map((text) => ({ kind, text, words: tokens(text) })).filter((p) => p.words.length);
  return [
    ...make("service", f.services.filter((s) => !NEGATION.test(s))),
    ...make("name", f.brandNames),
    ...make("place", f.locations.flatMap((l) => [l, l.split(",")[0]!])),
    ...make("phrase", NEUTRAL_PHRASES),
    ...make("joiner", JOINERS),
    ...(said.some((t) => SAYS_HOMES.test(t)) ? make("home", HOMES) : []),
    ...(said.some((t) => SAYS_BUSINESS.test(t)) ? make("business", BUSINESSES) : []),
  ].sort((a, b) => b.words.length - a.words.length);
}

/** The words cut wholly into pieces, or how far it got. */
function compose(words: string[], all: readonly Piece[]): { used: Piece[] } | { stuck: string } {
  const dead = new Set<number>();
  let far = 0;
  const at = (i: number): Piece[] | null => {
    if (i === words.length) return [];
    if (dead.has(i)) return null;
    far = Math.max(far, i);
    for (const p of all) {
      if (!p.words.every((w, k) => words[i + k] === w)) continue;
      const rest = at(i + p.words.length);
      if (rest) return [p, ...rest];
    }
    dead.add(i);
    return null;
  };
  const used = at(0);
  return used ? { used } : { stuck: words[far]! };
}

export interface Reading { why: string | null; /** The facts the line is made of. */ uses: string[]; /** Word for word from running ads. */ quote: boolean }
const no = (why: string): Reading => ({ why, uses: [], quote: false });

/** Whether the line may run, and what it is made of. */
export function readLine(line: string, kind: LineKind, f: GroundedFacts): Reading {
  const max = kind === "headline" ? AD_COPY_PARAMS.headlineMax : AD_COPY_PARAMS.descriptionMax;
  if (typeof line !== "string" || !tokens(line).length) return no("says nothing");
  if (line.length > max) return no(`is over ${max} characters`);
  if (line !== line.trim() || /\s{2}/.test(line)) return no("has stray spaces");
  if (line !== line.normalize("NFKC") || !/^[A-Za-z0-9À-ÖØ-öø-ÿ .,'’&?!$%-]+$/.test(line)) return no("carries a symbol, markup, emoji or look-alike letter");
  if (/www|https?\b|[A-Za-z0-9-]\.[A-Za-z]{2,}/i.test(line)) return no("carries a web address");
  if (/(\d[\s.-]?){7,}/.test(line)) return no("carries a phone number");
  if (/[.,'&?!$%-]{2,}/.test(line)) return no("repeats punctuation");
  if (kind === "headline" && line.includes("!")) return no("has an exclamation mark in a headline");
  if ((line.match(/!/g) ?? []).length > 1) return no("has more than one exclamation mark");
  if (/^(and|or|but|so|also|plus|which|because)\b/i.test(line) || /\b(and|or|but|for|with|in|to|of|the|a|an|your|our|at|by|from|about)[.!?]*$/i.test(line)) return no("does not stand on its own");
  if (!f.competitorNames?.length) return no("no competitor names are recorded, so it cannot be checked for one");
  if (namesCompetitor(line, f.competitorNames)) return no("names a competitor");
  const caps = [...f.adTexts, ...f.services, ...f.brandNames, ...f.locations].join(" ");
  const shout = (line.match(/\b[A-Z]{3,}\b/g) ?? []).find((w) => !new RegExp(`\\b${w}\\b`).test(caps));
  if (shout) return no(`shouts "${shout}"`);

  const ads = new Map(f.adTexts.map((t) => [quoted(t), t]));
  const whole = ads.get(quoted(line));
  if (whole != null) return { why: null, uses: [whole], quote: true };

  const all = pieces(f);
  const limited = [...f.services, ...f.adTexts, ...f.otherTexts].some((t) => LIMITS.test(t));
  const sentences = line.split(/(?<=[.!?])\s+/);
  const uses = new Set<string>();
  const used: Piece[] = [];
  let quotes = 0;
  for (let i = 0; i < sentences.length;) {
    // A run of sentences that is one whole ad line stays one quote.
    let end = sentences.length;
    while (end > i && !ads.has(quoted(sentences.slice(i, end).join(" ")))) end--;
    if (end > i) { uses.add(ads.get(quoted(sentences.slice(i, end).join(" ")))!); quotes++; i = end; continue; }
    const s = sentences[i++]!;
    const got = compose(tokens(s), all);
    if ("stuck" in got) return no(`"${got.stuck}" is not part of a whole confirmed service, place, name, neutral phrase or running ad line`);
    if (got.used.every((p) => p.kind === "joiner")) return no(`"${s}" says nothing`);
    used.push(...got.used);
  }
  const has = (k: Piece["kind"]) => used.some((p) => p.kind === k);
  const services = used.filter((p) => p.kind === "service");
  if (services.length && (has("place") || has("home") || has("business")) && limited) return no("something recorded limits an area or a service, so no place, home or business is put beside a service");
  if (has("home") && services.some((p) => /commercial|office|industrial|fleet|business/i.test(p.text))) return no("puts a business service beside homes");
  if (has("business") && services.some((p) => /residential|home/i.test(p.text))) return no("puts a home service beside businesses");
  if (has("place") && used.some((p) => p.kind === "name" && (NEEDS_WHOLE.test(p.text) || /\b(finest|quality|affordable|cheap|fast|expert)\b/i.test(p.text)))) return no("reads as a claim: the name beside a place");
  for (const p of used) if (p.kind === "service" || p.kind === "place" || p.kind === "name") uses.add(p.text);
  return { why: null, uses: Array.from(uses), quote: quotes > 0 && !used.length };
}

/** Null = the line may run. */
export const lineRefusal = (line: string, kind: LineKind, f: GroundedFacts) => readLine(line, kind, f).why;

const NAME_NOISE = new RegExp("[^a-z0-9]+", "g");
const bare = (s: string) => s.normalize("NFKD").toLowerCase().replace(/[̀-ͯ'’]/g, "").replace(/&/g, " and ").replace(NAME_NOISE, " ").trim();
/** Punctuation, accents, "and" or "&", spacing and apostrophes make no difference. */
export function namesCompetitor(line: string, names: readonly string[]): boolean {
  const words = ` ${bare(line)} `;
  const joined = bare(line).replace(/ /g, "");
  return names.some((n) => {
    const b = bare(n);
    const j = b.replace(/ /g, "");
    return j.length >= 3 && (words.includes(` ${b} `) || (j.length >= 6 && joined.includes(j)));
  });
}

const CTA_VERBS = new Set("call contact request get book schedule ask learn find talk see visit explore discover send start reach plan let's".split(" "));
const isCta = (line: string) => CTA_VERBS.has(tokens(line)[0] ?? "");
const bag = (line: string) => new Set(tokens(line).map(stem).filter((w) => !/^(a|an|the|your|our|in|for|of|to|at|on|with)$/.test(w)));
export function nearDuplicate(a: string, b: string): boolean {
  const x = bag(a), y = bag(b);
  const both = Array.from(x).filter((w) => y.has(w)).length;
  return both / Math.max(1, x.size + y.size - both) >= 0.8;
}

/** True where the account's running headlines are mostly in title case. */
const titleLine = (s: string) => s.split(" ").filter((w) => w.length > 3 && !JOINERS.includes(w)).every((w) => !/^[a-z]/.test(w));
export function titleCaseAccount(adTexts: readonly string[]): boolean {
  const heads = adTexts.filter((t) => t.length <= AD_COPY_PARAMS.headlineMax && t.split(" ").filter((w) => w.length > 3).length >= 2);
  return heads.length > 0 && heads.filter(titleLine).length / heads.length > 0.6;
}

/** The words a theme or a line is about: joiners aside. */
export const subjectWords = (s: string) => tokens(s).filter((w) => !JOINERS.includes(w)).map(stem);

/** What the set as a whole still lacks. `theme` null skips the theme counts (they are checked when it is written). */
export function setRefusals(copy: AiCopy, theme: readonly string[] | null): string[] {
  const out: string[] = [];
  const P = AD_COPY_PARAMS;
  for (const [list, what, [min, max]] of [[copy.headlines, "headline", P.headlines], [copy.descriptions, "description", P.descriptions]] as const) {
    if (list.length < min || list.length > max) out.push(`${min} to ${max} ${what}s are needed, and ${list.length} passed`);
    if (list.some((l, i) => list.slice(0, i).some((m) => nearDuplicate(l, m)))) out.push(`a ${what} is repeated`);
  }
  const ctas = copy.headlines.filter(isCta).length;
  if (ctas < P.ctaHeadlines[0] || ctas > P.ctaHeadlines[1]) out.push(`${P.ctaHeadlines[0]} to ${P.ctaHeadlines[1]} headlines must be calls to action`);
  if (theme) {
    const words = new Set(theme.flatMap(subjectWords));
    const on = copy.headlines.filter((h) => subjectWords(h).some((w) => words.has(w))).length;
    const apart = copy.headlines.filter((h) => !isCta(h) && subjectWords(h).some((w) => !words.has(w))).length;
    if (on < P.themeHeadlines) out.push(`${P.themeHeadlines} headlines on the ad group's theme are needed`);
    if (apart < P.differentiatorHeadlines) out.push(`${P.differentiatorHeadlines} headlines on what sets the client apart are needed`);
  }
  return out;
}

/** Every reason the ad is refused. Empty = it may be created. */
export function aiCopyRefusals(copy: AiCopy, f: GroundedFacts, theme: readonly string[] | null = null): string[] {
  const health = healthRefusal(f);
  if (health) return [health];
  if (!f.competitorNames?.length) return ["no competitor names are recorded, so the copy cannot be checked for one"];
  if (!Array.isArray(copy.headlines) || !Array.isArray(copy.descriptions)) return ["headlines and descriptions are needed"];
  const out: string[] = [];
  for (const [list, kind] of [[copy.headlines, "headline"], [copy.descriptions, "description"]] as const) {
    for (const l of list) { const why = lineRefusal(l, kind, f); if (why) out.push(`${kind} "${l}": ${why}`); }
  }
  return out.length ? out : setRefusals(copy, theme);
}

/** Drops the lines that fail, then asks whether what is left is still an ad. */
export function pickCopy(draft: AiCopy, theme: readonly string[], f: GroundedFacts): { copy: AiCopy | null; refused: Refused[]; lacking: string[] } {
  const refused: Refused[] = [];
  const health = healthRefusal(f);
  const title = titleCaseAccount(f.adTexts);
  const keep = (list: readonly string[], kind: LineKind, max: number) => {
    const out: string[] = [];
    let ctas = 0;
    for (const line of list) {
      let why = health ?? lineRefusal(line, kind, f);
      if (!why && kind === "headline" && title && !titleLine(line)) why = "is not in the title case the running ads use";
      if (!why && out.some((m) => nearDuplicate(line, m))) why = "repeats another line";
      if (!why && kind === "headline" && isCta(line) && ++ctas > AD_COPY_PARAMS.ctaHeadlines[1]) why = "is one call to action too many";
      if (!why && out.length >= max) why = "is over the number an ad takes";
      if (why) refused.push({ kind, line, why }); else out.push(line);
    }
    return out;
  };
  const copy = { headlines: keep(draft.headlines, "headline", AD_COPY_PARAMS.headlines[1]), descriptions: keep(draft.descriptions, "description", AD_COPY_PARAMS.descriptions[1]) };
  const lacking = health ? [health] : setRefusals(copy, theme);
  return { copy: lacking.length ? null : copy, refused, lacking };
}
