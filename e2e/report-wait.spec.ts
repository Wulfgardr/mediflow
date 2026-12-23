import path from 'node:path';
import type { Locator, Page, TestInfo } from '@playwright/test';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { test, expect } from './fixtures/isolated-runtime';
import { bootstrapUnlockedSession, openDocumentActions, openPatientSection, openUnlockedDocument } from './utils';
import { syntheticTaxCode } from '../lib/patient-identity.test-support';

const PIN = '314159';
const NRE = 'NRE_TEST_000001';
const CONFIRM = 'Ho controllato le fonti e confermo che appartengono alla scheda scelta.';

async function pdf(lines: string[]): Promise<Buffer> {
    const document = await PDFDocument.create();
    const font = await document.embedFont(StandardFonts.Helvetica);
    const page = document.addPage([595, 842]);
    lines.forEach((line, index) => page.drawText(line, { x: 40, y: 800 - index * 18, size: 11, font }));
    return Buffer.from(await document.save());
}

async function seed(page: Page, taxCode: string) {
    return page.evaluate(async ({ taxCode, reference }) => {
        const post = async (route: string, body: unknown): Promise<{ id: string }> => {
            const response = await fetch(route, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
            if (!response.ok) throw new Error(`${route}: HTTP ${response.status}`);
            return response.json();
        };
        const patientId = (await post('/api/patients', { firstName: 'Xloga', lastName: 'Prova', birthDate: '1980-01-01', taxCode })).id;
        for (const [name, requestReference, services] of [
            ['A', reference, ['Ecografia addome']], ['B', 'NRE_TEST_000002', ['Emocromo', 'Visita cardiologica']],
        ] as const) {
            const recipe = (await post('/api/service-prescriptions', { patientId, prescribedAt: '2026-11-30T09:00:00.000Z', status: 'prescribed',
                category: 'other', serviceName: name, requestReference, source: 'manual' })).id;
            for (const [ordinal, serviceName] of services.entries()) {
                await post('/api/service-prescription-items', { patientId, prescriptionId: recipe, ordinal, status: 'prescribed', serviceName, matchStatus: 'unmatched' });
            }
        }
        return patientId;
    }, { taxCode, reference: NRE });
}

const state = (page: Page, patientId: string) => page.evaluate(async id => {
    const read = async (route: string) => (await fetch(`${route}?patientId=${id}`)).json();
    const items: Array<{ id: string; serviceName: string; status: string; version: number }> = await read('/api/service-prescription-items');
    const recipes: Array<{ serviceName: string; status: string }> = await read('/api/service-prescriptions');
    const documents: unknown[] = await read('/api/attachments');
    const byName = (a: { serviceName: string }, b: { serviceName: string }) => a.serviceName.localeCompare(b.serviceName);
    return { items: items.sort(byName), statuses: items.map(({ status }) => status), recipes: recipes.sort(byName).map(({ status }) => status), documents: documents.length };
}, patientId);

async function deliver(page: Page, route: string, patientId: string, name: string, lines: string[]) {
    await openUnlockedDocument(page, route, PIN);
    const panel = page.getByTestId('dossier-import');
    await panel.getByTestId('dossier-files').setInputFiles([{ name, mimeType: 'application/pdf', buffer: await pdf(lines) }]);
    const group = panel.getByTestId('dossier-group');
    await expect(group.getByLabel('Scheda di destinazione')).toHaveValue(patientId, { timeout: 60_000 });
    const skipBackup = panel.getByRole('button', { name: 'Continua senza backup' });
    if (await skipBackup.isVisible()) await skipBackup.click();
    return { panel, group, save: group.getByRole('button', { name: 'Salva 1 originale nella scheda', exact: true }) };
}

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
    const { panel, group, save } = await deliver(page, `/da-decidere?vista=documenti&patientId=${patientId}`, patientId, name,
        ['REFERTO ECOGRAFICO', 'Cognome: Prova', 'Nome: Xloga', `Codice fiscale paziente: ${taxCode}`, `Numero ricetta: ${NRE}`,
            'Data referto: 20/12/2026', 'Ecografia addome completo.', 'Conclusioni: esame inventato, nessuna lesione.']);

    const wait = group.getByTestId('report-wait');
    const line = wait.getByLabel('Chiude l’attesa: Ecografia addome, chiesta il 30/11');
    await expect(line).toBeChecked();
    await expect(group.getByTestId('report-wait-left')).toHaveText('Restano in attesa: Emocromo, Visita cardiologica');
    expect((await state(page, patientId)).statuses).toEqual(['prescribed', 'prescribed', 'prescribed']);
    await shots(page, info, wait, 'proposta');
    await line.uncheck();
    await expect(line).not.toBeChecked();
    await line.check();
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
    const again = document.getByLabel('Chiude l’attesa: Ecografia addome, chiesta il 30/11');
    await expect(again).not.toBeChecked();
    await again.check();
    await document.getByRole('button', { name: 'Chiudi questa attesa' }).click();
    await expect(closed).toHaveCount(1);
    expect((await state(page, patientId)).statuses).toEqual(['report_received', 'prescribed', 'prescribed']);

    await openUnlockedDocument(page, `/patients/${patientId}/modules`, PIN);
    await openPatientSection(page, 'documenti');
    await (await openDocumentActions(page, name)).getByRole('menuitem', { name: `Elimina ${name}` }).click();
    await page.getByRole('dialog', { name: `Eliminare il documento «${name}»?`, exact: true }).getByRole('button', { name: 'Elimina', exact: true }).click();
    await expect.poll(async () => (await state(page, patientId)).documents).toBe(0);
    expect((await state(page, patientId)).statuses).toEqual(['prescribed', 'prescribed', 'prescribed']);
});

