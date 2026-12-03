#!/usr/bin/env tsx
import "dotenv/config";
import { randomUUID } from "node:crypto";
import pg from "pg";

/**
 * Owner tax & cash — the actions Ben and Sebastien repeat every year to keep
 * BS LLC's (S-corp) and their personal tax position right. Lives in the OS as
 * a project on the internal BS LLC client so the list is in one place, not in
 * chat. The worksheet behind the calculations (home-office %, Augusta rent,
 * line-of-credit test) is docs/OWNER_TAX_ANNUAL_ACTIONS.md.
 *
 * Due dates are this cycle's (2026 tax year). Each description starts with
 * the annual date it recurs on; when a task is completed, re-run with
 * --year=2027 to seed next year's copies (keys are suffixed with the year).
 *
 * Idempotent: project keyed on (client, name); each task on
 * (source='owner-annual', external_id='<key>-<year>'). Re-running updates
 * open tasks only; status is written on first insert and never overwritten.
 *
 *   npm run seed-owner-annual-actions -- --dry-run=true
 *   npm run seed-owner-annual-actions -- --dry-run=false
 *   npm run seed-owner-annual-actions -- --year=2027 --dry-run=false
 */
function env(n: string): string { const v = process.env[n]; if (!v?.trim()) throw new Error(`Missing ${n}`); return v.trim(); }
const arg = (k: string, d = "") => (process.argv.find((a) => a.startsWith(`--${k}=`))?.slice(k.length + 3) ?? process.env[k.toUpperCase().replace(/-/g, "_")] ?? d).trim();

export const PROJECT_NAME = "Owner tax & cash — annual actions";
const INTERNAL_CLIENT = "BS LLC (internal)";
const SOURCE = "owner-annual";

type Task = {
  key: string;
  title: string;
  priority: "P0" | "P1" | "P2" | "P3";
  assignee: "Sebastien" | "Ben";
  /** Month-day this recurs on, MM-DD. Tax-year Y gets the date in Y, or in Y+1 when nextYear is set. */
  due: string;
  nextYear?: boolean;
  description: string;
};

