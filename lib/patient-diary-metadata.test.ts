import { readFileSync } from 'node:fs';
import { db } from './db';
import { encryptData } from './security/security';
import test from 'node:test';
import assert from 'node:assert/strict';
import { patientDiaryMoment, patientDiaryRegistration, PATIENT_DIARY_WORKFLOW_LABELS, patientDiaryWorkflowState, readPatientDiaryMetadata } from './patient-diary-metadata';
import { LOCKED_DATA_PLACEHOLDER, LEGACY_LOCKED_DATA_PLACEHOLDER } from './locked-field-guard';

test('object and serialized JSON retain the same recorded metadata without mutation', () => {
    const metadata = Object.freeze({ authorName: 'Ada Sintetica', sourceLabel: 'Fonte inventata', workflowStatus: 'signed', unknownRecordedField: { retained: true } });
    assert.deepEqual(readPatientDiaryMetadata(metadata), readPatientDiaryMetadata(JSON.stringify(metadata)));
    assert.equal(readPatientDiaryMetadata(metadata).value, metadata);
});

test('absent metadata stay distinct from unreadable metadata', () => {
    for (const input of [null, undefined, '', ' ', 'null']) assert.deepEqual(readPatientDiaryMetadata(input), { state: 'absent' });
    assert.deepEqual(readPatientDiaryMetadata({}), { state: 'readable', value: {} });
    for (const input of ['{', 'ENC:synthetic', LOCKED_DATA_PLACEHOLDER, LEGACY_LOCKED_DATA_PLACEHOLDER, [], '[]', 'true', '7']) assert.deepEqual(readPatientDiaryMetadata(input), { state: 'unreadable' });
});

test('unreadable fields never become an invented author, source or workflow status', () => {
    for (const field of ['authorName', 'author', 'signedBy', 'sourceLabel', 'source', 'workflowStatus', 'status']) {
        for (const value of [7, {}, 'ENC:synthetic', LOCKED_DATA_PLACEHOLDER]) {
            const metadata = { [field]: value }; assert.deepEqual(readPatientDiaryMetadata(metadata), { state: 'unreadable' });
            assert.deepEqual(readPatientDiaryMetadata(JSON.stringify(metadata)), { state: 'unreadable' });
        }
    }
    assert.deepEqual(readPatientDiaryMetadata({ workflowStatus: 'future-unrecognized-state' }), { state: 'readable', value: { workflowStatus: 'future-unrecognized-state' } });
});

test('history and diary share recorded source, setting fallback and unreadable provenance', async () => {
    const { patientDiarySource } = await import('./patient-diary-metadata');
    for (const metadata of [{ sourceLabel: ' Fonte inventata ', source: 'Altra fonte' }, JSON.stringify({ sourceLabel: 'Fonte inventata' })]) {
        assert.equal(patientDiarySource(metadata, 'home'), 'Fonte inventata');
    }
    assert.equal(patientDiarySource({ source: 'Originale' }), 'Originale');
    assert.equal(patientDiarySource(null, 'ambulatory'), 'Ambulatorio');
    assert.equal(patientDiarySource(null), 'Diario locale');
    assert.equal(patientDiarySource('ENC:synthetic', 'ambulatory'), 'Fonte non disponibile');
});

test('one workflow rule for cockpit and timeline: an unknown value is never a certain state', () => {
    const label = (metadata: unknown) => PATIENT_DIARY_WORKFLOW_LABELS[patientDiaryWorkflowState(metadata)];
    assert.equal(label({ workflowStatus: 'future-unrecognized-state' }), 'Stato non riconosciuto');
    assert.equal(label(JSON.stringify({ status: 'approvata' })), 'Stato non riconosciuto');
    assert.equal(label({ workflowStatus: 'ENC:synthetic' }), 'Stato non leggibile');
    assert.equal(label('ENC:synthetic'), 'Stato non leggibile');
    assert.equal(label({ workflowStatus: ' Firmata ' }), 'Firmata');
    assert.equal(label({ status: 'BOZZA' }), 'Bozza');
    assert.equal(label({ workflowStatus: 'registered' }), 'Registrata');
    assert.equal(label({ workflowStatus: 'signed', status: 'draft' }), 'Firmata');
});

test('a saved entry without any workflow value is the recorded entry', () => {
    for (const metadata of [undefined, null, '', {}, { authorName: 'Ada Sintetica' }]) {
        assert.equal(patientDiaryWorkflowState(metadata), 'recorded');
    }
});

test('registration keeps the wire author across Web decryption and a fresh read', async t => {
    const cases = JSON.parse(readFileSync('native/contracts/entry-recording.v1.json', 'utf8')) as {
        name: string; entry: { id: string; title: string; recordedBy?: string | null };
    }[];
    assert.deepEqual(cases.map(item => item.name), ['operatore', 'storico-null', 'storico-assente']);
    const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    db.setKey(key);
    t.after(() => db.setKey(null));
    let wire = '';
    const fetcher = t.mock.method(globalThis, 'fetch', () => new Response(wire, { headers: { 'Content-Type': 'application/json' } }));
    for (const { name, entry } of cases) {
        const protectedTitle = await encryptData(entry.title, key);
        wire = JSON.stringify({ ...entry, title: `ENC:${protectedTitle.iv}:${protectedTitle.data}` });
        for (let read = 0; read < 2; read++) {
            const opened = await db.entries.get(entry.id);
            assert.ok(opened);
            assert.equal(opened.title, entry.title);
            const expected = name === 'operatore' ? 'Ada Sintetica' : null;
            assert.equal(opened.recordedBy ?? null, expected);
            const label = patientDiaryRegistration(opened);
            if (expected) assert.ok(label.includes(` da ${expected}`));
            else assert.doesNotMatch(label, / da /u);
        }
    }
    assert.equal(fetcher.mock.callCount(), cases.length * 2);
});

test('clinical day and registration time remain distinct across midnight without an author', () => {
    const original = process.env.TZ;
    try {
        for (const [zone, expected] of [['UTC', '31 ottobre 2026 alle 23:30'], ['Europe/Rome', '01 novembre 2026 alle 00:30']]) {
            process.env.TZ = zone;
            const date = '2026-10-29T00:00:00Z';
            const clinical = patientDiaryMoment(date, { dossier: {} });
            assert.equal(clinical.dateTime, '2026-10-29');
            assert.equal(clinical.timed, false);
            const entry = { date, createdAt: '2026-10-31T23:30:00Z', recordedBy: null };
            assert.equal(patientDiaryRegistration(entry), 'Registrata il ' + expected);
            assert.equal(patientDiaryRegistration({ ...entry, createdAt: null }), 'Registrata');
        }
    } finally {
        if (original === undefined) delete process.env.TZ;
        else process.env.TZ = original;
    }
});
