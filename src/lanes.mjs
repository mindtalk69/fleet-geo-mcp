import { readFileSync } from 'node:fs';
import path from 'node:path';

const readFleet = (root) => JSON.parse(readFileSync(path.join(root, 'fleet.json'), 'utf8'));

export function loadLanes({ root, env = process.env }) {
  const fallback = (reason = null) => ({
    source: reason ? `fleet.json (fallback: ${reason})` : 'fleet.json',
    lanes: readFleet(root).lanes,
  });

  const configuredPath = env.FLEET_GEO_LANES_FILE;
  if (!configuredPath) return fallback();

  let agent2mindFleet;
  try {
    agent2mindFleet = JSON.parse(readFileSync(configuredPath, 'utf8'));
  } catch (error) {
    return fallback(error.code === 'ENOENT' ? `file not found: ${configuredPath}` : `invalid JSON: ${configuredPath}`);
  }

  if (!Array.isArray(agent2mindFleet.lanes)) return fallback(`no lanes array: ${configuredPath}`);

  const legacyLanes = readFleet(root).lanes;
  return {
    source: `agent2mind:${configuredPath}`,
    lanes: agent2mindFleet.lanes
      .filter((entry) => entry.enabled !== false)
      .map((entry) => {
        const legacy = legacyLanes.find((lane) => lane.cli === entry.agent);
        return {
          lane: entry.agent,
          cli: entry.agent,
          model: entry.model,
          role: entry.lane,
          source: 'agent2mind',
          ...(legacy?.observe ? { observe: legacy.observe } : {}),
        };
      }),
  };
}
