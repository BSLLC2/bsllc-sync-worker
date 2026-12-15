#!/usr/bin/env tsx
import "dotenv/config";
import pg from "pg";
import { randomUUID } from "node:crypto";
import { QboClient, findReportTotal, findReportTotalPreferred, findReportRowAmount, type QboReport, type QboReportRow } from "./qbo.js";

/**
 * Financials tab (Phase 1 actuals): pulls P&L (month-to-date, quarter-to-date,
 * year-to-date), a point-in-time Balance Sheet, and current cash position from
 * QuickBooks Online, and snapshots each into Postgres for the dashboard's
 * exec-only Financials page to read. Same QBO connection/scope already used
 * for import-qbo-invoices — no new OAuth consent.
 *
 * Idempotent: upserts by (report_type, period_type, period_start, period_end)
 * for financial_snapshots and by (as_of_date) for cash_position_snapshots, so
 * re-running the same day just refreshes the numbers.
 *
 *   npm run import-qbo-financials
 *   npm run import-qbo-financials -- --dry-run
 */
function env(n: string): string { const v = process.env[n]; if (!v?.trim()) throw new Error(`Missing ${n}`); return v.trim(); }
const iso = (d: Date) => d.toISOString().slice(0, 10);

/** QuickBooks' own word that a period had no transactions (Header.Option NoReportData).
 *  That is an answer, nothing happened, so its totals are $0. A report without the
 *  flag that still lacks a row keeps that row null (unread). */
export function reportSaysNoData(report: QboReport): boolean {
  return (report.Header?.Option ?? []).some((o) => o.Name === "NoReportData" && String(o.Value).toLowerCase() === "true");
}

function pnlSummary(report: QboReport) {
  if (reportSaysNoData(report)) {
    return {
      totalIncomeCents: 0, cogsCents: 0, grossProfitCents: 0, totalExpensesCents: 0, netIncomeCents: 0,
      netOperatingIncomeCents: 0, otherIncomeCents: 0, otherExpensesCents: 0, netOtherIncomeCents: 0,
    };
  }
  return {
    totalIncomeCents: toCents(findReportTotal(report, ["Income", "TotalIncome"])),
    cogsCents: toCents(findReportTotal(report, ["COGS", "TotalCOGS"])),
    grossProfitCents: toCents(findReportTotal(report, ["GrossProfit"])),
    totalExpensesCents: toCents(findReportTotal(report, ["Expenses", "TotalExpenses"])),
    // NetIncome first (after other income/expense); NetOperatingIncome only if it is absent.
    netIncomeCents: toCents(findReportTotalPreferred(report, ["NetIncome", "NetOperatingIncome"])),
    netOperatingIncomeCents: toCents(findReportTotal(report, ["NetOperatingIncome"])),
    otherIncomeCents: toCents(findReportTotal(report, ["OtherIncome"])),
    otherExpensesCents: toCents(findReportTotal(report, ["OtherExpenses"])),
    netOtherIncomeCents: toCents(findReportTotal(report, ["NetOtherIncome"])),
    // The "unrealized gain on investment" line in Other Income: not taxable, so the OS shows taxable profit without it. Null when the report has no such line.
    unrealizedGainCents: toCents(findReportRowAmount(report, /unrealized/i)),
  };
}
// QBO's own row-grouping is inconsistent between sections: the Assets
// section's subtotal is grouped "TotalAssets", but Liabilities/Equity
// subtotals are grouped by the bare section name ("Liabilities", "Equity")
// with no "Total" prefix — only the combined grand total row below them is
// "TotalLiabilitiesAndEquity". Confirmed against a live report via
// collectGroupNames() below; "TotalLiabilities"/"TotalEquity" are kept as
// fallbacks in case some other QBO company file does label it that way.
function balanceSheetSummary(report: QboReport) {
  return {
    totalAssetsCents: toCents(findReportTotal(report, ["TotalAssets"])),
    totalLiabilitiesCents: toCents(findReportTotal(report, ["Liabilities", "TotalLiabilities"])),
    totalEquityCents: toCents(findReportTotal(report, ["Equity", "TotalEquity"])),
    // Accounts Receivable — already invoiced, not yet collected. Confirmed
    // present as group "AR" in the live report via collectGroupNames() above
    // (same debug pass that found the Liabilities/Equity naming). Feeds the
    // dashboard's "already invoiced, awaiting collection" figure alongside
    // the Gap Analysis, since it's real committed cash QBO already knows
    // about but our own revenue_schedules can't see.
    arCents: toCents(findReportTotal(report, ["AR", "AccountsReceivable"])),
    // R24: the Balance Sheet's own bank total ("Total Bank Accounts"), beside the per-account balances in
    // cash_position_snapshots, so the two can be compared. The group name is UNVERIFIED against a live
    // report; null when QuickBooks names it otherwise (collectGroupNames prints what it found).
    bankCents: toCents(findReportTotal(report, ["BankAccounts", "TotalBankAccounts"])),
  };
}
/** Every `group` value present anywhere in a QBO report — a debug aid for
 *  when findReportTotal comes back null for a group name we assumed QBO
 *  uses (Intuit's own naming isn't consistent report-to-report). */
