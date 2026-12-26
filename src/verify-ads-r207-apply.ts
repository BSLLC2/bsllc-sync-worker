/**
 * The real apply step (ads-apply-approved main) over a fake Google client and a
 * real throwaway database with the dashboard's own table definitions.
 *   R207_TEST_DB=postgres://…  (or CI's ADS_VERIFY_DATABASE_URL)
 *   npx tsx src/verify-ads-r207-apply.ts
 */
import { readFileSync } from "node:fs";
import pg from "pg";
import { main as applyApproved } from "./ads-apply-approved.js";
import { planPullback, planRestore, pullbackFinding, restoreFinding } from "./ads/budget-pullback.js";
import { readPullbackInput, clientDay } from "./ads/budget-pullback-run.js";
import { unrecordedApply } from "./ads/ops/change-limits.js";
import { AUTO_UNDO_NOTE } from "./ads/ops/undo-run.js";
import { structureAccount, PAGE as SPLIT_PAGE } from "./verify-ads-r207-fake.js";
import { planSplit, readGroups } from "./ads/ops/structure.js";
import { planBid } from "./ads/ops/audiences.js";
import { readAds } from "./ads/ops/create-rsa.js";
import { changeRow, fakeCustomer, ok, finish, type Fake } from "./verify-ads-ops-fake.js";

const url = process.env.R207_TEST_DB ?? process.env.ADS_VERIFY_DATABASE_URL;
const schema = `r207_apply_${Date.now()}`;
const DAY = 86_400_000;
const today = clientDay(new Date());
const day = (n: number) => new Date(Date.parse(`${today}T12:00:00Z`) + n * DAY).toISOString().slice(0, 10);
let db: pg.Client;

// ── A fake account: budgets that move, seven days of spend, and the ops' own resources ──
interface Account { f: Fake; live: () => number; down: boolean; delayMs: number; client: string; account: string; rn: (kind: string, id: string) => string; timeout: "" | "before" | "after"; history: boolean }
const accounts = new Map<string, Account>();
let next = 100;

async function insert(table: string, row: Record<string, unknown>) {
  const { rows } = await db.query(`SELECT column_name, data_type FROM information_schema.columns
    WHERE table_schema = $1 AND table_name = $2 AND is_nullable = 'NO' AND column_default IS NULL`, [schema, table]);
  const full: Record<string, unknown> = {};
  for (const r of rows) {
    full[r.column_name] = /timestamp|date/.test(r.data_type) ? new Date() : /int|numeric|double|real/.test(r.data_type) ? 0 : r.data_type === "boolean" ? false : `x${next++}`;
  }
  Object.assign(full, row);
  const keys = Object.keys(full);
  await db.query(`INSERT INTO ${table} (${keys.join(",")}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(",")})`, keys.map((k) => full[k]));
}

