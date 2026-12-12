# fgm-local-fix — close the two open review findings on fgm-local-plane and fgm-feed-contract

Lane: core. Worker: copilot (`mai-code-2`). Timeout: 15m. Base: main + this brief.

Files: src/local.mjs, server.mjs, test/local.test.mjs, test/feed.test.mjs, test/fixtures/fleet-map.v1.sample.json

## Why

The independent codebuddy reviews (`tasks/reviews/*.verdict.json`) rejected both merged changes. The lockfile
finding is already fixed on main. Two findings are still open:

- **B2 (blocking, fgm-local-plane).** `loadLocalLocations` in `src/local.mjs` builds `locations` as a plain `{}`, and
  `server.mjs` (in `toolFleetMap`, `localLocations.locations[l.lane] ?? localLocations.fallback`) reads it without an
  own-property check. A local lane whose id is an inherited property name (`constructor`, `toString`, `__proto__`,
  `hasOwnProperty`) picks up a function from `Object.prototype` as its "location". The feed then holds a LOCAL pin
  with no `lat`/`lon`/`place`, no unresolved item for that lane, and fails `validateFleetMap`.
- **S1 (should-fix, fgm-feed-contract).** In `test/fixtures/fleet-map.v1.sample.json` the lane cards' `edgePin` /
  `originPin` are abbreviated objects. `docs/FLEET_MAP.md` says they are the same pins held in `layers`, and
  `server.mjs` assigns the same objects. Example: lane `W1`'s `edgePin` lacks `cli`, `model`, `host`, `vendor`,
  `iata`, `place`, `country`, `edgeTcpRttMs`, `httpRttMs`, `backendDeltaMs` that its `layers.edge` pin has.

## What to build

1. `src/local.mjs` `loadLocalLocations`: build `locations` with `Object.create(null)` (every return path, including
   the `none (...)` early returns), so no lane id can resolve to an inherited property. A `lanes` entry literally named
   `__proto__` in `local.json` must still become an own, usable entry if its lat/lon are valid.
2. `server.mjs` `toolFleetMap`: change the lookup to an own-property check, i.e.
   `Object.hasOwn(localLocations.locations, l.lane) ? localLocations.locations[l.lane] : localLocations.fallback`
   (keep `?? null` behaviour when there is no fallback). No other change in `server.mjs`.
3. `test/local.test.mjs`: add cases, same `t(...)` style:
   - no file: for each of `constructor`, `toString`, `__proto__`, `hasOwnProperty`,
     `Object.hasOwn(result.locations, id)` is false and `result.locations[id]` is `undefined`;
   - temp `local.json` with `lanes: { "constructor": {valid}, "__proto__": {valid} }` (write the JSON text by hand so
     the `__proto__` key is real): both are own entries with the given lat/lon;
   - temp `local.json` with only a `default` and no lanes: `locations.constructor` is `undefined` and `fallback` is the
     default.
4. `test/fixtures/fleet-map.v1.sample.json`: make every non-null lane-card `edgePin` / `originPin` deep-equal the pin
   with the same `lane` in `layers.edge` / `layers.origin` (copy the full layer pin in). Change nothing else.
5. `test/feed.test.mjs`: add one case: for every lane card in the sample, a non-null `edgePin` deep-equals the matching
   `layers.edge` pin and a non-null `originPin` deep-equals the matching `layers.origin` pin
   (`assert.deepStrictEqual`). The sample must still pass `validateFleetMap`.

## Do not

Change tool names, feed keys or their meaning, `schemaVersion`, `docs/`, `fleet.json`, `observations/`,
`src/lanes.mjs`, `src/feed.mjs`, `package.json`, or any file outside `Files:`. No network or DNS. No new dependencies.
Do not run `npm install` or commit `package-lock.json`.

## How to verify

```bash
npm test
```

Expected: every suite passes, `local:` and `feed:` show more passing cases than before (local 20, feed 15) and
`0 failed`.
