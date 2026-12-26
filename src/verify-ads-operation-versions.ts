/**
 * Each ads operation's number is pinned to the worker files that decide it, so changed code cannot keep running on an old
 * release (R207). The numbers are the app's own (its tests/fixtures/ads-operation-versions.json, copied byte for byte).
 * When this fails: raise the number in the app (shared/ads-autonomy/release.ts) and its fixture, copy the fixture here, then pin.
 */
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";

const at = (f: string) => new URL(`./ads/${f}`, import.meta.url);
const versions = JSON.parse(readFileSync(at("fixtures/ads-operation-versions.json"), "utf8")) as Record<string, number>;
const ops = (...names: string[]) => names.map((n) => `ops/${n}.ts`);
const EVERY = ops("common", "detect", "live-check", "change-limits", "limits-apply", "applied-record", "facts", "settle", "settle-run", "rollback-settle").concat("../apply-ads-changes.ts", "../ads-apply-approved.ts");
const BUDGET = [...ops("pace"), ...readdirSync(at("")).filter((f) => /^budget-.*\.ts$/.test(f)).sort()];
const FILES: Record<string, string[]> = {
  exact_negative: ops("exact-negatives", "exact-negatives-read", "negative-recheck"),
  phrase_negative: ops("phrase-negatives", "negative-recheck"),
  budget_raise: BUDGET, budget_return: BUDGET,
  keyword_bid: ops("keyword-bids", "bid-decision"), bid_target: ops("bid-targets", "bid-decision"),
  entity_status: ops("entity-status"), add_keyword: ops("add-keywords", "service-cover"),
  create_rsa: ops("create-rsa", "ad-copy", "ad-copy-rules"),
  bid_experiment: ops("bid-experiment"), ad_group_split: ops("ad-group-fit", "new-campaign", "structure", "ad-copy", "ad-copy-rules"),
  audience: ops("audiences"), auto_undo: ops("auto-undo"),
};
const PINNED: Record<string, string> = {
  exact_negative: "2:846ea95a080f",
  phrase_negative: "2:4bad198760a8",
  budget_raise: "2:22dba6be9716",
  budget_return: "2:22dba6be9716",
  keyword_bid: "2:18c27d754230",
  bid_target: "2:cdcd96f421f5",
  entity_status: "2:d0467fb99c43",
  add_keyword: "2:bbf668c675e2",
  create_rsa: "2:3b6e461a8452",
  bid_experiment: "1:a1d976ff3bc0",
  ad_group_split: "1:df10d9d116b8",
  audience: "1:97567f05a15e",
  auto_undo: "1:f622fe92d556",
};

let failed = 0;
const ok = (name: string, pass: boolean, why = "") => { if (!pass) failed++; console.log(`${pass ? "PASS" : "FAIL"}  ${name}${pass || !why ? "" : ` :: ${why}`}`); };
ok("the same operations as the app", Object.keys(versions).sort().join() === Object.keys(FILES).sort().join());
for (const [op, files] of Object.entries(FILES)) {
  const all = [...EVERY, ...files], missing = all.filter((f) => !existsSync(at(f)));
  if (missing.length) { ok(`${op} files exist`, false, missing.join(", ")); continue; }
  const h = createHash("sha256");
  for (const f of all) h.update(f).update(readFileSync(at(f)));
  const now = `${versions[op]}:${h.digest("hex").slice(0, 12)}`;
  ok(`${op} runs the code its number was pinned to`, PINNED[op] === now, `raise its number in the app, copy the fixture, then pin "${now}"`);
}
console.log(failed ? `${failed} operation version check(s) FAILED` : "all operation version checks passed");
process.exit(failed ? 1 : 0);
