import { expandDemoIdentifiers } from '../../fixtures/demo-identifiers.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { extractDossierSourceBytes } from './dossier-extraction-host';
import { DOSSIER_PRESCRIPTION_FIELDS, readDossierPrescription, readDossierPrescriptionProfiles,
    verifyDossierPrescriptionRow, type DossierPrescriptionProfile } from './dossier-prescription';
import { dossierPagedMap, dossierStepId, type DossierStepMap } from './dossier-step-map';
import { prescriptionSheet, SYNTHETIC_DATE, SYNTHETIC_NRE, SYNTHETIC_PRESCRIBER,
    SYNTHETIC_SUBJECT, syntheticPrescriptionPdf, typedPrescriptionProfile, typedPrescriptionSheet,
    type PrescriptionPrint } from './fixtures/dossier-prescription-fixture';

async function read(...pages: readonly (readonly PrescriptionPrint[])[]) {
    const extraction = await extractDossierSourceBytes(await syntheticPrescriptionPdf(pages));
    assert.equal(extraction.status, 'extracted');
    const map = extraction.stepMap;
    assert.equal(map?.kind, 'paged');
    return { map, result: readDossierPrescription(map, extraction.prescriptionProfiles) };
}

function checkCitations(map: Extract<DossierStepMap, { kind: 'paged' }>, result: ReturnType<typeof readDossierPrescription>) {
    for (const row of result.rows) {
        assert.equal(row.sourceSha256, map.sourceSha256);
        for (const field of DOSSIER_PRESCRIPTION_FIELDS) {
            const value = row.fields[field];
            assert.ok(value, field);
            assert.ok(value.citations.length, field);
            for (const ref of value.citations) {
                assert.equal(ref.field, field);
                assert.equal(ref.sourceSha256, map.sourceSha256);
                assert.equal(ref.page, row.page);
                const step = map.pages[ref.page - 1].steps.find(({ id }) => id === ref.stepId);
                assert.ok(step);
                assert.deepEqual(ref.bounds, step.bounds);
            }
        }
    }
}

test('reads seven independently located fields from two physical rows of each public prescription fixture', async () => {
    for (const kind of ['medication', 'service'] as const) {
        const { map, result } = await read(prescriptionSheet(kind));
        assert.equal(result.status, 'recognized');
        assert.equal(result.rows.length, 2);
        const codes = kind === 'medication' ? ['000000011', '000000022'] : ['99.99.A', '99.99.B'];
        const descriptions = kind === 'medication' ? ['Prodotto fittizio Alfa', 'Prodotto fittizio Beta']
            : ['Prestazione fittizia Alfa', 'Prestazione fittizia Beta'];
        for (const [index, row] of result.rows.entries()) {
            assert.deepEqual(row.issues, []);
            assert.equal(row.role, kind === 'medication' ? 'prescribed_medication' : 'requested_service');
            assert.equal(row.fields.subject?.value, SYNTHETIC_SUBJECT);
            assert.equal(row.prescriber?.value, SYNTHETIC_PRESCRIBER);
            assert.notEqual(row.fields.subject?.citations[0].stepId, row.prescriber?.citations[0].stepId);
            assert.equal(row.fields.nre?.value, SYNTHETIC_NRE);
            assert.equal(row.fields.date?.value, '2025-04-03');
            assert.equal(row.fields.kind?.value, kind);
            assert.equal(row.fields.description?.value, descriptions[index]);
            assert.equal(row.fields.quantity?.value, index === 0 ? 2 : 1);
            assert.equal(row.fields.code?.value, codes[index]);
            const expectedPhysicalLine = index === 0 ? 0.497 : 0.509;
            for (const field of ['quantity', 'code'] as const) {
                const [citation] = row.fields[field]!.citations;
                assert.ok(citation.bounds.y < expectedPhysicalLine);
                assert.ok(citation.bounds.y + citation.bounds.height > expectedPhysicalLine);
            }
            assert.equal(verifyDossierPrescriptionRow(result, row), row);
        }
        checkCitations(map, result);
        const [first] = result.rows;
        assert.notEqual(first.fields.code?.citations[0].stepId, first.fields.description?.citations[0].stepId);
        assert.equal(readDossierPrescription(map, { invalid: true }).issues[0]?.code, 'invalid_profiles');
    }
});

test('keeps all occurrences including identical descriptions, quantities and codes', async () => {
    const { result } = await read(prescriptionSheet('medication', { duplicate: true }), prescriptionSheet('medication', { duplicate: true }));
    assert.equal(result.rows.length, 4);
    assert.deepEqual(result.rows.map(({ page }) => page), [1, 1, 2, 2]);
    assert.deepEqual(new Set(result.rows.map(({ fields }) => fields.code?.value)), new Set(['000000011']));
    assert.equal(new Set(result.rows.map(({ id }) => id)).size, 4);
    assert.ok(result.rows.every((row) => verifyDossierPrescriptionRow(result, row)));
});

