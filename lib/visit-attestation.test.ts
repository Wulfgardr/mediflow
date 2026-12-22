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
        assert.deepEqual(fact.blockers, []);
        assert.deepEqual(fact.attestation, { status: 'reported', by: expected });
    });
    for (const [prefix, status] of [['Sospetta ', 'to_verify'], ['Diagnosi di ', 'documented']] as const) test(kind + ' ' + status, () => {
        const quote = prefix + name;
        const fact = reviewAgentFact(kind, values, 'Data visita 12/12/2026\n' + quote, quote, 'lettera.pdf');
        assert.equal(fact?.attestation?.status, status);
    });
}
