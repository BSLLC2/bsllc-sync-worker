/**
 * Should a change that measured clearly worse be put back? PURE, not granted by
 * default, and not wired. The undo itself is the existing rollback path
 * (`rollback_requested`, apply-ads-changes.ts).
 */
export const REVERSIBLE = new Set(["budget", "keyword_bid", "bid_target", "entity_status", "negatives_added", "keywords_added", "ads_created", "ad_group_created", "audiences_observed", "audience_bid"]);

export interface UndoItem {
  kind: string;
  /** What this system set. For an added item, "present". */
  set: string | number;
  /** As read now. Null = could not be read. */
  live: string | number | null;
}
export interface UndoFacts {
  /** Only a person may set this. Absent = not granted. */
  granted?: boolean;
  healthcare: boolean | null;
  findingType: string;
  verdict: "won" | "lost" | "inconclusive" | null;
  items: readonly UndoItem[];
  /** Null = the change history could not be read. */
  personEdited: boolean | null;
  /** True where putting it back spends more (undoing a cut or a tightening). */
  undoRaises: boolean;
  overPace: boolean | null;
}

export function autoUndoDecision(f: UndoFacts): { undo: boolean; why: string } {
  const no = (why: string) => ({ undo: false, why });
  if (f.granted !== true) return no("automatic undo is not granted");
  if (f.healthcare !== false) return no("this client is healthcare, or that is not recorded");
  // `judge` says lost only past the noise band; inconclusive is not worse.
  if (f.verdict !== "lost") return no("it has not measured clearly worse");
  if (f.findingType === "budget_return") return no("that cut keeps the month inside the approved budget");
  if (!f.items.length || f.items.some((i) => !REVERSIBLE.has(i.kind))) return no("part of it cannot be undone by the system");
  if (f.personEdited == null) return no("the change history could not be read");
  if (f.personEdited) return no("a person has edited it since, and their edit stands");
  if (f.items.some((i) => i.live == null)) return no("the live state could not be read");
  if (f.items.some((i) => i.live !== i.set)) return no("the live state is no longer what was set");
  if (f.undoRaises && f.overPace !== false) return no("putting it back spends more, and the month is over pace or unread");
  return { undo: true, why: "it measured clearly worse and is still as it was set" };
}
