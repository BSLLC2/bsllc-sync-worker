import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DAY_ROW_LIMIT, dayFromGa4, dayReportBody, dayWindow, propertyDays } from "./ga4/property-days.js";

let failures = 0;
const ok = (label: string, cond: boolean) => { console.log(`  ${cond ? "✅" : "❌"} ${label}`); if (!cond) failures++; };
const row = (d: string, n: string | number) => ({ dimensionValues: [{ value: d }], metricValues: [{ value: String(n) }] });

console.log("GA4 sessions by day");
ok("YYYYMMDD becomes YYYY-MM-DD", dayFromGa4("20261208") === "2026-12-08");
ok("not a date is null", dayFromGa4("2026-12-08") === null && dayFromGa4("20261340") === null && dayFromGa4(undefined) === null && dayFromGa4("20260230") === null);
ok("window: Dec 9 is Nov 1 to Dec 8", JSON.stringify(dayWindow("2026-12-09")) === '{"start":"2026-11-01","end":"2026-12-08"}');
ok("window: Jan 3 is Dec 1 to Jan 2", JSON.stringify(dayWindow("2027-01-03")) === '{"start":"2026-12-01","end":"2027-01-02"}');
const w = { start: "2026-11-28", end: "2026-12-02" };
const r = propertyDays({ rows: [row("20261128", 10), row("20261130", "7"), row("20261202", 3)] }, w);
ok("every day gets a row", r.ok && r.rows.map((x) => x.day).join() === "2026-11-28,2026-11-29,2026-11-30,2026-12-01,2026-12-02");
ok("a day GA4 gave no row for is an explicit 0", r.ok && r.rows[1]!.sessions === 0 && r.rows[3]!.sessions === 0 && r.rows[2]!.sessions === 7);
ok("no rows at all is a read span of noughts", (() => { const x = propertyDays({}, w); return x.ok && x.rows.length === 5 && x.rows.every((y) => y.sessions === 0); })());
ok("a row outside the window is ignored", (() => { const x = propertyDays({ rows: [row("20261101", 99)] }, w); return x.ok && x.rows.every((y) => y.sessions === 0); })());
ok("a repeated day is summed", (() => { const x = propertyDays({ rows: [row("20261128", 1), row("20261128", 2)] }, w); return x.ok && x.rows[0]!.sessions === 3; })());
ok("a read at the row limit writes nothing", !propertyDays({ rows: Array.from({ length: DAY_ROW_LIMIT }, () => row("20261128", 1)) }, w).ok);
ok("a malformed row writes nothing", !propertyDays({ rows: [row("nope", 1)] }, w).ok && !propertyDays({ rows: [row("20261128", "x")] }, w).ok && !propertyDays({ rows: [{ dimensionValues: [{ value: "20261128" }] }] }, w).ok);
ok("a non-report or non-list rows writes nothing", !propertyDays(null, w).ok && !propertyDays({ rows: "x" }, w).ok);
ok("an empty window writes nothing", !propertyDays({ rows: [] }, { start: "2026-12-02", end: "2026-12-01" }).ok);
const body = dayReportBody(w) as any;
ok("the request is date x sessions, explicit range, no filter", body.dimensions[0].name === "date" && body.metrics[0].name === "sessions" && body.dateRanges[0].startDate === w.start && body.dateRanges[0].endDate === w.end && !("dimensionFilter" in body) && !("metricFilter" in body));
const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "import-ga4.ts"), "utf8");
ok("the importer wires it, skips non-client keys, and a failure is a note", /propertyDays\(/.test(src) && /not a client id/.test(src) && /recordPropertyDayFailure/.test(src));
if (failures) { console.log(`${failures} check(s) failed.`); process.exit(1); }
