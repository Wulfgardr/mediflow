import { basename, dirname, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import type { DurableStatusState } from './therapy-status-command-confirmation';
import type { StatusTherapy } from './therapy-status-confirmation';
import type { ServerSession } from './security/server-session';
import type { TherapyStatusCommand, TherapyStatusExecute } from './therapy-status-command-contract';

const data = resolve(process.env.MEDIFLOW_DATA_DIR ?? '');
if (dirname(data) !== resolve(tmpdir()) || !/^mediflow-ledger-proof-[a-zA-Z0-9]+$/.test(basename(data))
    || !['commit', 'reopen'].includes(process.argv[2]!)) throw new Error('A synthetic ledger test directory and phase are required');

const load = createRequire(import.meta.url);
const { dbServer } = load('./db-server.ts') as typeof import('./db-server.ts');
const { users, patients, therapies } = load('./schema.ts') as typeof import('./schema.ts');
const { issueSyntheticWebSession } = load('./security/web-auth-lifecycle-owner-test-fixture.ts') as typeof import('./security/web-auth-lifecycle-owner-test-fixture.ts');
const { readSqliteArchiveGeneration } = load('./archive-generation.ts') as typeof import('./archive-generation.ts');
const service = load('./therapy-status-command-service.ts') as typeof import('./therapy-status-command-service.ts');
const actor = { id: 'synthetic-ledger-owner', username: basename(data), role: 'admin' as const };
const sql = dbServer.$client;

function observe(command: TherapyStatusExecute) {
    return {
        therapy: sql.prepare('SELECT status, version FROM therapies WHERE id=?').get(command.therapyId),
        audits: sql.prepare('SELECT event_id, subject_ref FROM audit_events WHERE request_id=?').all(command.commandId),
        receipts: sql.prepare('SELECT outcome, audit_event_id FROM therapy_status_commands WHERE command_id=?').all(command.commandId),
    };
}

function firstProcess() {
    dbServer.insert(users).values({ ...actor, passwordHash: 'synthetic', salt: 'synthetic', encryptedMasterKey: 'synthetic' }).run();
    const session = issueSyntheticWebSession(actor, 'ledger-first');
    const patientId = randomUUID(), therapyId = randomUUID();
    dbServer.insert(patients).values({ id: patientId, firstName: 'Synthetic', lastName: 'Fixture', taxCode: randomUUID() }).run();
    dbServer.insert(therapies).values({ id: therapyId, patientId, status: 'active', version: 1, drugName: 'ENC:synthetic', dosage: 'ENC:synthetic', startDate: new Date() }).run();
    const command: TherapyStatusExecute = { patientId, therapyId, archiveGeneration: readSqliteArchiveGeneration(sql), expectedVersion: 1, protocol: 'therapy.status.change.v1', commandId: randomUUID(), target: 'suspended' };
    const initial = observe(command);
    service.executeTherapyStatusCommand(session, command);
    return { command, initial, observed: observe(command) };
}

async function recoveredView(session: ServerSession, marker: TherapyStatusCommand) {
    const { createTherapyStatusWriteJournal } = load('./therapy-status-confirmation.ts') as typeof import('./therapy-status-confirmation.ts');
    const { createDurableTherapyStatusConfirmation, createTherapyCommandJournal } = load('./therapy-status-command-confirmation.ts') as typeof import('./therapy-status-command-confirmation.ts');
    const storage = new Map<string, string>();
    const environment = {
        archive: () => marker.archiveGeneration, locks: () => navigator.locks,
        storage: () => ({
            getItem: (key: string) => storage.get(key) ?? null,
            setItem: (key: string, value: string) => { storage.set(key, value); },
            removeItem: (key: string) => { storage.delete(key); },
        }),
    };
    const legacy = createTherapyStatusWriteJournal(environment);
    const journal = createTherapyCommandJournal(environment, legacy);
    if (!await journal.claim(marker)) throw new Error('Synthetic marker unavailable');
    const states: Array<DurableStatusState<StatusTherapy> | null> = [];
    const operations: string[] = [];
    const controller = createDurableTherapyStatusConfirmation<StatusTherapy>({
        patientId: marker.patientId, archive: environment.archive, legacy, journal,
        isCurrent: () => true, signal: () => new AbortController().signal,
        read: async () => sql.prepare('SELECT id, patient_id AS patientId, status, version, drug_name AS drugName, dosage FROM therapies WHERE id=?').all(marker.therapyId) as StatusTherapy[],
        request: async (operation, command) => {
            operations.push(operation);
            if (operation !== 'receipt') throw new Error('Unexpected recovery operation');
            return service.readTherapyStatusReceipt(session, command);
        },
        changed: state => { states.push(state); }, refreshed: () => undefined,
    });
    try {
        await controller.recover([], 'Synthetic fixture');
        const initial = states.at(-1)?.phase;
        await controller.reread();
        return { initial, operations, marker: journal.get(marker.patientId), state: states.at(-1) };
    } finally {
        controller.dispose();
    }
}

async function reopenedProcess(command: TherapyStatusExecute) {
    const session = issueSyntheticWebSession(actor, 'ledger-reopened');
    const { target, ...marker } = command;
    const before = observe(command);
    const found = service.readTherapyStatusReceipt(session, marker);
    const replay = service.executeTherapyStatusCommand(session, command);
    const closed = service.closeTherapyStatusCommand(session, marker);
    let collision: string | null = null;
    try {
        service.executeTherapyStatusCommand(session, { ...marker, target: target === 'completed' ? 'suspended' : 'completed' });
    } catch (error) {
        if (!(error instanceof service.TherapyStatusCommandDenied)) throw error;
        collision = error.code;
    }
    const reread = service.readTherapyStatusReceipt(session, marker);
    const view = await recoveredView(session, marker);
    return { before, found, replay, closed, collision, reread, view, after: observe(command) };
}

try {
    const observed = process.argv[2] === 'commit' ? firstProcess() : await reopenedProcess(JSON.parse(process.argv[3]!));
    console.log('LEDGER ' + JSON.stringify(observed));
} finally {
    sql.close();
}
