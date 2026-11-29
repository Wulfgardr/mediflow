import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import fc from 'fast-check';
import {
    BACKUP_ARTIFACT_FORMAT,
    BackupArtifactError,
    createEmptyDataset,
    parseBackupArtifact,
    serializeBackupArtifact,
    stableStringify,
} from './backup-artifact.ts';
import { decryptData, encryptData, generateMasterKey } from './security/security.ts';

const DEFAULT_SEED = 2026112955;
const SEED = process.env.MEDIFLOW_PROPERTY_SEED === 'random'
    ? Date.now()
    : Number(process.env.MEDIFLOW_PROPERTY_SEED ?? DEFAULT_SEED);
const NUM_RUNS = Number(process.env.MEDIFLOW_PROPERTY_NUM_RUNS ?? 35);

function collectionDigest(rows: unknown[]): string {
    return crypto.createHash('sha256').update(stableStringify(rows)).digest('hex');
}

async function sealField(plaintext: string, key: CryptoKey): Promise<string> {
    const sealed = await encryptData(plaintext, key);
    return `ENC:${sealed.iv}:${sealed.data}`;
}

async function openField(ciphertext: string, key: CryptoKey): Promise<unknown> {
    const [, iv, data] = ciphertext.split(':');
    return decryptData(data, iv, key);
}

test('property (D03/D10): backup serialize and parse preserve per-table SHA-256 digests and decryptable values with synthetic key', async () => {
    const masterKey = await generateMasterKey();

    await fc.assert(
        fc.asyncProperty(
            fc.array(fc.string({ minLength: 1, maxLength: 40 }), { minLength: 1, maxLength: 4 }),
            fc.array(fc.string({ minLength: 1, maxLength: 40 }), { minLength: 1, maxLength: 4 }),
            async (patientNotes, diaryContents) => {
                const dataset = createEmptyDataset();
                const expectedNotes: string[] = [];
                for (let i = 0; i < patientNotes.length; i += 1) {
                    expectedNotes.push(patientNotes[i]);
                    dataset.patients.push({
                        id: `patient-synth-${i}`,
                        firstName: `Nome${i}`,
                        lastName: `Cognome${i}`,
                        taxCode: `DEMOCASE000000${i}X`,
                        notes: await sealField(patientNotes[i], masterKey),
                        createdAt: '2026-01-10T10:00:00.000Z',
                        updatedAt: '2026-01-10T10:00:00.000Z',
                    });
                }
                const expectedDiary: string[] = [];
                for (let i = 0; i < diaryContents.length; i += 1) {
                    expectedDiary.push(diaryContents[i]);
                    dataset.entries.push({
                        id: `entry-synth-${i}`,
                        patientId: 'patient-synth-0',
                        type: 'visit',
                        date: '2026-02-10T10:00:00.000Z',
                        content: await sealField(diaryContents[i], masterKey),
                        createdAt: '2026-02-10T10:00:00.000Z',
                    });
                }

                const beforeDigests = {
                    patients: collectionDigest(dataset.patients),
                    entries: collectionDigest(dataset.entries),
                };

                const serialized = await serializeBackupArtifact(dataset, new Date('2026-03-01T12:00:00.000Z'));
                const parsed = await parseBackupArtifact(JSON.parse(serialized));

                assert.equal(collectionDigest(parsed.payload.patients), beforeDigests.patients);
                assert.equal(collectionDigest(parsed.payload.entries), beforeDigests.entries);

                const decryptedNotes = await Promise.all(
                    parsed.payload.patients.map((row) => openField(String(row.notes), masterKey)),
                );
                const decryptedDiary = await Promise.all(
                    parsed.payload.entries.map((row) => openField(String(row.content), masterKey)),
                );
                assert.deepEqual(decryptedNotes, expectedNotes);
                assert.deepEqual(decryptedDiary, expectedDiary);
            },
        ),
        { seed: SEED, numRuns: NUM_RUNS, interruptAfterTimeLimit: 10000 },
    );
});

