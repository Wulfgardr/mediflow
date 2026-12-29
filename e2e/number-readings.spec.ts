import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { randomSyntheticTaxCode } from '../lib/patient-identity.test-support.ts';
import { sealDiaryEntry } from './fixtures/sealed-diary-entry';
import { fetchInterceptedRequest } from './fixtures/trusted-web-request';
import { assertNoHorizontalOverflow, bootstrapUnlockedSession, openPatientSection, openUnlockedDocument, startEntry, unlockIfNeeded } from './utils';

test.describe.configure({ retries: 0 });
test.beforeEach(({ baseURL }) => {
    if (process.env.MF085_SYNTHETIC_E2E !== '1' || !process.env.MEDIFLOW_DATA_DIR || new URL(baseURL!).port === '3000') throw new Error('Serve il banco sintetico su una porta dedicata.');
});

const PIN = process.env.E2E_PIN || '1234';
const shots = process.env.NUMBER_READINGS_SCREENSHOTS;
const seconds = (daysAgo: number) => Math.floor(Date.now() / 1000) - daysAgo * 86_400;
const iso = (daysAgo: number) => new Date(seconds(daysAgo) * 1000).toISOString();

async function shot(page: Page, name: string) {
    for (const width of [1440, 1024]) {
        await page.setViewportSize({ width, height: 900 });
        await assertNoHorizontalOverflow(page, [{ label: 'Pagina', selector: 'document' }]);
        if (shots) await page.screenshot({ path: `${shots}/numeri2-${name}-${width}.png`, animations: 'disabled' });
    }
}

async function coveredShot(page: Page, name: string, data: Locator, value: string) {
    await page.getByRole('button', { name: 'Attiva modalità riservata', exact: true }).click();
    const covered = data.locator('[data-privacy-masked]').filter({ hasText: value });
    await expect(covered.first()).toBeAttached();
    expect(await data.getByText(value).evaluateAll(nodes => nodes.filter(node => !node.closest('[data-privacy-masked]')).length)).toBe(0);
    await shot(page, `${name}-riservata`);
    await page.getByRole('button', { name: 'Disattiva modalità riservata', exact: true }).click();
}

