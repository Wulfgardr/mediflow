import test from 'node:test';
import assert from 'node:assert/strict';
import { patientSchema, diagnosisSchema } from './schemas.ts';
import { reviewAgentFact } from './agent-visit-facts.ts';

test('telefono e diagnosi descrittiva', () => {
    const diagnosis = { code: '', system: '', description: 'Descrizione sintetica' };
    assert.equal(patientSchema.parse({ firstName: 'Qax', lastName: 'Test', taxCode: 'A'.repeat(16), phone: '123', diagnoses: [diagnosis] }).phone, '123');
    for (const partial of [{ system: 'ICD-11' }, { code: 'BA00' }, { description: ' ' }]) {
        assert.equal(diagnosisSchema.safeParse({ ...diagnosis, ...partial }).success, false);
    }
});

for (const quote of ['Prescritto Farmaco se febbre', 'Si consiglia Farmaco', 'Prescritto Farmaco', 'Somministrato Farmaco in pronto soccorso', 'Assume Farmaco se dolore']) {
    test(quote, () => {
        const fact = reviewAgentFact('therapy', { drugName: 'Farmaco', status: 'active' }, 'Data visita 12/12/2026\n' + quote, quote)!;
        assert.notEqual(fact.values.status, 'active');
        assert.ok(fact.askPhysician.length || fact.blockers.length);
    });
}
test('assunzione riferita dal caregiver senza inizio noto', () => {
    const quote = 'Il caregiver riferisce che assume Farmaco';
    const fact = reviewAgentFact('therapy', { drugName: 'Farmaco' }, 'Data visita 12/12/2026\n' + quote, quote)!;
    assert.deepEqual(fact.blockers, []);
    assert.deepEqual([fact.values.status, fact.values.reportSource, fact.values.reportedOn, fact.values.startDate || null], ['active', 'caregiver', '2026-12-12', null]);
});

import { readFileSync } from 'node:fs';
import { parseWhoTabulation } from './reference-data/icd11-embedded-parser.ts';
import aliases from '../assets/reference-data/icd11/visit-aliases.json' with { type: 'json' };
import { normalizeVisitTitle, visitDiagnosisCodes } from './visit-diagnosis-codes.ts';
import { compareTherapies } from './domain/documents/therapy-evidence.ts';

const catalog = parseWhoTabulation(readFileSync('assets/reference-data/icd11/catalog.zip'));
const titles = new Map(catalog.entries.map(row => [row.code, row.title]));
const signal = new AbortController().signal;
const lookup = async (code: string) => titles.get(code);
for (const row of aliases.aliases) test('OMS ' + row.alias, async () => {
    assert.equal(catalog.manifest.releaseId, aliases.release);
    assert.equal(titles.get(row.code), row.title);
    const values = { description: row.alias, proposedCode: row.code };
    const quote = 'Diagnosi: ' + row.alias;
    const fact = reviewAgentFact('diagnosis', values, 'Data visita 12/12/2026\n' + quote, quote)!;
    assert.deepEqual(fact.blockers, []);
    const result = await visitDiagnosisCodes(fact.values, true, signal, lookup);
    assert.deepEqual(result?.options.map(option => option.code), [row.code, ...row.alternatives]);
    assert.equal(result?.clear?.code, row.alternatives.length || row.review ? undefined : row.code);
});
for (const description of ['amputazione', 'lesione cutanea', 'sospetto iperparatiroidismo secondario', 'insufficienza renale cronica', 'iperparatiroidismo secondario']) {
    test('Il codice esistente non basta per ' + description, async () => {
        const values = { description, subject: 'paziente', proposedCode: 'GB61.5' };
        assert.equal((await visitDiagnosisCodes(values, true, signal, lookup))?.clear, null);
    });
}
test('certezza incerta e sospensione esplicita', () => {
    const quote = 'Diagnosi: iperparatiroidismo secondario';
    assert.ok(reviewAgentFact('diagnosis', { description: 'iperparatiroidismo secondario', certainty: 'incerta' }, 'Data visita 12/12/2026\n' + quote, quote)?.blockers.length);
    const text = 'Ha sospeso Farmaco';
    const fact = reviewAgentFact('therapy', { drugName: 'Farmaco', status: 'suspended' }, 'Data visita 12/12/2026\n' + text, text)!;
    assert.deepEqual(fact.blockers, []);
    assert.equal(fact.values.documentedSuspension, 'true');
    const row = { id: 'a', drugName: 'Farmaco', status: 'active', version: 4 };
    const stop = { drugName: 'Farmaco', status: 'suspended', documentedSuspension: 'true' };
    assert.ok(compareTherapies([], stop).reason);
    assert.deepEqual(compareTherapies([row], stop).target, { therapyId: 'a', expectedVersion: 4 });
    assert.ok(compareTherapies([row, { ...row, id: 'b' }], stop).reason);
});

