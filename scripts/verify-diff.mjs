#!/usr/bin/env node

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { collectUnitTestFiles, UNIT_SERIAL_SCRIPT_TESTS } from './unit-test-selection.mjs';
import { acquireTestDataDir, cleanupTestDataDir } from './test-data-dir.mjs';

export const FULL_SUITE_TRIGGERS = Object.freeze([
  ['package.json', /^package\.json$/u],
  ['package-lock.json', /^package-lock\.json$/u],
  ['tsconfig*', /(?:^|\/)tsconfig[^/]*\.json$/u],
  ['next.config.ts', /^next\.config\.[cm]?[jt]s$/u],
  ['eslint.config.mjs', /^eslint\.config\.[cm]?js$/u],
  ['drizzle.config.ts', /^drizzle\.config\.ts$/u],
  ['scripts/run-strip-types.mjs', /^scripts\/run-strip-types\.mjs$/u],
  ['scripts/register-strip-types-loader.mjs', /^scripts\/register-strip-types-loader\.mjs$/u],
  ['scripts/*selection*', /^scripts\/[^/]*selection[^/]*$/u],
  ['scripts/verify-diff.mjs', /^scripts\/verify-diff\.mjs$/u],
  ['test-selection-exclusions.json', /^test-selection-exclusions\.json$/u],
  ['drizzle/*.sql', /^drizzle\/.*\.sql$/u],
  ['lib/schema.ts', /^lib\/schema\.ts$/u],
  ['.github/**', /^\.github\//u],
]);

const CODE_EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']);
const RESOLVE_SUFFIXES = ['', '.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.json',
  '/index.ts', '/index.tsx', '/index.js', '/index.mjs'];
const ROOT_PREFIX = /^(?:app|components|lib|packages|scripts|tools|e2e|plugins|native|drizzle|public|tests|visual-qualification|docs)\//u;
const QUOTED = /(['"`])([\w@./-]{1,240})\1/gu;
const GRAPH_CACHE_VERSION = 1;

export function fullSuiteReasons(files) {
  return FULL_SUITE_TRIGGERS.filter(([, pattern]) => files.some(file => pattern.test(file))).map(([label]) => label);
}

export function extractStrings(source) {
  const strings = new Set();
  for (const match of source.matchAll(QUOTED)) {
    const value = match[2];
    if (value.includes('/') || /\.[A-Za-z0-9]+$/u.test(value)) strings.add(value);
  }
  return [...strings].sort();
}

export function resolveReference(from, specifier, exists) {
  let base;
  if (specifier.startsWith('./') || specifier.startsWith('../')) base = path.posix.join(path.posix.dirname(from), specifier);
  else if (specifier.startsWith('@/')) base = specifier.slice(2);
  else if (ROOT_PREFIX.test(specifier)) base = path.posix.normalize(specifier);
  else return null;
  if (base.startsWith('../') || base === '..' || path.posix.isAbsolute(base)) return null;
  const stems = [base];
  const extension = path.posix.extname(base);
  if (['.js', '.jsx', '.mjs', '.cjs'].includes(extension)) stems.push(base.slice(0, -extension.length));
  for (const stem of stems) {
    for (const suffix of RESOLVE_SUFFIXES) if (exists(stem + suffix)) return stem + suffix;
  }
  return null;
}

function mentions(strings, file) {
  const basename = path.posix.basename(file);
  return strings.some(value => value === file || value === basename || value.endsWith(`/${basename}`));
}

export function selectUnitTests({ tests, changed, exists, stringsOf }) {
  const present = file => exists(file) || changed.includes(file);
  const dependencies = new Map();
  const queue = [...tests];
  while (queue.length) {
    const file = queue.pop();
    if (dependencies.has(file)) continue;
    const strings = CODE_EXTENSIONS.has(path.posix.extname(file)) && exists(file) ? stringsOf(file) : [];
    const resolved = new Set();
    for (const value of strings) {
      const target = resolveReference(file, value, present);
      if (target && target !== file) resolved.add(target);
    }
    for (const target of changed) if (target !== file && mentions(strings, target)) resolved.add(target);
    dependencies.set(file, [...resolved]);
    for (const target of resolved) if (!dependencies.has(target)) queue.push(target);
  }
  const dependents = new Map();
  for (const [file, targets] of dependencies) {
    for (const target of targets) {
      if (!dependents.has(target)) dependents.set(target, []);
      dependents.get(target).push(file);
    }
  }
  const testSet = new Set(tests);
  const affected = new Set(changed);
  const pending = [...changed];
  while (pending.length) {
    for (const dependent of dependents.get(pending.pop()) ?? []) {
      if (affected.has(dependent)) continue;
      affected.add(dependent);
      if (!testSet.has(dependent)) pending.push(dependent);
    }
  }
  return tests.filter(test => affected.has(test));
}

function git(root, args) {
  return execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
}

export function changedFiles(root, baseRef) {
  const base = git(root, ['merge-base', 'HEAD', baseRef]).trim();
  const tracked = git(root, ['diff', '--name-only', '--no-renames', '-z', base, '--']).split('\0');
  const untracked = git(root, ['ls-files', '--others', '--exclude-standard', '-z']).split('\0');
  return { base, files: [...new Set([...tracked, ...untracked].filter(Boolean))].sort() };
}

export function graphStrings(root, cacheFile) {
  let cache = { version: GRAPH_CACHE_VERSION, entries: {} };
  try {
    const stored = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    if (stored?.version === GRAPH_CACHE_VERSION && stored.entries && typeof stored.entries === 'object') cache = stored;
  } catch {
    cache = { version: GRAPH_CACHE_VERSION, entries: {} };
  }
  const used = {};
  let dirty = false;
  const stringsOf = file => {
    const stat = fs.statSync(path.join(root, file));
    const previous = cache.entries[file];
    if (previous && previous.size === stat.size && previous.mtimeMs === stat.mtimeMs) {
      used[file] = previous;
      return previous.strings;
    }
    const source = fs.readFileSync(path.join(root, file), 'utf8');
    const hash = createHash('sha1').update(source).digest('hex');
    const entry = previous?.hash === hash ? { ...previous, size: stat.size, mtimeMs: stat.mtimeMs }
      : { hash, size: stat.size, mtimeMs: stat.mtimeMs, strings: extractStrings(source) };
    used[file] = entry;
    dirty = true;
    return entry.strings;
  };
  const save = () => {
    if (!dirty && Object.keys(used).length === Object.keys(cache.entries).length) return;
    fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
    const temporary = `${cacheFile}.${process.pid}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify({ version: GRAPH_CACHE_VERSION, entries: used }));
    fs.renameSync(temporary, cacheFile);
  };
  return { stringsOf, save };
}

export function planVerification(root, { baseRef = 'origin/main', full = false, cacheFile } = {}) {
  const { base, files } = changedFiles(root, baseRef);
  const reasons = full ? ['--full'] : fullSuiteReasons(files);
  const exists = file => fs.existsSync(path.join(root, file));
  const lint = files.filter(file => CODE_EXTENSIONS.has(path.extname(file)) && exists(file));
  if (reasons.length) return { mode: 'full', base, changed: files, reasons, lint, tests: [] };
  const tests = collectUnitTestFiles(root);
  const listed = new Set(git(root, ['ls-files', '--cached', '--others', '--exclude-standard', '-z']).split('\0').filter(Boolean));
  const graph = graphStrings(root, cacheFile ?? path.join(root, 'node_modules/.cache/mediflow-test-graph.json'));
  const selected = selectUnitTests({ tests, changed: files, exists: file => listed.has(file) && exists(file), stringsOf: graph.stringsOf });
  graph.save();
  return { mode: 'diff', base, changed: files, reasons: [], lint, tests: selected };
}

function runStep(label, command, args, options = {}) {
  const started = performance.now();
  return new Promise(resolve => {
    const child = spawn(command, args, { cwd: options.cwd, env: options.env ?? process.env, stdio: options.inherit ? 'inherit' : ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout?.on('data', chunk => { output += chunk; });
    child.stderr?.on('data', chunk => { output += chunk; });
    child.on('error', error => resolve({ label, status: 1, output: `${output}${error.message}\n`, seconds: (performance.now() - started) / 1000 }));
    child.on('close', (status, signal) => resolve({ label, status: signal ? 1 : status ?? 1, output, seconds: (performance.now() - started) / 1000 }));
  });
}

async function runSelectedTests(root, tests) {
  if (!tests.length) return { label: 'test unit', status: 0, output: '', seconds: 0 };
  const { dataDir, owned } = acquireTestDataDir(process.env, 'mediflow-verify-diff-');
  const env = { ...process.env, MEDIFLOW_DATA_DIR: dataDir, MEDIFLOW_E2E_DISABLE_LEGACY_COPY: '1' };
  const started = performance.now();
  try {
    const bootstrap = await runStep('bootstrap', process.execPath, ['scripts/prepare-e2e-db.mjs'], { cwd: root, env });
    if (bootstrap.status !== 0) return { ...bootstrap, label: 'test unit' };
    const parallel = tests.filter(file => !UNIT_SERIAL_SCRIPT_TESTS.includes(file));
    const invocations = [
      ...(parallel.length ? [parallel] : []),
      ...UNIT_SERIAL_SCRIPT_TESTS.filter(file => tests.includes(file)).map(file => [file]),
    ];
    let output = '';
    for (const files of invocations) {
      const result = await runStep('test unit', process.execPath, ['scripts/run-strip-types.mjs', '--test',
        `--test-concurrency=${os.availableParallelism()}`, ...files], { cwd: root, env });
      output += result.output;
      if (result.status !== 0) return { label: 'test unit', status: result.status, output, seconds: (performance.now() - started) / 1000 };
    }
    return { label: 'test unit', status: 0, output, seconds: (performance.now() - started) / 1000 };
  } finally {
    cleanupTestDataDir({ dataDir, owned });
  }
}

function guardSteps(root, base) {
  return [
    runStep('check:new-comments', process.execPath, ['scripts/check-new-comments.mjs', '--base', base], { cwd: root }),
    runStep('check:privacy-sentinels', process.execPath, ['scripts/check-privacy-sentinels.mjs', '--base-ref', base], { cwd: root }),
  ];
}

async function main(argv) {
  const root = path.resolve(import.meta.dirname, '..');
  const baseIndex = argv.indexOf('--base');
  const baseRef = baseIndex >= 0 ? argv[baseIndex + 1] : 'origin/main';
  if (!baseRef || baseRef.startsWith('-')) throw new Error('Indica un riferimento Git valido con --base.');
  const started = performance.now();
  const plan = planVerification(root, { baseRef, full: argv.includes('--full') });
  if (argv.includes('--plan')) {
    console.log(JSON.stringify(plan, null, 2));
    return 0;
  }
  console.log(`verify:diff: ${plan.changed.length} file cambiati rispetto a ${baseRef} (${plan.base.slice(0, 12)}).`);
  if (plan.mode === 'full') {
    console.warn(`verify:diff: il diff tocca configurazione o infrastruttura (${plan.reasons.join(', ')}): eseguo la suite intera.`);
    const guards = await Promise.all(guardSteps(root, plan.base));
    for (const guard of guards) if (guard.status !== 0) { process.stderr.write(guard.output); return guard.status; }
    for (const script of ['lint', 'typecheck', 'test:unit']) {
      const result = await runStep(script, 'npm', ['run', script], { cwd: root, inherit: true });
      if (result.status !== 0) return result.status;
    }
    console.log(`verify:diff: suite intera superata in ${((performance.now() - started) / 1000).toFixed(1)} s.`);
    return 0;
  }
  console.log(`verify:diff: ${plan.lint.length} file da lint, ${plan.tests.length} test unit raggiunti dal grafo delle importazioni.`);
  const eslint = path.join(root, 'node_modules/eslint/bin/eslint.js');
  const steps = [
    plan.lint.length ? runStep('eslint', process.execPath, [eslint, '--quiet', '--cache', '--cache-location', 'node_modules/.cache/eslint/',
      '--no-warn-ignored', ...plan.lint], { cwd: root }) : Promise.resolve({ label: 'eslint', status: 0, output: '', seconds: 0 }),
    ...guardSteps(root, plan.base),
    runSelectedTests(root, plan.tests),
  ];
  const results = await Promise.all(steps);
  let status = 0;
  for (const result of results) {
    console.log(`${result.status === 0 ? 'ok  ' : 'FAIL'} ${result.label} (${result.seconds.toFixed(1)} s)`);
    if (result.status !== 0) { process.stderr.write(result.output); status = status || result.status; }
  }
  console.log(`verify:diff: ${status === 0 ? 'superato' : 'fallito'} in ${((performance.now() - started) / 1000).toFixed(1)} s. `
    + 'Il typecheck e le corsie runtime restano a npm run typecheck e alla CI.');
  return status;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
