import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { db } from './db';
import { LOCKED_DATA_PLACEHOLDER } from './locked-field-guard';
import { clearReadProofLedger, noteDecryptedEnvelope, readProofsFor } from './read-proof-ledger';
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
    for (const [cycle, envelope] of envelopes.entries()) await noteDecryptedEnvelope('scheda-lunga', ['notes', 'aiSummary', 'diagnoses'][cycle % 3]!, envelope);
    const header = readProofsFor('/api/patients/scheda-lunga');
    assert.deepEqual(header.split(' ').sort(), envelopes.slice(-3).map(digest).sort());
    assert.ok(header.length < 4096);
    db.setKey(await aesKey());
    assert.equal(readProofsFor('/api/patients/scheda-lunga'), header);
    db.setKey(null);
    assert.equal(readProofsFor('/api/patients/scheda-lunga'), '');
    const pending = noteDecryptedEnvelope('scheda-lunga', 'notes', envelopes[0]!);
    clearReadProofLedger();
    await pending;
    assert.equal(readProofsFor('/api/patients/scheda-lunga'), '');
});
