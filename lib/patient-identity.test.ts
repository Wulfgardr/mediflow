import { randomSyntheticTaxCode, syntheticTaxCode } from './patient-identity.test-support.ts';
import { formatPatientNamePart, isPatientNamesake, nameMatchesTaxCode, patientDisplayName, inferIdentifierType, isValidItalianTaxCode } from './patient-identity';
import assert from 'node:assert/strict';
import test from 'node:test';
import { patientSchema } from './schemas';
import { normalizePatientCreateInput } from './patient-write-normalization';
import { toFhirPatient } from './fhir/patient-adapter';

const person = { firstName: 'Ada', lastName: 'Sintetica' };
test('omonimi: spazi, apostrofi, accenti, secondi nomi e cognomi e stessa sigla chiedono la scelta del medico', () => {
    const code = 'BNCLGU78C15H501Y';
    for (const [entered, stored] of [
        [['Mario', 'Rossi'], ['Mario Luigi', 'Rossi']], [['Mario Luigi', 'Rossi'], ['Mario', 'Rossi']],
        [['Nicolò', 'De Luca'], ['NICOLO', 'DELUCA']], [['Nicolò', 'DeLuca'], ['Nicolo’', 'De Luca']],
        [['Anna', 'Rossi'], ['Anna', 'Rossi Bianchi']], [['Anna', 'Rossi-Bianchi'], ['Anna', 'Rossi']],
        [['Anna Maria', 'D’Amico'], ['Annamaria', 'Damico']], [['Rossi', 'Mario'], ['Mario', 'Rossi']],
    ] as const) {
        assert.equal(isPatientNamesake({ firstName: entered[0], lastName: entered[1], taxCode: code }, { firstName: stored[0], lastName: stored[1] }), true, `${entered} / ${stored}`);
    }
    for (const stored of [['Mario', 'Rossini'], ['Lucia', 'Rossi'], ['', '']] as const) {
        assert.equal(isPatientNamesake({ firstName: 'Mario', lastName: 'Rossi', taxCode: code }, { firstName: stored[0], lastName: stored[1] }), false, stored.join(' '));
    }
    assert.equal(isPatientNamesake({ firstName: '', lastName: '', taxCode: 'RSSMRA80A01F205X' }, { firstName: 'Maria', lastName: 'Rossi' }), true);
    assert.equal(isPatientNamesake({ firstName: '', lastName: 'Rossi', taxCode: code }, { firstName: 'Mario', lastName: 'Rossi' }), false);
    assert.equal(isPatientNamesake({ firstName: 'a '.repeat(60), lastName: 'aa '.repeat(40), taxCode: code }, { firstName: 'a'.repeat(119), lastName: 'b' }), false);
});
test('un nome contenuto in un altro, con lo stesso cognome, chiede la scelta del medico nei due versi', () => {
    const code = 'BNCLGU78C15H501Y';
    const review = (entered: readonly [string, string], stored: readonly [string, string]) =>
        isPatientNamesake({ firstName: entered[0], lastName: entered[1], taxCode: code }, { firstName: stored[0], lastName: stored[1] });
    const both = (one: readonly [string, string], other: readonly [string, string], expected: boolean) => {
        assert.deepEqual([review(one, other), review(other, one)], [expected, expected], `${one} / ${other}`);
    };
    for (const [one, other] of [['Anna', 'Annamaria'], ['Anna', 'Anna Maria'], ['Anna Maria', 'Annamaria'], ['Gianluca', 'Gian Luca'], ['Gianluca', 'Luca'], ['Mariagrazia', 'Maria'],
        ['Mariagrazia', 'Grazia'], ['Maria-Grazia', 'Mariagrazia'], ['Pierluigi', 'Luigi'], ['Maria Anna', 'Annamaria']] as const) both([one, 'Rossi'], [other, 'Rossi'], true);
    both(['Annamaria', 'Rossi'], ['Anna', 'Rossi Bianchi'], true);
    both(['Annamaria', 'De Luca'], ['ANNA', 'DELUCA'], true);
    for (const [one, other] of [['Mario', 'Maria'], ['Carlo', 'Carla'], ['Paolo', 'Paola'], ['Anna', 'Lucia'], ['Annalisa', 'Annamaria'], ['Luca', 'Lucia']] as const) both([one, 'Rossi'], [other, 'Rossi'], false);
    for (const family of ['Rossini', 'Bianchi', 'Rosso']) both(['Annamaria', 'Rossi'], ['Anna', family], false);
});
test('nome e codice fiscale si confrontano sulle prime sei lettere', () => {
    assert.equal(nameMatchesTaxCode({ firstName: 'Nicolò', lastName: 'De Luca' }, ' dlcncl80a01f205r '), true);
    assert.equal(nameMatchesTaxCode({ firstName: 'Anna Maria', lastName: 'D’Amico' }, 'DMCNMR80A41F205P'), true);
    assert.equal(nameMatchesTaxCode({ firstName: 'Mario Luigi', lastName: 'Rossi' }, 'RSSMRA80A01F205X'), false);
    assert.equal(nameMatchesTaxCode({ firstName: '', lastName: '' }, 'RSSMRA80A01F205X'), false);
});
test('a: registra none con solo anno stimato', () => {
    const input = { ...person, identifierType: 'none', taxCode: '', birthDatePrecision: 'estimated', birthYear: 1982 };
    assert.equal(patientSchema.safeParse(input).success, true);
    const normalized = normalizePatientCreateInput(input, { id: 'synthetic-none' });
    assert.equal(normalized.ok, true);
    if (!normalized.ok) return;
    assert.equal(Reflect.get(normalized.values, 'identifierType'), 'none');
    assert.equal(Reflect.get(normalized.values, 'birthYear'), 1982);
    assert.equal(normalized.values.birthDate, null);
    assert.equal(patientSchema.safeParse({ ...input, birthYear: undefined }).success, false);
});
test('c: rifiuta controllo CF errato e accetta omocodia valida', () => {
    assert.equal(patientSchema.safeParse({ ...person, identifierType: 'cf', taxCode: 'RSSMRA80A01H501X' }).success, false);
    assert.equal(patientSchema.safeParse({ ...person, identifierType: 'cf', taxCode: 'RSSMRA80A01H50MM' }).success, true);
});
test('f: FHIR distingue sistemi e non inventa identifier per none', () => {
    const systems = { cf: 'urn:oid:2.16.840.1.113883.2.9.4.3.2', stp: 'urn:mediflow:identifier:stp', eni: 'urn:mediflow:identifier:eni', passport: 'urn:mediflow:identifier:foreign-document', other: 'urn:mediflow:identifier:other' };
    for (const [identifierType, system] of Object.entries(systems)) {
        const resource = toFhirPatient({ ...person, id: 'synthetic-fhir', taxCode: 'SYNTHETIC', identifierType } as Parameters<typeof toFhirPatient>[0]);
        assert.equal(resource.identifier?.[0].system, system);
        assert.equal(resource.identifier?.[0].value, 'SYNTHETIC');
    }
    assert.equal(toFhirPatient({ ...person, id: 'synthetic-none', taxCode: '', identifierType: 'none' } as Parameters<typeof toFhirPatient>[0]).identifier, undefined);
});

