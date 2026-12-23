/** What a requested undo leaves on the finding, and what the guards read from our own records. No database.   npm run verify-ads-rollback-settle */
import { settleRollback } from "./ads/ops/rollback-settle.js";
import { gatherOpsFacts } from "./ads/ops/facts.js";
import { ok, finish } from "./verify-ads-ops-fake.js";

function db(rows: (sql: string) => any[] = () => []) {
  const sql: { q: string; p: unknown[] }[] = [];
  return { sql, c: { query: async (q: string, p: unknown[] = []) => { sql.push({ q, p }); return { rows: rows(q) }; } } as any };
}
const reverted = (s: ReturnType<typeof db>) => s.sql.some((x) => /status = 'reverted'/.test(x.q));
const events = (s: ReturnType<typeof db>) => s.sql.filter((x) => /INSERT INTO ads_finding_events/.test(x.q)).map((x) => x.p.join(" "));

async function main() {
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
  finish("rollback and record");
}
main().catch((e) => { console.error(e); process.exit(1); });
