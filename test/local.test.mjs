import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isLocalHost, loadLocalLocations } from '../src/local.mjs';

let pass = 0;
let fail = 0;
const t = (name, fn) => {
  try { fn(); pass++; console.log(`ok    ${name}`); } catch (error) { fail++; console.log(`FAIL  ${name} :: ${error.message}`); }
};

const localHosts = [
  ['localhost', true],
  ['model.local', true],
  ['127.0.0.1', true],
  ['127.200.10.5', true],
  ['127.0.0.1:11434', true],
  ['[::1]', true],
  ['[::1]:11434', true],
  ['10.2.3.4', true],
  ['172.20.0.5', true],
  ['192.168.1.20', true],
  ['169.254.4.2', true],
  ['172.32.0.1', false],
  ['api.openai.com', false],
  ['8.8.8.8', false],
  [null, false],
  [undefined, false],
  [42, false],
];

for (const [host, expected] of localHosts) {
  t(`isLocalHost(${String(host)}) is ${expected}`, () => {
    assert.equal(isLocalHost(host), expected);
  });
}

t('loadLocalLocations validates a default and lane override', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'fleet-geo-local-'));
  const file = path.join(dir, 'local.json');
  try {
    writeFileSync(file, JSON.stringify({
      default: { lat: 13.75, lon: 100.5, place: 'Bangkok' },
      lanes: {
        C: { lat: 47.6, lon: -122.3, place: 'Seattle' },
        BAD: { lat: 999, lon: 0, place: 'Nowhere' },
      },
    }));
    const result = loadLocalLocations({ root: dir, env: {} });
    assert.equal(result.source, file);
    assert.deepEqual(result.fallback, { lat: 13.75, lon: 100.5, place: 'Bangkok' });
    assert.deepEqual(result.locations.C, { lat: 47.6, lon: -122.3, place: 'Seattle' });
    assert.equal(result.locations.BAD, undefined);
    assert.deepEqual(result.locations.UNKNOWN ?? result.fallback, result.fallback);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

t('loadLocalLocations returns none for a missing file', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'fleet-geo-local-'));
  try {
    const result = loadLocalLocations({ root: dir, env: {} });
    assert.equal(result.source, 'none');
    assert.deepEqual(result.locations, Object.create(null));
    assert.equal(result.fallback, null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

t('loadLocalLocations missing file has no inherited lane locations', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'fleet-geo-local-'));
  try {
    const result = loadLocalLocations({ root: dir, env: {} });
    for (const id of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
      assert.equal(Object.hasOwn(result.locations, id), false);
      assert.equal(result.locations[id], undefined);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

t('loadLocalLocations ignores invalid JSON', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'fleet-geo-local-'));
  const file = path.join(dir, 'invalid.json');
  try {
    writeFileSync(file, '{ invalid JSON');
    const result = loadLocalLocations({ root: dir, env: { FLEET_GEO_LOCAL_FILE: file } });
    assert.match(result.source, /^none \(invalid JSON:/);
    assert.deepEqual(result.locations, Object.create(null));
    assert.equal(result.fallback, null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

t('loadLocalLocations supports prototype-named lane overrides', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'fleet-geo-local-'));
  const file = path.join(dir, 'local.json');
  try {
    writeFileSync(file, '{"lanes":{"constructor":{"lat":47.6,"lon":-122.3,"place":"Seattle"},"__proto__":{"lat":13.75,"lon":100.5,"place":"Bangkok"}}}');
    const result = loadLocalLocations({ root: dir, env: {} });
    assert.equal(Object.hasOwn(result.locations, 'constructor'), true);
    assert.deepEqual(result.locations.constructor, { lat: 47.6, lon: -122.3, place: 'Seattle' });
    assert.equal(Object.hasOwn(result.locations, '__proto__'), true);
    assert.deepEqual(result.locations.__proto__, { lat: 13.75, lon: 100.5, place: 'Bangkok' });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

t('loadLocalLocations default-only file has no inherited constructor location', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'fleet-geo-local-'));
  const file = path.join(dir, 'local.json');
  try {
    writeFileSync(file, JSON.stringify({
      default: { lat: 13.75, lon: 100.5, place: 'Bangkok' },
    }));
    const result = loadLocalLocations({ root: dir, env: {} });
    assert.equal(result.locations.constructor, undefined);
    assert.deepEqual(result.fallback, { lat: 13.75, lon: 100.5, place: 'Bangkok' });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

console.log(`\nlocal: ${pass} passed, ${fail} failed`);
if (fail) process.exitCode = 1;