test('inferisce STP ed ENI solo con esattamente 13 cifre', () => {
    for (const value of ['STPMRA80A01H501U', 'ENIXXX80A01H501U', 'STP123', 'ENI03000100001234']) assert.equal(inferIdentifierType(value), 'cf');
    assert.equal(inferIdentifierType(' stp0300010000123 '), 'stp');
    assert.equal(inferIdentifierType('eni0300010000123'), 'eni');
    assert.equal(inferIdentifierType(' '), 'none');
});

test('genera 10.000 CF casuali e 10.000 CF da seme validi senza eccezioni', () => {
    for (let i = 0; i < 10_000; i++) {
        assert.equal(isValidItalianTaxCode(randomSyntheticTaxCode()), true);
        assert.equal(isValidItalianTaxCode(syntheticTaxCode(i)), true);
    }
});

test('righe scritte senza precisione (default «unknown») ma con la data si leggono come data esatta', async () => {
    const { patientAgeLabel } = await import('./patient-identity.ts');
    const { patientFormDefaults } = await import('./patient-edit-session.ts');
    const now = new Date('2026-11-05T12:00:00Z');
    const row = { taxCode: 'PERF000000000000', birthDate: '1980-03-10T00:00:00.000Z', birthDatePrecision: 'unknown' as const, birthYear: null };
    assert.equal(patientAgeLabel(row, now), '46 anni');
    assert.equal(patientFormDefaults(row).birthDatePrecision, 'exact');
    assert.equal(patientFormDefaults({ ...row, birthDate: null, birthYear: 1970 }).birthDatePrecision, 'estimated');
    assert.equal(patientFormDefaults({ ...row, birthDate: null }).birthDatePrecision, 'unknown');
});

