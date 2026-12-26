import { demoIdentifier } from './fixtures/demo-identifiers.mjs';
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import fs from 'node:fs';
import { db } from './db';
import { nukeTestData, seedDatabase, SeederIncompleteError } from './seeder';

async function fixture(t: TestContext) {
    t.mock.method(console, 'log', () => {});
    t.mock.method(console, 'error', () => {});
    db.setKey(await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']));
    t.after(() => db.setKey(null));
}
const patient = { id: 'synthetic', taxCode: 'TEST-12345-0A1B2', version: 1 };
const attachment = { id: 'synthetic-attachment', patientId: patient.id, name: 'synthetic', path: 'synthetic',
    type: 'text/plain', size: 1, currentness: { sourceRef: 'a'.repeat(64), revision: 1, freshnessEpoch: 1 } };

test('cleanup rejects a child-list failure before any patient deletion and waits for pending cleanup', async t => {
    await fixture(t);
    const deleted: string[] = [];
    t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
        if (init?.method === 'DELETE') {
            if (url.includes('attachments')) {
                await new Promise(resolve => setTimeout(resolve, 10));
                assert.deepEqual(JSON.parse(init.body as string), { patientId: patient.id, expected: attachment.currentness });
            } else assert.equal(JSON.parse(init.body as string).version, 1);
            deleted.push(url);
            return Response.json({ success: true });
        }
        if (url === '/api/patients') return Response.json([patient]);
        if (url === '/api/entries') return Response.json({ error: 'synthetic failure' }, { status: 500 });
        if (url === '/api/attachments') return Response.json([attachment]);
        return Response.json([]);
    });
    await assert.rejects(nukeTestData(false), error => {
        assert.ok(error instanceof SeederIncompleteError);
        assert.equal(error.outcome.confirmedPatients, 0);
        assert.equal(error.outcome.confirmedRelatedRecords, 1);
        assert.deepEqual(deleted, ['/api/attachments/synthetic-attachment']);
        return true;
    });
});

test('la pulizia elimina ciò che il generatore crea e conserva ogni identificativo reale che gli somiglia', async t => {
    await fixture(t);
    t.mock.method(Math, 'random', () => 0);
    const generated: { id: string; taxCode: string; version: number }[] = [], deleted: string[] = [];
    const kept = ['TEST123456', demoIdentifier(62), 'TEST-12345', 'TEST-12345-0A1B', 'TEST-12345-0A1B2C', 'TEST-1234A-0A1B2', 'TEST-12345-0a1b2',
        'XTEST-12345-0A1B2', 'TEST-12345-0A1BG', 'TEST-12345-0A1B2\n', undefined].map((taxCode, index) => ({ id: `kept-${index}`, taxCode, version: 1 }));
    t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
        if (init?.method === 'POST') {
            const row = JSON.parse(String(init.body));
            generated.push({ ...row, version: 1 });
            return Response.json({ id: row.id });
        }
        if (init?.method === 'DELETE') { deleted.push(url); return Response.json({ success: true }); }
        return Response.json(url === '/api/patients' ? [...kept, ...generated] : url === '/api/entries' ? [{ id: 'real-entry', patientId: 'kept-0', version: 1 }] : []);
    });
    await seedDatabase({ patientCount: 2, includeEntries: false, includeTherapies: false, includeConditions: false });
    assert.equal(generated.length, 2);
    assert.deepEqual(await nukeTestData(false), { mode: 'test', deleted: 2 });
    assert.deepEqual(deleted, generated.map(({ id }) => `/api/patients/${id}`));
});

test('cleanup success reports patients, excludes other patients and preserves delete version', async t => {
    await fixture(t);
    const deletes: string[] = [];
    t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
        if (init?.method === 'DELETE') {
            deletes.push(url);
            assert.equal(JSON.parse(init.body as string).version, 1);
            return Response.json({ success: true });
        }
        return Response.json(url === '/api/patients' ? [patient, { id: 'synthetic-control', taxCode: 'CONTROL' }] : []);
    });
    assert.deepEqual(await nukeTestData(false), { mode: 'test', deleted: 1 });
    assert.deepEqual(deletes, ['/api/patients/synthetic']);
});

test('cleanup first rejected patient deletion reports zero confirmations and does not retry', async t => {
    await fixture(t);
    const calls: string[] = [];
    t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
        calls.push(url);
        return init?.method === 'DELETE' ? Response.json({}, { status: 409 }) : Response.json(url === '/api/patients' ? [patient] : []);
    });
    await assert.rejects(nukeTestData(false), error => {
        assert.ok(error instanceof SeederIncompleteError);
        assert.equal(error.outcome.confirmedPatients, 0);
        assert.match(error.message, /senza conferma/);
        return true;
    });
    assert.deepEqual(calls.filter(url => url.startsWith('/api/patients')), ['/api/patients', '/api/patients/synthetic']);
    assert.equal(calls.at(-1), '/api/patients/synthetic');
});

