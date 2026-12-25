import { expect, test, type Page } from '@playwright/test';
import { ageInYears } from '../lib/calendar-format';
import { mkdir } from 'node:fs/promises';
import { bootstrapUnlockedSession, openPatientSection, assertNoHorizontalOverflow, openUnlockedDocument, unlockIfNeeded } from './utils';
import { documentRequests, fetchInterceptedRequest } from './fixtures/trusted-web-request';

test.beforeEach(({ baseURL }) => {
  if (process.env.MF085_SYNTHETIC_E2E !== '1' || !process.env.MEDIFLOW_DATA_DIR || !baseURL || new URL(baseURL).hostname !== '127.0.0.1' || new URL(baseURL).port === '3000') throw new Error('Owned synthetic archive and non-3000 loopback required');
});

type Fixture = { patientId: string; therapyId: string; secondId: string };
const birthDate = '1972-04-12T00:00:00.000Z';
const patientLabel = (now: Date) => `Sintetica Ada, ${ageInYears(now, new Date(birthDate))} anni`;
const threshold = (page: Page) => page.getByRole('region', { name: 'Cambio di stato della terapia', exact: true });
const row = (page: Page, secondary = false) => page.locator('#terapie').getByRole('row').filter({ has: page.getByText(secondary ? 'Farmaco sintetico secondario' : 'Ramipril sintetico 5 mg', { exact: true }) });
const paragraph = (page: Page, text: string) => threshold(page).locator('p').filter({ hasText: new RegExp(`^${text}$`) });
const confirm = (page: Page) => threshold(page).getByRole('button', { name: /^(Sospendi|Concludi|Riattiva) (Ramipril sintetico 5 mg|Farmaco sintetico secondario)$/ });

async function action(page: Page, name: string, secondary = false) {
    const target = row(page, secondary);
    const direct = target.getByRole('button', { name, exact: true });
    if (await direct.count()) return direct;
    const trigger = target.getByRole('button', { name: /^Altre azioni/ });
    if (await trigger.getAttribute('aria-expanded') !== 'true') await trigger.click();
    return target.getByRole('menuitem', { name, exact: true });
}

async function expectConfirmation(page: Page, question: string, fromStatus = 'attiva') {
    const region = threshold(page);
    const title = region.getByRole('heading', { name: question, exact: true, level: 3 });
    await expect(title).toBeVisible();
    const verb = question.startsWith('Sospendere') ? 'Sospendi' : question.startsWith('Concludere') ? 'Concludi' : 'Riattiva';
    await expect(confirm(page)).toHaveText(`${verb} Ramipril sintetico 5 mg`);
    await expect(region).toContainText(`Stato: ${fromStatus} → ${verb === 'Sospendi' ? 'sospesa' : verb === 'Concludi' ? 'conclusa' : 'attiva'}.`);
    await expect(region).toContainText(new Date().toLocaleDateString('it-IT', { day: '2-digit', month: '2-digit', year: 'numeric' }));
    await expect(title).toHaveClass(/\btype-threshold\b/);
    await expect(title).toHaveCSS('font-size', '15px');
    await expect(title).toHaveCSS('font-weight', '600');
    await expect(paragraph(page, patientLabel(new Date()))).toHaveClass('type-body');
    await expect(region.getByText('Conferma il cambio di stato', { exact: true })).toHaveCount(0);
    await expect(region.locator('.lume-point')).toHaveCount(0);
}

async function expectUncertainOutcome(page: Page, legacy = false) {
    const region = threshold(page);
    const title = region.getByRole('heading', { name: 'Esito da verificare', exact: true, level: 3 });
    await expect(title).toBeVisible();
    await expect(title).toHaveClass(/\btype-threshold\b/);
    expect((await region.innerText()).match(/Esito da verificare/g)).toHaveLength(1);
    await expect(title.locator('[aria-hidden="true"]')).toHaveText('▲');
    const warningColor = await title.evaluate(element => {
        const probe = document.createElement('span');
        probe.style.color = 'var(--lume-signal-warning)';
        element.append(probe);
        const color = getComputedStyle(probe).color;
        probe.remove();
        return color;
    });
    await expect(title).toHaveCSS('color', warningColor);
    await expect(region.locator('.lume-point')).toHaveCount(0);
    await expect(region.getByText(legacy ? 'La registrazione può essere ancora in corso. Il nuovo invio resta bloccato finché la rilettura non ne chiarisce l’esito.' : 'La registrazione può essere ancora in corso. Il nuovo invio resta bloccato. Leggi la ricevuta oppure ritira esplicitamente la richiesta.', { exact: true })).toBeVisible();
    await expect(paragraph(page, 'Ramipril sintetico 5 mg · 1 cp al mattino')).toBeVisible();
    await expect(paragraph(page, patientLabel(new Date()))).toBeVisible();
}

