import assert from 'node:assert/strict';
import test from 'node:test';
import { startArguments } from '../desktop-chat/release-contract';
import {
    analyzeReviewedVisitSource,
    MAX_VOICE_CANDIDATES,
    reviewedVisitSource,
    type AbstentionReason,
    type ClinicalSubject,
    type SpeakerRole,
} from './reviewed-visit-source';

const drugs = [{ atc: 'C09AA05', names: ['Ramipril Sintetico', 'ramipril'] }, { atc: 'A10BA02', names: ['Metformina'] }];
const catalog = (system: string, code: string) => system === 'ATC' && ['C09AA05', 'A10BA02'].includes(code);
const values = (text: string, known = drugs) =>
    reviewedVisitSource(text, known, catalog).candidates.map(item => item.kind === 'candidate' && item.value);

test('micrograms stay distinct from milligrams in reviewed speech', () => {
    for (const unit of ['mcg', 'µg', 'μg', 'ug', 'microgrammi', 'mg', 'milligrammi']) {
        assert.deepEqual(values(`Medico: Ramipril 75 ${unit}.`),
            [{ kind: 'therapy', atc: 'C09AA05', status: 'active', dose: 75, unit: ['mg', 'milligrammi'].includes(unit) ? 'mg' : 'ug' }],
                unit);
    }
});

test('the corrected dose of a known drug is the one that becomes a candidate', () => {
    assert.deepEqual(values('Paziente: Prendo il ramipril 5 milligrammi, anzi 10 milligrammi ogni mattina.'),
        [{ kind: 'therapy', atc: 'C09AA05', status: 'active', dose: 10, unit: 'mg' }]);
    assert.deepEqual(values('Medico: La metformina la sospendiamo.'),
        [{ kind: 'therapy', atc: 'A10BA02', status: 'stopped', dose: null, unit: null }]);
    assert.deepEqual(values('Medico: Ramipril cinque mg.'), [{ kind: 'therapy', atc: 'C09AA05', status: 'active', dose: 5, unit: 'mg' }]);
});

test('a dose is attached only to the drug it follows, never to a drug missing from the chart', () => {
    const ramipril = [{ atc: 'C09AA05', names: ['Ramipril'] }];
    const aspirin = reviewedVisitSource('Paziente: Prendo Ramipril 5 mg e aspirina 100 mg.', ramipril, catalog);
    assert.deepEqual(aspirin.candidates.map(item => item.kind === 'candidate' && item.value),
        [{ kind: 'therapy', atc: 'C09AA05', status: 'active', dose: 5, unit: 'mg' }]);
    assert.equal(aspirin.unrepresented, true);
    for (const text of ['Prendo aspirina 100 mg e Ramipril.', 'Prendo Ramipril e aspirina 100 mg.', 'Ramipril con aspirina 100 mg.']) {
        const source = reviewedVisitSource(text, ramipril, catalog);
        assert.doesNotMatch(JSON.stringify(source.candidates), /"dose":100/u, text);
        assert.equal(source.unrepresented, true, text);
    }
    assert.deepEqual(values('Medico: Ramipril 5 mg, no 10 mg.', ramipril),
        [{ kind: 'therapy', atc: 'C09AA05', status: 'active', dose: 10, unit: 'mg' }]);
    assert.equal(reviewedVisitSource('Medico: Ramipril 5 mg, no 10 mg.', ramipril, catalog).unrepresented, false);
    assert.equal(reviewedVisitSource('Medico: Ramipril 5 mg e poi ramipril 10 mg.', ramipril, catalog).candidates.length, 0);
});

test('a suspension said about another drug never stops the drug of a different clause', () => {
    const ramipril = [{ atc: 'C09AA05', names: ['Ramipril'] }];
    const active = { kind: 'therapy', atc: 'C09AA05', status: 'active', dose: 5, unit: 'mg' };
    for (const text of ['Ramipril 5 mg e sospendiamo l\'aspirina.', 'Sospendiamo l\'aspirina e continuiamo Ramipril 5 mg.',
        'Ramipril 5 mg, mentre l\'aspirina la sospendiamo.', 'Ramipril 5 mg ma interrompiamo l\'aspirina.']) {
        const source = reviewedVisitSource(text, ramipril, catalog);
        assert.deepEqual(source.candidates.map(item => item.kind === 'candidate' && item.value), [active], text);
        assert.equal(source.unrepresented, true, text);
    }
    for (const text of ['Sospendiamo l\'aspirina e il Ramipril.', 'Sospendiamo l\'aspirina e il Ramipril 5 mg.',
        'Ramipril e aspirina li sospendiamo.', 'Ramipril 5 mg e aspirina sospesi.']) {
        const source = reviewedVisitSource(text, ramipril, catalog);
        assert.doesNotMatch(JSON.stringify(source.candidates), /"status"/u, text);
        assert.equal(source.unrepresented, true, text);
    }
    for (const text of ['Sospendiamo Ramipril.', 'Ramipril 5 mg sospeso.', 'Ha sospeso il Ramipril.']) {
        const source = reviewedVisitSource(text, ramipril, catalog);
        const statuses = source.candidates.map(item => item.kind === 'candidate' && 'status' in item.value && item.value.status);
        assert.deepEqual(statuses, ['stopped'], text);
        assert.equal(source.unrepresented, false, text);
    }
});

test('several chart rows of the same drug count as one drug', () => {
    const history = [{ atc: 'C09AA05', names: ['Ramipril'] }, { atc: 'C09AA05', names: ['Ramipril', 'ramipril'] }];
    const source = reviewedVisitSource('Paziente: Prendo Ramipril 5 mg.', history, catalog);
    assert.deepEqual(source.candidates.map(item => item.kind === 'candidate' && item.value),
        [{ kind: 'therapy', atc: 'C09AA05', status: 'active', dose: 5, unit: 'mg' }]);
    assert.equal(source.unrepresented, false);
});

test('measures keep the contract units and limits, and decimals do not split a sentence', () => {
    assert.deepEqual(values('Medico: Pressione 140 su 85. Frequenza 72. Saturazione 97. Temperatura 36.8 gradi. Peso 71,5 kg.'), [
        { kind: 'measurement', loinc: '8480-6', value: 140, unit: 'mm[Hg]' },
        { kind: 'measurement', loinc: '8462-4', value: 85, unit: 'mm[Hg]' },
        { kind: 'measurement', loinc: '8867-4', value: 72, unit: '/min' },
        { kind: 'measurement', loinc: '59408-5', value: 97, unit: '%' },
        { kind: 'measurement', loinc: '8310-5', value: 36.8, unit: 'Cel' },
        { kind: 'measurement', loinc: '29463-7', value: 71.5, unit: 'kg' },
    ]);
    assert.deepEqual(reviewedVisitSource('Medico: Saturazione 140.', drugs, catalog), { candidates: [], unrepresented: true });
});

test('a sentence without a reliable representation stays local and makes the source partial', () => {
    const source = reviewedVisitSource('Paziente: Mi chiamo Nomeqaf Inventato.\nMedico: Pressione 130 su 80.', drugs, catalog);
    assert.equal(source.unrepresented, true);
    assert.equal(source.candidates.length, 2);
    assert.doesNotMatch(JSON.stringify(source), /Nomeqaf|Inventato|chiamo/u);
    assert.equal(reviewedVisitSource('Medico: Pressione 130 su 80.', drugs, catalog).unrepresented, false);
    assert.equal(reviewedVisitSource('Paziente: Ramipril e metformina 10 mg.', drugs, catalog).candidates.length, 0);
    assert.equal(reviewedVisitSource('Paziente: Ramipril 10 mg.', drugs, () => false).candidates.length, 0);
    assert.equal(reviewedVisitSource('Paziente: Aspirina 100 mg.', drugs, catalog).unrepresented, true);
});

test('the candidates stop at the size the Web consent accepts', () => {
    const source = reviewedVisitSource(Array.from({ length: 40 }, () => 'Frequenza 70.').join(' '), drugs, catalog);
    assert.equal(source.candidates.length, MAX_VOICE_CANDIDATES);
    assert.equal(source.unrepresented, true);
});

