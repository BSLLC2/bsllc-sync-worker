/**
 * Is a search covered by something that says this client sells it, for ADDING a
 * keyword only. PURE. Negatives keep `serviceBlockVerdict`, which protects
 * demand and is not loosened here.
 *
 * Why no job or free override for negatives: "small roof repair job" and "roof
 * repair free estimate" are buyers, so no word list is certain never to catch a
 * real service search.
 */
import { serviceBlockVerdict, serviceTokens, type ConfirmedService } from "../service-relevance.js";
import type { ResearchKeyword } from "../keyword-gap.js";

/** Plural and -ing only. Anything cleverer joins words that mean different things. */
export function fold(w: string): string {
  if (w.length > 3 && /ies$/.test(w)) return `${w.slice(0, -3)}y`;
  if (w.length > 4 && /(ss|x|ch|sh)es$/.test(w)) return w.slice(0, -2);
  if (w.length > 3 && /s$/.test(w) && !/(ss|us|is)$/.test(w)) return w.slice(0, -1);
  if (w.length >= 7 && /ing$/.test(w)) return w.slice(0, -3);
  return w;
}
export const foldedTokens = (s: string) => serviceTokens(s).map(fold);
export const foldedText = (s: string) => foldedTokens(s).join(" ");

// ── Intent ──────────────────────────────────────────────────────────────────
const JOB = new Set("job jobs career careers hiring salary salaries vacancy vacancies internship internships resume apprenticeship apprenticeships employment".split(" "));
/** "gluten free" and "free estimate" are buying searches, not requests for something free. */
const FREE_OF = new Set("gluten sugar lead drug smoke pain alcohol toll tax duty interest hands risk dust cruelty hassle".split(" "));
const FREE_OFFER = new Set("estimate estimates quote quotes consultation consultations consult inspection inspections assessment assessments".split(" "));
const HOW_TO = /\b(how (to|do|does|can|should)|do it yourself|tutorial|youtube)\b/;

/** A word the client's own service carries is never read as intent. */
export function intentRefusal(term: string, services: readonly ConfirmedService[]): string | null {
  const low = term.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  const words = low.split(" ");
  const own = new Set(services.flatMap((s) => s.name.toLowerCase().split(/[^a-z0-9]+/)));
  if (words.some((w) => JOB.has(w) && !own.has(w))) return "it is a job search";
  if (!own.has("free") && words.some((w, i) => w === "free" && !FREE_OF.has(words[i - 1] ?? "") && !FREE_OFFER.has(words[i + 1] ?? ""))) {
    return "it asks for something free";
  }
  if (!own.has("diy") && (words.includes("diy") || HOW_TO.test(low))) return "it is a do-it-yourself or how-to search";
  return null;
}

// ── Places ──────────────────────────────────────────────────────────────────
// US states and the largest cities. A town not listed here is not detected.
const STATES: Record<string, string> = Object.fromEntries((
  "al:alabama ak:alaska az:arizona ar:arkansas ca:california co:colorado ct:connecticut de:delaware fl:florida ga:georgia hi:hawaii id:idaho il:illinois " +
  "in:indiana ia:iowa ks:kansas ky:kentucky la:louisiana me:maine md:maryland ma:massachusetts mi:michigan mn:minnesota ms:mississippi mo:missouri " +
  "mt:montana ne:nebraska nv:nevada nh:new_hampshire nj:new_jersey nm:new_mexico ny:new_york nc:north_carolina nd:north_dakota oh:ohio ok:oklahoma " +
  "or:oregon pa:pennsylvania ri:rhode_island sc:south_carolina sd:south_dakota tn:tennessee tx:texas ut:utah vt:vermont va:virginia wa:washington " +
  "wv:west_virginia wi:wisconsin wy:wyoming").split(" ").map((p) => { const [a, n] = p.split(":"); return [a!, n!.replace(/_/g, " ")]; }));
const CITIES: Record<string, string> = Object.fromEntries((
  "new_york_city:ny los_angeles:ca chicago:il houston:tx phoenix:az philadelphia:pa san_antonio:tx san_diego:ca dallas:tx austin:tx jacksonville:fl " +
  "san_francisco:ca columbus:oh indianapolis:in charlotte:nc seattle:wa denver:co boston:ma nashville:tn detroit:mi portland:or las_vegas:nv memphis:tn " +
  "louisville:ky baltimore:md milwaukee:wi albuquerque:nm tucson:az fresno:ca sacramento:ca kansas_city:mo atlanta:ga miami:fl omaha:ne raleigh:nc " +
  "cleveland:oh tulsa:ok minneapolis:mn wichita:ks new_orleans:la tampa:fl pittsburgh:pa cincinnati:oh st_louis:mo orlando:fl toledo:oh dayton:oh " +
  "akron:oh lexington:ky salt_lake_city:ut oklahoma_city:ok fort_worth:tx el_paso:tx virginia_beach:va colorado_springs:co").split(" ")
  .map((p) => { const [n, s] = p.split(":"); return [n!.replace(/_/g, " "), s!]; }));