async function account(client: string, dollars = 100, tables: (rn: (kind: string, id: string) => string) => Record<string, any[]> = () => ({})): Promise<Account> {
  const id = String(1_000_000_000 + next++);
  const own = (kind: string, rest: string) => `customers/${id}/${kind}/${rest}`;
  const budget = `customers/${id}/campaignBudgets/1`;
  const row = () => ({
    campaign: { id: 9, name: "S", status: 2, resource_name: `customers/${id}/campaigns/9` },
    campaign_budget: { resource_name: budget, amount_micros: dollars * 1e6, explicitly_shared: false },
    metrics: { cost_micros: 50e6, clicks: 10, impressions: 100, conversions: 1 },
  });
  const f = fakeCustomer({
    customer: [{ customer: { id: Number(id), time_zone: "America/New_York" }, metrics: row().metrics }],
    campaign: [row()], campaign_budget: [{ campaign_budget: row().campaign_budget }], change_event: [], ...tables(own),
  });
  const a: Account = {
    f, client, account: id, rn: own, down: false, timeout: "", history: true, delayMs: 0,
    live: () => f.tables.campaign![0].campaign_budget.amount_micros,
  };
  const query = f.customer.query;
  f.customer.query = async (q: string) => {
    if (a.down) throw new Error("the account could not be read");
    if (/segments\.date,\s*metrics\.cost_micros/.test(q)) return Array.from({ length: 7 }, (_, i) => ({ campaign: { id: 9 }, segments: { date: day(-1 - i) }, metrics: { cost_micros: 100e6 } }));
    if (/negative = TRUE/.test(q) && /FROM ad_group_criterion/.test(q)) return [];
    return query(q);
  };
  f.customer.campaignBudgets = {
    update: async (payload: any[], o?: { validate_only?: boolean }) => {
      if (o?.validate_only) return {};
      f.writes.push({ service: "campaignBudgets", method: "update", payload });
      await new Promise((r) => setTimeout(r, a.delayMs));
      for (const p of payload) {
        for (const t of ["campaign", "campaign_budget"]) f.tables[t]![0].campaign_budget.amount_micros = p.amount_micros;
      }
      return { results: payload };
    },
  };
  // Our own writes show in the history as the API's, and a request can time out before or after it lands.
  for (const name of ["campaignBudgets", "adGroupCriteria", "adGroupAds", "campaignCriteria", "adGroups", "campaigns"]) {
    for (const method of ["create", "update"]) {
      const real = f.customer[name]?.[method];
      if (!real) continue;
      f.customer[name][method] = async (payload: any[], opts?: { validate_only?: boolean }) => {
        if (opts?.validate_only) return real(payload, opts);
        if (a.timeout === "before") throw new Error("DEADLINE_EXCEEDED: the request timed out");
        const out = await real(payload, opts);
        for (const x of out?.results ?? []) {
          if (a.history) f.tables.change_event!.push(changeRow(x.resource_name, `${today} 12:00:00`, ["status"], {}, {}));
        }
        if (a.timeout === "after") throw new Error("DEADLINE_EXCEEDED: the request timed out");
        return out;
      };
    }
  }
  accounts.set(id, a);
  await register(client, id);
  return a;
}

async function register(client: string, id: string, over: Record<string, unknown> = {}) {
  await insert("clients", { id: client, name: `Invented ${client}`, status: "active", healthcare: false, ads_write_authority: "changes", ...over });
  await insert("connector_mappings", { client_id: client, source: "google_ads", external_id: id, enabled: true });
  await insert("ads_collection_runs", { client_id: client, platform: "google_ads", account_id: id, status: "complete", started_at: new Date(), finished_at: new Date() });
}

const api = { Customer: ({ customer_id }: { customer_id: string }) => accounts.get(customer_id)!.f.customer } as any;
const run = () => applyApproved([], api);

interface Finding { id: string; op: string; body: unknown; by?: string; evidence?: object; type?: string; impact?: number; status?: string; rollback?: object[] }
const operationOf: Record<string, string> = { budgets: "budget_return" };
async function approve(a: Account, x: Finding) {
  const by = x.by ?? "automation:ads-approver";
  await insert("ads_findings", {
    id: x.id, client_id: a.client, platform: "google_ads", account_id: a.account, entity_type: "campaign", entity_id: `9:${x.id}`, title: x.id,
    finding_type: x.type ?? "test", status: x.status ?? "approved", approved_by: by, approved_at: new Date(), est_impact_cents: x.impact ?? 0,
    change_payload_json: JSON.stringify({ op: x.op, body: x.body }), evidence_json: JSON.stringify(x.evidence ?? {}),
    ...(x.rollback ? { rollback_json: JSON.stringify(x.rollback) } : {}),
  });
  if (by.startsWith("automation:")) {
    await insert("ads_autonomy_decisions", { finding_id: x.id, client_id: a.client, operation: operationOf[x.op] ?? x.op, verdict: "approved", decided_at: new Date() });
  }
}
const cut = (from: number, to: number) => [{ campaign: "S", fromDailyMicros: from * 1e6, newDailyUsd: to, reason: "test" }];
const finding = async (id: string) => (await db.query(`SELECT status, rollback_json, before_metrics_json, applied_at, approved_by FROM ads_findings WHERE id = $1`, [id])).rows[0] as any;
const events = async (id: string) => (await db.query(`SELECT action, note, detail_json FROM ads_finding_events WHERE finding_id = $1 ORDER BY at`, [id])).rows as any[];
const said = async (id: string) => (await events(id)).map((e) => `${e.action}: ${e.note}`).join(" | ");
const writes = (a: Account) => a.f.writes.length;
/** Nothing left waiting for the next scenario's run. */
const clear = () => db.query(`UPDATE ads_findings SET status = 'proposed' WHERE status = 'approved'`);

