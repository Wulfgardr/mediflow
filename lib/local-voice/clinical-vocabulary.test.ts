import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import words from './clinical-words.json' with { type: 'json' };
import { AMBULATORY_DRUGS, COMMON_ITALIAN_WORDS, buildLocalVoiceVocabulary, recognitionVocabulary } from './clinical-vocabulary.ts';
import { swapSpeakers, applySuggestion, drugSuggestions, soapSections, soapStructured, adjacentCheck, reviewChecks, reviewCues, rebaseSuggestions } from './review-text.ts';

const PROMPT_CHARACTERS = 600;
const PROMPT_UNITS = 223;
const WHISPER_TOKENS = new Set<string>(JSON.parse(readFileSync(new URL('./whisper-tokens.fixture.json', import.meta.url), 'utf8')));

function whisperUnits(text: string): number {
    let units = 0;
    for (const word of text.match(/ ?[a-z]+| ?[0-9]+| ?[^\sa-z0-9]+|\s+/giu) ?? []) {
        for (let start = 0; start < word.length; units += 1) {
            let end = word.length;
            while (end > start && !WHISPER_TOKENS.has(word.slice(start, end))) end -= 1;
            assert.ok(end > start, `«${word}» non è nel campione del vocabolario di Whisper`);
            start = end;
        }
    }
    return units;
}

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

test('nel contesto locale i farmaci della scheda hanno precedenza e le unità restano distinte dai nomi', () => {
    const words = buildLocalVoiceVocabulary(['LORAZEPAM', 'Farmaco di prova', 'Lorazepam']);
    const sent = recognitionVocabulary(words);
    assert.match(sent[0]!, /milligrammi o microgrammi/u);
    assert.deepEqual(sent.slice(1, 3), ['LORAZEPAM', 'Farmaco di prova']);
    assert.equal(sent.at(-1), 'Dose in milligrammi o microgrammi.');
    assert.ok(sent.join(', ').length <= PROMPT_CHARACTERS);
    assert.deepEqual(recognitionVocabulary(['A'.repeat(81), ...words]), sent);
    assert.ok(recognitionVocabulary(Array(300).fill('X')).length <= 200);
    assert.ok(words.includes('Alprazolam'));
    assert.ok(words.every(term => !term.includes('grammi')));
    assert.deepEqual(drugSuggestions('Miligrammi e microgrami.', words), []);
});

test('l’elenco inviato a Whisper sta nelle unità utili e conserva in testa le dosi e i farmaci del paziente', () => {
    assert.equal(whisperUnits('Visita, dose in milligrammi o microgrammi., Ramipril'), 16);
    const therapies = ['LASIX', 'FUROSEMIDE', 'TORVAST', 'ATORVASTATINA', 'CARDIOASPIRIN', 'ACIDO ACETILSALICILICO', 'ELIQUIS', 'APIXABAN'];
    const upperCase = AMBULATORY_DRUGS.map((name) => name.toUpperCase());
    for (const patient of [[], therapies, upperCase, Array.from({ length: 60 }, () => 'XQZWKJ')]) {
        const sent = recognitionVocabulary([...patient, ...AMBULATORY_DRUGS]);
        assert.ok(whisperUnits(sent.join(', ')) <= PROMPT_UNITS, `${whisperUnits(sent.join(', '))} unità`);
        assert.ok(sent.join(', ').length <= PROMPT_CHARACTERS);
        assert.deepEqual(sent.slice(1, 9), [...patient, ...AMBULATORY_DRUGS].slice(0, 8));
    }
    assert.ok(recognitionVocabulary(AMBULATORY_DRUGS).length >= 40);
    const accented = 'ÀÈÌÒÙ'.repeat(4);
    assert.equal(recognitionVocabulary(Array.from({ length: 60 }, () => accented)).length, 2 + Math.floor((PROMPT_UNITS - 23) / 42));
    for (const [name, units] of Object.entries(words.drugs)) assert.equal(whisperUnits(`, ${name}`), units, name);
});

test('punti da rivedere e inizio delle frasi restano riferiti al testo esatto anche dopo una correzione', () => {
    const text = 'Medico: Pressione 120 su 80.\nPaziente: Non prendo 75 mg, ma 75 μg. Nega allergie. Saturazione 97%.';
    const lines = [{ text: 'Pressione 120 su 80.', startMs: 0 }, { text: text.slice(text.indexOf('Non')), startMs: 4240 }];
    const cues = reviewCues(text, lines);
    assert.deepEqual(cues.map(cue => cue.seconds), [0, 4.24, 4.24, 4.24, 4.24, 4.24]);
    const checks = reviewChecks(text);
    assert.deepEqual(checks.map(x => x.value), ['120 su 80', 'Non', '75 mg', '75 μg', 'Nega', '97%']);
    for (const { start, end, value } of checks) assert.equal(text.slice(start, end), value);
    assert.deepEqual(reviewChecks('mai 1,25 mg o 2,5 miligrammi, 25 mcg e 10 µg. Nessuna nuova terapia.').map(x => x.value),
        ['mai', '1,25 mg', '2,5 miligrammi', '25 mcg', '10 µg', 'Nessuna']);
    const after = text.replace('120', 'centoventi');
    const moved = rebaseSuggestions(text, after, cues);
    assert.deepEqual(moved.map(cue => cue.original), ['Non', '75 mg', '75 μg', 'Nega', '97%']);
    for (const cue of moved) assert.equal(after.slice(cue.start, cue.end), cue.original);
});

