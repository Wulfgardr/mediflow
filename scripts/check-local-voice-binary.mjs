#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { LOCAL_VOICE_BINARY_RELATIVE, pinnedLocalVoiceEntry, readRegularBinaryBytes, sha256Buffer } from './local-voice-service.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SOURCES = 'native/local-voice';
const BINARIES = `${SOURCES}/bin/`;
const REBUILD = 'Ricostruisci il programma con la CI `local-voice.yml` sulla testa del ramo e aggiorna `scripts/local-voice-binary.json` e `native/local-voice/bin/darwin-arm64/mediflow-voice` con quella build.';

const git = (root, args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

export function localVoiceSourceDigest(root, revision = 'HEAD') {
  const listing = git(root, ['ls-tree', '-r', '--full-tree', revision, '--', SOURCES]).split('\n')
    .filter(line => line && !line.split('\t')[1].startsWith(BINARIES));
  return crypto.createHash('sha256').update(listing.join('\n')).digest('hex');
}

export function checkLocalVoiceBinary(root = ROOT) {
  const pinned = pinnedLocalVoiceEntry(root, { platform: 'darwin', arch: 'arm64' });
  if (!pinned.ok) return [`Manifesto della voce non valido (${pinned.reason}).`];
  const { manifest, entry } = pinned;
  const problems = [];
  if (manifest.relativePath !== LOCAL_VOICE_BINARY_RELATIVE) problems.push(`Il manifesto indica ${manifest.relativePath}, il launcher avvia ${LOCAL_VOICE_BINARY_RELATIVE}.`);
  const read = readRegularBinaryBytes(path.join(root, LOCAL_VOICE_BINARY_RELATIVE));
  if (!read.ok) problems.push(`Manca il programma della voce in ${LOCAL_VOICE_BINARY_RELATIVE} (${read.reason}).`);
  else if (sha256Buffer(read.bytes) !== entry.sha256 || read.bytes.length !== entry.bytes) {
    problems.push(`L'impronta di ${LOCAL_VOICE_BINARY_RELATIVE} (${sha256Buffer(read.bytes)}, ${read.bytes.length} byte) differisce dal manifesto (${entry.sha256}, ${entry.bytes} byte).`);
  }
  if (!Number.isSafeInteger(entry.runId) || entry.runId <= 0 || !/^[0-9a-f]{40}$/u.test(entry.commit ?? '') || !/^[0-9a-f]{64}$/u.test(entry.sourceDigest ?? '')) {
    problems.push('Il manifesto non nomina la run, il commit e l\'impronta dei sorgenti che hanno costruito il programma.');
    return problems;
  }
  try { git(root, ['merge-base', '--is-ancestor', entry.commit, 'HEAD']); }
  catch {
    problems.push(`Il commit di costruzione ${entry.commit} non è antenato di HEAD.`);
    return problems;
  }
  const changed = git(root, ['diff', '--name-only', entry.commit, 'HEAD', '--', SOURCES, `:(exclude)${BINARIES}`]).split('\n').filter(Boolean);
  if (changed.length) problems.push(`Da ${entry.commit.slice(0, 9)} i sorgenti della voce sono cambiati: ${changed.join(', ')}.`);
  else if (localVoiceSourceDigest(root) !== entry.sourceDigest) problems.push('I sorgenti della voce in HEAD non sono quelli della build fissata nel manifesto.');
  return problems;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.argv[2] === '--source-digest') {
    console.log(localVoiceSourceDigest(ROOT));
  } else {
    const problems = checkLocalVoiceBinary();
    if (problems.length) {
      for (const problem of problems) console.error(`ERRORE: ${problem}`);
      console.error(REBUILD);
      process.exit(1);
    }
    console.log('Programma della voce: impronta, build e sorgenti coincidono con il manifesto.');
  }
}
