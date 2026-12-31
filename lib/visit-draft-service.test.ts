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

test('al limite di lunghezza la separazione dei segmenti non cancella le ultime parole', async () => {
    const transcript = 'S: ' + 'a'.repeat(11_990);
    const result = await createVisitDraft({ transcript, segments: [{ text: 'P: fine' }] }, noCatalog);
    assert.equal(result.ok, true);
    if (result.ok) assert.deepEqual(result.value.sections.plan, ['fine']);
});

test('il server ferma la seconda elaborazione prima del catalogo, anche da segmenti', async () => {
    const first = await createVisitDraft({ transcript: 'Riferisce tosse. Controllo a 48 ore.' }, noCatalog);
    assert.ok(first.ok);
    const draft = first.value.draftText;
    const amended = draft + '\nriga aggiunta\n- Zeprova 5 mg\n- Telfinto 10 mg';
    for (const body of [{ transcript: draft }, { transcript: amended }, { transcript: amended.replaceAll('\n', '\r') },
        { transcript: 'P: Controllo\nnota aggiunta' }, { transcript: 'nota aggiunta\nO: parametri' },
        { segments: amended.split('\n').map(text => ({ text })) }, { transcript: 'S: prima', segments: [{ text: 'seconda' }] },
        { segments: [{ text: amended }] }, { transcript: 'S:\nO:\nA:\nP:' }, { transcript: 'S: dati\u2028nota aggiunta' }]) {
        let calls = 0;
        const result = await createVisitDraft(body, { fetchDrugCatalogCandidates: async () => { calls++; return []; } });
        assert.deepEqual(result, { ok: false, status: 400, error: 'Draft already divided' });
        assert.equal(calls, 0);
    }
});

test('il testo libero su più righe resta nello stesso ordine senza proposte né chiamate al catalogo', async () => {
    for (const text of ['Non è\npiù in terapia con Zeprova 5 mg.', 'Nega di\nessere in terapia con Zeprova 5 mg.',
        'Non assume Zeprova\nAssume Telfinto 10 mg', 'Nega allergie\nAssume Zeprova 5 mg', 'Non\nassume Zeprova 5 mg.',
        'Nega che\nil paziente assume Zeprova 5 mg.', 'Controllo a 48 ore\nNota\nNota', 'Non è\npiù\nin terapia con Zeprova 5 mg.']) {
        for (const body of [{ transcript: text }, { segments: text.split('\n').map(line => ({ text: line })) },
            { segments: [{ text: text.replaceAll('\n', '\r\n') }] }, { transcript: text.replaceAll('\n', '\u2028') }]) {
            const result = await createVisitDraft(body, { fetchDrugCatalogCandidates: async () => assert.fail('catalogo') });
            assert.ok(result.ok);
            assert.equal(result.value.draftText, text);
            assert.deepEqual(result.value.medications, []);
            assert.deepEqual(result.value.safety.writesPerformed, []);
            assert.equal(result.value.safety.reviewRequired, true);
        }
    }
});

test('una prima elaborazione non elimina le ripetizioni e ammette le sezioni parziali senza righe libere', async () => {
    const first = await createVisitDraft({ transcript: 'Riferisce tosse. Riferisce tosse.' }, noCatalog);
    assert.ok(first.ok);
    for (const transcript of ['A -', 'A -.', 'A- ,', 'A - controllo', 'O -', 'a-']) {
        const original = await createVisitDraft({ transcript }, noCatalog);
        assert.ok(original.ok);
        assert.ok(original.value.draftText.includes(transcript));
    }
    assert.equal(first.value.draftText.match(/Riferisce tosse\./gu)?.length, 2);
    const partial = await createVisitDraft({ transcript: 'S: Nega allergie\nP: Prosegue Zeprova 5 mg' }, noCatalog);
    assert.ok(partial.ok);
    assert.deepEqual(partial.value.sections.plan, ['Prosegue Zeprova 5 mg']);
    assert.deepEqual(partial.value.medications, []);
});

test('segmenti ed eventi non validi non cancellano le parole del segmento successivo', () => {
    const body = normalizeVisitDraftRouteBody({ segments: [null, 3, {}, { text: ' ' }, { text: 'prima riga', atMs: Infinity, speaker: 7 },
        { text: 'seconda riga', speaker: 'voce', atMs: 900 }], events: [{ type: 'start', atMs: 10 },
        { type: 'stop', atMs: -1 }, { type: 'stop', atMs: NaN }, { type: 'altro', atMs: 0 }, { type: 'stop', atMs: 1_000 }] });
    assert.deepEqual(body.segments.map(s => [s.text, s.atMs, s.speaker]), [['prima riga', undefined, undefined], ['seconda riga', 900, 'voce']]);
    assert.deepEqual(body.events, [{ type: 'start', atMs: 10 }, { type: 'stop', atMs: 1_000 }]);
});
