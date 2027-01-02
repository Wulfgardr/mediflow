import assert from 'node:assert/strict';
import test from 'node:test';
import { documentExcerpt, retrieveEvidence, type EvidenceRetrievalOptions, type EvidenceSource } from './smart-retrieval';

const source = (sourceId: string, documentDate: string | null, text: string, fields: Partial<EvidenceSource> = {}): EvidenceSource => ({ sourceId, label: `${sourceId}.pdf`, documentDate, text, ...fields });
const retrieve = (sources: readonly EvidenceSource[], options: Partial<EvidenceRetrievalOptions> = {}) => retrieveEvidence(sources, { maxChars: 2_000, maxDocuments: 10, ...options });
const ids = (items: readonly { sourceId: string }[]) => items.map(item => item.sourceId);

const recent = source('recente', '2026-06-01', 'Controllo cardiologico da programmare, prosegue Warfarin 5 mg.');
const background = source('vecchio', '2026-01-10', 'Cardiopatia stabile, controllo annuale.');

test('uno sfondo vecchio sullo stesso dominio cede a una fonte recente e resta dichiarato', () => {
    for (const order of ['relevance', 'recency'] as const) {
        const result = retrieve([background, recent], { order });
        assert.deepEqual(ids(result.selected), ['recente']);
        assert.deepEqual(result.omitted, [{ sourceId: 'vecchio', reason: 'stale_background' }]);
        assert.deepEqual(result.conflicts, []);
    }
});

test('un farmaco o una diagnosi in conflitto non viene soppresso come sfondo', () => {
    for (const [text, term] of [
        ['Cardiopatia stabile, controllo annuale. Warfarin sospeso.', 'warfarin'],
        ['Cardiopatia stabile, controllo annuale. Warfarin 2,5 mg.', 'warfarin'],
        ['Cardiopatia stabile, controllo annuale. Warfarin 5 g.', 'warfarin'],
    ] as const) {
        const result = retrieve([{ ...background, text }, recent], { order: 'recency' });
        assert.deepEqual(ids(result.selected), ['recente', 'vecchio'], text);
        assert.equal(result.selected[1]?.preservedByConflict, true);
        assert.deepEqual(result.conflicts, [{ sourceId: 'vecchio', newerSourceId: 'recente', terms: [term] }]);
    }
    const diagnosis = retrieve([source('esclusa', '2026-01-10', 'Quadro cronico cardiaco. Esclusa fibrillazione.'), source('nota', '2026-06-01', 'Controllo ECG: fibrillazione in corso.')]);
    assert.deepEqual(ids(diagnosis.selected).sort(), ['esclusa', 'nota']);
    assert.deepEqual(diagnosis.conflicts[0]?.terms, ['fibrillazione']);
});

test('nessun farmaco viene scambiato per una parola generica', () => {
    const drugs = ('Allopurinolo Almotriptan Alluminio Delapril Dalteparina Nelfinavir Naloxone Sulfasalazina Sulpiride Sumatriptan Amiodarone Amlodipina Atorvastatina Colecalciferolo '
        + 'Sotalolo Diltiazem Digossina Dabigatran Nebivololo Nitroglicerina Primidone Primachina Destrometorfano Voltaren Seralutamide Esametonio Dopamina Controloc').split(' ');
    for (const drug of drugs) {
        const older = { ...background, text: `Cardiopatia stabile, controllo annuale. ${drug} 300 mg.` };
        const result = retrieve([older, source('recente', '2026-06-01', `Controllo cardiologico da programmare, prosegue ${drug} 100 mg.`)], { order: 'recency' });
        assert.deepEqual(ids(result.selected), ['recente', 'vecchio'], drug);
        assert.deepEqual(result.conflicts[0]?.terms, [drug.toLowerCase()]);
    }
    for (const words of ['dalla sera', 'sulla dose', 'alla mattina', 'anche dopo', 'ogni volta', 'nella prima', 'come allegato']) {
        const older = { ...background, text: `Cardiopatia stabile, controllo annuale; ${words} 300 mg.` };
        const result = retrieve([older, source('recente', '2026-06-01', `Controllo cardiologico da programmare; ${words} 100 mg.`)]);
        assert.deepEqual([result.conflicts, ids(result.selected)], [[], ['recente']], words);
    }
});

test('la stessa dose scritta in un’altra unità non è un conflitto', () => {
    const same = retrieve([{ ...background, text: 'Cardiopatia stabile, controllo annuale. Warfarin 5000 mcg.' }, recent]);
    assert.deepEqual([same.conflicts, ids(same.selected)], [[], ['recente']]);
    const greek = retrieve([{ ...background, text: 'Cardiopatia stabile, controllo annuale. Warfarin 5000 μg.' }, recent]);
    assert.deepEqual([greek.conflicts, ids(greek.selected)], [[], ['recente']]);
    const perDie = retrieve([
        { ...background, text: 'Cardiopatia stabile, controllo annuale. Ramipril 5 mg/die.' },
        source('recente-die', '2026-06-01', 'Controllo cardiologico da programmare, prosegue Ramipril 10 mg/die.'),
    ], { order: 'recency' });
    assert.deepEqual(ids(perDie.selected), ['recente-die', 'vecchio']);
    assert.equal(perDie.conflicts[0]?.terms[0], 'ramipril');
});

