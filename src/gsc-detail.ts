import type pg from "pg";

/**
 * Search Console detail: every page and every query the API returns, per
 * calendar month, plus page x query for the last 90 days. The dashboard used
 * to keep only the top 8 pages, so nobody could tell whether a new post works.
 *
 * Tables are the dashboard's (it declares them in ensureSchema); the worker
 * creates the same shape idempotently, as ads_google_recs does. A month is
 * replaced whole in one transaction, only after every page of the API read
 * succeeded, so a failed read leaves the earlier rows and never half a month.
 * A figure the API does not return is NULL, never 0.
 */

/** Rows per site per month per dimension. The API returns 25,000 rows per request. */
export const GSC_PAGE_SIZE = 25_000;
export const GSC_MONTH_ROW_CAP = 25_000;
/** page x query for the trailing 90 days: a smaller cap, it is the widest cut. */
export const GSC_PAGE_QUERY_ROW_CAP = 50_000;

export const GSC_DETAIL_DDL = [
  `CREATE TABLE IF NOT EXISTS gsc_page_month (
     client_id    TEXT NOT NULL,
     site_url     TEXT NOT NULL,
     month        DATE NOT NULL,
     page         TEXT NOT NULL,
     clicks       INTEGER,
     impressions  INTEGER,
     ctr          DOUBLE PRECISION,
     position     DOUBLE PRECISION,
     synced_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
     PRIMARY KEY (client_id, month, page)
   )`,
  `CREATE TABLE IF NOT EXISTS gsc_query_month (
     client_id    TEXT NOT NULL,
     site_url     TEXT NOT NULL,
     month        DATE NOT NULL,
     query        TEXT NOT NULL,
     clicks       INTEGER,
     impressions  INTEGER,
     ctr          DOUBLE PRECISION,
     position     DOUBLE PRECISION,
     synced_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
     PRIMARY KEY (client_id, month, query)
   )`,
  `CREATE TABLE IF NOT EXISTS gsc_page_query_90d (
     client_id    TEXT NOT NULL,
     site_url     TEXT NOT NULL,
     page         TEXT NOT NULL,
     query        TEXT NOT NULL,
     clicks       INTEGER,
     impressions  INTEGER,
     ctr          DOUBLE PRECISION,
     position     DOUBLE PRECISION,
     window_start DATE NOT NULL,
     window_end   DATE NOT NULL,
     synced_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
     PRIMARY KEY (client_id, page, query)
   )`,
  `CREATE INDEX IF NOT EXISTS idx_gsc_page_month_client ON gsc_page_month (client_id, page)`,
  `CREATE INDEX IF NOT EXISTS idx_gsc_query_month_client ON gsc_query_month (client_id, query)`,
];

export interface GscDetailRow { keys: string[]; clicks: number | null; impressions: number | null; ctr: number | null; position: number | null }

