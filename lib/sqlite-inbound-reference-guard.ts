import type Database from 'better-sqlite3';

export class SqliteForeignInboundReferenceError extends Error {
    readonly code = 'SQLITE_FOREIGN_INBOUND_REFERENCE';
    constructor(readonly table: string, readonly referrers: readonly string[]) {
        super(`SQLITE_FOREIGN_INBOUND_REFERENCE: ${referrers.join(', ')} -> ${table}`);
        this.name = 'SqliteForeignInboundReferenceError';
    }
}

const quote = (name: string) => '"' + name.replaceAll('"', '""') + '"';

export function inboundReferrers(connection: Database.Database, table: string): string[] {
    const target = table.toLowerCase();
    return (connection.prepare("SELECT name FROM sqlite_schema WHERE type='table'").pluck().all() as string[])
        .filter(name => name.toLowerCase() !== target)
        .filter(name => (connection.pragma(`foreign_key_list(${quote(name)})`) as { table: string }[])
            .some(key => key.table.toLowerCase() === target))
        .sort();
}

export function assertOnlyKnownInboundReferences(connection: Database.Database, table: string, known: readonly string[]): void {
    const unknown = inboundReferrers(connection, table).filter(name => !known.includes(name));
    if (unknown.length > 0) throw new SqliteForeignInboundReferenceError(table, unknown);
}