test('una terapia nuova non più in corso richiede l’inizio', () => {
    for (const status of ['suspended', 'completed']) {
        const drug = { drugName: 'Farmaco', dosage: '5 mg', status };
        assert.match(compareTherapies([], drug).reason!, /data di inizio/u);
        assert.equal(compareTherapies([], { ...drug, startDate: '2026-01-01' }).reason, undefined);
    }
    for (const status of ['active', 'unverified']) assert.equal(compareTherapies([], { drugName: 'Farmaco', status }).reason, undefined);
});

test('i titoli OMS non univoci offrono tutte le alternative', async () => {
    const grouped = Map.groupBy(catalog.entries, entry => normalizeVisitTitle(entry.title));
    const duplicates = [...grouped.values()].filter(rows => rows.length > 1).map(rows => rows.map(row => row.code));
    assert.deepEqual(aliases.ambiguousTitles, duplicates);
    for (const codes of duplicates) {
        const values = { subject: 'paziente', description: titles.get(codes[0]!)!, proposedCode: codes[0]! };
        const result = await visitDiagnosisCodes(values, true, signal, lookup);
        assert.equal(result?.clear, null);
        assert.deepEqual(result?.options.map(row => row.code), codes.filter(code => !code.startsWith('X')));
    }
});
test('una posologia al bisogno non annulla una dichiarazione esplicita di uso', () => {
    const quote = 'Alla visita risulta in uso Farmaco 500 mg al bisogno';
    const fact = reviewAgentFact('therapy', { drugName: 'Farmaco' }, 'Data visita 12/12/2026\n' + quote, quote)!;
    assert.equal(fact.values.status, 'active');
    assert.deepEqual(fact.blockers, []);
});

for (const [quote, source] of [
    ['Il paziente riferisce di assumere Farmaco', 'patient'],
    ['Il medico conferma che assume Farmaco', 'clinician'],
    ['Terapia domiciliare con Farmaco', 'document'],
] as const) test(quote, () => {
    const fact = reviewAgentFact('therapy', { drugName: 'Farmaco' }, 'Data visita 12/12/2026\n' + quote, quote)!;
    assert.deepEqual(fact.blockers, []);
    assert.deepEqual([fact.values.status, fact.values.reportSource, fact.values.startDate ?? null], ['active', source, null]);
});

for (const verb of ['Prende', 'Sta prendendo', 'In cura con', 'Continua', 'In trattamento con', 'Usa', 'Ha iniziato', 'Assume']) {
    test('Nota di visita: ' + verb, () => {
        const quote = verb + ' Farmaco al bisogno';
        const result = reviewAgentFact('therapy', { drugName: 'Farmaco' }, 'Data visita 12/12/2026\n' + quote, quote, 'nota-visita.pdf')!;
        assert.deepEqual(result.blockers, []);
        assert.deepEqual([result.values.status, result.values.reportSource], ['active', 'clinician']);
        assert.match(result.values.dosage!, /al bisogno/iu);
    });
}
for (const [quote, status, source] of [
    ['La figlia riferisce che assume Farmaco', 'active', 'caregiver'],
    ['Il paziente riferisce che prende Farmaco', 'active', 'patient'],
    ['Ha smesso Farmaco', 'suspended', undefined],
    ['Ha interrotto Farmaco', 'suspended', undefined],
] as const) test(quote, () => {
    const fact = reviewAgentFact('therapy', { drugName: 'Farmaco' }, 'Data visita 12/12/2026\n' + quote, quote, 'nota-visita.pdf')!;
    assert.deepEqual(fact.blockers, []);
    assert.deepEqual([fact.values.status, fact.values.reportSource], [status, source]);
});
for (const quote of ['La madre assume Farmaco', 'Dovrebbe assumere Farmaco', 'Inizia da domani Farmaco', 'Continua Farmaco se febbre', 'Usa Farmaco in PS']) test(quote, () => {
    const fact = reviewAgentFact('therapy', { drugName: 'Farmaco', status: 'active' }, 'Data visita 12/12/2026\n' + quote, quote)!;
    assert.ok(fact.blockers.length || fact.askPhysician.length);
});

