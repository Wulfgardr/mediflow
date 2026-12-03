import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const PACKAGE_NAME = 'mediflow-desktop';
export const LEDGER = 'ledger.json';
export const RUNTIME = 'runtime.json';
const MAX_FILE_BYTES = 8 * 1024 * 1024;
const invalid = () => new Error('package_unavailable');
export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

export function createDesktopLedger(identity, files) {
  return JSON.stringify({ schemaVersion: 1, name: PACKAGE_NAME, version: identity.version, revision: identity.revision,
    files: Object.fromEntries([...files].sort(([left], [right]) => left < right ? -1 : 1).map(([name, bytes]) => [name, sha256(bytes)])) }) + '\n';
}

function physicalFile(directory, name) {
  const file = path.join(directory, name), stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_FILE_BYTES) throw invalid();
  return fs.readFileSync(file);
}

export function parseDesktopLedger(bytes) {
  const ledger = JSON.parse(bytes.toString('utf8'));
  if (Object.keys(ledger).join() !== 'schemaVersion,name,version,revision,files' || ledger.schemaVersion !== 1 || ledger.name !== PACKAGE_NAME
    || typeof ledger.version !== 'string' || !/^\d+\.\d+\.\d+$/u.test(ledger.version) || typeof ledger.revision !== 'string' || !/^[0-9a-f]{40}$/u.test(ledger.revision)
    || !ledger.files || typeof ledger.files !== 'object' || !Object.hasOwn(ledger.files, RUNTIME)
    || !Object.entries(ledger.files).every(([name, digest]) => /^[a-z][a-z0-9.-]*$/u.test(name) && name !== LEDGER && typeof digest === 'string' && /^[0-9a-f]{64}$/u.test(digest))) throw invalid();
  return ledger;
}

export function verifyDesktopPackage(directory) {
  if (!path.isAbsolute(directory) || !fs.lstatSync(directory).isDirectory()) throw invalid();
  const bytes = physicalFile(directory, LEDGER), ledger = parseDesktopLedger(bytes);
  if (fs.readdirSync(directory).sort().join() !== [...Object.keys(ledger.files), LEDGER].sort().join()) throw invalid();
  for (const [name, digest] of Object.entries(ledger.files)) if (sha256(physicalFile(directory, name)) !== digest) throw invalid();
  const runtime = JSON.parse(physicalFile(directory, RUNTIME).toString('utf8'));
  if (Object.keys(runtime).join() !== 'schemaVersion,nodePath,sourceRoot,revision,dataDir' || runtime.schemaVersion !== 1 || runtime.revision !== ledger.revision) throw invalid();
  for (const name of ['nodePath', 'sourceRoot', 'dataDir']) {
    if (typeof runtime[name] !== 'string' || !path.isAbsolute(runtime[name]) || fs.realpathSync(runtime[name]) !== runtime[name]) throw invalid();
  }
  return { ledger, fingerprint: sha256(bytes), runtime };
}
