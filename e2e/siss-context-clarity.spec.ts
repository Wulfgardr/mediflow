import { expect, test } from '@playwright/test';
import { SISS_ACTION_URLS } from '../lib/siss-urls';
import { bootstrapUnlockedSession, openPatientSection, openUnlockedDocument, unlockIfNeeded } from './utils';
import { fetchInterceptedRequest } from './fixtures/trusted-web-request';
import { sealDiaryEntry } from './fixtures/sealed-diary-entry';

test('SISS: comandi esterni, stati leggibili, diario e disclosure', async ({ page, baseURL }) => {
    if (process.env.MF085_SYNTHETIC_E2E !== '1' || !process.env.MEDIFLOW_DATA_DIR || !baseURL || !['127.0.0.1', 'localhost'].includes(new URL(baseURL).hostname) || new URL(baseURL).port === '3000') throw new Error('Archivio e runtime sintetici isolati richiesti');
    test.setTimeout(120_000);
    let mode = 'blocked';
    await page.route('**/api/fse/validate-patient?*', route => mode === 'unavailable' ? route.fulfill({ status: 503, json: { error: 'Controllo sintetico indisponibile' } }) : route.fulfill({ json: {
        hasErrors: mode === 'blocked', hasWarnings: mode === 'warning',
        therapyMedication: { total: 0, ok: 0, withErrors: 0, withWarnings: 0, errorCount: 0, warningCount: 0, items: [] }, observationVitals: { total: 0, ok: 0, withErrors: 0, withWarnings: 0, errorCount: 0, warningCount: 0, items: [] },
    } }));
    await bootstrapUnlockedSession(page, process.env.E2E_PIN || '1234');
    const patientId = await page.evaluate(async () => {
        const response = await fetch('/api/patients', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ firstName: 'Contesto', lastName: 'Sintetico', taxCode: `HC10${crypto.randomUUID().replaceAll('-', '').slice(0, 12).toUpperCase()}`, birthDate: '1980-01-01T00:00:00Z', diagnoses: [] }) });
        if (!response.ok) throw new Error(`Creazione paziente sintetico: ${response.status}`);
        return (await response.json()).id as string;
    });
    await openUnlockedDocument(page, `/patients/${patientId}/modules`);
    await openPatientSection(page, 'siss');
    const pane = page.locator('#siss');
    await expect(pane.getByRole('button', { name: 'Controllo FSE locale', exact: true })).toHaveAttribute('aria-expanded', 'true');
    await expect(pane.getByRole('heading', { name: /^SISS e FSE/i }).getByText(/0 passaggi/)).toHaveCount(0);
    for (const name of ['Prescrizione', 'Consultazione e territorio', 'Certificati e segnalazioni', 'Dati pronti da copiare nel portale']) {
        await expect(pane.getByRole('heading', { name, exact: true })).toBeVisible();
    }
    const privacy = page.getByTestId('privacy-mode-header-toggle').first();
    const wasPrivate = await privacy.getAttribute('aria-pressed') === 'true';
    if (!wasPrivate) await privacy.click();
    const masked = pane.locator('dd [data-privacy-masked="true"]').filter({ hasText: /^Dato nascostoHC10/ });
    await expect(masked).toHaveCSS('filter', /blur/);
    if (!wasPrivate) await privacy.click();
    for (const width of [390, 768, 1440]) {
        await page.setViewportSize({ width, height: 960 });
        for (const label of ['Prescrittivo Regionale (PRREG)', 'Protesic@-RL', 'Fascicolo Sanitario (FSE)', 'SGDT Territorio', 'Vaccinazioni (ARVAX)', 'Certificati di malattia (INPS)', 'Anagrafe cittadino (NICCE)', 'Menu SISS']) {
            const command = pane.getByRole('button', { name: `Apri ${label}, fuori da MediFlow`, exact: true });
            await expect(command).toBeEnabled();
            await expect(command.locator('svg')).toHaveCount(1);
            await expect(command.locator('svg.lucide-external-link')).toHaveCount(1);
            await expect(command.locator('span').first()).toHaveCSS('text-align', 'left');
        }
        await expect(pane.getByText('Le operazioni si svolgono nei portali regionali.', { exact: true })).toHaveCount(0);
        const exports = pane.getByRole('region', { name: 'Esportazione locale', exact: true });
        const portals = pane.getByRole('region', { name: 'Passaggio al portale regionale', exact: true });
        await expect(exports.getByText('Esportazione locale in formato FHIR R4. Il file non viene inviato al FSE.', { exact: true })).toBeVisible();
        await expect(portals.getByText('L’atto regionale si svolge nel portale ufficiale.', { exact: true })).toBeVisible();
        await expect(pane.getByText('L’atto regionale si svolge nel portale ufficiale.', { exact: true })).toHaveCount(1);
        await expect(portals.getByText('Codice fiscale disponibile da copiare.', { exact: true })).toBeVisible();
        const warning = exports.getByRole('alert').filter({ hasText: 'Dati da correggere per l’esportazione FSE.' });
        await expect(pane.getByText(/Puoi aprire i portali/)).toHaveCount(0);
        await expect(warning).toBeVisible();
        const order = await pane.evaluate(element => {
            const exportSection = element.querySelector('[aria-label="Esportazione locale"]')!;
            const portalSection = element.querySelector('[aria-label="Passaggio al portale regionale"]')!;
            const before = (a: Element, b: Element) => Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
            const alert = exportSection.querySelector('[role="alert"]')!;
            const exportButton = exportSection.querySelector('button')!;
            const copy = [...portalSection.querySelectorAll('p')];
            const act = copy.find(p => p.textContent === 'L’atto regionale si svolge nel portale ufficiale.')!;
            const taxCode = copy.find(p => p.textContent === 'Codice fiscale disponibile da copiare.')!;
            return [before(alert, exportButton), before(exportSection, portalSection), before(act, taxCode), before(taxCode, portalSection.querySelector('button')!)];
        });
        expect(order).toEqual([true, true, true, true]);
        await expect(pane.getByText('Codice fiscale disponibile da copiare.', { exact: true })).toBeVisible();
        const requirements = pane.getByRole('button', { name: 'Controllo FSE locale', exact: true });
        if (await requirements.getAttribute('aria-expanded') === 'true') await requirements.click();
        await expect(warning).toBeVisible();
        const disclosure = pane.getByRole('button', { name: 'Altri servizi del Menu SISS', exact: true });
        await expect(disclosure.locator('svg')).toHaveCount(1);
        const content = page.locator(`[id="${await disclosure.getAttribute('aria-controls')}"]`);
        await expect(disclosure).toHaveAttribute('aria-expanded', 'false');
        await expect(content).toBeHidden();
        const closed = await disclosure.locator('svg').evaluate(el => getComputedStyle(el).transform);
        await disclosure.click();
        await expect(disclosure).toHaveAttribute('aria-expanded', 'true');
        await expect(content).toBeVisible();
        await expect.poll(() => disclosure.locator('svg').evaluate(el => getComputedStyle(el).transform)).not.toBe(closed);
        await expect(content.getByRole('link')).toHaveCount(6);
        await disclosure.click();
        await expect(content).toBeHidden();
    }
    const requirements = pane.getByRole('button', { name: 'Controllo FSE locale', exact: true });
    await requirements.click();
    for (const state of ['warning', 'clean', 'unavailable']) {
        mode = state;
        await pane.getByRole('button', { name: 'Aggiorna controllo FSE locale', exact: true }).click();
        await expect(pane.getByRole('region', { name: 'Esportazione locale', exact: true }).getByText(state === 'unavailable' ? 'Controllo dei dati per l’esportazione FSE non disponibile.' : state === 'warning' ? 'Dati da verificare per l’esportazione FSE.' : 'Dati pronti per l’esportazione FSE.', { exact: true })).toBeVisible();
    }
    await page.evaluate(async patientId => {
        const now = new Date().toISOString();
        const response = await fetch('/api/siss-handoffs', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: crypto.randomUUID(), patientId, action: 'registry.lookup', moduleLabel: 'Anagrafe', reason: 'Verifica sintetica HC10', startedAt: now, outcome: 'started', createdAt: now, updatedAt: now }) });
        if (!response.ok) throw new Error(`Diario sintetico: ${response.status}`);
    }, patientId);
    await page.reload();
    await unlockIfNeeded(page, process.env.E2E_PIN || '1234');
    await openPatientSection(page, 'siss');
    await expect(pane.getByText('1 passaggio registrato', { exact: true })).toBeVisible();
});