test('a sign, decimal, zero, or text in the quantity cell cannot become a positive quantity', async () => {
    const pages = ['-2', '+2', '1.5', '0', 'illeggibile'].map((quantity) => prescriptionSheet('service', { quantity }));
    const { result } = await read(...pages);
    assert.equal(result.rows.length, 10);
    const firstRows = result.rows.filter((_, index) => index % 2 === 0);
    assert.equal(firstRows.length, 5);
    for (const row of firstRows) {
        assert.equal(row.fields.quantity, null);
        assert.ok(row.issues.some(({ code, field }) => code === 'unreadable' && field === 'quantity'));
        assert.equal(row.fields.description?.value, 'Prestazione fittizia Alfa');
        assert.equal(row.fields.code?.value, '99.99.A');
    }
});

test('missing or displaced cells do not borrow the total, another column, a medical role or a different page', async () => {
    const sheet = prescriptionSheet('service', { subject: '', date: '', quantity: '' });
    const displaced = [
        { text: '2', x: 0.467, y: 0.497 },
        { text: '3', x: 0.382, y: 0.548 },
        { text: SYNTHETIC_DATE, x: 0.543, y: 0.704 },
    ];
    const { result } = await read([...sheet, ...displaced], prescriptionSheet('service'));
    assert.equal(result.rows.length, 4);
    const [row] = result.rows;
    assert.equal(row.fields.subject, null);
    assert.equal(row.prescriber?.value, SYNTHETIC_PRESCRIBER);
    assert.equal(row.fields.date, null);
    assert.equal(row.fields.quantity, null);
    assert.equal(row.fields.code?.value, '99.99.A');
    assert.ok(row.issues.some(({ code, field }) => code === 'missing' && field === 'date'));
    assert.ok(row.issues.some(({ code, field }) => code === 'missing' && field === 'quantity'));
    assert.equal(verifyDossierPrescriptionRow(result, result.rows[2]), null);
});

test('code absence, swapped columns and conflicting data remain specific field issues', async () => {
    const sheet = prescriptionSheet('service').filter(({ text }) => text !== 'Codice prestazione: 99.99.A');
    const { result } = await read(sheet, prescriptionSheet('service', { date: '04/04/2025' }));
    assert.equal(result.rows[0].fields.code, null);
    assert.equal(result.rows[0].role, null);
    assert.ok(result.rows[0].issues.some(({ code, field }) => code === 'missing' && field === 'code'));
    assert.ok(result.rows[1].issues.some(({ code, field }) => code === 'conflict' && field === 'date'));
    const swapped = prescriptionSheet('medication').map((step) => step.text === '2' ? { ...step, x: 0.18 }
        : step.text === 'AIC: 000000011' ? { ...step, x: 0.385, size: 3 } : step);
    const otherSubject = prescriptionSheet('medication', { subject: SYNTHETIC_PRESCRIBER });
    const mixed = await read(swapped, otherSubject);
    assert.equal(mixed.result.rows[0].fields.quantity, null);
    assert.ok(mixed.result.rows[0].issues.some(({ code }) => code === 'multiple_subjects'));
    assert.ok(mixed.result.rows[2].issues.some(({ code }) => code === 'role_conflict'));
});

test('booking confirmations and reports with a prescription number cannot become prescriptions', async () => {
    for (const text of ['Promemoria di prenotazione', 'Referto di esempio']) {
        const { result } = await read([...prescriptionSheet('service'), { text, x: 0.11, y: 0.16 }]);
        assert.equal(result.status, 'excluded');
        assert.deepEqual(result.rows, []);
        assert.deepEqual(result.issues, [{ code: 'not_prescription', page: 1 }]);
    }
    const { result } = await read([{ text: SYNTHETIC_NRE, x: 0.58, y: 0.2 }]);
    assert.equal(result.status, 'unrecognized');
    assert.deepEqual(result.rows, []);
});

test('an OCR-derived unreadable date preserves readable fields and abstains from verification', async () => {
    const { map } = await read(prescriptionSheet('service'));
    const steps = map.pages[0].steps.map((step, index) => ({
        ...step, text: step.text === SYNTHETIC_DATE ? 'O3/O4/2O25' : step.text,
        id: dossierStepId(map.sourceSha256, 1, index + 1, 'f'.repeat(64)),
    }));
    const result = readDossierPrescription(dossierPagedMap(map.sourceSha256, [{ page: 1, status: 'located', steps }]));
    assert.equal(result.rows[0].fields.date, null);
    assert.equal(result.rows[0].fields.quantity?.value, 2);
    assert.ok(result.rows[0].issues.some(({ code, field }) => code === 'unreadable' && field === 'date'));
    assert.ok(result.rows[0].issues.some(({ code }) => code === 'ocr_unverified'));
    assert.equal(verifyDossierPrescriptionRow(result, result.rows[0]), null);
});

