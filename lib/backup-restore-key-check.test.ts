import assert from 'node:assert/strict';
import test from 'node:test';
import { assertBackupReadableWithKey, BackupRestoreKeyError } from './backup-restore-key-check.ts';
import { encryptData, generateMasterKey } from './security/security.ts';

const FIELDS = { entries: ['content'], patients: ['notes'], siss_handoff_events: ['reason'] };
const seal = async (key: CryptoKey) => { const sealed = await encryptData('synthetic clinical note', key); return `ENC:${sealed.iv}:${sealed.data}`; };
const artifact = (payload: Record<string, unknown>) => JSON.stringify({ payload });
async function artifactSealedWith(key: CryptoKey): Promise<string> {
    return artifact({ patients: [{ id: 'synthetic' }], entries: [{ id: 'e1', content: await seal(key) }] });
}

test('a backup is admitted only when the key reads every sealed contract field', async () => {
    const key = await generateMasterKey(), other = await generateMasterKey();
    await assertBackupReadableWithKey(await artifactSealedWith(key), key, FIELDS);
    await assert.rejects(assertBackupReadableWithKey(await artifactSealedWith(key), other, FIELDS), BackupRestoreKeyError);
    await assert.rejects(assertBackupReadableWithKey(await artifactSealedWith(key), null, FIELDS), BackupRestoreKeyError);
    await assert.rejects(assertBackupReadableWithKey(artifact({ entries: [{ content: 'ENC:truncated' }] }), key, FIELDS), BackupRestoreKeyError);
    // One field sealed with another key is enough, also in the irregularly named collection.
    await assert.rejects(assertBackupReadableWithKey(artifact({ entries: [{ content: await seal(key) }], patients: [{ notes: await seal(other) }] }), key, FIELDS), BackupRestoreKeyError);
    await assert.rejects(assertBackupReadableWithKey(artifact({ sissHandoffs: [{ reason: await seal(other) }] }), key, FIELDS), BackupRestoreKeyError);
    // Text that merely starts with "ENC:" outside the contract is plain data.
    await assertBackupReadableWithKey(artifact({ ambulatories: [{ description: 'ENC:literal label' }], entries: [{ content: await seal(key) }] }), key, FIELDS);
    // Nothing sealed, or nothing parseable: the server preflight decides.
    await assertBackupReadableWithKey(artifact({ patients: [{ id: 'plain' }] }), null, FIELDS);
    await assertBackupReadableWithKey('not json', null, FIELDS);
});

test('the client restore sends nothing when the unlocked key cannot read the backup', async t => {
    const { db, importRawDatabase } = await import('./db.ts');
    const requests: unknown[] = [];
    t.mock.method(globalThis, 'fetch', async (...args: unknown[]) => { requests.push(args); return Response.json({ success: true }); });
    const key = await generateMasterKey();
    const artifact = await artifactSealedWith(key);
    try {
        db.setKey(await generateMasterKey());
        const expectedSnapshot = 'a'.repeat(64), sourceChecksum = 'b'.repeat(64);
        const decision = { id: '12345678-1234-4123-8123-123456789012', source: artifact,
            verification: { expectedSnapshot, sourceChecksum, createdAt: null, collections: 0, records: 0, excludedRetiredPatients: 0 } };
        await assert.rejects(importRawDatabase(decision, { verifier: 'synthetic-verifier' }), /chiave diversa/);
        assert.equal(requests.length, 0);
        db.setKey(key);
        assert.deepEqual(await importRawDatabase(decision, { verifier: 'synthetic-verifier' }), { excludedRetiredPatients: 0 });
        assert.equal(requests.length, 1);
    } finally { db.setKey(null); }
});

