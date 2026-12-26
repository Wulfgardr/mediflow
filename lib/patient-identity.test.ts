import { demoIdentifier, expandDemoIdentifiers } from './fixtures/demo-identifiers.mjs';
import { randomSyntheticTaxCode, syntheticTaxCode } from './patient-identity.test-support.ts';
import { formatPatientNamePart, isPatientNamesake, nameMatchesTaxCode, patientDisplayName, inferIdentifierType, isValidItalianTaxCode } from './patient-identity';
import assert from 'node:assert/strict';
import test from 'node:test';
import { patientSchema } from './schemas';
import { normalizePatientCreateInput } from './patient-write-normalization';
import { toFhirPatient } from './fhir/patient-adapter';

const person = { firstName: 'Qax', lastName: 'Sintetica' };
test('omonimi: spazi, apostrofi, accenti, secondi nomi e cognomi e stessa sigla chiedono la scelta del medico', () => {
    const code = demoIdentifier(40);
    for (const [entered, stored] of [
        [['Xdemo', 'Zcase'], ['Xdemo Xunit', 'Zcase']], [['Xdemo Xunit', 'Zcase'], ['Xdemo', 'Zcase']],
        [['Xalphà', 'De Xset'], ['XALPHA', 'DEXSET']], [['Xalphà', 'DeXset'], ['Xalpha’', 'De Xset']],
        [['Xone', 'Zcase'], ['Xone', 'Zcase Zsample']], [['Xone', 'Zcase-Zsample'], ['Xone', 'Zcase']],
        [['Xone Xdema', 'D’Ztest'], ['Xonexdema', 'Dztest']], [['Zcase', 'Xdemo'], ['Xdemo', 'Zcase']],
    ] as const) {
        assert.equal(isPatientNamesake({ firstName: entered[0], lastName: entered[1], taxCode: code }, { firstName: stored[0], lastName: stored[1] }), true, `${entered} / ${stored}`);
    }
    for (const stored of [['Xdemo', 'Casoqay'], ['Xdata', 'Zcase'], ['', '']] as const) {
        assert.equal(isPatientNamesake({ firstName: 'Xdemo', lastName: 'Zcase', taxCode: code }, { firstName: stored[0], lastName: stored[1] }), false, stored.join(' '));
    }
    assert.equal(isPatientNamesake({ firstName: '', lastName: '', taxCode: demoIdentifier(7) }, { firstName: 'Xdema', lastName: 'Zcase' }), true);
    assert.equal(isPatientNamesake({ firstName: '', lastName: 'Zcase', taxCode: code }, { firstName: 'Xdemo', lastName: 'Zcase' }), false);
    assert.equal(isPatientNamesake({ firstName: 'a '.repeat(60), lastName: 'aa '.repeat(40), taxCode: code }, { firstName: 'a'.repeat(119), lastName: 'b' }), false);
});
test('un nome contenuto in un altro, con lo stesso cognome, chiede la scelta del medico nei due versi', () => {
    const code = demoIdentifier(40);
    const review = (entered: readonly [string, string], stored: readonly [string, string]) =>
        isPatientNamesake({ firstName: entered[0], lastName: entered[1], taxCode: code }, { firstName: stored[0], lastName: stored[1] });
    const both = (one: readonly [string, string], other: readonly [string, string], expected: boolean) => {
        assert.deepEqual([review(one, other), review(other, one)], [expected, expected], `${one} / ${other}`);
    };
    for (const [one, other] of [['Xone', 'Xonexdema'], ['Xone', 'Xone Xdema'], ['Xone Xdema', 'Xonexdema'], ['Xtwoxset', 'Xtwo Xset'], ['Xtwoxset', 'Xset'], ['Xdemaxgroup', 'Xdema'],
        ['Xdemaxgroup', 'Xgroup'], ['Xdema-Xgroup', 'Xdemaxgroup'], ['Xtopxunit', 'Xunit'], ['Xdema Xone', 'Xonexdema']] as const) both([one, 'Zcase'], [other, 'Zcase'], true);
    both(['Xonexdema', 'Zcase'], ['Xone', 'Zcase Zsample'], true);
    both(['Xonexdema', 'De Xset'], ['XONE', 'DEXSET'], true);
    for (const [one, other] of [['Xdemo', 'Xdema'], ['Xlogg', 'Xloga'], ['Xform', 'Nomez'], ['Xone', 'Xdata'], ['Xonebeta', 'Xonexdema'], ['Xset', 'Xdata']] as const) both([one, 'Zcase'], [other, 'Zcase'], false);
    for (const family of ['Casoqay', 'Zsample', 'Zcaso']) both(['Xonexdema', 'Zcase'], ['Xone', family], false);
});
test('nome e codice fiscale si confrontano sulle prime sei lettere', () => {
    assert.equal(nameMatchesTaxCode({ firstName: 'Xalphà', lastName: 'De Xset' }, expandDemoIdentifiers(' cf_test_00000057 ')), true);
    assert.equal(nameMatchesTaxCode({ firstName: 'Xone Xdema', lastName: 'D’Ztest' }, demoIdentifier(50)), true);
    assert.equal(nameMatchesTaxCode({ firstName: 'Xdemo Xunit', lastName: 'Zcase' }, demoIdentifier(7)), false);
    assert.equal(nameMatchesTaxCode({ firstName: '', lastName: '' }, demoIdentifier(7)), false);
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
    assert.equal(patientSchema.safeParse({ ...person, identifierType: 'cf', taxCode: demoIdentifier(5) }).success, false);
    assert.equal(patientSchema.safeParse({ ...person, identifierType: 'cf', taxCode: demoIdentifier(3) }).success, true);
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
    for (const value of [demoIdentifier(34), demoIdentifier(37), 'STP123', demoIdentifier(174)]) assert.equal(inferIdentifierType(value), 'cf');
    assert.equal(inferIdentifierType(expandDemoIdentifiers(' stp_test_0000169 ')), 'stp');
    assert.equal(inferIdentifierType(demoIdentifier(170).toLowerCase()), 'eni');
    assert.equal(inferIdentifierType(' '), 'none');
});