/** The nightly spend record: 45 days, scanned just now. */
async function spendRecord(client: string, a: Account, micros: number) {
  await insert("ads_daily_scans", { client_id: client, platform: "google_ads", account_id: a.account, ok: true, covered_from: day(-70), covered_to: day(0), last_scan_at: new Date() });
  for (let i = 1; i <= 45; i++) {
    await insert("ads_daily_metrics", { client_id: client, platform: "google_ads", account_id: a.account, campaign_id: "9", metric_date: day(-i), cost_micros: micros, conversions: 1 });
  }
}

async function scenarios() {
  await insert("app_settings", { key: "ads_autonomy_mode", value: "live" });
  await insert("automation_actors", { id: "ads-approver", enabled: true, permissions_json: '["budget_return"]' });

  // A cut under 20% applies; the one that takes the 30 days to 20% is refused.
  const a = await account("c-limit");
  await approve(a, { id: "a1", op: "budgets", body: cut(100, 85) });
  await run();
  let f = await finding("a1");
  ok("a 15% cut applies and is written once", f.status === "verifying" && writes(a) === 1 && a.live() === 85e6, `${f.status} ${await said("a1")}`);
  ok("it records the prior value, the baseline and both events", JSON.parse(f.rollback_json)[0].amountMicros === 100e6 && !!f.before_metrics_json
    && (await events("a1")).map((e) => e.action).join() === "apply_started,applied");
  ok("it reads back", /read back/i.test((await events("a1"))[1].detail_json));
  await approve(a, { id: "a2", op: "budgets", body: cut(85, 80) });
  await run();
  ok("a second cut taking the total to 20% is refused and goes back to proposed", (await finding("a2")).status === "proposed" && /30 days/.test(await said("a2")), await said("a2"));
  ok("and no write is sent", writes(a) === 1 && a.live() === 85e6);
  await clear();

  // Two runs at once: the second reads its batch while the first is mid-write.
  const b = await account("c-both");
  await approve(b, { id: "b1", op: "budgets", body: cut(100, 88) });
  b.delayMs = 400;
  let second: Promise<void> | null = null;
  const orig = b.f.customer.campaignBudgets.update;
  b.f.customer.campaignBudgets.update = async (p: any[], o?: { validate_only?: boolean }) => {
    if (!o?.validate_only && !second) {
      await approve(b, { id: "b2", op: "budgets", body: cut(100, 89), impact: 1000 });
      second = run();
    }
    return orig(p, o);
  };
  await run();
  await second;
  ok("two runs at once: one passes", (await finding("b1")).status === "verifying" && (await finding("b2")).status === "proposed" && writes(b) === 1, `${await said("b2")}`);
  ok("the second waited and then saw the first", /30 days/.test(await said("b2")), await said("b2"));
  await clear();

  // An over-pace cut, then next month's restore, both built by the pullback's own planner.
  const c = await account("c-pace");
  const daysLeft = 1 + new Date(Date.UTC(Number(today.slice(0, 4)), Number(today.slice(5, 7)), 0)).getUTCDate() - Number(today.slice(8));
  const spentDays = Number(today.slice(8)) - 1;
  await spendRecord("c-pace", c, 100e6);
  const approved = (cents: number) => db.query(`UPDATE client_targets SET ad_budget_cents = $1 WHERE client_id = 'c-pace'`, [cents]);
  await insert("client_targets", { client_id: "c-pace", month: today.slice(0, 7), ad_budget_cents: spentDays * 10_000 + daysLeft * 7_000 });
  const read = () => readPullbackInput(db, { clientId: "c-pace", accountIds: [c.account], customerFor: async () => c.f.customer, now: new Date() });
  const plan = planPullback(await read());
  const item = plan.items[0];
  ok("the planner finds an over-pace cut of 30%", !!item && item.toDailyMicros === 70e6, plan.why);
  if (item) {
    const d = pullbackFinding(plan, item, today);
    await approve(c, { id: "cut", op: "budgets", body: d.changePayload!.body, evidence: d.evidence, type: d.findingType });
    await db.query(`UPDATE ads_findings SET entity_id = $1 WHERE id = 'cut'`, [d.entityId]);
    await run();
    ok("the over-pace cut applies", (await finding("cut")).status === "verifying" && c.live() === 70e6, await said("cut"));
    // "Next month": the applied cut is moved into last month, and the new month has room.
    const lastMonth = new Date(Date.parse(`${today.slice(0, 7)}-01T12:00:00Z`) - 5 * DAY);
    await db.query(`UPDATE ads_findings SET applied_at = $1 WHERE id = 'cut'`, [lastMonth]);
    await db.query(`UPDATE ads_finding_events SET at = $1 WHERE finding_id = 'cut'`, [lastMonth]);
    await approved(1_000_000);
    const input = await read();
    const back = planRestore(input);
    ok("the planner restores it", back.items[0]?.toDailyMicros === 100e6, back.why);
    if (back.items[0]) {
      const r = restoreFinding(back, back.items[0], { today, approvedCents: 1_000_000 });
      await approve(c, { id: "restore", op: "budgets", body: r.changePayload!.body, evidence: r.evidence, type: r.findingType });
      await db.query(`UPDATE ads_findings SET entity_id = $1 WHERE id = 'restore'`, [r.entityId]);
      await run();
      ok("next month's restore applies although it is a 43% raise", (await finding("restore")).status === "verifying" && c.live() === 100e6, await said("restore"));
    }
  }
  await clear();

  // A person approving a step of 20% or more.
  const d = await account("c-person", 40);
  await insert("client_targets", { client_id: "c-person", month: today.slice(0, 7), ad_budget_cents: 1_000_000 });
  await spendRecord("c-person", d, 40e6);
  await approve(d, { id: "d1", op: "budgets", body: cut(40, 50), by: "user-1" });
  await run();
  ok("a person-approved 25% step applies", (await finding("d1")).status === "verifying" && d.live() === 50e6, await said("d1"));
  await clear();

  // The applied history cannot be read.
  const e = await account("c-history");
  await approve(e, { id: "e1", op: "budgets", body: cut(100, 90) });
  await db.query(`ALTER TABLE ads_change_events RENAME TO gone`);
  await run();
  await db.query(`ALTER TABLE gone RENAME TO ads_change_events`);
  ok("a failed history read sends nothing", writes(e) === 0 && (await finding("e1")).status === "proposed" && /could not read the changes/.test(await said("e1")), await said("e1"));
  await clear();

  // An account that cannot be read.
  const g = await account("c-dark");
  await approve(g, { id: "g1", op: "budgets", body: cut(100, 90) });
  g.down = true;
  await run();
  ok("an unread account sends nothing", writes(g) === 0 && (await finding("g1")).status !== "verifying", await said("g1"));
  await clear();

  // Automatic undo.
  const u = await account("c-undo", 100, (rn) => ({ ad_group_criterion: [{ ad_group_criterion: { resource_name: rn("adGroupCriteria", "55~1"), status: 3 } }] }));
  const kwRn = u.rn("adGroupCriteria", "55~1");
  const lost: Finding = { id: "u1", op: "entityStatus", body: [], status: "lost", type: "dead_keyword", by: "user-1",
    rollback: [{ kind: "entity_status", entity: "keyword", label: "k", resourceName: kwRn, from: "ENABLED", to: "PAUSED" }] };
  await approve(u, lost);
  await db.query(`UPDATE ads_findings SET applied_at = now() - interval '30 days' WHERE id = 'u1'`);
  const status = () => u.f.tables.ad_group_criterion![0].ad_group_criterion.status;
  await run();
  ok("auto undo not granted: nothing asked, nothing written", writes(u) === 0 && (await events("u1")).length === 0);
  await insert("ads_finding_events", { finding_id: "u1", action: "rollback_requested", actor: "ads-apply-approved", note: `${AUTO_UNDO_NOTE} stale.` });
  await run();
  ok("a request left from when it was granted is re-checked and held", writes(u) === 0 && (await finding("u1")).status === "lost");
  await db.query(`DELETE FROM ads_finding_events WHERE finding_id = 'u1'`);
  await db.query(`UPDATE automation_actors SET permissions_json = '["budget_return","auto_undo"]'`);
  u.down = true;
  await run();
  ok("granted but the account is unread: nothing sent", writes(u) === 0 && (await events("u1")).length === 0);
  u.down = false;
  await run();
  ok("an undo that spends more waits while the month's pace is unread", writes(u) === 0 && (await events("u1")).length === 0);
  await insert("client_targets", { client_id: "c-undo", month: today.slice(0, 7), ad_budget_cents: 1_000_000 });
  await spendRecord("c-undo", u, 40e6);
  await run();
  ok("granted: it files, undoes and records", writes(u) === 1 && (await finding("u1")).status === "reverted" && status() !== 3
    && (await events("u1")).map((x) => x.action).join() === "rollback_requested,rollback_started,rolled_back", await said("u1"));
  await db.query(`UPDATE automation_actors SET permissions_json = '["budget_return"]'`);

  // The write happens and the record fails.
  const r = await account("c-record");
  await approve(r, { id: "rec", op: "budgets", body: cut(100, 85) });
  await db.query(`CREATE FUNCTION no_record() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.id = 'rec' AND NEW.status = 'verifying' THEN RAISE EXCEPTION 'record down'; END IF; RETURN NEW; END $$;
    CREATE TRIGGER no_record BEFORE UPDATE ON ads_findings FOR EACH ROW EXECUTE FUNCTION no_record()`);
  const threw = await run().then(() => "", (err) => String(err.message));
  ok("a failed record stops the run, with the write made and the finding still approved", /record down/.test(threw) && writes(r) === 1 && (await finding("rec")).status === "approved", threw);
  ok("the start was recorded first", (await events("rec")).map((x) => x.action).join() === "apply_started" && await unrecordedApply(db, "rec"));
  r.history = false;
  r.f.tables.change_event!.length = 0;
  await run();
  ok("live as sent but our change not yet in the history: held, told why, not sent again",
    writes(r) === 1 && (await finding("rec")).status === "proposed" && /history does not yet show/.test(await said("rec")), await said("rec"));
  await db.query(`UPDATE ads_findings SET status = 'approved', approved_by = 'automation:ads-approver', approved_at = now() WHERE id = 'rec'`);
  await run();
  ok("the automation approving it again does not resend", writes(r) === 1 && (await finding("rec")).status === "proposed");
  await approve(r, { id: "rec2", op: "budgets", body: cut(85, 79) });
  await run();
  ok("and it counts toward the limit for other changes", writes(r) === 1 && /30 days/.test(await said("rec2")), await said("rec2"));
  await db.query(`DROP TRIGGER no_record ON ads_findings`);
  r.f.tables.change_event!.push(changeRow(`customers/${r.account}/campaignBudgets/1`, `${today} 12:00:00`, ["amount_micros"], {}, {}));
  await run();
  const settled = await finding("rec");
  ok("once the history shows our API made it, it is recorded as applied with the prior value and checks",
    settled.status === "verifying" && JSON.parse(settled.rollback_json)[0].amountMicros === 100e6 && !!settled.before_metrics_json && !!settled.applied_at && writes(r) === 1, await said("rec"));
  await clear();

  await unclear();
  await structureAndAudiences();
  await undoUnclear();

  // Other operations go through the same run untouched by the limits.
  const PAGE = "https://example.com/roof";
  const o = await account("c-other", 100, (rn) => {
    const AG = rn("adGroups", "55");
    return {
      ad_group_criterion: [{ ad_group_criterion: { resource_name: rn("adGroupCriteria", "55~1"), keyword: { text: "roof repair", match_type: 2 }, status: 2, negative: false }, ad_group: { resource_name: AG, status: 2 }, campaign: { id: 9, status: 2 } }],
      campaign_criterion: [], ad_group: [{ ad_group: { resource_name: AG, status: 2 }, campaign: { id: 9, status: 2 } }],
      ad_group_ad: [{ ad_group: { resource_name: AG }, ad_group_ad: { resource_name: rn("adGroupAds", "55~1"), status: 2, policy_summary: { approval_status: 4 },
        ad: { type: 15, final_urls: [PAGE], responsive_search_ad: { headlines: ["Roof Repair Experts", "Same Week Visits", "Local Roofers"].map((text) => ({ text })), descriptions: ["Roof repair done well.", "Ask us about your roof."].map((text) => ({ text })) } } } }],
      search_term_view: [{ search_term_view: { search_term: "emergency roof repair" }, ad_group: { resource_name: AG }, campaign: { id: 9 }, metrics: { conversions: 3 } }],
    };
  });
  await db.query(`UPDATE clients SET services_confirmed_at = now() WHERE id = 'c-other'`);
  await insert("ads_click_scans", { platform: "google_ads", account_id: o.account, ok: true, covered_from: day(-100), covered_to: day(0) });
  for (const name of ["roof repair", "gutter cleaning"]) await insert("client_services", { client_id: "c-other", name, active: true, stance: "offers", confirmed_at: new Date() });
  await insert("seo_page_facts", { client_id: "c-other", url: PAGE, state: "read", status_code: 200, fetched_at: new Date(), title: "Roof repair and gutter cleaning", h1: "Request a quote for roof repair or gutter cleaning" });
  await approve(o, { id: "neg", op: "campaignNegatives", by: "user-1", body: [{ campaign: "S", matchType: "EXACT", keywords: ["free widgets"], reason: "test" }] });
  await approve(o, { id: "kw", op: "addKeywords", by: "user-1", body: [{ campaignId: "9", term: "emergency roof repair", source: "search_term", reason: "test" }] });
  await approve(o, { id: "ad", op: "createRsa", by: "user-1", body: [{ adGroupResourceName: o.rn("adGroups", "55"), headlines: ["Roof Repair", "Gutter Cleaning", "Request a Quote"],
    descriptions: ["Roof repair. Call today.", "Gutter cleaning. Request a quote."], finalUrl: PAGE, reason: "test" }] });
  o.timeout = "after";
  for (let i = 0; i < 3; i++) await run();
  o.timeout = "";
  await run();
  ok("each was created once", o.f.writes.length === 3, String(o.f.writes.length));
  for (const [id, what] of [["neg", "negatives"], ["kw", "a keyword"], ["ad", "an ad"]] as const) {
    ok(`${what} made under a timeout: found in the account and recorded`, (await finding(id)).status === "verifying" && !!(await finding(id)).rollback_json
      && /apply_unclear/.test(await actions(id)), await said(id));
  }
}