async function fixture(page: Page): Promise<Fixture> {
    await bootstrapUnlockedSession(page, process.env.E2E_PIN || '1234');
    return page.evaluate(async (birthDate) => {
        const marker = crypto.randomUUID();
        for (const key of ['aiPatientInsightKillSwitch', 'aiSmartImportKillSwitch', 'aiDocumentSynthesisKillSwitch']) {
            const response = await fetch('/api/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ key, value: 'disabled' }) });
            if (!response.ok) throw new Error('Synthetic setting failed');
        }
        const response = await fetch('/api/patients', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ firstName: 'Ada', lastName: 'Sintetica', taxCode: `SYN${marker}`, birthDate }) });
        if (!response.ok) throw new Error('Synthetic patient failed');
        const { id: patientId } = await response.json();
        const therapyId = `therapy-${marker}`;
        const secondId = `second-${marker}`;
        for (const [id, drugName] of [[therapyId, 'Ramipril sintetico 5 mg'], [secondId, 'Farmaco sintetico secondario']]) {
            const added = await fetch('/api/therapies', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id, patientId, drugName, dosage: '1 cp al mattino', status: 'active', startDate: '2026-10-01T08:00:00.000Z' }) });
            if (!added.ok) throw new Error('Synthetic therapy failed');
        }
        return { patientId, therapyId, secondId };
    }, birthDate);
}
async function open(page: Page, data: Fixture) {
    await openUnlockedDocument(page, `/patients/${data.patientId}/modules`);
    await openPatientSection(page, 'terapie');
    await expect(row(page)).toBeVisible();
}
const executeRoute = '**/api/therapy-status-commands/*/execute';
function network(page: Page) {
    const writes: Array<{ id: string; body: { version: number; status: string } }> = [];
    const commands: Array<{ commandId: string; protocol: string; archiveGeneration: string; patientId: string; therapyId: string; expectedVersion: number; target: string }> = [];
    const events: string[] = [];
    page.on('request', request => {
        const path = new URL(request.url()).pathname;
        if (request.method() === 'POST' && /^\/api\/therapy-status-commands\/[^/]+\/execute$/.test(path)) {
            const command = request.postDataJSON(); commands.push(command);
            writes.push({ id: command.therapyId, body: { version: command.expectedVersion, status: command.target } }); events.push('EXECUTE');
        }
        if (request.method() === 'GET' && path === '/api/therapies') events.push('GET');
    });
    return { writes, commands, events };
}
async function stored(page: Page, data: Fixture) {
    const response = await documentRequests(page).get(`/api/therapies?patientId=${data.patientId}`);
    expect(response.status()).toBe(200);
    return (await response.json() as Array<{ id: string; version: number; status: string }>).find(item => item.id === data.therapyId);
}

test('patient age advances only on the birthday', () => {
    const birthday = new Date(birthDate);
    const dayBefore = new Date(birthday.getTime());
    dayBefore.setFullYear(dayBefore.getFullYear() + 55);
    dayBefore.setDate(dayBefore.getDate() - 1);
    const onBirthday = new Date(birthday.getTime());
    onBirthday.setFullYear(onBirthday.getFullYear() + 55);
    expect(patientLabel(dayBefore)).toBe('Sintetica Ada, 54 anni');
    expect(patientLabel(onBirthday)).toBe('Sintetica Ada, 55 anni');
});

test('first gesture then return to record issues zero writes', async ({ page }) => {
    const data = await fixture(page);
    await open(page, data);
    const { writes } = network(page);
    await (await action(page, 'Sospendi')).click();
    await expectConfirmation(page, 'Sospendere Ramipril sintetico 5 mg, 1 cp al mattino?');
    await threshold(page).getByRole('button', { name: 'Torna alla scheda', exact: true }).click();
    await expect(threshold(page)).toHaveCount(0);
    const current = await stored(page, data);
    expect(writes).toEqual([]);
    expect(current).toMatchObject({ version: 1, status: 'active' });
});

