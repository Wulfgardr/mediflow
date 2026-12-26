import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { load, JSON_SCHEMA } from 'js-yaml';
import { collectShardedPlaywrightBinding, E2E_ACCEPTANCE_COMMANDS, collectWebCoreAggregate, WEB_CORE_JOBS, collectSyntheticPluginSelections, collectExplicitNpmNodeTests, collectExplicitNpmSelections, collectNpmScriptBinding, collectClaimsSelfTestSelection, collectGuardSelfTestSelections, GUARD_SELF_TEST_SUITES, EXPLICIT_NPM_SUITES } from './explicit-npm-test-selection.mjs';
import { collectUnitTestFiles } from './unit-test-selection.mjs';
import { checkTestSelection } from './check-test-selection.mjs';
import { guardCall, guardManifest, guardScript, guardScriptBody } from './repository-guards.mjs';

const sourceRoot = fileURLToPath(new URL('..', import.meta.url));
const target = 'test:launcher-helpers';
const suiteId = `npm:${target}`;
const workflowPath = '.github/workflows/cross-platform.yml';
const claimsFile = 'scripts/check-claims-guard.mjs';
const claimsWorkflow = '.github/workflows/openapi-contract-guard.yml';
const claimsCall = 'npm run check:claims -- --self-test';

test('Playwright CI requires complete shards and a fail-closed aggregate', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mediflow-shard-selection-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workflowPath = '.github/workflows/e2e.yml';
  const original = load(fs.readFileSync(path.join(sourceRoot, workflowPath), 'utf8'));
  write(root, 'package.json', fs.readFileSync(path.join(sourceRoot, 'package.json'), 'utf8'));
  write(root, workflowPath, original);
  assert.deepEqual(collectShardedPlaywrightBinding(root).matrix, { shard: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12] });
  const gate = original.jobs.e2e.steps[0];
  const results = ['success', 'failure', 'cancelled', 'skipped', ''];
  for (const shard of results) for (const acceptance of results) {
    const run = spawnSync('bash', ['-e', '-c', gate.run], { env: { ...process.env, SHARD_RESULT: shard, ACCEPTANCE_RESULT: acceptance } });
    assert.equal(run.status === 0, shard === 'success' && acceptance === 'success', `${shard} ${acceptance}`);
  }
  for (const mutate of [
    w => { w.jobs['e2e-shard'].strategy.matrix.shard = [1]; },
    w => { w.jobs['e2e-shard'].strategy.matrix.shard = [1, 2]; },
    w => { w.jobs['e2e-shard'].strategy.matrix.shard = [1, 2, 3]; },
    w => { w.jobs['e2e-shard'].strategy.matrix.shard.pop(); },
    w => { w.jobs['e2e-shard'].steps.find(s => s.name === 'Run Playwright suite').env.MEDIFLOW_E2E_SHARD = '${{ matrix.shard }}/2'; },
    w => { delete w.jobs['e2e-shard'].steps.find(s => s.name === 'Run Playwright suite').env.MEDIFLOW_E2E_SHARD; },
    w => { w.jobs['e2e-shard'].env.MEDIFLOW_E2E_SHARD = '1/4'; },
    w => { delete w.jobs['e2e-shard'].steps.find(s => s.name === 'Run Playwright suite').env.MEDIFLOW_PUBLIC_E2E; },
    w => { w.jobs['e2e-shard'].steps.find(s => s.name === 'Upload Playwright report').with.path += '\ntest-results'; },
    w => { w.jobs['e2e-acceptance'].steps.find(s => s.name === 'Upload Web gesture measurements').with.path = '${{ runner.temp }}/web-gestures'; },
    w => { w.jobs['e2e-acceptance'].steps.find(s => s.name === 'Upload Web gesture measurements').with.path += '\nrun-1.log'; },
    w => { delete w.jobs['e2e-acceptance'].steps.find(s => s.name === 'Synthetic Web gesture ratchet').env.GESTURE_PUBLIC_REPORT; },
    w => { w.jobs['e2e-acceptance'].steps.find(s => s.name === 'Upload Web gesture measurements').with['if-no-files-found'] = 'ignore'; },
    w => { w.jobs['e2e-acceptance'].steps.find(s => s.name === 'Upload acceptance report').with.path = 'playwright-report'; },
    w => { w.jobs['e2e-acceptance'].steps.push({ uses: 'actions/upload-artifact@v4', with: { path: 'test-results' } }); },
    w => { w.jobs['e2e-shard'].steps.find(s => s.name === 'Run Playwright suite').run = 'npm run test:e2e -- --shard=${{ matrix.shard }}/4'; },
    w => { w.jobs['e2e-shard'].strategy.matrix.shard[11] = 11; },
    w => { w.jobs['e2e-shard'].strategy['fail-fast'] = true; },
    w => { w.jobs['e2e-shard'].if = false; },
    w => { w.jobs['e2e-shard']['continue-on-error'] = true; },
    w => { w.jobs['e2e-shard'].steps.find(s => s.name === 'Run Playwright suite').if = false; },
    w => { w.jobs['e2e-shard'].steps.find(s => s.name === 'Run Playwright suite')['continue-on-error'] = true; },
    w => { w.jobs['e2e-shard'].steps.find(s => s.name === 'Run Playwright suite').run += ' --grep smoke'; },
    w => { delete w.jobs.e2e.if; },
    w => { w.jobs.e2e.needs = []; },
    w => { w.jobs.e2e.needs = ['e2e-shard']; },
    w => { w.jobs.e2e.steps[0].run = 'test "$SHARD_RESULT" = success'; },
    w => { w.jobs.e2e.steps[0].env.ACCEPTANCE_RESULT = 'success'; },
    w => { delete w.jobs['e2e-acceptance']; },
    w => { w.jobs['e2e-acceptance'].if = "github.event_name == 'push'"; },
    w => { w.jobs['e2e-acceptance']['continue-on-error'] = true; },
    w => { w.jobs['e2e-acceptance'].defaults = { run: { shell: 'bash {0}' } }; },
    w => { w.jobs.e2e.steps[0].run = 'true'; },
    w => { w.jobs.e2e['continue-on-error'] = true; },
  ]) {
    const changed = structuredClone(original);
    mutate(changed); write(root, workflowPath, changed);
    assert.throws(() => collectShardedPlaywrightBinding(root));
  }
});

