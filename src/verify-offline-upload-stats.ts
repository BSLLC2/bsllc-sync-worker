#!/usr/bin/env tsx
/**
 * Guard for what the OCH upload says about itself (handoff 146, R97). No database, no network: it composes
 * src/ads/offline-upload-stats.ts over invented runs, then reads import-offline-conversions.ts to check the job
 * records through it. Every number below is invented.
 *
 *   npm run verify-offline-upload-stats
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { statsKey, nextStats, statsLine, statsRed, cleanError, runRejectedInLine, STATS_ERROR_MAX } from "./ads/offline-upload-stats";

let failed = 0;
const ok = (name: string, cond: boolean) => { if (!cond) failed++; console.log(`${cond ? "ok  " : "FAIL"} ${name}`); };
const at = (iso: string) => new Date(`${iso}T09:00:00Z`);

ok("the key is per client", statsKey("ohio-community-health-och") === "offline_upload_stats:ohio-community-health-och");

// A validate run first: nothing was sent, so no count is known and none is written as 0.
const v0 = nextStats(null, { mode: "validate", at: at("2026-11-20"), accepted: null, rejected: null, error: null });
ok("a validate run with nothing before it carries no counts", v0.sent === undefined && v0.accepted === undefined && v0.rejected === undefined && v0.days === undefined);
ok("its line names the mode only", statsLine(v0) === "mode=validate");
ok("and it is not red", !statsRed(v0));

// Sends over several days roll into 7-day totals.
let cur = JSON.stringify(nextStats(JSON.stringify(v0), { mode: "send", at: at("2026-11-20"), accepted: 3, rejected: 0, error: null }));
cur = JSON.stringify(nextStats(cur, { mode: "send", at: at("2026-11-22"), accepted: 4, rejected: 1, error: null }));
const v3 = nextStats(cur, { mode: "send", at: at("2026-11-26"), accepted: 2, rejected: 0, error: null });
ok("totals are the sum across runs inside seven days", v3.sent === 10 && v3.accepted === 9 && v3.rejected === 1);
ok("the line carries mode and the three counts", statsLine(v3) === "mode=send sent=10 accepted=9 rejected=1");
ok("a rejected row makes it red", statsRed(v3));
const v4 = nextStats(JSON.stringify(v3), { mode: "send", at: at("2026-11-27"), accepted: 1, rejected: 0, error: null });
ok("a day that falls out of the window leaves the total (the window on 27 Nov starts 21 Nov)", v4.sent === 8 && v4.accepted === 7 && v4.rejected === 1);
const v5 = nextStats(JSON.stringify(v4), { mode: "send", at: at("2026-11-29"), accepted: 0, rejected: 0, error: null });
ok("a run that sent nothing keeps the rolling totals", v5.sent === 3 && v5.rejected === 0 && v5.mode === "send");
const sameDay = nextStats(JSON.stringify(v4), { mode: "send", at: at("2026-11-27"), accepted: 2, rejected: 0, error: null });
ok("two runs on one day add to that day", sameDay.days!.filter((d) => d.d === "2026-11-27").length === 1 && sameDay.accepted === 9);

// A validate run after sends does not change the totals.
const afterValidate = nextStats(JSON.stringify(v4), { mode: "validate", at: at("2026-11-28"), accepted: null, rejected: null, error: null });
ok("a validate run leaves the totals alone", afterValidate.sent === v4.sent && afterValidate.accepted === v4.accepted && afterValidate.mode === "validate");

// Errors.
const e = nextStats(null, { mode: "send", at: at("2026-11-28"), accepted: 0, rejected: 2, error: "x".repeat(500) });
ok("an error is kept to 300 characters", e.error != null && e.error.length === STATS_ERROR_MAX);
ok("an error makes it red", statsRed(e));
ok("a blank error is null", cleanError("  \n ") === null && cleanError(null) === null);
ok("an error is one line", !/\n/.test(cleanError("a\nb\n c") ?? "\n"));
ok("broken stored JSON starts over instead of throwing", nextStats("{not json", { mode: "send", at: at("2026-11-28"), accepted: 1, rejected: 0, error: null }).sent === 1);

// The value holds counts only: no id, no person.
ok("the stored value carries no click id or personal key", Object.keys(v3).sort().join() === "accepted,at,days,error,mode,rejected,sent" && v3.days!.every((d) => Object.keys(d).sort().join() === "accepted,d,rejected,sent"));

// Wiring: the job records through the module, at the end of a send and on each failure.
const here = path.dirname(fileURLToPath(import.meta.url));
const job = readFileSync(path.join(here, "import-offline-conversions.ts"), "utf8");

// The heartbeat judges this run, not the week (the Dec 11 refusal cured on Dec 12 kept the job red to Dec 18).
const refusedRun = { mode: "send" as const, at: at("2026-12-11"), accepted: 0, rejected: 1, error: null };
const r1 = nextStats(null, refusedRun);
const r1Line = statsLine(r1, refusedRun);
ok("a run with a refused row says so in its own counts", r1Line === "mode=send sent=1 accepted=0 rejected=1 run_sent=1 run_rejected=1" && runRejectedInLine(r1Line));
const curedRun = { mode: "send" as const, at: at("2026-12-12"), accepted: 1, rejected: 0, error: null };
const r2 = nextStats(JSON.stringify(r1), curedRun);
const r2Line = statsLine(r2, curedRun);
ok("the next clean send is not red, though the week still shows the refusal", r2.rejected === 1 && r2Line.endsWith("run_sent=1 run_rejected=0") && !runRejectedInLine(r2Line));
const idleRun = { mode: "send" as const, at: at("2026-12-15"), accepted: null, rejected: null, error: null };
const r3 = nextStats(JSON.stringify(r2), idleRun);
const r3Line = statsLine(r3, idleRun);
ok("a run with nothing new carries the week only and is not red", r3Line === "mode=send sent=2 accepted=1 rejected=1" && !runRejectedInLine(r3Line));
const wfRun = readFileSync(path.join(here, "..", ".github", "workflows", "import-offline-conversions.yml"), "utf8");
ok("the workflow turns red on run_rejected, not on the 7-day rejected", wfRun.includes("grep -qE '(^| )run_rejected=[1-9]'") && !wfRun.includes("grep -qE 'rejected=[1-9]'"));
ok("the job prints this run's counts", job.includes("console.log(statsLine(v, run))"));
ok("the job imports the stats module", /offline-upload-stats/.test(job));
ok("the job records after a real send", /await recordStats\("send", sent, idRefusal\)/.test(job));
ok("the job records a refused batch before it exits", /sent\.failedBatches > 0\) \{ await recordStats\("send"/.test(job));
const wf = readFileSync(path.join(here, "..", ".github", "workflows", "import-offline-conversions.yml"), "utf8");
ok("the heartbeat note carries the stats line", /mode=\(send\|validate\)/.test(wf) && /--note=/.test(wf));
ok("the daily schedule is 08:20 UTC", /cron: "20 8 \* \* \*"/.test(wf));

if (failed) { console.error(`\n${failed} check(s) failed.`); process.exit(1); }
console.log("\nAll offline upload stats checks passed.");
