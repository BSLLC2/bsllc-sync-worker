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

/** One person who is in the CRM twice (same email, else same phone) is one inquiry. Nothing here is stored. */
const personKey = (c: HSObj): string => {
  const email = (c.properties.email ?? "").trim().toLowerCase();
  if (email) return `e:${email}`;
  const phone = phone10(c.properties.phone) || phone10(c.properties.mobilephone);
  return phone ? `p:${phone}` : `id:${c.id}`;
};

export interface InquiryCounts { inquiries: number; unknown: number; duplicates: number; internal: number; events: Map<string, { n: number; as: string }> }

/**
 * Adds the inquiry rows to the CRM rows and ties each deal row to its contact, so inquiry to booking is one chain. Returns a new
 * list; a contact that already has a web-matched lead row gets the inquiry fields on that row, never a second one.
 */
export function addCrmInquiries(
  rows: readonly AttributionRow[], contacts: readonly HSObj[], deals: readonly HSObj[], rule: InquiryRule,
  client: { id: string; slug: string }, since: string,
): { rows: AttributionRow[]; counts: InquiryCounts } {
  const counts: InquiryCounts = { inquiries: 0, unknown: 0, duplicates: 0, internal: 0, events: new Map() };
  const people = new Map<string, Array<{ ct: HSObj; c: Classified | null }>>();
  for (const ct of contacts) {
    if ((ct.properties.email ?? "").trim().toLowerCase().endsWith("@bsllc.biz")) { counts.internal++; continue; }
    for (const e of [ct.properties.first_conversion_event_name, ct.properties.recent_conversion_event_name]) {
      const name = (e ?? "").trim();
      if (!name) continue;
      const seen = counts.events.get(name) ?? { n: 0, as: judgeConversion(name, rule) };
      seen.n++;
      counts.events.set(name, seen);
    }
    const key = personKey(ct);
    people.set(key, [...(people.get(key) ?? []), { ct, c: classifyContact(ct.properties, rule) }]);
  }

  const canonical = new Map<string, string>(); // contact id -> the one id that person is filed under
  const chosen: Array<{ ct: HSObj; c: Classified }> = [];
  const rank = (c: Classified) => `${c.kind === "inquiry" ? 0 : 1}|${c.on}`;
  for (const group of Array.from(people.values())) {
    const read = group.filter((g): g is { ct: HSObj; c: Classified } => !!g.c && g.c.on >= since).sort((a, b) => rank(a.c).localeCompare(rank(b.c)) || a.ct.id.localeCompare(b.ct.id));
    const head = read[0]?.ct.id ?? group.map((g) => g.ct.id).sort()[0]!;
    for (const g of group) canonical.set(g.ct.id, head);
    if (!read[0]) continue;
    counts.duplicates += read.length - 1;
    counts[read[0].c.kind === "inquiry" ? "inquiries" : "unknown"]++;
    chosen.push(read[0]);
  }

  const dealContacts = new Map(deals.map((d) => [d.id, (d.associations?.contacts?.results ?? []).map((r) => r.id)]));
  const counted = new Set(chosen.filter((x) => x.c.kind === "inquiry").map((x) => x.ct.id));
  const out = rows.map((r): AttributionRow => {
    if (r.recordType !== "deal") return r;
    const ids = (dealContacts.get(r.recordId) ?? []).map((id) => canonical.get(id) ?? id);
    return { ...r, contactId: ids.find((id) => counted.has(id)) ?? ids[0] ?? null };
  });
  const leadAt = new Map(out.map((r, i) => [r.recordType === "lead" ? r.recordId : "", i] as const));
  for (const { ct, c } of chosen) {
    const p = ct.properties;
    const extra = { contactId: ct.id, inquiryKind: c.kind, inquiryOn: c.on };
    const at = leadAt.get(ct.id);
    if (at !== undefined) { out[at] = { ...out[at]!, ...extra, gclid: out[at]!.gclid ?? (p.hs_google_click_id?.trim() || null) }; continue; }
    const source = p.hs_analytics_source?.trim() || null;
    out.push({
      clientId: client.id, clientSlug: client.slug, crm: "hubspot", recordType: "lead", recordId: ct.id, recordName: null,
      recordCreatedOn: ymd(p.createdate), sourceValue: source ? `original source = ${source}` : null, bucket: hubspotBucket(source),
      matchMethod: null, webInquiryId: null, webInquiryAt: null, gclid: p.hs_google_click_id?.trim() || null,
      stage: "open", wonOn: null, valueCents: null,
      isSample: matchesSampleName(p.email, p.firstname, p.lastname), sampleSuspect: false, sampleReason: null,
      ...extra,
    });
  }
  return { rows: out, counts };
}

/** A row that exists only because the CRM holds an inquiry: not one of the web leads we captured. */
export const isCrmOnlyInquiry = (r: Pick<AttributionRow, "inquiryKind" | "webInquiryId">): boolean => !!r.inquiryKind && !r.webInquiryId;

/** Form names are the client's own form labels, not personal data; this is how the rule gets confirmed. */
export function inquiryLines(c: InquiryCounts, rule: InquiryRule): string {
  const names = Array.from(c.events.entries()).sort((a, b) => b[1].n - a[1].n).slice(0, 25).map(([name, v]) => `      ${String(v.n).padStart(5)}  ${v.as.padEnd(8)} ${name.replace(/\S+@\S+/g, "[email]").slice(0, 120)}`);
  return [
    `    inquiries from the CRM: ${c.inquiries} counted · ${c.unknown} of unknown type, not counted · ${c.duplicates} duplicate contact(s) folded in`,
    `    rule source: ${rule.source}`,
    `    form conversion names (first and most recent), and how each was read:`,
    ...names,
  ].join("\n");
}
