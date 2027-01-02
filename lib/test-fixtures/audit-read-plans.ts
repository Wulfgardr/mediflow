import Database from 'better-sqlite3';
import { z } from 'zod';

const planRows = z.array(z.object({ detail: z.string() }));

export async function auditReadPlans(read: () => unknown): Promise<string[]> {
    const prepare = Database.prototype.prepare, statements = new Map<string, Database.Database>();
    Reflect.set(Database.prototype, 'prepare', function (this: Database.Database, sql: string) {
        if (/^\s*select\b/iu.test(sql) && sql.includes('audit_events')) statements.set(sql, this);
        return prepare.call(this, sql);
    });
    try { await read(); } finally { Reflect.set(Database.prototype, 'prepare', prepare); }
    return [...statements].flatMap(([sql, database]) => {
        const named = Object.fromEntries([...sql.matchAll(/@(\w+)/gu)].map(([, name]) => [name, 'x']));
        return planRows.parse(database.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...Array<string>(sql.split('?').length - 1).fill('x'), named));
    }).map(({ detail }) => detail).filter(detail => /\b(?:event|audit_events)\b/u.test(detail));
}