const ownsCommand = command => step => step.run?.split('\n').some(line => line.trim() === command);

test('every E2E acceptance phase must stay present, unconditional and blocking', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mediflow-acceptance-selection-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workflowPath = '.github/workflows/e2e.yml';
  const original = load(fs.readFileSync(path.join(sourceRoot, workflowPath), 'utf8'));
  write(root, 'package.json', fs.readFileSync(path.join(sourceRoot, 'package.json'), 'utf8'));
  for (const command of E2E_ACCEPTANCE_COMMANDS) for (const [name, mutate] of [
    ['removed', (steps, index) => { steps.splice(index, 1); }],
    ['conditional', (steps, index) => { steps[index].if = 'matrix.shard == 7'; }],
    ['always', (steps, index) => { steps[index].if = 'always()'; }],
    ['disguised as the browser install', (steps, index) => { steps[index].if = "steps.playwright_cache.outputs.cache-hit != 'true'"; }],
    ['not blocking', (steps, index) => { steps[index]['continue-on-error'] = true; }],
    ['masked by its shell', (steps, index) => { steps[index].shell = 'bash -c "{0} || true"'; }],
    ['masked', (steps, index) => { steps[index].run = steps[index].run.replace(command, `${command} || true`); }],
    ['duplicated', (steps, index) => { steps.push(structuredClone(steps[index])); }],
  ]) {
    const changed = structuredClone(original);
    const { steps } = changed.jobs['e2e-acceptance'];
    mutate(steps, steps.findIndex(ownsCommand(command)));
    write(root, workflowPath, changed);
    assert.throws(() => collectShardedPlaywrightBinding(root), /e2e-acceptance/u, `${name}: ${command}`);
  }
});

test('the commands of the separate jobs still launch their real programs', () => {
  const { scripts } = JSON.parse(fs.readFileSync(path.join(sourceRoot, 'package.json'), 'utf8'));
  const expected = {
    'test:ui:cli': 'node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON e2e/ui-cli/main.ts',
    'e2e:gesti': 'node scripts/measure-web-gestures.mjs',
    'test:network:home-base-catalog-read': 'bash scripts/network-home-base-catalog-read-smoke.sh',
    'verify:therapy-status': 'node scripts/verify-therapy-status.mjs',
    'verify:formal-models': 'node scripts/verify-formal-models.mjs',
  };
  for (const [name, command] of Object.entries(expected)) assert.equal(scripts[name], command, name);
  const { jobs } = load(fs.readFileSync(path.join(sourceRoot, '.github/workflows/e2e.yml'), 'utf8'));
  const official = jobs['e2e-acceptance'].steps.find(step => step.name === 'Official UI production acceptance');
  assert.equal(official.env.MEDIFLOW_TEST_OFFICIAL_UI, '1');
  const formal = load(fs.readFileSync(path.join(sourceRoot, '.github/workflows/web-core.yml'), 'utf8')).jobs['web-core-formal'];
  assert.equal(formal.steps.find(step => step.run === 'npm run verify:therapy-status').env.MEDIFLOW_FORMAL_BASE_REF,
    '${{ github.event.pull_request.base.sha || github.event.before }}');
});

