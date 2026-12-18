import "dotenv/config";

/**
 * Thin DataForSEO API client. Two surfaces we use:
 *   • SERP API (Google organic, live/advanced) — for keyword rank tracking.
 *   • AI Optimization API (LLM responses, live) — for AEO / AI-answer visibility.
 *
 * Auth is HTTP Basic with the API login + password (NOT the account email/pass).
 * Pay-as-you-go; the SERP standard queue is ~$0.60/1000 and LLM responses are
 * base + tokens per request. Credentials come from repo secrets:
 *   DATAFORSEO_LOGIN, DATAFORSEO_PASSWORD
 */

const BASE = "https://api.dataforseo.com/v3";

export interface DfsCreds {
  login: string;
  password: string;
}

export function credsFromEnv(): DfsCreds {
  const login = (process.env.DATAFORSEO_LOGIN || "").trim();
  const password = (process.env.DATAFORSEO_PASSWORD || "").trim();
  if (!login || !password) {
    throw new Error("Missing DATAFORSEO_LOGIN / DATAFORSEO_PASSWORD. Add them as repo secrets.");
  }
  return { login, password };
}

function authHeader(c: DfsCreds): string {
  return "Basic " + Buffer.from(`${c.login}:${c.password}`).toString("base64");
}

async function post<T = any>(creds: DfsCreds, path: string, body: unknown): Promise<T> {
  const res = await fetch(`${BASE}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: authHeader(creds) },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`DataForSEO ${path} HTTP ${res.status}: ${text.slice(0, 300)}`);
  }
  return (await res.json()) as T;
}

// ── SERP rank tracking ────────────────────────────────────────────────────

export interface SerpTask {
  keyword: string;
  /** DataForSEO location spec, e.g. "United States" or "Chicago,Illinois,United States". */
  locationName: string;
  /** e.g. "English" (DataForSEO language_name). */
  languageName?: string;
  device?: "desktop" | "mobile";
}

export interface SerpResult {
  keyword: string;
  /** 1-based absolute rank of the tracked domain, or null if not found in the pulled depth. */
  rank: number | null;
  /** Whether the SERP showed an AI Overview block (a signal the query is AEO-relevant). */
  aiOverview: boolean;
  error: string | null;
  /** The tracked site's own page, only where the result's address is not a Google redirect. Never a redirect link. */
  url?: string | null;
  /** How many items the provider returned. Zero is an empty answer, an error, never "not found". */
  itemsReturned?: number;
  /** The first page of organic results, read past redirect wrapping. */
  organic?: SerpOrganic[];
}
export interface SerpOrganic { position: number; url: string; domain: string; title: string | null }

/** Does an organic result's domain/url belong to the tracked domain? */
function domainMatches(target: string, itemDomain?: string, itemUrl?: string): boolean {
  const t = target.toLowerCase().replace(/^www\./, "");
  const d = (itemDomain || "").toLowerCase().replace(/^www\./, "");
  if (d && (d === t || d.endsWith(`.${t}`))) return true;
  try {
    if (itemUrl) {
      const host = new URL(itemUrl).hostname.toLowerCase().replace(/^www\./, "");
      return host === t || host.endsWith(`.${t}`);
    }
  } catch {
    /* ignore malformed url */
  }
  return false;
}

/**
 * From mid-October 2026 the provider lists organic results with `url` = "https://google.com/goto?url=<opaque>" and
 * `domain` = "google.com"; the real site is only in `breadcrumb`. Matching on `domain`/`url` alone read every check as "not found".
 */
const bareHost = (c: string): string => c.replace(/^https?:\/\//i, "").replace(/^www\./i, "").split(/[\/\s\u203a?#]/)[0]!.toLowerCase();
const isGoogleWrap = (u: unknown): boolean => /^(https?:\/\/)?(www\.)?google\.[a-z.]+\/(goto|url)\b/i.test(String(u ?? ""));

/** The site an organic result belongs to, read past a Google redirect wrapper. Empty where no field names a site. */
export function organicHost(it: any): string {
  const direct = it?.url && !isGoogleWrap(it.url) ? bareHost(String(it.url)) : "";
  if (direct && /\./.test(direct)) return direct;
  const cands = [it?.domain, it?.breadcrumb, it?.website_name, it?.cache_url].map((x: any) => String(x ?? "")).filter(Boolean);
  return cands.map(bareHost).find((h) => /\./.test(h) && h !== "google.com") ?? "";
}

/** The first organic results with the site each really belongs to. Results naming no site are left out. */
export function topOrganic(items: readonly any[], kept = 10): SerpOrganic[] {
  const out: SerpOrganic[] = [];
  for (const it of items) {
    if (it?.type !== "organic") continue;
    const position = typeof it.rank_absolute === "number" ? it.rank_absolute : (typeof it.rank_group === "number" ? it.rank_group : null);
    const domain = organicHost(it);
    if (position == null || !domain) continue;
    const url = it.url && !isGoogleWrap(it.url) ? String(it.url) : `https://${domain}/`;
    const title = typeof it.title === "string" ? it.title.replace(/\s+/g, " ").trim().slice(0, 200) || null : null;
    out.push({ position, url, domain, title });
    if (out.length >= kept) break;
  }
  return out;
}

