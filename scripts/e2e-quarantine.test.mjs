import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { errorMessages, loadQuarantine, quarantineFor, root, sourcePath } from './e2e-quarantine.mjs';
import { demoIdentifier } from '../lib/fixtures/demo-identifiers.mjs';
import { runNodeWithQuarantine } from './e2e-quarantine-node.mjs';

const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('NODE_TEST')));
const options = { cwd: root, encoding: 'utf8', env };
const future = '2099-01-01T00:00:00Z';
const past = '2000-01-01T00:00:00Z';
function entry(runner, file) {
  return { id: 'synthetic-instability', owner: 'synthetic test', diagnosis: 'https://example.invalid/diagnosis', expiresAt: future,
    tests: [{ runner, file: sourcePath(file), title: 'known failure', signature: '^known browser failure$', errors: ['^known browser failure$'] }] };
}
function fixture(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'mediflow-quarantine-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('a real Playwright failure executes and stays visible; expiry restores its failing exit code', t => {
  const dir = fixture(t), file = join(dir, 'fixture.spec.mjs'), manifest = join(dir, 'quarantine.json');
  const marker = join(dir, 'executed');
  writeFileSync(file, `import { test } from ${JSON.stringify(pathToFileURL(join(root, 'node_modules/@playwright/test/index.mjs')).href)};
import { appendFileSync } from 'node:fs';
test('known failure', () => { appendFileSync(${JSON.stringify(marker)}, 'ran\\n'); throw new Error('known browser failure'); });`);
  const record = entry('playwright', file);
  const config = join(dir, 'playwright.config.mjs');
  writeFileSync(config, `export default ${JSON.stringify({ testDir: dir, testMatch: 'fixture.spec.mjs', retries: 0,
    reporter: [[join(root, 'scripts/e2e-quarantine-playwright.mjs'), { manifestPath: manifest, outputDir: dir }], ['list'], [join(root, 'e2e/reporters/playwright.mjs')]] })};`);
  for (const [expiresAt, exitCode] of [[future, 0], [past, 1]]) {
    writeFileSync(manifest, JSON.stringify([{ ...record, expiresAt }]));
    const receipt = join(dir, 'playwright-public.json');
    const result = spawnSync(process.execPath, [join(root, 'node_modules/@playwright/test/cli.js'), 'test', '--config', config],
      { ...options, env: { ...env, RUNNER_TEMP: dir } });
    const visible = JSON.parse(readFileSync(receipt, 'utf8'));
    rmSync(receipt);
    assert.equal(visible.status, exitCode === 0 ? 'passed' : 'failed');
    assert.equal(visible.tests[0].attempts[0].status, 'failed');
    assert.equal(visible.tests[0].quarantine, exitCode === 0);
    assert.equal(result.status, exitCode, result.stdout + result.stderr);
    assert.match(result.stdout, /1 failed/);
    const report = JSON.parse(readFileSync(join(dir, 'quarantine-playwright.json'), 'utf8'));
    assert.equal(report.originalStatus, 'failed');
    assert.equal(report.tests[0].quarantined, exitCode === 0);
  }
  assert.equal(readFileSync(marker, 'utf8'), 'ran\nran\n');
});

test('real node:test nested failures remain visible, expire, and never absorb another failure', t => {
  const dir = fixture(t), file = join(dir, 'fixture.test.mjs');
  writeFileSync(file, `import test from 'node:test';
test('parent', async t => {
 await t.test('known failure', () => { throw new Error('known browser failure'); });
 if (process.env.EXTRA_FAILURE) await t.test('unrelated failure', () => { throw new Error('data integrity regression'); });
});`);
  const record = entry('node', file);
  for (const [expiresAt, extra, exitCode] of [[future, '', 0], [past, '', 1], [future, '1', 1]]) {
    const result = runNodeWithQuarantine(['--test', file], { ...options, env: { ...env, EXTRA_FAILURE: extra } },
      { entries: [{ ...record, expiresAt }], directory: dir });
    assert.equal(result.status, exitCode, result.stdout + result.stderr + readFileSync(join(dir, 'quarantine-node-events.jsonl'), 'utf8'));
    assert.match(result.stdout, /known browser failure/);
  }
  writeFileSync(file, "process.exit(1);\n");
  assert.equal(runNodeWithQuarantine(['--test', file], options, { entries: [record], directory: dir }).status, 1);
});