test('the chat can ask for the recorded visit but cannot supply its facts', () => {
    assert.equal(startArguments.safeParse({ operation: 'recorded_visit' }).success, true);
    assert.equal(startArguments.safeParse({ operation: 'recorded_visit', segments: [{ kind: 'tangent' }] }).success, false);
});

test('a drug named as the cause of a reaction or intolerance is never proposed as a therapy', () => {
    const chart = [{ atc: 'C09AA05', names: ['Ramipril'] }, { atc: 'A10BA02', names: ['Metformina'] },
        { atc: 'R05DA04', names: ['Codeina'] }, { atc: 'N02BA01', names: ['Aspirina'] },
        { atc: 'J01CE01', names: ['Penicillina', 'penicilline'] }, { atc: 'J01CA04', names: ['Amoxicillina'] }];
    const known = (system: string, code: string) => system === 'ATC' && chart.some(drug => drug.atc === code);
    for (const text of ['Ha avuto nausea con la codeina.', 'Nausea da codeina.', 'Riferisce nausea da codeina 30 mg.',
        'Orticaria dopo aspirina.', 'È intollerante alla metformina.', 'Intolleranza alla codeina.', 'Allergia a penicilline.',
        'Rash da amoxicillina.', 'Orticaria con aspirina.', 'Effetti collaterali con la metformina.',
        'La codeina non la tollera.', 'Ha avuto vomito, dovuto alla codeina.', 'Pressione 130 su 80, nausea da codeina.']) {
        const source = reviewedVisitSource(text, chart, known);
        assert.doesNotMatch(JSON.stringify(source.candidates), /"therapy"/u, text);
        assert.equal(source.unrepresented, true, text);
    }
    const mixed = reviewedVisitSource('Prende Ramipril 5 mg, riferisce nausea da codeina.', chart, known);
    assert.deepEqual(mixed.candidates.map(item => item.kind === 'candidate' && item.value),
        [{ kind: 'therapy', atc: 'C09AA05', status: 'active', dose: 5, unit: 'mg' }]);
    assert.equal(mixed.unrepresented, true);
    const unknownCause = reviewedVisitSource('Prende Ramipril 5 mg, riferisce nausea da codeina.', [chart[0]], known);
    assert.deepEqual(unknownCause.candidates.map(item => item.kind === 'candidate' && item.value),
        [{ kind: 'therapy', atc: 'C09AA05', status: 'active', dose: 5, unit: 'mg' }]);
    assert.equal(unknownCause.unrepresented, true);
    for (const [text, status, dose] of [['Prende la metformina 500 mg.', 'active', 500], ['Continua la codeina 30 mg.', 'active', 30],
        ['Sospendiamo la metformina.', 'stopped', null], ['Aspirina 100 mg ben tollerata.', 'active', 100]] as const) {
        const source = reviewedVisitSource(text, chart, known);
        assert.deepEqual(source.candidates.map(item => item.kind === 'candidate' && item.value.kind === 'therapy'
            && [item.value.status, item.value.dose]), [[status, dose]], text);
        assert.equal(source.unrepresented, false, text);
    }
});

test('a dose never turns a drug coordinated with a reaction into a therapy', () => {
    const chart = [{ atc: 'C09AA05', names: ['Ramipril'] }, { atc: 'R05DA04', names: ['Codeina'] },
        { atc: 'N02AX02', names: ['Tramadolo'] }, { atc: 'J01CE01', names: ['Penicillina'] }, { atc: 'J01CA04', names: ['Amoxicillina'] }];
    const known = (system: string, code: string) => system === 'ATC' && chart.some(drug => drug.atc === code);
    for (const text of ['Allergia alla penicillina e amoxicillina 500 mg.', 'Nausea con codeina e tramadolo 50 mg.',
        'Codeina e amoxicillina 500 mg hanno dato orticaria.', 'Codeina e Ramipril 5 mg hanno dato orticaria.',
        'Codeina 30 mg e amoxicillina hanno dato orticaria.', 'Allergia alla penicillina, amoxicillina 500 mg.',
        'Assume codeina e amoxicillina 500 mg che hanno dato orticaria.']) {
        const source = reviewedVisitSource(text, chart, known);
        assert.deepEqual(source.candidates, [], text);
        assert.equal(source.unrepresented, true, text);
    }
    const taken = reviewedVisitSource('Prende Ramipril 5 mg, allergia a penicillina e amoxicillina 500 mg.', chart, known);
    assert.deepEqual(taken.candidates.map(item => item.kind === 'candidate' && item.value),
        [{ kind: 'therapy', atc: 'C09AA05', status: 'active', dose: 5, unit: 'mg' }]);
    assert.equal(taken.unrepresented, true);
});

const spokenChart = [{ atc: 'C09AA05', names: ['Ramipril'] }, { atc: 'A10BA02', names: ['Metformina', 'metformin'] },
    { atc: 'C10AA05', names: ['Atorvastatina'] }, { atc: 'J01CA04', names: ['Amoxicillina'] }];
const spokenCatalog = (system: string, code: string) => system === 'ATC' && spokenChart.some(drug => drug.atc === code);
const analyze = (text: string) => analyzeReviewedVisitSource(text, spokenChart, spokenCatalog);

function abstains(text: string, reason: AbstentionReason, subject: ClinicalSubject) {
    const analysis = analyze(text);
    assert.deepEqual(analysis.candidates, [], text);
    assert.equal(analysis.unrepresented, true, text);
    assert.ok(analysis.abstentions.some(item => item.reason === reason && item.clinicalSubject === subject),
        `${text} ${JSON.stringify(analysis.abstentions)}`);
}

test('a drug the patient does not take or refuses is never proposed as active', () => {
    for (const text of ['Il paziente non prende più ramipril 5 mg.', 'Il ramipril 5 mg non lo prende.',
        'Il paziente rifiuta di iniziare atorvastatina 20 mg.',
        'Medico: Non assume più ramipril 5 mg.', 'Paziente: Non prendo ramipril 5 mg.', 'Ramipril 5 mg, mai assunto.',
        'Nega di assumere ramipril 5 mg.',
        'Non vuole la metformina 500 mg.', 'Il ramipril 5 mg no.', 'Non sospendiamo il ramipril.', 'He does not take metformin 500 mg.',
        'He doesn’t take metformin 500 mg.',
        'She refuses ramipril 5 mg.', 'He never took ramipril 5 mg.', 'No toma metformina 500 mg.', 'Il ne prend pas ramipril 5 mg.',
        'Nu mai ia metformina 500 mg.', 'Refuză ramipril 5 mg.', 'Ramipril 5 mg. Non lo prende.',
        'Medico: Ramipril 5 mg.\nPaziente: No.']) {
        abstains(text, 'negation_or_refusal', 'patient');
    }
    abstains('Medico: Prende il ramipril 5 mg?\nPaziente: No.', 'ambiguous_subject', 'unknown');
    abstains('Soția mea ia metformina 500 mg.', 'third_party', 'family_member');
    abstains('Infermiera: Prende ramipril 5 mg.', 'third_party', 'third_party');
    abstains('Badante: Io prendo ramipril 5 mg.', 'ambiguous_subject', 'unknown');
});

test('a denial keeps the measures of the other clauses and the corrections of the dose', () => {
    const denied = analyze('Pressione 130 su 80, non prende ramipril 5 mg.');
    assert.deepEqual(denied.candidates.map(item => item.kind === 'candidate' && item.value.kind), ['measurement', 'measurement']);
    assert.equal(denied.unrepresented, true);
    for (const text of ['Medico: Ramipril 5 mg, no 10 mg.', 'Medico: Ramipril 5 mg, no, dieci mg.',
        'Medico: No, continuiamo ramipril 10 mg.']) {
        const corrected = analyze(text);
        assert.deepEqual(corrected.candidates.map(item => item.kind === 'candidate' && item.value),
            [{ kind: 'therapy', atc: 'C09AA05', status: 'active', dose: 10, unit: 'mg' }], text);
        assert.deepEqual(corrected.abstentions, [], text);
    }
});

