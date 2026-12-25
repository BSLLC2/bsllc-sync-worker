/**
 * Passwords, passcodes, API keys and tokens written in email text become "[removed]"; the words around them stay (R203).
 * Not shared/error-scrub.ts: that one keeps as little of an error as it can, this one keeps the email readable.
 * The app repo holds the same file (shared/secret-redact.ts); change both together.
 * Pure: no database, no clock. Never log what it removes.
 */
export const REMOVED = "[removed]";

/** Words that follow "password" in ordinary writing. None of them is read as the value. */
const PLAIN = new Set(`a about access account actually after again all already also always am an and another any anything are as at attached auth authentication authorization auto automatically available
bad be because been before being below best blank both box but by call can cannot can't case change changed changes changing check choose click code compromised confirm confirmation contact correct could create currently
did didn't different disabled do does doesn't done don't each either email emailed empty enabled encrypted enter every expire expired expires expiry exposed
field fine follow following for forgot forgotten form from generated get gets getting given going gone good got great had has hasn't have he hello her here hi hidden him his how however
i if in included incorrect information inside instructions into invalid is isn't issue it its just key know known last leaked length let like likely link listed locked log login
management manager may me might minimum missing more must my n/a na need needed needs neither never new next no none not noted nothing now
of off ok okay old on one only open or other our out own page password passwords pending please policy private probably protected protection provided
ready really recovery redacted regards remember reminder removed request requested required requirements reset resets resetting resolved right
safe same saved screen secure see send sending sent separate separately set settings setup share shared she should shouldn't sign so some something soon sorry still stored strong
tba tbd team temporary text than thank thanks that the their them then there these they thing this those through to today tomorrow too try two
unable unchanged under unique unknown unlocked until up update updated us use used username using valid value very via
was wasn't we weak went were what when where whether which who why will with within without won't work worked working would wrong yes yet you your yours`.split(/\s+/));