function collectGroupNames(report: QboReport): string[] {
  const names = new Set<string>();
  const walk = (rows?: QboReportRow[]) => {
    for (const row of rows ?? []) {
      if (row.group) names.add(row.group);
      walk(row.Rows?.Row);
    }
  };
  walk(report.Rows?.Row);
  return Array.from(names);
}
function cashFlowSummary(report: QboReport) {
  return {
    operatingCents: toCents(findReportTotal(report, ["OperatingActivities", "NetCashProvidedByOperatingActivities"])),
    investingCents: toCents(findReportTotal(report, ["InvestingActivities", "NetCashProvidedByInvestingActivities"])),
    financingCents: toCents(findReportTotal(report, ["FinancingActivities", "NetCashProvidedByFinancingActivities"])),
  };
}
function toCents(dollars: number | null): number | null {
  return dollars == null ? null : Math.round(dollars * 100);
}

async function upsertFinancialSnapshot(
  c: pg.Client,
  args: { reportType: string; periodType: string; periodStart: string; periodEnd: string; data: unknown; summary: unknown },
) {
  await c.query(
    `INSERT INTO financial_snapshots (id, period_type, period_start, period_end, report_type, currency, data_json, summary_json, source, synced_at)
     VALUES ($1, $2, $3, $4, $5, 'USD', $6, $7, 'qbo', now())
     ON CONFLICT (report_type, period_type, period_start, period_end)
     DO UPDATE SET data_json = EXCLUDED.data_json, summary_json = EXCLUDED.summary_json, synced_at = now()`,
    [randomUUID(), args.periodType, args.periodStart, args.periodEnd, args.reportType, JSON.stringify(args.data), JSON.stringify(args.summary)],
  );
}