test('therapies and measures of another person never reach the patient', () => {
    for (const label of ['', 'Medico: ', 'Paziente: ']) {
        for (const text of ['Mia moglie prende metformina 500 mg.', 'Mia moglie ha la pressione 180 su 100.',
            'Mio padre prende ramipril 5 mg.',
            'My wife takes metformin 500 mg.', 'Mi esposa toma metformina 500 mg.', 'Ma femme prend metformina 500 mg.']) {
            abstains(label + text, 'third_party', 'family_member');
        }
        for (const text of ['Il vicino prende ramipril 5 mg.', 'Un terzo prende ramipril 5 mg.']) {
            abstains(label + text, 'third_party', 'third_party');
        }
    }
    abstains('Mia moglie è diabetica. Prende metformina 500 mg.', 'ambiguous_subject', 'unknown');
    assert.equal(analyze('Vive con la moglie. Pressione 130 su 80.').candidates.length, 2);
});

test('a speaker who is not the clinician or the patient never yields a fact', () => {
    const speakers: [label: string, role: SpeakerRole, reason: AbstentionReason, subject: ClinicalSubject][] = [
        ['Accompagnatore:', 'caregiver', 'ambiguous_subject', 'unknown'], ['Familiare:', 'caregiver', 'ambiguous_subject', 'unknown'],
        ['Moglie:', 'caregiver', 'ambiguous_subject', 'unknown'], ['Terza persona:', 'third_party', 'third_party', 'third_party'],
        ['Third party:', 'third_party', 'third_party', 'third_party'], ['SPEAKER_1:', 'unknown', 'speaker_role_conflict', 'unknown'],
        ['[SPEAKER_12]', 'unknown', 'speaker_role_conflict', 'unknown'], ['Ignoto:', 'unknown', 'speaker_role_conflict', 'unknown'],
        ['Unknown:', 'unknown', 'speaker_role_conflict', 'unknown'],
    ];
    for (const [label, role, reason, subject] of speakers) {
        for (const said of ['Io prendo ramipril 5 mg la mattina.', 'Mio padre prende ramipril 5 mg.', 'Pressione 130 su 80.',
            '\nPrendo ramipril 5 mg.']) {
            abstains(`${label} ${said}`, reason, subject);
            abstains(`Medico: Buongiorno. ${label} ${said}`, reason, subject);
        }
        assert.equal(analyze(`${label} Prendo ramipril 5 mg.`).turns[0]?.speakerRole, role, label);
    }
    assert.equal(analyze('Ignoto: Prendo metformina 500 mg.\nMedico: Ramipril 5 mg.').candidates.length, 1);
});

test('a phone call makes its whole turn unreliable', () => {
    for (const text of ['Medico: Lei continua amoxicillina 1 g. Scusi, mi dica pure.', 'Pronto? Telefonata, continua amoxicillina 1 g.',
        'Al telefono: amoxicillina 1 g.', 'Amoxicillina 1 g. Mi scusi un attimo.']) abstains(text, 'phone_call', 'unknown');
    assert.equal(analyze('Dopo il pronto soccorso continua amoxicillina 1 g.').candidates.length, 1);
});

test('a dose in doubt is never proposed as certain', () => {
    for (const text of ['Prendo atorvastatina 40 mg, non sono sicuro se 20 o 40.', 'Atorvastatina 20 o 40 mg.',
        'Atorvastatina 20 mg oppure 40 mg.',
        'Atorvastatina venti o quaranta mg.', 'Atorvastatina forse 10 mg.', 'Atorvastatina 20 mg, non ricordo se la sera.',
        'Atorvastatina 20 mg, not sure if 40.']) {
        abstains(text, 'unresolved_dose_conflict', 'patient');
    }
});

test('the analysis keeps who speaks, who reports and who the fact is about apart', () => {
    const analysis = analyze([
        'Medico: La moglie riferisce che prende ramipril 5 mg.',
        'Paziente: Nausea da metformina.',
        'SPEAKER_2: Buongiorno.',
        'Peso 70 kg.',
        'Medico: Peso 71 kg.',
    ].join('\n'));
    assert.deepEqual(analysis.turns.map(({ turnIndex, speakerRole, speakerProvenance }) => [turnIndex, speakerRole, speakerProvenance]), [
        [0, 'clinician', 'transcript_label'], [1, 'patient', 'transcript_label'], [2, 'unknown', 'diarized_estimated'],
        [3, 'unknown', 'unknown'], [4, 'clinician', 'transcript_label']]);
    assert.deepEqual(analysis.abstentions, [
        { turnIndex: 0, speakerRole: 'clinician', reporterRole: 'caregiver', clinicalSubject: 'family_member', reason: 'third_party',
            quote: 'La moglie riferisce che prende ramipril 5 mg' },
        { turnIndex: 1, speakerRole: 'patient', reporterRole: 'patient', clinicalSubject: 'patient', reason: 'reaction_or_intolerance',
            quote: 'Nausea da metformina' },
        { turnIndex: 2, speakerRole: 'unknown', reporterRole: 'unknown', clinicalSubject: 'unknown', reason: 'speaker_role_conflict',
            quote: 'Buongiorno' },
        { turnIndex: 3, speakerRole: 'unknown', reporterRole: 'unknown', clinicalSubject: 'unknown', reason: 'speaker_role_conflict',
            quote: 'Peso 70 kg' },
    ]);
    assert.deepEqual(analysis.candidates.map(item => item.kind === 'candidate' && item.value),
        [{ kind: 'measurement', loinc: '29463-7', value: 71, unit: 'kg' }]);
});

test('the source handed to the chat carries neither quotes nor turns', () => {
    const source = reviewedVisitSource('Mia moglie prende metformina 500 mg.', spokenChart, spokenCatalog);
    assert.deepEqual(source, { candidates: [], unrepresented: true });
});

const spokenValues = (text: string) => analyze(text).candidates.flatMap(item => item.kind === 'candidate' ? [item.value] : []);
const ramipril = (dose: number | null, status: 'active' | 'stopped' = 'active') =>
    ({ kind: 'therapy', atc: 'C09AA05', status, dose, unit: dose === null ? null : 'mg' });
const measured = (text: string) => spokenValues(text).flatMap(value => value.kind === 'measurement' ? [value.value] : []);

function yieldsNothing(text: string, ...reasons: AbstentionReason[]) {
    const analysis = analyze(text);
    assert.deepEqual(analysis.candidates, [], text);
    assert.equal(analysis.unrepresented, true, text);
    assert.ok(!reasons.length || analysis.abstentions.some(item => reasons.includes(item.reason)),
        `${text} ${JSON.stringify(analysis.abstentions)}`);
}

test('a later sentence or turn that takes the therapy back withdraws it', () => {
    for (const reply of ['Non lo prendo più.', 'Non prendo ramipril.', 'Non lo assumo.', 'Lo rifiuto.', 'L\'ho smesso.', 'L’ho sospeso.',
        'Ho smesso.',
        'L\'ha sospeso.', 'È stato sospeso.', 'Non più.', 'Mai.', 'No.', 'Beh, no.', 'Non l\'ho mai preso.',
        'No, guardi, in realtà non lo prendo più da tre mesi.',
        'Guardi, le dico la verità, sono ormai diversi mesi che non lo prendo più.', 'He doesn\'t take it.', 'Nu iau.',
        'Je ne le prends pas.',
        'Ramipril e metformina li ho sospesi.', 'Non prendo più farmaci.', 'Lo sospendiamo.', 'Non prendo più da tre mesi.',
        'No, prendo aspirina.', 'Ha smesso il mese scorso.', 'Ho smesso l\'anno scorso.']) {
        for (const before of ['Medico: Prende ramipril 5 mg.\nPaziente: ', 'Ramipril 5 mg. ', 'Ramipril 5 mg. Ramipril 5 mg. ']) {
            yieldsNothing(before + reply, 'negation_or_refusal');
        }
    }
    for (const question of ['Giusto?', 'Vero?', 'È corretto?', 'Lo prende ancora?']) {
        yieldsNothing(`Medico: Prende ramipril 5 mg. ${question}\nPaziente: No.`, 'negation_or_refusal');
    }
    for (const reply of ['Lo prende mia moglie.', 'È di mia moglie.']) {
        yieldsNothing(`Medico: Prende ramipril 5 mg.\nPaziente: ${reply}`, 'third_party');
    }
    yieldsNothing('Ramipril 5 mg. Metformina 500 mg. Non li prendo più.', 'negation_or_refusal');
    yieldsNothing('Medico: Ramipril 5 mg.\nMoglie: Non lo prende più.', 'negation_or_refusal');
    for (const reply of ['Anzi 10 mg.', 'Anzi, 10.', 'No, 10 mg.', 'Scusi, dieci milligrammi.', 'Forse 10 mg.']) {
        yieldsNothing(`Ramipril 5 mg. ${reply}`, 'unresolved_dose_conflict');
    }
});