const age = (id: string) => db.query(`UPDATE ads_finding_events SET at = at - interval '1 hour' WHERE finding_id = $1`, [id]);
const actions = async (id: string) => (await events(id)).map((e) => e.action).join();

/** A timeout: nothing is believed until the account is read. */
async function unclear() {
  const send = async (client: string, when: "before" | "after") => {
    const a = await account(client);
    const id = `t-${client}`;
    await approve(a, { id, op: "budgets", body: cut(100, 90) });
    a.timeout = when;
    await run();
    a.timeout = "";
    return { a, id };
  };
  let x = await send("c-lost", "before");
  ok("a timeout is not recorded as a failure", (await actions(x.id)) === "apply_started,apply_unclear" && (await finding(x.id)).status === "approved", await said(x.id));
  await run();
  ok("too soon to believe nothing happened: it waits, unsent", writes(x.a) === 0 && (await finding(x.id)).status === "approved");
  await age(x.id);
  await run();
  ok("still the earlier value: cleared to be judged again", (await finding(x.id)).status === "proposed" && /nothing was applied/.test(await said(x.id)) && writes(x.a) === 0, await said(x.id));

  x = await send("c-landed", "after");
  await run();
  ok("live as sent, by our API: recorded as applied, sent once", (await finding(x.id)).status === "verifying" && writes(x.a) === 1
    && JSON.parse((await finding(x.id)).rollback_json)[0].amountMicros === 100e6, await said(x.id));

  const held = async (client: string, want: RegExp, edit: (a: Account) => void, name: string) => {
    const y = await send(client, "after");
    edit(y.a);
    await run();
    ok(`${name}: held for a person with what was found, not resent`, (await finding(y.id)).status === "proposed" && want.test(await said(y.id)) && writes(y.a) === 1, await said(y.id));
    return y;
  };
  await held("c-moved", /neither the earlier value/, (a) => { for (const t of ["campaign", "campaign_budget"]) (a.f.tables as any)[t][0].campaign_budget.amount_micros = 75e6; }, "another value");
  await held("c-touched", /a person has edited/, (a) => { a.f.tables.change_event!.push(changeRow(`customers/${a.account}/campaignBudgets/1`, `${today} 13:00:00`, ["amount_micros"], {}, {}, "2")); }, "a person since");
  const dark = await held("c-unread", /could not be read/, (a) => { a.down = true; }, "unread account");
  dark.a.down = false;
  await run();
  ok("a held one is read again, and settles when the account answers", (await finding(dark.id)).status === "verifying" && writes(dark.a) === 1, await said(dark.id));
  await clear();
}

