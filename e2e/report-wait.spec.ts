import { expandDemoIdentifiers } from '../lib/fixtures/demo-identifiers.mjs';
import path from 'node:path';
import type { Locator, Page, TestInfo } from '@playwright/test';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { test, expect } from './fixtures/isolated-runtime';
import { documentRequests, fetchInterceptedRequest } from './fixtures/trusted-web-request';
import { bootstrapUnlockedSession, onboardingPassphrase, openDocumentActions, openPatientSection, openUnlockedDocument, unlockIfNeeded } from './utils';
import { syntheticTaxCode } from '../lib/patient-identity.test-support';

const PIN = '314159';
const NRE = expandDemoIdentifiers('NRE_TEST_000001');
const PAIR = expandDemoIdentifiers('NRE_TEST_000002');
const subject = (taxCode: string) => ['Cognome: Prova', 'Nome: Xloga', `Codice fiscale paziente: ${taxCode}`];
const QUESTION = 'Quale attesa chiude questo referto?';
const CONFIRM = 'Ho controllato le fonti e confermo che appartengono alla scheda scelta.';

async function pdf(lines: string[]): Promise<Buffer> {
    const document = await PDFDocument.create();
    const font = await document.embedFont(StandardFonts.Helvetica);
    const page = document.addPage([595, 842]);
    lines.forEach((line, index) => page.drawText(line, { x: 40, y: 800 - index * 18, size: 11, font }));
    return Buffer.from(await document.save());
}

