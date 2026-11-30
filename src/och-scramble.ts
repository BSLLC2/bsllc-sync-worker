/** Handoff 150: a page link is stored without its query string and fragment (they carry the name and number a form put there). */
export function stripQuery(url: string | null): string | null {
  if (url == null) return url;
  const cut = url.search(/[?#]/);
  return cut < 0 ? url : url.slice(0, cut);
}
