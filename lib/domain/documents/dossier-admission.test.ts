import assert from 'node:assert/strict';
import test from 'node:test';
import { syntheticTaxCode } from '../../patient-identity.test-support.ts';
import { dossierIdentityText, evaluateDossierAdmission } from './dossier-admission';
import { collectDossierTaxCodes, evaluateDossierGroupIdentity, type DossierHostExtraction } from './dossier-import';
import { dossierPagedMap, dossierStepId, type DossierStepPage } from './dossier-step-map';

const digest = '2'.repeat(64);
const first = syntheticTaxCode(541);
const second = syntheticTaxCode(542);
const relative = syntheticTaxCode(543);
const physician = syntheticTaxCode(544);
const source = (markdown: string, pages?: DossierStepPage[]): DossierHostExtraction => ({
    status: 'extracted', markdown, ocr: null, ...(pages ? { stepMap: dossierPagedMap(digest, pages) } : {}),
});
const admit = (host: DossierHostExtraction) => evaluateDossierAdmission(host, digest, 'referto.pdf');

function page(number: number, segments: readonly (readonly [string, number, number])[], partial = false): DossierStepPage {
    return { page: number, status: 'located', ...(partial ? { coverage: 'partial' } : {}),
        steps: segments.map(([text, x, y], index) => ({ id: dossierStepId(digest, number, index + 1), text,
            bounds: { x, y, width: 0.21, height: 0.024 } })) };
}

test('reconstructs adjacent roles and values independently of native text order', () => {
    const input = source(`Modulo sintetico\n${first}\nCodice fiscale\nAssistito: Lia Esempio\n${second}\nCodice fiscale`, [
        page(1, [[first, 0.52, 0.14], ['Assistito: Ada Esempio', 0.1, 0.08], ['Codice fiscale', 0.1, 0.14]]),
        page(2, [[second, 0.52, 0.14], ['Codice fiscale', 0.1, 0.14], ['Assistito: Lia Esempio', 0.1, 0.08]]),
    ]);
    assert.deepEqual(admit(input), { status: 'blocked', code: 'separation_required',
        assignments: [{ patientCode: first, pages: [1] }, { patientCode: second, pages: [2] }] });
});

test('one verified patient and another unresolved identifier or named subject cannot be preserved', () => {
    const label = `Codice fiscale paziente: ${first}`;
    assert.equal(admit(source(`${label}\nCodice fiscale\n${second}`)).status, 'blocked');
    assert.deepEqual(admit(source(`${label}\nAssistito: Lia Esempio`, [
        page(1, [[label, 0.1, 0.1]]), page(2, [['Assistito: Lia Esempio', 0.1, 0.1]]),
    ])), { status: 'blocked', code: 'identity_conflict' });
    assert.equal(admit(source(`${label}\nPaziente\nLia Esempio\nCodice fiscale\n${second}`, [
        page(1, [[label, 0.1, 0.1]], true),
    ])).status, 'blocked');
});

test('keeps an adjacent prescriber and relative in their roles and deduplicates labelled barcodes', () => {
    const text = [
        'Assistito: Ada Esempio', `Codice fiscale: ${first}`,
        'Prescrittore:', 'Codice fiscale', physician,
        'Familiare:', 'Cognome e nome: Lia Esempio', 'Codice fiscale', relative,
        'Codice a barre', physician, `Barcode: ${first}`,
    ].join('\n');
    const input = source(text);
    assert.deepEqual(admit(input), { status: 'admitted' });
    assert.deepEqual(collectDossierTaxCodes(dossierIdentityText(input, digest)).map(({ role }) => role),
        ['patient_cf', 'professional_cf', 'secondary_cf']);
    assert.equal(admit(source(`${text}\nBarcode: ${second}`)).status, 'blocked');
});

test('keeps the separate columns of a labelled identity table', () => {
    const labels = [['Codice fiscale assistito', 0.1, 0.1], ['Codice fiscale del medico', 0.55, 0.1]] as const;
    const markdown = `Referto sintetico\nCodice fiscale assistito Codice fiscale del medico\n${first} ${physician}`;
    const single = source(markdown, [page(1, [[physician, 0.55, 0.14], ...labels, [first, 0.1, 0.14]])]);
    assert.deepEqual(admit(single), { status: 'admitted' });
    const shared = source(`Modulo sintetico\nCodice fiscale assistito Codice fiscale assistito\n${first} ${second}`, [
        page(1, [[second, 0.55, 0.14], labels[0], ['Codice fiscale assistito', 0.55, 0.1], [first, 0.1, 0.14]]),
    ]);
    assert.deepEqual(admit(shared), { status: 'blocked', code: 'shared_page' });
});

test('scan, resource limit and incomplete visual map leave the identity to the physician', () => {
    for (const detail of ['image_or_scan', 'resource_limit', 'incomplete_document'] as const) {
        assert.deepEqual(admit({ status: 'failed', detail }), { status: 'unverified', code: 'identity_unreadable' });
    }
    const label = `Codice fiscale paziente: ${first}`;
    assert.deepEqual(admit(source(label, [page(1, [[label, 0.1, 0.1]], true)])),
        { status: 'unverified', code: 'identity_unreadable' });
    assert.deepEqual(admit(source(label, [page(1, [[label, 0.1, 0.1]])])), { status: 'admitted' });
});

test('SSN page layout preserves both barcode delimiters and separates the prescriber from the patient', () => {
    const address = `INDIRIZZO: VIA DI PROVA 1 CAP: 00000 PROV: XX *${first}*`;
    const rows = ['SERVIZIO SANITARIO NAZIONALE', 'REGIONE DI PROVA',
        "COGNOME E NOME/ INIZIALI DELL'ASSISTITO: PERSONA SINTETICA",
        address,
        `DATA: 01/01/2026 CODICE FISCALE DEL MEDICO: ${physician}`];
    const layout = (n: number, lines: string[]) => page(n, lines.map((line, i) => [line, 0.1, 0.1 + i * 0.08]));
    const mapped = (lines: string[], split = false) => source(lines.join(' '), split
        ? [layout(1, lines.slice(0, -1)), layout(2, lines.slice(-1))] : [layout(1, lines)]);
    const roles = (input: DossierHostExtraction) => collectDossierTaxCodes(dossierIdentityText(input, digest))
        .map(code => [code.value, code.role]);
    assert.deepEqual(roles(mapped(rows)), [[first, 'patient_cf'], [physician, 'professional_cf']]);
    assert.equal(admit(mapped(rows)).status, 'admitted');
    const patients = [{ id: 'a', taxCode: first }, { id: 'b', taxCode: physician }];
    const match = (input: DossierHostExtraction, patient = 'a') => evaluateDossierGroupIdentity(
        [{ taxCodes: collectDossierTaxCodes(dossierIdentityText(input, digest)) }], patients, patient, null);
    assert.equal(match(mapped(rows)).status, 'matched');
    assert.equal(match(mapped(rows), 'b').blocking, true);
    for (const other of [mapped(rows, true), mapped(rows.map(line => line.replace(/\*$/u, ''))),
        mapped(rows.slice(1)), mapped([...rows, address])]) {
        assert.notEqual(match(other).status, 'matched');
    }
});
