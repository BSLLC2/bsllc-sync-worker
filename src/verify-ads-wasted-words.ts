/** Wasted words as phrase negatives, and the one way past "not covered".   npm run verify-ads-wasted-words */
import { phraseFindings, provenTerms, addKeywordPayloads, skipTally } from "./ads/ops/detect.js";
import { wastedWords, nearWord } from "./ads/ops/wasted-words.js";
import { applyChangeSet } from "./apply-ads-changes.js";
import type { SearchTermRow } from "./ads/rules.js";
import { CID, rn, facts, fakeCustomer, ok, finish } from "./verify-ads-ops-fake.js";

const row = (term: string, clicks: number, conversions = 0, cost = clicks * 2_000_000): SearchTermRow => ({
  term, campaignId: "9", campaignName: "Search", adGroupName: "g", costMicros: cost, clicks, conversions, allConversions: conversions,
});
/** A campaign converting about 8%, plus three searches carrying "jobs". */
const base = (jobs: number[] = [20, 20, 20]) => [
  row("roof repair", 250, 30), row("roof replacement quote", 150, 15),
  ...["roofing jobs", "jobs hiring roofers", "roofer jobs today"].map((t, i) => row(t, jobs[i]!)),
];
const none = { ours: [] as string[], places: [] as string[] };
const found = (terms: SearchTermRow[], ex = { ours: ["roof repair"], places: [] as string[] }) => wastedWords(terms, ex).passed.map((p) => p.phrase);

