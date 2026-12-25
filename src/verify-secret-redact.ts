/** R203: passwords and keys never reach the store. Every value below is invented; no network, no database. */
import { redactSecrets, REMOVED } from "./secret-redact.js";
import { toFetched } from "./import-email.js";
import { redactStored } from "./redact-email-secrets.js";

let failed = 0;
const ok = (name: string, pass: boolean) => { console.log(`${pass ? "ok  " : "FAIL"} ${name}`); if (!pass) failed++; };

const hidden = ["password: Zq7!fake", "pw is bluefake", "Password - Zq7fake", "Password:\nZq7fake", "<p><b>Password:</b> Zq7fake</p>", "API key: Zq7fake0000"];
hidden.forEach((t, i) => ok(`value removed (case ${i})`, redactSecrets(t).includes(REMOVED) && !redactSecrets(t).includes("fake")));
const plain = ["Please reset your password.", "Our password policy changed.", "Forgot password?", "Your password is incorrect.", "Password: please reset it"];
plain.forEach((t, i) => ok(`ordinary writing kept (case ${i})`, redactSecrets(t) === t));

const b64 = (s: string) => Buffer.from(s).toString("base64url");
const msg = toFetched("team@example.com", {
  id: "invented", snippet: "password: Zq7fake",
  payload: {
    mimeType: "multipart/alternative", headers: [{ name: "Subject", value: "pw is Zq7fake" }],
    parts: [{ mimeType: "text/plain", body: { data: b64("password: Zq7fake") } }, { mimeType: "text/html", body: { data: b64("<b>Password:</b> Zq7fake") } }],
  },
});
ok("a fetched message carries no value in subject, snippet or either body", !/Zq7fake/.test(JSON.stringify(msg)) && msg.bodyText === "password: [removed]");

const writes: unknown[][] = [];
const db = {
  query: async (sql: string, values: unknown[] = []) => {
    if (sql.startsWith("UPDATE")) { writes.push(values); return { rows: [] }; }
    const first = values[0] === "" && sql.includes("FROM crm_activities t ");
    return { rows: first ? [{ key: "a", subject: "Hello", body: "password: Zq7fake" }, { key: "b", subject: "Hello", body: null }] : [] };
  },
};
const dry = await redactStored(db, false);
ok("a dry run counts and writes nothing", dry[0]!.read === 2 && dry[0]!.changed === 1 && writes.length === 0);
await redactStored(db, true);
ok("--apply writes only the changed column", JSON.stringify(writes) === JSON.stringify([["a", "password: [removed]"]]));

console.log(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