test('the client tells a blocked restore from a failed one and verifies through the route that cannot write', async t => {
    const { BackupRestoreBlockedError, db, importRawDatabase, verifyRawDatabase } = await import('./db.ts');
    const urls: string[] = [];
    let answer = (): Response => Response.json({});
    t.mock.method(globalThis, 'fetch', async (url: unknown) => { urls.push(String(url)); return answer(); });
    const key = await generateMasterKey();
    const artifact = await artifactSealedWith(key);
    try {
        db.setKey(key);
        answer = () => Response.json({ success: false, code: 'restore_blocked', reason: 'audit', error: 'Ripristino bloccato: i dati attuali non sono stati modificati.' }, { status: 409 });
        const expectedSnapshot = 'a'.repeat(64), sourceChecksum = 'b'.repeat(64);
        const decision = { id: '12345678-1234-4123-8123-123456789012', source: artifact,
            verification: { expectedSnapshot, sourceChecksum, createdAt: null, collections: 0, records: 0, excludedRetiredPatients: 0 } };
        await assert.rejects(importRawDatabase(decision, { verifier: 'synthetic-verifier' }),
            (error: unknown) => error instanceof BackupRestoreBlockedError && error.reason === 'audit');
        answer = () => Response.json({ success: true, expectedSnapshot, sourceChecksum, createdAt: '2026-10-10T08:00:00.000Z', collections: ['patients', 'entries'], counts: { patients: 2, entries: 3 }, excludedRetiredPatients: 1 });
        assert.deepEqual(await verifyRawDatabase(artifact), { expectedSnapshot, sourceChecksum, createdAt: '2026-10-10T08:00:00.000Z', collections: 2, records: 5, excludedRetiredPatients: 1 });
        answer = () => Response.json({ success: true, receipt: { excludedRetiredPatients: 1 } });
        assert.deepEqual(await importRawDatabase(decision, { verifier: 'synthetic-verifier' }), { excludedRetiredPatients: 1 });
        assert.deepEqual(urls, ['/api/system/backup-restore', '/api/system/backup-restore/verify', '/api/system/backup-restore']);
        // A different key stops the verification before any request, as it stops the restore.
        db.setKey(await generateMasterKey());
        await assert.rejects(verifyRawDatabase(artifact), /chiave diversa/);
        assert.equal(urls.length, 3);
    } finally { db.setKey(null); }
});

test('the Web restore checks prior diary text with the same archive key before sending', async t => {
    const { db, verifyRawDatabase } = await import('./db.ts');
    let calls = 0;
    t.mock.method(globalThis, 'fetch', async () => { calls += 1; return Response.json({
        success: true, createdAt: '2026-10-10T08:00:00.000Z', collections: ['entryRevisions'], counts: { entryRevisions: 1 },
        expectedSnapshot: 'a'.repeat(64), sourceChecksum: 'b'.repeat(64),
    }); });
    const key = await generateMasterKey();
    const current = await seal(key);
    const foreign = await seal(await generateMasterKey());
    const backup = (content: string) => artifact({ entries: [{ content: current }], entryRevisions: [{ content }] });
    db.setKey(key);
    try {
        await assert.rejects(verifyRawDatabase(backup(foreign)), BackupRestoreKeyError);
        assert.equal(calls, 0);
        await verifyRawDatabase(backup(current));
        assert.equal(calls, 1);
    } finally { db.setKey(null); }
});

test('Web restore admits legacy history only with the same key and patient binding', async t => {
    const { prepareLegacyRevisionProtection } = await import('./diary-revision-envelope.ts');
    const { sealPreviousDiaryText } = await import('./diary-revision-legacy-write.ts');
    const { db, verifyRawDatabase } = await import('./db.ts');
    const key = await generateMasterKey();
    const binding = { patientId: 'synthetic-patient', entryId: 'synthetic-entry', version: 1 };
    const revision = sealPreviousDiaryText(binding, { title: 'Titolo sintetico', content: 'Nota legacy sintetica' },
        await prepareLegacyRevisionProtection(binding, key));
    const backup = (patientId = binding.patientId) => artifact({
        entries: [{ id: binding.entryId, patientId }],
        entryRevisions: [{ ...revision, version: binding.version, entryId: binding.entryId }],
    });
    let requests = 0;
    t.mock.method(globalThis, 'fetch', async () => { requests += 1; return Response.json({
        success: true, createdAt: '2026-10-10T08:00:00.000Z', collections: ['entryRevisions'], counts: { entryRevisions: 1 },
        expectedSnapshot: 'a'.repeat(64), sourceChecksum: 'b'.repeat(64),
    }); });
    try {
        db.setKey(await generateMasterKey());
        await assert.rejects(verifyRawDatabase(backup()), BackupRestoreKeyError);
        db.setKey(key);
        await assert.rejects(verifyRawDatabase(backup('synthetic-other-patient')), BackupRestoreKeyError);
        assert.equal(requests, 0);
        await verifyRawDatabase(backup());
        assert.equal(requests, 1);
    } finally { db.setKey(null); }
});