test('a denial about something else keeps the measures and the therapies already stated', () => {
    for (const denial of ['Nega dolore toracico.', 'Non prende farmaci.', 'Non usa ossigeno.', 'Non più febbre.', 'No allergie.',
        'Ha dolore? No.']) {
        assert.deepEqual(measured(`Pressione 130 su 80. ${denial}`), [130, 80], denial);
        assert.deepEqual(measured(`Frequenza 72. ${denial}`), [72], denial);
        assert.equal(analyze(`Frequenza 72. ${denial}`).unrepresented, true, denial);
    }
    for (const reply of ['No.', 'Beh, no.', 'Anzi 140 su 90.', 'No, 140 su 90.']) yieldsNothing(`Pressione 130 su 80. ${reply}`);
    assert.deepEqual(measured('Pressione 130 su 80. Anzi, pressione 140 su 90.'), [140, 90]);
    for (const denial of ['Non prende aspirina.', 'Nega dolore toracico.', 'Non usa ossigeno.', 'No allergie.', 'Ha tosse? No.',
        'Mia moglie non prende ramipril.',
        'Non lo sospendiamo.', 'Ha sospeso l\'aspirina.', 'Ha smesso di fumare.']) {
        assert.deepEqual(spokenValues(`Ramipril 5 mg. ${denial}`), [ramipril(5)], denial);
    }
    assert.deepEqual(spokenValues('Ramipril 5 mg. Ora iniziamo metformina 500 mg.').length, 2);
    assert.deepEqual(spokenValues('Ramipril 5 mg. E la metformina 500 mg? Non la prendo.'), [ramipril(5)]);
});

const UNDECLARED_LABELS = ['Parente', 'Assistente', 'OSS', 'Speaker A', 'Parlante 2', 'Voce 2', 'Interlocutore', 'Infermiera',
    '[Voce 2]', '**Voce 2**', '[00:12] Voce 2', 'Mario Rossi', 'Farmacista', 'Terapista', 'O.S.S.', 'S1', 'Voce 2 - donna',
    'Voce 2 – donna', 'Paziente 2', 'Nota di Maria', 'Dott. Bianchi', 'Inf. 2'];

test('a short label nobody declared never speaks for the patient', () => {
    for (const text of ['Fratello: Sì, buongiorno. Prendo ramipril 5 mg.', 'Caregiver (figlia): buongiorno. Io prendo ramipril 5 mg.',
        'Moglie del paziente: Buongiorno. Ho la pressione 180 su 100.', '[Voce 2] Prendo ramipril 5 mg.',
        ...UNDECLARED_LABELS.map(label => `${label}: Prendo ramipril 5 mg.`)]) {
        yieldsNothing(text);
        yieldsNothing(`Medico: Buongiorno. ${text}`);
        yieldsNothing(`${text}\nPressione 130 su 80.`);
        assert.equal(spokenValues(`${text}\nMedico: Ramipril 5 mg.`).length, 1, text);
    }
    for (const heading of ['S', 'O', 'A', 'P', 'Terapia', 'Terapia in atto', 'Nota', 'Esame', 'Diagnosi', 'Anamnesi',
        'Il paziente riferisce', 'Prescrizione', 'Nota di dimissione']) {
        assert.deepEqual(spokenValues(`${heading}: ramipril 5 mg.`), [ramipril(5)], heading);
        const headed = analyze(`Medico: Buongiorno. ${heading}: ramipril 5 mg.`);
        assert.deepEqual([headed.turns.length, headed.candidates.length], [1, 1], heading);
    }
    assert.deepEqual(measured('Pressione: 130 su 80. Frequenza: 72. Saturazione: 97. Temperatura: 36,8. Peso: 70 kg.'),
        [130, 80, 72, 97, 36.8, 70]);
    assert.deepEqual(analyze('Ramipril: 5 mg la mattina.').turns.map(turn => turn.text), ['Ramipril: 5 mg la mattina.']);
    assert.equal(spokenValues('La paziente: Prendo ramipril 5 mg.').length, 1);
});

test('after another person is named the turn stays theirs until the patient comes back', () => {
    for (const next of ['Metformina 500 mg.', 'Lei prende metformina 500 mg.', 'Sta prendendo metformina 500 mg.',
        'La pressione è 180 su 100.',
        'Buongiorno. Metformina 500 mg.', 'Vive con la figlia. Metformina 500 mg.']) {
        abstains(`Mia moglie è diabetica. ${next}`, 'ambiguous_subject', 'unknown');
        abstains(`Mia moglie è diabetica.\n${next}`, 'ambiguous_subject', 'unknown');
    }
    for (const back of [' Io prendo ramipril 5 mg.', ' Il paziente prende ramipril 5 mg.', ' L\'assistita prende ramipril 5 mg.',
        '\nPaziente: Ramipril 5 mg.', '\nMedico: Ramipril 5 mg.']) {
        assert.deepEqual(spokenValues(`Mia moglie è diabetica.${back}`), [ramipril(5)], back);
    }
    for (const company of ['Vive con la moglie.', 'Accompagnato dalla figlia.', 'Il paziente vive con la moglie e i figli.']) {
        assert.deepEqual(measured(`${company} Pressione 130 su 80.`), [130, 80], company);
    }
    yieldsNothing('Vive con la moglie che è diabetica. Metformina 500 mg.', 'ambiguous_subject');
});

test('conflicting statements about one drug leave no candidate for it', () => {
    for (const text of ['Medico: Ramipril 5 mg.\nPaziente: Ramipril 10 mg.', 'Ramipril 5 mg. Ramipril 10 mg. Ramipril 5 mg.',
        'Ramipril 5 mg. No, ramipril 10 mg.',
        'Ramipril 5 mg. Ramipril 10 mg e metformina 500 mg.']) yieldsNothing(text);
    yieldsNothing('Medico: Ramipril 5 mg.\nPaziente: Ramipril 10 mg.', 'unresolved_dose_conflict');
    for (const text of ['Ramipril 5 mg. Ramipril sospeso.', 'Ramipril sospeso. Ramipril 5 mg.',
        'Ramipril 5 mg. Sospendiamo ramipril e metformina.']) {
        yieldsNothing(text, 'negation_or_refusal');
    }
    assert.deepEqual(spokenValues('Ramipril 5 mg. Ramipril sospeso. Metformina 500 mg. Frequenza 72.').length, 2);
    for (const text of ['Ramipril 5 mg. Ramipril 5 mg.', 'Prende ramipril. Ramipril 5 mg.', 'Ramipril 5 mg. Continua ramipril.']) {
        assert.deepEqual(analyze(text).candidates.length, 1, text);
        assert.deepEqual(spokenValues(text), [ramipril(5)], text);
        assert.equal(analyze(text).unrepresented, false, text);
    }
    assert.deepEqual(spokenValues('Ramipril sospeso. Ramipril sospeso.'), [ramipril(null, 'stopped')]);
});

test('how often a dose is taken is not a doubt, and being ready is not a phone call', () => {
    for (const text of ['Ramipril 5 mg due o tre volte al giorno.', 'Ramipril 5 mg 2 o 3 volte al giorno.',
        'È pronto a continuare ramipril 5 mg.',
        'È pronto, continua ramipril 5 mg.', 'Dopo il pronto soccorso continua ramipril 5 mg.']) {
        assert.deepEqual(spokenValues(text), [ramipril(5)], text);
        assert.equal(analyze(text).unrepresented, false, text);
    }
    for (const text of ['Ramipril 5 mg. Pronto? Sì.', 'Pronto, ramipril 5 mg.', 'Medico: Ramipril 5 mg, pronto, chi parla.']) {
        abstains(text, 'phone_call', 'unknown');
    }
});

