import "dotenv/config";
import type pg from "pg";

/**
 * Minimal QuickBooks Online client for the worker. Auth is OAuth2 with a
 * refresh token that Intuit ROTATES on use — so the latest token is persisted
 * in the shared Postgres `integration_tokens` table (seeded once from env), not
 * a static secret that would go stale.
 *
 * Env:
 *   QBO_CLIENT_ID, QBO_CLIENT_SECRET   — from the app's Keys page
 *   QBO_REALM_ID                       — the company id (sandbox or prod)
 *   QBO_REFRESH_TOKEN                  — seed refresh token (first run only)
 *   QBO_ENV                            — "sandbox" | "production"
 *   QBO_DEFAULT_ITEM_ID                — QBO Item to bill lines against (default "1")
 */
const TOKEN_URL = "https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer";
function apiBase(): string {
  return (process.env.QBO_ENV || "sandbox") === "production"
    ? "https://quickbooks.api.intuit.com"
    : "https://sandbox-quickbooks.api.intuit.com";
}
function env(n: string): string { const v = process.env[n]; if (!v?.trim()) throw new Error(`Missing ${n}`); return v.trim(); }

interface TokenData { refresh_token: string; realm_id?: string; }

/** One billed line on an invoice — which SERVICE was sold, not just what the
 *  invoice came to. `itemId`/`itemName` are QBO's ItemRef, i.e. a row in the
 *  Products/Services catalog that `import-qbo-items.ts` already syncs into
 *  qbo_catalog_items, so a line joins to a real catalog entry rather than to a
 *  string somebody typed. A line with no ItemRef is kept with nulls: it is
 *  money that was billed, and dropping it would quietly shrink the total. */
export type QboInvoiceLine = {
  lineNum: number;
  itemId: string | null;
  itemName: string | null;
  description: string | null;
  qty: number | null;
  amountCents: number;
};

export class QboClient {
  private accessToken: string | null = null;
  constructor(private db: pg.Client) {}

  /** Current refresh token: from the DB store, else the env seed on first run. */
  private async loadToken(): Promise<TokenData> {
    const { rows } = await this.db.query<{ data: string }>(`SELECT data FROM integration_tokens WHERE provider='qbo'`);
    if (rows[0]) {
      try { const d = JSON.parse(rows[0].data) as TokenData; if (d.refresh_token) return d; } catch { /* fall through */ }
    }
    return { refresh_token: env("QBO_REFRESH_TOKEN"), realm_id: process.env.QBO_REALM_ID?.trim() };
  }
  private async saveToken(d: TokenData): Promise<void> {
    await this.db.query(
      `INSERT INTO integration_tokens (provider, data, updated_at) VALUES ('qbo', $1, now())
         ON CONFLICT (provider) DO UPDATE SET data = EXCLUDED.data, updated_at = now()`,
      [JSON.stringify(d)],
    );
  }
  get realmId(): string { return env("QBO_REALM_ID"); }