test('a failing command in any E2E acceptance phase fails its real step and closes the e2e gate', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mediflow-acceptance-failure-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { jobs } = load(fs.readFileSync(path.join(sourceRoot, '.github/workflows/e2e.yml'), 'utf8'));
  const phases = jobs['e2e-acceptance'].steps.filter(step => E2E_ACCEPTANCE_COMMANDS.some(command => ownsCommand(command)(step)));
  assert.equal(phases.length, 6);
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin);
  const stub = (name, body) => fs.writeFileSync(path.join(bin, name), `#!/bin/bash\n${body}\n`, { mode: 0o755 });
  stub('curl', 'exit 0');
  stub('mktemp', 'exec /usr/bin/mktemp -d "$STUB_ROOT/data.XXXXXX"');
  for (const name of ['npm', 'node']) stub(name, '[ "$*" != server.js ] || exec sleep 30\nif [ -n "$FAILING" ] && [[ "$*" == *"$FAILING"* ]]; then exit 7; fi');
  const execute = (step, failing) => spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', step.run], {
    cwd: root, encoding: 'utf8', timeout: 20_000,
    env: { ...process.env, ...step.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`, STUB_ROOT: root, RUNNER_TEMP: root,
      E2E_ISOLATED_STANDALONE_DIR: root, GITHUB_SHA: '0'.repeat(40), FAILING: failing },
  }).status;
  const gate = acceptance => spawnSync('bash', ['-e', '-c', jobs.e2e.steps[0].run], {
    env: { ...process.env, SHARD_RESULT: 'success', ACCEPTANCE_RESULT: acceptance } }).status;
  for (const step of phases) assert.equal(execute(step, ''), 0, step.name);
  assert.equal(gate('success'), 0);
  for (const failing of ['web-diary-revisions.jsonl', 'web-091.jsonl', 'e2e:gesti', 'prepare-e2e-db.mjs', 'official-ui.spec.ts',
    'test:inventory-browser', 'chatgpt-product-focused-tests.mjs', 'test:network:home-base-catalog-read']) {
    const statuses = phases.map(step => execute(step, failing));
    assert.equal(statuses.filter(status => status !== 0).length, 1, `${failing}: ${statuses}`);
    assert.notEqual(gate('failure'), 0);
  }
});

test('Web Core aggregate fails unless every parallel job succeeds', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mediflow-web-core-aggregate-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workflowPath = '.github/workflows/web-core.yml';
  const original = load(fs.readFileSync(path.join(sourceRoot, workflowPath), 'utf8'));
  write(root, workflowPath, original);
  assert.deepEqual(collectWebCoreAggregate(root).jobs['web-core'].needs, [...WEB_CORE_JOBS]);
  const gate = original.jobs['web-core'].steps[0];
  const results = ['success', 'failure', 'cancelled', 'skipped', ''];
  for (const staticResult of results) for (const formalResult of results) for (const unitResult of results) for (const runtimeResult of results) {
    const run = spawnSync('bash', ['-e', '-c', gate.run], {
      env: { ...process.env, STATIC_RESULT: staticResult, FORMAL_RESULT: formalResult, UNIT_RESULT: unitResult, RUNTIME_RESULT: runtimeResult } });
    assert.equal(run.status === 0, [staticResult, formalResult, unitResult, runtimeResult].every(result => result === 'success'));
  }
  for (const mutate of [
    w => { delete w.jobs['web-core'].if; },
    w => { w.jobs['web-core'].needs = ['web-core-static', 'web-core-unit']; },
    w => { w.jobs['web-core'].steps[0].run = 'true'; },
    w => { w.jobs['web-core'].steps[0].env.UNIT_RESULT = 'success'; },
    w => { w.jobs['web-core']['continue-on-error'] = true; },
    w => { delete w.jobs['web-core-runtime']; },
    w => { delete w.jobs['web-core-formal']; },
    w => { w.jobs['web-core-formal'].defaults = { run: { shell: 'bash {0}' } }; },
    w => { w.jobs['web-core'].steps[0].env.FORMAL_RESULT = 'success'; },
    ...['npm run verify:therapy-status', 'npm run verify:formal-models'].flatMap(command => [
      w => { w.jobs['web-core-formal'].steps = w.jobs['web-core-formal'].steps.filter(step => step.run !== command); },
      w => { w.jobs['web-core-formal'].steps.find(step => step.run === command).if = "github.event_name == 'push'"; },
      w => { w.jobs['web-core-formal'].steps.find(step => step.run === command)['continue-on-error'] = true; },
      w => { w.jobs['web-core-formal'].steps.find(step => step.run === command).shell = 'bash -c "{0} || true"'; },
      w => { w.jobs['web-core-formal'].steps.find(step => step.run === command).run += ' || true'; },
    ]),
    w => { w.jobs['web-core-unit'].if = false; },
    w => { w.jobs['web-core-static']['continue-on-error'] = true; },
  ]) {
    const changed = structuredClone(original);
    mutate(changed); write(root, workflowPath, changed);
    assert.throws(() => collectWebCoreAggregate(root));
  }
});

function write(root, file, value) {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), typeof value === 'string' ? value : JSON.stringify(value));
}
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'npm-selector-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const pkg = { scripts: {} };
  const workflows = {};
  for (const [i, suite] of EXPLICIT_NPM_SUITES.entries()) {
    const file = `synthetic/test-${i}.test.mjs`;
    pkg.scripts[suite.script] = `node --test ${file}`;
    write(root, file, 'throw new Error("test must not execute");');
    const workflow = workflows[suite.workflow] ??= { jobs: {} };
    const job = workflow.jobs[suite.job] ??= { 'runs-on': 'ubuntu-latest', steps: [] };
    job.steps.push({ run: `npm run ${suite.script}`, ...(suite.stepIf ? { if: suite.stepIf } : {}) });
  }
  const guards = workflows[claimsWorkflow].jobs['repository-guards'];
  write(root, guardManifest, guards.steps.map(step => [step.run]));
  guards.steps = [
    { id: 'install', run: 'npm ci && npm run prepare:dependencies' },
    { run: guardCall },
  ];
  pkg.scripts[guardScript] = guardScriptBody;
  write(root, 'package.json', pkg);
  for (const [file, workflow] of Object.entries(workflows)) write(root, file, workflow);
  return root;
}
function change(root, file, mutate) {
  const value = JSON.parse(fs.readFileSync(path.join(root, file), 'utf8'));
  mutate(value); write(root, file, value);
}

test('chat demo selects each CI suite, including card references', () => {
  const selections = collectSyntheticPluginSelections(sourceRoot);
  for (const [id, selection] of Object.entries(selections)) {
    assert.deepEqual(selection.errors, [], id);
    assert.ok(selection.files.length, id);
  }
  assert.deepEqual(selections['npm:chat-demo:test:card-desktop'].files, ['plugins/mediflow-chat-demo/test/card-desktop-regressions.mjs']);
  assert.deepEqual(selections['npm:chat-demo:test:card-desktop-negative'].files, ['plugins/mediflow-chat-demo/scripts/falsify-card-desktop.mjs']);
  assert.deepEqual(selections['npm:chat-demo:test:card-reference'].files, ['plugins/mediflow-chat-demo/test/card-reference.mjs']);
  assert.deepEqual(selections['npm:chat-demo:test:card-performance-negative'].files, ['plugins/mediflow-chat-demo/scripts/falsify-card-performance.mjs']);
});

test('chat demo rejects changed triggers, npm commands and missing card CI calls', t => {
  const workflowFile = '.github/workflows/chat-demo.yml';
  const packageFile = 'plugins/mediflow-chat-demo/package.json';
  const mutations = [
    { file: workflowFile, mutate: workflow => { workflow.on.pull_request.paths.pop(); }, script: 'test', error: /Required CI triggers changed/ },
    ...['test:card-reference', 'test:card-performance-negative', 'test:card-desktop', 'test:card-desktop-negative'].flatMap(script => [
      { file: workflowFile, mutate: workflow => { workflow.jobs['chat-demo'].steps = workflow.jobs['chat-demo'].steps.filter(step => step.run !== `npm run ${script}`); },
        script, error: /exactly one literal CI call/ },
      { file: packageFile, mutate: pkg => { pkg.scripts[script] += ' || true'; }, script, error: /Required npm command changed/ },
    ]),
  ];
  for (const mutation of mutations) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-demo-selector-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    for (const file of [workflowFile, packageFile]) {
      const value = load(fs.readFileSync(path.join(sourceRoot, file), 'utf8'), { schema: JSON_SCHEMA });
      if (file === mutation.file) mutation.mutate(value);
      write(root, file, value);
    }
    const selection = collectSyntheticPluginSelections(root)[`npm:chat-demo:${mutation.script}`];
    assert.deepEqual(selection.files, []);
    assert.equal(selection.binding, null);
    assert.match(selection.errors.join('\n'), mutation.error);
  }
});
function bindingChange(root, mutate) {
  change(root, workflowPath, workflow => mutate(workflow, workflow.jobs['headless-contracts'], workflow.jobs['headless-contracts'].steps[0]));
}
function rejected(root, pattern) {
  const result = collectExplicitNpmSelections(root);
  assert.deepEqual(result[suiteId].files, []);
  assert.equal(result[suiteId].binding, null);
  assert.match(result[suiteId].errors.join('\n'), pattern);
}

function claimsFixture(t) {
  const root = fixture(t);
  write(root, claimsFile, 'throw new Error("Claims guard must not execute");');
  change(root, 'package.json', pkg => { pkg.scripts['check:claims'] = `node ${claimsFile}`; });
  change(root, guardManifest, groups => { groups.push(['npm run check:claims', claimsCall]); });
  return root;
}
function claimsChange(root, mutate) {
  change(root, claimsWorkflow, workflow => {
    const job = workflow.jobs['repository-guards']; mutate(job, job.steps.at(-1));
  });
}
function claimsRejected(root, pattern) {
  const selection = collectClaimsSelfTestSelection(root);
  assert.deepEqual(selection.files, []); assert.equal(selection.binding, null);
  assert.match(selection.errors.join('\n'), pattern);
}

test('Claims self-test selects the actual guard and records the argument-bearing CI call separately', () => {
  const selection = collectClaimsSelfTestSelection(sourceRoot);
  assert.deepEqual(selection.files, [claimsFile]);
  assert.deepEqual(selection.errors, []);
  assert.deepEqual(selection.binding.commands, ['check:claims', 'check:claims -- --self-test']);
  assert.equal(selection.binding.job, 'repository-guards');
  assert.equal(selection.binding.stepIf, null);
});

test('Claims self-test requires its exact arguments once and rejects ordinary scans or shell mentions', t => {
  for (const run of [undefined, 'npm run check:claims', 'npm run check:claims --self-test',
    'npm run check:claims -- --selftest', `${claimsCall} --filter=one`, `${claimsCall} || true`,
    `# ${claimsCall}`, `echo ${claimsCall}`, `if true; then\n${claimsCall}\nfi`,
    `cat <<EOF\n${claimsCall}\nEOF`, `${claimsCall}\nexit 0`, `${claimsCall}\n${claimsCall}`,
    `${claimsCall}\nnpm run check:other -- --self-test`,
  ]) {
    const root = claimsFixture(t);
    change(root, guardManifest, groups => { groups[groups.length - 1] = run ? run.split('\n') : []; });
    claimsRejected(root, /mancanti|non supportato|duplicato|command or companion missing/);
  }
  const root = claimsFixture(t);
  claimsChange(root, job => { job.steps.push({ run: claimsCall }); });
  claimsRejected(root, /deve eseguire una sola volta/);
});

