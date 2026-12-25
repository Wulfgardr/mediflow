import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { collectPlaywrightTestFiles, PLAYWRIGHT_SHARD_COUNT, PLAYWRIGHT_SHARD_ENV,
  PLAYWRIGHT_UNMEASURED_ESTIMATE, playwrightMeasuredSeconds, playwrightTestSelection, playwrightTestShards, playwrightTestWeight } from './playwright-test-selection.mjs';
import { shardLoads } from './test-shard-selection.mjs';

const root = path.resolve(import.meta.dirname, '..');
const PLAYWRIGHT_MEASURED_SECONDS = playwrightMeasuredSeconds(root);

test('E2E shards are an exact, disjoint and deterministic partition of the Playwright inventory', () => {
  const files = collectPlaywrightTestFiles(root);
  const weight = playwrightTestWeight(root);
  const heaviest = Math.max(...files.map(weight));
  for (let total = 1; total <= PLAYWRIGHT_SHARD_COUNT; total += 1) {
    const shards = playwrightTestShards(root, total);
    const flat = shards.flat();
    assert.equal(flat.length, files.length);
    assert.deepEqual(new Set(flat), new Set(files));
    assert.deepEqual(playwrightTestShards(root, total), shards);
    for (const shard of shards) assert.ok(shard.length > 0);
    const loads = shardLoads(shards, weight);
    assert.ok(Math.max(...loads) - Math.min(...loads) <= heaviest);
  }
});

test('every measured spec exists, so its weight is never silently dropped', () => {
  const files = collectPlaywrightTestFiles(root);
  for (const file of Object.keys(PLAYWRIGHT_MEASURED_SECONDS)) assert.ok(files.includes(file), file);
});

test('a spec without a measurement is weighted by its size, so a new spec is never free', () => {
  const weight = playwrightTestWeight(root);
  const unmeasured = ['e2e/utils.ts', ...collectPlaywrightTestFiles(root)].filter(file => !Object.hasOwn(PLAYWRIGHT_MEASURED_SECONDS, file));
  assert.ok(unmeasured.includes('e2e/utils.ts'));
  const { baseSeconds, bytesPerSecond } = PLAYWRIGHT_UNMEASURED_ESTIMATE;
  for (const file of unmeasured) {
    assert.equal(weight(file), baseSeconds + fs.statSync(path.join(root, file)).size / bytesPerSecond, file);
    assert.ok(weight(file) > baseSeconds, file);
  }
  for (const [file, seconds] of Object.entries(PLAYWRIGHT_MEASURED_SECONDS)) assert.equal(weight(file), seconds, file);
});

test('the matrix shard selections handed to Playwright cover every spec exactly once', () => {
  const full = playwrightTestSelection(root, {}).testMatch.map(pattern => pattern.source);
  const selected = [];
  for (let index = 1; index <= PLAYWRIGHT_SHARD_COUNT; index += 1) {
    const selection = playwrightTestSelection(root, { [PLAYWRIGHT_SHARD_ENV]: `${index}/${PLAYWRIGHT_SHARD_COUNT}` });
    assert.equal(selection.testDir, path.resolve(root, 'e2e'));
    selected.push(...selection.testMatch.map(pattern => pattern.source));
  }
  assert.equal(selected.length, full.length);
  assert.deepEqual(new Set(selected), new Set(full));
  assert.deepEqual(playwrightTestSelection(root, { [PLAYWRIGHT_SHARD_ENV]: '' }).testMatch.map(pattern => pattern.source), full);
});

test('a malformed E2E shard fails instead of running a partial or empty suite', () => {
  for (const value of ['0/4', '5/4', '1/0', '1-4', 'all']) {
    assert.throws(() => playwrightTestSelection(root, { [PLAYWRIGHT_SHARD_ENV]: value }), /Invalid shard/u, value);
  }
  const count = collectPlaywrightTestFiles(root).length;
  assert.throws(() => playwrightTestSelection(root, { [PLAYWRIGHT_SHARD_ENV]: `${count + 1}/${count + 1}` }), /is empty/u);
});