/** Run `fn` over `items` with at most `limit` in flight at once. */
async function mapWithConcurrency<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i] as T);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

/**
 * A failure worth asking again: the provider's own server trouble (5xxxx), its rate limit (40202, 429) or a dropped connection.
 * A rejected place, a bad login and a balance problem are not: asking again changes nothing and spends units.
 */
export function isTransientDfs(statusCode: number | null | undefined, message: string | null | undefined): boolean {
  if (typeof statusCode === "number" && (statusCode === 40202 || (statusCode >= 50000 && statusCode < 60000))) return true;
  return /\b(429|50[0-9]|timeout|timed out|econnreset|etimedout|socket|fetch failed|rate limit)\b/i.test(String(message ?? ""));
}
const TRANSIENT_TRIES = 3;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Look up organic rank for one keyword at a time — the live/advanced endpoint
 * only processes a SINGLE task per call despite accepting an array (multi-task
 * batching is a standard-queue/task_post feature, not live). Sending N tasks in
 * one call silently resolves only tasks[0]; every other keyword comes back with
 * a non-20000 status and rank: null, which then renders in the client report as
 * "Not ranked" for keywords we never actually checked. Run with bounded
 * concurrency instead (DataForSEO allows 2,000 calls/min, so even 100 keywords
 * is nothing). `domain` is the tracked domain (bare host). Depth 100 = first
 * ten pages.
 */
const US_STATES: Record<string, string> = {
  AL: "Alabama", AK: "Alaska", AZ: "Arizona", AR: "Arkansas", CA: "California", CO: "Colorado", CT: "Connecticut", DE: "Delaware",
  FL: "Florida", GA: "Georgia", HI: "Hawaii", ID: "Idaho", IL: "Illinois", IN: "Indiana", IA: "Iowa", KS: "Kansas", KY: "Kentucky",
  LA: "Louisiana", ME: "Maine", MD: "Maryland", MA: "Massachusetts", MI: "Michigan", MN: "Minnesota", MS: "Mississippi", MO: "Missouri",
  MT: "Montana", NE: "Nebraska", NV: "Nevada", NH: "New Hampshire", NJ: "New Jersey", NM: "New Mexico", NY: "New York",
  NC: "North Carolina", ND: "North Dakota", OH: "Ohio", OK: "Oklahoma", OR: "Oregon", PA: "Pennsylvania", RI: "Rhode Island",
  SC: "South Carolina", SD: "South Dakota", TN: "Tennessee", TX: "Texas", UT: "Utah", VT: "Vermont", VA: "Virginia",
  WA: "Washington", WV: "West Virginia", WI: "Wisconsin", WY: "Wyoming", DC: "District of Columbia",
};
const STATE_NAMES = new Set(Object.values(US_STATES).map((n) => n.toLowerCase()));

/**
 * The provider takes a location only in its exact form: "City,State,United States" (no spaces after commas, state spelled out),
 * "State,United States" or "United States". Our keyword sheets carry "Cincinnati, OH". Convert what can be read; anything else
 * becomes "United States" so an invalid name is never sent (a rejected name fails the whole check for that keyword).
 */
export function providerLocationName(raw: string | null | undefined): string {
  const parts = String(raw ?? "").split(",").map((x) => x.trim()).filter(Boolean);
  if (!parts.length) return "United States";
  const last = parts[parts.length - 1]!.toLowerCase();
  const country = ["united states", "usa", "us", "u.s."].includes(last);
  const body = country ? parts.slice(0, -1) : parts;
  if (!body.length) return "United States";
  const st = (x: string): string | null => {
    const up = x.toUpperCase().replace(/\./g, "");
    if (US_STATES[up]) return US_STATES[up]!;
    return STATE_NAMES.has(x.toLowerCase()) ? Object.values(US_STATES).find((n) => n.toLowerCase() === x.toLowerCase())! : null;
  };
  if (body.length === 1) { const s = st(body[0]!); return s ? `${s},United States` : "United States"; }
  if (body.length === 2) { const s = st(body[1]!); return s ? `${body[0]},${s},United States` : "United States"; }
  const s = st(body[1]!);
  if (body.length === 3 && s) return `${body[0]},${s},United States`;
  return "United States";
}