test('Claims self-test missing or changed npm entrypoint never promotes the guard file', t => {
  for (const command of [undefined, '', `node ${claimsFile} --filter=one`, `node ${claimsFile} || true`]) {
    const root = claimsFixture(t);
    change(root, 'package.json', pkg => { pkg.scripts['check:claims'] = command; });
    claimsRejected(root, /Required npm command changed or missing/);
  }
});

test('Claims self-test rejects missing, nonregular or out-of-root guard paths', t => {
  for (const mutate of [
    root => fs.unlinkSync(path.join(root, claimsFile)),
    root => { fs.unlinkSync(path.join(root, claimsFile)); fs.mkdirSync(path.join(root, claimsFile)); },
    root => {
      const outside = claimsFixture(t);
      fs.rmSync(path.join(root, 'scripts'), { recursive: true });
      fs.symlinkSync(path.join(outside, 'scripts'), path.join(root, 'scripts'), process.platform === 'win32' ? 'junction' : 'dir');
    },
  ]) {
    const root = claimsFixture(t); mutate(root);
    claimsRejected(root, /ENOENT|Not a regular file|Path escapes root/);
  }
});

test('Claims argument-bearing call retains CI disabled, failure and execution-context guards', t => {
  for (const level of ['job', 'step']) for (const [key, value] of [
    ['if', false], ['continue-on-error', true], ['working-directory', 'other'], ['shell', 'python {0}'],
  ]) {
    const root = claimsFixture(t);
    claimsChange(root, (job, step) => {
      if (level === 'job' && ['working-directory', 'shell'].includes(key)) job.defaults = { run: { [key]: value } };
      else (level === 'job' ? job : step)[key] = value;
    });
    claimsRejected(root, /deve eseguire una sola volta/);
  }
});

