/**
 * The churn gate for the tracker import. A churned client's sheet is nobody's to
 * read, so the importer needs the churned list before it opens any sheet. If that
 * list could not be read (the database was down), the gate FAILS CLOSED: nothing
 * is read, and the run says so. It never falls back to "nobody is churned".
 */
export type ChurnGate<T extends { clientName: string }> =
  | { kind: "unreadable"; line: string }
  | { kind: "ok"; skipped: T[]; toRead: T[] };

export const CLIENT_LIST_UNREADABLE = "could not read the client list, so no sheet was read";

/** `churned` is the lowercased churned names, or null when the lookup failed. */
export function gateByChurn<T extends { clientName: string }>(configs: T[], churned: Set<string> | null): ChurnGate<T> {
  if (churned === null) return { kind: "unreadable", line: CLIENT_LIST_UNREADABLE };
  const isChurned = (c: T) => churned.has(c.clientName.toLowerCase());
  return { kind: "ok", skipped: configs.filter(isChurned), toRead: configs.filter((c) => !isChurned(c)) };
}
