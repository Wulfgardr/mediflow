import assert from 'node:assert/strict';
import test from 'node:test';

import type { DossierDraftGroup, DossierDraftSource, DossierPatient } from './document-dossier-session';
import { allIdentityProposals, groupIdentityProposals, loneDocumentImage, newPatientDossierStart, undecidedReason } from './dossier-new-patient-entry';
import { birthDateMatchesTaxCode, isValidItalianTaxCode, taxCodeBirthDetails } from './patient-identity';
import { omocodicVariant, syntheticTaxCode } from './patient-identity.test-support.ts';

const CF = syntheticTaxCode('nuova-scheda');
const OTHER = syntheticTaxCode('altro-paziente');

function source(key: string, options: { codes?: string[]; kind?: 'pdf' | 'image'; size?: number; status?: DossierDraftSource['status']; text?: string; transcript?: boolean } = {}): DossierDraftSource {
    return {
        key, group: '.', relativePath: key, fileName: key, size: options.size ?? 2048, sha256: key,
        classification: { kind: options.kind ?? 'pdf', mediaType: options.kind === 'image' ? 'image/png' : 'application/pdf', extractable: true, reason: '' },
        extraction: { state: 'extracted', unitBasis: 'pages', units: [], ocrPageCount: 0 } as unknown as DossierDraftSource['extraction'],
        text: options.text ?? '', taxCodes: (options.codes ?? []).map((value) => ({ value, role: 'patient_cf' as const, checksumValid: true })),
        patientNames: [], documentDate: null as unknown as DossierDraftSource['documentDate'], facts: [],
        classificationResult: null as unknown as DossierDraftSource['classificationResult'], status: options.status ?? 'ready',
        file: { name: key, size: 2048, type: 'application/pdf', lastModified: 0, relativePath: key, read: async () => new Uint8Array(),
            ...(options.transcript ? { origin: 'visit-transcript' as const } : {}) },
    };
}
const group = (...sources: DossierDraftSource[]): DossierDraftGroup => ({ key: '.', sources });
const patient = (taxCode: string): DossierPatient => ({ id: `p-${taxCode}`, firstName: 'Xone', lastName: 'Sintetica', taxCode, diagnoses: [], exemptions: [] });

test('documenti di un paziente nuovo: la creazione parte dal PDF che porta il codice fiscale', () => {
    const start = newPatientDossierStart([group(source('esami.pdf'), source('lettera.pdf', { codes: [CF] }))], []);
    assert.deepEqual(start, { kind: 'create', groupKey: '.', sourceKey: 'lettera.pdf' });
});

test('fra più PDF dello stesso paziente la creazione parte da quello con più dati anagrafici', () => {
    const start = newPatientDossierStart([group(
        source('esami.pdf', { codes: [CF] }),
        source('lettera.pdf', { codes: [CF], text: 'Cognome: Sintetica\nNome: Enote\nData di nascita: 03/02/1950' }),
    )], []);
    assert.deepEqual(start, { kind: 'create', groupKey: '.', sourceKey: 'lettera.pdf' });
});

test('senza codice fiscale nei documenti la creazione parte dal primo PDF', () => {
    assert.deepEqual(newPatientDossierStart([group(source('referto.pdf'))], []), { kind: 'create', groupKey: '.', sourceKey: 'referto.pdf' });
});

test('due codici fiscali diversi fermano la creazione', () => {
    const start = newPatientDossierStart([group(source('a.pdf', { codes: [CF] }), source('b.pdf', { codes: [OTHER] }))], []);
    assert.deepEqual(start, { kind: 'review', reason: 'identity_blocked' });
});

test('un codice fiscale e la sua variante per omocodia fermano la creazione', () => {
    const variant = omocodicVariant(CF);
    assert.ok(isValidItalianTaxCode(variant));
    assert.notEqual(variant, CF);
    const start = newPatientDossierStart([group(source('a.pdf', { codes: [CF] }), source('b.pdf', { codes: [variant] }))], []);
    assert.deepEqual(start, { kind: 'review', reason: 'identity_blocked' });
});

