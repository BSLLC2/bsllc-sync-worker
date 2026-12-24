/**
 * The rules for AI-written Google Ads wording. PURE, no imports: this file is
 * byte for byte the same in both repos (app shared/ad-copy-rules.ts, worker
 * src/ads/ops/ad-copy-rules.ts), and each repo's test pins the same hash.
 * Change both together, and raise `version`.
 *
 * The app writes and checks with it; the worker checks again against live facts
 * before the ad is created. A model never has the last word: these do.
 *
 * Only a client on AI_COPY_CLIENTS is written for. A line is never a mix: it is
 * either quoted whole (a running line of the SAME ad group, or a selling point a
 * person approved) or COMPOSED, never paraphrased, only of
 *  - whole confirmed service names, every qualifier kept;
 *  - whole confirmed places (not beside a service where anything recorded limits
 *    an area or a service);
 *  - the client's own name;
 *  - the reviewed neutral words and phrases below, none of which says anything
 *    about quality, price, speed, availability, scope or results.
 * Landing-page text supplies no words.
 */

export const AD_COPY_PARAMS = {
  version: 4,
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
  /** Lines that give a reason to choose the client: selling points or the group's own quoted lines. */
  reasonHeadlines: 2,
  reasonDescriptions: 1,
  /** Ads that reuse the account's own lines word for word. */
  reused: { headlines: [3, 15] as const, descriptions: [2, 4] as const },
};

/** `scope: "business"` = true of the whole business, so a price or promise in it may stand beside any service.
 *  Unmarked, it is held to the ad group's own service like any other offer. */
export interface SellingPoint { text: string; scope?: "business" }

export interface AiCopyClient {
  id: string;
  name: string;
  /** What the client does: why it is not healthcare. */
  basis: string;
  recordedBy: string;
  date: string;
  /** Whole lines a person approved for use in ads. Never edited, never filled in by an agent without that approval. */
  sellingPoints: readonly SellingPoint[];
}
const LISTED = { recordedBy: "Owner's growth client list, 2026-12-23", date: "2026-12-24" };
/** Each client's own list: filling one never fills another. */
const none = (): readonly SellingPoint[] => Object.freeze([] as SellingPoint[]);
/** The only clients AI copy is written for. Kept by hand. Other wording is not gated by it. */
export const AI_COPY_CLIENTS: readonly AiCopyClient[] = [
  { id: "4294a47d-10d5-4a91-b0bc-ad5d6c4e4876", name: "BS LLC (internal)", basis: "marketing agency", ...LISTED, sellingPoints: none() },
  { id: "acf75ff3-fa2c-42ae-9b05-6f40e8c47a8b", name: "Diesel Power Group", basis: "diesel engine parts", ...LISTED, sellingPoints: none() },
  { id: "01c61562-a890-492c-88db-d658dce4d466", name: "Tablespoon", basis: "catering", ...LISTED, sellingPoints: none() },
];
export const aiCopyClient = (id: string): AiCopyClient | null => AI_COPY_CLIENTS.find((c) => c.id === id) ?? null;
/** Every client ever listed: AI ads may be on their accounts. Add here with a new row; never remove. */
export const AI_COPY_EVER: readonly string[] = ["4294a47d-10d5-4a91-b0bc-ad5d6c4e4876", "acf75ff3-fa2c-42ae-9b05-6f40e8c47a8b", "01c61562-a890-492c-88db-d658dce4d466"];
export const sellingTexts = (listed: AiCopyClient | null): string[] => (listed?.sellingPoints ?? []).map((p) => p.text);

