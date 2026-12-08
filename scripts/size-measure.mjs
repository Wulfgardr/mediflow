#!/usr/bin/env node
import { execFileSync, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const CODE_EXT = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
export const SCOPE_ROOTS = ['lib', 'scripts', 'components', 'app', 'hooks', 'packages', 'plugins', 'tools', 'proxy.ts', 'instrumentation.ts', 'instrumentation-client.ts'];
export const NON_PRODUCT_ROOTS = ['e2e', 'tests', 'docs', 'native', 'experiments', 'drizzle', 'contracts', 'visual-qualification', 'screenshots', 'public', 'assets', 'licenses', '.github'];
export const ROOT_CONFIG = /^[^/]+\.config\.(ts|mjs|js|cjs)$|^next-env\.d\.ts$/;
export const TEST_RE = /(^|\/)(__tests__|__mocks__|tests?|e2e|fixtures?|test-fixtures|test-support)\/|\.(test|spec|e2e)\.[cm]?[jt]sx?$|[.-](test-support|test-fixture|fixture)\.[cm]?[jt]sx?$|\.d\.[cm]?ts$/;

export function classify(file) {
  if (!CODE_EXT.test(file)) return 'other';
  const top = file.split('/')[0];
  if (SCOPE_ROOTS.includes(file) || SCOPE_ROOTS.includes(top)) return TEST_RE.test(file) ? 'test' : 'product';
  if (NON_PRODUCT_ROOTS.includes(top) || ROOT_CONFIG.test(file)) return 'outside';
  return 'unknown-root';
}

export function bucketOf(file) {
  const parts = file.split('/');
  return parts.length === 1 ? '(root)' : parts[0];
}

export function loadTypescript() {
  return createRequire(import.meta.url)('typescript');
}

export function countBranches(ts, file, text) {
  const LOGICAL = new Set([
    ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken,
    ts.SyntaxKind.AmpersandAmpersandEqualsToken, ts.SyntaxKind.BarBarEqualsToken, ts.SyntaxKind.QuestionQuestionEqualsToken,
  ]);
  const kind = /\.[jt]sx$/.test(file) ? ts.ScriptKind.TSX : /\.[cm]?js$/.test(file) ? ts.ScriptKind.JS : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, false, kind);
  const b = { if: 0, loop: 0, case: 0, catch: 0, ternary: 0, logical: 0 };
  const visit = (n) => {
    switch (n.kind) {
      case ts.SyntaxKind.IfStatement: b.if++; break;
      case ts.SyntaxKind.ForStatement:
      case ts.SyntaxKind.ForInStatement:
      case ts.SyntaxKind.ForOfStatement:
      case ts.SyntaxKind.WhileStatement:
      case ts.SyntaxKind.DoStatement: b.loop++; break;
      case ts.SyntaxKind.CaseClause: b.case++; break;
      case ts.SyntaxKind.CatchClause: b.catch++; break;
      case ts.SyntaxKind.ConditionalExpression: b.ternary++; break;
      case ts.SyntaxKind.BinaryExpression: if (LOGICAL.has(n.operatorToken.kind)) b.logical++; break;
      default: break;
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return { ...b, total: b.if + b.loop + b.case + b.catch + b.ternary + b.logical };
}

export function countLines(text) {
  if (text.length === 0) return { total: 0, nonEmpty: 0 };
  const lines = text.split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  let nonEmpty = 0;
  for (const l of lines) if (l.trim() !== '') nonEmpty++;
  return { total: lines.length, nonEmpty };
}

function listRevision(repo, rev) {
  const sha = execFileSync('git', ['-C', repo, 'rev-parse', `${rev}^{commit}`]).toString().trim();
  const tree = execFileSync('git', ['-C', repo, 'ls-tree', '-r', '-z', sha], { maxBuffer: 1 << 28 }).toString();
  const entries = tree.split('\0').filter(Boolean).map((l) => {
    const [meta, file] = l.split('\t');
    const [mode, type, blob] = meta.split(' ');
    return { mode, type, sha: blob, file };
  }).filter((e) => e.type === 'blob' && e.mode !== '120000');
  return { sha, entries };
}

function readBlobs(repo, entries) {
  if (entries.length === 0) return [];
  const res = spawnSync('git', ['-C', repo, 'cat-file', '--batch'], { input: entries.map((e) => e.sha).join('\n') + '\n', maxBuffer: 1 << 30 });
  if (res.status !== 0) throw new Error(res.stderr.toString());
  const buf = res.stdout;
  const texts = [];
  let pos = 0;
  for (let i = 0; i < entries.length; i++) {
    const nl = buf.indexOf(10, pos);
    const size = Number(buf.subarray(pos, nl).toString().split(' ')[2]);
    texts.push(buf.subarray(nl + 1, nl + 1 + size).toString('utf8'));
    pos = nl + 1 + size + 1;
  }
  return texts;
}

export function measure({ repo, rev = 'HEAD', top = 50 } = {}) {
  repo = path.resolve(repo ?? process.cwd());
  const ts = loadTypescript();
  let sha;
  let all;
  let read;
  if (rev === 'WORKTREE') {
    sha = 'WORKTREE';
    all = execFileSync('git', ['-C', repo, 'ls-files', '-z'], { maxBuffer: 1 << 28 }).toString().split('\0').filter(Boolean).map((file) => ({ file }));
    read = (list) => list.map((e) => readFileSync(path.join(repo, e.file), 'utf8'));
  } else {
    ({ sha, entries: all } = listRevision(repo, rev));
    read = (list) => readBlobs(repo, list);
  }
  const unknownRoots = [...new Set(all.filter((e) => classify(e.file) === 'unknown-root').map((e) => e.file))].sort();
  const entries = all.filter((e) => classify(e.file) === 'product').sort((a, b) => (a.file < b.file ? -1 : 1));
  const texts = read(entries);
  const files = entries.map((e, i) => {
    const lines = countLines(texts[i]);
    const br = countBranches(ts, e.file, texts[i]);
    return { file: e.file, lines: lines.total, nonEmpty: lines.nonEmpty, branches: br.total, detail: br };
  });
  const keys = ['if', 'loop', 'case', 'catch', 'ternary', 'logical'];
  const byBucket = {};
  const totals = { files: 0, lines: 0, nonEmpty: 0, branches: 0, detail: Object.fromEntries(keys.map((k) => [k, 0])) };
  for (const f of files) {
    const k = bucketOf(f.file);
    byBucket[k] ??= { files: 0, lines: 0, nonEmpty: 0, branches: 0 };
    byBucket[k].files++; byBucket[k].lines += f.lines; byBucket[k].nonEmpty += f.nonEmpty; byBucket[k].branches += f.branches;
    totals.files++; totals.lines += f.lines; totals.nonEmpty += f.nonEmpty; totals.branches += f.branches;
    for (const key of keys) totals.detail[key] += f.detail[key];
  }
  const slim = (f) => ({ file: f.file, lines: f.lines, nonEmpty: f.nonEmpty, branches: f.branches });
  const byName = (a, b) => (a.file < b.file ? -1 : 1);
  return {
    schema: 'mediflow-size-baseline/1',
    revision: sha,
    method: {
      source: rev === 'WORKTREE' ? 'file tracciati letti dal disco' : 'git cat-file --batch sui blob della revisione',
      extensions: CODE_EXT.source,
      scopeRoots: SCOPE_ROOTS,
      testExclusion: TEST_RE.source,
      lines: 'lines = righe fisiche (newline finale non conta); nonEmpty = righe con almeno un carattere non di spaziatura',
      branchPoints: 'IfStatement (else if incluso), For/ForIn/ForOf/While/Do, CaseClause (default escluso), CatchClause, ConditionalExpression, BinaryExpression con && || ?? &&= ||= ??=',
      parser: `typescript ${ts.version}`,
    },
    totals,
    byBucket: Object.fromEntries(Object.entries(byBucket).sort((a, b) => b[1].lines - a[1].lines)),
    unknownRoots,
    topByLines: [...files].sort((a, b) => b.lines - a.lines || byName(a, b)).slice(0, top).map(slim),
    topByBranches: [...files].sort((a, b) => b.branches - a.branches || byName(a, b)).slice(0, top).map(slim),
    fileColumns: ['file', 'lines', 'nonEmpty', 'branches', ...keys],
    files: files.map((f) => [f.file, f.lines, f.nonEmpty, f.branches, ...keys.map((k) => f.detail[k])]),
  };
}

function arg(argv, name, dflt) {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : dflt;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2);
  const t0 = performance.now();
  const result = measure({ repo: arg(argv, 'repo'), rev: arg(argv, 'rev', 'HEAD'), top: Number(arg(argv, 'top', '50')) });
  const out = arg(argv, 'out');
  const json = JSON.stringify(result, null, 1) + '\n';
  if (out) writeFileSync(out, json); else process.stdout.write(json);
  const ms = Math.round(performance.now() - t0);
  process.stderr.write(`${result.revision} file=${result.totals.files} righe=${result.totals.lines} nonvuote=${result.totals.nonEmpty} rami=${result.totals.branches} (${ms} ms)\n`);
  for (const [k, v] of Object.entries(result.byBucket)) process.stderr.write(`  ${k.padEnd(12)} file=${String(v.files).padStart(5)} righe=${String(v.lines).padStart(7)} nonvuote=${String(v.nonEmpty).padStart(7)} rami=${String(v.branches).padStart(6)}\n`);
  if (result.unknownRoots.length) process.stderr.write(`  file di codice fuori da ogni radice nota: ${result.unknownRoots.length}\n`);
}
