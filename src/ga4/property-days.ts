/**
 * GA4 whole-property sessions BY DAY (R168), for the app's month-to-date column.
 *
 * Whole property, no filter: the same scope as the monthly `ga4.sessions`, so a
 * day here adds up to that month, not to a channel slice.
 *
 * Rules:
 *  · Every day in [start, end] gets a row. GA4 returns no row for a day with no
 *    sessions, and the span was read in full, so the day is an explicit 0.
 *  · A read at the row limit, or one we cannot parse, writes NOTHING: a list cut
 *    short and read as whole would turn every missing day into a nought.
 *  · A failed read writes a failure on the scan row and leaves coverage where it was.
 *
 * Pure except the two store functions, which take a pg client.
 */
import { randomUUID } from "node:crypto";
import type pg from "pg";
import { addDays, coverageAfter } from "../ads/daily-metrics.js";

/** The row limit asked of GA4. One row per day, so a window is ~70 rows; reaching this means the answer is not what we asked for. */
export const DAY_ROW_LIMIT = 1000;

export interface DayWindow { start: string; end: string }
export interface DayRow { day: string; sessions: number }
export type DayOutcome = { ok: true; rows: DayRow[] } | { ok: false; refused: string };

/** GA4 "YYYYMMDD" to "YYYY-MM-DD", or null when it is not a date. */
export function dayFromGa4(raw: unknown): string | null {
  const m = /^(\d{4})(\d{2})(\d{2})$/.exec(String(raw ?? "").trim());
  if (!m) return null;
  const iso = `${m[1]}-${m[2]}-${m[3]}`;
  const d = new Date(`${iso}T00:00:00Z`);
  return Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== iso ? null : iso;
}

/** First day of LAST month (UTC) through yesterday (UTC). `today` is the UTC day the run starts. */
export function dayWindow(today: string): DayWindow {
  const [y, m] = today.split("-").map(Number) as [number, number];
  const start = m === 1 ? `${y - 1}-12-01` : `${y}-${String(m - 1).padStart(2, "0")}-01`;
  return { start, end: addDays(today, -1) };
}

/** A GA4 runReport answer into one row per day of the window, or a refusal that says why. */
export function propertyDays(report: any, window: DayWindow): DayOutcome {
  if (!report || typeof report !== "object") return { ok: false, refused: "the answer was not a report" };
  if (window.end < window.start) return { ok: false, refused: "the window is empty" };
  const rows: unknown = report.rows ?? [];
  if (!Array.isArray(rows)) return { ok: false, refused: "rows was not a list" };
  if (rows.length >= DAY_ROW_LIMIT) return { ok: false, refused: `the read came back at the ${DAY_ROW_LIMIT}-row limit, so it cannot be called complete` };
  const seen = new Map<string, number>();
  for (const r of rows as any[]) {
    const day = dayFromGa4(r?.dimensionValues?.[0]?.value);
    const raw = r?.metricValues?.[0]?.value;
    const n = Number(raw);
    if (!day || raw == null || !Number.isFinite(n) || n < 0) return { ok: false, refused: "a row had no usable date or session count" };
    if (day < window.start || day > window.end) continue;
    seen.set(day, (seen.get(day) ?? 0) + Math.round(n));
  }
  const out: DayRow[] = [];
  for (let d = window.start; d <= window.end; d = addDays(d, 1)) out.push({ day: d, sessions: seen.get(d) ?? 0 });
  return { ok: true, rows: out };
}

/** The runReport body for the days read: date x sessions, explicit range, no filter. */
export function dayReportBody(window: DayWindow): object {
  return {
    dateRanges: [{ startDate: window.start, endDate: window.end }],
    dimensions: [{ name: "date" }],
    metrics: [{ name: "sessions" }],
    orderBys: [{ dimension: { dimensionName: "date" } }],
    limit: DAY_ROW_LIMIT,
  };
}

// ── Store ───────────────────────────────────────────────────────────────────
/** Same columns as the dashboard's ensureSchema (v342). */
export async function ensurePropertyDayTables(c: pg.Client): Promise<void> {
  await c.query(`
    CREATE TABLE IF NOT EXISTS ga4_property_days (
      id TEXT PRIMARY KEY, client_id TEXT NOT NULL, day TEXT NOT NULL, sessions INTEGER,
      synced_at TIMESTAMPTZ NOT NULL DEFAULT now());
    CREATE UNIQUE INDEX IF NOT EXISTS uq_ga4_property_days ON ga4_property_days (client_id, day);
    CREATE TABLE IF NOT EXISTS ga4_property_day_scans (
      id TEXT PRIMARY KEY, client_id TEXT NOT NULL, covered_from TEXT NOT NULL, covered_to TEXT NOT NULL,
      last_scan_at TIMESTAMPTZ NOT NULL DEFAULT now(), ok BOOLEAN NOT NULL DEFAULT true,
      rows_read INTEGER NOT NULL DEFAULT 0, note TEXT);
    CREATE UNIQUE INDEX IF NOT EXISTS uq_ga4_property_day_scans_client ON ga4_property_day_scans (client_id);`);
}

async function loadCoverage(c: pg.Client, clientId: string) {
  const { rows } = await c.query<{ covered_from: string; covered_to: string }>(
    `SELECT covered_from, covered_to FROM ga4_property_day_scans WHERE client_id = $1`, [clientId]);
  return rows[0] ? { coveredFrom: rows[0].covered_from, coveredTo: rows[0].covered_to } : null;
}

/** Upsert the days and move the coverage, in one transaction. */
export async function storePropertyDays(c: pg.Client, clientId: string, rows: readonly DayRow[], window: DayWindow, note: string): Promise<{ coveredFrom: string; restarted: boolean }> {
  await c.query("BEGIN");
  try {
    for (const r of rows) {
      await c.query(
        `INSERT INTO ga4_property_days (id, client_id, day, sessions, synced_at) VALUES ($1,$2,$3,$4, now())
         ON CONFLICT (client_id, day) DO UPDATE SET sessions = EXCLUDED.sessions, synced_at = now()`,
        [randomUUID(), clientId, r.day, r.sessions]);
    }
    const prev = await loadCoverage(c, clientId);
    const cov = coverageAfter(prev, window);
    await c.query(
      `INSERT INTO ga4_property_day_scans (id, client_id, covered_from, covered_to, last_scan_at, ok, rows_read, note)
       VALUES ($1,$2,$3,$4, now(), true, $5, $6)
       ON CONFLICT (client_id) DO UPDATE SET covered_from = EXCLUDED.covered_from, covered_to = EXCLUDED.covered_to,
         last_scan_at = now(), ok = true, rows_read = EXCLUDED.rows_read, note = EXCLUDED.note`,
      [randomUUID(), clientId, cov.coveredFrom, window.end, rows.length, note.slice(0, 400)]);
    await c.query("COMMIT");
    return cov;
  } catch (e) {
    await c.query("ROLLBACK").catch(() => {});
    throw e;
  }
}

/** A failed read: ok = false with the reason; coverage stays. A first-ever failure writes an empty span. */
export async function recordPropertyDayFailure(c: pg.Client, clientId: string, today: string, why: string): Promise<void> {
  await c.query(
    `INSERT INTO ga4_property_day_scans (id, client_id, covered_from, covered_to, last_scan_at, ok, rows_read, note)
     VALUES ($1,$2,$3,$4, now(), false, 0, $5)
     ON CONFLICT (client_id) DO UPDATE SET last_scan_at = now(), ok = false, note = EXCLUDED.note`,
    [randomUUID(), clientId, today, addDays(today, -1), `read failed: ${why}`.slice(0, 400)]);
}