export async function serpRanks(
  creds: DfsCreds,
  domain: string,
  tasks: SerpTask[],
): Promise<SerpResult[]> {
  if (!tasks.length) return [];
  return mapWithConcurrency(tasks, 8, async (t): Promise<SerpResult> => {
    try {
      let resp: any = null;
      let rt: any = null;
      for (let attempt = 1; attempt <= TRANSIENT_TRIES; attempt++) {
        try {
          resp = await post(creds, "/serp/google/organic/live/advanced", [{
            keyword: t.keyword,
            location_name: providerLocationName(t.locationName),
            language_name: t.languageName || "English",
            device: t.device || "desktop",
            depth: 100,
          }]);
        } catch (e) {
          if (attempt < TRANSIENT_TRIES && isTransientDfs(null, e instanceof Error ? e.message : String(e))) { await sleep(1500 * attempt); continue; }
          throw e;
        }
        rt = Array.isArray(resp?.tasks) ? resp.tasks[0] : null;
        if (rt && rt.status_code !== 20000 && attempt < TRANSIENT_TRIES && isTransientDfs(rt.status_code, rt.status_message)) { await sleep(1500 * attempt); continue; }
        break;
      }
      if (!rt || rt.status_code !== 20000) {
        return { keyword: t.keyword, rank: null, aiOverview: false, error: rt?.status_message || "no task result" };
      }
      const result = Array.isArray(rt.result) ? rt.result[0] : null;
      const items: any[] = Array.isArray(result?.items) ? result.items : [];
      let rank: number | null = null;
      let aiOverview = false;
      let rankingUrl: string | null = null;
      for (const it of items) {
        if (it?.type === "ai_overview") aiOverview = true;
        if (it?.type === "organic" && rank == null && domainMatches(domain, organicHost(it), it?.url && !isGoogleWrap(it.url) ? it.url : undefined)) {
          rank = typeof it.rank_absolute === "number" ? it.rank_absolute : (typeof it.rank_group === "number" ? it.rank_group : null);
          if (it.url && !isGoogleWrap(it.url)) rankingUrl = String(it.url);
        }
      }
      if (items.length === 0) return { keyword: t.keyword, rank: null, aiOverview: false, error: "empty answer from the provider (no results for this search)", itemsReturned: 0 };
      return { keyword: t.keyword, rank, aiOverview, error: null, url: rankingUrl, itemsReturned: items.length, organic: topOrganic(items) };
    } catch (e) {
      return { keyword: t.keyword, rank: null, aiOverview: false, error: e instanceof Error ? e.message : String(e) };
    }
  });
}

// ── AEO / AI-answer visibility ───────────────────────────────────────────

/** DataForSEO AI Optimization providers we query, mapped to their path segment. */
export const AEO_PROVIDERS: Record<string, string> = {
  chatgpt: "chat_gpt",
  gemini: "gemini",
  perplexity: "perplexity",
};

/**
 * model_name is required by the llm_responses/live endpoint — DataForSEO
 * resolves a family name (e.g. "gpt-4.1-mini") to its latest version, so
 * these don't need updating every time a provider ships a new snapshot.
 * Overridable per provider via env var in case DataForSEO retires one.
 */
const AEO_MODEL_NAME: Record<string, string> = {
  chatgpt: process.env.AEO_MODEL_CHATGPT || "gpt-4.1-mini",
  gemini: process.env.AEO_MODEL_GEMINI || "gemini-2.5-pro",
  perplexity: process.env.AEO_MODEL_PERPLEXITY || "sonar",
};

export interface AeoResult {
  prompt: string;
  provider: string;
  /** Brand name appeared anywhere in the answer text. */
  mentioned: boolean;
  /** The tracked domain was cited (link/annotation) in the answer. */
  cited: boolean;
  /** First address on the client's own site the answer cited, cut to its path. Null when none. */
  citedUrl?: string | null;
  error: string | null;
}

/** Pull raw answer text + any citation urls from an LLM-responses result item. */
function extractAnswer(result: any): { text: string; urls: string[] } {
  const items: any[] = Array.isArray(result?.items) ? result.items : [];
  let text = "";
  const urls: string[] = [];
  for (const it of items) {
    if (typeof it?.text === "string") text += " " + it.text;
    if (typeof it?.content === "string") text += " " + it.content;
    // Annotations / citations carry source urls under a few possible shapes.
    for (const key of ["annotations", "citations", "sources", "references"]) {
      const arr = it?.[key];
      if (Array.isArray(arr)) {
        for (const a of arr) {
          const u = a?.url || a?.link || a?.source || (typeof a === "string" ? a : null);
          if (typeof u === "string") urls.push(u);
        }
      }
    }
  }
  return { text: text.trim(), urls };
}

function pathOf(url: string): string | null {
  try { const u = new URL(url); return (u.pathname + u.search).slice(0, 300) || "/"; } catch { return null; }
}

