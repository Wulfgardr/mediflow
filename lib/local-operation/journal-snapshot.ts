import { createHash } from 'node:crypto';
import type Database from 'better-sqlite3';

export const LOCAL_OPERATION_JOURNAL_KEY = 'localOperationJournal.v1';

export function localOperationHistoryStamp(db: Database.Database): string | null {
    const table = (name: string) => !!db.prepare("SELECT 1 FROM sqlite_schema WHERE name=? AND type='table'").get(name);
    const journal = table('settings') ? db.prepare('SELECT value FROM settings WHERE key=?').pluck().get(LOCAL_OPERATION_JOURNAL_KEY) : undefined;
    const hasHistory = table('local_operation_history');
    const events = table('audit_events') && db.prepare(`SELECT * FROM audit_events WHERE event_type='local_operation.changed'
        OR (event_type='settings.updated' AND subject_type='settings' AND subject_ref=?) ORDER BY event_id`).bind(LOCAL_OPERATION_JOURNAL_KEY);
    if (journal === undefined && !hasHistory && (!events || events.iterate().next().done)) return null;
    if (typeof journal !== 'string' || !events) throw new Error('local_operation_history_unavailable');
    const hash = createHash('sha256');
    hash.update(JSON.stringify(journal));
    if (hasHistory) {
        for (const row of db.prepare('SELECT id,value FROM local_operation_history ORDER BY id').iterate()) hash.update(JSON.stringify(row));
    }
    for (const row of events.iterate()) hash.update(JSON.stringify(row));
    return hash.digest('hex');
}
