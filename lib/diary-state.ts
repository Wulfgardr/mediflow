import { createHash } from 'node:crypto';
import { and, eq, isNull, type SQL } from 'drizzle-orm';
import type { dbServer } from './db-server';
import { diaryVersions } from './diary-versions';
import { entries } from './schema';

export function readDiaryState(tx: Pick<typeof dbServer, 'select'>, patientId: string, scope?: SQL) {
    const rows = tx.select({ id: entries.id, version: entries.version }).from(entries)
        .where(and(eq(entries.patientId, patientId), isNull(entries.deletedAt), scope)).all();
    return { total: rows.length, state: createHash('sha256').update(diaryVersions(patientId, rows)).digest('hex') };
}
