/** The daily run of the CRM deals upload (R213). Not a second uploader: it calls runClient, with the daily rules. */
import { CRM_DEALS_DEFAULT_ACTION, CRM_DEALS_SLUG, CRM_DEALS_SOURCE } from "./crm-deals.js";
import type { AllowEntry, RunMode } from "./offline-upload.js";
import { runClient, type ClientOutcome, type RunDeps } from "./offline-upload-run.js";

/** Only BS LLC's CRM entry, never a sales sheet: those wait on their own owner steps. */
export function crmDailyList(allow: Record<string, AllowEntry>, action: string | undefined): Record<string, AllowEntry> {
  const own = allow[CRM_DEALS_SLUG];
  return { [CRM_DEALS_SLUG]: own?.source === CRM_DEALS_SOURCE ? own : { action: action?.trim() || CRM_DEALS_DEFAULT_ACTION, source: CRM_DEALS_SOURCE } };
}

/** Send mode validates first in the same run, so the 14 day rule holds without a person. A refusal stops the send. */
export async function runDaily(entry: AllowEntry, mode: RunMode, deps: RunDeps): Promise<ClientOutcome> {
  const d = { ...deps, clickOnly: true };
  if (mode !== "send") return runClient(CRM_DEALS_SLUG, entry, mode, d);
  const v = await runClient(CRM_DEALS_SLUG, entry, "validate", d);
  if (v.status !== "validated" || v.rejected > 0) return { ...v, status: "stopped", stop: v.stop ?? "Google refused rows at the check, so nothing was sent." };
  if (v.ready === 0) return { ...v, status: "sent" };
  return runClient(CRM_DEALS_SLUG, entry, "send", d);
}