const STRONG = "pass[ _-]?words?|passwd|pass[ _-]?codes?|pass[ _-]?phrases?|pwd|pw";
const WEAK = "api[ _-]?keys?|secret[ _-]?keys?|client[ _-]?secrets?|(?:access|refresh|auth|api|bearer)[ _-]?tokens?|tokens?|secrets?|pass(?=\\s*[:=])";
const KEYWORD = new RegExp(`(?<![A-Za-z])(?:(${STRONG})|(${WEAK}))(?![A-Za-z])`, "gi");
/** "(admin)", "for the staging site": words allowed between the keyword and its value. */
const QUALIFIER = new RegExp(/(?:[ \t]*\([^)\n]{0,40}\))?(?:[ \t]+(?:for|to|on|of|into)[ \t]+[^\n:=]{1,40}?(?=[ \t]*[:=]|[ \t]+(?:is|are|was)\b|[ \t]+[-–—][ \t]))?/.source, "y");
const SEPARATOR = new RegExp(/[ \t]*["']?[*_]{0,2}[ \t]*(?:([:=]|=>)|((?:(?:is|are|was)(?:[ \t]+now)?|to)(?![A-Za-z])[ \t]*:?)|((?<=\s)(?:[-–—]|->)(?=\s)|[–—]))[*_]{0,2}/.source, "iy");
const GAP = new RegExp(/[ \t]*(?:\r?\n[\s>|*]*)?/.source, "y");
const VALUE = new RegExp(/"([^"\n]{1,80})"|'([^'\n]{1,80})'|“([^”\n]{1,80})”|`([^`\n]{1,80})`|([^\s<>]+)/.source, "y");

const at = (re: RegExp, s: string, i: number) => { re.lastIndex = i; return re.exec(s); };

/** Has a digit, a symbol or a capital inside: not an ordinary word. */
const looksSecret = (v: string) => v.length >= 4 && (/\d/.test(v) || /[!@#$%^&*+=~?|\\{}[\]_]/.test(v) || /[a-z][A-Z]/.test(v) || v.length >= 20);

/** The span of the value that follows a keyword ending at `from`, or null. */
function valueAfter(s: string, from: number, weak: boolean): [number, number] | null {
  let i = from + (at(QUALIFIER, s, from)?.[0].length ?? 0);
  const sep = at(SEPARATOR, s, i);
  if (sep) i += sep[0].length;
  else if (!/^[ \t]*\r?\n/.test(s.slice(i, i + 40))) return null;
  const gap = at(GAP, s, i)![0];
  const nextLine = gap.includes("\n");
  i += gap.length;
  const m = at(VALUE, s, i);
  if (!m) return null;
  const quoted = m[1] ?? m[2] ?? m[3] ?? m[4];
  let v: string = quoted ?? m[5]!; // group 5 matched when no quoted group did
  let start = quoted != null ? i + 1 : i;
  if (quoted == null) {
    const lead = v.match(/^[([{*_]+/)?.[0] ?? "";
    start += lead.length;
    v = v.slice(lead.length).replace(/[.,;:)\]}*_"'”]+$/, "");
  }
  if (v.length < 2 || s.startsWith(REMOVED, start - 1) || s.startsWith(REMOVED, start)) return null;
  if (quoted == null && PLAIN.has(v.toLowerCase())) return null;
  if (/^(?:https?:|www\.)/i.test(v) || /^[\w.+-]+@[\w-]+\.[\w.]+$/.test(v)) return null;
  const end = start + v.length;
  // Nothing else on the line, or only closing punctuation.
  const alone = /^["'”`)\]*_]*[.,;!]?[ \t]*(?:\r?\n|$)/.test(s.slice(end, end + 40));
  const secret = looksSecret(v);
  if (!sep) return secret && alone ? [start, end] : null; // a label alone on its line
  if (nextLine) return secret || alone ? [start, end] : null;
  if (sep[1] != null) return !weak || secret ? [start, end] : null;
  if (weak || /^to/i.test(sep[2] ?? "")) return secret ? [start, end] : null;
  const endsClause = alone || /^["'”`)]*(?:[.,;](?:\s|$)|[ \t]+(?:and|for)\b)/.test(s.slice(end, end + 40));
  return secret || endsClause ? [start, end] : null;
}

const HTML_TAG = /<!--[\s\S]*?-->|<\/?(?:a|abbr|b|big|blockquote|body|br|center|code|dd|div|dl|dt|em|font|h[1-6]|head|hr|html|i|img|li|meta|o:p|ol|p|pre|s|small|span|strike|strong|style|sub|sup|table|tbody|td|tfoot|th|thead|tr|tt|u|ul|wbr)(?![\w-])[^<>]*>/gi;
const BLOCK_TAG = /^<\/?(?:blockquote|body|br|center|dd|div|dl|dt|h[1-6]|hr|li|ol|p|pre|table|tbody|td|tfoot|th|thead|tr|ul)(?![\w-])/i;
const ENTITIES: Record<string, string> = { nbsp: " ", amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

/** The text a reader sees, with where each of its characters sits in the source. */
function visible(src: string): { text: string; start: number[]; end: number[] } {
  let text = "";
  const start: number[] = [], end: number[] = [];
  const put = (c: string, a: number, b: number) => { for (let k = 0; k < c.length; k++) { start.push(a); end.push(b); } text += c; };
  const re = new RegExp(`${HTML_TAG.source}|&(?:#(\\d{1,6})|#x([0-9a-f]{1,5})|(nbsp|amp|lt|gt|quot|apos));|[\\s\\S]`, "gi");
  for (let m = re.exec(src); m; m = re.exec(src)) {
    const [t, dec, hex, name] = m;
    const a = m.index, b = a + t.length;
    if (t.length === 1) put(t, a, b);
    else if (t[0] === "<") { if (BLOCK_TAG.test(t)) put("\n", a, b); }
    else {
      const code = dec ? Number(dec) : hex ? parseInt(hex, 16) : null;
      put(code != null ? String.fromCodePoint(Math.min(code, 0x10ffff)) : ENTITIES[name!.toLowerCase()]!, a, b);
    }
  }
  return { text, start, end };
}

/** Key and token shapes that are a secret wherever they sit, and secrets carried in a link. */
const SHAPES = /\b(?:sk-[A-Za-z0-9_-]{16,}|sk_(?:live|test)_[A-Za-z0-9]{10,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[abprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,}|ya29\.[A-Za-z0-9._-]{10,}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*)/g;
const IN_LINK = /(?<=[?&;](?:password|passwd|pwd|passcode|token|access_token|refresh_token|api_?key|secret|client_secret)=)(?!\[removed\])[^&\s"'<>]+/gi;

export function redactSecrets(input: string): string {
  if (!input) return input;
  const src = input.replace(IN_LINK, REMOVED).replace(SHAPES, REMOVED);
  const v = visible(src);
  const spans: Array<[number, number]> = [];
  KEYWORD.lastIndex = 0;
  const found: Array<{ after: number; weak: boolean }> = [];
  for (let m = KEYWORD.exec(v.text); m; m = KEYWORD.exec(v.text)) found.push({ after: m.index + m[0].length, weak: m[2] != null });
  for (const f of found) {
    const hit = valueAfter(v.text, f.after, f.weak);
    if (hit) spans.push([v.start[hit[0]]!, v.end[hit[1] - 1]!]);
  }
  let out = "", done = 0;
  for (const [a, b] of spans.sort((x, y) => x[0] - y[0])) {
    if (a < done) continue;
    out += src.slice(done, a) + REMOVED;
    done = b;
  }
  return out + src.slice(done);
}

/** The same for a field that may be empty. */
export const redactOrNull = <T extends string | null | undefined>(s: T): T => (typeof s === "string" ? (redactSecrets(s) as T) : s);
