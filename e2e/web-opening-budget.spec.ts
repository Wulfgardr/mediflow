import { randomUUID } from 'node:crypto';
import { expect, type Page } from '@playwright/test';
import { test } from './fixtures/isolated-runtime';
import { documentRequests } from './fixtures/trusted-web-request';
import { bootstrapUnlockedSession, openPatientSection, openUnlockedDocument } from './utils';
import { expectHeaderCommands, voiceServiceDeclared } from './patient-header-commands';

const pin = process.env.E2E_PIN || '1234';

async function createPatient(page: Page) {
    const marker = randomUUID().slice(0, 8);
    const response = await documentRequests(page).post('/api/patients', {
        data: { firstName: 'Scheda' + marker, lastName: 'Sintetica', taxCode: 'SYNTHETIC-' + marker },
    });
    expect(response.status()).toBe(201);
    const { id } = await response.json();
    return { id: String(id), name: 'Scheda' + marker };
}

test('the sheet keeps its overview, commands, keyboard focus and current notes', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 960 });
    await bootstrapUnlockedSession(page, pin);
    const patient = await createPatient(page);
    await openUnlockedDocument(page, '/?area=incarico', pin);
    await page.locator('#ricerca-pazienti').fill(patient.name);
    await page.getByRole('link', { name: 'Apri scheda paziente', exact: true }).click();
    const header = page.getByTestId('lume-scheda-header');
    await expect(header.getByRole('heading', { level: 1 })).toContainText(patient.name);
    await expect(page.locator('#quadro')).toBeVisible();
    await expectHeaderCommands(header, voiceServiceDeclared());
    await expect(page.getByRole('navigation', { name: 'Cartelle aperte' }).getByRole('link', { name: new RegExp(patient.name) })).toBeVisible();

    const note = 'Nota sintetica registrata dalla scheda';
    const create = header.getByRole('link', { name: 'Nuova voce', exact: true });
    await create.focus();
    await create.press('Enter');
    const editor = page.getByRole('textbox', { name: 'Resoconto clinico', exact: true });
    await expect(page.getByRole('combobox', { name: 'Tipo di voce' })).toBeFocused();
    await editor.fill(note);
    await page.getByRole('button', { name: 'Rivedi', exact: true }).click();
    await page.getByRole('button', { name: 'Conferma e registra', exact: true }).click();
    await expect(page.getByLabel('Esito della registrazione')).toContainText('Registrata alle');
    await page.getByRole('link', { name: 'Chiudi la voce', exact: true }).click();
    await openPatientSection(page, 'diario');
    await expect(page.locator('#diario').getByText(note, { exact: true })).toBeVisible();
});

type ReadGate = { aborted: () => boolean; held: boolean; delivered: boolean; release: () => void };
declare global { interface Window { heldRecordRead?: ReadGate } }

for (const { retirement, section } of [
    { retirement: 'lock', section: null },
    { retirement: 'archive', section: null },
    { retirement: 'archive', section: 'documenti' },
] as const) {
    test(`an earlier ${section ?? 'record'} response is discarded after ${retirement}`, async ({ page }) => {
        await page.setViewportSize({ width: 1440, height: 960 });
        await bootstrapUnlockedSession(page, pin);
        const patient = await createPatient(page);
        await openUnlockedDocument(page, '/?area=incarico', pin);
        const openSheet = async () => {
            await page.locator('#ricerca-pazienti').fill(patient.name);
            await page.getByRole('link', { name: 'Apri scheda paziente', exact: true }).click();
        };
        if (section) {
            await openSheet();
            await expect(page.getByTestId('lume-scheda-header')).toContainText(patient.name);
            await page.waitForLoadState('networkidle');
        }
        await page.evaluate(path => {
            const fetchOriginal = window.fetch.bind(window);
            let release!: () => void;
            const wait = new Promise<void>(resolve => { release = resolve; });
            const state: ReadGate = { held: false, delivered: false, aborted: () => false, release };
            window.heldRecordRead = state;
            window.fetch = async (input, init) => {
                const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, location.href);
                const response = await fetchOriginal(input, init);
                if (url.pathname !== path || (init?.method ?? 'GET') !== 'GET') return response;
                const body = await response.text();
                state.aborted = () => Boolean(init?.signal?.aborted);
                state.held = true;
                await wait;
                state.delivered = true;
                return new Response(body, { status: response.status, headers: { 'Content-Type': 'application/json' } });
            };
        }, section ? '/api/attachments' : '/api/patients/' + patient.id);
        if (section) await openPatientSection(page, section);
        else await openSheet();
        await page.waitForFunction(() => window.heldRecordRead?.held, undefined, { timeout: 8000 });
        if (retirement === 'lock') {
            const response = page.waitForResponse(res => new URL(res.url()).pathname === '/api/auth/lock' && res.ok());
            await page.getByRole('button', { name: 'Blocca', exact: true }).click();
            expect(await (await response).json()).toMatchObject({ state: 'server_invalidation_confirmed' });
        } else {
            await page.evaluate(() => window.dispatchEvent(new Event('mediflow:archive-replaced')));
        }
        await expect(page.getByRole('heading', { name: 'Sblocca MediFlow', exact: true })).toBeVisible();
        expect(await page.evaluate(() => window.heldRecordRead?.aborted())).toBe(true);
        await page.evaluate(() => window.heldRecordRead?.release());
        await page.waitForFunction(() => window.heldRecordRead?.delivered);
        await expect(page.getByTestId('lume-scheda-header')).toHaveCount(0);
        await expect(page.getByRole('navigation', { name: 'Cartelle aperte' })).toHaveCount(0);
    });
}