test('a scheduled restore receives its receipt when completion retires the former client authority', async t => {
    const { db, importRawDatabase, verifyRawDatabase } = await import('./db.ts');
    const { createEmptyDataset, serializeBackupRows } = await import('./backup-artifact.ts');
    const key = await generateMasterKey();
    const payload = { ...createEmptyDataset(), patients: [{ id: 'synthetic-patient', notes: await seal(key) }] };
    const file = new Blob([...serializeBackupRows(payload, new Date('2026-11-27T00:00:00Z'))]);
    const snapshot = 'a'.repeat(64), checksum = 'b'.repeat(64);
    t.mock.method(globalThis, 'fetch', async (url: string, request: RequestInit) => {
        assert.equal(request.body, file);
        if (url.endsWith('/verify')) {
            assert.ok(request.signal && !request.signal.aborted);
            return Response.json({ expectedSnapshot: snapshot, sourceChecksum: checksum });
        }
        db.setKey(null);
        request.signal?.throwIfAborted();
        return Response.json({ receipt: { excludedRetiredPatients: 1 } });
    });
    try {
        db.setKey(key);
        const verification = await verifyRawDatabase(file);
        assert.deepEqual(await importRawDatabase({ id: 'synthetic-restore', source: file, verification }, { verifier: 'synthetic-proof' }),
            { excludedRetiredPatients: 1 });
    } finally { db.setKey(null); }
});

test('Web preview checks each declared protected field in JSON and row backups', async t => {
    const { readFileSync } = await import('node:fs');
    const { BACKUP_ROWS_HEADER, BACKUP_ROWS_MANIFEST } = await import('./backup-row-layout.ts');
    const { db, verifyRawDatabase } = await import('./db.ts');
    const declared: Record<string, string[]> = JSON.parse(readFileSync(new URL('./backup-encrypted-fields.json', import.meta.url), 'utf8'));
    const key = await generateMasterKey();
    const good = await seal(key);
    const foreign = await seal(await generateMasterKey());
    let requests = 0;
    t.mock.method(globalThis, 'fetch', async () => {
        requests++;
        return Response.json({ expectedSnapshot: 'a'.repeat(64), sourceChecksum: 'b'.repeat(64) });
    });
    const warn = console.warn.bind(console);
    t.mock.method(console, 'warn', (message: unknown, ...details: unknown[]) => {
        if (message !== 'Decryption failed, returning null') warn(message, ...details);
    });
    const encodings = (collection: string, row: Record<string, string>) => [
        artifact({ [collection]: [row] }),
        new Blob([[BACKUP_ROWS_HEADER, JSON.stringify(collection) + ':[', JSON.stringify(row), ']', BACKUP_ROWS_MANIFEST + '{}}', ''].join('\n')]),
    ];
    db.setKey(key);
    try {
        for (const [table, fields] of Object.entries({ ...declared, agent_cassettes: ['wrappedPrivateKey'] })) {
            const collection = table === 'siss_handoff_events' ? 'sissHandoffs' : table.replace(/_([a-z])/gu, (_, letter: string) => letter.toUpperCase());
            const valid = Object.fromEntries(fields.map(field => [field, good]));
            const start = requests;
            for (const source of encodings(collection, valid)) await verifyRawDatabase(source);
            assert.equal(requests, start + 2, collection);
            for (const field of fields) {
                for (const source of encodings(collection, { ...valid, [field]: foreign })) {
                    await assert.rejects(verifyRawDatabase(source), { name: 'BackupRestoreKeyError' }, collection + '.' + field);
                }
                assert.equal(requests, start + 2, collection + '.' + field);
            }
        }
    } finally { db.setKey(null); }
});
