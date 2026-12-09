import Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import encryptedFields from '../backup-encrypted-fields.json' with { type: 'json' };

type Table = keyof typeof encryptedFields;
type Reader = { prepare(sql: string): { all(): unknown[] } };
const column = (name: string) => name.replace(/[A-Z]/gu, c => '_' + c.toLowerCase());
const isTable = (name: string): name is Table => name in encryptedFields;

export function storedReadProofs(source: Reader | string, ...tables: Table[]): string {
    if (typeof source === 'string') {
        const database = new Database(source, { readonly: true });
        try {
            return storedReadProofs(database, ...tables);
        } finally {
            database.close();
        }
    }
    return (tables.length ? tables : Object.keys(encryptedFields).filter(isTable))
        .flatMap(table => source.prepare(`SELECT ${encryptedFields[table].map(column).join(', ')} FROM "${table}"`).all()
            .flatMap(row => typeof row === 'object' && row !== null ? Object.values(row) : []))
        .filter((value): value is string => typeof value === 'string' && value.startsWith('ENC'))
        .map(value => createHash('sha256').update(value).digest('hex')).join(' ');
}
