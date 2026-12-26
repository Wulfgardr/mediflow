import test from 'node:test';
import assert from 'node:assert/strict';
import { checkTestSelection, collectUnitSelection, discoverTestFiles, existingListedPaths, readCheckoutSource } from './check-test-selection.mjs';
import { collectNativeToolSelections } from './native-tool-test-selection.mjs';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const exclusion = (path) => ({ path, reason: 'synthetic helper', owner: '@synthetic' });

test('pending source deletions do not crash discovery and deleted selected tests still fail', t => {
  const root = mkdtempSync(path.join(tmpdir(), 'mediflow-selection-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(path.join(root, 'retired.command'), 'echo example');
  rmSync(path.join(root, 'retired.command'));
  const discovered = discoverTestFiles(['retired.command', 'removed.test.mjs'], file => readCheckoutSource(root, file));
  assert.deepEqual(discovered, ['removed.test.mjs']);
  assert.ok(checkTestSelection(discovered, {}, []).errors.includes('TEST_NOT_SELECTED: removed.test.mjs'));
});

test('a test is found by its name or by the framework it loads, nothing else is', () => {
  const sources = {
    'lib/a.test.ts': '', 'e2e/b.spec.ts': '', 'native/CoreTests.swift': '',
    'scripts/harness.mjs': "import test from 'node:test';",
    'scripts/build.mjs': "import fs from 'node:fs';",
    'docs/guide.test.md': '', 'public/logo.svg': "from 'node:test'",
  };
  assert.deepEqual(discoverTestFiles(Object.keys(sources), (file) => sources[file]),
    ['docs/guide.test.md', 'e2e/b.spec.ts', 'lib/a.test.ts', 'native/CoreTests.swift', 'scripts/harness.mjs']);
});


test('a new or renamed test that no suite takes fails, and so does a stale or contradicted exclusion', () => {
  const suites = { unit: { files: ['lib/a.test.ts'], errors: [] } };
  const errors = (files, selections = suites, exclusions = []) => checkTestSelection(files, selections, exclusions).errors;
  assert.deepEqual(errors(['lib/a.test.ts']), []);
  assert.deepEqual(errors(['lib/a.test.ts', 'lib/new.test.ts']), ['TEST_NOT_SELECTED: lib/new.test.ts']);
  assert.deepEqual(errors(['lib/renamed.test.ts']), ['TEST_NOT_SELECTED: lib/renamed.test.ts', 'SELECTED_NOT_A_TEST: lib/a.test.ts']);
  assert.deepEqual(errors(['lib/a.test.ts', 'lib/support.ts'], suites, [exclusion('lib/support.ts')]), []);
  assert.deepEqual(errors(['lib/a.test.ts'], suites, [exclusion('lib/gone.ts')]), ['STALE_EXCLUSION: lib/gone.ts']);
  assert.deepEqual(errors(['lib/a.test.ts'], suites, [exclusion('lib/a.test.ts')]), ['EXCLUDED_BUT_SELECTED: lib/a.test.ts']);
  assert.deepEqual(errors(['lib/a.test.ts', 'lib/support.ts'], suites, [{ path: 'lib/support.ts', reason: ' ', owner: '@synthetic' }]),
    ['INVALID_EXCLUSION: "lib/support.ts"', 'TEST_NOT_SELECTED: lib/support.ts']);
});

test('an empty or failing selector fails instead of silently selecting nothing', () => {
  const errors = checkTestSelection([], { empty: { files: [], errors: [] }, broken: { files: [], errors: ['unreadable'] } }, []).errors;
  assert.deepEqual(errors, ['EMPTY_SELECTION: empty', 'INCOMPLETE_SELECTION: broken: unreadable', 'EMPTY_SELECTION: broken']);
});

test('a deleted file still listed by git is not read as a test', () => {
  const present = new Set(['lib/kept.test.ts']);
  assert.deepEqual(existingListedPaths('lib/kept.test.ts\0lib/deleted.test.ts\0', (file) => present.has(file)), ['lib/kept.test.ts']);
});

const sourceRoot = fileURLToPath(new URL('..', import.meta.url));

test('unit inventory follows the npm script and the unconditional Web Core CI step', () => {
  const selection = collectUnitSelection(sourceRoot);
  assert.deepEqual(selection.errors, []);
  assert.ok(selection.files.includes('scripts/run-strip-types.test.mjs'));
});

test('unit inventory fails when the workflow skips the suite or npm changes its runner', t => {
  const root = mkdtempSync(path.join(tmpdir(), 'mediflow-unit-ci-selection-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workflow = path.join(root, '.github/workflows/web-core.yml');
  mkdirSync(path.dirname(workflow), { recursive: true });
  const pkg = path.join(root, 'package.json');
  const source = readFileSync(path.join(sourceRoot, '.github/workflows/web-core.yml'), 'utf8');
  const unitCall = 'npm run test:unit -- --shard=${{ matrix.shard }}/4';
  for (const [workflowSource, npmCommand, error] of [
    [source.replace(unitCall, 'echo skipped'), 'node scripts/run-unit-suite.mjs',
      'Expected exactly one literal CI call: test:unit; found 0'],
    [source.replace(unitCall, 'npm run test:unit'), 'node scripts/run-unit-suite.mjs',
      'Expected exactly one literal CI call: test:unit; found 0'],
    [source.replace('        shard: [1, 2, 3, 4]', '        shard: [1, 2, 3]'), 'node scripts/run-unit-suite.mjs',
      'Incomplete unit shard matrix'],
    [source.replace('    needs: [web-core-static, web-core-formal, web-core-unit, web-core-runtime]', '    needs: [web-core-static, web-core-formal, web-core-runtime]'),
      'node scripts/run-unit-suite.mjs', 'Aggregate must require success from every job: web-core-static, web-core-formal, web-core-unit, web-core-runtime'],
    [source.replace(' && test "$UNIT_RESULT" = success', ''), 'node scripts/run-unit-suite.mjs',
      'Aggregate must require success from every job: web-core-static, web-core-formal, web-core-unit, web-core-runtime'],
    [source.replace('  web-core-unit:\n', '  web-core-unit:\n    continue-on-error: true\n'), 'node scripts/run-unit-suite.mjs',
      'Unsupported job continue-on-error'],
    [source.replace('  web-core-static:\n', "  web-core-static:\n    if: github.event_name == 'push'\n"), 'node scripts/run-unit-suite.mjs',
      'CI job missing or conditional: web-core-static'],
    [source.replace('      - name: Unit tests\n', "      - name: Unit tests\n        if: github.event_name == 'push'\n"),
      'node scripts/run-unit-suite.mjs', 'Unit CI job and step must run unconditionally'],
    [source, 'node --test scripts/one.test.mjs', 'Required npm command changed or missing: test:unit'],
  ]) {
    writeFileSync(workflow, workflowSource);
    writeFileSync(pkg, JSON.stringify({ scripts: { 'test:unit': npmCommand } }));
    const selection = collectUnitSelection(root);
    assert.deepEqual(selection.files, []);
    assert.deepEqual(checkTestSelection([], { unit: selection }, []).errors,
      [`INCOMPLETE_SELECTION: unit: ${error}`, 'EMPTY_SELECTION: unit']);
  }
});

const appleWorkflow = '.github/workflows/apple-native.yml';
const mobileUiFiles = [
  'MediFlowMobileAppUITests.swift',
  'MobilePairedStatusOverrideUITests.swift',
  'MobileVisitProductUITests.swift',
  'UIReadiness.swift',
].map(file => `native/MediFlowAppleApp/Tests/MediFlowMobileAppUITests/${file}`);

function xcodeFixture(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'mediflow-xcode-selection-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const file of [appleWorkflow, 'native/MediFlowAppleApp/project.yml',
    'scripts/generate-apple-xcodeproj.sh', ...mobileUiFiles]) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), readFileSync(path.join(sourceRoot, file)));
  }
  return root;
}

