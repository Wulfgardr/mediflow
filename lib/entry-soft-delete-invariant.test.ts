import test from 'node:test';
import assert from 'node:assert/strict';
import { prepareEntryUpdate } from './entry-write-input.ts';

for (const surface of ['web', 'network'] as const) {
    test(`PUT ${surface}: eliminare una voce senza motivo è rifiutato come nella DELETE`, () => {
        const prepared = prepareEntryUpdate({ version: 1, deletedAt: '2026-11-01T10:00:00.000Z' }, surface);
        if (prepared.ok) {
            assert.equal(typeof prepared.values.deletionReason, 'string', `deletedAt senza motivo accettato: ${JSON.stringify(prepared.values)}`);
            assert.ok((prepared.values.deletionReason as string).trim().length > 0);
        }
    });

    test(`PUT ${surface}: ripristinare una voce azzera anche il motivo dell'eliminazione`, () => {
        const prepared = prepareEntryUpdate({ version: 2, deletedAt: null }, surface);
        assert.ok(prepared.ok, JSON.stringify(prepared));
        assert.equal(prepared.values.deletedAt, null);
        assert.equal(prepared.values.deletionReason, null, 'una voce attiva non conserva il motivo della vecchia eliminazione');
    });
}

for (const surface of ['web', 'network'] as const) {
    test(`PUT ${surface}: eliminare con un motivo resta permesso, senza motivo è un 400`, () => {
        const refused = prepareEntryUpdate({ version: 1, deletedAt: '2026-11-01T10:00:00.000Z', deletionReason: '  ' }, surface);
        assert.deepEqual(refused, { ok: false, error: 'Invalid deletionReason', status: 400 });
        const prepared = prepareEntryUpdate({ version: 1, deletedAt: '2026-11-01T10:00:00.000Z', deletionReason: 'ENC:synthetic:reason' }, surface);
        assert.ok(prepared.ok, JSON.stringify(prepared));
        assert.equal(prepared.values.deletionReason, 'ENC:synthetic:reason');
        assert.deepEqual(prepared.changedFields.filter((name) => name !== 'updatedAt'), ['deletedAt', 'deletionReason']);
    });
}
