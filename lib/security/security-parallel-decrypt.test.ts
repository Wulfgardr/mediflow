import assert from 'node:assert/strict';
import test from 'node:test';
import { decryptData, encryptData, generateMasterKey } from './security';
import { LOCKED_CIPHERTEXT_KEY, LOCKED_DATA_PLACEHOLDER } from '../locked-field-guard';

test('chunked base64 stays canonical and round-trips payloads larger than one chunk', async () => {
    const key = await generateMasterKey();
    for (const value of ['', 'è', 'Referto sintetico — àèìòù € '.repeat(9000), { nested: ['x'.repeat(20000)] }]) {
        const { iv, data } = await encryptData(value, key);
        assert.equal(Buffer.from(data, 'base64').toString('base64'), data);
        assert.equal(Buffer.from(iv, 'base64').length, 12);
        assert.deepEqual(await decryptData(data, iv, key), value);
    }
});

test('fields decrypt independently: one unreadable field keeps its ciphertext while the others open', async t => {
    const { db } = await import('../db');
    const key = await generateMasterKey();
    const other = await generateMasterKey();
    const seal = async (value: unknown, sealing = key) => { const { iv, data } = await encryptData(value, sealing); return `ENC:${iv}:${data}`; };
    const foreign = await seal('Nota di un altro archivio', other);
    const row = { id: 'p1', firstName: 'Ada', lastName: 'Sintetica', taxCode: 'SYN', notes: foreign, address: await seal('Via Sintetica 1'),
        phone: 'ENC:malformed', diagnoses: await seal([{ code: 'R69', system: 'ICD-10', description: 'Diagnosi sintetica' }]) };
    t.mock.method(globalThis, 'fetch', () => Response.json(row));
    t.mock.method(console, 'warn', () => undefined);
    t.mock.method(console, 'error', () => undefined);
    db.setKey(key);
    t.after(() => db.setKey(null));
    const patient = await db.patients.get('p1');
    assert.ok(patient);
    assert.equal(patient.address, 'Via Sintetica 1');
    assert.deepEqual(patient.diagnoses?.map(value => value.code), ['R69']);
    assert.equal(patient.notes, LOCKED_DATA_PLACEHOLDER);
    assert.equal(patient.phone, 'ENC:malformed');
    assert.deepEqual(Reflect.get(patient, LOCKED_CIPHERTEXT_KEY), { notes: foreign });
});
