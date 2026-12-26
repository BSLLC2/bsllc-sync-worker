#!/usr/bin/env tsx
/**
 * Guard for the Meta apply path. No network, no token: fetch is a fake and every
 * id and figure is invented.
 */
import { MetaAdapter } from "./ads/meta-adapter.js";
import { evaluate, type AuditInput } from "./ads/rules.js";
import { budgetMoveRefusal, adsetPauseRefusal } from "./ads/meta-apply-guards.js";

let failed = 0;
const check = (name: string, ok: boolean, extra = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : "  " + extra}`);
  if (!ok) failed++;
};

interface Call { method: string; url: string; body: URLSearchParams | null }
function fake(state: Record<string, any>, calls: Call[], failPost = false): typeof fetch {
  return (async (url: any, init?: any) => {
    const u = String(url);
    const id = (u.split("/").pop() ?? "").split("?")[0] ?? "";
    const isPost = init?.method === "POST";
    calls.push({ method: isPost ? "POST" : "GET", url: u, body: isPost ? (init.body as URLSearchParams) : null });
    if (isPost) {
      if (failPost) return { ok: false, status: 400, json: async () => ({ error: { message: "invalid" } }) } as Response;
      const b = init.body as URLSearchParams;
      if (!b.get("execution_options")) {
        if (b.get("status")) state[id].status = b.get("status");
        if (b.get("daily_budget")) state[id].daily_budget = b.get("daily_budget");
      }
      return { ok: true, status: 200, json: async () => ({ success: true }) } as Response;
    }
    return { ok: true, status: 200, json: async () => ({ id, ...state[id] }) } as Response;
  }) as unknown as typeof fetch;
}
const mk = (state: Record<string, any>, calls: Call[], token: string | null = "TEST", failPost = false) =>
  new MetaAdapter({ accessToken: token }, () => {}, fake(state, calls, failPost));

async function main() {
  // pure guards
  check("budget +20% passes", budgetMoveRefusal(10000, 12000) === null);
  check("budget -20% passes", budgetMoveRefusal(10000, 8000) === null);
  check("budget +25% refused", budgetMoveRefusal(10000, 12500) !== null);
  check("budget -30% refused", budgetMoveRefusal(10000, 7000) !== null);
  check("budget from nothing refused", budgetMoveRefusal(0, 100) !== null);
  check("pause accepts PAUSED", adsetPauseRefusal({ adsetId: "123", status: "PAUSED" }) === null);
  check("activate refused", adsetPauseRefusal({ adsetId: "123", status: "ACTIVE" }) !== null);
  check("non-numeric id refused", adsetPauseRefusal({ adsetId: "12/3", status: "PAUSED" }) !== null);

  // dormant
  const d = await mk({}, [], null).apply("adset_status", [{ adsetId: "1", status: "PAUSED" }]);
  check("no token: refused", !d.ok && /dormant/.test(d.message));

  // pause: validate first, then apply, prior kept, rollback restores
  {
    const state = { "111": { name: "A", status: "ACTIVE" } }; const calls: Call[] = [];
    const a = mk(state, calls);
    const body = [{ adsetId: "111", status: "PAUSED" }];
    const v = await a.validate("adset_status", body);
    check("pause validate is server-side and writes nothing", v.ok && v.serverValidated && state["111"].status === "ACTIVE");
    check("validate sent validate_only", calls.some((c) => c.body?.get("execution_options") === '["validate_only"]'));
    const r = await a.apply("adset_status", body);
    check("pause applied", r.ok && state["111"].status === "PAUSED");
    check("pause prior value kept", JSON.stringify(r.priorValues) === JSON.stringify([{ adsetId: "111", status: "ACTIVE" }]));
    const rb = await a.rollback(r.priorValues);
    check("pause rolled back", rb.ok && state["111"].status === "ACTIVE");
  }
  // already paused: nothing to do
  {
    const state = { "112": { name: "B", status: "PAUSED" } };
    const r = await mk(state, []).apply("adset_status", [{ adsetId: "112", status: "PAUSED" }]);
    check("already-paused ad set refused, no prior values", !r.ok && r.priorValues === null);
  }
  // meta rejects the validation
  {
    const v = await mk({ "113": { status: "ACTIVE" } }, [], "TEST", true).validate("adset_status", [{ adsetId: "113", status: "PAUSED" }]);
    check("failed validate_only blocks the change", !v.ok);
  }
  // budget
  {
    const state = { "200": { name: "C", daily_budget: "10000" } }; const calls: Call[] = [];
    const a = mk(state, calls);
    const ok = [{ campaignId: "200", newDailyUsd: 110, fromDailyMinor: 10000 }];
    check("budget +10% validates", (await a.validate("budgets", ok)).ok);
    const r = await a.apply("budgets", ok);
    check("budget +10% applied with prior", r.ok && state["200"].daily_budget === "11000" && (r.priorValues as any)[0].dailyBudgetMinor === 10000);
    const rb = await a.rollback(r.priorValues);
    check("budget rolled back", rb.ok && state["200"].daily_budget === "10000");
    const big = [{ campaignId: "200", newDailyUsd: 125, fromDailyMinor: 10000 }];
    check("budget +25% refused at validate", !(await a.validate("budgets", big)).ok);
    const rbig = await a.apply("budgets", big);
    check("budget +25% refused at apply, nothing written", !rbig.ok && state["200"].daily_budget === "10000");
    const stale = await a.apply("budgets", [{ campaignId: "200", newDailyUsd: 105, fromDailyMinor: 9000 }]);
    check("stale proposal refused", !stale.ok && /moved it since/.test(stale.message));
    check("missing starting budget refused", !(await a.validate("budgets", [{ campaignId: "200", newDailyUsd: 100 }])).ok);
  }
  // partial failure keeps what was done
  {
    const state = { "300": { name: "D", status: "ACTIVE" }, "301": { name: "E", status: "PAUSED" } };
    const r = await mk(state, []).apply("adset_status", [{ adsetId: "300", status: "PAUSED" }, { adsetId: "301", status: "PAUSED" }]);
    check("partial failure returns applied priors for undo", !r.ok && Array.isArray(r.priorValues) && r.priorValues.length === 1);
  }

  // rules.ts -> applier: what the rules propose must be accepted by the applier
  {
    const camp = {
      id: "555", name: "Leads - Core", channelType: "OUTCOME_LEADS", resourceName: null,
      bidStrategyType: "MANUAL_CPC", hasBidTarget: false,
      dailyBudgetMicros: 80_000_000, budgetResourceName: null,
      costMicros: 2_400_000_000, clicks: 1180, impressions: 41000, conversions: 36,
      impressionShare: 0.42, budgetLostShare: 0.31, rankLostShare: 0.27,
    };
    const base = { economics: { customerValueCents: null, customerValueFromClient: false, closeRatePct: null, cplCeilingCents: null, cplCeilingMonth: null, adBudgetMonthlyCents: 10_000_000, capacity: "yes", confirmedByCampaign: { "555": { valueCents: 5_000_000, sales: 6, costCents: 300_000 } } }, accountId: "1", windowStart: "2026-06-13", windowEnd: "2026-09-10", campaigns: [camp],
      searchTerms: [], keywords: [], ads: [], existingNegatives: null, protectedPatterns: [], negativesByCampaign: new Map(), tracking: { status: "CONVERSION_TRACKING_MANAGED_BY_SELF", actions: [{ id: "500", name: "Contact form", status: "ENABLED", category: "SUBMIT_LEAD_FORM", actionType: "WEBPAGE", primaryForGoal: true, countsIntoConversionsColumn: true, conversionsInWindow: 40, defaultValue: null, alwaysUseDefaultValue: null }] } } as unknown as AuditInput;
    const budgetOf = (platform: "meta" | "google_ads") =>
      evaluate({ ...base, platform, campaigns: [{ ...camp, budgetResourceName: platform === "meta" ? null : "customers/1/campaignBudgets/9" }] }).find((f) => f.changePayload?.op === "budgets")?.changePayload;
    const mp = budgetOf("meta");
    const gp = budgetOf("google_ads");
    check("meta budget finding is proposed", mp != null);
    const item = (mp?.body as any[] | undefined)?.[0];
    check("meta payload carries campaignId and fromDailyMinor", item?.campaignId === "555" && item?.fromDailyMinor === 8000, JSON.stringify(item));
    check("meta raise is at most +20%", item != null && budgetMoveRefusal(item.fromDailyMinor, Math.round(item.newDailyUsd * 100)) === null);
    const state = { "555": { name: "Leads - Core", daily_budget: "8000" } };
    const a = mk(state, []);
    const v = mp ? await a.validate("budgets", mp.body) : { ok: false };
    check("applier accepts the rules' meta proposal", v.ok);
    const r = mp ? await a.apply("budgets", mp.body) : { ok: false } as any;
    check("applier applies it", r.ok && state["555"].daily_budget === "9600");
    const gItem = (gp?.body as any[] | undefined)?.[0];
    check("google payload unchanged (+25%, by name)", gItem?.campaign === "Leads - Core" && gItem?.newDailyUsd === 100 && gItem?.campaignId === undefined, JSON.stringify(gItem));
  }
  check("unknown op refused", !(await mk({}, []).apply("targeting", [])).ok);
  check("empty rollback record refused", !(await mk({}, []).rollback([{ junk: 1 }])).ok);

  if (failed) { console.log(`\n${failed} check(s) failed`); process.exit(1); }
  console.log("\nall checks passed");
}
main();
