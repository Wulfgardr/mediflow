import Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import encryptedFields from '../backup-encrypted-fields.json' with { type: 'json' };

type Reader = { prepare(sql: string): { all(): unknown[] } };
const column = (name: string) => name.replace(/[A-Z]/gu, c => '_' + c.toLowerCase());

export function storedReadProofs(source: Reader | string, ...tables: (keyof typeof encryptedFields)[]): string {
    const database = typeof source === 'string' ? new Database(source, { readonly: true }) : source;
    try {
        return (tables.length ? tables : Object.keys(encryptedFields) as (keyof typeof encryptedFields)[]).flatMap(table => database.prepare(`SELECT ${encryptedFields[table].map(column).join(', ')} FROM "${table}"`).all()
            .flatMap(row => Object.values(row as Record<string, unknown>)))
            .filter((value): value is string => typeof value === 'string' && value.startsWith('ENC'))
            .map(value => createHash('sha256').update(value).digest('hex')).join(' ');
    } finally {
        if (database !== source) (database as Database.Database).close();
    }
}
