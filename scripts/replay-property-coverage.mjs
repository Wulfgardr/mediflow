#!/usr/bin/env node

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

function walkPropertyTests(rootDir) {
  const libDir = path.join(rootDir, 'lib');
  if (!fs.existsSync(libDir)) return [];
  const results = [];
  const stack = [libDir];
  while (stack.length > 0) {
    const dir = stack.pop();
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile() && entry.name.endsWith('.property.test.ts')) {
        results.push(path.relative(rootDir, full).split(path.sep).join('/'));
      }
    }
  }
  return results.sort();
}

const HARNESS_INFRA_MODULES = new Set([
  'lib/db-server.ts',
  'lib/schema.ts',
  'lib/archive-generation.ts',
]);

export function extractTargetModules(rootDir, suiteRelPath) {
  const absSuite = path.join(rootDir, suiteRelPath);
  const src = fs.readFileSync(absSuite, 'utf8');
  const suiteDir = path.dirname(absSuite);
  const targets = new Set();
  const importRe = /(?:from\s+|import\s*\(\s*|import\s+)['"](\.\.?\/[^'"]+)['"]/g;
  let match;
  while ((match = importRe.exec(src)) !== null) {
    const rawRel = match[1];
    let resolved = path.resolve(suiteDir, rawRel);
    if (!fs.existsSync(resolved) && fs.existsSync(`${resolved}.ts`)) {
      resolved = `${resolved}.ts`;
    } else if (!fs.existsSync(resolved) && fs.existsSync(`${resolved}.mjs`)) {
      resolved = `${resolved}.mjs`;
    } else if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory() && fs.existsSync(path.join(resolved, 'index.ts'))) {
      resolved = path.join(resolved, 'index.ts');
    }
    if (fs.existsSync(resolved) && fs.statSync(resolved).isFile()) {
      const rel = path.relative(rootDir, resolved).split(path.sep).join('/');
      if (!rel.endsWith('.test.ts') && !rel.endsWith('.test.mjs')) {
        targets.add(rel);
      }
    }
  }
  const nonInfra = [...targets].filter((rel) => !HARNESS_INFRA_MODULES.has(rel));
  return (nonInfra.length > 0 ? nonInfra : [...targets]).sort();
}

function getTouchedFiles(repoDir, sha) {
  const res = spawnSync(
    'git',
    ['-C', repoDir, 'diff-tree', '--no-commit-id', '--name-only', '-r', sha],
    { encoding: 'utf8' },
  );
  if (res.status !== 0) return [];
  return res.stdout.split('\n').map((s) => s.trim()).filter(Boolean);
}

function fileExistsAtParent(repoDir, sha, relPath) {
  const res = spawnSync(
    'git',
    ['-C', repoDir, 'cat-file', '-e', `${sha}^:${relPath}`],
    { stdio: 'ignore' },
  );
  return res.status === 0;
}

function hasParentCommit(repoDir, sha) {
  const res = spawnSync(
    'git',
    ['-C', repoDir, 'rev-parse', '--verify', `${sha}^`],
    { stdio: 'ignore' },
  );
  return res.status === 0;
}

function extractArchive(repoDir, rev, targetDir) {
  const arch = spawnSync('git', ['-C', repoDir, 'archive', rev], {
    maxBuffer: 256 * 1024 * 1024,
  });
  if (arch.status !== 0) {
    return { ok: false, reason: `git archive fallito (${arch.status})` };
  }
  const untar = spawnSync('tar', ['-x', '-C', targetDir], {
    input: arch.stdout,
    encoding: 'utf8',
  });
  if (untar.status !== 0) {
    return { ok: false, reason: `tar -x fallito (${untar.status})` };
  }
  return { ok: true };
}

function extractFailingTestNames(output) {
  const names = new Set();
  for (const line of output.split('\n')) {
    const m = line.match(/^✖\s+(.+?)\s+\(\d+(?:\.\d+)?ms\)\s*$/u);
    if (m) names.add(m[1].trim());
  }
  return names;
}

function extractPassingTestNames(output) {
  const names = new Set();
  for (const line of output.split('\n')) {
    const m = line.match(/^✔\s+(.+?)\s+\(\d+(?:\.\d+)?ms\)\s*$/u);
    if (m) names.add(m[1].trim());
  }
  return names;
}

