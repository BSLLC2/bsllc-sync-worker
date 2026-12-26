/**
 * The new Search campaign operation and turning one on, against a fake account.
 *   npx tsx src/verify-ads-new-campaign.ts
 */
import { enums } from "google-ads-api";
import { applyChangeSet, rollbackChangeSet } from "./apply-ads-changes.js";
import { PAGE_RETRY, type NewSearchCampaign } from "./ads/ops/new-campaign.js";
import { CID, rn, facts, ok, finish, changeRow } from "./verify-ads-ops-fake.js";

const URL_A = "https://bsllc.biz/rebranding-agency/";
const CINCY = { resource_name: "geoTargetConstants/1014221", canonical_name: "Cincinnati,Ohio,United States", target_type: "City", status: 2 };

const file = (over: Partial<NewSearchCampaign> = {}): NewSearchCampaign => ({
  name: "Invented | Rebranding", dailyBudgetUsd: 10, geo: ["Cincinnati, Ohio, United States"], excludedGeo: [{ id: "2124" }], languageId: "1000",
  negatives: [{ text: "course", match: "PHRASE" }],
  sitelinks: [{ text: "See Our Work", line1: "Brands and websites", line2: "For companies like yours", url: "https://bsllc.biz/our-work/" }],
  callouts: ["Strategy Before Design", "Naming and Identity"],
  snippet: { header: "Services", values: ["Branding", "Websites", "Marketing"] },
  adGroups: [{ name: "Rebranding", maxCpcUsd: 22, finalUrl: URL_A, keywords: { exact: ["rebranding agency"], phrase: ["rebranding company"] },
    ads: [{ headlines: ["Rebranding Agency", { text: "Your Company Changed", pin: 2 }, "Has Your Brand Kept Up?"],
      descriptions: ["You changed. Your brand can change with you.", "We decide what to keep first, then we rebuild the story."], path1: "rebranding" }] }],
  ...over,
});

interface World { campaigns: any[]; spent: number; timeout: "" | "before" | "after"; sent: any[][]; validated: number; removed: string[]; events: any[]; places: any[]; page: number }
function world(campaigns: any[] = []) {
  const w: World = { campaigns, spent: 0, timeout: "", sent: [], validated: 0, removed: [], events: [], places: [CINCY], page: 200 };
  const row = (c: any) => ({ campaign: c, campaign_budget: { resource_name: c.budget, amount_micros: c.amount }, metrics: { cost_micros: w.spent } });
  const live = () => w.campaigns.filter((c) => c.status !== 4);
  const customer: any = {
    query: async (q: string) => {
      if (/FROM change_event/.test(q)) return w.events;
      const place = /geo_target_constant\.name = '([^']*)'/.exec(q)?.[1];
      if (place !== undefined) return w.places.filter((g) => String(g.canonical_name).split(",")[0] === place).map((g) => ({ geo_target_constant: g }));
      const name = /campaign\.name = '([^']*)'/.exec(q)?.[1];
      const resource = /campaign\.resource_name = '([^']*)'/.exec(q)?.[1];
      if (name !== undefined) return live().filter((c) => c.name === name).map(row);
      if (resource !== undefined) return w.campaigns.filter((c) => c.resource_name === resource).map(row);
      return live().map(row);
    },
    mutateResources: async (ops: any[], o?: { validate_only?: boolean }) => {
      if (o?.validate_only) { w.validated++; return {}; }
      if (w.timeout === "before") throw new Error("DEADLINE_EXCEEDED");
      w.sent.push(ops);
      for (const op of ops.filter((x) => x.entity === "campaign")) {
        const made = rn("campaigns", String(100 + w.campaigns.length));
        const budget = ops.find((x) => x.entity === "campaign_budget" && x.resource.resource_name === op.resource.campaign_budget).resource;
        w.campaigns.push({ ...op.resource, resource_name: made, budget: `${made}-budget`, amount: budget.amount_micros });
        w.events.push(changeRow(made, `${new Date().toISOString().slice(0, 10)} 12:00:00`, ["status"], {}, {}));
      }
      if (w.timeout === "after") throw new Error("DEADLINE_EXCEEDED");
      return {};
    },
    campaigns: {
      remove: async (names: string[], o?: any) => { if (!o?.validate_only) { w.removed.push(...names); w.campaigns.filter((c) => names.includes(c.resource_name)).forEach((c) => (c.status = 4)); } return {}; },
      update: async (rows: any[], o?: any) => { if (!o?.validate_only) for (const r of rows) w.campaigns.find((c) => c.resource_name === r.resource_name).status = r.status === "ENABLED" ? 2 : 3; return {}; },
    },
  };
  return { w, customer };
}
const running = (amount: number, status = 2) => ({ resource_name: rn("campaigns", "7"), name: "December", status, advertising_channel_type: enums.AdvertisingChannelType.SEARCH,
  budget: rn("campaignBudgets", "7"), amount, final_url_suffix: "utm_source=google&utm_medium=cpc" });