test('verification rejects invented quantities, codes, pages, field labels and boxes', async () => {
    const { result } = await read(prescriptionSheet('service'));
    const [row] = result.rows;
    const quantity = row.fields.quantity!;
    const code = row.fields.code!;
    for (const changed of [
        { ...row, fields: { ...row.fields, quantity: { ...quantity, value: 17 } } },
        { ...row, fields: { ...row.fields, code: { ...code, value: '00.00.X' } } },
        { ...row, fields: { ...row.fields, quantity: { ...quantity, citations: quantity.citations.map((ref) => ({ ...ref, page: 2 })) } } },
        { ...row, fields: { ...row.fields, quantity: { ...quantity, citations: code.citations } } },
        { ...row, fields: { ...row.fields, quantity: { ...quantity,
            citations: quantity.citations.map((ref) => ({ ...ref, bounds: { ...ref.bounds, x: 0.44 } })) } } },
    ]) assert.equal(verifyDossierPrescriptionRow(result, changed), null);
});

test('validates private profiles and rejects overlapping cells or competing layouts', async () => {
    const { map } = await read(prescriptionSheet('service'));
    const profile: DossierPrescriptionProfile = {
        id: 'synthetic:v1',
        anchors: [
            { text: 'SERVIZIO SANITARIO NAZIONALE', box: [0.11, 0.18, 0.45, 0.20] },
            { text: 'DATI DELL’ASSISTITO', box: [0.11, 0.21, 0.33, 0.232] },
            { text: 'PRESCRIZIONE', box: [0.11, 0.44, 0.33, 0.46] },
            { text: 'Quantità', box: [0.37, 0.467, 0.45, 0.486] },
        ],
        subject: [0.32, 0.241, 0.535, 0.268], nre: [0.535, 0.179, 0.905, 0.216], date: [0.528, 0.764, 0.905, 0.781],
        prescriber: [0.528, 0.781, 0.905, 0.798],
        rows: [{ description: [0.108, 0.486, 0.37, 0.499], quantity: [0.37, 0.486, 0.451, 0.499] }],
    };
    assert.deepEqual(readDossierPrescriptionProfiles([profile]), [profile]);
    assert.equal(readDossierPrescriptionProfiles([{ ...profile, subject: profile.nre }]), undefined);
    assert.equal(readDossierPrescriptionProfiles([profile, profile]), undefined);
    assert.ok(readDossierPrescription(map, [profile]).issues.some(({ code }) => code === 'ambiguous_layout'));
    const lines = prescriptionSheet('service').map((line) => line.text === 'PRESCRIZIONE'
        ? { ...line, text: 'Modulo sintetico' } : line);
    const custom = { ...profile, anchors: profile.anchors.map((anchor) => anchor.text === 'PRESCRIZIONE'
        ? { ...anchor, text: 'Modulo sintetico' } : anchor) };
    const customMap = (await read(lines)).map;
    const result = readDossierPrescription(customMap, [custom]);
    assert.equal(result.rows[0].fields.code?.value, '99.99.A');
    assert.equal(result.rows[0].profile, 'synthetic:v1');
});

test('a prescription marked annulled and a conflicting total preserve the printed rows for review', async () => {
    const { result } = await read([
        ...prescriptionSheet('service'),
        { text: 'Ricetta annullata', x: 0.117, y: 0.16 },
        { text: '4', x: 0.382, y: 0.548 },
    ]);
    assert.equal(result.rows.length, 2);
    assert.ok(result.rows.every((row) => row.issues.some(({ code }) => code === 'uncertain_status')));
    for (const row of result.rows) {
        const conflict = row.issues.find(({ code, field }) => code === 'conflict' && field === 'quantity');
        assert.equal(conflict?.citations?.length, 3);
        assert.equal(conflict?.citations?.at(-1)?.field, 'total');
        assert.equal(verifyDossierPrescriptionRow(result, row), null);
    }
});

test('a cancellation printed anywhere on the page, even split across steps, blocks every row', async () => {
    for (const marks of [
        [{ text: 'Ricetta annullata', x: 0.6, y: 0.66 }],
        [{ text: 'Ricetta', x: 0.116, y: 0.9 }, { text: 'annullata', x: 0.16, y: 0.9 }],
    ]) {
        const { result } = await read([...prescriptionSheet('service'), ...marks]);
        assert.equal(result.rows.length, 2);
        assert.ok(result.issues.some(({ code }) => code === 'uncertain_status'));
        for (const row of result.rows) assert.equal(verifyDossierPrescriptionRow(result, row), null);
    }
});

test('a prescription with no readable item keeps its header as an occurrence', async () => {
    const sheet = prescriptionSheet('medication').filter(({ y }) => y < 0.486 || y >= 0.538);
    const { result } = await read(sheet);
    assert.deepEqual(result.rows, []);
    assert.deepEqual(result.headers.map(({ fields }) => [fields.subject?.value, fields.nre?.value, fields.date?.value]),
        [[SYNTHETIC_SUBJECT, SYNTHETIC_NRE, '2025-04-03']]);
    assert.ok(result.issues.some(({ code, page }) => code === 'no_rows' && page === 1));
});

