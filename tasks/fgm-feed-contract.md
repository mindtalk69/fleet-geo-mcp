# fgm-feed-contract — a versioned, documented fleet_map feed that consumers can read from a file

Lane: core. Worker: copilot (`mai-code-2`). Timeout: 15m. Base: main + this brief.

Files: src/feed.mjs, server.mjs, test/feed.test.mjs, test/fixtures/fleet-map.v1.sample.json, docs/FLEET_MAP.md, package.json

## Why

`fleet_map` (`server.mjs`, `toolFleetMap`) returns a good two-layer map feed, but it has no schema version,
it is only reachable through MCP or `--tool` (which wraps the payload in `{isError, payload}`), and agent2mind
(`src/fleetgeo.mjs`) ignores it and re-parses raw `observations/` files instead. Any change here silently breaks
every consumer. open-agent2mind (a Rust client) needs a stable file plus a documented shape it can test against.

## What to build

1. In `toolFleetMap`, add `schemaVersion: 1` as the FIRST key of the returned payload (before `generatedAt`).
   Do not change any other key or value.
2. New file `src/feed.mjs` exporting:
   - `FLEET_MAP_SCHEMA_VERSION = 1`.
   - `validateFleetMap(payload)` returning `{ ok: boolean, errors: string[] }` (never throws, even on `null`).
     Checks: `schemaVersion === 1`; `generatedAt` is a parseable date string; `lanesSource` is a string;
     `layers.edge`, `layers.origin`, `layers.unresolved` are arrays; every edge pin has `plane === 'EDGE'`, string
     `lane`, finite `lat` in [-90,90] and `lon` in [-180,180]; every origin pin has `plane === 'ORIGIN'`, the same
     lat/lon rules and `confidence` in `ANCHORED | CORROBORATED | INDICATED`; every unresolved item has string
     `lane` and `confidence`; `summary.totalLanes === lanes.length`, `summary.edgePins === layers.edge.length`,
     `summary.originPins === layers.origin.length`, `summary.unresolvedOrigin === layers.unresolved.length`.
     Unknown extra keys are allowed (consumers must ignore them).
   - `writeFeedFile(file, payload)`: write JSON (2-space indent, trailing newline) atomically: write to
     `<file>.tmp-<pid>` in the same directory, then `renameSync` over `file`; create the parent directory if needed;
     remove the temp file on failure and rethrow.
3. In the CLI section at the bottom of `server.mjs` (next to `--tool`), add `--feed-out <path>`: call
   `callTool('fleet_map', JSON.parse(flag('args','{}')))`, then `writeFeedFile(path, payload)` (the bare payload, NOT
   wrapped in `{isError,payload}`), print one line `wrote <path> (<n> lanes)` and exit 0; on `isError` print the error
   to stderr and exit 1. Do not change `--tool`, `--selftest`, `--list-tools` or the stdio server.
4. New `docs/FLEET_MAP.md`: the consumer contract for schema version 1. Document every top-level key, the edge pin,
   origin pin (field names as produced by `src/classify.mjs` `originPin` and `toolFleetMap` in `server.mjs`), unresolved
   item and lane card; the planes (CONTROL / EDGE / ORIGIN / LEGAL, never merged); the confidence ladder
   (ANCHORED > CORROBORATED > INDICATED > OPEN); how to produce the file
   (`node server.mjs --feed-out <path> --args '{"probe_edge":false,"use_observations":true}'`); and the compatibility rule:
   adding keys keeps `schemaVersion`; removing, renaming or re-typing a key bumps it; consumers must ignore unknown keys.
5. New `test/fixtures/fleet-map.v1.sample.json`: a small, hand-composed, valid v1 payload (1 edge pin, 1 origin pin with
   `confidence: "ANCHORED"`, 1 unresolved item, matching `lanes` and `summary`). Use real field names from the code.
6. New `test/feed.test.mjs` (plain node script, same style as `test/lanes.test.mjs`: `ok ...` lines, summary line
   `feed: N passed, M failed`, exit 1 on failure). Offline, no network, no spawning the server:
   - the sample fixture validates `ok: true`.
   - mutated copies are rejected: `schemaVersion: 2`; missing `layers.origin`; an edge pin with `lat: 999`;
     an origin pin with `confidence: "OPEN"`; `summary.edgePins` off by one. Each returns `ok: false` with a non-empty `errors`.
   - `validateFleetMap(null)` and `validateFleetMap({})` return `ok: false` and do not throw.
   - `writeFeedFile` into a temp dir (`os.tmpdir()`): the file parses back equal to the payload, ends with a newline,
     and no `.tmp-` file is left; it creates a missing parent directory.
7. In `package.json` add `"test:feed": "node test/feed.test.mjs"` and append `&& node test/feed.test.mjs` to `test`.

## Do not

Change tool names or schemas, existing payload keys, `fleet.json`, `observations/`, `src/lanes.mjs`, or any file outside
`Files:`. No new dependencies. Do not run `npm install` or commit `package-lock.json`.

## How to verify

```bash
npm test
```

Expected: all suites pass, including `feed: N passed, 0 failed`.
