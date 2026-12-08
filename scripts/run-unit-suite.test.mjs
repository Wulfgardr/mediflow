import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import test from 'node:test';
import Database from 'better-sqlite3';
import { UNIT_TEST_GROUPS, UNIT_SCRIPT_TESTS, UNIT_SERIAL_SCRIPT_TESTS } from './unit-test-selection.mjs';

const root = path.resolve(import.meta.dirname, '..');
const source = fs.readFileSync(path.join(root, 'scripts', 'run-unit-suite.mjs'), 'utf8');
const dataDirSource = fs.readFileSync(path.join(root, 'scripts', 'test-data-dir.mjs'), 'utf8');
const selectionSource = fs.readFileSync(path.join(root, 'scripts', 'unit-test-selection.mjs'), 'utf8');

function fixture(unit, { preserveUnitArgs = false } = {}) {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'mediflow-unit-wrapper-'));
  const scripts = path.join(sandbox, 'scripts'); fs.mkdirSync(scripts);
  fs.writeFileSync(path.join(scripts, 'prepare-e2e-db.mjs'), "process.exit(Number(process.env.TEST_BOOTSTRAP_STATUS ?? 0));\n");
  fs.writeFileSync(path.join(scripts, 'test-data-dir.mjs'), dataDirSource.replaceAll('os.tmpdir()', JSON.stringify(sandbox)));
  fs.writeFileSync(path.join(scripts, 'unit-test-selection.mjs'), selectionSource);
  fs.copyFileSync(path.join(root, 'scripts', 'test-shard-selection.mjs'), path.join(scripts, 'test-shard-selection.mjs'));
  const runnerSource = preserveUnitArgs ? source
    : source.replace(/const unitInvocations = .*;\n/u, `const unitInvocations = [['--eval', ${JSON.stringify(unit)}]];\n`);
  fs.writeFileSync(path.join(scripts, 'run-unit-suite.mjs'), runnerSource.replaceAll('os.tmpdir()', JSON.stringify(sandbox)));
  return { sandbox, runner: path.join(scripts, 'run-unit-suite.mjs') };
}
function execute(value, env = {}) { const childEnv = { ...process.env, ...env }; delete childEnv.MEDIFLOW_DATA_DIR; return spawnSync(process.execPath, [value.runner], { encoding: 'utf8', env: childEnv }); }
function implicitDirs(value) { return fs.readdirSync(value.sandbox).filter((name) => name.startsWith('mediflow-unit-suite-')); }

test('cleans the owned temporary directory before propagating a child signal', () => {
  const value = fixture("process.kill(process.pid, 'SIGTERM');");
  try { const result = execute(value); assert.equal(result.signal, 'SIGTERM'); assert.deepEqual(implicitDirs(value), []); }
  finally { fs.rmSync(value.sandbox, { recursive: true, force: true }); }
});
test('cleans the owned temporary directory and preserves bootstrap exit status', () => {
  const value = fixture('process.exit(0);');
  try { const result = execute(value, { TEST_BOOTSTRAP_STATUS: '17' }); assert.equal(result.status, 17); assert.deepEqual(implicitDirs(value), []); }
  finally { fs.rmSync(value.sandbox, { recursive: true, force: true }); }
});
test('never deletes an explicit safe synthetic override', () => {
  const value = fixture('process.exit(0);'); const explicit = path.join(value.sandbox, 'mediflow-explicit'); fs.mkdirSync(explicit);
  try { const result = spawnSync(process.execPath, [value.runner], { encoding: 'utf8', env: { ...process.env, MEDIFLOW_DATA_DIR: explicit } }); assert.equal(result.status, 0); assert.equal(fs.existsSync(explicit), true); }
  finally { fs.rmSync(value.sandbox, { recursive: true, force: true }); }
});
test('preserves a non-empty explicit relative data-dir value for every child', () => {
  const markerDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'mediflow-unit-wrapper-value-'));
  const valueMarker = path.join(markerDirectory, 'received-data-dir');
  const value = fixture(`require('node:fs').writeFileSync(${JSON.stringify(valueMarker)}, process.env.MEDIFLOW_DATA_DIR);`);
  try {
    const result = spawnSync(process.execPath, [value.runner], {
      encoding: 'utf8',
      env: { ...process.env, MEDIFLOW_DATA_DIR: 'relative-synthetic-fixture' },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(fs.readFileSync(valueMarker, 'utf8'), 'relative-synthetic-fixture');
  } finally {
    fs.rmSync(markerDirectory, { recursive: true, force: true });
    fs.rmSync(value.sandbox, { recursive: true, force: true });
  }
});

