/**
 * READ-ONLY. How many searches the expected-conversions test would block at
 * different confidence levels, from the stored search-term days. Counts only,
 * never a search (one client is healthcare). Churned clients are not read.
 *   DATABASE_URL=… npx tsx src/report-ads-thresholds.ts
 */
import pg from "pg";
import { foldedTokens } from "./ads/ops/service-cover.js";
import { DEFAULT_CLICK_TO_LEAD_DAYS, MIN_RATE_CONVERSIONS } from "./ads/ops/exact-negatives.js";
import { MIN_CLICKS_FOR_WASTED_TERM } from "./ads/evidence-strength.js";

const CHANCES = [0.05, 0.1, 0.2];

async function main() {
  const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await c.connect();
  await c.query("SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY");
  const cutoff = new Date(Date.now() - DEFAULT_CLICK_TO_LEAD_DAYS * 86_400_000).toISOString().slice(0, 10);
  const { rows } = await c.query(
    `SELECT cl.name, s.account_id, s.campaign_id, s.term, sum(s.clicks) AS clicks, sum(s.cost_micros) AS cost, sum(s.conversions) AS conv
       FROM ads_search_term_days s JOIN clients cl ON cl.id = s.client_id
      WHERE cl.status IS DISTINCT FROM 'churned' AND s.day <= $1
      GROUP BY 1, 2, 3, 4`, [cutoff]);
  const accounts = new Map<string, any[]>();
  for (const r of rows) {
    const k = `${r.name} ${r.account_id}`;
    accounts.set(k, [...(accounts.get(k) ?? []), r]);
  }
  console.log(`clicks up to ${cutoff} (${DEFAULT_CLICK_TO_LEAD_DAYS}-day mature window)`);
  for (const [name, list] of accounts) {
    const pools = new Map<string, { campaign: string; clicks: number; conv: number; cost: number }>();
    const rates = new Map<string, { clicks: number; conv: number }>();
    for (const r of list) {
      const key = `${r.campaign_id}|${foldedTokens(r.term).sort().join(" ")}`;
      const p = pools.get(key) ?? { campaign: r.campaign_id, clicks: 0, conv: 0, cost: 0 };
      p.clicks += Number(r.clicks); p.conv += Number(r.conv ?? 0); p.cost += Number(r.cost);
      pools.set(key, p);
      for (const id of [r.campaign_id, "account"]) {
        const x = rates.get(id) ?? { clicks: 0, conv: 0 };
        x.clicks += Number(r.clicks); x.conv += Number(r.conv ?? 0);
        rates.set(id, x);
      }
    }
    const rate = (id: string) => { const x = rates.get(id); return x && x.conv >= MIN_RATE_CONVERSIONS && x.clicks > x.conv ? x.conv / x.clicks : null; };
    const zero = [...pools.values()].filter((p) => p.conv === 0 && p.clicks >= MIN_CLICKS_FOR_WASTED_TERM);
    const unrated = zero.filter((p) => (rate(p.campaign) ?? rate("account")) == null).length;
    const at = CHANCES.map((chance) => {
      const hit = zero.filter((p) => { const q = rate(p.campaign) ?? rate("account"); return q != null && Math.pow(1 - q, p.clicks) <= chance; });
      return `${chance * 100}%: ${hit.length} search(es), $${(hit.reduce((s, p) => s + p.cost, 0) / 1e6).toFixed(0)}`;
    });
    const r = rate("account");
    console.log(`${name} · account rate ${r == null ? "not enough data" : `${(r * 100).toFixed(1)}%`} · ${zero.length} with ${MIN_CLICKS_FOR_WASTED_TERM}+ clicks and nothing · no rate for ${unrated} · ${at.join(" · ")}`);
  }
  if (!accounts.size) console.log("no stored search-term days");
  await c.end();
}
main().catch((e) => { console.error(`could not read: ${e.message}`); process.exit(1); });