const variableProfile: DossierPrescriptionProfile = {
    id: 'tabella-sintetica:v1',
    anchors: [
        { text: 'Schema sintetico', box: [0.09, 0.08, 0.45, 0.12] },
        { text: 'Assistito', box: [0.09, 0.19, 0.27, 0.22] },
        { text: 'Voci', box: [0.09, 0.37, 0.39, 0.40] },
        { text: 'Quantità', box: [0.66, 0.37, 0.78, 0.40] },
    ],
    subject: [0.27, 0.19, 0.49, 0.22],
    nre: [0.56, 0.08, 0.9, 0.12],
    date: [0.56, 0.19, 0.9, 0.22],
    prescriber: [0.56, 0.81, 0.9, 0.84],
    kind: [0.09, 0.29, 0.39, 0.33],
    kindMarkers: [{ text: 'Categoria sintetica F', kind: 'medication' }],
    codeMarkers: [{ text: 'ID.Voce', kind: 'medication' }],
    bareCode: { position: 'prefix', formats: ['aic', 'service_dotted'] },
    nreMaxGap: 0.04,
    table: { description: [0.09, 0.40, 0.65, 0.75], quantity: [0.66, 0.40, 0.78, 0.75], maxLineGap: 0.015 },
};

const variableSheet: PrescriptionPrint[] = [
    { text: 'Schema sintetico', x: 0.11, y: 0.102 },
    { text: SYNTHETIC_NRE.slice(0, 5), x: 0.58, y: 0.102 },
    { text: SYNTHETIC_NRE.slice(5), x: 0.64, y: 0.102 },
    { text: 'Assistito', x: 0.11, y: 0.211 },
    { text: SYNTHETIC_SUBJECT, x: 0.28, y: 0.211 },
    { text: SYNTHETIC_DATE, x: 0.58, y: 0.211 },
    { text: 'Voci', x: 0.11, y: 0.392 },
    { text: 'Quantità', x: 0.68, y: 0.392 },
    { text: 'ID.Voce:000000011 Prodotto Alfa', x: 0.12, y: 0.426 },
    { text: '2', x: 0.68, y: 0.426 },
    { text: 'confezione di prova', x: 0.12, y: 0.437 },
    { text: 'Prodotto Beta [AIC: 000000022] confezione prova', x: 0.12, y: 0.496 },
    { text: '1', x: 0.68, y: 0.496 },
    { text: '000000033 - Prodotto Gamma', x: 0.12, y: 0.652 },
    { text: '000000044 Prodotto Delta', x: 0.12, y: 0.704 },
    { text: '4', x: 0.68, y: 0.704 },
    { text: SYNTHETIC_PRESCRIBER, x: 0.58, y: 0.833 },
];

test('a configured table handles uneven spacing, continuation lines, a missing quantity and interleaved code tokens', async () => {
    const previous = process.env.MEDIFLOW_DOSSIER_PRESCRIPTION_PROFILES;
    process.env.MEDIFLOW_DOSSIER_PRESCRIPTION_PROFILES = JSON.stringify([variableProfile]);
    const { map, result } = await read(variableSheet).finally(() => {
        if (previous === undefined) delete process.env.MEDIFLOW_DOSSIER_PRESCRIPTION_PROFILES;
        else process.env.MEDIFLOW_DOSSIER_PRESCRIPTION_PROFILES = previous;
    });
    assert.deepEqual(result, readDossierPrescription(map, [variableProfile]));
    assert.deepEqual(result.rows.map(({ fields }) => [
        fields.description?.value, fields.code?.value, fields.quantity?.value,
    ]), [
        ['Prodotto Alfa confezione di prova', '000000011', 2],
        ['Prodotto Beta confezione prova', '000000022', 1],
        ['Prodotto Gamma', '000000033', undefined],
        ['Prodotto Delta', '000000044', 4],
    ]);
    const [first, second, missing, last] = result.rows;
    assert.equal(first.fields.nre?.value, SYNTHETIC_NRE);
    assert.equal(first.fields.nre?.citations.length, 2);
    assert.equal(first.fields.description?.citations.length, 2);
    assert.equal(first.fields.code?.citations.length, 1);
    assert.equal(second.fields.kind?.value, 'medication');
    assert.ok(missing.issues.some(({ field, code }) => field === 'quantity' && code === 'missing'));
    assert.equal(verifyDossierPrescriptionRow(result, missing), null);
    assert.deepEqual([second, last].map(({ issues }) => issues.map(({ code }) => code)), [['unresolved_table_text'], ['unresolved_table_text']]);
    assert.equal(verifyDossierPrescriptionRow(result, last), null);
    for (const row of [first, second, last]) checkCitations(map, { ...result, rows: [row] });
});

