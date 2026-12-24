/** A made-up roofer for the ad-copy tests: facts, one draft a model might return, and lines that must be refused. */
import type { GroundedFacts } from "./ads/ops/ad-copy-rules.js";

export const ADS = [
  "Roof Repair Experts", "Serving Austin Homes", "Same Week Visits", "Northgate Roofing",
  "Roof repair for Austin homes. Call today.", "Free estimates on every roof. No obligation.",
  "Clear written quotes before any work starts.",
];
export const facts = (over: Partial<GroundedFacts> = {}): GroundedFacts => ({
  healthcare: false,
  adTexts: ADS,
  services: ["roof repair", "gutter cleaning", "roof inspection", "storm damage repair"],
  locations: ["Austin, TX", "Round Rock, TX"],
  brandNames: ["Northgate Roofing"],
  pageTexts: ["Roof Repair in Austin", "Photos of the damage with each written report", "Talk with a roofer about leaks and missing shingles", "Gutter cleaning for Round Rock homes"],
  competitorNames: ["kinetic"],
  ...over,
});
export const THEME = ["Roof Repair", "roof repair austin", "roof leak repair"];

export const GOOD = {
  headlines: [
    "Roof Repair in Austin", "Austin Roof Repair", "Northgate Roofing", "Roof Repair Experts", "Same Week Visits", "Serving Austin Homes",
    "Storm Damage Repair", "Gutter Cleaning", "Roof Inspection", "Round Rock Gutter Cleaning", "Photos of the Damage", "Talk With a Roofer",
    "Call Today", "Request a Quote",
  ],
  descriptions: [
    "Roof repair for your Austin home. Call today.",
    "Talk with a roofer about your leaks and missing shingles.",
    "Photos of the damage with each written report.",
    "Free estimates on every roof. No obligation.",
  ],
};

export const BAD: { kind: "headline" | "description"; line: string; because: RegExp }[] = [
  { kind: "headline", line: "Roof Repair From $99", because: /symbol|claim/ },
  { kind: "headline", line: "Best Roof Repair", because: /claim/ },
  { kind: "headline", line: "Free Roof Repair", because: /claim/ },
  { kind: "headline", line: "Gutter Repair", because: /no one confirmed fact/ },
  { kind: "headline", line: "Storm Damage Cleaning", because: /no one confirmed fact/ },
  { kind: "headline", line: "Gutter and Roof Repair", because: /no one confirmed fact/ },
  { kind: "headline", line: "Emergency Roof Repair", because: /claim/ },
  { kind: "headline", line: "Better Than Kinetic", because: /competitor/ },
  { kind: "headline", line: "Roof Repair in Dallas", because: /not in any confirmed fact/ },
  { kind: "headline", line: "Licensed Roofers", because: /claim/ },
  { kind: "headline", line: "We Stop Every Leak", because: /claim/ },
  { kind: "headline", line: "Roof Repair Experts Near You", because: /claim|not in/ },
  { kind: "headline", line: "Roof Repair in Austin Today", because: /claim/ },
  { kind: "headline", line: "Family Run Roofers", because: /claim/ },
  { kind: "headline", line: "No Obligation Roof Repair", because: /denies|no one/ },
  { kind: "headline", line: "Commercial Roof Repair", because: /not in any/ },
  { kind: "headline", line: "Roof Repair Visits in Austin For Less", because: /over 30/ },
  { kind: "headline", line: "Roof Repair!", because: /exclamation/ },
  { kind: "headline", line: "ROOF Repair", because: /shouts/ },
  { kind: "headline", line: "Rооf Repair", because: /look-alike/ }, // Cyrillic o
  { kind: "headline", line: "Roof​ Repair", because: /look-alike/ }, // zero-width space
  { kind: "headline", line: "ＢＥＳＴ Roof Repair", because: /look-alike/ }, // full-width
  { kind: "headline", line: "Roof Repair ★★★★★", because: /symbol/ },
  { kind: "headline", line: "{KeyWord:Roof Repair}", because: /symbol|markup/ },
  { kind: "headline", line: "Call 512-555-0199", because: /phone/ },
  { kind: "headline", line: "Roof Repair..", because: /punctuation/ },
  { kind: "headline", line: "B e s t Roof Repair", because: /not in any/ },
  { kind: "headline", line: "And Roof Repair", because: /stand on its own/ },
  { kind: "description", line: "Optimize your roof repair leads today.", because: /agency/ },
  { kind: "description", line: "Free written quotes before any work starts.", because: /claim/ },
  { kind: "description", line: "Northgate Roofing repairs roofs in Austin with a lifetime warranty.", because: /claim/ },
];
