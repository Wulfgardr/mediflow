import { expandDemoIdentifiers } from './fixtures/demo-identifiers.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { reviewAgentFact } from './agent-visit-facts';
import { prepareTranscript, reviewVisitFact } from './visit-spoken-context';

type Voice = { kind: Parameters<typeof reviewVisitFact>[0]; values: Record<string, string>; quote: string; clause: string };
const ramipril = { drugName: 'ramipril', dosage: '5 mg al mattino' }, psoriasis = { description: 'psoriasi volgare sintetica' };
const glucose = { code: '2345-7', display: 'Glucosio', value: '100', unit: 'mg/dL', unitCode: 'mg/dL' };
const voices: Voice[] = [
    { kind: 'therapy', values: { ...ramipril, status: 'active' }, quote: 'prende ramipril 5 mg al mattino', clause: 'prende ramipril 5 mg al mattino' },
    { kind: 'therapy', values: ramipril, quote: 'ramipril 5 mg al mattino', clause: 'prende ramipril 5 mg al mattino' },
    { kind: 'therapy', values: { ...ramipril, status: 'active' }, quote: 'in terapia con ramipril 5 mg al mattino', clause: 'è in terapia con ramipril 5 mg al mattino' },
    { kind: 'allergy', values: { substance: 'penicillina' }, quote: 'allergica alla penicillina', clause: 'è allergica alla penicillina' },
    { kind: 'allergy', values: { substance: 'penicillina' }, quote: 'allergia alla penicillina', clause: 'ha allergia alla penicillina' },
    { kind: 'diagnosis', values: psoriasis, quote: 'psoriasi volgare sintetica', clause: 'ha psoriasi volgare sintetica' },
    { kind: 'diagnosis', values: psoriasis, quote: 'psoriasi volgare sintetica in trattamento', clause: 'presenta psoriasi volgare sintetica in trattamento da anni' },
    { kind: 'diagnosis', values: { description: 'tia' }, quote: 'tia nel 2022', clause: 'ha avuto un TIA nel 2022' },
    { kind: 'diagnosis', values: { description: 'dolore toracico' }, quote: 'dolore toracico', clause: 'ha dolore toracico' },
    { kind: 'exemption', values: { code: '013' }, quote: 'esenzione 013', clause: 'ha esenzione 013 per patologia' },
    { kind: 'observation', values: glucose, quote: 'LOINC 2345-7. Glucosio 100 mg/dL', clause: 'porta LOINC 2345-7. Glucosio 100 mg/dL di ieri' },
    { kind: 'service_prescription', values: { serviceName: 'visita cardiologica' }, quote: 'richiedo visita cardiologica', clause: 'richiedo visita cardiologica di controllo' },
];

const patients = ['', 'la paziente ', 'il paziente ', 'confermo che la paziente ', 'oggi la paziente '];
const others = ['la moglie', 'il marito', 'la madre', 'il padre', 'il figlio', 'la sorella', 'la nonna', 'il suocero', 'il collega', 'la vicina di casa', 'la badante', 'il partner'];
const gaps = [' ', ', ', '… ', '...\n', '\n', '\n\n', '\r', '\r\n'];
const asides = [', che lei sappia, ', ', a quanto pare, ', ', che lo assiste ogni giorno, '];
const denialsBefore = ['niente', 'nulla', 'non', 'non ha', 'non assume', 'non ha mai avuto', 'non è vero che', 'nega', 'nega che', 'ha sempre negato', 'smentisce', 'rifiuta', 'mai', 'mica', 'neppure', 'senza', 'nessuna', 'esclusa', 'assenza di'];
const denialsAfter = ['. Non confermata', '. È falso', '. Per niente', '. Era un errore', '. Lo nega', '. Esclusa', '. Sospeso ieri', '. Interrotta', '. Smessa', '. Negata', '. Smentita', '. Falso allarme', '. Anzi', '. Macché', '. Cancella', '. Scusa', '. Mai presa', '. Non è così', ', niente affatto', ', ma lo nega', ', il paziente nega', ', la paziente nega l’assunzione', ', senza averlo mai assunto', ', senza conferma', ', non confermato', ', non lo tollera', ', non ha continuato',
    ', escluso', ', mai', ' mai', ' non confermata', ', per niente', ', falso allarme', '? No', '?\nNo', '? Non più', '… no, non è così', '. No', '. Anzi no', '. Non è vero'];
const settings = [['', '.'], ['Sta bene. ', '. Dorme bene.'], ['Non ha febbre.\n', ', non ha febbre.'], ['Peso stabile\n', '\nCammina ogni giorno'], ['Controllo: invariato. ', '\nTerapia: invariata']] as const;

const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
const spoken = (sentence: string, [before, after]: typeof settings[number]) => before + capital(sentence) + after;
const cuts = ({ clause, quote }: Voice) => [clause, quote, capital(clause), capital(quote)];