test('a nearby line with its own code opens a new item instead of borrowing the previous quantity', async () => {
    const sheet = variableSheet.map((step) => step.text === 'ID.Voce:000000011 Prodotto Alfa'
        ? { ...step, text: 'Codice prestazione: 99.12.A Prestazione Alfa' }
        : step.text === 'confezione di prova' ? { ...step, text: 'Codice prestazione: 99.12.A Prestazione Alfa bis' } : step);
    const { map } = await read(sheet);
    const result = readDossierPrescription(map, [variableProfile]);
    const [first, repeated] = result.rows;
    assert.deepEqual([first, repeated].map(({ fields }) => [fields.description?.value, fields.code?.value, fields.quantity?.value]), [
        ['Prestazione Alfa', '99.12.A', 2],
        ['Prestazione Alfa bis', '99.12.A', undefined],
    ]);
    assert.ok(repeated.issues.some(({ field, code }) => field === 'quantity' && code === 'missing'));
    assert.equal(verifyDossierPrescriptionRow(result, repeated), null);
    assert.equal(first.fields.description?.citations.length, 1);
});

test('rejects gaps between NRE segments and conflicts between a stated type and a verified code zone', async () => {
    const { map } = await read([
        ...variableSheet.map((step) => step.text === SYNTHETIC_NRE.slice(5) ? { ...step, x: 0.78 }
            : step.text === '000000033 - Prodotto Gamma' ? { ...step, text: '99.12.A Prestazione Gamma' } : step),
        { text: 'Categoria sintetica F', x: 0.12, y: 0.312 },
    ]);
    const result = readDossierPrescription(map, [variableProfile]);
    assert.equal(result.rows.length, 4);
    assert.equal(result.rows[0].fields.nre, null);
    assert.ok(result.rows[0].issues.some(({ field, code }) => field === 'nre' && code === 'unreadable'));
    assert.equal(result.rows[2].fields.code?.value, '99.12.A');
    assert.equal(result.rows[2].role, null);
    const conflict = result.rows[2].issues.find(({ field, code }) => field === 'kind' && code === 'conflict');
    assert.equal(conflict?.citations?.length, 2);
    assert.equal(verifyDossierPrescriptionRow(result, result.rows[2]), null);
    assert.equal(readDossierPrescriptionProfiles([{ ...variableProfile, rows: [
        { description: [0.09, 0.40, 0.65, 0.75], quantity: [0.66, 0.40, 0.78, 0.75] },
    ] }]), undefined);
});

test('literal prefixes qualify values printed in the same step as their labels', async () => {
    const { map } = await read(variableSheet.map((step) => step.text === SYNTHETIC_SUBJECT
        ? { ...step, text: `Codice assistito: ${step.text}` } : step.text === SYNTHETIC_DATE
            ? { ...step, text: `Emissione sintetica: ${step.text}` } : step));
    const profile = { ...variableProfile, fieldLabels: { subject: 'Codice assistito', date: 'Emissione sintetica' } };
    const result = readDossierPrescription(map, [profile]);
    assert.equal(result.rows[0].fields.subject?.value, SYNTHETIC_SUBJECT);
    assert.equal(result.rows[0].fields.date?.value, '2025-04-03');
    const changed = readDossierPrescription(map, [{ ...profile, fieldLabels: { ...profile.fieldLabels, date: 'Prenotazione' } }]);
    assert.equal(changed.rows[0].fields.date, null);
    assert.ok(changed.rows[0].issues.some(({ field, code }) => field === 'date' && code === 'unreadable'));
});

test('a configured code column derives a type only from the allowed format in that column', async () => {
    const sheet = variableSheet.filter(({ y }) => y < 0.4).concat([
        { text: 'Prestazione sintetica', x: 0.12, y: 0.431 },
        { text: '2', x: 0.68, y: 0.431 },
        { text: '99.12.A', x: 0.82, y: 0.431 },
        { text: 'Prestazione sintetica', x: 0.12, y: 0.482 },
        { text: '1', x: 0.68, y: 0.482 },
        { text: '99.12.A', x: 0.15, y: 0.653 },
    ]);
    const { map } = await read(sheet);
    const profile: DossierPrescriptionProfile = {
        ...variableProfile,
        table: { ...variableProfile.table!, code: [0.8, 0.40, 0.93, 0.75] },
        bareCode: { position: 'column', formats: ['service_dotted'] },
    };
    const result = readDossierPrescription(map, [profile]);
    assert.equal(result.rows.length, 3);
    const [valid, missing, displaced] = result.rows;
    assert.equal(valid.fields.code?.value, '99.12.A');
    assert.equal(valid.role, 'requested_service');
    assert.deepEqual(valid.issues.map(({ code }) => code), ['unresolved_table_text']);
    assert.equal(verifyDossierPrescriptionRow(result, valid), null);
    assert.equal(missing.fields.code, null);
    assert.equal(displaced.role, null);
    assert.equal(displaced.fields.code, null);
    assert.equal(readDossierPrescriptionProfiles([{ ...profile, codeMarkers: [{ text: 'AIC', kind: 'service' }] }]), undefined);
});