test('sixty thousand blanks cost a few milliseconds', () => {
    const text = `Ramipril 5 mg.${' '.repeat(60_000)}x`;
    const elapsed = Array.from({ length: 5 }, () => {
        const start = performance.now();
        analyze(text);
        return performance.now() - start;
    });
    assert.ok(Math.min(...elapsed) < 50, `${Math.min(...elapsed)}`);
});

test('long runs of blanks, repeated cues and labels do not stall the analysis', () => {
    const blanks = ' '.repeat(60_000);
    for (const text of [`Ramipril 5 mg.${blanks}Frequenza 72.`, `Ramipril 5${blanks}mg.`, `Medico:${blanks}Ramipril 5 mg.`,
        `Ramipril 5 mg.${blanks}\n${blanks.slice(0, 100)}Medico: Frequenza 72.`,
        'No. '.repeat(15_000), 'Frequenza 72. No. '.repeat(3_500), 'Voce 2 '.repeat(9_000), 'not '.repeat(15_000), 'no, '.repeat(15_000),
        'anzi '.repeat(12_000), 'non lo '.repeat(9_000),
        'moglie '.repeat(9_000), 'vive con la moglie '.repeat(3_300), 'non prendo '.repeat(5_500)]) {
        const start = performance.now();
        analyze(text);
        assert.ok(performance.now() - start < 1_000, `${text.slice(0, 20)} ${performance.now() - start}`);
    }
});

const FINISHED_REPLIES = ['L\'ho finito.', 'L’ho finito.', 'L\'ho finita.', 'L\'ha finito.', 'L\'abbiamo finito.', 'No, l\'ho finito.',
    'Li ho finiti.', 'Le ho finite ieri.',
    'L\'ho già finito.', 'L\'ho finito il mese scorso.', 'L\'ho terminato.', 'L\'ho esaurito.', 'Finito.', 'Finita.', 'Sì, finito.',
    'Ho finito.', 'È finito.', 'Mi è finito.',
    'Ho finito da una settimana.', 'Ho finito due giorni fa.', 'Scatola finita.', 'La scatola è finita.', 'Le compresse sono finite.',
    'Ho finito la scatola.',
    'Ho finito tutte le pastiglie.', 'Ho finito l\'ultima confezione.', 'Ho finito la cura.', 'Ho terminato la terapia.',
    'Ho finito il farmaco.', 'Ho finito di prenderlo.',
    'I ran out of it.', 'I\'ve run out.', 'I finished it.', 'I finished the box.', 'Finished.', 'Je l\'ai fini.', 'Je l\'ai terminé.',
    'J\'ai fini la boîte.',
    'Lo terminé.', 'Lo he terminado.', 'Se me acabó.', 'Terminé la caja.', 'L-am terminat.', 'Am terminat cutia.', 'S-a terminat.'];
const FINISHED_ELSEWHERE = ['Ho finito la visita.', 'Ho finito di lavorare.', 'Ho finito il lavoro.', 'Abbiamo finito.',
    'Abbiamo finito la visita.', 'Ho finito di mangiare.',
    'Ha finito la fisioterapia.', 'La visita è finita.', 'Ho finito la scatola di aspirina.', 'Ho quasi finito la scatola.',
    'Non ho ancora finito la scatola.',
    'I finished work.', 'We ran out of time.', 'J\'ai fini le travail.', 'Terminé el trabajo.', 'Am terminat vizita.'];

test('a drug said to be finished is never left as a current therapy', () => {
    for (const reply of FINISHED_REPLIES) {
        for (const before of ['Ramipril 5 mg. ', 'Medico: Prende ramipril 5 mg.\nPaziente: ',
            'Medico: Ramipril 5 mg. Lo prende ancora?\nPaziente: ']) {
            yieldsNothing(before + reply, 'negation_or_refusal');
        }
        assert.deepEqual(spokenValues(`${reply} Ramipril 5 mg.`), [ramipril(5)], reply);
    }
});

test('a drug named as finished is withdrawn even when the same sentence states its dose', () => {
    for (const text of ['Ho finito il ramipril.', 'Ho terminato il ramipril.', 'Ho finito ramipril 5 mg.', 'Ramipril 5 mg finito.',
        'Ramipril 5 mg, finito.', 'Il ramipril è finito.',
        'Il ramipril 5 mg l\'ho finito.', 'Ho finito la scatola di ramipril 5 mg.', 'Ho finito di prendere il ramipril.',
        'Ramipril 5 mg terminato il 3 marzo.',
        'I ran out of ramipril.', 'I finished my ramipril.', 'J\'ai fini le ramipril.', 'Am terminat ramipril.']) {
        yieldsNothing(text, 'negation_or_refusal');
        yieldsNothing(`Ramipril 5 mg. ${text}`, 'negation_or_refusal');
    }
    assert.deepEqual(spokenValues('Ramipril 5 mg. Ho finito la metformina.'), [ramipril(5)]);
    assert.deepEqual(spokenValues('Metformina 500 mg. Ramipril 5 mg. L\'ho finito.').length, 1);
    yieldsNothing('Metformina 500 mg. Ramipril 5 mg. Li ho finiti.', 'negation_or_refusal');
});

test('finishing something else keeps the therapies and finishing never withdraws a measure', () => {
    for (const ending of FINISHED_ELSEWHERE) {
        assert.deepEqual(spokenValues(`Ramipril 5 mg. ${ending}`), [ramipril(5)], ending);
        assert.deepEqual(measured(`Pressione 130 su 80. ${ending}`), [130, 80], ending);
    }
    for (const ending of FINISHED_REPLIES) assert.deepEqual(measured(`Pressione 130 su 80. ${ending}`), [130, 80], ending);
    assert.deepEqual(measured('Pressione 130 su 80, ho finito.'), [130, 80]);
    for (const text of ['Ramipril 5 mg, ho finito la visita.', 'Prendo ramipril 5 mg quando ho finito di mangiare.',
        'Ho finito la visita, continua ramipril 5 mg.']) {
        assert.deepEqual(spokenValues(text), [ramipril(5)], text);
    }
});

test('a suspension or a corrected dose said next to a reaction is not lost', () => {
    yieldsNothing('Ramipril 5 mg, li sospendiamo, allergia a penicilline.');
    assert.deepEqual(spokenValues('Nausea da codeina, prendo ramipril 5 mg, anzi 10 mg.'), [ramipril(10)]);
});

test('repeated finishing words and dose corrections do not stall the analysis', () => {
    const repeated = ['finito ', 'finito, ', 'l\'ho finito ', 'ho finito la ', 'ho finito la scatola di ', 'Ramipril 5 mg. Finito. ',
        'ramipril, ']
        .map(cue => cue.repeat(Math.floor(60_000 / cue.length)));
    for (const text of [...repeated, `Ramipril 5 mg ${'anzi '.repeat(10_000)}x 10 mg.`]) {
        const start = performance.now();
        analyze(text);
        assert.ok(performance.now() - start < 1_000, `${text.slice(0, 20)} ${performance.now() - start}`);
    }
});

test('forty repeated hesitations or corrections never stall the analysis', () => {
    for (const cue of ['scusi ', 'scusa ', 'scusi, ', 'scusi volevo dire ', 'mi correggo ', 'anzi ', 'no, ', 'beh ', 'ho ', 'gia ']) {
        for (const before of ['Ramipril 5 mg. ', 'Ramipril 5 mg ', 'L\'ho ']) {
            for (const after of ['dottore.', 'finito la x.', '10 x.']) {
                const start = performance.now();
                analyze(before + cue.repeat(40) + after);
                assert.ok(performance.now() - start < 100, `${before}${cue}${after} ${performance.now() - start}`);
            }
        }
    }
});

test('a chart name written between angle brackets is only text', () => {
    const chart = [{ atc: 'C09AA05', names: ['Ramipril', 'Foo <bar>', 'Test <unknown>', 'Dose <dose>'] }];
    for (const name of ['ramipril', 'Foo <bar>', 'Test <unknown>']) {
        const source = reviewedVisitSource(`Prendo ${name} 5 mg.`, chart, catalog);
        assert.deepEqual(source.candidates.map(item => item.kind === 'candidate' && item.value), [ramipril(5)], name);
        assert.equal(source.unrepresented, false, name);
    }
    assert.deepEqual(reviewedVisitSource('Dose 20 mg.', chart, catalog).candidates, []);
});

