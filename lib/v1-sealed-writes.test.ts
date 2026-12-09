import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';

const load = createRequire(import.meta.url);
const sealed = 'ENC:c3ludGhldGlj:c3ludGhldGlj';

test('every encrypted field rejects malformed envelopes and structured plaintext', () => {
    const { rejectUnsealedV1Write } = load('./api/v1/sealed-write.ts') as typeof import('./api/v1/sealed-write');
    const fields = load('./backup-encrypted-fields.json');
    for (const table of ['patients', 'entries', 'therapies', 'observations', 'checkups'] as const) {
        for (const field of fields[table]) {
            for (const value of ['', 'ENC:', 'ENC:bad', 'ENC:a:b:extra', [], {}, 1]) {
                assert.equal(rejectUnsealedV1Write(table, { [field]: value })?.status, 422);
            }
            assert.equal(rejectUnsealedV1Write(table, { [field]: sealed }), null);
            assert.equal(rejectUnsealedV1Write(table, { [field]: null }), null);
        }
    }
});