test('the local host reads seven cited fields from a native reminder with typed NRE cells and a separate date label', async () => {
    const previous = process.env.MEDIFLOW_DOSSIER_PRESCRIPTION_PROFILES;
    process.env.MEDIFLOW_DOSSIER_PRESCRIPTION_PROFILES = JSON.stringify([typedPrescriptionProfile]);
    const medication = typedPrescriptionSheet('medication').map((line) => line.text === `*${SYNTHETIC_NRE.slice(5)}*`
        ? { ...line, text: `*${expandDemoIdentifiers('NRE_TEST_000009').slice(5)}*` } : line);
    const { map, result } = await read(typedPrescriptionSheet('service'), medication).finally(() => {
        if (previous === undefined) delete process.env.MEDIFLOW_DOSSIER_PRESCRIPTION_PROFILES;
        else process.env.MEDIFLOW_DOSSIER_PRESCRIPTION_PROFILES = previous;
    });
    assert.equal(result.status, 'recognized');
    assert.deepEqual(result.issues, []);
    assert.equal(result.rows.length, 2);
    checkCitations(map, result);
    for (const [index, row] of result.rows.entries()) {
        assert.deepEqual(row.issues, []);
        assert.equal(row.fields.subject?.value, SYNTHETIC_SUBJECT);
        assert.equal(row.fields.nre?.value, index === 0 ? SYNTHETIC_NRE : expandDemoIdentifiers('NRE_TEST_000009'));
        assert.equal(row.fields.date?.value, '2025-04-03');
        assert.equal(row.fields.kind?.value, index === 0 ? 'service' : 'medication');
        assert.equal(row.fields.description?.value, index === 0 ? 'Prestazione Alfa' : 'Prodotto Alfa soluzione di prova');
        assert.equal(row.fields.quantity?.value, 2);
        assert.equal(row.fields.code?.value, index === 0 ? 'EX-52' : '000000011');
        const cited = (field: 'subject' | 'nre' | 'date') => row.fields[field]?.citations.map(({ stepId }) =>
            map.pages[index].steps.find(({ id }) => id === stepId)?.text);
        assert.deepEqual(cited('subject'), [`*${SYNTHETIC_SUBJECT}*`]);
        assert.deepEqual(cited('nre'), [`*${SYNTHETIC_NRE.slice(0, 5)}*`, index === 0 ? `*${SYNTHETIC_NRE.slice(5)}*` : `*${expandDemoIdentifiers('NRE_TEST_000009').slice(5)}*`]);
        assert.deepEqual(cited('date'), [SYNTHETIC_DATE]);
        assert.equal(verifyDossierPrescriptionRow(result, row), row);
    }
    const [service] = result.rows;
    const [regional] = service.additionalCodes ?? [];
    assert.equal(regional?.value, 'RG-71');
    assert.equal(regional.role, 'regional');
    const [ref] = regional.citations;
    const cited = map.pages[0].steps.find(({ id }) => id === ref.stepId);
    assert.match(cited?.text ?? '', /\(RG-71\)/u);
    assert.deepEqual(cited?.bounds, ref.bounds);
    assert.equal(verifyDossierPrescriptionRow(result, { ...service, additionalCodes: [] }), null);
    assert.equal(verifyDossierPrescriptionRow(result, { ...service, additionalCodes: [{ ...regional, value: 'RG-72' }] }), null);
});

test('split NRE cells corroborate identical reprints and decline invalid, partial, off-line and conflicting pairs', async () => {
    const base = typedPrescriptionSheet('service');
    const [, prefix, serial] = base;
    const reprint = [{ ...prefix, y: 0.122 }, { ...serial, y: 0.122 }];
    const substitute = (replacement: PrescriptionPrint) => base.map((line) => line === serial ? replacement : line);
    const { map } = await read([...base, ...reprint],
        [...base, reprint[0], { ...reprint[1], text: `*${expandDemoIdentifiers('NRE_TEST_000009').slice(5)}*` }], [...base, reprint[1]],
        substitute({ ...serial, text: '*ISBN000012*' }), substitute({ ...serial, text: `*${SYNTHETIC_NRE.slice(5)}` }),
        substitute({ ...serial, y: 0.087 }), substitute({ ...serial, text: `*${SYNTHETIC_NRE.slice(0, 5)}*` }));
    const result = readDossierPrescription(map, [typedPrescriptionProfile]);
    assert.equal(result.rows.length, 7);
    assert.equal(result.rows[0].fields.nre?.value, SYNTHETIC_NRE);
    assert.equal(result.rows[0].fields.nre?.citations.length, 4);
    assert.deepEqual(result.rows.slice(1).map((row) => row.fields.nre), Array(6).fill(null));
    assert.deepEqual(result.rows.slice(1).map((row) => row.issues.find(({ field }) => field === 'nre')?.code),
        ['conflict', 'missing', 'unreadable', 'unreadable', 'conflict', 'unreadable']);
});

