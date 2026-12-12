import { readFileSync } from 'node:fs';
import path from 'node:path';

const validCoordinate = (value, min, max) =>
  typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max;

const normalizeLocation = (entry) => {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
  if (!validCoordinate(entry.lat, -90, 90) || !validCoordinate(entry.lon, -180, 180)) return null;
  return { lat: entry.lat, lon: entry.lon, place: entry.place };
};

export function isLocalHost(host) {
  if (typeof host !== 'string') return false;

  let value = host.trim().toLowerCase();
  if (!value) return false;

  const bracketed = value.match(/^\[([^\]]+)\](?::\d+)?$/);
  if (bracketed) {
    if (!bracketed[1].includes(':')) return false;
    value = bracketed[1];
  } else if (value.includes('[') || value.includes(']')) {
    return false;
  } else if ((value.match(/:/g) ?? []).length === 1) {
    value = value.replace(/:\d+$/, '');
  }

  if (value === 'localhost' || value === '::1') return true;
  if (value.length > '.local'.length && value.endsWith('.local')) return true;

  const octets = value.split('.');
  if (octets.length !== 4 || octets.some((octet) => !/^\d{1,3}$/.test(octet))) return false;
  const [a, b, c, d] = octets.map(Number);
  if ([a, b, c, d].some((octet) => octet > 255)) return false;

  return a === 127 ||
    a === 10 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 169 && b === 254);
}

export function loadLocalLocations({ root, env = process.env }) {
  const configured = env.FLEET_GEO_LOCAL_FILE;
  const file = configured || path.join(root, 'local.json');
  let raw;

  try {
    raw = readFileSync(file, 'utf8');
  } catch (error) {
    if (!configured && error?.code === 'ENOENT') {
      return { source: 'none', locations: Object.create(null), fallback: null };
    }
    return {
      source: `none (${error?.code === 'ENOENT' ? 'file not found' : 'read failed'}: ${file})`,
      locations: Object.create(null),
      fallback: null,
    };
  }

  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    return { source: `none (invalid JSON: ${file})`, locations: Object.create(null), fallback: null };
  }

  if (!data || typeof data !== 'object' || Array.isArray(data) ||
    (data.lanes !== undefined && (!data.lanes || typeof data.lanes !== 'object' || Array.isArray(data.lanes)))) {
    return { source: `none (invalid shape: ${file})`, locations: Object.create(null), fallback: null };
  }

  const locations = Object.create(null);
  for (const [lane, entry] of Object.entries(data.lanes ?? {})) {
    const location = normalizeLocation(entry);
    if (location) locations[lane] = location;
  }

  return {
    source: file,
    locations,
    fallback: normalizeLocation(data.default),
  };
}