/** An undo with no answer: read first, send only what is not back. */
async function undoUnclear() {
  const made = async (client: string) => {
    const a = await account(client);
    const id = `u-${client}`;
    await approve(a, { id, op: "budgets", body: cut(100, 90) });
    await run();
    await db.query(`INSERT INTO ads_finding_events (id, finding_id, action, actor, at) VALUES (gen_random_uuid()::text, $1, 'rollback_requested', 'user-1', now())`, [id]);
    return { a, id };
  };
  let x = await made("c-u-landed");
  x.a.timeout = "after";
  await run();
  x.a.timeout = "";
  ok("a timed-out undo is not recorded as failed", /rollback_started,rollback_unclear$/.test(await actions(x.id)) && (await finding(x.id)).status === "verifying", await actions(x.id));
  const sent = writes(x.a);
  await run();
  ok("it had landed: recorded as reverted from the account, not sent again", (await finding(x.id)).status === "reverted" && writes(x.a) === sent, await said(x.id));

  x = await made("c-u-lost");
  x.a.timeout = "before";
  await run();
  x.a.timeout = "";
  const before = writes(x.a);
  await run();
  ok("not landed: too soon to try again", writes(x.a) === before && (await finding(x.id)).status === "verifying");
  await age(x.id);
  await run();
  ok("later it is sent again, once", (await finding(x.id)).status === "reverted" && writes(x.a) === before + 1, await said(x.id));

  x = await made("c-u-dark");
  x.a.timeout = "before";
  await run();
  x.a.timeout = "";
  x.a.down = true;
  const held = writes(x.a);
  await run();
  await run();
  ok("an unread account is handed to a person, saying so, and nothing is sent", writes(x.a) === held && /could not be read/.test(await said(x.id)) && (await finding(x.id)).status === "verifying", await said(x.id));
  await clear();
}