test('un codice fiscale già in archivio propone la scheda esistente, non una nuova', () => {
    const start = newPatientDossierStart([group(source('lettera.pdf', { codes: [CF] }))], [patient(CF)]);
    assert.deepEqual(start, { kind: 'review', reason: 'existing_patient' });
});

test('senza un PDF leggibile entro il limite la creazione non parte', () => {
    assert.deepEqual(newPatientDossierStart([group(source('foto.png', { kind: 'image' }))], []), { kind: 'review', reason: 'no_pdf' });
    assert.deepEqual(newPatientDossierStart([group(source('grande.pdf', { size: 11 * 1024 * 1024 }))], []), { kind: 'review', reason: 'no_pdf' });
    assert.deepEqual(newPatientDossierStart([group(source('escluso.pdf', { status: 'excluded' }))], []), { kind: 'review', reason: 'several_groups' });
});

test('documenti in più gruppi restano alla scelta del medico', () => {
    const start = newPatientDossierStart([group(source('a.pdf')), { key: 'Altro', sources: [source('b.pdf')] }], []);
    assert.deepEqual(start, { kind: 'review', reason: 'several_groups' });
});

test('una sola foto segue la creazione da documento singolo', () => {
    assert.equal(loneDocumentImage([{ type: 'image/jpeg' }])?.type, 'image/jpeg');
    assert.equal(loneDocumentImage([{ type: 'image/jpeg' }, { type: 'application/pdf' }]), null);
    assert.equal(loneDocumentImage([{ type: 'application/pdf' }]), null);
});

const LETTER = 'Cognome: Sintetica\nNome: Enote\nData di nascita: 01/01/1980';

test('i testi sintetici usano la data di nascita codificata nel codice fiscale sintetico', () => {
    assert.equal(birthDateMatchesTaxCode(CF, '1980-01-01'), true);
});

test('le proposte d’anagrafica vengono da tutti i documenti del lotto, ognuna con il suo file', () => {
    const proposals = groupIdentityProposals(group(
        source('esami.pdf', { codes: [CF] }),
        source('lettera.pdf', { codes: [CF], text: LETTER }),
    ), 'lettera.pdf');
    assert.deepEqual(proposals.map((item) => [item.field, item.value, item.sourceName]), [
        ['taxCode', CF, 'lettera.pdf'], ['lastName', 'Sintetica', 'lettera.pdf'], ['firstName', 'Enote', 'lettera.pdf'], ['birthDate', '1980-01-01', 'lettera.pdf'],
    ]);
});

test('un solo gesto porta tutte le proposte concordi nei campi', () => {
    const proposals = groupIdentityProposals(group(
        source('lettera.pdf', { codes: [CF], text: LETTER }),
        source('referto.pdf', { codes: [CF], text: 'COGNOME: SINTETICA\nnato il 1/1/1980' }),
    ), 'lettera.pdf');
    assert.deepEqual(allIdentityProposals(proposals), {
        values: { taxCode: CF, lastName: 'Sintetica', firstName: 'Enote', birthDate: '1980-01-01' }, undecided: [], leftOut: [],
    });
});

test('due documenti con valori diversi per lo stesso campo: nessuna scelta, il campo resta da decidere', () => {
    const proposals = groupIdentityProposals(group(
        source('lettera.pdf', { codes: [CF], text: LETTER }),
        source('referto.pdf', { codes: [CF], text: 'Cognome: Sintetico\nData di nascita: 02/01/1980' }),
    ), 'lettera.pdf');
    assert.deepEqual(proposals.map((item) => [item.field, item.value, item.sourceName]), [
        ['taxCode', CF, 'lettera.pdf'], ['lastName', 'Sintetica', 'lettera.pdf'], ['lastName', 'Sintetico', 'referto.pdf'],
        ['firstName', 'Enote', 'lettera.pdf'], ['birthDate', '1980-01-01', 'lettera.pdf'], ['birthDate', '1980-01-02', 'referto.pdf'],
    ]);
    assert.deepEqual(allIdentityProposals(proposals), { values: { taxCode: CF, firstName: 'Enote' }, undecided: ['lastName', 'birthDate'], leftOut: [] });
});

