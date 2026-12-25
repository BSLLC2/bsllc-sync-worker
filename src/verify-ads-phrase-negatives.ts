/** OP phraseNegatives: apply, undo, every refusal. Fake account.   npm run verify-ads-phrase-negatives */
import { applyChangeSet, rollbackChangeSet } from "./apply-ads-changes.js";
import { CID, rn, facts, fakeCustomer, ok, refused, finish, type Fake } from "./verify-ads-ops-fake.js";
import type { OpsFacts } from "./ads/ops/common.js";

const account = (over: { converting?: string[]; terms?: string[]; keywords?: string[]; negatives?: string[]; campaign?: string; unreadable?: string[] } = {}) => {
  const f = fakeCustomer({
    campaign: [{ campaign: { id: 9, name: over.campaign ?? "Search", status: 2, resource_name: rn("campaigns", "9") } }],
    ad_group_criterion: (over.keywords ?? ["roof repair"]).map((text, n) => ({
      ad_group_criterion: { resource_name: rn("adGroupCriteria", `55~${n}`), keyword: { text, match_type: 3 }, status: 2 }, ad_group: { status: 2 }, campaign: { id: 9, status: 2 },
    })),
    campaign_criterion: (over.negatives ?? []).map((text) => ({ campaign: { id: 9 }, campaign_criterion: { keyword: { text } } })),
    search_term_view: [],
  }, over.unreadable ?? []);
  const query = f.customer.query;
  f.customer.query = async (q: string) => {
    if (!/FROM search_term_view/.test(q)) return query(q);
    if (over.unreadable?.includes("search_term_view")) throw new Error("could not read search_term_view");
    return /all_conversions > 0/.test(q)
      ? (over.converting ?? []).map((t) => ({ search_term_view: { search_term: t }, metrics: { all_conversions: 1 } }))
      : (over.terms ?? []).map((t) => ({ search_term_view: { search_term: t }, campaign: { id: 9 }, ad_group: { id: 55 }, segments: { date: "2026-12-01" }, metrics: { clicks: 1 } }));
  };
  return f;
};
const item = (phrase = "kinetic", over: Record<string, unknown> = {}) => ({ campaignId: "9", phrase, reason: "test", ...over });
const run = (f: Fake, body: unknown, over: Partial<OpsFacts> = {}, apply = true) =>
  applyChangeSet(f.customer, CID, { client: "t", phraseNegatives: body as any }, { apply, onLog: () => {}, facts: facts(over) });
const count = (f: Fake) => f.tables.campaign_criterion!.length;

async function main() {
  let f = account();
  ok("a dry run writes nothing", (await run(f, [item()], {}, false)).priorValues.length === 0 && f.writes.length === 0 && f.validated === 1);
  const out = await run(f, [item()]);
  ok("a competitor's name is added as a phrase negative", count(f) === 1 && f.writes[0]!.payload[0].keyword.match_type === "PHRASE" && f.writes[0]!.payload[0].negative === true);
  ok("and is read back", out.log.some((l) => l.includes("APPLIED and read back")), out.log.join(" | "));
  await rollbackChangeSet(f.customer, out.priorValues, { apply: true, onLog: () => {} });
  ok("undo removes it", count(f) === 0);

  const no = async (name: string, over: Parameters<typeof account>[0], phrase: string, want: RegExp, fx: Partial<OpsFacts> = {}) => {
    const x = account(over);
    await refused(name, x, () => run(x, [item(phrase)], fx), want);
  };
  await no("it blocks a search that converted", { converting: ["kinetic roofing quote"] }, "kinetic", /which converted/);
  await no("it blocks a search tied to a lead", {}, "kinetic", /tied to a lead/, { leads: [{ submittedOn: "2026-12-01", utmTerm: "kinetic roofers", disqualified: false, click: null }] });
  await no("it blocks a keyword", { keywords: ["kinetic roof quote"] }, "kinetic", /block the keyword/);
  await no("the brand", {}, "northgate roofing", /brand or a protected/);
  await no("a confirmed service", {}, "repair", /confirmed service/);
  await no("a competitor campaign's own target", { campaign: "Competitor conquest" }, "kinetic", /on purpose/);
  await no("a short single word", {}, "abc", /single short word/);
  await no("already there", { negatives: ["Kinetic"] }, "kinetic", /already a negative/);
  await no("unread leads", {}, "kinetic", /could not be read/, { leads: null });
  await no("unread services", {}, "kinetic", /could not be read/, { services: null });
  await no("unread brand", {}, "kinetic", /could not be read/, { brandPatterns: null });
  await no("unread search terms", { unreadable: ["search_term_view"] }, "kinetic", /could not read/);
  await no("unread keywords", { unreadable: ["ad_group_criterion"] }, "kinetic", /could not read/);
  finish("phrase negative");
}
main().catch((e) => { console.error(e); process.exit(1); });
