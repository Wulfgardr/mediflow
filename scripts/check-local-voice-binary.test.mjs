import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkLocalVoiceBinary, localVoiceSourceDigest } from './check-local-voice-binary.mjs';
import { LOCAL_VOICE_BINARY_RELATIVE } from './local-voice-service.mjs';

const git = (root, ...args) => execFileSync('git', ['-c', 'user.name=Prova', '-c', 'user.email=prova@example.invalid', '-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', ...args],
  { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const write = (root, relative, content) => { mkdirSync(path.dirname(path.join(root, relative)), { recursive: true }); writeFileSync(path.join(root, relative), content); };
const commitAll = (root, message) => { git(root, 'add', '-A'); git(root, 'commit', '-q', '-m', message); return git(root, 'rev-parse', 'HEAD'); };

function repository() {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'mediflow-voce-binario-')));
  git(root, 'init', '-q', '-b', 'main');
  write(root, 'native/local-voice/service/src/main.rs', 'fn main() {}\n');
  write(root, 'native/local-voice/Cargo.lock', 'version = 4\n');
  const built = commitAll(root, 'sorgenti');
  const sourceDigest = localVoiceSourceDigest(root);
  const binary = Buffer.from('programma sintetico\n');
  const manifest = entry => JSON.stringify({ schemaVersion: 1, version: '0.9.1', binary: 'mediflow-voice', relativePath: LOCAL_VOICE_BINARY_RELATIVE,
    platforms: { 'darwin-arm64': { sha256: crypto.createHash('sha256').update(binary).digest('hex'), bytes: binary.length, runId: 42, commit: built, sourceDigest, ...entry } } }, null, 2);
  write(root, LOCAL_VOICE_BINARY_RELATIVE, binary);
  write(root, 'scripts/local-voice-binary.json', manifest({}));
  commitAll(root, 'programma');
  return { root, built, manifest, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

test('the binary built from the current sources passes', () => {
  const { root, cleanup } = repository();
  try { assert.deepEqual(checkLocalVoiceBinary(root), []); } finally { cleanup(); }
});

test('a binary that differs from the manifest fails', () => {
  const { root, cleanup } = repository();
  try {
    write(root, LOCAL_VOICE_BINARY_RELATIVE, 'programma diverso\n');
    assert.match(checkLocalVoiceBinary(root).join('\n'), /differisce dal manifesto/u);
  } finally { cleanup(); }
});

test('a manifest without run or commit fails', () => {
  const { root, manifest, cleanup } = repository();
  try {
    write(root, 'scripts/local-voice-binary.json', manifest({ runId: undefined }));
    assert.match(checkLocalVoiceBinary(root).join('\n'), /non nomina la run/u);
    write(root, 'scripts/local-voice-binary.json', manifest({ commit: undefined }));
    assert.match(checkLocalVoiceBinary(root).join('\n'), /non nomina la run/u);
  } finally { cleanup(); }
});

test('a build commit that is not an ancestor of HEAD fails', () => {
  const { root, manifest, cleanup } = repository();
  try {
    git(root, 'checkout', '-q', '--orphan', 'altro');
    const foreign = commitAll(root, 'storia estranea');
    git(root, 'checkout', '-q', 'main');
    write(root, 'scripts/local-voice-binary.json', manifest({ commit: foreign }));
    assert.match(checkLocalVoiceBinary(root).join('\n'), /non è antenato di HEAD/u);
    write(root, 'scripts/local-voice-binary.json', manifest({ commit: 'f'.repeat(40) }));
    assert.match(checkLocalVoiceBinary(root).join('\n'), /non è antenato di HEAD/u);
  } finally { cleanup(); }
});

test('sources changed after the build commit fail; the binary folder does not count', () => {
  const { root, cleanup } = repository();
  try {
    write(root, 'native/local-voice/bin/darwin-arm64/LEGGIMI', 'nota\n');
    commitAll(root, 'solo cartella dei programmi');
    assert.deepEqual(checkLocalVoiceBinary(root), []);
    write(root, 'native/local-voice/service/src/main.rs', 'fn main() { println!("nuovo"); }\n');
    commitAll(root, 'sorgenti nuovi');
    assert.match(checkLocalVoiceBinary(root).join('\n'), /sorgenti della voce sono cambiati: native\/local-voice\/service\/src\/main\.rs/u);
  } finally { cleanup(); }
});

test('a build made from other sources than the named commit fails', () => {
  const { root, manifest, cleanup } = repository();
  try {
    write(root, 'scripts/local-voice-binary.json', manifest({ sourceDigest: '0'.repeat(64) }));
    assert.match(checkLocalVoiceBinary(root).join('\n'), /non sono quelli della build/u);
  } finally { cleanup(); }
});
