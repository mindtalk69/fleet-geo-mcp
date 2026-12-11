# fgm-local-plane — a LOCAL plane for models that run on this machine or LAN, placed where the user says

Lane: core. Worker: copilot (`mai-code-2`). Timeout: 15m. Base: main + this brief.

Files: src/local.mjs, server.mjs, src/feed.mjs, test/local.test.mjs, test/feed.test.mjs, test/fixtures/fleet-map.v1.sample.json, local.example.json, docs/FLEET_MAP.md, package.json

## Why

A model served from `127.0.0.1`, `localhost` or a LAN address is not at any provider region. Today such a lane falls
into EDGE/ORIGIN logic and is either mis-pinned or unresolved. Small local models will become common. The map needs a
fourth plane, LOCAL, whose position is **set by the user, never inferred** (no geo-IP, no network lookup). This is
additive: `schemaVersion` stays 1 and `layers.local` is a new optional key.

## What to build

1. New `src/local.mjs` exporting:
   - `isLocalHost(host)`: true for `localhost`, `*.local`, `::1`, IPv4 `127.0.0.0/8`, `10.0.0.0/8`,
     `172.16.0.0/12`, `192.168.0.0/16`, `169.254.0.0/16`; false for everything else, `null`/`undefined`/non-string.
     Strip an optional `:port` and `[...]` brackets for IPv6 before testing.
   - `loadLocalLocations({ root, env = process.env })` returns `{ source, locations }`. File = `env.FLEET_GEO_LOCAL_FILE`
     if set, else `<root>/local.json` if it exists, else no file (`{ source: 'none', locations: {} }`). File shape:
     `{ "default": { "lat": 13.75, "lon": 100.5, "place": "Bangkok" }, "lanes": { "<lane id>": { "lat":..., "lon":..., "place":... } } }`.
     `locations` maps lane id to `{lat, lon, place}`; a lane with no entry uses `default` if present. Ignore entries whose
     lat/lon are not finite numbers in range. Missing file, invalid JSON or wrong shape never throw: return
     `{ source: 'none (reason)', locations: {} }`. Add a `resolve(lane)` is NOT needed; return a plain object
     `{ source, locations, fallback }` where `fallback` is the validated `default` or `null`.
2. `toolFleetMap` in `server.mjs`: for a lane whose primary host satisfies `isLocalHost`, skip the edge probe, push NO
   EDGE or ORIGIN pin, and:
   - if a location exists for the lane (its own entry, else the default): push into a new `layers.local` array a pin
     `{ lane, cli, model, host, plane: 'LOCAL', lat, lon, place, precision: 'user-set', basis: 'user-configured', observedAt, stale }`
     (use the same `observedAt`/`stale` logic as the other pins; a local pin is `stale: false` when it was just resolved
     in this call, since nothing is observed remotely: set `observedAt` to `generatedAt` and `stale: false`).
   - otherwise push into `layers.unresolved` an item with `nextProbe: 'Set a location for this local lane in local.json (never inferred).'`.
   The lane card still appears in `lanes` (set `plane: 'LOCAL'` on it for local lanes). Add `layers.local` (always an
   array, empty when none), `summary.localPins`, and top-level `localSource` (string from `loadLocalLocations`).
3. `src/feed.mjs` `validateFleetMap`: if `layers.local` is present it must be an array; every local pin needs
   `plane === 'LOCAL'`, string `lane`, finite `lat` in [-90,90] and `lon` in [-180,180]; if `summary.localPins` is
   present it must equal `layers.local.length`. Absence of `layers.local` stays valid (older v1 feeds).
4. `local.example.json` at repo root: a `default` plus one `lanes` entry, with a `_comment` key explaining that the
   position is user-set and never inferred.
5. Sample fixture: add one LOCAL pin (and `layers.local`, `summary.localPins`) keeping it valid; keep existing content.
6. `test/local.test.mjs` (plain node script, same style as `test/lanes.test.mjs`: `ok ...` lines, `local: N passed, M failed`,
   exit 1 on failure). Offline: `isLocalHost` truth table (at least 10 hosts incl. `127.0.0.1:11434`, `[::1]`,
   `192.168.1.20`, `172.20.0.5` true; `172.32.0.1`, `api.openai.com`, `8.8.8.8`, `null` false);
   `loadLocalLocations` with a temp file (default plus a lane entry; lane wins over default; out-of-range lat ignored),
   missing file, invalid JSON.
7. `test/feed.test.mjs`: add cases: sample still validates; a local pin with `lat: 999` rejected; `plane: 'EDGE'` inside
   `layers.local` rejected; `summary.localPins` off by one rejected.
8. `docs/FLEET_MAP.md`: document the LOCAL plane (a fourth plane; position is user-set, never inferred), `layers.local`,
   the local pin fields, `summary.localPins`, `localSource`, and the `local.json` shape. State plainly that consumers must
   not draw a LOCAL pin as evidence of any provider location.
9. `package.json`: add `"test:local": "node test/local.test.mjs"` and append `&& node test/local.test.mjs` to `test`.

## Do not

Change tool names, existing keys' meaning, `schemaVersion`, `fleet.json`, `observations/`, `src/lanes.mjs`, or any file
outside `Files:`. No network or DNS in the new code or tests. No new dependencies. Do not run `npm install` or commit
`package-lock.json`.

## How to verify

```bash
npm test
```

Expected: all suites pass, including `local: N passed, 0 failed` and the extended `feed:` suite.
