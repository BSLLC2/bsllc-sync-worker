/**
 * INQUIRIES FROM THE CRM ITSELF (pure). Not a second pipeline: match-web-leads-to-crm calls this on the contacts and deals it
 * already reads, and the rows go into lead_attributions through the same writer.
 *
 * WHY. A client whose site forms are HubSpot forms never reaches our web-lead webhook, so it has no web_inquiries: its bookings
 * (won deals) were visible and its inquiries were not. HubSpot holds both.
 *
 * WHAT COUNTS. Only a contact whose HubSpot form conversion matches the client's configured inquiry rule below. HubSpot keeps
 * two conversions per contact (`first_conversion_*`, `recent_conversion_*`) and a count of the forms in between. So:
 *   - a matching conversion: an inquiry, dated by it
 *   - only excluded forms (newsletter, class, ticket, waiver): nothing is stored
 *   - anything the two names cannot settle: kept with kind `unknown`, and never counted
 *   - no form conversion at all (a typed-in or imported contact): nothing is stored
 * A deal never makes an inquiry: a booking with no recorded inquiry stays a booking with no recorded inquiry.
 *
 * WHAT IS STORED. Contact id, dates, the CRM's own source and the click id. No name, email, phone or form name.
 * A client with no rule here is unchanged. A healthcare client is never read this way.
 */
import { hubspotBucket, ymd, type AttributionRow, type HSObj } from "./attribution.js";
import { phone10 } from "./lead-keys.js";
import { matchesSampleName } from "./sample-detect.js";

export interface InquiryRule {
  /** Where the rule comes from. A rule with no named source is not a rule. */
  source: string;
  /** A conversion event name ("<page title>: <form name>", or "Meetings Link: <path>") that IS an inquiry. */
  inquiry: readonly RegExp[];
  /** Forms that are never an inquiry. Checked first. */
  notInquiry: readonly RegExp[];
  /** The label of the form question that qualifies an inquiry. Read only where exactly one contact property carries it. */
  qualifyingQuestion?: RegExp;
}

export const INQUIRY_RULES: Readonly<Record<string, InquiryRule>> = {
  // Tablespoon Cooking Co., HubSpot portal 43773173. Private events only.
  "01c61562-a890-492c-88db-d658dce4d466": {
    source: "dashboard docs/client-knowledge/tablespoon.md: private-events inquiries are the form on the private events page and a booked meeting (full CRM pull to 2026-08-27). The exact form name is not recorded there: a dry run prints the names to confirm it.",
    // The form itself names private events, or a private-events page's form calls itself an inquiry, or a booked meeting.
    // A private-events PAGE title alone is not enough: the same page can carry a newsletter form.
    inquiry: [
      /(^|:\s)[^:]*private[\s-]*(event|part|class)[^:]*$/i,
      /private[\s-]*(event|part|class).*:\s[^:]*(inquir|enquir|quote|request)[^:]*$/i,
      /^meetings link\b/i,
    ],
    // A class or ticket form is excluded unless it says "private": a private cooking class is a private event.
    // The strongest predictor of a booking on record: "does $975 work for the group".
    qualifyingQuestion: /\$\s?975/,
    notInquiry: [/newsletter|subscri|sign[\s-]*up|waiver|gift\s*card/i, /^(?!.*private).*(ticket|class(es)?\b)/i],
  },
};

export const CONVERSION_PROPS = ["first_conversion_event_name", "first_conversion_date", "recent_conversion_event_name", "recent_conversion_date", "num_unique_conversion_events"];

export type InquiryKind = "inquiry" | "unknown";
export interface Classified { kind: InquiryKind; on: string }

/** The part an exclusion reads: the form's own name, so a page TITLE with "class" in it does not exclude a private-events form. */
const formName = (event: string): string => (event.includes(": ") ? event.slice(event.lastIndexOf(": ") + 2) : event);

export function judgeConversion(event: string | null | undefined, rule: InquiryRule): "inquiry" | "not" | "unknown" | "none" {
  const e = (event ?? "").trim();
  if (!e) return "none";
  if (rule.notInquiry.some((re) => re.test(formName(e)))) return "not";
  return rule.inquiry.some((re) => re.test(e)) ? "inquiry" : "unknown";
}

