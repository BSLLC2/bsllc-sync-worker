/**
 * AI answers: every llm_responses/live request carries only fields the provider documents, and a failed
 * read is never stored as "brand not named". No network, no database.
 */
import { buildLlmPayload, validateLlmPayload, AEO_PROVIDERS, LLM_ALLOWED_FIELDS, aeoCheck, type AeoResult } from "./dataforseo.js";
import { summarizeAeo, excludeChurned } from "./aeo-summary.js";

let failed = 0;
function ok(c: boolean, m: string) { if (!c) { failed++; console.error("FAIL: " + m); } }

for (const [provider, seg] of Object.entries(AEO_PROVIDERS)) {
  const body = buildLlmPayload(provider, "who is the best plumber in Columbus");
  ok(validateLlmPayload(seg, body).length === 0, `${seg} payload is valid`);
  ok(Object.keys(body).every((k) => LLM_ALLOWED_FIELDS[seg]!.includes(k)), `${seg} sends only documented fields`);
}
ok(!("web_search" in buildLlmPayload("perplexity", "x")), "perplexity request has no web_search (the 40501 field)");
ok(validateLlmPayload("perplexity", { user_prompt: "x", model_name: "sonar", web_search: true }).length > 0, "validator rejects web_search on perplexity");
ok(validateLlmPayload("gemini", { user_prompt: "x", model_name: "gemini-2.5-pro", web_search: true }).length === 0, "gemini accepts web_search");
ok(validateLlmPayload("claude", { user_prompt: "x", model_name: "claude-sonnet-4-0", web_search: true, max_output_tokens: 300 }).length === 0, "claude valid");
ok(validateLlmPayload("chat_gpt", { user_prompt: "x", model_name: "gpt-4.1-mini", max_output_tokens: 5000 }).length > 0, "out-of-range max_output_tokens rejected");
ok(validateLlmPayload("claude", { user_prompt: "x", model_name: "m", temperature: 1.5 }).length > 0, "claude temperature over 1 rejected");
ok(validateLlmPayload("gemini", { model_name: "m" }).length > 0, "missing user_prompt rejected");
ok(validateLlmPayload("gemini", { user_prompt: "x" }).length > 0, "missing model_name rejected");

const R = (provider: string, mentioned: boolean, error: string | null = null): AeoResult => ({ prompt: "p", provider, mentioned, cited: false, error });
// one engine fails everywhere, the others answer and name nobody
let s = summarizeAeo(["chatgpt", "perplexity"], [[R("chatgpt", false), R("perplexity", false, "40501")], [R("chatgpt", true), R("perplexity", false, "40501")]]);
ok(s.metrics["aeo.mention_rate_perplexity"] === null, "an engine that always failed is null, not 0");
ok(s.metrics["aeo.mention_rate_chatgpt"] === 0.5, "answered engine rate counts only answered prompts");
// every call failed
s = summarizeAeo(["chatgpt"], [[R("chatgpt", false, "x")], [R("chatgpt", false, "x")]]);
ok(s.checkedPrompts === 0 && s.metrics["aeo.mention_rate"] === null, "all failed: rate is null and nothing is checked");
// partial: failed prompt is left out of the denominator
s = summarizeAeo(["chatgpt"], [[R("chatgpt", false)], [R("chatgpt", false, "x")]]);
ok(s.metrics["aeo.mention_rate"] === 0 && s.metrics["aeo.prompts_checked"] === 1 && s.metrics["aeo.prompts_tracked"] === 2, "failed prompt not counted as not named");

// aeoCheck: a 40501 and an empty answer come back as errors
const realFetch = globalThis.fetch;
const reply = (tasks: any) => (async () => new Response(JSON.stringify({ status_code: 20000, tasks }), { status: 200 })) as any;
const creds = { login: "x", password: "y" } as any;
globalThis.fetch = reply([{ status_code: 40501, status_message: "Invalid Field: 'web_search'.", result: null }]);
let r = await aeoCheck(creds, "gemini", "q", "Brand", null);
ok(!!r.error && !r.mentioned, "40501 is an error");
globalThis.fetch = reply([{ status_code: 20000, result: [{ items: [] }] }]);
r = await aeoCheck(creds, "gemini", "q", "Brand", null);
ok(!!r.error, "empty answer is an error, not 'not named'");
globalThis.fetch = reply([{ status_code: 20000, result: [{ items: [{ text: "Try Brand today" }] }] }]);
r = await aeoCheck(creds, "perplexity", "q", "Brand", null);
ok(!r.error && r.mentioned, "a real answer naming the brand is mentioned");
globalThis.fetch = realFetch;

const split = excludeChurned([{ name: "Franklin Brazing", status: "churned" }, { name: "Tablespoon", status: "active" }, { name: "Unknown", status: null }]);
ok(split.toRead.length === 1 && split.toRead[0]!.name === "Tablespoon", "churned and status-unknown clients are not read");

if (failed) { console.error(`${failed} check(s) failed`); process.exit(1); }
console.log("verify-aeo-requests: all checks passed");