function ofOthers(voice: Voice): string[] {
    const { clause, quote } = voice;
    return [...others.flatMap(who => [
        ...[...gaps, ...asides].flatMap(gap => cuts(voice).map(said => who + gap + said)),
        ...['anche', 'pure', 'già'].map(word => `${who} riferisce ${word} la sua ${quote}`),
        `${who} riferisce la propria ${quote}`, `${who} riferisce una sua ${quote}`, `${who} riferisce la sua\n${quote}`, `${who} ha\n${capital(quote)}`, `${who} Qaxx\n${capital(quote)}`, `${who} che lo assiste ogni giorno\n${capital(clause)}`,
        `${who}, che il paziente assiste, ${clause}`, `${who} dice che il paziente sta bene, lei ${clause}`,
        `${clause}, ${who}`, `${clause} ${who}`, `come ${who}, ${clause}`, `anamnesi familiare: ${who}, ${quote}`,
    ]), ...['\n', '\n\n', ' '].map(gap => 'anamnesi familiare:' + gap + quote)];
}

function denied(voice: Voice): string[] {
    return [
        ...['Non è affatto', 'Non è vero che il paziente', 'Non credo che la paziente'].flatMap(prefix => gaps.map(gap => prefix + gap + capital(voice.clause))),
        ...denialsBefore.flatMap(cue => [...gaps, ...asides].flatMap(gap => cuts(voice).map(said => cue + gap + said))),
        ...denialsAfter.flatMap(cue => ['', 'la paziente '].map(who => who + voice.clause + cue)),
    ];
}

const fileName = 'nota-visita.pdf';
const notePdf = (line: string) => expandDemoIdentifiers(`Codice fiscale paziente: CF_TEST_00000007\nData visita: 2026-12-12\n\nS: Visita sintetica.\n\nPassi del dettato per i fatti strutturati:\n${line}`);
function read({ kind, values, quote }: Voice, line: string, speech?: string) {
    const fact = reviewVisitFact(kind, values, notePdf(line), quote, fileName, speech?.split('\n\n'));
    assert.ok(fact, line);
    return { ...fact, clear: !fact.excluded && !fact.statusMessage && !fact.reviewBlockers.length && fact.attestation?.status !== 'to_verify' };
}

test('la voce del paziente resta chiara in ogni cornice', () => {
    for (const voice of voices) for (const setting of settings) for (const patient of patients) {
        const speech = spoken(patient + voice.clause, setting);
        assert.deepEqual(read(voice, voice.quote, speech).reviewBlockers, [], speech);
        assert.equal(read(voice, voice.quote, speech).clear, true, speech);
    }
});

for (const [subject, sentences] of [['di un’altra persona', ofOthers], ['negata', denied]] as const) test('una voce ' + subject + ' non è mai chiara e il dettato non ne cambia i valori', () => {
    const passed: string[] = [];
    for (const voice of voices) {
        const { values } = read(voice, voice.quote);
        for (const [index, sentence] of sentences(voice).entries()) {
            const speech = spoken(sentence, settings[index % settings.length] ?? settings[0]), fact = read(voice, voice.quote, speech);
            if (fact.clear) passed.push(speech);
            assert.deepEqual(fact.values, values, speech);
        }
    }
    assert.deepEqual(passed, []);
});

test('il dettato non toglie mai un blocco trovato nella nota e non ne cambia i valori', () => {
    let blocked = 0;
    for (const voice of voices) for (const [index, sentence] of [...ofOthers(voice), ...denied(voice)].entries()) {
        if (index % 4) continue;
        const line = capital(sentence) + '.', alone = read(voice, line);
        blocked += Number(!alone.clear);
        for (const speech of [`La paziente ${voice.clause}.`, `La moglie ${voice.clause}.`, 'Prende ramipril 10 mg la sera, ha esenzione 048 e Glucosio 110 mg/dL.']) {
            const heard = read(voice, line, speech);
            assert.deepEqual(alone.reviewBlockers.filter(rule => !heard.reviewBlockers.includes(rule) && rule !== 'Nella nota: «S: Visita sintetica.»'), [], line);
            assert.ok(!heard.excluded || alone.excluded, line);
            assert.ok(alone.clear || !heard.clear, line);
            assert.deepEqual(heard.values, alone.values, line);
        }
    }
    assert.ok(blocked > 1000, String(blocked));
});

test('una negazione chiusa prima di una prestazione non cambia il valore scritto', () => {
    const service = voices.find(voice => voice.kind === 'service_prescription')!;
    for (const line of ['Non ha ipoglicemie, è allergico ai FANS, richiedo visita cardiologica.', 'Non ha ipoglicemie, richiedo visita cardiologica.']) {
        assert.equal(read(service, service.quote, line).clear, true);
    }
    for (const line of ['Non richiedo visita cardiologica.', 'Non ha ipoglicemie, non richiedo visita cardiologica.']) {
        assert.equal(read(service, service.quote, line).clear, false);
    }
});

