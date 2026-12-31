import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { installNetworkPatientCookieFixture, syntheticNetworkPatientAuthority } from './network-patient-authority-test-fixture';
import { syntheticLoopbackRequest, syntheticWebClientRequest } from './security/loopback-ingress-test-fixture';
import { clearAllSessions } from './security/server-session';

const dataDir = mkdtempSync(join(tmpdir(), 'mediflow-network-date-range-'));
process.env.MEDIFLOW_DATA_DIR = dataDir;
const cookieState = { cookies: new Map<string, string>(), headers: syntheticWebClientRequest('http://127.0.0.1').headers };
const cleanupCookies = installNetworkPatientCookieFixture(dataDir, cookieState);
const { dbServer } = await import('./db-server.ts');
const routes = {
    therapies: await import('../app/api/v1/network/patients/[id]/therapies/route.ts'),
    checkups: await import('../app/api/v1/network/patients/[id]/checkups/route.ts'),
    entries: await import('../app/api/v1/network/patients/[id]/entries/route.ts'),
};
const therapyItem = await import('../app/api/v1/network/patients/[id]/therapies/[therapyId]/route.ts');
test.after(() => { clearAllSessions(); cleanupCookies(); dbServer.$client.close(); rmSync(dataDir, { recursive: true, force: true }); });

type Section = keyof typeof routes;
const SCOPE = 'synthetic-date-range-scope';
const BEYOND_YEAR_9999 = /^\+[0-9]{6}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$/;
const params = { params: Promise.resolve({ id: 'p' }) };
const run = (statement: string, ...values: unknown[]) => dbServer.$client.prepare(statement).run(...values);

run("INSERT INTO ambulatories(id, name, is_default) VALUES (?, 'Sede sintetica', 1)", SCOPE);
run("INSERT INTO patients(id, first_name, last_name, tax_code, version, updated_at, ambulatory_id) VALUES ('p', 'N', 'N', 'SYNTHETIC', 1, 1000, ?)", SCOPE);
run("INSERT INTO patients_to_ambulatories(patient_id, ambulatory_id) VALUES ('p', ?)", SCOPE);
const authority = syntheticNetworkPatientAuthority(dbServer, SCOPE, { capabilities: ['readonly-therapies', 'readonly-checkups', 'readonly-clinical-diary',
    'write-therapies', 'write-checkups'].map(name => `network.replica.${name}`) });
assert.ok(authority.session);
cookieState.cookies.set('mediflow_session', authority.session.id);
cookieState.cookies.set('ambulatory_id', SCOPE);

const request = (section: Section, query = '', body?: object) => syntheticLoopbackRequest(
    new URL(`http://127.0.0.1/api/v1/network/patients/p/${section}${query}`),
    { headers: new Headers({ ...Object.fromEntries(authority.request.headers), 'content-type': 'application/json' }),
        ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}) });

async function read(section: Section, query = ''): Promise<Record<string, unknown>[]> {
    const response = await routes[section].GET(request(section, query), params);
    assert.equal(response.status, 200);
    return response.json();
}

async function readSingle(section: Section, query = '') {
    const [row, ...others] = await read(section, query);
    assert.ok(row);
    assert.deepEqual(others, []);
    return row;
}

async function create(section: 'therapies' | 'checkups', body: object) {
    const response = await routes[section].POST(request(section, '', body), params);
    assert.equal(response.status, 201, JSON.stringify(await response.clone().json()));
}

test('ordinary writes can store a past therapy or a checkup beyond year 9999 and the lists report it with an extended year', async () => {
    await create('therapies', { id: 'conclusa', drugName: 'ENC:f', dosage: 'ENC:d', status: 'completed',
        startDate: '2026-01-01', endDate: '9999-12-31T23:59:59-05:00' });
    await create('checkups', { id: 'previsto', title: 'ENC:t', status: 'pending', date: '12026-05-02' });
    run("INSERT INTO entries(id, patient_id, type, title, date, content, version, updated_at) VALUES ('nota', 'p', 'note', 'ENC:t', 253402300800, 'ENC:c', 1, 1000)");
    const therapy = await readSingle('therapies');
    assert.deepEqual([therapy.status, therapy.startDate, therapy.endDate], ['completed', '2026-01-01T00:00:00.000Z', '+010000-01-01T04:59:59.000Z']);
    assert.deepEqual(await read('therapies', '?limit=100&status=active'), []);
    const checkup = await readSingle('checkups', '?limit=100&status=pending');
    const entry = await readSingle('entries', '?limit=20');
    for (const date of [therapy.endDate, checkup.date, entry.date]) assert.match(String(date), BEYOND_YEAR_9999);

    const correction = await therapyItem.PUT(syntheticLoopbackRequest(new URL('http://127.0.0.1/api/v1/network/patients/p/therapies/conclusa'),
        { method: 'PUT', headers: new Headers({ ...Object.fromEntries(authority.request.headers), 'content-type': 'application/json' }),
            body: JSON.stringify({ version: 1, endDate: '2026-02-01' }) }), { params: Promise.resolve({ id: 'p', therapyId: 'conclusa' }) });
    assert.equal(correction.status, 200);
    const corrected = await readSingle('therapies');
    assert.deepEqual([corrected.version, corrected.status, corrected.endDate], [2, 'completed', '2026-02-01T00:00:00.000Z']);
});

test('the tail that proves a long list complete leaves out rows beyond year 9999', async () => {
    run('DELETE FROM therapies');
    for (let index = 0; index < 101; index++) {
        run("INSERT INTO therapies(id, patient_id, drug_name, dosage, status, start_date, version, updated_at) VALUES (?, 'p', 'ENC:f', 'ENC:d', 'active', ?, 1, 1000)",
            `t${index}`, index === 0 ? 253402300800 : 1_700_000_000 - index * 86_400);
    }
    const whole = await read('therapies', '?status=active');
    assert.equal(whole.length, 101);
    assert.match(String(whole.at(0)?.startDate), BEYOND_YEAR_9999);
    const oldest = String(whole.at(-1)?.startDate);
    const tail = await read('therapies', `?dateTo=${encodeURIComponent(oldest)}&status=active`);
    assert.deepEqual(tail.map(row => row.id), ['t100']);
});
