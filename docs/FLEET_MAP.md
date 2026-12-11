# Fleet map feed contract

Schema version 1 is the file and structured-payload contract for the `fleet_map` tool. It is a
snapshot of the current fleet, with EDGE and ORIGIN evidence kept in separate layers. Consumers must
not infer an inference origin from an EDGE pin.

## Producing a feed file

```sh
node server.mjs --feed-out <path> --args '{"probe_edge":false,"use_observations":true}'
```

The file contains the bare `fleet_map` payload (not the `{ isError, payload }` wrapper used by
`--tool`). It is written as two-space-indented JSON with a trailing newline and atomically renamed
into place.

## Top-level fields

| Field | Type | Meaning |
|---|---|---|
| `schemaVersion` | integer | Contract version. Version 1 requires the value `1`. |
| `generatedAt` | string | Parseable timestamp for snapshot creation. |
| `lanesSource` | string | Source description for the lane configuration. |
| `runtime` | object | Runtime/native connection-inspection status from `nativeStatus()`. |
| `layers` | object | Map-ready `edge`, `origin`, and `unresolved` arrays. |
| `lanes` | array | One lane card per selected fleet lane. |
| `summary` | object | Counts for lanes and each layer. |
| `note` | string | Human-readable reminder that EDGE and ORIGIN are separate. |

`layers.edge.length`, `layers.origin.length`, and `layers.unresolved.length` must match
`summary.edgePins`, `summary.originPins`, and `summary.unresolvedOrigin`, respectively.
`summary.totalLanes` must match `lanes.length`. When present, `summary.staleLanes` must equal the
number of lane cards whose `stale` value is `true`.

## Evidence freshness

`fleet_map` accepts an optional `stale_after_hours` number. It defaults to `168` hours (seven days).
Each lane card and every EDGE pin, ORIGIN pin, and unresolved item for that lane carries the same:

| Field | Type | Meaning |
|---|---|---|
| `observedAt` | parseable date string or `null` | When the evidence was observed. A live edge probe uses the snapshot's `generatedAt`; otherwise this is the saved observation's `startedAt`, or `null` when no observation exists. |
| `stale` | boolean | `true` when `observedAt` is missing or older than `stale_after_hours`; otherwise `false`. |

`summary.staleLanes` counts stale lane cards. Consumers should **dim stale pins rather than hide
them**, preserving the evidence while making its age visible.

## Layer items

### EDGE pin

An EDGE pin identifies a measured or observed TLS/network edge, never where model weights execute.
Produced fields are:

| Field | Type / values | Meaning |
|---|---|---|
| `lane` | string | Fleet lane identifier. |
| `cli` | string | CLI name. |
| `model` | string | Model configured for the lane. |
| `host` | string or `null` | Endpoint whose edge was located. |
| `vendor` | string or `null` | Edge-header vendor, when live probing supplied it. |
| `iata` | string | Airport/IATA code, when live probing supplied it. |
| `place` | string or `null` | Human-readable edge location. |
| `country` | string or `null` | Edge country. |
| `lat` | number | Latitude in `[-90, 90]`. |
| `lon` | number | Longitude in `[-180, 180]`. |
| `edgeTcpRttMs` | number or `null` | TCP timing from the edge probe, when available. |
| `httpRttMs` | number or `null` | HTTP timing from the edge probe, when available. |
| `backendDeltaMs` | number or `null` | Edge-to-backend timing delta, when available. |
| `plane` | `"EDGE"` | Plane discriminator. |
| `precision` | string | Precision of the supplied coordinates. |
| `source` | string or `null` | Evidence source for the pin. |
| `observedAt` | parseable date string or `null` | Observation timestamp for this lane's evidence. |
| `stale` | boolean | Whether the lane evidence is older than the requested freshness threshold. |

Fields that exist only on live-probe pins (`vendor`, `iata`, and timing fields) may be absent when
the pin came from classification of network evidence.

### ORIGIN pin

An ORIGIN pin is created only when classification has non-OPEN origin evidence. Produced fields are:

| Field | Type / values | Meaning |
|---|---|---|
| `lane` | string | Fleet lane identifier. |
| `cli` | string | CLI name. |
| `model` | string | Model configured for the lane. |
| `publisher` | string or `null` | Model publisher. |
| `host` | string or `null` | Endpoint used for classification. |
| `lat` | number | Latitude in `[-90, 90]`. |
| `lon` | number | Longitude in `[-180, 180]`. |
| `place` | string or `null` | Human-readable inferred location. |
| `country` | string or `null` | Inference-origin country. |
| `region` | string or `null` | Cloud or geographic region. |
| `plane` | `"ORIGIN"` | Plane discriminator. |
| `precision` | string | `facility`, `city`, `region`, `country`, or another classifier precision. |
| `confidence` | string | `ANCHORED`, `CORROBORATED`, or `INDICATED`; never `OPEN`. |
| `source` | string or `null` | Strongest origin evidence source. |
| `basis` | string or `null` | Evidence basis selected by `src/classify.mjs`. |
| `quote` | string | Provider excerpt; present only for a documented origin fact. |
| `verifiedAt` | string | Verification date; present with `quote`. |
| `observedAt` | parseable date string or `null` | Observation timestamp for this lane's evidence. |
| `stale` | boolean | Whether the lane evidence is older than the requested freshness threshold. |

### Unresolved item

There is one unresolved item per lane with no ORIGIN pin. Fields are `lane`, `cli`, `model`,
`publisher`, `observedHost`, `catalogHost`, `edgeOperator`, `confidence`, `backendDeltaMs`,
`impliedBackendMaxDistanceKm`, and `nextProbe`. `lane` and `confidence` are strings; other values may
be `null` when the corresponding evidence is unavailable. `nextProbe` is a suggested evidence step.
Each item also carries `observedAt` (a parseable date string or `null`) and `stale` (a boolean).

### Lane card

Each `lanes` item contains:

| Field | Meaning |
|---|---|
| `lane`, `cli`, `model`, `publisher` | Lane identity and publisher. |
| `control` | Object with `observedHost`, `catalogHost`, `verdict`, and `observedAt`. |
| `confidence` | Overall origin confidence. |
| `observedAt` | Parseable date string or `null` for the lane's evidence timestamp. |
| `stale` | Boolean freshness state for the lane's evidence. |
| `precision` | Overall origin precision. |
| `edgePin` | The same EDGE pin for this lane, or `null`. |
| `originPin` | The same ORIGIN pin for this lane, or `null`. |
| `timing` | Live edge timing object, or `null`. |
| `originHints` | Live probe origin hints, or `null`. |

## Planes and confidence

The four planes are `CONTROL`, `EDGE`, `ORIGIN`, and `LEGAL`. They have different meanings and must
never be merged:

- `CONTROL` is the base URL or endpoint the CLI actually calls.
- `EDGE` is where TLS terminates, usually near the caller.
- `ORIGIN` is where model weights execute and the prompt is processed.
- `LEGAL` is the contracting or data-residency entity and its documentary commitments.

The confidence ladder, highest first, is `ANCHORED > CORROBORATED > INDICATED > OPEN`.
`ANCHORED` has provider or encoded-region support, `CORROBORATED` has at least two independent
sources, `INDICATED` has one source, and `OPEN` has no defensible origin evidence.

## Compatibility

Adding keys is backward compatible and keeps `schemaVersion`. Removing, renaming, or re-typing a key
requires a `schemaVersion` bump. Consumers must ignore unknown keys in objects and arrays.