async function main() {
  const dryRun = process.argv.slice(2).includes("--dry-run");
  const c = new pg.Client({ connectionString: env("DATABASE_URL") });
  await c.connect();
  try {
    // Safety net — normally the dashboard's ensureSchema already made these.
    await c.query(`
      CREATE TABLE IF NOT EXISTS financial_snapshots (
        id TEXT PRIMARY KEY,
        period_type TEXT NOT NULL,
        period_start TEXT NOT NULL,
        period_end TEXT NOT NULL,
        report_type TEXT NOT NULL,
        currency TEXT NOT NULL DEFAULT 'USD',
        data_json TEXT NOT NULL,
        summary_json TEXT NOT NULL,
        source TEXT NOT NULL DEFAULT 'qbo',
        synced_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        UNIQUE (report_type, period_type, period_start, period_end)
      )`);
    await c.query(`
      CREATE TABLE IF NOT EXISTS cash_position_snapshots (
        id TEXT PRIMARY KEY,
        as_of_date TEXT NOT NULL UNIQUE,
        cash_cents INTEGER NOT NULL,
        accounts_json TEXT NOT NULL,
        synced_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`);
    // R128: QuickBooks line-of-credit liability accounts, read alongside the bank balances. NULL = never read.
    await c.query(`ALTER TABLE cash_position_snapshots ADD COLUMN IF NOT EXISTS line_of_credit_json TEXT`);

    // Today in America/New_York (the runner is UTC), so a run near midnight UTC cannot jump a day or month.
    const nyParts = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
    const [ty = 0, tm = 1, td = 1] = nyParts.split("-").map(Number); // tm is 1-based
    const ymd = (y: number, m1: number, d: number) => iso(new Date(Date.UTC(y, m1 - 1, d)));
    const todayIso = ymd(ty, tm, td);
    const monthStart = ymd(ty, tm, 1);
    const quarterStart = ymd(ty, Math.floor((tm - 1) / 3) * 3 + 1, 1);
    const yearStart = ymd(ty, 1, 1);
    const ninetyDaysAgo = iso(new Date(Date.UTC(ty, tm - 1, td) - 90 * 24 * 60 * 60 * 1000));

    console.log(`import-qbo-financials — as of ${todayIso}${dryRun ? " (dry-run)" : ""}`);
    const qbo = new QboClient(c);
    if (!dryRun) await qbo.connect();

    const periods: { periodType: string; start: string; end: string; method?: "Cash" }[] = [
      { periodType: "month", start: monthStart, end: todayIso },
      { periodType: "quarter", start: quarterStart, end: todayIso },
      { periodType: "ytd", start: yearStart, end: todayIso },
      { periodType: "ytd_cash", start: yearStart, end: todayIso, method: "Cash" },
      { periodType: "month_cash", start: monthStart, end: todayIso, method: "Cash" },
    ];
    // Real per-month actuals for every fully-completed calendar month this
    // year (Jan through last month) — periodType "month_actual", distinct
    // from "month" above (which is always month-to-date for the CURRENT
    // month). QBO's Reports API can run a P&L for any past date range on
    // demand — there's no need to wait for daily snapshots to accumulate
    // history month by month; every past month is backfillable right now.
    // Upsert key already includes period_start/period_end, so this can't
    // collide with the month-to-date row and is safe to re-run daily
    // (self-healing if a past month was ever missed).
    // This loop re-reads every closed month of the year on BOTH bases every day; keep it.
    for (let m1 = 1; m1 < tm; m1++) {
      const start = ymd(ty, m1, 1);
      const end = ymd(ty, m1 + 1, 0);
      periods.push({ periodType: "month_actual", start, end });
      // Handoff 115 (R24): the same month on the cash basis. The app reads it already
      // (storage.getMonthlyPnlRowsForYear(year, "month_actual_cash")); the unique key keeps it apart.
      periods.push({ periodType: "month_actual_cash", start, end, method: "Cash" });
    }

    for (const p of periods) {
      if (dryRun) { console.log(`  would pull P&L ${p.periodType}: ${p.start}..${p.end}`); continue; }
      try {
        const report = await qbo.getProfitAndLoss(p.start, p.end, p.method);
        const summary = pnlSummary(report);
        await upsertFinancialSnapshot(c, { reportType: "profit_and_loss", periodType: p.periodType, periodStart: p.start, periodEnd: p.end, data: report, summary });
        console.log(`  ✓ P&L ${p.periodType} (${p.start}..${p.end}) — net income ${summary.netIncomeCents != null ? `$${(summary.netIncomeCents / 100).toLocaleString("en-US")}` : "(unavailable)"}`);
      } catch (e) {
        console.log(`  ✗ P&L ${p.periodType} (${p.start}..${p.end}): ${e instanceof Error ? e.message : e}`);
      }
    }

    if (dryRun) {
      console.log(`  would pull Balance Sheet as of ${todayIso}`);
      console.log(`  would pull Cash Flow ${ninetyDaysAgo}..${todayIso}`);
      console.log(`  would pull cash account balances`);
    } else {
      try {
        const bs = await qbo.getBalanceSheet(todayIso);
        const summary = balanceSheetSummary(bs);
        await upsertFinancialSnapshot(c, { reportType: "balance_sheet", periodType: "as_of", periodStart: todayIso, periodEnd: todayIso, data: bs, summary });
        const fmt = (n: number | null) => (n != null ? `$${(n / 100).toLocaleString("en-US")}` : "(not found in report)");
        console.log(`  ✓ Balance Sheet as of ${todayIso} — assets ${fmt(summary.totalAssetsCents)}, liabilities ${fmt(summary.totalLiabilitiesCents)}, equity ${fmt(summary.totalEquityCents)}, AR ${fmt(summary.arCents)}, bank ${fmt(summary.bankCents)}`);
        if (summary.totalLiabilitiesCents == null || summary.totalEquityCents == null || summary.arCents == null || summary.bankCents == null) {
          console.log(`    (debug) actual group names in this report: ${collectGroupNames(bs).join(", ") || "(none found)"}`);
        }
      } catch (e) {
        console.log(`  ✗ Balance Sheet: ${e instanceof Error ? e.message : e}`);
      }

      try {
        const cf = await qbo.getCashFlow(ninetyDaysAgo, todayIso);
        const summary = cashFlowSummary(cf);
        await upsertFinancialSnapshot(c, { reportType: "cash_flow", periodType: "trailing_90", periodStart: ninetyDaysAgo, periodEnd: todayIso, data: cf, summary });
        console.log(`  ✓ Cash Flow (trailing 90d)`);
      } catch (e) {
        console.log(`  ✗ Cash Flow: ${e instanceof Error ? e.message : e}`);
      }

      try {
        const accounts = await qbo.getCashAccounts();
        const answered = accounts.filter((a) => a.balance != null);
        if (!answered.length) throw new Error(`no bank account carried a balance (${accounts.length} read); nothing stored rather than $0`);
        const cashCents = Math.round(answered.reduce((s, a) => s + (a.balance as number), 0) * 100);
        await c.query(
          `INSERT INTO cash_position_snapshots (id, as_of_date, cash_cents, accounts_json, synced_at)
           VALUES ($1, $2, $3, $4, now())
           ON CONFLICT (as_of_date) DO UPDATE SET cash_cents = EXCLUDED.cash_cents, accounts_json = EXCLUDED.accounts_json, synced_at = now()`,
          [randomUUID(), todayIso, cashCents, JSON.stringify(accounts)],
        );
        console.log(`  ✓ Cash position — $${(cashCents / 100).toLocaleString("en-US")} across ${accounts.length} account(s)`);
        // R128: its own read, so a failure here never loses the bank balances above and leaves the last stored line as it was.
        try {
          const loc = await qbo.getLineOfCreditAccounts();
          await c.query(`UPDATE cash_position_snapshots SET line_of_credit_json = $2 WHERE as_of_date = $1`, [todayIso, JSON.stringify(loc)]);
          console.log(`  ✓ Line of credit — ${loc.length} account(s) read`);
        } catch (e) {
          console.log(`  ✗ Line of credit: ${e instanceof Error ? e.message : e}`);
        }
      } catch (e) {
        console.log(`  ✗ Cash position: ${e instanceof Error ? e.message : e}`);
      }
    }
    console.log("Done.");
  } finally {
    await c.end();
  }
}
main().catch((e) => { console.error(e instanceof Error ? e.message : e); process.exit(1); });