async function readinessPatient(page: import('@playwright/test').Page, scale: boolean) {
    await bootstrapUnlockedSession(page, process.env.E2E_PIN || '1234');
    const id = await page.evaluate(async () => {
        const patient = await fetch('/api/patients', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ firstName: 'Esportazione', lastName: 'Sintetica', taxCode: `HC10${crypto.randomUUID().replaceAll('-', '').slice(0, 12).toUpperCase()}`, birthDate: '1980-01-01T00:00:00Z', diagnoses: [] }) });
        if (!patient.ok) throw new Error(`Paziente sintetico: ${patient.status}`);
        return (await patient.json()).id as string;
    });
    if (scale) {
        const scaleEntry = await sealDiaryEntry(page, { id: crypto.randomUUID(), patientId: id, date: '2026-10-29T10:00:00Z', type: 'scale', title: 'Scala sintetica', content: 'Valutazione inventata', metadata: { title: 'Scala sintetica', score: 1.5 } });
        await page.evaluate(async body => {
            const entry = await fetch('/api/entries', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
            if (!entry.ok) throw new Error(`Scala sintetica: ${entry.status}`);
        }, scaleEntry);
    }
    return page.evaluate(async id => {
        const validation = await fetch(`/api/fse/validate-patient?patientId=${id}`);
        if (!validation.ok) throw new Error(`Validazione reale: ${validation.status}`);
        const value = await validation.json();
        if (value.hasErrors || value.hasWarnings) throw new Error('La fixture richiede terapie e parametri senza rilievi');
        return id;
    }, id);
}

