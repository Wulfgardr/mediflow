import { demoIdentifier } from './fixtures/demo-identifiers.mjs';
import { generateMasterKey, encryptData } from './security/security';
import { currentPresence } from './domain/documents/dossier-import';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createDossierPorts } from './document-dossier-ports';
import { DossierListUnreadable, DossierReviewNotice, DossierVersionConflict } from './document-dossier-session';
import { db } from './db';
import { LOCKED_DATA_PLACEHOLDER } from './locked-field-guard';

/* Synthetic catalog shaped like app/api/exemptions: the plain list stops at the
 * first 100 codes in order, only `all=1` returns the whole catalog. */
test('the dossier reads the whole exemption catalog, beyond the first 100 codes', async () => {
    const catalog = [...Array.from({ length: 100 }, (_, n) => `0${String(n + 1).padStart(3, '0')}`), '031'];
    const original = globalThis.fetch;
    const requested: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
        const url = String(input);
        requested.push(url);
        if (!url.startsWith('/api/exemptions')) return new Response('not found', { status: 404 });
        const rows = (url === '/api/exemptions?all=1' ? catalog : catalog.slice(0, 100)).map((code) => ({ code, description: `Esenzione ${code}` }));
        return Response.json(rows);
    }) as typeof fetch;
    try {
        const codes = await createDossierPorts().exemptionCodes(new AbortController().signal);
        assert.ok(codes.has('031'), `codici letti: ${codes.size}, richieste: ${requested.join(' ')}`);
        assert.equal(codes.size, 101);
    } finally {
        globalThis.fetch = original;
    }
});

test('the dossier reads the current account physician code and refuses failed profile reads', async () => {
    const original = globalThis.fetch;
    let status = 200;
    globalThis.fetch = (async (input, init) => {
        assert.equal(input, '/api/auth/profile');
        assert.equal(init?.cache, 'no-store');
        return Response.json({ doctorTaxCode: demoIdentifier(11) }, { status });
    }) as typeof fetch;
    try {
        const ports = createDossierPorts();
        assert.equal(await ports.physicianTaxCode!(new AbortController().signal), demoIdentifier(11));
        status = 401;
        await assert.rejects(ports.physicianTaxCode!(new AbortController().signal));
    } finally { globalThis.fetch = original; }
});

function withPatientStore(stored: Record<string, unknown>, run: (writes: Array<Record<string, unknown>>) => Promise<void>) {
    const writes: Array<Record<string, unknown>> = [];
    const original = { get: db.patients.get, update: db.patients.update };
    db.patients.get = (async () => structuredClone(stored)) as unknown as typeof db.patients.get;
    db.patients.update = (async (_id: string, change: Record<string, unknown>) => { writes.push(structuredClone(change)); return 1; }) as unknown as typeof db.patients.update;
    return run(writes).finally(() => { db.patients.get = original.get; db.patients.update = original.update; });
}

const catalogDiagnosis = {
    code: 'BA00', description: 'Ipertensione sintetica', system: 'ICD-11', date: '2026-01-01T00:00:00.000Z',
    canonicalUri: 'urn:mediflow:sintetico:BA00',
    reference: { releaseId: '2025-01', language: 'it', catalogId: 'sintetico', datasetSha256: 'a'.repeat(64) },
    propertyTheDossierDoesNotKnow: { kept: true },
};

test('appending from the dossier keeps every property of the entries already on the record', async () => {
    const ports = createDossierPorts();
    await withPatientStore({ id: 'p', version: 3, diagnoses: [catalogDiagnosis], exemptions: ['048', { code: 'X', extra: true }] }, async (writes) => {
        await ports.appendPatientCode('p', 3, { diagnosis: { code: 'E11.9', description: 'Diabete sintetico', system: 'ICD-10', date: '2026-01-07' } });
        await ports.appendPatientCode('p', 3, { exemption: '013' });
        assert.equal(writes.length, 2);
        const [diagnoses, exemptions] = [writes[0].diagnoses as unknown[], writes[1].exemptions as unknown[]];
        assert.deepEqual(diagnoses[0], catalogDiagnosis);
        assert.equal((diagnoses[1] as { code: string }).code, 'E11.9');
        assert.deepEqual(exemptions, ['048', { code: 'X', extra: true }, '013']);
        assert.deepEqual(writes.map((write) => write.version), [3, 3]);
        assert.deepEqual(writes.map((write) => Object.keys(write).sort()), [['diagnoses', 'version'], ['exemptions', 'version']]);
    });
});

test('a list the session cannot read, or that is not a list, is never written', async () => {
    const ports = createDossierPorts();
    for (const unreadable of [LOCKED_DATA_PLACEHOLDER, { code: 'BA00' }, 'testo']) {
        await withPatientStore({ id: 'p', version: 1, diagnoses: unreadable, exemptions: unreadable }, async (writes) => {
            await assert.rejects(ports.appendPatientCode('p', 1, { diagnosis: { code: 'E11.9', description: 'x', system: 'ICD-10', date: '2026-01-07' } }), DossierListUnreadable);
            await assert.rejects(ports.appendPatientCode('p', 1, { exemption: '013' }), DossierListUnreadable);
            assert.deepEqual(writes, []);
        });
    }
});