const account = (over: { places?: string[]; converting?: string[]; unreadGeo?: boolean } = {}) => {
  const f = fakeCustomer({
    campaign: [{ campaign: { id: 9, name: "Search", status: 2, resource_name: rn("campaigns", "9") } }],
    ad_group_criterion: [{ ad_group_criterion: { resource_name: rn("adGroupCriteria", "55~1"), keyword: { text: "roof repair", match_type: 3 }, status: 2 }, ad_group: { status: 2 }, campaign: { id: 9, status: 2 } }],
    campaign_criterion: [], geo_target_constant: [], search_term_view: [],
  }, []);
  const query = f.customer.query;
  f.customer.query = async (q: string) => {
    if (/type IN \('LOCATION'/.test(q)) {
      if (over.unreadGeo) throw new Error("could not read locations");
      return (over.places ?? []).map((n) => ({ campaign_criterion: { proximity: { address: { city_name: n } } } }));
    }
    if (!/FROM search_term_view/.test(q)) return query(q);
    return /all_conversions > 0/.test(q) ? (over.converting ?? []).map((t) => ({ search_term_view: { search_term: t }, metrics: { all_conversions: 1 } })) : [];
  };
  return f;
};
const args = (customer: any, terms: SearchTermRow[]) => ({
  customer, facts: facts(), input: { searchTerms: terms, campaigns: [{ id: "9", name: "Search" }], negativeRules: { byCampaign: new Map(), shared: new Map(), account: [], unread: [] }, economics: null, windowStart: "2026-09-01", windowEnd: "2026-11-30" },
}) as any;

async function main() {
  ok("a word wasting money across cheap searches is found", found(base()).join() === "jobs", found(base()).join());
  ok("one converting search refuses it", !found([...base(), row("jobs with free roof estimate", 4, 1)]).includes("jobs"));
  ok("a service word is refused", !found(base(), { ours: ["job site roofing"], places: [] }).includes("jobs"));
  ok("a form of a service word counts as it", nearWord("roofing", "roof") && nearWord("gutters", "gutter") && !nearWord("jobs", "roof"));
  ok("a place the client serves is refused", !found(base(), { ours: [], places: ["Jobs, Ohio"] }).includes("jobs"));
  ok("two clicks is not enough", !found(base([1, 1, 0])).includes("jobs"));
  ok("two different searches are not enough", !found(base().slice(0, 4)).includes("jobs"));
  ok("no campaign conversion means no test", found(base().map((t) => ({ ...t, conversions: 0, allConversions: 0 }))).length === 0);
  const read = wastedWords(base(), none);
  ok("every refusal is counted by reason", read.tested > 0 && read.refused.size > 0 && Array.from(read.refused.values()).every((n) => n > 0));

  // ── Many looks with nothing to find ─────────────────────────────────────
  let seed = 7;
  const rand = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
  const vocab = Array.from({ length: 120 }, (_, i) => `w${String.fromCharCode(97 + (i % 26))}${"qxzkvy"[i % 6]}${String.fromCharCode(97 + Math.floor(i / 26))}`);
  const RUNS = 150;
  let wrong = 0, tested = 0;
  for (let n = 0; n < RUNS; n++) {
    const terms = Array.from({ length: 400 }, (_, i) => {
      const clicks = 1 + Math.floor(rand() * rand() * 12);
      let conv = 0;
      for (let k = 0; k < clicks; k++) if (rand() < 0.06) conv++;
      return row(`${vocab[Math.floor(rand() * rand() * 120)]} ${vocab[Math.floor(rand() * 120)]} s${i}`, clicks, conv, clicks * (1_000_000 + Math.floor(rand() * 2_000_000)));
    });
    const r = wastedWords(terms, none);
    wrong += r.passed.length;
    tested += r.tested;
  }
  console.log(`  simulation: ${RUNS} accounts, ${tested} phrases tested, ${wrong} wrongly passed`);
  ok("random phrases with no real waste produce almost none", wrong / RUNS <= 0.1 && tested > RUNS * 50);

  // ── Filed, applied, and limited ─────────────────────────────────────────
  const log: string[] = [];
  const out = await phraseFindings(args(account().customer, base()), log);
  ok("it files the existing phrase negative operation", out.length === 1 && out[0]!.findingType === "phrase_negative_term" && out[0]!.changePayload!.op === "phraseNegatives"
    && out[0]!.entityId === "9:phrase:jobs" && (out[0]!.evidence as any).operation === "phrase_negative", JSON.stringify(out.map((f) => f.entityId)));
  ok("the log gives counts and names no search", /wasted words: \d+ phrase\(s\) tested · 1 passed/.test(log.join()) && !/jobs|roof /.test(log.join()), log.join());
  const f = account();
  await applyChangeSet(f.customer, CID, { client: "t", phraseNegatives: out[0]!.changePayload!.body as any }, { apply: true, onLog: () => {}, facts: facts() });
  ok("and the existing apply writes it", f.writes.length === 1 && f.writes[0]!.payload[0].keyword.text === "jobs");
  ok("a converting search found live refuses it", (await phraseFindings(args(account({ converting: ["roof jobs"] }).customer, base()))).length === 0);
  ok("a targeted city is never blocked", (await phraseFindings(args(account({ places: ["Jobs"] }).customer, base()))).length === 0);
  ok("unread locations file nothing", await phraseFindings(args(account({ unreadGeo: true }).customer, base())).then(() => false, () => true));
  const many = ["jobs", "salary", "photos", "course", "pictures"].flatMap((w, i) => ["a1", "b2", "c3"].map((s) => row(`${w} ${s}${w}`, 30 + i)));
  const capped = await phraseFindings(args(account().customer, [row("roof repair", 400, 60), ...many]));
  ok("three a campaign, the largest first", capped.map((x) => x.entityName).join() === "pictures,course,photos", capped.map((x) => x.entityName).join());

  // ── Converted searches nothing confirmed covers ─────────────────────────
  const conv = (total: number, keyword: string) => {
    const g = rn("adGroups", "55");
    const c = fakeCustomer({ search_term_view: [], keyword_view: [] });
    c.customer.query = async (q: string) => /FROM keyword_view/.test(q)
      ? [{ ad_group_criterion: { keyword: { text: keyword } }, metrics: { conversions: 3 } }]
      : [{ search_term_view: { search_term: "slate tile fix" }, ad_group: { resource_name: g }, campaign: { id: 9 }, metrics: { conversions: total } }];
    return c.customer;
  };
  const ask = async (customer: any, fx = facts()) => {
    const a = { customer, facts: fx, accounting: { promotions: [{ campaignId: "9", queries: [{ term: "slate tile fix", conversions: 2 }] }] } } as any;
    return (await provenTerms(a)).size;
  };
  ok("two conversions and every word in a converting keyword is allowed", await ask(conv(2, "slate tile fix near me")) === 1);
  ok("a word the converting keyword lacks refuses", await ask(conv(5, "slate tile")) === 0);
  ok("one conversion refuses", await ask(conv(1, "slate tile fix")) === 0);
  ok("a competitor's name stays refused", await ask(conv(5, "slate tile fix"), facts({ competitorNames: ["slate"] })) === 0);
  ok("a protected term stays refused", await ask(conv(5, "slate tile fix"), facts({ protectedPatterns: ["tile"] })) === 0);
  ok("unread stays refused", await ask({ query: async () => { throw new Error("down"); } }) === 0);
  const a = { findings: [{ findingType: "converting_search_term", entityId: "9:promote_terms", evidence: {} }], facts: facts(), input: {}, accountId: CID,
    accounting: { promotions: [{ campaignId: "9", queries: [{ term: "slate tile fix", conversions: 2 }] }] } } as any;
  const tally = skipTally();
  addKeywordPayloads(a, tally, new Set(["9|slate tile fix"]));
  ok("a proven search is put on the finding", a.findings[0].changePayload?.body[0].term === "slate tile fix" && tally.converted.size === 0);
  finish("wasted words");
}
main().catch((e) => { console.error(e); process.exit(1); });
