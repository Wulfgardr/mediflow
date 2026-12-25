import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizePatientCreateInput } from './patient-write-normalization';
import { identifierError, inferIdentifierType, patientAgeLabel } from './patient-identity';
import { evaluateEgress } from './ai-egress-gate';
import { createRedactionSession } from './ai-redaction-session';
import { parsePatientCsv, PATIENT_CSV_IDENTITY_HEADERS } from './patient-bulk-import';
import { normalizeSissPatientTaxCode } from './siss-patient-context-shared';
import { resolveDocumentTaxCodeRoles } from './domain/documents/document-identity-resolution';

test('nascita esatta considera compleanno, stime restano esplicite', () => {
    const now = new Date('2026-02-10T12:00:00Z');
    assert.equal(patientAgeLabel({ birthDate: '1980-06-01', birthDatePrecision: 'exact' }, now), '45 anni');
    assert.equal(patientAgeLabel({ birthYear: 1980, birthDatePrecision: 'estimated' }, now), 'circa 46 anni');
    for (const identifierType of ['stp', 'eni', 'passport', 'other', 'none'] as const) assert.equal(patientAgeLabel({ identifierType, taxCode: 'RSSMRA80A01H501U' }, now), null);
    assert.equal(patientAgeLabel({ identifierType: 'cf', taxCode: 'RSSMRA80A01H501X' }, now), null);
    assert.equal(patientAgeLabel({ identifierType: 'cf', taxCode: 'RSSMRA80A01H501U' }, now), 'circa 46 anni');
});
test('validazione distingue prefissi, cifre e testo libero limitato', () => {
    for (const type of ['stp', 'eni'] as const) {
        assert.equal(identifierError(type, `${type.toUpperCase()}0300010000123`), null);
        assert.ok(identifierError(type, 'RSSMRA80A01H501U'));
        assert.ok(identifierError(type, `${type.toUpperCase()}030001000012A`));
    }
    assert.equal(identifierError('passport', 'Document 123/A'), null);
    assert.equal(identifierError('other', 'Dichiarato 123'), null);
    assert.ok(identifierError('other', 'x'.repeat(129)));
    assert.ok(identifierError('none', '123'));
});
test('CSV esteso prepara none con solo anno e STP senza ricavare nascita', () => {
    const csv = `${PATIENT_CSV_IDENTITY_HEADERS.join(';')}\nAda;Sintetica;;;;;none;estimated;1980\nAltra;Sintetica;STP0300010000123;;;;stp;unknown;`;
    const parsed = parsePatientCsv(new TextEncoder().encode(csv));
    assert.equal(parsed.ok, true); if (!parsed.ok) return;
    assert.deepEqual(parsed.preview.rows.map(row => row.issues), [[], []]);
    assert.equal(parsed.preview.rows[0].values?.birthYear, 1980);
    assert.equal(parsed.preview.rows[1].values?.birthDate, undefined);
});
test('redazione copre STP ENI e documenti noti, con gate ancora chiuso', () => {
    const identifiers = ['STP0300010000123', 'ENI0300010000123', 'Document 123/A', 'Locale (123)'];
    const result = evaluateEgress({ text: identifiers.join('; '), lane: 'clinical', knownIdentifiers: { identifiers } });
    assert.equal(result.status, 'closed_pending_redaction_lane');
    for (const value of identifiers) assert.ok(!result.redactedText?.includes(value));
    const session = createRedactionSession();
    try {
        const prepared = session.prepare({ text: identifiers.join('; '), entities: [], knownIdentifiers: { identifiers } });
        for (const value of identifiers) assert.ok(!prepared.redactedText.includes(value));
    } finally { session.close(); }
});
test('SISS rifiuta documento e altro anche se sembrano CF', () => {
    for (const identifierType of ['passport', 'other', 'none'] as const) assert.equal(normalizeSissPatientTaxCode('RSSMRA80A01H501U', identifierType), null);
    for (const [identifierType, patientTaxCode] of [['cf', 'RSSMRA80A01H501U'], ['stp', 'STP0300010000123'], ['eni', 'ENI0300010000123']] as const) assert.equal(normalizeSissPatientTaxCode(patientTaxCode, identifierType), patientTaxCode);
});
test('documenti mantengono il tipo', () => {
    const roles = resolveDocumentTaxCodeRoles({ text: 'Assistito codice STP STP0300010000123' });
    assert.equal(roles.taxCodes[0]?.identifierType, 'stp');
});

