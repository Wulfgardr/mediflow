import fs from 'node:fs';
import path from 'node:path';
import { createPrivateKey, createPublicKey, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import { pathToFileURL } from 'node:url';
import { createInterface } from 'node:readline/promises';
import type Database from 'better-sqlite3';
import { assertPrivateDirectory, restrictNewPrivateDirectory } from './windows-private-directory.mjs';
import { openAdmittedSqlite } from '../lib/sqlite-maintenance-admission.mjs';
import { resolveDataPath } from '../lib/data-dir.ts';
import { listAccountResetReceipts, ACCOUNT_RESET_JOURNAL_SUFFIX } from '../lib/security/account-reset-journal.ts';
import { archiveEnvelopes, readResetAdmin, readabilityFingerprint, readabilityScope, readableStatement, verifierDirectory, type ArchiveEnvelope } from '../lib/security/account-reset-readability.ts';
import { getKdfVersion, unwrapMasterKeyVersioned } from '../lib/security/security.ts';
import { deriveUnlockMaterial, openUnlockWrapping, UNLOCK_KDF_VERSION } from '../lib/security/unlock-credential.ts';
import { decodeBase64, openPatientDocumentFile } from '../lib/security/attachment-file-envelope.ts';
import { DIARY_REVISION_PREFIX, openLegacyDiaryRevision } from '../lib/diary-revision-envelope.ts';

class VerificationError extends Error {}

async function openField({ table, value, field, revision }: ArchiveEnvelope, key: CryptoKey) {
    if (value.startsWith('ENC2:')) {
        if (table !== 'attachments' || field !== 'data') throw new Error();
        await openPatientDocumentFile(value, key);
    } else if (value.startsWith(DIARY_REVISION_PREFIX) && revision && (field === 'content' || field === 'title')) {
        await openLegacyDiaryRevision(value, revision, field, key);
    } else {
        const [prefix, iv, data, ...rest] = value.split(':');
        if (prefix !== 'ENC' || !iv || !data || rest.length) throw new Error();
        const opened = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: decodeBase64(iv) }, key, decodeBase64(data)));
        try {
            const parsed: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(opened));
            if (parsed === null || (revision && typeof parsed !== 'string')) throw new Error();
        }
        finally { opened.fill(0); }
    }
}

