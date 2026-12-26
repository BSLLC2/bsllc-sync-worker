/**
 * The rules for AI-written Google Ads wording. PURE, no imports: this file is
 * byte for byte the same in both repos (app shared/ad-copy-rules.ts, worker
 * src/ads/ops/ad-copy-rules.ts), and each repo's test pins the same hash.
 * Change both together, and raise `version`.
 *
 * The app writes and checks with it; the worker checks again against live facts
 * before the ad is created. A model never has the last word: these do.
 *
 * Only a client on AI_COPY_CLIENTS is written for. A running ad line or a page
 * is never a source for anything. Every line, and every whole ad, also passes the
 * legal and editorial rules under LAW below (reused wording too).
 *
 * A line is one of three things (owner, 2026-12-26: approved factual claims
 * constrain what may be said, not the originality of the creative):
 * a selling point the owner approved, exact text; or COMPOSED only of
 *  - whole recorded service names, every qualifier kept;
 *  - the client's own name;
 *  - the reviewed neutral words and phrases below, none of which says anything
 *    about quality, price, speed, availability, scope or results.
 * or FRAMING: fresh wording with no checkable fact, around whole recorded
 * service and brand names. A framing line runs only where the second model has
 * checked it (`checked`), and the deterministic claim, place, health and
 * negation words below refuse it first. Anything unclassified is refused.
 * A place is never composed or framed: it appears only inside an approved point's exact
 * text or a recorded service's own name, and an ad names one place at most.
 * Where the approved lines are too few for an ad there is no ad: nothing pads it.
 */

export const AD_COPY_PARAMS = {
  version: 9,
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
  /** Lines that give a reason to choose the client: approved selling points only. */
  reasonHeadlines: 2,
  reasonDescriptions: 1,
  /** Ads that reuse the account's own lines word for word. */
  reused: { headlines: [3, 15] as const, descriptions: [2, 4] as const },
};

/** `scope` is "business" (true of the whole business) or the exact name of one recorded service. A service point
 *  runs only in an ad that names no other service. Where its own text names that service, a headline must name it
 *  too; where it does not, the service's recorded name must be a headline pinned to position one (requiredPins).
 *  Any other scope, or none, refuses the point.
 *  A point also carries who approved it for ad use, when (YYYY-MM-DD), the record of that approval, and the last day
 *  it may run where one was given. Being on the client's website is not approval. Without those, or past its last
 *  day, it is not used. */
export interface SellingPoint {
  text: string; scope: string; approvedBy: string; approvedOn: string; record: string; expiresOn?: string;
  /** The record that proves a superlative, guarantee or promised result. */
  proof?: string;
  /** When a review, rating, award, dealer or partner status was last checked (YYYY-MM-DD). */
  checkedOn?: string;
  /** Other recorded names of the same service as `scope`. */
  aliases?: readonly string[];
  /** A price or offer's full condition, word for word as it appears in `text`, or "none". */
  condition?: string;
  /** The record of consent for a testimonial. */
  consent?: string;
}

export interface AiCopyClient {
  id: string;
  name: string;
  /** What the client does: why it is not healthcare. */
  basis: string;
  recordedBy: string;
  date: string;
  /** Whole lines the owner approved for use in ads. Never edited, never filled in by an agent without that approval. */
  sellingPoints: readonly SellingPoint[];
}
const LISTED = { recordedBy: "Owner's growth client list, 2026-12-23", date: "2026-12-24" };
/** Claims approved in session by the owner of BS LLC. */
const OWNER = { approvedBy: "Sebastien Hue", approvedOn: "2026-12-26", record: "Owner approval in session, 2026-12-26", scope: "business" };
const BSLLC_POINTS: readonly SellingPoint[] = Object.freeze([
  { ...OWNER, text: "Founded in Cincinnati in 2014" },
  { ...OWNER, text: "Strategy, Branding & Marketing" },
  { ...OWNER, text: "Retained, milestone-based or hourly, depending on what the work requires" },
  // The owner's platform line (R191), live on bsllc.biz.
  { ...OWNER, text: "Everything Informs Everything", approvedOn: "2026-12-16", record: "docs/handoffs/r190-bsllc-ads/POSITIONING-AND-SITE.md, R191" },
  // The owner's central positioning and platform line, in their words (2026-12-26). The first is too long for a headline.
  { ...OWNER, text: "Distinctive brands. Smarter growth." },
  { ...OWNER, text: "Everything Informs Everything." },
]);
/** Tablespoon's approved Google Private Events copy, exact text. The legal rules refuse the lines that fail them:
 *  nothing here is edited to pass. Scoped to the one recorded service it was approved for. */
const TBS = { approvedBy: "Jordan Hamons", approvedOn: "2025-02-14", record: "Email \"Google/Facebook Ads Review\", thread 194f0edc6ea15700", scope: "private events",
  aliases: ["private culinary events", "private cooking events"] };
const TABLESPOON_POINTS: readonly SellingPoint[] = Object.freeze([
  "Team Building with Tablespoon", "Lunch Break: Team Up", "Team Building Cooking Class", "Build Teams, Lunch Style",
  "Small Group Private Event", "Corporate Cooking Classes", "Team Building Through Cooking", "Private Team Building Event",
  "Unique Team Building Activity", "Corporate Cooking Team Event", "Offsite Team Building Event", "Fun Private Event for Teams",
  "Team Bonding Through Cooking", "A Fresh Take on Team Building", "Host a Private Cooking Event",
  "Host your next private event with Tablespoon - hands-on cooking, perfect for any group.",
  "Transform team-building with a cooking class.",
  "A private event your team will love\u2014hands-on cooking, teamwork, and delicious results!",
  "Strengthen team dynamics, one dish at a time.",
].map((text) => ({ ...TBS, text })));