test('con più attese possibili nessuna è scelta e una voce cambiata ferma tutto', async ({ page }, info) => {
    test.setTimeout(180_000);
    await bootstrapUnlockedSession(page, PIN);
    const taxCode = syntheticTaxCode(742);
    const patientId = await seed(page, taxCode);
    const { panel, group, save } = await deliver(page, `/patients/import/dossier?patientId=${patientId}`, patientId, '2026-12-20__laboratorio__esami.pdf',
        ['REFERTO DI LABORATORIO', 'Cognome: Prova', 'Nome: Xloga', `Codice fiscale paziente: ${taxCode}`,
            'Data referto: 20/12/2026', 'Emocromo nella norma, inventato.', 'Copia per la visita cardiologica.']);

    const question = group.getByRole('group', { name: 'Quale attesa chiude questo referto?' });
    await expect(question.getByRole('checkbox')).toHaveCount(4);
    await expect(question.getByRole('checkbox', { checked: true })).toHaveCount(1);
    await expect(question.getByLabel('Decido dopo')).toBeChecked();
    await expect(group.getByTestId('report-wait-left')).toHaveText('Restano in attesa: Ecografia addome');
    await question.getByLabel('Nessuna di queste').check();
    await expect(question.getByLabel('Decido dopo')).not.toBeChecked();
    await question.getByLabel('Emocromo, chiesta il 30/11').check();
    await expect(question.getByLabel('Nessuna di queste')).not.toBeChecked();
    await shots(page, info, question, 'scelta');

    const blood = (await state(page, patientId)).items[1]!;
    await page.evaluate(async ({ id, version }) => {
        const response = await fetch(`/api/service-prescription-items/${id}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ version, ordinal: 1 }) });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
    }, blood);
    await group.getByLabel(CONFIRM).check();
    await save.click();
    await expect(group).toContainText('Non salvato: l’attesa è cambiata. Controllala e riprova', { timeout: 60_000 });
    expect(await state(page, patientId)).toMatchObject({ statuses: ['prescribed', 'prescribed', 'prescribed'], documents: 0 });
    await expect(question.getByLabel('Decido dopo')).toBeChecked();
    await shots(page, info, question, 'cambiata');

    await question.getByLabel('Emocromo, chiesta il 30/11').check();
    await save.click();
    await expect(panel.getByTestId('report-wait-closed')).toContainText('Attesa chiusa: Emocromo, chiesta il 30/11', { timeout: 60_000 });
    expect(await state(page, patientId)).toMatchObject({ statuses: ['prescribed', 'report_received', 'prescribed'], recipes: ['prescribed', 'prescribed'], documents: 1 });
});
