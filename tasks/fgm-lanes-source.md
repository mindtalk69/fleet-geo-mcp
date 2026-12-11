# fgm-lanes-source — read the lane list from agent2mind's fleet instead of only the hand-written fleet.json

Lane: core. Worker: goose (`gpt-5.6-terra`). Timeout: 15m. Base: main + this brief.

Files: src/lanes.mjs, server.mjs, test/lanes.test.mjs, test/fixtures/agent2mind-fleet.json, package.json

## Why

`server.mjs` line 27 (`loadFleet`) reads only `fleet.json`, a hand-written table of 10 lanes (W1-W7, C, B, T)
copied from an old Orca diagram with stale models. agent2mind and open-agent2mind run ~19 agents (copilot,
kilocode, goose, cline, qwen, omp, aider, kimi ...) that this server cannot map. `fleet_map`, `fleet_status`
and `observe_endpoints` all call `loadFleet()`, so fixing it there fixes all three.

## What to build

1. New file `src/lanes.mjs` exporting `loadLanes({ root, env = process.env })` and returning
   `{ source: string, lanes: Lane[] }` where `Lane` is the existing shape the server already uses:
   `{ lane, cli, model, role, ... }` (read `fleet.json` and the call sites in `server.mjs` that use
   `l.lane`, `l.cli`, `l.model`, `l.observe`, `l.wt`, `l.delivery` to see which fields matter; do not rename any).
2. Source precedence:
   - If `env.FLEET_GEO_LANES_FILE` is set and the file parses: it is an agent2mind-style fleet file
     (`{ lanes: [{ agent, model, lane, enabled?, flags? }, ...] }`, see `docs/agents/fleet.json` in this repo for
     a real one). Map each entry with `enabled !== false` to
     `{ lane: agent, cli: agent, model, role: entry.lane, source: "agent2mind" }`. Skip disabled entries.
     For `observe`, copy it from the entry in `root/fleet.json` whose `cli` equals the agent id (so
     `observe_endpoints` keeps working for codex, grok, ...); agents with no match get no `observe` (the server already returns
     `NO_OBSERVE_COMMAND` for that, see `src/observe.mjs` line ~333). Returns `source: "agent2mind:<path>"`.
   - Otherwise, or if the file is missing / invalid JSON / has no `lanes` array: read `root/fleet.json` exactly as
     today and return `source: "fleet.json"`. When the env var was set but unusable, return
     `source: "fleet.json (fallback: <reason>)"` and do not throw.
3. In `server.mjs` change `loadFleet` to `() => { const r = loadLanes({ root: ROOT }); return { ...baseFleetObject, lanes: r.lanes, lanesSource: r.source }; }`
   so that every existing caller keeps getting an object with a `lanes` array. Keep the file synchronous.
4. In `toolFleetMap` (line ~812) add `lanesSource: fleet.lanesSource` to the returned payload, next to `generatedAt`.
5. Add `test/fixtures/agent2mind-fleet.json` with three entries: `codex` (enabled), `copilot` (enabled, model
   `mai-code-2`), `qwen` (`"enabled": false`).
6. Add `test/lanes.test.mjs` (plain `node` script, same style as `test/geofeed.test.mjs`: print `ok ...` lines and a
   summary, exit 1 on any failure) with these checks:
   - default: no env -> `source === "fleet.json"` and 10 lanes, first lane id `W1`.
   - with `FLEET_GEO_LANES_FILE` pointing at the fixture: exactly 2 lanes, ids `codex` and `copilot`
     (`qwen` skipped), `lane === cli === agent id`, copilot model `mai-code-2`, `source` starts with `agent2mind:`.
   - `codex` keeps an `observe.argv` copied from `fleet.json`; `copilot` has no `observe`.
   - missing file path -> falls back to `fleet.json`, `source` contains `fallback`, no throw.
   - invalid JSON file -> same fallback behaviour (write it to a temp dir with `os.tmpdir()`).
7. In `package.json`: add `"test:lanes": "node test/lanes.test.mjs"` and append `&& node test/lanes.test.mjs` to the end of `test`.

## Do not

Change tool names, tool schemas, `fleet.json`, the `observations/` files, or any file outside `Files:`.
No new dependencies (the package has zero runtime deps). No network calls in the new test.

## How to verify

```bash
npm test
```

Expected: every suite passes, including `lanes: 5 passed, 0 failed` (or more checks if you split them).
