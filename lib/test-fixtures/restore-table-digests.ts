import { createHash } from 'node:crypto';
import type Database from 'better-sqlite3';

export function rowDigest(rows: unknown[]): string {
    const encoded = rows.map(row => JSON.stringify(row)).sort();
    return createHash('sha256').update(JSON.stringify(encoded)).digest('hex');
}

export function tableDigests(db: Database.Database) {
    return db.transaction(() => {
        const names = db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT GLOB 'sqlite_*' ORDER BY name").pluck().all() as string[];
        return Object.fromEntries(names.map(name => {
            const quoted = '"' + name.replaceAll('"', '""') + '"';
            return [name, rowDigest(db.prepare('SELECT * FROM ' + quoted).raw().all())];
        }));
    })();
}
