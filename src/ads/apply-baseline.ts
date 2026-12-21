/**
 * The before-baseline an apply is allowed to proceed on. Both matched windows
 * (14 and 28 days, ending the day before the change) must be READ. Any failed,
 * partial or unavailable read returns ok:false with the reason, and the caller
 * applies nothing. A window of zeros is never produced from a failed read.
 */
import { matchedWindows } from "./matched-windows.js";
import { VerifyReadError, type ReadKind } from "./read-state.js";

type Verifier = {
  verify(entityType: string, entityId: string, start: string, end: string): Promise<{ metrics: unknown }>;
};

export type BaselineWindows = Record<string, { windowStart: string; windowEnd: string; metrics: Record<string, number> }>;

export async function readApplyBaseline(
  adapter: Verifier, entityType: string, entityId: string, anchorAt: Date,
): Promise<
  | { ok: true; anchor: string; windows: BaselineWindows }
  | { ok: false; kind: ReadKind; reason: string }
> {
  const windows: BaselineWindows = {};
  try {
    for (const n of [14, 28]) {
      const mw = matchedWindows(anchorAt, n);
      const m = await adapter.verify(entityType, entityId, mw.beforeStart, mw.beforeEnd);
      windows[String(n)] = { windowStart: mw.beforeStart, windowEnd: mw.beforeEnd, metrics: m.metrics as Record<string, number> };
    }
  } catch (e) {
    const kind: ReadKind = e instanceof VerifyReadError ? e.kind : "failed";
    const msg = e instanceof Error ? e.message.slice(0, 200) : String(e);
    return { ok: false, kind, reason: `Could not read the before-metrics (${kind}: ${msg}), so the change was not made. It stays approved and is retried.` };
  }
  return { ok: true, anchor: matchedWindows(anchorAt, 14).anchor, windows };
}

/** Append an outcome only if none is recorded for that horizon. A re-run never
 *  adds a second row and never replaces a verdict already written. */
export function appendOutcomeOnce<T extends { horizonDays: number }>(existing: T[], entry: T): T[] {
  return existing.some((o) => o.horizonDays === entry.horizonDays) ? existing : [...existing, entry];
}