for (const first of ['validation', 'bundle'] as const) {
    test(`SISS: controlli completi, ${first} termina prima della scala bloccante`, async ({ page, baseURL }) => {
        test.setTimeout(120_000);
        if (process.env.MF085_SYNTHETIC_E2E !== '1' || !process.env.MEDIFLOW_DATA_DIR || !baseURL || new URL(baseURL).port === '3000') throw new Error('Runtime sintetico isolato richiesto');
        const id = await readinessPatient(page, true);
        let release!: () => void, observed!: () => void;
        const gate = new Promise<void>(resolve => { release = resolve; });
        const completed = new Promise<void>(resolve => { observed = resolve; });
        await page.route(/\/api\/(entries(?:\?|$)|fse\/validate-patient\?)/, async route => {
            const validation = new URL(route.request().url()).pathname.includes('validate-patient');
            if ((first === 'validation') !== validation) await gate;
            const response = await fetchInterceptedRequest(route);
            await route.fulfill({ response });
            if ((first === 'validation') === validation) observed();
        });
        try {
            await openUnlockedDocument(page, `/patients/${id}/modules`); await openPatientSection(page, 'siss');
            await completed;
            const exports = page.locator('#siss').getByRole('region', { name: 'Esportazione locale', exact: true });
            await expect(exports.getByText('Controllo dei dati per l’esportazione FSE in corso.', { exact: true })).toBeVisible();
            await expect(exports.getByText('Dati pronti per l’esportazione FSE.', { exact: true })).toHaveCount(0);
            release();
            const blocked = exports.getByRole('alert').filter({ hasText: 'Dati da correggere per l’esportazione FSE.' });
            await expect(blocked).toBeVisible();
            await expect(blocked).toHaveClass(/mf-alert-critical/);
            await expect(exports.getByText('Dati pronti per l’esportazione FSE.', { exact: true })).toHaveCount(0);
        } finally { release(); }
    });
}