function extractFailureEvidenceByTest(output) {
  const evidence = new Map();
  let current = null;
  for (const line of output.split('\n')) {
    const header = line.match(/^✖\s+(.+?)\s+\(\d+(?:\.\d+)?ms\)\s*$/u);
    if (header) {
      current = header[1].trim();
      continue;
    }
    if (current === null) continue;
    if (/^\S/u.test(line)) {
      current = null;
      continue;
    }
    const entry = evidence.get(current) ?? { seme: null, controesempio: null };
    const seed = line.match(/\{\s*seed:\s*(-?\d+)/u);
    const counter = line.match(/Counterexample:\s*(.+)$/u);
    if (seed && entry.seme === null) entry.seme = Number(seed[1]);
    if (counter && entry.controesempio === null) entry.controesempio = counter[1].trim();
    evidence.set(current, entry);
  }
  return evidence;
}

function classifyFailure(output, timedOut) {
  if (timedOut) {
    return { stato: 'non_eseguibile', motivo: 'timeout esecuzione (>30s)' };
  }
  const isPropFailure = output.includes('Property failed after')
    || output.includes('Counterexample:')
    || output.includes('AssertionError');

  const loadErrors = [
    [/ERR_MODULE_NOT_FOUND[^\n]*/u, 'modulo o dipendenza non trovata nella revisione storica'],
    [/does not provide an export named[^\n]*/u, 'export mancante nella revisione storica (API cambiata)'],
    [/SyntaxError:[^\n]*/u, 'errore sintassi o import incompatibile'],
    [/TypeError:[^\n]*is not a function/u, 'firma o export incompatibile nella revisione storica'],
  ];

  if (!isPropFailure) {
    for (const [pattern, label] of loadErrors) {
      const m = output.match(pattern);
      if (m) return { stato: 'non_eseguibile', motivo: `${label}: ${m[0].slice(0, 120)}` };
    }
    const firstErr = output.split('\n').find((line) => /Error|FAIL|✖/u.test(line)) ?? 'errore runtime sconosciuto';
    return { stato: 'non_eseguibile', motivo: firstErr.trim().slice(0, 140) };
  }

  return {
    stato: 'provato',
    failingTests: extractFailingTestNames(output),
    evidenceByTest: extractFailureEvidenceByTest(output),
  };
}

function suiteSlug(suiteRelPath) {
  return suiteRelPath.replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-|-$/g, '');
}

