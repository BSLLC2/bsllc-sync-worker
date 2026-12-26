/** The client records a change set run by hand is checked against. Only the change-set command loads these. */
import pg from "pg";
import { digitsOnly } from "../../config.js";
import { gatherOpsFacts } from "./facts.js";
import type { OpsFacts } from "./common.js";

/** THROWS where the client or its account cannot be named. */
export async function loadLaunchFacts(databaseUrl: string, clientName: string, customerId: string, now: Date = new Date()): Promise<OpsFacts> {
  const c = new pg.Client({ connectionString: databaseUrl });
  await c.connect();
  try {
    const rows = (await c.query(`SELECT c.id, c.name, c.ads_write_authority, cm.external_id FROM clients c
      JOIN connector_mappings cm ON cm.client_id = c.id AND cm.source = 'google_ads' AND cm.enabled = true`)).rows as any[];
    const hits = rows.filter((r) => digitsOnly(String(r.external_id)) === customerId);
    if (hits.length !== 1) throw new Error(`${clientName}: account ${customerId} is not mapped to exactly one client`);
    const me = hits[0];
    const facts = await gatherOpsFacts(c, { clientId: me.id, accountId: customerId, automation: false, now });
    const others = await c.query(`SELECT name FROM clients WHERE id <> $1`, [me.id]).then((r) => r.rows.map((x: any) => String(x.name)), () => null);
    return { ...facts, launch: { clientId: me.id, clientName: me.name, otherClients: others, writeAuthority: me.ads_write_authority ?? null } };
  } finally {
    await c.end();
  }
}