test('Claims collection neither reads or imports guard code nor scans directories or launches children', t => {
  const root = claimsFixture(t);
  const source = `
import fs from 'node:fs';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
const forbidden = () => { throw new Error('UNEXPECTED_CLAIMS_EXECUTION_OR_SCAN'); };
const read = fs.readFileSync;
fs.readFileSync = (file, ...args) => {
  if (String(file).endsWith('check-claims-guard.mjs')) forbidden();
  return read(file, ...args);
};
fs.readdirSync = forbidden;
for (const name of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync']) childProcess[name] = forbidden;
syncBuiltinESMExports();
const { collectClaimsSelfTestSelection } = await import(${JSON.stringify(new URL('./explicit-npm-test-selection.mjs', import.meta.url).href)});
const result = collectClaimsSelfTestSelection(${JSON.stringify(root)});
if (result.errors.length) throw new Error(result.errors.join('\\n'));
console.log(JSON.stringify(result.files));`;
  const result = spawnSync(process.execPath, ['--input-type=module', '-'], {
    input: source, encoding: 'utf8', env: { ...process.env, NODE_OPTIONS: '', NODE_PATH: '' }, timeout: 10_000,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), [claimsFile]);
});

test('required npm script bodies and CI bindings select the actual independent expected paths', () => {
  const actual = collectExplicitNpmSelections(sourceRoot);
  assert.deepEqual(Object.fromEntries(Object.entries(actual).map(([id, value]) => [id, value.files])), {
    'npm:test:launcher-helpers': ['scripts/launcher-helpers.test.mjs', 'scripts/windows-system-command.test.mjs'],
    'npm:test:release-usage': ['scripts/check-release-usage.test.mjs'],
    'npm:test:repository-guards': ['scripts/repository-guards.test.mjs'],
    'npm:test:privacy-sentinels': ['scripts/check-privacy-sentinels.test.mjs'],
    'npm:test:markdown-index': ['scripts/check-markdown-index.test.mjs'],
    'npm:test:formal-coverage': ['scripts/check-formal-coverage.test.mjs'],
    'npm:test:test-vacuity': ['scripts/check-test-vacuity.test.mjs'],
    'npm:test:clinical-scent': ['scripts/check-clinical-scent.test.mjs'],
    'npm:test:usage-dashboard': ['scripts/build-usage-dashboard.test.mjs', 'scripts/assisted-development-disclosure.test.mjs', 'scripts/collect-development-usage.test.mjs'],
    'npm:test:database-import-boundary': ['scripts/check-database-import-boundary.test.mjs'],
    'npm:test:fabric-generative-runtime-crosswalk': ['scripts/check-fabric-generative-runtime-crosswalk.test.mjs'],
    'npm:test:lume-tokens': ['scripts/check-lume-tokens.test.mjs'],
    'npm:test:new-comments': ['scripts/check-new-comments.test.mjs'],
    'npm:test:use-effect-ratchet': ['scripts/use-effect-ratchet.test.mjs'],
    'npm:test:size-ratchet': ['scripts/check-size-ratchet.test.mjs'],
    'npm:test:raw-error-message': ['scripts/check-raw-error-message.test.mjs'],
    'npm:test:defect-registry': ['scripts/check-defect-registry.test.mjs'],
    'npm:test:strict-ai-ratchet': ['scripts/check-strict-ai-ratchet.test.mjs'],
    'npm:test:button-system': ['scripts/check-button-system.test.mjs'],
    'npm:test:pairing-state-writers': ['scripts/check-pairing-state-writers.test.mjs'],
    'npm:test:test-fake-schema-ratchet': ['scripts/check-test-fake-schema-ratchet.test.mjs'],
    'npm:test:attachment-currentness-writers': ['scripts/check-attachment-currentness-writers.test.mjs'],
    'npm:test:anydoc-local-only': ['scripts/check-anydoc-local-only.test.mjs'],
    'npm:test:ci-guards-wired': ['scripts/check-ci-guards-wired.test.mjs'],
    'npm:test:seatbelt-profiles': ['scripts/check-seatbelt-profiles.test.mjs'],
    'npm:test:public-sanitization': ['scripts/check-public-sanitization.test.mjs'],
    'npm:test:local-voice-binary': ['scripts/check-local-voice-binary.test.mjs'],
    'npm:test:dossier-conformance-corpus': ['scripts/check-dossier-conformance-corpus.test.mjs'],
  });
  for (const suite of Object.values(actual)) assert.deepEqual(suite.errors, []);
  assert.deepEqual(actual[suiteId].binding.matrix.os, ['ubuntu-22.04', 'windows-latest', 'macos-latest']);
  assert.equal(actual[suiteId].binding.shell, null);
  assert.deepEqual(actual['npm:test:formal-coverage'].binding.commands, ['check:formal-coverage', 'test:formal-coverage']);
  assert.deepEqual(actual['npm:test:test-vacuity'].binding.commands, ['test:test-vacuity', 'check:test-vacuity']);
  assert.deepEqual(actual['npm:test:usage-dashboard'].binding.commands, ['test:usage-dashboard', 'check:usage-dashboard']);
  assert.deepEqual(actual['npm:test:new-comments'].binding.commands, ['test:new-comments', 'check:new-comments']);
  assert.deepEqual(actual['npm:test:use-effect-ratchet'].binding.commands, ['test:use-effect-ratchet', 'check:use-effect-ratchet']);
  assert.deepEqual(actual['npm:test:size-ratchet'].binding.commands, ['test:size-ratchet', 'check:size-ratchet']);
  assert.deepEqual(actual['npm:test:raw-error-message'].binding.commands, ['test:raw-error-message', 'check:raw-error-message']);
  assert.deepEqual(actual['npm:test:defect-registry'].binding.commands, ['test:defect-registry', 'check:defect-registry -- --base-ref origin/main']);
  assert.deepEqual(actual['npm:test:strict-ai-ratchet'].binding.commands, ['test:strict-ai-ratchet', 'check:strict-ai-ratchet']);
  assert.deepEqual(actual['npm:test:button-system'].binding.commands, ['test:button-system', 'check:button-system']);
  assert.deepEqual(actual['npm:test:pairing-state-writers'].binding.commands, ['test:pairing-state-writers', 'check:pairing-state-writers']);
  assert.deepEqual(actual['npm:test:test-fake-schema-ratchet'].binding.commands, ['test:test-fake-schema-ratchet', 'check:test-fake-schema-ratchet']);
  assert.deepEqual(actual['npm:test:attachment-currentness-writers'].binding.commands, ['test:attachment-currentness-writers', 'check:attachment-currentness-writers']);
  assert.deepEqual(actual['npm:test:anydoc-local-only'].binding.commands, ['test:anydoc-local-only', 'check:anydoc-local-only']);
  assert.deepEqual(actual['npm:test:ci-guards-wired'].binding.commands, ['test:ci-guards-wired', 'check:ci-guards-wired']);
  assert.deepEqual(actual['npm:test:dossier-conformance-corpus'].binding.commands, ['test:dossier-conformance-corpus', 'check:dossier-conformance-corpus']);
  assert.equal(collectUnitTestFiles(sourceRoot).filter(file => file === 'scripts/explicit-npm-test-selection.test.mjs').length, 1);
});

