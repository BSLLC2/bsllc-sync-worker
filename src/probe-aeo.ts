#!/usr/bin/env tsx
import "dotenv/config";
import { credsFromEnv, aeoCheck, AEO_PROVIDERS, buildLlmPayload, rawLlmCall, llmModels } from "./dataforseo.js";

/** Key-only outline of a value: names and types, no long text, no credentials. */
function shape(v: any, d = 0): any {
  if (Array.isArray(v)) return d > 5 ? "[array]" : v.slice(0, 2).map((x) => shape(x, d + 1));
  if (v && typeof v === "object") return d > 5 ? "{object}" : Object.fromEntries(Object.entries(v).map(([k, x]) => [k, shape(x, d + 1)]));
  if (typeof v === "string") return `string(${v.length})`;
  return v === null ? "null" : typeof v;
}

/** One-off diagnostic: fires a single AEO call and prints the FULL result,
 *  including the real error message import-aeo.ts's aggregate log swallows.
 *
 *   npm run probe-aeo -- --provider=chatgpt
 */
async function main() {
  const provider = (process.argv.find((a) => a.startsWith("--provider="))?.slice(11) || "chatgpt").trim();
  const creds = credsFromEnv();
  if (provider === "all") {
    for (const p of Object.keys(AEO_PROVIDERS)) { try { const m = await llmModels(creds, p); const l = (m?.tasks?.[0]?.result ?? []) as any[]; console.log(`### MODELS ${p}: ${l.map((x) => `${x.model_name}${x.web_search ? "+ws" : ""}`).join(", ").slice(0, 700)}`); } catch (e) { console.log(`### MODELS ${p} failed ${String(e).slice(0, 100)}`); } }
    for (const p of Object.keys(AEO_PROVIDERS)) {
      const raw = await rawLlmCall(creds, p, buildLlmPayload(p, "what is the best plumber in Columbus Ohio"));
      const t = raw?.tasks?.[0];
      console.log(`### ${p} status=${t?.status_code} ${String(t?.status_message ?? "").slice(0, 120)}`);
      console.log(JSON.stringify(shape(t?.result), null, 1));
      console.log("check", JSON.stringify(await aeoCheck(creds, p, "what is the best plumber in Columbus Ohio", "Columbus", null)));
    }
    return;
  }
  const result = await aeoCheck(creds, provider, "what is suboxone", "Ohio Community Health", "ohiorecoverycenters.com");
  console.log(JSON.stringify(result, null, 2));
}

main().catch((e) => { console.error(e instanceof Error ? e.stack ?? e.message : e); process.exit(1); });