export function classifyContact(p: Record<string, string | null | undefined>, rule: InquiryRule): Classified | null {
  const first = judgeConversion(p.first_conversion_event_name, rule);
  const recent = judgeConversion(p.recent_conversion_event_name, rule);
  const firstOn = ymd(p.first_conversion_date), recentOn = ymd(p.recent_conversion_date);
  if (first === "inquiry" && firstOn) return { kind: "inquiry", on: firstOn };
  if (recent === "inquiry" && recentOn) return { kind: "inquiry", on: recentOn };
  const on = firstOn ?? recentOn;
  if (!on) return null;
  const hidden = Number(p.num_unique_conversion_events ?? 0) > 2;
  if (first === "unknown" || recent === "unknown" || first === "inquiry" || recent === "inquiry" || hidden) return { kind: "unknown", on };
  return null;
}

const emailOf = (c: HSObj): string => (c.properties.email ?? "").trim().toLowerCase();
const phonesOf = (c: HSObj): string[] => [phone10(c.properties.phone), phone10(c.properties.mobilephone)].filter((p): p is string => !!p);
/** Why a deal is deliberately tied to no inquiry. */
export type LinkNote = "two_inquiries" | "shared_contact_detail";

/**
 * A partly read CRM makes the whole reading unavailable, never smaller: a deal whose contact list has another page, or that names
 * a contact the contact read did not return. Throws; nothing is written.
 */
export function assertCompleteRead(contacts: readonly HSObj[], deals: readonly HSObj[]): void {
  const have = new Set(contacts.map((c) => c.id));
  for (const d of deals) {
    const a = d.associations?.contacts as { results?: Array<{ id: string }>; paging?: { next?: unknown } } | undefined;
    if (a?.paging?.next) throw new Error(`partial CRM read: deal ${d.id} has more contacts than one page`);
    const missing = (a?.results ?? []).find((r) => !have.has(r.id));
    if (missing) throw new Error(`partial CRM read: deal ${d.id} names contact ${missing.id}, which the contact read did not return`);
  }
}

/** The same record returned twice (paging) resolves the same way whatever order the copies came in. */
function byId<T>(list: readonly T[], id: (x: T) => string): T[] {
  const m = new Map<string, T>();
  for (const x of [...list].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))) m.set(id(x), x);
  return Array.from(m.entries()).sort((a, b) => a[0].localeCompare(b[0])).map((e) => e[1]);
}

export interface InquiryCounts { inquiries: number; unknown: number; duplicates: number; internal: number; unlinkedAmbiguous: number; events: Map<string, { n: number; as: string }> }

/**
 * Adds the inquiry rows to the CRM rows and ties a deal row to an inquiry ONLY through the CRM's own deal-to-contact link. A
 * shared email or phone never links anything: contacts with the same email are counted as one inquiry, and a deal on the other
 * copy (or on anyone sharing a detail with an inquiry) is left unlinked with the reason. A shared company is never read.
 * Returns a new list; a contact with a web-matched lead row gets the inquiry fields on that row, never a second one.
 */