const known = (over: object = {}) => facts({ clientStatus: "active", healthcare: false, competitorNames: ["LPK"], services: [{ name: "Branding", note: null }, { name: "Rebranding", note: null }],
  approvedMonthlyCents: 200_000, serviceArea: "Cincinnati, OH", launch: { clientId: "4294a47d-10d5-4a91-b0bc-ad5d6c4e4876", clientName: "BS LLC (internal)", otherClients: ["Tablespoon"], writeAuthority: "changes" }, ...over });
const fetcher = (w: World) => async () => ({ status: w.page, text: async () => "<html><body>Rebranding agency. Branding, websites, marketing.</body></html>" });

async function run(x: ReturnType<typeof world>, cs: object, over: object = {}, apply = true) {
  const said: string[] = [];
  try {
    const out = await applyChangeSet(x.customer, CID, { client: "BS LLC", ...cs }, { apply, onLog: (l) => said.push(l), facts: known(over), fetch: fetcher(x.w) });
    return { out, error: "", said: said.join("\n") };
  } catch (e) { return { out: null, error: (e as Error).message, said: said.join("\n") }; }
}

async function main() {
  const suffix = "utm_source=google&utm_medium=cpc";
  let x = world([running(5e6)]);
  let r = await run(x, { newSearchCampaign: [file()] }, {}, false);
  ok("validate only by default: validated, nothing created", !r.error && x.w.validated === 1 && !x.w.sent.length, r.error);
  ok("it says which place was matched", /matched Cincinnati,Ohio,United States/.test(r.said));

  r = await run(x, { newSearchCampaign: [file()] });
  const ops = x.w.sent[0] ?? [];
  const campaign = ops.find((o) => o.entity === "campaign")?.resource;
  ok("created in one request", !r.error && x.w.sent.length === 1, r.error);
  ok("PAUSED, manual CPC, Google Search only, presence",
    campaign?.status === enums.CampaignStatus.PAUSED && campaign.manual_cpc?.enhanced_cpc_enabled === false
    && campaign.network_settings.target_google_search && !campaign.network_settings.target_search_network && !campaign.network_settings.target_content_network
    && campaign.geo_target_type_setting.positive_geo_target_type === enums.PositiveGeoTargetType.PRESENCE);
  ok("tracking copied from the account's campaign", campaign?.final_url_suffix === suffix);
  const temps = ops.map((o) => o.resource.resource_name).filter(Boolean);
  ok("temporary ids never repeat", new Set(temps.map((t: string) => t.split("/").pop())).size === temps.length);
  const count = (entity: string) => ops.filter((o) => o.entity === entity).length;
  ok("budget, group, keywords, ad, criteria and assets are all in it", count("campaign_budget") === 1 && count("ad_group") === 1 && count("ad_group_criterion") === 2
    && count("ad_group_ad") === 1 && count("campaign_criterion") === 4 && count("asset") === 4 && count("campaign_asset") === 4);
  ok("the pin is carried", ops.find((o) => o.entity === "ad_group_ad")?.resource.ad.responsive_search_ad.headlines[1].pinned_field === enums.ServedAssetFieldType.HEADLINE_2);
  const made = r.out!.priorValues[0] as any;
  ok("what was created is recorded for undo", made?.kind === "campaign_created" && /campaigns\//.test(made.resourceName));

  r = await run(x, { newSearchCampaign: [file()] });
  ok("a repeat run is refused and sends nothing", /already exists/.test(r.error) && x.w.sent.length === 1, r.error);

  const refused = async (name: string, want: RegExp, over: Partial<NewSearchCampaign> = {}, f: object = {}, edit: (y: ReturnType<typeof world>) => void = () => {}, extra: object = {}) => {
    const y = world([running(5e6)]);
    edit(y);
    const res = await run(y, { newSearchCampaign: [file(over)], ...extra }, f);
    ok(`refused: ${name}`, want.test(res.error) && !y.w.sent.length && !y.w.validated, res.error || "it was not refused");
  };
  const group = file().adGroups[0]!, ad = group.ads[0]!;
  await refused("a page that is missing", /answered 404/, {}, {}, (y) => { y.w.page = 404; });
  PAGE_RETRY.waitMs = 1;
  await refused("a page that keeps answering 202", /answered 202/, {}, {}, (y) => { y.w.page = 202; });
  await refused("a page that redirects", /redirect/, {}, {}, (y) => { y.w.page = 301; });
  await refused("a headline over length", /over 30/, { adGroups: [{ ...group, ads: [{ ...ad, headlines: ["x".repeat(31), "Two", "Three"] }] }] });
  await refused("an unapproved claim", /may not run/, { adGroups: [{ ...group, ads: [{ ...ad, headlines: ["The Best Rebranding", "Two", "Three"] }] }] });
  await refused("a competitor's name", /competitor/, { adGroups: [{ ...group, ads: [{ ...ad, headlines: ["Better Than LPK", "Two", "Three"] }] }] });
  await refused("broad match", /never broad/, { adGroups: [{ ...group, keywords: { exact: ["a"], broad: ["rebrand"] } as any }] });
  await refused("a broad negative", /broad/, { negatives: [{ text: "course", match: "BROAD" as any }] });
  await refused("an unknown field", /does not know/, { network: "display" } as any);
  await refused("over the approved month", /above the/, { dailyBudgetUsd: 100 });
  await refused("no approved budget on record", /no approved monthly budget/, {}, { approvedMonthlyCents: null });
  await refused("a client on hold", /status is paused/, {}, { clientStatus: "paused" });
  await refused("a churned client", /has churned/, {}, { clientStatus: "churned" });
  await refused("a client with no status recorded", /status could not be read/, {}, { clientStatus: null });
  await refused("healthcare", /healthcare/, {}, { healthcare: true });
  await refused("no change authority", /authority/, {}, { launch: { ...known().launch!, writeAuthority: "advice" } });
  await refused("without the change-set command's records", /run by hand/, {}, { launch: undefined });
  await refused("an automated run", /run by hand/, {}, { automation: true });
  await refused("a place that is not exactly one", /not exactly one location/, { geo: ["Cincinnati"] });
  await refused("campaigns that track two ways", /track in 2/, {}, {}, (y) => { y.w.campaigns.push({ ...running(1e6, 3), resource_name: rn("campaigns", "8"), name: "Old", final_url_suffix: "a=b" }); });
  await refused("another change in the same file", /set of its own/, {}, {}, () => {}, { campaignNegatives: [] });

  x = world();
  x.w.timeout = "after";
  r = await run(x, { newSearchCampaign: [file({ tracking: {} })] });
  ok("no answer but it landed: confirmed from the account, sent once", !r.error && x.w.sent.length === 1 && r.out?.priorValues.length === 1, r.error);
  x = world();
  x.w.timeout = "before";
  r = await run(x, { newSearchCampaign: [file({ tracking: {} })] });
  ok("no answer and nothing there: says so and does not resend", /cannot make a second one/.test(r.error) && !x.w.sent.length, r.error);

  const undo = async (y: ReturnType<typeof world>, pv: any) => rollbackChangeSet(y.customer, [pv], { apply: true, onLog: () => {} });
  x = world();
  r = await run(x, { newSearchCampaign: [file({ tracking: {} })] });
  const pv = r.out!.priorValues[0] as any;
  x.w.spent = 5_000_000;
  let back = await undo(x, pv);
  ok("a campaign that has spent is not removed", back.manual.length === 1 && !x.w.removed.length);
  x.w.spent = 0;
  back = await undo(x, pv);
  ok("an unspent one is removed, and only it", !back.manual.length && x.w.removed.join() === pv.resourceName);

  const enable = (names: string[]) => ({ entityStatus: names.map((resourceName) => ({ entity: "campaign", resourceName, action: "enable", fromStatus: "PAUSED", label: "New", reason: "launch" })) });
  const two = () => world([running(30e6), { ...running(30e6, 3), resource_name: rn("campaigns", "50"), name: "New", budget: rn("campaignBudgets", "50") }]);
  let y = two();
  r = await run(y, enable([rn("campaigns", "50")]), { approvedMonthlyCents: 150_000 });
  ok("turning on is refused where the enabled budgets would pass the month", /above the/.test(r.error) && y.w.campaigns[1].status === 3, r.error);
  y = two();
  r = await run(y, enable([rn("campaigns", "50")]), { approvedMonthlyCents: 200_000 });
  ok("within it, the campaign is turned on", !r.error && y.w.campaigns[1].status === 2, r.error);
  for (const [name, over, want] of [["by the automation", { automation: true }, /person/], ["for a client on hold", { clientStatus: "paused" }, /status is paused/], ["for healthcare", { healthcare: true }, /healthcare/]] as const) {
    y = two();
    r = await run(y, enable([rn("campaigns", "50")]), over);
    ok(`not turned on ${name}`, want.test(r.error) && y.w.campaigns[1].status === 3, r.error);
  }
  finish("new campaign");
}
main().catch((e) => { console.error(e); process.exit(1); });