for (const prefix of ['Madre con ', 'Il vicino ha ', 'Sospetto di ', 'Esclusa ']) test('Soggetto o contesto non certo: ' + prefix, async () => {
    const description = 'insufficienza renale cronica G5';
    const fact = reviewAgentFact('diagnosis', { description, proposedCode: 'GB61.5' }, prefix + description, description)!;
    assert.ok(fact.blockers.length);
});

test('un terzo che assume il farmaco non è un informatore', () => {
    for (const quote of ['Il caregiver assume Farmaco', 'Un amico usa Farmaco', 'La badante prende Farmaco']) {
        const fact = reviewAgentFact('therapy', { drugName: 'Farmaco' }, 'Data visita 12/12/2026\n' + quote, quote, 'nota-visita.pdf')!;
        assert.ok(fact.blockers.length, quote);
    }
});

test('una nota sul paziente non attesta che abbia riferito di persona', () => {
    const quote = 'Il paziente assume Farmaco';
    const fact = reviewAgentFact('therapy', { drugName: 'Farmaco' }, 'Data visita 12/12/2026\n' + quote, quote, 'nota-visita.pdf')!;
    assert.equal(fact.values.reportSource, 'clinician');
});

test('un alias esatto richiede riscontro e soggetto paziente', async () => {
    const values = { description: 'iperparatiroidismo secondario', proposedCode: '5A51.1' };
    assert.equal((await visitDiagnosisCodes(values, false, signal, lookup))?.clear, null);
    assert.equal((await visitDiagnosisCodes({ ...values, subject: 'familiare' }, true, signal, lookup))?.clear, null);
});
for (const [quote, description, blocked] of [
    ['Insufficienza renale cronica stadio 3a al terzo controllo', 'Insufficienza renale cronica stadio 3a', false],
    ['Blocco AV di terzo grado', 'Blocco AV di terzo grado', false],
    ['Dolore vicino al ginocchio', 'Dolore vicino al ginocchio', false],
    ['Un terzo ha ipertensione arteriosa', 'ipertensione arteriosa', true],
    ['La vicina ha ipertensione arteriosa', 'ipertensione arteriosa', true],
    ['Vicino di casa con ipertensione arteriosa', 'ipertensione arteriosa', true],
] as const) test(quote, () => {
    const fact = reviewAgentFact('diagnosis', { description }, 'Data visita 12/12/2026\n' + quote, description)!;
    assert.equal(Boolean(fact.blockers.length), blocked);
});
test('il familiare che parla di un altro familiare non è il paziente', () => {
    const quote = 'Il figlio riferisce che la madre assume ramipril';
    const fact = reviewAgentFact('therapy', { drugName: 'ramipril' }, 'Data visita 12/12/2026\n' + quote, quote, 'nota-visita.pdf')!;
    assert.ok(fact.blockers.length);
    assert.equal(fact.values.reportSource, 'caregiver');
});
for (const quote of ['Forse assume Farmaco', 'Da domani prende Farmaco', 'Potrebbe essere in cura con Farmaco', 'Dovrebbe essere in trattamento con Farmaco']) test(quote, () => {
    const fact = reviewAgentFact('therapy', { drugName: 'Farmaco' }, 'Data visita 12/12/2026\n' + quote, quote)!;
    assert.equal(fact.values.status, '');
    assert.deepEqual(fact.askPhysician, ['status']);
});

