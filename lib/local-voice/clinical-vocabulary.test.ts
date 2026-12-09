import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { AMBULATORY_DRUGS, COMMON_ITALIAN_WORDS, buildLocalVoiceVocabulary } from './clinical-vocabulary.ts';
import { applySuggestion, drugSuggestions, soapSections, soapStructured } from './review-text.ts';

const PROMPT_CHARACTERS = 600;

test('il vocabolario mette prima i farmaci del paziente e poi quelli ambulatoriali, una volta sola', () => {
    const vocabulary = buildLocalVoiceVocabulary([' Lasix ', 'Furosemide', 'ramipril', '']);
    assert.deepEqual(vocabulary.slice(0, 3), ['Lasix', 'Furosemide', 'ramipril']);
    assert.equal(vocabulary.filter((term) => term.toLowerCase() === 'ramipril').length, 1);
    assert.equal(vocabulary.filter((term) => term === 'Furosemide').length, 1);
    assert.ok(buildLocalVoiceVocabulary([]).includes('Ramipril'), 'Ramipril anche in prima visita e senza terapie');
    for (const name of ['Bisoprololo', 'Amlodipina', 'Atorvastatina', 'Metformina', 'Cardioaspirina', 'Pantoprazolo', 'Furosemide', 'Levotiroxina', 'Apixaban']) {
        assert.ok(AMBULATORY_DRUGS.includes(name), name);
    }
    assert.ok(AMBULATORY_DRUGS.length >= 50);
    assert.ok(AMBULATORY_DRUGS.join(', ').length <= PROMPT_CHARACTERS, 'the whole list fits the engine prompt');
});

test('le parole comuni sono le stesse del motore', () => {
    const engine = readFileSync(new URL('../../native/local-voice/engine/src/drug_review_common_it.txt', import.meta.url), 'utf8').split(/\s+/u).filter(Boolean);
    assert.deepEqual([...COMMON_ITALIAN_WORDS].sort(), [...new Set(engine)].sort());
});

test('i suggerimenti sul dizionario seguono le regole del motore', () => {
    const text = 'È stabile: Ramipli, Metformna e Tachipirna. Ramipril, RAMIPRÌL. Controllo, lascia, visita, lirica, sera. Lasi. Atorvastatna.';
    const found = drugSuggestions(text, [...AMBULATORY_DRUGS, 'Tachipirina', 'Control', 'Lasix', 'Lyrica']);
    assert.deepEqual(found.map((item) => [item.original, item.replacement]),
        [['Ramipli', 'Ramipril'], ['Metformna', 'Metformina'], ['Tachipirna', 'Tachipirina'], ['Atorvastatna', 'Atorvastatina']]);
    for (const item of found) assert.equal(text.slice(item.start, item.end), item.original);
    assert.deepEqual(drugSuggestions('Ramipri', ['Ramipril', 'Ramiprin']), []);
    assert.deepEqual(drugSuggestions('Rompazzo', ['Ramipril']), []);
    assert.deepEqual(drugSuggestions('Metformxxxxxxxxna', ['Metformina']), []);
    assert.deepEqual(drugSuggestions('Amlodipna', ['AMLODIPINA BESILATO']).map((item) => item.replacement), ['Amlodipina']);
});

test('nessun falso positivo sulle parole comuni di una visita', () => {
    const visit = 'Paziente riferisce dolore lieve, pressione regolare, glicemia corretta. Continua la terapia, controllo tra tre mesi, '
        + 'dieta e riposo. Buongiorno dottore, ho preso le compresse ogni mattina dopo colazione, adesso sto meglio. Ramipril confermato.';
    assert.deepEqual(drugSuggestions(visit, AMBULATORY_DRUGS), []);
});

test('i suggerimenti del motore restano e il dizionario aggiunge solo parole libere, mai sostituite da sole', () => {
    const text = 'Ramipli e Bisoprolol.';
    const engine = [{ start: 0, end: 7, original: 'Ramipli', replacement: 'Ramiprilina' }];
    const merged = drugSuggestions(text, AMBULATORY_DRUGS, engine);
    assert.deepEqual(merged.map((item) => item.replacement), ['Ramiprilina', 'Bisoprololo']);
    assert.equal(text, 'Ramipli e Bisoprolol.');
    assert.equal(applySuggestion(text, merged, 1)?.text, 'Ramipli e Bisoprololo.');
});

test('S/O/A/P conserva il testo intero, sposta i suggerimenti e non si ripete', () => {
    const text = 'Medico: prende Ramipli.\nPaziente: sì.';
    const suggestions = drugSuggestions(text, AMBULATORY_DRUGS);
    const sections = soapSections(text, suggestions);
    assert.ok(sections.text.includes(text));
    assert.match(sections.text, /^S: Soggettivo\n[\s\S]*\nO: Obiettivo\n[\s\S]*\nA: Valutazione\n[\s\S]*\nP: Piano\n$/u);
    assert.deepEqual(sections.suggestions.map((item) => sections.text.slice(item.start, item.end)), ['Ramipli']);
    assert.equal(soapStructured(text), false);
    assert.equal(soapStructured(sections.text), true);
});