test('a changed record version is a conflict and nothing is written', async () => {
    const ports = createDossierPorts();
    await withPatientStore({ id: 'p', version: 5, diagnoses: [catalogDiagnosis] }, async (writes) => {
        await assert.rejects(ports.appendPatientCode('p', 4, { exemption: '013' }), DossierVersionConflict);
        assert.deepEqual(writes, []);
    });
});

test('the read-only view says when a list is unreadable instead of showing it empty', async () => {
    const ports = createDossierPorts();
    await withPatientStore({ id: 'p', firstName: 'A', lastName: 'B', version: 1, diagnoses: LOCKED_DATA_PLACEHOLDER, exemptions: undefined }, async () => {
        const view = await ports.getPatient('p', new AbortController().signal);
        assert.equal(view?.diagnoses, null);
        assert.deepEqual(view?.exemptions, []);
    });
});

test('an unreadable scale title cannot establish that the result is new', async t => {
    const { iv, data } = await encryptData('Scala riportata: Scala sintetica = 2/10', await generateMasterKey());
    const date = '2025-01-15';
    db.setKey(await generateMasterKey());
    t.after(() => db.setKey(null));
    t.mock.method(globalThis, 'fetch', async (url: string) => {
        if (url === '/api/patients/synthetic') return Response.json({ id: 'synthetic', diagnoses: [], exemptions: [] });
        if (url.startsWith('/api/entries?')) return Response.json([{ id: 'entry', patientId: 'synthetic', title: `ENC:${iv}:${data}`, date,
            version: 1, metadata: { dossier: { factRef: 'old#scale' } } }]);
        return Response.json([]);
    });
    const rows = await createDossierPorts().currentRecords('synthetic', db.getSessionReadSignal());
    assert.equal(rows.entries.length, 1);
    const result = currentPresence({ kind: 'reported_scale', factId: 'new-scale', origin: 'manual', evidence: null,
        negated: false, decision: 'accepted', values: { date, scaleName: 'Scala sintetica', scaleTotal: '2', scaleMax: '10' } }, 'new#scale', rows);
    assert.equal(result?.status, 'conflict');
});

test('la revisione distingue il conflitto dal rifiuto e dalla risposta non verificabile', async t => {
    const currentness = { sourceRef: 'a'.repeat(64), revision: 3, freshnessEpoch: 5 };
    const next = { ...currentness, revision: 4, freshnessEpoch: 6 };
    const attachment = { id: 'documento', patientId: 'synthetic', name: 'a.pdf', type: 'application/pdf', size: 1, currentness };
    db.setKey(await generateMasterKey());
    t.after(() => db.setKey(null));
    let answer: () => Response = () => Response.json({ success: true, currentness: next });
    const calls: unknown[] = [];
    t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
        const { patientId, expected } = JSON.parse(String(init.body));
        calls.push({ url, method: init.method, patientId, expected });
        return answer();
    });
    const update = () => createDossierPorts().updateArtifact(attachment, '{}');
    await update();
    const expected = { url: '/api/attachments/documento', method: 'PUT', patientId: 'synthetic', expected: currentness };
    assert.deepEqual(calls, [expected]);
    answer = () => Response.json({ error: 'Attachment changed; reload and retry' }, { status: 409 });
    await assert.rejects(update(), DossierVersionConflict);
    answer = () => Response.json({ code: 'READ_PROOF_MISMATCH', error: 'denied' }, { status: 409 });
    await assert.rejects(update(), DossierReviewNotice);
    const denied = [400, 401, 403, 404, 409, 413, 422, 423];
    for (const status of denied) {
        answer = () => Response.json({ error: 'denied' }, { status });
        await assert.rejects(update(), DossierReviewNotice);
    }
    const unknown = [
        () => { throw new TypeError('fetch failed'); },
        () => Response.json({ error: 'Update Failed' }, { status: 500 }),
        () => new Response(''),
        () => Response.json({ success: true }),
        () => Response.json({ success: false, currentness: next }),
        () => Response.json({ success: true, currentness: next }, { status: 202 }),
        ...[{ sourceRef: 'b'.repeat(64) }, { revision: 3 }, { revision: 5 }, { freshnessEpoch: 5 }, { freshnessEpoch: 7 }]
            .map(change => () => Response.json({ success: true, currentness: { ...next, ...change } })),
    ];
    for (const response of unknown) {
        answer = response;
        await assert.rejects(update(), error => !(error instanceof DossierVersionConflict || error instanceof DossierReviewNotice));
    }
    assert.deepEqual(calls, Array(3 + denied.length + unknown.length).fill(expected));
});