export function addCrmInquiries(
  rows: readonly AttributionRow[], contactList: readonly HSObj[], dealList: readonly HSObj[], rule: InquiryRule,
  client: { id: string; slug: string }, since: string, qualifyingProperty: string | null = null,
): { rows: AttributionRow[]; counts: InquiryCounts } {
  const counts: InquiryCounts = { inquiries: 0, unknown: 0, duplicates: 0, internal: 0, unlinkedAmbiguous: 0, events: new Map() };
  const contacts = byId(contactList, (c) => c.id);
  const sameEmail = new Map<string, Array<{ ct: HSObj; c: Classified }>>();
  for (const ct of contacts) {
    if (emailOf(ct).endsWith("@bsllc.biz")) { counts.internal++; continue; }
    for (const e of [ct.properties.first_conversion_event_name, ct.properties.recent_conversion_event_name]) {
      const name = (e ?? "").trim();
      if (!name) continue;
      const seen = counts.events.get(name) ?? { n: 0, as: judgeConversion(name, rule) };
      seen.n++;
      counts.events.set(name, seen);
    }
    const c = classifyContact(ct.properties, rule);
    if (!c || c.on < since) continue;
    const key = emailOf(ct) || `id:${ct.id}`;
    sameEmail.set(key, [...(sameEmail.get(key) ?? []), { ct, c }]);
  }

  const rank = (x: { ct: HSObj; c: Classified }) => `${x.c.kind === "inquiry" ? 0 : 1}|${x.c.on}|${x.ct.id}`;
  const chosen: Array<{ ct: HSObj; c: Classified }> = [];
  for (const group of Array.from(sameEmail.values())) {
    const head = [...group].sort((a, b) => rank(a).localeCompare(rank(b)))[0]!;
    counts.duplicates += group.length - 1;
    counts[head.c.kind === "inquiry" ? "inquiries" : "unknown"]++;
    chosen.push(head);
  }
  const counted = new Set(chosen.filter((x) => x.c.kind === "inquiry").map((x) => x.ct.id));
  const emails = new Set<string>(), phones = new Set<string>();
  for (const x of chosen) if (counted.has(x.ct.id)) { if (emailOf(x.ct)) emails.add(emailOf(x.ct)); for (const p of phonesOf(x.ct)) phones.add(p); }
  const shared = new Set(contacts.filter((c) => !counted.has(c.id) && (emails.has(emailOf(c)) || phonesOf(c).some((p) => phones.has(p)))).map((c) => c.id));

  const dealContacts = new Map<string, Set<string>>();
  for (const d of dealList) {
    const set = dealContacts.get(d.id) ?? new Set<string>();
    for (const r of d.associations?.contacts?.results ?? []) set.add(r.id);
    dealContacts.set(d.id, set);
  }
  const out = byId(rows, (r) => `${r.recordType}:${r.recordId}`).map((r): AttributionRow => {
    if (r.recordType !== "deal") return r;
    const ids = Array.from(dealContacts.get(r.recordId) ?? []).sort();
    const hit = ids.filter((id) => counted.has(id));
    const note: LinkNote | null = hit.length > 1 ? "two_inquiries" : hit.length === 0 && ids.some((id) => shared.has(id)) ? "shared_contact_detail" : null;
    if (note) counts.unlinkedAmbiguous++;
    return { ...r, contactId: note ? null : hit[0] ?? ids[0] ?? null, linkNote: note };
  });
  const leadAt = new Map(out.map((r, i) => [r.recordType === "lead" ? r.recordId : "", i] as const));
  for (const { ct, c } of chosen.sort((a, b) => a.ct.id.localeCompare(b.ct.id))) {
    const p = ct.properties;
    const answer = qualifyingProperty ? p[qualifyingProperty]?.trim() : "";
    // Only yes or not-yes is kept, never the answer's words.
    const extra = { contactId: ct.id, inquiryKind: c.kind, inquiryOn: c.on, qualified: answer ? /^(yes|true)\b/i.test(answer) : null };
    const source = p.hs_analytics_source?.trim() || null;
    const gclid = p.hs_google_click_id?.trim() || null;
    const at = leadAt.get(ct.id);
    if (at !== undefined) { out[at] = { ...out[at]!, ...extra, gclid: gclid ?? out[at]!.gclid }; continue; }
    out.push({
      clientId: client.id, clientSlug: client.slug, crm: "hubspot", recordType: "lead", recordId: ct.id, recordName: null,
      recordCreatedOn: ymd(p.createdate), sourceValue: source ? `original source = ${source}` : null, bucket: hubspotBucket(source),
      matchMethod: null, webInquiryId: null, webInquiryAt: null, gclid,
      stage: "open", wonOn: null, valueCents: null,
      isSample: matchesSampleName(p.email, p.firstname, p.lastname), sampleSuspect: false, sampleReason: null,
      ...extra,
    });
  }
  return { rows: out, counts };
}

/** app_settings key: whether the last CRM read for inquiries was whole. The dashboard shows nothing as a count without it. */
export const inquiryReadKey = (clientId: string): string => `crm_inquiry_read:${clientId}`;

/** A row that exists only because the CRM holds an inquiry: not one of the web leads we captured. */
export const isCrmOnlyInquiry = (r: Pick<AttributionRow, "inquiryKind" | "webInquiryId">): boolean => !!r.inquiryKind && !r.webInquiryId;

/** Form names are the client's own form labels, not personal data; this is how the rule gets confirmed. */
export function inquiryLines(c: InquiryCounts, rule: InquiryRule): string {
  const names = Array.from(c.events.entries()).sort((a, b) => b[1].n - a[1].n).slice(0, 25).map(([name, v]) => `      ${String(v.n).padStart(5)}  ${v.as.padEnd(8)} ${name.replace(/\S+@\S+/g, "[email]").slice(0, 120)}`);
  return [
    `    inquiries from the CRM: ${c.inquiries} counted · ${c.unknown} of unknown type, not counted · ${c.duplicates} duplicate contact(s) folded in · ${c.unlinkedAmbiguous} deal(s) left unlinked as ambiguous`,
    `    rule source: ${rule.source}`,
    `    form conversion names (first and most recent), and how each was read:`,
    ...names,
  ].join("\n");
}
