# Owner tax & cash — annual worksheet

The numbers behind the "Owner tax & cash — annual actions" project in the OS
(`npm run seed-owner-annual-actions`). Fill this in each December, per owner.
BS LLC is an S-corp owned 50/50 by Ben and Sebastien; both live in Cincinnati
(Mt. Lookout, North Avondale) and own their homes.

## 1. Accountable-plan reimbursements (phone, internet, mileage)

**No home office.** Both owners work from shared first-floor rooms (dining,
living, sunroom), which fails the "regular and exclusive use" test, and BS LLC
has an office (1008 Race). Don't reimburse home costs unless a room becomes a
dedicated office *and* the CPA agrees the use is for BS LLC's convenience.

| Input (per owner) | Seb | Ben |
|---|---|---|
| Phone bill for the year | | |
| Phone business-use % (from a one-month sample) | | |
| Home internet bill for the year | | |
| Internet business-use % | | |
| Business miles (log: home → client/meeting sites; not home → Race St) | | |
| **Reimbursement = phone × % + internet × % + miles × IRS standard rate** | | |

BS LLC deducts these **only when paid** (related-party rule for S-corp
shareholders), so pay by Dec 31 under a signed accountable plan.

## 2. Augusta rule (§280A(g))

`Rent = days used (max 14 per home per year) × fair daily rate for comparable local meeting space`

- Rate: 2–3 written quotes for a comparable meeting room or event space near
  each home, for the same headcount. Use the middle quote.
- Each day: agenda, attendees, minutes, and a business purpose (planning,
  client workshop, staff meeting).
- BS LLC pays an invoice from the owner. Deductible to BS LLC, tax-free to
  the owner. Pay by Dec 31.

## 3. Should we borrow on the line of credit to fund a year-end deduction?

Only when **all three** hold:

1. The CPA projection shows 2026 taxable income (after the cash-vs-accrual and
   Form 3115 decisions) still **above** the deduction, and each owner has
   enough stock basis (Form 7203). Otherwise the deduction is worth little or
   creates a basis problem.
2. The item is deductible **only if paid in 2026** (accountable-plan
   phone/internet/mileage, Augusta rent). Things that can wait — profit sharing (deadline Sep 15, 2027
   extended), 529s, HSA personal contributions (Apr 15) — never get borrowed
   for.
3. It's repaid from collections within ~60 days.

Test:

```
benefit  = amount × marginal rate        (≈ 22–24% federal + 1.8% Cincinnati at entity;
                                          Ohio ≈ 0 under the $250k Business Income Deduction)
cost     = amount × LOC APR × days ÷ 365
borrow if benefit > cost and tests 1–3 pass
```

Example: $8,000 for 45 days at 10% APR costs ≈ $99; at ~25% it saves ≈ $2,000.

## 4. Line of credit paydown

- No owner distributions while the LOC has a balance, except tax distributions
  sized by the CPA.
- Every collection over a small operating floor goes to the LOC.
- Pay payroll and operating bills from the EIDL reserve where the loan terms
  allow (working capital), so collections go to the LOC. Never use EIDL money
  for owner distributions.
- Once the CPA confirms 2026 taxable income, cut the $6,500/month Chase Tax
  Account sweep to what's actually needed and send the excess to the LOC.