test('selection is inert, ordered, and records CI conditions without claiming execution', t => {
  const root = fixture(t);
  write(root, 'synthetic/second.test.mjs', 'throw 2;');
  change(root, 'package.json', pkg => { pkg.scripts[target] += ' synthetic/second.test.mjs'; });
  bindingChange(root, (workflow, job, step) => {
    job.if = '${{ needs.prepare.result == \'success\' }}'; job.needs = ['prepare'];
    job.strategy = { matrix: { os: ['ubuntu-latest', 'windows-latest'] } };
    step.if = '${{ !cancelled() }}';
    step.run = '# before\nnpm run check:other\n\nnpm run test:launcher-helpers\n# after';
  });
  const result = collectExplicitNpmSelections(root)[suiteId];
  assert.deepEqual(result.files, ['synthetic/test-0.test.mjs', 'synthetic/second.test.mjs']);
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.binding.needs, ['prepare']);
  assert.equal(result.binding.stepIf, '${{ !cancelled() }}');
  assert.equal(result.binding.jobIf, '${{ needs.prepare.result == \'success\' }}');
});

test('missing, empty and nonliteral commands fail without partial selection', t => {
  for (const command of [undefined, '', 'node --test', 'node --test ',
    'node --test synthetic/test-0.test.mjs --test-name-pattern=one',
    'node --test synthetic/test-0.test.mjs || true', 'node --test synthetic/*.mjs',
    'node --test $TEST_FILE', 'node --test "synthetic/test-0.test.mjs"',
    'node --test ../outside.test.mjs', 'node --test /outside.test.mjs',
    'node --test synthetic//test-0.test.mjs', 'node --test synthetic/./test-0.test.mjs',
    'node --test synthetic/test-0.test.mjs\nnode --test other.mjs',
    'node --test synthetic/test-0.test.mjs\u0000', 'node --test synthetic/test-0.test.mjs ',
  ]) {
    const root = fixture(t);
    change(root, 'package.json', pkg => { pkg.scripts[target] = command; });
    rejected(root, /Unsupported or missing|Unsupported literal/);
  }
});

