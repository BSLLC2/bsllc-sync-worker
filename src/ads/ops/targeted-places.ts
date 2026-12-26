import { gaqlString } from "./common.js";

/** Where the account's ads are aimed, as place names. THROWS on a failed read. */
export async function targetedPlaces(customer: any, campaignId?: string): Promise<string[]> {
  const rows = await customer.query(`
    SELECT campaign_criterion.location.geo_target_constant, campaign_criterion.proximity.address.city_name,
           campaign_criterion.proximity.address.province_name
      FROM campaign_criterion
     WHERE campaign_criterion.type IN ('LOCATION', 'PROXIMITY') AND campaign_criterion.negative = FALSE ${campaignId ? `AND campaign.id = ${Number(campaignId)}` : ""}`);
  const out: string[] = [];
  const ids = new Set<string>();
  for (const r of rows as any[]) {
    const c = r.campaign_criterion;
    if (c?.location?.geo_target_constant) ids.add(String(c.location.geo_target_constant));
    for (const n of [c?.proximity?.address?.city_name, c?.proximity?.address?.province_name]) if (n) out.push(String(n));
  }
  if (ids.size) {
    const names = await customer.query(`
      SELECT geo_target_constant.canonical_name FROM geo_target_constant
       WHERE geo_target_constant.resource_name IN (${Array.from(ids, gaqlString).join(",")})`);
    if (!names.length) throw new Error("the targeted places could not be named");
    for (const r of names as any[]) out.push(String(r.geo_target_constant?.canonical_name ?? ""));
  }
  return out;
}
