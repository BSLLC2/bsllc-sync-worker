# 150: OCH identifiers hashed before they are written (R108): applied

Applied 2026-11-29 on `claude/optimistic-tesla-6l82as`. Apply this before the app's live scrub is switched on (`/api/cron/och-scramble?live=1`).

- `src/lead-keys.ts`: the app's `hashIdentifier` and keys ported as written (`phoneKey`, `lastDobHashKey`, `lastNameKeyOf`). `phone10`, `lastDobKey`, `lastNameOf` keep their clear-value meaning because other clients read them.
- `src/och-scrub.ts`: the OCH row shapes (admission record, enquiry identity, record label, `stripQuery`). Only slug `ohio-community-health-och` goes through it.
- `src/och-lead-match.ts`, `src/import-och.ts`, `src/import-offline-conversions.ts`, `src/attribution.ts`: match on hash keys; a clear and a hashed value meet.
- `src/import-web-inquiries.ts`, `src/oneoff-backfill-och-form-log.ts`, `src/attribution.ts` (`writeAttributions`): OCH writes carry hashes, no names in logs.
- Enhanced conversions stay off for OCH: the upload passes no phone or email onward for OCH; `OCH_ENHANCED_IDENTIFIERS` gate untouched.
- Check: `npm run verify-och-hash` (no database, no network).
- After the first live app scrub: `traced-chain` and the 90-day Admissions count read the same as the day before (spec item 3).
