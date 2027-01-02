/* WUL-804: dossier from a folder through the real local Web route, writers, extraction and OCR. Synthetic data only. */
import { expect, test, type Page } from '@playwright/test';
import { createHash } from 'node:crypto';
import Database from 'better-sqlite3';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { CDA_CF, CDA_SIGNED_FIRST_VERSION, CDA_XML, syntheticCdaPdf } from '../lib/domain/documents/fixtures/pdf-cda-fixture.ts';
import { prescriptionSheet, SYNTHETIC_SUBJECT, syntheticPrescriptionPdf } from '../lib/domain/documents/fixtures/dossier-prescription-fixture.ts';

import { bootstrapUnlockedSession, openPatientSection, openUnlockedDocument, unlockIfNeeded } from './utils';
import { test as isolatedTest } from './fixtures/isolated-runtime';
import { fetchInterceptedRequest } from './fixtures/trusted-web-request';
import { randomSyntheticTaxCode as syntheticTaxCode, syntheticTaxCode as fixtureTaxCode } from '../lib/patient-identity.test-support.ts';

const PIN = process.env.E2E_PIN || '1234';
const legacyPin = '0123456789abcdef'.repeat(4);
const legacyArchive = isolatedTest.extend({ existingPin: legacyPin });

async function previewWithoutCode(page: Page, root: string) {
    const fileName = 'referto-senza-identificativo.pdf';
    writeFileSync(path.join(root, fileName), await textPdf(['Referto sintetico', 'Cognome: Inventata', 'Nome: Xdata', 'Data di nascita: 03/02/1980']));
    await openUnlockedDocument(page, '/patients/import/dossier', legacyPin);
    const panel = page.getByTestId('dossier-import');
    await panel.getByTestId('dossier-folder').setInputFiles(root);
    const group = panel.getByTestId('dossier-group');
    await expect(group).toHaveAttribute('data-identity', 'no_document_cf', { timeout: 60_000 });
    const destination = group.getByLabel('Scheda di destinazione');
    await expect(destination).toHaveValue('');
    await expect(group.getByTestId('dossier-new-patient')).toContainText('Nessuna scheda trovata per questo paziente.');
    await group.getByRole('button', { name: 'Crea nuova scheda' }).click();
    const create = group.getByTestId('patient-document-create');
    await create.getByRole('button', { name: 'Avvia la revisione del documento' }).click();
    await expect(create.getByRole('heading', { name: 'Revisione dei dati' })).toBeVisible({ timeout: 60_000 });
    await expect(create.getByLabel('Nome', { exact: true })).toHaveValue('');
    await create.getByLabel('Nome', { exact: true }).fill('Xdata');
    await create.getByLabel('Cognome', { exact: true }).fill('Inventata');
    await create.getByLabel('Data di nascita', { exact: true }).fill('1980-02-03');
    await create.getByLabel('Identificativo', { exact: true }).selectOption('none');
    await create.getByRole('button', { name: 'Prosegui alla conferma' }).click();
    await create.getByLabel('PIN di conferma').fill(legacyPin);
    await expect(create.getByRole('button', { name: 'Conferma creazione con PIN' })).toBeDisabled();
    await create.getByRole('button', { name: 'È il PIN del mio archivio precedente' }).click();
    return { panel, group, destination, create };
}