test('a therapy said to belong to somebody else is withdrawn', () => {
    for (const reply of ['Lo prende la mia vicina.', 'Lo prende il mio collega.', 'È della mia vicina.', 'L\'ha preso il mio collega.',
        'Lo prende una mia amica.', 'Lo prende la signora del piano di sopra.', 'È del mio inquilino.']) {
        yieldsNothing(`Ramipril 5 mg. ${reply}`, 'third_party');
        yieldsNothing(`Medico: Ramipril 5 mg.\nPaziente: ${reply}`, 'third_party');
    }
    for (const reply of ['Lo prende la mattina.', 'Lo prende ogni sera.', 'Il collega ha fatto l\'ecografia.']) {
        assert.deepEqual(spokenValues(`Ramipril 5 mg. ${reply}`), [ramipril(5)], reply);
    }
});

test('a therapy interrupted, refused, past or used up is withdrawn in every language', () => {
    for (const reply of ['Da sospendere.', 'È da sospendere subito.', 'Smetta di prenderlo.', 'Lo togliamo.', 'Togliamolo.', 'Stop.',
        'Non più da marzo.', 'Da marzo non più.', 'Non più, dottore.', 'Mai preso in vita mia.', 'Quello no.', 'Credo di no.',
        'Non mi pare.', 'Scusi, no.', 'Lo prendevo anni fa.', 'L\'ho preso fino a marzo.', 'I don\'t take that anymore.',
        'No longer.', 'Ya no.', 'Dejé de tomarlo.', 'Nu-l iau.', 'Finito, dottore.', 'Ho finito il ciclo.', 'Non ne ho più.',
        'Sono senza.', 'Sono rimasto senza.', 'It\'s finished.', 'Il est fini.']) {
        yieldsNothing(`Ramipril 5 mg. ${reply}`, 'negation_or_refusal');
        yieldsNothing(`Medico: Ramipril 5 mg.\nPaziente: ${reply}`, 'negation_or_refusal');
    }
    for (const text of ['Prendevo ramipril 5 mg.', 'Usava ramipril 5 mg.', 'Ramipril 5 mg lo prendevo anni fa.']) {
        yieldsNothing(text, 'negation_or_refusal');
    }
    for (const reply of ['Mai preso aspirina.', 'Non lo togliamo.', 'Togliamo i punti.', 'Stop al fumo.', 'Sono senza fiato.',
        'Usava il bastone.', 'Ha tosse? Non ne ho più.', 'Ha vertigini? Credo di no.']) {
        assert.deepEqual(spokenValues(`Ramipril 5 mg. ${reply}`), [ramipril(5)], reply);
    }
});

test('a no answers the therapy unless the question opened another topic', () => {
    for (const question of ['Ancora?', 'Sbaglio?', 'Dico bene?', 'Tutti i giorni?', 'È la dose giusta?', 'Continua a prenderlo?',
        'Lo prende sempre?', 'Va bene?', 'Conferma?']) {
        yieldsNothing(`Medico: Ramipril 5 mg. ${question}\nPaziente: No.`, 'negation_or_refusal');
    }
    for (const question of ['Ha dolore?', 'Ha tosse?', 'Febbre?', 'Altri farmaci?', 'Prende aspirina?', 'È allergico?', 'Fuma?']) {
        assert.deepEqual(spokenValues(`Medico: Ramipril 5 mg. ${question}\nPaziente: No.`), [ramipril(5)], question);
        assert.deepEqual(measured(`Pressione 130 su 80. ${question} No.`), [130, 80], question);
    }
});

test('an answer about another person stays theirs across turns', () => {
    for (const visit of [
        ['Paziente: Mia moglie è diabetica.', 'Medico: E cosa prende sua moglie?', 'Paziente: Metformina 500 mg.'],
        ['Paziente: Mia moglie è diabetica.', 'Medico: Che cosa prende?', 'Paziente: Metformina 500 mg.'],
        ['Paziente: Il mio vicino è diabetico.', 'Medico: E lui cosa prende?', 'Paziente: Metformina 500 mg.'],
        ['Medico: Sua moglie sta bene?', 'Paziente: Sì.', 'Medico: Cosa prende?', 'Paziente: Metformina 500 mg.'],
        ['Mia moglie è diabetica. Io sto bene. Lei prende metformina 500 mg.'],
        ['Mia moglie è diabetica. Io sto bene. Prende metformina 500 mg.'],
    ]) yieldsNothing(visit.join('\n'), 'ambiguous_subject');
    for (const visit of [
        ['Mia moglie è diabetica.', 'Paziente: Io prendo ramipril 5 mg.'],
        ['Mia moglie è diabetica.', 'Medico: Ramipril 5 mg.'],
        ['Medico: Cosa prende sua moglie?', 'Paziente: Niente. Io prendo ramipril 5 mg.'],
        ['Medico: Sua moglie sta bene?', 'Paziente: Sì.', 'Medico: Ramipril 5 mg.'],
        ['Medico: Lei prende ramipril 5 mg.'],
        ['Il paziente vive con la moglie. Prende ramipril 5 mg.'],
    ]) assert.deepEqual(spokenValues(visit.join('\n')), [ramipril(5)], visit.join(' '));
});

test('a dose that was changed is never proposed as the current one', () => {
    for (const text of ['Ramipril 5 mg aumentato a 10 mg.', 'Ramipril da 5 mg a 10 mg.', 'Ramipril da 5 a 10 mg.',
        'Ramipril 5 mg, aumentato dal cardiologo a 10 mg.', 'Ramipril 5 mg la mattina e 10 mg la sera.', 'Ramipril 5 mg raddoppiato.',
        'Ramipril 5 mg. Lo aumentiamo a 10 mg.', 'Ramipril 5 mg. La dose è 10 mg.', 'Ramipril 5 mg. La dose giusta è 10.',
        'Ramipril 5 mg. Non 5 mg ma 10 mg.', 'Ramipril 5 mg. Non 5 ma 10.', 'Ramipril 5 mg. Ho sbagliato, sono 10.',
        'Ramipril 5 mg. Scusi, 10.', 'Ramipril 5 mg. Passiamo a 10 mg.', 'Ramipril 5 mg. Quanti milligrammi? Dieci.',
        'Medico: Ramipril 5 mg.\nPaziente: Dieci.']) {
        yieldsNothing(text, 'unresolved_dose_conflict');
    }
    for (const reply of ['Aumentiamo l\'aspirina a 100 mg.', 'La dose di aspirina è 100 mg.', 'Quante volte al giorno? Due.',
        'Due volte al giorno.', 'Frequenza 72.', 'Ho 80 anni.', 'Alle 10.']) {
        const [first] = spokenValues(`Ramipril 5 mg. ${reply}`);
        assert.deepEqual(first, ramipril(5), reply);
    }
    assert.deepEqual(spokenValues('Ramipril 5 mg, aspirina 100 mg.'), [ramipril(5)]);
});

const metformina = (dose: number, unit = 'mg') => ({ kind: 'therapy', atc: 'A10BA02', status: 'active', dose, unit });
const AMBIGUOUS_DOSES = ['1.000 mg', '1,000 mg', '1.500 mg', '1,500 mg', '1.250 mg', '1,250 mg', '4.000 UI', '4,000 UI', '10.000 UI',
    '1.000,5 mg', '1,000.5 mg', '1.000.000 UI', '1 000 000 UI', '1.000mg', '1 000 mg', '1 500 mg', '1\u00a0000 mg', '1\u202f000 mg'];

