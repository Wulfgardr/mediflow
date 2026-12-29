import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { installNetworkPatientCookieFixture, syntheticNetworkPatientAuthority } from './network-patient-authority-test-fixture';
import { syntheticLoopbackRequest, syntheticWebClientRequest } from './security/loopback-ingress-test-fixture';
import { clearAllSessions } from './security/server-session';

const dataDir = mkdtempSync(join(tmpdir(), 'mediflow-network-list-completeness-'));
process.env.MEDIFLOW_DATA_DIR = dataDir;
const cookieState = { cookies: new Map<string, string>(), headers: syntheticWebClientRequest('http://127.0.0.1').headers };
const cleanupCookies = installNetworkPatientCookieFixture(dataDir, cookieState);
const { dbServer } = await import('./db-server.ts');
const routes = {
    therapies: await import('../app/api/v1/network/patients/[id]/therapies/route.ts'),
    checkups: await import('../app/api/v1/network/patients/[id]/checkups/route.ts'),
};
test.after(() => { clearAllSessions(); cleanupCookies(); dbServer.$client.close(); rmSync(dataDir, { recursive: true, force: true }); });

type Section = keyof typeof routes;
type Row = { id: string; startDate?: string | null; date?: string };
const SECTIONS: readonly Section[] = ['therapies', 'checkups'];
const CAPABILITIES = SECTIONS.map(section => `network.replica.readonly-${section}`);
const A = 'synthetic-completeness-a';
const B = 'synthetic-completeness-b';
const run = (statement: string, ...values: unknown[]) => dbServer.$client.prepare(statement).run(...values);

let authority: ReturnType<typeof syntheticNetworkPatientAuthority>;
function authorize(capabilities: readonly string[]) {
    clearAllSessions();
    authority = syntheticNetworkPatientAuthority(dbServer, A, { capabilities });
    assert.ok(authority.session);
    cookieState.cookies.set('mediflow_session', authority.session.id);
    cookieState.cookies.set('ambulatory_id', A);
}

function reset(count: number) {
    dbServer.$client.exec(`DELETE FROM checkups; DELETE FROM therapies; DELETE FROM patients_to_ambulatories; DELETE FROM patients;
        DELETE FROM ambulatories; DELETE FROM users; DELETE FROM settings;`);
    run("INSERT INTO ambulatories(id, name, is_default) VALUES (?, 'Sede A', 1), (?, 'Sede B', 0)", A, B);
    for (const [id, ambulatory] of [['in', A], ['out', B]]) {
        run("INSERT INTO patients(id, first_name, last_name, tax_code, version, updated_at, ambulatory_id) VALUES (?, 'N', 'N', ?, 1, 1000, ?)", id, `T-${id}`, ambulatory);
        run('INSERT INTO patients_to_ambulatories(patient_id, ambulatory_id) VALUES (?, ?)', id, ambulatory);
        for (let index = 0; index < count; index += 1) {
            const date = 1_700_000_000 + Math.floor(index / 2) * 86_400;
            run("INSERT INTO therapies(id, patient_id, drug_name, dosage, status, start_date, version, updated_at) VALUES (?, ?, 'ENC:f', 'ENC:d', 'active', ?, 1, 1000)", `${id}-${index}`, id, date);
            run("INSERT INTO checkups(id, patient_id, title, status, date, version, updated_at) VALUES (?, ?, 'ENC:t', 'pending', ?, 1, 1000)", `${id}-${index}`, id, date);
        }
        run("INSERT INTO therapies(id, patient_id, drug_name, dosage, status, start_date, version, updated_at) VALUES (?, ?, 'ENC:f', 'ENC:d', 'suspended', 1, 1, 1000)", `${id}-sospesa`, id);
        run("INSERT INTO checkups(id, patient_id, title, status, date, version, updated_at) VALUES (?, ?, 'ENC:t', 'completed', 1, 1, 1000)", `${id}-concluso`, id);
    }
    authorize(CAPABILITIES);
}

function read(section: Section, query: string, id = 'in') {
    const status = section === 'therapies' ? 'active' : 'pending';
    const url = new URL(`http://127.0.0.1/api/v1/network/patients/${id}/${section}?${query}status=${status}`);
    return routes[section].GET(syntheticLoopbackRequest(url, { headers: new Headers(authority.request.headers) }), { params: Promise.resolve({ id }) });
}

async function rows(section: Section, query: string, id = 'in'): Promise<Row[]> {
    const response = await read(section, query, id);
    assert.equal(response.status, 200);
    return response.json();
}

test('without limit the paired clinical lists are complete and dateTo exposes an older row', async () => {
    for (const count of [99, 100, 101, 201, 501]) {
        reset(count);
        for (const section of SECTIONS) {
            const expected = Array.from({ length: count }, (_, index) => `in-${index}`).sort();
            const page = await rows(section, 'limit=100&');
            assert.equal(page.length, Math.min(count, 100));
            const whole = await rows(section, '');
            assert.deepEqual(whole.map(row => row.id).sort(), expected);
            const known = new Map(whole.map(row => [row.id, row]));
            for (const row of page) assert.deepEqual(row, known.get(row.id));
            const oldest = whole.map(row => String(row.startDate ?? row.date)).sort()[0];
            const tail = await rows(section, `dateTo=${oldest}&`);
            assert.deepEqual(tail.map(row => row.id).sort(), ['in-0', 'in-1']);
        }
    }
});

test('the complete list keeps scope, capability and session checks on every request', async () => {
    reset(101);
    for (const section of SECTIONS) {
        assert.deepEqual(await rows(section, '', 'out'), []);
        assert.equal((await rows(section, 'limit=100&')).length, 100);
        authorize([]);
        assert.equal((await read(section, '')).status, 403);
        authorize(CAPABILITIES);
        clearAllSessions();
        assert.equal((await read(section, '')).status, 401);
        authorize(CAPABILITIES);
    }
});