/** Each client's own list: filling one never fills another. */
const none = (): readonly SellingPoint[] => Object.freeze([] as SellingPoint[]);
/** The only clients AI copy is written for. Kept by hand. Other wording is not gated by it. */
export const AI_COPY_CLIENTS: readonly AiCopyClient[] = [
  { id: "4294a47d-10d5-4a91-b0bc-ad5d6c4e4876", name: "BS LLC (internal)", basis: "marketing agency", ...LISTED, sellingPoints: BSLLC_POINTS },
  { id: "acf75ff3-fa2c-42ae-9b05-6f40e8c47a8b", name: "Diesel Power Group", basis: "diesel engine parts", ...LISTED, sellingPoints: none() },
  { id: "01c61562-a890-492c-88db-d658dce4d466", name: "Tablespoon", basis: "catering", ...LISTED, sellingPoints: TABLESPOON_POINTS },
];
export const aiCopyClient = (id: string): AiCopyClient | null => AI_COPY_CLIENTS.find((c) => c.id === id) ?? null;
/** Every client ever listed: AI ads may be on their accounts. Add here with a new row; never remove. */
export const AI_COPY_EVER: readonly string[] = ["4294a47d-10d5-4a91-b0bc-ad5d6c4e4876", "acf75ff3-fa2c-42ae-9b05-6f40e8c47a8b", "01c61562-a890-492c-88db-d658dce4d466"];
const DAY = /^\d{4}-\d{2}-\d{2}$/;
/** Whether the point carries a recorded approval that is still in force on `today`. Its scope is judged beside it. */
export function approvalStands(p: SellingPoint, today = new Date().toISOString().slice(0, 10)): boolean {
  return !!p.approvedBy?.trim() && !!p.record?.trim() && DAY.test(p.approvedOn ?? "") && p.approvedOn <= today
    && (p.expiresOn == null || (DAY.test(p.expiresOn) && p.expiresOn >= today));
}
/** The approved points only. */
export const sellingTexts = (listed: AiCopyClient | null): string[] => (listed?.sellingPoints ?? []).filter((p) => !!p.scope && approvalStands(p)).map((p) => p.text);

export interface GroundedFacts {
  /** The client's row on AI_COPY_CLIENTS. Null = not listed, which refuses. */
  listed: AiCopyClient | null;
  healthcare: boolean | null;
  /** This ad group's running lines. Never a source: read for letter case, health words and limits. */
  adTexts: readonly string[];
  /** Confirmed services. */
  services: readonly string[];
  /** Recorded places the client serves. */
  locations: readonly string[];
  /** The client's own name and brand name. */
  brandNames: readonly string[];
  /** Recorded industry. */
  industry: readonly string[];
  /** Page text and other running lines: they only ever limit, never supply. */
  otherTexts: readonly string[];
  /** The landing page's stored title and headings. Empty = not recorded, which refuses an ad naming a service or offer. */
  pageTexts: readonly string[];
  /** Other clients' names. Null = could not be read, which refuses. */
  otherClients: readonly string[] | null;
  /** Framing and composed lines the second model has checked; a framing line not in here is refused. */
  checked?: readonly string[];
  /** Null or empty = none recorded, which refuses. */
  competitorNames: readonly string[] | null;
}

export type LineKind = "headline" | "description";
/** A headline held in a position. The only pin ever set is a service's recorded name in HEADLINE_1. */
export interface Pin { text: string; field: string }
export const PIN_FIELD = "HEADLINE_1";
export interface AiCopy { headlines: string[]; descriptions: string[]; paths?: string[]; pins?: Pin[] }
export interface Refused { kind: LineKind; line: string; why: string }

/** Says nothing that could be untrue of a business that advertises. */
export const STOCK_CTAS = new Set([
  "call today", "call now", "call us today", "contact us", "contact us today", "get in touch", "get in touch today",
  "learn more", "find out more", "request a quote", "get a quote",
]);

/** The reuse rule's claim words. */
/** "The first line" is a position, not a claim of being first. It stays a claim before in, to, choice, a business
 *  noun, or nothing at all. */