function runSuiteAtRevision({ repoDir, suiteRelPath, rev, timeoutMs }) {
  const tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mediflow-replay-tree-')));
  const dataDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mediflow-replay-data-')));
  try {
    const ext = extractArchive(repoDir, rev, tmpDir);
    if (!ext.ok) {
      return { ok: false, status: -1, output: '', timedOut: false, extractError: ext.reason };
    }

    const repoNodeModules = path.join(repoDir, 'node_modules');
    const tmpNodeModules = path.join(tmpDir, 'node_modules');
    if (fs.existsSync(repoNodeModules) && !fs.existsSync(tmpNodeModules)) {
      fs.symlinkSync(repoNodeModules, tmpNodeModules, 'dir');
    }

    const dstSuite = path.join(tmpDir, suiteRelPath);
    fs.mkdirSync(path.dirname(dstSuite), { recursive: true });
    fs.copyFileSync(path.join(repoDir, suiteRelPath), dstSuite);

    const runnerFiles = ['scripts/run-strip-types.mjs', 'scripts/register-strip-types-loader.mjs'];
    let hasRunner = true;
    for (const rf of runnerFiles) {
      const srcRunner = path.join(repoDir, rf);
      if (fs.existsSync(srcRunner)) {
        const dstRunner = path.join(tmpDir, rf);
        fs.mkdirSync(path.dirname(dstRunner), { recursive: true });
        fs.copyFileSync(srcRunner, dstRunner);
      } else {
        hasRunner = false;
      }
    }

    const env = {
      ...process.env,
      MEDIFLOW_DATA_DIR: dataDir,
      MEDIFLOW_E2E_DISABLE_LEGACY_COPY: '1',
    };
    for (const key of Object.keys(env)) {
      if (key.startsWith('NODE_TEST')) {
        delete env[key];
      }
    }

    const cmdArgs = hasRunner
      ? ['scripts/run-strip-types.mjs', '--test', suiteRelPath]
      : ['--experimental-strip-types', '--test', suiteRelPath];

    const proc = spawnSync(process.execPath, cmdArgs, {
      cwd: tmpDir,
      env,
      encoding: 'utf8',
      timeout: timeoutMs,
    });

    return {
      ok: proc.status === 0,
      status: proc.status ?? 1,
      output: `${proc.stdout ?? ''}${proc.stderr ?? ''}`,
      timedOut: Boolean(proc.error && proc.error.code === 'ETIMEDOUT'),
      extractError: null,
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

function runReplayCase({ repoDir, suiteRelPath, sha, logsDir, timeoutMs }) {
  const before = runSuiteAtRevision({ repoDir, suiteRelPath, rev: `${sha}^`, timeoutMs });
  if (before.extractError) {
    return { stato: 'non_eseguibile', motivo: before.extractError };
  }
  if (before.ok) {
    return { stato: 'non_catturato' };
  }

  const classified = classifyFailure(before.output, before.timedOut);
  if (classified.stato !== 'provato') {
    return classified;
  }

  const after = runSuiteAtRevision({ repoDir, suiteRelPath, rev: sha, timeoutMs });
  if (after.extractError) {
    return { stato: 'non_eseguibile', motivo: `post-fix: ${after.extractError}` };
  }
  if (after.timedOut) {
    return { stato: 'non_eseguibile', motivo: 'post-fix: timeout esecuzione (>30s)' };
  }

  const passingAfter = extractPassingTestNames(after.output);
  const failingAfter = extractFailingTestNames(after.output);
  if (!after.ok && passingAfter.size === 0 && failingAfter.size === 0) {
    const afterClassified = classifyFailure(after.output, after.timedOut);
    return {
      stato: 'non_eseguibile',
      motivo: `post-fix: ${afterClassified.motivo ?? 'errore esecuzione modulo'}`,
    };
  }

  const passedAfterFix = [...classified.failingTests].filter((name) => passingAfter.has(name));
  if (passedAfterFix.length === 0) {
    const stillFailing = [...classified.failingTests].some((name) => failingAfter.has(name));
    if (stillFailing) {
      return { stato: 'non_catturato' };
    }
    return {
      stato: 'non_eseguibile',
      motivo: 'post-fix: il test fallito a <sha>^ non risulta eseguito e verde a <sha>',
    };
  }

  const fixedEvidence = passedAfterFix
    .map((name) => classified.evidenceByTest.get(name))
    .find((entry) => entry && (entry.seme !== null || entry.controesempio !== null));
  const result = {
    stato: 'provato',
    seme: fixedEvidence?.seme ?? null,
    controesempio: fixedEvidence?.controesempio ?? null,
  };

  if (logsDir) {
    fs.mkdirSync(logsDir, { recursive: true });
    const logName = `${suiteSlug(suiteRelPath)}-${sha.slice(0, 10)}-ROSSO.log`;
    const logPath = path.join(logsDir, logName);
    fs.writeFileSync(
      logPath,
      [
        `# Suite: ${suiteRelPath}`,
        `# Target pre-fix (ROSSO): ${sha}^`,
        `# Exit code pre-fix: ${before.status}`,
        '',
        before.output,
        '',
        `# Target post-fix (VERDE): ${sha}`,
        `# Exit code post-fix: ${after.status}`,
        `# Test passati a <sha>: ${passedAfterFix.join(' | ')}`,
        '',
        after.output,
      ].join('\n'),
      'utf8',
    );
    result.log = logName;
  }

  return result;
}

function loadExclusions(repoDir, exclusionsPath) {
  const resolved = exclusionsPath
    ? path.resolve(exclusionsPath)
    : path.join(repoDir, 'scripts/replay-property-exclusions.json');
  const map = new Map();
  if (!fs.existsSync(resolved)) return map;
  const parsed = JSON.parse(fs.readFileSync(resolved, 'utf8'));
  for (const item of parsed.esclusioni ?? []) {
    if (typeof item?.suite === 'string' && typeof item?.sha === 'string' && typeof item?.motivo === 'string') {
      const categoria = item.categoria === 'non_difetto' ? 'non_difetto' : 'altra_regola';
      map.set(`${item.suite}::${item.sha}`, { categoria, motivo: item.motivo });
    }
  }
  return map;
}

export function replayPropertyCoverage({
  repoDir,
  defectsPath,
  logsDir = null,
  suiteFilter = null,
  exclusionsPath = null,
  timeoutMs = 30000,
}) {
  const allSuites = walkPropertyTests(repoDir);
  const suites = suiteFilter ? allSuites.filter((s) => s === suiteFilter) : allSuites;
  const exclusions = loadExclusions(repoDir, exclusionsPath);

  const defects = fs
    .readFileSync(defectsPath, 'utf8')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line));

  const touchedCache = new Map();
  function touchedFor(sha) {
    if (!touchedCache.has(sha)) {
      touchedCache.set(sha, getTouchedFiles(repoDir, sha));
    }
    return touchedCache.get(sha);
  }

  const perClasse = {};
  const bumpClass = (classe, key) => {
    if (!perClasse[classe]) {
      perClasse[classe] = {
        candidati: 0,
        provati: 0,
        non_catturati: 0,
        altra_regola: 0,
        non_difetto: 0,
        non_eseguibili: 0,
      };
    }
    perClasse[classe].candidati += 1;
    perClasse[classe][key] += 1;
  };

  let totalCandidati = 0;
  let totalProvati = 0;
  let totalNonCatturati = 0;
  let totalAltraRegola = 0;
  let totalNonDifetto = 0;
  let totalNonEseguibili = 0;

  const suiteReports = [];

  for (const suiteRelPath of suites) {
    const targetModules = extractTargetModules(repoDir, suiteRelPath);
    const targetSet = new Set(targetModules);
    const conteggi = {
      candidati: 0,
      provati: 0,
      non_catturati: 0,
      altra_regola: 0,
      non_difetto: 0,
      non_eseguibili: 0,
    };
    const casi = [];

    for (const defect of defects) {
      const touched = touchedFor(defect.sha);
      const matchedModules = touched.filter((f) => targetSet.has(f));
      if (matchedModules.length === 0) continue;

      conteggi.candidati += 1;
      totalCandidati += 1;

      const classe = defect.classe ?? 'sconosciuta';
      const exclusion = exclusions.get(`${suiteRelPath}::${defect.sha}`);
      let outcome;
      if (exclusion) {
        outcome = { stato: exclusion.categoria, motivo: exclusion.motivo };
      } else if (!hasParentCommit(repoDir, defect.sha)) {
        outcome = { stato: 'non_eseguibile', motivo: 'commit iniziale senza genitore' };
      } else if (!matchedModules.some((m) => fileExistsAtParent(repoDir, defect.sha, m))) {
        outcome = { stato: 'non_eseguibile', motivo: 'modulo introdotto in questo commit (assente a <sha>^)' };
      } else {
        outcome = runReplayCase({
          repoDir,
          suiteRelPath,
          sha: defect.sha,
          logsDir,
          timeoutMs,
        });
      }

      if (outcome.stato === 'provato') {
        conteggi.provati += 1;
        totalProvati += 1;
        bumpClass(classe, 'provati');
      } else if (outcome.stato === 'non_catturato') {
        conteggi.non_catturati += 1;
        totalNonCatturati += 1;
        bumpClass(classe, 'non_catturati');
      } else if (outcome.stato === 'altra_regola') {
        conteggi.altra_regola += 1;
        totalAltraRegola += 1;
        bumpClass(classe, 'altra_regola');
      } else if (outcome.stato === 'non_difetto') {
        conteggi.non_difetto += 1;
        totalNonDifetto += 1;
        bumpClass(classe, 'non_difetto');
      } else {
        conteggi.non_eseguibili += 1;
        totalNonEseguibili += 1;
        bumpClass(classe, 'non_eseguibili');
      }

      casi.push({
        sha: defect.sha,
        classe,
        moduli_toccati: matchedModules.sort(),
        ...outcome,
      });
    }

    suiteReports.push({
      file: suiteRelPath,
      moduli: targetModules,
      conteggi,
      casi,
    });
  }

  const sortedPerClasse = Object.fromEntries(
    Object.entries(perClasse).sort(([a], [b]) => a.localeCompare(b)),
  );

  return {
    schemaVersion: 4,
    riepilogo: {
      suite_esaminate: suiteReports.length,
      candidati_totali: totalCandidati,
      difetti_effettivi: totalCandidati - totalNonDifetto,
      provati: totalProvati,
      non_catturati: totalNonCatturati,
      altra_regola: totalAltraRegola,
      non_difetto: totalNonDifetto,
      non_eseguibili: totalNonEseguibili,
    },
    per_classe: sortedPerClasse,
    suite: suiteReports,
  };
}

function main() {
  const args = process.argv.slice(2);
  const getArg = (flag) => {
    const idx = args.indexOf(flag);
    return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : null;
  };

  const repoDir = path.resolve(getArg('--repo') ?? path.resolve(import.meta.dirname, '..'));
  const defectsPath = getArg('--defects');
  const outPath = getArg('--out');
  const logsDir = getArg('--logs-dir');
  const suiteFilter = getArg('--suite');
  const exclusionsPath = getArg('--exclusions');

  if (!defectsPath) {
    process.stderr.write('Uso: node scripts/replay-property-coverage.mjs --defects <difetti.jsonl> [--out <copertura.json>] [--logs-dir <dir>] [--suite <file>] [--exclusions <json>]\n');
    process.exit(2);
  }

  const report = replayPropertyCoverage({
    repoDir,
    defectsPath: path.resolve(defectsPath),
    logsDir: logsDir ? path.resolve(logsDir) : null,
    suiteFilter,
    exclusionsPath,
  });

  const payload = `${JSON.stringify(report, null, 2)}\n`;
  if (outPath) {
    fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
    fs.writeFileSync(path.resolve(outPath), payload, 'utf8');
  } else {
    process.stdout.write(payload);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