test('una data di nascita che non corrisponde al codice fiscale proposto resta da decidere', () => {
    const cf = taxCodeBirthDetails(CF);
    assert.ok(cf);
    const relativeBirth = `19${String((cf.yearSuffix + 30) % 100).padStart(2, '0')}-01-15`;
    assert.equal(birthDateMatchesTaxCode(CF, relativeBirth), false);
    const proposals = groupIdentityProposals(group(
        source('lettera.pdf', { codes: [CF], text: 'Cognome: Sintetica\nNome: Enote' }),
        source('familiare.pdf', { text: `Data di nascita: ${relativeBirth.slice(8)}/${relativeBirth.slice(5, 7)}/${relativeBirth.slice(0, 4)}` }),
    ), 'lettera.pdf');
    assert.deepEqual(proposals.filter((item) => item.field === 'birthDate').map((item) => [item.value, item.sourceName]), [[relativeBirth, 'familiare.pdf']]);
    assert.deepEqual(allIdentityProposals(proposals), {
        values: { taxCode: CF, lastName: 'Sintetica', firstName: 'Enote' }, undecided: ['birthDate'], leftOut: [],
    });
    assert.equal(undecidedReason(proposals, 'birthDate'), 'birth-date-not-in-tax-code');
});

test('valori diversi per lo stesso campo hanno il loro motivo, anche per la data di nascita', () => {
    const proposals = groupIdentityProposals(group(
        source('lettera.pdf', { codes: [CF], text: LETTER }),
        source('referto.pdf', { codes: [CF], text: 'Cognome: Sintetico\nData di nascita: 02/01/1980' }),
    ), 'lettera.pdf');
    assert.equal(undecidedReason(proposals, 'lastName'), 'different-values');
    assert.equal(undecidedReason(proposals, 'birthDate'), 'different-values');
});

test('senza codice fiscale la data di nascita proposta non si confronta con nulla', () => {
    const proposals = groupIdentityProposals(group(source('lettera.pdf', { text: 'Cognome: Sintetica\nData di nascita: 03/02/1950' })), 'lettera.pdf');
    assert.deepEqual(allIdentityProposals(proposals), { values: { lastName: 'Sintetica', birthDate: '1950-02-03' }, undecided: [], leftOut: [] });
});

test('i documenti esclusi o illeggibili non propongono anagrafica', () => {
    const proposals = groupIdentityProposals(group(
        source('lettera.pdf', { codes: [CF], text: LETTER }),
        source('escluso.pdf', { status: 'excluded', text: 'Cognome: Diversa' }),
    ), 'lettera.pdf');
    assert.equal(allIdentityProposals(proposals).undecided.length, 0);
    assert.equal(proposals.some((item) => item.sourceName === 'escluso.pdf'), false);
});

const spokenNames = (text: string, transcript = true) => groupIdentityProposals(group(source('visita.pdf', { text, transcript })), 'visita.pdf')
    .filter((proposal) => proposal.field === 'lastName' || proposal.field === 'firstName')
    .map((proposal) => [proposal.field, proposal.value, proposal.excerpt]);

test('trascrizione di una visita: nome e cognome detti senza due punti diventano proposte con il passaggio', () => {
    assert.deepEqual(spokenNames('Medico: Mi dice cognome e nome?\nPaziente: Cognome Zsample. Nome Xone. Sono nata il 12 marzo 1951.'),
        [['lastName', 'Zsample', 'Cognome Zsample'], ['firstName', 'Xone', 'Nome Xone']]);
    assert.deepEqual(spokenNames('Paziente: Di cognome Zsample, di nome Xone Xdema.'),
        [['lastName', 'Zsample', 'cognome Zsample'], ['firstName', 'Xone Xdema', 'nome Xone Xdema']]);
    assert.deepEqual(spokenNames('Paziente: Il mio cognome è De Xset, il nome è Xone.'),
        [['lastName', 'De Xset', 'cognome è De Xset'], ['firstName', 'Xone', 'nome è Xone']]);
    assert.deepEqual(spokenNames('Paziente: Buongiorno, mi chiamo Xone Zsample.'),
        [['lastName', 'Zsample', 'mi chiamo Xone Zsample'], ['firstName', 'Xone', 'mi chiamo Xone Zsample']]);
    assert.deepEqual(spokenNames('Medico: La signora si chiama Xone Zsample, giusto?'),
        [['lastName', 'Zsample', 'si chiama Xone Zsample'], ['firstName', 'Xone', 'si chiama Xone Zsample']]);
    assert.deepEqual(spokenNames('Paziente: Cognome: Zsample. Nome: Xone.'),
        [['lastName', 'Zsample', 'Cognome: Zsample'], ['firstName', 'Xone', 'Nome: Xone']]);
});

