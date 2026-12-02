import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { assertBuildInputMetadata } from '../build-input-metadata.mjs';
import { bancoPaths, readBancoReference, validateBancoData, visionScratch } from './banco-paths.mjs';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mf-banco-paths-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const paths = bancoPaths({ MF_BANCO_SCRATCH: path.join(root, 'scratch') });
  fs.mkdirSync(paths.scratch);
  return { root, paths };
}

test('mantiene la selezione Vision implicita ed esplicita', () => {
  const expected = { scratch: visionScratch, data: path.join(visionScratch, 'apfs', 'banco'), needsContainer: true };
  assert.deepEqual(bancoPaths({}), expected);
  assert.deepEqual(bancoPaths({ MF_BANCO_SCRATCH: visionScratch }), expected);
});

test('distingue bootstrap da lettura del banco sintetico e non crea cartelle', t => {
  const { paths } = fixture(t);
  validateBancoData(paths);
  assert.throws(() => readBancoReference(paths), /senza SYNTHETIC_ONLY/);
  assert.deepEqual(fs.readdirSync(paths.scratch), []);

  fs.mkdirSync(paths.data, { recursive: true });
  fs.writeFileSync(path.join(paths.data, 'medical.db'), 'fixture');
  assert.throws(() => validateBancoData(paths), /senza SYNTHETIC_ONLY/);
  fs.writeFileSync(path.join(paths.data, 'SYNTHETIC_ONLY'), 'fixture');
  const reference = { referenceId: 'synthetic-reference', emptyId: 'synthetic-empty' };
  fs.writeFileSync(path.join(paths.data, 'reference.json'), JSON.stringify(reference));
  assert.deepEqual(readBancoReference(paths), reference);
});

test('rifiuta la radice stessa e un percorso fratello con prefisso simile', t => {
  const { paths } = fixture(t);
  for (const data of [paths.scratch, `${paths.scratch}-sibling/banco`]) {
    assert.throws(() => validateBancoData({ ...paths, data }), /fuori dallo scratch/);
  }
});

test('rifiuta il symlink a cartelle esterne anche se il database non esiste ancora', t => {
  const { paths, root } = fixture(t);
  const outside = path.join(root, 'outside');
  const link = path.join(paths.scratch, 'link');
  fs.mkdirSync(outside);
  fs.symlinkSync(outside, link, 'dir');
  assert.throws(() => validateBancoData({ ...paths, data: path.join(link, 'banco') }), /symlink fuori scratch/);
});

test('rifiuta marker, database o riferimento puntati a fixture esterne', t => {
  const { paths, root } = fixture(t);
  const outside = path.join(root, 'fixture');
  fs.writeFileSync(outside, '{}');
  fs.mkdirSync(paths.data, { recursive: true });
  for (const name of ['SYNTHETIC_ONLY', 'medical.db', 'reference.json']) {
    const file = path.join(paths.data, name);
    fs.symlinkSync(outside, file, 'file');
    assert.throws(() => validateBancoData(paths), new RegExp(`${name} deve essere un file regolare`));
    fs.unlinkSync(file);
    fs.writeFileSync(file, '{}');
  }
});

test('stop rimuove solo il link del banco e rende il checkout ammissibile alla build', t => {
  const { root, paths } = fixture(t);
  const sourceRoot = path.join(fs.realpathSync(root), 'checkout');
  const scripts = path.join(sourceRoot, 'scripts/ui-identita');
  fs.mkdirSync(scripts, { recursive: true });
  for (const name of ['banco.mjs', 'banco-paths.mjs']) {
    fs.copyFileSync(path.join(import.meta.dirname, name), path.join(scripts, name));
  }
  const cache = path.join(sourceRoot, 'node_modules/.cache');
  const target = path.join(paths.data, 'next-output');
  const hash = createHash('sha256').update(paths.data).digest('hex').slice(0, 8);
  const link = path.join(cache, `mf-ui-identita-31501-${hash}`);
  const config = path.join(sourceRoot, 'tsconfig.json');
  const includes = { include: ['src/**/*.ts', path.relative(sourceRoot, link) + '/dev/types/**/*.ts'] };
  fs.writeFileSync(config, JSON.stringify(includes, null, 2));
  const stop = () => spawnSync(process.execPath, [path.join(scripts, 'banco.mjs'), 'stop'], {
    env: { ...process.env, MF_BANCO_SCRATCH: paths.scratch, MEDIFLOW_DATA_DIR: paths.data, MF_BANCO_HTTP_PORT: '31501' },
    encoding: 'utf8',
  });
  fs.mkdirSync(cache, { recursive: true });
  fs.mkdirSync(target, { recursive: true });
  const foreign = path.join(cache, 'mf-ui-identita-31502-' + hash);
  fs.symlinkSync(target, foreign, 'dir');
  fs.symlinkSync(target, link, 'dir');
  assert.throws(() => assertBuildInputMetadata({ sourceRoot }), /unadmitted alias/);
  const stopped = stop();
  assert.equal(stopped.status, 0, stopped.stderr);
  assert.equal(fs.lstatSync(link, { throwIfNoEntry: false }), undefined);
  assert.deepEqual(JSON.parse(fs.readFileSync(config)), { include: ['src/**/*.ts'] });
  assert.equal(fs.readlinkSync(foreign), target);
  fs.unlinkSync(foreign);
  assert.ok(fs.statSync(target).isDirectory());
  assert.doesNotThrow(() => assertBuildInputMetadata({ sourceRoot }));
  assert.equal(stop().status, 0);

  fs.symlinkSync(paths.scratch, link, 'dir');
  assert.notEqual(stop().status, 0);
  assert.equal(fs.readlinkSync(link), paths.scratch);
  fs.unlinkSync(link);
  fs.mkdirSync(link);
  assert.notEqual(stop().status, 0);
  assert.ok(fs.statSync(link).isDirectory());
});
