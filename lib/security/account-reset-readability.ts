import { createHash, createPublicKey, verify } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { ENCRYPTED_COLUMNS_BY_TABLE, toSqlColumnName } from '../encrypted-columns';
import { readSqliteArchiveGeneration } from '../archive-generation';
import { DIARY_REVISION_PREFIX, type DiaryRevisionBinding } from '../diary-revision-envelope';
import { assertPrivateDirectory } from '../../scripts/windows-private-directory.mjs';
import { isCiphertext } from './attachment-file-envelope';

const fieldsByTable = { ...ENCRYPTED_COLUMNS_BY_TABLE, agent_cassettes: ['wrappedPrivateKey'] };
export const READABILITY_WINDOW_MS = 10 * 60 * 1000;

export type ArchiveEnvelope = {
    table: string; rowId: string; field: string; value: string; revision?: DiaryRevisionBinding;
};

export function* archiveEnvelopes(db: Database.Database): Generator<ArchiveEnvelope> {
    for (const [table, fields] of Object.entries(fieldsByTable)) {
        const revision = table === 'entry_revisions';
        const columns = fields.map(toSqlColumnName);
        const binding = revision ? ', t.entry_id, t.version, e.patient_id' : '';
        const parent = revision ? ' LEFT JOIN entries AS e ON e.id = t.entry_id' : '';
        const id = revision ? 'event_id' : 'id';
        const rows = db.prepare(`SELECT t.${id} AS row_id, ${columns.map(name => 't.' + name).join(', ')}${binding}
            FROM ${table} AS t${parent} ORDER BY t.${id}`).iterate() as Iterable<Record<string, unknown>>;
        for (const row of rows) {
            for (const field of columns) {
                const value = row[field];
                if (typeof value !== 'string' || (!isCiphertext(value) && !value.startsWith(DIARY_REVISION_PREFIX))) continue;
                yield { table, rowId: String(row.row_id), field, value, revision: revision
                    ? { entryId: String(row.entry_id), patientId: String(row.patient_id), version: Number(row.version) } : undefined };
            }
        }
    }
}

export function readabilityFingerprint() {
    const hash = createHash('sha256');
    let empty = true;
    return {
        add({ table, rowId, field, value, revision }: ArchiveEnvelope) {
            empty = false;
            hash.update(JSON.stringify([table, rowId, field, revision ?? null, createHash('sha256').update(value).digest('hex')]));
        },
        finish() { return empty ? null : hash.digest('hex'); },
    };
}

export function readResetAdmin(db: Database.Database, actorId: string) {
    return db.prepare("SELECT id, encrypted_master_key, salt FROM users WHERE id = ? AND role = 'admin'").get(actorId) as
        { id: string; encrypted_master_key: string; salt: string } | undefined;
}

export function readabilityScope(db: Database.Database, actorId: string, receiptId: string, previousSha: string, fingerprint: string) {
    const admin = readResetAdmin(db, actorId);
    if (!admin) throw new Error('RESET_ADMIN_UNAVAILABLE');
    return createHash('sha256').update(JSON.stringify(['mediflow.reset.readability.v1', receiptId, previousSha,
        readSqliteArchiveGeneration(db), admin.id, admin.encrypted_master_key, admin.salt, fingerprint])).digest('hex');
}

export function verifierDirectory(db: Database.Database): string {
    return db.name + '.reset-verifier';
}

export function readableStatement(scope: string, verifiedAt: number) {
    return Buffer.from(JSON.stringify(['mediflow.reset.readable.v1', scope, verifiedAt]));
}

export type ReadabilityReceipt = { version: 1; scope: string; verifiedAt: number; signature: string };

export function verifiesReadability(db: Database.Database, proof: ReadabilityReceipt | null, expectedScope: string) {
    if (proof?.version !== 1 || proof.scope !== expectedScope || !Number.isSafeInteger(proof.verifiedAt)
        || typeof proof.signature !== 'string' || proof.signature.length !== 88) return false;
    const age = Date.now() - proof.verifiedAt;
    if (age < 0 || age >= READABILITY_WINDOW_MS) return false;
    const dir = verifierDirectory(db);
    assertPrivateDirectory(dir);
    const file = path.join(dir, 'public.pem');
    const directoryStat = fs.lstatSync(dir);
    const stat = fs.lstatSync(file);
    if (!directoryStat.isDirectory() || !stat.isFile() || stat.size > 256
        || (process.platform !== 'win32' && [directoryStat, stat].some(s => s.uid !== process.getuid?.() || (s.mode & 0o022) !== 0))) return false;
    const key = createPublicKey(fs.readFileSync(file));
    return key.asymmetricKeyType === 'ed25519'
        && verify(null, readableStatement(expectedScope, proof.verifiedAt), key, Buffer.from(proof.signature, 'base64'));
}
