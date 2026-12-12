#!/usr/bin/env node
// fleet-geo MCP server - stdio transport, zero dependencies.
//
// Tools return EVIDENCE plus a confidence state. They never invent a street address:
// "exact" means the precision field, backed by the evidence rows in the same answer.
import readline from 'node:readline';
import path from 'node:path';
import { readFileSync } from 'node:fs';
import { loadLanes } from './src/lanes.mjs';
import { fileURLToPath } from 'node:url';

import { resolveHost } from './src/doh.mjs';
import { asnForIp, certSubdomains, cloudRangeFor, loadCloudRanges, peeringdbFor, probeEdgeHeaders, rdapFor, runMeasurement } from './src/sources.mjs';
import { analyzeLatency, assemble } from './src/classify.mjs';
import { isEntitled, loadCatalog, loadConfig, matchProvider, providerOwnsHost, recordFact, staleness } from './src/catalog.mjs';
import { EDGE_ASNS, coordsFor, parseAddress } from './src/geo.mjs';
import { extractRdapScopes, lookupGeofeed } from './src/geofeed.mjs';
import { ConnectionMib } from './src/tcpip.mjs';
import { nativeStatus } from './src/native.mjs';
import { descendants, laneCommand, observeLane, processTable, socketSnapshot } from './src/observe.mjs';
import { FLEET_MAP_SCHEMA_VERSION, writeFeedFile } from './src/feed.mjs';
import { isLocalHost, loadLocalLocations } from './src/local.mjs';
import { mkdirSync, readdirSync, writeFileSync } from 'node:fs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const SERVER = { name: 'fleet-geo', version: '1.2.0' };
const PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05'];

/** The fleet definition is data, not prose: adding a lane is a one-line edit. */
const loadFleet = () => {
  const baseFleetObject = JSON.parse(readFileSync(path.join(ROOT, 'fleet.json'), 'utf8'));
  const lanes = loadLanes({ root: ROOT });
  return { ...baseFleetObject, lanes: lanes.lanes, lanesSource: lanes.source };
};

/* ------------------------------------------------------------------ helpers -- */