const ORDINARY_FIRST = new RegExp("\\bthe first(?! (?:in|to|choice)\\b| (?:[\\p{L}'-]+ ){0,3}(?:agency|company|firm|team|provider|studio|shop|business|name)(?![\\p{L}]))(?= \\p{L})", "giu");
const plainFirst = (s: string) => s.replace(ORDINARY_FIRST, "the");
export const NEEDS_WHOLE = /[0-9$%£€]|\b(best|top|number one|leading|fastest|cheapest|lowest|most|only|first|premier|guarantee[ds]?|guaranteed|warranty|risk|free|always|never|proven|certified|licensed|insured|accredited|award|cure[ds]?|heal\w*|treat\w*|recover\w*|relief|safe|safely|pain|results?|success\w*|save[sd]?|savings?|win|wins|trusted|approved|same day|24)\b/i;
export const NEGATION = /\b(no|not|never|without|cannot)\b|n['’]t\b/i;

/** A service or name sharing a sentence with one of these is never joined to a second service. */
const CLAIM_MORE = /\b(emergency|urgent\w*|day|days|hour|hours|minute|minutes|week|weeks|weekend\w*|tonight|today|now|fast\w*|quick\w*|instant\w*|immediate\w*|overnight|anytime|all|every\w*|any\w*|unlimited|lifetime|full|complete|cheap\w*|affordabl\w*|discount\w*|deals?|off|pric\w+|cost\w*|rates?|low|financ\w*|includ\w*|bonded|registered|vetted|verified|rated|stars?|reviews?|famil\w+|veteran\w*|owned|local\w*|since|years?|experienc\w+|expert\w*|speciali\w+|professional\w*|official|authori[sz]\w*|quality|exceptional|superior|great\w*|better|perfect\w*|ultimate|exclusive|new)\b/i;
const claims = (s: string) => NEEDS_WHOLE.test(plainFirst(s)) || CLAIM_MORE.test(s);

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
const LIMITS = /\b(for members|members only|spend (at least |over )?[$£€]?\d+|only|exclusively|requires?|required|minimum|new customers?|outside|except|excluding|excludes?|limited|within \d+|not (available|offered|serving)|(do|does) not|don['’]t|doesn['’]t|no longer)\b/i;

/** A backup to the list: judged on everything recorded. */
const HEALTH = /\b(och|ochrc|health\w*|medic\w*|clinic\w*|dental|dentist\w*|orthodont\w*|braces|lasik|oncolog\w*|dialysis|suboxone|opioid\w*|substance abuse|inpatient|outpatient|doctor\w*|physician\w*|surg(ery|ical|eon)\w*|patients?|hospitals?|hospice|pharm\w*|prescription\w*|drugs?|rehab\w*|recovery|detox\w*|addict\w*|sober\w*|sobriety|therap\w*|counsel+(ing|or)\w*|psych\w*|mental|behaviou?ral|wellness|chiropract\w*|optometr\w*|dermatolog\w*|med[ -]?spas?|nursing|(home|senior|memory|urgent|primary) care|assisted living|veterinar\w*|hearing aid\w*|fertility|weight loss|botox|infusion\w*|cbd|supplements?|pediatric\w*|physio\w*|massage\w*|treatment (center|program)s?)\b/i;
/** Ordinary words a listed client may use: a caterer's food, an agency's market. */
const NOT_HEALTH = /\b(hospitality|healthy|health ?care marketing)\b/gi;

/** Why this client's wording is a person's job, or null. */
export function healthRefusal(f: Pick<GroundedFacts, "healthcare" | "listed" | "brandNames" | "industry" | "services" | "adTexts" | "otherTexts">): string | null {
  if (f.healthcare !== false) return f.healthcare ? "this is a healthcare client: ad copy goes to a person (LegitScript)" : "whether this is a healthcare client could not be read";
  if (!f.listed) return "this client is not on the list of clients AI ad copy is written for";
  const all = [...f.brandNames, ...f.industry, ...f.services, ...f.adTexts, ...f.otherTexts, ...(f.listed.sellingPoints ?? []).map((p) => p.text)].map((t) => t.replace(NOT_HEALTH, " "));
  const hit = all.map((t) => t.match(HEALTH)?.[0]).find(Boolean);
  return hit ? `what is recorded reads like healthcare ("${hit}"): ad copy goes to a person (LegitScript)` : null;
}

const TOKEN = new RegExp("[$£€]?\\d+(?:[.,:/]\\d+)*%?|[\\p{L}\\p{N}']+|[$%£€]", "gu");
export const tokens = (s: string): string[] => s.toLowerCase().replace(/’/g, "'").replace(/&/g, " and ").match(TOKEN) ?? [];
/** A fact that denies something supports no homes, businesses or places. */
const DENIES = /\b(no|not|never|without|cannot|except|excluding)\b|n['’]t\b/i;
/** All that may stand between two confirmed services in one statement. */
const SERVICE_JOIN = /^(\s*,\s*((and|or)\s+)?|\s+(and|or)\s+)$/;
const AREA_LIMITED = "something recorded limits an area or a service, so no home or business is put beside a service";
const areaLimited = (f: GroundedFacts) => [...f.services, ...f.adTexts, ...f.otherTexts].some((t) => LIMITS.test(t));

/** A line as compared: case and a closing stop aside, every mark kept. */
export const quoted = (s: string) => s.toLowerCase().replace(/’/g, "'").replace(/\s+/g, " ").trim().replace(/[.!]+$/, "");
const stem = (w: string) => (w.length > 4 && w.endsWith("ies") ? `${w.slice(0, -3)}y` : w.length > 4 && /(s|x|ch|sh)es$/.test(w) ? w.slice(0, -2) : w.length > 3 && w.endsWith("s") && !w.endsWith("ss") ? w.slice(0, -1) : w);

// ── LAW: rules every ad line and every whole ad must pass ───────────────────
// Sources read 2026-12-26 through search summaries. A rule set, not legal advice.
// Google Ads policy pages: 6021546 editorial, 14847994 punctuation, 14848295
// capitalization, 6020955 and 6086777 misrepresentation, 15938375 pricing,
// 15936667 clickbait, 6118 trademarks, 176031 healthcare, 16701855 health and
// personalised ads. FTC substantiation. 15 U.S.C. 45d (substance use treatment).

/** Healthcare reuse-only ads (whole lines already running in approved ads of the same campaign and page).
 *  OFF. Turning it on needs the owner's policy approval and a Codex review; the app's ad_wording gate
 *  (shared/ads-autonomy/gates.ts) and server/ads-approve-op.ts refuse healthcare independently and stay as they are. */
export const HEALTHCARE_REUSE_ADS: boolean = false;

export interface LawContext {
  healthcare: boolean | null;
  points: readonly SellingPoint[];
  competitorNames: readonly string[] | null;
  otherClients: readonly string[] | null;
  brandNames: readonly string[];
  services: readonly string[];
  locations: readonly string[];
  today?: string;
}
export interface LawRefusal { rule: number; why: string }
/** Ordinary abbreviations: not shouting, and the 2 in B2B is not a figure. */
export const ABBREVIATIONS: readonly string[] = ["CRM", "B2B", "SEO"];
const ABBREVIATION = new RegExp(`\\b(${ABBREVIATIONS.join("|")})\\b`, "g");
/** Days a check of a review, rating, award or partner status stays good. */
export const CHECK_MAX_DAYS = 180;

// Rule 1 (6020955, 6086777, FTC): what is objective.
const SUPERLATIVE = new RegExp("(^|[^\\p{L}])(best|top|number one|no\\. ?1|#1|leading|fastest|cheapest|lowest|the only|the first|first in|premier|ultimate|largest|biggest|greatest|finest|unique|perfect\\w*|unbeatable|superior)(?![\\p{L}])", "iu");
const CLAIM = /\d|[$£€%]|\b(certified|licensed|insured|accredited|bonded|registered|experts?|specialists?|award\w*|same[- ]?(day|week|visit)|next[- ]day|fast\w*|quick\w*|instant\w*|immediate\w*|overnight|express|free|cheap\w*|affordabl\w*|discount\w*|deals?|savings?|save[sd]?|all|every\w*|any(thing|where|one)?|unlimited|lifetime|nationwide|worldwide|full[- ]service|complete|guarantee\w*|proven|results?|success\w*|boost\w*|increase[sd]?|wins?)\b/i;
// Rule 2 (6086777, FTC, 45d).
const GUARANTEE = /\b(guarantee\w*|risk[- ]free|cure[sd]?|success rate|recovery rate|sobriety rate|100% (success|results|satisfaction)|promise[sd]?|never fails?|miracle|instant results|(will|can) (cure|heal|double|triple|save|boost|grow|increase|fix)|(double|triple) your|lose \d+)\b/i;
// Rule 3 (15938375).
const PRICE = /[$£€]|\d ?%|\b(free|discount\w*|deals?|savings?|save \d+|half[- ]price|low[- ]cost|cheap\w*|flat (rate|fee)|no (hidden )?(fees?|charge))\b/i;
// Rule 4 (6020955).
const ENDORSEMENT = /\b(reviews?|rated|ratings?|stars?|award\w*|partners?|partnered|dealers?|dealership|distributor|authori[sz]ed|official\w*|certified by|approved by|endorsed|recommended|bbb|accredit\w*|voted|trusted by)\b/i;
const GOVERNMENT = /\b(government|state|federal|county|city|va|fda|irs|medicare|medicaid)[- ](approved|endorsed|certified|recommended|authori[sz]ed)\b|\b(approved|endorsed|certified|recommended|authori[sz]ed) by (the )?(government|state|county|city|va|fda|irs|medicare|medicaid)\b/i;
// Rule 5 (6118): makers named only to describe.
const MAKER_STATUS = /\b(cat|caterpillar|cummins|detroit|paccar|volvo|mack|navistar)\b[^.!?]*\b(authori[sz]ed|official|certified|dealer)\b|\b(authori[sz]ed|official|certified|dealer)\b[^.!?]*\b(cat|caterpillar|cummins|detroit|paccar|volvo|mack|navistar)\b/i;
// Rule 6 (6021546, 14847994, 14848295, 15936667).
const CLICKBAIT = /\b(click here|click now|you won['’]?t believe|this one (weird )?trick|shocking|what happens next|the secret (to|they)|they don['’]t want you)\b/i;
// Rule 7 (16701855).
const HARDSHIP = /\b(are you|do you (have|suffer)|struggling|suffering)\b|\b(your|you['’]?re|you are) (\w+ )?(addict\w*|drinking|drug use|depress\w*|anxiety|debt|bankrupt\w*|bad credit|divorce|disabilit\w*|diagnosis|pain|weight|illness|cancer|age|sexuality|orientation|race|religion|faith|health|recovery|hardship|broke|sick)\b/i;
const PRESSURE = /\b(act now|hurry|last chance|don['’]?t miss|before it['’]?s too late|limited time|only \d+ (left|spots)|ends (today|soon|tonight)|now or never|don['’]?t wait|ashamed|embarrass\w*|afraid|scared|fear)\b/i;
// Rule 8.
const PATIENT = /\bpatients?['’]?s? (name|story|stories|record)/i;
const TESTIMONIAL = /["“”]|(^|[.!?] )I\b|\b(my|I['’](m|ve))\b/;

const without = (line: string, names: readonly string[]) => names.reduce((t, n) => {
  const w = n.replace(/\(.*?\)/g, "").trim();
  return w ? t.replace(new RegExp(w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi"), " ") : t;
}, line);

/** Rules 1 to 8 for one line. Null = the line may run. Rule 10's dash is here too; its word lists are the app's. */
export function lawLine(line: string, kind: LineKind, c: LawContext): LawRefusal | null {
  const today = c.today ?? new Date().toISOString().slice(0, 10);
  const no = (rule: number, why: string): LawRefusal => ({ rule, why });
  if (/@/.test(line) || /www|https?\b|[A-Za-z0-9-]\.[A-Za-z]{2,}/i.test(line)) return no(6, "carries an email or web address");
  if (/(\d[\s().-]{0,2}){7,}/.test(line)) return no(6, "carries a phone number");
  if (/[—]|\s[-–]\s|--/.test(line)) return no(10, "uses a dash as a pause");
  if (line !== line.normalize("NFKC") || !/^[A-Za-z0-9À-ÖØ-öø-ÿ .,'’"“”&?!$£€%:;()+\/#-]+$/.test(line)) return no(6, "carries a symbol, emoji or look-alike character");
  if (/([!?.,:;'&$%-])\1|[!?]{2}/.test(line) || (line.match(/!/g) ?? []).length > 1) return no(6, "repeats punctuation");
  if (kind === "headline" && line.includes("!")) return no(6, "has an exclamation mark in a headline");
  if (new RegExp("\\b([\\p{L}']{3,}(?: [\\p{L}']+)?)[ ,]+\\1\\b", "iu").test(line)) return no(6, "repeats a word or phrase");
  if (CLICKBAIT.test(line)) return no(6, "is clickbait");
  if (HARDSHIP.test(line)) return no(7, "speaks to the reader's health, money, identity or hardship");
  if (PRESSURE.test(line)) return no(7, "uses shame, fear or false urgency");
  if (PATIENT.test(line)) return no(8, "carries patient detail");
  if (c.otherClients == null) return no(8, "other clients' names could not be read, so the line cannot be checked for one");
  if (namesCompetitor(line, c.otherClients.filter((n) => !c.brandNames.some((b) => bare(b) === bare(n))))) return no(8, "names another client");
  if (c.competitorNames && namesCompetitor(line, c.competitorNames)) return no(5, "names a competitor");
  if (GOVERNMENT.test(line)) return no(4, "implies a government body endorses the business");

  const point = c.points.find((p) => p.text === line && approvalStands(p, today)) ?? null;
  const said = without(line, c.brandNames).replace(ABBREVIATION, " ");
  if (TESTIMONIAL.test(line) && !point?.consent) return no(8, "is a testimonial with no recorded consent");
  if (GUARANTEE.test(said) && (c.healthcare !== false || !point?.proof)) return no(2, "guarantees or promises a result, and no recorded proof allows it");
  if (PRICE.test(said)) {
    if (!point) return no(3, "states a price or offer that is not an approved point");
    if (!point.expiresOn) return no(3, "states a price or offer with no expiry date recorded");
    if (!point.condition?.trim() || (point.condition !== "none" && !line.includes(point.condition))) return no(3, "states a price or offer without its full condition in the same line");
  }
  if (ENDORSEMENT.test(said) || MAKER_STATUS.test(line)) {
    const age = point?.checkedOn && DAY.test(point.checkedOn) ? (Date.parse(today) - Date.parse(point.checkedOn)) / 86_400_000 : null;
    if (age == null || age < 0 || age > CHECK_MAX_DAYS) return no(MAKER_STATUS.test(line) ? 5 : 4, `claims a status, review or award with no record checked in the last ${CHECK_MAX_DAYS} days`);
  }
  if (SUPERLATIVE.test(plainFirst(said)) && !point?.proof) return no(1, "uses a superlative with no recorded proof");
  if (CLAIM.test(said) && !point) return no(1, "states a number, credential, speed, price, scope or result that is not an approved point");
  const known = [...c.points.map((p) => p.text), ...c.services, ...c.brandNames, ...c.locations, ...ABBREVIATIONS].join(" ");
  const shout = (line.match(/\b[A-Z]{3,}\b/g) ?? []).find((w) => !new RegExp(`\\b${w}\\b`).test(known));
  if (shout) return no(6, `writes "${shout}" in capitals, which is not a recorded abbreviation`);
  return null;
}

/** Rule 9 and the whole-ad part of rule 6. `pageTexts` is what the landing page was read to say. */
export function lawAd(copy: { headlines: readonly string[]; descriptions: readonly string[] }, c: LawContext, pageTexts: readonly string[]): LawRefusal[] {
  const out: LawRefusal[] = [];
  const lines = [...copy.headlines, ...copy.descriptions];
  if (new Set(lines.map(quoted)).size !== lines.length) out.push({ rule: 6, why: "repeats a line" });
  const page = ` ${tokens(pageTexts.join(" . ")).map(stem).join(" ")} `;
  const need = new Set<string>(lines.flatMap((l) => servicesNamed(l, c)));
  for (const l of lines) {
    const p = c.points.find((x) => x.text === l);
    if (p && p.scope !== "business") need.add(quoted(scopedService(p, c.services) ?? p.scope));
    if (PRICE.test(without(l, c.brandNames))) for (const o of l.match(/[$£€] ?\d[\d,.]*|\d+ ?%|\bfree\b/gi) ?? []) need.add(o);
  }
  if (need.size && !pageTexts.length) return [...out, { rule: 9, why: "what the landing page says is not recorded" }];
  for (const n of Array.from(need)) {
    if (!page.includes(` ${tokens(n).map(stem).join(" ")} `)) out.push({ rule: 9, why: `"${n}" is in the ad and not on the landing page` });
  }
  return out;
}

export interface Fact { id: string; kind: "point" | "service" | "name"; text: string }
export function factList(f: GroundedFacts): Fact[] {
  const out: Fact[] = [];
  const add = (kind: Fact["kind"], list: readonly string[]) => {
    for (const text of Array.from(new Set(list.map((t) => t.trim()).filter(Boolean)))) out.push({ id: `f${out.length + 1}`, kind, text });
  };
  add("service", f.services); add("name", f.brandNames); add("point", sellingTexts(f.listed));
  return out;
}

interface Piece { words: string[]; kind: "service" | "name" | "phrase" | "joiner" | "home" | "business"; text: string }
function pieces(f: GroundedFacts): Piece[] {
  const said = [...f.services, ...sellingTexts(f.listed)].filter((t) => !DENIES.test(t));
  const make = (kind: Piece["kind"], list: readonly string[]) => list.map((text) => ({ kind, text, words: tokens(text) })).filter((p) => p.words.length);
  return [
    ...make("service", f.services.filter((s) => !NEGATION.test(s))),
    // A note to ourselves in brackets is not part of the name.
    ...make("name", f.brandNames.map((n) => n.replace(/\(.*?\)/g, "").trim())),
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


const FOR_WHOM = { home: "homes", business: "businesses" } as const;
const literal = (s: string) => s.replace(/[.*+?^${}()|[\]\\$]/g, "\\$&");
/** The exact words "<service> for homes|businesses". */
const saysFor = (text: string, words: readonly string[], plural: string) =>
  new RegExp(`(^|[^\\p{L}\\p{N}])${words.map(literal).join(" ")} for ${plural}(?![\\p{L}\\p{N}'’-])`, "u").test(text.toLowerCase().replace(/&/g, " and ").replace(/\s+/g, " "));

/** The services a line names, a shorter name inside a longer one aside, singular or plural alike. */
export function servicesNamed(line: string, f: Pick<GroundedFacts, "services">): string[] {
  const words = tokens(line).map(stem);
  const found = f.services.flatMap((s) => {
    const run = tokens(s).map(stem);
    return words.flatMap((_, i) => (run.length && run.every((w, k) => words[i + k] === w) ? [{ s: quoted(s), from: i, to: i + run.length }] : []));
  });
  const whole = found.filter((x) => !found.some((y) => y.from <= x.from && y.to >= x.to && y.to - y.from > x.to - x.from));
  return Array.from(new Set(whole.map((x) => x.s)));
}

/** The places a line names; "Pierceton, Indiana" is one. */
export function placesNamed(line: string, f: GroundedFacts): string[] {
  const found = placesIn(tokens(line), f).map((p) => p.join(" "));
  const text = line.toLowerCase();
  return Array.from(new Set(found)).filter((p) => !found.some((q) => q !== p && (` ${q} `.includes(` ${p} `) || new RegExp(`\\b${literal(q)}, *${literal(p)}\\b`).test(text))));
}

/** The approved point this line is, exact text only. */
const pointFor = (line: string, f: GroundedFacts) => (f.listed?.sellingPoints ?? []).find((p) => p.text === line) ?? null;
/** The recorded service a point is scoped to, under its own name or an alias. */
const scopedService = (p: SellingPoint, services: readonly string[]) => services.find((s) => [p.scope, ...(p.aliases ?? [])].some((n) => String(n).toLowerCase() === s.toLowerCase()));
const scopeStands = (p: SellingPoint, f: GroundedFacts) => p.scope === "business" || !!scopedService(p, f.services);
/** The one service a point is approved for, or null for the whole business. */
const serviceScope = (line: string, f: GroundedFacts) => {
  const p = pointFor(line, f);
  return p?.scope && p.scope !== "business" ? quoted(scopedService(p, f.services) ?? p.scope) : null;
};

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

export interface Reading { why: string | null; /** The facts the line is made of. */ uses: string[]; /** An approved selling point, exact. */ quote: boolean; /** Fresh wording: it runs only once the second model has checked it. */ framing?: boolean }
const no = (why: string): Reading => ({ why, uses: [], quote: false });

export const lawContext = (f: GroundedFacts): LawContext => ({
  healthcare: f.healthcare, points: f.listed?.sellingPoints ?? [], competitorNames: f.competitorNames, otherClients: f.otherClients,
  brandNames: f.brandNames, services: f.services, locations: f.locations,
});

/** Fresh wording with no checkable fact. `stuck` is the composed reading's own refusal, given where no check ran. */
function framing(line: string, f: GroundedFacts, stuck: string): Reading {
  if (!f.checked?.includes(line)) return no(stuck);
  const words = tokens(line);
  const runs = [...f.services.filter((s) => !NEGATION.test(s)), ...f.brandNames.map((n) => n.replace(/\(.*?\)/g, "")), ...NEUTRAL_PHRASES]
    .map((t) => tokens(t)).filter((t) => t.length).sort((a, b) => b.length - a.length);
  const rest: string[] = [];
  for (let i = 0; i < words.length;) {
    const hit = runs.find((r) => r.every((w, k) => words[i + k] === w));
    if (hit) i += hit.length; else rest.push(words[i++]!);
  }
  const left = rest.filter((w) => !ABBREVIATIONS.some((a) => a.toLowerCase() === w)).join(" ");
  const claim = plainFirst(left).match(NEEDS_WHOLE)?.[0] ?? left.match(CLAIM_MORE)?.[0] ?? left.match(NEGATION)?.[0] ?? left.match(SAYS_HOMES)?.[0] ?? left.match(SAYS_BUSINESS)?.[0];
  if (claim) return no(`says "${claim}", which is a claim only an approved selling point may make`);
  const health = line.replace(NOT_HEALTH, " ").match(HEALTH)?.[0];
  if (health) return no(`says "${health}", which reads like healthcare`);
  if (placesIn(rest, f).length) return no("names a place that is not part of a recorded name or approved point");
  const services = servicesNamed(line, f);
  if (services.length > 1) return no("names two services in one new line");
  return { why: null, uses: f.services.filter((s) => services.includes(quoted(s))), quote: false, framing: true };
}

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
  const caps = [...sellingTexts(f.listed), ...f.services, ...f.brandNames, ...f.locations, ...ABBREVIATIONS].join(" ");
  const shout = (line.match(/\b[A-Z]{3,}\b/g) ?? []).find((w) => !new RegExp(`\\b${w}\\b`).test(caps));
  if (shout) return no(`shouts "${shout}"`);

  const point = pointFor(line, f);
  if (point && !approvalStands(point)) return no("is a selling point with no recorded approval in force: who approved it, when, its record and its scope");
  const law = lawLine(line, kind, lawContext(f));
  if (law) return no(`${law.why} (rule ${law.rule})`);
  if (point) return scopeStands(point, f) ? { why: null, uses: [point.text], quote: true } : no("is a selling point with no scope that matches the business or a recorded service");

  const all = pieces(f);
  const facts = [...f.services, ...sellingTexts(f.listed)];
  const denials = [...facts, ...f.adTexts, ...f.otherTexts].filter((t) => DENIES.test(t));
  const uses = new Set<string>();
  // A headline is read as one statement; a description sentence by sentence.
  const used: Piece[] = [];
  for (const s of line.split(/(?<=[.!?])\s+/)) {
    const got = compose(tokens(s), all);
    if ("stuck" in got) return framing(line, f, `"${got.stuck}" is not part of a whole confirmed service, place, name or neutral phrase, and the line is not an approved selling point`);
    if (got.used.every((p) => p.kind === "joiner")) return no(`"${s}" says nothing`);
    used.push(...got.used);
    const unit = kind === "headline" ? used : got.used;
    const services = unit.filter((p) => p.kind === "service");
    if (services.length > 1 && claims(kind === "headline" ? line : s)) return no("joins two services where one of them carries a claim");
    if (!servicesJoinedPlainly(kind === "headline" ? line : s, unit)) return no('joins two services with something other than "and", "or" or a comma');
  }
  const has = (k: Piece["kind"]) => used.some((p) => p.kind === k);
  const services = used.filter((p) => p.kind === "service");
  if (services.length && (has("home") || has("business")) && areaLimited(f)) return no(AREA_LIMITED);
  // "<service> for homes|businesses", in those words, in the line and in a service name or approved point.
  for (const k of ["home", "business"] as const) {
    if (!has(k)) continue;
    const plural = FOR_WHOM[k];
    const about = (x: Piece) => denials.some((t) => holds(tokens(t), x.words) && (k === "home" ? SAYS_HOMES : SAYS_BUSINESS).test(t));
    const backed = services.filter((x) => saysFor(line, x.words, plural) && facts.some((t) => !DENIES.test(t) && saysFor(t, x.words, plural)) && !about(x));
    const said = used.filter((p) => p.kind === k).length;
    if (!backed.length || said > backed.length) return no(`no service name or approved point says that service is for ${plural} in those words`);
  }
  for (const p of used) if (p.kind === "service" || p.kind === "name") uses.add(p.text);
  return { why: null, uses: Array.from(uses), quote: false };
}

/** Only an approved selling point says why to choose the client. */
export function givesReason(line: string, f: GroundedFacts): boolean {
  const p = pointFor(line, f);
  return !!p && approvalStands(p) && scopeStands(p, f);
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
export const isCta = (line: string) => CTA_VERBS.has(tokens(line)[0] ?? "");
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

export const TOO_FEW = `too few approved selling points: an ad needs ${AD_COPY_PARAMS.reasonHeadlines} headlines and ${AD_COPY_PARAMS.reasonDescriptions} description the owner approved, and no line is made up to fill the gap`;

const namesScope = (line: string, scope: string) => holds(tokens(line), tokens(scope));
const isName = (headline: string, name: string) => headline.toLowerCase() === name;
/** The pins this ad must carry, and no others: one where a service point does not name its service. */
export function requiredPins(copy: AiCopy, f: GroundedFacts): Pin[] {
  const out: Pin[] = [];
  for (const l of [...copy.headlines, ...copy.descriptions]) {
    const only = serviceScope(l, f);
    if (!only || namesScope(l, only) || only.length > AD_COPY_PARAMS.headlineMax) continue;
    const text = copy.headlines.find((h) => isName(h, only));
    if (text && !out.some((p) => p.text === text)) out.push({ text, field: PIN_FIELD });
  }
  return out;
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
  // An approved point, or fresh wording the second model cleared (owner, 2026-12-26: thin approvals do not stop an ad).
  const reason = (kind: LineKind) => (l: string) => givesReason(l, f) || !!readLine(l, kind, f).framing;
  if (copy.headlines.filter(reason("headline")).length < P.reasonHeadlines || copy.descriptions.filter(reason("description")).length < P.reasonDescriptions) {
    out.push(TOO_FEW);
  }
  const lines = [...copy.headlines, ...copy.descriptions, ...(copy.paths ?? [])];
  if (new Set(lines.flatMap((l) => placesNamed(l, f))).size > 1) out.push("the ad names more than one place");
  for (const r of lawAd(copy, lawContext(f), f.pageTexts)) out.push(`${r.why} (rule ${r.rule})`);
  const named = new Set(lines.flatMap((l) => servicesNamed(l, f)));
  const real = Array.from(named);
  for (const l of lines) {
    const only = serviceScope(l, f);
    if (!only) continue;
    if (Array.from(named).some((s) => s !== only)) out.push(`"${l}" is approved for one service, and the ad names another`);
    if (namesScope(l, only)) {
      if (!copy.headlines.some((h) => namesScope(h, only))) out.push(`"${l}" is approved for one service, and no headline names it`);
    } else if (only.length > AD_COPY_PARAMS.headlineMax || !copy.headlines.some((h) => isName(h, only)) || real.join() !== only) {
      out.push(`"${l}" does not name its service, so it needs that service's recorded name as a headline pinned to ${PIN_FIELD}`);
    }
    named.add(only);
  }
  const pins = (list: unknown) => JSON.stringify((Array.isArray(list) ? (list as Pin[]) : list == null ? [] : [{ text: "?", field: "?" }]).map((p) => [p?.text, p?.field]));
  if (pins(copy.pins) !== pins(requiredPins(copy, f))) out.push("the pinned headline is missing or altered");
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

/** One pass: `only` is the service whose own points may run, or null for none of them. */
function pick(draft: AiCopy, theme: readonly string[], f: GroundedFacts, only: string | null): { copy: AiCopy | null; refused: Refused[]; lacking: string[] } {
  const refused: Refused[] = [];
  const health = healthRefusal(f);
  const title = titleCaseAccount(f.adTexts);
  let place: string | null = null;
  const keep = (list: readonly string[], kind: LineKind, max: number) => {
    const out: string[] = [];
    let ctas = 0;
    for (const line of list) {
      let why = health ?? lineRefusal(line, kind, f);
      // An approved line is never edited, so its case is its own.
      if (!why && kind === "headline" && title && !titleLine(line) && !readLine(line, kind, f).quote) why = "is not in the title case the running ads use";
      const scope = serviceScope(line, f);
      if (!why && scope && scope !== only) why = "is approved for one service this ad is not limited to";
      if (!why && only && servicesNamed(line, f).some((s) => s !== only)) why = "names another service beside a point approved for one";
      const places = placesNamed(line, f);
      if (!why && (places.length > 1 || (places.length && place && places[0] !== place))) why = "would name a second place";
      if (!why && out.some((m) => nearDuplicate(line, m))) why = "repeats another line";
      if (!why && kind === "headline" && isCta(line) && ++ctas > AD_COPY_PARAMS.ctaHeadlines[1]) why = "is one call to action too many";
      if (!why && out.length >= max) why = "is over the number an ad takes";
      if (why) refused.push({ kind, line, why }); else { out.push(line); place ??= places[0] ?? null; }
    }
    return out;
  };
  // A point for `only` that does not name it needs the recorded name as a headline, so that one goes in first.
  const needs = !!only && [...draft.headlines, ...draft.descriptions].some((l) => serviceScope(l, f) === only && !namesScope(l, only));
  const name = needs ? f.services.find((s) => quoted(s) === only) : undefined;
  // Where the draft already writes it, its own letter case is kept.
  const headline = name && (draft.headlines.find((h) => isName(h, only!)) ?? (title ? name.replace(new RegExp("(^| )\\p{Ll}", "gu"), (c) => c.toUpperCase()) : name.replace(new RegExp("^\\p{Ll}", "u"), (c) => c.toUpperCase())));
  const heads = headline ? [headline, ...draft.headlines.filter((h) => !isName(h, only!))] : draft.headlines;
  const copy: AiCopy = { headlines: keep(heads, "headline", AD_COPY_PARAMS.headlines[1]), descriptions: keep(draft.descriptions, "description", AD_COPY_PARAMS.descriptions[1]) };
  const pins = requiredPins(copy, f);
  if (pins.length) copy.pins = pins;
  const lacking = health ? [health] : setRefusals(copy, theme, f);
  return { copy: lacking.length ? null : copy, refused, lacking };
}

/** Drops the lines that fail, then asks whether what is left is still an ad. Points for one service are tried first
 *  where that service is the ad group's theme, with every other service left out; then without them. */
export function pickCopy(draft: AiCopy, theme: readonly string[], f: GroundedFacts): { copy: AiCopy | null; refused: Refused[]; lacking: string[] } {
  const words = new Set(theme.flatMap(subjectWords));
  const scopes = Array.from(new Set([...draft.headlines, ...draft.descriptions].map((l) => serviceScope(l, f))))
    // The ad group may call the service what the approval calls it.
    .filter((s): s is string => !!s && [s, ...(f.listed?.sellingPoints ?? []).filter((p) => quoted(scopedService(p, f.services) ?? "") === s).flatMap((p) => [p.scope as string, ...(p.aliases ?? [])])]
      .some((n) => subjectWords(n).every((w) => words.has(w))));
  for (const only of scopes) {
    const got = pick(draft, theme, f, only);
    if (got.copy) return got;
  }
  return pick(draft, theme, f, null);
}