const plain = (s: string) => ` ${s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim()} `;

export interface NamedPlace { name: string; state: string; city: boolean }
export function namedPlaces(term: string): NamedPlace[] {
  let text = plain(term);
  const out: NamedPlace[] = [];
  for (const [name, state] of Object.entries(CITIES)) {
    if (text.includes(` ${name} `)) { out.push({ name, state, city: true }); text = text.replace(` ${name} `, " "); }
  }
  for (const [state, name] of Object.entries(STATES)) if (text.includes(` ${name} `)) out.push({ name, state, city: false });
  return out;
}

/** `served` = the account's targeted places and the client's recorded location, as written. Empty = not recorded. */
export function placeRefusal(term: string, served: readonly string[], services: readonly ConfirmedService[]): string | null {
  const own = services.map((s) => plain(s.name)).join("");
  const named = namedPlaces(term).filter((p) => !own.includes(` ${p.name} `));
  if (!named.length) return null;
  if (!served.length) return "it names a place, and where the client serves is not recorded";
  const parts = served.map((s) => s.split(",").map((x) => plain(x).trim()).filter(Boolean));
  const stateOf = (x: string) => STATES[x] ? x : Object.keys(STATES).find((k) => STATES[k] === x);
  const covered = (p: NamedPlace) => parts.some((e) => e[0] === "united states"
    || e[0] === p.name || (e.length > 0 && stateOf(e[0]!) === p.state && (e.length === 1 || e[1] === "united states"))
    // A recorded "Cincinnati, OH" serves a search naming Ohio.
    || (!p.city && e.some((x) => stateOf(x) === p.state)));
  return named.every(covered) ? null : "it names a place the client is not recorded as serving";
}

// ── Coverage ────────────────────────────────────────────────────────────────
export type Coverage = "confirmed_service" | "chosen_keyword" | "researched_under_service";

/** Words that say somebody is buying, and bring no new subject. */
export const COMMERCIAL_FILLER = new Set("sale sales buy price prices pricing cost costs quote quotes best near me".split(" "));

const OPPOSITES: [string, string][] = [["residential", "commercial"], ["new", "used"], ["inpatient", "outpatient"], ["adult", "child"], ["wholesale", "retail"], ["indoor", "outdoor"], ["sale", "rental"]];
const opposed = (term: string[], service: string[]) => OPPOSITES.some(([a, b]) =>
  [[a, b], [b, a]].some(([x, y]) => term.includes(x!) && service.includes(y!) && !service.includes(x!)));

export interface CoverEvidence {
  services: readonly ConfirmedService[] | null;
  seoTargets: readonly string[] | null;
  /** Fresh stored research only. Null or absent = unread, so it vouches for nothing. */
  research?: readonly ResearchKeyword[] | null;
  /** True or unknown keeps the literal test: no healthcare restriction is loosened. */
  healthcare: boolean | null;
}

export function addCoverage(term: string, e: CoverEvidence): Coverage | null {
  const literal = e.healthcare !== false;
  const text = literal ? serviceTokens(term).join(" ") : foldedText(term);
  if (!text) return null;
  if (e.seoTargets?.some((s) => (literal ? serviceTokens(s).join(" ") : foldedText(s)) === text)) return "chosen_keyword";
  if (!e.services) return null;
  if (serviceBlockVerdict(term, e.services)) return "confirmed_service";
  if (literal) return null;
  const words = text.split(" ");
  for (const s of e.services) {
    const need = foldedTokens(s.name).filter((t) => t.length >= 3);
    if (need.length && need.every((t) => words.includes(t))) return "confirmed_service";
  }
  // Research holds this very search as one people buy from, and it carries most of a service, its last word included.
  const researched = e.research?.some((r) => foldedText(r.keyword) === text && /^(commercial|transactional)$/i.test(r.intent ?? "") && (r.volume ?? 0) > 0);
  if (researched && e.services.some((s) => {
    const need = foldedTokens(s.name).filter((t) => t.length >= 3);
    const has = need.filter((t) => words.includes(t)).length;
    return has >= 2 && has >= need.length - 1 && words.includes(need[need.length - 1]!) && !opposed(words, need);
  })) return "researched_under_service";
  return null;
}

// ── Words nobody here has used ──────────────────────────────────────────────
/** Words that name no subject and no business. */
const PLAIN = new Set([...COMMERCIAL_FILLER, ...("company companies service services local nearby free estimate estimates consultation how what who where".split(" "))].map(fold));

/** True where the search holds a word none of the given texts holds: it may be a brand or a town nobody recorded. */
export function holdsUnknownWord(term: string, known: readonly string[]): boolean {
  const vocab = new Set(known.flatMap(foldedTokens));
  return foldedTokens(term).some((w) => !/^\d+$/.test(w) && !PLAIN.has(w) && !vocab.has(w));
}