function hostMatches(target: string, url: string): boolean {
  const t = target.toLowerCase().replace(/^www\./, "");
  try {
    const host = new URL(url).hostname.toLowerCase().replace(/^www\./, "");
    return host === t || host.endsWith(`.${t}`);
  } catch {
    return url.toLowerCase().includes(t);
  }
}

/**
 * Ask one provider a single prompt and detect whether the brand is mentioned /
 * the domain cited. Errors are captured per-call, never thrown, so one bad
 * provider doesn't sink the whole run.
 */
export async function aeoCheck(
  creds: DfsCreds,
  provider: string,
  prompt: string,
  brand: string,
  domain: string | null,
): Promise<AeoResult> {
  const seg = AEO_PROVIDERS[provider] || provider;
  try {
    const payload = [{ user_prompt: prompt, model_name: AEO_MODEL_NAME[provider] || AEO_MODEL_NAME.chatgpt, web_search: true }];
    const resp = await post(creds, `/ai_optimization/${seg}/llm_responses/live`, payload);
    const rt = Array.isArray(resp?.tasks) ? resp.tasks[0] : null;
    if (!rt || rt.status_code !== 20000) {
      return { prompt, provider, mentioned: false, cited: false, error: rt?.status_message || "no task result" };
    }
    const result = Array.isArray(rt.result) ? rt.result[0] : null;
    const { text, urls } = extractAnswer(result);
    const mentioned = brand.trim().length > 0 && text.toLowerCase().includes(brand.trim().toLowerCase());
    const citedHit = domain ? urls.find((u) => hostMatches(domain, u)) : undefined;
    const cited = Boolean(citedHit);
    return { prompt, provider, mentioned, cited, citedUrl: citedHit ? pathOf(citedHit) : null, error: null };
  } catch (e) {
    return { prompt, provider, mentioned: false, cited: false, error: e instanceof Error ? e.message : String(e) };
  }
}

// ── Keyword research (DataForSEO Labs) ──────────────────────────────────────

/** Main search intent, normalized to the four buckets the app understands. */
export type SearchIntent = "informational" | "commercial" | "transactional" | "navigational";

/**
 * A single keyword idea, matching the exact shape the app expects inside a
 * research_requests.result_json array. Every field is defensively nullable —
 * DataForSEO may omit any of the underlying sub-objects.
 */
export interface KeywordIdea {
  keyword: string;
  volume: number | null;
  cpc: number | null;
  competition: number | null;
  /** SEO keyword difficulty, 0–100 (KD). */
  difficulty: number | null;
  intent: SearchIntent | null;
  /** SERP feature / item types present, e.g. ["local_pack","people_also_ask"]. */
  serpFeatures: string[] | null;
}

