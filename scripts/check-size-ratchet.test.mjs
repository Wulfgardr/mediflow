import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { compare, compareCeilings, ratchetFrom, updateRatchet, SLACK } from './check-size-ratchet.mjs';
import { classify, countBranches, countLines, loadTypescript } from './size-measure.mjs';

const script = fileURLToPath(new URL('./check-size-ratchet.mjs', import.meta.url));
const ts = loadTypescript();
const m = (nonEmpty, branches, unknownRoots = []) => ({ totals: { nonEmpty, branches }, unknownRoots });
const ceiling = m(1000, 100);

test('uguale al tetto passa', () => assert.deepEqual(compare(m(1000, 100), ceiling), []));
test('una riga in più fallisce', () => assert.match(compare(m(1001, 100), ceiling)[0], /^nonEmpty: 1001 supera/));
test('un ramo in più fallisce', () => assert.match(compare(m(1000, 101), ceiling)[0], /^branches: 101 supera/));
test('scendere entro il margine passa', () => assert.deepEqual(compare(m(1000 - SLACK.nonEmpty, 100 - SLACK.branches), ceiling), []));
test('scendere oltre il margine chiede di abbassare il tetto', () => {
  assert.match(compare(m(1000 - SLACK.nonEmpty - 1, 100), ceiling)[0], /Abbassa il tetto/);
  assert.match(compare(m(1000, 100 - SLACK.branches - 1), ceiling)[0], /^branches: .*Abbassa il tetto/);
});
test('cartella sconosciuta fallisce', () => assert.match(compare(m(1000, 100, ['nuova/x.ts']), ceiling)[0], /non classifica/));

test('--update rifiuta la crescita e accetta la discesa', () => {
  assert.deepEqual(updateRatchet({ totals: { files: 1, nonEmpty: 1001, branches: 99 } }, ceiling), { refused: ['nonEmpty'] });
  const lowered = updateRatchet({ revision: 'abc', method: { parser: 'x' }, totals: { files: 1, lines: 9, nonEmpty: 900, branches: 90 } }, ceiling);
  assert.deepEqual(lowered.ratchet, { schema: 'mediflow-size-ratchet/1', revision: 'abc', method: { parser: 'x' }, totals: { files: 1, nonEmpty: 900, branches: 90 } });
  assert.deepEqual(ratchetFrom({ revision: 'r', method: {}, totals: { files: 2, lines: 5, nonEmpty: 4, branches: 3 } }).totals, { files: 2, nonEmpty: 4, branches: 3 });
});

test('classificazione', () => {
  assert.equal(classify('lib/a.ts'), 'product');
  assert.equal(classify('lib/a.test.ts'), 'test');
  assert.equal(classify('lib/x/fixtures/a.ts'), 'test');
  assert.equal(classify('scripts/a.test.mjs'), 'test');
  assert.equal(classify('e2e/a.spec.ts'), 'outside');
  assert.equal(classify('next.config.ts'), 'outside');
  assert.equal(classify('proxy.ts'), 'product');
  assert.equal(classify('nuova/a.ts'), 'unknown-root');
  assert.equal(classify('lib/a.json'), 'other');
});

test('rami', () => {
  const src = `
    if (a) x(); else if (b) y(); else z();
    for (const i of l) {} for (let i=0;i<1;i++) {} while (c) {} do {} while (d);
    switch (k) { case 1: break; case 2: break; default: break; }
    try {} catch {}
    const v = a ? 1 : 2; const w = a && b || c ?? d; e ||= 1;
    const j = <div>{ok && <span/>}</div>;`;
  const b = countBranches(ts, 'x.tsx', src);
  assert.deepEqual({ ...b }, { if: 2, loop: 4, case: 2, catch: 1, ternary: 1, logical: 5, total: 15 });
});

test('righe', () => {
  assert.deepEqual(countLines(''), { total: 0, nonEmpty: 0 });
  assert.deepEqual(countLines('a\n\n  \nb\n'), { total: 4, nonEmpty: 2 });
  assert.deepEqual(countLines('a\nb'), { total: 2, nonEmpty: 2 });
});

test('supporto ai test fuori dalla produzione', () => {
  assert.equal(classify('lib/security/module-import-inventory.test-support.ts'), 'test');
  assert.equal(classify('lib/clinical-history.fixture.ts'), 'test');
  assert.equal(classify('lib/security/web-auth-lifecycle-owner-test-fixture.ts'), 'test');
  assert.equal(classify('scripts/test-support/checkup-parent-lifecycle-harness.mjs'), 'test');
  assert.equal(classify('scripts/explicit-npm-test-selection.mjs'), 'product');
});

test('il tetto non può salire rispetto alla base', () => {
  assert.deepEqual(compareCeilings(m(1000, 100), m(1000, 100)), []);
  assert.deepEqual(compareCeilings(m(900, 90), m(1000, 100)), []);
  assert.match(compareCeilings(m(1001, 100), m(1000, 100))[0], /può solo scendere/);
});

test('il comando misura la revisione, aggiorna solo in discesa e confronta il tetto con la base', t => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'size-ratchet-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args]);
  const write = (file, text) => { fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true }); fs.writeFileSync(path.join(repo, file), text); };
  const commit = () => { git('add', '-A'); git('commit', '-q', '-m', 'x'); };
  const run = (...args) => spawnSync(process.execPath, [script, '--repo', repo, ...args], { encoding: 'utf8' });
  const ratchet = () => JSON.parse(fs.readFileSync(path.join(repo, 'scripts/size-ratchet.json'), 'utf8')).totals;
  git('init', '-q', '-b', 'main');
  write('lib/a.ts', 'if (a) b();\nc();\n');
  write('scripts/size-ratchet.json', JSON.stringify({ totals: { files: 1, nonEmpty: 2, branches: 1 } }));
  commit();
  assert.equal(run('--base-ref', 'main').status, 0);
  assert.equal(run('--base-ref', 'assente').status, 0);

  write('lib/a.ts', 'if (a) b();\nc();\nd();\n');
  commit();
  assert.match(run().stderr, /nonEmpty: 3 supera il tetto 2/);
  assert.equal(run('--update').status, 1);
  assert.deepEqual(ratchet(), { files: 1, nonEmpty: 2, branches: 1 });

  write('lib/a.ts', 'c();\n');
  commit();
  assert.match(run().stderr, /Abbassa il tetto/);
  assert.equal(run('--update').status, 0);
  assert.deepEqual(ratchet(), { files: 1, nonEmpty: 1, branches: 0 });
  commit();
  assert.equal(run('--base-ref', 'main').status, 0);

  git('switch', '-q', '-c', 'rialzo');
  write('scripts/size-ratchet.json', JSON.stringify({ totals: { files: 1, nonEmpty: 5, branches: 0 } }));
  write('lib/a.ts', 'c();\nd();\ne();\nf();\ng();\n');
  commit();
  assert.match(run('--base-ref', 'main').stderr, /il tetto nonEmpty sale da 1 a 5/);
  assert.equal(run().status, 0);

  write('nuova/x.ts', 'x();\n');
  commit();
  assert.match(run().stderr, /non classifica: nuova\/x\.ts/);
});
