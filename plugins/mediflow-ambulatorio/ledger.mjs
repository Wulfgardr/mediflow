import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const LEDGER = 'ledger.json';
const NAME = /^(?:fonts\/)?[a-zA-Z][a-zA-Z0-9.-]*$/u;
const REVISION = /^[0-9a-f]{40}(?:\+modifiche)?$/u;
const VERSION = /^\d+\.\d+\.\d+$/u;
export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

export function createAmbulatorioLedger({ version, revision, node }, files) {
    if (!VERSION.test(version) || !REVISION.test(revision) || !path.isAbsolute(node)
        || ![...files.keys()].every(name => NAME.test(name) && name !== LEDGER)) throw Error();
    return Buffer.from(JSON.stringify({ schemaVersion: 1, version, revision, node,
        files: Object.fromEntries([...files].sort(([left], [right]) => left < right ? -1 : 1).map(([name, bytes]) => [name, sha256(bytes)])) }) + '\n');
}

function owned(file, directory) {
    const entry = fs.lstatSync(file);
    if (entry.uid !== process.getuid() || (entry.mode & 0o7777) !== (directory ? 0o700 : 0o600)
        || (directory ? !entry.isDirectory() : !entry.isFile() || entry.nlink !== 1)) throw Error();
}

export function verifyAmbulatorioInstallation(directory) {
    owned(directory, true);
    const bytes = fs.readFileSync(path.join(directory, LEDGER));
    const ledger = JSON.parse(bytes.toString('utf8'));
    if (path.basename(directory) !== sha256(bytes) || Object.keys(ledger).join() !== 'schemaVersion,version,revision,node,files'
        || ledger.schemaVersion !== 1 || !VERSION.test(ledger.version) || !REVISION.test(ledger.revision)
        || ledger.node !== fs.realpathSync(process.execPath)
        || !Object.keys(ledger.files).every(name => NAME.test(name) && name !== LEDGER)) throw Error();
    const present = fs.readdirSync(directory, { recursive: true, encoding: 'utf8' }).sort();
    const expected = [...new Set([LEDGER, ...Object.keys(ledger.files).flatMap(name => name.includes('/') ? [path.dirname(name), name] : [name])])].sort();
    if (present.join() !== expected.join()) throw Error();
    for (const name of present) owned(path.join(directory, name), !Object.hasOwn(ledger.files, name) && name !== LEDGER);
    for (const [name, digest] of Object.entries(ledger.files)) if (sha256(fs.readFileSync(path.join(directory, name))) !== digest) throw Error();
    return ledger;
}
