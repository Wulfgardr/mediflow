import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { db } from './db';
import { encryptData } from './security/security';
import { LOCKED_DATA_PLACEHOLDER } from './locked-field-guard';

const key = () => crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
const entry = (attachments: unknown) => ({ id: 'synthetic-entry', patientId: 'synthetic-patient', type: 'note', date: 1783000000000, content: 'Nota sintetica', attachments });

async function readEntry(t: TestContext, attachments: unknown) {
    t.mock.method(globalThis, 'fetch', async () => Response.json(entry(attachments)));
    return db.entries.get('synthetic-entry');
}

test('legacy plaintext attachment id text reaches the entry card as the stored ordered list', async t => {
    db.setKey(await key());
    const read = await readEntry(t, JSON.stringify(['synthetic-b', 'synthetic-a', 'synthetic-b']));
    assert.deepEqual(read?.attachments, ['synthetic-b', 'synthetic-a', 'synthetic-b']);
    db.setKey(null);
});

test('legacy plaintext attachment id text is decoded also without a session key', async t => {
    db.setKey(null);
    const read = await readEntry(t, JSON.stringify(['synthetic-a']));
    assert.deepEqual(read?.attachments, ['synthetic-a']);
});

test('sealed attachment ids keep decrypting to the same list', async t => {
    const masterKey = await key();
    db.setKey(masterKey);
    const sealed = await encryptData(['synthetic-a', 'synthetic-b'], masterKey);
    const read = await readEntry(t, `ENC:${sealed.iv}:${sealed.data}`);
    assert.deepEqual(read?.attachments, ['synthetic-a', 'synthetic-b']);
    db.setKey(null);
});

test('entries without attachments and unreadable or malformed text are left as stored', async t => {
    db.setKey(await key());
    assert.equal((await readEntry(t, null))?.attachments, null);
    t.mock.restoreAll();
    assert.equal((await readEntry(t, undefined))?.attachments, undefined);
    t.mock.restoreAll();
    assert.equal((await readEntry(t, LOCKED_DATA_PLACEHOLDER))?.attachments, LOCKED_DATA_PLACEHOLDER);
    t.mock.restoreAll();
    assert.equal((await readEntry(t, '{"id":"synthetic-a"}'))?.attachments, '{"id":"synthetic-a"}');
    t.mock.restoreAll();
    assert.equal((await readEntry(t, '["synthetic-a",3]'))?.attachments, '["synthetic-a",3]');
    db.setKey(null);
});

test('row dates keep their values and unrelated properties are never parsed as dates', async t => {
    const fields = [
        'createdAt', 'updatedAt', 'birthDate', 'date', 'deletedAt', 'startDate', 'endDate', 'observedAt',
        'prescribedAt', 'collaudoAt', 'startedAt', 'completedAt', 'scheduledAt', 'performedAt', 'reportReceivedAt', 'importedAt',
    ];
    const stamp = '2026-07-02T12:15:00.000Z';
    const dates = Object.fromEntries(fields.map(field => [field, stamp]));
    t.mock.method(globalThis, 'fetch', async () => Response.json([{ ...entry('[]'), ...dates, content: stamp }]));
    const [row] = await db.entries.toArray();
    assert.deepEqual(row, {
        ...entry([]), ...Object.fromEntries(fields.map(field => [field, new Date(stamp)])), content: stamp,
    });
});