test('genera 10.000 CF casuali e 10.000 CF da seme validi senza eccezioni', () => {
    for (let i = 0; i < 10_000; i++) {
        const generated = randomSyntheticTaxCode();
        assert.equal(isValidItalianTaxCode(generated), true);
        assert.match(generated.slice(11, 15), /^X[0-9]{3}$/u);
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
    assert.equal(patientFormDefaults({ id: 'p1', taxCode: demoIdentifier(169) }).identifierType, 'stp');
    assert.equal(patientFormDefaults({ id: 'p1', taxCode: 'X', identifierType: 'other' }).identifierType, 'other');
});

test('formatPatientNamePart formats uniformly cased fields and preserves curated spelling', () => {
    const cases = [
        ['di nomeqak', 'Di Nomeqak'], ['DE XSET', 'De Xset'], ['del zhill', 'Del Zhill'],
        ['DELLA ZAREA', 'Della Zarea'], ["D'ZALIAS", "D'Zalias"], ["l'zlabel", "L'Zlabel"],
        ['d’zalias', 'D’Zalias'], ['oʼzname', 'OʼZname'], ['ZCASE-ZSAMPLE', 'Zcase-Zsample'],
        ['XTRI‑XQUAD', 'Xtri‑Xquad'], ['XDEMA DE LOS CASOQBZ', 'Xdema De Los Casoqbz'],
        ['XALPHÀ', 'Xalphà'], ['xfreètxt', 'Xfreètxt'], ['E\u0301MOCK', 'E\u0301mock'],
        ['ΔΕΙΓΜΑ', 'Δειγμα'], ['示例', '示例'], ['FHIR12345678', 'Fhir12345678'],
        ['ZcRecord', 'ZcRecord'], ['DeXset', 'DeXset'], ["d'Zalias", "d'Zalias"],
        ['de la Zbox', 'de la Zbox'], ['XQ ZcRecord', 'XQ ZcRecord'],
        ['  DE  XSET  ', '  De  Xset  '], ['', ''], ['   ', '   '],
        ['ENC:AAAA:BBBB', 'ENC:AAAA:BBBB'], ['ENC2:AAAA:BBBB', 'ENC2:AAAA:BBBB'],
        ['[LOCKED DATA]', '[LOCKED DATA]'], ['ßeta', 'Sseta'],
    ];
    for (const [source, expected] of cases) {
        assert.equal(formatPatientNamePart(source), expected, source);
        assert.equal(formatPatientNamePart(expected), expected, expected);
    }
    const patient = Object.freeze({ firstName: 'XDEMA DE LOS CASOQBZ', lastName: 'DeXset' });
    assert.equal(patientDisplayName(patient), 'DeXset Xdema De Los Casoqbz');
    assert.equal(patientDisplayName(patient, 'given-first'), 'Xdema De Los Casoqbz DeXset');
    assert.equal(patientDisplayName({ firstName: null, lastName: 'ZCASE' }), 'Zcase');
    assert.equal(patientDisplayName({}), '');
});
