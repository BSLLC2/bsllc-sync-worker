#!/usr/bin/env tsx
/**
 * The acceptance scorecard for automated ads changes. SELECT only; calls no ad
 * platform. The same scorecard prints at the end of `ads-apply-approved --dry-run`.
 *
 *   npm run ads-acceptance
 */
import "dotenv/config";
import { printScorecard } from "./ads/acceptance-load.js";

const url = process.env.DATABASE_URL;
if (!url) {
  console.error("DATABASE_URL is not set.");
  process.exit(1);
}
printScorecard(url).catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
