/**
 * What a finished position check says about itself. Pure: results in, a sentence or null out.
 * The dashboard reads the same two facts (shared/seo-reader-health.ts there) from the stored rows; this is the worker's side,
 * so a run that read nothing useful is red on its own heartbeat and names its cause in the log.
 */
import type { SerpResult } from "./dataforseo.js";

/** Fewer searches than this and "found the site for none" says little. Matches the dashboard's line. */
export const BLIND_MIN_SEARCHES = 10;
/** Past this share failed, the week's positions are not to be trusted. Matches the dashboard's line. */
export const MOST_FAILED = 0.5;

/** The provider answered for the searches and the tracked site was in none of the lists. Null when anything matched or too few answered. */
export function blindCheck(domain: string, results: readonly SerpResult[]): string | null {
  const answered = results.filter((r) => !r.error);
  if (answered.length < BLIND_MIN_SEARCHES) return null;
  if (answered.some((r) => r.rank != null)) return null;
  const seen = new Map<string, number>();
  for (const r of answered) for (const o of (r.organic ?? []).slice(0, 3)) seen.set(o.domain, (seen.get(o.domain) ?? 0) + 1);
  const top = Array.from(seen.entries()).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([d]) => d);
  return `the site was found for none of ${answered.length} answered searches. Tracked website "${domain}"; the results most often began with ${top.length ? top.join(", ") : "no readable sites"}. If search shows clicks for this site, the tracked website is wrong or the provider's answer is not the page one sees.`;
}

/** More than half the searches errored or came back empty. */
export function mostFailed(results: readonly SerpResult[]): string | null {
  if (results.length === 0) return null;
  const failed = results.filter((r) => r.error).length;
  if (failed / results.length <= MOST_FAILED) return null;
  const first = results.find((r) => r.error)?.error ?? "";
  return `${failed} of ${results.length} checks failed (first reason: ${first.slice(0, 120)}).`;
}

/**
 * The lines that turn the job red for one client. Only a read that failed counts. A site found in none of its answered searches
 * (blindCheck) is a measured 0 and a finding, never a failed job, so it is not here.
 */
export function redLinesFor(slug: string, results: readonly SerpResult[]): string[] {
  const failed = mostFailed(results);
  return failed ? [`${slug}: ${failed}`] : [];
}
