import assert from 'node:assert/strict';
import test from 'node:test';
import { countIcd11WithoutReferences } from './icd11-reference-count';

test('counts individual ICD-11 diagnoses only when both catalog identifiers are absent', () => {
    const diagnosis = { system: 'ICD-11', code: 'AA00' };
    const catalog = { canonicalUri: 'urn:synthetic:AA00', reference: { releaseId: '2022-01' } };
    const rows = [diagnosis, diagnosis, { ...diagnosis, canonicalUri: '  ', reference: { releaseId: '' } },
        { ...diagnosis, ...catalog }, { ...diagnosis, canonicalUri: catalog.canonicalUri },
        { ...diagnosis, reference: catalog.reference }, { ...diagnosis, system: 'ICD-9' }, { ...diagnosis, system: 'ICD-10' }];
    assert.equal(countIcd11WithoutReferences(rows), 3);
    assert.equal(countIcd11WithoutReferences(JSON.stringify(rows)), 3);
    assert.equal(countIcd11WithoutReferences([]), 0);
});

test('rejects unreadable lists without including their contents in the error', () => {
    for (const invalid of [null, '{}', 'synthetic marker', [null], [{ code: 'AA00' }]]) {
        assert.throws(() => countIcd11WithoutReferences(invalid), /illeggibile\./);
    }
});
