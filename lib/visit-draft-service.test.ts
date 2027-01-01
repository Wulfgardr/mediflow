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
        { segments: [{ text: amended }] }, { transcript: 'S:\nO:\nA:\nP:' }, { transcript: 'S: dati\u2028nota aggiunta' },
        { transcript: draft.replaceAll('\n', '\v') }, { transcript: draft.replaceAll('\n', '\f') },
        ...[1, 2, 3].map(count => ({ transcript: draft.split('\n\n').slice(0, count + 1).join('\n\n') }))]) {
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
            { segments: [{ text: text.replaceAll('\n', '\r\n') }] }, { transcript: text.replaceAll('\n', '\u2028') },
            { transcript: text.replaceAll('\n', '\v') }, { transcript: text.replaceAll('\n', '\f') }]) {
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

test('la bozza ricomposta su una riga e i segnaposto isolati non diventano contenuto clinico', async () => {
    const first = await createVisitDraft({ transcript: 'Tosse. PA normale. Quadro stabile. Controllo domani.' }, noCatalog);
    assert.ok(first.ok);
    const empty = buildVisitTranscriptDraft({}).draftText.split('\n\n');
    for (const transcript of [first.value.draftText.replaceAll('\n', ' '), first.value.draftText.replace('\n\n', '\t'),
        'S: tosse ' + empty[1], ...empty.flatMap(line => [line.slice(3), line.toLowerCase() + '.', line.replace(': ', ' :')])]) {
        const result = await createVisitDraft({ transcript }, { fetchDrugCatalogCandidates: async () => assert.fail('catalogo') });
        assert.deepEqual(result, { ok: false, status: 400, error: 'Draft already divided' });
    }
    for (const transcript of ['S: controllo della vitamina A: normale.\n\nO: parametri normali\n\nP: controllo domani.',
        'S: gruppo O: confermato.', 'Parla con il dott. A: nessuna novità.',
        'Da completare con esame obiettivo e parametri ematici.', 'P: piano da definire con la famiglia.']) {
        const result = await createVisitDraft({ transcript }, noCatalog);
        assert.ok(result.ok);
        assert.ok(transcript.split('\n\n').every(line => result.value.draftText.includes(line)));
    }
});

test('un’altra possibile intestazione sulla stessa riga conserva le parole e ferma le proposte di farmaci', async () => {
    for (const prefix of ['S: nota O:', 'O: nota A:', 'A: nota P:', 'S: gruppo O:', 'S: controllo della vitamina A:']) {
        const transcript = `${prefix} Assume Zeprova 5 mg.`;
        const result = await createVisitDraft({ transcript }, { fetchDrugCatalogCandidates: async () => assert.fail('catalogo') });
        assert.ok(result.ok);
        assert.equal(result.value.draftText, transcript);
        assert.deepEqual(result.value.medications, []);
        assert.deepEqual(result.value.safety.writesPerformed, []);
        assert.equal(result.value.safety.reviewRequired, true);
    }
});

test('la bozza ricomposta e il testo su più righe non generano proposte nemmeno nel costruttore locale', () => {
    for (const separator of [' ', '\t', '\v', '\u0085', '\u2028', '\n']) {
        const transcript = ['S: sintomo.', 'O: esame.', 'A: valutazione.', 'P: Assume Zeprova 5 mg.'].join(separator);
        const result = buildVisitTranscriptDraft({ transcript });
        assert.deepEqual(result.medications, []);
        assert.deepEqual(Object.values(result.sections).flat(), []);
        assert.deepEqual(result.safety.writesPerformed, []);
    }
});

test('la normalizzazione evita conversioni implicite e conserva i segmenti validi in ordine', () => {
    const body = normalizeVisitDraftRouteBody({ patientId: 7, transcript: [], events: 'stop',
        segments: [{ text: 'primo' }, {}, { text: false }, { text: 'ultimo' }] });
    assert.deepEqual(body, { patientId: undefined, transcript: '', events: [], segments: [{ text: 'primo' }, { text: 'ultimo' }] });
    assert.deepEqual(normalizeVisitDraftRouteBody({ patientId: ' a ', transcript: ' nota ', events: {}, segments: false }),
        { patientId: 'a', transcript: 'nota', segments: [], events: [] });
});

test('due righe con lo stesso titolo restano distinte nella bozza', async () => {
    const result = await createVisitDraft({ transcript: 'P: Non assume Zeprova\nP: 5 mg di Telfinto' }, noCatalog);
    assert.ok(result.ok);
    assert.ok(result.value.draftText.endsWith('P: Non assume Zeprova\n5 mg di Telfinto'));
    assert.deepEqual(await createVisitDraft({ transcript: result.value.draftText }, noCatalog), { ok: false, status: 400, error: 'Draft already divided' });
});

test('una bozza completa resta già divisa anche dopo altre parole sulla stessa riga', async () => {
    const result = await createVisitDraft({ transcript: 'Visita di oggi. S: tosse. O: addome trattabile. A: quadro stabile. P: Assume Zeprova 5 mg.' },
        { fetchDrugCatalogCandidates: async () => assert.fail('catalogo') });
    assert.deepEqual(result, { ok: false, status: 400, error: 'Draft already divided' });
});

test('un titolo interno al dettato conserva le parole e sospende le proposte di farmaci', async () => {
    for (const transcript of ['Tosse. O: Assume Zeprova 5 mg.', 'Riferisce tosse. P: controllo pressione tra 7 giorni.', 'Gruppo O: confermato.', 'Paziente riferisce tosse. P: continuare terapia e rivalutare.']) {
        const response = await createVisitDraft({ transcript }, { fetchDrugCatalogCandidates: async () => assert.fail('catalogo') });
        assert.ok(response.ok);
        assert.equal(response.value.draftText, transcript);
        assert.deepEqual(response.value.medications, []);
        assert.equal(Object.values(response.value.sections).flat().join(' '), transcript);
        assert.equal(response.value.safety.reviewRequired, true);
    }
});

test('un titolo attaccato alla punteggiatura sospende le proposte e una bozza senza a capo resta già divisa', async () => {
    const stop = { fetchDrugCatalogCandidates: async () => assert.fail('catalogo') };
    for (const transcript of ['Tosse.O: Assume Zeprova 5 mg.', 'Tosse (P: Assume Zeprova 5 mg)', 'S: nota;P: Assume Zeprova 5 mg.']) {
        const response = await createVisitDraft({ transcript }, stop);
        assert.ok(response.ok);
        assert.equal(response.value.draftText, transcript);
        assert.deepEqual(response.value.medications, []);
    }
    assert.deepEqual(await createVisitDraft({ transcript: 'S: Tosse.O: PA normale.A: Quadro stabile.P: Assume Zeprova 5 mg.' }, stop),
        { ok: false, status: 400, error: 'Draft already divided' });
    const plain = await createVisitDraft({ transcript: 'Assume Zeprova 5 mg. SpO: 98.' }, noCatalog);
    assert.ok(plain.ok);
    assert.equal(plain.value.medications[0]?.drugQuery, 'Zeprova');
});

test('nel dubbio tra un titolo e un’alternativa conserva le parole e sospende le proposte', async () => {
    const stop = { fetchDrugCatalogCandidates: async () => assert.fail('catalogo') };
    for (const transcript of ['Assume Zeprova 5 mg e/o: Telfinto 10 mg.', 's: vitamina e/o: Assume Zeprova 5 mg.',
        'Riferisce nausea e/o: vomito. Assume Zeprova 5 mg.', 'Nausea e/o: vomito.P: Assume Zeprova 5 mg.', 'Carenza di vitamina E/O: Assume Zeprova 5 mg.',
        'Nausea/O: Assume Zeprova 5 mg.', 'Epatite A.P: Assume Zeprova 5 mg.', 'P: controllo.P: Assume Zeprova 5 mg.']) {
        const response = await createVisitDraft({ transcript }, stop);
        assert.ok(response.ok);
        assert.equal(response.value.draftText, transcript);
        assert.deepEqual(response.value.medications, []);
    }
    assert.deepEqual(await createVisitDraft({ transcript: 'S: Nausea e/o: vomito.O: PA normale.A: Quadro stabile.P: Assume Zeprova 5 mg.' }, stop),
        { ok: false, status: 400, error: 'Draft already divided' });
});

test('una bozza con i segnaposto resta già divisa quando gli a capo spariscono', async () => {
    const stop = { fetchDrugCatalogCandidates: async () => assert.fail('catalogo') };
    const first = await createVisitDraft({ transcript: 'P: Assume Zeprova 5 mg.' }, noCatalog);
    assert.ok(first.ok);
    for (const transcript of [first.value.draftText.replaceAll('\n', ''), 'S: tosse.O: Da completare con esame obiettivo e parametri',
        'S: Da completare dopo revisione del colloquioO: PA normale.',
        'TosseO: Da completare con esame obiettivo e parametri.P: Assume Zeprova 5 mg.']) {
        assert.deepEqual(await createVisitDraft({ transcript }, stop), { ok: false, status: 400, error: 'Draft already divided' });
    }
    const plain = await createVisitDraft({ transcript: 'O: Da completare con esame obiettivo e parametri ematici. Assume Zeprova 5 mg.' }, noCatalog);
    assert.ok(plain.ok);
    assert.equal(plain.value.medications[0]?.drugQuery, 'Zeprova');
});