legacyArchive('Dossier: con un codice discordante la creazione si ferma senza perdere il modulo', async ({ page }) => {
    legacyArchive.setTimeout(120_000);
    await bootstrapUnlockedSession(page, legacyPin);
    const root = mkdtempSync(path.join(tmpdir(), 'mediflow-dossier-discordant-'));
    try {
        const other = await createPatient(page, CF_A);
        for (const index of [1, 2]) {
            writeFileSync(path.join(root, `referto-${index}.pdf`), await textPdf([`Referto sintetico ${index}`, 'Cognome: Zsample', 'Nome: Xone',
                `Codice fiscale paziente: ${CF_C}`, 'Data referto: 05/05/2025'], 40));
        }
        await openUnlockedDocument(page, '/patients/import/dossier', legacyPin);
        const panel = page.getByTestId('dossier-import');
        await panel.getByTestId('dossier-folder').setInputFiles(root);
        const group = panel.getByTestId('dossier-group');
        await expect(group).toHaveAttribute('data-identity', 'unmatched_cf', { timeout: 60_000 });
        const source = group.getByLabel('Documento da cui creare la scheda');
        await source.selectOption({ label: 'referto-1.pdf' });
        await expect(source.locator('option:checked')).toHaveText('referto-1.pdf');
        await group.getByRole('button', { name: 'Crea nuova scheda' }).click();
        const create = group.getByTestId('patient-document-create');
        await create.getByRole('button', { name: 'Avvia la revisione del documento' }).click();
        const name = create.getByLabel('Nome', { exact: true });
        await expect(name).toBeVisible({ timeout: 60_000 });
        for (const label of ['codice fiscale', 'cognome', 'nome']) await create.getByRole('button', { name: 'Usa per ' + label, exact: true }).click();
        const proceed = create.getByRole('button', { name: 'Prosegui alla conferma' });
        await expect(proceed).toBeEnabled();
        const destination = group.getByLabel('Scheda di destinazione');
        await destination.selectOption(other);
        await expect(group).toHaveAttribute('data-identity', 'discordant');
        await expect(name).toHaveValue('Xone');
        await expect(name).toBeDisabled();
        await expect(proceed).toBeDisabled();
        await destination.selectOption('');
        await expect(name).toBeEnabled();
        await expect(name).toHaveValue('Xone');
        await proceed.click();
        const pin = create.getByLabel('PIN di conferma');
        const confirm = create.getByRole('button', { name: 'Conferma creazione con PIN' });
        await pin.fill(legacyPin);
        await create.getByRole('button', { name: 'È il PIN del mio archivio precedente' }).click();
        await expect(confirm).toBeEnabled();
        await destination.selectOption(other);
        await expect(pin).toBeDisabled();
        await expect(confirm).toBeDisabled();
        await destination.selectOption('');
        await expect(confirm).toBeEnabled();
        const exclude = group.getByRole('row').filter({ hasText: 'referto-1.pdf' }).getByLabel('Escludi questa fonte');
        await expect(exclude).toBeDisabled();
        await expect(group.getByRole('row').filter({ hasText: 'referto-2.pdf' }).getByLabel('Escludi questa fonte')).toBeEnabled();
        await group.getByRole('button', { name: 'Chiudi la creazione' }).click();
        await expect(exclude).toBeEnabled();
        await exclude.check();
        await expect(source.locator('option')).toHaveText(['referto-2.pdf']);
        await expect(source.locator('option:checked')).toHaveText('referto-2.pdf');
        await group.getByRole('button', { name: 'Crea nuova scheda' }).click();
        await expect(create).toContainText('Una lavorazione da documento richiede verifica');
        await expect(create.getByRole('button', { name: 'Avvia la revisione del documento' })).toHaveCount(0);
        await create.getByRole('button', { name: 'Ritira la lavorazione' }).click();
        await expect(create).toContainText('Lavorazione ritirata. Nessuna scheda creata.');
        await expect(create).toContainText('referto-2.pdf');
        expect(await attachmentCount(page, other)).toBe(0);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

legacyArchive('Dossier senza CF: il cambio di destinazione mantiene la ricevuta in arrivo senza spostare il documento', async ({ page }) => {
    legacyArchive.setTimeout(120_000);
    await bootstrapUnlockedSession(page, legacyPin);
    const root = mkdtempSync(path.join(tmpdir(), 'mediflow-dossier-late-'));
    const { promise: wait, resolve: release } = Promise.withResolvers<void>();
    try {
        const other = await createPatient(page, syntheticTaxCode());
        const { destination, create } = await previewWithoutCode(page, root);
        let status = 0;
        await page.route('**/api/patients/document-create', async route => {
            const body: unknown = route.request().postDataJSON();
            if (!body || typeof body !== 'object' || !('operation' in body) || body.operation !== 'execute') return route.continue();
            const response = await fetchInterceptedRequest(route);
            status = response.status();
            await wait;
            await route.fulfill({ response });
        });
        await create.getByRole('button', { name: 'Conferma creazione con PIN' }).click();
        await expect.poll(() => status, { timeout: 30_000 }).toBe(200);
        await destination.selectOption(other);
        await expect(create).toBeVisible();
        release();
        await expect(create.getByRole('heading', { name: 'Scheda creata', exact: true })).toBeVisible();
        const href = await create.getByRole('link', { name: 'Apri la scheda', exact: true }).getAttribute('href');
        const patientId = href?.split('/').at(-1);
        if (!patientId || patientId === other) throw new Error('Ricevuta senza la nuova scheda.');
        await expect(destination.locator(`option[value="${patientId}"]`)).toHaveCount(1);
        await expect(destination).toHaveValue(other);
        expect(await attachmentCount(page, other)).toBe(0);
        expect(await attachmentCount(page, patientId)).toBe(1);
        await destination.selectOption(patientId);
        await expect(create).toHaveCount(0);
    } finally {
        release();
        rmSync(root, { recursive: true, force: true });
    }
});

legacyArchive('Dossier senza CF: crea dalla fonte con PIN storico e richiede la conferma al collegamento', async ({ page }) => {
    legacyArchive.setTimeout(120_000);
    await bootstrapUnlockedSession(page, legacyPin);
    const root = mkdtempSync(path.join(tmpdir(), 'mediflow-dossier-no-identifier-'));
    try {
        const { panel, group, destination, create } = await previewWithoutCode(page, root);
        await create.getByRole('button', { name: 'Conferma creazione con PIN' }).click();
        await expect(create.getByRole('heading', { name: 'Scheda creata', exact: true })).toBeVisible({ timeout: 30_000 });
        await expect(destination).not.toHaveValue('');
        const patientId = await destination.inputValue();
        await expect(group).toHaveAttribute('data-identity', 'no_document_cf');
        const save = group.getByRole('button', { name: 'Salva 1 originale nella scheda', exact: true });
        await expect(save).toBeDisabled();
        expect(await attachmentCount(page, patientId)).toBe(1);
        await group.getByLabel('Ho controllato le fonti e confermo che appartengono alla scheda scelta.').check();
        await save.click();
        await expect(group.getByTestId('dossier-acquire-outcome')).toHaveText('Già in MediFlow: riusato, non duplicato', { timeout: 60_000 });
        expect(await attachmentCount(page, patientId)).toBe(1);
        await page.reload();
        await unlockIfNeeded(page, legacyPin);
        await panel.getByTestId('dossier-folder').setInputFiles(root);
        await expect(group).toHaveAttribute('data-identity', 'no_document_cf', { timeout: 60_000 });
        await expect(destination).toHaveValue('');
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

legacyArchive('Dossier: un PIN storico per cinque gruppi, tre schede e due rifiuti motivati', async ({ page, isolatedRuntime }, info) => {
    legacyArchive.setTimeout(150_000);
    const root = mkdtempSync(path.join(tmpdir(), 'mediflow-dossier-batch-'));
    const codes = [191, 192, 193, 194, 195].map(fixtureTaxCode);
    const invalid = codes[2].slice(0, -1) + (codes[2].endsWith('A') ? 'B' : 'A');
    try {
        await bootstrapUnlockedSession(page, legacyPin);
        for (const [index, firstName] of ['Qax', 'Qahh', 'Qaw', 'Qaq', 'Qaj'].entries()) {
            const folder = path.join(root, `Gruppo-${index + 1}`);
            mkdirSync(folder);
            writeFileSync(path.join(folder, 'documento.pdf'), await textPdf([
                'Documento sintetico', `Nome: ${firstName}`, 'Cognome: Esempio', 'Data di nascita: 01/01/1980',
                `Codice fiscale paziente: ${index === 2 ? invalid : codes[index]}`,
            ]));
        }
        await openUnlockedDocument(page, '/patients/import/dossier', legacyPin);
        const panel = page.getByTestId('dossier-import');
        await panel.getByTestId('dossier-folder').setInputFiles(root);
        const groups = panel.getByTestId('dossier-group');
        await expect(groups).toHaveCount(5, { timeout: 60_000 });
        for (const group of await groups.all()) await expect(group.getByLabel('Scheda di destinazione')).toHaveValue('');
        await panel.getByRole('button', { name: 'Continua senza backup' }).click();
        await createPatient(page, codes[1]);
        const database = new Database(path.join(isolatedRuntime.dataDirectory, 'medical.db'), { readonly: true, fileMustExist: true });
        try {
            const audits = () => database.prepare("SELECT subject_ref, source_surface FROM audit_events WHERE event_type = 'patient.created' ORDER BY rowid").all();
            const before = audits().length;
            const batch = panel.getByTestId('dossier-batch');
            await batch.getByRole('button', { name: 'Rivedi le nuove schede (5)' }).click();
            const rows = batch.getByTestId('dossier-batch-row');
            const first = rows.filter({ hasText: 'Gruppo-1/documento.pdf' });
            await expect(first.getByLabel('Nome', { exact: true })).toHaveValue('Qax');
            await expect(first.getByLabel('Codice fiscale')).toHaveValue(codes[0]);
            await expect(first.getByLabel('Data di nascita')).toHaveValue('1980-01-01');
            await first.getByLabel('Escludi').check();
            await batch.getByRole('button', { name: 'Prosegui alla conferma (4)' }).click();
            await batch.getByLabel('PIN di conferma').fill(legacyPin);
            await batch.getByRole('button', { name: 'Torna alla revisione' }).click();
            await first.getByLabel('Escludi').uncheck();
            await first.getByLabel('Nome', { exact: true }).fill('Nomess');
            await batch.getByRole('button', { name: 'Prosegui alla conferma (5)' }).click();
            await expect(batch.getByLabel('PIN di conferma')).toHaveValue('');
            await expect(rows).toHaveCount(5);
            await expect(first).toContainText('Nomess');
            await info.attach('dossier-conferma', { body: await batch.screenshot(), contentType: 'image/png' });
            const operations: string[] = [];
            page.on('request', request => {
                if (new URL(request.url()).pathname === '/api/patients/document-create') {
                    operations.push((request.postDataJSON() as { operation: string }).operation);
                }
            });
            await batch.getByLabel('PIN di conferma').fill(legacyPin);
            await expect(batch.getByRole('button', { name: 'Conferma con PIN (5)' })).toBeDisabled();
            await batch.getByRole('button', { name: 'È il PIN del mio archivio precedente' }).click();
            await batch.getByRole('button', { name: 'Conferma con PIN (5)' }).click();
            const results = batch.getByTestId('dossier-batch-results');
            await expect(results.getByRole('status')).toHaveText('Create 3, non create 2.', { timeout: 90_000 });
            await expect(results).toContainText('Codice fiscale già presente nell’ambulatorio.');
            await expect(results).toContainText('Codice fiscale non valido.');
            await expect(results.getByRole('link', { name: 'Apri la scheda' })).toHaveCount(3);
            expect(operations.filter(operation => operation === 'batch-confirm' || operation === 'execute')).toEqual(['batch-confirm']);
            expect(operations.filter(operation => operation === 'batch-execute')).toHaveLength(3);
            expect(audits().slice(before)).toHaveLength(3);
            expect(database.prepare('SELECT first_name FROM patients WHERE tax_code = ?').get(codes[0])).toEqual({ first_name: 'Nomess' });
            expect(database.prepare('SELECT COUNT(*) AS n FROM patients WHERE tax_code = ?').get(codes[1])).toEqual({ n: 1 });
            expect(database.prepare('SELECT COUNT(*) AS n FROM patients WHERE tax_code = ?').get(invalid)).toEqual({ n: 0 });
            const createdIds = (audits().slice(before) as { subject_ref: string; source_surface: string }[])
                .map(event => {
                    expect(event.source_surface).toBe('web');
                    return event.subject_ref;
                });
            for (const patientId of createdIds) expect(await attachmentCount(page, patientId)).toBe(1);
            await info.attach('dossier-esito', { body: await results.screenshot(), contentType: 'image/png' });
        } finally { database.close(); }
    } finally { rmSync(root, { recursive: true, force: true }); }
});

isolatedTest('Dossier: l’esito incerto di una riga lascia proseguire e si può ritirare dopo il reload', async ({ page }, info) => {
    isolatedTest.setTimeout(120_000);
    const pin = '314159';
    const root = mkdtempSync(path.join(tmpdir(), 'mediflow-dossier-batch-receipt-'));
    try {
        await bootstrapUnlockedSession(page, pin);
        for (const [index, firstName] of ['Qapp', 'Qavv'].entries()) {
            const folder = path.join(root, `Gruppo-${index + 1}`);
            mkdirSync(folder);
            writeFileSync(path.join(folder, 'documento.pdf'), await textPdf([
                'Documento sintetico', `Nome: ${firstName}`, 'Cognome: Prova', 'Data di nascita: 01/01/1980',
                `Codice fiscale paziente: ${fixtureTaxCode(201 + index)}`,
            ]));
        }
        await openUnlockedDocument(page, '/patients/import/dossier', pin);
        const panel = page.getByTestId('dossier-import');
        await panel.getByTestId('dossier-folder').setInputFiles(root);
        const batch = panel.getByTestId('dossier-batch');
        await batch.getByRole('button', { name: 'Rivedi le nuove schede (2)' }).click({ timeout: 60_000 });
        await batch.getByRole('button', { name: 'Prosegui alla conferma (2)' }).click();
        await batch.getByLabel('PIN di conferma').fill(pin);
        let lost = false;
        await page.route('**/api/patients/document-create', async route => {
            if (!lost && (route.request().postDataJSON() as { operation: string }).operation === 'batch-execute') {
                lost = true;
                await route.abort('failed');
            } else await route.continue();
        });
        await batch.getByRole('button', { name: 'Conferma con PIN (2)' }).click();
        const results = batch.getByTestId('dossier-batch-results');
        await expect(results.getByRole('status')).toHaveText('Create 1, non create 0, da verificare 1.', { timeout: 60_000 });
        await expect(results.getByRole('button', { name: 'Rileggi esito' })).toBeVisible();
        await info.attach('dossier-esito-incerto', { body: await results.screenshot(), contentType: 'image/png' });
        await page.reload();
        await unlockIfNeeded(page, pin);
        await batch.getByRole('button', { name: 'Rileggi esito' }).click();
        await expect(batch.getByText('Esito da verificare')).toBeVisible();
        await batch.getByRole('button', { name: 'Ritira', exact: true }).click();
        await expect(batch.getByText('Lavorazione ritirata.')).toBeVisible();
        await expect(batch.getByRole('button', { name: 'Rileggi esito' })).toHaveCount(0);
    } finally { rmSync(root, { recursive: true, force: true }); }
});

const CF_A = syntheticTaxCode();
let CF_B = syntheticTaxCode();
while (CF_B === CF_A) CF_B = syntheticTaxCode();
let CF_C = syntheticTaxCode();
while (CF_C === CF_A || CF_C === CF_B) CF_C = syntheticTaxCode();

async function textPdf(lines: string[], spacing = 18): Promise<Uint8Array> {
    const document = await PDFDocument.create();
    const font = await document.embedFont(StandardFonts.Helvetica);
    const page = document.addPage([595, 842]);
    lines.forEach((line, index) => page.drawText(line, { x: 40, y: 800 - index * spacing, size: 11, font }));
    return document.save();
}

/** Referto di laboratorio impaginato a colonne, come i referti reali: AnyDoc tende a unirne le righe. */
async function labPdf(taxCode: string): Promise<Uint8Array> {
    const document = await PDFDocument.create();
    const font = await document.embedFont(StandardFonts.Helvetica);
    const page = document.addPage([595, 842]);
    ['Referto di laboratorio sintetico', `Sig. Xdemo Zcase C.F.: ${taxCode}`, 'Data prelievo: 10/01/2025']
        .forEach((line, index) => page.drawText(line, { x: 40, y: 800 - index * 18, size: 11, font }));
    [['Creatinina', '0,9', 'mg/dL', '0,6-1,2'], ['Sodio', '140', 'mmol/L', '135-145']]
        .forEach((row, index) => row.forEach((cell, column) => page.drawText(cell, { x: 40 + column * 130, y: 700 - index * 18, size: 11, font })));
    return document.save();
}

async function blankPdf(): Promise<Uint8Array> {
    const document = await PDFDocument.create();
    document.addPage([595, 842]);
    return document.save();
}

/** Scansione sintetica: testo reso dal browser locale, fotografato e messo in un PDF di sola immagine. */
async function scannedPdf(page: Page, lines: string[]): Promise<Uint8Array> {
    const scan = await page.context().newPage();
    try {
        await scan.setViewportSize({ width: 1240, height: 1754 });
        await scan.setContent(`<html><body style="margin:0;background:#fff;color:#000;font:48px/1.6 Helvetica,Arial,sans-serif;padding:96px">${
            lines.map((line) => `<p style="margin:0 0 24px">${line}</p>`).join('')}</body></html>`);
        const png = await scan.screenshot({ type: 'png' });
        const document = await PDFDocument.create();
        const image = await document.embedPng(png);
        const sheet = document.addPage([595, 842]);
        sheet.drawImage(image, { x: 0, y: 0, width: 595, height: 842 });
        return document.save();
    } finally { await scan.close(); }
}

async function createPatient(page: Page, taxCode: string, names = { firstName: 'Xdemo', lastName: 'Zcase' }): Promise<string> {
    return page.evaluate(async ({ code, names }) => {
        const response = await fetch('/api/patients', { method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ...names, taxCode: code, birthDate: '1980-01-01T00:00:00.000Z', diagnoses: [] }) });
        if (!response.ok) throw new Error(`Synthetic patient: HTTP ${response.status}`);
        return (await response.json() as { id: string }).id;
    }, { code: taxCode, names });
}

async function attachmentCount(page: Page, patientId: string): Promise<number> {
    return page.evaluate(async (id) => {
        const response = await fetch(`/api/attachments?patientId=${encodeURIComponent(id)}&metadata=true`, { cache: 'no-store' });
        return (await response.json() as Array<{ patientId: string }>).filter((row) => row.patientId === id).length;
    }, patientId);
}

async function observations(page: Page, patientId: string) {
    return page.evaluate(async (id) => (await (await fetch(`/api/observations?patientId=${encodeURIComponent(id)}`, { cache: 'no-store' })).json()) as
        Array<{ code: string; value: string | number; unitCode: string; patientId: string }>, patientId);
}

isolatedTest('Dossier CDA2: mostra il passaggio strutturato e attende la conferma prima di conservare il PDF', async ({ page, isolatedRuntime }, info) => {
    isolatedTest.setTimeout(120_000);
    const pin = '314159';
    const root = mkdtempSync(path.join(tmpdir(), 'mediflow-dossier-cda-'));
    try {
        await bootstrapUnlockedSession(page, pin);
        const patientId = await createPatient(page, CDA_CF, { firstName: 'Qax', lastName: 'Sintetica' });
        const otherId = await createPatient(page, fixtureTaxCode(519), { firstName: 'Qax', lastName: 'Sintetica' });
        const lines = ['Passo sintetico.', 'Valore XQ-17.'];
        const xml = CDA_XML.replace(' Data referto: 10/01/2025.', '')
            .replace('</title>', '</title><effectiveTime value="20250110180000+0100"/>');
        const pdf = await syntheticCdaPdf([xml], ['Data del referto: 10/01/2025', ...lines]);
        writeFileSync(path.join(root, 'cda-sintetico.pdf'), pdf);
        await openUnlockedDocument(page, '/patients/import/dossier', pin);
        const panel = page.getByTestId('dossier-import');
        await panel.getByTestId('dossier-folder').setInputFiles(root);
        const group = panel.getByTestId('dossier-group');
        const destination = group.getByLabel('Scheda di destinazione');
        const save = group.getByRole('button', { name: 'Salva 1 originale nella scheda', exact: true });
        await expect(destination).toHaveValue(patientId, { timeout: 60_000 });
        const preview = group.getByTestId('dossier-cda');
        await preview.getByText('Allegato CDA2', { exact: true }).click();
        await preview.getByText('Sezione principale', { exact: true }).click();
        const code = preview.getByText('XQ-17 · 2.25.12345 · Valore dimostrativo', { exact: true });
        await expect(code).toBeVisible();
        const receipt = preview.locator('li[data-cda-passage]').filter({ hasText: 'XQ-17 · 2.25.12345 · Valore dimostrativo' });
        const sourceDigest = createHash('sha256').update(pdf).digest('hex');
        const attachmentDigest = createHash('sha256').update(xml).digest('hex');
        await expect(receipt).toHaveAttribute('data-cda-passage', new RegExp(`^cda2:v1:${sourceDigest}:${attachmentDigest}:`, 'u'));
        await destination.selectOption(otherId);
        await expect(group).toHaveAttribute('data-identity', 'discordant');
        await expect(save).toBeDisabled();
        await destination.selectOption(patientId);
        await expect(save).toBeDisabled();
        expect(await attachmentCount(page, patientId)).toBe(0);
        expect(await attachmentCount(page, otherId)).toBe(0);
        await group.getByLabel('Ho controllato le fonti e confermo che appartengono alla scheda scelta.').check();
        await save.click();
        await expect(group.getByTestId('dossier-acquire-outcome')).toHaveText('Originale salvato e riletto identico', { timeout: 60_000 });
        const review = panel.getByTestId('dossier-document');
        await expect(review.getByTestId('dossier-cda')).toBeVisible();
        await expect(review.getByLabel('Aggiungi un’informazione omessa')).toHaveCount(0);
        const proposed = review.getByTestId('dossier-fact');
        await expect(proposed).toHaveCount(1);
        await expect(proposed).toHaveAttribute('data-decision', 'pending');
        await expect(proposed).toContainText('Allegato CDA2 · Pagina 1');
        await expect(proposed.getByLabel('Testo', { exact: true })).toHaveValue(lines.join(' '));
        await expect(proposed.getByLabel('Data', { exact: true })).toHaveValue('2025-01-10');
        await expect(proposed).toContainText('Data di creazione · CDA2 e pagina 1');
        await info.attach('revisione-cda2', { body: await review.screenshot(), contentType: 'image/png' });
        expect(await attachmentCount(page, patientId)).toBe(1);
        expect((await observations(page, patientId)).filter((row) => row.patientId === patientId)).toHaveLength(0);
        const database = new Database(path.join(isolatedRuntime.dataDirectory, 'medical.db'), { readonly: true, fileMustExist: true });
        try {
            const count = () => (database.prepare('SELECT count(*) AS n FROM entries WHERE patient_id = ?').get(patientId) as { n: number }).n;
            expect(count()).toBe(0);
            await proposed.getByLabel('Decisione').selectOption('accepted');
            await review.getByRole('button', { name: 'Salva revisione' }).click();
            expect(count()).toBe(0);
            const apply = review.getByRole('button', { name: 'Applica 1 fatto accettato' });
            await expect(apply).toBeEnabled();
            let updates = 0;
            page.on('response', response => {
                if (response.ok() && response.request().method() === 'PUT' && new URL(response.url()).pathname.startsWith('/api/attachments/')) updates++;
            });
            let failures = 0;
            const patient = `**/api/patients/${patientId}`;
            await page.route(patient, route => {
                if (updates < 2 || route.request().method() !== 'GET') return route.continue();
                failures++;
                return route.abort('failed');
            });
            await apply.click();
            await expect(panel).toHaveAttribute('aria-busy', 'false', { timeout: 30_000 });
            expect(count()).toBe(1);
            expect(updates).toBe(2);
            expect(failures).toBeGreaterThan(0);
            await expect(panel).toContainText('Dossier non leggibile');
            await expect(review.getByTestId('dossier-apply-result')).toContainText('Applicazione completata');
            await expect(apply).toBeDisabled();
            await page.unroute(patient);
            const retry = panel.getByRole('button', { name: 'Rileggi dossier', exact: true });
            await retry.click();
            await expect(retry).toHaveCount(0);
            await expect(panel).not.toContainText('Dossier non leggibile');
            await expect(review.getByTestId('dossier-apply-result')).toContainText('Applicazione completata');
            expect(count()).toBe(1);
            expect(updates).toBe(2);
        } finally { database.close(); }
    } finally { rmSync(root, { recursive: true, force: true }); }
});

test('Dossier: cartella sintetica, aggiornamento di una scheda, nuova scheda da documento, OCR, revisione e ripresa senza duplicati', async ({ page, baseURL }) => {
    test.skip(process.env.E2E_DOCUMENTS_SYNTHETIC_ONLY !== '1', 'Requires explicit isolated synthetic data');
    test.setTimeout(300_000);
    expect(new URL(baseURL!).hostname).toMatch(/^(localhost|127\.0\.0\.1)$/);
    const root = mkdtempSync(path.join(tmpdir(), 'mediflow-dossier-e2e-'));
    try {
        await bootstrapUnlockedSession(page, PIN);
        const folder = path.join(root, 'Dossier', 'Zcase');
        const newcomer = path.join(root, 'Dossier', 'Nuovo');
        mkdirSync(folder, { recursive: true }); mkdirSync(newcomer, { recursive: true });
        const lab = await labPdf(CF_B);
        writeFileSync(path.join(folder, '2025-01-10__laboratorio__esami.pdf'), lab);
        writeFileSync(path.join(folder, 'copia-esami.pdf'), lab);
        writeFileSync(path.join(folder, 'lettera.pdf'), await textPdf(['ASST sintetica - Medicina', 'Sig. Xdemo Zcase, inviato dal medico', `C.F.: ${CF_B}`,
            'Data referto: 02/02/2025', 'Anamnesi: madre deceduta per ca. mammella ICD-10 C50',
            'Diagnosi: ICD-10 I10 Ipertensione essenziale', 'Nega diabete ICD-10 E11.9 diabete mellito',
            'Terapia domiciliare: Ramipril 5 mg 1 cp al mattino; Bisoprololo 2,5 mg 1 cp', 'Ausili prescritti: deambulatore ISO 12.06.06']));
        writeFileSync(path.join(folder, 'scansione-leggibile.pdf'), await scannedPdf(page, ['Valutazione geriatrica sintetica', 'Data referto: 03/03/2025', 'Indice di Barthel 60/100']));
        writeFileSync(path.join(folder, 'scansione.pdf'), await blankPdf());
        writeFileSync(path.join(folder, 'firmato.pdf.p7m'), Buffer.from('busta firmata sintetica, contenuto non estratto'));
        writeFileSync(path.join(newcomer, 'referto-nuovo.pdf'), await textPdf(['Referto sintetico per una nuova scheda', 'Cognome: Zsample', 'Nome: Xone',
            `Codice fiscale paziente: ${CF_C}`, 'Data referto: 05/05/2025', 'Diagnosi: asma bronchiale'], 40));

        const patientA = await createPatient(page, CF_A);
        const patientB = await createPatient(page, CF_B);

        // Accesso dal percorso reale: Nuova scheda → Importa documenti da cartella.
        await openUnlockedDocument(page, '/patients/new');
        await page.getByRole('link', { name: 'Importa documenti da cartella' }).click();
        await expect(page).toHaveURL(/\/patients\/import\/dossier$/u);
        const panel = page.getByTestId('dossier-import');
        await panel.getByTestId('dossier-folder').setInputFiles(path.join(root, 'Dossier'));
        const groups = panel.getByTestId('dossier-group');
        await expect(groups).toHaveCount(2, { timeout: 180_000 });
        const zcase = panel.locator('[data-testid="dossier-group"][data-group="Zcase"]');
        const nuovo = panel.locator('[data-testid="dossier-group"][data-group="Nuovo"]');
        await expect(zcase.getByTestId('dossier-source')).toHaveCount(6);
        await expect(zcase.locator('[data-source-status="duplicate_in_selection"]')).toHaveCount(1);
        await expect(zcase.getByTestId('dossier-known')).toHaveText('ATTENZIONE: stai importando documenti già noti. 1 già presente (saltato automaticamente) · 5 nuovi selezionati per l’importazione.');
        await expect(zcase.getByTestId('dossier-source').filter({ hasText: 'lettera.pdf' })).toContainText('attribuzione da verificare');
        await expect(zcase.getByTestId('dossier-source').filter({ hasText: 'lettera.pdf' })).not.toContainText('Nessun CF');

        // Omonimi: il codice del documento preseleziona B; A è discordante e non si può salvare.
        const destination = zcase.getByLabel('Scheda di destinazione');
        await expect(destination).toHaveValue(patientB);
        await expect(zcase).toHaveAttribute('data-identity', 'matched');
        await expect(zcase.getByTestId('dossier-patient-match')).toContainText(`Scheda già presente trovata: Zcase Xdemo · ${CF_B}`);
        await zcase.getByLabel('Cerca per cognome, nome o codice fiscale').fill(CF_A);
        await expect(destination.locator('option')).toHaveCount(3);
        await destination.selectOption(patientA);
        await expect(zcase).toHaveAttribute('data-identity', 'discordant');
        await expect(zcase.getByTestId('dossier-patient-match')).toHaveCount(0);
        await expect(zcase.getByRole('button', { name: /^Importa solo i \d+ nuovi documenti$/u })).toBeDisabled();
        await zcase.getByLabel('Cerca per cognome, nome o codice fiscale').fill('');
        await destination.selectOption(patientB);
        const unreadable = zcase.getByTestId('dossier-source').filter({ hasText: 'scansione.pdf' });
        await expect(unreadable).toHaveAttribute('data-source-status', 'ready');
        await expect(unreadable.getByTestId('dossier-source-unverified')).toHaveText('Identità dell’assistito non leggibile.');
        await zcase.getByLabel('Ho controllato le fonti e confermo che appartengono alla scheda scelta.').check();
        await expect(zcase.getByRole('button', { name: 'Importa solo i 4 nuovi documenti', exact: true })).toBeEnabled();
        await unreadable.getByLabel('Appartiene alla scheda scelta').check();
        await zcase.getByLabel('Ho controllato le fonti e confermo che appartengono alla scheda scelta.').check();
        await zcase.getByRole('button', { name: 'Importa solo i 5 nuovi documenti', exact: true }).click();
        await expect(zcase.getByTestId('dossier-acquire-outcome').filter({ hasText: 'Originale salvato e riletto identico' })).toHaveCount(5, { timeout: 60_000 });
        expect(await attachmentCount(page, patientA)).toBe(0);
        expect(await attachmentCount(page, patientB)).toBe(5);

        const documents = panel.getByTestId('dossier-document');
        await expect(documents).toHaveCount(5);
        await expect(panel.getByTestId('dossier-summary')).toContainText('0 di 5 documenti completi');
        const savedScan = documents.filter({ hasText: 'scansione.pdf' });
        await expect(savedScan.getByTestId('dossier-identity-unverified')).toHaveText('Identità confermata da te, non verificata da MediFlow.');
        await expect(savedScan.getByTestId('dossier-gaps')).toContainText('Estrazione non riuscita');
        await expect(savedScan.getByRole('button', { name: 'Riprova l’estrazione dall’originale' })).toBeVisible();
        await expect(documents.filter({ hasText: 'firmato.pdf.p7m' }).getByTestId('dossier-gaps')).toContainText('Formato senza estrazione');
        for (const name of ['esami.pdf', 'lettera.pdf']) await expect(documents.filter({ hasText: name }).getByTestId('dossier-storage')).toContainText('misurati all’acquisizione');

        // Scansione leggibile: testo dall'OCR locale e scala riportata proposta, non somministrata.
        const scan = documents.filter({ hasText: 'scansione-leggibile.pdf' });
        await expect(scan).toContainText('con OCR locale');
        const barthel = scan.locator('[data-testid="dossier-fact"][data-kind="reported_scale"]');
        await expect(barthel.getByLabel('Scala')).toHaveValue('Barthel');
        await expect(barthel.getByLabel('Totale trascritto')).toHaveValue('60');
        await expect(barthel.getByTestId('dossier-qualifier')).toContainText(['Totale trascritto: non diventa una scala somministrata']);

        // Lettera: diagnosi con negazione, farmaci con posologia scritta e storici per default, ausilio con codice ISO esplicito.
        const letter = documents.filter({ hasText: 'lettera.pdf' });
        const diagnosis = (code: string) => letter.locator('[data-testid="dossier-fact"][data-kind="diagnosis"]').filter({ has: page.locator(`input[value="${code}"]`) });
        await expect(diagnosis('E11.9').getByLabel('Il testo nega questa informazione')).toBeChecked();
        await expect(diagnosis('I10').getByLabel('Il testo nega questa informazione')).not.toBeChecked();
        await expect(diagnosis('C50')).toHaveCount(0);
        await expect(letter.locator('[data-testid="dossier-fact"][data-kind="anamnesis"]').filter({ hasText: 'ICD-10 C50' })).not.toHaveCount(0);
        const ramipril = letter.locator('[data-testid="dossier-fact"][data-kind="therapy"]').filter({ has: page.locator('input[value="Ramipril"]') });
        await expect(ramipril.getByLabel('Posologia')).toHaveValue('5 mg 1 cp al mattino');
        await expect(ramipril.getByLabel('Stato')).toHaveValue('completed');
        await expect(ramipril.getByLabel('Inizio', { exact: true })).toHaveValue('');
        await expect(ramipril.getByText('Inizio non indicato · Riscontro del 02/02/2025')).toBeVisible();
        const aid = letter.locator('[data-testid="dossier-fact"][data-kind="prosthetic"]');
        await expect(aid.getByLabel('Codice ISO (solo se scritto)')).toHaveValue('12.06.06');

        const exams = documents.filter({ hasText: 'esami.pdf' });
        const creatinine = exams.locator('[data-testid="dossier-fact"][data-kind="observation"]').filter({ has: page.locator('input[value="Creatinina"]') });
        await expect(creatinine.getByLabel('Codice LOINC')).toHaveValue('2160-0');
        await expect(creatinine.getByLabel('Unità UCUM')).toHaveValue('mg/dL');
        await expect(creatinine.getByLabel('Data del prelievo')).toHaveValue('2025-01-10');
        await expect(creatinine.getByLabel('Decisione').locator('option[value="accepted"]')).toBeDisabled();
        await expect(creatinine).toContainText('Controlla il referto e inserisci il risultato a mano in Parametri.');
        await expect(creatinine).toHaveAttribute('data-decision', 'pending');
        const priorMeasures = await auditSubjects(page, 'observation.created');
        await exams.locator('[data-testid="dossier-fact"][data-kind="document_entry"]').getByLabel('Decisione').selectOption('accepted');
        for (const select of await exams.getByLabel('Decisione').all()) {
            if (await select.inputValue() === 'pending') await select.selectOption('rejected');
        }
        await exams.getByLabel(/^Ho letto il testo/u).check();
        await exams.getByRole('button', { name: 'Salva revisione' }).click();
        const apply = exams.getByRole('button', { name: 'Applica 1 fatto accettato' });
        await expect(apply).toBeEnabled();
        await apply.click();
        await expect(page.getByTestId('dossier-apply-result')).toContainText('Applicazione completata', { timeout: 30_000 });
        await expect(panel.getByTestId('dossier-document').filter({ hasText: 'esami.pdf' })).toHaveAttribute('data-complete', 'true');
        const written = (await observations(page, patientB)).filter((item) => item.patientId === patientB);
        expect(written).toHaveLength(0);
        expect(await auditSubjects(page, 'observation.created')).toEqual(priorMeasures);
        await expect(creatinine).toHaveAttribute('data-decision', 'rejected');

        // Nuova scheda da documento: proposta d'identità, revisione, PIN, poi lo stesso lotto riprende sulla scheda creata.
        await expect(nuovo).toHaveAttribute('data-identity', 'unmatched_cf');
        await expect(nuovo.getByTestId('dossier-new-patient')).toContainText('Nessuna scheda trovata per questo paziente.');
        await nuovo.getByRole('button', { name: 'Crea nuova scheda' }).click();
        const create = nuovo.getByTestId('patient-document-create');
        await create.getByRole('button', { name: 'Avvia la revisione del documento' }).click();
        await expect(create.getByRole('heading', { name: 'Revisione dei dati' })).toBeVisible({ timeout: 60_000 });
        for (const label of ['Nome', 'Cognome', 'Codice fiscale']) await expect(create.getByLabel(label, { exact: true })).toHaveValue('');
        await create.getByRole('button', { name: 'Usa per codice fiscale' }).click();
        await create.getByRole('button', { name: 'Usa per cognome' }).click();
        await create.getByRole('button', { name: 'Usa per nome' }).click();
        await expect(create.getByLabel('Codice fiscale', { exact: true })).toHaveValue(CF_C);
        await expect(create.getByLabel('Cognome', { exact: true })).toHaveValue('Zsample');
        await expect(create.getByLabel('Nome', { exact: true })).toHaveValue('Xone');
        await create.getByRole('button', { name: 'Prosegui alla conferma' }).click();
        await create.getByLabel('PIN di conferma').fill(PIN);
        await create.getByRole('button', { name: 'Conferma creazione con PIN' }).click();
        await expect(create.getByRole('heading', { name: 'Scheda creata', exact: true })).toBeVisible({ timeout: 30_000 });
        const newDestination = nuovo.getByLabel('Scheda di destinazione');
        await expect(newDestination).not.toHaveValue('');
        const patientC = await newDestination.inputValue();
        await expect(nuovo).toHaveAttribute('data-identity', 'matched');
        expect(await attachmentCount(page, patientC)).toBe(1);
        await nuovo.getByLabel('Ho controllato le fonti e confermo che appartengono alla scheda scelta.').check();
        await nuovo.getByRole('button', { name: /^Salva 1 originale nella scheda$/u }).click();
        await expect(nuovo.getByTestId('dossier-acquire-outcome')).toHaveText('Già in MediFlow: riusato, non duplicato', { timeout: 60_000 });
        expect(await attachmentCount(page, patientC)).toBe(1);
        await expect(panel.getByTestId('dossier-document')).toHaveCount(1);
        const asthma = panel.locator('[data-testid="dossier-fact"][data-kind="diagnosis"]').filter({ has: page.locator('input[value="asma bronchiale"]') });
        await expect(asthma.getByLabel('Data')).toHaveValue('2025-05-05');

        // Ripresa: la pagina si rilegge dalla scheda; la stessa cartella non duplica gli originali.
        await openUnlockedDocument(page, `/patients/import/dossier?patientId=${encodeURIComponent(patientB)}`);
        await expect(panel.getByTestId('dossier-document')).toHaveCount(5, { timeout: 30_000 });
        await expect(panel.getByTestId('dossier-summary')).toContainText('1 di 5 documenti completi');
        await panel.getByTestId('dossier-folder').setInputFiles(path.join(root, 'Dossier'));
        await expect(zcase.getByTestId('dossier-source')).toHaveCount(6, { timeout: 180_000 });
        await expect(zcase.getByTestId('dossier-known')).toHaveText('ATTENZIONE: stai importando documenti già noti. Tutti i 6 documenti sono già presenti in cartella: nulla da importare.');
        await expect(zcase.getByRole('button', { name: 'Nulla da importare', exact: true })).toBeDisabled();
        expect(await attachmentCount(page, patientB)).toBe(5);
        expect((await observations(page, patientB)).filter((item) => item.patientId === patientB)).toHaveLength(0);
        expect(await auditSubjects(page, 'observation.created')).toEqual(priorMeasures);

        await expect(panel.getByTestId('dossier-document')).toHaveCount(0);
        await panel.getByLabel('Scheda', { exact: true }).selectOption(patientB);
        await expect(panel.getByTestId('dossier-document')).toHaveCount(5, { timeout: 30_000 });
        const receipt = await panel.getByTestId('dossier-receipt').textContent();
        for (const forbidden of [CF_A, CF_B, CF_C, 'Zcase', 'Zsample', 'esami.pdf', patientB]) expect(receipt).not.toContain(forbidden);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

async function countOf(page: Page, resource: 'therapies' | 'entries', patientId: string): Promise<number> {
    return page.evaluate(async ([kind, id]) => {
        const rows = await (await fetch(`/api/${kind}?patientId=${encodeURIComponent(id)}`, { cache: 'no-store' })).json() as Array<{ patientId: string; deletedAt?: unknown }>;
        return rows.filter((row) => row.patientId === id && !row.deletedAt).length;
    }, [resource, patientId] as const);
}

for (const [scenario, lines] of [
    ['due farmaci', ['Ramipril 5 mg al mattino, Bisoprololo 2 mg dal 01/09/2026']],
    ['riduzione', ['Ridotta dose di', 'Ramipril 5 mg al mattino inizio: 01/09/2026']],
    ['sospensione', ['Sospendere', 'Ramipril 5 mg al mattino iniziato il 01/09/2026']],
] as const) test(`Dossier: estrazione preparata su una cartella mista, inizio manuale con ${scenario}`, async ({ page, baseURL }) => {
    test.skip(process.env.E2E_DOCUMENTS_SYNTHETIC_ONLY !== '1', 'Requires explicit isolated synthetic data');
    test.setTimeout(300_000);
    expect(new URL(baseURL!).hostname).toMatch(/^(localhost|127\.0\.0\.1)$/);
    const root = mkdtempSync(path.join(tmpdir(), 'mediflow-dossier-prepared-e2e-'));
    // Codici propri di questo caso: il caso precedente ha già creato schede con CF_A e CF_B.
    let CF_P = syntheticTaxCode();
    while ([CF_A, CF_B, CF_C].includes(CF_P)) CF_P = syntheticTaxCode();
    let CF_Q = syntheticTaxCode();
    while ([CF_A, CF_B, CF_C, CF_P].includes(CF_Q)) CF_Q = syntheticTaxCode();
    try {
        await bootstrapUnlockedSession(page, PIN);
        const inbox = path.join(root, 'Settimana');
        mkdirSync(inbox, { recursive: true });
        const today = new Date();
        const day = `${String(today.getDate()).padStart(2, '0')}/${String(today.getMonth() + 1).padStart(2, '0')}/${today.getFullYear()}`;
        const iso = today.toISOString().slice(0, 10);
        const letter = (code: string, drug: readonly string[]) => textPdf(['Lettera di dimissione sintetica', `Codice fiscale paziente: ${code}`, `Data referto: ${day}`,
            'Diagnosi: Ipertensione arteriosa essenziale', ...drug.map((line, i) => i ? line : 'Terapia: ' + line), 'Il paziente riferisce dispnea da sforzo da circa due mesi.']);
        const a = await letter(CF_P, lines);
        const b = await letter(CF_Q, ['Bisoprololo 2,5 mg 1 cp inizio 01/09/2026']);
        writeFileSync(path.join(inbox, 'lettera-a.pdf'), a);
        writeFileSync(path.join(inbox, 'lettera-b.pdf'), b);
        writeFileSync(path.join(inbox, 'appunto.pdf'), await textPdf(['Appunto sintetico senza estrazione preparata.']));
        const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
        const entry = (bytes: Uint8Array, code: string, drug: string, dosage: string, quote: string) => ({
            sha256: sha(bytes), fileName: 'lettera.pdf', documentDate: iso, documentType: 'lettera_dimissione',
            patient: { taxCode: code, lastName: 'Zcase', firstName: 'Xdemo' },
            summary: { title: 'Dimissione sintetica', text: 'Ricovero per ipertensione; dispnea da sforzo da circa due mesi.' },
            coverage: { pages: 1, unreadablePages: [], complete: true },
            facts: [
                { kind: 'diagnosis', values: { description: 'Ipertensione arteriosa essenziale' }, quote: 'Diagnosi: Ipertensione arteriosa essenziale' },
                { kind: 'therapy', values: { drugName: drug, activePrinciple: drug.toLowerCase(), dosage, status: scenario === 'sospensione' && drug === 'Ramipril' ? 'suspended' : 'active', startDate: '2026-09-01' }, quote },
                { kind: 'therapy', values: { drugName: 'Metformina', dosage: '500 mg' }, quote: 'Metformina 500 mg due volte al giorno' },
            ],
        });
        const preparedPath = path.join(root, 'estrazione.json');
        writeFileSync(preparedPath, JSON.stringify({ schema: 'mediflow.dossier_prepared_extraction.v1', preparedAt: today.toISOString(), preparedBy: 'e2e', sources: [
            entry(a, CF_P, 'Ramipril', '5 mg al mattino', 'Ramipril 5 mg al mattino'),
            entry(b, CF_Q, 'Bisoprololo', '2,5 mg 1 cp', 'Terapia: Bisoprololo 2,5 mg 1 cp'),
        ] }));
        const patientA = await createPatient(page, CF_P);
        const patientB = await createPatient(page, CF_Q);

        await openUnlockedDocument(page, '/patients/import/dossier');
        const panel = page.getByTestId('dossier-import');
        await panel.getByTestId('dossier-prepared').setInputFiles(preparedPath);
        await expect(panel.getByTestId('dossier-prepared-status')).toContainText('2 documenti');
        await panel.getByTestId('dossier-folder').setInputFiles(inbox);
        // La cartella mista si divide per paziente; il file non coperto dall'estrazione lo dichiara.
        await expect(panel.getByTestId('dossier-group')).toHaveCount(3, { timeout: 180_000 });
        const groupA = panel.locator(`[data-testid="dossier-group"][data-group="cf:${CF_P}"]`);
        const groupB = panel.locator(`[data-testid="dossier-group"][data-group="cf:${CF_Q}"]`);
        // Il CF suggerisce la scheda, che viene preselezionata: il collegamento resta da confermare.
        await expect(groupA).toHaveAttribute('data-identity', 'matched');
        await expect(groupB).toHaveAttribute('data-identity', 'matched');
        await expect(panel.getByTestId('dossier-source').filter({ hasText: 'appunto.pdf' })).toContainText('Assente dall’estrazione preparata');
        await expect(groupA.getByLabel('Scheda di destinazione')).toHaveValue(patientA);
        await expect(groupB.getByLabel('Scheda di destinazione')).toHaveValue(patientB);

        for (const [group, patientId] of [[groupB, patientB], [groupA, patientA]] as const) {
            await group.getByLabel('Ho controllato le fonti e confermo che appartengono alla scheda scelta.').check();
            await group.getByRole('button', { name: /^Salva 1 originale nella scheda$/u }).click();
            await expect(group.getByTestId('dossier-acquire-outcome')).toHaveText('Originale salvato e riletto identico', { timeout: 60_000 });
            expect(await attachmentCount(page, patientId)).toBe(1);
        }

        // Scheda A: la citazione inventata resta da decidere, il resto si accetta e si applica in un gesto.
        const document = panel.getByTestId('dossier-document');
        await expect(document).toHaveCount(1);
        const invented = document.locator('[data-testid="dossier-fact"][data-kind="therapy"][data-origin="prepared"]').filter({ has: page.locator('input[value="Metformina"]') });
        await expect(invented).toContainText('Citazione non trovata nel testo del documento');
        const ramipril = document.locator('[data-testid="dossier-fact"][data-kind="therapy"][data-origin="prepared"]').filter({ has: page.locator('input[value="Ramipril"]') });
        await expect(ramipril).toContainText('Citazione e valori trovati nel testo del documento');
        await expect(ramipril.getByLabel('Principio attivo')).toHaveValue('ramipril');
        await expect(ramipril.getByLabel('Stato')).toHaveValue(scenario === 'sospensione' ? 'suspended' : 'active');
        const diagnosis = document.locator('[data-testid="dossier-fact"][data-kind="diagnosis"][data-origin="prepared"]');
        await expect(diagnosis).toHaveCount(1);
        const fullText = document.locator('details').filter({ has: page.getByText('Testo completo', { exact: true }) });
        const mark = fullText.locator('mark');
        await expect(invented.getByRole('button', { name: 'Mostra nel testo' })).toHaveCount(0);
        await expect(fullText).not.toHaveAttribute('open');
        await ramipril.getByRole('button', { name: 'Mostra nel testo' }).press('Enter');
        await expect(fullText).toHaveAttribute('open', '');
        await expect(mark).toHaveText('Ramipril 5 mg al mattino');
        await expect(mark).toBeInViewport();
        await expect(mark).toBeFocused();
        await diagnosis.getByRole('button', { name: 'Mostra nel testo' }).click();
        await expect(mark).toHaveText('Diagnosi: Ipertensione arteriosa essenziale');
        await expect(mark).toBeInViewport();
        if (scenario === 'sospensione') {
            await expect(ramipril.getByLabel('Decisione')).toHaveValue('pending');
            await ramipril.getByLabel('Inizio', { exact: true }).fill('2026-08-14');
            await document.getByRole('button', { name: 'Salva revisione' }).click();
            await expect(ramipril.getByLabel('Inizio', { exact: true })).toHaveValue('');
            await ramipril.getByLabel('Decisione').selectOption('accepted');
        } else {
            await panel.getByTestId('dossier-bulk-summaries').check();
            await panel.getByTestId('dossier-bulk').click();
            await expect(panel.getByTestId('dossier-bulk-result')).toContainText('3 proposte accettate', { timeout: 60_000 });
            await expect(panel.getByTestId('dossier-bulk-result')).toContainText('1 resta da decidere');
            await expect(panel.getByTestId('dossier-bulk-result')).toContainText('2 scritture confermate');
            await expect(panel.getByTestId('dossier-gaps')).toHaveText(/Fatti da decidere/u);
            await expect(document.locator('[data-testid="dossier-fact"][data-origin="parser:section"][data-decision="pending"]')).toHaveCount(0);
            await expect(document.locator('[data-testid="dossier-fact"][data-origin="parser:document"]')).toHaveAttribute('data-decision', 'rejected');
        }
        expect(await countOf(page, 'therapies', patientA)).toBe(0);
        await expect(ramipril.getByLabel('Inizio', { exact: true })).toHaveValue('');
        await expect(ramipril).toContainText('Data estratta: 01/09/2026');
        await expect(ramipril.getByRole('button', { name: /Usa .*inizio/ })).toHaveCount(0);
        await ramipril.getByLabel('Inizio', { exact: true }).fill('2026-08-15');
        await document.getByRole('button', { name: 'Salva revisione' }).click();
        if (scenario === 'sospensione') {
            const apply = document.getByRole('button', { name: 'Applica 1 fatto accettato' });
            await expect(apply).toBeEnabled();
            await ramipril.getByLabel('Farmaco', { exact: true }).fill('Bisoprololo');
            const edited = document.locator('[data-kind="therapy"][data-origin="prepared"]').filter({ has: page.locator('input[value="Bisoprololo"]') });
            await expect(edited.getByLabel('Decisione')).toHaveValue('pending');
            await expect(edited.getByLabel('Inizio', { exact: true })).toHaveValue('');
            await document.getByRole('button', { name: 'Salva revisione' }).click();
            await expect(edited.getByLabel('Farmaco', { exact: true })).toBeEnabled();
            expect(await countOf(page, 'therapies', patientA)).toBe(0);
            await edited.getByLabel('Farmaco', { exact: true }).fill('Ramipril');
            await ramipril.getByLabel('Decisione').selectOption('accepted');
            await ramipril.getByLabel('Inizio', { exact: true }).fill('2026-08-15');
            await document.getByRole('button', { name: 'Salva revisione' }).click();
        }
        const commits: unknown[] = [];
        page.on('request', request => {
            if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/therapies') commits.push(request.postDataJSON());
        });
        await document.getByRole('button', { name: 'Applica 1 fatto accettato' }).click({ timeout: 15_000 });
        await expect(ramipril.getByTestId('dossier-applied-outcome')).toHaveText('Ultima scrittura: applied');
        expect(await countOf(page, 'therapies', patientA)).toBe(1);
        const rows = await page.evaluate(async id => (await fetch('/api/therapies?patientId=' + id)).json(), patientA);
        expect(commits).toContainEqual(expect.objectContaining({ id: rows[0].id, dossierReview: 'commit' }));
        expect(new Date(rows[0].startDate).toISOString().slice(0, 10)).toBe('2026-08-15');
        expect(await countOf(page, 'therapies', patientB)).toBe(0);
        if (scenario === 'sospensione') {
            expect(rows[0].status).toBe('suspended');
            return;
        }
        expect(await countOf(page, 'entries', patientA)).toBe(1);

        // Il medico rifiuta la proposta inventata: il documento è completo. Ripetere non duplica.
        await invented.getByLabel('Decisione').selectOption('rejected');
        await document.getByRole('button', { name: 'Salva revisione' }).click();
        await expect(panel.getByTestId('dossier-document')).toHaveAttribute('data-complete', 'true', { timeout: 30_000 });
        await panel.getByTestId('dossier-bulk').isDisabled();
        expect(await countOf(page, 'therapies', patientA)).toBe(1);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

async function auditSubjects(page: Page, eventType: string): Promise<string[]> {
    return page.evaluate(async (type) => {
        const rows = await (await fetch(`/api/system/audit?eventType=${encodeURIComponent(type)}&limit=200`, { cache: 'no-store' })).json() as Array<{ subjectRef: string | null }>;
        return rows.map((row) => row.subjectRef ?? '');
    }, eventType);
}

async function attachmentIds(page: Page, patientId: string): Promise<string[]> {
    return page.evaluate(async (id) => {
        const rows = await (await fetch(`/api/attachments?patientId=${encodeURIComponent(id)}&metadata=true`, { cache: 'no-store' })).json() as Array<{ id: string; patientId: string }>;
        return rows.filter((row) => row.patientId === id).map((row) => row.id);
    }, patientId);
}

for (const unknown of [false, true]) test((unknown ? 'Inizio ignoto · ' : '') + 'WUL-927 Dossier: «Accetta il verificato» lascia aperte solo le sintesi, mette da parte doppione e lettura errata, e il medico le recupera', async ({ page, baseURL }, testInfo) => {
    test.skip(process.env.E2E_DOCUMENTS_SYNTHETIC_ONLY !== '1', 'Requires explicit isolated synthetic data');
    test.setTimeout(240_000);
    expect(new URL(baseURL!).hostname).toMatch(/^(localhost|127\.0\.0\.1)$/);
    const root = mkdtempSync(path.join(tmpdir(), 'mediflow-dossier-wul927-'));
    let code = syntheticTaxCode();
    while ([CF_A, CF_B, CF_C].includes(code)) code = syntheticTaxCode();
    try {
        await bootstrapUnlockedSession(page, PIN);
        const inbox = path.join(root, 'Scheda');
        mkdirSync(inbox, { recursive: true });
        const yesterday = new Date(Date.now() - 86_400_000);
        const day = { it: `${String(yesterday.getDate()).padStart(2, '0')}/${String(yesterday.getMonth() + 1).padStart(2, '0')}/${yesterday.getFullYear()}`,
            iso: `${yesterday.getFullYear()}-${String(yesterday.getMonth() + 1).padStart(2, '0')}-${String(yesterday.getDate()).padStart(2, '0')}` };
        const letter = await textPdf(['Lettera di dimissione sintetica', `Codice fiscale paziente: ${code}`, `Data referto: ${day.it}`,
            'Diagnosi: Ipertensione arteriosa essenziale', 'Terapia: Ramipril 5 mg 1 cp al mattino', 'Indice di Barthel 60/100',
            'Il paziente riferisce dispnea da sforzo da circa due mesi.']);
        const reminder = await textPdf(['Promemoria terapia sintetico', `Codice fiscale paziente: ${code}`, `Data referto: ${day.it}`,
            'Terapia: Ramipril 5 mg 1 cp al mattino']);
        writeFileSync(path.join(inbox, 'lettera.pdf'), letter);
        writeFileSync(path.join(inbox, 'promemoria.pdf'), reminder);
        const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
        const ramipril = { kind: 'therapy', values: { startDate: '2026-09-01', drugName: 'Ramipril', activePrinciple: 'ramipril', dosage: '5 mg 1 cp al mattino', status: 'active' }, quote: 'Terapia: Ramipril 5 mg 1 cp al mattino' };
        const source = (bytes: Uint8Array, fileName: string, documentDate: string, facts: unknown[]) => ({ sha256: sha(bytes), fileName, documentDate,
            patient: { taxCode: code, lastName: 'Zcase', firstName: 'Xdemo' }, summary: { title: `Sintesi ${fileName}`, text: 'Sintesi sintetica del documento.' },
            coverage: { pages: 1, unreadablePages: [], complete: true }, facts });
        const preparedPath = path.join(root, 'estrazione.json');
        writeFileSync(preparedPath, JSON.stringify({ schema: 'mediflow.dossier_prepared_extraction.v1', preparedAt: new Date().toISOString(), preparedBy: 'e2e', sources: [
            source(letter, 'lettera.pdf', day.iso, [{ kind: 'diagnosis', values: { description: 'Ipertensione arteriosa essenziale' }, quote: 'Diagnosi: Ipertensione arteriosa essenziale' }, ramipril]),
            source(reminder, 'promemoria.pdf', day.iso, [ramipril]),
        ] }));
        const patientId = await createPatient(page, code);

        await openUnlockedDocument(page, '/patients/import/dossier');
        const panel = page.getByTestId('dossier-import');
        await panel.getByTestId('dossier-prepared').setInputFiles(preparedPath);
        await panel.getByTestId('dossier-folder').setInputFiles(inbox);
        const group = panel.locator(`[data-testid="dossier-group"][data-group="cf:${code}"]`);
        await expect(group).toHaveAttribute('data-identity', 'matched', { timeout: 180_000 });
        await group.getByLabel('Ho controllato le fonti e confermo che appartengono alla scheda scelta.').check();
        await group.getByRole('button', { name: /^Salva 2 originali nella scheda$/u }).click();
        await expect(group.getByTestId('dossier-acquire-outcome')).toHaveText(['Originale salvato e riletto identico', 'Originale salvato e riletto identico'], { timeout: 60_000 });
        await expect(panel.getByTestId('dossier-document')).toHaveCount(2);
        const attachments = await attachmentIds(page, patientId);
        expect(attachments).toHaveLength(2);
        const updatedBefore = await auditSubjects(page, 'attachment.updated');

        await expect(panel.getByTestId('dossier-bulk-summaries')).not.toBeChecked();
        await panel.getByTestId('dossier-bulk').click();
        await expect(panel.getByTestId('dossier-bulk-result')).toContainText('2 restano da decidere', { timeout: 60_000 });
        const facts = panel.getByTestId('dossier-fact');
        const pending = panel.locator('[data-testid="dossier-fact"][data-decision="pending"]');
        await expect(pending).toHaveCount(2);
        await expect(panel.locator('[data-testid="dossier-fact"][data-decision="pending"][data-kind="document_entry"][data-origin="prepared"]')).toHaveCount(2);
        const decided = panel.locator('[data-testid="dossier-fact"]:not([data-decision="pending"])');
        await expect(decided).toHaveCount(await facts.count() - 2);
        await expect(panel.locator('[data-testid="dossier-fact"]:not([data-decision="pending"]):not([data-decided-by="accept_verified"])')).toHaveCount(0);
        const wholeDocuments = panel.locator('[data-testid="dossier-fact"][data-origin="parser:document"]');
        await expect(wholeDocuments).toHaveCount(2);
        for (const row of await wholeDocuments.all()) await expect(row).toHaveAttribute('data-decision', 'accepted');
        const preparedRamipril = panel.locator('[data-testid="dossier-fact"][data-kind="therapy"][data-origin="prepared"]');
        await expect(preparedRamipril.and(panel.locator('[data-decision="accepted"]'))).toHaveCount(1);
        const duplicate = preparedRamipril.and(panel.locator('[data-decision="already_present"]'));
        await expect(duplicate).toHaveCount(1);
        await expect(duplicate.getByTestId('dossier-fact-decided-by')).toHaveText(/^Da «Accetta il verificato»: Doppione di una voce accettata di «(lettera|promemoria)\.pdf»\.$/u);
        const misread = panel.locator('[data-testid="dossier-fact"][data-origin="parser:scale"]');
        await expect(misread).toHaveAttribute('data-decision', 'rejected');
        await expect(misread.getByTestId('dossier-fact-decided-by')).toHaveText('Da «Accetta il verificato»: Lettura automatica non verificata.');
        await expect(panel.locator('[data-testid="dossier-fact"][data-decision="rejected"]:not(:has([data-testid="dossier-fact-decided-by"]))')).toHaveCount(0);
        await page.setViewportSize({ width: 1280, height: 6000 });
        await page.screenshot({ path: testInfo.outputPath('wul-927-dopo-il-gesto.png') });
        await page.setViewportSize({ width: 1280, height: 720 });

        expect(await countOf(page, 'therapies', patientId)).toBe(0);
        const accepted = preparedRamipril.and(panel.locator('[data-decision="accepted"]'));
        const owner = panel.getByTestId('dossier-document').filter({ has: page.locator('[data-kind="therapy"][data-origin="prepared"][data-decision="accepted"]') });
        await expect(accepted).toContainText('Data estratta: 01/09/2026');
        await expect(accepted.getByRole('button', { name: /Usa il .* come inizio/ })).toHaveCount(0);
        if (unknown) await accepted.getByRole('checkbox', { name: 'Confermo l’assunzione con inizio non noto' }).check();
        else await accepted.getByLabel('Inizio', { exact: true }).fill('2026-08-15');
        await owner.getByRole('button', { name: 'Salva revisione' }).click();
        await owner.getByRole('button', { name: 'Applica 1 fatto accettato' }).click();
        await expect(accepted.getByTestId('dossier-applied-outcome')).toHaveText('Ultima scrittura: applied');
        expect(await countOf(page, 'therapies', patientId)).toBe(1);
        expect(await countOf(page, 'entries', patientId)).toBe(2);
        if (unknown) {
            const rows = await page.evaluate(async id => (await fetch('/api/therapies?patientId=' + id)).json(), patientId);
            expect(rows).toMatchObject([{ startDate: null, reportedOn: day.iso, reportSource: 'document', status: 'active' }]);
        }
        const updatedAfter = await auditSubjects(page, 'attachment.updated');
        for (const id of attachments) {
            expect(updatedAfter.filter((ref) => ref === id).length, 'decisioni salvate come la revisione ordinaria').toBeGreaterThan(updatedBefore.filter((ref) => ref === id).length);
        }
        expect((await auditSubjects(page, 'therapy.created')).length).toBeGreaterThanOrEqual(1);
        expect((await auditSubjects(page, 'entry.created')).length).toBeGreaterThanOrEqual(2);

        const letterDocument = panel.getByTestId('dossier-document').filter({ has: page.locator('[data-testid="dossier-fact"][data-origin="parser:scale"]') });
        await misread.getByLabel('Decisione').selectOption('accepted');
        await letterDocument.getByRole('button', { name: 'Salva revisione' }).click();
        await expect(misread).toHaveAttribute('data-decision', 'accepted', { timeout: 30_000 });
        await expect(misread).not.toHaveAttribute('data-decided-by', /./u);
        await letterDocument.getByRole('button', { name: 'Applica 1 fatto accettato' }).click();
        await expect(misread.getByTestId('dossier-applied-outcome')).toHaveText('Ultima scrittura: applied', { timeout: 30_000 });
        expect(await countOf(page, 'entries', patientId)).toBe(3);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

isolatedTest('WUL-928: il medico sceglie fra codice nel documento, proposta ICD-11 e diagnosi senza codice', async ({ page, isolatedRuntime }, info) => {
    isolatedTest.setTimeout(150_000);
    const pin = '314159';
    const root = mkdtempSync(path.join(tmpdir(), 'mediflow-dossier-icd11-'));
    const inbox = path.join(root, 'dossier');
    mkdirSync(inbox);
    const codeA = fixtureTaxCode(228);
    const codeB = fixtureTaxCode(229);
    const auditDbPath = path.join(isolatedRuntime.dataDirectory, 'medical.db');
    const candidates = [
        { description: 'Ipertensione arteriosa essenziale', code: 'I10', system: 'ICD-10', proposedCode: 'BA00' },
        { description: 'Asma bronchiale persistente', proposedCode: 'CA22' },
        { description: 'Diabete mellito di tipo 2', code: 'E11.9', system: 'ICD-10', proposedCode: '5A11' },
        { description: 'Dolore lombare persistente', proposedCode: 'E11.9' },
        { description: 'Reflusso gastroesofageo cronico', proposedCode: 'DA22', codeStatus: 'confermato' },
        { description: 'Ipotiroidismo acquisito stabile', proposedCode: '5A00', proposedSystem: 'ICD-10' },
    ];
    try {
        await bootstrapUnlockedSession(page, pin);
        const patientA = await createPatient(page, codeA);
        const patientB = await createPatient(page, codeB);
        async function makeSource(fileName: string, taxCode: string, diagnoses: typeof candidates) {
            const passages = diagnoses.map(({ description, code }) => code ? `Diagnosi: ${code} ${description}.` : `Osservato: ${description}.`);
            const bytes = await textPdf(['Nota sintetica', `Codice fiscale paziente: ${taxCode}`, 'Data visita: 07/01/2026',
                ...passages]);
            writeFileSync(path.join(inbox, fileName), bytes);
            return { sha256: createHash('sha256').update(bytes).digest('hex'), fileName, patient: { taxCode }, documentDate: '2026-01-07',
                facts: diagnoses.map((values, index) => ({ kind: 'diagnosis',
                    values: { proposedSystem: 'ICD-11', codeStatus: 'proposto', proposedTitle: 'Titolo del depositante', ...values },
                    quote: passages[index] })) };
        }
        const preparedPath = path.join(root, 'estrazione-preparata.json');
        writeFileSync(preparedPath, JSON.stringify({ schema: 'mediflow.dossier_prepared_extraction.v1', sources: [
            await makeSource('nota-a.pdf', codeA, candidates),
            await makeSource('nota-b.pdf', codeB, [candidates[0]]),
        ] }));
        await openUnlockedDocument(page, '/patients/import/dossier', pin);
        const panel = page.getByTestId('dossier-import');
        await panel.getByTestId('dossier-prepared').setInputFiles(preparedPath);
        await panel.getByTestId('dossier-folder').setInputFiles(inbox);
        for (const code of [codeA, codeB]) {
            const group = panel.locator(`[data-testid="dossier-group"][data-group="cf:${code}"]`);
            await expect(group).toHaveAttribute('data-identity', 'matched', { timeout: 60_000 });
            await group.getByLabel('Ho controllato le fonti e confermo che appartengono alla scheda scelta.').check();
            await group.getByRole('button', { name: 'Salva 1 originale nella scheda' }).click();
            await expect(group.getByTestId('dossier-acquire-outcome')).toHaveText('Originale salvato e riletto identico', { timeout: 60_000 });
        }
        const document = panel.getByTestId('dossier-document');
        const selectPatient = panel.getByLabel('Scheda', { exact: true });
        const fact = (description: string) => document.locator('[data-testid="dossier-fact"][data-kind="diagnosis"][data-origin="prepared"]')
            .filter({ has: page.locator(`input[value="${description}"]`) });
        const proposed = fact(candidates[0].description);
        const decision = (description: string) => fact(description).getByLabel('Decisione', { exact: true });
        const field = (description: string) => fact(description).getByLabel('Codice ICD-11 da registrare');
        const codeChoice = (description: string) => fact(description).getByRole('group', { name: 'Codice da registrare' });
        const proposedChoice = proposed.getByRole('group', { name: 'Codice da registrare' });
        const proposedField = proposed.getByLabel('Codice ICD-11 da registrare');
        const save = document.getByRole('button', { name: 'Salva revisione' });
        const clinicalAudit = () => {
            const database = new Database(auditDbPath, { readonly: true, fileMustExist: true });
            try {
                return (database.prepare("SELECT subject_ref, source_surface, outcome, redacted_metadata FROM audit_events WHERE event_type = 'patient.updated' ORDER BY rowid")
                    .all() as Array<{ subject_ref: string; source_surface: string; outcome: string; redacted_metadata: string }>).map(row => {
                    expect(row).toMatchObject({ source_surface: 'web', outcome: 'success' });
                    expect(JSON.parse(row.redacted_metadata).changedFields).toContain('diagnoses');
                    return row.subject_ref;
                });
            } finally { database.close(); }
        };
        expect(clinicalAudit()).toEqual([]);
        await expect(proposed).toHaveAttribute('data-decision', 'pending');
        await expect(proposed).toContainText('Proposta da modello, da verificare sull’originale.');
        await proposed.getByRole('button', { name: 'Apri fonte', exact: true }).click();
        const modelSource = page.getByRole('dialog', { name: 'nota-b.pdf' });
        await expect(modelSource.getByTestId('document-preview-pdf')).toHaveAttribute('data-state', 'ready');
        await modelSource.getByRole('button', { name: 'Chiudi', exact: true }).click();
        await expect(proposedChoice.getByRole('button')).toHaveCount(0);
        await expect(proposedChoice.getByRole('radio', { name: 'Solo descrizione' })).toBeChecked();
        await expect(proposedField).toHaveValue('');
        await expect(proposedField).toBeDisabled();
        await proposedChoice.getByRole('radio', { name: 'Proposta ICD-11 · BA00 · Essential hypertension' }).check();
        await expect(proposedField).toHaveValue('BA00');
        await proposedField.fill('');
        await expect(proposedField).toBeEnabled();
        await expect(proposedField).toBeFocused();
        await proposedChoice.getByRole('radio', { name: 'Proposta ICD-11 · BA00 · Essential hypertension' }).press('ArrowDown');
        await expect(proposedChoice.getByRole('radio', { name: 'Solo descrizione' })).toBeChecked();
        await expect(proposedField).toBeDisabled();
        await page.keyboard.press('ArrowUp');
        await expect(proposedField).toHaveValue('BA00');
        await proposedChoice.getByRole('radio', { name: 'Codice del documento · I10 · ICD-10' }).check();
        await expect(proposedField).toHaveValue('');
        await expect(proposedField).toBeDisabled();
        await decision(candidates[0].description).selectOption({ label: 'Accetta con il codice del documento' });
        await save.click();
        await expect(save).toBeDisabled();
        await panel.getByTestId('dossier-bulk').click();
        await expect(panel.getByTestId('dossier-bulk-result')).toBeVisible();
        expect(clinicalAudit()).toEqual([]);
        await document.getByRole('button', { name: 'Applica 1 fatto accettato' }).click({ timeout: 15_000 });
        await expect(proposed.getByTestId('dossier-applied-outcome')).toHaveText('Ultima scrittura: applied');
        expect(clinicalAudit()).toEqual([patientB]);

        await selectPatient.selectOption(patientA);
        await expect(document).toContainText('nota-a.pdf');
        await expect(proposed).toHaveAttribute('data-decision', 'pending');
        await expect(proposedChoice.getByRole('radio', { name: 'Codice del documento · I10 · ICD-10' })).not.toBeChecked();
        await expect(proposedField).toHaveValue('');
        await expect(proposed).not.toContainText('Titolo del depositante');
        for (const { description } of candidates.slice(3)) {
            await expect(codeChoice(description)).toHaveCount(0);
            await expect(fact(description).getByLabel('Codice (solo se scritto nel documento)')).toHaveValue('');
        }
        await panel.getByTestId('dossier-bulk').click();
        await expect(panel.getByTestId('dossier-bulk-result')).toBeVisible();
        await expect(proposed).toHaveAttribute('data-decision', 'pending');
        expect(clinicalAudit().filter(id => id === patientA)).toHaveLength(3);

        const [accept, correct, refuse] = candidates.map(({ description }) => description);
        await codeChoice(accept).getByRole('radio', { name: /^Proposta ICD-11 · / }).check();
        await decision(accept).selectOption({ label: 'Accetta con codice ICD-11' });
        await codeChoice(correct).getByRole('radio', { name: /^Proposta ICD-11 · / }).check();
        await field(correct).fill('E11.9');
        await decision(correct).selectOption({ label: 'Accetta con codice ICD-11' });
        await decision(refuse).selectOption({ label: 'Accetta diagnosi senza codice' });
        await info.attach('revisione-icd11', { body: await document.screenshot(), contentType: 'image/png' });
        await save.click();
        await document.getByRole('button', { name: 'Applica 3 fatti accettati' }).click();
        await expect(fact(correct)).toContainText('Impossibile verificare il codice ICD-11 nel catalogo WHO');
        expect(clinicalAudit().filter(id => id === patientA)).toHaveLength(5);
        await field(correct).fill('CA23');
        await decision(correct).selectOption({ label: 'Accetta con codice ICD-11' });
        await save.click();
        await document.getByRole('button', { name: 'Applica 1 fatto accettato' }).click({ timeout: 15_000 });
        await expect(fact(correct).getByTestId('dossier-applied-outcome')).toHaveText('Ultima scrittura: applied');
        expect(clinicalAudit()).toEqual([patientB, patientA, patientA, patientA, patientA, patientA, patientA]);
        const database = new Database(auditDbPath, { readonly: true, fileMustExist: true });
        try {
            const rows = database.prepare('SELECT id, diagnoses, version FROM patients ORDER BY id').all() as Array<{ id: string; diagnoses: string; version: number }>;
            expect(rows.map(row => [row.id, row.version])).toEqual([[patientA, 7], [patientB, 2]].sort());
            for (const { diagnoses } of rows) expect(diagnoses).toMatch(/^ENC:/u);
            const checks = database.prepare("SELECT redacted_metadata FROM audit_events WHERE event_type = 'reference_data.icd11.code_check'").all() as Array<{ redacted_metadata: string }>;
            const flags = checks.map(({ redacted_metadata }) => JSON.parse(redacted_metadata).flags as string[]);
            expect(flags).toHaveLength(7);
            expect(flags.filter(row => row.includes('found:false'))).toHaveLength(2);
            for (const row of flags) expect(row).toContain('source:embedded');
        } finally {
            database.close();
        }
        expect(await attachmentCount(page, patientA)).toBe(1);
        expect(await attachmentCount(page, patientB)).toBe(1);
        for (const [patient, expected] of [
            [patientA, [[accept, 'BA00', 'ICD-11'], [correct, 'CA23', 'ICD-11'], [refuse, '', ''], ...candidates.slice(3).map(({ description }) => [description, '', ''])]],
            [patientB, [[accept, 'I10', 'ICD-10']]],
        ] as const) {
            await openUnlockedDocument(page, `/patients/${patient}/edit`, pin);
            const descriptions = page.locator('input[name^="diagnoses."][name$=".description"]');
            const codes = page.locator('input[name^="diagnoses."][name$=".code"]');
            const systems = page.locator('input[name^="diagnoses."][name$=".system"]');
            const dates = page.locator('input[name^="diagnoses."][name$=".date"]');
            await expect(descriptions).toHaveCount(expected.length);
            const actual = await Promise.all((await descriptions.evaluateAll(inputs => inputs.map(input => (input as HTMLInputElement).value)))
                .map(async (description, index) => [description, await codes.nth(index).inputValue(), await systems.nth(index).inputValue(),
                    new Date(await dates.nth(index).inputValue()).toISOString()]));
            expect(actual.sort()).toEqual(expected.map(row => [...row, '2026-01-07T00:00:00.000Z']).sort());
        }
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

type PreparedWriteScenario = {
    name: string;
    source: string;
    values: Record<string, string>;
    expected: Record<string, unknown>[];
    items?: string[];
    awaitingStart?: boolean;
};

const therapyDose = { startDate: '2026-09-01', drugName: 'Farmaco Sintetico', status: 'active' };
const therapySource = 'Farmaco Sintetico 5 mg al mattino inizio 01/09/2026.';
const potassium = { display: 'Potassio', value: '6,5', unit: 'mmol/L' };
const withRange = 'Il testo riporta Potassio 6,5 mmol/L con intervallo di riferimento 3,5–5,0.';
const threshold = 'Il documento riporta Creatinina <0,9 mg/dL al controllo.';
const creatinine = { display: 'Creatinina', unit: 'mg/dL' };
const serviceName = 'visita specialistica di controllo';
const extraService = 'Esame sintetico aggiuntivo';
const service = { serviceName, category: 'other', items: serviceName };
const visitSource = `Si richiede una ${serviceName}.`;
const urgentVisit = `Si richiede una ${serviceName} con priorità U.`;

const preparedWriteCases: {
    title: string;
    kind: string;
    readSql: string;
    cases: PreparedWriteScenario[];
}[] = [
    {
        title: 'WEB-01 terapia',
        kind: 'therapy',
        readSql: 'SELECT dosage, status FROM therapies WHERE patient_id = ? AND deleted_at IS NULL',
        cases: [
            { name: 'unità e orario documentati', source: therapySource, values: { ...therapyDose, dosage: '5 mg al mattino' },
                awaitingStart: true, expected: [] },
            { name: 'inizio ignoto', source: 'In terapia Farmaco Sintetico 5 mg al mattino.',
                values: { drugName: 'Farmaco Sintetico', dosage: '5 mg al mattino', status: 'active' }, awaitingStart: true, expected: [] },
            { name: 'unità diversa', source: therapySource, values: { ...therapyDose, dosage: '5 g al mattino' }, expected: [] },
            { name: 'orario diverso', source: therapySource, values: { ...therapyDose, dosage: '5 mg alla sera' }, expected: [] },
            { name: 'numero diverso', source: therapySource, values: { ...therapyDose, dosage: '7 mg al mattino' }, expected: [] },
        ],
    },
    {
        title: 'WEB-02 laboratorio',
        kind: 'observation',
        readSql: 'SELECT value, ref_low AS refLow, ref_high AS refHigh FROM observations WHERE patient_id = ? AND deleted_at IS NULL',
        cases: [
            { name: 'intervallo documentato', source: withRange, values: { ...potassium, refLow: '3,5', refHigh: '5,0' },
                expected: [] },
            { name: 'intervallo diverso', source: withRange, values: { ...potassium, refLow: '6', refHigh: '8' }, expected: [] },
            { name: 'intervallo inventato', source: 'Il testo riporta Potassio 6,5 mmol/L al controllo.',
                values: { ...potassium, refLow: '6', refHigh: '8' }, expected: [] },
            { name: 'limiti omessi', source: withRange, values: potassium, expected: [] },
            { name: 'soglia documentata', source: threshold, values: { ...creatinine, value: '<0,9' },
                expected: [] },
            { name: 'segno omesso', source: threshold, values: { ...creatinine, value: '0,9' }, expected: [] },
        ],
    },
    {
        title: 'WEB-04 prescrizioni',
        kind: 'service_prescription',
        readSql: 'SELECT priority, status, source FROM service_prescriptions WHERE patient_id = ?',
        cases: [
            { name: 'priorità estranea', source: visitSource, values: { ...service, priority: 'U' }, expected: [], items: [] },
            { name: 'voce estranea', source: urgentVisit, values: { ...service, items: `${serviceName}\n${extraService}`, priority: 'U' },
                expected: [], items: [] },
            { name: 'priorità e voci documentate', source: `Si richiede una ${serviceName} e un ${extraService}, entrambe con priorità U.`,
                values: { ...service, items: `${serviceName}\n${extraService}`, priority: 'U' },
                expected: [{ priority: 'U', status: 'prescribed', source: 'document_review' }], items: [serviceName, extraService] },
            { name: 'fonte e proposta senza priorità', source: visitSource, values: service,
                expected: [{ priority: null, status: 'prescribed', source: 'document_review' }], items: [serviceName] },
        ],
    },
];

for (const { title, kind, readSql, cases } of preparedWriteCases) {
    isolatedTest(`${title}: «Accetta il verificato e applica» conserva i valori della fonte`, async ({ page, isolatedRuntime }, info) => {
        isolatedTest.setTimeout(240_000);
        const pin = '314159';
        const now = new Date();
        const date = now.toISOString().slice(0, 10);
        const [year, month, day] = date.split('-');
        await bootstrapUnlockedSession(page, pin);
        const database = new Database(path.join(isolatedRuntime.dataDirectory, 'medical.db'), { readonly: true, fileMustExist: true });
        try {
            for (const [index, scenario] of cases.entries()) {
                await isolatedTest.step(scenario.name, async () => {
                    const taxCode = fixtureTaxCode(200 + index);
                    const patientId = await createPatient(page, taxCode);
                    const folder = info.outputPath(`fonti-${index}`);
                    mkdirSync(folder, { recursive: true });
                    const fileName = 'documento-sintetico.pdf';
                    const bytes = await textPdf(['Documento clinico sintetico', `Codice fiscale paziente: ${taxCode}`, `Data referto: ${day}/${month}/${year}.`, scenario.source]);
                    writeFileSync(path.join(folder, fileName), bytes);
                    const prepared = { schema: 'mediflow.dossier_prepared_extraction.v1', sources: [{
                        sha256: createHash('sha256').update(bytes).digest('hex'), fileName, documentDate: date, patient: { taxCode },
                        summary: { title: 'Sintesi sintetica', text: 'Da lasciare in revisione.' },
                        facts: [{ kind, quote: scenario.source, values: scenario.values }],
                    }] };
                    await openUnlockedDocument(page, '/patients/import/dossier', pin);
                    const panel = page.getByTestId('dossier-import');
                    await panel.getByTestId('dossier-prepared').setInputFiles({
                        name: 'estrazione.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(prepared)),
                    });
                    await panel.getByTestId('dossier-folder').setInputFiles(folder);
                    const group = panel.getByTestId('dossier-group');
                    await expect(group).toHaveAttribute('data-identity', 'matched', { timeout: 60_000 });
                    await expect(group.getByLabel('Scheda di destinazione')).toHaveValue(patientId);
                    await group.getByLabel('Ho controllato le fonti e confermo che appartengono alla scheda scelta.').check();
                    await group.getByRole('button', { name: 'Salva 1 originale nella scheda', exact: true }).click();
                    await expect(group.getByTestId('dossier-acquire-outcome')).toHaveText('Originale salvato e riletto identico', { timeout: 60_000 });
                    const fact = panel.locator(`[data-testid="dossier-fact"][data-kind="${kind}"][data-origin="prepared"]`);
                    await expect(fact, scenario.name).toHaveCount(1);
                    if (kind === 'observation') {
                        await expect(fact.getByLabel('Decisione').locator('option[value="accepted"]')).toBeDisabled();
                        await expect(fact).toContainText('inserisci il risultato a mano');
                    }
                    await panel.getByRole('button', { name: 'Accetta il verificato e applica', exact: true }).click();
                    await expect(panel.getByTestId('dossier-bulk-result')).toBeVisible({ timeout: 60_000 });
                    await expect(panel).toHaveAttribute('aria-busy', 'false', { timeout: 60_000 });
                    await expect.soft(fact, scenario.name).toHaveAttribute('data-decision', scenario.awaitingStart || scenario.expected.length ? 'accepted' : 'pending');
                    expect.soft(database.prepare(readSql).all(patientId), scenario.name).toEqual(scenario.expected);
                    if (scenario.items) {
                        const items = database.prepare('SELECT ordinal FROM service_prescription_items WHERE patient_id = ? ORDER BY ordinal')
                            .all(patientId);
                        expect.soft(items, scenario.name).toEqual(scenario.items.map((_, ordinal) => ({ ordinal: ordinal + 1 })));
                        if (items.length && scenario.items.length) {
                            await openUnlockedDocument(page, `/patients/${patientId}/modules`, pin);
                            await openPatientSection(page, 'prestazioni');
                            const row = page.locator('#prestazioni').getByRole('row').filter({ has: page.getByText(serviceName, { exact: true }) });
                            await row.getByText('Dettagli, referti e documenti', { exact: true }).click();
                            for (const name of scenario.items) await expect(row.getByText(name, { exact: true }).last()).toBeVisible();
                        }
                    }
                    if (scenario.name === 'intervallo documentato') {
                        await openUnlockedDocument(page, `/patients/${patientId}/modules`, pin);
                        await openPatientSection(page, 'parametri');
                        const section = page.locator('#parametri');
                        await expect(section).toContainText('Nessuna misura registrata.');
                        await expect(section.getByRole('row').filter({ hasText: 'Potassio' })).toHaveCount(0);
                        await expect(section.getByRole('button', { name: 'Solo fuori intervallo', exact: true })).toHaveCount(0);
                    }
                });
            }
        } finally {
            database.close();
        }
    });
}

isolatedTest('Dossier: cambiare scheda nello stesso documento azzera la ricerca e la revisione', async ({ page }) => {
    const pin = '314159';
    await bootstrapUnlockedSession(page, pin);
    const first = await createPatient(page, fixtureTaxCode(545), { firstName: 'Qax', lastName: 'Esempio' });
    const second = await createPatient(page, fixtureTaxCode(546), { firstName: 'Qaw', lastName: 'Esempio' });
    const url = (id: string) => `/patients/import/dossier?patientId=${encodeURIComponent(id)}`;
    await openUnlockedDocument(page, url(first), pin);
    const panel = page.getByTestId('dossier-import');
    const search = panel.getByRole('searchbox');
    const started = await page.evaluate(() => performance.timeOrigin);
    const verify = async (id: string, name: string, other: string) => {
        await expect(page).toHaveURL(url(id));
        await expect(panel.getByRole('combobox', { name: 'Scheda', exact: true })).toHaveValue(id);
        await expect(panel.getByTestId('dossier-review-patient')).toContainText(name);
        await expect(panel.getByTestId('dossier-review-patient')).not.toContainText(other);
        await expect(panel.getByTestId('dossier-empty')).toBeVisible();
        await expect(search).toHaveValue('');
        expect(await page.evaluate(() => performance.timeOrigin)).toBe(started);
    };
    await verify(first, 'Esempio Qax', 'Esempio Qaw');
    await search.fill('Qax');
    await page.evaluate(href => {
        const next = Reflect.get(window, 'next');
        if (typeof next?.router?.push !== 'function') throw new Error('Navigazione non pronta');
        next.router.push(href);
    }, url(second));
    await verify(second, 'Esempio Qaw', 'Esempio Qax');
    await search.fill('Qaw');
    await page.goBack();
    await verify(first, 'Esempio Qax', 'Esempio Qaw');
    const files = panel.getByTestId('dossier-prepared');
    const jsonFile = (name: string, day: string) => ({
        name, mimeType: 'application/json',
        buffer: Buffer.from(JSON.stringify({ schema: 'mediflow.dossier_prepared_extraction.v1', preparedAt: day, sources: [{ sha256: 'a'.repeat(64) }] })),
    });
    await files.evaluate(input => {
        const original = File.prototype.text;
        File.prototype.text = async function () {
            if (this.name !== 'prima.json') return original.call(this);
            File.prototype.text = original;
            const source = await original.call(this);
            return new Promise<string>(resolve => {
                input.addEventListener('completa-lettura', () => resolve(source), { once: true });
                input.setAttribute('data-in-attesa', 'si');
            });
        };
    });
    await files.setInputFiles(jsonFile('prima.json', '2000-01-01'));
    await expect(files).toHaveAttribute('data-in-attesa', 'si');
    await panel.getByRole('combobox', { name: 'Scheda', exact: true }).selectOption(second);
    await expect(panel.getByTestId('dossier-review-patient')).toContainText('Esempio Qaw');
    await files.setInputFiles(jsonFile('seconda.json', '2000-01-02'));
    await expect(panel.getByTestId('dossier-prepared-status')).toContainText('2000-01-02');
    await files.evaluate(input => new Promise<void>(resolve => {
        input.dispatchEvent(new Event('completa-lettura'));
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
    }));
    await expect(panel.getByTestId('dossier-prepared-status')).toContainText('2000-01-02');
    await expect(panel.getByTestId('dossier-review-patient')).toContainText('Esempio Qaw');
    expect(await attachmentCount(page, first)).toBe(0);
    expect(await attachmentCount(page, second)).toBe(0);
});

isolatedTest('Dossier WUL-1055: separa gli originali, salva nelle due schede e riprende dalla fonte verificata', async ({ page, isolatedRuntime }, info) => {
    isolatedTest.setTimeout(150_000);
    const pin = '314159';
    const [first, second] = [541, 542].map(fixtureTaxCode);
    const root = mkdtempSync(path.join(tmpdir(), 'mediflow-dossier-separazione-'));
    try {
        await bootstrapUnlockedSession(page, pin);
        const firstId = await createPatient(page, first, { firstName: 'Qax', lastName: 'Esempio' });
        const secondId = await createPatient(page, second, { firstName: 'Qaw', lastName: 'Esempio' });
        const document = await PDFDocument.create();
        const font = await document.embedFont(StandardFonts.Helvetica);
        for (const [taxCode, marker] of [[first, 'Verifica del mattino'], [second, 'Verifica del pomeriggio']]) {
            const sheet = document.addPage([600, 800]);
            sheet.setCropBox(20, 40, 560, 740);
            sheet.drawText('Codice fiscale paziente:', { x: 50, y: 740, size: 18, font });
            sheet.drawText(taxCode, { x: 275, y: 740, size: 18, font });
            sheet.drawText(marker, { x: 50, y: 694, size: 18, font });
            sheet.drawText('Nota di stampa riservata al margine', { x: 50, y: 12, size: 12, font });
        }
        writeFileSync(path.join(root, 'due-fonti.pdf'), await document.save());
        await openUnlockedDocument(page, '/patients/import/dossier', pin);
        const panel = page.getByTestId('dossier-import');
        const groups = panel.getByTestId('dossier-group');
        await panel.getByTestId('dossier-folder').setInputFiles(root);
        await expect(groups.getByTestId('dossier-source')).toHaveAttribute('data-source-status', 'blocked', { timeout: 60_000 });
        await expect(groups.getByRole('button', { name: /Salva .*originale/u })).toHaveCount(0);
        expect(await attachmentCount(page, firstId)).toBe(0);
        expect(await attachmentCount(page, secondId)).toBe(0);
        await groups.getByText('Separa per assistito', { exact: true }).click();
        await groups.getByRole('button', { name: 'Apri il PDF originale' }).click();
        const preview = page.getByTestId('document-preview-pdf');
        await expect(preview).toHaveAttribute('data-state', 'ready');
        await expect(preview.getByTestId('document-preview-page-number')).toHaveText('Pagina 1 di 2');
        await preview.getByRole('button', { name: 'Pagina successiva' }).click();
        await expect(preview.getByTestId('document-preview-page-number')).toHaveText('Pagina 2 di 2');
        await expect(preview).toHaveAttribute('data-state', 'ready');
        await info.attach('dossier-pagina-del-padre', { body: await preview.screenshot(), contentType: 'image/png' });
        await page.getByRole('button', { name: 'Chiudi', exact: true }).click();
        await groups.getByRole('button', { name: 'Conferma la separazione' }).click();
        await expect(groups).toHaveCount(2, { timeout: 60_000 });
        if (await panel.getByRole('button', { name: 'Continua senza backup' }).isVisible()) {
            await panel.getByRole('button', { name: 'Continua senza backup' }).click();
        }
        for (const [pageNumber, patientId] of [[1, firstId], [2, secondId]] as const) {
            const group = groups.filter({ hasText: `Pagine ${pageNumber}.pdf` });
            const destination = group.getByLabel('Scheda di destinazione');
            const save = group.getByRole('button', { name: 'Salva 1 originale nella scheda', exact: true });
            await expect(destination).toHaveValue(patientId);
            await destination.selectOption(patientId === firstId ? secondId : firstId);
            await expect(panel.getByTestId('dossier-document')).toHaveCount(0);
            await expect(panel.getByLabel('Scheda', { exact: true })).toHaveValue('');
            await expect(group).toHaveAttribute('data-identity', 'discordant');
            await expect(save).toBeDisabled();
            await destination.selectOption(patientId);
            await group.getByLabel('Ho controllato le fonti e confermo che appartengono alla scheda scelta.').check();
            await save.click();
            await expect(group.getByTestId('dossier-acquire-outcome')).toHaveText('Originale salvato e riletto identico', { timeout: 60_000 });
            await expect(panel.getByTestId('dossier-document')).toHaveCount(1);
            await expect(panel.getByTestId('dossier-review-patient')).toContainText(patientId === firstId ? 'Esempio Qax' : 'Esempio Qaw');
        }
        await page.getByRole('button', { name: 'Attiva modalità riservata', exact: true }).click();
        await expect(panel.getByTestId('dossier-review-patient').locator('[data-privacy-masked="true"]')).toHaveCount(1);
        await page.getByRole('button', { name: 'Disattiva modalità riservata', exact: true }).click();
        await isolatedRuntime.restart();
        await page.reload();
        await unlockIfNeeded(page, pin);
        for (const [pageNumber, patientId, own, other] of [[1, firstId, 'mattino', 'pomeriggio'], [2, secondId, 'pomeriggio', 'mattino']] as const) {
            expect(await attachmentCount(page, patientId)).toBe(1);
            await panel.getByLabel('Scheda', { exact: true }).selectOption(patientId);
            const review = panel.getByTestId('dossier-document');
            await expect(review).toHaveCount(1);
            await expect(review).toContainText(`pagine ${pageNumber} del documento iniziale`);
            const sourceText = review.locator('details[id$="-full-text"]');
            await sourceText.getByText('Testo completo', { exact: true }).click();
            await expect(sourceText).toContainText(`Verifica del ${own}`);
            await expect(sourceText).not.toContainText(`Verifica del ${other}`);
            await expect(sourceText).not.toContainText('Nota di stampa');
        }
        await panel.getByTestId('dossier-folder').setInputFiles(root);
        await expect(panel.getByTestId('dossier-document')).toHaveCount(0);
        await expect(panel.getByLabel('Scheda', { exact: true })).toHaveValue('');
        await expect(groups.getByTestId('dossier-source')).toHaveAttribute('data-source-status', 'blocked', { timeout: 60_000 });
        expect(await attachmentCount(page, firstId)).toBe(1);
        expect(await attachmentCount(page, secondId)).toBe(1);
    } finally { rmSync(root, { recursive: true, force: true }); }
});

isolatedTest('Dossier acquisizione verificata registra il CDA2 e lascia in revisione il promemoria del profilo non qualificato', async ({ page, isolatedRuntime }) => {
    isolatedTest.setTimeout(120_000);
    const pin = '314159';
    const root = mkdtempSync(path.join(tmpdir(), 'mediflow-dossier-acquisition-'));
    try {
        await bootstrapUnlockedSession(page, pin);
        const cdaPatient = await createPatient(page, CDA_CF, { firstName: 'Qax', lastName: 'Sintetica' });
        const prescriptionPatient = await createPatient(page, SYNTHETIC_SUBJECT);
        const narrative = 'Riscontro documentale sintetico.';
        const xml = CDA_XML.replace(' Data referto: 10/01/2025.', '')
            .replace('Passo <content>sintetico</content>. Valore XQ-17.', narrative)
            .replace('</title>', `</title>${CDA_SIGNED_FIRST_VERSION}<effectiveTime value="20250110"/>`);
        const cda = await syntheticCdaPdf([xml], ['Data del referto: 10/01/2025', 'Sezione principale', narrative]);
        const prescription = await syntheticPrescriptionPdf([prescriptionSheet('medication')]);
        const cases = [
            { name: 'cda', bytes: cda, id: cdaPatient, entries: 1, review: 0 },
            { name: 'promemoria', bytes: prescription, id: prescriptionPatient, entries: 0, review: 2 },
        ];
        const database = new Database(path.join(isolatedRuntime.dataDirectory, 'medical.db'), { readonly: true, fileMustExist: true });
        try {
            for (const [index, document] of cases.entries()) {
                const folder = path.join(root, document.name);
                mkdirSync(folder);
                writeFileSync(path.join(folder, 'originale.pdf'), document.bytes);
                await openUnlockedDocument(page, '/patients/import/dossier', pin);
                const panel = page.getByTestId('dossier-import');
                const group = panel.getByTestId('dossier-group');
                await panel.getByTestId('dossier-folder').setInputFiles(folder);
                await expect(group.getByLabel('Scheda di destinazione')).toHaveValue(document.id, { timeout: 60_000 });
                const count = () => (database.prepare('SELECT count(*) AS n FROM entries WHERE patient_id = ? AND deleted_at IS NULL')
                    .get(document.id) as { n: number }).n;
                expect(count()).toBe(0);
                if (index === 0) {
                    const backup = panel.getByRole('button', { name: 'Continua senza backup' });
                    if (await backup.isVisible()) await backup.click();
                }
                await group.getByLabel('Ho controllato le fonti e confermo che appartengono alla scheda scelta.').check();
                await group.getByRole('button', { name: 'Salva 1 originale nella scheda', exact: true }).click();
                const receiptOf = () => (database.prepare("SELECT redacted_metadata FROM audit_events WHERE event_type = 'dossier.acquisition.recorded'").all() as
                    { redacted_metadata: string }[]).map(event => JSON.parse(event.redacted_metadata).dossierAcquisition)
                    .find(item => item.patientId === document.id);
                await expect.poll(() => Boolean(receiptOf()), { timeout: 60_000 }).toBe(true);
                expect(count()).toBe(document.entries);
                const notes = database.prepare('SELECT type, content, metadata FROM entries WHERE patient_id = ?').all(document.id) as
                    { type: string; content: string; metadata: string }[];
                expect(notes.every(note => note.type === 'note' && /^ENC:/u.test(note.content) && /^ENC:/u.test(note.metadata))).toBe(true);
                const receipt = receiptOf();
                expect(receipt.sourceSha256).toBe(createHash('sha256').update(document.bytes).digest('hex'));
                expect(receipt.items.filter((item: { status: string }) => item.status === 'acquired')).toHaveLength(document.entries);
                expect(receipt.items.filter((item: { status: string; reason: string }) => item.status === 'review' && item.reason === 'profile_unqualified'))
                    .toHaveLength(document.review);
                expect(await attachmentCount(page, document.id)).toBe(1);
                if (!document.entries) continue;
                const stored = database.prepare('SELECT data, document_source_ref, document_revision, document_freshness_epoch FROM attachments WHERE id = ?')
                    .get(receipt.attachmentId) as { data: string; document_source_ref: string; document_revision: number; document_freshness_epoch: number };
                const expected = { sourceRef: stored.document_source_ref, revision: stored.document_revision, freshnessEpoch: stored.document_freshness_epoch };
                const protectedSource = await page.evaluate(async ({ id, patientId, expected, replacement }) => {
                    const options = { headers: { 'Content-Type': 'application/json' } };
                    const url = `/api/attachments/${encodeURIComponent(id)}`;
                    const deleted = await fetch(url, { ...options, method: 'DELETE', body: JSON.stringify({
                        patientId, expected, expectedCollection: [{ id, currentness: expected }],
                    }) });
                    const replaced = await fetch(`${url}/content`, { ...options, method: 'PUT', body: JSON.stringify({ expected, replacement }) });
                    const statuses = [deleted, replaced];
                    return Promise.all(statuses.map(async response => ({ status: response.status, code: (await response.json()).code })));
                }, { id: receipt.attachmentId, patientId: document.id, expected, replacement: stored.data });
                expect(protectedSource).toEqual([
                    { status: 409, code: 'DOSSIER_SOURCE_IN_USE' }, { status: 409, code: 'DOSSIER_SOURCE_IN_USE' },
                ]);
                expect(count()).toBe(document.entries);
            }
            expect((database.prepare('SELECT count(*) AS n FROM therapies').get() as { n: number }).n).toBe(0);
        } finally { database.close(); }
    } finally { rmSync(root, { recursive: true, force: true }); }
});

isolatedTest('Dossier: la ricevuta del lotto precedente non sposta il consenso sui nuovi originali', async ({ page }) => {
    isolatedTest.setTimeout(120_000);
    const pin = '314159';
    await bootstrapUnlockedSession(page, pin);
    const chosen = await createPatient(page, fixtureTaxCode(202));
    await openUnlockedDocument(page, '/patients/import/dossier', pin);
    const panel = page.getByTestId('dossier-import');
    const files = panel.getByTestId('dossier-files');
    const batch = panel.getByTestId('dossier-batch');
    const group = panel.getByTestId('dossier-group');
    const destination = group.getByLabel('Scheda di destinazione');
    const consent = group.getByLabel('Ho controllato le fonti e confermo che appartengono alla scheda scelta.');
    const release = Promise.withResolvers<void>();
    let receipts = 0;
    let created = '';
    await page.route('**/api/patients/document-create', async route => {
        const request: unknown = route.request().postDataJSON();
        if (!request || typeof request !== 'object' || !('operation' in request)) throw new Error('Operazione assente');
        const { operation } = request;
        if (operation === 'batch-execute') {
            const response = await fetchInterceptedRequest(route);
            expect(response.status()).toBe(200);
            const receipt: unknown = await response.json();
            if (!receipt || typeof receipt !== 'object' || !('patientId' in receipt) || typeof receipt.patientId !== 'string') throw new Error('Ricevuta senza scheda');
            created = receipt.patientId;
            return route.abort('failed');
        }
        if (operation === 'receipt') {
            if (++receipts === 1) return route.abort('failed');
            await release.promise;
        }
        await route.continue();
    });
    await files.setInputFiles({ name: 'documento.pdf', mimeType: 'application/pdf', buffer: Buffer.from(await textPdf([
        'Documento sintetico', 'Nome: Qamp', 'Cognome: Prova', 'Data di nascita: 01/01/1980',
        `Codice fiscale paziente: ${fixtureTaxCode(203)}`,
    ])) });
    await batch.getByRole('button', { name: 'Rivedi le nuove schede (1)' }).click({ timeout: 45_000 });
    await batch.getByRole('button', { name: 'Prosegui alla conferma (1)' }).click();
    await batch.getByLabel('PIN di conferma').fill(pin);
    await batch.getByRole('button', { name: 'Conferma con PIN (1)' }).click();
    const results = batch.getByTestId('dossier-batch-results');
    await results.getByRole('button', { name: 'Rileggi esito' }).click({ timeout: 45_000 });
    try {
        await expect.poll(() => receipts).toBe(2);
        expect(created).toBeTruthy();
        expect(created).not.toBe(chosen);
        const previous = await attachmentIds(page, created);
        expect(previous).toHaveLength(1);
        expect(await attachmentIds(page, chosen)).toEqual([]);
        await files.setInputFiles({ name: 'altro.pdf', mimeType: 'application/pdf', buffer: Buffer.from(await textPdf([
            'Documento sintetico di controllo senza anagrafica', 'Valutazione del 17/11/2026. Si allega il prospetto.',
        ])) });
        await expect(group).toContainText('altro.pdf');
        await destination.selectOption(chosen);
        const source = group.getByLabel('Appartiene alla scheda scelta');
        if (await source.count()) await source.check();
        await consent.check();
        await expect(destination).toHaveValue(chosen);
        const refresh = page.waitForResponse(response => new URL(response.url()).pathname === '/api/patients' && response.request().method() === 'GET');
        release.resolve();
        expect([200, 304]).toContain((await refresh).status());
        await expect(panel.getByRole('button', { name: 'Rileggi esito' })).toHaveCount(0);
        await expect(consent).toBeChecked();
        await group.getByRole('button', { name: 'Salva 1 originale nella scheda', exact: true }).click();
        await expect(panel).toHaveAttribute('aria-busy', 'false', { timeout: 30_000 });
        const saved = await attachmentIds(page, chosen);
        const unchanged = await attachmentIds(page, created);
        expect([saved.length, unchanged.length]).toEqual([1, 1]);
        expect(unchanged).toEqual(previous);
        expect(saved[0]).not.toBe(previous[0]);
        expect((await auditSubjects(page, 'attachment.created')).filter(id => id === saved[0])).toEqual(saved);
        expect((await auditSubjects(page, 'patient.created')).filter(id => id === created)).toEqual([created]);
        await expect(destination).toHaveValue(chosen);
    } finally { release.resolve(); }
});