const numOrNull = (v: unknown): number | null => {
  if (v == null || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

/** Maps the API's rows; a row with a missing or empty key is dropped. */
export function parseRows(json: any, keyCount: number): GscDetailRow[] {
  const out: GscDetailRow[] = [];
  for (const r of json?.rows ?? []) {
    const keys: string[] = Array.isArray(r?.keys) ? r.keys.map(String) : [];
    if (keys.length !== keyCount || keys.some((k) => !k)) continue;
    out.push({ keys, clicks: numOrNull(r.clicks), impressions: numOrNull(r.impressions), ctr: numOrNull(r.ctr), position: numOrNull(r.position) });
  }
  return out;
}

export type PostFn = (body: Record<string, unknown>) => Promise<any>;

/** Pages through the API with startRow until a short page or the cap. Throws on any failed page. */
export async function fetchAllRows(
  post: PostFn, startDate: string, endDate: string, dimensions: string[], cap: number,
): Promise<{ rows: GscDetailRow[]; capped: boolean }> {
  const rows: GscDetailRow[] = [];
  let startRow = 0;
  while (rows.length < cap) {
    const rowLimit = Math.min(GSC_PAGE_SIZE, cap - rows.length);
    const json = await post({ startDate, endDate, dimensions, dataState: "final", rowLimit, startRow });
    const got: any[] = json?.rows ?? [];
    rows.push(...parseRows(json, dimensions.length));
    if (got.length < rowLimit) return { rows, capped: false };
    startRow += got.length;
  }
  return { rows, capped: true };
}

/** Each calendar month touched by [start, end]: whole month from its first day (a month is replaced whole), end clipped to the range. */
export function monthRanges(start: string, end: string): Array<{ month: string; start: string; end: string }> {
  const out: Array<{ month: string; start: string; end: string }> = [];
  let y = Number(start.slice(0, 4)), m = Number(start.slice(5, 7));
  const iso = (d: Date) => d.toISOString().slice(0, 10);
  for (;;) {
    const first = new Date(Date.UTC(y, m - 1, 1));
    if (iso(first) > end) break;
    const last = new Date(Date.UTC(y, m, 0));
    out.push({ month: iso(first), start: iso(first), end: iso(last) > end ? end : iso(last) });
    m++; if (m > 12) { m = 1; y++; }
  }
  return out;
}

export async function ensureGscDetailTables(c: pg.Client): Promise<void> {
  for (const ddl of GSC_DETAIL_DDL) await c.query(ddl);
}

const cols = (rows: GscDetailRow[], i: number) => rows.map((r) => r.keys[i]);
const nums = (rows: GscDetailRow[], k: "clicks" | "impressions" | "ctr" | "position") => rows.map((r) => r[k]);

async function replaceMonth(c: pg.Client, table: "gsc_page_month" | "gsc_query_month", keyCol: "page" | "query",
  clientId: string, siteUrl: string, month: string, rows: GscDetailRow[]): Promise<void> {
  await c.query("BEGIN");
  try {
    await c.query(`DELETE FROM ${table} WHERE client_id = $1 AND month = $2`, [clientId, month]);
    for (let i = 0; i < rows.length; i += 5000) {
      const part = rows.slice(i, i + 5000);
      await c.query(
        `INSERT INTO ${table} (client_id, site_url, month, ${keyCol}, clicks, impressions, ctr, position)
         SELECT $1, $2, $3::date, k, cl::int, im::int, ct, ps FROM unnest($4::text[], $5::float8[], $6::float8[], $7::float8[], $8::float8[]) AS t(k, cl, im, ct, ps)
         ON CONFLICT (client_id, month, ${keyCol}) DO UPDATE SET clicks = EXCLUDED.clicks, impressions = EXCLUDED.impressions,
           ctr = EXCLUDED.ctr, position = EXCLUDED.position, site_url = EXCLUDED.site_url, synced_at = now()`,
        [clientId, siteUrl, month, cols(part, 0), nums(part, "clicks"), nums(part, "impressions"), nums(part, "ctr"), nums(part, "position")]);
    }
    await c.query("COMMIT");
  } catch (e) { await c.query("ROLLBACK"); throw e; }
}

async function replacePageQuery(c: pg.Client, clientId: string, siteUrl: string, ws: string, we: string, rows: GscDetailRow[]): Promise<void> {
  await c.query("BEGIN");
  try {
    await c.query(`DELETE FROM gsc_page_query_90d WHERE client_id = $1`, [clientId]);
    for (let i = 0; i < rows.length; i += 5000) {
      const part = rows.slice(i, i + 5000);
      await c.query(
        `INSERT INTO gsc_page_query_90d (client_id, site_url, page, query, clicks, impressions, ctr, position, window_start, window_end)
         SELECT $1, $2, p, q, cl::int, im::int, ct, ps, $3::date, $4::date FROM unnest($5::text[], $6::text[], $7::float8[], $8::float8[], $9::float8[], $10::float8[]) AS t(p, q, cl, im, ct, ps)
         ON CONFLICT (client_id, page, query) DO NOTHING`,
        [clientId, siteUrl, ws, we, cols(part, 0), cols(part, 1), nums(part, "clicks"), nums(part, "impressions"), nums(part, "ctr"), nums(part, "position")]);
    }
    await c.query("COMMIT");
  } catch (e) { await c.query("ROLLBACK"); throw e; }
}

export interface DetailResult { pages: number; queries: number; pageQueries: number; capped: string[] }

/** Fetch then store, one site. Throws on any failed read; nothing is replaced before all pages of a cut are in. */
export async function importSiteDetail(
  c: pg.Client | null, post: PostFn, clientId: string, siteUrl: string,
  months: Array<{ month: string; start: string; end: string }>, pq: { start: string; end: string } | null,
): Promise<DetailResult> {
  const res: DetailResult = { pages: 0, queries: 0, pageQueries: 0, capped: [] };
  for (const w of months) {
    for (const [dim, table] of [["page", "gsc_page_month"], ["query", "gsc_query_month"]] as const) {
      const { rows, capped } = await fetchAllRows(post, w.start, w.end, [dim], GSC_MONTH_ROW_CAP);
      if (capped) res.capped.push(`${dim} ${w.month.slice(0, 7)}`);
      if (c) await replaceMonth(c, table, dim, clientId, siteUrl, w.month, rows);
      if (dim === "page") res.pages += rows.length; else res.queries += rows.length;
    }
  }
  if (pq) {
    const { rows, capped } = await fetchAllRows(post, pq.start, pq.end, ["page", "query"], GSC_PAGE_QUERY_ROW_CAP);
    if (capped) res.capped.push("page x query 90d");
    if (c) await replacePageQuery(c, clientId, siteUrl, pq.start, pq.end, rows);
    res.pageQueries = rows.length;
  }
  return res;
}