async function post(page: Page, entity: string, body: object): Promise<string> {
    return page.evaluate(async ({ entity, body }) => {
        const response = await fetch(`/api/${entity}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
        if (!response.ok) throw new Error(`${entity}: ${response.status} ${await response.text()}`);
        const { id }: { id: string } = await response.json();
        return id;
    }, { entity, body });
}

const patient = (page: Page, taxCode = randomSyntheticTaxCode()) => post(page, 'patients', { firstName: 'Uno', lastName: `Pulito ${crypto.randomUUID().slice(0, 4)}`, taxCode, birthDate: '1980-01-01', diagnoses: [] });

test('un numero con due letture resta visibile e da verificare in quadro, novità e misure', async ({ page }) => {
    await bootstrapUnlockedSession(page, PIN);
    const patientId = await patient(page);
    const entry = { patientId, type: 'visit', date: iso(15), title: 'Visita di controllo', content: 'Controllo sintetico.' };
    const visit = await post(page, 'entries', await sealDiaryEntry(page, entry));
    const measure = (code: string, display: string, unitCode: string, value: string, refLow: string, refHigh: string, daysAgo: number) =>
        post(page, 'observations', { patientId, codeSystem: 'LOINC', code, display, unitSystem: 'UCUM', unitCode, value, refLow, refHigh, observedAt: iso(daysAgo), source: 'manual' });
    const before = [await measure('2276-4', 'Ferritina', 'ng/mL', '98', '13', '150', 40), await measure('2823-3', 'Potassio', 'mmol/L', '4,8', '3,5', '5,1', 40)];
    const after = [await measure('2276-4', 'Ferritina', 'ng/mL', '4.853', '13', '150', 3), await measure('2823-3', 'Potassio', 'mmol/L', '5,6', '3,5', '5,1', 3)];
    const database = new Database(path.join(process.env.MEDIFLOW_DATA_DIR!, 'medical.db'), { fileMustExist: true });
    try {
        database.prepare('UPDATE entries SET created_at = ? WHERE id = ?').run(seconds(15), visit);
        for (const [ids, days] of [[before, 40], [after, 3]] as const) for (const id of ids) database.prepare('UPDATE observations SET created_at = ? WHERE id = ?').run(seconds(days), id);
    } finally { database.close(); }

    await page.setViewportSize({ width: 1440, height: 900 });
    await openUnlockedDocument(page, `/patients/${patientId}/modules`);
    const changes = page.getByRole('region', { name: 'Variazioni dall’ultima visita', exact: true });
    await expect(changes.getByText('1 valore fuori intervallo', { exact: true })).toBeVisible();
    await expect(changes.getByText('1 numero da verificare', { exact: true })).toBeVisible();
    await expect(changes).toContainText('4.853 ng/mL');
    const overview = page.locator('#quadro tr').filter({ hasText: 'Ferritina' });
    await expect(overview.getByText(/Numero da verificare/u)).toBeVisible();
    await expect(overview).toContainText('4.853 ng/mL');
    const results = page.getByRole('group', { name: 'Ultimi risultati', exact: true });
    for (const width of [1440, 1024]) {
        await page.setViewportSize({ width, height: 900 });
        await expect.poll(async () => {
            const [mark, name] = await Promise.all(['Numero da verificare', 'Ferritina'].map(text => results.getByText(text, { exact: true }).first().boundingBox()));
            return mark && name ? name.x - mark.x - mark.width : -1;
        }, { message: `L’indicazione copre il nome dell’esame a ${width}` }).toBeGreaterThanOrEqual(0);
    }
    await page.setViewportSize({ width: 390, height: 844 });
    const larger = await page.addStyleTag({ content: `
        html { font-size: 200% !important; }
        [aria-label="Navigazione principale"] { font-family: Verdana, sans-serif; }
    ` });
    try {
        await expect.poll(() => page.evaluate(() => getComputedStyle(document.documentElement).fontSize)).toBe('32px');
        await overview.scrollIntoViewIfNeeded();
        await expect(overview.getByText(/Numero da verificare/u)).toBeVisible();
        await expect(overview.locator('svg')).toHaveCount(0);
        await expect(page.locator('#quadro tr').filter({ hasText: 'Potassio' }).locator('svg polyline')).toHaveCount(1);
        const bar = page.getByRole('navigation', { name: 'Cartelle aperte' });
        const navigation = page.getByRole('navigation', { name: 'Navigazione principale' });
        for (const width of [320, 390]) {
            await page.setViewportSize({ width, height: 844 });
            await expect(bar.getByRole('link', { name: 'Pazienti', exact: true })).toBeInViewport({ ratio: 1 });
            await expect(bar.getByRole('link', { name: /^Chiudi cartella/u })).toBeInViewport({ ratio: 1 });
            const patient = bar.locator('[data-active="true"] > a:first-child > span:first-child');
            await expect.poll(() => patient.evaluate(node =>
                node.scrollWidth <= node.clientWidth && node.scrollHeight <= node.clientHeight)).toBe(true);
            const commands = navigation.locator(':scope > a:visible, :scope > details > summary');
            await expect(commands).toHaveCount(4);
            await expect.poll(() => commands.evaluateAll(nodes => nodes.flatMap(node => {
                const box = node.getBoundingClientRect();
                const overlaps = nodes.some(other => {
                    const rect = other.getBoundingClientRect();
                    return other !== node && box.left < rect.right && box.right > rect.left
                        && box.top < rect.bottom && box.bottom > rect.top;
                });
                const caption = node.querySelector('span');
                if (overlaps || !caption) return [node.textContent];
                const text = document.createRange();
                text.selectNodeContents(caption);
                const label = text.getBoundingClientRect();
                return box.left >= 0 && box.right <= innerWidth && box.top >= 0 && box.bottom <= innerHeight
                    && label.left >= box.left - 1 && label.right <= box.right + 1
                    && label.top >= box.top - 1 && label.bottom <= box.bottom + 1 ? [] : [node.textContent];
            }))).toEqual([]);
            const more = navigation.locator('summary');
            await more.click();
            const menu = navigation.locator('details[open] > div');
            await expect(menu).toBeInViewport({ ratio: 1 });
            const [controls, panel] = await Promise.all([navigation.boundingBox(), menu.boundingBox()]);
            expect(controls && panel ? controls.y - panel.y - panel.height : -1).toBeGreaterThanOrEqual(0);
            await more.press('Escape');
            await expect(menu).toBeHidden();
            await expect(more).toBeFocused();
        }
        if (shots) await page.screenshot({ path: `${shots}/numero-da-verificare-390.png`, animations: 'disabled' });
        const edges = await overview.evaluate(row => {
            const range = document.createRange();
            range.selectNodeContents(row);
            const bounds = [...range.getClientRects()].filter(rect => rect.width > 1);
            return { left: Math.min(...bounds.map(r => r.left)), right: Math.max(...bounds.map(r => r.right)) };
        });
        expect(edges.right).toBeGreaterThan(edges.left);
        expect(edges.left).toBeGreaterThanOrEqual(-1);
        expect(edges.right).toBeLessThanOrEqual(391);
        await assertNoHorizontalOverflow(page, [{ label: 'Riepilogo al 200%', selector: '#quadro' }]);
    } finally { await larger.evaluate(node => { node.parentNode?.removeChild(node); }); }
    await shot(page, 'quadro');
    await coveredShot(page, 'quadro', page.locator('main'), '4.853');

    await openPatientSection(page, 'parametri');
    const register = page.locator('[data-clinical-register="observations"]');
    const row = register.locator('tr').filter({ hasText: 'Ferritina' });
    await expect(row).toContainText('Numero da verificare');
    await register.scrollIntoViewIfNeeded();
    await shot(page, 'misure');
    await coveredShot(page, 'misure', register, '4.853');
    await register.getByRole('button', { name: 'Solo fuori intervallo', exact: true }).click();
    await expect(register.locator('tbody tr')).toHaveCount(2);
    await expect(row).toContainText('Numero da verificare');
    await expect(row.locator('td').last()).toHaveText('–');
    await shot(page, 'solo-fuori-intervallo');
});

test('la lettura scelta nel modulo resta la stessa dopo il ricaricamento', async ({ page }) => {
    await bootstrapUnlockedSession(page, PIN);
    const patientId = await patient(page);
    await openUnlockedDocument(page, `/patients/${patientId}/modules`);
    await openPatientSection(page, 'parametri');
    const register = page.locator('[data-clinical-register="observations"]');
    await page.getByRole('button', { name: 'Nuova misura', exact: true }).click();
    await register.getByPlaceholder('Es. 120').fill('4.853');
    await register.getByPlaceholder('Es. 70').fill('2000');
    await register.getByPlaceholder('Es. 110').fill('9000');
    await register.getByRole('button', { name: 'Registra parametro', exact: true }).click();
    await expect(register.getByText('ha due letture')).toContainText('4853 oppure 4,8530');
    await register.getByPlaceholder('Es. 120').fill('4,8530');
    await register.getByRole('button', { name: 'Registra parametro', exact: true }).click();
    await expect(register.getByPlaceholder('Es. 120')).toHaveValue('');
    await page.reload();
    await unlockIfNeeded(page, PIN);
    await openPatientSection(page, 'parametri');
    const row = register.locator('tbody tr').filter({ hasText: '4,8530' }).first();
    await expect(row).toContainText('Basso');
    await expect(register.getByText('Numero da verificare')).toHaveCount(0);
});

test('una riga di esame non letta si vede prima di registrare', async ({ page }) => {
    test.setTimeout(180_000);
    await bootstrapUnlockedSession(page, PIN);
    const taxCode = randomSyntheticTaxCode();
    await patient(page, taxCode);
    const root = mkdtempSync(path.join(tmpdir(), 'mediflow-righe-non-lette-'));
    try {
        const pdf = await PDFDocument.create();
        const font = await pdf.embedFont(StandardFonts.Helvetica);
        const sheet = pdf.addPage([595, 842]);
        ['Referto di laboratorio sintetico', `Codice fiscale paziente: ${taxCode}`, 'Data referto: 10/01/2026', 'Creatinina 0,9 mg/dL 0,6 - 1,2', 'Troponina > 50 pg/mL 0 - 14 H', 'Ferritina 4.853 ng/mL 13 - 150']
            .forEach((line, index) => sheet.drawText(line, { x: 40, y: 800 - index * 40, size: 11, font }));
        writeFileSync(path.join(root, 'esami.pdf'), await pdf.save());
        await openUnlockedDocument(page, '/patients/import/dossier');
        const panel = page.getByTestId('dossier-import');
        await panel.getByTestId('dossier-folder').setInputFiles(root);
        const group = panel.getByTestId('dossier-group');
        await expect(group).toHaveAttribute('data-identity', 'matched', { timeout: 60_000 });
        const confirm = group.getByLabel('Ho controllato le fonti e confermo che appartengono alla scheda scelta.');
        if (await confirm.isVisible()) await confirm.check();
        await group.getByRole('button', { name: /^(Salva 1 originale nella scheda|Importa solo)/u }).click();
        const document = panel.getByTestId('dossier-document');
        const residual = document.getByTestId('dossier-residual');
        await expect(residual).toHaveAttribute('open', '', { timeout: 60_000 });
        await expect(residual.locator('summary')).toContainText('2 righe di esame non lette');
        await expect(residual.locator('dt')).toHaveText(['Riga non letta', 'Riga non letta']);
        await expect(residual.locator('dd')).toContainText(['Data referto: 10/01/2026 Creatinina 0,9 mg/dL 0,6 - 1,2', 'Troponina > 50 pg/mL 0 - 14 H']);
        await expect(document.locator('[data-kind="observation"] input[value="4.853"]')).toHaveCount(1);
        await residual.scrollIntoViewIfNeeded();
        await shot(page, 'riga-non-letta');
        await coveredShot(page, 'riga-non-letta', residual, 'Troponina');
    } finally { rmSync(root, { recursive: true, force: true }); }
});

test('doppio invio, risposta persa e file riallegato lasciano una visita e un allegato', async ({ page }) => {
    await bootstrapUnlockedSession(page, PIN);
    const patientId = await patient(page);
    const stored = (entity: string) => page.evaluate(async ({ entity, patientId }) => {
        const rows: unknown[] = await (await fetch(`/api/${entity}?patientId=${patientId}`)).json();
        return rows.length;
    }, { entity, patientId });
    const file = { name: 'referto-sintetico.txt', mimeType: 'text/plain', buffer: Buffer.from('Referto sintetico') };
    const form = page.getByRole('form', { name: 'Nuova voce clinica', exact: true });
    const editor = page.getByRole('textbox', { name: 'Resoconto clinico', exact: true });
    await openUnlockedDocument(page, `/patients/${patientId}/modules`);
    await startEntry(page);
    await editor.fill('Controllo sintetico.');
    await expect(page.getByTestId('local-draft-status')).toContainText('conservati cifrati');
    await form.locator('input[type="file"]').first().setInputFiles(file);
    await form.getByRole('button', { name: 'Rivedi', exact: true }).click();
    let writes = 0;
    await page.route(/\/api\/entries(?:\?|$)/u, async route => {
        if (route.request().method() === 'POST') { writes += 1; expect((await fetchInterceptedRequest(route)).ok()).toBe(true); }
        await route.abort();
    });
    await form.evaluate((node: HTMLFormElement) => { node.requestSubmit(); node.requestSubmit(); });
    await expect(form.getByRole('alert').filter({ hasText: 'Registrazione non confermata' })).toBeVisible();
    expect(writes).toBe(1);
    await page.unroute(/\/api\/entries(?:\?|$)/u);
    page.on('dialog', dialog => void dialog.accept());
    await page.reload();
    await unlockIfNeeded(page, PIN);
    if (!await form.isVisible()) await startEntry(page);
    await expect(editor).toContainText('Controllo sintetico.');
    await form.locator('input[type="file"]').first().setInputFiles(file);
    const review = form.getByRole('button', { name: 'Rivedi', exact: true });
    if (await review.isVisible()) await review.click();
    await form.getByRole('button', { name: 'Conferma e registra', exact: true }).click();
    await expect(form.getByRole('heading', { name: 'La voce è già in scheda, senza le ultime modifiche' })).toBeVisible();
    await expect(form).toContainText('un file con questo nome è già nella voce');
    expect([await stored('entries'), await stored('attachments')]).toEqual([1, 1]);
    await shot(page, 'file-riallegato');
});

test('se la bozza non si conserva, la schermata avvisa del possibile doppione', async ({ page }) => {
    await bootstrapUnlockedSession(page, PIN);
    const patientId = await patient(page);
    await openUnlockedDocument(page, `/patients/${patientId}/modules`);
    await startEntry(page);
    await page.evaluate(() => {
        const original = Storage.prototype.setItem;
        Storage.prototype.setItem = function (key: string, value: string) {
            if (key.startsWith('mediflow:entry-draft')) throw new DOMException('Synthetic quota', 'QuotaExceededError');
            original.call(this, key, value);
        };
    });
    await page.getByRole('textbox', { name: 'Resoconto clinico', exact: true }).fill('Controllo sintetico.');
    await expect(page.getByTestId('local-draft-status')).toHaveText('Bozza non conservata. Tieni aperta la pagina per non perdere il testo. Controlla le altre schede e lo spazio nel browser. Per evitare doppioni, rileggi il diario prima di registrare.');
    await page.getByTestId('local-draft-status').scrollIntoViewIfNeeded();
    await shot(page, 'bozza-non-conservata');
});
