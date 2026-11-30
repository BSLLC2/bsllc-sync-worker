import type { AeoResult } from "./dataforseo.js";

/**
 * Turn one client's AI-answer results into the stored metrics.
 * A call that failed (an invalid request, a provider error, an empty answer) is unknown, never "not named":
 *  - a prompt counts only if at least one engine answered it (aeo.prompts_checked);
 *  - each rate divides by the prompts that were checked, not by every prompt asked;
 *  - an engine with no answered prompt gets null, not 0.
 */
export function summarizeAeo(providers: string[], perPrompt: AeoResult[][]) {
  let errors = 0, calls = 0, checkedPrompts = 0, mentionedPrompts = 0, citedPrompts = 0;
  const checked: Record<string, number> = {}, mentions: Record<string, number> = {};
  for (const p of providers) { checked[p] = 0; mentions[p] = 0; }
  for (const results of perPrompt) {
    calls += results.length;
    let ok = 0, anyMention = false, anyCite = false;
    for (const r of results) {
      if (r.error) { errors++; continue; }
      ok++;
      checked[r.provider] = (checked[r.provider] ?? 0) + 1;
      if (r.mentioned) { anyMention = true; mentions[r.provider] = (mentions[r.provider] ?? 0) + 1; }
      if (r.cited) anyCite = true;
    }
    if (ok === 0) continue;
    checkedPrompts++;
    if (anyMention) mentionedPrompts++;
    if (anyCite) citedPrompts++;
  }
  const metrics: Record<string, number | string | null> = {
    "aeo.prompts_tracked": perPrompt.length,
    "aeo.prompts_checked": checkedPrompts,
    "aeo.mention_rate": checkedPrompts ? mentionedPrompts / checkedPrompts : null,
    "aeo.citation_rate": checkedPrompts ? citedPrompts / checkedPrompts : null,
  };
  for (const p of providers) metrics[`aeo.mention_rate_${p}`] = checked[p] ? (mentions[p] ?? 0) / checked[p]! : null;
  return { errors, calls, checkedPrompts, mentionedPrompts, citedPrompts, metrics };
}

/** Split clients into those to read and churned ones to skip. A missing status fails closed: it is not read. */
export function excludeChurned<T extends { status?: string | null }>(clients: T[]): { toRead: T[]; skipped: T[] } {
  const toRead: T[] = [], skipped: T[] = [];
  for (const c of clients) {
    const st = typeof c.status === "string" ? c.status.trim().toLowerCase() : "";
    (st === "" || st === "churned" ? skipped : toRead).push(c);
  }
  return { toRead, skipped };
}