test('il punto delle migliaia non riduce la dose e non inventa un contrasto', () => {
    const terms = (older: string, newer: string) => retrieve([source('prima', '2026-01-10', `Terapia: ${older}.`), source('dopo', '2026-06-01', `Terapia: ${newer}.`)]).conflicts.flatMap(conflict => conflict.terms);
    for (const [older, newer] of [['Metformina 1.000 mg', 'Metformina 1000 mg'], ['Metformina 1.000 mg', 'Metformina 1 g'], ['Ceftriaxone 1.000.000 ui', 'Ceftriaxone 1000000 ui']] as const) assert.deepEqual(terms(older, newer), [], older);
    for (const [older, newer] of [['Metformina 1.000 mg', 'Metformina 1 mg'], ['Metformina 1.000 mg', 'Metformina 500 mg'], ['Digossina 0,125 mg', 'Digossina 125 mg']] as const) assert.equal(terms(older, newer).length, 1, older);
});

test('il conflitto usa anche le terapie strutturate non mostrate nel frammento', () => {
    const result = retrieve([{ ...background, claims: 'Warfarin 10 mg' }, recent]);
    assert.deepEqual(ids(result.selected).sort(), ['recente', 'vecchio']);
});

test('caratteri e documenti sono limiti rigidi e ogni esclusione ha un motivo', () => {
    const sources = [1, 2, 3, 4].map(index => source(`d${index}`, `2026-06-0${index}`, `Esame sintetico numero ${index}`));
    const chars = sources[0]?.text.length ?? 0;
    const limited = retrieve(sources, { maxChars: chars * 2, order: 'recency' });
    assert.deepEqual([ids(limited.selected), limited.usedChars], [['d4', 'd3'], chars * 2]);
    assert.deepEqual(limited.omitted, [{ sourceId: 'd2', reason: 'budget_exceeded' }, { sourceId: 'd1', reason: 'budget_exceeded' }]);
    assert.deepEqual(ids(retrieve(sources, { maxDocuments: 1, order: 'recency' }).selected), ['d4']);
    assert.deepEqual(retrieve(sources, { maxChars: chars - 1 }).selected, []);
    assert.deepEqual(retrieve(sources, { maxChars: Number.NaN }).selected, []);
    assert.deepEqual(retrieve([source('vuoto', '2026-06-01', '')], { maxChars: 0 }).selected, []);
    assert.equal(documentExcerpt('Controllo cardiologico tra sei mesi con esami', 0), '');
    const clipped = documentExcerpt('Controllo cardiologico specialistico con rivalutazione completa della terapia', 30);
    assert.ok(clipped.length > 0 && clipped.length <= 30);
    const started = performance.now();
    retrieve([source('rumore-ocr', '2026-06-01', `${'a'.repeat(500)} senza dosi`), recent]);
    assert.ok(performance.now() - started < 200);
    const twins = retrieve([source('a', '2026-06-01', 'Testo uguale'), source('b', '2026-06-01', 'TESTO uguale')], { order: 'recency' });
    assert.deepEqual([ids(twins.selected), twins.omitted], [['a'], [{ sourceId: 'b', reason: 'duplicate_episode' }]]);
    const staleFirst = retrieve([
        source('nuova-cardio', '2026-06-01', 'Controllo cardiologico da programmare con ECG', { sourcePriority: 100 }),
        source('vecchia-cardio', '2026-01-10', 'Cardiopatia stabile controllo annuale', { sourcePriority: 100 }),
        source('recente-identica', '2026-05-25', 'Cardiopatia stabile controllo annuale', { sourcePriority: 10 }),
    ], { order: 'relevance' });
    assert.deepEqual(ids(staleFirst.selected), ['nuova-cardio', 'recente-identica']);
    assert.deepEqual(staleFirst.omitted, [{ sourceId: 'vecchia-cardio', reason: 'stale_background' }]);
});

test('la query, la priorità della fonte e la freschezza cambiano l’ordine', () => {
    const plain = source('a', '2026-06-01', 'Emocromo nei limiti'), asked = source('b', '2026-05-01', 'Ecografia tiroidea con nodulo');
    assert.deepEqual(ids(retrieve([plain, asked]).selected), ['a', 'b']);
    assert.deepEqual(ids(retrieve([plain, asked], { query: 'nodulo tiroidea' }).selected), ['b', 'a']);
    assert.deepEqual(ids(retrieve([plain, { ...asked, sourcePriority: 100 }]).selected), ['b', 'a']);
    assert.deepEqual(ids(retrieve([source('senza', null, 'Emocromo'), { ...plain, sourceId: 'con' }]).selected), ['con', 'senza']);
});

test('le citazioni ritrovano il testo letterale nell’originale oppure lo dichiarano assente', () => {
    const body = 'Intestazione\nControllo cardiologico tra sei mesi\nAltro testo di servizio della struttura\nRamipril 5 mg una compressa al mattino';
    const text = documentExcerpt(body, 200);
    const [selected] = retrieve([source('referto', '2026-06-01', `${text} | Sintesi generata`, { body })]).selected;
    const located = selected?.citations.filter(citation => citation.locator) ?? [];
    assert.ok(located.length >= 2);
    for (const { quote, locator } of located) assert.equal(body.slice(locator?.start, locator?.end), quote);
    assert.deepEqual(selected?.citations.at(-1), { sourceId: 'referto', label: 'referto.pdf', documentDate: '2026-06-01T00:00:00.000Z', quote: 'Sintesi generata', locator: null });
    const ellipsisOnly = retrieve([source('ellissi', '2026-06-01', '... | ', { body: 'Testo qualsiasi' })]).selected[0];
    assert.deepEqual(ellipsisOnly?.citations, []);
});

test('il risultato non dipende dall’ordine in ingresso e misura il tempo', () => {
    const sources = [recent, background, source('terzo', '2026-03-01', 'Ramipril 5 mg'), source('quarto', '2026-04-01', 'Ramipril 10 mg')];
    const { elapsedMs, ...first } = retrieve(sources), { elapsedMs: other, ...second } = retrieve(sources.toReversed());
    assert.deepEqual(first, second);
    assert.ok(elapsedMs >= 0 && other >= 0);
});
