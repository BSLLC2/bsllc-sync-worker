/**
 * npm run match-gbp [-- --apply]
 *
 * Lists every Business Profile location each saved sign-in (GBP_TOKENS_JSON) can see, matches them to
 * OS clients (website, then exact name), and with --apply records the matched location ids in
 * connector_mappings (source 'gbp'). Churned clients are never touched. Ambiguous and unmatched clients
 * are listed for a person. --pick="Client name=location id;..." records a person's choice. Read-only toward Google: only GETs and the token exchange.
 */
import "dotenv/config";
import { appendFileSync } from "node:fs";
import pg from "pg";
import { HttpError, getJson, realFetch } from "./page-behaviour/http.js";
import { describeGbpTokens, gbpOAuthClient, gbpRefreshTokens } from "./signals/secrets.js";
import { exchangeRefreshToken } from "./gbp/api.js";
import { applyPick, matchLocations, type MatchClient, type SeenLocation } from "./gbp-match/match.js";

const ACCOUNTS = "https://mybusinessaccountmanagement.googleapis.com/v1/accounts";
const INFO = "https://mybusinessbusinessinformation.googleapis.com/v1";
const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
const why = (e: unknown) => (e instanceof HttpError ? `${e.status} ${e.body.replace(/\s+/g, " ").slice(0, 160)}` : String(e).slice(0, 160));

async function listFor(signIn: string, token: string): Promise<SeenLocation[]> {
  const out: SeenLocation[] = [];
  let pageToken = "";
  const accounts: string[] = [];
  do {
    const j = (await getJson(realFetch, `${ACCOUNTS}?pageSize=20${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ""}`, auth(token), "Business Profile accounts")) as { accounts?: { name?: string }[]; nextPageToken?: string };
    for (const a of j.accounts ?? []) if (a.name) accounts.push(a.name);
    pageToken = j.nextPageToken ?? "";
  } while (pageToken);
  for (const acc of accounts) {
    let next = "";
    try {
      do {
        const j = (await getJson(realFetch, `${INFO}/${acc}/locations?readMask=name,title,websiteUri&pageSize=100${next ? `&pageToken=${encodeURIComponent(next)}` : ""}`, auth(token), "Business Profile locations")) as { locations?: { name?: string; title?: string; websiteUri?: string }[]; nextPageToken?: string };
        for (const l of j.locations ?? []) {
          const id = (l.name ?? "").replace(/^locations\//, "");
          if (/^\d+$/.test(id)) out.push({ signIn, id, title: l.title ?? "", website: l.websiteUri ?? null });
        }
        next = j.nextPageToken ?? "";
      } while (next);
    } catch (e) { console.log(`${signIn}: could not list ${acc}: ${why(e)}`); }
  }
  return out;
}

async function main() {
  const apply = process.argv.includes("--apply");
  const url = process.env.DATABASE_URL?.trim();
  if (!url) throw new Error("Missing required env var DATABASE_URL.");
  const oauth = gbpOAuthClient();
  if (!oauth) throw new Error("GBP_OAUTH_CLIENT_JSON is not set.");
  console.log(describeGbpTokens());
  const tokens = gbpRefreshTokens();
  if (!tokens.size) throw new Error("GBP_TOKENS_JSON has no sign-in.");

  const seen: SeenLocation[] = [];
  const doneRefresh = new Set<string>();
  for (const [who, refresh] of tokens) {
    if (doneRefresh.has(refresh)) continue;
    doneRefresh.add(refresh);
    try {
      const t = await exchangeRefreshToken(realFetch, oauth, refresh);
      const got = await listFor(who, t);
      console.log(`${who}: ${got.length} locations`);
      seen.push(...got);
    } catch (e) { console.log(`${who}: could not list: ${why(e)}`); }
  }

  const c = new pg.Client({ connectionString: url });
  await c.connect();
  try {
    const clients = (await c.query<{ id: string; name: string; status: string; seo_domain: string | null; current: string | null }>(
      `SELECT c.id, c.name, c.status, c.seo_domain,
              (SELECT cm.external_id FROM connector_mappings cm WHERE cm.client_id = c.id AND cm.source = 'gbp' ORDER BY cm.updated_at DESC LIMIT 1) AS current
         FROM clients c WHERE c.status <> 'churned' ORDER BY c.name`)).rows
      .map((r): MatchClient => ({ id: r.id, name: r.name, status: r.status, seoDomain: r.seo_domain, current: r.current }));
    const results = matchLocations(clients, seen);
    const picks = (process.argv.find((a) => a.startsWith("--pick="))?.slice(7) ?? "").split(";").map((x) => x.trim()).filter(Boolean);
    for (const p of picks) { const no = applyPick(results, clients, seen, p); console.log(no ? `Pick refused: ${no}` : `Pick accepted: ${p}`); }
    const lines: string[] = [`${apply ? "" : "(dry run) "}${seen.length} locations seen; ${clients.length} clients`, "", "| Client | Result | Location | Was |", "|---|---|---|---|"];
    let set = 0;
    for (const r of results) {
      if (r.action === "none") continue;
      const loc = r.location ? `${(r.ids ?? [r.location.id]).join("+")} (${r.location.title.slice(0, 50)}, by ${r.by}, ${r.location.signIn})` : r.candidates.map((l) => `${l.id} ${l.title.slice(0, 40)}`).join("; ");
      lines.push(`| ${r.client.name} | ${r.action} | ${loc} | ${r.client.current ?? "none"} |`);
      if (r.action !== "set" || !apply) continue;
      const note = `Matched by ${r.by} to "${r.location!.title.slice(0, 80)}" via ${r.location!.signIn} (match-gbp ${new Date().toISOString().slice(0, 10)}).`;
      const upd = await c.query(`UPDATE connector_mappings SET external_id = $2, enabled = true, notes = $3, updated_at = now() WHERE client_id = $1 AND source = 'gbp'`, [r.client.id, (r.ids ?? [r.location!.id]).join(","), note]);
      if (!upd.rowCount) await c.query(`INSERT INTO connector_mappings (id, client_id, source, external_id, enabled, notes, created_at, updated_at) VALUES (gen_random_uuid()::text, $1, 'gbp', $2, true, $3, now(), now())`, [r.client.id, (r.ids ?? [r.location!.id]).join(","), note]);
      set += 1;
    }
    const unmatched = results.filter((r) => r.action === "none").map((r) => r.client.name);
    lines.push("", `${apply ? "Recorded" : "Would record"} ${apply ? set : results.filter((r) => r.action === "set").length} location ids; ${results.filter((r) => r.action === "same").length} already right; ${results.filter((r) => r.action === "ambiguous").length} need a person.`);
    lines.push(`No profile found for: ${unmatched.join(", ") || "none"}`);
    const taken = new Set(results.flatMap((r) => r.ids ?? (r.location ? [r.location.id] : [])));
    const orphans = [...new Map(seen.map((l) => [l.id, l])).values()].filter((l) => !taken.has(l.id));
    lines.push(`Profiles matched to no client: ${orphans.length}`);
    for (const l of orphans) lines.push(`- ${l.id} ${l.title.slice(0, 60)} (${l.signIn})`);
    console.log(lines.join("\n"));
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, lines.join("\n") + "\n");
  } finally { await c.end(); }
}

main().catch((e) => { console.error(String(e instanceof Error ? e.message : e).slice(0, 300)); process.exit(1); });