test('una scheda nuova parte dal codice fiscale; un record esistente senza codice resta senza identificativo', async () => {
    const { patientFormDefaults } = await import('./patient-edit-session.ts');
    assert.equal(patientFormDefaults({}).identifierType, 'cf');
    assert.equal(patientFormDefaults({ id: 'p1', taxCode: '' }).identifierType, 'none');
    assert.equal(patientFormDefaults({ id: 'p1', taxCode: 'STP0300010000123' }).identifierType, 'stp');
    assert.equal(patientFormDefaults({ id: 'p1', taxCode: 'X', identifierType: 'other' }).identifierType, 'other');
});

test('formatPatientNamePart formats uniformly cased fields and preserves curated spelling', () => {
    const cases = [
        ['di stefano', 'Di Stefano'], ['DE LUCA', 'De Luca'], ['del colle', 'Del Colle'],
        ['DELLA VALLE', 'Della Valle'], ["D'ANGELO", "D'Angelo"], ["l'abbate", "L'Abbate"],
        ['d’angelo', 'D’Angelo'], ['oʼneill', 'OʼNeill'], ['ROSSI-BIANCHI', 'Rossi-Bianchi'],
        ['ANNE‑MARIE', 'Anne‑Marie'], ['MARIA DE LOS ANGELES', 'Maria De Los Angeles'],
        ['NICOLÒ', 'Nicolò'], ['giusèppe', 'Giusèppe'], ['E\u0301LISE', 'E\u0301lise'],
        ['ΑΛΕΞΑΝΔΡΟΣ', 'Αλεξανδρος'], ['李明', '李明'], ['FHIR12345678', 'Fhir12345678'],
        ['McDonald', 'McDonald'], ['DeLuca', 'DeLuca'], ["d'Angelo", "d'Angelo"],
        ['de la Cruz', 'de la Cruz'], ['JO McDonald', 'JO McDonald'],
        ['  DE  LUCA  ', '  De  Luca  '], ['', ''], ['   ', '   '],
        ['ENC:AAAA:BBBB', 'ENC:AAAA:BBBB'], ['ENC2:AAAA:BBBB', 'ENC2:AAAA:BBBB'],
        ['[LOCKED DATA]', '[LOCKED DATA]'], ['ßeta', 'Sseta'],
    ];
    for (const [source, expected] of cases) {
        assert.equal(formatPatientNamePart(source), expected, source);
        assert.equal(formatPatientNamePart(expected), expected, expected);
    }
    const patient = Object.freeze({ firstName: 'MARIA DE LOS ANGELES', lastName: 'DeLuca' });
    assert.equal(patientDisplayName(patient), 'DeLuca Maria De Los Angeles');
    assert.equal(patientDisplayName(patient, 'given-first'), 'Maria De Los Angeles DeLuca');
    assert.equal(patientDisplayName({ firstName: null, lastName: 'ROSSI' }), 'Rossi');
    assert.equal(patientDisplayName({}), '');
});
