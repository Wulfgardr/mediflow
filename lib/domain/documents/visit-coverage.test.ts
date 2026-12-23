import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseAifaCsv } from '../../aifa-catalog';
import { parseWhoTabulation } from '../../reference-data/icd11-embedded-parser';
import { createClinicalEntryIndex } from '../../clinical-entry-index';
import { visitCoverage, type VisitChart } from './visit-coverage';

const diagnoses = parseWhoTabulation(readFileSync('assets/reference-data/icd11/catalog.zip')).entries;
const { drugs } = parseAifaCsv(readFileSync('scripts/fixtures/aifa-confezioni-synthetic.csv', 'utf8'));
const index = createClinicalEntryIndex({ diagnoses, drugs, prosthetics: [], exemptions: [], scales: [] });
const met = { drugName: 'metformina', dosage: '', status: 'active' };
const ram = { drugName: 'ramipril', dosage: '5mg', status: 'active' };
type Case = [string, string[], VisitChart?];
const examples: Case[] = [
    ['Assume ramipril 5 mg. Diabete tipo 2', ['therapy','diagnosis']],
    ['Asma, ipertensione', ['diagnosis','diagnosis'], { therapies: [met] }],
    ['Nega allergia. Nessun segno di asma', []],
    ['Padre diabetico, madre in terapia', []],
    ['Allergia a penicillina, intolleranza a lattosio', ['allergy','allergy']],
    ['Paracetamolo se febbre, controllo fra 15 giorni', ['therapy','checkup']],
    ['Somministrazione in PS, sospetta asma', ['therapy','diagnosis']],
    ['Ramipril sospeso', ['therapy'], { therapies: [ram] }],
    ['Diabete. Assume metformina', [], { diagnoses: [{ description: 'Diabete' }], therapies: [met] }],
    ['La figlia riferisce che il paziente assume metformina', ['therapy']],
    ['IRC G5, rivalutare la funzione renale fra due mesi', ['diagnosis','checkup']],
    ['Opuscolo sul diabete. Assume Fantasina 20 mg', ['therapy']],
    ['Non prende più ramipril', ['therapy'], { therapies: [ram] }],
    ['La madre ha il diabete', []],
    ['S: Nega asma\nA: Ipertensione\nP: controllo tra un mese', ['diagnosis','checkup']],
    ['Farmaci: Fantasina 10 mg\nAllergie: nichel', ['therapy','allergy']],
];
const source = (text: string, sourceId = 'a') => ({ sourceId, visitId: '1', text });
const scan = (text: string, chart: VisitChart = {}) => visitCoverage([source(text)], chart, index);
function measure(cases: Case[]) {
    let tp = 0, fp = 0, fn = 0;
    const errors: string[] = [];
    for (const [text, expected, chart] of cases) {
        const missing = [...expected];
        for (const mention of scan(text, chart)) {
            assert.equal(text.slice(mention.start, mention.end), mention.quote);
            const i = missing.indexOf(mention.kind);
            if (i < 0) { fp++; errors.push(text + ' + ' + mention.kind); }
            else { tp++; missing.splice(i, 1); }
        }
        fn += missing.length;
        if (missing.length) errors.push(text + ' - ' + missing.join(', '));
    }
    return { tp, fp, fn, errors };
}
test('note di sviluppo', t => {
    const score = measure(examples);
    t.diagnostic(JSON.stringify(score));
    assert.deepEqual(score.errors, []);
});
test('stato, posologia, informatore, lettura e riferimenti', () => {
    assert.equal(scan('Assume ramipril 5 mg', { therapies: [ram] }).length, 0);
    assert.equal(scan('Assume ramipril 10 mg', { therapies: [ram] })[0]?.reason, 'different');
    assert.equal(scan('Ramipril sospeso', { therapies: [ram] })[0]?.reason, 'different');
    for (const dosage of ['5+5 mg', '10+5 mg', '2,5-5 mg', '5 mgx2', '2 cp da 5 mg']) assert.equal(scan('Assume ramipril 5 mg', { therapies: [{ ...ram, dosage }] })[0]?.reason, 'different', dosage);
    for (const dosage of ['5 mg 1/2 cp', '5 mg 1-0-1', '1 cp 5 mg']) assert.deepEqual(scan('Assume ramipril 5 mg', { therapies: [{ ...ram, dosage }] }), [], dosage);
    assert.equal(scan('Asma', { diagnoses: null })[0]?.reason, 'unreadable');
    assert.equal(scan(examples[9]![0])[0]?.reportedBy, 'caregiver');
    assert.equal(scan('Assume Fantasina 5 mg')[0]?.reason, 'uncertain');
    assert.deepEqual(scan(examples[6]![0]).map(m => m.reason), ['uncertain','uncertain']);
    const refs = visitCoverage([source('Asma'), source('Asma', 'b')], {}, index);
    assert.equal(refs.length, 1);
    assert.equal(refs[0]?.references.length, 2);
});

