#!/usr/bin/env tsx
/** Guard: the tracker import fails closed when the churned list cannot be read. No network, no database. */
import { readFileSync } from "node:fs";
import { CLIENT_LIST_UNREADABLE, gateByChurn } from "./tracker/churn-gate.js";

let n = 0, failed = 0;
function check(name: string, ok: boolean) { n++; if (!ok) { failed++; console.error(`FAIL ${name}`); } }

const cfgs = [{ clientName: "Franklin Brazing" }, { clientName: "Other Client" }];
const bad = gateByChurn(cfgs, null);
check("unreadable list: nothing is read", bad.kind === "unreadable");
check("unreadable list: says it could not read the client list", bad.kind === "unreadable" && bad.line === CLIENT_LIST_UNREADABLE && /could not read the client list/.test(bad.line));
const ok = gateByChurn(cfgs, new Set(["franklin brazing"]));
check("readable list: churned client skipped", ok.kind === "ok" && ok.skipped.length === 1 && ok.skipped[0]!.clientName === "Franklin Brazing");
check("readable list: the others are still read", ok.kind === "ok" && ok.toRead.length === 1 && ok.toRead[0]!.clientName === "Other Client");
const none = gateByChurn(cfgs, new Set());
check("empty churned list (readable): everything is read", none.kind === "ok" && none.toRead.length === 2);

const src = readFileSync(new URL("./import-tracker.ts", import.meta.url), "utf8");
check("contract: a failed churn lookup returns null, not an empty set", /catch \{ return null; \}/.test(src) && !/catch \{ return new Set\(\); \}/.test(src));
check("contract: main stops on an unreadable list", /gate\.kind === "unreadable"[\s\S]{0,200}process\.exit\(1\)/.test(src));

console.log(failed === 0 ? `ok: tracker churn gate: ${n} checks passed` : `\n${failed} of ${n} checks FAILED`);
process.exit(failed === 0 ? 0 : 1);
