import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import { changedFiles, extractStrings, FULL_SUITE_TRIGGERS, fullSuiteReasons, graphStrings, resolveReference, selectUnitTests } from './verify-diff.mjs';

const root = path.resolve(import.meta.dirname, '..');

test('configuration and infrastructure changes always fall back to the full suite', () => {
  for (const file of ['package.json', 'package-lock.json', 'tsconfig.json', 'tsconfig.typecheck.json', 'packages/patient-profile-contracts/tsconfig.json',
    'next.config.ts', 'eslint.config.mjs', 'scripts/run-strip-types.mjs', 'scripts/register-strip-types-loader.mjs',
    'scripts/unit-test-selection.mjs', 'scripts/playwright-test-selection.mjs', 'scripts/test-shard-selection.mjs', 'scripts/verify-diff.mjs',
    'test-selection-exclusions.json', 'drizzle/0001_initial.sql', 'drizzle/meta/x.sql', 'lib/schema.ts', 'drizzle.config.ts',
    '.github/workflows/web-core.yml', '.github/CODEOWNERS']) {
    assert.notDeepEqual(fullSuiteReasons(['lib/ordinary.ts', file]), [], file);
  }
  for (const file of ['lib/ordinary.ts', 'components/button.tsx', 'scripts/verify-diff.test.mjs', 'docs/readme.md', 'lib/schema-helper.ts']) {
    assert.deepEqual(fullSuiteReasons([file]), [], file);
  }
  assert.equal(new Set(FULL_SUITE_TRIGGERS.map(([label]) => label)).size, FULL_SUITE_TRIGGERS.length);
});

test('string extraction keeps module specifiers, spawned paths and file names, and ignores prose', () => {
  const source = `import a from './a.js';
import type { B } from '@/lib/b';
export * from "../c";
const d = await import('./d.mts');
spawnSync(process.execPath, ['scripts/e.mjs']);
const f = new URL('./fixtures/f.json', import.meta.url);
const g = path.join(root, 'scripts', 'g-helper.mjs');
const prose = 'not a path';
const template = \`lib/\${name}.ts\`;`;
  const strings = extractStrings(source);
  for (const expected of ['./a.js', '@/lib/b', '../c', './d.mts', 'scripts/e.mjs', './fixtures/f.json', 'g-helper.mjs']) {
    assert.ok(strings.includes(expected), expected);
  }
  assert.ok(!strings.includes('not a path'));
  assert.ok(!strings.some(value => value.includes('${')));
});

test('references resolve like the bundler and strip-types loader, never outside the repository', () => {
  const files = new Set(['lib/a.ts', 'lib/b/index.ts', 'lib/c.tsx', 'scripts/e.mjs', 'lib/fixtures/f.json', 'lib/d.mts']);
  const exists = file => files.has(file);
  assert.equal(resolveReference('lib/x.ts', './a.js', exists), 'lib/a.ts');
  assert.equal(resolveReference('lib/x.ts', './a', exists), 'lib/a.ts');
  assert.equal(resolveReference('lib/x.ts', '@/lib/b', exists), 'lib/b/index.ts');
  assert.equal(resolveReference('lib/sub/x.ts', '../c', exists), 'lib/c.tsx');
  assert.equal(resolveReference('lib/x.ts', './d.mts', exists), 'lib/d.mts');
  assert.equal(resolveReference('lib/x.test.ts', 'scripts/e.mjs', exists), 'scripts/e.mjs');
  assert.equal(resolveReference('lib/x.test.ts', './fixtures/f.json', exists), 'lib/fixtures/f.json');
  assert.equal(resolveReference('lib/x.ts', '../../etc/passwd', exists), null);
  assert.equal(resolveReference('lib/x.ts', 'node:fs', exists), null);
  assert.equal(resolveReference('lib/x.ts', 'react', exists), null);
});

function synthetic(sources) {
  return {
    exists: file => Object.hasOwn(sources, file),
    stringsOf: file => extractStrings(sources[file]),
  };
}

test('the import graph selects every test that reaches a changed file and nothing else', () => {
  const sources = {
    'lib/leaf.ts': 'export const leaf = 1;',
    'lib/middle.ts': "import { leaf } from './leaf';",
    'lib/top.ts': "export * from '@/lib/middle';",
    'lib/top.test.ts': "import './top.js';",
    'lib/other.ts': 'export const other = 2;',
    'lib/other.test.ts': "import './other';",
    'scripts/tool.mjs': 'console.log(1);',
    'scripts/tool.test.mjs': "spawnSync(process.execPath, [path.join(root, 'scripts', 'tool.mjs')]);",
    'scripts/fixture-user.test.mjs': "readFileSync(new URL('./fixtures/data.json', import.meta.url));",
    'scripts/fixtures/data.json': '{}',
    'lib/self.test.ts': 'export {};',
  };
  const tests = Object.keys(sources).filter(file => /\.test\.[cm]?[jt]s$/u.test(file));
  const select = changed => selectUnitTests({ tests, changed, ...synthetic(sources) });
  assert.deepEqual(select(['lib/leaf.ts']), ['lib/top.test.ts']);
  assert.deepEqual(select(['lib/other.ts']), ['lib/other.test.ts']);
  assert.deepEqual(select(['scripts/tool.mjs']), ['scripts/tool.test.mjs']);
  assert.deepEqual(select(['scripts/fixtures/data.json']), ['scripts/fixture-user.test.mjs']);
  assert.deepEqual(select(['lib/self.test.ts']), ['lib/self.test.ts']);
  assert.deepEqual(select(['docs/unrelated.md']), []);
  assert.deepEqual(select(['lib/leaf.ts', 'lib/other.ts']), ['lib/top.test.ts', 'lib/other.test.ts']);
});

