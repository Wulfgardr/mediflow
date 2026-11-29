import assert from 'node:assert/strict';
import test from 'node:test';
import fc from 'fast-check';
import { assertBackupReadableWithKey, BackupRestoreKeyError } from './backup-restore-key-check.ts';
import { encryptData, generateMasterKey } from './security/security.ts';

const FIELDS = {
    entries: ['content'],
    patients: ['notes'],
    siss_handoff_events: ['reason'],
};

const DEFAULT_SEED = 2026112903;
const SEED = process.env.MEDIFLOW_PROPERTY_SEED === 'random'
    ? Date.now()
    : Number(process.env.MEDIFLOW_PROPERTY_SEED ?? DEFAULT_SEED);
const NUM_RUNS = Number(process.env.MEDIFLOW_PROPERTY_NUM_RUNS ?? 40);

async function seal(plaintext: string, key: CryptoKey): Promise<string> {
    const sealed = await encryptData(plaintext, key);
    return `ENC:${sealed.iv}:${sealed.data}`;
}

test('property: defensive denial when any sealed contract field uses a different key after valid records', async () => {
    const unlockedKey = await generateMasterKey();
    const foreignKey = await generateMasterKey();

    await fc.assert(
        fc.asyncProperty(
            fc.array(fc.string({ minLength: 1, maxLength: 40 }), { minLength: 1, maxLength: 4 }),
            fc.constantFrom('entries', 'patients', 'sissHandoffs'),
            fc.string({ minLength: 1, maxLength: 40 }),
            async (validTexts, targetCollection, foreignText) => {
                const validEntries = await Promise.all(
                    validTexts.map(async (text, idx) => ({
                        id: `entry-valid-${idx}`,
                        content: await seal(text, unlockedKey),
                    })),
                );
                const foreignCipher = await seal(foreignText, foreignKey);
                const payload: Record<string, unknown> = {
                    entries: [...validEntries],
                    patients: [],
                    sissHandoffs: [],
                };
                if (targetCollection === 'entries') {
                    (payload.entries as Array<Record<string, unknown>>).push({
                        id: 'entry-foreign',
                        content: foreignCipher,
                    });
                } else if (targetCollection === 'patients') {
                    (payload.patients as Array<Record<string, unknown>>).push({
                        id: 'patient-foreign',
                        notes: foreignCipher,
                    });
                } else {
                    (payload.sissHandoffs as Array<Record<string, unknown>>).push({
                        id: 'handoff-foreign',
                        reason: foreignCipher,
                    });
                }
                const artifactJson = JSON.stringify({ payload });
                await assert.rejects(
                    assertBackupReadableWithKey(artifactJson, unlockedKey, FIELDS),
                    BackupRestoreKeyError,
                );
            },
        ),
        { seed: SEED, numRuns: NUM_RUNS, interruptAfterTimeLimit: 10000 },
    );
});

test('property: ordinary restore admits archives with literal ENC-prefixed plaintext outside encrypted contract', async () => {
    const unlockedKey = await generateMasterKey();

    await fc.assert(
        fc.asyncProperty(
            fc.array(fc.string({ minLength: 0, maxLength: 30 }), { minLength: 1, maxLength: 4 }),
            fc.array(fc.string({ minLength: 1, maxLength: 30 }), { minLength: 1, maxLength: 3 }),
            async (plainLabels, sealedNotes) => {
                const entries = await Promise.all(
                    sealedNotes.map(async (text, idx) => ({
                        id: `entry-${idx}`,
                        content: await seal(text, unlockedKey),
                    })),
                );
                const ambulatories = plainLabels.map((label, idx) => ({
                    id: `amb-${idx}`,
                    description: `ENC:${label}`,
                }));
                const artifactJson = JSON.stringify({
                    payload: {
                        ambulatories,
                        entries,
                    },
                });
                await assertBackupReadableWithKey(artifactJson, unlockedKey, FIELDS);
            },
        ),
        { seed: SEED + 1, numRuns: NUM_RUNS, interruptAfterTimeLimit: 10000 },
    );
});
