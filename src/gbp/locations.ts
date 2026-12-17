/**
 * A client can have several Business Profile locations (OCH: North and East). The connector row holds
 * their ids separated by commas; each is read on its own and stored under its own location id. The
 * account's one status line is the worst of them, and names any location that did not read.
 */
import { signalRun, type SignalRunOut } from "../signals/common.js";

/** "locations/1, 2;3" → the raw entries, one per location. Empty for blank. */
export const locationEntries = (raw: string | null | undefined): string[] =>
  (raw ?? "").split(/[,;\s]+/).map((s) => s.trim()).filter(Boolean);

const RANK: Record<string, number> = { error: 5, no_token: 4, no_key: 3, capped: 2, ok: 1, off: 0 };

export function combineRuns(runs: { id: string; run: SignalRunOut }[]): SignalRunOut {
  if (runs.length === 1) return runs[0]!.run;
  const worst = runs.reduce((a, b) => ((RANK[b.run.status] ?? 0) > (RANK[a.run.status] ?? 0) ? b : a));
  const bad = runs.filter((r) => r.run.status !== "ok" && r.run.status !== "capped");
  const detail = bad.length
    ? `${runs.length - bad.length} of ${runs.length} locations read. ${bad.map((r) => `Location ${r.id}: ${r.run.detail ?? r.run.status}`).join(" ")}`
    : `${runs.length} locations read.${runs.some((r) => r.run.detail) ? ` ${runs.filter((r) => r.run.detail).map((r) => `Location ${r.id}: ${r.run.detail}`).join(" ")}` : ""}`;
  const ends = runs.map((r) => r.run.windowEnd).filter((e): e is string => !!e).sort();
  const found = runs.map((r) => r.run.totalFound).filter((n): n is number => n !== null);
  return signalRun("gbp", worst.run.status, detail, {
    rows: runs.reduce((s, r) => s + r.run.rows, 0),
    capped: runs.some((r) => r.run.capped),
    totalFound: found.length ? Math.max(...found) : null,
    windowEnd: ends[0] ?? null,
  });
}
