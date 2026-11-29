import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { extractTargetModules, replayPropertyCoverage } from './replay-property-coverage.mjs';

function git(cwd, args) {
  const res = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
  assert.equal(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr}`);
  return res.stdout.trim();
}

test('replayPropertyCoverage classifies provato, non_catturato, and non_eseguibile deterministically on a synthetic mini-history', () => {
  const workDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mediflow-replay-unit-')));
  const repoDir = path.join(workDir, 'repo');
  const logsDir = path.join(workDir, 'logs');
  const defectsPath = path.join(workDir, 'difetti.jsonl');
  const realRepo = path.resolve(import.meta.dirname, '..');

  try {
    fs.mkdirSync(path.join(repoDir, 'lib'), { recursive: true });
    fs.symlinkSync(path.join(realRepo, 'node_modules'), path.join(repoDir, 'node_modules'), 'dir');

    git(repoDir, ['init']);
    git(repoDir, ['config', 'user.email', 'synthetic@example.invalid']);
    git(repoDir, ['config', 'user.name', 'Synthetic Test']);

    fs.writeFileSync(
      path.join(repoDir, 'lib/sample.ts'),
      'export function oldName(x: number): number { return x; }\n',
      'utf8',
    );
    git(repoDir, ['add', '.']);
    git(repoDir, ['commit', '-m', 'init old api']);

    fs.writeFileSync(
      path.join(repoDir, 'lib/sample.ts'),
      'export function clampPositive(x: number): number { return x; }\n',
      'utf8',
    );
    git(repoDir, ['add', '.']);
    git(repoDir, ['commit', '-m', 'fix: rename to clampPositive']);
    const shaApiChanged = git(repoDir, ['rev-parse', 'HEAD']);

    fs.writeFileSync(
      path.join(repoDir, 'lib/sample.ts'),
      'export function clampPositive(x: number): number { return x < 0 ? 0 : x; }\n',
      'utf8',
    );
    git(repoDir, ['add', '.']);
    git(repoDir, ['commit', '-m', 'fix: clamp negative values to zero']);
    const shaRealFix = git(repoDir, ['rev-parse', 'HEAD']);

    fs.writeFileSync(
      path.join(repoDir, 'lib/sample.ts'),
      'export function clampPositive(x: number): number { return x <= 0 ? 0 : x; }\n',
      'utf8',
    );
    git(repoDir, ['add', '.']);
    git(repoDir, ['commit', '-m', 'fix: normalize negative zero']);
    const shaNotCaught = git(repoDir, ['rev-parse', 'HEAD']);

    fs.writeFileSync(
      path.join(repoDir, 'lib/sample.property.test.ts'),
      [
        "import assert from 'node:assert/strict';",
        "import test from 'node:test';",
        "import fc from 'fast-check';",
        "import { clampPositive } from './sample.ts';",
        "test('property: clampPositive is always non-negative', () => {",
        '  fc.assert(',
        '    fc.property(fc.integer({ min: -50, max: 50 }), (x) => {',
        '      assert.ok(clampPositive(x) >= 0);',
        '    }),',
        '    { seed: 12345, numRuns: 30 },',
        '  );',
        '});',
      ].join('\n'),
      'utf8',
    );

    const defects = [
      { sha: shaApiChanged, classe: 'validazione_e_normalizzazione_input', sintomo: 'rename api' },
      { sha: shaRealFix, classe: 'validazione_e_normalizzazione_input', sintomo: 'negative values' },
      { sha: shaNotCaught, classe: 'validazione_e_normalizzazione_input', sintomo: 'negative zero' },
    ];
    fs.writeFileSync(defectsPath, `${defects.map((d) => JSON.stringify(d)).join('\n')}\n`, 'utf8');

    const run1 = replayPropertyCoverage({ repoDir, defectsPath, logsDir });
    const run2 = replayPropertyCoverage({ repoDir, defectsPath, logsDir });

    assert.deepEqual(run1, run2);
    assert.deepEqual(run1.riepilogo, {
      suite_esaminate: 1,
      candidati_totali: 3,
      difetti_effettivi: 3,
      provati: 1,
      non_catturati: 1,
      altra_regola: 0,
      non_difetto: 0,
      non_eseguibili: 1,
    });

    const exclPath = path.join(workDir, 'exclusions.json');
    fs.writeFileSync(
      exclPath,
      JSON.stringify({
        schemaVersion: 2,
        esclusioni: [
          {
            suite: 'lib/sample.property.test.ts',
            sha: shaNotCaught,
            categoria: 'non_difetto',
            motivo: 'estensione additiva fuori perimetro test',
          },
        ],
      }),
      'utf8',
    );
    const runWithExcl = replayPropertyCoverage({ repoDir, defectsPath, logsDir, exclusionsPath: exclPath });
    assert.deepEqual(runWithExcl.riepilogo, {
      suite_esaminate: 1,
      candidati_totali: 3,
      difetti_effettivi: 2,
      provati: 1,
      non_catturati: 0,
      altra_regola: 0,
      non_difetto: 1,
      non_eseguibili: 1,
    });

    const casesBySha = new Map(run1.suite[0].casi.map((c) => [c.sha, c]));
    assert.equal(casesBySha.get(shaApiChanged)?.stato, 'non_eseguibile');
    assert.equal(casesBySha.get(shaRealFix)?.stato, 'provato');
    assert.ok(casesBySha.get(shaRealFix)?.controesempio);
    assert.ok(casesBySha.get(shaRealFix)?.log);
    const realFixLogPath = path.join(logsDir, casesBySha.get(shaRealFix).log);
    assert.ok(fs.existsSync(realFixLogPath));
    const realFixLogText = fs.readFileSync(realFixLogPath, 'utf8');
    assert.match(realFixLogText, /# Target pre-fix \(ROSSO\):/);
    assert.match(realFixLogText, /# Target post-fix \(VERDE\):/);
    assert.match(realFixLogText, /✔ property: clampPositive is always non-negative/);
    assert.equal(casesBySha.get(shaNotCaught)?.stato, 'non_catturato');
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test('replayPropertyCoverage classifies a broken post-fix module load as non_eseguibile instead of provato', () => {
  const workDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mediflow-replay-postfix-')));
  const repoDir = path.join(workDir, 'repo');
  const defectsPath = path.join(workDir, 'difetti.jsonl');
  const realRepo = path.resolve(import.meta.dirname, '..');

  try {
    fs.mkdirSync(path.join(repoDir, 'lib'), { recursive: true });
    fs.symlinkSync(path.join(realRepo, 'node_modules'), path.join(repoDir, 'node_modules'), 'dir');

    git(repoDir, ['init']);
    git(repoDir, ['config', 'user.email', 'synthetic@example.invalid']);
    git(repoDir, ['config', 'user.name', 'Synthetic Test']);

    fs.writeFileSync(
      path.join(repoDir, 'lib/sample.ts'),
      'export function clampPositive(x: number): number { return x; }\n',
      'utf8',
    );
    git(repoDir, ['add', '.']);
    git(repoDir, ['commit', '-m', 'buggy parent']);

    fs.writeFileSync(
      path.join(repoDir, 'lib/sample.ts'),
      'throw new Error("boom at module load");\nexport function clampPositive(x: number): number { return x < 0 ? 0 : x; }\n',
      'utf8',
    );
    git(repoDir, ['add', '.']);
    git(repoDir, ['commit', '-m', 'broken fix that throws on module load']);
    const shaBrokenFix = git(repoDir, ['rev-parse', 'HEAD']);

    fs.writeFileSync(
      path.join(repoDir, 'lib/sample.ts'),
      'export function clampPositive(x: number): number { return x < 0 ? 0 : x; }\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(repoDir, 'lib/sample.property.test.ts'),
      [
        "import assert from 'node:assert/strict';",
        "import test from 'node:test';",
        "import fc from 'fast-check';",
        "import { clampPositive } from './sample.ts';",
        "test('property: clampPositive is always non-negative', () => {",
        '  fc.assert(',
        '    fc.property(fc.integer({ min: -50, max: 50 }), (x) => {',
        '      assert.ok(clampPositive(x) >= 0);',
        '    }),',
        '    { seed: 12345, numRuns: 30 },',
        '  );',
        '});',
      ].join('\n'),
      'utf8',
    );
    git(repoDir, ['add', '.']);
    git(repoDir, ['commit', '-m', 'working head']);

    fs.writeFileSync(
      defectsPath,
      `${JSON.stringify({ sha: shaBrokenFix, classe: 'validazione_e_normalizzazione_input', sintomo: 'broken load' })}\n`,
      'utf8',
    );

    const report = replayPropertyCoverage({ repoDir, defectsPath });
    assert.equal(report.riepilogo.provati, 0);
    assert.equal(report.riepilogo.non_eseguibili, 1);
    assert.equal(report.suite[0].casi[0].stato, 'non_eseguibile');
    assert.match(report.suite[0].casi[0].motivo ?? '', /^post-fix:/);
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test('replayPropertyCoverage reports the seed and counterexample of the property the fix turned green', () => {
  const workDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mediflow-replay-evidence-')));
  const repoDir = path.join(workDir, 'repo');
  const defectsPath = path.join(workDir, 'difetti.jsonl');
  const realRepo = path.resolve(import.meta.dirname, '..');
  const source = (clamp) => [
    'export function stillBroken(x: number): number { return x; }',
    `export function clampPositive(x: number): number { return ${clamp}; }`,
    '',
  ].join('\n');

  try {
    fs.mkdirSync(path.join(repoDir, 'lib'), { recursive: true });
    fs.symlinkSync(path.join(realRepo, 'node_modules'), path.join(repoDir, 'node_modules'), 'dir');

    git(repoDir, ['init']);
    git(repoDir, ['config', 'user.email', 'synthetic@example.invalid']);
    git(repoDir, ['config', 'user.name', 'Synthetic Test']);

    fs.writeFileSync(path.join(repoDir, 'lib/sample.ts'), source('x'), 'utf8');
    git(repoDir, ['add', '.']);
    git(repoDir, ['commit', '-m', 'both properties broken']);

    fs.writeFileSync(path.join(repoDir, 'lib/sample.ts'), source('x < 0 ? 0 : x'), 'utf8');
    git(repoDir, ['add', '.']);
    git(repoDir, ['commit', '-m', 'fix: clamp negative values to zero']);
    const shaFix = git(repoDir, ['rev-parse', 'HEAD']);

    fs.writeFileSync(
      path.join(repoDir, 'lib/sample.property.test.ts'),
      [
        "import assert from 'node:assert/strict';",
        "import test from 'node:test';",
        "import fc from 'fast-check';",
        "import { clampPositive, stillBroken } from './sample.ts';",
        "test('property: stillBroken is always above one thousand', () => {",
        '  fc.assert(',
        '    fc.property(fc.integer({ min: 0, max: 9 }), (x) => {',
        '      assert.ok(stillBroken(x) > 1000);',
        '    }),',
        '    { seed: 111, numRuns: 5 },',
        '  );',
        '});',
        "test('property: clampPositive is always non-negative', () => {",
        '  fc.assert(',
        '    fc.property(fc.integer({ min: -50, max: -1 }), (x) => {',
        '      assert.ok(clampPositive(x) >= 0);',
        '    }),',
        '    { seed: 222, numRuns: 5 },',
        '  );',
        '});',
      ].join('\n'),
      'utf8',
    );

    fs.writeFileSync(
      defectsPath,
      `${JSON.stringify({ sha: shaFix, classe: 'validazione_e_normalizzazione_input', sintomo: 'negative values' })}\n`,
      'utf8',
    );

    const report = replayPropertyCoverage({ repoDir, defectsPath });
    const fixed = report.suite[0].casi[0];
    assert.equal(fixed.stato, 'provato');
    assert.equal(fixed.seme, 222);
    assert.match(fixed.controesempio ?? '', /^\[-\d+\]$/u);
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test('extractTargetModules recognizes dynamic imports and filters harness DB infrastructure modules', () => {
  const realRepo = path.resolve(import.meta.dirname, '..');
  assert.deepEqual(
    extractTargetModules(realRepo, 'lib/entry-write-operation.property.test.ts'),
    ['lib/entry-write-operation.ts'],
  );
});
