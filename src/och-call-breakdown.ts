/**
 * READ-ONLY. Breaks down OCH's tracked calls for one month so the "367 calls, 150 answered"
 * figure can be explained: inbound vs outbound, admissions calls vs other, answered by talk
 * time, tracking line, business hours vs after hours, unique callers and repeats. Prints
 * counts only: never a phone number, a caller hash or any patient detail. SELECT only.
 * Queries and the admissions rule: `och-call-breakdown-lib.ts`.
 */
import "dotenv/config";
import pg from "pg";
import { withVerifyFull } from "./db-url.js";
import { breakdown } from "./och-call-breakdown-lib.js";

const CLIENT = "1bc64fac-f1ef-45ed-9815-f11cbe65cdae";
const month = (process.argv.find((a) => a.startsWith("--month=")) ?? "--month=2026-11").slice(8);

const c = new pg.Client({ connectionString: withVerifyFull(process.env.DATABASE_URL ?? "") });
await c.connect();
try {
  for (const line of await breakdown(c, CLIENT, month)) console.log(line);
} finally {
  await c.end();
}
