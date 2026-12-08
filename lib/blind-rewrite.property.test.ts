import assert from 'node:assert/strict';
import test from 'node:test';
import fc from 'fast-check';
import encryptedFields from './backup-encrypted-fields.json' with { type: 'json' };
import { createDossierPorts } from './document-dossier-ports.ts';
import { DossierListUnreadable, DossierVersionConflict, DossierWriteRejected } from './document-dossier-session.ts';
import { db } from './db.ts';
import { LEGACY_LOCKED_DATA_PLACEHOLDER, LOCKED_DATA_PLACEHOLDER } from './locked-field-guard.ts';
import { LOCKED_FIELD_PLACEHOLDER_REJECTED, rejectLockedFieldWrite } from './locked-field-write-admission.ts';

const DEFAULT_SEED = 2026120801;
const SEED = process.env.MEDIFLOW_PROPERTY_SEED === 'random'
    ? Date.now()
    : Number(process.env.MEDIFLOW_PROPERTY_SEED ?? DEFAULT_SEED);
const NUM_RUNS = Number(process.env.MEDIFLOW_PROPERTY_NUM_RUNS ?? 100);
const RUN = { seed: SEED, numRuns: NUM_RUNS, interruptAfterTimeLimit: 5000 };

type Stored = Record<string, unknown>;

async function withPatientStore<T>(stored: Stored | undefined, run: (writes: Stored[]) => Promise<T>) {
    const writes: Stored[] = [];
    const original = { get: db.patients.get, update: db.patients.update };
    db.patients.get = (async () => structuredClone(stored)) as unknown as typeof db.patients.get;
    db.patients.update = (async (_id: string, change: Stored) => { writes.push(structuredClone(change)); return 1; }) as unknown as typeof db.patients.update;
    try {
        return await run(writes);
    } finally {
        db.patients.get = original.get;
        db.patients.update = original.update;
    }
}

const leafArb = fc.oneof(fc.string({ maxLength: 12 }), fc.integer(), fc.boolean(), fc.constant(null));
const recordArb = fc.dictionary(fc.constantFrom('code', 'description', 'system', 'date', 'note', 'extra'), leafArb, { maxKeys: 4, noNullPrototype: true });
const storedItemArb = fc.oneof(fc.string({ maxLength: 8 }), recordArb);
const readableListArb = fc.array(storedItemArb, { maxLength: 6 });
const unreadableListArb: fc.Arbitrary<unknown> = fc.oneof(
    fc.constantFrom(LOCKED_DATA_PLACEHOLDER, LEGACY_LOCKED_DATA_PLACEHOLDER, 'ENC:c2ludGV0aWNv', 'ENC2:c2ludGV0aWNv', ''),
    fc.string({ maxLength: 12 }),
    fc.integer(),
    fc.boolean(),
    recordArb,
);
const codeArb = fc.oneof(
    fc.record({
        diagnosis: fc.record({
            code: fc.constantFrom('E11.9', 'I10', 'BA00'),
            description: fc.constantFrom('Diagnosi sintetica', 'Altra diagnosi sintetica'),
            system: fc.constantFrom('ICD-10', 'ICD-11'),
            date: fc.constantFrom('2026-01-07', '2025-12-31'),
        }),
    }),
    fc.record({ exemption: fc.constantFrom('013', '048', '0A31') }),
);
const versionArb = fc.integer({ min: 1, max: 50 });

function targetField(code: object) {
    return 'diagnosis' in code ? 'diagnoses' : 'exemptions';
}

test('property (K3): appending a code keeps every stored item of a readable list and writes only that list and the version', async () => {
    await fc.assert(fc.asyncProperty(readableListArb, readableListArb, codeArb, versionArb, async (diagnoses, exemptions, code, version) => {
        const stored = { id: 'p-sintetico', version, diagnoses, exemptions, notes: 'Nota sintetica' };
        const field = targetField(code);
        await withPatientStore(stored, async (writes) => {
            await createDossierPorts().appendPatientCode('p-sintetico', version, code);
            assert.equal(writes.length, 1);
            const [write] = writes;
            assert.deepEqual(Object.keys(write).sort(), [field, 'version'].sort());
            assert.equal(write.version, version);
            const before = stored[field];
            const after = write[field] as unknown[];
            assert.equal(after.length, before.length + 1);
            assert.deepEqual(after.slice(0, before.length), before);
        });
    }), RUN);
});

