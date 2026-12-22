import test from 'node:test';
import assert from 'node:assert/strict';
import { reviewAgentFact } from './agent-visit-facts';

for (const [kind, name, values] of [
    ['diagnosis', 'fibrillazione atriale', { description: 'fibrillazione atriale' }],
    ['allergy', 'allergia alla penicillina', { substance: 'penicillina' }],
] as const) {
    for (const [prefix, expected] of [
        ['Il marito riferisce ', 'caregiver'], ['La figlia segnala ', 'caregiver'], ['La moglie racconta ', 'caregiver'],
        ['Il figlio riferisce che la paziente ha ', 'caregiver'], ['La paziente riferisce ', 'patient'],
        ['Riferisce ', 'patient'], ['Accompagnata dalla figlia, ', 'clinician'], ['Diagnosi di ', 'clinician'],
        ['La madre con ', null], ['Il padre ha ', null], ['Il marito riferisce di avere ', null],
        ['Il figlio riferisce che la madre ha ', null], ['Nega ', null], ['Esclusa ', null],
        ['La sorella riferisce di soffrire di ', null], ['Anamnesi familiare: ', null],
    ] as const) test(kind + ' ' + prefix + name, () => {
        const quote = prefix + name + ' nota';
        const fact = reviewAgentFact(kind, values, 'Data visita 12/12/2026\n' + quote, quote, 'nota-visita.pdf');
        assert.ok(fact);
        if (!expected) return assert.equal(fact.excluded, true);
        assert.deepEqual(fact.reviewBlockers, []);
        assert.deepEqual(fact.attestation, { status: 'reported', by: expected });
    });
    for (const [prefix, status] of [['Sospetta ', 'to_verify'], ['Diagnosi di ', 'documented']] as const) test(kind + ' ' + status, () => {
        const quote = prefix + name;
        const fact = reviewAgentFact(kind, values, 'Data visita 12/12/2026\n' + quote, quote, 'lettera.pdf');
        assert.equal(fact?.attestation?.status, status);
    });
}

for (const quote of ['Il padre è diabetico', 'Madre con ipertensione', 'Il marito riferisce di essere diabetico', 'Nega allergie']) {
    test(quote, () => {
        const allergy = quote === 'Nega allergie';
        const fact = reviewAgentFact(allergy ? 'allergy' : 'diagnosis', allergy ? { substance: 'allergie' } : { description: quote.split(' ').at(-1)! }, quote, quote, 'nota-visita.pdf');
        assert.equal(fact?.excluded, true);
    });
}

test('la gravità proposta deve comparire nel passaggio', () => {
    const quote = 'Riferisce allergia alla penicillina';
    const values = { substance: 'penicillina', severity: 'severe' };
    assert.ok(reviewAgentFact('allergy', values, quote, quote)?.reviewBlockers.length);
    const severe = quote + ' con reazione grave';
    assert.deepEqual(reviewAgentFact('allergy', values, severe, severe)?.reviewBlockers, []);
});

for (const [phrase, name, expected] of [
    ['Diabete mellito tipo 2, nega episodi ipoglicemici.', 'Diabete mellito tipo 2', 'clinician'],
    ['Diabete mellito tipo 2 senza complicanze.', 'Diabete mellito tipo 2', 'clinician'],
    ['Diabete mellito non insulino-dipendente.', 'Diabete mellito non insulino-dipendente', 'clinician'],
    ['Linfoma non Hodgkin in remissione.', 'Linfoma non Hodgkin', 'clinician'],
    ['Vive con la figlia, diabete mellito noto.', 'diabete mellito', 'clinician'],
    ['Secondo la figlia, il paziente soffre di epilessia.', 'epilessia', 'caregiver'],
    ['Epilessia nota riferita dalla figlia.', 'Epilessia', 'caregiver'],
    ['Diabete mellito in terapia.\n\nValutazione: Diabete mellito in terapia.', 'Diabete mellito', 'clinician'],
    ['Diabete mellito noto, non dispnea.', 'Diabete mellito', 'unclear'],
    ['Diabete mellito, nega di averne sofferto.', 'Diabete mellito', 'unclear'],
    ['Celiachia senza conferma istologica.', 'Celiachia', 'unclear'],
    ['Trombosi venosa, esclusa con ecodoppler.', 'Trombosi venosa', 'unclear'],
    ['Padre con Diabete mellito noto.\n\nPaziente con Diabete mellito noto.', 'Diabete mellito', 'unclear'],
    ['Trombosi venosa esclusa con ecodoppler.', 'Trombosi venosa', 'denied'],
    ['Ipertensione nota, nega diabete mellito.', 'diabete mellito', 'denied'],
    ['Non ha mai avuto diabete mellito.', 'diabete mellito', 'denied'],
    ['Vive con la figlia, affetta da epilessia.', 'epilessia', 'denied'],
    ['Secondo figlio affetto da epilessia.', 'epilessia', 'denied'],
    ['Secondo la figlia, la madre ha epilessia.', 'epilessia', 'denied'],
    ['In famiglia presente celiachia.', 'celiachia', 'denied'],
    ['Una collega ha la tubercolosi.', 'tubercolosi', 'denied'],
] as const) test(phrase, () => {
    const quote = phrase.includes('\n') ? name + (phrase.startsWith('Padre') ? ' noto' : ' in terapia') : phrase;
    const fact = reviewAgentFact('diagnosis', { description: name }, 'Data visita 12/12/2026\n' + phrase, quote, 'nota-visita.pdf');
    assert.ok(fact);
    assert.equal(fact.excluded, expected === 'denied');
    assert.equal(fact.reviewBlockers.length > 0, expected === 'denied' || expected === 'unclear');
    if (expected === 'clinician' || expected === 'caregiver') assert.deepEqual(fact.attestation, { status: 'reported', by: expected });
});

test('una sostanza non scritta nel passaggio resta ferma', () => {
    const quote = 'Riferisce allergia alla penicillina';
    assert.ok(reviewAgentFact('allergy', { substance: 'nichel' }, quote, quote)?.reviewBlockers.length);
});

for (const [fileName, attestation, source] of [
    ['nota-visita.pdf', { status: 'reported', by: 'clinician' }, 'clinician'],
    ['trascrizione-visita.pdf', { status: 'reported', by: 'clinician' }, 'clinician'],
    ['referto.pdf', { status: 'documented' }, 'document'],
] as const) test('il dettato del medico non vale come riscontro documentale: ' + fileName, () => {
    const diagnosis = 'Nota ipertensione arteriosa in trattamento.', therapy = 'Assume Metformina 500 mg due volte al giorno.';
    const text = ['Data visita 12/12/2026', diagnosis, therapy].join('\n');
    assert.deepEqual(reviewAgentFact('diagnosis', { description: 'ipertensione arteriosa' }, text, diagnosis, fileName)?.attestation, attestation);
    assert.equal(reviewAgentFact('therapy', { drugName: 'Metformina', dosage: '500 mg due volte al giorno' }, text, therapy, fileName)?.values.reportSource, source);
});
