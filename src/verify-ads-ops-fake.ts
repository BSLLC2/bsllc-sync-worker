/**
 * A pretend Google Ads customer for the verify-ads-* scripts of the added
 * operations. Rows are held per table; a query is answered by its FROM table
 * and the resource names or ids it names; mutates change the held rows, so
 * read-back and undo are tested against what was actually written.
 */
import { getFieldMask } from "google-ads-api/build/src/utils.js";
import type { OpsFacts } from "./ads/ops/common.js";

export const CID = "1234567890";
export const rn = (kind: string, id: string) => `customers/${CID}/${kind}/${id}`;
export const NOW = new Date("2026-12-22T12:00:00Z");

export function facts(over: Partial<OpsFacts> = {}): OpsFacts {
  return {
    clientStatus: "active", healthcare: false, otherClients: [], protectedPatterns: ["northgate"], brandPatterns: ["northgate"], competitorNames: ["kinetic"],
    services: [{ name: "roof repair", note: null }, { name: "gutter cleaning", note: null }], aiAdNames: [], aiClient: { id: "t", name: "t", basis: "made up for tests", recordedBy: "tests", date: "2026-12-24", sellingPoints: [] }, seoTargets: [], leads: [], pausedByUs: [], applied: [], personSets: [],
    pages: [{ url: "https://example.com/roof", ok: true, readAt: "2026-12-20", texts: ["Roof repair and gutter cleaning in Austin"] }],
    automation: false, now: NOW, ...over,
  };
}

export interface Fake {
  customer: any;
  /** Rows by table. */
  tables: Record<string, any[]>;
  /** Every real (not validate_only) mutate. */
  writes: { service: string; method: string; payload: any }[];
  validated: number;
  queries: string[];
}

const get = (o: any, path: string) => path.split(".").reduce((x, k) => x?.[k], o);
const SERVICE_TABLE: Record<string, string> = {
  adGroupCriteria: "ad_group_criterion", adGroupAds: "ad_group_ad", adGroups: "ad_group", campaigns: "campaign", campaignCriteria: "campaign_criterion",
};

export function fakeCustomer(tables: Record<string, any[]>, unreadable: string[] = []): Fake {
  const f: Fake = { customer: null, tables, writes: [], validated: 0, queries: [] };
  let made = 0;
  const query = async (q: string) => {
    f.queries.push(q);
    const table = /FROM\s+(\w+)/i.exec(q)?.[1] ?? "";
    if (unreadable.includes(table)) throw new Error(`could not read ${table}`);
    let rows = tables[table] ?? [];
    // Equality filters on resource names and ids, the only ones the ops narrow by.
    for (const m of q.matchAll(/(\w+(?:\.\w+)*\.(?:resource_name|id))\s*=\s*'?([^'\s]+)'?/g)) {
      rows = rows.filter((r) => String(get(r, m[1]!)) === m[2]);
    }
    return structuredClone(rows);
  };
  const service = (name: string) => {
    const table = SERVICE_TABLE[name]!;
    const run = (method: "update" | "create" | "remove") => async (payload: any[], o?: { validate_only?: boolean }) => {
      if (o?.validate_only) { f.validated++; return {}; }
      f.writes.push({ service: name, method, payload });
      const list = (tables[table] ??= []);
      if (method === "update") {
        for (const p of payload) {
          for (const row of list.filter((r) => r[table]?.resource_name === p.resource_name)) {
            for (const [k, v] of Object.entries(p)) {
              if (k === "resource_name" || v == null || (Array.isArray(v) && !v.length)) continue;
              if (v && typeof v === "object" && !Array.isArray(v)) row[table][k] = { ...row[table][k], ...v };
              else row[table][k] = v;
            }
          }
        }
        return { results: payload.map((p) => ({ resource_name: p.resource_name })) };
      }
      if (method === "remove") {
        tables[table] = list.filter((r) => !(payload as unknown as string[]).includes(r[table]?.resource_name));
        return { results: [] };
      }
      return {
        results: payload.map((p) => {
          const n = 9000 + ++made;
          const group = String(p.ad_group ?? p.campaign ?? "").split("/").pop() || "0";
          const resource_name = rn(name, `${group}~${n}`);
          const parent = (tables.ad_group ?? []).find((g) => g.ad_group?.resource_name === p.ad_group);
          // A campaign criterion is read back by its campaign's id.
          const camp = typeof p.campaign === "string" ? { campaign: { id: Number(group) } } : {};
          list.push({ ...structuredClone(parent ?? {}), ...camp, [table]: { ...p, resource_name, id: n } });
          return { resource_name };
        }),
      };
    };
    return { update: run("update"), create: run("create"), remove: run("remove") };
  };
  /** The raw mutate: the mask is built from the resource as given, so a null clears. */
  const mutateResources = async (ops: any[], o?: { validate_only?: boolean }) => {
    if (o?.validate_only) { f.validated++; return {}; }
    for (const op of ops) {
      f.writes.push({ service: op.entity, method: op.operation, payload: [op.resource] });
      for (const row of (tables[op.entity] ?? []).filter((r) => r[op.entity]?.resource_name === op.resource.resource_name)) {
        for (const path of getFieldMask(op.resource).paths) if (path !== "resource_name") row[op.entity][path] = op.resource[path] ?? undefined;
      }
    }
    return {};
  };
  f.customer = { query, mutateResources, ...Object.fromEntries(Object.keys(SERVICE_TABLE).map((n) => [n, service(n)])) };
  return f;
}

let failures = 0;
export function ok(name: string, cond: boolean, detail = "") {
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${cond || !detail ? "" : ` :: ${detail}`}`);
  if (!cond) failures++;
}

/** The promise must refuse with this wording, and nothing may have been written. */
export async function refused(name: string, f: Fake, run: () => Promise<unknown>, want: RegExp) {
  const before = f.writes.length;
  try { await run(); ok(`refused: ${name}`, false, "it went through"); }
  catch (e: any) { ok(`refused: ${name}`, want.test(e.message) && f.writes.length === before, e.message); }
}

export function finish(what: string) {
  console.log(failures ? `\n${failures} ${what} check(s) FAILED` : `\nall ${what} checks passed`);
  process.exit(failures ? 1 : 0);
}

/** One row of change_event. */
export const changeRow = (resource: string, at: string, fields: string[], oldR: any, newR: any, clientType = "6", op = "3") => ({
  change_event: {
    resource_name: `${resource}@${at}`, change_date_time: at, change_resource_name: resource, changed_fields: { paths: fields },
    old_resource: oldR, new_resource: newR, client_type: clientType, resource_change_operation: op,
  },
});