test('property (K3): a list the session cannot read is never rewritten, whatever the other list holds', async () => {
    await fc.assert(fc.asyncProperty(unreadableListArb, readableListArb, codeArb, versionArb, fc.boolean(), async (unreadable, readable, code, version, swap) => {
        const field = targetField(code);
        const other = field === 'diagnoses' ? 'exemptions' : 'diagnoses';
        const stored = { id: 'p-sintetico', version, [field]: unreadable, [other]: swap ? readable : undefined };
        await withPatientStore(stored, async (writes) => {
            await assert.rejects(createDossierPorts().appendPatientCode('p-sintetico', version, code), DossierListUnreadable);
            assert.deepEqual(writes, []);
        });
    }), RUN);
});

test('property (K2): a stale version or a removed record leaves the store untouched', async () => {
    const staleArb = fc.tuple(versionArb, versionArb).filter(([stored, requested]) => stored !== requested);
    await fc.assert(fc.asyncProperty(staleArb, readableListArb, codeArb, fc.constantFrom('stale', 'deleted', 'missing'), async ([storedVersion, requested], list, code, shape) => {
        const stored = shape === 'missing' ? undefined : {
            id: 'p-sintetico',
            version: shape === 'deleted' ? requested : storedVersion,
            diagnoses: list,
            exemptions: list,
            deletedAt: shape === 'deleted' ? '2026-01-01T00:00:00.000Z' : null,
        };
        await withPatientStore(stored, async (writes) => {
            await assert.rejects(
                createDossierPorts().appendPatientCode('p-sintetico', requested, code),
                shape === 'stale' ? DossierVersionConflict : DossierWriteRejected,
            );
            assert.deepEqual(writes, []);
        });
    }), RUN);
});

const tableArb = fc.constantFrom(...(Object.keys(encryptedFields) as Array<keyof typeof encryptedFields>));
const paddingArb = fc.constantFrom('', ' ', '\n', '\t ', '  ');
const placeholderArb = fc.tuple(fc.constantFrom(LOCKED_DATA_PLACEHOLDER, LEGACY_LOCKED_DATA_PLACEHOLDER), paddingArb, paddingArb)
    .map(([placeholder, before, after]) => `${before}${placeholder}${after}`);
const isPlaceholder = (value: unknown) => typeof value === 'string'
    && (value.trim() === LOCKED_DATA_PLACEHOLDER || value.trim() === LEGACY_LOCKED_DATA_PLACEHOLDER);
const plainValueArb = fc.oneof(fc.string({ maxLength: 16 }), fc.integer(), fc.constant(null), fc.constant(undefined));

test('property (K3): a write carrying the unreadable placeholder in any encrypted field is refused and names that field', () => {
    fc.assert(fc.property(
        tableArb.chain((table) => fc.tuple(
            fc.constant(table),
            fc.dictionary(fc.constantFrom(...encryptedFields[table]), plainValueArb, { maxKeys: encryptedFields[table].length, noNullPrototype: true }),
            fc.constantFrom(...encryptedFields[table]),
            placeholderArb,
        )),
        ([table, values, locked, placeholder]) => {
            const clean = Object.fromEntries(Object.entries(values).filter(([, value]) => !isPlaceholder(value)));
            assert.equal(rejectLockedFieldWrite(table, clean), null);
            const refused = rejectLockedFieldWrite(table, { ...clean, [locked]: placeholder });
            assert.ok(refused);
            assert.equal(refused.status, 400);
            assert.equal(refused.value.code, LOCKED_FIELD_PLACEHOLDER_REJECTED);
            assert.equal(refused.value.field, locked);
        },
    ), RUN);
});