test('a deleted module still selects the tests that import it', () => {
  const sources = { 'lib/user.ts': "import { gone } from './gone';", 'lib/user.test.ts': "import './user';" };
  assert.deepEqual(selectUnitTests({ tests: ['lib/user.test.ts'], changed: ['lib/gone.ts'], ...synthetic(sources) }), ['lib/user.test.ts']);
});

test('the real graph reaches the tests of a changed lib module', () => {
  const listed = new Set(execFileSync('git', ['-C', root, 'ls-files', '--cached', '--others', '--exclude-standard', '-z'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).split('\0').filter(Boolean));
  const tests = ['scripts/verify-diff.test.mjs', 'scripts/unit-test-selection.test.mjs', 'scripts/run-unit-suite.test.mjs'];
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'mediflow-verify-diff-cache-'));
  try {
    const graph = graphStrings(root, path.join(directory, 'graph.json'));
    const exists = file => listed.has(file);
    assert.deepEqual(selectUnitTests({ tests, changed: ['scripts/test-shard-selection.mjs'], exists, stringsOf: graph.stringsOf }), tests);
    assert.deepEqual(selectUnitTests({ tests, changed: ['scripts/verify-diff.mjs'], exists, stringsOf: graph.stringsOf }), ['scripts/verify-diff.test.mjs']);
    graph.save();
    const cached = JSON.parse(fs.readFileSync(path.join(directory, 'graph.json'), 'utf8'));
    assert.equal(cached.version, 1);
    assert.match(cached.entries['scripts/verify-diff.test.mjs'].hash, /^[0-9a-f]{40}$/u);
    const again = graphStrings(root, path.join(directory, 'graph.json'));
    assert.deepEqual(again.stringsOf('scripts/verify-diff.test.mjs'), cached.entries['scripts/verify-diff.test.mjs'].strings);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('changed files include commits since the merge base, staged, unstaged, deleted and untracked paths', t => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'mediflow-verify-diff-git-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const run = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8',
    env: { ...process.env, GIT_AUTHOR_NAME: 'Synthetic', GIT_AUTHOR_EMAIL: 'synthetic@example.invalid',
      GIT_COMMITTER_NAME: 'Synthetic', GIT_COMMITTER_EMAIL: 'synthetic@example.invalid' } });
  const put = (file, text) => { fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true }); fs.writeFileSync(path.join(repo, file), text); };
  run('init', '-q', '-b', 'main');
  for (const file of ['lib/committed.ts', 'lib/staged.ts', 'lib/unstaged.ts', 'lib/deleted.ts', 'lib/untouched.ts']) put(file, 'export {};\n');
  run('add', '.'); run('commit', '-q', '-m', 'base');
  run('branch', 'base-ref');
  run('checkout', '-q', '-b', 'feature');
  put('lib/committed.ts', 'export const changed = 1;\n'); run('commit', '-q', '-am', 'feature');
  run('checkout', '-q', 'base-ref'); put('lib/untouched.ts', 'export const upstream = 1;\n'); run('commit', '-q', '-am', 'upstream');
  run('checkout', '-q', 'feature');
  put('lib/staged.ts', 'export const staged = 1;\n'); run('add', 'lib/staged.ts');
  put('lib/unstaged.ts', 'export const unstaged = 1;\n');
  fs.rmSync(path.join(repo, 'lib/deleted.ts'));
  put('lib/untracked.ts', 'export {};\n');
  const { files } = changedFiles(repo, 'base-ref');
  assert.deepEqual(files, ['lib/committed.ts', 'lib/deleted.ts', 'lib/staged.ts', 'lib/unstaged.ts', 'lib/untracked.ts']);
});

test('a test reached only as a dependency does not spread to inventories that list it', () => {
  const sources = {
    'lib/module.ts': 'export {};',
    'lib/module.test.ts': "import './module';",
    'scripts/inventory.mjs': "export const tests = ['lib/module.test.ts'];",
    'scripts/inventory.test.mjs': "import './inventory.mjs';",
  };
  const tests = ['lib/module.test.ts', 'scripts/inventory.test.mjs'];
  const select = changed => selectUnitTests({ tests, changed, ...synthetic(sources) });
  assert.deepEqual(select(['lib/module.ts']), ['lib/module.test.ts']);
  assert.deepEqual(select(['lib/module.test.ts']), tests);
});