for (const [name, stored, drug, expected] of [
    ['dose nel nome della confezione', [['Apixaban 5 mg cpr', '1 cp ogni 12 ore', 'active']], ['apixaban', '5 mg', 'active'], 'equivalent'],
    ['dose diversa dal nome della confezione', [['Apixaban 5 mg cpr', '1 cp ogni 12 ore', 'active']], ['apixaban', '2,5 mg', 'active'], 'reason'],
    ['posologia nuova della stessa confezione', [['Apixaban 5 mg cpr', '1 cp ogni 12 ore', 'active']], ['apixaban', '5 mg 1 cp al mattino', 'active'], 'reason'],
    ['la sospensione non riscrive la dose', [['Ramipril', '5 mg al mattino', 'active']], ['ramipril', '2,5 mg', 'suspended'], { status: 'suspended' }],
    ['la riga sospesa non conta se una è attiva', [['Ramipril', '5 mg', 'active'], ['Ramipril', '10 mg', 'suspended']], ['ramipril', '7,5 mg', 'active'], 'reason'],
    ['5 mg non è contenuto in 2,5 mg', [['Ramipril', '2,5 mg una cp', 'active']], ['ramipril', '5 mg', 'active'], 'reason'],
    ['una terapia conclusa non è quella attuale', [['Ramipril', '5 mg', 'completed']], ['ramipril', '5 mg', 'active'], 'new'],
    ['dose diversa nel nome', [['Ramipril 5 mg', '1 cp/die', 'active']], ['Ramipril 10 mg', '1 cp/die', 'active'], 'reason'],
    ['dose diversa nel nome senza posologia', [['Ramipril 5 mg', '1 cp/die', 'active']], ['Ramipril 10 mg', '', 'active'], 'reason'],
    ['stessa dose nel nome, confezione indicata', [['Ramipril 5 mg', '1 cp/die', 'active']], ['RAMIPRIL 5MG 28 CPR', '', 'active'], 'equivalent'],
    ['confezione prima della dose', [['Ramipril 28 cpr 5 mg', '1 cp/die', 'active']], ['Ramipril 28 cpr 10 mg', '1 cp/die', 'active'], 'reason'],
    ['dose nel nome già nella posologia', [['Ramipril', '5 mg', 'active']], ['Ramipril 5 mg', '', 'active'], 'equivalent'],
    ['dose nel nome diversa dalla posologia', [['Ramipril', '5 mg', 'active']], ['Ramipril 10 mg', '', 'active'], 'reason'],
    ['dose nel nome assente dalla scheda', [['Ramipril', '', 'active']], ['Ramipril 5 mg', '', 'active'], 'reason'],
    ['la posologia non cancella la dose', [['Ramipril', '5 mg', 'active']], ['Ramipril 5 mg', '1 cp/die', 'active'], 'reason'],
    ['associazione con secondo dosaggio diverso', [['Olmesartan/amlodipina 40/5 mg', '1 cp', 'active']], ['Olmesartan/amlodipina 40/10 mg', '1 cp', 'active'], 'reason'],
    ['associazione con dosaggi invertiti', [['Perindopril/amlodipina 5 mg/10 mg', '1 cp', 'active']], ['Perindopril/amlodipina 10 mg/5 mg', '1 cp', 'active'], 'reason'],
    ['dosaggio senza unità', [['Eutirox 75', '1 cp', 'active']], ['Eutirox 100', '1 cp', 'active'], 'reason'],
    ['concentrazione percentuale', [['Betametasone 0,05%', '1 applicazione', 'active']], ['Betametasone 0,1%', '1 applicazione', 'active'], 'reason'],
    ['il numero nel nome non è la dose', [['Omega 3', '1 cp/die', 'active']], ['Omega 3', '2 cp/die', 'active'], 'reason'],
    ['il rapporto della miscela non è la dose', [['Insulina 70/30', '10 UI', 'active']], ['Insulina 70/30', '12 UI', 'active'], 'reason'],
    ['sospensione di una confezione diversa', [['Ramipril 5 mg', '1 cp/die', 'active']], ['Ramipril 10 mg', '', 'suspended'], 'reason'],
    ...['1 cp/die', '1 cp al mattino', '1 compressa al dì', '1 cp alle 8 e alle 20', '1 cp ore 8-20', '5 mg 1 volta al giorno', '5 mg x 2/die', '5 mg 30 minuti prima di colazione', '5 mg il lunedì', ''].map(stored =>
        [`posologia «${stored}» della stessa confezione`, [['Ramipril 5 mg', stored, 'active']], ['ramipril', '5 mg', 'active'], 'equivalent'] as const),
    ...['1/2 cp', 'mezza compressa', '2 cp/die', '20 gocce', '1-0-1', 'secondo schema', '5 mg a scalare', '5 mg 1 cp e 1/2', '5 mg 1/2 cp la sera'].map(stored =>
        [`posologia «${stored}» più ricca del solo dosaggio dettato`, [['Ramipril 5 mg', stored, 'active']], ['ramipril', '5 mg', 'active'], 'equivalent'] as const),
    ...['10 mgx2', '5 mg/ml', '5 mg/kg', '5 mg ogni 10 kg', '5 mg per 10 ml', '10 mg al mattino e 5 mg la sera', '5 mg al mattino e 10 mg la sera'].map(stored =>
        [`posologia «${stored}» che non equivale alla confezione`, [['Ramipril 5 mg', stored, 'active']], ['ramipril', '5 mg', 'active'], 'reason'] as const),
    ['posologia più ricca senza dose nel nome', [['Ramipril', '5 mg 1/2 cp', 'active']], ['Ramipril 5 mg', '', 'active'], 'equivalent'],
    ...['Ramipril', 'Ramipril 5 mg'].flatMap(pack => [['5+5 mg', '5 mg'], ['10+5 mg', '5 mg'], ['2,5-5 mg', '5 mg'], ['2,5 – 5 mg', '5 mg'], ['5 mg + 5 mg', '5 mg'], ['5/10 mg', '5 mg'], ['2 x 5 mg', '5 mg'], ['5 mgx2', '5 mg'], ['5 mg × 2 cp', '5 mg'], ['5 mg (10 mg la domenica)', '5 mg']]
        .map(([stored = '', dictated = '']) => [`«${dictated}» non è «${stored}» di ${pack}`, [[pack, stored, 'active']], ['ramipril', dictated, 'active'], 'reason'] as const)),
    ...[['10 e 5 μg', '5 μg'], ['2,5 a 5 μg', '5 μg'], ['10 oppure 5 μg', '5 μg'], ['10 μgx2', '5 μg'], ['10 µgx2', '5 μg']].flatMap(([stored = '', dictated = '']) => ['Eutirox', 'Eutirox 5 μg'].map(pack =>
        [`«${dictated}» non è «${stored}» di ${pack}`, [[pack, stored, 'active']], ['eutirox', dictated, 'active'], 'reason'] as const)),
    ...['1 cp da 5 mg e 1 cp', '1 cp e 1 cp da 5 mg', '1 cp da 5 mg al mattino e 1 cp la sera', '1 cp 5 mg e una compressa'].map(stored =>
        [`«5 mg» non è «${stored}»`, [['Ramipril', stored, 'active']], ['ramipril', '5 mg', 'active'], 'reason'] as const),
    ['due compresse senza dose nel nome', [['Ramipril', '2 cp da 5 mg', 'active']], ['ramipril', '5 mg', 'active'], 'reason'],
    ['due compresse della confezione nel nome', [['Ramipril 5 mg', '2 cp da 5 mg', 'active']], ['ramipril', '5 mg', 'active'], 'equivalent'],
    ['il solo dosaggio non riprende una terapia di un’altra confezione', [['Ramipril 10 mg', '1/2 cp', 'active']], ['ramipril', '5 mg', 'active'], 'reason'],
    ...[['1 cp e 1/2 cp', '1/2 cp'], ['1 cp al mattino e 2 cp la sera', '2 cp'], ['1/2 cp', '1 cp e 1/2 cp'], ['1 cp/die', '2 cp/die']].map(([stored = '', dictated = '']) =>
        [`«${dictated}» non è «${stored}»`, [['Ramipril 5 mg', stored, 'active']], ['ramipril', dictated, 'active'], 'reason'] as const),
    ['da verificare con la posologia completa', [['Ramipril', '5 mg', 'unverified']], ['ramipril', '5 mg/die', 'unverified'], 'reason'],
    ['da verificare e poi in corso', [['Ramipril', '5 mg', 'unverified']], ['ramipril', '5 mg', 'active'], { status: 'active' }],
    ['da verificare e poi in corso con la posologia completa', [['Ramipril', '5 mg', 'unverified']], ['ramipril', '5 mg/die', 'active'], 'reason'],
    ['da verificare più ricca e poi in corso', [['Ramipril 5 mg', '1/2 cp', 'unverified']], ['ramipril', '5 mg', 'active'], { status: 'active' }],
    ['da verificare senza posologia e poi con la posologia', [['Ramipril 5 mg', '', 'unverified']], ['Ramipril 5 mg', '1 cp/die', 'unverified'], 'reason'],
    ['due da verificare, una sola compatibile', [['Ramipril', '5 mg', 'unverified'], ['Ramipril', '10 mg', 'unverified']], ['ramipril', '5 mg', 'active'], { status: 'active' }],
    ['dose diversa da quella da verificare', [['Ramipril', '5 mg', 'unverified']], ['ramipril', '10 mg', 'active'], 'reason'],
    ['microgrammi scritti in altro modo', [['Levotiroxina 75 µg', '1 cp/die', 'active']], ['levotiroxina', '75 mcg', 'active'], 'equivalent'],
    ['associazione con la dose per intero', [['Olmesartan/amlodipina 40/5 mg', '1 cp', 'active']], ['Olmesartan/amlodipina', '40/5 mg', 'active'], 'equivalent'],
    ['associazione con la seconda dose sola', [['Olmesartan/amlodipina 40/5 mg', '1 cp', 'active']], ['Olmesartan/amlodipina', '5 mg', 'active'], 'reason'],
    ['confezione dubbia anche con una corrispondenza', [['Zeroprova', '5 mg', 'active'], ['Zeroprova compresse 10 mg', '10 mg', 'active']], ['Zeroprova', '5 mg', 'active'], 'reason'],
    ['stesso stato da verificare', [['Ramipril', '5 mg', 'unverified']], ['ramipril', '5 mg', 'unverified'], 'equivalent'],
    ['dose diversa da verificare', [['Ramipril', '5 mg', 'unverified']], ['ramipril', '10 mg', 'unverified'], 'reason'],
    ['da verificare ma già in corso', [['Ramipril', '5 mg', 'active']], ['ramipril', '5 mg', 'unverified'], 'reason'],
] as const) test('Terapia in scheda: ' + name, () => {
    const rows = stored.map(([drugName, dosage, status], id) => ({ id: String(id), drugName, dosage, status, version: 2 }));
    const [drugName, dosage, status] = drug;
    const result = compareTherapies(rows, { drugName, dosage, status });
    if (typeof expected === 'object') {
        assert.deepEqual(result.changes, expected);
        assert.deepEqual(result.target, { therapyId: '0', expectedVersion: 2 });
    } else assert.deepEqual([result.equivalent, Boolean(result.reason), Boolean(result.target)], [expected === 'equivalent', expected === 'reason', false]);
});

test('un ciclo passato equivalente non nasconde quello in corso con un altro inizio', () => {
    const drug = { drugName: 'Zeroprova', dosage: '5 mg', startDate: '2026-02-01', status: 'completed' };
    const result = compareTherapies([
        { ...drug, id: 'storico', version: 1 },
        { ...drug, id: 'corrente', version: 2, status: 'active', startDate: '2026-05-01' },
    ], drug);
    assert.ok(result.reason);
    assert.equal(result.equivalent, false);
    assert.equal(result.target, undefined);
});
