/**
 * Microsoft Clarity's data export, one day at a time, per page.
 *
 * The export API is small on purpose: one call returns a day of aggregates for a
 * project with the page address as a dimension, it reaches back three days, and it
 * allows ten calls a day per project. So this reads FIVE calls a run per client (at
 * most two runs a day) and the history exists only because a row is kept for each day (`seo_clarity_days`).
 * The sessions, the share of sessions with rapid repeated clicks, with clicks that
 * did nothing and with a quick return to the previous page, the average scroll
 * depth and the active time are kept per page. COUNTS AND SHARES ONLY: the export
 * has no recording, no visitor and no element, and this stores none.
 *
 * THE RESPONSE SHAPES HERE HAVE NOT BEEN RUN AGAINST A LIVE PROJECT. The names of
 * the metrics and of the fields inside them are written from the export
 * documentation and read DEFENSIVELY: a metric or field that is not there is null,
 * never a nought, and a page the traffic metric does not list is not written. The
 * guard drives the parser with variants of the shape. The URL dimension's key is
 * looked up case-insensitively because the documentation spells it two ways.
 *
 * The export token is a secret of this repository (the `CLARITY_TOKENS_JSON` secret,
 * keyed by client slug). The dashboard app never holds it, never receives it and
 * records only the project id, which is what builds the link to Clarity's own
 * heatmaps.
 */
import { HttpError, getJson } from "./http.js";
import { isRealPath, normPath } from "./paths.js";
import type { ClarityAccountOut, ClarityDayOut, ClarityFigures, ClaritySegmentOut, FetchLike } from "./types.js";

export const CLARITY_URL = "https://www.clarity.ms/export-data/api/v1/project-live-insights";
export const CLARITY_ROW_LIMIT = 1000;

/** A second read inside this long is refused: the export allows ten calls a day per project. */
export const SKIP_WITHIN_MS = 20 * 3_600_000;

/** True where the last read for an account was good and recent enough that reading again would spend the daily budget. */
export function recentlyRead(last: { ranAt: Date | string; status: string } | undefined, now: Date): boolean {
  if (!last || (last.status !== "ok" && last.status !== "capped")) return false;
  return now.getTime() - new Date(last.ranAt).getTime() < SKIP_WITHIN_MS;
}

/** The seven calls one run makes per client: 7 of the 10 the export allows a project a day, so one full run a day fits (SKIP_WITHIN_MS is 20h). */
export const CLARITY_CALLS = [
  { key: "url", dims: ["URL"] },
  { key: "url_device", dims: ["URL", "Device"] },
  { key: "url_channel", dims: ["URL", "Channel"] },
  { key: "url_campaign", dims: ["URL", "Campaign"] },
  { key: "total", dims: [] },
  { key: "device", dims: ["Device"] },
  { key: "channel", dims: ["Channel"] },
] as const satisfies ReadonlyArray<{ key: string; dims: readonly string[] }>;
export type ClarityCallKey = (typeof CLARITY_CALLS)[number]["key"];
export const CLARITY_DAILY_CALL_CAP = 10;

export function clarityUrlFor(dims: readonly string[] = ["URL"]): string {
  return `${CLARITY_URL}?numOfDays=1${dims.map((d, i) => `&dimension${i + 1}=${d}`).join("")}`;
}

type Info = Record<string, unknown>;
interface Metric { metricName?: string; information?: Info[] }