test('property: parseBackupArtifact rejects non-plain-object roots', async () => {
    const validSerialized = await serializeBackupArtifact(createEmptyDataset(), new Date('2026-03-01T12:00:00.000Z'));
    const validRoot = JSON.parse(validSerialized) as Record<string, unknown>;

    await fc.assert(
        fc.asyncProperty(
            fc.constantFrom('inherited', 'accessor', 'nonEnumerable', 'symbol', 'thenable', 'nullProto'),
            async (kind) => {
                let root: Record<string, unknown>;
                if (kind === 'inherited') {
                    root = Object.create({ format: BACKUP_ARTIFACT_FORMAT });
                    const { format: _f, ...rest } = validRoot;
                    Object.assign(root, rest);
                } else if (kind === 'accessor') {
                    root = { ...validRoot };
                    Object.defineProperty(root, 'format', { enumerable: true, get: () => BACKUP_ARTIFACT_FORMAT });
                } else if (kind === 'nonEnumerable') {
                    root = { ...validRoot };
                    Object.defineProperty(root, 'format', { enumerable: false, value: BACKUP_ARTIFACT_FORMAT });
                } else if (kind === 'symbol') {
                    root = { ...validRoot, [Symbol('unexpected')]: true };
                } else if (kind === 'thenable') {
                    root = { ...validRoot, then: () => undefined };
                } else {
                    root = Object.assign(Object.create(null), validRoot);
                }
                await assert.rejects(() => parseBackupArtifact(root), BackupArtifactError);
            },
        ),
        { seed: SEED + 1, numRuns: 18, interruptAfterTimeLimit: 5000 },
    );
});

test('property: backup artifact rejects partial attachment currentness tuples', async () => {
    const partialTupleArb: fc.Arbitrary<Record<string, unknown>> = fc.constantFrom(
        { documentSourceRef: 'a'.repeat(64) },
        { documentRevision: 1 },
        { documentFreshnessEpoch: 1 },
        { documentSourceRef: 'a'.repeat(64), documentRevision: 1 },
        { documentSourceRef: 'not-a-sha256', documentRevision: 1, documentFreshnessEpoch: 1 },
    );

    await fc.assert(
        fc.asyncProperty(partialTupleArb, async (partialTuple) => {
            const dataset = createEmptyDataset();
            dataset.patients.push({
                id: 'patient-synth-0',
                firstName: 'Nome',
                lastName: 'Sintetico',
                taxCode: 'DEMO000000000016',
                createdAt: '2026-01-10T10:00:00.000Z',
                updatedAt: '2026-01-10T10:00:00.000Z',
            });
            dataset.attachments.push({
                id: 'att-synth-1',
                patientId: 'patient-synth-0',
                name: 'referto.pdf',
                type: 'application/pdf',
                size: 128,
                path: 'att-synth-1.pdf',
                createdAt: '2026-01-10T10:00:00.000Z',
                ...partialTuple,
            });
            await assert.rejects(
                async () => parseBackupArtifact(JSON.parse(await serializeBackupArtifact(dataset, new Date('2026-03-01T12:00:00.000Z')))),
                BackupArtifactError,
            );
        }),
        { seed: SEED + 2, numRuns: 20, interruptAfterTimeLimit: 5000 },
    );
});

test('property: backup artifact rejects patients with unknown ambulatory memberships or invalid membership timestamps', async () => {
    const badMembershipArb: fc.Arbitrary<Record<string, unknown>> = fc.constantFrom(
        { ambulatoryId: 'amb-missing', assignedAt: '2026-01-10T10:00:00.000Z' },
        { ambulatoryId: 'amb-synth-1', assignedAt: 'not-a-valid-date' },
    );

    await fc.assert(
        fc.asyncProperty(badMembershipArb, async (membership) => {
            const dataset = createEmptyDataset();
            dataset.ambulatories.push({
                id: 'amb-synth-1',
                name: 'Ambulatorio Sintetico',
                createdAt: '2026-01-01T00:00:00.000Z',
            });
            dataset.patients.push({
                id: 'patient-synth-0',
                firstName: 'Nome',
                lastName: 'Sintetico',
                taxCode: 'DEMO000000000016',
                assignedAmbulatoryMemberships: [membership],
                createdAt: '2026-01-10T10:00:00.000Z',
                updatedAt: '2026-01-10T10:00:00.000Z',
            });
            await assert.rejects(
                async () => parseBackupArtifact(JSON.parse(await serializeBackupArtifact(dataset, new Date('2026-03-01T12:00:00.000Z')))),
                BackupArtifactError,
            );
        }),
        { seed: SEED + 3, numRuns: 12, interruptAfterTimeLimit: 5000 },
    );
});
