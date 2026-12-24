/** What a requested undo leaves on the finding, and what the guards read from our own records. No database.   npm run verify-ads-rollback-settle */
import { readdirSync, readFileSync } from "node:fs";
import { OPEN_ROLLBACKS_SQL, settleRollback } from "./ads/ops/rollback-settle.js";
import { gatherOpsFacts } from "./ads/ops/facts.js";
import { ok, finish } from "./verify-ads-ops-fake.js";

function db(rows: (sql: string) => any[] = () => []) {
  const sql: { q: string; p: unknown[] }[] = [];
  return { sql, c: { query: async (q: string, p: unknown[] = []) => { sql.push({ q, p }); return { rows: rows(q) }; } } as any };
}
const reverted = (s: ReturnType<typeof db>) => s.sql.some((x) => /status = 'reverted'/.test(x.q));
const events = (s: ReturnType<typeof db>) => s.sql.filter((x) => /INSERT INTO ads_finding_events/.test(x.q)).map((x) => x.p.join(" "));

/** Every SQL template in the ads job files whose brackets do not close. One missing bracket stopped every apply run on 2026-12-24. */
const balance = (q: string) => { let n = 0; for (const ch of q.replace(/'(?:[^']|'')*'/g, "").replace(/--.*$/gm, "")) { if (ch === "(") n++; if (ch === ")" && --n < 0) return -1; } return n; };
function unbalancedSql(): string[] {
  const files = [
    ...readdirSync("src/ads", { recursive: true }).map(String).filter((f) => f.endsWith(".ts")).map((f) => `src/ads/${f}`),
    ...readdirSync("src").filter((f) => /^(ads|apply-ads)[\w-]*\.ts$/.test(f)).map((f) => `src/${f}`),
  ];
  let read = 0;
  const bad = files.flatMap((f) => [...readFileSync(f, "utf8").matchAll(/`\s*(?:SELECT|INSERT INTO|UPDATE|DELETE FROM|WITH)\s[^`]*`/g)].flatMap((m) => {
    const sql = m[0].replace(/\$\{[^{}]*\}/g, "x");
    if (sql.includes("${")) return []; // nested code inside the query: the match stops short, so it cannot be judged
    read++;
    return balance(sql) === 0 ? [] : [`${f}: ${m[0].slice(0, 60)}`];
  }));
  if (read < 50) bad.push(`only ${read} queries read, so the check is not looking where it should`);
  return bad;
}

async function main() {
  ok("the undo query closes its brackets, and the check catches one that does not", balance(OPEN_ROLLBACKS_SQL) === 0 && balance(OPEN_ROLLBACKS_SQL.replace("$1)))", "$1))")) !== 0);
  const bad = unbalancedSql();
  ok("every query in the ads jobs closes its brackets", bad.length === 0, bad.join(" | "));
  let d = db();
  await settleRollback(d.c, "f1", "worker", { ok: true, message: "", result: {}, rollbackPlan: [] });
  ok("a complete undo is reverted", reverted(d) && events(d).some((e) => e.includes("rolled_back")));
  d = db();
  await settleRollback(d.c, "f1", "worker", { ok: true, message: "", result: {}, rollbackPlan: ['"roof": the bid has changed since, so it was left alone.'] });
  ok("a skipped or unconfirmed undo stays open and says what is manual", !reverted(d) && events(d).some((e) => e.includes("apply_failed") && e.includes("left alone")));

  d = db((q) => (/FROM seo_targets/.test(q) ? [{ keyword: "roof repair" }]
    : /rollback_json/.test(q) ? [{ approved_by: "automation:bot", applied_at: "2026-10-01T00:00:00Z", rollback_json: JSON.stringify([{ kind: "keyword_bid", resourceName: "r", priorCpcMicros: 0, priorEffectiveMicros: 800_000, newCpcMicros: 900_000 }]) }]
    : /FROM clients/.test(q) ? [{ name: "T", status: "active", healthcare: false }] : []));
  const f = await gatherOpsFacts(d.c, { clientId: "c", accountId: "1", automation: true });
  ok("only active SEO targets count", d.sql.some((x) => /FROM seo_targets/.test(x.q) && /active = true/.test(x.q)) && f.seoTargets?.[0] === "roof repair");
  ok("applied raises are read back from our records", f.applied?.[0]?.before === 800_000 && f.applied[0].after === 900_000 && f.applied[0].automation === true);
  d = db((q) => (/rollback_json/.test(q) ? [{ approved_by: "a", applied_at: "2026-10-01", rollback_json: "{broken" }] : []));
  ok("unreadable records are null", (await gatherOpsFacts(d.c, { clientId: "c", accountId: "1", automation: true })).applied === null);
  const row = (status: string, by: string | null) => ({ status, approved_by: by, applied_at: "2026-10-01", rollback_json: JSON.stringify([{ kind: "keyword_bid", resourceName: status, priorEffectiveMicros: 1_000_000, newCpcMicros: 1_150_000 }]) });
  const all = [row("applied", null), row("proposed", null), row("approved", "a person"), row("dismissed", "a person")];
  d = db((q) => (/rollback_json, approved_by/.test(q) ? all.filter((r) => (/status IN \('applied','verifying','won','lost'\)/.test(q) ? r.status === "applied" : r.status !== "reverted")) : []));
  const counted = (await gatherOpsFacts(d.c, { clientId: "c", accountId: "1", automation: true })).applied;
  ok("an undone change re-raised does not count as applied", counted?.length === 1 && counted[0]!.resourceName === "applied", JSON.stringify(counted?.map((r) => r.resourceName)));
  ok("a cleared approver never reads as a person", counted?.find((r) => r.resourceName === "applied")?.automation === true);
  finish("rollback and record");
}
main().catch((e) => { console.error(e); process.exit(1); });