for (const inheritedVeto of [undefined, '0']) {
  test(`bootstrap never copies a cwd database when the inherited legacy veto is ${inheritedVeto ?? 'absent'}`, () => {
    const value = fixture("require('node:fs').writeFileSync('unit-ran', 'yes');");
    const seedDir = path.join(value.sandbox, 'seed');
    const dataDir = path.join(value.sandbox, 'isolated');
    const legacyPath = path.join(value.sandbox, 'medical.db');
    try {
      fs.cpSync(path.join(root, 'drizzle'), path.join(value.sandbox, 'drizzle'), { recursive: true });
      fs.symlinkSync(path.join(root, 'node_modules'), path.join(value.sandbox, 'node_modules'), 'junction');
      fs.copyFileSync(path.join(root, 'scripts', 'prepare-e2e-db.mjs'), path.join(value.sandbox, 'scripts', 'prepare-e2e-db.mjs'));
      const seed = spawnSync(process.execPath, [path.join(value.sandbox, 'scripts', 'prepare-e2e-db.mjs')], {
        cwd: value.sandbox, encoding: 'utf8',
        env: { ...process.env, MEDIFLOW_DATA_DIR: seedDir, MEDIFLOW_E2E_DISABLE_LEGACY_COPY: '1' },
      });
      assert.equal(seed.status, 0, seed.stderr + seed.stdout);
      fs.copyFileSync(path.join(seedDir, 'medical.db'), legacyPath);
      const legacy = new Database(legacyPath);
      try { legacy.exec('CREATE TABLE synthetic_legacy_sentinel (id INTEGER PRIMARY KEY)'); }
      finally { legacy.close(); }
      const originalHash = createHash('sha256').update(fs.readFileSync(legacyPath)).digest('hex');
      const env = { ...process.env, MEDIFLOW_DATA_DIR: dataDir };
      if (inheritedVeto === undefined) delete env.MEDIFLOW_E2E_DISABLE_LEGACY_COPY;
      else env.MEDIFLOW_E2E_DISABLE_LEGACY_COPY = inheritedVeto;
      const result = spawnSync(process.execPath, [value.runner], { cwd: value.sandbox, env, encoding: 'utf8' });
      assert.equal(result.status, 0, result.stderr + result.stdout);
      assert.equal(fs.readFileSync(path.join(value.sandbox, 'unit-ran'), 'utf8'), 'yes');
      const db = new Database(path.join(dataDir, 'medical.db'), { readonly: true, fileMustExist: true });
      try {
        assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'users' AND type = 'table'").get());
        assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'synthetic_legacy_sentinel'").get(), undefined);
      } finally { db.close(); }
      assert.equal(createHash('sha256').update(fs.readFileSync(legacyPath)).digest('hex'), originalHash);
    } finally { fs.rmSync(value.sandbox, { recursive: true, force: true }); }
  });
}

function defaultSelectionFixture(testFile) {
  const value = fixture('', { preserveUnitArgs: true });
  for (const relative of [...UNIT_TEST_GROUPS.map(group => `${group}/fixture.test.ts`), ...UNIT_SCRIPT_TESTS]) {
    const target = path.join(value.sandbox, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, 'export {};\n');
  }
  fs.writeFileSync(path.join(value.sandbox, 'scripts', 'run-strip-types.mjs'), `
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
const args = process.argv.slice(2);
fs.appendFileSync('selected-args.jsonl', JSON.stringify(args) + '\\n');
const files = args.filter(arg => arg === ${JSON.stringify(`scripts/${testFile}`)} && fs.existsSync(arg));
if (!files.length) process.exit(0);
const env = { ...process.env };
for (const key of Object.keys(env)) if (key.startsWith('NODE_TEST')) delete env[key];
const result = spawnSync(process.execPath, ['--experimental-strip-types', '--test', ...files], { env, stdio: 'inherit' });
process.exit(result.status ?? 1);
`);
  const testPath = path.join(value.sandbox, 'scripts', testFile);
  fs.mkdirSync(path.dirname(testPath), { recursive: true });
  fs.writeFileSync(testPath, `
import fs from 'node:fs';
import test from 'node:test';
test('synthetic selected regression', () => {
  const marker${testFile.endsWith('.ts') ? ': string' : ''} = 'once\\n';
  fs.appendFileSync('selected-test-ran', marker);
  if (process.env.TEST_SELECTED_REGRESSION_FAIL === '1') throw new Error('seeded selected regression failure');
});
`);
  return value;
}

