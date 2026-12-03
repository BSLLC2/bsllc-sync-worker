# Owner tax & cash — annual worksheet

The numbers behind the "Owner tax & cash — annual actions" project in the OS
(`npm run seed-owner-annual-actions`). Fill this in each December, per owner.
BS LLC is an S-corp owned 50/50 by Ben and Sebastien; both live in Cincinnati
(Mt. Lookout, North Avondale) and own their homes.

## 1. Accountable-plan reimbursements

### Home office (from the date a room is used only for BS LLC)

Each owner has a spare room to use as a dedicated office (Seb: 14 x 10 =
140 sq ft; Ben: measure his). It qualifies only from the date it's used
**regularly and exclusively** for BS LLC work: no guest bed, no family use.
Before that (shared dining/living/sunroom) nothing qualifies. Ask the CPA how
the Race St office affects the "for the employer's convenience" test.

| Input (per owner) | Seb | Ben |
|---|---|---|
| A. Office square feet | 140 | |
| B. Total finished square feet of the home | 2,500 | |
| **Business % = A / B** | 5.6% | |
| Date exclusive use started | Jan 1, 2026 (office only all year) | |
| **Months of exclusive use this year / 12** | 12/12 | |
| Mortgage interest for the year (Form 1098) | | |
| Property tax paid in the year (Hamilton County) | | |
| Homeowners insurance | | |
| Utilities (gas, electric, water, trash) | | |
| HOA dues | | |
| Repairs/maintenance for the whole house | | |
| **C. Total shared home costs** | | |
| Repairs only to the office (100%) | | |
| **Home-office reimbursement = Business % x C x months/12 + office-only repairs** | | |

Example: 140 / 2,000 sq ft = 7%; $10,000 of home costs gives $700 a year.

- Reimbursed mortgage interest and property tax come off Schedule A, so the
  clear gain is the utilities/insurance/repairs share plus any SALT above the
  cap.
- Depreciation share: (home cost basis - land) x business % / 39. It lowers
  the home's basis and is recaptured (up to 25%) on sale; most owners skip it.
- Office furniture and equipment can be bought by BS LLC directly.

### Phone, internet, mileage

| Input (per owner) | Seb | Ben |
|---|---|---|
| Phone bill for the year x business-use % (one-month sample) | | |
| Home internet bill x business-use % | | |
| Business miles x IRS standard rate (log; home office makes home-to-client trips business) | | |

BS LLC deducts reimbursements **only when paid** (related-party rule for S-corp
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
   home office/phone/internet/mileage, Augusta rent). Things that can wait — profit sharing (deadline Sep 15, 2027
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

## 5. Follow up with Brad later

The big-picture email (cash basis) went 12/2/2026. Raise these once he replies:

- 2026 cash-basis projection and each owner's stock basis (Form 7203).
- Home office: Seb's 140 sq ft room, office-only all year (5.6% of 2,500 sq ft). Does the Race St office hurt the convenience-of-the-employer test?
- Accountable plan for home office, phone, internet, mileage, paid by Dec 31.
- Augusta rule rent for real company meetings at both homes.
- Discretionary profit sharing for 2026, deposited by the 1120-S deadline.
- Ohio PTE election: leaning skip (it loses the Business Income Deduction).
