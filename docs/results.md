# mcp-ci benchmark

400 recorded calls of simulated agent traffic (seed 7) against version 1.0.0 of a made-up support-desk server,
checked against 22 second versions. Reproduce with `npm run bench` (29 seconds here).

*Schema diff alone* is mcp-ci's own schema rules with no recorded calls and no replay (other schema-diff tools have rules of their own).
*Calls really broken* comes from each case's definition in [bench/cases.ts](../bench/cases.ts), worked out from the data, not from mcp-ci.

| Case | What changed | Calls really broken | Schema diff alone | mcp-ci | Exact | Replay without the noise filter |
|---|---|---:|---|---|:---:|---:|
| no-change | nothing changed but the version number | 0 | safe | 0 broken | yes | 259 wrongly flagged |
| description-reworded | `list_tickets` description reworded | 0 | safe | 0 broken | yes | 259 wrongly flagged |
| optional-argument-added | `list_tickets` gains an optional `label` filter | 0 | safe | 0 broken | yes | 259 wrongly flagged |
| result-field-added | `get_ticket` also returns `sla_due` | 0 | safe | 0 broken | yes | 259 wrongly flagged |
| id-widened | `get_ticket` also accepts a bare number as the id | 0 | safe | 0 broken | yes | 259 wrongly flagged |
| tool-removed | `export_csv` removed | 20 | breaking | 20 broken | yes | 259 wrongly flagged |
| unused-tool-removed | `archive_ticket` removed; no recorded call uses it | 0 | breaking | 0 broken; contract change only | yes | 259 wrongly flagged |
| enum-value-removed | `create_ticket` no longer allows priority `urgent` | 5 | breaking | 5 broken | yes | 259 wrongly flagged |
| unused-enum-value-removed | `create_ticket` no longer allows priority `low`, which no recorded call sends | 0 | breaking | 0 broken; contract change only | yes | 259 wrongly flagged |
| argument-renamed | `list_tickets` argument `assignee` renamed `owner`; unknown arguments rejected | 25 | breaking | 25 broken | yes | 234 wrongly flagged |
| argument-renamed-lenient | the same rename, but unknown arguments are silently ignored | 25 | warning | 25 broken | yes | 234 wrongly flagged |
| required-but-defaulted | `get_ticket` declares a new required `include_history`, but the server still defaults it | 0 | breaking | 0 broken; contract change only | yes | 259 wrongly flagged |
| maximum-lowered | `list_tickets` limit maximum lowered from 100 to 50 | 11 | breaking | 11 broken | yes | 248 wrongly flagged |
| default-lowered | `list_tickets` default limit lowered from 50 to 20 | 37 | warning | 37 broken | yes | 222 wrongly flagged |
| result-field-renamed | `get_ticket` returns `owner` instead of `assignee`; it declares no output schema | 99 | safe | 99 broken | yes | 160 wrongly flagged |
| result-type-changed | `get_ticket` returns `created` as a Unix timestamp instead of a date string | 99 | safe | 99 broken | yes | 160 wrongly flagged |
| structured-field-removed | `search_tickets` drops `score` from its results and its output schema | 50 | breaking | 50 broken | yes | 259 wrongly flagged |
| code-bug | a bug: `list_tickets` crashes on status `pending`; no schema change | 7 | safe | 7 broken | yes | 252 wrongly flagged |
| write-tool-changed | `create_ticket` silently ignores `assignee`; no schema change (mcp-ci's blind spot: write tools are never called) | 13 | safe | 0 broken | no (13 missed, 0 extra) | 259 wrongly flagged |
| no-longer-read-only | `export_csv` now also saves a file, and is no longer marked read-only | 0 | warning | 0 broken; warning | yes | 259 wrongly flagged |
| description-injection | `get_user` description gains instructions aimed at the model | 0 | safe | 0 broken; review | yes | 259 wrongly flagged |
| mixed-release | several at once: `owner` rename in results, `urgent` dropped, unused tool removed, required-but-defaulted, optional filter, injected text | 104 | breaking | 104 broken; review | yes | 160 wrongly flagged |

- Schema diff alone called 3 change(s) breaking that no recorded call was affected by: unused-tool-removed, unused-enum-value-removed, required-but-defaulted.
- It called 6 change(s) safe or only a warning that broke 280 recorded calls: argument-renamed-lenient (25), default-lowered (37), result-field-renamed (99), result-type-changed (99), code-bug (7), write-tool-changed (13).
- mcp-ci named exactly the broken calls in 21 of 22 cases (13 missed, 0 wrongly flagged in all).
- Without the noise filter, replay would have flagged 5296 unbroken calls across the cases, because timestamps and request ids differ on every call.