test('cleanup unavailable authenticated list cannot be mistaken for an empty successful cleanup', async t => {
    await fixture(t);
    t.mock.method(globalThis, 'fetch', async () => Response.json({}, { status: 401 }));
    await assert.rejects(nukeTestData(false), SeederIncompleteError);
});

for (const scenario of ['success', 'partial', 'first failure'] as const) {
    test(`seed ${scenario} counts acknowledged patient and child writes without rollback or retry`, async t => {
        await fixture(t);
        t.mock.method(Math, 'random', () => 0); // five visit entries per patient; no PDFs
        let patients = 0; let entries = 0;
        const progress: number[] = [];
        t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
            assert.equal(init.method, 'POST');
            if (url === '/api/patients') patients++;
            else { assert.equal(url, '/api/entries'); entries++; }
            if (scenario === 'first failure' || (scenario === 'partial' && patients === 2 && url === '/api/entries')) {
                return Response.json({ error: 'synthetic failure' }, { status: 500 });
            }
            return Response.json({ id: JSON.parse(init.body as string).id });
        });
        const run = seedDatabase({ patientCount: 2, includeEntries: true, includeTherapies: false, includeConditions: false,
            onProgress: current => { progress.push(current); } });
        if (scenario === 'success') {
            const result = await run;
            assert.equal(result.count, 2);
            assert.deepEqual(result.outcome, { operation: 'seed', confirmedPatients: 2, completedPatients: 2, confirmedRelatedRecords: 10 });
            assert.deepEqual(progress, [1, 2]);
        } else {
            await assert.rejects(run, error => {
                assert.ok(error instanceof SeederIncompleteError);
                assert.deepEqual(error.outcome, { operation: 'seed', confirmedPatients: scenario === 'partial' ? 2 : 0,
                    completedPatients: scenario === 'partial' ? 1 : 0, confirmedRelatedRecords: scenario === 'partial' ? 5 : 0 });
                assert.match(error.message, /I dati già salvati restano presenti/);
                return true;
            });
            assert.equal(patients, scenario === 'partial' ? 2 : 1);
            assert.equal(entries, scenario === 'partial' ? 6 : 0);
            assert.deepEqual(progress, scenario === 'partial' ? [1] : []);
        }
    });
}

test('UI uses confirmed results and incomplete messages; errors never reload or expose stacks', () => {
    const source = fs.readFileSync('components/data-seeder.tsx', 'utf8');
    const catches = [...source.matchAll(/catch \(e\) \{([\s\S]*?)\} finally/g)];
    assert.equal(catches.length, 2);
    for (const [, handler] of catches) {
        assert.match(handler, /e instanceof SeederIncompleteError \? e.message/);
        assert.match(handler, /tone: 'error'/);
        assert.doesNotMatch(handler, /location.reload|setTimeout|\.stack/);
    }
});

test('full reset returns no inferred count and the UI selects its generic success message', async t => {
    const calls: string[] = [];
    t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
        // No list snapshot: bulk success does not acknowledge a record count.
        assert.equal(init?.method, 'DELETE');
        calls.push(url);
        return Response.json({ success: true });
    });
    assert.deepEqual(await nukeTestData(true), { mode: 'full' });
    assert.deepEqual(calls, ['/api/entries', '/api/therapies', '/api/checkups', '/api/attachments',
        '/api/patients', '/api/conversations', '/api/messages']);
});

const linked = { id: 'linked', patientId: patient.id, version: 3 };
for (const [table, record, sent] of [
    ['entries', linked, { version: 3 }], ['therapies', linked, { version: 3 }], ['checkups', linked, { version: 3 }],
    ['attachments', { ...attachment, id: linked.id }, { patientId: patient.id, expected: attachment.currentness }],
    ['conversations', { id: linked.id, patientId: patient.id }, undefined],
] as const) test(`cleanup deletes linked ${table} while the server still lists them, then their patient`, async t => {
    await fixture(t);
    const deletes: string[] = [];
    t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
        if (init?.method === 'DELETE') {
            deletes.push(url);
            if (!url.startsWith('/api/patients')) {
                const body = init.body ? JSON.parse(String(init.body)) : {};
                delete body.deletionReason;
                assert.deepEqual(body, sent ?? {});
            }
            return Response.json({ success: true });
        }
        if (deletes.includes('/api/patients/synthetic')) return Response.json([]);
        return Response.json(url === '/api/patients' ? [patient] : url === `/api/${table}` ? [record, { ...record, id: 'other', patientId: 'control' }] : []);
    });
    assert.deepEqual(await nukeTestData(false), { mode: 'test', deleted: 1 });
    assert.deepEqual(deletes, [`/api/${table}/linked`, '/api/patients/synthetic']);
});
