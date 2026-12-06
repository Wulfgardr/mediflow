import assert from 'node:assert/strict';
import test from 'node:test';
import encryptedFields from './backup-encrypted-fields.json' with { type: 'json' };
import { dossierAcquisitionRequestSchema } from './dossier-acquisition-protocol';
import { LEGACY_LOCKED_DATA_PLACEHOLDER, LOCKED_DATA_PLACEHOLDER } from './locked-field-guard';

const sealed = 'ENC:' + 'A'.repeat(16) + ':' + 'A'.repeat(32);
const commit = (row: Record<string, unknown>) => ({ action: 'commit', patientId: 'scheda-sintetica', attachmentId: 'allegato-sintetico',
    ticket: '00000000-0000-4000-8000-000000000000', observed: [], rows: [{ action: 'create', itemId: 'voce-1', ...row }] });

test('the acquisition route accepts only sealed entry fields, so a locked placeholder never reaches the writer', () => {
    const fields = { title: sealed, content: sealed, metadata: sealed, attachments: sealed };
    assert.ok(dossierAcquisitionRequestSchema.safeParse(commit(fields)).success);
    const written = encryptedFields.entries.filter(field => field !== 'deletionReason');
    assert.deepEqual(Object.keys(fields).sort(), [...written].sort());
    for (const field of written) {
        for (const value of [LOCKED_DATA_PLACEHOLDER, LEGACY_LOCKED_DATA_PLACEHOLDER, `ENC:${LOCKED_DATA_PLACEHOLDER}`, 'testo in chiaro']) {
            assert.equal(dossierAcquisitionRequestSchema.safeParse(commit({ ...fields, [field]: value })).success, false, field);
        }
    }
    const withdraw = dossierAcquisitionRequestSchema.safeParse({ action: 'withdraw', patientId: 'scheda-sintetica', attachmentId: 'allegato-sintetico',
        deletionReason: LOCKED_DATA_PLACEHOLDER });
    assert.equal(withdraw.success, false);
});
