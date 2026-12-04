import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

/** AES-256-GCM token format v1: `v1:<iv b64>:<tag b64>:<ciphertext b64>`. Same as the app repo (docs/PLAID-BANK-CASH.md). */
export function parseKey(keyB64: string | undefined): Buffer {
  const key = Buffer.from((keyB64 ?? "").trim(), "base64");
  if (key.length !== 32) throw new Error("PLAID_TOKEN_KEY must be 32 bytes (base64)");
  return key;
}

export function encryptToken(plain: string, keyB64: string | undefined, iv: Buffer = randomBytes(12)): string {
  const key = parseKey(keyB64);
  if (iv.length !== 12) throw new Error("iv must be 12 bytes");
  const c = createCipheriv("aes-256-gcm", key, iv);
  const ct = Buffer.concat([c.update(plain, "utf8"), c.final()]);
  return `v1:${iv.toString("base64")}:${c.getAuthTag().toString("base64")}:${ct.toString("base64")}`;
}

export function decryptToken(enc: string, keyB64: string | undefined): string {
  const key = parseKey(keyB64);
  const parts = enc.split(":");
  if (parts.length !== 4 || parts[0] !== "v1") throw new Error("unsupported token format");
  const d = createDecipheriv("aes-256-gcm", key, Buffer.from(parts[1]!, "base64"));
  d.setAuthTag(Buffer.from(parts[2]!, "base64"));
  return Buffer.concat([d.update(Buffer.from(parts[3]!, "base64")), d.final()]).toString("utf8");
}
