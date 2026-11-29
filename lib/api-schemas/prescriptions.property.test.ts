import assert from 'node:assert/strict';
import test from 'node:test';
import fc from 'fast-check';
import {
    prostheticPrescriptionCreateSchema,
    servicePrescriptionCreateSchema,
    servicePrescriptionItemCreateSchema,
    servicePrescriptionItemUpdateSchema,
} from './prescriptions.ts';
import { readBoundedJsonBody, utf8ByteLength } from '../bounded-request-body.ts';

const DEFAULT_SEED = 2026112931;
const SEED = process.env.MEDIFLOW_PROPERTY_SEED === 'random'
    ? Date.now()
    : Number(process.env.MEDIFLOW_PROPERTY_SEED ?? DEFAULT_SEED);
const NUM_RUNS = Number(process.env.MEDIFLOW_PROPERTY_NUM_RUNS ?? 120);

const BASE_PAYLOAD = {
    patientId: 'synthetic-patient',
    prescriptionId: 'synthetic-parent',
    prescribedAt: '2026-01-15',
    description: 'Descrizione sintetica',
    serviceName: 'Prestazione sintetica',
};

const invalidIdArb: fc.Arbitrary<unknown> = fc.oneof(
    fc.constant(''),
    fc.integer({ min: 1, max: 6 }).map((n) => ' '.repeat(n)),
    fc.constant(null),
    fc.integer({ min: -100, max: 100 }),
    fc.boolean(),
    fc.constant([]),
    fc.constant({}),
);

const validOpaqueIdArb = fc
    .string({ minLength: 1, maxLength: 32 })
    .filter((value) => value.trim().length > 0);

const invalidOrdinalArb: fc.Arbitrary<unknown> = fc.oneof(
    fc.double({ min: 0.01, max: 50, noNaN: true, noDefaultInfinity: true }).filter((n) => !Number.isInteger(n)),
    fc.integer({ min: 1, max: 99 }).map((n) => `${n}.5`),
    fc.integer({ min: 1, max: 99 }).map((n) => `${n}px`),
    fc.constantFrom('', '  ', null, true, false, {}, [], '9007199254740992', Number.MAX_SAFE_INTEGER + 1),
);

test('property: prescription create schemas reject empty or non-string supplied IDs and preserve opaque IDs', () => {
    const schemas = [
        prostheticPrescriptionCreateSchema,
        servicePrescriptionCreateSchema,
        servicePrescriptionItemCreateSchema,
    ];
    fc.assert(
        fc.property(invalidIdArb, validOpaqueIdArb, (badId, goodId) => {
            for (const schema of schemas) {
                assert.equal(schema.safeParse({ ...BASE_PAYLOAD, id: badId }).success, false);
                assert.equal(schema.safeParse({ ...BASE_PAYLOAD, id: goodId }).success, true);
            }
        }),
        { seed: SEED, numRuns: NUM_RUNS, interruptAfterTimeLimit: 5000 },
    );
});

test('property: service prescription item schemas accept only exact safe integer ordinals without truncating fractions or prefixes', () => {
    fc.assert(
        fc.property(
            invalidOrdinalArb,
            fc.integer({ min: 1, max: 500 }),
            (badOrdinal, goodOrdinal) => {
                assert.equal(
                    servicePrescriptionItemCreateSchema.safeParse({ ...BASE_PAYLOAD, ordinal: badOrdinal }).success,
                    false,
                );
                assert.equal(
                    servicePrescriptionItemUpdateSchema.safeParse({ version: 1, ordinal: badOrdinal }).success,
                    false,
                );
                assert.equal(
                    servicePrescriptionItemCreateSchema.safeParse({ ...BASE_PAYLOAD, ordinal: goodOrdinal }).success,
                    true,
                );
                assert.equal(
                    servicePrescriptionItemCreateSchema.safeParse({ ...BASE_PAYLOAD, ordinal: ` ${goodOrdinal} ` }).success,
                    true,
                );
                assert.equal(
                    servicePrescriptionItemUpdateSchema.safeParse({ version: 1, ordinal: goodOrdinal }).success,
                    true,
                );
            },
        ),
        { seed: SEED + 1, numRuns: NUM_RUNS, interruptAfterTimeLimit: 5000 },
    );
});

test('property: readBoundedJsonBody enforces exact UTF-8 byte limits without accepting oversized payloads', async () => {
    await fc.assert(
        fc.asyncProperty(
            fc.string({ minLength: 0, maxLength: 64 }),
            fc.integer({ min: 16, max: 96 }),
            async (text, maxBytes) => {
                const bodyText = JSON.stringify({ note: text });
                const actualBytes = utf8ByteLength(bodyText);
                const request = new Request('http://127.0.0.1/api/synthetic', {
                    method: 'POST',
                    headers: { 'content-type': 'application/json' },
                    body: bodyText,
                });
                const result = await readBoundedJsonBody(request, maxBytes);
                if (actualBytes > maxBytes) {
                    assert.equal(result.ok, false);
                    if (!result.ok) assert.equal(result.status, 413);
                } else {
                    assert.equal(result.ok, true);
                    if (result.ok) {
                        assert.equal(result.byteLength, actualBytes);
                        assert.deepEqual(result.value, { note: text });
                    }
                }
            },
        ),
        { seed: SEED + 2, numRuns: 80, interruptAfterTimeLimit: 5000 },
    );
});

test('property: readBoundedJsonBody handles empty-object mode and aborted signals', async () => {
    await fc.assert(
        fc.asyncProperty(
            fc.string({ minLength: 1, maxLength: 16 }).filter((s) => /^[a-z][a-z0-9_]*$/u.test(s)),
            async (key) => {
                const emptyDelete = new Request('http://127.0.0.1/api/synthetic', { method: 'DELETE' });
                const allowed = await readBoundedJsonBody(emptyDelete, 64, 'strict', undefined, 'empty-object');
                assert.equal(allowed.ok, true);
                if (allowed.ok) assert.deepEqual(allowed.value, {});

                const controller = new AbortController();
                controller.abort();
                const req = new Request('http://127.0.0.1/api/synthetic', {
                    method: 'POST',
                    body: JSON.stringify({ [key]: 1 }),
                });
                const aborted = await readBoundedJsonBody(req, 64, 'strict', {
                    signal: controller.signal,
                    deadline: performance.now() + 5000,
                });
                assert.equal(aborted.ok, false);
            },
        ),
        { seed: SEED + 3, numRuns: 40, interruptAfterTimeLimit: 5000 },
    );
});

test('property: parseStrictJson rejects duplicate keys when exported', async (t) => {
    const mod = (await import('../bounded-request-body.ts')) as {
        parseStrictJson?: (raw: string) => unknown;
    };
    if (typeof mod.parseStrictJson !== 'function') {
        t.skip('parseStrictJson not exported in this historical revision');
        return;
    }
    const strictParse = mod.parseStrictJson;
    fc.assert(
        fc.property(
            fc.string({ minLength: 1, maxLength: 16 }).filter((s) => /^[a-z][a-z0-9_]*$/u.test(s)),
            (key) => {
                assert.throws(() => strictParse(`{"${key}":1,"${key}":2}`), SyntaxError);
            },
        ),
        { seed: SEED + 4, numRuns: 40, interruptAfterTimeLimit: 5000 },
    );
});