test('second gesture writes once with the shown patient and version; registered waits for readback', async ({ page }) => {
    const data = await fixture(page);
    await open(page, data);
    const { writes, events } = network(page);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let entered = false;
    await page.route('**/api/therapies?*', async route => {
        if (!writes.length) return route.continue();
        const response = await fetchInterceptedRequest(route);
        entered = true;
        await gate;
        await route.fulfill({ response });
    });
    try {
        await (await action(page, 'Sospendi')).click();
        expect(writes).toHaveLength(0);
        await confirm(page).click();
        await expect.poll(() => entered).toBe(true);
        await expect(threshold(page)).toContainText('Rilettura in corso');
        await expect(threshold(page).getByText('Registrata', { exact: true })).toHaveCount(0);
        expect(writes).toEqual([{ id: data.therapyId, body: expect.objectContaining({ version: 1, status: 'suspended' }) }]);
        release();
        await expect(threshold(page).getByText('Registrata', { exact: true })).toBeVisible();
        expect(events.indexOf('GET')).toBeGreaterThan(events.indexOf('EXECUTE'));
        expect(await stored(page, data)).toMatchObject({ version: 2, status: 'suspended' });
        expect(writes).toHaveLength(1);
    } finally { release(); }
});

test('409 requires readback and a new first gesture and confirmation', async ({ page }) => {
    const data = await fixture(page);
    await open(page, data);
    await (await action(page, 'Sospendi')).click();
    const concurrent = await page.evaluate(async id => {
        const response = await fetch(`/api/therapies/${id}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ version: 1, dosage: '2 cp alla sera' }) });
        return response.status;
    }, data.therapyId);
    expect(concurrent).toBe(200);
    const { writes } = network(page);
    const rejected = page.waitForResponse(response => response.request().method() === 'POST' && /therapy-status-commands\/[^/]+\/execute$/.test(new URL(response.url()).pathname));
    await confirm(page).click();
    const terminal = await rejected; expect(terminal.status()).toBe(200);
    expect((await terminal.json()).receipt).toMatchObject({ outcome: 'rejected', reason: 'version_conflict' });
    await expect(threshold(page)).toContainText('La richiesta è stata rifiutata per una modifica concorrente. Nessun effetto da questo comando.');
    await expect(confirm(page)).toHaveCount(0);

    await expect(threshold(page)).toContainText('Stato attuale: Attiva');
    await expect(threshold(page)).toContainText('2 cp alla sera');
    await expect(confirm(page)).toHaveCount(0);
    expect(writes).toHaveLength(1);
    await threshold(page).getByRole('button', { name: 'Torna alla scheda', exact: true }).click();
    await expect(row(page)).toContainText('2 cp alla sera');
    await (await action(page, 'Sospendi')).click();
    await expect(threshold(page)).toContainText('Sospendere Ramipril sintetico 5 mg, 2 cp alla sera?');
    expect(writes).toHaveLength(1);
    await confirm(page).click();
    await expect(threshold(page).getByText('Registrata', { exact: true })).toBeVisible();
    expect(writes.map(write => write.body.version)).toEqual([1, 2]);
    expect(await stored(page, data)).toMatchObject({ version: 3, status: 'suspended' });
});

for (const applied of [true, false]) {
    test(`lost response blocks resend until readback; committed=${applied}`, async ({ page }) => {
        const data = await fixture(page);
        await open(page, data);
        const { writes } = network(page);
        if (applied) {
            await page.evaluate(() => {
                const authenticatedFetch = window.fetch;
                window.fetch = async (input, init) => {
                    const url = new URL(input instanceof Request ? input.url : input, window.location.href);
                    if (!/^\/api\/therapy-status-commands\/[^/]+\/execute$/u.test(url.pathname)
                        || (init?.method ?? (input instanceof Request ? input.method : 'GET')) !== 'POST') {
                        return authenticatedFetch(input, init);
                    }
                    window.fetch = authenticatedFetch;
                    await authenticatedFetch(input, init);
                    throw new TypeError('Synthetic missing response');
                };
            });
        } else {
            await page.route(executeRoute, route => route.request().method() === 'POST' ? route.abort('failed') : route.continue());
        }
        await (await action(page, 'Sospendi')).click();
        await confirm(page).click();
        await expectUncertainOutcome(page);
        await expect(confirm(page)).toHaveCount(0);
        await expect((await action(page, 'Sospendi'))).toBeDisabled();
        if (await page.getByRole('menu').isVisible()) await page.keyboard.press('Escape');
        await expect(page.getByRole('menu')).toHaveCount(0);
        await expect((await action(page, 'Concludi', true))).toBeDisabled();
        // Il menu delle azioni aperto per il controllo sopra copre la soglia: lo chiude come farebbe il medico.
        await page.keyboard.press('Escape');
        await expect(page.getByRole('menu')).toHaveCount(0);
        await threshold(page).getByRole('button', { name: 'Rileggi e verifica', exact: true }).click();
        if (applied) await expect(threshold(page).getByText('Registrata', { exact: true })).toBeVisible();
        else {
            await expectUncertainOutcome(page);
            await expect((await action(page, 'Sospendi'))).toBeDisabled();
        }
        if (!applied) await expect(threshold(page).getByText('Registrata', { exact: true })).toHaveCount(0);
        await expect(confirm(page)).toHaveCount(0);
        expect(writes).toHaveLength(1);
        expect(await stored(page, data)).toMatchObject({ version: applied ? 2 : 1, status: applied ? 'suspended' : 'active' });
    });
}

test('another therapy replaces confirmation; leaving the record retires the prompt', async ({ page }) => {
    const data = await fixture(page);
    const other = await fixture(page);
    await open(page, data);
    const { writes } = network(page);
    await (await action(page, 'Sospendi')).click();
    await (await action(page, 'Concludi', true)).click();
    await expect(threshold(page)).toContainText('Concludere Farmaco sintetico secondario');
    await confirm(page).click();
    await expect(threshold(page).getByText('Registrata', { exact: true })).toBeVisible();
    expect(writes.map(write => write.id)).toEqual([data.secondId]);
    await (await action(page, 'Sospendi')).click();
    await page.getByRole('navigation', { name: 'Navigazione principale', exact: true }).getByRole('link', { name: 'Impostazioni', exact: true }).click();
    const discard = page.getByRole('dialog', { name: 'Lasciare la compilazione?', exact: true });
    await discard.getByRole('button', { name: 'Esci senza salvare', exact: true }).click();
    await expect(page).toHaveURL(/\/settings$/);
    await open(page, other);
    await expect(threshold(page)).toHaveCount(0);
    await (await action(page, 'Sospendi')).click();
    await threshold(page).getByRole('button', { name: 'Torna alla scheda', exact: true }).click();
    expect(writes).toHaveLength(1);
    expect(await stored(page, data)).toMatchObject({ version: 1, status: 'active' });
});

for (const theme of ['light', 'dark']) for (const width of [390, 1440]) {
    test(`threshold and uncertain outcome render ${theme} ${width}px`, async ({ page }) => {
        await page.setViewportSize({ width, height: 960 });
        await page.addInitScript(value => localStorage.setItem('mediflow-theme', value), theme);
        const data = await fixture(page);
        await open(page, data);
        const { writes } = network(page);
        await page.route(executeRoute, route => route.request().method() === 'POST' ? route.abort('failed') : route.continue());
        await (await action(page, 'Sospendi')).click();
        await expectConfirmation(page, 'Sospendere Ramipril sintetico 5 mg, 1 cp al mattino?');
        await assertNoHorizontalOverflow(page, [{ label: 'threshold', selector: '[aria-label="Cambio di stato della terapia"]' }]);
        const dir = process.env.THERAPY_SCREENSHOT_DIR || test.info().outputPath('captures');
        await mkdir(dir, { recursive: true });
        const themeName = theme === 'light' ? 'giorno' : 'grafite';
        const suffix = process.env.THERAPY_SCREENSHOT_SUFFIX || '';
        await page.screenshot({ path: `${dir}/soglia-${themeName}-${width}${suffix}.png` });
        await confirm(page).click();
        await expectUncertainOutcome(page);
        await page.screenshot({ path: `${dir}/esito-da-verificare-${themeName}-${width}${suffix}.png` });
        expect(writes).toHaveLength(1);
        await assertNoHorizontalOverflow(page, [{ label: 'threshold', selector: '[aria-label="Cambio di stato della terapia"]' }]);
    });
}

test('suspend, reactivate and complete each require their own confirmation and preserve endDate semantics', async ({ page }) => {
    const data = await fixture(page);
    await open(page, data);
    const { writes } = network(page);
    const transitions = [
        { action: 'Sospendi', verb: 'Sospendere', status: 'suspended' },
        { action: 'Riattiva', verb: 'Riattivare', status: 'active' },
        { action: 'Concludi', verb: 'Concludere', status: 'completed' },
        { action: 'Riattiva', verb: 'Riattivare', status: 'active' },
    ];
    for (const [index, transition] of transitions.entries()) {
        await (await action(page, transition.action)).click();
        await expectConfirmation(page, `${transition.verb} Ramipril sintetico 5 mg, 1 cp al mattino?`, index === 1 ? 'sospesa' : index === 3 ? 'conclusa' : 'attiva');
        expect(writes).toHaveLength(index);
        await confirm(page).click();
        await expect(threshold(page).getByText('Registrata', { exact: true })).toBeVisible();
        expect(writes).toHaveLength(index + 1);
        expect(writes[index]).toMatchObject({ id: data.therapyId, body: { version: index + 1, status: transition.status } });
        const response = await documentRequests(page).get(`/api/therapies?patientId=${data.patientId}`);
        expect(response.status()).toBe(200);
        const item = (await response.json() as Array<{ id: string; endDate: string | null }>).find(item => item.id === data.therapyId)!;
        if (transition.status === 'completed') expect(Number.isFinite(Date.parse(item.endDate!))).toBe(true);
        if (transition.status === 'active') expect(item.endDate).toBeNull();
        await threshold(page).getByRole('button', { name: 'Torna alla scheda', exact: true }).click();
    }
});


test('an ambiguous command survives reload and unrelated advancement until explicit close denies late execute', async ({ page }) => {
    const data = await fixture(page);
    const other = await fixture(page);
    await open(page, data);
    const { writes, commands } = network(page);
    await page.route(executeRoute, async route => {
        if (route.request().method() !== 'POST') return route.continue();
        await route.abort('failed');
    });
    await (await action(page, 'Sospendi')).click();
    await confirm(page).click();
    await expectUncertainOutcome(page);
    await threshold(page).getByRole('button', { name: 'Rileggi e verifica', exact: true }).click();
    await expectUncertainOutcome(page);
    expect(await stored(page, data)).toMatchObject({ version: 1, status: 'active' });
    await page.getByRole('navigation', { name: 'Navigazione principale', exact: true }).getByRole('link', { name: 'Impostazioni', exact: true }).click();
    await page.getByRole('dialog', { name: 'Lasciare la compilazione?', exact: true })
        .getByRole('button', { name: 'Esci senza salvare', exact: true }).click();
    await expect(page).toHaveURL(/\/settings$/);
    await open(page, other);
    await expect(threshold(page)).toHaveCount(0);
    await open(page, data);
    await expectUncertainOutcome(page);
    await page.reload();
    await unlockIfNeeded(page, process.env.E2E_PIN || '1234');
    await openPatientSection(page, 'terapie');
    await expectUncertainOutcome(page);
    await expect((await action(page, 'Sospendi'))).toBeDisabled();
    await expect((await action(page, 'Concludi'))).toBeDisabled();
    await expect((await action(page, 'Modifica'))).toBeDisabled();
    await expect(confirm(page)).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(page.getByRole('menu')).toHaveCount(0);
    await threshold(page).getByRole('button', { name: 'Rileggi e verifica', exact: true }).click();
    await expectUncertainOutcome(page);
    expect(writes).toHaveLength(1);
    const otherDocument = await page.context().newPage();
    try {
        await openUnlockedDocument(otherDocument, page.url());
        const requests = documentRequests(otherDocument);
        const late = await requests.put(`/api/therapies/${data.therapyId}`, { data: { version: 1, status: 'suspended' } });
        expect(late.status()).toBe(200);
        await threshold(page).getByRole('button', { name: 'Rileggi e verifica', exact: true }).click();
        await expectUncertainOutcome(page);
        await threshold(page).getByRole('button', { name: 'Ritira richiesta e verifica', exact: true }).click();
        await expect(threshold(page)).toContainText('ID richiesta ritirato');
        const original = commands[0];
        const denied = await requests.post(`/api/therapy-status-commands/${original.commandId}/execute`, { data: original });
        expect(denied.status()).toBe(200);
        expect((await denied.json()).receipt.outcome).toBe('closed');
    } finally {
        await otherDocument.close();
    }
    expect(await stored(page, data)).toMatchObject({ version: 2, status: 'suspended' });
    await expect(threshold(page).getByText('Registrata', { exact: true })).toHaveCount(0);
    await expect(threshold(page)).toContainText('Stato attuale: Sospesa');
    await threshold(page).getByRole('button', { name: 'Torna alla scheda', exact: true }).click();
    await page.unroute(executeRoute);
    await (await action(page, 'Riattiva')).click();
    await confirm(page).click();
    await expect(threshold(page).getByText('Registrata', { exact: true })).toBeVisible();
    expect(writes.map(write => write.body.version)).toEqual([1, 2]);
});

test('a second tab inherits the unresolved barrier and cannot confirm its older prompt', async ({ page }) => {
    const data = await fixture(page);
    await open(page, data);
    const popup = page.waitForEvent('popup');
    await page.evaluate(() => { window.open(location.href); });
    const other = await popup;
    await unlockIfNeeded(other, process.env.E2E_PIN || '1234');
    await openPatientSection(other, 'terapie');
    await (await action(other, 'Concludi')).click();
    const a = network(page);
    const b = network(other);
    await page.route(executeRoute, route => route.request().method() === 'POST' ? route.abort('failed') : route.continue());
    await (await action(page, 'Sospendi')).click();
    await confirm(page).click();
    await expectUncertainOutcome(page);
    await expectUncertainOutcome(other);
    await expect(confirm(other)).toHaveCount(0);
    await other.reload();
    await unlockIfNeeded(other, process.env.E2E_PIN || '1234');
    await openPatientSection(other, 'terapie');
    await expectUncertainOutcome(other);
    await threshold(other).getByRole('button', { name: 'Rileggi e verifica', exact: true }).click();
    await expectUncertainOutcome(other);
    expect(a.writes.length + b.writes.length).toBe(1);
    expect(await stored(page, data)).toMatchObject({ version: 1, status: 'active' });
    await other.close();
});

test('a tab whose request another tab withdrew and replaced shows the reread state, not its own registration', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 960 });
    const data = await fixture(page);
    await open(page, data);
    const dir = process.env.THERAPY_SCREENSHOT_DIR || test.info().outputPath('captures');
    await mkdir(dir, { recursive: true });
    const suffix = process.env.THERAPY_SCREENSHOT_SUFFIX || '';
    const a = network(page);
    await page.route(executeRoute, route => route.request().method() === 'POST' ? route.abort('failed') : route.continue());
    await (await action(page, 'Concludi')).click();
    await confirm(page).click();
    await expectUncertainOutcome(page);
    await page.screenshot({ path: `${dir}/1-esito-da-verificare${suffix}.png` });
    const popup = page.waitForEvent('popup');
    await page.evaluate(() => { window.open(location.href); });
    const other = await popup;
    await other.setViewportSize({ width: 1440, height: 960 });
    await unlockIfNeeded(other, process.env.E2E_PIN || '1234');
    await openPatientSection(other, 'terapie');
    await expectUncertainOutcome(other);
    const b = network(other);
    await threshold(other).getByRole('button', { name: 'Ritira richiesta e verifica', exact: true }).click();
    await expect(threshold(other)).toContainText('ID richiesta ritirato');
    await threshold(other).getByRole('button', { name: 'Torna alla scheda', exact: true }).click();
    await other.evaluate(() => {
        const authenticatedFetch = window.fetch;
        window.fetch = async (input, init) => {
            const url = new URL(input instanceof Request ? input.url : input, window.location.href);
            if (!/^\/api\/therapy-status-commands\/[^/]+\/execute$/u.test(url.pathname)
                || (init?.method ?? (input instanceof Request ? input.method : 'GET')) !== 'POST') {
                return authenticatedFetch(input, init);
            }
            window.fetch = authenticatedFetch;
            await authenticatedFetch(input, init);
            throw new TypeError('Synthetic missing response');
        };
    });
    await (await action(other, 'Sospendi')).click();
    await confirm(other).click();
    await expectUncertainOutcome(other);
    const replaced = 'Un’altra scheda ha avviato una richiesta nuova dopo quella fatta qui.';
    await expect(threshold(page).getByText(replaced, { exact: true })).toBeVisible();
    await expect(threshold(other).getByText(replaced, { exact: true })).toHaveCount(0);
    await threshold(other).getByRole('button', { name: 'Rileggi e verifica', exact: true }).click();
    await expect(threshold(other).getByText('Registrata', { exact: true })).toBeVisible();
    await expect(threshold(other)).toContainText('Stato attuale: Sospesa');
    await other.screenshot({ path: `${dir}/2-registrata-cambio-proprio${suffix}.png` });
    await threshold(page).getByRole('button', { name: 'Rileggi e verifica', exact: true }).click();
    await expect(threshold(page)).toContainText('Stato attuale: Sospesa');
    await page.screenshot({ path: `${dir}/3-dopo-cambio-altra-scheda${suffix}.png` });
    await expect(threshold(page).getByText('Registrata', { exact: true })).toHaveCount(0);
    await expect(threshold(page).getByText('Terapia riletta', { exact: true })).toBeVisible();
    await expect(threshold(page).getByText(replaced, { exact: true })).toBeVisible();
    await expect(threshold(page)).not.toContainText('Lo stato corrente riletto differisce');
    expect(a.commands.map(command => command.target)).toEqual(['completed']);
    expect(b.commands.map(command => command.target)).toEqual(['suspended']);
    expect(await stored(page, data)).toMatchObject({ version: 2, status: 'suspended' });
    await other.close();
});

test('an HTTP error without a terminal receipt remains unknown until explicit close', async ({ page }) => {
    const data = await fixture(page);
    await open(page, data);
    const { writes } = network(page);
    await page.route(executeRoute, route => route.request().method() === 'POST'
        ? route.fulfill({ status: 400, contentType: 'application/json', body: JSON.stringify({ error: 'Synthetic validation rejection' }) }) : route.continue());
    await (await action(page, 'Sospendi')).click();
    await confirm(page).click();
    await expectUncertainOutcome(page);
    await expect((await action(page, 'Concludi'))).toBeDisabled();
    await threshold(page).getByRole('button', { name: 'Rileggi e verifica', exact: true }).click();
    await expectUncertainOutcome(page);
    await threshold(page).getByRole('button', { name: 'Ritira richiesta e verifica', exact: true }).click();
    await expect(threshold(page)).toContainText('ID richiesta ritirato');
    expect(writes).toHaveLength(1);
    expect(await stored(page, data)).toMatchObject({ version: 1, status: 'active' });
});


test('P2 unavailable admission is visibly unsent and checking availability does not retry', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 960 });
    const data = await fixture(page);
    await open(page, data);
    const { writes } = network(page);
    await (await action(page, 'Sospendi')).click();
    await page.evaluate(() => Object.defineProperty(navigator, 'locks', { configurable: true, value: undefined }));
    await confirm(page).click();
    await expect(threshold(page).getByRole('heading', { name: 'Cambio di stato bloccato', exact: true })).toBeVisible();
    await expect(threshold(page)).toContainText('La nuova richiesta non è stata inviata.');
    await expect(threshold(page)).toContainText('Il controllo locale necessario prima dell’invio non è riuscito.');
    await expect(threshold(page).getByText('Esito da verificare', { exact: true })).toHaveCount(0);
    await expect((await action(page, 'Sospendi'))).toBeDisabled();
    await threshold(page).getByRole('button', { name: 'Ricontrolla disponibilità', exact: true }).click();
    await expect(threshold(page).getByRole('button', { name: 'Ricontrolla disponibilità', exact: true })).toBeEnabled();
    expect(writes).toHaveLength(0);
    await assertNoHorizontalOverflow(page, [{ label: 'admission block', selector: '[aria-label="Cambio di stato della terapia"]' }]);
    const dir = process.env.THERAPY_SCREENSHOT_DIR || test.info().outputPath('captures');
    await mkdir(dir, { recursive: true });
    await page.screenshot({ path: `${dir}/ammissione-bloccata-390.png` });
    await page.evaluate(() => { Reflect.deleteProperty(navigator, 'locks'); });
    await threshold(page).getByRole('button', { name: 'Ricontrolla disponibilità', exact: true }).click();
    await expect(threshold(page)).toHaveCount(0);
    await expect((await action(page, 'Sospendi'))).toBeEnabled();
    expect(writes).toHaveLength(0);
    await (await action(page, 'Concludi')).click();
    await expectConfirmation(page, 'Concludere Ramipril sintetico 5 mg, 1 cp al mattino?');
    expect(writes).toHaveLength(0);
    await confirm(page).click();
    await expect(threshold(page).getByText('Registrata', { exact: true })).toBeVisible();
    expect(writes).toHaveLength(1);
    expect(writes[0].body.status).toBe('completed');
});

for (const failure of ['corrupt', 'unreadable'] as const) {
    test(`P2 ${failure} journal has a visible recovery and never clears a previous unknown write`, async ({ page }) => {
        const data = await fixture(page);
        const archive = await (await documentRequests(page).get('/api/auth/check')).json();
        const key = `mediflow:therapy-status-write:v1:${encodeURIComponent(archive.archiveGeneration)}:${encodeURIComponent(data.patientId)}`;
        const value = JSON.stringify({ id: 'previous-synthetic-attempt', patientId: data.patientId, therapyId: data.therapyId, version: 1, outcome: 'unknown' });
        await page.evaluate(({ key, value, failure }) => {
            localStorage.setItem(key, failure === 'corrupt' ? '{' : value);
        }, { key, value, failure });
        const { writes } = network(page);
        await open(page, data);
        if (failure === 'unreadable') {
            await page.evaluate(() => {
                const get = Storage.prototype.getItem;
                Storage.prototype.getItem = function (key: string) {
                    if (key.startsWith('mediflow:therapy-status-write:v1:')) throw new Error('Synthetic storage unavailable');
                    return get.call(this, key);
                };
                window.addEventListener('restore-therapy-storage', () => { Storage.prototype.getItem = get; }, { once: true });
                window.dispatchEvent(new StorageEvent('storage', { key: 'mediflow:therapy-status-write:v1:' }));
            });
        }
        await expect(threshold(page).getByRole('heading', { name: 'Cambio di stato bloccato', exact: true })).toBeVisible();
        await expect(threshold(page)).toContainText('Il registro locale dei tentativi non è leggibile.');
        await expect(threshold(page)).toContainText('non cancellare i dati del browser');
        await expect(threshold(page).getByText('La nuova richiesta non è stata inviata.', { exact: true })).toHaveCount(0);
        await expect((await action(page, 'Sospendi'))).toBeDisabled();
        await threshold(page).getByRole('button', { name: 'Ricontrolla disponibilità', exact: true }).click();
        await expect(threshold(page).getByRole('button', { name: 'Ricontrolla disponibilità', exact: true })).toBeEnabled();
        await expect(threshold(page)).toContainText('Il registro locale dei tentativi non è leggibile.');
        expect(writes).toHaveLength(0);
        const dir = process.env.THERAPY_SCREENSHOT_DIR || test.info().outputPath('captures');
        await mkdir(dir, { recursive: true });
        await page.screenshot({ path: `${dir}/registro-${failure}-1440.png` });
        if (failure === 'corrupt') expect(await page.evaluate(key => localStorage.getItem(key), key)).toBe('{');
        await page.evaluate(({ key, value }) => {
            window.dispatchEvent(new Event('restore-therapy-storage'));
            localStorage.setItem(key, value);
        }, { key, value });
        await threshold(page).getByRole('button', { name: 'Ricontrolla disponibilità', exact: true }).click();
        await expectUncertainOutcome(page, true);
        await threshold(page).getByRole('button', { name: 'Rileggi e verifica', exact: true }).click();
        await expectUncertainOutcome(page, true);
        await expect((await action(page, 'Sospendi'))).toBeDisabled();
        expect(await page.evaluate(key => localStorage.getItem(key), key)).toBe(value);
        expect(writes).toHaveLength(0);
        expect(await stored(page, data)).toMatchObject({ version: 1, status: 'active' });
    });
}