async function seed(page: Page, taxCode: string, pair?: string) {
    return page.evaluate(async ({ taxCode, reference, pair }) => {
        const post = async (route: string, body: unknown): Promise<{ id: string }> => {
            const response = await fetch(route, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
            if (!response.ok) throw new Error(`${route}: HTTP ${response.status}`);
            return response.json();
        };
        const patientId = (await post('/api/patients', { firstName: 'Xloga', lastName: 'Prova', birthDate: '1980-01-01', taxCode })).id;
        for (const [name, requestReference, services] of [
            ['A', reference, ['Ecografia addome']], ['B', pair, ['Emocromo', 'Visita cardiologica']],
        ] as const) {
            const recipe = (await post('/api/service-prescriptions', { patientId, prescribedAt: '2026-11-30T09:00:00.000Z', status: 'prescribed',
                category: 'other', serviceName: name, requestReference, source: 'manual' })).id;
            for (const [ordinal, serviceName] of services.entries()) {
                await post('/api/service-prescription-items', { patientId, prescriptionId: recipe, ordinal, status: 'prescribed', serviceName, matchStatus: 'unmatched' });
            }
        }
        return patientId;
    }, { taxCode, reference: NRE, pair });
}

const state = (page: Page, patientId: string) => page.evaluate(async id => {
    const read = async (route: string) => (await fetch(`${route}?patientId=${id}`)).json();
    const items: Array<{ id: string; serviceName: string; status: string; version: number }> = await read('/api/service-prescription-items');
    const recipes: Array<{ serviceName: string; status: string }> = await read('/api/service-prescriptions');
    const documents: unknown[] = await read('/api/attachments');
    const byName = (a: { serviceName: string }, b: { serviceName: string }) => a.serviceName.localeCompare(b.serviceName);
    return { items: items.sort(byName), statuses: items.map(({ status }) => status), recipes: recipes.sort(byName).map(({ status }) => status), documents: documents.length };
}, patientId);

const touch = (page: Page, item: { id: string; version: number }, body: object = { ordinal: 1 }) => page.evaluate(async ({ id, version, body }) => {
    const response = await fetch(`/api/service-prescription-items/${id}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ version, ...body }) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
}, { ...item, body });

async function deliver(page: Page, route: string, patientId: string, files: Array<[string, string[] | Buffer]>) {
    await openUnlockedDocument(page, route, PIN);
    const panel = page.getByTestId('dossier-import');
    await panel.getByTestId('dossier-files').setInputFiles(await Promise.all(files.map(async ([name, lines]) =>
        ({ name, mimeType: 'application/pdf', buffer: Array.isArray(lines) ? await pdf(lines) : lines }))));
    const group = panel.getByTestId('dossier-group');
    await expect(group.getByLabel('Scheda di destinazione')).toHaveValue(patientId, { timeout: 60_000 });
    const skipBackup = panel.getByRole('button', { name: 'Continua senza backup' });
    if (await skipBackup.isVisible()) await skipBackup.click();
    return { panel, group, save: group.getByRole('button', { name: files.length === 1 ? 'Salva 1 originale nella scheda' : `Salva ${files.length} originali nella scheda`, exact: true }) };
}

const expectLeft = (group: Locator, names: string[]) =>
    expect.poll(async () => (await group.getByTestId('report-wait-left').innerText()).replace('Restano in attesa: ', '').split(', ').sort()).toEqual(names);

async function shots(page: Page, info: TestInfo, target: Locator, name: string) {
    const directory = process.env.MEDIFLOW_REPORT_WAIT_CAPTURES ?? info.outputPath();
    for (const width of [1440, 1024]) for (const colorScheme of ['light', 'dark'] as const) {
        await page.setViewportSize({ width, height: 960 });
        await page.emulateMedia({ colorScheme, reducedMotion: 'reduce' });
        await expect(page.locator('html')).toHaveClass(new RegExp('\\b' + colorScheme + '\\b'));
        await target.scrollIntoViewIfNeeded();
        await target.evaluate(element => { element.scrollIntoView({ block: 'center' }); });
        await page.screenshot({ path: path.join(directory, `${name}-${width}-${colorScheme}.png`) });
    }
    await page.emulateMedia({ colorScheme: 'light', reducedMotion: null });
}

test('il referto arrivato chiude la sua attesa, si riapre e si riapre anche eliminandolo', async ({ page }, info) => {
    test.setTimeout(180_000);
    await bootstrapUnlockedSession(page, PIN);
    const taxCode = syntheticTaxCode(741);
    const patientId = await seed(page, taxCode);
    const name = '2026-12-20__imaging__ecografia.pdf';
    const { panel, group, save } = await deliver(page, `/da-decidere?vista=documenti&patientId=${patientId}`, patientId, [[name,
        ['REFERTO ECOGRAFICO', ...subject(taxCode), `Numero ricetta: ${NRE}`,
            'Data referto: 20/12/2026', 'Ecografia addome completo.', 'Conclusioni: esame inventato, nessuna lesione.']]]);

    const wait = group.getByTestId('report-wait');
    const line = wait.getByRole('group', { name: QUESTION }).getByLabel('Ecografia addome, chiesta il 30/11');
    await expect(wait.getByRole('checkbox')).toHaveCount(1);
    await expect(line).not.toBeChecked();
    await expectLeft(group, ['Ecografia addome', 'Emocromo', 'Visita cardiologica']);
    expect((await state(page, patientId)).statuses).toEqual(['prescribed', 'prescribed', 'prescribed']);
    await shots(page, info, wait, 'proposta');
    await line.check();
    await expectLeft(group, ['Emocromo', 'Visita cardiologica']);
    await group.getByLabel(CONFIRM).check();
    await save.click();

    const closed = panel.getByTestId('report-wait-closed');
    await expect(closed).toContainText('Attesa chiusa: Ecografia addome, chiesta il 30/11', { timeout: 60_000 });
    expect(await state(page, patientId)).toMatchObject({ statuses: ['report_received', 'prescribed', 'prescribed'], recipes: ['report_received', 'prescribed'], documents: 1 });
    await shots(page, info, closed, 'chiusa');

    await closed.getByRole('button', { name: 'Riapri l’attesa' }).click();
    await expect(closed).toHaveCount(0);
    expect(await state(page, patientId)).toMatchObject({ statuses: ['prescribed', 'prescribed', 'prescribed'], recipes: ['prescribed', 'prescribed'] });
    const document = panel.getByTestId('dossier-document');
    const again = document.getByRole('group', { name: QUESTION }).getByLabel('Ecografia addome, chiesta il 30/11');
    await expect(again).not.toBeChecked();
    await again.check();
    await document.getByRole('button', { name: 'Chiudi questa attesa' }).click();
    await expect(closed).toHaveCount(1);
    expect((await state(page, patientId)).statuses).toEqual(['report_received', 'prescribed', 'prescribed']);

    await openUnlockedDocument(page, `/patients/${patientId}/modules`, PIN);
    await openPatientSection(page, 'documenti');
    await (await openDocumentActions(page, name)).getByRole('menuitem', { name: `Elimina ${name}` }).click();
    const dialog = page.getByRole('dialog', { name: `Eliminare il documento «${name}»?`, exact: true });
    await expect(dialog).toContainText('Di nuovo in attesa: Ecografia addome.');
    await shots(page, info, dialog, 'elimina');
    const waits = page.locator('#attenzione');
    await expect(waits).toContainText('2 esami senza risultato');
    await expect(waits).not.toContainText('1 esame senza risultato');
    await page.route('**/api/attachments/*', async route => {
        if (route.request().method() !== 'DELETE') return route.fallback();
        expect((await fetchInterceptedRequest(route)).status()).toBe(200);
        await route.abort();
    });
    await dialog.getByRole('button', { name: 'Elimina', exact: true }).click();
    await expect(page.getByRole('alert').filter({ hasText: 'Eliminazione non confermata.' })).toBeVisible();
    await expect(waits).toContainText('1 esame senza risultato');
    expect(await state(page, patientId)).toMatchObject({ statuses: ['prescribed', 'prescribed', 'prescribed'], documents: 0 });
});

async function requestDate(page: Page) {
    return page.evaluate(() => new Date().getFullYear() === 2026 ? '30/11' : '30/11/2026');
}

test('nessuna attesa nasce scelta e ogni attesa rimasta aperta è nominata', async ({ page }, info) => {
    test.setTimeout(180_000);
    await bootstrapUnlockedSession(page, PIN);
    const requested = await requestDate(page);
    const taxCode = syntheticTaxCode(742);
    const patientId = await seed(page, taxCode);
    const { panel, group, save } = await deliver(page, `/patients/import/dossier?patientId=${patientId}`, patientId, [['2026-12-20__laboratorio__esami.pdf',
        ['REFERTO DI LABORATORIO', ...subject(taxCode),
            'Data referto: 20/12/2026', 'Emocromo nella norma, inventato.', 'Copia per la visita cardiologica.']]]);

    const question = group.getByRole('group', { name: QUESTION });
    await expect(question.getByRole('checkbox')).toHaveCount(2);
    await expect(question.getByRole('checkbox', { checked: true })).toHaveCount(0);
    await question.getByLabel(`Emocromo, chiesta il ${requested}`).check();
    await expectLeft(group, ['Ecografia addome', 'Visita cardiologica']);
    await shots(page, info, question, 'scelta');

    const blood = (await state(page, patientId)).items[1]!;
    await touch(page, blood);
    await group.getByLabel(CONFIRM).check();
    await save.click();
    await expect(group).toContainText('Non salvato: l’attesa è cambiata. Controllala e riprova', { timeout: 60_000 });
    const notice = panel.getByRole('alert').filter({ hasText: `Il referto non ha chiuso: Emocromo, chiesta il ${requested}.` });
    await expect(notice).toBeVisible();
    expect(await state(page, patientId)).toMatchObject({ statuses: ['prescribed', 'prescribed', 'prescribed'], documents: 0 });
    await expect(question.getByRole('checkbox', { checked: true })).toHaveCount(0);
    await shots(page, info, question, 'cambiata');

    await page.route('**/api/attachments', async route => {
        if (route.request().method() !== 'POST') return route.fallback();
        const { closes, ...other } = route.request().postDataJSON();
        expect(closes).toEqual([{ id: blood.id, version: 2 }]);
        expect((await fetchInterceptedRequest(route, { postData: { ...other, id: 'altra-scheda' } })).status()).toBe(201);
        await route.abort();
    });
    await question.getByLabel(`Emocromo, chiesta il ${requested}`).check();
    await save.click();
    const document = panel.getByTestId('dossier-document');
    const close = document.getByRole('button', { name: 'Chiudi questa attesa' });
    await expect(close).toBeVisible({ timeout: 60_000 });
    await expect(notice).toBeVisible();
    expect(await state(page, patientId)).toMatchObject({ statuses: ['prescribed', 'prescribed', 'prescribed'], documents: 1 });
    await shots(page, info, notice, 'persa');
    await close.click();
    await expect(panel.getByTestId('report-wait-closed')).toContainText(`Attesa chiusa: Emocromo, chiesta il ${requested}`, { timeout: 60_000 });
    expect(await state(page, patientId)).toMatchObject({ statuses: ['prescribed', 'report_received', 'prescribed'], recipes: ['prescribed', 'prescribed'], documents: 1 });
    await expect(notice).toHaveCount(0);
});

test('fogli diversi con lo stesso numero di ricetta non chiudono nulla da soli', async ({ page }, info) => {
    test.setTimeout(180_000);
    await bootstrapUnlockedSession(page, PIN);
    const taxCode = syntheticTaxCode(743);
    const patientId = await seed(page, taxCode);
    const { group, save } = await deliver(page, `/patients/import/dossier?patientId=${patientId}`, patientId, [
        ['2026-12-05 prenotazione visita.pdf', ['FOGLIO DI PRENOTAZIONE', ...subject(taxCode), `Numero ricetta: ${NRE}`, 'Prestazione: Ecografia addome',
            'Appuntamento: 15/01/2027 ore 9', 'Portare i referti precedenti.', 'Data: 05/12/2026']],
        ['2026-12-05__imaging__richiesta.pdf', ['Studio medico Prova', ...subject(taxCode), 'Si richiede: Ecografia addome', `NRE ${NRE}`,
            'Quesito diagnostico: come da referto precedente', 'Data: 05/12/2026']],
        ['2026-12-20__imaging__ecografia.pdf', ['REFERTO ECOGRAFICO', ...subject(taxCode), `Numero ricetta: ${NRE}`, 'Data referto: 20/12/2026', 'Ecografia addome completo.']],
    ]);
    const wait = group.getByTestId('report-wait');
    await expect(wait).toHaveCount(3);
    await expect(wait.getByRole('checkbox', { checked: true })).toHaveCount(0);
    await wait.first().getByRole('checkbox').check();
    await wait.last().getByRole('checkbox').check();
    await expect(wait.first().getByRole('checkbox')).not.toBeChecked();
    await wait.last().getByRole('checkbox').uncheck();
    await shots(page, info, wait.last(), 'fogli');
    await group.getByLabel(CONFIRM).check();
    await save.click();
    await expect.poll(async () => (await state(page, patientId)).documents, { timeout: 60_000 }).toBe(3);
    expect((await state(page, patientId)).statuses).toEqual(['prescribed', 'prescribed', 'prescribed']);
});

test('un file già allegato chiude la voce scelta, non l’altra, e dice dove riaprire se è cambiata', async ({ page }, info) => {
    test.setTimeout(180_000);
    await bootstrapUnlockedSession(page, PIN);
    const requested = await requestDate(page);
    const taxCode = syntheticTaxCode(744);
    const patientId = await seed(page, taxCode, PAIR);
    const name = '2026-12-20__visita_specialistica__cardio.pdf';
    const lines = ['REFERTO VISITA CARDIOLOGICA', ...subject(taxCode), `Numero ricetta: ${PAIR}`, 'Data referto: 20/12/2026', 'Visita cardiologica eseguita.'];
    const buffer = await pdf(lines);
    await openUnlockedDocument(page, `/patients/${patientId}/modules`, PIN);
    await openPatientSection(page, 'documenti');
    await expect(page.getByRole('status', { name: 'Stato elenco documenti', exact: true })).toHaveText('0 documenti caricati.');
    await page.locator('#documenti input[type="file"]').setInputFiles([{ name, mimeType: 'application/pdf', buffer }]);
    await expect.poll(async () => (await state(page, patientId)).documents, { timeout: 60_000 }).toBe(1);
    const { panel, group, save } = await deliver(page, `/patients/import/dossier?patientId=${patientId}`, patientId, [[name, buffer]]);
    const question = group.getByRole('group', { name: QUESTION });
    await expect(question.getByRole('checkbox', { checked: true })).toHaveCount(0);
    await question.getByLabel(`Visita cardiologica, chiesta il ${requested}`).check();
    await group.getByLabel(CONFIRM).check();
    await save.click();
    const closed = panel.getByTestId('report-wait-closed');
    await expect(closed).toContainText(`Attesa chiusa: Visita cardiologica, chiesta il ${requested}`, { timeout: 60_000 });
    expect(await state(page, patientId)).toMatchObject({ statuses: ['prescribed', 'prescribed', 'report_received'], documents: 1 });
    const left = panel.getByTestId('dossier-document').getByRole('group', { name: QUESTION });
    await expect(left.getByLabel(`Emocromo, chiesta il ${requested}`)).not.toBeChecked();
    await expect(panel.getByRole('button', { name: 'Chiudi questa attesa' })).toHaveCount(0);

    await touch(page, (await state(page, patientId)).items[2]!);
    await closed.getByRole('button', { name: 'Riapri l’attesa' }).click();
    await expect(panel.getByTestId('dossier-document').getByRole('alert').filter({ hasText: `Attesa non riaperta: Visita cardiologica, chiesta il ${requested}. Se serve, riaprila in Prestazioni.` })).toBeInViewport();
    expect((await state(page, patientId)).statuses).toEqual(['prescribed', 'prescribed', 'report_received']);
    await shots(page, info, closed, 'riapertura');

    const copy = await deliver(page, `/patients/import/dossier?patientId=${patientId}`, patientId, [['2026-12-20__visita_specialistica__copia.pdf', [...lines, 'Copia firmata.']]]);
    await expect(copy.group.getByLabel(`Emocromo, chiesta il ${requested}`)).not.toBeChecked();
    await copy.group.getByLabel(`Emocromo, chiesta il ${requested}`).check();
    await copy.group.getByLabel(CONFIRM).check();
    await page.route('**/api/attachments?*', route => route.abort());
    await copy.save.click();
    await expect(copy.panel.getByText('Acquisizione interrotta.')).toContainText(`Chiusura non confermata: Emocromo, chiesta il ${requested}. Controlla in Prestazioni prima di riprovare.`);
});

test('dopo un ripristino Prestazioni chiede com’era la voce e la riapre solo dopo la scelta', async ({ page }, info) => {
    test.setTimeout(180_000);
    await bootstrapUnlockedSession(page, PIN);
    const patientId = await seed(page, syntheticTaxCode(745));
    const exam = async () => (await state(page, patientId)).items[0]!;
    const close = async (before: object) => {
        await touch(page, await exam(), before);
        await touch(page, await exam(), { patientId, reportAction: 'receive' });
    };
    const archive = '/api/system/backup-restore';
    const copy = await (await documentRequests(page).get(archive)).body();
    await close({ status: 'performed', reportReceivedAt: '2026-12-01T09:00:00.000Z' });
    await openUnlockedDocument(page, '/settings/backup', PIN);
    const [checked] = await Promise.all([
        page.waitForResponse(response => new URL(response.url()).pathname === archive + '/verify'),
        page.getByText('Seleziona file .mediflow v1', { exact: true }).locator('input').setInputFiles({ name: 'prima.mediflow', mimeType: 'application/json', buffer: copy }),
    ]);
    expect(checked.status()).toBe(200);
    await page.getByTestId('restore-confirmation-input').fill('RIPRISTINA');
    await page.getByLabel('Passphrase amministrativa', { exact: true }).fill(onboardingPassphrase(PIN));
    const reloaded = page.waitForEvent('framenavigated', { predicate: frame => frame === page.mainFrame() });
    await page.getByTestId('restore-confirmation-submit').click();
    await reloaded;
    await expect(page.getByRole('heading', { name: 'Sblocca MediFlow' })).toBeVisible();
    await unlockIfNeeded(page, PIN);
    expect(await exam()).toMatchObject({ status: 'prescribed', version: 1 });
    await close({ status: 'booked' });

    await openUnlockedDocument(page, `/patients/${patientId}/modules`, PIN);
    await openPatientSection(page, 'prestazioni');
    const row = page.locator('#prestazioni').getByRole('row').filter({ has: page.getByText('A', { exact: true }) });
    await row.getByRole('button', { name: 'Dettagli, referti e documenti' }).click();
    const reopen = row.getByRole('button', { name: 'Riapri Ecografia addome' });
    await reopen.press('Enter');
    const question = row.getByRole('group', { name: 'Dopo un ripristino ci sono più versioni di questa voce. Com’era prima del referto?' });
    await expect(question.locator('legend')).toBeFocused();
    const performed = question.getByRole('radio', { name: 'Eseguita, data del referto 01/12/2026' }), booked = question.getByRole('radio', { name: 'Prenotata', exact: true });
    await expect(question.getByRole('radio')).toHaveCount(7);
    await expect(question.getByRole('radio', { checked: true })).toHaveCount(0);
    await expect(reopen).toBeDisabled();
    expect(await exam()).toMatchObject({ status: 'report_received', version: 3 });
    for (const width of [1440, 1024]) {
        await page.setViewportSize({ width, height: 960 });
        expect((await row.getByText('Ecografia addome', { exact: true }).boundingBox())!.height, `nome dell’esame a ${width}`).toBeLessThan(50);
        expect((await question.boundingBox())!.width, `domanda a ${width}`).toBeGreaterThan(160);
    }
    await shots(page, info, question, 'domanda');
    await page.getByRole('button', { name: 'Attiva modalità riservata' }).click();
    await expect(performed).toBeVisible();
    await expect(question.locator('[data-privacy-masked]')).toHaveCount(0);
    await expect(question).not.toContainText('Prova');
    await page.screenshot({ path: path.join(process.env.MEDIFLOW_REPORT_WAIT_CAPTURES ?? info.outputPath(), 'domanda-riservata-1024.png') });
    await page.getByRole('button', { name: 'Disattiva modalità riservata' }).click();

    await question.locator('legend').focus();
    await page.keyboard.press('Tab');
    await page.keyboard.press('Space');
    await expect(question.getByRole('radio', { checked: true })).toHaveCount(1);
    await expect(reopen).toBeEnabled();
    for (const key of ['ArrowDown', 'ArrowDown', 'ArrowDown']) if (!await booked.isChecked()) await page.keyboard.press(key);
    await expect(booked).toBeChecked();
    await expect(performed).not.toBeChecked();
    await shots(page, info, question, 'domanda-scelta');
    await page.keyboard.press('Tab');
    await expect(reopen).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(question).toHaveCount(0);
    await expect(row.getByRole('status').filter({ hasText: 'Riaperta come Prenotata.' })).toContainText('Tolta la data del referto');
    expect(await exam()).toMatchObject({ status: 'booked', version: 4 });
});
