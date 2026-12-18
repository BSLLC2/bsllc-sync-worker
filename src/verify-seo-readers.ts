#!/usr/bin/env tsx
/**
 * Guard for the SEO and AI-answer readers' self-reporting. No network, no database, no key. EVERY NAME BELOW IS INVENTED.
 *   npx tsx src/verify-seo-readers.ts
 */
import assert from "node:assert/strict";
import { providerLocationName, isTransientDfs, organicHost, serpRanks, topOrganic } from "./dataforseo.js";
import type { SerpResult } from "./dataforseo.js";
import { blindCheck, mostFailed, redLinesFor } from "./rank-check-health.js";
import { parseClarity, hostsDetail } from "./page-behaviour/clarity.js";
import { providerLocationName, isPlaceholderPlace } from "./research-location.js";

const ok = (kw: string, rank: number | null, domains: string[] = ["a.com", "b.com", "c.com"]): SerpResult =>
  ({ keyword: kw, rank, aiOverview: false, itemsReturned: 10, error: null, organic: domains.map((d, i) => ({ position: i + 1, url: `https://${d}/`, domain: d, title: null })) });
const bad = (kw: string, e: string): SerpResult => ({ keyword: kw, rank: null, aiOverview: false, error: e });

// transient: ask again; rejected place, login, balance: do not
assert.equal(isTransientDfs(50000, "Internal Error"), true);
assert.equal(isTransientDfs(40202, "You have exceeded the rate limit"), true);
assert.equal(isTransientDfs(null, "DataForSEO /serp HTTP 503: busy"), true);
assert.equal(isTransientDfs(null, "fetch failed"), true);
assert.equal(isTransientDfs(40501, "Invalid Field: 'location_name'"), false);
assert.equal(isTransientDfs(40100, "Authentication failed"), false);
assert.equal(isTransientDfs(40200, "Payment Required"), false);

// blind: answered for 12 searches, the site in none
const twelve = Array.from({ length: 12 }, (_, i) => ok(`k${i}`, null));
assert.match(blindCheck("mine.org", twelve) ?? "", /found for none of 12.*"mine\.org".*a\.com/);
assert.equal(blindCheck("mine.org", [...twelve.slice(0, 11), ok("k11", 7)]), null);
assert.equal(blindCheck("mine.org", twelve.slice(0, 9)), null); // too few to say
// a measured 0 of 12 is a finding: it never turns the job red. Failed reads do.
assert.deepEqual(redLinesFor("mine", twelve), []);
assert.match(redLinesFor("mine", [...twelve.slice(0, 4), ...Array.from({ length: 8 }, (_, i) => bad(`f${i}`, "HTTP 401"))])[0] ?? "", /^mine: 8 of 12 checks failed/);
assert.deepEqual(redLinesFor("mine", []), []);
assert.equal(blindCheck("mine.org", [...twelve.slice(0, 9), bad("x", "boom"), bad("y", "boom"), bad("z", "boom")]), null); // errors are not answers

// most failed
assert.match(mostFailed([bad("a", "HTTP 402"), bad("b", "x"), ok("c", 3)]) ?? "", /2 of 3 checks failed/);
assert.equal(mostFailed([bad("a", "x"), ok("b", 3)]), null);
assert.equal(mostFailed([]), null);

// Clarity: the run records which sites the project's pages are on
const traffic = (url: string, n: number) => ({ url, totalSessionCount: n });
const parsed = parseClarity([{ metricName: "Traffic", information: [traffic("https://www.mine.org/a", 5), traffic("https://mine.org/b", 2), traffic("https://other.com/x", 1)] }], "2026-11-29");
assert.deepEqual(parsed.hosts, [{ host: "mine.org", pages: 2 }, { host: "other.com", pages: 1 }]);
assert.equal(hostsDetail(parsed.hosts), "hosts=mine.org:2,other.com:1");
assert.equal(hostsDetail([]), null);
assert.deepEqual(parseClarity([], "2026-11-29").hosts, []);

// the place the provider takes
assert.equal(providerLocationName("Cincinnati, OH"), "Cincinnati,Ohio,United States");
assert.equal(providerLocationName("Cincinnati"), null);
assert.equal(isPlaceholderPlace("CITY,State,United States"), true);
// THE 2026-11 CAUSE: results wrapped in Google redirects. Shape taken from the worker's own 2026-11-05 debug run (dpg-backlinks).
const wrap = (host: string, rank: number) => ({ type: "organic", rank_group: rank, rank_absolute: rank, domain: "google.com", url: `https://google.com/goto?url=CAES${rank}opaque`, breadcrumb: `https://www.${host}`, website_name: host, title: "t" });
assert.equal(organicHost(wrap("dieselpowergroup.com", 11)), "dieselpowergroup.com");
assert.equal(organicHost({ type: "organic", domain: "www.mine.org", url: "https://www.mine.org/a/b" }), "mine.org"); // the older shape still reads
assert.equal(organicHost({ type: "organic", domain: "google.com", url: "https://google.com/goto?url=x" }), ""); // nothing names a site: unanswered, never "google.com"
assert.equal(organicHost({ breadcrumb: "https://www.jasperengines.com \u203a engines" }), "jasperengines.com");
assert.deepEqual(topOrganic([wrap("a.com", 1), wrap("b.com", 2)]).map((o) => o.domain), ["a.com", "b.com"]);

const realFetch = globalThis.fetch;
const answer = (items: unknown[]) => async () => new Response(JSON.stringify({ tasks: [{ status_code: 20000, result: [{ items }] }] }), { status: 200 });
try {
  globalThis.fetch = answer([wrap("rival.com", 1), wrap("dieselpowergroup.com", 11), wrap("other.com", 12)]) as typeof fetch;
  const [hit] = await serpRanks({ login: "x", password: "y" } as never, "dieselpowergroup.com", [{ keyword: "reman engines", locationName: "United States" }]);
  assert.equal(hit!.rank, 11, "a wrapped result for the tracked site is found at its position");
  assert.equal(hit!.url ?? null, null, "the redirect link is not stored as the ranking address");
  const [miss] = await serpRanks({ login: "x", password: "y" } as never, "nobody.com", [{ keyword: "reman engines", locationName: "United States" }]);
  assert.equal(miss!.rank, null);
  assert.equal(miss!.error, null, "answered, not found: nothing found, not a failure");
  globalThis.fetch = answer([]) as typeof fetch;
  const [empty] = await serpRanks({ login: "x", password: "y" } as never, "nobody.com", [{ keyword: "k", locationName: "United States" }]);
  assert.match(empty!.error ?? "", /^empty answer/);
} finally { globalThis.fetch = realFetch; }
// location names: the provider's exact form, never an invalid one
assert.equal(providerLocationName("Cincinnati, OH"), "Cincinnati,Ohio,United States");
assert.equal(providerLocationName("Dayton, Ohio"), "Dayton,Ohio,United States");
assert.equal(providerLocationName("Middletown,Ohio,United States"), "Middletown,Ohio,United States");
assert.equal(providerLocationName("Ohio"), "Ohio,United States");
assert.equal(providerLocationName("United States"), "United States");
assert.equal(providerLocationName("Greater Cincinnati Area"), "United States");
assert.equal(providerLocationName("Nowhere, ZZ"), "United States");
assert.equal(providerLocationName(null), "United States");
assert.equal(providerLocationName(""), "United States");
console.log("verify-seo-readers: ok");
