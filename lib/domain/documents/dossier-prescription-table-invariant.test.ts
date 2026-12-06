import assert from 'node:assert/strict';
import test from 'node:test';
import { StandardFonts } from 'pdf-lib';
import { extractDossierSourceBytes } from './dossier-extraction-host';
import { readDossierPrescription, verifyDossierPrescriptionRow, type DossierPrescriptionProfile,
    type DossierPrescriptionRead } from './dossier-prescription';
import { syntheticPrescriptionPdf, typedPrescriptionProfile, typedPrescriptionSheet,
    type PrescriptionPrint } from './fixtures/dossier-prescription-fixture';

const profile: DossierPrescriptionProfile = {
    ...typedPrescriptionProfile,
    table: { ...typedPrescriptionProfile.table!, maxLineGap: 0.013 },
};

const print = (text: string, y: number, x = 0.12): PrescriptionPrint => ({ text, x, y, size: 9, font: StandardFonts.Courier });
const item = (code: string, description: string, quantity: string, y: number) => [print(`${code} ${description}`, y), print(quantity, y, 0.75)];
const alfa = item('EX-11', 'Prestazione Alfa', '1', 0.37);
const beta = item('EX-22', 'Prestazione Beta prima parte', '2', 0.40);
const gamma = item('EX-33', 'Prestazione Gamma', '3', 0.46);

function sheet(...table: readonly PrescriptionPrint[]): PrescriptionPrint[] {
    const outside = typedPrescriptionSheet('service').filter(({ y }) => y < 0.35 || y > 0.53);
    return [...outside, ...table];
}

async function read(...pages: readonly (readonly PrescriptionPrint[])[]): Promise<DossierPrescriptionRead> {
    const extraction = await extractDossierSourceBytes(await syntheticPrescriptionPdf(pages));
    assert.equal(extraction.status, 'extracted');
    return readDossierPrescription(extraction.stepMap, [profile]);
}

function acquirable(result: DossierPrescriptionRead) {
    return result.rows.map((row) => [row.fields.code?.value ?? null, verifyDossierPrescriptionRow(result, row) !== null]);
}

function unresolved(result: DossierPrescriptionRead) {
    return result.rows.filter((row) => row.fields.code && row.issues.some(({ code }) => code === 'unresolved_table_text'))
        .map((row) => row.fields.code?.value);
}

test('a clean table keeps every complete row acquirable, also with a description wrapped within the line gap', async () => {
    const result = await read(sheet(...alfa, ...beta, print('seconda parte', 0.412), ...gamma));
    assert.deepEqual(result.rows.map(({ fields }) => fields.description?.value),
        ['Prestazione Alfa', 'Prestazione Beta prima parte seconda parte', 'Prestazione Gamma']);
    assert.deepEqual(acquirable(result), [['EX-11', true], ['EX-22', true], ['EX-33', true]]);
    assert.deepEqual(unresolved(result), []);
});

test('a second description line beyond the line gap blocks the truncated row and the next one, not the earlier row', async () => {
    const result = await read(sheet(...alfa, ...beta, print('seconda parte', 0.4169), ...gamma));
    const truncated = result.rows.find(({ fields }) => fields.code?.value === 'EX-22');
    assert.equal(truncated?.fields.description?.value, 'Prestazione Beta prima parte');
    assert.deepEqual(acquirable(result), [['EX-11', true], ['EX-22', false], [null, false], ['EX-33', false]]);
    assert.deepEqual(unresolved(result), ['EX-22', 'EX-33']);
    const issue = truncated?.issues.find(({ code }) => code === 'unresolved_table_text');
    assert.equal(issue?.field, 'description');
    assert.ok(issue?.citations?.length);
});

test('a description on three lines beyond the line gap blocks the rows on both sides of every loose line', async () => {
    const result = await read(sheet(...alfa, ...beta, print('seconda parte', 0.4169), print('terza parte', 0.4338), ...gamma));
    assert.deepEqual(acquirable(result), [['EX-11', true], ['EX-22', false], [null, false], [null, false], ['EX-33', false]]);
    assert.deepEqual(unresolved(result), ['EX-22', 'EX-33']);
});

test('a free note between two rows blocks both of them', async () => {
    const result = await read(sheet(...alfa, ...beta, print('Nota libera di prova', 0.43), ...gamma));
    assert.deepEqual(acquirable(result), [['EX-11', true], ['EX-22', false], [null, false], ['EX-33', false]]);
});

test('a passage in the table that falls in no cell blocks the rows around it', async () => {
    const result = await read(sheet(...alfa, ...beta, print('x', 0.43, 0.712), ...gamma));
    assert.deepEqual(result.rows.length, 3);
    assert.deepEqual(acquirable(result), [['EX-11', true], ['EX-22', false], ['EX-33', false]]);
    assert.deepEqual(unresolved(result), ['EX-22', 'EX-33']);
});

test('a continuation that runs into the quantity column blocks the row it may complete', async () => {
    const result = await read(sheet(...alfa, ...beta, print('che sconfina', 0.4169, 0.66), ...gamma));
    assert.deepEqual(acquirable(result), [['EX-11', true], ['EX-22', false], [null, false], ['EX-33', false]]);
});

test('a row split by the page break blocks the last row before the break and the first complete row after it', async () => {
    const result = await read(
        sheet(...alfa, ...item('EX-22', 'Prestazione Beta prima parte', '2', 0.51)),
        sheet(print('seconda parte', 0.37), ...item('EX-33', 'Prestazione Gamma', '3', 0.40), ...item('EX-44', 'Prestazione Delta', '4', 0.43)),
    );
    assert.deepEqual(acquirable(result), [['EX-11', true], ['EX-22', false], [null, false], ['EX-33', false], ['EX-44', true]]);
    assert.deepEqual(result.rows.filter(({ fields }) => fields.code?.value === 'EX-22')[0].issues
        .find(({ code }) => code === 'unresolved_table_text')?.citations?.map(({ page }) => page).filter((page, index, all) => all.indexOf(page) === index), [2]);
});

test('a continuation line opening with a three-letter word joins the row instead of posing as an equivalence group', async () => {
    const medication: DossierPrescriptionProfile = { ...profile, inlineCode: 'aic',
        bareCode: { position: 'prefix', formats: ['service_dotted', 'equivalence_group'] },
        table: { ...profile.table!, maxLineGap: 0.018 } };
    const extraction = await extractDossierSourceBytes(await syntheticPrescriptionPdf([sheet(
        print('1AB Principio 10MG 000000011 Marca', 0.40), print('2', 0.40, 0.75), print('PER USO DI PROVA', 0.4169),
        print('2CD Principio 000000033 Gamma', 0.46), print('3', 0.46, 0.75),
    )]));
    assert.equal(extraction.status, 'extracted');
    const result = readDossierPrescription(extraction.stepMap, [medication]);
    assert.deepEqual(result.rows.map(({ fields }) => [fields.code?.value, fields.description?.value]),
        [['000000011', '1AB Principio 10MG Marca PER USO DI PROVA'], ['000000033', '2CD Principio Gamma']]);
    assert.deepEqual(result.rows.map((row) => row.issues.map(({ code, field }) => `${code}:${field}`)), [[], []]);
    assert.ok(result.rows.every((row) => verifyDossierPrescriptionRow(result, row) === row));
});