export interface GroundedFacts {
  /** The client's row on AI_COPY_CLIENTS. Null = not listed, which refuses. */
  listed: AiCopyClient | null;
  healthcare: boolean | null;
  /** This ad group's running lines that may be quoted alone (splitAds), never ones a model wrote. */
  adTexts: readonly string[];
  /** Confirmed services. */
  services: readonly string[];
  /** Recorded places the client serves. */
  locations: readonly string[];
  /** The client's own name and brand name. */
  brandNames: readonly string[];
  /** Recorded industry. */
  industry: readonly string[];
  /** Page text, other ad groups' lines and unquotable lines: they only ever limit, never supply. */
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

/** A service or name sharing a sentence with one of these is never joined to a second service. */
const CLAIM_MORE = /\b(emergency|urgent\w*|day|days|hour|hours|minute|minutes|week|weeks|weekend\w*|tonight|today|now|fast\w*|quick\w*|instant\w*|immediate\w*|overnight|anytime|all|every\w*|any\w*|unlimited|lifetime|full|complete|cheap\w*|affordabl\w*|discount\w*|deals?|off|pric\w+|cost\w*|rates?|low|financ\w*|includ\w*|bonded|registered|vetted|verified|rated|stars?|reviews?|famil\w+|veteran\w*|owned|local\w*|since|years?|experienc\w+|expert\w*|speciali\w+|professional\w*|official|authori[sz]\w*|quality|exceptional|superior|great\w*|better|perfect\w*|ultimate|exclusive|new)\b/i;
const claims = (s: string) => NEEDS_WHOLE.test(s) || CLAIM_MORE.test(s);

/** Neutral phrases, reviewed by hand. Nothing here may assert anything. */
export const NEUTRAL_PHRASES: readonly string[] = [
  "ask about", "ask us about", "ask our team about", "talk with our team", "talk to our team", "talk with our team about",
  "talk with us about", "talk to us about", "talk with us", "let's talk", "plan your", "plan a", "see how it works",
  "book a call", "schedule a call", "call", "call us", "call today", "call now", "call us today", "contact us", "contact us today",
  "contact our team", "get in touch", "get in touch today", "learn more", "learn about", "find out more", "request a quote",
  "get a quote", "explore", "see our services", "our services", "serving", "need", "looking for", "start here",
  "how can we help",
];
/** Small joining words. A line needs more than these. */
const JOINERS: readonly string[] = ["a", "an", "our", "your", "for", "in", "and", "or", "at", "about"];
const HOMES = ["home", "homes"];
const BUSINESSES = ["business", "businesses"];
const SAYS_HOMES = /\b(homes?|homeowners?|house\w*|residential)\b/i;
const SAYS_BUSINESS = /\b(business\w*|commercial|office\w*|industrial|fleets?|compan(y|ies))\b/i;
/** Anything recorded with one of these limits where or what. */
const LIMITS = /\b(for members|members only|spend (at least |over )?[$£€]?\d|only|exclusively|requires?|required|minimum|new customers?|outside|except|excluding|excludes?|limited|within \d|not (available|offered|serving)|(do|does) not|don['’]t|doesn['’]t|no longer)\b/i;

/** A backup to the list: judged on everything recorded. */
const HEALTH = /\b(health\w*|medic\w*|clinic\w*|dental|dentist\w*|orthodont\w*|braces|lasik|oncolog\w*|dialysis|suboxone|opioid\w*|substance abuse|inpatient|outpatient|doctor\w*|physician\w*|surg(ery|ical|eon)\w*|patients?|hospitals?|hospice|pharm\w*|prescription\w*|drugs?|rehab\w*|recovery|detox\w*|addict\w*|sober\w*|sobriety|therap\w*|counsel+(ing|or)\w*|psych\w*|mental|behaviou?ral|wellness|chiropract\w*|optometr\w*|dermatolog\w*|med[ -]?spas?|nursing|(home|senior|memory|urgent|primary) care|assisted living|veterinar\w*|hearing aid\w*|fertility|weight loss|botox|infusion\w*|cbd|supplements?|pediatric\w*|physio\w*|massage\w*|treatment (center|program)s?)\b/i;
/** Ordinary words a listed client may use: a caterer's food, an agency's market. */
const NOT_HEALTH = /\b(hospitality|healthy|health ?care marketing)\b/gi;

/** Why this client's wording is a person's job, or null. */
export function healthRefusal(f: Pick<GroundedFacts, "healthcare" | "listed" | "brandNames" | "industry" | "services" | "adTexts" | "otherTexts">): string | null {
  if (f.healthcare !== false) return f.healthcare ? "this is a healthcare client: ad copy goes to a person (LegitScript)" : "whether this is a healthcare client could not be read";
  if (!f.listed) return "this client is not on the list of clients AI ad copy is written for";
  const all = [...f.brandNames, ...f.industry, ...f.services, ...f.adTexts, ...f.otherTexts, ...sellingTexts(f.listed)].map((t) => t.replace(NOT_HEALTH, " "));
  const hit = all.map((t) => t.match(HEALTH)?.[0]).find(Boolean);
  return hit ? `what is recorded reads like healthcare ("${hit}"): ad copy goes to a person (LegitScript)` : null;
}

/** A line that limits an offer: nothing else in its ad is quoted without it. */
const QUALIFIER_START = /^\s*(with|when|if|after|on (orders|any|select)|for new|some|subject|valid|up to|offer|plus|\*|\()/i;
const QUALIFIER = /[*†‡]|\b(terms|conditions|restrictions|only|exclusive\w*|requires?|required|minimum|apply|applies|excl\w+|except|limited|limited time|for members|members only|spend (at least |over )?[$£€]?\d|or more|while supplies last|expir\w*|orders? over|qualif(y|ies|ying)|when you|new customers?|first.time|with (any|a|purchase|every))\b|\bends? +(on +|this +)?(\d|today|tonight|tomorrow|soon|midnight|week|month|mon|tue|wed|thu|fri|sat|sun|jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)/i;

/** Each ad is its headlines then its descriptions. The platform mixes them, so one limiting line holds back the whole ad. */
export function splitAds(ads: readonly (readonly string[])[]): { quotable: string[]; other: string[] } {
  const quotable = new Set<string>();
  const other = new Set<string>();
  for (const lines of ads) {
    const limited = lines.some((l) => QUALIFIER_START.test(l) || QUALIFIER.test(l));
    for (const l of lines) (limited ? other : quotable).add(l);
  }
  // Held back in any one ad is held back.
  return { quotable: Array.from(quotable).filter((l) => !other.has(l)), other: Array.from(other) };
}

const TOKEN = new RegExp("[$£€]?\\d+(?:[.,:/]\\d+)*%?|[\\p{L}\\p{N}']+|[$%£€]", "gu");
export const tokens = (s: string): string[] => s.toLowerCase().replace(/’/g, "'").replace(/&/g, " and ").match(TOKEN) ?? [];
/** A fact that denies something supports no homes, businesses or places. */
const DENIES = /\b(no|not|never|without|cannot|except|excluding)\b|n['’]t\b/i;
/** All that may stand between two confirmed services in one statement. */
const SERVICE_JOIN = /^(\s*,\s*((and|or)\s+)?|\s+(and|or)\s+)$/;
/** A whole line as quoted: case and a closing stop aside, every mark kept. */
export const quoted = (s: string) => s.toLowerCase().replace(/’/g, "'").replace(/\s+/g, " ").trim().replace(/[.!]+$/, "");
const stem = (w: string) => (w.length > 4 && w.endsWith("ies") ? `${w.slice(0, -3)}y` : w.length > 4 && /(s|x|ch|sh)es$/.test(w) ? w.slice(0, -2) : w.length > 3 && w.endsWith("s") && !w.endsWith("ss") ? w.slice(0, -1) : w);

export interface Fact { id: string; kind: "ad" | "service" | "place" | "name"; text: string }
export function factList(f: GroundedFacts): Fact[] {
  const out: Fact[] = [];
  const add = (kind: Fact["kind"], list: readonly string[]) => {
    for (const text of Array.from(new Set(list.map((t) => t.trim()).filter(Boolean)))) out.push({ id: `f${out.length + 1}`, kind, text });
  };
  add("service", f.services); add("place", f.locations); add("name", f.brandNames); add("ad", [...sellingTexts(f.listed), ...f.adTexts]);
  return out;
}

interface Piece { words: string[]; kind: "service" | "place" | "name" | "phrase" | "joiner" | "home" | "business"; text: string }
function pieces(f: GroundedFacts): Piece[] {
  const said = [...f.services, ...f.adTexts, ...sellingTexts(f.listed)].filter((t) => !DENIES.test(t));
  const make = (kind: Piece["kind"], list: readonly string[]) => list.map((text) => ({ kind, text, words: tokens(text) })).filter((p) => p.words.length);
  return [
    ...make("service", f.services.filter((s) => !NEGATION.test(s))),
    // A note to ourselves in brackets is not part of the name.
    ...make("name", f.brandNames.map((n) => n.replace(/\(.*?\)/g, "").trim())),
    ...make("place", f.locations.filter((l) => !DENIES.test(l)).flatMap((l) => [l, l.split(",")[0]!])),
    ...make("phrase", NEUTRAL_PHRASES),
    ...make("joiner", JOINERS),
    ...(said.some((t) => SAYS_HOMES.test(t)) ? make("home", HOMES) : []),
    ...(said.some((t) => SAYS_BUSINESS.test(t)) ? make("business", BUSINESSES) : []),
  ].sort((a, b) => b.words.length - a.words.length);
}

/** Places a service name might carry. Not every town (see docs/ads-operations.md), and not names that are ordinary words
 *  (mobile, spring): those count where the client records them as a location. */
const PLACES: readonly (readonly string[])[] = ("alabama alaska arizona arkansas california colorado connecticut delaware florida georgia hawaii idaho illinois indiana iowa kansas kentucky louisiana maine maryland massachusetts michigan minnesota mississippi missouri montana nebraska nevada new_hampshire new_jersey new_mexico new_york north_carolina north_dakota ohio oklahoma oregon pennsylvania rhode_island south_carolina south_dakota tennessee texas utah vermont virginia washington west_virginia wisconsin wyoming "
  + "albuquerque amarillo anaheim anchorage arlington atlanta aurora austin bakersfield baltimore baton_rouge birmingham boise boston brooklyn brownsville bryan buffalo cedar_park chandler charlotte chattanooga chesapeake chicago chula_vista cincinnati cleveland college_station colorado_springs columbus conroe corpus_christi dallas dayton denton denver des_moines detroit durham el_paso fayetteville fort_lauderdale fort_wayne fort_worth fremont fresno frisco fullerton garland georgetown gilbert glendale grand_prairie greensboro henderson hialeah honolulu houston indianapolis irvine irving jacksonville jersey_city kansas_city katy killeen knoxville lakeland laredo las_vegas leander lexington lincoln little_rock long_beach los_angeles louisville lubbock madison manhattan mcallen mckinney memphis mesa miami midland milwaukee minneapolis modesto montgomery nashville new_braunfels new_orleans newark norfolk oakland odessa oklahoma_city omaha orlando oxnard pasadena pearland pflugerville philadelphia phoenix pittsburgh plano portland providence queens raleigh reno richmond riverside rochester round_rock sacramento saint_louis saint_paul salem salt_lake_city san_antonio san_bernardino san_diego san_francisco san_jose san_marcos santa_ana scottsdale seattle shreveport spokane stockton sugar_land tacoma tallahassee tampa temple toledo tucson tulsa tyler virginia_beach waco wichita winston_salem woodlands yonkers").split(" ").map((p) => p.split("_"));
const holds = (words: readonly string[], run: readonly string[]) => words.some((_, i) => run.every((w, k) => words[i + k] === w));
/** The service names a place that is not the one put beside it. */
const namesAnotherPlace = (service: Piece, places: readonly Piece[], f: GroundedFacts) =>
  [...PLACES, ...f.locations.map((l) => tokens(l.split(",")[0]!))].some((p) => holds(service.words, p) && !places.some((x) => holds(x.words, p)));

/** True where every two services in the text are joined by "and", "or" or a comma alone. */
function servicesJoinedPlainly(text: string, used: readonly Piece[]): boolean {
  const norm = text.toLowerCase().replace(/’/g, "'").replace(/&/g, " and ");
  const at = Array.from(norm.matchAll(TOKEN));
  let i = 0, last = -1;
  for (const p of used) {
    if (p.kind === "service") {
      if (last >= 0 && !SERVICE_JOIN.test(norm.slice(last, at[i]!.index))) return false;
      last = at[i + p.words.length - 1]!.index! + at[i + p.words.length - 1]![0].length;
    }
    i += p.words.length;
  }
  return true;
}

const placesIn = (words: readonly string[], f: GroundedFacts) =>
  [...PLACES, ...f.locations.map((l) => tokens(l.split(",")[0]!))].filter((p) => p.length && holds(words, p));
/** The last word that is neither a place nor a joiner: "roofing" in "metal roofing in Dallas". */
const headNoun = (words: readonly string[], f: GroundedFacts) => {
  const places = placesIn(words, f).flat();
  return stem(words.filter((w) => !places.includes(w) && !JOINERS.includes(w)).pop() ?? "");
};
/** A service of the same kind is recorded only for somewhere else. */
const siblingElsewhere = (service: Piece, places: readonly Piece[], f: GroundedFacts) => f.services.some((s) => {
  const words = tokens(s);
  const theirs = placesIn(words, f);
  return theirs.length > 0 && !theirs.some((p) => places.some((x) => holds(x.words, p))) && headNoun(words, f) === headNoun(service.words, f);
});

const FOR_WHOM = {
  home: { says: SAYS_HOMES, inName: ["home", "residential"], plural: "homes" },
  business: { says: SAYS_BUSINESS, inName: ["commercial", "office"], plural: "businesses" },
} as const;
const literal = (s: string) => s.replace(/[.*+?^${}()|[\]\\$]/g, "\\$&");
/** The exact words "<service> for homes|businesses". */
const saysFor = (text: string, words: readonly string[], plural: string) =>
  new RegExp(`(^|[^\\p{L}\\p{N}])${words.map(literal).join(" ")} for ${plural}(?![\\p{L}\\p{N}'’-])`, "u").test(text.toLowerCase().replace(/&/g, " and ").replace(/\s+/g, " "));

/** A price, a number, a promise or a timing: true of one service, not of the next. */
const OFFER = /\d|[$£€%]|\b(free|discount\w*|sale|deals?|offers?|save[sd]?|savings?|specials?|coupons?|rebates?|half|financ\w*|no (cost|charge|fee|obligation)|complimentary|waived|guarantee\w*|warrant\w*|pric(e[ds]?|ing)|costs?|fees?|rates?|starting|today|tonight|tomorrow|now|same[- ](day|week)|next[- ](day|week)|hour\w*|minutes?|days?|daily|weeks?|weekly|weekend\w*|months?|monthly|years?|yearly|emergency|anytime|overnight|fast\w*|quick\w*|instant\w*|immediate\w*|limited|ends|expir\w*|bonus|gift|included|cheap\w*|affordabl\w*|low|one|two|three|four|five|six|seven|eight|nine|ten|twenty|thirty|fifty|hundred)\b/i;
/** "Call today" promises nothing. */
const CTA_TIME = /\b(call( us)?|contact us|get in touch) (today|now)\b/gi;
export function carriesOffer(line: string, f: GroundedFacts): boolean {
  if ((f.listed?.sellingPoints ?? []).some((p) => p.scope === "business" && quoted(p.text) === quoted(line))) return false;
  return OFFER.test(line.replace(CTA_TIME, " "));
}
/** The one confirmed service this ad group's own lines name. None or several = cannot be told. */
export function ownService(f: GroundedFacts): string | null {
  const named = f.services.filter((s) => f.adTexts.some((t) => holds(tokens(t), tokens(s))));
  return named.length === 1 ? named[0]! : null;
}
const namesOtherService = (line: string, own: string, f: GroundedFacts) => f.services.some((s) => s !== own && holds(tokens(line), tokens(s)));
const NO_OWN = "carries an offer, and which service this ad group is about cannot be told";
const OTHER_SERVICE = "names another service in an ad with an offer";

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

  // Quoted whole, or composed: never some of each.
  const whole = [...sellingTexts(f.listed), ...f.adTexts].find((t) => quoted(t) === quoted(line));
  if (whole != null) return { why: null, uses: [whole], quote: true };

  const all = pieces(f);
  const limited = [...f.services, ...f.adTexts, ...f.otherTexts].some((t) => LIMITS.test(t));
  const facts = [...f.services, ...f.adTexts, ...sellingTexts(f.listed)];
  const denials = [...facts, ...f.otherTexts].filter((t) => DENIES.test(t));
  const uses = new Set<string>();
  // A headline is read as one statement; a description sentence by sentence.
  const used: Piece[] = [];
  for (const s of line.split(/(?<=[.!?])\s+/)) {
    const got = compose(tokens(s), all);
    if ("stuck" in got) return no(`"${got.stuck}" is not part of a whole confirmed service, place, name or neutral phrase, and the line is not one quoted whole`);
    if (got.used.every((p) => p.kind === "joiner")) return no(`"${s}" says nothing`);
    used.push(...got.used);
    const unit = kind === "headline" ? used : got.used;
    const services = unit.filter((p) => p.kind === "service");
    if (services.length > 1 && claims(kind === "headline" ? line : s)) return no("joins two services where one of them carries a claim");
    if (!servicesJoinedPlainly(kind === "headline" ? line : s, unit)) return no('joins two services with something other than "and", "or" or a comma');
  }
  const has = (k: Piece["kind"]) => used.some((p) => p.kind === k);
  const services = used.filter((p) => p.kind === "service");
  const places = used.filter((p) => p.kind === "place");
  if (services.length && (places.length || has("home") || has("business")) && limited) return no("something recorded limits an area or a service, so no place, home or business is put beside a service");
  if (places.length && services.some((x) => namesAnotherPlace(x, places, f))) return no("puts a place beside a service that names another place");
  if (places.length && services.some((x) => siblingElsewhere(x, places, f))) return no("a service of the same kind is recorded only for another place");
  for (const k of ["home", "business"] as const) {
    const { says, inName, plural } = FOR_WHOM[k];
    // The fact about THAT service has to say so.
    const about = (list: readonly string[], x: Piece) => list.some((t) => holds(tokens(t), x.words) && says.test(t));
    const backed = (x: Piece) => inName.some((w) => x.words.includes(w)) || facts.some((t) => !DENIES.test(t) && saysFor(t, x.words, plural));
    if (has(k) && (!services.length || !services.every((x) => backed(x) && !about(denials, x)))) {
      return no(`nothing recorded says that service is for ${k === "home" ? "homes" : "businesses"}`);
    }
  }
  if (places.length && used.some((p) => p.kind === "name" && (NEEDS_WHOLE.test(p.text) || /\b(finest|quality|affordable|cheap|fast|expert)\b/i.test(p.text)))) return no("reads as a claim: the name beside a place");
  for (const p of used) if (p.kind === "service" || p.kind === "place" || p.kind === "name") uses.add(p.text);
  return { why: null, uses: Array.from(uses), quote: false };
}

/** A quoted line that says more than what, where and who. A selling point always does. */
export function givesReason(line: string, f: GroundedFacts): boolean {
  if (sellingTexts(f.listed).some((t) => quoted(t) === quoted(line))) return true;
  if (!f.adTexts.some((t) => quoted(t) === quoted(line))) return false;
  const all = pieces(f);
  return line.split(/(?<=[.!?])\s+/).some((s) => "stuck" in compose(tokens(s), all));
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
export function setRefusals(copy: AiCopy, theme: readonly string[] | null, f: GroundedFacts): string[] {
  const out: string[] = [];
  const P = AD_COPY_PARAMS;
  for (const [list, what, [min, max]] of [[copy.headlines, "headline", P.headlines], [copy.descriptions, "description", P.descriptions]] as const) {
    if (list.length < min || list.length > max) out.push(`${min} to ${max} ${what}s are needed, and ${list.length} passed`);
    if (list.some((l, i) => list.slice(0, i).some((m) => nearDuplicate(l, m)))) out.push(`a ${what} is repeated`);
  }
  const ctas = copy.headlines.filter(isCta).length;
  if (ctas < P.ctaHeadlines[0] || ctas > P.ctaHeadlines[1]) out.push(`${P.ctaHeadlines[0]} to ${P.ctaHeadlines[1]} headlines must be calls to action`);
  if (copy.headlines.filter((l) => givesReason(l, f)).length < P.reasonHeadlines || copy.descriptions.filter((l) => givesReason(l, f)).length < P.reasonDescriptions) {
    out.push("too few lines give a reason to choose the client (selling points or this ad group's own lines)");
  }
  const lines = [...copy.headlines, ...copy.descriptions];
  if (lines.some((l) => carriesOffer(l, f))) {
    const own = ownService(f);
    if (own == null) out.push(`a line ${NO_OWN}`);
    else for (const l of lines.filter((x) => namesOtherService(x, own, f))) out.push(`"${l}" ${OTHER_SERVICE}`);
  }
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
  return out.length ? out : setRefusals(copy, theme, f);
}

/** Drops the lines that fail, then asks whether what is left is still an ad. */
export function pickCopy(draft: AiCopy, theme: readonly string[], f: GroundedFacts): { copy: AiCopy | null; refused: Refused[]; lacking: string[] } {
  const refused: Refused[] = [];
  const health = healthRefusal(f);
  const title = titleCaseAccount(f.adTexts);
  const own = ownService(f);
  const offering = [...draft.headlines, ...draft.descriptions].some((l) => carriesOffer(l, f) && !lineRefusal(l, l.length > AD_COPY_PARAMS.headlineMax ? "description" : "headline", f));
  const keep = (list: readonly string[], kind: LineKind, max: number) => {
    const out: string[] = [];
    let ctas = 0;
    for (const line of list) {
      let why = health ?? lineRefusal(line, kind, f);
      // A quoted line is never edited, so its case is its own.
      if (!why && kind === "headline" && title && !titleLine(line) && !readLine(line, kind, f).quote) why = "is not in the title case the running ads use";
      if (!why && own == null && carriesOffer(line, f)) why = NO_OWN;
      if (!why && own != null && offering && namesOtherService(line, own, f)) why = OTHER_SERVICE;
      if (!why && out.some((m) => nearDuplicate(line, m))) why = "repeats another line";
      if (!why && kind === "headline" && isCta(line) && ++ctas > AD_COPY_PARAMS.ctaHeadlines[1]) why = "is one call to action too many";
      if (!why && out.length >= max) why = "is over the number an ad takes";
      if (why) refused.push({ kind, line, why }); else out.push(line);
    }
    return out;
  };
  const copy = { headlines: keep(draft.headlines, "headline", AD_COPY_PARAMS.headlines[1]), descriptions: keep(draft.descriptions, "description", AD_COPY_PARAMS.descriptions[1]) };
  const lacking = health ? [health] : setRefusals(copy, theme, f);
  return { copy: lacking.length ? null : copy, refused, lacking };
}
