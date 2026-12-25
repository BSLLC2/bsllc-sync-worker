/**
 * One-off (R203): remove passwords and keys from email text already stored. A dry run by default; `--apply` writes.
 * Prints counts only: never a value, a subject, an address or a database error's text.
 *
 *   npx tsx src/redact-email-secrets.ts            # count what would change
 *   npx tsx src/redact-email-secrets.ts --apply    # write it
 */
import "dotenv/config";
import pg from "pg";
import { withVerifyFull } from "./db-url.js";
import { redactSecrets } from "./secret-redact.js";

/** Every place imported email text is kept. `where` limits each table to its email rows. */
export const TARGETS = [
  { table: "crm_activities", key: "id", columns: ["subject", "body"], where: "t.kind = 'email'" },
  { table: "crm_activity_bodies", key: "activity_id", columns: ["body_text"], where: "EXISTS (SELECT 1 FROM crm_activities a WHERE a.id = t.activity_id AND a.kind = 'email')" },
  { table: "intake_items", key: "id", columns: ["raw_text", "context"], where: "t.source = 'email'" },
] as const;

export interface Count { table: string; read: number; changed: number }
type Db = { query: (text: string, values?: unknown[]) => Promise<{ rows: any[] }> };

export async function redactStored(db: Db, apply: boolean, page = 500): Promise<Count[]> {
  const out: Count[] = [];
  for (const t of TARGETS) {
    const count: Count = { table: t.table, read: 0, changed: 0 };
    let after = "";
    for (;;) {
      const { rows } = await db.query(
        `SELECT t.${t.key} AS key, ${t.columns.map((c) => `t.${c}`).join(", ")} FROM ${t.table} t WHERE ${t.where} AND t.${t.key} > $1 ORDER BY t.${t.key} LIMIT ${page}`,
        [after],
      );
      if (!rows.length) break;
      for (const r of rows) {
        count.read++;
        const dirty = t.columns.filter((c) => typeof r[c] === "string" && redactSecrets(r[c]) !== r[c]);
        if (!dirty.length) continue;
        count.changed++;
        if (!apply) continue;
        await db.query(
          `UPDATE ${t.table} SET ${dirty.map((c, i) => `${c} = $${i + 2}`).join(", ")} WHERE ${t.key} = $1`,
          [r.key, ...dirty.map((c) => redactSecrets(r[c]))],
        );
      }
      after = rows[rows.length - 1].key;
    }
    out.push(count);
  }
  return out;
}

async function main() {
  const apply = process.argv.includes("--apply");
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is not set");
  const db = new pg.Client({ connectionString: withVerifyFull(url) });
  await db.connect();
  try {
    for (const c of await redactStored(db, apply)) console.log(`${c.table}: ${c.read} email row(s) read, ${c.changed} ${apply ? "redacted" : "would be redacted"}`);
    if (!apply) console.log("Dry run: nothing was written. Pass --apply to write.");
  } finally {
    await db.end();
  }
}

if (process.argv[1]?.endsWith("redact-email-secrets.ts")) {
  // A database error can quote the row, so only its code is printed.
  main().catch((e) => { console.error(`redact-email-secrets failed (${(e as { code?: string }).code ?? (e as Error).name})`); process.exit(1); });
}
