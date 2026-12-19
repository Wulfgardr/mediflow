import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, it } from 'node:test';

import {
    LEGACY_LOCKED_DATA_PLACEHOLDER,
    LOCKED_CIPHERTEXT_KEY,
    LOCKED_DATA_PLACEHOLDER,
    getLockedFields,
    isEncryptedFieldValue,
    isLockedDataPlaceholder,
    rememberLockedCiphertext,
    takeLockedCiphertext,
} from './locked-field-guard';
import { decryptData, encryptData, generateMasterKey } from './security/security';
import { db } from './db';
import { rejectLockedFieldWrite } from './locked-field-write-admission';

const refusedWriteMessage = 'Un campo non è leggibile con la chiave di questa sessione: nessuna modifica.';

type FetchCall = { url: string; method: string; body?: Record<string, unknown> };

function installFetchMock(responder: (call: FetchCall) => unknown) {
    const calls: FetchCall[] = [];
    (globalThis as Record<string, unknown>).fetch = async (url: string, init?: RequestInit) => {
        const call: FetchCall = {
            url: String(url),
            method: init?.method ?? 'GET',
            body: init?.body ? JSON.parse(String(init.body)) : undefined,
        };
        calls.push(call);
        return {
            ok: true,
            status: 200,
            statusText: 'OK',
            json: async () => responder(call),
        };
    };
    return calls;
}

describe('locked-field-guard helpers', () => {
    it('keeps the Swift and Web placeholder lists aligned', async () => {
        const swift = readFileSync('native/MediFlowMac/Sources/MediFlowCore/PatientFieldCrypto.swift', 'utf8');
        const list = /lockedPlaceholders: Set<String> = (\[[\s\S]*?\n    \])/u.exec(swift)?.[1];
        assert.ok(list);
        const web = Object.entries(await import('./locked-field-guard'))
            .filter(([name]) => name.endsWith('LOCKED_DATA_PLACEHOLDER'))
            .map(([, value]) => value);
        assert.deepEqual(new Set(JSON.parse(list)), new Set(web));
    });

    it('recognizes the placeholder and ENC values', () => {
        assert.equal(isLockedDataPlaceholder(LOCKED_DATA_PLACEHOLDER), true);
        assert.equal(isLockedDataPlaceholder('altro testo'), false);
        /* Il segnaposto e anche la sentinella che impedisce di scrivere la
           dicitura sopra il cifrato reale. Cambiandone il testo, un record
           scritto da una build precedente deve continuare a colpire la stessa
           guardia invece di passare e sovrascrivere un dato clinico. */
        assert.equal(isLockedDataPlaceholder(LEGACY_LOCKED_DATA_PLACEHOLDER), true);
        assert.equal(LEGACY_LOCKED_DATA_PLACEHOLDER, '[LOCKED DATA]');
        assert.notEqual(LOCKED_DATA_PLACEHOLDER, LEGACY_LOCKED_DATA_PLACEHOLDER);
        assert.equal(isEncryptedFieldValue('ENC:iv:data'), true);
        assert.equal(isEncryptedFieldValue('testo in chiaro'), false);
        assert.equal(isEncryptedFieldValue(undefined), false);
    });

    it('remembers only ENC ciphertexts and takes them back out', () => {
        const item: Record<string, unknown> = { id: 'x' };
        rememberLockedCiphertext(item, 'notes', 'ENC:iv:data');
        rememberLockedCiphertext(item, 'phone', 'not-a-ciphertext');
        assert.deepEqual(getLockedFields(item), ['notes']);

        const spread = { ...item };
        const taken = takeLockedCiphertext(spread);
        assert.deepEqual(taken, { notes: 'ENC:iv:data' });
        assert.equal(LOCKED_CIPHERTEXT_KEY in spread, false);
        assert.equal(takeLockedCiphertext({ id: 'y' }), undefined);
    });
});