const TASKS: Task[] = [
  // ── Year-end decisions (Nov–Dec) ──
  { key: "cpa-projection", title: "CPA year-end projection from the cash-basis P&L: taxable profit, each owner's stock basis (Form 7203), Ohio PTE = no", priority: "P0", assignee: "Sebastien", due: "12-10",
    description: "Every year by Dec 10. Decides whether any other year-end deduction is worth paying for. BS LLC files on the cash method: use QuickBooks' Cash-basis P&L (accrual books overstate taxable profit by uncollected A/R). Bring: cash-basis P&L, distributions per owner, W-2 wages per owner. 2026: cash profit $68,782.88 thru 12/3 (~$60.5k excl. unrealized UBS gain); distributions $38,416 each exceed each owner's ~$30k share, so check basis. Open: $103.8k pre-2026 subscriptions (Form 3115), EIDL interest. If taxable income or basis is thin, skip the LOC-funded moves below." },
  { key: "plan-changes", title: "401(k) plan changes to ADP (profit-sharing feature, Roth, after-tax) for next year", priority: "P2", assignee: "Sebastien", due: "11-15",
    description: "Every year by mid-November (ADP's cutoff was ~11/17 in 2026). A discretionary profit-sharing feature can also be added retroactively up to the 1120-S due date, so this is about next year's plan, not this year's deduction." },
  { key: "home-office-calc", title: "Home office: dedicate the spare room (Seb 14x10 = 140 sq ft; Ben measure), note the start date, total the home costs", priority: "P1", assignee: "Sebastien", due: "12-12",
    description: "Every year by Dec 12, both owners. Counts only from the date the room is used regularly and exclusively for BS LLC (2026: Seb's room was office-only all year, so 12/12; confirm Ben's). Inputs: office sq ft, total finished sq ft, start date, mortgage interest, property tax, insurance, utilities, HOA, repairs. Ask the CPA how the Race St office affects the convenience test. Worksheet: docs/OWNER_TAX_ANNUAL_ACTIONS.md." },
  { key: "reimb-calc", title: "Phone/internet bills + business-use %, business mileage log", priority: "P2", assignee: "Sebastien", due: "12-12",
    description: "Every year by Dec 12, both owners. Worksheet: docs/OWNER_TAX_ANNUAL_ACTIONS.md." },
  { key: "accountable-plan", title: "Sign the accountable plan (once) and pay home-office, phone/internet and mileage reimbursements by Dec 31", priority: "P1", assignee: "Sebastien", due: "12-31",
    description: "Every year by Dec 31. Shareholder reimbursements are deductible only when paid (related-party rule), so pay before year-end. Code to the matching expense (Telephone, Internet, Auto/Mileage), not Shareholder Distribution. Keep the worksheet + receipts in the year's tax folder." },
  { key: "augusta", title: "Augusta rule (§280A(g)): hold real BS LLC meetings at each owner's home, get FMV comps, invoice, pay by Dec 31", priority: "P1", assignee: "Sebastien", due: "12-31",
    description: "Every year by Dec 31. The main home-based deduction (no dedicated office needed). Up to 14 days per home. Rate = fair rental for comparable local meeting space (keep 2–3 written quotes). Keep agenda, attendees and minutes for each day. Deductible to BS LLC when paid; not income to the owner. Pay both owners similar amounts or keep distributions pro rata separately." },
  { key: "distribution-trueup", title: "Distributions pro-rata check: equalize Ben and Seb before Dec 31 (cash or shareholder-loan entry)", priority: "P1", assignee: "Sebastien", due: "12-20",
    description: "Every year by Dec 20. S-corps have one class of stock; distributions must be 50/50. If cash is short, don't borrow to equalize: book the excess as a shareholder loan to the owner who is ahead (account \"Loan to Shareholder - <name>\"), offset against that owner's first distribution next year. 2026: done 12/3 via JE 32598 — $2,376.77 loan to Seb; both owners at $38,415.99." },
  { key: "hsa", title: "HSA: fund up to the family limit (shared with spouse) — check eligibility first", priority: "P2", assignee: "Sebastien", due: "12-31",
    description: "Every year by Dec 31 through payroll (or personally by Apr 15). 2026 family limit $8,750, shared with anything the spouse/employer puts in. Ben is NOT eligible while his wife's employer health FSA is general-purpose; switch her to a limited-purpose FSA at open enrollment to make him eligible next year. For >2% shareholders, company HSA money goes in W-2 Box 1 and is deducted on the personal return." },
  { key: "health-w2", title: "Owner health premiums onto W-2 Box 1 in the final payroll (>2% shareholder health insurance)", priority: "P1", assignee: "Sebastien", due: "12-15",
    description: "Every year before the last payroll. Tell ADP the year's total premiums paid by BS LLC per owner (Seb $217.86/mo in 2026). Box 1 only, not FICA. Makes it deductible to BS LLC and lets the owner take the self-employed health insurance deduction." },
  { key: "reasonable-comp", title: "Reasonable-comp check and final payroll: set W-2 vs distribution split, document it", priority: "P2", assignee: "Sebastien", due: "12-15",
    description: "Every year before the last payroll. Keep a short memo with market comp data for each owner's role. Wages carry 15.3% FICA + 1.8% Cincinnati; distributions don't. Wages also set the 25% profit-sharing ceiling." },
  { key: "529", title: "Ohio 529 (CollegeAdvantage): contribute up to $4,000 per child by Dec 31", priority: "P3", assignee: "Sebastien", due: "12-31",
    description: "Every year by Dec 31, both families. $4,000 per beneficiary per year is deductible on the Ohio return, unlimited carryforward. Only when personal cash allows — never from the LOC." },
  { key: "w9", title: "Collect W-9s / W-8BENs from every contractor paid this year", priority: "P2", assignee: "Sebastien", due: "12-20",
    description: "Every year by Dec 20 so 1099-NECs can go out by Jan 31. 1099 threshold $2,000 for 2026 payments. Foreign (DeveloPress, TM Systems via Wise) get W-8BEN instead." },
  // ── After year-end ──
  { key: "q4-estimates", title: "Q4 estimated taxes (federal, Ohio, Cincinnati) sized from the CPA projection; cut the Tax Account sweep if over-funded", priority: "P1", assignee: "Sebastien", due: "01-15", nextYear: true,
    description: "Every year by Jan 15. Pay at least the safe harbor (110% of prior-year tax if prior AGI > $150k). If the projection shows low taxable income, reduce the $6,500/mo Chase Tax Account transfer and release the excess to the LOC." },
  { key: "w2-1099", title: "W-2s (ADP) and 1099-NECs filed and sent", priority: "P1", assignee: "Sebastien", due: "01-31", nextYear: true,
    description: "Every year by Jan 31." },
  { key: "profit-sharing-deposit", title: "Decide and deposit any profit-sharing contribution for last year (deadline = 1120-S due date incl. extension)", priority: "P2", assignee: "Sebastien", due: "03-15", nextYear: true,
    description: "Every year by Mar 15, or Sep 15 if the 1120-S is extended. Only if last year had taxable income to offset and the LOC is paid down; cap 25% of each owner's W-2 wages, $72,000 total additions incl. deferrals. Staff get a contribution too." },
  { key: "fmv-rent", title: "Related-party rent: lease at fair-market rent for BS Real Estate, reviewed yearly", priority: "P3", assignee: "Ben", due: "01-31", nextYear: true,
    description: "Every January. Document FMV with listings; $500/mo looks below market. Ask the CPA about cost segregation on the building/build-out." },
  { key: "vehicles", title: "Vehicles: mileage logs and ownership decision (company vs personal) for Sharefax/Huntington cars", priority: "P3", assignee: "Ben", due: "01-31", nextYear: true,
    description: "Every January. Ben's 2019 Jetta (Huntington, ~$9.9k balance) is not a new vehicle, so the OBBBA car-loan interest deduction doesn't apply. Company-owned → book asset + depreciation; personal → accountable-plan mileage." },
  // ── Cash discipline (monthly) ──
  { key: "loc-sweep", title: "Monthly LOC paydown: every collection over the operating floor goes to the Chase line of credit", priority: "P0", assignee: "Sebastien", due: "12-31",
    description: "Every month. Rule: no owner distributions while the LOC has a balance, except tax distributions the CPA sizes. Fund payroll and operating bills from the EIDL reserve where permitted (working capital), so client collections can go to the LOC. Target: LOC from $71.6k to $0 as the $85.6k of A/R comes in." },
];

