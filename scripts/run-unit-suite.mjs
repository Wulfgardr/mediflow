#!/usr/bin/env node

import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { acquireTestDataDir, cleanupTestDataDir } from './test-data-dir.mjs';
import { unitTestInvocationArguments } from './unit-test-selection.mjs';
import { parseShard } from './test-shard-selection.mjs';

const root = path.resolve(import.meta.dirname, '..');
const node = process.execPath;
const shardArguments = process.argv.slice(2).filter(arg => arg.startsWith('--shard'));
if (shardArguments.length > 1 || shardArguments.some(arg => !arg.startsWith('--shard='))) throw new Error('Use a single --shard=<index>/<total>');
const shard = shardArguments.length ? parseShard(shardArguments[0].slice('--shard='.length)) : null;
const forwardedArguments = process.argv.slice(2).filter(arg => !arg.startsWith('--shard'));
const unitInvocations = unitTestInvocationArguments(root, shard);

function run(args, env) {
  const result = spawnSync(node, args, { cwd: root, env, stdio: 'inherit' });
  if (result.error) throw result.error;
  return { signal: result.signal, status: result.status ?? 1 };
}

const { dataDir, owned } = acquireTestDataDir(process.env, 'mediflow-unit-suite-');
const env = { ...process.env, MEDIFLOW_DATA_DIR: dataDir, MEDIFLOW_E2E_DISABLE_LEGACY_COPY: '1' };
let exitCode = 1;
let signal = null;
try {
  const bootstrap = run(['scripts/prepare-e2e-db.mjs'], env);
  signal = bootstrap.signal;
  if (!signal && bootstrap.status !== 0) exitCode = bootstrap.status;
  else if (!signal) {
    for (const unitArgs of unitInvocations) {
      const unit = run([unitArgs[0], ...forwardedArguments, ...unitArgs.slice(1)], env);
      signal = unit.signal;
      exitCode = unit.status;
      if (signal || exitCode !== 0) break;
    }
  }
} finally {
  cleanupTestDataDir({ dataDir, owned });
}
if (signal) process.kill(process.pid, signal);
if (!process.exitCode) process.exitCode = exitCode;