test('a date on a different physical line or beside a different label cannot fill the emission field', async () => {
    const base = typedPrescriptionSheet('service');
    const { map } = await read(base.filter(({ text }) => text !== SYNTHETIC_DATE),
        base.map((step) => step.text === 'Giorno di emissione' ? { ...step, text: 'Giorno di stampa' } : step),
        [...base, { text: '01/02/2025', x: 0.74, y: 0.609, size: 9 }]);
    const result = readDossierPrescription(map, [typedPrescriptionProfile]);
    assert.deepEqual(result.rows.map((row) => row.fields.date), [null, null, null]);
    assert.deepEqual(result.rows.map((row) => row.issues.find(({ field }) => field === 'date')?.code),
        ['missing', 'unreadable', 'unreadable']);
});

test('a positioned date label printed with a trailing colon still names the emission date', async () => {
    const base = typedPrescriptionSheet('service');
    const relabel = (text: string) => base.map((step) => step.text === 'Giorno di emissione' ? { ...step, text, x: 0.25 } : step);
    const { map } = await read(relabel('Giorno di emissione:'), relabel('Giorno di emissione :'), relabel('Giorno di emissione:9'));
    const result = readDossierPrescription(map, [typedPrescriptionProfile]);
    assert.deepEqual(result.rows.map((row) => row.fields.date?.value ?? null), ['2025-04-03', '2025-04-03', null]);
    assert.equal(result.rows[0].fields.date?.citations.length, 1);
});

test('the positioned date label locates the value but is not cited as a passage of the date', async () => {
    const { map } = await read(typedPrescriptionSheet('service'));
    const [row] = readDossierPrescription(map, [typedPrescriptionProfile]).rows;
    const texts = row.fields.date?.citations.map(({ stepId }) => map.pages[0].steps.find(({ id }) => id === stepId)?.text);
    assert.deepEqual(texts, [SYNTHETIC_DATE]);
});

test('a dash that only separates the description from a removed code is not part of the description', async () => {
    const base = typedPrescriptionSheet('medication');
    const describe = (text: string) => base.map((step) => step.text.startsWith('Prodotto Alfa') ? { ...step, text } : step);
    const { map } = await read(describe('Prodotto Alfa soluzione - AIC: 000000011'), describe('AIC: 000000011 - Prodotto Alfa soluzione'),
        describe('Prodotto Alfa - soluzione AIC: 000000011'));
    const result = readDossierPrescription(map, [typedPrescriptionProfile]);
    assert.deepEqual(result.rows.map(({ fields }) => [fields.description?.value, fields.code?.value]), [
        ['Prodotto Alfa soluzione', '000000011'],
        ['Prodotto Alfa soluzione', '000000011'],
        ['Prodotto Alfa - soluzione', '000000011'],
    ]);
    for (const row of result.rows) assert.equal(verifyDossierPrescriptionRow(result, row), row);
});

test('a unique number interleaved by a qualified profile is cited without granting the medication role', async () => {
    const base = typedPrescriptionSheet('medication');
    const rows = [
        'Prodotto Alfa 000000011 soluzione di prova',
        'Prodotto Alfa 000000011 soluzione 000000022 prova',
        'Prodotto Alfa 000000011/17 soluzione di prova',
        'Prodotto Alfa [AIC: 000000011] soluzione di prova',
    ];
    const pages = rows.map((row) => base.map((step) => step.y === 0.41 && step.x === 0.12 ? { ...step, text: row } : step));
    const { map } = await read(...pages);
    const result = readDossierPrescription(map, [{ ...typedPrescriptionProfile, inlineCode: 'aic' }]);
    assert.deepEqual(result.rows.map((row) => [row.fields.code?.value, row.fields.kind?.value, row.fields.description?.value]), [
        ['000000011', undefined, 'Prodotto Alfa soluzione di prova'],
        [undefined, undefined, rows[1]],
        [undefined, undefined, rows[2]],
        ['000000011', 'medication', 'Prodotto Alfa soluzione di prova'],
    ]);
    assert.equal(result.rows[0].fields.code?.citations.length, 1);
    assert.equal(verifyDossierPrescriptionRow(result, result.rows[0]), null);
    assert.ok(result.rows[1].issues.some(({ field, code }) => field === 'code' && code === 'conflict'));
    assert.equal(readDossierPrescription(map, [typedPrescriptionProfile]).rows[0].fields.code, null);
});

