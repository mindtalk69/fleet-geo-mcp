import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateFleetMap, writeFeedFile } from '../src/feed.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sample = JSON.parse(readFileSync(path.join(ROOT, 'test', 'fixtures', 'fleet-map.v1.sample.json'), 'utf8'));
let pass = 0;
let fail = 0;
const t = (name, fn) => {
  try { fn(); pass++; console.log(`ok    ${name}`); } catch (error) { fail++; console.log(`FAIL  ${name} :: ${error.message}`); }
};
const rejected = (name, mutate) => {
  t(name, () => {
    const payload = structuredClone(sample);
    mutate(payload);
    const result = validateFleetMap(payload);
    assert.equal(result.ok, false);
    assert.ok(result.errors.length > 0);
  });
};

t('sample fleet map validates', () => {
  assert.deepEqual(validateFleetMap(sample), { ok: true, errors: [] });
});

t('sample lane-card pins equal their matching layer pins', () => {
  for (const lane of sample.lanes) {
    if (lane.edgePin !== null) {
      assert.deepStrictEqual(lane.edgePin, sample.layers.edge.find((pin) => pin.lane === lane.lane));
    }
    if (lane.originPin !== null) {
      assert.deepStrictEqual(lane.originPin, sample.layers.origin.find((pin) => pin.lane === lane.lane));
    }
  }
});

rejected('schema version 2 is rejected', (payload) => { payload.schemaVersion = 2; });
rejected('missing origin layer is rejected', (payload) => { delete payload.layers.origin; });
rejected('out-of-range edge latitude is rejected', (payload) => { payload.layers.edge[0].lat = 999; });
rejected('OPEN origin confidence is rejected', (payload) => { payload.layers.origin[0].confidence = 'OPEN'; });
rejected('incorrect edge summary is rejected', (payload) => { payload.summary.edgePins += 1; });
rejected('out-of-range local latitude is rejected', (payload) => { payload.layers.local[0].lat = 999; });
rejected('EDGE plane inside local layer is rejected', (payload) => { payload.layers.local[0].plane = 'EDGE'; });
rejected('incorrect local summary is rejected', (payload) => { payload.summary.localPins += 1; });
rejected('non-boolean stale is rejected', (payload) => { payload.lanes[0].stale = 'yes'; });
rejected('invalid observedAt is rejected', (payload) => { payload.layers.edge[0].observedAt = 'not a date'; });
rejected('incorrect stale lane summary is rejected', (payload) => { payload.summary.staleLanes += 1; });

t('null is rejected without throwing', () => {
  const result = validateFleetMap(null);
  assert.equal(result.ok, false);
  assert.ok(result.errors.length > 0);
});

t('empty object is rejected without throwing', () => {
  const result = validateFleetMap({});
  assert.equal(result.ok, false);
  assert.ok(result.errors.length > 0);
});

t('writeFeedFile creates parents and atomically writes JSON', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'fleet-geo-feed-'));
  const parent = path.join(root, 'missing', 'parent');
  const file = path.join(parent, 'fleet-map.json');
  try {
    writeFeedFile(file, sample);
    const text = readFileSync(file, 'utf8');
    assert.deepEqual(JSON.parse(text), sample);
    assert.ok(text.endsWith('\n'));
    assert.deepEqual(readdirSync(parent), ['fleet-map.json']);
    assert.equal(readdirSync(parent).some((name) => name.includes('.tmp-')), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

console.log(`\nfeed: ${pass} passed, ${fail} failed`);
if (fail) process.exitCode = 1;
