import { createHash } from 'node:crypto';
import type Database from 'better-sqlite3';
import { z } from 'zod';
import { digestSchema, LocalOperationError, recordSchema, type LocalOperationRecord } from './contract.ts';

export interface JournalCipher {
    seal(plaintext: string): string;
    open(ciphertext: string): string;
}

const directorySchema = z.record(z.string().regex(/^[0-9a-f]{2}$/), digestSchema);
const leafSchema = z.object({ record: recordSchema.extend({ state: z.literal('confirmed') }), previous: digestSchema.nullable() }).strict();
const digest = (value: string) => createHash('sha256').update(value).digest('hex');

export function checkedSeal(cipher: JournalCipher, plaintext: string) {
    const sealed = cipher.seal(plaintext);
    if (!sealed || sealed === plaintext || cipher.open(sealed) !== plaintext) throw new LocalOperationError('storage_unavailable');
    return sealed;
}

export function completedHistory(db: Database.Database, cipher: JournalCipher) {
    function ciphertext(key: string) {
        const value = db.prepare('SELECT value FROM local_operation_history WHERE id=?').pluck().get(key);
        if (typeof value !== 'string' || digest(value) !== key) throw new LocalOperationError('corrupt');
        return value;
    }
    function store(value: string) {
        const key = digest(value);
        if (db.prepare('INSERT INTO local_operation_history(id,value) VALUES (?,?)').run(key, value).changes !== 1
            || ciphertext(key) !== value) throw new LocalOperationError('storage_unavailable');
        return key;
    }
    function directory(key: string | null) {
        if (key === null) return {};
        return directorySchema.parse(JSON.parse(cipher.open(ciphertext(key))));
    }
    function replaceDirectory(oldKey: string | null, children: Record<string, string>) {
        const key = store(checkedSeal(cipher, JSON.stringify(children)));
        if (oldKey !== null && db.prepare('DELETE FROM local_operation_history WHERE id=?').run(oldKey).changes !== 1) {
            throw new LocalOperationError('storage_unavailable');
        }
        return key;
    }
    function bucket(root: string | null, operationId: string) {
        const prefix = digest(JSON.stringify(operationId));
        const first = prefix.slice(0, 2), second = prefix.slice(2, 4);
        const top = directory(root);
        const pageKey = top[first] ?? null;
        const page = directory(pageKey);
        return { first, second, top, pageKey, page, head: page[second] ?? null };
    }
    return {
        initialize() {
            db.exec('CREATE TABLE local_operation_history(id TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL) WITHOUT ROWID');
        },
        preserveOriginal: store,
        find(root: string | null, operationId: string) {
            if (root === null) return null;
            let head: string | null = bucket(root, operationId).head;
            while (head !== null) {
                const leaf = leafSchema.parse(JSON.parse(cipher.open(ciphertext(head))));
                if (leaf.record.operationId === operationId) return leaf.record;
                head = leaf.previous;
            }
            return null;
        },
        append(root: string | null, record: LocalOperationRecord) {
            const { first, second, top, pageKey, page, head } = bucket(root, record.operationId);
            page[second] = store(checkedSeal(cipher, JSON.stringify({ record, previous: head })));
            top[first] = replaceDirectory(pageKey, page);
            return replaceDirectory(root, top);
        },
    };
}
