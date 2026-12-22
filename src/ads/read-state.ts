/**
 * The three ways a measurement read can be not-a-number, kept apart from a
 * genuine zero. A window with no spend is an answer ("0"); none of these are.
 *
 *  failed       the call errored (network, quota, a bad query). Retry later.
 *  partial      the window is not complete in the platform yet, or only some
 *               of what the read needed came back. Retry once it is.
 *  unavailable  no access, or the entity is not there to be read. A person
 *               has to look; retrying the same call will not change it.
 *
 * `verify` on both adapters throws `VerifyReadError` for all three, so no
 * caller can store a window of zeros by accident. Callers record NO verdict
 * and, for the apply path, NO change.
 */
export type ReadKind = "failed" | "partial" | "unavailable";

export class VerifyReadError extends Error {
  constructor(public readonly kind: ReadKind, message: string) {
    super(message);
    this.name = "VerifyReadError";
  }
}

const UNAVAILABLE = /permission|not[ _]found|does not exist|unauthori[sz]ed|not authori[sz]ed|access[ _]denied|no access|customer_not|not credentialed|unsupported get request|not enabled|no access token/i;

/** Sort an error message into a kind. Anything not clearly "no access / not
 *  there" is "failed", the retryable one. */
export function classifyReadError(message: string): ReadKind {
  return UNAVAILABLE.test(message) ? "unavailable" : "failed";
}

/** A platform's daily figures are only whole for days that have ended. A
 *  window reaching today (UTC) is partial. */
export function assertWindowComplete(windowEnd: string, now: Date = new Date()): void {
  const today = now.toISOString().slice(0, 10);
  if (windowEnd >= today) {
    throw new VerifyReadError("partial", `window ends ${windowEnd}, which is not a finished day yet (today is ${today})`);
  }
}

export const readKindWords: Record<ReadKind, string> = {
  failed: "the read failed",
  partial: "the window is incomplete",
  unavailable: "the entity or account could not be accessed",
};
