import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { syntheticTaxCode } from './patient-identity.test-support.ts';

test('patient creation accepts only complete batch identities and exact readback receipts', async () => {
    const { isDossierBatchRow } = await import('./patient-document-batch-contract');
    const { parsePatientDocumentReceipt } = await import('./patient-document-create-client');
    const identity = { firstName: 'Ada', lastName: 'Sintetica', taxCode: syntheticTaxCode(), birthDate: '1980-01-01' };
    const row = { sourceName: 'fixture.pdf', sourceDigest: 'a'.repeat(64), identity };
    assert.equal(isDossierBatchRow(row), true);
    for (const invalid of [{ ...row, sourceDigest: 'a'.repeat(63) }, { ...row, sourceName: '' }, { ...row, extra: true },
        { ...row, identity: { ...identity, phone: '' } }, { ...row, identity: { ...identity, firstName: 'a'.repeat(257) } }]) {
        assert.equal(isDossierBatchRow(invalid), false);
    }
    const receipt = { outcome: 'applied', patientId: randomUUID(), attachmentId: randomUUID(), attachmentReadback: 'client-verification-required' };
    assert.deepEqual(parsePatientDocumentReceipt(receipt), receipt);
    for (const invalid of [{ ...receipt, extra: true }, { ...receipt, patientId: 'x' }, { ...receipt, attachmentReadback: 'verified' },
        { outcome: 'retired', patientId: randomUUID() }, { outcome: 'unknown', extra: true }]) {
        assert.equal(parsePatientDocumentReceipt(invalid), null);
    }
});