test('un nome spezzato compare tra i suggerimenti solo se il vocabolario lo conferma per intero', () => {
    const text = 'Detto rami, pril e poi metfor mina, altra riga rami\npril. Rami: pril. Rami o pril. 5 mg.';
    const split = drugSuggestions(text, ['Ramipril', 'Metformina']);
    assert.deepEqual(split.map(s => [s.original, s.replacement]), [['rami, pril', 'Ramipril'], ['metfor mina', 'Metformina']]);
    assert.equal(applySuggestion(text, split, 0)?.text, text.replace('rami, pril', 'Ramipril'));
    assert.deepEqual(drugSuggestions('rami, pri. rami? pril. rami. pril. esame. rami\npril', ['Ramipril']), []);
    assert.deepEqual(drugSuggestions('rami, pril', []), []);
});

test('numeri e forme estese restano un singolo punto di controllo con la loro unità', () => {
    assert.deepEqual(reviewChecks('nata il 12 marzo del 1951 e il 1° aprile 2020').map(s => s.value), ['12 marzo del 1951', '1° aprile 2020']);
    assert.deepEqual(reviewChecks('5.000 grammi, 2,5 millilitri. Nega febbre, sospeso ieri. 0,5 g. 1 grammo.').map(s => s.value),
        ['5.000 grammi', '2,5 millilitri', 'Nega', 'sospeso', '0,5 g', '1 grammo']);
});

test('solo i punti di controllo immutati conservano il tempo del parlato dopo aver corretto un nome', () => {
    const text = 'Medico: Non prenda rami pril 5 mg.\nPaziente: 3 gocce.';
    const lines = [{ text: 'Non prenda rami pril 5 mg.', startMs: 2310 }, { text: '3 gocce.', startMs: 9400 }];
    const after = text.replace('rami pril', 'Ramipril');
    const cues = rebaseSuggestions(text, after, reviewCues(text, lines));
    assert.deepEqual(cues.filter(c => c.seconds === 2.31).map(c => after.slice(c.start, c.end)), ['Non', '5 mg']);
    const changed = rebaseSuggestions(after, after.replace('5 mg', '10 ml'), cues);
    assert.deepEqual(changed.map(c => c.original), ['Non', '3 gocce']);
    assert.deepEqual(reviewCues('Testo 1 g', [{ text: 'Testo 1 g' }]), []);
});

test('giorni, dosi in lettere e numeri fraintesi si possono ricontrollare senza riscriverli', () => {
    const text = 'Nata il 12 marzo 1951, prende mille milligrammi due volte al giorno. Tre bocce. Mezza compressa. Unico, entrambi.';
    assert.deepEqual(reviewChecks(text).map(c => c.value), ['12 marzo 1951', 'mille milligrammi', 'due volte', 'Tre', 'Mezza compressa']);
    assert.deepEqual(reviewChecks('Da ieri 1/2 compressa, 75 microgrammi e tre gocce. Controllo il 03/01/2025.').map(c => c.value),
        ['1/2 compressa', '75 microgrammi', 'tre gocce', '03/01/2025']);
    assert.deepEqual(reviewChecks('Mentre prende ventolin mangia un frutto.').map(c => c.value), []);
});

test('il collegamento alla frase audio segue le etichette scambiate e le intestazioni della nota', () => {
    const original = 'Medico: Pressione 120/80.\nPaziente: Sì, 75 mg.\nPaziente: Non 50.';
    const lines = original.split('\n').map((line, i) => ({ text: line.split(': ')[1]!, startMs: 4120 * i }));
    const cues = reviewCues(original, lines);
    const swapped = swapSpeakers(original, [], cues);
    const formatted = soapSections(swapped.text, [], swapped.cues);
    for (const step of [swapped, formatted]) {
        assert.deepEqual(step.cues.map(c => [step.text.slice(c.start, c.end), c.seconds]), [['120/80',0],['75 mg',4.12],['Non',8.24],['50',8.24]]);
    }
    assert.deepEqual(swapSpeakers(swapped.text, [], swapped.cues), { text: original, suggestions: [], cues });
});

test('nella revisione le unità puntate e la pressione restano unite ai valori', () => {
    assert.deepEqual(reviewChecks('Non 8 U.I. senza 5 mcg, nessun 2 ml, PA 120/80 mmHg, 2025-02-01').map(c => c.value),
        ['Non', '8 U.I.', 'senza', '5 mcg', 'nessun', '2 ml', '120/80 mmHg', '2025-02-01']);
});

test('la navigazione tra punti ripetuti conserva il riferimento audio e torna al primo o all’ultimo', () => {
    const lines = [{ text: 'Non 5 mg', startMs: 2000 }, { text: 'Non 5 mg', startMs: 7600 }];
    const text = lines.map(line => line.text).join('\n');
    const checks = reviewChecks(text), cues = reviewCues(text, lines);
    const move = (from: number, forward: boolean) => adjacentCheck(checks, { selectionStart: checks[from]!.start, selectionEnd: checks[from]!.end }, forward);
    assert.equal(cues[move(1, true)]?.seconds, 7.6);
    assert.equal(cues[move(2, false)]?.seconds, 2);
    assert.equal(move(0, false), 3);
    assert.equal(move(3, true), 0);
});
