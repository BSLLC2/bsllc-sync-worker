# Added Google Ads operations

Payload on a finding: `{ op, body: [...], plainEnglish, guard }`. `body` is an array. The permission key is `evidence.operation`, and the worker derives it from `op` (evidence cannot relabel it). Nothing here is approved by the worker: an automated approval still needs live mode, the permission, a fresh decision, a complete account read and no stop switch.

Common to every op below: the client's records are required (the hand-run CLI refuses these ops); churned or unread client refuses; every item is checked before one atomic write; validate-only, apply, read-back, undo; one added op per change set; resource names must be on the account.

| op | permission key | body item | undo (`rollback_json` kind) | finding types that carry it |
|---|---|---|---|---|
| `keywordBids` | `keyword_bid` | `resourceName, keyword, fromBidMicros, newBidMicros, reason, increasePermission?` | `keyword_bid`: prior own bid, or cleared so it uses the ad group's | `cpa_above_target` (lower), `rank_limited` (raise 15%) |
| `entityStatus` | `entity_status` | `entity: keyword\|ad\|adGroup, resourceName, action: pause\|enable, fromStatus, label, reason` | `entity_status`: exact prior status | `dead_keyword` (pause) |
| `addKeywords` | `add_keyword` | `campaignId, term, source: search_term\|keyword_gap\|search_console, adGroupResourceName?, dataDate?, reason` | `keywords_added`: removes the recorded criteria only | `converting_search_term`, `keyword_gap` |
| `phraseNegatives` | `phrase_negative` | `campaignId, phrase, reason` | `negatives_added` | `phrase_negative_term` (new) |
| `createRsa` | `create_rsa` | `adGroupResourceName, headlines[], descriptions[], finalUrl, reason, copySource: reused\|ai_written` | `ads_created`: pauses the ad | `thin_ad_group`, `weak_ad_strength` |
| `bidTargets` | `bid_target` | `campaignResourceName, campaignName, field: targetCpaMicros\|targetRoas, from, to, reason, loosenPermission?` | `bid_target`: prior figure | `cpa_above_target` (tighten 10%) |

Undo leaves alone (and reports as manual) a bid, status or target that changed after we set it.

## Permission marker (set by the app, never by the worker)
`increasePermission` / `loosenPermission`: `{ grantedBy, grantedAt, upTo }`. Refused where `grantedBy` starts `automation:`, `grantedAt` is over 14 days old, or the value goes past `upTo` (micros for bids and target CPA, ratio for target ROAS). The findings run rewrites a proposed finding's payload, so the app must write the marker at approval.

## Undo records (`rollback_json`)
- `keyword_bid` now also holds `priorEffectiveMicros` and `permissionUsed`; `bid_target` holds `permissionUsed`; `ads_created` holds `created[]` (`headlines, descriptions, finalUrl`). Payload (`body`) shapes are unchanged.
- An undo that skips or cannot confirm anything leaves the finding un-reverted and writes an `apply_failed` event starting "Undo not finished, a person has to do this by hand:"; it is not retried until asked again. Added keywords and ads a person has since changed are left.

## Measuring 20%
Against the tightest of today, 29 days ago, and the value before the first automated raise (or loosening) since a person last approved it (applied findings) or set it (change history). A raise made with a permission marker counts as a person's. An old value the history cannot give, or unreadable records, means no increase, marker or not. An inherited bid with any own-bid change in 29 days whose old value is absent is therefore not raised.

## Budget raises at apply (R214)
Google Ads: a raise applies while the month (spend so far plus committed, and the full-month run rate, both) stays under 120% of the approved monthly budget; 120% or more needs the client's automatic-raise consent on. Client maximum, withdrawn consent and anything unreadable refuse; the first of the month refuses (no finished day). Restated from the dashboard's `permission.ts`, not copied; the automatic-raise conditions are checked by the dashboard only. Other platforms keep the earlier consent check.

## Undo and counting
Only applied, verifying, won and lost findings count as already raised; one with no approver counts as automated. The newest budget row decides, and zero or empty refuses. Toward 120% only raises count, never netted against cuts. With unread change history, undo leaves added keywords, and any new ad that is the last one serving, to a person.