const find = (o: Info, ...names: string[]): unknown => {
  const keys = Object.keys(o);
  for (const n of names) {
    const hit = keys.find((k) => k.toLowerCase() === n.toLowerCase());
    if (hit !== undefined) return o[hit];
  }
  return undefined;
};
const num = (v: unknown): number | null => {
  if (v == null || v === "") return null;
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : null;
};
const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);
const urlOf = (o: Info): string | null => str(find(o, "url"));
/** Metric names match ignoring case, spaces and punctuation: "Rage Click Count" is "RageClickCount". */
const squash = (s: unknown) => String(s ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
const metricNamed = (all: Metric[], name: string): Info[] =>
  all.find((m) => squash(m.metricName) === squash(name))?.information ?? [];
const asMetrics = (json: unknown): Metric[] => (Array.isArray(json) ? (json as Metric[]) : []);

const emptyFigures = (): ClarityFigures => ({
  sessions: null, botSessions: null, distinctUsers: null, pagesPerSession: null, scrollDepthAvg: null,
  activeTimeSeconds: null, totalTimeSeconds: null, deadClickPct: null, rageClickPct: null, quickbackPct: null,
  errorClickPct: null, scriptErrorPct: null, excessiveScrollPct: null,
});
const PCT = "sessionsWithMetricPercentage,sessionsWithMetricPercent,percentage".split(",");
const PCT_METRICS: Array<[string, keyof ClarityFigures]> = [
  ["RageClickCount", "rageClickPct"], ["DeadClickCount", "deadClickPct"], ["QuickbackClick", "quickbackPct"],
  ["ErrorClickCount", "errorClickPct"], ["ScriptErrorCount", "scriptErrorPct"], ["ExcessiveScroll", "excessiveScrollPct"],
];

/**
 * One call's answer to figures per slice. A slice is the values of the call's dimensions
 * (page, page and device, ...; none for the project total). A slice exists only if the
 * Traffic metric lists it with a session count; the other metrics fill slices that exist.
 * Sessions and bot sessions of entries that land on the same slice are summed; the rest
 * is last-wins. A figure the export did not give stays null.
 */
export function collectFigures(json: unknown, dims: readonly string[]): Map<string, { parts: string[]; fig: ClarityFigures }> {
  const all = asMetrics(json);
  const out = new Map<string, { parts: string[]; fig: ClarityFigures }>();
  const keyOf = (o: Info): { key: string; parts: string[] } | null => {
    const parts: string[] = [];
    for (let i = 0; i < dims.length; i++) {
      const v = str(find(o, dims[i]!));
      if (i === 0 && dims[i] === "URL") { if (!v || !isRealPath(v)) return null; parts.push(normPath(v)); }
      else parts.push(v ?? "(not set)");
    }
    return { key: parts.join("\u0001"), parts };
  };
  const addNum = (a: number | null, b: number | null) => (b == null ? a : (a ?? 0) + b);
  for (const t of metricNamed(all, "Traffic")) {
    const k = keyOf(t); if (!k) continue;
    const sessions = num(find(t, "totalSessionCount", "sessionsCount", "sessions"));
    if (sessions == null) continue;
    let e = out.get(k.key);
    if (!e) { e = { parts: k.parts, fig: emptyFigures() }; out.set(k.key, e); }
    e.fig.sessions = addNum(e.fig.sessions, sessions);
    e.fig.botSessions = addNum(e.fig.botSessions, num(find(t, "totalBotSessionCount", "botSessionCount")));
    e.fig.distinctUsers = num(find(t, "distantUserCount", "distinctUserCount")) ?? e.fig.distinctUsers;
    e.fig.pagesPerSession = num(find(t, "PagesPerSessionPercentage", "pagesPerSession")) ?? e.fig.pagesPerSession;
  }
  const slot = (o: Info) => { const k = keyOf(o); return k ? out.get(k.key)?.fig : undefined; };
  for (const [name, field] of PCT_METRICS) {
    for (const info of metricNamed(all, name)) {
      const f = slot(info); if (f) (f[field] as number | null) = num(find(info, ...PCT));
    }
  }
  for (const info of metricNamed(all, "ScrollDepth")) {
    const f = slot(info); if (f) f.scrollDepthAvg = num(find(info, "averageScrollDepth", "average"));
  }
  for (const info of metricNamed(all, "EngagementTime")) {
    const f = slot(info); if (!f) continue;
    f.activeTimeSeconds = num(find(info, "activeTime"));
    f.totalTimeSeconds = num(find(info, "totalTime"));
  }
  return out;
}

export interface ClarityParsed { rows: ClarityDayOut[]; urlsSeen: number; capped: boolean; /** The sites the project's pages belong to, most pages first. Lets the dashboard tell a silent tag from a project on the wrong site. */ hosts: Array<{ host: string; pages: number }> }

/** `hosts=a.com:12,b.com:3`, the form the dashboard reads out of the run's detail. */
export function hostsDetail(hosts: ReadonlyArray<{ host: string; pages: number }>): string | null {
  return hosts.length ? `hosts=${hosts.slice(0, 5).map((h) => `${h.host}:${h.pages}`).join(",")}` : null;
}
const hostOfUrl = (u: string): string | null => { try { return new URL(u).hostname.toLowerCase().replace(/^www\./, "") || null; } catch { return null; } };

/** Call A: a day's export to one row per page. A page is a row only if the traffic metric lists it. */
export function parseClarity(json: unknown, day: string): ClarityParsed {
  const figs = collectFigures(json, ["URL"]);
  const rows: ClarityDayOut[] = Array.from(figs.values()).map(({ parts, fig }) => ({
    pagePath: parts[0]!, day, sessions: fig.sessions, scrollDepthAvg: fig.scrollDepthAvg, engagementSeconds: fig.activeTimeSeconds,
    deadClickPct: fig.deadClickPct, rageClickPct: fig.rageClickPct, quickbackPct: fig.quickbackPct,
    botSessions: fig.botSessions, distinctUsers: fig.distinctUsers, pagesPerSession: fig.pagesPerSession, totalTimeSeconds: fig.totalTimeSeconds,
    errorClickPct: fig.errorClickPct, scriptErrorPct: fig.scriptErrorPct, excessiveScrollPct: fig.excessiveScrollPct,
  }));
  const traffic = metricNamed(asMetrics(json), "Traffic");
  const hostCount = new Map<string, number>();
  for (const t of traffic) { const u = urlOf(t); const h = u ? hostOfUrl(u) : null; if (h) hostCount.set(h, (hostCount.get(h) ?? 0) + 1); }
  const hosts = Array.from(hostCount.entries()).map(([host, pages]) => ({ host, pages })).sort((a, b) => b.pages - a.pages);
  return { rows, urlsSeen: traffic.length, capped: traffic.length >= CLARITY_ROW_LIMIT, hosts };
}

/** Calls B, C, D: page by device, channel or campaign. A blank second value is "(not set)". */
export function parseClaritySegments(json: unknown, day: string, dim: "device" | "channel" | "campaign"): ClaritySegmentOut[] {
  const second = dim === "device" ? "Device" : dim === "channel" ? "Channel" : "Campaign";
  return Array.from(collectFigures(json, ["URL", second]).values()).map(({ parts, fig }) => ({ ...fig, pagePath: parts[0]!, day, dim, value: parts[1]! }));
}

/** Calls F, G: the project by device or channel, no page dimension. Rows are keyed page_path '' so a project total never sums across pages. */
export function parseClarityProjectSegments(json: unknown, day: string, dim: "device" | "channel"): ClaritySegmentOut[] {
  const second = dim === "device" ? "Device" : "Channel";
  return Array.from(collectFigures(json, [second]).values()).map(({ parts, fig }) => ({ ...fig, pagePath: "", day, dim, value: parts[0]! }));
}

/** Call E: the project's day total. The first entry is the total; entries are summed if the export splits it. */
export function parseClarityTotal(json: unknown, day: string, callsDetail: string): ClarityAccountOut {
  const fig = Array.from(collectFigures(json, []).values())[0]?.fig ?? emptyFigures();
  return { ...fig, day, callsDetail };
}

/** Call E also lists the referrers. Sessions only; the page is '' because the call has no page dimension. */
export function parseClarityReferrers(json: unknown, day: string): ClaritySegmentOut[] {
  const by = new Map<string, ClaritySegmentOut>();
  for (const info of metricNamed(asMetrics(json), "ReferrerUrl")) {
    const value = str(find(info, "referrerUrl", "referrer", "referrerURL", "url")) ?? "(not set)";
    const sessions = num(find(info, "totalSessionCount", "sessionsCount", "sessions"));
    if (sessions == null) continue;
    let r = by.get(value);
    if (!r) { r = { ...emptyFigures(), pagePath: "", day, dim: "referrer", value }; by.set(value, r); }
    r.sessions = (r.sessions ?? 0) + sessions;
  }
  return Array.from(by.values());
}

/** What was returned, in names only: the metric names, the keys inside each, and (call A) raw timing for the busiest pages. No token, no visitor. */
export function probeLines(callKey: string, json: unknown): string[] {
  const all = asMetrics(json);
  const lines = [`clarity probe ${callKey}: metrics=[${all.map((m) => String(m.metricName ?? "?")).join(", ")}]`];
  for (const m of all) {
    const keys = new Set<string>();
    for (const i of m.information ?? []) for (const k of Object.keys(i ?? {})) keys.add(k);
    lines.push(`clarity probe ${callKey}: ${String(m.metricName ?? "?")} keys=[${Array.from(keys).join(", ")}]`);
  }
  if (callKey === "url") {
    const eng = new Map<string, Info>();
    for (const e of metricNamed(all, "EngagementTime")) { const u = urlOf(e); if (u && isRealPath(u)) eng.set(normPath(u), e); }
    const top = metricNamed(all, "Traffic").filter((t) => { const u = urlOf(t); return u && isRealPath(u); })
      .sort((a, b) => (num(find(b, "totalSessionCount", "sessionsCount", "sessions")) ?? 0) - (num(find(a, "totalSessionCount", "sessionsCount", "sessions")) ?? 0)).slice(0, 5);
    for (const t of top) {
      const p = normPath(urlOf(t)!); const e = eng.get(p);
      const raw = (v: unknown) => (v === undefined ? "(absent)" : JSON.stringify(v));
      lines.push(`clarity probe url top page ${p}: sessions=${raw(find(t, "totalSessionCount", "sessionsCount", "sessions"))} bot=${raw(find(t, "totalBotSessionCount"))} activeTime=${raw(e && find(e, "activeTime"))} totalTime=${raw(e && find(e, "totalTime"))}`);
    }
  }
  return lines;
}

export type ClarityCallStatus = "ok" | "could_not_read";
export interface ClarityRead {
  /** Call A as before. Empty when call A could not be read. */
  parsed: ClarityParsed;
  account: ClarityAccountOut | null;
  segments: ClaritySegmentOut[];
  status: Record<ClarityCallKey, ClarityCallStatus>;
  callsDetail: string;
  probe: string[];
}

export const callsDetailOf = (s: Record<string, ClarityCallStatus>): string => CLARITY_CALLS.map((c) => `${c.key}:${s[c.key] ?? "could_not_read"}`).join(" ");

/** The seven calls, each on its own: one that fails (a 429 is the daily limit) is "could_not_read" and the rest still count. */
export async function readClarity(f: FetchLike, token: string, day: string): Promise<ClarityRead> {
  const status = {} as Record<ClarityCallKey, ClarityCallStatus>;
  const json = {} as Record<ClarityCallKey, unknown>;
  const probe: string[] = [];
  for (const c of CLARITY_CALLS) {
    try {
      json[c.key] = await getJson(f, clarityUrlFor(c.dims), { Authorization: `Bearer ${token}` }, "Clarity export");
      status[c.key] = "ok";
      probe.push(...probeLines(c.key, json[c.key]));
    } catch (e) {
      status[c.key] = "could_not_read";
      probe.push(`clarity probe ${c.key}: could not read (${e instanceof HttpError ? `HTTP ${e.status}` : "error"})`);
    }
  }
  const callsDetail = callsDetailOf(status);
  const segments: ClaritySegmentOut[] = [];
  if (status.url_device === "ok") segments.push(...parseClaritySegments(json.url_device, day, "device"));
  if (status.url_channel === "ok") segments.push(...parseClaritySegments(json.url_channel, day, "channel"));
  if (status.device === "ok") segments.push(...parseClarityProjectSegments(json.device, day, "device"));
  if (status.channel === "ok") segments.push(...parseClarityProjectSegments(json.channel, day, "channel"));
  if (status.url_campaign === "ok") segments.push(...parseClaritySegments(json.url_campaign, day, "campaign"));
  if (status.total === "ok") segments.push(...parseClarityReferrers(json.total, day));
  return {
    parsed: status.url === "ok" ? parseClarity(json.url, day) : { rows: [], urlsSeen: 0, capped: false, hosts: [] },
    account: status.total === "ok" ? parseClarityTotal(json.total, day, callsDetail) : null,
    segments, status, callsDetail, probe,
  };
}

/** `{"slug": "token"}` to a lookup. A value that is not a non-empty string is no token. */
export function parseTokens(raw: string | undefined): Map<string, string> {
  const out = new Map<string, string>();
  if (!raw || !raw.trim()) return out;
  let json: unknown;
  try { json = JSON.parse(raw); } catch { throw new Error("CLARITY_TOKENS_JSON is not valid JSON."); }
  if (!json || typeof json !== "object" || Array.isArray(json)) throw new Error("CLARITY_TOKENS_JSON must be an object of client slug to token.");
  for (const [k, v] of Object.entries(json as Record<string, unknown>)) if (typeof v === "string" && v.trim()) out.set(k.trim().toLowerCase(), v.trim());
  return out;
}
