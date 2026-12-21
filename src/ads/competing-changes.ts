/** Pure: the sentence that withholds a verdict when something else changed in
 *  the before or after window. Null means nothing competing was seen. */
export function competingChangeReason(i: {
  otherFinding: { title: string; appliedAt: Date } | null;
  /** null = the change history could not be seen; never read as clean, never as competing. */
  beforeShared: boolean | null;
  afterShared: boolean | null;
}): string | null {
  if (i.otherFinding) {
    return `another change of ours, "${i.otherFinding.title}", was applied on ${i.otherFinding.appliedAt.toISOString().slice(0, 10)}, inside the measured windows.`;
  }
  if (i.beforeShared === true && i.afterShared === true) return "other changes were made to this campaign in both the before and the after window.";
  if (i.beforeShared === true) return "other changes were made to this campaign in the before window.";
  if (i.afterShared === true) return "other changes were made to this campaign in the after window.";
  return null;
}
