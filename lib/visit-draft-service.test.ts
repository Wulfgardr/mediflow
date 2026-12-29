import assert from 'node:assert/strict';
import test from 'node:test';

import {
    createVisitDraft,
    normalizeVisitDraftRouteBody,
} from './visit-draft-service.ts';
import { buildVisitTranscriptDraft } from './visit-transcript-draft.ts';

const noCatalog = { fetchDrugCatalogCandidates: async () => [] };

test('createVisitDraft preserves the extracted web route normalization and response contract', async () => {
    const body = {
        patientId: 'ignored-web-only-patient-id',
        transcript: ' S: tosse persistente\nP: continuare terapia ',
        segments: [{ text: ' O: SpO2 97% ', speaker: 'medico', atMs: 1200 }, { text: '' }],
        events: [{ type: 'start', atMs: 0 }, { type: 'stop', atMs: 1600 }],
    };
    const normalized = normalizeVisitDraftRouteBody(body);
    const result = await createVisitDraft(body, noCatalog);

    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.deepEqual(result.value, buildVisitTranscriptDraft({ ...normalized, drugCatalog: [] }));
    assert.equal(result.value.safety.reviewRequired, true);
    assert.equal(result.value.safety.rawAudioPersisted, false);
    assert.deepEqual(result.value.safety.writesPerformed, []);
});

test('createVisitDraft applies the shared 400 and 413 transcript limits without persistence', async () => {
    let catalogCalls = 0;
    const deps = { fetchDrugCatalogCandidates: async () => { catalogCalls += 1; return []; } };

    const empty = await createVisitDraft({}, deps);
    assert.deepEqual(empty, { ok: false, status: 400, error: 'Transcript required' });

    const tooLong = await createVisitDraft({ transcript: 'x'.repeat(12_001) }, deps);
    assert.deepEqual(tooLong, { ok: false, status: 413, error: 'Transcript too long' });
    assert.equal(catalogCalls, 0);
});

test('la visita dettata rende riconoscibile la sospensione anche nella risposta del servizio', async () => {
    const segments = [{ text: 'Interrompe Zeprova 10 mg e inizia Telfinto 20 mg.' }];
    const draft = await createVisitDraft({ segments }, noCatalog);
    assert.ok(draft.ok);
    assert.deepEqual(draft.value.medications.map(m => [m.drugQuery, m.therapyState, m.canApply]), [
        ['Zeprova', 'inactive', false], ['Telfinto', 'active', false],
    ]);
    assert.deepEqual(draft.value.safety.writesPerformed, []);
});

test('la bozza usa il prodotto con la dose dettata e ignora la confezione più forte', async () => {
    const result = await createVisitDraft({ transcript: 'Assume Zeprova 0,25 mg.' }, {
        fetchDrugCatalogCandidates: async terms => {
            assert.ok(terms.some(term => /zeprova/iu.test(term)));
            return [{ aic: '000000011', name: 'Zeprova 25 mg' }, { aic: '000000012', name: 'Zeprova 0,25 mg' }];
        },
    });
    assert.ok(result.ok);
    assert.equal(result.value.medications[0]?.match?.aic, '000000012');
    assert.deepEqual(result.value.safety.writesPerformed, []);
});
