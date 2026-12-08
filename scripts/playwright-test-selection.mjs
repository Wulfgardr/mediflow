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

export const PLAYWRIGHT_SHARD_COUNT = 4;
export const PLAYWRIGHT_SHARD_ENV = 'MEDIFLOW_E2E_SHARD';

export const PLAYWRIGHT_KNOWN_SECONDS = Object.freeze({
  'e2e/lume-sistema-web.spec.ts': 382,
  'e2e/dossier-import.spec.ts': 301,
  'e2e/type-scale.spec.ts': 79,
  'e2e/agent-auto-apply.spec.ts': 73,
  'e2e/prosthetic-write-integrity.spec.ts': 66,
  'e2e/desktop-chat-voice.spec.ts': 47,
  'e2e/plugin-local-ui-history.spec.ts': 47,
  'e2e/navigation-semantics.spec.ts': 31,
  'e2e/entry-attachment-label.spec.ts': 31,
  'e2e/backup-verify.spec.ts': 27,
  'e2e/backup-restore-transport.spec.ts': 23,
});

export function playwrightTestWeight(root) {
  return file => estimatedSeconds(root, file, { knownSeconds: PLAYWRIGHT_KNOWN_SECONDS, baseSeconds: 4, bytesPerSecond: 1000 });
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
