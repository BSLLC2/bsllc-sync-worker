/**
 * The app appends the BS Morning Report's styled HTML to an outbound email body
 * after this marker line (only when the app env MORNING_REPORT_HTML=1). The
 * text before it is the plain-text report and stays the text/plain part; the
 * text after it becomes the text/html part as is. A body without the marker is
 * every other email, unchanged.
 */
export const MORNING_HTML_MARK = "<!--BS-MORNING-HTML-->";

export function splitMorningHtml(body: string): { text: string; rich: string | null } {
  const at = body.indexOf(MORNING_HTML_MARK);
  if (at < 0) return { text: body, rich: null };
  const rich = body.slice(at + MORNING_HTML_MARK.length).trim();
  return { text: body.slice(0, at).trim(), rich: rich || null };
}
