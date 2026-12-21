#!/usr/bin/env tsx
import "dotenv/config";
import pg from "pg";
import { QboClient, type QboRawInvoice } from "./qbo.js";
import { withCcFee } from "./cc-fee.js";
import { decideCardFeeAction, isFeeLine, type GuardAction } from "./card-fee-guard-logic.js";

/**
 * Card-fee guard (R206). A client who pays by card is always charged the card
 * fee; everyone else is offered bank transfer only. QuickBooks turns card
 * payment on by default, so this walks open invoices and active recurring
 * templates and switches card off where the client did not opt in. Opted-in
 * templates with no fee line get one. Opted-in open invoices with no fee line
 * are only reported (amounts on a sent invoice are never touched).
 *
 *   npm run card-fee-guard            dry run, prints what it would change
 *   npm run card-fee-guard -- --apply writes
 */
function env(n: string): string { const v = process.env[n]; if (!v?.trim()) throw new Error(`Missing ${n}`); return v.trim(); }

interface ClientInfo { clientId: string; churned: boolean; optedIn: boolean; feePct: number | null }

async function main() {
  const apply = process.argv.includes("--apply");
  console.log(apply ? "card-fee-guard: APPLY" : "card-fee-guard: dry run (pass --apply to write)");
  const db = new pg.Client({ connectionString: env("DATABASE_URL") });
  await db.connect();
  let readFailed = false;
  try {
    // QBO customer -> OS client: the same link the importers use (company_qbo_customers -> companies.client_id),
    // walking qbo_customers.parent_id up for sub-customers.
    const links = await db.query<{ qbo_customer_id: string; client_id: string; status: string | null; pays_by_card: boolean | null; cc_fee_pct: number | null }>(
      `SELECT cqc.qbo_customer_id, co.client_id, cl.status,
              (SELECT a.pays_by_card FROM accounting_setup_requests a WHERE a.client_id = co.client_id ORDER BY a.requested_at DESC LIMIT 1) AS pays_by_card,
              (SELECT a.cc_fee_pct FROM accounting_setup_requests a WHERE a.client_id = co.client_id ORDER BY a.requested_at DESC LIMIT 1) AS cc_fee_pct
         FROM company_qbo_customers cqc
         JOIN companies co ON co.id = cqc.company_id
         JOIN clients cl ON cl.id = co.client_id
        WHERE co.client_id IS NOT NULL`);
    const parents = new Map((await db.query<{ id: string; parent_id: string | null }>(`SELECT id, parent_id FROM qbo_customers`)).rows.map((r) => [r.id, r.parent_id]));
    const byCustomer = new Map<string, ClientInfo>();
    for (const r of links.rows) {
      const prev = byCustomer.get(r.qbo_customer_id);
      const info: ClientInfo = { clientId: r.client_id, churned: /churn/i.test(r.status ?? ""), optedIn: r.pays_by_card === true, feePct: r.cc_fee_pct };
      byCustomer.set(r.qbo_customer_id, prev ? { ...prev, optedIn: prev.optedIn || info.optedIn } : info);
    }
    const infoFor = (customerId: string | undefined): ClientInfo | null => {
      let id: string | null | undefined = customerId;
      for (let hops = 0; id && hops < 10; hops++) {
        const hit = byCustomer.get(id);
        if (hit) return hit;
        id = parents.get(id);
      }
      return null;
    };

    const qbo = new QboClient(db);
    let invoices: QboRawInvoice[] = [];
    let templates: any[] = [];
    try { invoices = await qbo.getOpenInvoicesRaw(); } catch (e) { readFailed = true; console.log(`could not read open invoices: ${e instanceof Error ? e.message : e}`); }
    try { templates = await qbo.getRecurringInvoiceTemplates() as any[]; } catch (e) { readFailed = true; console.log(`could not read recurring templates: ${e instanceof Error ? e.message : e}`); }

    const counts: Record<GuardAction | "failed" | "unmapped", number> = { "skip-churned": 0, none: 0, "turn-off-card": 0, "add-fee": 0, "report-missing-fee": 0, failed: 0, unmapped: 0 };
    const run = async (label: string, action: GuardAction, fn: () => Promise<void>) => {
      counts[action]++;
      if (action === "none") return;
      if (action === "skip-churned") { console.log(`SKIP (churned)  ${label}`); return; }
      if (action === "report-missing-fee") { console.log(`REPORT          ${label}: card on, opted in, no fee line (not changed)`); return; }
      if (!apply) { console.log(`WOULD ${action}  ${label}`); return; }
      try { await fn(); console.log(`DONE  ${action}  ${label}`); }
      catch (e) { counts.failed++; console.log(`FAILED ${action}  ${label}: ${e instanceof Error ? e.message : e}`); }
    };

    for (const inv of invoices) {
      const info = infoFor(inv.CustomerRef?.value);
      if (!info) counts.unmapped++;
      const action = decideCardFeeAction({
        kind: "invoice", cardOn: inv.AllowOnlineCreditCardPayment !== false,
        hasFeeLine: (inv.Line ?? []).some(isFeeLine), optedIn: info?.optedIn ?? false, churned: info?.churned ?? false,
      });
      await run(`invoice ${inv.DocNumber ?? inv.Id} (${inv.CustomerRef?.name ?? "?"})`, action,
        () => qbo.setInvoicePaymentOptions(inv.Id, inv.SyncToken, false));
    }

    for (const t of templates) {
      const inv: QboRawInvoice | undefined = t?.Invoice;
      if (!inv || inv.RecurringInfo?.Active !== true) continue;
      const info = infoFor(inv.CustomerRef?.value);
      if (!info) counts.unmapped++;
      const lines = inv.Line ?? [];
      const action = decideCardFeeAction({
        kind: "template", cardOn: inv.AllowOnlineCreditCardPayment !== false,
        hasFeeLine: lines.some(isFeeLine), optedIn: info?.optedIn ?? false, churned: info?.churned ?? false,
      });
      await run(`template ${inv.RecurringInfo?.Name ?? inv.Id} (${inv.CustomerRef?.name ?? "?"})`, action, async () => {
        if (action === "turn-off-card") return qbo.updateRecurringInvoiceTemplate(inv.Id, inv.SyncToken, { allowCard: false });
        const base = lines.filter((l) => l.DetailType === "SalesItemLineDetail");
        const asQuote = base.map((l) => ({ name: l.Description ?? "", description: null, amount: l.Amount ?? 0, itemId: l.SalesItemLineDetail?.ItemRef?.value ?? null, monthly: false }));
        const withFee = withCcFee(asQuote, { paysByCard: true, ccFeePct: info?.feePct ?? 3 });
        const fee = withFee[withFee.length - 1];
        if (!fee || withFee.length === asQuote.length) throw new Error("no fee computed (template has no priced lines)");
        await qbo.updateRecurringInvoiceTemplate(inv.Id, inv.SyncToken, { lines: [...base, ...qbo.buildLines([fee])] });
      });
    }

    console.log(`card-fee-guard summary: invoices=${invoices.length} templates=${templates.length} turn-off-card=${counts["turn-off-card"]} add-fee=${counts["add-fee"]} report-missing-fee=${counts["report-missing-fee"]} skipped-churned=${counts["skip-churned"]} unmapped=${counts.unmapped} failed=${counts.failed}${apply ? "" : " (dry run, nothing written)"}`);
    if (readFailed || counts.failed > 0) process.exitCode = 1;
  } finally {
    await db.end();
  }
}

main().catch((e) => { console.error(e instanceof Error ? e.message : e); process.exit(1); });
