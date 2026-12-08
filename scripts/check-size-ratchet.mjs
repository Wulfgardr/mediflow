#!/usr/bin/env node
import fs from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { measure } from './size-measure.mjs';

export const SLACK = Object.freeze({ nonEmpty: 0, branches: 0 });
export const METRICS = Object.freeze(['nonEmpty', 'branches']);

export function ratchetFrom(m) {
  return {
    schema: 'mediflow-size-ratchet/1',
    revision: m.revision,
    method: m.method,
    totals: { files: m.totals.files, nonEmpty: m.totals.nonEmpty, branches: m.totals.branches },
  };
}

export function compareCeilings(ceiling, baseCeiling) {
  return METRICS.filter((k) => ceiling.totals[k] > baseCeiling.totals[k])
    .map((k) => `il tetto ${k} sale da ${baseCeiling.totals[k]} a ${ceiling.totals[k]} rispetto alla base: scripts/size-ratchet.json può solo scendere.`);
}

export function compare(current, ceiling, slack = SLACK) {
  const problems = [];
  for (const k of METRICS) {
    const now = current.totals[k];
    const max = ceiling.totals[k];
    if (now > max) problems.push(`${k}: ${now} supera il tetto ${max} (+${now - max}). Il codice di produzione può solo diminuire: togli almeno altrettanto nella stessa PR.`);
    else if (max - now > slack[k]) problems.push(`${k}: ${now} è ${max - now} sotto il tetto ${max}. Abbassa il tetto con \`npm run check:size-ratchet -- --update\` nella stessa PR: il margine non può restare libero.`);
  }
  if (current.unknownRoots.length > 0) {
    problems.push(`file di codice in cartelle che la misura non classifica: ${current.unknownRoots.slice(0, 10).join(', ')}. Aggiungi la cartella a SCOPE_ROOTS o NON_PRODUCT_ROOTS.`);
  }
  return problems;
}

export function updateRatchet(current, ceiling) {
  const grown = METRICS.filter((k) => current.totals[k] > ceiling.totals[k]);
  return grown.length ? { refused: grown } : { ratchet: ratchetFrom(current) };
}

function arg(argv, name, dflt) {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : dflt;
}

function readBaseCeiling(repo, baseRef, rel) {
  const spec = `${baseRef}:${rel}`;
  if (spawnSync('git', ['-C', repo, 'cat-file', '-e', spec]).status !== 0) return null;
  return JSON.parse(execFileSync('git', ['-C', repo, 'show', spec]).toString());
}

function main(argv) {
  const repo = path.resolve(arg(argv, 'repo', process.cwd()));
  const ratchetPath = path.resolve(repo, arg(argv, 'ratchet', 'scripts/size-ratchet.json'));
  const current = measure({ repo, rev: arg(argv, 'rev', 'HEAD'), top: 0 });
  const ceiling = JSON.parse(fs.readFileSync(ratchetPath, 'utf8'));
  if (argv.includes('--update')) {
    const update = updateRatchet(current, ceiling);
    if (update.refused) { console.error(`--update rifiutato: crescono ${update.refused.join(', ')}.`); return 1; }
    fs.writeFileSync(ratchetPath, JSON.stringify(update.ratchet, null, 2) + '\n');
    console.log(`tetto aggiornato: righe non vuote ${current.totals.nonEmpty}, rami ${current.totals.branches}.`);
    return 0;
  }
  const problems = compare(current, ceiling);
  const baseRef = arg(argv, 'base-ref');
  if (baseRef) {
    const baseCeiling = readBaseCeiling(repo, baseRef, path.relative(repo, ratchetPath).split(path.sep).join('/'));
    if (baseCeiling) problems.push(...compareCeilings(ceiling, baseCeiling));
  }
  const line = `righe non vuote ${current.totals.nonEmpty}/${ceiling.totals.nonEmpty}, rami ${current.totals.branches}/${ceiling.totals.branches}`;
  if (problems.length) { console.error(`check:size-ratchet: ${line}\n- ${problems.join('\n- ')}`); return 1; }
  console.log(`check:size-ratchet: ${line}.`);
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2));