test('a dose whose separator may group thousands is never proposed, in any language', () => {
    for (const dose of AMBIGUOUS_DOSES) {
        for (const before of ['Metformina', 'Prendo metformina', 'I take metformin', 'Tomo metformina', 'Je prends metformine',
            'Iau metformina', 'Prende metformin', 'I take metformina', 'Medico: Metformina', 'Paziente: Prendo la metformina da']) {
            const text = `${before} ${dose}.`;
            const chart = [{ atc: 'A10BA02', names: ['Metformina', 'Metformin', 'Metformine'] }];
            const { candidates, unrepresented, abstentions } = analyzeReviewedVisitSource(text, chart, catalog);
            assert.deepEqual(candidates, [], text);
            assert.equal(unrepresented, true, text);
            assert.deepEqual(abstentions.map(({ reason }) => reason), ['unresolved_dose_conflict'], text);
        }
    }
});

test('whole doses and plain decimals keep their exact value', () => {
    for (const [said, dose] of [['1000', 1000], ['1500', 1500], ['850', 850], ['500', 500], ['1,0', 1], ['1.0', 1], ['2,5', 2.5],
        ['2.5', 2.5], ['1,25', 1.25], ['1.25', 1.25], ['12,5', 12.5], ['12.5', 12.5], ['0,25', 0.25], ['0.25', 0.25],
        ['0,125', 0.125], ['0.125', 0.125], ['0,075', 0.075], ['0.075', 0.075]] as const) {
        for (const text of [`Metformina ${said} mg.`, `Prendo metformina ${said}mg.`]) {
            const { candidates, unrepresented } = analyze(text);
            assert.deepEqual(candidates, [{ kind: 'candidate', dayOffset: 0, value: metformina(dose) }], text);
            assert.equal(unrepresented, false, text);
        }
    }
});

test('a weight with grouped digits is not proposed and plain measures are kept', () => {
    for (const weight of ['1.000 kg', '70.000 kg', '70,000 chili', '70 000 chilogrammi']) {
        yieldsNothing(`Peso ${weight}.`, 'unresolved_dose_conflict');
        assert.deepEqual(spokenValues(`Ramipril 5 mg. Peso ${weight}.`), [ramipril(5)], weight);
    }
    yieldsNothing('Peso ca70.000 kg.');
    for (const [text, expected] of [['Peso 70,5 kg.', [70.5]], ['Peso 70.5 kg.', [70.5]], ['Temperatura 37,5', [37.5]],
        ['Pressione 130 su 80.', [130, 80]]] as const) {
        assert.deepEqual(measured(text), expected, text);
        assert.equal(analyze(text).unrepresented, false, text);
    }
});

test('a grouped dose withdraws the earlier dose of its drug and nothing else', () => {
    for (const dose of AMBIGUOUS_DOSES) {
        for (const again of ['Metformina', 'Anzi', 'No,', 'Anzi, metformina', 'La dose è', 'Lo aumentiamo a', '']) {
            yieldsNothing(`Metformina 500 mg. ${again} ${dose}.`, 'unresolved_dose_conflict');
        }
        yieldsNothing(`Metformina ${dose}. Metformina 500 mg.`, 'unresolved_dose_conflict');
        assert.deepEqual(spokenValues(`Ramipril 5 mg. Metformina ${dose}.`), [ramipril(5)], dose);
        assert.deepEqual(spokenValues(`Ramipril 5 mg. ${dose} di aspirina.`), [ramipril(5)], dose);
        assert.deepEqual(measured(`Pressione 130 su 80. Metformina ${dose}.`), [130, 80], dose);
    }
});

test('grouped digits without a clinical unit leave the dose alone', () => {
    for (const steps of ['1.000 passi', '1,000 passi', '1 000 passi', '10.000 passi']) {
        const text = `Prendo ramipril 5 mg e faccio ${steps}.`;
        assert.deepEqual(spokenValues(text), [ramipril(5)], text);
        assert.equal(analyze(text).unrepresented, false, text);
    }
});

test('sixty thousand characters of grouped digits do not stall the analysis', () => {
    for (const group of ['1.000 ', '1.000', '1 000 ', '.000', ',000', ' 000', '1.000,5 ', '1.000 mg ', '1.000 kg ', '1', '1.000,']) {
        for (const before of ['', 'Metformina 1', 'Metformina 500 mg. Anzi 1', 'Peso 1']) {
            for (const after of ['', ' mg.', ' x.']) {
                const text = before + group.repeat(Math.floor(60_000 / group.length)) + after;
                const elapsed = Array.from({ length: 3 }, () => {
                    const start = performance.now();
                    analyze(text);
                    return performance.now() - start;
                });
                assert.ok(Math.min(...elapsed) < 150, `${before}|${group}|${after} ${Math.min(...elapsed)}`);
            }
        }
    }
});

test('a correction said without its unit never leaves the earlier dose standing', () => {
    for (const text of ['Metformina 500 mg, anzi 1.000.', 'Metformina 500 mg, anzi 1000.', 'Ramipril 5 mg, no 10.',
        'Ramipril 5 mg, scusi 10.', 'Ramipril 5 mg, anzi dieci.', 'Ramipril 5 mg, scusi, volevo dire 10.',
        'Ramipril 5 mg, no, sono 10.', 'Ramipril 5 mg (anzi 10).',
        'Ramipril 5 mg, anzi 10 mg, anzi 20.', 'Ramipril 5 mg, anzi 20, anzi 10 mg.', 'Ramipril 5 mg, anzi 10\nmg.',
        'Metformina 500 mg, anzi 1.000.000.', 'Metformina 500 mg, anzi 1 000.', 'Metformina 500 mg, anzi 1.000 milligrams.']) {
        yieldsNothing(text, 'unresolved_dose_conflict');
    }
    for (const [text, dose] of [['Ramipril 5 mg, anzi 10 mg.', 10], ['Ramipril 5 mg, no 10 mg.', 10], ['Ramipril 5 mg, scusi, 10 mg.', 10],
        ['Ramipril 5 mg, no 2 volte al giorno.', 5], ['Ramipril 5 mg, anzi da 3 mesi.', 5]] as const) {
        assert.deepEqual(spokenValues(text), [ramipril(dose)], text);
        assert.equal(analyze(text).unrepresented, false, text);
    }
});

test('a temperature with two or more decimals is never cut to its whole degrees', () => {
    for (const value of ['37.500', '37,500', '37,000', '37.000', '37.555', '37.55', '37.5000']) {
        for (const text of [`Temperatura ${value}`, `Temperatura ${value}.`, `Febbre: ${value}.`, `Temperatura di oggi ${value} gradi.`,
            `Temperatura ${value}, pressione 130 su 80.`, `Pressione 130 su 80, temperatura ${value}.`]) {
            yieldsNothing(text, 'unresolved_dose_conflict');
        }
        assert.deepEqual(measured(`Pressione 130 su 80. Temperatura ${value}.`), [130, 80], value);
        assert.deepEqual(spokenValues(`Ramipril 5 mg. Temperatura ${value}.`), [ramipril(5)], value);
    }
    for (const [text, expected] of [['Temperatura 37.', [37]], ['Temperatura 37,5.', [37.5]], ['Temperatura 37.5.', [37.5]],
        ['Febbre 38,2.', [38.2]], ['Temperatura 37, pressione 130 su 80.', [130, 80, 37]]] as const) {
        assert.deepEqual(measured(text), expected, text);
        assert.equal(analyze(text).unrepresented, false, text);
    }
});

test('grouped digits next to a drug are a doubtful dose even without a readable unit', () => {
    for (const said of ['1.000.', '1,000.', '1 000.', 'da 1.000.', 'compresse da 1.000.', '1.000 U.', '1.000 milligrams.', '1.000\nmg',
        '1.000 la mattina.', ': 1.000.', '1.000.000.']) {
        yieldsNothing(`Metformina ${said}`, 'unresolved_dose_conflict');
        yieldsNothing(`Metformina 500 mg. Metformina ${said}`, 'unresolved_dose_conflict');
        assert.deepEqual(spokenValues(`Ramipril 5 mg. Metformina ${said}`), [ramipril(5)], said);
    }
    yieldsNothing('Metformina, la dose è 1.000.', 'unresolved_dose_conflict');
    const split = analyze('Metformina 1.000\nmg e ramipril 5 mg.');
    assert.deepEqual(split.candidates.map(item => item.kind === 'candidate' && item.value), [ramipril(5)]);
    assert.equal(split.unrepresented, true);
    for (const said of ['500.', '1000.', '0,125.']) {
        const undosed = { kind: 'therapy', atc: 'A10BA02', status: 'active', dose: null, unit: null };
        assert.deepEqual(spokenValues(`Metformina ${said}`), [undosed], said);
    }
    assert.deepEqual(spokenValues('Prendo ramipril e faccio 1.000 passi.'), [ramipril(null)]);
});

