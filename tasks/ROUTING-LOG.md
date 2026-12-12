# Routing log

Dispatch rows (one per finished dispatch):
`date | agent | lane | files | result (merged / fixed / dropped) | note`

Wiki log entries (LLM Wiki pattern; ignored by parseRoutingLog):
`## [YYYY-MM-DD] <ingest|query|lint> | <title>`

Backfilled from the agent2mind bootstrap on 2026-12-06.
This file is the chronological evidence of which agent works here and what changed the docs.
2026-12-12 | goose | core | src/lanes.mjs, server.mjs, test/lanes.test.mjs | merged | FLEET_GEO_LANES_FILE; gate 0.85; dropped out-of-scope package-lock.json; follow-up: antigravity/agy and dsh-tui cli names do not match for observe argv
2026-12-12 | copilot | core | src/feed.mjs, server.mjs, test/feed.test.mjs, docs/FLEET_MAP.md | merged | schemaVersion 1 + --feed-out; npm test green; gate-push escalated test_skipped = false positive (regex xit( matches process.exit( ); merged locally, not pushed; dropped package-lock.json
2026-12-12 | goose | core | server.mjs, src/feed.mjs, test/feed.test.mjs, docs/FLEET_MAP.md | merged | observedAt/stale + stale_after_hours; gate escalated tests 0.68 (stale computation in toolFleetMap has no offline test); lead reviewed code and ran a real feed; gap: add an injectable clock test later
2026-12-12 | copilot | core | src/local.mjs, server.mjs, src/feed.mjs, test/local.test.mjs, docs/FLEET_MAP.md | merged | LOCAL plane (layers.local, user-set, no geo-IP); gate 0.79; dropped package-lock.json; gap: a lane is only LOCAL if its observed/catalog host is loopback/LAN, so a lane with no host cannot be declared local yet
2026-12-12 | codebuddy | review | tasks/reviews/fgm-feed-contract-*.verdict.json | merged (verdict only) | reject: B1 lockfile (already dropped at merge), S1 fixture lane-card pins abbreviated -> fgm-local-fix; review branch's own package-lock.json not taken
2026-12-12 | codebuddy | review | tasks/reviews/fgm-local-plane-*.verdict.json | merged (verdict only) | reject: B1 lockfile (already dropped at merge), B2 inherited lane id (e.g. constructor) yields LOCAL pin without lat/lon -> fgm-local-fix; review branch's own package-lock.json not taken
2026-12-12 | copilot | core | src/local.mjs, server.mjs, test/local.test.mjs, test/feed.test.mjs, test/fixtures/fleet-map.v1.sample.json | merged | closes codebuddy B2 (null-proto locations + Object.hasOwn) and S1 (full lane-card pins); npm test green (local 23, feed 16); gate accept 0.88; dropped package-lock.json again (4th time: copilot/goose keep committing it)
