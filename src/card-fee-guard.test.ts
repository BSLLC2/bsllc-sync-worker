// Run: npx tsx src/card-fee-guard.test.ts
import assert from "node:assert/strict";
import { decideCardFeeAction, isFeeLine } from "./card-fee-guard-logic.js";

const base = { kind: "invoice" as const, cardOn: true, hasFeeLine: false, optedIn: false, churned: false };
assert.equal(decideCardFeeAction(base), "turn-off-card");
assert.equal(decideCardFeeAction({ ...base, kind: "template" }), "turn-off-card");
assert.equal(decideCardFeeAction({ ...base, optedIn: true, hasFeeLine: true }), "none");
assert.equal(decideCardFeeAction({ ...base, hasFeeLine: true }), "none"); // fee line counts as opted in
assert.equal(decideCardFeeAction({ ...base, kind: "template", optedIn: true }), "add-fee");
assert.equal(decideCardFeeAction({ ...base, optedIn: true }), "report-missing-fee");
assert.equal(decideCardFeeAction({ ...base, churned: true }), "skip-churned");
assert.equal(decideCardFeeAction({ ...base, churned: true, optedIn: true, kind: "template" }), "skip-churned");
assert.equal(decideCardFeeAction({ ...base, cardOn: false }), "none");
assert.equal(decideCardFeeAction({ ...base, cardOn: false, kind: "template", optedIn: true, hasFeeLine: true }), "none");

assert.equal(isFeeLine({ Description: "Credit card Processing Fee (3%)" }), true);
assert.equal(isFeeLine({ SalesItemLineDetail: { ItemRef: { name: "Card Processing" } } }), true);
assert.equal(isFeeLine({ Description: "Monthly retainer" }), false);
console.log("card-fee-guard tests passed");