test('missing, nonregular, duplicate and escaping files fail', t => {
  for (const mutate of [
    root => fs.unlinkSync(path.join(root, 'synthetic/test-0.test.mjs')),
    root => { fs.unlinkSync(path.join(root, 'synthetic/test-0.test.mjs')); fs.mkdirSync(path.join(root, 'synthetic/test-0.test.mjs')); },
    root => change(root, 'package.json', pkg => { pkg.scripts[target] += ' synthetic/test-0.test.mjs'; }),
    root => { fs.symlinkSync(path.join(root, 'synthetic'), path.join(root, 'alias'), process.platform === 'win32' ? 'junction' : 'dir'); change(root, 'package.json', pkg => { pkg.scripts[target] += ' alias/test-0.test.mjs'; }); },
    root => { fs.renameSync(path.join(root, 'synthetic'), path.join(root, 'outside')); fs.symlinkSync(os.tmpdir(), path.join(root, 'synthetic'), process.platform === 'win32' ? 'junction' : 'dir'); },
  ]) {
    const root = fixture(t); mutate(root);
    rejected(root, /ENOENT|Not a regular file|Duplicate test path|Path escapes root/);
  }
});

test('a test file no command names stays unselected until a command names it', t => {
  const root = fixture(t);
  write(root, 'synthetic/second.test.mjs', 'throw 2;');
  const files = ['synthetic/test-0.test.mjs', 'synthetic/second.test.mjs'];
  const check = () => checkTestSelection(files, { [suiteId]: collectExplicitNpmSelections(root)[suiteId] }, []).errors.join('\n');
  assert.match(check(), /TEST_NOT_SELECTED: synthetic\/second/);
  change(root, 'package.json', pkg => { pkg.scripts[target] += ' synthetic/second.test.mjs'; });
  assert.equal(check(), '');
});

test('CI requires a unique complete literal run block, never a substring', t => {
  for (const run of [undefined, '# npm run test:launcher-helpers', 'echo npm run test:launcher-helpers',
    'npm run test:launcher-helpers || true', 'npm run test:launcher-helpers -- --test-name-pattern=one',
    'if true; then\nnpm run test:launcher-helpers\nfi',
    'cat <<EOF\nnpm run test:launcher-helpers\nEOF',
    'npm run test:launcher-helpers\nexit 0', 'npm run test:launcher-helpers \\\n',
    'npm run test:launcher-helpers\nnpm run test:launcher-helpers']) {
    const root = fixture(t);
    bindingChange(root, (workflow, job, step) => { step.run = run; });
    rejected(root, /exactly one literal CI call/);
  }
});

test('disabled or failure-ignoring jobs and steps are not valid bindings', t => {
  for (const level of ['job', 'step']) for (const [key, value] of [
    ['if', false], ['if', 'false'], ['if', '${{ false }}'], ['if', {}],
    ['continue-on-error', true], ['continue-on-error', '${{ matrix.optional }}'],
  ]) {
    const root = fixture(t);
    bindingChange(root, (workflow, job, step) => { (level === 'job' ? job : step)[key] = value; });
    rejected(root, /Disabled|Unsupported/);
  }
});

test('working directory and shell resolve step over job over workflow', t => {
  for (const level of ['workflow', 'job', 'step']) for (const [key, value] of [['working-directory', 'other'], ['shell', 'python {0}']]) {
    const root = fixture(t);
    bindingChange(root, (workflow, job, step) => {
      if (level === 'step') step[key] = value;
      else (level === 'job' ? job : workflow).defaults = { run: { [key]: value } };
    });
    rejected(root, /repository root|Unsupported CI binding shell/);
  }
  const root = fixture(t);
  bindingChange(root, (workflow, job, step) => {
    workflow.defaults = { run: { 'working-directory': 'other', shell: 'python {0}' } };
    job.defaults = { run: { 'working-directory': '.', shell: 'bash' } };
    step.shell = 'pwsh';
  });
  const result = collectExplicitNpmSelections(root)[suiteId];
  assert.deepEqual(result.errors, []);
  assert.equal(result.binding.shell, 'pwsh'); assert.equal(result.binding.workingDirectory, '.');
});

test('invalid YAML, duplicate keys, merges, missing job or files remain required errors', t => {
  for (const value of ['[', 'jobs: {}\njobs: {}', 'jobs: {headless-contracts: {<<: {steps: []}}}', 'a: &a {b: *a}', '{}']) {
    const root = fixture(t); write(root, workflowPath, value);
    rejected(root, /unexpected|duplicated|merge keys|Cyclic|Missing CI job/);
  }
  for (const file of ['package.json', workflowPath]) {
    const root = fixture(t); fs.unlinkSync(path.join(root, file)); rejected(root, /ENOENT/);
  }
});

test('package and workflow readers reject nonregular, escaping and invalid UTF-8 sources', t => {
  for (const file of ['package.json', workflowPath]) {
    const root = fixture(t); fs.unlinkSync(path.join(root, file)); fs.mkdirSync(path.join(root, file));
    rejected(root, /Not a regular file/);
  }
  const root = fixture(t); fs.writeFileSync(path.join(root, 'package.json'), Buffer.from([0xff]));
  rejected(root, /encoded data/);
  const outside = fixture(t);
  const escaped = fixture(t);
  fs.rmSync(path.join(escaped, '.github'), { recursive: true });
  fs.symlinkSync(path.join(outside, '.github'), path.join(escaped, '.github'), process.platform === 'win32' ? 'junction' : 'dir');
  rejected(escaped, /Path escapes root/);
});