test('marca e principio, negazione estesa, stadio e decisioni legate alla fonte', () => {
    assert.equal(scan('Assume metformina 500 mg', { therapies: [{ ...met, drugName: 'Farmaco Città', dosage: '500mg' }] }).length, 0);
    assert.equal(scan('Nega asma, ipertensione').length, 0);
    assert.equal(scan('Madre con asma, ipertensione').length, 0);
    assert.equal(scan('IRC G5', { diagnoses: [{ description: 'IRC' }] })[0]?.label, 'IRC G5');
    const decision = { sourceId: 'a', quote: 'Asma', kind: 'diagnosis', label: 'Asma' };
    assert.equal(visitCoverage([source('Asma')], {}, index, [decision]).length, 0);
    assert.equal(visitCoverage([source('Asma', 'b')], {}, index, [decision]).length, 1);
});

const independent: Case[] = [
    ['Anamnesi: ipotiroidismo', ['diagnosis']],
    ['Fratello affetto da BPCO', []],
    ['Non assume metformina', []],
    ['Terapia: amoxicillina 1 g', ['therapy']],
    ['Riferita allergia ad amoxicillina', ['allergy']],
    ['P: programmare una visita cardiologica', ['service']],
    ['O: PA 145/85', ['observation']],
    ['A: emicrania. P: controllo in ottobre', ['diagnosis','checkup']],
    ['Il coniuge assume metformina 500 mg', []],
    ['Esami: emocromo, creatinina', ['service','service']],
    ['Nessuna intolleranza a farmaci', []],
    ['Sospetto scompenso cardiaco', ['diagnosis']],
    ['Assume Zelunex 2,5 mg ogni sera', ['therapy']],
    ['Vive sola', ['context']],
    ['Allergica al lattice', ['allergy']],
    ['Prosegue metformina 850 mg', [], { therapies: [{ ...met, dosage: '850 mg' }] }],
    ['BPCO e fibrillazione atriale', ['diagnosis','diagnosis']],
    ['Consegnato materiale informativo su ipertensione', []],
];
test('secondo gruppo indipendente', t => {
    const score = measure(independent);
    t.diagnostic(JSON.stringify(score));
    assert.deepEqual(score.errors, []);
});

test('dose e stato restano associati alla sostanza e alla proposta pendente', () => {
    const text = 'Assume amoxicillina 1 g e metformina 500 mg';
    assert.deepEqual(scan(text).map(m => [m.label, m.dosage]), [['amoxicillina', '1 g'], ['metformina','500 mg']]);
    const proposal = { pending: true, sourceId: 'a', label: 'Farmaco Città', quote: '', kind: 'therapy', dosage: '500mg' };
    assert.deepEqual(visitCoverage([source(text)], {}, index, [proposal]).map(m => m.label), ['amoxicillina']);
    assert.equal(visitCoverage([source(text)], {}, index, [{ ...proposal, dosage: '850 mg' }]).length, 2);
    assert.deepEqual(scan('Passa da metformina 500 mg a amoxicillina 1 g').map(m => [m.dosage, m.suspended]), [['500 mg', true], ['1 g', false]]);
    assert.equal(scan('Non prende più metformina', { therapies: [{...met, id: 'existing'}] })[0]?.therapyId, 'existing');
    assert.deepEqual(scan('P: metformina 5 UI e amoxicillina 6 gocce').map(m => m.dosage), ['5 UI','6 gocce']);
    assert.equal(scan('P: metformina 5 unità')[0]?.dosage, '5 unità');
    assert.equal(scan('La moglie riferisce che assume metformina')[0]?.reportedBy, 'caregiver');
    assert.equal(scan('Il paziente nega dolore ma prende metformina')[0]?.label, 'metformina');
    assert.equal(scan('Il padre è diabetico, il paziente è iperteso')[0]?.label, 'ipertensione');
});

test('ogni variante di allergia esclude la terapia anche con dose, elenco o intestazione su riga propria', () => {
    const labels = ['Allergie note', 'Allergie riferite', 'Allergie e intolleranze', 'Intolleranze alimentari', 'Reazioni allergiche', 'Allergie farmacologiche'];
    const variants = labels.flatMap(label => [label + ': ', label + ':\n', label + '\n', 'S: ' + label + ': ']);
    for (const prefix of [...variants, 'Reazione allergica a ', 'Reazione allergica all’', "Reazione allergica all'", 'Intollerante alla ']) {
        for (const drug of ['amoxicillina', 'metformina', 'Farmaco Città']) {
            for (const suffix of ['', ' 500 mg', ', metformina 5 mg', ' e amoxicillina']) {
                const text = prefix + drug + suffix;
                const found = scan(text);
                assert.ok(found.some(m => m.kind === 'allergy' && m.label === drug), text);
                assert.ok(found.every(m => m.kind !== 'therapy'), text);
            }
        }
    }
    assert.deepEqual(scan('Allergie note:\namoxicillina\nmetformina\nTerapia: amoxicillina 1 g').map(m => m.kind), ['allergy', 'allergy', 'therapy']);
});

