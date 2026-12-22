// The last word before an automated change reaches a live account. PURE: rows
// in, a refusal sentence or null out. R210, DESIGN sections 3 and 4.

export const AUTOMATION_PREFIX = "automation:";
export const DECISION_MAX_AGE_MS = 24 * 3_600_000;
export const COLLECTION_MAX_AGE_MS = 30 * 3_600_000;

export const isAutomationApproval = (approvedBy: string | null | undefined): boolean =>
  (approvedBy ?? "").startsWith(AUTOMATION_PREFIX);

export interface SwitchRow {
  scope: string;
  client_id: string | null;
  operation: string | null;
  stopped: boolean;
  covers: string;
}

const no = (why: string) => `${why} Nothing was changed.`;

/** A stopped switch that matches this change. A scope or cover value nobody
 *  here knows is read as the wider one, so a typo stops rather than permits. */
export function switchRefusal(
  switches: SwitchRow[],
  x: { clientId: string; operation: string; automation: boolean },
): string | null {
  for (const s of switches) {
    if (!s.stopped) continue;
    if (s.covers === "automation" && !x.automation) continue;
    const client = s.client_id === x.clientId;
    const action = s.operation === x.operation;
    const hit = s.scope === "client" ? client
      : s.scope === "action" ? action
      : s.scope === "client_action" ? client && action
      : true;
    if (!hit) continue;
    const what = s.scope === "client" ? "for this client"
      : s.scope === "action" ? `for ${x.operation}`
      : s.scope === "client_action" ? `for ${x.operation} on this client`
      : "for every account";
    return no(`A stop switch is on ${what}${s.covers === "automation" ? " for automated changes" : ""}.`);
  }
  return null;
}

export interface AutomationFacts {
  mode: string | null;
  actor: { enabled: boolean; permissions: string[] } | null;
  operation: string;
  decision: { verdict: string; decidedAt: Date | string | null } | null;
  collection: { status: string; finishedAt: Date | string | null } | null;
  now: Date;
}

/** True only for a readable time that is not older than the limit. */
function fresh(at: Date | string | null, now: Date, maxMs: number): boolean {
  if (at == null) return false;
  const age = now.getTime() - new Date(at).getTime();
  return age < maxMs;
}

export function automationRecheck(f: AutomationFacts): string | null {
  if (f.mode !== "live") return no(`Automated changes are not switched on (mode is ${f.mode || "shadow"}).`);
  if (!f.actor?.enabled) return no("The automated approver is not enabled.");
  if (!f.actor.permissions.includes(f.operation)) return no(`The automated approver is not permitted to do ${f.operation}.`);
  if (!f.decision) return no("There is no recorded decision for this change.");
  if (f.decision.verdict !== "approved") return no(`The latest decision for this change is ${f.decision.verdict}, not approved.`);
  if (!fresh(f.decision.decidedAt, f.now, DECISION_MAX_AGE_MS)) return no("The decision to make this change is 24 hours old or more.");
  if (!f.collection) return no("There is no record that this account was read.");
  if (f.collection.status !== "complete") return no(`The latest read of this account was ${f.collection.status}, not complete.`);
  if (!fresh(f.collection.finishedAt, f.now, COLLECTION_MAX_AGE_MS)) return no("The latest read of this account is 30 hours old or more.");
  return null;
}