test('CF con prefisso STP o ENI resta CF in CSV, scritture, SISS e documenti', () => {
    for (const taxCode of ['STPMRA80A01H501Q', 'ENIXXX80A01H501W']) {
        const csv = `${PATIENT_CSV_IDENTITY_HEADERS.join(';')}\nAda;Sintetica;${taxCode};;;;;;`;
        const parsed = parsePatientCsv(new TextEncoder().encode(csv));
        assert.equal(parsed.ok, true);
        if (!parsed.ok) return;
        assert.deepEqual(parsed.preview.rows[0].issues, []);
        const values = parsed.preview.rows[0].values!;
        assert.equal(values.identifierType ?? inferIdentifierType(values.taxCode), 'cf');
        const normalized = normalizePatientCreateInput({ firstName: 'Ada', lastName: 'Sintetica', taxCode }, { id: taxCode });
        assert.equal(normalized.ok, true);
        if (!normalized.ok) return;
        assert.equal(normalized.values.identifierType, 'cf');
        assert.equal(normalizeSissPatientTaxCode(taxCode), taxCode);
        assert.equal(resolveDocumentTaxCodeRoles({ text: `Assistito codice fiscale ${taxCode}` }).taxCodes[0]?.identifierType, 'cf');
    }
});

test('senza data di nascita il codice fiscale non distingue un centenario da un bambino', () => {
    const now = new Date('2026-02-10T12:00:00Z');
    const age = (taxCode: string) => patientAgeLabel({ identifierType: 'cf', taxCode }, now);
    assert.equal(age('ZZZXXX25A01H501R'), 'circa 1 o 101 anni');
    assert.equal(age('ZZZXXX27A01H501T'), 'circa 99 anni');
    assert.equal(age('ZZZXXX11A01H501I'), 'circa 15 o 115 anni');
    assert.equal(age('ZZZXXX10A01H501H'), 'circa 16 anni');
});

test('l’età dal codice fiscale conta mese e giorno e non cambia con il fuso del Mac', t => {
    const zone = process.env.TZ;
    t.after(() => { if (zone === undefined) delete process.env.TZ; else process.env.TZ = zone; });
    const ages = (now: string, ...codes: string[]) => codes.map(taxCode => patientAgeLabel({ identifierType: 'cf', taxCode }, new Date(now)));
    for (const TZ of ['UTC', 'Pacific/Kiritimati', 'Pacific/Pago_Pago']) {
        process.env.TZ = TZ;
        assert.deepEqual(ages('2026-06-14T12:00:00Z', 'ZZZXXX80H15H501E', 'ZZZXXX26H55H501A'), ['circa 45 anni', 'circa 99 anni'], TZ);
        assert.deepEqual(ages('2026-06-15T12:00:00Z', 'ZZZXXX80H15H501E', 'ZZZXXX26H55H501A'), ['circa 46 anni', 'circa 0 o 100 anni'], TZ);
        assert.deepEqual(ages('2026-12-31T23:30:00Z', 'ZZZXXX80A01H501A'), ['circa 46 anni'], TZ);
        assert.deepEqual(ages('2027-01-01T00:30:00Z', 'ZZZXXX80A01H501A'), ['circa 47 anni'], TZ);
        assert.equal(patientAgeLabel({ birthYear: 1980, birthDatePrecision: 'estimated' }, new Date('2026-12-31T23:30:00Z')), 'circa 46 anni', TZ);
    }
});
