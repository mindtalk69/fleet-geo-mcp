# Routing log

Dispatch rows (one per finished dispatch):
`date | agent | lane | files | result (merged / fixed / dropped) | note`

Wiki log entries (LLM Wiki pattern; ignored by parseRoutingLog):
`## [YYYY-MM-DD] <ingest|query|lint> | <title>`

Backfilled from the agent2mind bootstrap on 2026-12-06.
This file is the chronological evidence of which agent works here and what changed the docs.
2026-12-12 | goose | core | src/lanes.mjs, server.mjs, test/lanes.test.mjs | merged | FLEET_GEO_LANES_FILE; gate 0.85; dropped out-of-scope package-lock.json; follow-up: antigravity/agy and dsh-tui cli names do not match for observe argv