test('module import performs no discovery, subprocess or test execution', t => {
  const root = fixture(t);
  const result = spawnSync(process.execPath, ['--input-type=module', '--eval', `await import(${JSON.stringify(new URL('./explicit-npm-test-selection.mjs', import.meta.url).href)})`], {
    cwd: root, encoding: 'utf8', env: { ...process.env, NODE_OPTIONS: '', NODE_PATH: '' }, timeout: 10_000,
  });
  assert.equal(result.status, 0, result.stderr); assert.equal(result.stdout, ''); assert.equal(result.stderr, '');
  assert.deepEqual(collectExplicitNpmNodeTests(root, target), ['synthetic/test-0.test.mjs']);
});

test('known runner binding requires the exact npm command and the same CI guards', t => {
  const root = fixture(t);
  const suite = { script: target, workflow: workflowPath, job: 'headless-contracts' };
  const expected = 'node scripts/known-runner.mjs';
  change(root, 'package.json', pkg => { pkg.scripts[target] = expected; });
  assert.deepEqual(collectNpmScriptBinding(root, suite, expected).commands, [target]);
  for (const command of [undefined, '', expected + ' --filter=one', expected + ' || true', 'node scripts/other.mjs']) {
    change(root, 'package.json', pkg => { pkg.scripts[target] = command; });
    assert.throws(() => collectNpmScriptBinding(root, suite, expected), /command changed or missing/);
  }
  change(root, 'package.json', pkg => { pkg.scripts[target] = expected; });
  bindingChange(root, (workflow, job, step) => { step.if = false; });
  assert.throws(() => collectNpmScriptBinding(root, suite, expected), /Disabled step if/);
});


test('required guard self-tests select real entrypoints and preserve exact CI provenance', () => {
  const selections = collectGuardSelfTestSelections(sourceRoot);
  assert.deepEqual(Object.fromEntries(Object.entries(selections).map(([id, value]) => [id, value.files])), {
    'npm:check:claims:self-test': ['scripts/check-claims-guard.mjs'],
    'npm:check:schema-writers:self-test': ['scripts/check-schema-writers.mjs'],
    'npm:check:ai-clinical-writes:self-test': ['scripts/check-ai-clinical-write-gate.mjs'],
    'npm:check:api-error-leak:self-test': ['scripts/check-api-error-leak.mjs'],
    'npm:check:apple-app-version:self-test': ['scripts/check-apple-app-version.mjs'],
    'npm:check:openapi:drift:self-test': ['scripts/check-openapi-drift.mjs'],
  });
  for (const [id, selection] of Object.entries(selections)) {
    assert.deepEqual(selection.errors, []);
    assert.equal(selection.binding.workflow, claimsWorkflow);
    assert.equal(selection.binding.job, 'repository-guards');
    const script = id.slice(4, -':self-test'.length);
    assert.deepEqual(selection.binding.commands, [script === 'check:openapi:drift'
      ? 'check:openapi:drift -- --base-ref origin/main' : script, `${script} -- --self-test`]);
    assert.equal(selection.binding.stepIf, null);
  }
});

function guardFixture(t, suite) {
  const root = fixture(t);
  write(root, suite.file, 'throw new Error("Guard must not execute during selection");');
  change(root, 'package.json', pkg => { pkg.scripts[suite.script] = `node ${suite.file}`; });
  change(root, guardManifest, groups => {
    groups.push([`npm run ${suite.companionCall ?? suite.script}`, `npm run ${suite.script} -- --self-test`]);
  });
  return root;
}

test('each new guard fails closed for missing self-test, changed npm body or duplicate self-test', t => {
  for (const suite of GUARD_SELF_TEST_SUITES.slice(1)) {
    const call = `npm run ${suite.script} -- --self-test`;
    for (const mutate of [
      root => change(root, guardManifest, groups => { groups.at(-1).pop(); }),
      root => change(root, 'package.json', pkg => { pkg.scripts[suite.script] += ' --filter=one'; }),
      root => change(root, guardManifest, groups => { groups.push([call]); }),
    ]) {
      const root = guardFixture(t, suite);
      assert.deepEqual(collectGuardSelfTestSelections(root)[suite.id].files, [suite.file]);
      mutate(root);
      const selection = collectGuardSelfTestSelections(root)[suite.id];
      assert.deepEqual(selection.files, []);
      assert.equal(selection.binding, null);
      assert.match(selection.errors.join('\n'), /Required npm command changed or missing|command or companion missing|duplicato/);
    }
  }
});

test('OpenAPI companion arguments are exact and restricted to its own self-test binding', t => {
  const suite = GUARD_SELF_TEST_SUITES.find(suite => suite.script === 'check:openapi:drift');
  for (const companion of ['check:openapi:drift -- --base-ref other',
    'check:openapi:drift -- --base-ref origin/main || true', 'check:other -- --base-ref origin/main']) {
    const root = guardFixture(t, suite);
    change(root, guardManifest, groups => { groups.at(-1)[0] = `npm run ${companion}`; });
    assert.match(collectGuardSelfTestSelections(root)[suite.id].errors.join('\n'), /non supportato/);
  }
  const root = claimsFixture(t);
  change(root, guardManifest, groups => { groups.at(-1)[0] = `npm run ${suite.companionCall}`; });
  claimsRejected(root, /command or companion missing/);
});