for (const failure of ['http', 'network'] as const) {
    test(`SISS: errore ${failure} è un avviso e non consente il download`, async ({ page, baseURL }) => {
        test.setTimeout(120_000);
        if (process.env.MF085_SYNTHETIC_E2E !== '1' || !process.env.MEDIFLOW_DATA_DIR || !baseURL || new URL(baseURL).port === '3000') throw new Error('Runtime sintetico isolato richiesto');
        const id = await readinessPatient(page, false);
        await page.route('**/api/fse/validate-patient?*', route => failure === 'http' ? route.fulfill({ status: 503, json: { error: 'Controllo sintetico indisponibile' } }) : route.abort('failed'));
        await openUnlockedDocument(page, `/patients/${id}/modules`); await openPatientSection(page, 'siss');
        const pane = page.locator('#siss');
        const exports = pane.getByRole('region', { name: 'Esportazione locale', exact: true });
        const alert = exports.getByRole('alert').filter({ hasText: 'Controllo dei dati per l’esportazione FSE non disponibile.' });
        await expect(alert).toBeVisible(); await expect(alert).toHaveClass(/mf-alert-critical/);
        const requirements = pane.getByRole('button', { name: 'Controllo FSE locale', exact: true });
        if (await requirements.getAttribute('aria-expanded') === 'true') await requirements.click();
        await expect(alert).toBeVisible();
        if (failure === 'http' && process.env.SISS_READINESS_SCREENSHOTS) {
            const { mkdir } = await import('node:fs/promises');
            await mkdir(process.env.SISS_READINESS_SCREENSHOTS, { recursive: true });
            for (const theme of ['giorno', 'grafite']) for (const width of [390, 768, 1440]) {
                await page.setViewportSize({ width, height: 960 });
                await page.evaluate(theme => { document.documentElement.classList.toggle('dark', theme === 'grafite'); document.documentElement.classList.toggle('light', theme === 'giorno'); }, theme);
                await exports.scrollIntoViewIfNeeded();
                await page.screenshot({ path: `${process.env.SISS_READINESS_SCREENSHOTS}/errore-${theme}-${width}.png`, animations: 'disabled' });
            }
        }
        await page.evaluate(() => {
            const state = window as Window & { __hc10ExportUrls?: number };
            state.__hc10ExportUrls = 0;
            const original = URL.createObjectURL;
            URL.createObjectURL = value => { state.__hc10ExportUrls = (state.__hc10ExportUrls ?? 0) + 1; return original(value); };
        });
        let downloads = 0;
        page.on('download', () => downloads++);
        await exports.getByRole('button', { name: 'Esporta FHIR', exact: true }).click();
        await page.getByRole('dialog', { name: 'Esporta FHIR con controllo FSE', exact: true }).getByRole('button', { name: 'Scarica FHIR JSON', exact: true }).click();
        await expect(page.getByRole('dialog', { name: 'Esporta FHIR con controllo FSE', exact: true })).toBeHidden();
        expect(await page.evaluate(() => (window as Window & { __hc10ExportUrls?: number }).__hc10ExportUrls)).toBe(0);
        expect(downloads).toBe(0);
        await expect(page.getByText("Errore durante l'esportazione.", { exact: true })).toBeVisible();
    });
}