test('le diagnosi italiane conservano il sintagma e restano da chiarire', () => {
    for (const label of ['bronchite cronica', 'sindrome di Sjögren', 'neuropatia periferica', 'stenosi del canale vertebrale', 'linfoma follicolare', 'vescica neurologica', 'leucopenia', 'tetraplegia', 'paraparesi spastica', 'anemia sideropenica']) {
        assert.deepEqual(scan('A: ' + label).map(m => [m.kind, m.label, m.reason]), [['diagnosis', label, 'uncertain']], label);
    }
    for (const text of ['Diagnosi e prognosi', 'Le visite sono state seguite con interesse', 'Dosi al limite', 'Organismo in salute', 'Uricemia 4 mg/dl', 'Sideremia 62', 'Ipnosi']) {
        assert.deepEqual(scan(text), [], text);
    }
});

test('sospetto e richiesta sono distinti e i familiari non diventano pazienti', () => {
    assert.deepEqual(scan('Sospetta pancreatite da confermare con TC addome').map(m => [m.kind, m.label]), [['diagnosis','pancreatite'], ['service','TC addome']]);
    assert.deepEqual(scan('Impegnativa per spirometria e radiografia torace').map(m => m.label), ['spirometria','radiografia torace']);
    assert.deepEqual(scan('Il fratello ha asma e assume metformina, la sorella prende amoxicillina').map(m => m.kind), []);
    assert.deepEqual(scan('Il fratello assume metformina e la sorella con amoxicillina 1 g').map(m => m.kind), []);
    assert.equal(scan('Ci sentiamo tra cinque giorni')[0]?.kind, 'checkup');
    assert.equal(scan('Metformina se nausea')[0]?.reason, 'uncertain');
    assert.equal(scan('Vitamina D 800 UI')[0]?.dosage, '800 UI');
    assert.equal(scan('Integratore di magnesio 200 mg')[0]?.kind, 'therapy');
    assert.deepEqual(scan('Carcinoma del fegato').map(m => m.kind), ['diagnosis']);
});

test('un farmaco del catalogo citato senza dose resta da chiarire', () => {
    assert.deepEqual(scan('Ipotiroidismo in metformina').filter(m => m.kind === 'therapy').map(m => [m.label, m.reason]), [['metformina', 'uncertain']]);
    assert.deepEqual(scan('Ha smesso la metformina per la nausea').map(m => [m.label, m.suspended]), [['metformina', true]]);
    assert.deepEqual(scan('Assume Fantasina 2,5 mg al mattino e metformina 500 mg').map(m => [m.label, m.dosage]), [['metformina', '500 mg'], ['Fantasina', '2,5 mg al mattino']]);
    assert.deepEqual(scan('Carcinoma della metformina').map(m => m.kind), ['diagnosis']);
});

test('una malattia allergica non è una sostanza e un nuovo verbo chiude l’elenco', () => {
    assert.deepEqual(scan("Il paziente ha asma allergico dall'infanzia").map(m => m.kind), ['diagnosis']);
    assert.deepEqual(scan('Shock anafilattico da amoxicillina').map(m => [m.kind, m.label]), [['allergy', 'amoxicillina']]);
    assert.deepEqual(scan('Intolleranza alle statine, quindi prende metformina 500 mg').map(m => [m.kind, m.label]), [['allergy', 'statine'], ['therapy', 'metformina']]);
    assert.deepEqual(scan('Orticaria dopo assunzione di amoxicillina, da considerarsi allergica').map(m => [m.kind, m.label]), [['allergy', 'amoxicillina']]);
    assert.deepEqual(scan('Intollerante alla metformina, che le dà nausea').map(m => m.label), ['metformina']);
    assert.ok(scan('Allergie: prende amoxicillina e compare orticaria').every(m => m.kind !== 'therapy'));
});

test('misure dettate per esteso e sintagmi diagnostici completi', () => {
    assert.deepEqual(scan('Pressione 130 su 70, saturazione 96, peso 62 chili').map(m => m.kind), ['observation', 'observation', 'observation']);
    for (const label of ['Sclerosi multipla', 'Artrite reumatoide', 'Insufficienza respiratoria', 'Tumore della mammella', 'Sindrome delle apnee notturne']) {
        assert.deepEqual(scan(label).map(m => m.label), [label], label);
    }
});