test('una voce chiara nella visita è chiara anche sulla sola fonte', { timeout: 20_000 }, () => {
    let clear = 0, blocked = 0;
    for (const { kind, values, quote } of voices) for (const title of ['', 'Anamnesi familiare:\nBPCO\n', 'Nega:\n', 'Terapie sospese:\nLASIX\n', 'Madre: infarto. ']) {
        for (const who of ['', 'Il paziente ', 'La madre ', 'La figlia riferisce ']) for (const verb of ['ha ', 'non ha ', 'nega ']) for (const gap of [' ', '\n', '. ', ', ']) {
            const line = title + who + verb + gap + quote, pdf = notePdf(line);
            const base = reviewAgentFact(kind, values, pdf, quote, fileName);
            const visit = reviewVisitFact(kind, values, pdf, quote, fileName, [quote]);
            assert.ok(base && visit);
            assert.deepEqual(visit.values, base.values, line);
            assert.ok(base.reviewBlockers.every(reason => visit.reviewBlockers.includes(reason)), line);
            if (visit.messages.length || visit.askPhysician.length || visit.attestation?.status === 'to_verify' || visit.excluded) { blocked++; continue; }
            assert.deepEqual(base.blockers, [], line);
            assert.deepEqual(base.askPhysician, [], line);
            assert.equal(base.excluded, false, line);
            clear++;
        }
    }
    assert.ok(clear > 0 && blocked > 1000);
});

test('ogni grafia del nome si riconosce da ogni altra, nei due sensi', () => {
    const words = ['api', 'uva', 'oca', 'ammina', 'gotta', 'arancia', 'penicillina', 'cotrimossazolo', 'betalattamici', 'gammaglobuline', 'alfalattoalbumina', 'caffè verde', 'caffè/orzo', 'beta bloccanti', 'ACE inibitori', 'pesca noce', 'interferone beta', 'TNF alfa', 'alfa gal', 'gamma GT', 'beta HCG'];
    const letters = ['ASA', 'TIA', 'PPI', 'IRA', 'HIV', 'BPCO', 'FANS', 'IgE', 'HBsAg', 'vitD'];
    const same = (word: string) => word;
    const signs = [same, (word: string) => word.toUpperCase(), (word: string) => word.toLowerCase(), (word: string) => word.replace(/[èé]/gu, 'e'), (word: string) => word.replace(/(\p{L})\1/gu, '$1'), (word: string) => word.replace(/[èé]/gu, "e'"),
        (word: string) => word.replace(/alfa/gu, 'α').replace(/beta/gu, 'β').replace(/gamma/gu, 'γ'), (word: string) => word.replace(/alfa/gu, 'Α').replace(/beta/gu, 'Β').replace(/gamma/gu, 'Γ')];
    const joints = [same, ...['', '-', ' - ', ' / ', ', ', ' (', '\n'].map(joint => (word: string) => word.replace(/[ /]/gu, joint)), ...['-', ' ', ' - '].map(joint => (word: string) => word.replace(/^(alfa|beta|gamma|co)(?=\p{L})/u, `$1${joint}`))];
    const endings = [same, ...'aeiou'].map(end => (word: string) => typeof end === 'string' ? word.replace(/(?<=\p{L}{2})(?<!alf|bet|gamm)[aeiou]$/u, end) : word);
    const dotted = [same, ...['.', '-', ' ', '. ', ' - ', '\n\n', '\n\n- ', '.\n\n', ' -\n\n'].flatMap(joint => [(word: string) => [...word].join(joint), (word: string) => word.slice(0, 2) + joint + word.slice(2)]), (word: string) => [...word, ''].join('.')];
    const forms = [...words.map(word => [...new Set(joints.flatMap(joint => endings.flatMap(end => signs.map(sign => sign(joint(end(word)))))))]), ...letters.map(word => [...new Set(dotted.flatMap(dot => [dot(word), dot(word).toLowerCase()]))]), ...letters.map(word => dotted.map(dot => `${dot(word)} grave`)), ["olio d'oliva", 'olio di oliva', 'olio d’oliva', "Olio d' oliva"], ['pesca noce', 'pesche noci', 'pescanoce', 'peschenoci', 'pesche-noci']];
    const missed = forms.flatMap(group => {
        const said = group.map(form => prepareTranscript([`Il paziente tollera ${form} senza reazioni.`]));
        return group.flatMap(name => said.flatMap((reader, index) => reader.mentions(name).length === 1 ? [] : [`${name} | ${group[index]}`]));
    });
    assert.deepEqual(missed.slice(0, 20), []);
});
