/**
 * Pure half of the DPG lead append: which leads the OS holds for Diesel Power Group, which of them the "Lead to
 * Closed-Won" sheet already has, and the row each missing one becomes. No network, no database, no clock.
 *
 * THE LEAD RULE is the dashboard's own (bsllc-account-health shared/lead-count-gap.ts `contactKeyOf`, and
 * server/storage.ts NOT_INTERNAL_TEST_INQUIRY): one person is the last ten digits of the phone (at least seven
 * digits), else the lowercased email; a call and a form fill from the same number are one lead; internal test posts
 * and rows marked junk or internal_test are not leads; a form posted from another site than the client's own is set
 * aside (shared/funnel-own-site.ts `enquiryIsForeign`). Kept here as a copy because the worker cannot import the app.
 *
 * WHAT IS WRITTEN. Only the lead columns, found by header name. The won/lost columns, the formula columns and the
 * summary block are never mapped, so they cannot be written. A cell that could be read as a formula is written as text.
 */
import { normHeader } from "./dpg-tracker.js";

export interface InquiryRow {
  submittedAt: Date; firstName: string | null; lastName: string | null; email: string | null; phone: string | null;
  gclid: string | null; utmSource: string | null; utmMedium: string | null; formName: string | null; pageUrl: string | null; status: string | null;
}
export interface Lead {
  key: string; phones: string[]; emails: string[]; name: string | null;
  first: Date; last: Date; touches: number; kind: "call" | "form"; source: string | null; adClick: boolean;
}

export const INTERNAL_EMAILS = ["sebastienhue@gmail.com", "test-inquiry@bsllc.biz"];
const EXCLUDED_STATUS = ["junk", "internal_test"];

export const digitsOf = (s: unknown): string => String(s ?? "").replace(/\D/g, "");
/** Last ten digits when there are at least seven, else null. */
export const phoneKey = (s: unknown): string | null => { const d = digitsOf(s); return d.length >= 7 ? d.slice(-10) : null; };
export const emailKey = (s: unknown): string | null => { const e = String(s ?? "").trim().toLowerCase(); return e.includes("@") ? e : null; };
/** The dashboard's contactKeyOf: phone first, else email. */
export const contactKey = (phone: unknown, email: unknown): string | null => { const p = phoneKey(phone); if (p) return `p:${p}`; const e = emailKey(email); return e ? `e:${e}` : null; };

