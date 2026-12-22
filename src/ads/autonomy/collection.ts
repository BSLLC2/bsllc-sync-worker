// What one findings run managed to read of one account. R210, DESIGN section 4.
// A part whose query failed is 'failed'; a part this run does not read is
// 'not_applicable' with why. No rule reads this.
import { randomUUID } from "node:crypto";
import type { AuditInput } from "../rules.js";
import type { Db } from "./store.js";

/** Read part -> the query labels the adapter gives the reads behind it. */
const GOOGLE_PARTS: Record<string, string[]> = {
  campaigns: ["campaign 30d"],
  bid_strategies: ["portfolio bid strategies"],
  budgets: ["campaign 30d", "account time zone", "campaign status reasons", "daily spend by campaign"],
  search_terms: ["search terms", "search term spend 30d"],
  keywords: ["keyword list", "keywords", "keyword last spend"],
  negatives_campaign: ["negative keywords"],
  negatives_shared: ["shared negative list attachments", "shared negative list keywords"],
  negatives_account: ["account-level negative list", "account-level negative keywords"],
  ads: ["ads"],
  conversions: ["conversion tracking status", "conversion actions (with metrics)", "conversion actions (settings only)", "conversion lag", "daily conversions"],
};
const META_PARTS: Record<string, string[]> = {
  campaigns: ["meta insights"],
  budgets: ["meta insights", "meta campaigns"],
  conversions: ["meta insights"],
  ad_sets: ["meta insights", "meta ad sets", "meta ad set insights"],
};

export interface Collection {
  status: "complete" | "partial" | "failed";
  parts: Record<string, unknown>;
  note: string | null;
}

export function collectionOf(x: {
  platform: string;
  credentialed: boolean;
  /** Null when the read threw. */
  input: AuditInput | null;
  failedReads: ReadonlySet<string>;
  error?: string;
}): Collection {
  const meta = x.platform === "meta";
  const map = meta ? META_PARTS : GOOGLE_PARTS;
  const parts: Record<string, unknown> = {};
  const skip = (name: string, why: string) => { parts[name] = `not_applicable: ${why}`; };
  if (meta) {
    for (const n of ["search_terms", "keywords", "negatives_campaign", "negatives_shared", "negatives_account", "ads", "bid_strategies"]) {
      skip(n, "the Meta adapter does not read this");
    }
  }
  skip("change_history", "the findings run does not read it (ads-change-history does)");

  if (!x.input || !x.credentialed) {
    const why = x.input ? "no access token on the worker, so nothing was read" : (x.error ?? "the read failed").slice(0, 240);
    for (const n of Object.keys(map)) parts[n] = x.input ? `not_applicable: ${why}` : "failed";
    return { status: "failed", parts, note: why };
  }
  const known = new Set(Object.values(map).flat());
  for (const [name, labels] of Object.entries(map)) parts[name] = labels.some((l) => x.failedReads.has(l)) ? "failed" : "ok";
  // A failed read this table has no part for still has to show.
  const unknown = Array.from(x.failedReads).filter((l) => !known.has(l));
  if (unknown.length) parts.other = "failed";
  // Rows came back and none could be placed in a campaign: not read.
  if (x.input.existingNegatives != null && x.input.negativesByCampaign == null) parts.negatives_campaign = "failed";

  const failed = Object.keys(parts).filter((n) => parts[n] === "failed");
  const i = x.input;
  parts.rows = {
    campaigns: i.campaigns.length,
    ...(meta ? { ad_sets: i.adSets?.length ?? null } : {
      search_terms: i.searchTerms.length,
      keywords: i.keywords.length,
      keywords_held: i.existingKeywords?.length ?? null,
      negatives: i.existingNegatives?.size ?? null,
      ads: i.ads.length,
      conversion_actions: i.tracking?.actions?.length ?? null,
    }),
  };
  return {
    status: failed.includes("campaigns") ? "failed" : failed.length ? "partial" : "complete",
    parts,
    note: failed.length ? `Could not read: ${failed.join(", ")}.` : null,
  };
}

/** Never fatal: returns why the row was not written, for the log. */
export async function writeCollectionRun(
  db: Db,
  r: { runId: string; clientId: string; platform: string; accountId: string; startedAt: Date } & Collection,
): Promise<string | null> {
  try {
    await db.query(
      `INSERT INTO ads_collection_runs (id, run_id, client_id, platform, account_id, started_at, finished_at, status, parts_json, note)
       VALUES ($1,$2,$3,$4,$5,$6, now(), $7,$8,$9)`,
      [randomUUID(), r.runId, r.clientId, r.platform, r.accountId, r.startedAt.toISOString(), r.status, JSON.stringify(r.parts), r.note],
    );
    return null;
  } catch (e) {
    return `collection record not written: ${e instanceof Error ? e.message : e}`;
  }
}
