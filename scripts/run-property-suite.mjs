#!/usr/bin/env node

import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { acquireTestDataDir, cleanupTestDataDir } from './test-data-dir.mjs';

const root = path.resolve(import.meta.dirname, '..');
const node = process.execPath;
const { dataDir, owned } = acquireTestDataDir({}, 'mediflow-property-suite-');
const env = {
  ...process.env,
  MEDIFLOW_DATA_DIR: dataDir,
  MEDIFLOW_E2E_DISABLE_LEGACY_COPY: '1',
};

let exitCode = 1;
let signal = null;
try {
  const result = spawnSync(
    node,
    [
      'scripts/run-strip-types.mjs',
      '--test',
      ...process.argv.slice(2),
      '--glob',
      'lib/**/*.property.test.ts',
    ],
    { cwd: root, env, stdio: 'inherit' },
  );
  if (result.error) throw result.error;
  signal = result.signal;
  exitCode = result.status ?? 1;
} finally {
  cleanupTestDataDir({ dataDir, owned });
}

if (signal) process.kill(process.pid, signal);
if (!process.exitCode) process.exitCode = exitCode;
