import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createBackupArtifact, createEmptyDataset } from './backup-artifact';
import { isRecord } from './is-record';
import { installNetworkPatientCookieFixture, syntheticNetworkPatientAuthority } from './network-patient-authority-test-fixture';
import { syntheticLoopbackRequest, syntheticWebClientRequest } from './security/loopback-ingress-test-fixture';
import { clearAllSessions } from './security/server-session';

const dataDir = mkdtempSync(join(tmpdir(), 'mediflow-network-status-recognition-'));
process.env.MEDIFLOW_DATA_DIR = dataDir;
const cookieState = { cookies: new Map<string, string>(), headers: syntheticWebClientRequest('http://127.0.0.1').headers };
const cleanupCookies = installNetworkPatientCookieFixture(dataDir, cookieState);
const { dbServer } = await import('./db-server.ts');
const { restoreBackupArtifact } = await import('./backup-restore-executor.ts');
const { updateTherapyOperation } = await import('./therapy-write-operation.ts');
const { updateCheckupOperation } = await import('./checkup-write-operation.ts');
const routes = {
    therapies: await import('../app/api/v1/network/patients/[id]/therapies/route.ts'),
    checkups: await import('../app/api/v1/network/patients/[id]/checkups/route.ts'),
};
test.after(() => { clearAllSessions(); cleanupCookies(); dbServer.$client.close(); rmSync(dataDir, { recursive: true, force: true }); });

type Section = keyof typeof routes;
type Row = { id: string; status: string; version: number };
const COPIED = { therapies: 'active', checkups: 'pending' } as const;
const isSection = (name: string): name is Section => Object.hasOwn(routes, name);
const SECTIONS = Object.keys(COPIED).filter(isSection);
const SCOPE = 'synthetic-status-scope';
let authority: ReturnType<typeof syntheticNetworkPatientAuthority>;

async function restore(rows: { therapies: Record<string, string>; checkups: Record<string, string | null> }) {
    const payload = createEmptyDataset();
    const shared = { patientId: 'p', version: 1, updatedAt: 1_700_000_000 };
    payload.ambulatories = [{ id: SCOPE, name: 'Sede sintetica' }];
    payload.patients = [{ id: 'p', firstName: 'Persona', lastName: 'Sintetica', taxCode: 'SYNTHETIC', version: 1, updatedAt: 1_700_000_000, ambulatoryId: SCOPE }];
    payload.therapies = Object.entries(rows.therapies).map(([id, status]) =>
        ({ ...shared, id, status, drugName: 'ENC:f', dosage: 'ENC:d', startDate: 1_700_000_000 }));
    payload.checkups = Object.entries(rows.checkups).map(([id, status]) => ({ ...shared, id, status, title: 'ENC:t', date: 1_700_000_000 }));
    restoreBackupArtifact(await createBackupArtifact(payload), () => false);
    clearAllSessions();
    authority = syntheticNetworkPatientAuthority(dbServer, SCOPE, { capabilities: SECTIONS.map(section => `network.replica.readonly-${section}`) });
    assert.ok(authority.session);
    cookieState.cookies.set('mediflow_session', authority.session.id);
    cookieState.cookies.set('ambulatory_id', SCOPE);
}

async function read(section: Section, query = ''): Promise<Row[]> {
    const url = new URL(`http://127.0.0.1/api/v1/network/patients/p/${section}${query}`);
    const response = await routes[section].GET(syntheticLoopbackRequest(url, { headers: new Headers(authority.request.headers) }), { params: Promise.resolve({ id: 'p' }) });
    assert.equal(response.status, 200);
    return response.json();
}

const stored = (section: Section) => Object.fromEntries(dbServer.$client.prepare(`SELECT id, status FROM ${section}`).all().map(row => {
    assert.ok(isRecord(row) && typeof row.id === 'string');
    return [row.id, row.status];
}));

test('a restored row with an unrecognized status is absent from the filtered list and reported as current by the whole one', async () => {
    const therapies = { active: 'active', suspended: 'paused', unverified: 'unverified', legacy: 'legacy', empty: '', upper: 'Active', spaced: ' active' };
    const checkups = { pending: 'pending', done: 'done', missing: null, legacy: 'legacy', empty: '', upper: 'Pending' };
    await restore({ therapies, checkups });
    assert.deepEqual(stored('therapies'), therapies);
    assert.deepEqual(stored('checkups'), checkups);
    const unclear = { therapies: ['empty', 'legacy', 'spaced', 'upper'], checkups: ['empty', 'legacy', 'missing', 'upper'] };
    for (const section of SECTIONS) {
        const current = COPIED[section];
        const filtered = await read(section, `?limit=100&status=${current}`);
        const whole = await read(section);
        assert.deepEqual(filtered.map(row => row.id), [current]);
        assert.equal(whole.length, Object.keys(section === 'therapies' ? therapies : checkups).length);
        const reported = whole.filter(row => row.status === current && !filtered.some(known => known.id === row.id));
        assert.deepEqual(reported.map(row => row.id).sort(), unclear[section]);
        assert.deepEqual(await read(section, '?status=unrecognized'), []);
    }
});

test('choosing a status on the Mac brings the row back into the filtered list', async () => {
    await restore({ therapies: { legacy: 'legacy' }, checkups: { missing: null } });
    const generation = dbServer.$client.prepare('SELECT generation FROM archive_generation WHERE id = 1').pluck().get();
    assert.ok(typeof generation === 'string');
    const audit = { archiveGeneration: generation, actorType: 'user' as const, actorRef: 'synthetic-patient-operator', sourceSurface: 'web' as const,
        requestId: 'synthetic-status-choice', flags: ['auth:web'] };
    const shared = { expectedVersion: 1, changedFields: ['status'], mode: 'web' as const, audit };
    assert.equal(updateTherapyOperation({ ...shared, therapyId: 'legacy', values: { status: 'active' } }).status, 200);
    assert.equal(updateCheckupOperation({ ...shared, checkupId: 'missing', values: { status: 'pending' } }).status, 200);
    for (const section of SECTIONS) {
        const filtered = await read(section, `?status=${COPIED[section]}`);
        assert.deepEqual(filtered.map(row => [row.id, row.version]), [[section === 'therapies' ? 'legacy' : 'missing', 2]]);
    }
});