  /** Exchange the refresh token for an access token; persist the rotated one. */
  async connect(): Promise<void> {
    const tok = await this.loadToken();
    const basic = Buffer.from(`${env("QBO_CLIENT_ID")}:${env("QBO_CLIENT_SECRET")}`).toString("base64");
    const res = await fetch(TOKEN_URL, {
      method: "POST",
      headers: { Authorization: `Basic ${basic}`, "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: tok.refresh_token }),
    });
    const text = await res.text();
    // intuit_tid is Intuit's request-trace id (response header). Capturing it in
    // logs + error records lets Intuit support pinpoint a failed call fast.
    const tid = res.headers.get("intuit_tid") ?? "";
    if (!res.ok) throw new Error(`QBO token refresh ${res.status} [intuit_tid=${tid}]: ${text}`);
    const j = JSON.parse(text) as { access_token: string; refresh_token: string };
    this.accessToken = j.access_token;
    // Persist the (possibly rotated) refresh token so the next run stays valid.
    await this.saveToken({ refresh_token: j.refresh_token, realm_id: tok.realm_id ?? this.realmId });
  }

  private async call<T = any>(method: string, path: string, body?: unknown): Promise<T> {
    if (!this.accessToken) await this.connect();
    const res = await fetch(`${apiBase()}/v3/company/${this.realmId}/${path}`, {
      method,
      headers: { Authorization: `Bearer ${this.accessToken}`, Accept: "application/json", ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    const tid = res.headers.get("intuit_tid") ?? "";
    // Trace every call in the run log so a shared log ties back to Intuit's tid.
    console.log(`  qbo ${method} ${path.split("?")[0]} ${res.status} intuit_tid=${tid || "-"}`);
    if (!res.ok) throw new Error(`QBO ${method} ${path} ${res.status} [intuit_tid=${tid}]: ${text}`);
    return JSON.parse(text) as T;
  }

  /** Read-only connectivity check: forces an auth handshake (validates client
   *  id/secret + refresh token + realm) and reads the connected company's name.
   *  Creates nothing. Used by verify-qbo to confirm secrets before go-live. */
  async ping(): Promise<{ realmId: string; companyName: string }> {
    const info = await this.call<{ CompanyInfo?: { CompanyName?: string } }>("GET", `companyinfo/${this.realmId}`);
    return { realmId: this.realmId, companyName: info.CompanyInfo?.CompanyName ?? "(name unavailable)" };
  }

  /** Read-only. Same Accounting API scope as everything above — no separate
   *  Reports consent. Dates are YYYY-MM-DD. */
  async getProfitAndLoss(startDate: string, endDate: string, method?: "Accrual" | "Cash"): Promise<QboReport> {
    // Handoff 115: `accounting_method=Cash` for the cash-basis months. Omitted, the request is byte-for-byte what it was.
    return this.call<QboReport>("GET", `reports/ProfitAndLoss?start_date=${startDate}&end_date=${endDate}&summarize_column_by=Total${method ? `&accounting_method=${method}` : ""}`);
  }
  /** Point-in-time report — QBO's BalanceSheet takes only end_date. */
  async getBalanceSheet(asOfDate: string): Promise<QboReport> {
    return this.call<QboReport>("GET", `reports/BalanceSheet?end_date=${asOfDate}&summarize_column_by=Total`);
  }
  async getCashFlow(startDate: string, endDate: string): Promise<QboReport> {
    return this.call<QboReport>("GET", `reports/CashFlow?start_date=${startDate}&end_date=${endDate}&summarize_column_by=Total`);
  }
  /** Current balance of every bank/cash account — more direct and reliable
   *  than parsing a cash line out of the BalanceSheet report's nested rows. */
  async getCashAccounts(): Promise<{ id: string; name: string; balance: number | null; parentId: string | null; subAccount: boolean; fullName: string | null }[]> {
    const q = encodeURIComponent(`SELECT Id, Name, CurrentBalance, ParentRef, SubAccount, FullyQualifiedName FROM Account WHERE AccountType = 'Bank' AND Active = true`);
    const res = await this.call<{ QueryResponse?: { Account?: { Id: string; Name: string; CurrentBalance?: number; ParentRef?: { value?: string }; SubAccount?: boolean; FullyQualifiedName?: string }[] } }>("GET", `query?query=${q}`);
    // A missing CurrentBalance is unanswered, not $0 (R24): it is kept as null and left out of the total.
    return (res.QueryResponse?.Account ?? []).map((a) => ({ id: a.Id, name: a.Name, balance: typeof a.CurrentBalance === "number" && Number.isFinite(a.CurrentBalance) ? a.CurrentBalance : null, parentId: a.ParentRef?.value ?? null, subAccount: a.SubAccount === true, fullName: a.FullyQualifiedName ?? null }));
  }

  /** R128: liability accounts that are a line of credit (sub-type "LineOfCredit", or a name that reads as one).
   *  A liability's CurrentBalance is what is owed, so it is the drawn amount. A missing balance stays null (R24). */
  async getLineOfCreditAccounts(): Promise<{ id: string; name: string; balance: number | null }[]> {
    const q = encodeURIComponent(`SELECT Id, Name, CurrentBalance, AccountType, AccountSubType, Classification FROM Account WHERE Classification = 'Liability' AND Active = true MAXRESULTS 1000`);
    const res = await this.call<{ QueryResponse?: { Account?: { Id: string; Name: string; CurrentBalance?: number; AccountSubType?: string }[] } }>("GET", `query?query=${q}`);
    return (res.QueryResponse?.Account ?? [])
      .filter((a) => isLineOfCreditAccount(a.Name, a.AccountSubType))
      .map((a) => ({ id: a.Id, name: a.Name, balance: typeof a.CurrentBalance === "number" && Number.isFinite(a.CurrentBalance) ? a.CurrentBalance : null }));
  }

  // ── Depth reads (2026-09-11) — everything below is read-only and feeds
  // import-qbo-depth.ts, which stores account-level P&L, the general ledger,
  // aging and the account/vendor/class dimensions so every Financials figure
  // can be peeled back to its transactions. Report calls are throttled to
  // stay far under Intuit's 500 requests/minute per realm.
  private lastReportAt = 0;
  private async throttle(): Promise<void> {
    const minGapMs = 150;
    const wait = this.lastReportAt + minGapMs - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    this.lastReportAt = Date.now();
  }
  /** P&L with a chosen column breakdown. "Month" gives one column per
   *  calendar month in the range (plus Total); "Customers"/"Classes"/
   *  "Vendors" give one column per entity (ColKey metadata = entity id) plus
   *  a "Not Specified" column and Total. Rows are the account tree. */
  async getProfitAndLossBy(startDate: string, endDate: string, summarizeBy: "Month" | "Customers" | "Classes" | "Vendors" | "Total"): Promise<QboReport> {
    await this.throttle();
    return this.call<QboReport>("GET", `reports/ProfitAndLoss?start_date=${startDate}&end_date=${endDate}&summarize_column_by=${summarizeBy}`);
  }
  /** General ledger — every posted line, grouped by account (nested
   *  sections for sub-accounts). The one report that carries account, name
   *  (customer/vendor id), class, memo, doc number AND the transaction id
   *  (on the txn_type column) per line, so it is the transaction store. */
  async getGeneralLedger(startDate: string, endDate: string): Promise<QboReport> {
    await this.throttle();
    const columns = "tx_date,txn_type,doc_num,name,memo,split_acc,klass_name,subt_nat_amount";
    return this.call<QboReport>("GET", `reports/GeneralLedger?start_date=${startDate}&end_date=${endDate}&columns=${columns}`);
  }
  /** Aged receivables / payables summary — one row per customer / vendor,
   *  columns Current, 1-30, 31-60, 61-90, 91+ and Total. */
  async getAgedReceivables(asOfDate: string): Promise<QboReport> {
    await this.throttle();
    return this.call<QboReport>("GET", `reports/AgedReceivables?report_date=${asOfDate}&aging_period=30&num_periods=4`);
  }
  async getAgedPayables(asOfDate: string): Promise<QboReport> {
    await this.throttle();
    return this.call<QboReport>("GET", `reports/AgedPayables?report_date=${asOfDate}&aging_period=30&num_periods=4`);
  }
  /** Generic paged entity query — QBO caps a page at 1000 rows. */
  private async queryAll<T>(entity: string, fields: string, where?: string): Promise<T[]> {
    const out: T[] = [];
    let start = 1;
    for (;;) {
      await this.throttle();
      const q = encodeURIComponent(`SELECT ${fields} FROM ${entity}${where ? ` WHERE ${where}` : ""} STARTPOSITION ${start} MAXRESULTS 1000`);
      const res = await this.call<{ QueryResponse?: Record<string, T[]> }>("GET", `query?query=${q}`);
      const page = res.QueryResponse?.[entity] ?? [];
      out.push(...page);
      if (page.length < 1000) break;
      start += 1000;
    }
    return out;
  }
  /** The chart of accounts — every account, active or not (a deactivated
   *  account still owns historical lines). */
  async getAccounts(): Promise<{ id: string; name: string; fullyQualifiedName: string | null; accountType: string | null; accountSubType: string | null; classification: string | null; parentId: string | null; active: boolean; currentBalance: number | null }[]> {
    const rows = await this.queryAll<{ Id: string; Name?: string; FullyQualifiedName?: string; AccountType?: string; AccountSubType?: string; Classification?: string; ParentRef?: { value?: string }; Active?: boolean; CurrentBalance?: number }>(
      "Account", "Id, Name, FullyQualifiedName, AccountType, AccountSubType, Classification, ParentRef, Active, CurrentBalance",
    );
    return rows.map((a) => ({
      id: a.Id, name: a.Name ?? "", fullyQualifiedName: a.FullyQualifiedName ?? null, accountType: a.AccountType ?? null,
      accountSubType: a.AccountSubType ?? null, classification: a.Classification ?? null, parentId: a.ParentRef?.value ?? null,
      active: a.Active !== false, currentBalance: a.CurrentBalance ?? null,
    }));
  }
  async getVendors(): Promise<{ id: string; name: string; active: boolean; balance: number }[]> {
    const rows = await this.queryAll<{ Id: string; DisplayName?: string; Active?: boolean; Balance?: number }>("Vendor", "Id, DisplayName, Active, Balance");
    return rows.map((v) => ({ id: v.Id, name: v.DisplayName ?? "", active: v.Active !== false, balance: v.Balance ?? 0 }));
  }
  async getClasses(): Promise<{ id: string; name: string; fullyQualifiedName: string | null; active: boolean }[]> {
    const rows = await this.queryAll<{ Id: string; Name?: string; FullyQualifiedName?: string; Active?: boolean }>("Class", "Id, Name, FullyQualifiedName, Active");
    return rows.map((c) => ({ id: c.Id, name: c.Name ?? "", fullyQualifiedName: c.FullyQualifiedName ?? null, active: c.Active !== false }));
  }
  /** Every vendor bill — the AP counterpart of getInvoices(). */
  async getBills(): Promise<{ id: string; docNumber: string | null; txnDate: string | null; dueDate: string | null; totalAmt: number; balance: number; vendorId: string | null; vendorName: string | null }[]> {
    const rows = await this.queryAll<{ Id: string; DocNumber?: string; TxnDate?: string; DueDate?: string; TotalAmt?: number; Balance?: number; VendorRef?: { value?: string; name?: string } }>(
      "Bill", "Id, DocNumber, TxnDate, DueDate, TotalAmt, Balance, VendorRef",
    );
    return rows.map((b) => ({
      id: b.Id, docNumber: b.DocNumber ?? null, txnDate: b.TxnDate ?? null, dueDate: b.DueDate ?? null,
      totalAmt: b.TotalAmt ?? 0, balance: b.Balance ?? 0, vendorId: b.VendorRef?.value ?? null, vendorName: b.VendorRef?.name ?? null,
    }));
  }

  /** Every active QBO customer — id, display name, fully-qualified name
   *  (QBO's own "Parent:Child" path for a sub-customer/project — what the
   *  UI's "Client/Vendor" column actually shows, distinct from DisplayName
   *  which is just the sub-customer's own short name), and parentId (the
   *  immediate parent's Customer Id, unset for a top-level customer).
   *  Paginated (QBO caps a single query at 1000 rows). Read-only; feeds the
   *  "link this CRM company to its QBO customer" picker AND lets the app
   *  walk a sub-customer up to its top-level parent without guessing from
   *  names. */
  async getCustomers(): Promise<{ id: string; name: string; fullyQualifiedName: string | null; parentId: string | null }[]> {
    const out: { id: string; name: string; fullyQualifiedName: string | null; parentId: string | null }[] = [];
    let start = 1;
    for (;;) {
      const q = encodeURIComponent(`SELECT Id, DisplayName, FullyQualifiedName, ParentRef FROM Customer WHERE Active = true STARTPOSITION ${start} MAXRESULTS 1000`);
      const res = await this.call<{ QueryResponse?: { Customer?: { Id: string; DisplayName?: string; FullyQualifiedName?: string; ParentRef?: { value?: string } }[] } }>("GET", `query?query=${q}`);
      const page = res.QueryResponse?.Customer ?? [];
      out.push(...page.map((c) => ({
        id: c.Id, name: c.DisplayName ?? "",
        fullyQualifiedName: c.FullyQualifiedName ?? null,
        parentId: c.ParentRef?.value ?? null,
      })));
      if (page.length < 1000) break;
      start += 1000;
    }
    return out;
  }

  /** Every invoice — id, doc number, date, total, which customer it's billed
   *  to, AND its billed lines.
   *
   *  Read-only; this is the real "has this customer actually been invoiced"
   *  signal our own quote-tracking marker can't see for anything billed
   *  outside Quote Designer.
   *
   *  WHY `SELECT *` RATHER THAN A NAMED COLUMN LIST. QBO's query language will
   *  not return the Line array for a named projection — asking for `Line` by
   *  name yields nothing — so the whole entity is the only way to see what was
   *  sold. It costs a larger payload on one daily job and buys the difference
   *  between "this customer paid $4,000" and "this customer paid $4,000 for
   *  branding", which is the only form of the question the service-line mix
   *  can be built from.
   *
   *  Only SalesItemLineDetail lines are returned. QBO also emits SubTotal,
   *  Discount and Tax lines in the same array; summing those alongside the
   *  item lines would double-count every invoice that carries one. */
  async getInvoices(): Promise<{ id: string; docNumber: string | null; txnDate: string | null; dueDate: string | null; totalAmt: number; balance: number; customerId: string | null; customerName: string | null; invoiceLink: string | null; emailStatus: string | null; lines: QboInvoiceLine[] }[]> {
    type RawLine = {
      LineNum?: number;
      Amount?: number;
      DetailType?: string;
      Description?: string;
      SalesItemLineDetail?: { ItemRef?: { value?: string; name?: string }; Qty?: number };
    };
    const out: { id: string; docNumber: string | null; txnDate: string | null; dueDate: string | null; totalAmt: number; balance: number; customerId: string | null; customerName: string | null; invoiceLink: string | null; emailStatus: string | null; lines: QboInvoiceLine[] }[] = [];
    let start = 1;
    for (;;) {
      const q = encodeURIComponent(`SELECT * FROM Invoice STARTPOSITION ${start} MAXRESULTS 1000`);
      const res = await this.call<{ QueryResponse?: { Invoice?: { Id: string; DocNumber?: string; TxnDate?: string; DueDate?: string; TotalAmt?: number; Balance?: number; CustomerRef?: { value?: string; name?: string }; InvoiceLink?: string; EmailStatus?: string; Line?: RawLine[] }[] } }>("GET", `query?query=${q}&include=invoiceLink&minorversion=65`);
      const page = res.QueryResponse?.Invoice ?? [];
      out.push(...page.map((i) => ({
        id: i.Id, docNumber: i.DocNumber ?? null, txnDate: i.TxnDate ?? null, dueDate: i.DueDate ?? null,
        totalAmt: i.TotalAmt ?? 0, balance: i.Balance ?? 0,
        customerId: i.CustomerRef?.value ?? null, customerName: i.CustomerRef?.name ?? null,
        // R121: the customer's pay-online link. QuickBooks returns it only with include=invoiceLink,
        // and only where online payment is on for the invoice; otherwise null (unread, never invented).
        invoiceLink: typeof i.InvoiceLink === "string" && /^https:\/\//.test(i.InvoiceLink) ? i.InvoiceLink : null,
        // R128: QuickBooks' own send mark ("NeedToSend", "NotSet", "EmailSent"). Null when it is not returned.
        emailStatus: typeof i.EmailStatus === "string" && i.EmailStatus ? i.EmailStatus : null,
        lines: (i.Line ?? [])
          .filter((l) => l.DetailType === "SalesItemLineDetail")
          .map((l, idx) => ({
            lineNum: l.LineNum ?? idx + 1,
            itemId: l.SalesItemLineDetail?.ItemRef?.value ?? null,
            itemName: l.SalesItemLineDetail?.ItemRef?.name ?? null,
            description: l.Description ?? null,
            qty: typeof l.SalesItemLineDetail?.Qty === "number" ? l.SalesItemLineDetail.Qty : null,
            amountCents: Math.round((l.Amount ?? 0) * 100),
          })),
      })));
      if (page.length < 1000) break;
      start += 1000;
    }
    return out;
  }

  /**
   * How many invoices QuickBooks itself says the company file holds.
   *
   * The one thing that can catch an invoice read that SUCCEEDED and was still
   * short: `getInvoices()` stops paging the moment a page comes back under
   * 1000 rows, so a page that returns fewer rows than it should ends the loop
   * with no error anywhere and the caller cannot tell. Comparing what came
   * back against QuickBooks' own count is what turns "the read did not throw"
   * into "the read was complete", which is the whole precondition
   * `src/qbo/invoice-reconcile.ts` acts on.
   *
   * `SELECT COUNT(*) FROM <entity>` answers on `QueryResponse.totalCount` and
   * ignores STARTPOSITION. Returns null rather than a number whenever the
   * response does not carry one — a null is unanswered, and the reconcile
   * refuses on a null rather than assuming agreement.
   */
  async countInvoices(): Promise<number | null> {
    await this.throttle();
    const q = encodeURIComponent("SELECT COUNT(*) FROM Invoice");
    const res = await this.call<{ QueryResponse?: { totalCount?: number } }>("GET", `query?query=${q}`);
    const n = res.QueryResponse?.totalCount;
    return typeof n === "number" && Number.isFinite(n) && n >= 0 ? n : null;
  }

  /** Every payment, exploded to one row per invoice it was applied to (a
   *  single payment can cover several invoices at once) — lets us measure
   *  each customer's REAL historical days-to-pay (payment date minus the
   *  invoice's txn date) instead of assuming everyone pays on their stated
   *  terms. Line[].LinkedTxn is QBO's standard payment-application shape. */
  async getPayments(): Promise<{ paymentId: string; invoiceId: string; customerId: string | null; txnDate: string | null; amount: number }[]> {
    const out: { paymentId: string; invoiceId: string; customerId: string | null; txnDate: string | null; amount: number }[] = [];
    let start = 1;
    for (;;) {
      const q = encodeURIComponent(`SELECT Id, TxnDate, CustomerRef, Line FROM Payment STARTPOSITION ${start} MAXRESULTS 1000`);
      const res = await this.call<{ QueryResponse?: { Payment?: { Id: string; TxnDate?: string; CustomerRef?: { value?: string }; Line?: { Amount?: number; LinkedTxn?: { TxnId?: string; TxnType?: string }[] }[] }[] } }>("GET", `query?query=${q}`);
      const page = res.QueryResponse?.Payment ?? [];
      for (const p of page) {
        for (const line of p.Line ?? []) {
          for (const linked of line.LinkedTxn ?? []) {
            if (linked.TxnType !== "Invoice" || !linked.TxnId) continue;
            out.push({ paymentId: p.Id, invoiceId: linked.TxnId, customerId: p.CustomerRef?.value ?? null, txnDate: p.TxnDate ?? null, amount: line.Amount ?? 0 });
          }
        }
      }
      if (page.length < 1000) break;
      start += 1000;
    }
    return out;
  }

  /** R128: payments QuickBooks holds that are not (fully) applied to an invoice: Payment.UnappliedAmt above zero.
   *  The overdue figure on those customers is still counting an invoice the client has paid. */
  async getUnappliedPayments(): Promise<{ paymentId: string; customerId: string | null; customerName: string | null; txnDate: string | null; unapplied: number }[]> {
    const out: { paymentId: string; customerId: string | null; customerName: string | null; txnDate: string | null; unapplied: number }[] = [];
    let start = 1;
    for (;;) {
      const q = encodeURIComponent(`SELECT * FROM Payment STARTPOSITION ${start} MAXRESULTS 1000`);
      const res = await this.call<{ QueryResponse?: { Payment?: { Id: string; TxnDate?: string; CustomerRef?: { value?: string; name?: string }; UnappliedAmt?: number }[] } }>("GET", `query?query=${q}`);
      const page = res.QueryResponse?.Payment ?? [];
      for (const p of page) {
        if (typeof p.UnappliedAmt === "number" && Number.isFinite(p.UnappliedAmt) && p.UnappliedAmt > 0) {
          out.push({ paymentId: p.Id, customerId: p.CustomerRef?.value ?? null, customerName: p.CustomerRef?.name ?? null, txnDate: p.TxnDate ?? null, unapplied: p.UnappliedAmt });
        }
      }
      if (page.length < 1000) break;
      start += 1000;
    }
    return out;
  }

  /** Active recurring-invoice templates — a client with a template set up
   *  counts as "billing is arranged" even before its next line-item invoice
   *  actually generates. QBO's RecurringTransaction shape nests the template
   *  under a key named after its type ("Invoice" here) alongside a shared
   *  RecurringInfo block — logged raw on first encounter (see
   *  import-qbo-invoices-sync.ts) since Intuit's docs for this entity are
   *  thin and worth confirming against a real response once. */
  async getRecurringInvoiceTemplates(): Promise<unknown[]> {
    const q = encodeURIComponent(`SELECT * FROM RecurringTransaction`);
    const res = await this.call<{ QueryResponse?: { RecurringTransaction?: unknown[] } }>("GET", `query?query=${q}`);
    return res.QueryResponse?.RecurringTransaction ?? [];
  }

  /** Every Product/Service item — id, name, description, type, unit price,
   *  active flag, and income account name. Read-only; feeds
   *  import-qbo-items.ts's sync into qbo_catalog_items so Quote Designer can
   *  offer a live picker instead of every line silently billing against one
   *  hardcoded default item. Fetches everything (not just Active = true) so
   *  a since-deactivated item a past quote still references stays
   *  resolvable; the sync marks it inactive rather than deleting it. */
  async getItems(): Promise<{ id: string; name: string; description: string | null; type: string | null; unitPrice: number | null; active: boolean; incomeAccountName: string | null }[]> {
    const out: { id: string; name: string; description: string | null; type: string | null; unitPrice: number | null; active: boolean; incomeAccountName: string | null }[] = [];
    let start = 1;
    for (;;) {
      const q = encodeURIComponent(`SELECT Id, Name, Description, Type, UnitPrice, Active, IncomeAccountRef FROM Item STARTPOSITION ${start} MAXRESULTS 1000`);
      const res = await this.call<{ QueryResponse?: { Item?: { Id: string; Name?: string; Description?: string; Type?: string; UnitPrice?: number; Active?: boolean; IncomeAccountRef?: { name?: string } }[] } }>("GET", `query?query=${q}`);
      const page = res.QueryResponse?.Item ?? [];
      out.push(...page.map((i) => ({
        id: i.Id, name: i.Name ?? "", description: i.Description ?? null, type: i.Type ?? null,
        unitPrice: i.UnitPrice ?? null, active: i.Active !== false, incomeAccountName: i.IncomeAccountRef?.name ?? null,
      })));
      if (page.length < 1000) break;
      start += 1000;
    }
    return out;
  }

  /** Find a customer by display name, or create one. Returns the QBO Customer
   *  id. contact carries whatever real billing info we have (email, phone,
   *  address) -- on either path, an existing customer gets a sparse update
   *  with it too, so a customer created bare before a billing contact was
   *  confirmed (see resolveAccountingSetup in import-qbo-invoices.ts) gets
   *  self-healed on the next run once one shows up, without a separate
   *  one-off backfill. Deliberately does NOT touch Notes or the
   *  Given/Family name fields -- there's no clean, non-destructive place to
   *  put a contact's name on a company-type Customer record, and sparse-
   *  updating Notes risks clobbering something a human typed directly into
   *  QBO. */
  async findOrCreateCustomer(name: string, contact?: {
    email?: string | null; phone?: string | null;
    address?: { line1?: string | null; line2?: string | null; city?: string | null; state?: string | null; postalCode?: string | null; country?: string | null } | null;
  }): Promise<string> {
    const safe = name.replace(/'/g, "''");
    const q = encodeURIComponent(`SELECT * FROM Customer WHERE DisplayName = '${safe}'`);
    const found = await this.call<{ QueryResponse?: { Customer?: { Id: string; SyncToken: string }[] } }>("GET", `query?query=${q}`);
    const hit = found.QueryResponse?.Customer?.[0];
    const patch = this.buildContactPatch(contact);
    if (hit) {
      if (Object.keys(patch).length > 0) {
        await this.call("POST", "customer", { sparse: true, Id: hit.Id, SyncToken: hit.SyncToken, ...patch });
      }
      return hit.Id;
    }
    const created = await this.call<{ Customer: { Id: string } }>("POST", "customer", { DisplayName: name, ...patch });
    return created.Customer.Id;
  }

  private buildContactPatch(contact?: {
    email?: string | null; phone?: string | null;
    address?: { line1?: string | null; line2?: string | null; city?: string | null; state?: string | null; postalCode?: string | null; country?: string | null } | null;
  }): Record<string, unknown> {
    const patch: Record<string, unknown> = {};
    if (!contact) return patch;
    if (contact.email) patch.PrimaryEmailAddr = { Address: contact.email };
    if (contact.phone) patch.PrimaryPhone = { FreeFormNumber: contact.phone };
    const a = contact.address;
    if (a && (a.line1 || a.city)) {
      patch.BillAddr = {
        ...(a.line1 ? { Line1: a.line1 } : {}),
        ...(a.line2 ? { Line2: a.line2 } : {}),
        ...(a.city ? { City: a.city } : {}),
        ...(a.state ? { CountrySubDivisionCode: a.state } : {}),
        ...(a.postalCode ? { PostalCode: a.postalCode } : {}),
        ...(a.country ? { Country: a.country } : {}),
      };
    }
    return patch;
  }

  /** Sparse-update a Customer's own email address (distinct from an
   *  invoice's per-send BillEmail) -- for the case where a customer was
   *  created before a real billing contact was known (see resolveAccountingSetup
   *  in import-qbo-invoices.ts) and the real one arrives later. QBO's update
   *  API requires the entity's current SyncToken for optimistic concurrency,
   *  so this reads it fresh immediately before writing. */
  async updateCustomerEmail(customerId: string, email: string): Promise<void> {
    const cur = await this.call<{ Customer: { SyncToken: string } }>("GET", `customer/${customerId}`);
    await this.call("POST", "customer", {
      sparse: true,
      Id: customerId,
      SyncToken: cur.Customer.SyncToken,
      PrimaryEmailAddr: { Address: email },
    });
  }

  buildLines(lines: QboLine[]) {
    const defaultItem = process.env.QBO_DEFAULT_ITEM_ID?.trim() || "1";
    return lines.filter((l) => l.amount > 0).map((l) => {
      const label = l.description ? `${l.name}: ${l.description}` : l.name;
      return {
        DetailType: "SalesItemLineDetail",
        Amount: Math.round(l.amount * 100) / 100,
        Description: l.monthly ? `${label} (monthly)` : label,
        SalesItemLineDetail: { ItemRef: { value: l.itemId || defaultItem } },
      };
    });
  }

  /** Create an invoice from line items. Amounts are dollars. Optionally link the
   *  originating estimate, set an email + due date, and turn on QBO's own
   *  hosted "Pay Now" online-payment link (AllowOnlineACHPayment /
   *  AllowOnlineCreditCardPayment — confirmed real Invoice fields; requires
   *  QuickBooks Payments enabled on the company). That hosted page is also
   *  where a client can save a card, so this is the one piece of "autopay"
   *  actually settable via the public Accounting API — see the doc comment
   *  on createRecurringInvoiceTemplate for what isn't. */
  async createInvoice(customerId: string, lines: QboLine[], opts?: { email?: string | null; dueDate?: string | null; allowCardPayment: boolean; customerMemo?: string | null }): Promise<string> {
    return (await this.createInvoiceFull(customerId, lines, opts)).id;
  }

  /** Same as createInvoice but also returns QBO's DocNumber (the number the client sees). */
  async createInvoiceFull(customerId: string, lines: QboLine[], opts?: { email?: string | null; dueDate?: string | null; allowCardPayment: boolean; customerMemo?: string | null }): Promise<{ id: string; docNumber: string | null }> {
    const body: Record<string, unknown> = {
      CustomerRef: { value: customerId },
      Line: this.buildLines(lines),
    };
    if (opts?.email) { body.BillEmail = { Address: opts.email }; body.EmailStatus = "NeedToSend"; }
    if (opts?.dueDate) body.DueDate = opts.dueDate;
    if (opts?.customerMemo) body.CustomerMemo = { value: opts.customerMemo.slice(0, 1000) };
    // Always set both explicitly: unset falls back to the company default (card on).
    body.AllowOnlineACHPayment = true; body.AllowOnlineCreditCardPayment = opts?.allowCardPayment === true;
    const inv = await this.call<{ Invoice: { Id: string; DocNumber?: string } }>("POST", "invoice", body);
    return { id: inv.Invoice.Id, docNumber: inv.Invoice.DocNumber ?? null };
  }

  /** (Re)send an existing invoice by email — QBO's own dedicated endpoint,
   *  distinct from creating one. This is also the only lever for "remind the
   *  client about an overdue invoice": QBO has no separate reminder
   *  endpoint, so sending the same invoice again IS the nudge. sendTo
   *  overrides the invoice's own BillEmail for this one send only. */
  async sendInvoice(invoiceId: string, sendTo?: string | null): Promise<void> {
    const q = sendTo ? `?sendTo=${encodeURIComponent(sendTo)}` : "";
    await this.call("POST", `invoice/${invoiceId}/send${q}`);
  }

  /** Create a QBO Recurring Invoice template — the monthly-billing
   *  counterpart to createInvoice, for a signed quote's recurring line
   *  items. Mirrors the shape import-qbo-invoices-sync.ts already reads
   *  back (RecurringTransaction → Invoice.RecurringInfo.ScheduleInfo).
   *  startDate/endDate are YYYY-MM-DD; startDate's day-of-month becomes the
   *  template's billing day. endDate omitted = ongoing/evergreen. opts sets
   *  who invoices go to/CC once the client's accounting setup confirms it —
   *  falls back to whoever signed if there's no confirmed billing contact
   *  yet, and turns on the same hosted online-payment link as createInvoice
   *  on every invoice this template generates.
   *
   *  What this does NOT do: enroll the client in QBO's actual "Autopay"
   *  (the toggle in a recurring invoice's Payment Options that auto-charges
   *  their saved card on every future due date with no click). That's a
   *  documented QBO product feature, but Intuit doesn't expose a field for
   *  it on the public v3 RecurringTransaction/Invoice resource — it's
   *  either UI-only or requires a separate Payments-specific API this
   *  integration doesn't hold credentials for. Confirmed via Intuit's own
   *  support docs; direct API-reference access was blocked from this
   *  environment, so treat "is there a field after all" as still open if
   *  revisited. Until resolved, a client who picks the lower autopay rate
   *  gets AllowOnlineCreditCardPayment (can save a card at pay time) but not
   *  true zero-click future billing — check qbo_sync_error-style follow-up
   *  or ask BS LLC's QBO rep whether Autopay can be turned on per-template
   *  from the QBO UI after this creates it. */
  async createRecurringInvoiceTemplate(
    customerId: string, name: string, lines: QboLine[], startDate: string, endDate?: string | null,
    opts?: { email?: string | null; ccEmails?: string | null; allowCardPayment: boolean },
  ): Promise<string> {
    const dayOfMonth = Number(startDate.slice(8, 10)) || 1;
    const invoice: Record<string, unknown> = {
      CustomerRef: { value: customerId },
      Line: this.buildLines(lines),
      RecurringInfo: {
        Name: name,
        Active: true,
        // Required by QBO's API (confirmed live 2026-09-01: creation fails
        // with "Required param missing... RecurringInfo.RecurType" without
        // it) but undocumented as required in most third-party references.
        // "Automated" = QBO generates and sends each cycle's invoice on its
        // own; "Reminder" would only nudge a human to create it manually,
        // which defeats the point of a recurring retainer template.
        RecurType: "Automated",
        ScheduleInfo: {
          IntervalType: "Monthly",
          NumInterval: 1,
          DayOfMonth: dayOfMonth,
          StartDate: startDate,
          // Generate each cycle's invoice 3 days ahead of its bill date
          // instead of same-day, so there's a review window before it goes
          // out rather than it appearing (and, once "Automatically send
          // emails" is ever turned on, sending) with zero lead time.
          DaysInAdvance: 3,
          ...(endDate ? { EndDate: endDate } : {}),
        },
      },
    };
    if (opts?.email) invoice.BillEmail = { Address: opts.email };
    if (opts?.ccEmails) invoice.BillEmailCc = { Address: opts.ccEmails };
    invoice.AllowOnlineACHPayment = true; invoice.AllowOnlineCreditCardPayment = opts?.allowCardPayment === true;
    // Wrapped as RecurringTransaction.Invoice.Id, NOT flat Invoice.Id --
    // confirmed live 2026-09-01 (the flat shape threw "Cannot read
    // properties of undefined (reading 'Id')" despite QBO returning 200).
    // Matches the read-side shape getRecurringInvoiceTemplates() already
    // expects (RecurringTransaction[].Invoice), which should have been the
    // tell the first time this was written.
    const created = await this.call<{ RecurringTransaction: { Invoice: { Id: string } } }>("POST", "recurringtransaction", { Invoice: invoice });
    return created.RecurringTransaction.Invoice.Id;
  }

  /** Raw open invoices (Balance > 0) with SyncToken and the online-payment flags, for card-fee-guard. */
  async getOpenInvoicesRaw(): Promise<QboRawInvoice[]> {
    return this.queryAll<QboRawInvoice>("Invoice", "*", "Balance > '0'");
  }

  /** Sparse update of an invoice's online-payment flags only. Never touches lines or amounts, never emails. */
  async setInvoicePaymentOptions(invoiceId: string, syncToken: string, allowCard: boolean): Promise<void> {
    await this.call("POST", "invoice", { Id: invoiceId, SyncToken: syncToken, sparse: true, AllowOnlineACHPayment: true, AllowOnlineCreditCardPayment: allowCard });
  }

  /** Sparse update of a recurring Invoice template (same RecurringTransaction.Invoice wrapper as create).
   *  `extra` may carry a full replacement Line array (QBO replaces Line wholesale on update). */
  async updateRecurringInvoiceTemplate(id: string, syncToken: string, patch: { allowCard?: boolean; lines?: unknown[] }): Promise<void> {
    const invoice: Record<string, unknown> = { Id: id, SyncToken: syncToken, sparse: true };
    if (patch.allowCard !== undefined) { invoice.AllowOnlineACHPayment = true; invoice.AllowOnlineCreditCardPayment = patch.allowCard; }
    if (patch.lines) invoice.Line = patch.lines;
    await this.call("POST", "recurringtransaction", { Invoice: invoice });
  }

  /** Attach a file (e.g. the signed-quote PDF) to an Invoice record via QBO's
   *  multipart Attachable upload — a separate endpoint from the JSON
   *  Accounting API `call()` above, since it needs actual multipart/
   *  form-data, not JSON. Best-effort by design at the call site: a failed
   *  attach shouldn't fail the invoice/billing it's attached to. */
  async attachPdfToInvoice(invoiceId: string, fileName: string, pdfBytes: Buffer): Promise<void> {
    if (!this.accessToken) await this.connect();
    const metadata = {
      // IncludeOnSend: without it, QBO attaches the file to the invoice
      // record but leaves "Attach to email" unchecked, so sendInvoice()
      // wouldn't actually deliver the signed-quote PDF to the client.
      AttachableRef: [{ EntityRef: { type: "Invoice", value: invoiceId }, IncludeOnSend: true }],
      FileName: fileName,
      ContentType: "application/pdf",
    };
    const form = new FormData();
    form.append("file_metadata_01", new Blob([JSON.stringify(metadata)], { type: "application/json" }), "attachment.json");
    form.append("file_content_01", new Blob([new Uint8Array(pdfBytes)], { type: "application/pdf" }), fileName);
    const res = await fetch(`${apiBase()}/v3/company/${this.realmId}/upload`, {
      method: "POST",
      headers: { Authorization: `Bearer ${this.accessToken}`, Accept: "application/json" },
      body: form,
    });
    const text = await res.text();
    const tid = res.headers.get("intuit_tid") ?? "";
    console.log(`  qbo POST upload(attach) ${res.status} intuit_tid=${tid || "-"}`);
    if (!res.ok) throw new Error(`QBO upload ${res.status} [intuit_tid=${tid}]: ${text}`);
  }
}

export interface QboRawInvoice {
  Id: string; SyncToken: string; DocNumber?: string; Balance?: number;
  CustomerRef?: { value?: string; name?: string };
  AllowOnlineCreditCardPayment?: boolean; AllowOnlineACHPayment?: boolean;
  Line?: { Id?: string; Amount?: number; DetailType?: string; Description?: string; SalesItemLineDetail?: { ItemRef?: { value?: string; name?: string } } }[];
  RecurringInfo?: { Name?: string; Active?: boolean };
}
export interface QboLine { name: string; description?: string | null; amount: number; itemId?: string | null; monthly?: boolean }

// Shape of a QBO Reports API response (ProfitAndLoss/BalanceSheet/CashFlow) —
// deliberately loose since the exact nesting varies by report and by which
// rows/columns are present for a given date range. Callers should treat this
// as "search it," never assume a fixed shape.
export interface QboReportCol { value?: string; id?: string }
export interface QboReportRow {
  group?: string;
  type?: string;
  ColData?: QboReportCol[];
  Header?: { ColData?: QboReportCol[] };
  Rows?: { Row?: QboReportRow[] };
  Summary?: { ColData?: QboReportCol[] };
}
export interface QboReportColumn { ColTitle?: string; ColType?: string; MetaData?: { Name?: string; Value?: string }[] }
export interface QboReport {
  Header?: { StartPeriod?: string; EndPeriod?: string; Time?: string; ReportName?: string; Option?: { Name?: string; Value?: string }[] };
  Columns?: { Column?: QboReportColumn[] };
  Rows?: { Row?: QboReportRow[] };
}

/** Try group names in priority order: the first name that yields a number wins,
 *  regardless of where its row sits in the report (findReportTotal returns the
 *  first row matching ANY name in report order, which put NetOperatingIncome
 *  ahead of NetIncome on a P&L). */
export function findReportTotalPreferred(report: QboReport, groupNames: string[]): number | null {
  for (const g of groupNames) {
    const n = findReportTotal(report, [g]);
    if (n != null) return n;
  }
  return null;
}

/** Recursively search a QBO report for a summary row matching any of the
 *  given group names (QBO's own row-grouping key, e.g. "NetIncome",
 *  "TotalIncome", "GrossProfit" on a P&L; "TotalAssets", "TotalLiabilities",
 *  "TotalEquity" on a Balance Sheet) — case-insensitive since Intuit isn't
 *  perfectly consistent about it. Returns the last (total) column parsed as
 *  a number, or null if that row never shows up for this report/date range. */
/** The amount of the first data row whose account name matches, in dollars. Null when the report has no such row (never zero). */
export function findReportRowAmount(report: QboReport, nameMatch: RegExp): number | null {
  let found: number | null = null;
  const walk = (rows?: QboReportRow[]) => {
    if (found != null || !rows) return;
    for (const row of rows) {
      if (found != null) return;
      const label = row.ColData?.[0]?.value;
      if (row.type === "Data" && label && nameMatch.test(label)) {
        const raw = row.ColData?.at(-1)?.value;
        const n = raw == null || raw === "" ? NaN : Number(raw);
        if (Number.isFinite(n)) { found = n; return; }
      }
      walk(row.Rows?.Row);
    }
  };
  walk(report.Rows?.Row);
  return found;
}

export function findReportTotal(report: QboReport, groupNames: string[]): number | null {
  const wanted = new Set(groupNames.map((g) => g.toLowerCase()));
  let found: number | null = null;
  const parseAmount = (cols?: { value?: string }[]): number | null => {
    const raw = cols?.at(-1)?.value;
    if (raw == null || raw === "") return null;
    const n = Number(raw);
    return Number.isFinite(n) ? n : null;
  };
  const walk = (rows?: QboReportRow[]) => {
    if (found != null || !rows) return;
    for (const row of rows) {
      if (found != null) return;
      if (row.group && wanted.has(row.group.toLowerCase())) {
        const n = parseAmount(row.Summary?.ColData ?? row.ColData);
        if (n != null) { found = n; return; }
      }
      walk(row.Rows?.Row);
    }
  };
  walk(report.Rows?.Row);
  return found;
}

/** R128: is this liability account a line of credit? QuickBooks' sub-type first, then the name. Pure. */
export function isLineOfCreditAccount(name: string | null | undefined, subType: string | null | undefined): boolean {
  if (subType === "LineOfCredit") return true;
  return /line of credit|\bLOC\b/i.test(name ?? "");
}
