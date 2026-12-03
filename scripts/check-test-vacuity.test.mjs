import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkTestVacuity } from './check-test-vacuity.mjs';

const guard = fileURLToPath(new URL('./check-test-vacuity.mjs', import.meta.url));
const file = 'lib/matrix.test.mjs';

function fixture(t) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mediflow-test-vacuity-'));
    t.after(() => fs.rmSync(root, { force: true, recursive: true }));
    for (const dir of ['lib', 'scripts', 'e2e']) fs.mkdirSync(path.join(root, dir));
    for (const name of [file, 'scripts/guard.test.mjs', 'e2e/matrix.spec.ts']) fs.writeFileSync(path.join(root, name), '');
    return root;
}

function matrix(check) {
    return `import assert from 'node:assert/strict';
import test from 'node:test';
test('selected cases', () => {
    const cases = [1].filter(value => value > 1);
    ${check}
    for (const value of cases) assert.fail(String(value));
});`;
}

test('removing the cardinality assertion makes Node pass and the CLI reject the same test', t => {
    const root = fixture(t);
    const target = path.join(root, file);
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    const run = script => spawnSync(process.execPath, script, { cwd: root, env, encoding: 'utf8' });
    fs.writeFileSync(target, matrix("assert.ok(cases.length > 0, 'selected cases missing');"));
    assert.deepEqual(checkTestVacuity(root), { files: 3, problems: [] });
    const guarded = run(['--test', '--test-reporter=tap', file]);
    assert.equal(guarded.status, 1);
    assert.match(guarded.stdout, /error: 'selected cases missing'/);
    fs.writeFileSync(target, matrix(''));
    const unguarded = run(['--test', '--test-reporter=tap', file]);
    assert.equal(unguarded.status, 0);
    assert.match(unguarded.stdout, /^# pass 1$/m);
    const rejected = run([guard]);
    assert.equal(rejected.status, 1);
    assert.match(rejected.stderr, /lib[/\\]matrix\.test\.mjs:6: assert the number of selected cases/);
});

test('zero bounds and a count on a different array cannot witness the filtered cases', t => {
    const root = fixture(t);
    for (const check of ['assert.ok(cases.length >= 0);', 'assert.equal(cases.length, 0);', 'assert.equal([1].length, 1);']) {
        fs.writeFileSync(path.join(root, file), matrix(check));
        assert.equal(checkTestVacuity(root).problems.length, 1, check);
    }
    fs.writeFileSync(path.join(root, file), matrix('assert.ok(cases.length >= 1);'));
    assert.deepEqual(checkTestVacuity(root).problems, []);
});

test('empty loops, file globs and reasonless Playwright skips are reported at the call site', t => {
    const root = fixture(t);
    fs.writeFileSync(path.join(root, file), "it('cases', () => { for (const x of []) assert.ok(x); });");
    fs.writeFileSync(path.join(root, 'scripts/guard.test.mjs'), "test('fixtures', () => { for (const p of fs.globSync('*.json')) read(p); });");
    fs.writeFileSync(path.join(root, 'e2e/matrix.spec.ts'), "test.skip(optional);\ntest.skip(optional, '');\ntest.skip(optional, 'synthetic-only');");
    const { problems } = checkTestVacuity(root);
    assert.equal(problems.filter(problem => problem.includes('selected cases')).length, 2);
    assert.equal(problems.filter(problem => problem.includes('skipped scenario')).length, 2);
});

test('losing any one test discovery root fails even while the others have files', t => {
    const root = fixture(t);
    for (const directory of ['lib', 'scripts', 'e2e']) {
        const original = path.join(root, directory);
        const hidden = original + '-moved';
        fs.renameSync(original, hidden);
        const { problems } = checkTestVacuity(root);
        assert.equal(problems.length, 1);
        assert.ok(problems[0].startsWith(directory + '/'));
        assert.match(problems[0], /no matching test files/);
        fs.renameSync(hidden, original);
    }
});
