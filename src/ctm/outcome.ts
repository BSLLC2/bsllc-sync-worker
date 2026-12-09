/**
 * What the daily CallTrackingMetrics read reports for the whole book (R168).
 *
 * Each account's own result is written to `signal_runs` (ok, no_key, error), and the dashboard reads THAT per client,
 * so a client whose calls were read is shown as read. Before this, one account without a key (LBL Law, Nov 23 to Dec 8)
 * failed the whole job every day, the `read_ctm` heartbeat said failed, and OCH's good reads looked like failures.
 *
 * Rule: the job fails when an account that HAS a key could not be read, or when nothing at all was read. An account
 * lacking a key is a setup gap, not a failed read: it is reported as a warning (and stays `no_key` in signal_runs).
 */
export interface CtmRunCounts { attempted: number; ok: number; bad: number; missing: number }
export interface CtmRunOutcome { exitCode: 0 | 1; error: string | null; warning: string | null }

export function ctmRunOutcome(c: CtmRunCounts, keyNames: string): CtmRunOutcome {
  const warning = c.missing > 0
    ? `${keyNames} has no key for ${c.missing} account${c.missing === 1 ? "" : "s"}: those calls were not read (recorded as no_key for that client). Add the key, then run it again.`
    : null;
  if (c.bad > 0) return { exitCode: 1, error: `${c.bad} account${c.bad === 1 ? "" : "s"} could not be read.`, warning };
  if (c.attempted > 0 && c.ok === 0) return { exitCode: 1, error: "No account could be read.", warning };
  return { exitCode: 0, error: null, warning };
}