const hostOf = (s) => {
  try {
    return new URL(/^https?:\/\//i.test(s) ? s : `https://${s}`).hostname;
  } catch {
    return String(s);
  }
};

async function factsForIp(ip) {
  const parsed = parseAddress(ip);
  const normIp = parsed?.normalized ?? String(ip).trim();
  const [asn, cloud] = await Promise.all([asnForIp(normIp).catch(() => null), cloudRangeFor(normIp).catch(() => null)]);
  const rdap = asn?.registry ? await rdapFor(normIp, asn.registry).catch(() => null) : null;
  const geofeed = rdap?.geofeedUrl
    ? await lookupGeofeed(normIp, { feedUrl: rdap.geofeedUrl, scopes: extractRdapScopes(rdap) }).catch(() => null)
    : null;
  return { ip: normIp, family: parsed?.family ?? null, asn, cloud, rdap, geofeed, edge: Boolean(asn && EDGE_ASNS[asn.asn]) };
}

const chainCache = new Map();
const CHAIN_TTL = 10 * 60_000;

/** Select a balanced dual-stack slice (both A and AAAA) up to maxIps. */
function selectDualStackIps(addresses, maxIps) {
  const v4 = addresses.filter((a) => a.type === 'A');
  const v6 = addresses.filter((a) => a.type === 'AAAA');
  const out = [];
  for (let i = 0; out.length < maxIps && (i < v4.length || i < v6.length); i++) {
    if (i < v4.length && out.length < maxIps) out.push(v4[i]);
    if (i < v6.length && out.length < maxIps) out.push(v6[i]);
  }
  return out;
}

async function gatherChain(host, { maxIps = 4 } = {}) {
  const key = `${host}|${maxIps}`;
  const hit = chainCache.get(key);
  if (hit && Date.now() - hit.at < CHAIN_TTL) return hit.val;

  const chain = await resolveHost(host);
  const ips = selectDualStackIps(chain.addresses, maxIps);
  const ipFacts = [];
  for (const a of ips) ipFacts.push(await factsForIp(a.ip));

  const val = { chain, ipFacts };
  chainCache.set(key, { val, at: Date.now() });
  return val;
}

const RULES = `Precedence (highest first)
  1. provider documentation (recorded with record_fact, with URL + verbatim quote) / region encoded in the endpoint hostname
  2. the cloud's own published prefix metadata (AWS ip-ranges.json, gstatic cloud.json)
  3. PeeringDB facility for the serving ASN
  4. RDAP / ASN registration
  5. commercial geoIP databases
  6. latency inference

Planes - never merged
  CONTROL  the base URL the CLI actually calls (may be a router, not the model author)
  EDGE     where TLS terminates. Nearest to the caller. Not the model.
  ORIGIN   where weights execute and the prompt is processed. This is the answer.
  LOCAL    a user-configured position for a model running on this machine or LAN. Never inferred.
  LEGAL    contracting entity, subprocessor list, residency commitment. What a DPO accepts.

Confidence
  ANCHORED      provider-documented (record_fact with a source), or the region is encoded in the endpoint hostname
  CORROBORATED  >=2 independent network sources agree
  INDICATED     one source only
  OPEN          no defensible evidence; the card names the probe that would settle it

Falsifier
  Fiber is ~200,000 km/s, so a round trip costs ~1 ms per 100 km. A measured RTT well
  below the floor for a claimed origin proves that claim wrong. Run it before believing
  any long-distance claim.

Growing the catalog
  Network evidence stops at the CDN edge for most APIs. The way to ANCHORED is
  documentation: read the provider's own page, then record_fact with source_url and a
  verbatim quote. Facts carry verification dates and the tool flags stale ones.`;

/* -------------------------------------------------------------------- tools -- */

const TOOLS = [
  {
    name: 'locate_model',
    title: 'Locate a model',
    description:
      'Resolve where a model\'s inference physically runs. Accepts a model id, a fleet lane/CLI name, or an explicit base_url. Returns a four-plane location card (control/edge/origin/legal), the serving chain, evidence rows with sources, a confidence state, contradictions, and the next probe that would tighten the answer. Re-derives everything from live DNS, ASN, cloud prefix tables and PeeringDB, so it tracks provider changes without redeploying.',
    inputSchema: {
      type: 'object',
      properties: {
        model: { type: 'string', description: 'Model id, e.g. "deepseek-flash-4.1-107" or "gpt-6.1 sol".' },
        lane: { type: 'string', description: 'Fleet lane or CLI name, e.g. "dsh", "codex", "grok".' },
        base_url: { type: 'string', description: 'The base URL the CLI is actually configured to call. Overrides the catalog default.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'fleet_status',
    title: 'Whole-fleet location sweep',
    description:
      'Run locate_model across every catalog provider that has a known API host and return one summary table: publisher, serving entity, edge operator, country/region, precision and confidence per lane. The one call to re-run whenever the fleet or a provider changes.',
    inputSchema: {
      type: 'object',
      properties: {
        lanes: { type: 'array', items: { type: 'string' }, description: 'Optional filter: lane/CLI names or provider keys.' },
        limit: { type: 'integer', minimum: 1, maximum: 20, description: 'Max providers to sweep (default 10).' },
        deep: { type: 'boolean', description: 'Include PeeringDB facility lookups (slower, more evidence).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'trace_endpoint',
    title: 'Trace an endpoint',
    description:
      'Resolve one hostname into a serving chain: CNAME hops, addresses, ASN and org, registry RDAP, and the published cloud region of each address. Flags CDN/anycast addresses so an edge PoP is never mistaken for an origin.',
    inputSchema: {
      type: 'object',
      properties: {
        host: { type: 'string', description: 'Hostname or URL, e.g. "api.deepseek.com".' },
        max_ips: { type: 'integer', minimum: 1, maximum: 6, description: 'How many addresses to enrich (default 3).' },
      },
      required: ['host'],
      additionalProperties: false,
    },
  },
  {
    name: 'lookup_prefix',
    title: 'Look up an IP',
    description:
      'Identify a single IPv4 or IPv6 address: ASN and org (Team Cymru origin/origin6), the cloud\'s own published IPv4/IPv6 region for the prefix, RDAP registration, and PeeringDB facilities. The published cloud region outranks any geoIP database.',
    inputSchema: {
      type: 'object',
      properties: {
        ip: { type: 'string', description: 'IPv4 or IPv6 address.' },
        include_facilities: { type: 'boolean', description: 'Include PeeringDB facilities (default true).' },
      },
      required: ['ip'],
      additionalProperties: false,
    },
  },
  {
    name: 'find_regional_endpoints',
    title: 'Find regional endpoints',
    description:
      'Search certificate transparency logs (RFC 6962) for subdomains of a domain and surface ones that look regional (-eu, -jp, -sg, -cn, origin-, direct- ...). Pass resolve:true to passively resolve top leads via DoH + AWS/GCP prefix tables + RFC 8805 geofeeds to spot non-CDN regional endpoints.',
    inputSchema: {
      type: 'object',
      properties: {
        domain: { type: 'string', description: 'Apex domain, e.g. "openai.com".' },
        limit: { type: 'integer', minimum: 10, maximum: 500, description: 'Max names to return (default 200).' },
        resolve: { type: 'boolean', description: 'Passively resolve top regional/direct leads via DoH and cloud/geofeed tables (default false).' },
        max_resolve: { type: 'integer', minimum: 1, maximum: 12, description: 'Max leads to resolve when resolve:true (default 6).' },
      },
      required: ['domain'],
      additionalProperties: false,
    },
  },
  {
    name: 'probe_latency',
    title: 'Probe latency and test the RTT floor',
    description:
      'Measure a host from distributed vantage points and test the physical RTT floor. Returns per-probe implied maximum distance, an anycast verdict, and a FALSIFIED verdict when a measurement is impossible for the claimed origin.',
    inputSchema: {
      type: 'object',
      properties: {
        host: { type: 'string', description: 'Hostname or IP to ping.' },
        expected_region: { type: 'string', description: 'Claimed cloud region, e.g. "ap-southeast-1".' },
        expected_country: { type: 'string', description: 'Claimed ISO country code, e.g. "CN".' },
        limit: { type: 'integer', minimum: 2, maximum: 20, description: 'Probe count (default 6).' },
        measurement_type: { type: 'string', enum: ['ping', 'traceroute'], description: 'Default ping.' },
      },
      required: ['host'],
      additionalProperties: false,
    },
  },
  {
    name: 'inspect_edge',
    title: 'Inspect edge headers',
    description:
      'Read response headers from an ENTITLED endpoint only (config.json allowlist) and report the TLS-terminating PoP. Explicitly an edge-plane fact: it never establishes where inference ran.',
    inputSchema: {
      type: 'object',
      properties: { url: { type: 'string', description: 'URL of an endpoint the fleet is entitled to call.' } },
      required: ['url'],
      additionalProperties: false,
    },
  },
  {
    name: 'record_fact',
    title: 'Record a documented fact',
    description:
      'Add a provider residency or facility fact to the catalog, citing a source URL and a verbatim quote. This is how the catalog learns: a verified fact becomes a tier-A anchor and lifts the matching card to ANCHORED. Pass publisher + match[] to add a provider that is not in the catalog yet.',
    inputSchema: {
      type: 'object',
      properties: {
        provider: { type: 'string', description: 'Catalog key, e.g. "deepseek".' },
        kind: { type: 'string', enum: ['residency', 'facility'], description: 'What kind of fact this is.' },
        region: { type: 'string', description: 'residency: region or country name, e.g. "us-east-1" or "CN".' },
        country: { type: 'string', description: '2-letter ISO country code, if known.' },
        name: { type: 'string', description: 'facility: site name, e.g. "Colossus".' },
        city: { type: 'string', description: 'facility: city.' },
        source_url: { type: 'string', description: 'URL of the provider page or filing that states this.' },
        quote: { type: 'string', description: 'Verbatim excerpt from that page supporting the fact (>=12 chars).' },
        verified_at: { type: 'string', description: 'ISO date you read it (default: today).' },
        publisher: { type: 'string', description: 'New provider only: the model publisher.' },
        match: { type: 'array', items: { type: 'string' }, description: 'New provider only: model-id regexes.' },
        api_hosts: { type: 'array', items: { type: 'string' }, description: 'New provider only: API hostnames.' },
      },
      required: ['provider', 'kind', 'source_url', 'quote'],
      additionalProperties: false,
    },
  },
  {
    name: 'observe_endpoints',
    title: 'Observe which hosts a lane really calls',
    description:
      'Run a lane\'s one-line probe prompt (fleet.json observe.argv) and record every outbound connection: a logging CONNECT proxy (every OS), the OS socket table for the process tree (ss / lsof / netstat), and on Linux strace for TLS SNI and DNS names. Nothing is decrypted. Settles the CONTROL plane only - observed hosts end at the TLS edge, never the inference origin. Spends one model call per lane, so it only runs with run:true; without it, it returns the commands it would run.',
    inputSchema: {
      type: 'object',
      properties: {
        lane: { type: 'string', description: 'Lane id from fleet.json (e.g. "W7"), or "all".' },
        run: { type: 'boolean', description: 'true to execute (spends one model call per lane). Default false: plan only.' },
        relocate: { type: 'boolean', description: 'true to re-classify the IPs of the latest saved run per lane without running any CLI (no model calls).' },
        timeout_s: { type: 'integer', minimum: 10, maximum: 600, description: 'Per-lane timeout (default 120).' },
        locate: { type: 'boolean', description: 'Also run locate_model on each observed host (default true).' },
      },
      required: ['lane'],
      additionalProperties: false,
    },
  },
  {
    name: 'inspect_connections',
    title: 'Inspect live TCP/UDP connection MIB',
    description:
      'Snapshot this host\'s live dual-stack TCP (all RFC 1792/793 states: SYN-SENT..TIME-WAIT) and UDP sockets into an RFC 1792-modeled four-table MIB (tcpConnTable, tcpUnspecConnTable, tcpListeners, udpTable, udpUnspecTable), optionally filtered by PID (including descendants) or process name. Geolocates remote IPv4 and IPv6 endpoints via ASN and published cloud prefix tables without spending a model call.',
    inputSchema: {
      type: 'object',
      properties: {
        pid: { type: 'integer', minimum: 1, description: 'Filter to a PID and its descendant process tree.' },
        process: { type: 'string', description: 'Case-insensitive substring filter on process name (Linux/macOS).' },
        protocol: { type: 'string', enum: ['all', 'tcp', 'udp'], description: 'Transport filter (default "all").' },
        family: { type: 'string', enum: ['all', 'ipv4', 'ipv6'], description: 'Address family filter (default "all").' },
        include_listeners: { type: 'boolean', description: 'Include unspecified/bound listener tables (default true).' },
        locate: { type: 'boolean', description: 'Enrich remote IPv4/IPv6 endpoints with ASN and published cloud region (default true).' },
        max_ips: { type: 'integer', minimum: 1, maximum: 50, description: 'Max unique remote IPs to enrich (default 12).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'lookup_geofeed',
    title: 'Look up an IP via RFC 8805 geofeed',
    description:
      'Discover and query a network operator\'s self-published RFC 8805 IP geolocation feed (via RDAP links/remarks per RFC 9092/9632, or an explicit HTTPS feed_url). Enforces RFC 8805 §3.1 HTTPS-only and §3.2 authority verification against the linking RDAP IP block, returning country/region/city and honest map coordinates.',
    inputSchema: {
      type: 'object',
      properties: {
        ip: { type: 'string', description: 'IPv4 or IPv6 address.' },
        feed_url: { type: 'string', description: 'Optional explicit HTTPS RFC 8805 CSV URL (if omitted, discovered from RDAP).' },
      },
      required: ['ip'],
      additionalProperties: false,
    },
  },
  {
    name: 'fleet_map',
    title: 'Build fleet map feed (EDGE + ORIGIN + LOCAL)',
    description:
      'Produce one map-ready JSON feed for visualizers such as agent2mind: combines latest saved observations (CONTROL), entitled inspect_edge PoP headers + RFC 9293 timing (EDGE layer pins with exact IATA lat/lon), locate_model anchors (ORIGIN layer pins, strictly null when OPEN), and user-configured LOCAL positions. Never merges planes.',
    inputSchema: {
      type: 'object',
      properties: {
        lanes: { type: 'array', items: { type: 'string' }, description: 'Optional filter: lane ids (e.g. ["W1","W7","C"]). Defaults to all lanes in fleet.json.' },
        probe_edge: { type: 'boolean', description: 'Probe entitled endpoints via inspect_edge for live EDGE PoP pins + SYN->SYN-ACK RTT vs TTFB (default true).' },
        use_observations: { type: 'boolean', description: 'Use latest saved observations/ per lane for real CLI hosts (default true).' },
        stale_after_hours: { type: 'number', description: 'Age threshold after which evidence is stale (default 168 hours).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'explain_rules',
    title: 'Explain the rules',
    description: 'Return the source precedence, plane definitions, confidence states and the RTT falsifier used by every other tool.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
];

/* ---------------------------------------------------------------- handlers --- */

async function locateCore({ model = null, lane = null, baseUrl: explicitUrl = null, deep = false }) {
  const catalog = loadCatalog();
  // The operator thinks in lane ids ("W7"); resolve one to its CLI and model.
  const fleetLane = lane ? loadFleet().lanes.find((l) => l.lane.toLowerCase() === String(lane).toLowerCase()) : null;
  if (fleetLane) {
    lane = fleetLane.cli;
    model = model ?? fleetLane.model ?? null;
  }
  const explicitHost = explicitUrl ? hostOf(explicitUrl) : null;
  const hostProvider = explicitHost ? matchProvider(catalog, { host: explicitHost }) : null;
  const modelProvider = matchProvider(catalog, { model, lane });
  // Publisher = who made the weights; servingProvider = who operates the actual base_url.
  // When an explicit base_url belongs to a gateway/aggregator (e.g. us.openrouter.ai) or
  // another host outside the model author's own domains, NEVER inherit the model author's
  // direct-API residency (e.g. DeepSeek CN does not apply when routed via us.openrouter.ai).
  const thirdPartyHost = Boolean(explicitHost && !hostProvider && modelProvider && !providerOwnsHost(modelProvider, explicitHost));
  const servingProvider = hostProvider ?? (thirdPartyHost ? null : modelProvider);
  const provider = servingProvider ?? modelProvider;
  const baseUrl = explicitUrl ?? (provider?.apiHosts?.[0] ? `https://${provider.apiHosts[0]}` : null);

  if (!baseUrl) {
    return {
      error: 'NO_ENDPOINT',
      detail: 'No base_url given and the catalog has no default host for this model/lane. Read the CLI config (--help, config file, env vars) and pass base_url.',
      matched_provider: provider ? { key: provider.key, publisher: provider.publisher, matchedBy: provider.matchedBy } : null,
      nextProbes: ['Read the CLI config to find the real base URL, then re-run locate_model with base_url.'],
    };
  }

  const host = hostOf(baseUrl);
  const { chain, ipFacts } = await gatherChain(host);

  const nonEdge = ipFacts.filter((f) => f.asn && !EDGE_ASNS[f.asn.asn]);
  const facilities = deep && nonEdge.length ? await peeringdbFor(nonEdge[0].asn.asn).catch(() => null) : null;
  const servingEntity =
    facilities?.name ??
    nonEdge[0]?.asn?.org ??
    (hostProvider && hostProvider.key !== modelProvider?.key ? hostProvider.publisher : null);

  const card = assemble({
    subject: {
      input: model ?? lane ?? baseUrl,
      model,
      lane,
      baseUrl,
      host,
      publisher: modelProvider?.publisher ?? servingProvider?.publisher ?? null,
      servingEntity,
    },
    chain,
    ipFacts,
    facilities,
    catalogFacts: servingProvider
      ? {
          publisher: servingProvider.publisher,
          legalEntity: servingProvider.legalEntity,
          residency: servingProvider.residency,
          facilityAnchors: servingProvider.facilityAnchors,
        }
      : null,
  });
  if (thirdPartyHost) {
    card.warnings.push(
      `base_url host ${explicitHost} is not a documented host for ${modelProvider.publisher}; the publisher's direct-API residency does not apply to a third-party gateway or router.`,
    );
  }

  card.catalog = {
    matched: servingProvider?.key ?? null,
    matchedBy: servingProvider?.matchedBy ?? null,
    publisherMatched: modelProvider?.key ?? null,
    status: servingProvider?.status ?? null,
    lastReviewed: catalog.lastReviewed,
    stale: servingProvider ? staleness(catalog, servingProvider) : [],
    notes: servingProvider?.notes ?? null,
  };

  return card;
}

const toolLocateModel = (args) => locateCore({ model: args.model ?? null, lane: args.lane ?? null, baseUrl: args.base_url ?? null, deep: true });

async function toolFleetStatus(args) {
  const catalog = loadCatalog();
  const only = args.lanes?.length ? new Set(args.lanes.map((s) => String(s).toLowerCase())) : null;
  const targets = (catalog.providers ?? [])
    .filter((p) => (p.apiHosts ?? []).length > 0)
    .filter((p) => !only || only.has(p.key) || (p.laneClis ?? []).some((c) => only.has(String(c).toLowerCase())))
    .slice(0, args.limit ?? 10);

  const rows = [];
  const fleet = loadFleet();
  for (const p of targets) {
    const card = await locateCore({ lane: p.laneClis?.[0] ?? null, baseUrl: `https://${p.apiHosts[0]}`, deep: Boolean(args.deep) });
    const lanes = fleet.lanes.filter((l) => (p.laneClis ?? []).some((c) => c.toLowerCase() === l.cli.toLowerCase()));
    rows.push({
      provider: p.key,
      publisher: p.publisher,
      lane: p.laneClis?.[0] ?? null,
      lanes: lanes.map((l) => `${l.lane}:${l.cli}`),
      models: lanes.map((l) => l.model),
      host: p.apiHosts[0],
      servingEntity: card.subject?.servingEntity ?? null,
      edge: card.planes?.edge?.operator ?? null,
      country: card.location?.country ?? null,
      region: card.location?.region ?? null,
      precision: card.location?.precision ?? 'unknown',
      confidence: card.confidence ?? 'OPEN',
      why: card.confidenceWhy ?? null,
    });
  }

  const tally = (key) =>
    rows.reduce((acc, r) => {
      const k = r[key] ?? 'unknown';
      acc[k] = (acc[k] ?? 0) + 1;
      return acc;
    }, {});

  return {
    summary: { swept: rows.length, byConfidence: tally('confidence'), byCountry: tally('country'), byEdge: tally('edge') },
    rows,
    interpretation:
      'Each row is independent. A shared CDN edge (Cloudflare, CloudFront) means the ORIGIN is hidden, not that two providers are in the same place. Rows that are OPEN need a documented fact (record_fact) or the provider\'s own regional endpoint.',
  };
}

async function toolTraceEndpoint(args) {
  const host = hostOf(args.host);
  const { chain, ipFacts } = await gatherChain(host, { maxIps: args.max_ips ?? 3 });
  return {
    host,
    chain,
    addresses: ipFacts,
    edgeAddresses: ipFacts.filter((f) => f.edge).map((f) => f.ip),
    originCandidates: ipFacts.filter((f) => !f.edge).map((f) => f.ip),
    interpretation:
      ipFacts.length === 0
        ? 'No addresses resolved.'
        : ipFacts.every((f) => f.edge)
          ? 'Every address belongs to an anycast/CDN network. This hostname reveals the EDGE only: the origin is behind it.'
          : 'At least one address is not a known CDN network; check whether its published cloud region matches the provider\'s documented residency.',
  };
}

async function toolLookupPrefix(args) {
  const facts = await factsForIp(args.ip);
  const facilities = args.include_facilities === false || !facts.asn ? null : await peeringdbFor(facts.asn.asn).catch(() => null);
  return {
    ...facts,
    facilities,
    note: facts.cloud
      ? `Published ${facts.cloud.cloud} prefix ${facts.cloud.prefix} => ${facts.cloud.region} (${facts.cloud.service}). This outranks any geoIP database.`
      : 'No published cloud prefix match: this address is not in a hyperscaler table, so ASN and PeeringDB carry the evidence.',
  };
}

async function toolFindRegionalEndpoints(args) {
  const r = await certSubdomains(args.domain, { limit: args.limit ?? 200 });
  const out = {
    domain: args.domain,
    ...r,
    interpretation: 'Regional-looking subdomains are leads, not anchors. Confirm each by resolving it and matching the published cloud region or RFC 8805 geofeed.',
  };
  if (args.resolve === true && r.regionHints.length) {
    const maxResolve = Math.min(Math.max(args.max_resolve ?? 6, 1), 12);
    const resolvedLeads = [];
    for (const sub of r.regionHints.slice(0, maxResolve)) {
      try {
        const { chain, ipFacts } = await gatherChain(sub, { maxIps: 2 });
        const nonEdge = ipFacts.filter((f) => !f.edge);
        const cloudRegions = [...new Set(nonEdge.map((f) => (f.cloud ? `${f.cloud.cloud}/${f.cloud.region}` : null)).filter(Boolean))];
        const geofeeds = nonEdge.filter((f) => f.geofeed?.matched && !f.geofeed.noGeolocation).map((f) => ({
          ip: f.ip, country: f.geofeed.country, region: f.geofeed.region, city: f.geofeed.city, authorityVerified: f.geofeed.authorityVerified,
        }));
        const firstRegion = nonEdge.find((f) => f.cloud?.region && !/^global$/i.test(f.cloud.region))?.cloud?.region;
        const firstGf = nonEdge.find((f) => f.geofeed?.matched && !f.geofeed.noGeolocation)?.geofeed;
        const pinCoords = firstRegion ? coordsFor({ region: firstRegion }) : firstGf?.coords ?? null;
        resolvedLeads.push({
          host: sub,
          finalHost: chain.finalHost,
          ips: ipFacts.map((f) => ({ ip: f.ip, family: f.family, edge: f.edge, asn: f.asn?.asn ?? null, org: f.asn?.org ?? null })),
          edgeOnly: ipFacts.length > 0 && nonEdge.length === 0,
          cloudRegions,
          geofeeds,
          leadPin: pinCoords ? { lat: pinCoords.lat, lon: pinCoords.lon, place: pinCoords.place ?? firstRegion ?? firstGf?.city ?? null, plane: 'ORIGIN_LEAD', precision: pinCoords.precision ?? 'region' } : null,
        });
      } catch (e) {
        resolvedLeads.push({ host: sub, error: e?.message ?? String(e) });
      }
    }
    out.resolvedLeads = resolvedLeads;
    out.note = 'Resolved sibling subdomains are passive leads only: they show where a provider operates regional endpoints, without proving api.<domain> routes there.';
  }
  return out;
}

async function toolProbeLatency(args) {
  const limit = Math.min(Math.max(args.limit ?? 6, 2), 20);
  const target = args.host.includes('.') && !args.host.includes('/') ? args.host : hostOf(args.host);
  const m = await runMeasurement({ target, type: args.measurement_type ?? 'ping', limit });
  const analysis = analyzeLatency({
    measurements: m.results,
    origin: args.expected_region || args.expected_country ? { region: args.expected_region ?? null, country: args.expected_country ?? null } : null,
  });
  return { host: target, measurementId: m.id, ...analysis };
}

async function toolInspectEdge(args) {
  const host = hostOf(args.url);
  const gate = isEntitled(host);
  if (!gate.allowed) {
    return {
      error: 'NOT_ENTITLED',
      detail: gate.reason,
      nextProbes: ['Passive lookups (trace_endpoint, lookup_prefix) stay available for this host; add it to config.json entitledHosts only if the fleet is contracted to call it.'],
    };
  }
  const r = await probeEdgeHeaders(args.url);
  return { ...r, entitlement: gate.reason };
}

async function ipCard(ip) {
  const f = await factsForIp(ip).catch(() => null);
  if (!f) return { ip, error: 'lookup-failed' };
  if (!f.asn && !f.cloud && !f.geofeed?.matched) {
    return {
      ip: f.ip,
      family: f.family,
      asn: null,
      org: null,
      registeredCountry: null,
      cloudRegion: null,
      geofeed: null,
      pin: null,
      plane: 'UNKNOWN',
      meaning: 'No ASN, cloud-prefix, or RFC 8805 geofeed data; edge or endpoint undetermined.',
    };
  }
  const gf = f.geofeed?.matched && !f.geofeed.noGeolocation ? f.geofeed : null;
  const plane = f.edge ? 'EDGE' : 'ENDPOINT';
  const pinCoords = f.edge
    ? (gf?.coords ?? null)
    : f.cloud?.region && !/^global$/i.test(f.cloud.region)
      ? coordsFor({ region: f.cloud.region })
      : (gf?.coords ?? null);
  const pin = pinCoords
    ? {
        lat: pinCoords.lat,
        lon: pinCoords.lon,
        place: gf?.city ?? pinCoords.place ?? f.cloud?.region ?? gf?.country ?? null,
        country: gf?.country ?? pinCoords.country ?? null,
        plane,
        precision: pinCoords.precision ?? (gf?.city ? 'city' : 'region'),
        source: f.cloud && !f.edge ? f.cloud.source : gf ? `RFC 8805 geofeed (${gf.feedUrl})` : null,
      }
    : null;
  return {
    ip: f.ip,
    family: f.family,
    asn: f.asn?.asn ?? null,
    org: f.asn?.org ?? null,
    registeredCountry: f.asn?.country ?? null,
    cloudRegion: f.cloud ? `${f.cloud.cloud}/${f.cloud.region}` : null,
    geofeed: gf
      ? {
          prefix: gf.prefix,
          country: gf.country,
          region: gf.region,
          city: gf.city,
          authorityVerified: gf.authorityVerified,
          feedUrl: gf.feedUrl,
        }
      : null,
    pin,
    plane,
    meaning: f.edge
      ? 'CDN/anycast address: the TLS edge nearest this machine, not where inference runs.'
      : f.cloud
        ? 'Unicast cloud address in a published region: the endpoint this CLI reached is in that region.'
        : gf
          ? 'Unicast address with operator-published RFC 8805 geofeed location.'
          : 'Unicast address with registration data only: country of registration, not a measured location.',
  };
}

async function toolObserveEndpoints(args) {
  const all = loadFleet().lanes;
  const wanted = String(args.lane ?? '').toLowerCase();
  const lanes = wanted === 'all' ? all : all.filter((l) => l.lane.toLowerCase() === wanted);
  if (!lanes.length) return { error: 'UNKNOWN_LANE', detail: `no lane "${args.lane}" in fleet.json`, lanes: all.map((l) => l.lane) };
  const dir = path.join(ROOT, 'observations');
  if (args.relocate === true) return relocateObservations(dir, lanes, wanted);
  if (args.run !== true) {
    return {
      plan: lanes.map((l) => ({ lane: l.lane, cli: l.cli, command: laneCommand(l)?.argv.join(' ') ?? null, fixture: l.observe?.fixture ?? null })),
      note: 'Plan only. Pass run:true to execute; each lane spends one model call. relocate:true re-classifies the IPs of the latest saved run without running any CLI.',
    };
  }
  const results = [];
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${new Date().toISOString().replace(/[:.]/g, '-')}-${wanted}.json`);
  const save = () => writeFileSync(file, `${JSON.stringify({ observedAt: new Date().toISOString(), platform: process.platform, results }, null, 2)}\n`);
  for (const lane of lanes) {
    process.stderr.write(`observe ${lane.lane} (${lane.cli}) ...\n`);
    const r = await observeLane(lane, { timeoutMs: (args.timeout_s ?? 120) * 1000 });
    process.stderr.write(`observe ${lane.lane} done: ${r.verdict ?? r.error} exit=${r.exitCode} timedOut=${r.timedOut}\n`);
    if (args.locate !== false) await classifyObservation(r);
    results.push(r);
    save();
  }
  return { results, savedTo: file };
}

const EDGE_POP_PROBES_PER_LANE = 3;

/**
 * Label every recorded destination IP (EDGE / ENDPOINT / UNKNOWN) and locate each host.
 * For edge hosts it also reads the PoP the CDN reports (cf-ray, x-amz-cf-pop, ...): one
 * credential-free request to a host this lane's CLI was observed calling, so it stays inside
 * what the fleet already does. A measured PoP fills mapPins.edge when no geofeed pin exists.
 */
async function classifyObservation(r) {
  let popProbes = 0;
  for (const h of r.hosts ?? []) {
    h.ipLocations = await Promise.all((h.ips ?? []).slice(0, 4).map(ipCard));
    const card = await locateCore({ baseUrl: `https://${h.host}`, deep: false }).catch((e) => ({ error: e.message }));
    const mapPins = { edge: card.mapPins?.edge ?? null, origin: card.mapPins?.origin ?? null };
    const isEdge = h.ipLocations.some((l) => l.plane === 'EDGE');
    if (isEdge && !mapPins.edge && h.port === 443 && popProbes < EDGE_POP_PROBES_PER_LANE) {
      popProbes++;
      const probe = await probeEdgeHeaders(`https://${h.host}/`).catch(() => null);
      if (probe?.edgePin) mapPins.edge = { ...probe.edgePin, measuredAt: new Date().toISOString() };
      if (probe?.edge?.pop) h.edgePop = { pop: probe.edge.pop, vendor: probe.edge.vendor, city: probe.edge.popCity, header: probe.edge.header };
    }
    h.locate = {
      confidence: card.confidence ?? null,
      edge: card.planes?.edge?.operator ?? null,
      origin: card.planes?.origin ?? null,
      location: card.location ?? null,
      mapPins,
      error: card.error ?? null,
    };
  }
  for (const u of r.unnamedConnections ?? []) Object.assign(u, await ipCard(u.ip));
  // A followed gateway's pooled keep-alives may carry this run's request too: label them.
  for (const g of r.gateways ?? []) for (const c of g.preexisting ?? []) Object.assign(c, await ipCard(c.ip));
  return r;
}

/**
 * Re-classify the newest saved run of each lane without running any CLI (no model calls).
 * The original observation is kept; a new file carries the same startedAt plus relocatedAt.
 */
async function relocateObservations(dir, lanes, wanted) {
  const latest = new Map();
  let files = [];
  try { files = readdirSync(dir).filter((f) => f.endsWith('.json')).sort(); } catch { /* none yet */ }
  for (const f of files) {
    let data;
    try { data = JSON.parse(readFileSync(path.join(dir, f), 'utf8')); } catch { continue; }
    for (const r of data.results ?? []) {
      if (!r?.lane || r.error) continue;
      const prev = latest.get(r.lane);
      if (!prev || String(prev.startedAt) <= String(r.startedAt)) latest.set(r.lane, r);
    }
  }
  const results = [];
  for (const lane of lanes) {
    const r = latest.get(lane.lane);
    if (!r) { results.push({ lane: lane.lane, cli: lane.cli, error: 'NO_SAVED_RUN', detail: 'run observe_endpoints with run:true first' }); continue; }
    process.stderr.write(`relocate ${lane.lane} (${lane.cli}) ...\n`);
    results.push({ ...(await classifyObservation(structuredClone(r))), relocatedAt: new Date().toISOString() });
  }
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${new Date().toISOString().replace(/[:.]/g, '-')}-${wanted}-relocated.json`);
  writeFileSync(file, `${JSON.stringify({ observedAt: new Date().toISOString(), platform: process.platform, relocated: true, results: results.filter((x) => !x.error) }, null, 2)}\n`);
  return { results, savedTo: file };
}

async function toolInspectConnections(args) {
  const platform = process.platform;
  const proto = args.protocol ?? 'all';
  const fam = args.family ?? 'all';
  const procFilter = args.process ? String(args.process).toLowerCase() : null;

  let conns = await socketSnapshot(platform);
  if (args.pid) {
    const table = await processTable(platform);
    const tree = descendants(table, Number(args.pid));
    conns = conns.filter((c) => c.pid != null && tree.has(c.pid));
  }
  if (procFilter) conns = conns.filter((c) => String(c.process ?? '').toLowerCase().includes(procFilter));
  if (proto !== 'all') conns = conns.filter((c) => c.protocol === proto);
  if (fam !== 'all') conns = conns.filter((c) => c.family === fam);

  const mib = new ConnectionMib();
  mib.ingest(conns, { now: new Date().toISOString() });
  const snap = mib.snapshot();
  const remoteEndpoints = mib.remoteEndpoints({ includeLoopback: false });

  if (args.locate !== false && remoteEndpoints.length) {
    const maxIps = Math.min(Math.max(args.max_ips ?? 12, 1), 50);
    const uniqueIps = [...new Set(remoteEndpoints.map((e) => e.ip))].slice(0, maxIps);
    const located = new Map(await Promise.all(uniqueIps.map(async (ip) => [ip, await ipCard(ip)])));
    for (const ep of remoteEndpoints) {
      if (located.has(ep.ip)) ep.location = located.get(ep.ip);
    }
  }

  const out = {
    observedAt: new Date().toISOString(),
    platform,
    runtime: nativeStatus(),
    rfc: snap.rfc,
    plane: 'CONTROL',
    summary: snap.summary,
    remoteEndpoints,
    tcpConnTable: snap.tcpConnTable,
    udpTable: snap.udpTable,
    note: 'Live OS socket snapshot modelled on RFC 1792. Remote endpoints show the CONTROL/EDGE plane; published cloud prefix regions outrank registration data, and CDN edges are never inference origins.',
  };
  if (args.include_listeners !== false) {
    out.tcpUnspecConnTable = snap.tcpUnspecConnTable;
    out.tcpListeners = snap.tcpListeners;
    out.udpUnspecTable = snap.udpUnspecTable;
  }
  return out;
}

async function toolLookupGeofeed(args) {
  const parsed = parseAddress(args.ip);
  const ip = parsed?.normalized ?? String(args.ip ?? '').trim();
  const asn = await asnForIp(ip).catch(() => null);
  const rdap = asn?.registry ? await rdapFor(ip, asn.registry).catch(() => null) : null;
  const feedUrl = args.feed_url ?? rdap?.geofeedUrl ?? null;
  const edge = Boolean(asn && EDGE_ASNS[asn.asn]);

  if (!feedUrl) {
    return {
      ip,
      family: parsed?.family ?? null,
      asn,
      edge,
      geofeedUrl: null,
      matched: false,
      note: 'No RFC 8805 geofeed URL advertised in this IP\'s RDAP record. Pass feed_url explicitly to query a known HTTPS geofeed.',
    };
  }

  const scopes = rdap && !args.feed_url ? extractRdapScopes(rdap) : null;
  const result = await lookupGeofeed(ip, { feedUrl, scopes });
  return {
    ip,
    family: parsed?.family ?? null,
    asn,
    edge,
    plane: edge ? 'EDGE' : 'ENDPOINT',
    ...result,
    mapPin: result?.matched && !result.noGeolocation && result.coords
      ? {
          lat: result.coords.lat,
          lon: result.coords.lon,
          place: result.city ?? result.coords.place ?? result.country,
          country: result.country ?? result.coords.country ?? null,
          plane: edge ? 'EDGE' : 'ORIGIN',
          precision: result.coords.precision ?? (result.city ? 'city' : 'country'),
          source: `RFC 8805 geofeed (${feedUrl})`,
        }
      : null,
  };
}

/** Load the newest saved observation per lane from observations/. */
function loadLatestObservations(dir) {
  const latest = new Map();
  let files = [];
  try { files = readdirSync(dir).filter((f) => f.endsWith('.json')).sort(); } catch { /* none */ }
  for (const f of files) {
    let data;
    try { data = JSON.parse(readFileSync(path.join(dir, f), 'utf8')); } catch { continue; }
    for (const r of data.results ?? []) {
      if (!r?.lane || r.error) continue;
      const prev = latest.get(r.lane);
      if (!prev || String(prev.startedAt) <= String(r.startedAt)) latest.set(r.lane, r);
    }
  }
  return latest;
}

async function toolFleetMap(args) {
  const generatedAt = new Date().toISOString();
  const staleAfterHours = args.stale_after_hours ?? 168;
  const fleet = loadFleet();
  const catalog = loadCatalog();
  const localLocations = loadLocalLocations({ root: ROOT });
  const only = args.lanes?.length ? new Set(args.lanes.map((s) => String(s).toLowerCase())) : null;
  const lanes = fleet.lanes.filter((l) => !only || only.has(l.lane.toLowerCase()) || only.has(l.cli.toLowerCase()));
  const latestObs = args.use_observations !== false ? loadLatestObservations(path.join(ROOT, 'observations')) : new Map();

  const edgeLayer = [];
  const originLayer = [];
  const localLayer = [];
  const unresolvedLayer = [];
  const laneCards = [];
  const edgeCache = new Map();

  const probeIfEntitled = async (host) => {
    if (!host || args.probe_edge === false) return null;
    if (edgeCache.has(host)) return edgeCache.get(host);
    const gate = isEntitled(host);
    if (!gate.allowed) {
      const val = { entitled: false, reason: gate.reason };
      edgeCache.set(host, val);
      return val;
    }
    const val = await probeEdgeHeaders(`https://${host}`).then((r) => ({ entitled: true, ...r })).catch((e) => ({ entitled: true, error: e.message }));
    edgeCache.set(host, val);
    return val;
  };

  for (const l of lanes) {
    const obs = latestObs.get(l.lane) ?? null;
    const provider = matchProvider(catalog, { model: l.model, lane: l.cli });
    const observedHost = obs?.hosts?.[0]?.host ?? null;
    const catalogHost = provider?.apiHosts?.[0] ?? null;
    const primaryHost = observedHost ?? catalogHost ?? null;
    const local = isLocalHost(primaryHost);

    const card = local
      ? { error: 'LOCAL_HOST', confidence: 'OPEN' }
      : primaryHost
      ? await locateCore({ lane: l.lane, model: l.model, baseUrl: `https://${primaryHost}`, deep: false }).catch((e) => ({ error: e.message }))
      : { error: 'NO_ENDPOINT', confidence: 'OPEN' };

    // Probe the observed host if entitled; otherwise check the provider's entitled API host (labeled clearly).
    let edgeProbe = local ? null : await probeIfEntitled(primaryHost);
    let edgeProbeHost = primaryHost;
    if (!local && (!edgeProbe || !edgeProbe.entitled) && catalogHost && catalogHost !== primaryHost) {
      const catProbe = await probeIfEntitled(catalogHost);
      if (catProbe?.entitled) {
        edgeProbe = catProbe;
        edgeProbeHost = catalogHost;
      }
    }

    const observedAt = local || edgeProbe?.edgePin ? generatedAt : (obs?.startedAt ?? null);
    const stale = local
      ? false
      : observedAt === null || Date.parse(observedAt) < Date.now() - staleAfterHours * 60 * 60_000;

    const edgePin = edgeProbe?.edgePin
      ? {
          lane: l.lane,
          cli: l.cli,
          model: l.model,
          host: edgeProbeHost,
          vendor: edgeProbe.edge?.vendor ?? null,
          iata: edgeProbe.edgePin.iata,
          place: edgeProbe.edgePin.place,
          country: edgeProbe.edgePin.country,
          lat: edgeProbe.edgePin.lat,
          lon: edgeProbe.edgePin.lon,
          edgeTcpRttMs: edgeProbe.timing?.edgeTcpRttMs ?? null,
          httpRttMs: edgeProbe.timing?.httpRttMs ?? null,
          backendDeltaMs: edgeProbe.timing?.backendDeltaMs ?? null,
          plane: 'EDGE',
          precision: edgeProbe.edgePin.precision,
          source: edgeProbe.edgePin.source,
          observedAt,
          stale,
        }
      : card.mapPins?.edge
        ? { lane: l.lane, cli: l.cli, model: l.model, host: primaryHost, ...card.mapPins.edge, observedAt, stale }
        : null;

    const originPin = card.mapPins?.origin
      ? {
          lane: l.lane,
          cli: l.cli,
          model: l.model,
          publisher: card.subject?.publisher ?? provider?.publisher ?? null,
          host: primaryHost,
          ...card.mapPins.origin,
          observedAt,
          stale,
        }
      : null;

    const localLocation = local
      ? (Object.hasOwn(localLocations.locations, l.lane) ? localLocations.locations[l.lane] : localLocations.fallback)
      : null;
    const localPin = localLocation
      ? {
          lane: l.lane,
          cli: l.cli,
          model: l.model,
          host: primaryHost,
          plane: 'LOCAL',
          ...localLocation,
          precision: 'user-set',
          basis: 'user-configured',
          observedAt,
          stale: false,
        }
      : null;

    if (!local && edgePin) edgeLayer.push(edgePin);
    if (local && localPin) {
      localLayer.push(localPin);
    } else if (!local && originPin) {
      originLayer.push(originPin);
    } else {
      unresolvedLayer.push({
        lane: l.lane,
        cli: l.cli,
        model: l.model,
        publisher: card.subject?.publisher ?? provider?.publisher ?? null,
        observedHost,
        catalogHost,
        edgeOperator: local ? null : card.planes?.edge?.operator ?? edgeProbe?.edge?.vendor ?? null,
        confidence: local ? 'OPEN' : card.confidence ?? 'OPEN',
        backendDeltaMs: local ? null : edgeProbe?.timing?.backendDeltaMs ?? null,
        impliedBackendMaxDistanceKm: local ? null : edgeProbe?.timing?.impliedBackendMaxDistanceKm ?? null,
        nextProbe: local
          ? 'Set a location for this local lane in local.json (never inferred).'
          : card.nextProbes?.[0] ?? 'Record a cited provider residency fact with record_fact or resolve the serving entity.',
        observedAt,
        stale,
      });
    }

    laneCards.push({
      lane: l.lane,
      cli: l.cli,
      model: l.model,
      publisher: card.subject?.publisher ?? provider?.publisher ?? null,
      control: {
        observedHost,
        catalogHost,
        verdict: obs?.verdict ?? null,
        observedAt: obs?.startedAt ?? null,
      },
      confidence: card.confidence ?? 'OPEN',
      observedAt,
      stale,
      precision: localPin ? 'user-set' : card.location?.precision ?? 'unknown',
      edgePin,
      originPin,
      timing: edgeProbe?.timing ?? null,
      originHints: edgeProbe?.originHints ?? null,
      ...(local ? { plane: 'LOCAL' } : {}),
    });
  }

  return {
    schemaVersion: FLEET_MAP_SCHEMA_VERSION,
    generatedAt,
    lanesSource: fleet.lanesSource,
    localSource: localLocations.source,
    runtime: nativeStatus(),
    layers: {
      edge: edgeLayer,
      origin: originLayer,
      local: localLayer,
      unresolved: unresolvedLayer,
    },
    lanes: laneCards,
    summary: {
      totalLanes: laneCards.length,
      edgePins: edgeLayer.length,
      originPins: originLayer.length,
      localPins: localLayer.length,
      unresolvedOrigin: unresolvedLayer.length,
      staleLanes: laneCards.filter((lane) => lane.stale === true).length,
    },
    note: 'Strictly separated map layers: EDGE pins show measured TLS termination PoPs near this host; ORIGIN pins show anchored/corroborated inference residency only; LOCAL pins contain user-set positions and never establish provider location.',
  };
}

async function toolRecordFact(args) {
  return recordFact(args);
}

async function toolExplainRules() {
  const catalog = loadCatalog();
  const config = loadConfig();
  return {
    rules: RULES,
    runtime: nativeStatus(),
    catalog: { version: catalog.version, lastReviewed: catalog.lastReviewed, staleAfterDays: catalog.staleAfterDays, providers: catalog.providers.length },
    entitlement: { entitledHosts: config.entitledHosts, allowAnyHost: config.allowAnyHost },
    sources: [
      'DoH: dns.google / cloudflare-dns.com (dual-stack A + AAAA + CNAME)',
      'ASN: Team Cymru DNS (origin.asn.cymru.com IPv4, origin6.asn.cymru.com IPv6, AS<asn>.asn.cymru.com)',
      'RDAP: registry-specific (arin, ripe, apnic, lacnic, afrinic; IPv4 + IPv6) + RFC 9092/9632 geofeed discovery',
      'Cloud prefixes: AWS ip-ranges.json (IPv4 + IPv6), gstatic cloud.json (IPv4 + IPv6)',
      'Self-published geofeeds: RFC 8805 UTF-8 CSV feeds with §3.1 HTTPS-only and §3.2 RDAP authority verification',
      'Facilities: PeeringDB netfac',
      'Certificates: crt.sh (RFC 6962)',
      'Probes: globalping.io + RFC 9293 TCP SYN->SYN-ACK RTT vs HTTP TTFB in inspect_edge',
      'Local TCP/UDP MIB: RFC 1792-modeled dual-stack connection & unspecified-network listener tables (Rust N-API or ss / lsof / netstat)',
    ],
  };
}

const HANDLERS = {
  locate_model: toolLocateModel,
  fleet_status: toolFleetStatus,
  fleet_map: toolFleetMap,
  trace_endpoint: toolTraceEndpoint,
  lookup_prefix: toolLookupPrefix,
  lookup_geofeed: toolLookupGeofeed,
  find_regional_endpoints: toolFindRegionalEndpoints,
  probe_latency: toolProbeLatency,
  inspect_edge: toolInspectEdge,
  observe_endpoints: toolObserveEndpoints,
  inspect_connections: toolInspectConnections,
  record_fact: toolRecordFact,
  explain_rules: toolExplainRules,
};

async function callTool(name, args) {
  const fn = HANDLERS[name];
  if (!fn) return { isError: true, payload: { error: 'UNKNOWN_TOOL', detail: `no tool named ${name}`, available: Object.keys(HANDLERS) } };
  try {
    const payload = await fn(args ?? {});
    return { isError: Boolean(payload?.error), payload };
  } catch (e) {
    return { isError: true, payload: { error: 'TOOL_FAILED', tool: name, detail: e?.message ?? String(e) } };
  }
}

/* ------------------------------------------------------------ MCP transport -- */

const send = (msg) => process.stdout.write(`${JSON.stringify(msg)}\n`);
const reply = (id, result) => send({ jsonrpc: '2.0', id, result });
const failError = (id, code, message) => send({ jsonrpc: '2.0', id, error: { code, message } });

const RESOURCES = [
  { uri: 'geo://rules', name: 'geolocation rules', mimeType: 'text/plain', description: 'Precedence, planes, confidence states, RTT falsifier.' },
  { uri: 'geo://catalog', name: 'provider catalog', mimeType: 'application/json', description: 'The only hand-maintained data, with verification dates.' },
];

async function handle(msg) {
  const { id, method, params } = msg ?? {};
  const notify = id === undefined || id === null;

  switch (method) {
    case 'initialize': {
      const asked = params?.protocolVersion;
      const version = PROTOCOLS.includes(asked) ? asked : PROTOCOLS[0];
      return reply(id, {
        protocolVersion: version,
        capabilities: { tools: { listChanged: false }, resources: { listChanged: false } },
        serverInfo: SERVER,
        instructions:
          'Evidence-first geolocation. Call explain_rules once, then fleet_status for the whole picture. Report each confidence state verbatim; never present an INDICATED claim as settled. When a lane is OPEN and the origin is behind a CDN, cite a provider page with record_fact rather than guessing.',
      });
    }
    case 'notifications/initialized':
    case 'notifications/cancelled':
      return undefined;
    case 'ping':
      return reply(id, {});
    case 'tools/list':
      return reply(id, { tools: TOOLS });
    case 'tools/call': {
      const { name, arguments: args } = params ?? {};
      const { isError, payload } = await callTool(name, args);
      return reply(id, {
        content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
        structuredContent: payload,
        isError,
      });
    }
    case 'resources/list':
      return reply(id, { resources: RESOURCES });
    case 'resources/read': {
      const uri = params?.uri;
      if (uri === 'geo://rules') return reply(id, { contents: [{ uri, mimeType: 'text/plain', text: RULES }] });
      if (uri === 'geo://catalog') {
        const c = loadCatalog();
        const { providers, ...rest } = c;
        return reply(id, {
          contents: [{ uri, mimeType: 'application/json', text: JSON.stringify({ ...rest, providers: providers.map(({ _re, ...p }) => p) }, null, 2) }],
        });
      }
      return failError(id, -32602, `unknown resource ${uri}`);
    }
    case 'prompts/list':
      return reply(id, { prompts: [] });
    case 'logging/setLevel':
      return reply(id, {});
    default:
      if (!notify) failError(id, -32601, `method not found: ${method}`);
      return undefined;
  }
}

async function serveStdio() {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of rl) {
    const text = line.trim();
    if (!text) continue;
    let msg;
    try {
      msg = JSON.parse(text);
    } catch {
      failError(null, -32700, 'parse error');
      continue;
    }
    const batch = Array.isArray(msg) ? msg : [msg];
    for (const m of batch) {
      try {
        await handle(m);
      } catch (e) {
        if (m?.id !== undefined && m?.id !== null) failError(m.id, -32603, e?.message ?? 'internal error');
      }
    }
  }
}

/* -------------------------------------------------------------------- CLI ----- */

const argv = process.argv.slice(2);
const flag = (name, fallback = null) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] ?? fallback : fallback;
};

if (argv.includes('--selftest')) {
  await import('./test/selftest.mjs');
} else if (argv.includes('--feed-out')) {
  const file = flag('feed-out');
  const args = JSON.parse(flag('args', '{}'));
  const { isError, payload } = await callTool('fleet_map', args);
  if (isError) {
    process.stderr.write(`${JSON.stringify(payload)}\n`);
    process.exit(1);
  }
  writeFeedFile(file, payload);
  process.stdout.write(`wrote ${file} (${payload.lanes.length} lanes)\n`);
  process.exit(0);
} else if (argv.includes('--tool')) {
  const name = flag('tool');
  const args = JSON.parse(flag('args', '{}'));
  const { isError, payload } = await callTool(name, args);
  process.stdout.write(JSON.stringify({ isError, payload }, null, 2) + '\n');
  process.exit(isError ? 1 : 0);
} else if (argv.includes('--list-tools')) {
  process.stdout.write(JSON.stringify(TOOLS.map((t) => ({ name: t.name, description: t.description })), null, 2) + '\n');
} else {
  await loadCloudRanges().catch(() => {});
  await serveStdio();
}