test('trascrizione di una visita: il nome di un familiare non diventa una proposta per il paziente', () => {
    for (const text of [
        'Paziente: Il cognome di mia moglie è Zcase.',
        'Paziente: Mia moglie si chiama Xdema Zcase.',
        'Paziente: Mio figlio di nome Xset abita qui vicino.',
        'Paziente: Mia madre, di cognome Casoy, aveva il diabete.',
        'Medico: Suo marito come si chiama? Paziente: Mio marito si chiama Xform Zrow.',
        'Paziente: Il nome del farmaco è Ramipril.',
        'Paziente: Prendo il Ramipril. Cognome del medico di prima Zsample.',
        'Sono presenti i figli. Nome Xlist, cognome Casoy.',
    ]) assert.deepEqual(spokenNames(text), [], text);
    assert.deepEqual(spokenNames('Paziente: Mia moglie si chiama Xdema Zcase. Io mi chiamo Xform Zrow.'),
        [['lastName', 'Zrow', 'mi chiamo Xform Zrow'], ['firstName', 'Xform', 'mi chiamo Xform Zrow']]);
});

const spokenIdentity = (text: string) => groupIdentityProposals(group(source('visita.pdf', { text, transcript: true })), 'visita.pdf')
    .map((proposal) => [proposal.field, proposal.value]);

test('nascita nella visita differita, il passaggio conserva anche «del» e la data del medico resta fuori', () => {
    const text = 'Medico: Io sono nato il 10 marzo 1983. Paziente: Mi chiamo Xone Zsample. Sono nata il 12 marzo del 1951.';
    const offers = groupIdentityProposals(group(source('visita.pdf', { text, transcript: true })), 'visita.pdf');
    assert.deepEqual(offers.filter(item => item.field === 'birthDate').map(({ value, excerpt }) => [value, excerpt]),
        [['1951-03-12', 'nata il 12 marzo del 1951']]);
    assert.deepEqual(spokenIdentity('Paziente: Sono nata il 29 febbraio del 1951.'), []);
    assert.deepEqual(spokenIdentity('Paziente: Mio padre è nato il 3 maggio del 1947.'), []);
    assert.deepEqual(spokenIdentity('Medico: Sono nato il 3 maggio 1989.'), []);
    assert.deepEqual(spokenIdentity('Paziente: Sono nata il 4 marzo del 19512.'), []);
});

test('la presentazione del paziente con la data di nascita fornisce tre proposte separate', () => {
    for (const phrase of ["Buongiorno, sono Xdata Casoqak, sono nata l'8 aprile del 1964, non ho allergie.",
        'Buongiorno. Sono Xdata Casoqak. Sono nata l’8 aprile 1964.']) {
        assert.deepEqual(spokenIdentity('Paziente: ' + phrase), [['lastName', 'Casoqak'], ['firstName', 'Xdata'], ['birthDate', '1964-04-08']]);
        assert.deepEqual(spokenIdentity('Medico: ' + phrase), []);
    }
    const document = group(source('origine.pdf', { text: 'Sono Xdata Casoqak. Sono nata l’8 aprile 1964. Data di nascita 02/05/1950.' }));
    assert.deepEqual(groupIdentityProposals(document, 'origine.pdf').map(item => item.value), ['1950-05-02']);
    assert.deepEqual(spokenIdentity('Paziente: Sono nata l’11/2/1964.'), [['birthDate', '1964-02-11']]);
    assert.deepEqual(spokenIdentity('Paziente: Mia madre è nata l’11/2/1964.'), []);
    assert.deepEqual(spokenIdentity('Paziente: Sono nata l’31 aprile 1964.'), []);
    assert.deepEqual(spokenNames('Paziente: Sono Metformina Teva. Ne prendo due.'), []);
    assert.deepEqual(spokenNames('Paziente: Le pastiglie sono Metformina Teva. Sono nata il 10 marzo 1983.'), []);
    assert.deepEqual(spokenNames('Paziente: Sono Dottor Casoy, sono nato il 10 marzo 1983.'), []);
    assert.deepEqual(spokenNames('Paziente: Sono Xdata Casoqak. Medico: Sono nato il 10 marzo 1983.'), []);
    assert.deepEqual(spokenNames('Paziente: Sono Xdata Casoqak. Mia madre è nata il 10 marzo 1983.'), []);
    assert.deepEqual(spokenNames('Paziente: Sono Xone Xdema Casoqak. Sono nata il 10 marzo 1983.'), []);
});