/** The split and audience operations through the same apply step. */
async function structureAndAudiences() {
  const make = async (client: string) => {
    const id = String(1_000_000_000 + next++);
    const s = structureAccount(id);
    accounts.set(id, { f: { customer: s.customer } } as any);
    await register(client, id, { seo_location: "Cincinnati, OH", services_confirmed_at: new Date() });
    for (const name of ["roof repair", "gutter cleaning"]) await insert("client_services", { client_id: client, name, active: true, stance: "offers", confirmed_at: new Date() });
    await insert("seo_page_facts", { client_id: client, url: SPLIT_PAGE, state: "read", status_code: 200, fetched_at: new Date(), title: "Roof repair and gutter cleaning", h1: "Request a quote for roof repair or gutter cleaning" });
    await insert("client_targets", { client_id: client, month: today.slice(0, 7), ad_budget_cents: 10_000_000 });
    await spendRecord(client, { account: id } as Account, 40e6);
    const C = `customers/${id}/campaigns/9`;
    const file = (x: { id: string; type: string; op: string; item: object }) => approve({ client, account: id } as Account, { id: x.id, type: x.type, op: x.op, body: [x.item], by: "user-1" });
    return { ...s, id, C, client, file };
  };
  await db.query(`UPDATE automation_actors SET permissions_json = '["budget_return","ad_group_split","audience"]'`);

  const splitOf = async (x: Awaited<ReturnType<typeof make>>) => {
    const plan = planSplit((await readGroups(x.customer, new Date()))[0]!, await readAds(x.customer), [{ name: "roof repair", note: null }, { name: "gutter cleaning", note: null }]);
    if (!plan.ok) throw new Error(plan.why);
    return plan.item;
  };
  const s = await make("c-split");
  const item = await splitOf(s);
  await s.file({ id: "sp1", type: "ad_group_split", op: "splitAdGroup", item });
  await run();
  ok("a split applies and records through the apply step", (await finding("sp1")).status === "verifying" && JSON.parse((await finding("sp1")).rollback_json)[0].kind === "ad_group_created", await said("sp1"));
  await s.file({ id: "sp2", type: "ad_group_split", op: "splitAdGroup", item });
  const before = s.s.writes.length;
  await run();
  ok("a second split of that ad group is refused, nothing sent", (await finding("sp2")).status === "proposed" && s.s.writes.length === before, await said("sp2"));
  await db.query(`UPDATE ads_findings SET status = 'lost' WHERE id = 'sp1'`);
  await db.query(`UPDATE automation_actors SET permissions_json = '["ad_group_split","audience","auto_undo"]'`);
  await run();
  ok("a lost split is undone automatically", (await finding("sp1")).status === "reverted" && s.s.groups.at(-1).status === 4, await said("sp1"));
  await db.query(`UPDATE automation_actors SET permissions_json = '["ad_group_split","audience"]'`);

  const splitLate = await make("c-split-late");
  splitLate.s.timeout = "after";
  await splitLate.file({ id: "sp3", type: "ad_group_split", op: "splitAdGroup", item: await splitOf(splitLate) });
  await run();
  splitLate.s.timeout = "";
  const sent = splitLate.s.writes.length;
  await run();
  ok("an ad group made under a timeout is found, not made twice", (await finding("sp3")).status === "verifying" && splitLate.s.writes.length === sent
    && splitLate.s.groups.length === 2, await said("sp3"));

  const w = await make("c-aud");
  const lists = [{ resourceName: `customers/${w.id}/userInterests/1`, name: "In-market/Home Services/Roofing Services" }];
  const watch = { step: "observe", campaignResourceName: w.C, campaignName: "S", interests: lists };
  w.s.timeout = "before";
  await w.file({ id: "au0", type: "audience", op: "audiences", item: watch });
  await run();
  w.s.timeout = "";
  await age("au0");
  await run();
  ok("an audience call that never landed is cleared", (await finding("au0")).status === "proposed" && w.s.criteria.length === 0, await said("au0"));
  await w.file({ id: "au1", type: "audience", op: "audiences", item: watch });
  await run();
  ok("watching a list applies through the apply step", (await finding("au1")).status === "verifying" && w.s.criteria.length === 1, await said("au1"));
  await db.query(`UPDATE ads_findings SET applied_at = now() - interval '40 days' WHERE id = 'au1'`);
  const plan = planBid({ campaignResourceName: w.C, campaignName: "S", criterionResourceName: `customers/${w.id}/campaignCriteria/9~700`, current: 1,
    segment: { clicks: 400, conversions: 60, costMicros: 800_000_000 }, campaign: { clicks: 2000, conversions: 120 }, days: 40 });
  if (!plan.ok) throw new Error(plan.why);
  await w.file({ id: "au2", type: "audience", op: "audiences", item: plan.item });
  await run();
  const modifier = () => w.s.criteria[0]?.campaign_criterion.bid_modifier;
  ok("the bid test applies through the apply step", (await finding("au2")).status === "verifying" && modifier() === 1.15, await said("au2"));
  await db.query(`UPDATE ads_findings SET status = 'lost' WHERE id = 'au2'`);
  await run();
  ok("without the grant a lost audience bid is left", modifier() === 1.15 && (await finding("au2")).status === "lost");
  await db.query(`UPDATE automation_actors SET permissions_json = '["audience","auto_undo"]'`);
  await run();
  ok("granted, it is undone", (await finding("au2")).status === "reverted" && !modifier(), await said("au2"));
  await db.query(`UPDATE ads_findings SET status = 'lost' WHERE id = 'au1'`);
  await run();
  ok("and so is a lost observation", (await finding("au1")).status === "reverted" && w.s.criteria.length === 0, await said("au1"));
  await db.query(`UPDATE automation_actors SET permissions_json = '["budget_return"]'`);
  await clear();
}

async function main() {
  if (!url) {
    ok("the apply checks ran (set R207_TEST_DB to a throwaway database)", false);
    return finish("R207 apply path");
  }
  // Placeholders: the platform client is the fake one, so no credential is used.
  for (const k of ["GOOGLE_ADS_CLIENT_ID", "GOOGLE_ADS_CLIENT_SECRET", "GOOGLE_ADS_DEVELOPER_TOKEN", "GOOGLE_ADS_REFRESH_TOKEN", "GOOGLE_ADS_LOGIN_CUSTOMER_ID"]) process.env[k] = "1";
  process.env.DASHBOARD_DIR = ".";
  const u = new URL(url);
  u.searchParams.set("options", `-c search_path=${schema}`);
  process.env.DATABASE_URL = u.toString();
  delete process.env.META_ACCESS_TOKEN;
  delete process.env.GITHUB_STEP_SUMMARY;
  db = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await db.connect();
  try {
    await db.query(`CREATE SCHEMA ${schema}`);
    await db.query(readFileSync(new URL("./ads/fixtures/apply-schema.sql", import.meta.url), "utf8"));
    await scenarios();
  } finally {
    await db.end();
  }
  finish("R207 apply path");
}
main().catch((e) => { console.error(e); process.exit(1); });