/** Coerce a value to a finite number or null. */
function num(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

/** Normalize DataForSEO's main_intent string to one of our four buckets, else null. */
function normIntent(v: unknown): SearchIntent | null {
  if (typeof v !== "string") return null;
  const s = v.trim().toLowerCase();
  if (s === "informational" || s === "commercial" || s === "transactional" || s === "navigational") return s;
  return null;
}

/** Pull a clean string[] of SERP feature/item types, or null when absent. */
function serpTypes(v: unknown): string[] | null {
  if (!Array.isArray(v)) return null;
  const out = v.filter((x): x is string => typeof x === "string" && x.trim().length > 0);
  return out.length ? out : null;
}

/**
 * Map one Labs item (keyword_ideas / ranked_keywords share the same nested
 * sub-objects, sometimes under `keyword_data`) to the full KeywordIdea contract.
 */
function toKeywordIdea(it: any): KeywordIdea {
  const kd = it?.keyword_data ?? it ?? {};
  const info = kd?.keyword_info ?? {};
  const props = kd?.keyword_properties ?? {};
  const intentInfo = kd?.search_intent_info ?? {};
  const serpInfo = kd?.serp_info ?? {};
  return {
    keyword: kd?.keyword ?? it?.keyword ?? "",
    volume: num(info.search_volume),
    cpc: num(info.cpc),
    competition: num(info.competition),
    difficulty: num(props.keyword_difficulty),
    intent: normIntent(intentInfo.main_intent),
    serpFeatures: serpTypes(serpInfo.serp_item_types),
  };
}

/**
 * Keyword ideas for a seed term — the SEMrush "keyword magic" replacement.
 * Uses DataForSEO Labs keyword_ideas (Google). Returns related keywords with
 * monthly search volume, CPC, competition (0–1), keyword difficulty, main
 * search intent, and the SERP features present — sorted by volume desc.
 *
 * Endpoint: POST /v3/dataforseo_labs/google/keyword_ideas/live
 */
export async function keywordResearch(
  creds: DfsCreds,
  seed: string,
  locationName = "United States",
  languageName = "English",
  limit = 100,
): Promise<KeywordIdea[]> {
  const payload = [{ keywords: [seed], location_name: locationName, language_name: languageName, limit, order_by: ["keyword_info.search_volume,desc"] }];
  const resp = await post(creds, "/dataforseo_labs/google/keyword_ideas/live", payload);
  const rt = Array.isArray(resp?.tasks) ? resp.tasks[0] : null;
  if (!rt || rt.status_code !== 20000) throw new Error(rt?.status_message || "DataForSEO returned no result");
  const result = Array.isArray(rt.result) ? rt.result[0] : null;
  const items: any[] = Array.isArray(result?.items) ? result.items : [];
  return items.map(toKeywordIdea).filter((k) => k.keyword);
}

/** One keyword a domain already ranks for — powers the "current rankings" view. */
export interface RankedKeyword {
  keyword: string;
  /** Absolute SERP rank (ranked_serp_element.rank_absolute), or null. */
  rank: number | null;
  volume: number | null;
  difficulty: number | null;
  intent: SearchIntent | null;
  /** The ranking URL on the target domain, or null. */
  url: string | null;
}

/**
 * Keywords a domain already ranks for, with each keyword's live SERP position.
 * Uses DataForSEO Labs ranked_keywords (Google). Sorted by search volume desc.
 *
 * Endpoint: POST /v3/dataforseo_labs/google/ranked_keywords/live
 */
export async function rankedKeywords(
  creds: DfsCreds,
  domain: string,
  locationName = "United States",
  languageName = "English",
  limit = 100,
): Promise<RankedKeyword[]> {
  const target = domain.trim().replace(/^https?:\/\//, "").replace(/\/.*$/, "").replace(/^www\./, "");
  const payload = [{ target, location_name: locationName, language_name: languageName, limit, order_by: ["keyword_data.keyword_info.search_volume,desc"] }];
  const resp = await post(creds, "/dataforseo_labs/google/ranked_keywords/live", payload);
  const rt = Array.isArray(resp?.tasks) ? resp.tasks[0] : null;
  if (!rt || rt.status_code !== 20000) throw new Error(rt?.status_message || "DataForSEO returned no result");
  const result = Array.isArray(rt.result) ? rt.result[0] : null;
  const items: any[] = Array.isArray(result?.items) ? result.items : [];
  return items.map((it) => {
    const base = toKeywordIdea(it);
    const rse = it?.ranked_serp_element ?? {};
    const serpItem = rse?.serp_item ?? {};
    return {
      keyword: base.keyword,
      rank: num(serpItem.rank_absolute) ?? num(rse.rank_absolute),
      volume: base.volume,
      difficulty: base.difficulty,
      intent: base.intent,
      url: typeof serpItem.url === "string" ? serpItem.url : null,
    } as RankedKeyword;
  }).filter((k) => k.keyword);
}

/** A gap keyword: one a competitor ranks for that the client does not. */
export interface GapKeyword extends KeywordIdea {
  /** The competitor's absolute SERP position for this keyword. */
  competitorRank: number | null;
}

/** Bare, lowercased keyword for set membership (so "Foo Bar" == "foo  bar"). */
function normKw(s: string): string {
  return s.toLowerCase().replace(/\s+/g, " ").trim();
}

/**
 * Competitor keyword gap: keywords the competitor domain ranks for (top of the
 * SERP) that the CLIENT domain does not rank for at all. This is the "are we
 * even targeting the right terms?" tool — it surfaces demand the client is
 * missing rather than mirroring whatever they happen to rank for today.
 *
 * Two Labs ranked_keywords pulls (competitor + client), diffed in memory. The
 * competitor rows come back as full KeywordIdea (volume/cpc/difficulty/intent)
 * plus the competitor's position, sorted by search volume desc.
 *
 * Endpoint: POST /v3/dataforseo_labs/google/ranked_keywords/live (×2)
 */
export async function keywordGap(
  creds: DfsCreds,
  clientDomain: string,
  competitorDomain: string,
  locationName = "United States",
  languageName = "English",
  competitorTopN = 50,
  limit = 150,
): Promise<GapKeyword[]> {
  const clean = (d: string) => d.trim().replace(/^https?:\/\//, "").replace(/\/.*$/, "").replace(/^www\./, "");
  const client = clean(clientDomain);
  const competitor = clean(competitorDomain);

  async function ranked(target: string, take: number): Promise<any[]> {
    const payload = [{ target, location_name: locationName, language_name: languageName, limit: take, order_by: ["keyword_data.keyword_info.search_volume,desc"] }];
    const resp = await post(creds, "/dataforseo_labs/google/ranked_keywords/live", payload);
    const rt = Array.isArray(resp?.tasks) ? resp.tasks[0] : null;
    if (!rt || rt.status_code !== 20000) throw new Error(rt?.status_message || "DataForSEO returned no ranked keywords");
    const result = Array.isArray(rt.result) ? rt.result[0] : null;
    return Array.isArray(result?.items) ? result.items : [];
  }

  // Pull the client's footprint wide so the "does the client rank?" test is
  // fair, and the competitor's top terms as the candidate pool.
  const [competitorItems, clientItems] = await Promise.all([
    ranked(competitor, 700),
    ranked(client, 1000),
  ]);

  const clientKws = new Set(clientItems.map((it) => normKw(toKeywordIdea(it).keyword)).filter(Boolean));

  const gaps: GapKeyword[] = [];
  for (const it of competitorItems) {
    const idea = toKeywordIdea(it);
    if (!idea.keyword) continue;
    if (clientKws.has(normKw(idea.keyword))) continue; // client already ranks — not a gap
    const rse = it?.ranked_serp_element ?? {};
    const serpItem = rse?.serp_item ?? {};
    const rank = num(serpItem.rank_absolute) ?? num(rse.rank_absolute);
    if (rank != null && rank > competitorTopN) continue; // only real competitor wins
    gaps.push({ ...idea, competitorRank: rank });
  }
  // Sort by search volume desc (the app re-sorts by Opportunity by default).
  gaps.sort((a, b) => (b.volume ?? 0) - (a.volume ?? 0));
  return gaps.slice(0, limit);
}

/**
 * Exact-phrase keyword metrics — search volume, CPC, competition (Keywords
 * Data API) merged with keyword difficulty (Labs bulk_keyword_difficulty).
 *
 * This is deliberately NOT keywordResearch(). That endpoint expands a seed
 * topically (Google's "related ideas"), so a location-qualified seed like
 * "property management cincinnati" comes back full of nationally-popular,
 * geography-blind noise ("rental cars", "porta potty rental") with the local
 * intent stripped out. Use this instead whenever the caller already has the
 * exact phrases to check — a curated list, a client's existing sheet, a
 * competitor's ranked terms — and wants real volume/difficulty for THOSE
 * phrases, not Google's idea of a related topic.
 *
 * Endpoints: POST /v3/keywords_data/google_ads/search_volume/live
 *            POST /v3/dataforseo_labs/google/bulk_keyword_difficulty/live
 * Both accept up to 1000 keywords per call; intent/serpFeatures are not
 * returned by either endpoint and come back null (honest gap, not guessed).
 */
export async function bulkKeywordMetrics(
  creds: DfsCreds,
  keywords: string[],
  locationName = "United States",
  languageName = "English",
): Promise<KeywordIdea[]> {
  const list = [...new Set(keywords.map((k) => k.trim()).filter(Boolean))];
  if (!list.length) return [];

  const [volResp, kdResp] = await Promise.all([
    post(creds, "/keywords_data/google_ads/search_volume/live", [
      { keywords: list, location_name: locationName, language_name: languageName },
    ]),
    post(creds, "/dataforseo_labs/google/bulk_keyword_difficulty/live", [
      { keywords: list, location_name: locationName, language_name: languageName },
    ]),
  ]);

  const volTask = Array.isArray(volResp?.tasks) ? volResp.tasks[0] : null;
  if (!volTask || volTask.status_code !== 20000) {
    throw new Error(volTask?.status_message || "DataForSEO returned no search volume result");
  }
  const volItems: any[] = Array.isArray(volTask.result) ? volTask.result : [];

  const kdTask = Array.isArray(kdResp?.tasks) ? kdResp.tasks[0] : null;
  const kdResult = kdTask?.status_code === 20000 && Array.isArray(kdTask.result) ? kdTask.result[0] : null;
  const kdItems: any[] = Array.isArray(kdResult?.items) ? kdResult.items : [];
  const kdByKeyword = new Map<string, number | null>(kdItems.map((it) => [normKw(it?.keyword ?? ""), num(it?.keyword_difficulty)]));

  return volItems
    .filter((it) => it && typeof it.keyword === "string")
    .map((it) => ({
      keyword: it.keyword,
      volume: num(it.search_volume),
      cpc: num(it.cpc),
      competition: num(it.competition),
      difficulty: kdByKeyword.get(normKw(it.keyword)) ?? null,
      intent: null,
      serpFeatures: null,
    }));
}

// ── In-client keyword discovery (kind='discovery') ──────────────────────────

/** Inputs stored by the app in research_requests.params_json. */
export interface DiscoveryParams {
  seeds: string[];
  competitor: string | null;
  limit: number;
}

/** One result row — matches the app's DiscoveryKeyword type. */
export interface DiscoveryKeyword extends KeywordIdea {
  clientRank: number | null;
  competitorRank: number | null;
  sources: Array<"seed" | "gap">;
}

export interface DiscoveryResult {
  rows: DiscoveryKeyword[];
  /** Sum of every task's `cost` as returned by DataForSEO (USD). */
  costUsd: number;
  /** Non-fatal problems (e.g. the competitor pull failed) — surfaced in the log. */
  warnings: string[];
}

/** DataForSEO reports what each task cost in the response; read it defensively. */
function taskCost(resp: any): number {
  const t = Array.isArray(resp?.tasks) ? resp.tasks[0] : null;
  const c = typeof t?.cost === "number" ? t.cost : typeof resp?.cost === "number" ? resp.cost : 0;
  return Number.isFinite(c) ? c : 0;
}

/**
 * The SEO tab's "Keyword research" run. Three Labs calls at most:
 *   1. keyword_ideas for ALL seeds in one task (the endpoint accepts up to 200
 *      seed keywords) → volume / CPC / KD / intent / SERP features.
 *   2. ranked_keywords for the client domain (up to 1000) → each idea's
 *      "you rank #N today", and the set a gap is diffed against.
 *   3. ranked_keywords for the competitor (top 700 by volume) when given →
 *      rows the competitor wins (top 50) that the client doesn't rank for,
 *      merged in and tagged "gap".
 * Rows are deduped by keyword; the app sorts by Opportunity. Cost is the sum
 * of what DataForSEO says each task cost, so the UI can show estimate vs
 * actual. The client/competitor pulls are best-effort: if one fails the run
 * still returns the ideas, with the failure recorded in `warnings`.
 *
 * Endpoints: POST /v3/dataforseo_labs/google/keyword_ideas/live
 *            POST /v3/dataforseo_labs/google/ranked_keywords/live (×0–2)
 */
export async function keywordDiscovery(
  creds: DfsCreds,
  params: DiscoveryParams,
  clientDomain: string | null,
  locationName = "United States",
  languageName = "English",
): Promise<DiscoveryResult> {
  const seeds = [...new Set(params.seeds.map((s) => s.trim().replace(/\s+/g, " ")).filter(Boolean))].slice(0, 200);
  if (!seeds.length) throw new Error("no seed keywords");
  const limit = Math.max(1, Math.min(1000, Math.round(params.limit || 200)));
  const clean = (d: string) => d.trim().replace(/^https?:\/\//, "").replace(/\/.*$/, "").replace(/^www\./, "");
  const client = clientDomain ? clean(clientDomain) : null;
  const competitor = params.competitor ? clean(params.competitor) : null;
  let costUsd = 0;
  const warnings: string[] = [];

  async function ranked(target: string, take: number): Promise<any[]> {
    const payload = [{ target, location_name: locationName, language_name: languageName, limit: take, order_by: ["keyword_data.keyword_info.search_volume,desc"] }];
    const resp = await post(creds, "/dataforseo_labs/google/ranked_keywords/live", payload);
    costUsd += taskCost(resp);
    const rt = Array.isArray(resp?.tasks) ? resp.tasks[0] : null;
    if (!rt || rt.status_code !== 20000) throw new Error(rt?.status_message || "DataForSEO returned no ranked keywords");
    const result = Array.isArray(rt.result) ? rt.result[0] : null;
    return Array.isArray(result?.items) ? result.items : [];
  }
  const rankOf = (it: any): number | null => {
    const rse = it?.ranked_serp_element ?? {};
    const serpItem = rse?.serp_item ?? {};
    return num(serpItem.rank_absolute) ?? num(rse.rank_absolute);
  };

  // 1. Ideas — the one call that must succeed.
  const ideasResp = await post(creds, "/dataforseo_labs/google/keyword_ideas/live", [
    { keywords: seeds, location_name: locationName, language_name: languageName, limit, order_by: ["keyword_info.search_volume,desc"] },
  ]);
  costUsd += taskCost(ideasResp);
  const ideasTask = Array.isArray(ideasResp?.tasks) ? ideasResp.tasks[0] : null;
  if (!ideasTask || ideasTask.status_code !== 20000) throw new Error(ideasTask?.status_message || "DataForSEO returned no result");
  const ideasResult = Array.isArray(ideasTask.result) ? ideasTask.result[0] : null;
  const ideaItems: any[] = Array.isArray(ideasResult?.items) ? ideasResult.items : [];

  const rows = new Map<string, DiscoveryKeyword>();
  for (const it of ideaItems) {
    const idea = toKeywordIdea(it);
    if (!idea.keyword) continue;
    const key = normKw(idea.keyword);
    if (rows.has(key)) continue;
    rows.set(key, { ...idea, clientRank: null, competitorRank: null, sources: ["seed"] });
  }

  // 2. Client's own footprint (best-effort).
  const clientRank = new Map<string, number | null>();
  if (client) {
    try {
      for (const it of await ranked(client, 1000)) {
        const kw = normKw(toKeywordIdea(it).keyword);
        if (kw && !clientRank.has(kw)) clientRank.set(kw, rankOf(it));
      }
      for (const [key, row] of rows) if (clientRank.has(key)) row.clientRank = clientRank.get(key) ?? null;
    } catch (e) {
      warnings.push(`client rankings (${client}): ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  // 3. Competitor gap (best-effort, only meaningful with a client footprint).
  if (competitor && client) {
    try {
      for (const it of await ranked(competitor, 700)) {
        const idea = toKeywordIdea(it);
        if (!idea.keyword) continue;
        const key = normKw(idea.keyword);
        const compRank = rankOf(it);
        if (compRank != null && compRank > 50) continue;      // only real competitor wins
        if (clientRank.has(key)) continue;                     // client already ranks — not a gap
        const existing = rows.get(key);
        if (existing) {
          existing.competitorRank = compRank;
          if (!existing.sources.includes("gap")) existing.sources.push("gap");
        } else {
          rows.set(key, { ...idea, clientRank: null, competitorRank: compRank, sources: ["gap"] });
        }
      }
    } catch (e) {
      warnings.push(`competitor rankings (${competitor}): ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  const out = [...rows.values()].sort((a, b) => (b.volume ?? 0) - (a.volume ?? 0));
  return { rows: out, costUsd: Math.round(costUsd * 10000) / 10000, warnings };
}

// ── Domain authority / backlinks (Backlinks + Labs) ─────────────────────────

/** Aggregate authority signals for a domain — the SEMrush overview replacement. */
export interface DomainAuthority {
  /** Domain rank / authority score, 0–1000 (DataForSEO's backlink `rank`). */
  authorityScore: number | null;
  backlinks: number | null;
  referringDomains: number | null;
  /** Estimated monthly organic traffic (Labs organic `etv`). */
  organicTraffic: number | null;
  /** Number of organic keywords the domain ranks for. */
  keywordCount: number | null;
}

/**
 * Backlink summary for a domain: authority `rank`, total backlinks, and
 * referring domains. Endpoint: POST /v3/backlinks/summary/live
 */
export async function backlinksSummary(
  creds: DfsCreds,
  domain: string,
): Promise<{ authorityScore: number | null; backlinks: number | null; referringDomains: number | null }> {
  const target = domain.trim().replace(/^https?:\/\//, "").replace(/\/.*$/, "").replace(/^www\./, "");
  const payload = [{ target, internal_list_limit: 10, backlinks_status_type: "live" }];
  const resp = await post(creds, "/backlinks/summary/live", payload);
  const rt = Array.isArray(resp?.tasks) ? resp.tasks[0] : null;
  if (!rt || rt.status_code !== 20000) throw new Error(rt?.status_message || "DataForSEO returned no backlink summary");
  const r = Array.isArray(rt.result) ? rt.result[0] : null;
  return {
    authorityScore: num(r?.rank),
    backlinks: num(r?.backlinks),
    referringDomains: num(r?.referring_domains),
  };
}

/**
 * Organic traffic + keyword-count estimate for a domain.
 * Endpoint: POST /v3/dataforseo_labs/google/domain_rank_overview/live
 */
export async function domainRankOverview(
  creds: DfsCreds,
  domain: string,
  locationName = "United States",
  languageName = "English",
): Promise<{ organicTraffic: number | null; keywordCount: number | null }> {
  const target = domain.trim().replace(/^https?:\/\//, "").replace(/\/.*$/, "").replace(/^www\./, "");
  const payload = [{ target, location_name: locationName, language_name: languageName }];
  const resp = await post(creds, "/dataforseo_labs/google/domain_rank_overview/live", payload);
  const rt = Array.isArray(resp?.tasks) ? resp.tasks[0] : null;
  if (!rt || rt.status_code !== 20000) throw new Error(rt?.status_message || "DataForSEO returned no domain overview");
  const result = Array.isArray(rt.result) ? rt.result[0] : null;
  const item = Array.isArray(result?.items) ? result.items[0] : null;
  const organic = item?.metrics?.organic ?? {};
  return {
    organicTraffic: num(organic.etv),
    keywordCount: num(organic.count),
  };
}

/** Convenience: pull the full DomainAuthority bundle in one call. */
export async function domainAuthority(
  creds: DfsCreds,
  domain: string,
  locationName = "United States",
  languageName = "English",
): Promise<DomainAuthority> {
  const [bl, ov] = await Promise.all([
    backlinksSummary(creds, domain),
    domainRankOverview(creds, domain, locationName, languageName),
  ]);
  return { ...bl, organicTraffic: ov.organicTraffic, keywordCount: ov.keywordCount };
}