test('an equivalence group printed before an active ingredient names a medication only beside a single AIC', async () => {
    const base = typedPrescriptionSheet('medication');
    const rows = [
        '1AB Principio 10MG 30 unita 000000011 Marca*30CPR 10MG -',
        'ABC Principio 10MG 30 unita 000000011 Marca*30CPR 10MG -',
        '1AB Principio 10MG 30 unita uso orale',
        '1AB Principio 000000011 Marca 000000022 confezione',
        '99.99.A Prestazione fittizia',
    ];
    const { map } = await read(...rows.map((row, index) => base.map((step) => step.y === 0.41 && step.x === 0.12 ? { ...step, text: row }
        : step.text === `*${SYNTHETIC_NRE.slice(5)}*` ? { ...step, text: `*000000000${index + 1}*` } : step)));
    const profile: DossierPrescriptionProfile = { ...typedPrescriptionProfile, inlineCode: 'aic',
        bareCode: { position: 'prefix', formats: ['service_dotted', 'equivalence_group'] } };
    const result = readDossierPrescription(map, [profile]);
    assert.deepEqual(result.rows.map(({ fields }) => [fields.kind?.value, fields.code?.value, fields.description?.value]), [
        ['medication', '000000011', '1AB Principio 10MG 30 unita Marca*30CPR 10MG'],
        ['medication', '000000011', 'ABC Principio 10MG 30 unita Marca*30CPR 10MG'],
        [undefined, undefined, rows[2]],
        [undefined, undefined, rows[3]],
        ['service', '99.99.A', 'Prestazione fittizia'],
    ]);
    assert.deepEqual(result.rows[0].issues, []);
    assert.equal(verifyDossierPrescriptionRow(result, result.rows[0]), result.rows[0]);
    assert.ok(result.rows[3].issues.some(({ field, code }) => field === 'code' && code === 'conflict'));
    const ambiguous = readDossierPrescription(map, [{ ...profile, bareCode: { position: 'prefix', formats: ['service_local', 'equivalence_group'] } }]);
    assert.equal(ambiguous.rows[0].fields.kind, null);
    assert.equal(readDossierPrescriptionProfiles([{ ...profile, inlineCode: undefined }]), undefined);
    assert.equal(readDossierPrescriptionProfiles([{ ...profile, bareCode: { position: 'suffix', formats: ['equivalence_group'] } }]), undefined);
});

test('a dotted service code may carry a letter after the second group of digits', async () => {
    const base = typedPrescriptionSheet('service');
    const rows = ['89.7A.3 Visita fittizia', '89.7 Visita fittizia', '89.AB.3 Visita fittizia', '89.7AB.3 Visita fittizia'];
    const { map } = await read(...rows.map((row) => base.map((step) => step.text.startsWith('EX-52') ? { ...step, text: row } : step)));
    const result = readDossierPrescription(map, [{ ...typedPrescriptionProfile, regionalCode: undefined,
        bareCode: { position: 'prefix', formats: ['service_dotted'] } }]);
    assert.deepEqual(result.rows.map(({ fields }) => [fields.kind?.value, fields.code?.value]), [
        ['service', '89.7A.3'], ['service', '89.7'], [undefined, undefined], [undefined, undefined],
    ]);
});

test('a dash closing a physical line of a wrapped description separates it like a dash at its edge', async () => {
    const base = typedPrescriptionSheet('medication');
    const wrapped = (first: string) => [...base.map((step) => step.y === 0.41 && step.x === 0.12 ? { ...step, text: first } : step),
        { ...base.find((step) => step.y === 0.41 && step.x === 0.12)!, text: 'di prova', y: 0.422 }];
    const { map } = await read(wrapped('Prodotto Alfa [AIC: 000000011] soluzione -'), wrapped('Prodotto Alfa [AIC: 000000011] soluzione - x'));
    const profile = { ...typedPrescriptionProfile, table: { ...typedPrescriptionProfile.table!, maxLineGap: 0.015 } };
    const result = readDossierPrescription(map, [profile]);
    assert.deepEqual(result.rows.map(({ fields }) => fields.description?.value),
        ['Prodotto Alfa soluzione di prova', 'Prodotto Alfa soluzione - x di prova']);
    assert.equal(verifyDossierPrescriptionRow(result, result.rows[0]), result.rows[0]);
});

test('only a lone dash at the edge of a physical line is a separator, also at the end of the description', async () => {
    const base = typedPrescriptionSheet('medication');
    const wrapped = (first: string, last: string) => [...base.map((step) => step.y === 0.41 && step.x === 0.12 ? { ...step, text: first } : step),
        { ...base.find((step) => step.y === 0.41 && step.x === 0.12)!, text: last, y: 0.422 }];
    const { map } = await read(
        wrapped('Prodotto Alfa [AIC: 000000011] soluzione', 'di prova -'),
        wrapped('Prodotto Alfa- [AIC: 000000011] soluzione --', '-di prova (orale).'),
    );
    const profile = { ...typedPrescriptionProfile, table: { ...typedPrescriptionProfile.table!, maxLineGap: 0.015 } };
    const result = readDossierPrescription(map, [profile]);
    assert.deepEqual(result.rows.map(({ fields }) => fields.description?.value),
        ['Prodotto Alfa soluzione di prova', 'Prodotto Alfa- soluzione -- -di prova (orale).']);
});