test('Xcode mobile UI selects all Swift files and shared readiness support with the reported-retry CI argv', t => {
  const selection = collectNativeToolSelections(xcodeFixture(t))['xcode:mobile-ui'];
  assert.deepEqual(selection.errors, []);
  assert.deepEqual(selection.files, mobileUiFiles);
  assert.deepEqual(selection.binding.ipadOnlyTesting, [
    'testTabsPreservePatientWorkspaceAndDraftOnIPad',
    'testAccessibilityDynamicTypeUsesSinglePatientColumnOnIPad',
    'testIPadListColumnFollowsTheContainerAcrossRotation',
    'testScaleDraftKeepsOriginalPatientWhenSelectionChanges',
    'testScaleRequiresSelectedPatientAndCanCancel',
    'testScaleFormSubmitsAndAppearsInDiary',
    'testIPadKeepsTheOpenChartAcrossRotation',
    'testEveryIPadTabOpensAReadableSurface',
  ].map(name => `MediFlowMobileAppUITests/MediFlowMobileAppUITests/${name}`));
  assert.deepEqual(checkTestSelection(mobileUiFiles, { 'xcode:mobile-ui': selection }, []).errors, []);
});

test('Xcode mobile UI rejects divergent argv instead of claiming source coverage', async t => {
  const expansion = '"${only_testing[@]}"';
  for (const [name, original, replacement] of [
    ['retries removed', '-retry-tests-on-failure -test-iterations 2', ''],
    ['more retries', '-test-iterations 2', '-test-iterations 3'],
    ['result bundle disconnected', '.xcresult"', '.other.xcresult"'],
    ['additional argument', expansion, `${expansion} -quiet`],
    ['test omitted', expansion, `${expansion} -skip-testing:MediFlowMobileAppUITests/MobileVisitProductUITests`],
    ['target narrowed', expansion, '-only-testing:MediFlowMobileAppUITests/MediFlowMobileAppUITests'],
    ['iPad filters disconnected', expansion, ''],
    ['iPhone halves no longer complementary', '-skip-testing:MediFlowMobileAppUITests/MobileVisitProductUITests',
      '-skip-testing:MediFlowMobileAppUITests/MobileFoldUITests'],
    ['visit half narrowed', '-only-testing:MediFlowMobileAppUITests/MobileVisitProductUITests)',
      '-only-testing:MediFlowMobileAppUITests/MobileVisitProductUITests/testMissing)'],
  ]) {
    await t.test(name, child => {
      const root = xcodeFixture(child);
      const file = path.join(root, appleWorkflow);
      const source = readFileSync(file, 'utf8');
      assert.ok(source.includes(original));
      writeFileSync(file, source.replace(original, replacement));
      const selection = collectNativeToolSelections(root)['xcode:mobile-ui'];
      assert.deepEqual(selection.files, []);
      assert.deepEqual(selection.errors, ['Xcode UI argv changed']);
      assert.deepEqual(checkTestSelection(mobileUiFiles, { 'xcode:mobile-ui': selection }, []).errors, [
        'INCOMPLETE_SELECTION: xcode:mobile-ui: Xcode UI argv changed',
        'EMPTY_SELECTION: xcode:mobile-ui',
        ...mobileUiFiles.map(file => `TEST_NOT_SELECTED: ${file}`),
      ]);
    });
  }
});

test('the class that splits the iPhone jobs exists in the UI test target', () => {
  const source = readFileSync(path.join(sourceRoot, mobileUiFiles.find(name => name.endsWith('MobileVisitProductUITests.swift'))), 'utf8');
  assert.match(source, /^final class MobileVisitProductUITests: XCTestCase\b/mu);
});