test('due date discordanti nella trascrizione richiedono una scelta', () => {
    const text = 'Paziente: Sono nata il 12 marzo 1951. Anzi, sono nata il 13 marzo 1951.';
    const offers = groupIdentityProposals(group(source('visita.pdf', { text, transcript: true })), 'visita.pdf');
    assert.deepEqual(allIdentityProposals(offers), { values: {}, undecided: ['birthDate'], leftOut: [] });
});

test('due pronunce discordanti del cognome non decidono quale scrivere nella scheda', () => {
    const text = 'Paziente: Mi chiamo Xone Zsample. Mi chiamo Xone Casodd. Mi chiamo Xone Zsample.';
    const offers = groupIdentityProposals(group(source('visita.pdf', { text, transcript: true })), 'visita.pdf');
    assert.deepEqual(offers.map(item => item.value), ['Zsample', 'Casodd', 'Xone']);
    assert.deepEqual(allIdentityProposals(offers), { values: { firstName: 'Xone' }, undecided: ['lastName'], leftOut: [] });
});

test('trascrizione di una visita: ciò che si dice di un familiare o di un altro curante non diventa anagrafica del paziente', () => {
    for (const text of [
        'Medico: Buongiorno, chi è con lei?\nPaziente: Sono qui con mia moglie. Si chiama Xone Zsample.',
        'Paziente: Sono venuto con mia figlia. Cognome Zcase, nome Xinput.',
        'Paziente: Mia moglie è nata il 3 aprile 1950 e soffre di cuore.',
        'Paziente: Accompagno mio padre. È nato il 3/4/1940.',
        'Medico: Il suo cardiologo come si chiama?\nPaziente: Si chiama Xlist Casoy.',
        'Medico: Buongiorno, mi chiamo Xlist Casoy e sono il medico del distretto.',
    ]) assert.deepEqual(spokenIdentity(text), [], text);
});

test('trascrizione di una visita: il paziente che parla di sé dopo un familiare propone ancora i suoi dati', () => {
    assert.deepEqual(spokenIdentity('Paziente: Sono qui con mia moglie. Io mi chiamo Xform Zrow e sono nato il 5 maggio 1948.').sort(),
        [['birthDate', '1948-05-05'], ['firstName', 'Xform'], ['lastName', 'Zrow']]);
    assert.deepEqual(spokenIdentity('Medico: Come si chiama?\nPaziente: Mi chiamo Xone\nZsample, sono nata il 12 marzo\n1951.').sort(),
        [['birthDate', '1951-03-12'], ['firstName', 'Xone'], ['lastName', 'Zsample']]);
});

test('un documento che non è una trascrizione resta alle etichette scritte', () => {
    assert.deepEqual(spokenNames('Paziente: Cognome Zsample. Nome Xone. Mi chiamo Xone Zsample.', false), []);
    assert.deepEqual(spokenNames('Cognome: Zsample Nome: Xone', false), [['lastName', 'Zsample', 'Cognome: Zsample'], ['firstName', 'Xone', 'Nome: Xone']]);
});

