/** npx tsx src/verify-gbp-match.ts — the location matcher's rules. */
import { applyPick, bareId, hostOf, matchLocations, nameKey, type MatchClient, type SeenLocation } from "./gbp-match/match.js";
let failed = 0;
const ok = (name: string, cond: boolean) => { console.log(`  ${cond ? "✅" : "❌"} ${name}`); if (!cond) failed += 1; };
const L = (id: string, title: string, website: string | null, signIn = "@owner"): SeenLocation => ({ signIn, id, title, website });
const C = (name: string, seoDomain: string | null, current: string | null = null, status = "active"): MatchClient => ({ id: name, name, status, seoDomain, current });

ok("host strips scheme, www and path", hostOf("https://www.Example.com/contact?x=1") === "example.com" && hostOf("") === null);
ok("name key drops taglines, legal words and punctuation", nameKey("BS LLC") === "bs" && nameKey("Sudova • Eastern European Kitchen") === "sudova" && nameKey("BS LLC (internal)") === "bs");
ok("bare id reads locations/ and plain digits, refuses names", bareId("locations/4707519880891479354") === "4707519880891479354" && bareId("BS LLC") === null);

const seen = [L("11111", "Acme Roofing • Cincinnati", "https://acmeroofing.com/"), L("2", "Two East", "https://two.com/a"), L("3", "Two West", "https://two.com/b"), L("44444", "BS LLC", "https://bsllc.biz"), L("5", "Churn Co", "https://churn.com"), L("44444", "BS LLC", "https://bsllc.biz", "@agency")];
const r = matchLocations([C("Acme Roofing", "acmeroofing.com", "921982"), C("Two Sites", "two.com"), C("BS LLC (internal)", null, "locations/44444"), C("Churn Co", "churn.com", null, "churned"), C("Nobody", "nobody.com")], seen);
const of = (n: string) => r.find((x) => x.client.name === n);
ok("a website match sets the id, replacing a wrong one", of("Acme Roofing")?.action === "set" && of("Acme Roofing")?.location?.id === "11111" && of("Acme Roofing")?.by === "website");
ok("several locations on one website go to a person", of("Two Sites")?.action === "ambiguous" && of("Two Sites")?.candidates.length === 2);
ok("a right stored id is kept as 'same'", of("BS LLC (internal)")?.action === "same" && of("BS LLC (internal)")?.by === "kept");
ok("a churned client is never matched", !of("Churn Co"));
ok("no profile is 'none'", of("Nobody")?.action === "none");
ok("a location seen by two sign-ins counts once", r.filter((x) => x.location?.id === "44444").length === 1);
const pc = [C("LBL Law", "lbllaw.com"), C("Gone", null, null, "churned"), C("Acme Roofing", "acmeroofing.com")];
const pr = matchLocations(pc, seen);
ok("a pick records a profile under an old name", applyPick(pr, pc, seen, "LBL Law=44444") === null && pr.find((x) => x.client.name === "LBL Law")?.location?.id === "44444" && pr.find((x) => x.client.name === "LBL Law")?.by === "person");
ok("a pick is refused for a location no sign-in sees", /No sign-in/.test(applyPick(pr, pc, seen, "LBL Law=99999") ?? ""));
ok("a pick is refused for a churned client", /churned/.test(applyPick(pr, pc, seen, "Gone=44444") ?? ""));
ok("a pick is refused for a location another client holds", /already matched/.test(applyPick(pr, pc, seen, "LBL Law=11111") ?? ""));
const kr = matchLocations([C("Acme Roofing", "acmeroofing.com", "44444")], seen);
ok("a stored id a sign-in sees is kept, even when the website points elsewhere", kr[0]?.action === "same" && kr[0]?.location?.id === "44444" && kr[0]?.by === "kept");
const nm = matchLocations([C("BS LLC (internal)", null, null)], seen);
ok("an exact name match works without a website", nm[0]?.action === "set" && nm[0]?.by === "name" && nm[0]?.location?.id === "44444");
console.log(failed ? `\n❌ ${failed} check(s) failed` : "\n✅ all checks passed");
process.exit(failed ? 1 : 0);
