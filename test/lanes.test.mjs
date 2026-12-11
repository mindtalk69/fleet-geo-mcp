import assert from 'node:assert/strict';
import { writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadLanes } from '../src/lanes.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FIXTURE = path.join(ROOT, 'test', 'fixtures', 'agent2mind-fleet.json');
let pass = 0;
let fail = 0;
const t = (name, fn) => {
  try { fn(); pass++; console.log(`ok    ${name}`); } catch (error) { fail++; console.log(`FAIL  ${name} :: ${error.message}`); }
};

t('default fleet.json lanes are preserved without an environment override', () => {
  const result = loadLanes({ root: ROOT, env: {} });
  assert.equal(result.source, 'fleet.json');
  assert.equal(result.lanes.length, 10);
  assert.equal(result.lanes[0].lane, 'W1');
});

t('agent2mind fleet maps enabled entries and skips disabled entries', () => {
  const result = loadLanes({ root: ROOT, env: { FLEET_GEO_LANES_FILE: FIXTURE } });
  assert.equal(result.lanes.length, 2);
  assert.deepEqual(result.lanes.map((lane) => lane.lane), ['codex', 'copilot']);
  for (const lane of result.lanes) assert.equal(lane.lane, lane.cli);
  assert.equal(result.lanes[1].model, 'mai-code-2');
  assert.ok(result.source.startsWith('agent2mind:'));
});

t('agent2mind lanes retain legacy observe commands when available', () => {
  const result = loadLanes({ root: ROOT, env: { FLEET_GEO_LANES_FILE: FIXTURE } });
  assert.deepEqual(result.lanes[0].observe.argv, ['codex', 'exec', '--skip-git-repo-check', '{prompt}']);
  assert.equal(result.lanes[1].observe, undefined);
});

t('missing agent2mind file falls back without throwing', () => {
  const result = loadLanes({ root: ROOT, env: { FLEET_GEO_LANES_FILE: path.join(os.tmpdir(), 'fleet-geo-does-not-exist.json') } });
  assert.equal(result.lanes.length, 10);
  assert.match(result.source, /fallback/);
});

t('invalid agent2mind JSON falls back without throwing', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'fleet-geo-lanes-'));
  const invalidFile = path.join(dir, 'invalid.json');
  try {
    writeFileSync(invalidFile, '{ invalid JSON');
    const result = loadLanes({ root: ROOT, env: { FLEET_GEO_LANES_FILE: invalidFile } });
    assert.equal(result.lanes.length, 10);
    assert.match(result.source, /fallback/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

console.log(`\nlanes: ${pass} passed, ${fail} failed`);
if (fail) process.exitCode = 1;
