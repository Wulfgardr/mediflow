import assert from 'node:assert/strict';
import test from 'node:test';

import { validateFseDocumentPayload } from './fse-validate-document';

const vitals = 'observation-vitals-v1';

test('un documento FSE sintetico con pressione sistolica LOINC e unità UCUM è valido', async () => {
    const result = await validateFseDocumentPayload({
        profile: vitals,
        document: { codeSystem: 'LOINC', code: '8480-6', unitSystem: 'UCUM', unitCode: 'mm[Hg]', value: 128 },
    });

    assert.deepEqual(result, { status: 200, value: { ok: true, profile: vitals, errors: [], warnings: [] } });
});

test('un documento FSE sintetico con sistemi, codici e valore sbagliati non è valido e dice perché', async () => {
    const result = await validateFseDocumentPayload({
        profile: vitals,
        payload: { codeSystem: 'SNOMED-CT', code: '0000-0', unitSystem: 'UCUM', unitCode: 'mmHg', value: 'alta' },
    });

    assert.equal(result.status, 200);
    assert.equal(result.value.ok, false);
    assert.deepEqual((result.value.errors as Array<{ field: string; code: string }>).map(({ field, code }) => `${field}:${code}`),
        ['codeSystem:LOINC_REQUIRED', 'code:UNKNOWN_LOINC', 'unitCode:UNKNOWN_UCUM', 'value:NUMERIC_REQUIRED']);
});

test('senza profilo o con un profilo sconosciuto la richiesta è rifiutata', async () => {
    assert.deepEqual(await validateFseDocumentPayload({ document: {} }), { status: 400, value: { error: 'profile is required' } });
    assert.deepEqual(await validateFseDocumentPayload(null), { status: 400, value: { error: 'profile is required' } });
    assert.deepEqual(await validateFseDocumentPayload({ profile: 'referto-sconosciuto-v1', document: {} }),
        { status: 400, value: { error: 'Unsupported profile' } });
});
