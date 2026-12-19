import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { db } from './db';
import { LOCKED_DATA_PLACEHOLDER } from './locked-field-guard';
import { clearReadProofLedger, noteDecryptedEnvelope, readProofSession, readProofsFor, sha256Hex } from './read-proof-ledger';
import { sealPatientDocumentFile } from './security/attachment-file-envelope';
import { encryptData } from './security/security';

const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const aesKey = () => crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);
const seal = async (value: unknown, key: CryptoKey) => { const sealed = await encryptData(value, key); return `ENC:${sealed.iv}:${sealed.data}`; };

test('a chart read through ApiTable proves only the envelopes it decrypted, never a locked one', async t => {
    const key = await aesKey(), otherKey = await aesKey();
    const priorFetch = globalThis.fetch;
    t.after(() => { globalThis.fetch = priorFetch; db.setKey(null); });
    const notes = await seal('Nota sintetica', key), diagnoses = await seal([{ code: 'SYNTHETIC' }], otherKey), allergies = await seal([], otherKey);
    let row: Record<string, unknown> = { id: 'scheda-mista', version: 1, notes, diagnoses };
    globalThis.fetch = async () => Response.json(row);
    db.setKey(key);
    const mixed = await db.patients.get('scheda-mista');
    assert.equal(mixed?.diagnoses, LOCKED_DATA_PLACEHOLDER);
    assert.equal(readProofsFor('/api/patients/scheda-mista'), digest(notes));
    row = { id: 'scheda-bloccata', version: 1, diagnoses, allergies, notes: 'ENC2:involucro-non-ammesso' };
    const locked = await db.patients.get('scheda-bloccata');
    assert.deepEqual([locked?.diagnoses, locked?.notes], [LOCKED_DATA_PLACEHOLDER, LOCKED_DATA_PLACEHOLDER]);
    assert.equal(readProofsFor('/api/patients/scheda-bloccata'), '');
});

test('the ledger keeps one digest per field, stays far below the header limit and empties when the key is dropped', async () => {
    clearReadProofLedger();
    const envelopes = Array.from({ length: 300 }, (_, cycle) => `ENC:${'A'.repeat(16)}:${String(cycle).padStart(32, 'B')}`);
    for (const [cycle, envelope] of envelopes.entries()) noteDecryptedEnvelope('scheda-lunga', ['notes', 'aiSummary', 'diagnoses'][cycle % 3]!, digest(envelope));
    const header = readProofsFor('/api/patients/scheda-lunga');
    assert.deepEqual(header.split(' ').sort(), envelopes.slice(-3).map(digest).sort());
    assert.ok(header.length < 4096);
    db.setKey(await aesKey());
    assert.equal(readProofsFor('/api/patients/scheda-lunga'), header);
    db.setKey(null);
    assert.equal(readProofsFor('/api/patients/scheda-lunga'), '');
    const session = readProofSession();
    clearReadProofLedger();
    noteDecryptedEnvelope('scheda-lunga', 'notes', digest(envelopes[0]!), session);
    assert.equal(readProofsFor('/api/patients/scheda-lunga'), '');
});

test('the digest covers SHA-256 of the whole envelope', async () => {
    for (const envelope of ['', 'ENC:AAAA:BBBB', `ENC:${'A'.repeat(16)}:${'è'.repeat(5000)}`]) assert.equal(await sha256Hex(envelope), digest(envelope));
});

test('a digest noted for a session that has since locked is dropped, and so is one whose decryption fails', async t => {
    clearReadProofLedger();
    const session = readProofSession();
    clearReadProofLedger();
    noteDecryptedEnvelope('scheda-anticipata', 'notes', digest('ENC:a:b'), session);
    assert.equal(readProofsFor('/api/patients/scheda-anticipata'), '');
    const key = await aesKey(), sealed = await seal('Nota sintetica', key);
    const tampered = sealed.slice(0, -2) + (sealed.endsWith('A') ? 'BB' : 'AA');
    const priorFetch = globalThis.fetch;
    t.after(() => { globalThis.fetch = priorFetch; db.setKey(null); });
    globalThis.fetch = async () => Response.json({ id: 'scheda-alterata', version: 1, notes: tampered });
    db.setKey(key);
    const read = await db.patients.get('scheda-alterata');
    assert.equal(read?.notes, LOCKED_DATA_PLACEHOLDER);
    assert.equal(readProofsFor('/api/patients/scheda-alterata'), '');
    globalThis.fetch = async () => Response.json({ id: 'scheda-alterata', version: 2, notes: sealed });
    await db.patients.get('scheda-alterata');
    assert.equal(readProofsFor('/api/patients/scheda-alterata'), digest(sealed));
});

for (const stage of ['lock', 'unlock', 'unchanged'] as const) {
    test(`a decryption begun before ${stage} proves only for the session that started it`, async t => {
        const key = await aesKey(), path = '/api/patients/scheda-sessione';
        const before = await seal('Nota precedente', key), after = await seal('Nota successiva', key);
        const priorFetch = globalThis.fetch, decrypt = crypto.subtle.decrypt.bind(crypto.subtle);
        const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
        t.after(() => { release.resolve(); globalThis.fetch = priorFetch; db.setKey(null); });
        let first = true;
        t.mock.method(crypto.subtle, 'decrypt', async (...args: Parameters<typeof decrypt>) => {
            const result = await decrypt(...args);
            if (first) { first = false; entered.resolve(); await release.promise; }
            return result;
        });
        db.setKey(key);
        globalThis.fetch = async () => Response.json({ id: 'scheda-sessione', version: 1, notes: before });
        const delayed = db.patients.get('scheda-sessione').then(row => row?.notes, () => null);
        await entered.promise;
        if (stage !== 'unchanged') db.setKey(null);
        if (stage === 'unlock') {
            db.setKey(key);
            globalThis.fetch = async () => Response.json({ id: 'scheda-sessione', version: 2, notes: after });
            assert.equal((await db.patients.get('scheda-sessione'))?.notes, 'Nota successiva');
            assert.equal(readProofsFor(path), digest(after));
        }
        release.resolve();
        assert.equal(await delayed, stage === 'unchanged' ? 'Nota precedente' : null);
        assert.equal(readProofsFor(path), { lock: '', unlock: digest(after), unchanged: digest(before) }[stage]);
    });
}

test('a file opened before the key is dropped leaves no proof for the next session', async t => {
    const key = await aesKey(), { data } = await sealPatientDocumentFile(new Uint8Array([37, 80, 68, 70]), key);
    const priorFetch = globalThis.fetch, decrypt = crypto.subtle.decrypt.bind(crypto.subtle);
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    t.after(() => { release.resolve(); globalThis.fetch = priorFetch; db.setKey(null); });
    t.mock.method(crypto.subtle, 'decrypt', async (...args: Parameters<typeof decrypt>) => {
        entered.resolve();
        await release.promise;
        return decrypt(...args);
    });
    db.setKey(key);
    globalThis.fetch = async () => Response.json({ id: 'documento-sessione', patientId: 'scheda-sessione', data });
    const delayed = db.attachments.get('documento-sessione').catch(() => null);
    await entered.promise;
    db.setKey(null);
    release.resolve();
    await delayed;
    assert.equal(readProofsFor('/api/attachments/documento-sessione'), '');
});
