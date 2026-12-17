/**
 * Business Profile location matching (owner's ask, 2026-12-17): which OS client is each profile a
 * sign-in manages? Pure: no network, no database. Kept outside src/gbp/ on purpose: the reader itself
 * never touches the account-management or business-information APIs (verify-gbp section 4).
 */

export interface SeenLocation { signIn: string; id: string; title: string; website: string | null }
export interface MatchClient { id: string; name: string; status: string; seoDomain: string | null; current: string | null }
export type MatchAction = "set" | "same" | "ambiguous" | "none";
export interface MatchResult { client: MatchClient; action: MatchAction; by: "website" | "name" | null; location: SeenLocation | null; candidates: SeenLocation[] }

/** "https://www.Example.com/path" → "example.com". */
export function hostOf(u: string | null | undefined): string | null {
  if (!u || !u.trim()) return null;
  const h = u.trim().toLowerCase().replace(/^[a-z]+:\/\//, "").replace(/^www\./, "").split(/[/?#:]/)[0] ?? "";
  return h.includes(".") ? h : null;
}

const NOISE = new Set(["llc", "inc", "the", "co", "company", "corp", "ltd"]);
/** Name for comparison: the part before a "•", "|" or ":" tagline, lowercased, letters and digits only. */
export function nameKey(s: string): string {
  const head = s.split(/[•|:]/)[0] ?? s;
  return head.toLowerCase().replace(/&/g, " and ").replace(/\([^)]*\)/g, " ").split(/[^a-z0-9]+/).filter((w) => w && !NOISE.has(w)).join("");
}

/** A bare location id from "locations/123" or "123"; null otherwise. */
export const bareId = (s: string | null | undefined): string | null => {
  const m = (s ?? "").trim().match(/^(?:locations\/)?(\d{5,})$/i);
  return m ? m[1]! : null;
};

/**
 * One result per non-churned client. A website match wins; an exact name match is next. Several
 * locations on one website (a multi-site client) or one name is ambiguous: a person picks.
 */
export function matchLocations(clients: MatchClient[], seen: SeenLocation[]): MatchResult[] {
  const byId = new Map<string, SeenLocation>();
  for (const l of seen) if (!byId.has(l.id)) byId.set(l.id, l);
  const locs = [...byId.values()];
  const out: MatchResult[] = [];
  for (const client of clients) {
    if (client.status === "churned") continue;
    const host = hostOf(client.seoDomain);
    const web = host ? locs.filter((l) => hostOf(l.website) === host) : [];
    const key = nameKey(client.name);
    const named = key ? locs.filter((l) => nameKey(l.title) === key) : [];
    let pick: SeenLocation | null = null;
    let by: MatchResult["by"] = null;
    let candidates: SeenLocation[] = [];
    if (web.length === 1) { pick = web[0]!; by = "website"; }
    else if (web.length > 1) {
      const both = web.filter((l) => named.includes(l));
      if (both.length === 1) { pick = both[0]!; by = "website"; } else candidates = web;
    } else if (named.length === 1) { pick = named[0]!; by = "name"; }
    else if (named.length > 1) candidates = named;
    const current = bareId(client.current);
    if (pick) out.push({ client, action: current === pick.id ? "same" : "set", by, location: pick, candidates: [] });
    else out.push({ client, action: candidates.length ? "ambiguous" : "none", by: null, location: null, candidates });
  }
  return out;
}
