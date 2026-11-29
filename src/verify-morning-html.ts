#!/usr/bin/env tsx
/**
 * Guard for the morning-report HTML handoff: a body with the marker sends its
 * styled HTML as the text/html part and only the plain report as text/plain;
 * every other email is unchanged. Pure: builds MIME strings, sends nothing.
 *
 *   npm run verify-morning-html
 */
import { buildEmail } from "./send-outbound-emails";
import { MORNING_HTML_MARK, splitMorningHtml } from "./morning-html";

let failures = 0;
const ok = (label: string, cond: boolean) => {
  console.log(`  ${cond ? "✅" : "❌"} ${label}`);
  if (!cond) failures++;
};
const parts = (mime: string) => {
  const [, text = "", html = ""] = mime.split(/--bsllc_[a-z0-9]+(?:--)?\r\n/);
  return { text, html };
};

const plain = "Good morning.\nSee https://work.bsllc.biz/today";
const rich = '<table style="width:100%"><tr><td>Good morning.</td></tr></table>';

console.log("splitMorningHtml");
ok("no marker: body unchanged, no rich part", JSON.stringify(splitMorningHtml(plain)) === JSON.stringify({ text: plain, rich: null }));
ok("marker: text before, HTML after", JSON.stringify(splitMorningHtml(`${plain}\n${MORNING_HTML_MARK}\n${rich}\n`)) === JSON.stringify({ text: plain, rich }));
ok("marker with nothing after: falls back to the plain report", splitMorningHtml(`${plain}\n${MORNING_HTML_MARK}\n  `).rich === null);

console.log("buildEmail");
const withMark = parts(buildEmail("owner@example.com", null, "BS Morning Report", `${plain}\n${MORNING_HTML_MARK}\n${rich}`, null));
ok("text part is the plain report only", withMark.text.includes("Good morning.") && !withMark.text.includes("<table") && !withMark.text.includes(MORNING_HTML_MARK));
ok("html part is the styled HTML as sent, not escaped", withMark.html.includes(rich) && !withMark.html.includes("&lt;table"));
const without = parts(buildEmail("owner@example.com", null, "Hello", "a < b\nline two", null));
ok("other emails: html part escaped and wrapped as before", without.html.includes("a &lt; b<br>line two") && without.html.includes("\r\n\r\n<div style="));
ok("other emails: text part unchanged", without.text.includes("a < b\nline two"));

if (failures > 0) { console.error(`\n${failures} check(s) failed.`); process.exit(1); }
console.log("\nAll morning-report HTML checks passed.");
