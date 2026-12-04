/** Minimal Plaid client (fetch). Balances only. Never logs secrets, tokens or response bodies. */
export type PlaidAccount = {
  account_id: string; name?: string | null; official_name?: string | null; mask?: string | null;
  type?: string | null; subtype?: string | null;
  balances: { current?: number | null; available?: number | null; limit?: number | null; iso_currency_code?: string | null };
};
export class PlaidError extends Error {
  constructor(public code: string, public status: number) { super(`Plaid error ${code}`); }
}
export function plaidBase(envName: string | undefined): string {
  const e = (envName ?? "").trim();
  if (e === "production") return "https://production.plaid.com";
  if (e === "sandbox") return "https://sandbox.plaid.com";
  throw new Error("PLAID_ENV must be production or sandbox");
}
export type PlaidCreds = { clientId: string; secret: string; env: string };

export async function getBalances(
  creds: PlaidCreds, accessToken: string, accountIds: string[] | null, fetchFn: typeof fetch = fetch,
): Promise<PlaidAccount[]> {
  const body: Record<string, unknown> = { client_id: creds.clientId, secret: creds.secret, access_token: accessToken };
  if (accountIds && accountIds.length) body.options = { account_ids: accountIds };
  let res: Response;
  try {
    res = await fetchFn(`${plaidBase(creds.env)}/accounts/balance/get`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    });
  } catch { throw new PlaidError("NETWORK_ERROR", 0); }
  let json: any = null;
  try { json = await res.json(); } catch { /* non-JSON */ }
  if (!res.ok) throw new PlaidError(String(json?.error_code ?? `HTTP_${res.status}`), res.status);
  if (!Array.isArray(json?.accounts)) throw new PlaidError("BAD_RESPONSE", res.status);
  return json.accounts as PlaidAccount[];
}