test('a clinician who only acknowledges does not hand the therapy back to the patient', () => {
    for (const heard of ['Ah.', 'Capisco.', 'Ho capito.', 'Bene.', 'Sì.', 'Ok.', 'Certo.', 'Mhm.', 'Ecco.', 'Va bene.', 'Ah, ho capito.',
        'Sì, sì. Certo, signora.', 'Mi dispiace.', 'D\'accordo.', 'Ah...', 'Ah.\nMedico: Bene.']) {
        const before = `Paziente: Mia moglie è diabetica.\nMedico: ${heard}\n`;
        for (const next of ['Prende metformina 500 mg.', 'Lei prende metformina 500 mg.', 'Metformina 500 mg.',
            'Sì.\nPaziente: Metformina 500 mg.']) {
            abstains(`${before}Paziente: ${next}`, 'ambiguous_subject', 'unknown');
        }
        for (const next of ['Paziente: Io prendo ramipril 5 mg.', 'Medico: Ramipril 5 mg.', 'Paziente: Sì.\nMedico: Ramipril 5 mg.']) {
            assert.deepEqual(spokenValues(before + next), [ramipril(5)], `${heard} ${next}`);
        }
    }
    for (const heard of ['Ah.', 'Bene, grazie.']) {
        assert.deepEqual(spokenValues(`Medico: ${heard}\nPaziente: Prendo ramipril 5 mg.`), [ramipril(5)], heard);
    }
});

test('repeated corrections, groups and acknowledgements do not stall the analysis', () => {
    const before = ['', 'Ramipril 5 mg, ', 'Metformina ', 'Temperatura ', 'Paziente: Mia moglie è diabetica.\nMedico: '];
    for (const cue of ['anzi ', 'scusi ', 'scusi, ', 'anzi, no, ', '1.000 ', '1.000', '5 mg, anzi ', 'metformina da ', 'dose e ',
        'temperatura ', 'Ah. ', 'ah ', 'ah', 'h', 'mhm ', 'uhh ', 'ehh ', 'mi dispiace ', 'va bene ',
        'ho capito, ', '.', ', ', 'Medico: Ah.\n', 'e mezzo ', 'due', 'cento ', 'ramipril ', 'se inizi ', 'dovrei ', 'prima ', 'evita ']) {
        for (const start of before) {
            for (const after of ['', '10.', ' x']) {
                const text = start + cue.repeat(Math.floor(60_000 / cue.length)) + after;
                const began = performance.now();
                analyze(text);
                assert.ok(performance.now() - began < 1_000, `${start}|${cue}|${after} ${performance.now() - began}`);
            }
        }
    }
});

test('frasi che cambiano dose, persona o intenzione non diventano terapie o misure', () => {
    for (const text of ['Ramipril 2 mg e mezzo', 'Metformina un grammo e mezzo', 'Ramipril due e mezzo', 'Peso 72 chili e mezzo', 'Temperatura 38 e mezzo', 'Temperatura 37 500',
        'Evitiamo ramipril 5 mg', 'Ramipril controindicato', 'Prende ramipril 5 mg. Evitiamo il ramipril', 'Se la pressione sale iniziamo ramipril 5 mg',
        'Iniziamo ramipril 5 mg se la pressione sale', 'Dovrei iniziare ramipril 5 mg', 'Prima ramipril 5 mg, ora altro', 'Prendo ramipril 5 mg. Non ricordo se lo prendo',
        'Un signore del mio palazzo prende ramipril 5 mg', 'Un mio amico prende ramipril 5 mg', 'Prende ramipril 5 mg. Ho sbagliato paziente', 'Metformina duecentocinquanta mg',
        'Ramipril 5 mg al giorno, anzi 10.', 'Ramipril 5 mg al giorno, mi correggo, 10', 'Ramipril 5 mg, o meglio 10', 'Metformina 500 mg la mattina e 1.000 la sera',
        'Metformina 1 compressa da 1.000', 'Ramipril 5 mg, controindicato', 'Ramipril 5 mg, da evitare', 'Evitare assolutamente ramipril 5 mg', 'Se sale la pressione diamo ramipril 5 mg',
        'Ramipril 5 mg la mattina e 10 la sera', 'Ramipril 5 mg la mattina e 2 la sera', 'Ramipril 5 mg, intendevo 10', 'Pressione 130 su 80, anzi 150 su 90', 'Temperatura 38 virgola 5', 'Leviamo ramipril 5 mg', 'Lasciamo perdere ramipril 5 mg',
        'Mia moglie ha la pressione alta. Le prendo la pressione ogni sera, pressione 150 su 90', 'Mia madre ha la febbre. Le prendo la temperatura, temperatura 38,5',
        'Accompagno mia madre. Prendo per lei ramipril 5 mg', 'Ramipril 5 mg è assolutamente controindicato', 'Iniziamo ramipril 5 mg solo se peggiora', 'Ramipril 5 mg. Scheda sbagliata', 'Potrebbe prendere ramipril 5 mg',
        'Ramipril 5 mg fino a ieri', 'In passato ramipril 5 mg', 'Ho confuso paziente, ramipril 5 mg', 'Paziente: Mio marito ha la pressione alta.\nMedico: Già.\nPaziente: Prende ramipril 5 mg.',
        'Paziente: Mio marito ha la pressione alta.\nMedico: Infatti.\nPaziente: Da anni.\nPaziente: Prende ramipril 5 mg.']) {
        assert.deepEqual(reviewedVisitSource(text, drugs, () => true), { candidates: [], unrepresented: true }, text);
    }
});

test('le cautele non tolgono le frasi chiare che somigliano a quelle dubbie', () => {
    const ramipril = { kind: 'therapy', atc: 'C09AA05', status: 'active', dose: 5, unit: 'mg' }, metformin = { ...ramipril, atc: 'A10BA02', dose: 500 };
    for (const text of ['Ramipril 5 mg alle otto e mezza', 'Ramipril 5 mg, evitare il sale', 'I FANS sono controindicati, prosegue ramipril 5 mg', 'Un signore di ottanta anni, prende ramipril 5 mg',
        'Iniziamo ramipril 5 mg', 'Ramipril 5 mg se ha la pressione alta', 'Vive con un amico. Prende ramipril 5 mg.', 'Ramipril 5 mg, controllo fra 10 giorni',
        'Iniziamo ramipril 5 mg, mi chiami se ha capogiri', 'Prende ramipril 5 mg. Valutiamo il ramipril la prossima volta se serve', 'Ramipril 5 mg, glicemie a casa 120 la mattina', 'Ramipril 5 mg, sta meglio, 130 su 80',
        'Dovrebbe continuare ramipril 5 mg', 'Vorrei confermare ramipril 5 mg', 'Prima il ramipril 5 mg e dopo colazione, oggi sta bene', 'Ramipril 5 mg e mezza pastiglia per dormire', 'Ramipril 5 mg e mezzo litro di acqua',
        'Ramipril 5 mg, facciamo 3 controlli a settimana', 'Ramipril 5 mg, meglio 1 compressa la sera', 'Ramipril 5 mg, da evitare i FANS', 'Le basta ramipril 5 mg', 'Se è d’accordo, iniziamo ramipril 5 mg',
        'Dovrebbe prendere ramipril 5 mg tutte le mattine', 'Prende ramipril 5 mg e sono controindicati i FANS', 'Evitare ramipril 5 mg a stomaco vuoto', 'Paziente: Ho sbagliato persona al telefono.\nMedico: Ramipril 5 mg']) assert.deepEqual(values(text), [ramipril], text);
    for (const text of ['Metformina 500 mg 1 compressa la mattina e 1 la sera', 'Metformina cinquecento mg due volte al giorno', 'Metformina 500 mg la mattina e 1 la sera', 'Metformina 500 mg la mattina e 500 la sera']) assert.deepEqual(values(text), [metformin], text);
});