const hostOf = (u: string | null): string | null => {
  const t = (u ?? "").trim(); if (!t) return null;
  try { return new URL(/^[a-z]+:\/\//i.test(t) ? t : `https://${t}`).hostname.toLowerCase().replace(/^www\./, "") || null; } catch { return null; }
};
export const siteHost = hostOf;
const isCall = (f: string | null) => /^\s*phone\s*:/i.test(f ?? "");

/** A copy of the app's channelOfTrackingLabel (shared/lead-channel.ts), narrowed to the words the tracker sheet uses. */
export function channelOfLabel(label: string | null | undefined): string | null {
  const t = (label ?? "").toLowerCase().replace(/[_-]+/g, " ").trim();
  if (!t) return null;
  if (/\b(google ads|adwords|google ppc|google cpc|paid search)\b/.test(t) || /^(ppc|cpc)$/.test(t)) return "Paid Search";
  if (/(google my business|google business|business profile|\bgmb\b|\bgbp\b|google maps|\bmaps\b|\blocal\b|organic|\bseo\b)/.test(t)) return "Organic Search";
  if (/(facebook|instagram|\bmeta\b|\bfb\b|tiktok|linkedin)/.test(t)) return /\b(paid|ads?|cpc|ppc|sponsored|boost(ed)?)\b/.test(t) ? "Paid Social" : "Organic Social";
  if (/(webmd|referral|referred|\bpartner\b)/.test(t)) return "Referral";
  if (/(email|newsletter)/.test(t)) return "Email";
  if (/\bdirect\b/.test(t)) return "Direct";
  return null;
}
export function sourceOf(r: InquiryRow): string | null {
  if (r.gclid) return "Paid Search";
  const tracker = isCall(r.formName) ? (r.formName ?? "").replace(/^\s*phone\s*:/i, "").trim() : null;
  const med = (r.utmMedium ?? "").toLowerCase();
  if (/^(cpc|ppc|paid ?search)$/.test(med)) return "Paid Search";
  return channelOfLabel(tracker) ?? channelOfLabel(r.utmSource) ?? channelOfLabel(r.utmMedium);
}

/** Rows that are leads: not a test post, not junk, not a form from another site. */
export function countable(rows: readonly InquiryRow[], ownHost: string | null): InquiryRow[] {
  return rows.filter((r) => {
    const e = (r.email ?? "").toLowerCase();
    if (e && (e.endsWith("@bsllc.biz") || INTERNAL_EMAILS.includes(e))) return false;
    if (r.status && EXCLUDED_STATUS.includes(r.status)) return false;
    if (!isCall(r.formName) && ownHost) { const h = hostOf(r.pageUrl); if (h && h !== ownHost && !h.endsWith(`.${ownHost}`)) return false; }
    return true;
  });
}

/** One lead per person, in order of first contact. Rows with neither a usable phone nor an email are not a lead. */
export function groupLeads(rows: readonly InquiryRow[]): { leads: Lead[]; noContact: number } {
  const by = new Map<string, InquiryRow[]>();
  let noContact = 0;
  for (const r of [...rows].sort((a, b) => a.submittedAt.getTime() - b.submittedAt.getTime())) {
    const k = contactKey(r.phone, r.email);
    if (!k) { noContact++; continue; }
    by.set(k, [...(by.get(k) ?? []), r]);
  }
  const leads: Lead[] = [];
  for (const [key, rs] of by) {
    const first = rs[0]!, last = rs[rs.length - 1]!;
    const named = [...rs].reverse().find((r) => `${r.firstName ?? ""}${r.lastName ?? ""}`.trim());
    leads.push({
      key, phones: [...new Set(rs.map((r) => phoneKey(r.phone)).filter((x): x is string => !!x))],
      emails: [...new Set(rs.map((r) => emailKey(r.email)).filter((x): x is string => !!x))],
      name: named ? `${named.firstName ?? ""} ${named.lastName ?? ""}`.trim().replace(/\s+/g, " ") : null,
      first: first.submittedAt, last: last.submittedAt, touches: rs.length,
      kind: isCall(first.formName) ? "call" : "form", source: sourceOf(first), adClick: !!first.gclid,
    });
  }
  return { leads: leads.sort((a, b) => a.first.getTime() - b.first.getTime()), noContact };
}

const etParts = (d: Date) => { const p = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" }).format(d); return p; };
export const etDay = (d: Date): string => etParts(d);
export const etMonthFirst = (d: Date): string => `${etParts(d).slice(0, 7)}-01`;

// ── The sheet ────────────────────────────────────────────────────────────────

export const LEAD_HEADERS = {
  phone: ["phone", "phone number"], name: ["name on file", "name"], email: ["email", "email address"],
  firstContact: ["first contact"], lastContact: ["last contact"], touches: ["touches"], month: ["month"],
  type: ["type"], source: ["first touch source", "first-touch source"], adClick: ["ad click"],
} as const;
export type LeadField = keyof typeof LEAD_HEADERS;
const REQUIRED_FIELDS: LeadField[] = ["phone", "name", "email", "firstContact", "month"];

export type HeaderMap = { ok: true; headerRow: number; cols: Record<LeadField, number>; headers: string[] } | { ok: false; missing: LeadField[]; duplicate: LeadField[]; headers: string[] };

const headerRun = (row: readonly unknown[]): string[] => { const out: string[] = []; for (const c of row) { const s = String(c ?? "").trim(); if (!s) break; out.push(s); } return out; };

/** Header row = the one among the first six matching the most lead headings. Never by column letter. */
export function mapHeaders(rows: readonly (readonly unknown[])[]): HeaderMap {
  const want = new Set(Object.values(LEAD_HEADERS).flat().map(normHeader));
  let best = { row: 0, score: -1 };
  for (let i = 0; i < Math.min(rows.length, 6); i++) {
    const score = headerRun(rows[i] ?? []).filter((h) => want.has(normHeader(h))).length;
    if (score > best.score) best = { row: i, score };
  }
  const headers = headerRun(rows[best.row] ?? []);
  const cols = {} as Record<LeadField, number>;
  const missing: LeadField[] = [], duplicate: LeadField[] = [];
  for (const f of Object.keys(LEAD_HEADERS) as LeadField[]) {
    const names = LEAD_HEADERS[f].map(normHeader);
    const hits = headers.map((h, i) => (names.includes(normHeader(h)) ? i : -1)).filter((i) => i >= 0);
    if (hits.length === 1) cols[f] = hits[0]!;
    else { cols[f] = -1; if (hits.length > 1) duplicate.push(f); else if (REQUIRED_FIELDS.includes(f)) missing.push(f); }
  }
  if (duplicate.some((f) => REQUIRED_FIELDS.includes(f)) || missing.length) return { ok: false, missing, duplicate, headers };
  return { ok: true, headerRow: best.row, cols, headers };
}

export interface SheetFacts {
  phones: Set<string>; emails: Set<string>;
  /** 1-based row of the last row holding any lead cell (phone, name, email, first contact), or the header row when none. */
  lastRow: number; dataRows: number;
  newestMonth: string | null;
}
export function readSheetFacts(rows: readonly (readonly unknown[])[], map: Extract<HeaderMap, { ok: true }>, parseDay: (s: string) => Date | null): SheetFacts {
  const phones = new Set<string>(), emails = new Set<string>();
  let lastRow = map.headerRow + 1, dataRows = 0, newest: string | null = null;
  const c = (r: readonly unknown[], i: number) => (i >= 0 ? String(r[i] ?? "").trim() : "");
  for (let i = map.headerRow + 1; i < rows.length; i++) {
    const r = rows[i] ?? [];
    const lead = [map.cols.phone, map.cols.name, map.cols.email, map.cols.firstContact].some((j) => c(r, j));
    if (!lead) continue;
    lastRow = i + 1; dataRows++;
    const p = phoneKey(c(r, map.cols.phone)); if (p) phones.add(p);
    for (const e of c(r, map.cols.email).split(/[\s,;]+/)) { const k = emailKey(e); if (k) emails.add(k); }
    const d = parseDay(c(r, map.cols.month)) ?? parseDay(c(r, map.cols.firstContact));
    if (d) { const m = `${d.toISOString().slice(0, 7)}-01`; if (!newest || m > newest) newest = m; }
  }
  return { phones, emails, lastRow, dataRows, newestMonth: newest };
}

export interface Plan { add: Lead[]; alreadyThere: number; beforeFrom: number }
/** Leads on or after `from` (an Eastern YYYY-MM-DD) that the sheet lacks: phone matched first, then email. */
export function planAppend(leads: readonly Lead[], facts: Pick<SheetFacts, "phones" | "emails">, from: string): Plan {
  const phones = new Set(facts.phones), emails = new Set(facts.emails);
  const add: Lead[] = [];
  let alreadyThere = 0, beforeFrom = 0;
  for (const l of leads) {
    if (etDay(l.first) < from) { beforeFrom++; continue; }
    if (l.phones.some((p) => phones.has(p)) || l.emails.some((e) => emails.has(e))) { alreadyThere++; continue; }
    add.push(l);
    l.phones.forEach((p) => phones.add(p)); l.emails.forEach((e) => emails.add(e)); // two leads of one person never both go in
  }
  return { add, alreadyThere, beforeFrom };
}

/** A cell that starts like a formula is written as text (a leading apostrophe), never as a formula. */
export const safeText = (s: string): string => (/^[=+\-@\t\r]/.test(s) ? `'${s}` : s);
export const phoneText = (key: string): string => `(${key.slice(0, 3)}) ${key.slice(3, 6)}-${key.slice(6)}`;

export function rowCells(l: Lead): Record<LeadField, string> {
  const p = l.phones[0];
  return {
    phone: p && p.length === 10 ? phoneText(p) : p ?? "", name: safeText(l.name || "(name unknown)"), email: safeText(l.emails[0] ?? ""),
    firstContact: etDay(l.first), lastContact: etDay(l.last), touches: String(l.touches), month: etMonthFirst(l.first),
    type: l.kind, source: safeText(l.source ?? ""), adClick: l.adClick ? "Yes" : "",
  };
}

export const mask4 = (l: Lead): string => (l.phones[0] ? `...${l.phones[0].slice(-4)}` : "(no phone)");

/** The last row worth reading before a write to rows first..last of a tab that has rowCount rows. Null when every target row is still to be added. */
export function lastRowToCheck(first: number, last: number, rowCount: number): number | null {
  return first > rowCount ? null : Math.min(last, rowCount);
}
