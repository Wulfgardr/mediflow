import fs from 'node:fs';
import path from 'node:path';
import { balancedShards, estimatedSeconds, parseShard } from './test-shard-selection.mjs';

const testName = /\.(?:spec|test)\.[cm]?[jt]sx?$/i;
const sourceExtensions = new Set(['.js', '.ts', '.mjs', '.mts', '.cjs', '.cts',
  '.jsx', '.tsx', '.mjsx', '.mtsx', '.cjsx', '.ctsx']);
const ignoredName = /^chatgpt-synthesis-product\.spec\.ts$/i;

export function collectPlaywrightTestFiles(root) {
  const files = [];
  function visit(relative) {
    const entries = fs.readdirSync(path.join(root, relative), { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const child = `${relative}/${entry.name}`;
      if (entry.isDirectory() && entry.name !== 'node_modules') visit(child);
      else if (entry.isFile() && sourceExtensions.has(path.extname(entry.name))
        && testName.test(entry.name) && !ignoredName.test(entry.name)) files.push(child);
    }
  }
  try { visit('e2e'); }
  catch (cause) { throw new Error('Cannot read required Playwright test group e2e', { cause }); }
  if (!files.length) throw new Error('Required Playwright test group e2e is empty');
  return files;
}

export const PLAYWRIGHT_SHARD_COUNT = 12;
export const PLAYWRIGHT_SHARD_ENV = 'MEDIFLOW_E2E_SHARD';

export const PLAYWRIGHT_UNMEASURED_ESTIMATE = Object.freeze({ baseSeconds: 1, bytesPerSecond: 380 });

export const PLAYWRIGHT_MEASURED_SECONDS_FILE = 'scripts/playwright-measured-seconds.json';

export function playwrightMeasuredSeconds(root) {
  return JSON.parse(fs.readFileSync(path.join(root, PLAYWRIGHT_MEASURED_SECONDS_FILE), 'utf8'));
}

export function playwrightTestWeight(root) {
  const measured = playwrightMeasuredSeconds(root);
  return file => ({
    [file]: estimatedSeconds(root, file, { knownSeconds: {}, ...PLAYWRIGHT_UNMEASURED_ESTIMATE }),
    ...measured,
  })[file];
}

export function playwrightTestShards(root, total = PLAYWRIGHT_SHARD_COUNT, files = collectPlaywrightTestFiles(root)) {
  return balancedShards(files, total, playwrightTestWeight(root));
}

export function playwrightTestSelection(root, env = process.env) {
  const all = collectPlaywrightTestFiles(root);
  const requested = env[PLAYWRIGHT_SHARD_ENV];
  const shard = requested === undefined || requested === '' ? null : parseShard(requested);
  const files = shard ? playwrightTestShards(root, shard.total, all)[shard.index - 1] : all;
  if (!files.length) throw new Error(`Playwright shard ${requested} is empty`);
  return {
    testDir: path.resolve(root, 'e2e'),
    testMatch: files.map(file => new RegExp(`^${path.resolve(root, file).replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}$`, 'u')),
  };
}