test('known signatures reject generic timeouts, cleanup errors, other tests and exact expiry', () => {
  const entries = [{ ...entry('playwright', 'e2e/synthetic.spec.ts'), expiresAt: future }];
  const registered = entries[0].tests[0];
  registered.signature = '^specific failure detail$';
  registered.errors = ['^known browser failure$', '^specific failure detail$'];
  const result = { ...registered, errors: ['known browser failure', 'specific failure detail'] };
  const beforeExpiry = Date.parse(entries[0].expiresAt) - 1;
  assert.equal(quarantineFor(result, entries, beforeExpiry)?.id, entries[0].id);
  assert.equal(quarantineFor(result, entries, beforeExpiry + 1), null);
  assert.equal(quarantineFor({ ...result, errors: result.errors.slice(0, 1) }, entries, beforeExpiry), null);
  assert.equal(quarantineFor({ ...result, errors: ['Test timeout of 45000ms exceeded.'] }, entries, beforeExpiry), null);
  assert.equal(quarantineFor({ ...result, title: 'another test' }, entries, beforeExpiry), null);
  assert.equal(quarantineFor({ ...result, errors: [...result.errors, 'cleanup failed'] }, entries, beforeExpiry), null);
  assert.deepEqual(errorMessages({ code: 'ERR_TEST_FAILURE', cause: new AggregateError([new Error('known browser failure'), new Error('cleanup failed')]) }),
    ['known browser failure', 'cleanup failed']);
});

test('invalid metadata cannot silently disable the gate', t => {
  const dir = fixture(t), file = join(dir, 'quarantine.json');
  const record = entry('node', 'synthetic.test.mjs');
  for (const change of [{ owner: '' }, { expiresAt: '2099-02-30T00:00:00Z' }, { diagnosis: '' }]) {
    writeFileSync(file, JSON.stringify([{ ...record, ...change }]));
    assert.throws(() => loadQuarantine(file), /E2E_QUARANTINE_INVALID/);
  }
});

test('the public Playwright report keeps outcomes and attempts without form values or attachments', t => {
  const dir = fixture(t);
  const spec = join(dir, 'fixture.spec.mjs');
  const config = join(dir, 'playwright.config.mjs');
  const output = join(dir, 'playwright-public.json');
  const value = demoIdentifier(55);
  writeFileSync(spec, `import { test } from ${JSON.stringify(pathToFileURL(join(root, 'node_modules/@playwright/test/index.mjs')).href)};
const value = process.env.DEMO_VALUE;
test('known failure', async ({}, info) => {
  process.stdout.write(value);
  process.stderr.write(value);
  await info.attach(value, { body: value, contentType: 'text/plain' });
  await test.step(value, async () => { throw new Error(value); });
});
test('dynamic ' + value, () => {});`);
  writeFileSync(config, `export default ${JSON.stringify({ testDir: dir, testMatch: 'fixture.spec.mjs', retries: 1,
    outputDir: join(dir, 'private'), reporter: [[join(root, 'e2e/reporters/playwright.mjs')]] })};`);
  const result = spawnSync(process.execPath, [join(root, 'node_modules/@playwright/test/cli.js'), 'test', '--config', config],
    { ...options, env: { ...env, RUNNER_TEMP: dir, DEMO_VALUE: value } });
  assert.equal(result.status, 1);
  const data = readFileSync(output, 'utf8');
  assert.equal((data + result.stdout + result.stderr).includes(value), false);
  const report = JSON.parse(data);
  assert.equal(report.status, 'failed');
  assert.deepEqual(report.tests.map(row => row.outcome), ['unexpected', 'expected']);
  assert.deepEqual(report.tests[0].attempts.map(row => row.status), ['failed', 'failed']);
  assert.deepEqual(report.tests[0].attempts.map(row => row.retry), [0, 1]);
  assert.equal(report.tests[0].line, 3);
});