describe('db locked-data round trip (WUL-323)', () => {
    let originalFetch: unknown;

    beforeEach(() => {
        originalFetch = (globalThis as Record<string, unknown>).fetch;
    });

    afterEach(() => {
        (globalThis as Record<string, unknown>).fetch = originalFetch;
        db.setKey(null);
    });

    it('does not send a literal locked field when adding a prescription', async () => {
        db.setKey(await generateMasterKey());
        const calls = installFetchMock(() => ({ id: 'synthetic-prescription' }));
        await assert.rejects(db.prostheticPrescriptions.add({ description: LOCKED_DATA_PLACEHOLDER } as never), { message: refusedWriteMessage });
        await assert.rejects(db.servicePrescriptions.add({ serviceName: LOCKED_DATA_PLACEHOLDER } as never), { message: refusedWriteMessage });
        assert.equal(calls.length, 0);
    });

    it('passes through the specific refusal on add, delete and patient update', async () => {
        const refusal = rejectLockedFieldWrite('patients', { archiveNote: LOCKED_DATA_PLACEHOLDER });
        assert.ok(refusal);
        globalThis.fetch = async () => Response.json(refusal.value, { status: refusal.status });
        const error = { message: refusal.value.error };

        await assert.rejects(db.prostheticPrescriptions.add({} as never), error);
        await assert.rejects(db.prostheticPrescriptions.delete('synthetic', { version: 1 }), error);
        await assert.rejects(db.patients.update('synthetic', { version: 1 }), error);
        await assert.rejects(db.checkups.update('synthetic', { version: 1 }), { message: 'Failed to update item' });

        globalThis.fetch = async () => Response.json({ code: 'UNRELATED_REFUSAL', error: 'Errore sintetico' }, { status: 400 });
        await assert.rejects(db.prostheticPrescriptions.add({} as never), /Failed to add item: 400/u);
        await assert.rejects(db.prostheticPrescriptions.delete('synthetic', { version: 1 }), /Failed to delete item: 400/u);
        await assert.rejects(db.patients.update('synthetic', { version: 1 }), { message: 'Failed to update item' });
    });

    it('preserves the original ciphertext when decrypt fails and restores it on save', async () => {
        const keyA = await generateMasterKey();
        const keyB = await generateMasterKey();
        const { iv, data } = await encryptData('dato clinico riservato', keyA);
        const ciphertext = `ENC:${iv}:${data}`;

        // Read with the wrong key: decrypt fails, the placeholder appears but
        // the ciphertext must be preserved on the item.
        db.setKey(keyB);
        const calls = installFetchMock((call) => {
            if (call.method === 'GET') {
                return { id: 'p1', version: 3, notes: ciphertext };
            }
            return { id: 'p1' };
        });

        const patient = (await db.patients.get('p1')) as unknown as Record<string, unknown>;
        assert.equal(patient.notes, LOCKED_DATA_PLACEHOLDER);
        assert.deepEqual(getLockedFields(patient), ['notes']);

        // Full save (add/put): the original ciphertext is written back, not the
        // placeholder, and the side-channel never reaches the wire.
        await db.patients.put({ ...(patient as object) } as never, { suppressNotify: true });
        const postBody = calls.find((c) => c.method === 'POST')?.body;
        assert.ok(postBody);
        assert.equal(postBody.notes, ciphertext);
        assert.equal(LOCKED_CIPHERTEXT_KEY in postBody, false);

        // The preserved ciphertext is still decryptable with the right key.
        const parts = String(postBody.notes).split(':');
        assert.equal(await decryptData(parts[2], parts[1], keyA), 'dato clinico riservato');
    });

    it('refuses to persist the bare placeholder when no ciphertext is preserved', async () => {
        db.setKey(await generateMasterKey());
        installFetchMock(() => ({ id: 'p2' }));

        await assert.rejects(
            db.patients.put({ id: 'p2', notes: LOCKED_DATA_PLACEHOLDER } as never, { suppressNotify: true }),
            { message: refusedWriteMessage },
        );
    });

    it('drops an orphan placeholder from partial updates instead of writing it', async () => {
        db.setKey(await generateMasterKey());
        const calls = installFetchMock(() => ({ id: 'p3' }));

        await db.patients.update(
            'p3',
            { version: 1, notes: LOCKED_DATA_PLACEHOLDER, phone: '000 0000000' } as never,
            { suppressNotify: true },
        );
        const putBody = calls.find((c) => c.method === 'PUT')?.body;
        assert.ok(putBody);
        assert.equal('notes' in putBody, false);
        assert.equal(putBody.version, 1);
        // Other encrypted fields keep flowing normally.
        assert.ok(String(putBody.phone).startsWith('ENC:'));
    });

    it('restores locked ciphertext even when the key has been cleared', async () => {
        const keyA = await generateMasterKey();
        const keyB = await generateMasterKey();
        const { iv, data } = await encryptData('telefono segreto', keyA);
        const ciphertext = `ENC:${iv}:${data}`;

        db.setKey(keyB);
        const calls = installFetchMock((call) => {
            if (call.method === 'GET') {
                return { id: 'p4', version: 1, phone: ciphertext };
            }
            return { id: 'p4' };
        });
        const patient = (await db.patients.get('p4')) as unknown as Record<string, unknown>;
        assert.equal(patient.phone, LOCKED_DATA_PLACEHOLDER);

        // Session locked between read and save: the guard must still hold.
        db.setKey(null);
        await db.patients.put({ ...(patient as object) } as never, { suppressNotify: true });
        const postBody = calls.find((c) => c.method === 'POST')?.body;
        assert.ok(postBody);
        assert.equal(postBody.phone, ciphertext);
        assert.equal(LOCKED_CIPHERTEXT_KEY in postBody, false);
    });

    it('refuses plaintext encrypted-field writes when the master key is unavailable', async () => {
        db.setKey(null);
        const calls = installFetchMock(() => ({ id: 'p5' }));

        await assert.rejects(
            db.patients.put({ id: 'p5', notes: 'dato clinico' } as never, { suppressNotify: true }),
            /Encryption key unavailable for patients\.notes/,
        );
        assert.equal(calls.length, 0, 'the plaintext payload must not reach fetch');
    });

    it('refuses the write when encryption fails', async () => {
        const incompatibleKey = await globalThis.crypto.subtle.generateKey(
            { name: 'HMAC', hash: 'SHA-256' },
            false,
            ['sign', 'verify'],
        );
        db.setKey(incompatibleKey);
        const calls = installFetchMock(() => ({ id: 'p6' }));

        await assert.rejects(
            db.patients.put({ id: 'p6', notes: 'dato clinico' } as never, { suppressNotify: true }),
            /Encryption failed for patients\.notes/,
        );
        assert.equal(calls.length, 0, 'a failed encryption must abort before fetch');
    });

    it('encrypts normally when the master key is available', async () => {
        db.setKey(await generateMasterKey());
        const calls = installFetchMock(() => ({ id: 'p7' }));

        await db.patients.put({ id: 'p7', notes: 'dato clinico' } as never, { suppressNotify: true });

        const postBody = calls.find((call) => call.method === 'POST')?.body;
        assert.ok(postBody);
        assert.match(String(postBody.notes), /^ENC:/);
    });

    it('keeps legacy plaintext deletion reasons readable and encrypts new writes', async () => {
        const key = await generateMasterKey();
        db.setKey(key);
        const calls = installFetchMock((call) => {
            if (call.method === 'GET') {
                return { id: 'legacy', version: 1, deletionReason: 'motivo legacy' };
            }
            return { id: 'legacy' };
        });

        const checkup = await db.checkups.get('legacy');
        const observation = await db.observations.get('legacy');
        assert.equal(checkup?.deletionReason, 'motivo legacy');
        assert.equal(observation?.deletionReason, 'motivo legacy');

        await db.checkups.update('legacy', { version: 1, deletionReason: 'nuovo motivo' });
        await db.observations.update('legacy', { version: 1, deletionReason: 'nuovo motivo' });
        const putBodies = calls.filter((call) => call.method === 'PUT').map((call) => call.body);
        assert.equal(putBodies.length, 2);
        for (const body of putBodies) {
            assert.match(String(body?.deletionReason), /^ENC:/);
        }

        await db.checkups.delete('legacy', { version: 1, suppressNotify: true });
        await db.observations.delete('legacy', { version: 1, suppressNotify: true });
        const deleteBodies = calls.filter((call) => call.method === 'DELETE').map((call) => call.body);
        assert.equal(deleteBodies.length, 2);
        for (const body of deleteBodies) {
            assert.match(String(body?.deletionReason), /^ENC:/);
            const [, iv, ciphertext] = String(body?.deletionReason).split(':');
            assert.equal(await decryptData(ciphertext, iv, key), 'web-delete');
        }
    });
});