for (const testFile of [
  'run-unit-suite.test.mjs',
  'run-strip-types.test.mjs',
  'check-motion-budget.test.mjs',
  'node-runtime-contract.test.mjs',
  'check-never-regress-ocr-retirement.test.mjs',
  'check-never-regress-tinetti-provenance.test.mjs',
  'unit-test-selection.test.mjs',
  'check-test-selection.test.mjs',
  'explicit-npm-test-selection.test.mjs',
  'generate-runtime-payload-ledger.test.mjs',
  'chatgpt-account/account-service.test.ts',
  'chatgpt-account/account-browser.test.ts',
  'chatgpt-account/account-session-http.test.ts',
  'chatgpt-account/account-transport.test.ts',
  ...UNIT_SERIAL_SCRIPT_TESTS.map(file => file.slice('scripts/'.length)),
]) {
  test(`default unit selection executes ${testFile} exactly once`, () => {
    const value = defaultSelectionFixture(testFile);
    try {
      const result = execute(value);
      assert.equal(result.status, 0, result.stderr + result.stdout);
      assert.equal(fs.readFileSync(path.join(value.sandbox, 'selected-test-ran'), 'utf8'), 'once\n');
      const invocations = fs.readFileSync(path.join(value.sandbox, 'selected-args.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
      assert.equal(invocations.length, 3);
      assert.deepEqual(invocations.slice(1), UNIT_SERIAL_SCRIPT_TESTS.map(file => ['--test', file]));
      const selected = invocations.flat();
      assert.equal(selected.filter(arg => arg === `scripts/${testFile}`).length, 1);
      assert.deepEqual(implicitDirs(value), []);
    } finally {
      fs.rmSync(value.sandbox, { recursive: true, force: true });
    }
  });

  test(`default unit selection propagates a failing ${testFile} and cleans its data`, () => {
    const value = defaultSelectionFixture(testFile);
    try {
      const result = execute(value, { TEST_SELECTED_REGRESSION_FAIL: '1' });
      assert.equal(result.status, 1, result.stderr + result.stdout);
      assert.match(result.stdout, /seeded selected regression failure/);
      const invocations = fs.readFileSync(path.join(value.sandbox, 'selected-args.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
      const serialIndex = UNIT_SERIAL_SCRIPT_TESTS.indexOf(`scripts/${testFile}`);
      assert.equal(invocations.length, serialIndex === -1 ? 1 : serialIndex + 2, 'failure stops later invocations');
      assert.equal(fs.readFileSync(path.join(value.sandbox, 'selected-test-ran'), 'utf8'), 'once\n');
      assert.deepEqual(implicitDirs(value), []);
    } finally {
      fs.rmSync(value.sandbox, { recursive: true, force: true });
    }
  });
}

test('the four unit shards run every selected file exactly once and reject a malformed shard', () => {
  const value = defaultSelectionFixture('run-unit-suite.test.mjs');
  try {
    const log = path.join(value.sandbox, 'selected-args.jsonl');
    const selected = [];
    for (let index = 1; index <= 4; index += 1) {
      fs.rmSync(log, { force: true });
      const result = spawnSync(process.execPath, [value.runner, `--shard=${index}/4`], { cwd: value.sandbox, encoding: 'utf8',
        env: Object.fromEntries(Object.entries(process.env).filter(([key]) => key !== 'MEDIFLOW_DATA_DIR')) });
      assert.equal(result.status, 0, result.stderr + result.stdout);
      const invocations = fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse);
      for (const args of invocations) {
        assert.equal(args[0], '--test');
        assert.ok(!args.some(arg => arg.startsWith('--shard')));
        selected.push(...args.slice(1));
      }
    }
    const expected = [...UNIT_TEST_GROUPS.map(group => path.join(fs.realpathSync(value.sandbox), group, 'fixture.test.ts')), ...UNIT_SCRIPT_TESTS];
    assert.equal(selected.length, expected.length);
    assert.deepEqual(new Set(selected), new Set(expected));
    assert.equal(fs.readFileSync(path.join(value.sandbox, 'selected-test-ran'), 'utf8'), 'once\n');
    for (const shard of ['--shard=5/4', '--shard=0/4', '--shard', '--shard=1/4 --shard=2/4']) {
      const result = spawnSync(process.execPath, [value.runner, ...shard.split(' ')], { cwd: value.sandbox, encoding: 'utf8' });
      assert.notEqual(result.status, 0, shard);
    }
    assert.deepEqual(implicitDirs(value), []);
  } finally {
    fs.rmSync(value.sandbox, { recursive: true, force: true });
  }
});
