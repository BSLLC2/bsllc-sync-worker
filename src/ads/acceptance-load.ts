// The rows behind the acceptance scorecard. SELECT only: the session is set
// read-only, and a read that fails is null ("could not read"), never empty.
import pg from "pg";
import { withVerifyFull } from "../db-url.js";
import { ACTOR_ID, formatScorecard, mask, scorecard, type AcceptanceRows } from "./acceptance.js";

export interface Db { query(sql: string, params?: unknown[]): Promise<{ rows: any[] }> }

export const ACCEPTANCE_QUERIES: Record<keyof AcceptanceRows, string> = {
  clients: `SELECT id, status, healthcare, to_jsonb(c)->>'budget_raise_auto' AS "budgetRaiseAuto" FROM clients c`,
  mappings: `SELECT client_id AS "clientId", source, enabled, external_id AS "externalId" FROM connector_mappings WHERE source IN ('google_ads','meta')`,
  actors: `SELECT id, enabled, granted_at AS "grantedAt" FROM automation_actors`,
  collections: `SELECT client_id AS "clientId", platform, account_id AS "accountId", status, started_at AS "startedAt", finished_at AS "finishedAt"
                  FROM ads_collection_runs WHERE started_at >= now() - interval '4 days'`,
  heartbeats: `SELECT job, ran_at AS "ranAt", ok, note FROM job_heartbeats WHERE job = 'ads_autonomy'`,
  findings: `SELECT id, client_id AS "clientId", platform, account_id AS "accountId", finding_type AS "findingType", status,
                    approved_by AS "approvedBy", approved_at AS "approvedAt", applied_at AS "appliedAt", first_seen_at AS "firstSeenAt",
                    change_payload_json AS "changePayloadJson", evidence_json AS "evidenceJson",
                    rollback_json AS "rollbackJson", outcomes_json AS "outcomesJson"
               FROM ads_findings`,
  events: `SELECT finding_id AS "findingId", action, note, detail_json AS "detailJson", at FROM ads_finding_events
            WHERE action IN ('auto_approved','approved','approved_under_consent','applied','apply_failed')`,
  decisions: `SELECT run_id AS "runId", decided_at AS "decidedAt", client_id AS "clientId", account_id AS "accountId",
                     finding_id AS "findingId", operation, mode, verdict, gates_json AS "gatesJson", spend_json AS "spendJson",
                     inputs_json AS "inputsJson", chosen_json AS "chosenJson", conflict_json AS "conflictJson"
                FROM ads_autonomy_decisions
               WHERE decided_at >= LEAST(now() - interval '2 days',
                       COALESCE((SELECT granted_at FROM automation_actors WHERE id = '${ACTOR_ID}'), now()))`,
  switches: `SELECT scope, client_id AS "clientId", operation, stopped, covers, set_at AS "setAt" FROM ads_autonomy_switches`,
  switchEvents: `SELECT action, at, detail_json AS "detailJson" FROM automation_actor_events WHERE action IN ('switch_stopped','switch_released')`,
  research: `SELECT client_id AS "clientId", completed_at AS "completedAt" FROM research_requests
              WHERE kind = 'discovery' AND status = 'done' AND result_json IS NOT NULL`,
  structure: `SELECT client_id AS "clientId", account_id AS "accountId", entity_kind AS kind, entity_id AS "entityId", parent_id AS "parentId",
                     campaign_id AS "campaignId", name, status, attrs_json AS "attrsJson", valid_from::text AS "validFrom", valid_to::text AS "validTo"
                FROM ads_structure_entities
               WHERE platform = 'google_ads' AND entity_kind IN ('campaign','keyword','ad')
                 AND client_id IN (SELECT client_id FROM ads_findings WHERE applied_at IS NOT NULL)`,
  convertedTerms: `SELECT client_id AS "clientId", account_id AS "accountId", campaign_id AS "campaignId", term, min(day) AS "firstDay"
                     FROM ads_search_term_days WHERE platform = 'google_ads' AND conversions > 0 GROUP BY 1, 2, 3, 4`,
  termScans: `SELECT account_id AS "accountId", ok FROM ads_search_term_scans WHERE platform = 'google_ads'`,
};

/** One at a time on one connection; each failure is its own null. */
export async function loadAcceptanceRows(db: Db, warn: (line: string) => void = console.log): Promise<AcceptanceRows> {
  const out: Record<string, unknown[] | null> = {};
  for (const [name, sql] of Object.entries(ACCEPTANCE_QUERIES)) {
    try {
      out[name] = (await db.query(sql)).rows;
    } catch (e) {
      out[name] = null;
      const code = (e as { code?: string })?.code;
      warn(`could not read ${name}: ${code ?? mask(e instanceof Error ? e.message : String(e))}`);
    }
  }
  return out as unknown as AcceptanceRows;
}

/** Loads and prints the scorecard on its own read-only connection. */
export async function printScorecard(databaseUrl: string, now: Date = new Date()): Promise<void> {
  const c = new pg.Client({ connectionString: withVerifyFull(databaseUrl), connectionTimeoutMillis: 15_000 });
  await c.connect();
  try {
    await c.query("SET default_transaction_read_only = on");
    await c.query("SET statement_timeout = 30000");
    console.log(`\n${formatScorecard(scorecard(await loadAcceptanceRows(c), now))}`);
  } finally {
    await c.end();
  }
}

/** For a job that must not be changed by it: a failure is printed, never thrown. */
export async function printScorecardSafely(print: () => Promise<void>): Promise<void> {
  try {
    await print();
  } catch (e) {
    console.log(`\nSCORECARD FAILED (the dry run above is unaffected): ${mask(e instanceof Error ? e.message : String(e))}`);
  }
}
