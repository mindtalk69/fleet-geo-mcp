# fgm-freshness — say how old each lane's evidence is, so a consumer can dim stale pins

Lane: core. Worker: goose (`gpt-5.6-terra`). Timeout: 15m. Base: main + this brief.

Files: server.mjs, src/feed.mjs, test/feed.test.mjs, test/fixtures/fleet-map.v1.sample.json, docs/FLEET_MAP.md

## Why

`fleet_map` pins carry no age. Observations in `observations/` can be weeks old, yet a consumer draws them as
current. A map that shows old evidence as live is misleading. This is an additive change: `schemaVersion` stays 1
(adding keys keeps the version, see docs/FLEET_MAP.md).

## What to build

1. `toolFleetMap` in `server.mjs` accepts a new optional arg `stale_after_hours` (number, default 168). Do not
   change the tool's other args. If the tool has a JSON input schema in `TOOLS`, add the property there too.
2. For every lane compute `observedAt` and `stale`:
   - `observedAt`: if a live edge probe produced the lane's pin in this call, use `generatedAt`'s timestamp (same
     value as the payload's `generatedAt`); otherwise use `obs?.startedAt ?? null` (the same value already used for
     `control.observedAt`).
   - `stale`: `true` when `observedAt` is null or older than `stale_after_hours` before now; else `false`.
3. Add `observedAt` and `stale` to: every lane card (top level of the card, next to `confidence`), every edge pin,
   every origin pin, and every unresolved item. Same values per lane for all of that lane's entries.
4. Add `staleLanes` (count of lane cards with `stale: true`) to `summary`.
5. `src/feed.mjs` `validateFleetMap`: when `observedAt` is present on a pin/lane it must be `null` or a parseable date
   string; when `stale` is present it must be a boolean; when `summary.staleLanes` is present it must equal the number
   of `lanes` with `stale === true`. Absence of these keys is still valid (older v1 feeds).
6. Update the sample fixture: give the lane/pins `observedAt` and `stale`; set one lane stale if the fixture has two,
   otherwise add `summary.staleLanes` accordingly. Keep it valid.
7. `test/feed.test.mjs`: add cases (offline): sample still validates; `stale: "yes"` rejected; `observedAt: "not a date"`
   rejected; `summary.staleLanes` off by one rejected.
8. `docs/FLEET_MAP.md`: document `observedAt`, `stale`, `summary.staleLanes`, the `stale_after_hours` arg and its default,
   and that consumers should dim stale pins instead of hiding them.

## Do not

Change tool names, existing keys' meaning, `schemaVersion`, `fleet.json`, `observations/`, `src/lanes.mjs`, or any file
outside `Files:`. No new dependencies. Do not run `npm install` or commit `package-lock.json`.

## How to verify

```bash
npm test
```

Expected: all suites pass, including `feed: N passed, 0 failed` with the new cases.