function dueFor(t: Task, year: number): string {
  return `${t.nextYear ? year + 1 : year}-${t.due}`;
}

async function main() {
  const dryRun = arg("dry-run", "true") !== "false";
  const year = Number(arg("year", "2026"));
  if (!Number.isInteger(year) || year < 2026) throw new Error("--year must be 2026 or later");
  const c = new pg.Client({ connectionString: env("DATABASE_URL") });
  await c.connect();
  try {
    const { rows: [client] } = await c.query<{ id: string }>(`SELECT id FROM clients WHERE name = $1 LIMIT 1`, [INTERNAL_CLIENT]);
    if (!client) throw new Error(`client "${INTERNAL_CLIENT}" not found`);
    const { rows: [existing] } = await c.query<{ id: string }>(`SELECT id FROM projects WHERE client_id = $1 AND name = $2`, [client.id, PROJECT_NAME]);
    console.log(`${PROJECT_NAME} (${year}): project ${existing ? "exists" : "will create"}; ${TASKS.length} tasks${dryRun ? " (DRY RUN)" : ""}`);
    const { rows: have } = await c.query<{ external_id: string; status: string }>(`SELECT external_id, status FROM commitments WHERE client_id = $1 AND source = $2`, [client.id, SOURCE]);
    const haveBy = new Map(have.map((h) => [h.external_id, h.status]));
    for (const t of TASKS) {
      const ext = `${t.key}-${year}`;
      console.log(`  ${haveBy.has(ext) ? `update (${haveBy.get(ext)})` : "insert"}  ${t.priority}  ${dueFor(t, year)}  ${t.title}`);
    }
    if (dryRun) return;

    if (!existing) {
      await c.query(
        `INSERT INTO projects (id, client_id, name, status, description, owner_name, due_date, category, objective)
         VALUES ($1, $2, $3, 'active', $4, $5, $6, 'Internal', $7)`,
        [randomUUID(), client.id, PROJECT_NAME,
          "The year-end and monthly actions that keep BS LLC's and the owners' taxes and cash right. Worksheet: docs/OWNER_TAX_ANNUAL_ACTIONS.md in bsllc-sync-worker.",
          "Sebastien", `${year + 1}-03-15`,
          "Every deduction we're entitled to, taken in the right year, with the line of credit trending to $0."]);
    }
    for (const t of TASKS) {
      const ext = `${t.key}-${year}`;
      const due = dueFor(t, year);
      if (haveBy.has(ext)) {
        await c.query(
          `UPDATE commitments SET title = $3, description = $4, priority = $5, due_date = $6, workstream = $7, assignee_name = $8, last_updated_at = now()
            WHERE client_id = $1 AND source = $9 AND external_id = $2 AND status <> 'complete'`,
          [client.id, ext, t.title, t.description, t.priority, due, PROJECT_NAME, t.assignee, SOURCE]);
      } else {
        await c.query(
          `INSERT INTO commitments (id, client_id, priority, title, description, owner_type, owner_name, assignee_name, status, category, workstream, due_date, source, external_id)
           VALUES ($1, $2, $3, $4, $5, 'bs_llc', 'BS LLC', $6, 'not_started', 'ongoing', $7, $8, $9, $10)`,
          [randomUUID(), client.id, t.priority, t.title, t.description, t.assignee, PROJECT_NAME, due, SOURCE, ext]);
      }
    }
    console.log("done.");
  } finally { await c.end(); }
}
main().catch((e) => { console.error(e instanceof Error ? e.message : e); process.exit(1); });