function verifierKey(db: Database.Database) {
    const dir = verifierDirectory(db);
    if (!fs.existsSync(dir)) {
        const temporary = fs.mkdtempSync(dir + '-');
        try {
            restrictNewPrivateDirectory(temporary);
            const keys = generateKeyPairSync('ed25519');
            fs.writeFileSync(path.join(temporary, 'private.pem'), keys.privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
            fs.writeFileSync(path.join(temporary, 'public.pem'), keys.publicKey.export({ type: 'spki', format: 'pem' }), { mode: 0o600 });
            try { fs.renameSync(temporary, dir); }
            catch (error) { if (!fs.existsSync(dir)) throw error; }
        } finally { fs.rmSync(temporary, { recursive: true, force: true }); }
    }
    assertPrivateDirectory(dir);
    const keyFile = path.join(dir, 'private.pem');
    const folder = fs.lstatSync(dir), file = fs.lstatSync(keyFile);
    if (!folder.isDirectory() || !file.isFile() || file.size > 256 || (process.platform !== 'win32' &&
        [folder, file].some(stat => stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0))) throw new VerificationError('Identità del verificatore non disponibile.');
    const key = createPrivateKey(fs.readFileSync(keyFile));
    if (key.asymmetricKeyType !== 'ed25519' || !createPublicKey(key).equals(createPublicKey(fs.readFileSync(path.join(dir, 'public.pem')))))
        throw new VerificationError('Identità del verificatore non riconosciuta.');
    return key;
}

export async function verifyResetReadability(databasePath: string, receiptId: string, username: string, credential: string) {
    const lease = openAdmittedSqlite(databasePath, { role: 'reset-readability', sqliteOptions: { readonly: true, fileMustExist: true } });
    const db = lease.database;
    try {
        db.exec('BEGIN');
        const receipt = listAccountResetReceipts(db).find(entry => entry.id === receiptId);
        if (!receipt || (receipt.outcome !== 'completed' && receipt.outcome !== 'aborted') || !receipt.previousArchive.retained || !receipt.previousArchive.sha256)
            throw new VerificationError('La ricevuta non corrisponde a una copia conservata.');
        const actorId = db.prepare("SELECT id FROM users WHERE username = ? AND role = 'admin'").pluck().get(username);
        const admin = typeof actorId === 'string' ? readResetAdmin(db, actorId) : undefined;
        if (!admin) throw new VerificationError('Credenziale o amministratore non riconosciuto.');
        const salt = Uint8Array.from(Buffer.from(admin.salt, 'base64'));
        let key: CryptoKey;
        try {
            key = getKdfVersion(admin.encrypted_master_key) === UNLOCK_KDF_VERSION
                ? await openUnlockWrapping(admin.encrypted_master_key, (await deriveUnlockMaterial(credential, salt)).kek)
                : await unwrapMasterKeyVersioned(admin.encrypted_master_key, credential, salt);
        } catch { throw new VerificationError('Credenziale o amministratore non riconosciuto.'); }
        const hash = readabilityFingerprint();
        for (const envelope of archiveEnvelopes(db)) {
            try { await openField(envelope, key); }
            catch { throw new VerificationError('La copia è conservata. La credenziale attuale non apre tutti i dati cifrati dell’archivio.'); }
            hash.add(envelope);
        }
        const fingerprint = hash.finish();
        if (fingerprint === null) return;
        const scope = readabilityScope(db, admin.id, receipt.id, receipt.previousArchive.sha256, fingerprint);
        const dir = path.join(databasePath + ACCOUNT_RESET_JOURNAL_SUFFIX, receipt.id);
        const target = path.join(dir, 'readable.json');
        const temporary = path.join(dir, randomUUID() + '.tmp');
        try {
            const verifiedAt = Date.now();
            const signature = sign(null, readableStatement(scope, verifiedAt), verifierKey(db)).toString('base64');
            fs.writeFileSync(temporary, JSON.stringify({ version: 1, scope, verifiedAt, signature }), { flag: 'wx', mode: 0o600 });
            fs.renameSync(temporary, target);
        } finally { fs.rmSync(temporary, { force: true }); }
    } finally { lease.closeSync(); }
}

async function hiddenCredential() {
    const input = process.stdin;
    if (!input.isTTY || !process.stdout.isTTY) throw new VerificationError('Apri il verificatore in un terminale.');
    const raw = input.isRaw;
    const decoder = new StringDecoder('utf8');
    input.setRawMode(true);
    input.resume();
    try {
        return await new Promise<string>((resolve, reject) => {
            let value = '';
            const receive = (chunk: Buffer | string) => {
                for (const char of typeof chunk === 'string' ? chunk : decoder.write(chunk)) {
                    if (char === '\r' || char === '\n' || char === '\u0003' || char === '\u0004') {
                        input.off('data', receive);
                        if (char === '\r' || char === '\n') resolve(value);
                        else reject(new VerificationError('Verifica annullata.'));
                        return;
                    }
                    if (char === '\b' || char === '\u007f') value = Array.from(value).slice(0, -1).join('');
                    else if (char >= ' ' && value.length < 1024) value += char;
                }
            };
            input.on('data', receive);
            process.stdout.write('Credenziale di sblocco (non visibile): ');
        });
    } finally { input.setRawMode(raw); input.pause(); process.stdout.write('\n'); }
}

async function main() {
    if (!process.stdin.isTTY || !process.stdout.isTTY || process.argv.length !== 3) throw new VerificationError('Uso da terminale: node scripts/run-strip-types.mjs scripts/verify-reset-previous.ts ID_RICEVUTA');
    const terminal = createInterface({ input: process.stdin, output: process.stdout });
    let username: string;
    try { username = await terminal.question('Nome utente dell’amministratore: '); } finally { terminal.close(); }
    const file = fs.realpathSync(resolveDataPath('medical.db'));
    await verifyResetReadability(file, process.argv[2], username, await hiddenCredential());
    console.log('Verifica completata. Torna in Zona pericolo e conferma l’eliminazione della copia entro dieci minuti.');
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
    void main().catch(error => {
        console.error(error instanceof VerificationError ? error.message : 'Verifica non riuscita. La copia è conservata.');
        process.exitCode = 1;
    });
}