test('le proposte dette passano dagli stessi controlli: valori diversi fra fonti e data fuori dal codice fiscale', () => {
    const spoken = source('visita.pdf', { text: 'Paziente: Cognome Zsample. Nome Xone. Sono nata il 12 marzo 1951.', transcript: true, codes: [CF] });
    const letter = source('lettera.pdf', { text: 'Cognome: Ztoken Nome: Xone' });
    const all = allIdentityProposals(groupIdentityProposals(group(spoken, letter), 'visita.pdf'));
    assert.ok(all.undecided.includes('lastName'));
    assert.equal(all.values.firstName, 'Xone');
    assert.equal(all.values.taxCode, CF);
    if (!birthDateMatchesTaxCode(CF, '1951-03-12')) assert.ok(all.undecided.includes('birthDate'));
});

const fill = (...sources: DossierDraftSource[]) => allIdentityProposals(groupIdentityProposals(group(...sources), sources[0].key));
const values = (...sources: DossierDraftSource[]) => fill(...sources).values;

test('senza codice fiscale il gesto non prende la data da un documento che non riporta cognome e nome scelti', () => {
    const all = fill(
        source('lettera.pdf', { text: 'Cognome: Sintetica\nNome: Enote' }),
        source('familiare.pdf', { text: 'Data di nascita: 15/06/1955' }),
    );
    assert.deepEqual(all, { values: { lastName: 'Sintetica', firstName: 'Enote' }, undecided: [], leftOut: ['birthDate'] });
});

test('senza codice fiscale un documento con lo stesso cognome ma senza il nome non dà dati al gesto', () => {
    assert.deepEqual(values(
        source('lettera.pdf', { text: 'Cognome: Sintetica\nNome: Enote' }),
        source('familiare.pdf', { text: 'Cognome: Sintetica\nData di nascita: 15/06/1955' }),
    ), { lastName: 'Sintetica', firstName: 'Enote' });
});

test('senza codice fiscale il gesto prende la data da un documento con lo stesso cognome e nome', () => {
    assert.deepEqual(fill(
        source('lettera.pdf', { text: 'Cognome: Sintetica\nNome: Enote' }),
        source('referto.pdf', { text: 'Cognome:  Sintetica\nNome: Enote\nData di nascita: 15/06/1955' }),
    ), { values: { lastName: 'Sintetica', firstName: 'Enote', birthDate: '1955-06-15' }, undecided: [], leftOut: [] });
});

test('senza codice fiscale né cognome e nome concordi, con più documenti il gesto non prende nulla', () => {
    assert.deepEqual(fill(
        source('lettera.pdf', { text: 'Cognome: Sintetica' }),
        source('familiare.pdf', { text: 'Nome: Enote\nData di nascita: 15/06/1955' }),
    ), { values: {}, undecided: [], leftOut: ['lastName', 'firstName', 'birthDate'] });
});

test('con il codice fiscale il gesto non prende un cognome da un documento senza codice né cognome e nome', () => {
    assert.deepEqual(fill(
        source('lettera.pdf', { codes: [CF], text: 'Nome: Enote' }),
        source('familiare.pdf', { text: 'Cognome: Sintetico' }),
    ), { values: { taxCode: CF, firstName: 'Enote' }, undecided: [], leftOut: ['lastName'] });
});

test('con il codice fiscale una data che vi corrisponde entra anche da un documento senza nome', () => {
    assert.deepEqual(values(
        source('lettera.pdf', { codes: [CF], text: 'Cognome: Sintetica\nNome: Enote' }),
        source('esami.pdf', { text: 'Data di nascita: 01/01/1980' }),
    ), { taxCode: CF, lastName: 'Sintetica', firstName: 'Enote', birthDate: '1980-01-01' });
});

test('le proposte ricordano tutti i documenti che riportano lo stesso valore', () => {
    const proposals = groupIdentityProposals(group(
        source('lettera.pdf', { text: 'Cognome: Sintetica' }),
        source('referto.pdf', { text: 'Cognome:  Sintetica ' }),
    ), 'lettera.pdf');
    assert.deepEqual(proposals.map((item) => [item.value, item.sourceName, item.sourceKeys]), [['Sintetica', 'lettera.pdf', ['lettera.pdf', 'referto.pdf']]]);
});