## Guards
- keywordBids: MANUAL_CPC or ENHANCED_CPC only; live bid must equal `fromBidMicros`; max 2x, 20 items. 20% or more needs the marker, measured against the lower of today's bid and the bid 29 days ago (change history). No history, no raise. Automation refuses a keyword or ad group bid a person changed in 29 days.
- entityStatus: keyword pause refuses any lifetime conversion or tied lead; ad pause refuses the last enabled, approved ad; ad group pause refuses conversions or leads; only ad groups are enabled, and only where we recorded the pause AND change history shows the last status change was that API pause. So a pause older than 29 days is never reversed automatically.
- addKeywords: exact, no bid, no budget; max 5 per account per run; protected, brand and competitor terms refused; must be a confirmed service or on `seo_targets`; no existing keyword; no negative on the campaign, ad group, shared list or account. `search_term` needs 2 conversions in 90 days. The other two need data under 30 days old, no live phrase or broad keyword already covering it, and one clearly fitting ad group.
- phraseNegatives: refused where the phrase would block a search converted in 365 days, a lead-tied search (90 days), any keyword, the brand, a protected term, a confirmed service, or a competitor campaign's target. A single word needs 4 letters.
- createRsa: see `src/ads/ops/ad-copy.ts`. Reused wording: 3-15 headlines of 30, 2-4 descriptions of 90. AI-written: 8-15 and 3-4 (`ad-copy-rules.ts`). Both: under 3 enabled RSAs in the group, final URL already used there and read as working by the page reader in the last 35 days; a group with pinned lines is refused. Healthcare always refused.
- bidTargets: existing target on the campaign's own (not shared) strategy; any state but ENABLED or LIMITED (learning, multiple, misconfigured, unknown, unread) refuses; 20% or more looser needs the marker.

## Not built
No finding proposes pausing an ad or pausing/enabling an ad group (the op accepts them). No Meta or Microsoft. `fittingAdGroup` restates the app's `chooseAdGroup`; it is not mirrored, so the two can drift.

## AI-written ad wording (owner, 2026-12-24)
The model call is in the app (`server/ads-copy-writer.ts`); this repo has no model key.
1. The findings run puts `evidence.copy` on each `thin_ad_group` and `weak_ad_strength` finding (at most 5 ad groups): name, keywords, final URL, page title and headings, the running lines that may be quoted and those that may not, confirmed services, `clients.seo_location`, the client's names. Quotable lines are per ad group.
2. Before deciding (11:30 UTC and Run now), the app asks the model for lines built only from services, places, the name and the reviewed neutral phrases (the model sees nothing else), adds the client's selling points and the ad group's quotable lines, drops what the rules refuse, has a second call check the built lines, and puts the ad on the payload as `copySource: "ai_written"`. A failed call leaves the reused wording. One answer per ad group per facts version.
3. `createRsa` judges an `ai_written` item again with `aiCopyRefusals` on live facts.

`src/ads/ops/ad-copy-rules.ts` is byte for byte the app's `shared/ad-copy-rules.ts`: parameters and checks. Change both, raise `version`, and update the hash pinned in `verify-ads-create-rsa` and the app's `tests/pure/ad-copy-rules.test.ts`.

- Only clients on `AI_COPY_CLIENTS` (in the rules file: id, name, basis, recordedBy, date, sellingPoints) get AI-written wording, at the writer and at apply. Reused, person-approved and hand-run wording is unchanged for every client. Adding a client or a selling point needs a person's approval; an agent never fills `sellingPoints`.
- A line is quoted whole (a selling point, or a running line of the SAME ad group) or composed of whole services, places, the client's name and neutral phrases. Never both. Page text supplies no words.
- Two services in one statement are joined only by "and", "or" or a comma, and not at all where it carries a claim word; a fact that denies something supports no home, business or place; homes or businesses need the exact words "<service> for homes|businesses" or home, residential, commercial or office in the service name; an ad with a price, number, promise or timing names only the ad group's own service (selling points marked `scope: "business"` excepted); "home"/"business" only where a fact about that service says so.
- Where anything recorded limits an area or a service, no place, home or business is put beside a service; nor a place beside a service naming another place (known places: US states, larger cities, the client's own; a small town not listed is not caught).
- An ad with any limiting line (only, new customers, requires, minimum, exclusively, terms) is never quoted.
- An ad needs 2 headlines and 1 description that give a reason (selling points or the group's own lines), else there is none.
- Never an ad or a composed line a model wrote as proof: ids and composed lines are read from `rollback_json` and from the `applied` events, so a later apply does not lose them.
- No recorded competitor names (null or empty): no AI wording.
- Healthcare: `clients.healthcare` true always refuses; the list is the gate; health words in the name, industry, services, ads or page text still refuse.
- Order: this repo first (the app writes nothing until `evidence.copy` exists), then the app.