test('SISS: lancio diretto da Prescrivi, Ctrl+K e strisce in sezione con diario e senza CF nel toast', async ({ page, baseURL }) => {
    if (process.env.MF085_SYNTHETIC_E2E !== '1' || !process.env.MEDIFLOW_DATA_DIR || !baseURL || !['127.0.0.1', 'localhost'].includes(new URL(baseURL).hostname) || new URL(baseURL).port === '3000') throw new Error('Archivio e runtime sintetici isolati richiesti');
    await page.addInitScript(() => {
        const opened: string[] = [];
        Reflect.set(window, '__sissMenuOpened', opened);
        Reflect.set(window, 'open', () => {
            const location = { set href(value: string) { opened.push(value); }, get href() { return opened.at(-1) ?? ''; } };
            return { opener: window, location, blur() {}, focus() {}, close() {} };
        });
    });
    await bootstrapUnlockedSession(page, process.env.E2E_PIN || '1234');
    const { patientId, taxCode } = await page.evaluate(async () => {
        const cf = `HC10${crypto.randomUUID().replaceAll('-', '').slice(0, 12).toUpperCase()}`;
        const response = await fetch('/api/patients', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ firstName: 'Menu', lastName: 'Sintetico', taxCode: cf, birthDate: '1985-12-10T00:00:00Z', diagnoses: [] }) });
        if (!response.ok) throw new Error(`Creazione paziente sintetico: ${response.status}`);
        const created = await response.json();
        return { patientId: String(created.id), taxCode: cf };
    });
    await openUnlockedDocument(page, `/patients/${patientId}/modules`);

    await page.getByTestId('lume-scheda-header').getByRole('button', { name: 'Prescrivi', exact: true }).click();
    const menu = page.getByRole('menu', { name: 'Prescrivi', exact: true });
    await expect(menu.getByRole('menuitem', { name: 'Farmaci e prestazioni · PRREG', exact: true })).toBeVisible();
    await expect(menu.getByRole('menuitem', { name: 'Ausili e ossigeno · Protesic@-RL', exact: true })).toBeVisible();
    await expect(menu.getByRole('menuitem', { name: 'Tutti i servizi SISS e dati da copiare', exact: true })).toHaveAttribute('href', '#siss');
    await expect(menu.getByRole('menuitem', { name: 'Prescrizione di una prestazione', exact: true })).toHaveAttribute('href', '#prestazioni');
    await menu.getByRole('menuitem', { name: 'Farmaci e prestazioni · PRREG', exact: true }).click();
    const prregToast = page.locator('[role="status"], [role="alert"]').filter({ hasText: 'PRREG aperto in una nuova scheda' }).first();
    await expect(prregToast).toBeVisible();
    await expect(prregToast).not.toContainText(taxCode);

    await page.keyboard.press('ControlOrMeta+KeyK');
    const commandSearch = page.getByRole('combobox', { name: 'Cerca un comando', exact: true });
    await commandSearch.fill('Protesic@-RL');
    const prostheticOption = page.getByRole('dialog', { name: 'Comandi MediFlow', exact: true }).getByRole('option', { name: /Ausili e ossigeno · Protesic@-RL/ });
    await expect(prostheticOption).toHaveCount(1);
    await commandSearch.press('Enter');
    await expect(page.getByText('Protesic@-RL aperto in una nuova scheda', { exact: true })).toBeVisible();

    await expect.poll(() => page.evaluate(() => Reflect.get(window, '__sissMenuOpened'))).toEqual([
        SISS_ACTION_URLS['prescription.create'],
        SISS_ACTION_URLS['prosthetics.open'],
    ]);
    await expect.poll(async () => {
        const rows = await page.evaluate(async id => {
            const body: unknown = await (await fetch(`/api/siss-handoffs?patientId=${id}`)).json();
            return Array.isArray(body) ? body.map(row => (row && typeof row === 'object' && 'action' in row ? String(row.action) : '')).sort() : [];
        }, patientId);
        return rows;
    }).toEqual(['prescription.create', 'prosthetics.open']);

    await openPatientSection(page, 'terapie');
    await expect(page.locator('#terapie').getByRole('button', { name: 'Apri PRREG (CF copiato)', exact: true })).toBeEnabled();
    await openPatientSection(page, 'prestazioni');
    await expect(page.locator('#prestazioni').getByRole('button', { name: 'Prescrivi su PRREG (CF copiato)', exact: true })).toBeEnabled();
    await openPatientSection(page, 'protesica');
    await expect(page.locator('#protesica').getByRole('button', { name: 'Prescrivi su Protesic@-RL (CF copiato)', exact: true })).toBeEnabled();
});
