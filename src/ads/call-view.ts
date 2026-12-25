/**
 * GOOGLE'S CALL LOG (`call_view`): the one reader. Used by the OCH lead reconciliation (src/reconcile-och-leads.ts)
 * and by BS LLC's own daily ads job (src/read-ad-calls.ts). Google gives time, length, status and the caller's area
 * code, never the number.
 *
 * `call_view` rejects segments.date in this API version, so the resource is read plain and windowed by the caller on
 * `start_call_date_time` (account local time). Google keeps it for a limited period.
 */
export const CALL_VIEW_GAQL = `SELECT call_view.resource_name, call_view.call_duration_seconds, call_view.call_status,
      call_view.type, call_view.start_call_date_time, call_view.caller_area_code, call_view.caller_country_code,
      campaign.name FROM call_view`;

/** call_status: 2 missed, 3 received. */
export type CallStatus = "missed" | "received" | "unknown";
export interface AdCall {
  id: string; startedAt: string; durationSeconds: number | null;
  areaCode: string | null; countryCode: string | null; status: CallStatus; campaignName: string | null;
}

const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);

/** One row as stored. Null: no resource name or start time, so it cannot be kept once and only once. */
export function toAdCall(r: any): AdCall | null {
  const v = r?.call_view ?? {};
  const id = str(v.resource_name), startedAt = str(v.start_call_date_time);
  if (!id || !startedAt) return null;
  const secs = v.call_duration_seconds == null ? null : Number(v.call_duration_seconds);
  const s = String(v.call_status ?? "");
  return {
    id, startedAt, durationSeconds: secs != null && Number.isFinite(secs) ? secs : null,
    areaCode: v.caller_area_code != null ? str(String(v.caller_area_code)) : null,
    countryCode: v.caller_country_code != null ? str(String(v.caller_country_code)) : null,
    status: s === "2" || s === "MISSED" ? "missed" : s === "3" || s === "RECEIVED" ? "received" : "unknown",
    campaignName: str(r?.campaign?.name),
  };
}
