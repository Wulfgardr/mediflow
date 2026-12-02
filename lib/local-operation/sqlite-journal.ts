import type Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { requireTerritorialPack } from '../territorial-pack-store.ts';
import { digestSchema, LocalOperationError, recordSchema, type LocalOperationJournal, type LocalOperationRecord } from './contract.ts';
import { checkedSeal, completedHistory, type JournalCipher } from './completed-history.ts';

import { LOCAL_OPERATION_JOURNAL_KEY } from './journal-snapshot.ts';

export { LOCAL_OPERATION_JOURNAL_KEY };
const recordsSchema = z.array(recordSchema).max(1000);
const legacySchema = z.object({ schema: z.literal('mediflow.local-operation.journal.v1'), records: recordsSchema }).strict();
const currentSchema = z.object({ schema: z.literal('mediflow.local-operation.journal.v2'), records: recordsSchema,
    completed: digestSchema.nullable(), original: digestSchema.nullable() }).strict();
const journalSchema = z.discriminatedUnion('schema', [legacySchema, currentSchema]);
type Current = z.infer<typeof currentSchema>;

export function createSqliteLocalOperationJournal(db: Database.Database, ports: JournalCipher & {
    actor(): { operatorId: string; sourceSurface: 'native' | 'web' };
    recordConfirmed?(record: LocalOperationRecord): void;
}): LocalOperationJournal {
    const history = completedHistory(db, ports);
    const envelope = () => db.prepare('SELECT value FROM settings WHERE key=?').pluck().get(LOCAL_OPERATION_JOURNAL_KEY);
    function load() {
        const sealed = envelope();
        const value = sealed === undefined ? null : journalSchema.parse(JSON.parse(ports.open(sealed as string)));
        if (value && new Set(value.records.map(item => item.operationId)).size !== value.records.length) throw new LocalOperationError('corrupt');
        const indexed = Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='local_operation_history' AND type='table'").get());
        if (indexed !== (value?.schema === 'mediflow.local-operation.journal.v2')
            || (indexed && value?.records.some(item => item.state === 'confirmed'))) throw new LocalOperationError('corrupt');
        return value;
    }
    function audit(subjectType: 'agent_operation' | 'settings', subject: string, at: number, metadata: object) {
        const actor = ports.actor();
        if (!actor.operatorId || !['native', 'web'].includes(actor.sourceSurface)) throw new LocalOperationError('denied');
        const eventId = randomUUID();
        const eventType = subjectType === 'settings' ? 'settings.updated' : 'local_operation.changed';
        const written = db.prepare(`INSERT INTO audit_events
            (event_id,schema_version,event_type,occurred_at,outcome,actor_type,actor_ref,subject_type,subject_ref,source_surface,redacted_metadata)
            VALUES (?,1,?,?,'success','user',?,?,?,?,?)`)
            .run(eventId, eventType, Math.floor(at / 1000), actor.operatorId, subjectType, subject, actor.sourceSurface, JSON.stringify(metadata));
        if (written.changes !== 1 || !db.prepare('SELECT 1 FROM audit_events WHERE event_id=?').get(eventId)) throw new LocalOperationError('storage_unavailable');
    }
    function write(value: Current) {
        const sealed = checkedSeal(ports, JSON.stringify(currentSchema.parse(value)));
        const changed = db.prepare('INSERT INTO settings(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
            .run(LOCAL_OPERATION_JOURNAL_KEY, sealed);
        if (changed.changes !== 1 || envelope() !== sealed) throw new LocalOperationError('storage_unavailable');
    }
    function migrate(value: ReturnType<typeof load>, at: number): Current {
        if (value?.schema === 'mediflow.local-operation.journal.v2') return value;
        history.initialize();
        const result: Current = { schema: 'mediflow.local-operation.journal.v2', records: [], completed: null, original: null };
        if (value) {
            result.original = history.preserveOriginal(envelope() as string);
            for (const record of value.records) {
                if (record.state === 'confirmed') result.completed = history.append(result.completed, record);
                else result.records.push(record);
            }
            write(result);
            if (!isDeepStrictEqual(load(), result) || value.records.some(record => record.state === 'confirmed'
                && !isDeepStrictEqual(history.find(result.completed, record.operationId), record))) throw new LocalOperationError('storage_unavailable');
            audit('settings', LOCAL_OPERATION_JOURNAL_KEY, at, { resourceVersion: 2, flags: ['journal:migrated'] });
        }
        return result;
    }
    function readStored<T>(action: () => T) {
        try { return action(); }
        catch (error) {
            if (error instanceof LocalOperationError) throw error;
            throw new LocalOperationError('corrupt');
        }
    }
    function mutate(input: LocalOperationRecord, expectedRevision: number, assertCurrent: () => void, lane: 'core' | 'territorial') {
        const record = recordSchema.parse(input);
        try {
            return db.transaction(() => {
                assertCurrent();
                if (lane === 'territorial') requireTerritorialPack(db, record.territory);
                const journal = migrate(readStored(load), record.updatedAt);
                const records = journal.records;
                const index = records.findIndex(item => item.operationId === record.operationId);
                const previous = records[index];
                if (readStored(() => history.find(journal.completed, record.operationId))
                    || (previous?.revision ?? 0) !== expectedRevision || record.revision !== expectedRevision + 1) throw new LocalOperationError('conflict');
                if (!previous && records.some(item => item.patientId === record.patientId && item.practiceId === record.practiceId
                    && item.procedureId === record.procedureId)) throw new LocalOperationError('conflict');
                if (previous && ['patientId', 'practiceId', 'procedureId', 'territory', 'installationId', 'archiveGeneration'].some(key => previous[key as keyof LocalOperationRecord] !== record[key as keyof LocalOperationRecord])) throw new LocalOperationError('conflict');
                if (record.state === 'confirmed') {
                    ports.recordConfirmed?.(record);
                    journal.completed = history.append(journal.completed, record);
                    if (index >= 0) records.splice(index, 1);
                } else if (index < 0) records.push(record);
                else records[index] = record;
                write(journal);
                audit('agent_operation', record.operationId, record.updatedAt, { resourceVersion: record.revision, flags: [`state:${record.state}`, `lane:${lane}`] });
                return record;
            }).immediate();
        } catch (error) {
            if (error instanceof LocalOperationError) throw error;
            throw new LocalOperationError('storage_unavailable');
        }
    }
    return Object.freeze({
        read(operationId: string) {
            return readStored(() => db.transaction(() => {
                const journal = load();
                return journal?.records.find(item => item.operationId === operationId)
                    ?? (journal?.schema === 'mediflow.local-operation.journal.v2' ? history.find(journal.completed, operationId) : null);
            })());
        },
        create(record: LocalOperationRecord, assertCurrent: () => void) { return mutate(record, 0, assertCurrent, 'territorial'); },
        save: mutate,
    });
}
