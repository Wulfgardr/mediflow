import { expect, test, type Page } from '@playwright/test';
import { mkdir, writeFile } from 'node:fs/promises';
import { openBrowserZoomFixture } from './fixtures/browser-zoom';
import { openUnlockedDocument, unlockIfNeeded, bootstrapUnlockedSession, assertNoHorizontalOverflow } from './utils';
import { documentRequests, fetchInterceptedRequest } from './fixtures/trusted-web-request';

const networkOverviewReadback = '/api/system/network-overview?readback=1';

function requireSynthetic(baseURL?: string) {
    if (process.env.MF085_SYNTHETIC_E2E !== '1' || !process.env.MEDIFLOW_DATA_DIR || !baseURL || new URL(baseURL).hostname !== '127.0.0.1' || new URL(baseURL).port === '3000') throw new Error('Runtime e archivio sintetici isolati richiesti');
}
async function protect(page: Page, baseURL: string) {
    await page.route('**/api/siss/session-status', route => route.fulfill({ json: { status: 'unavailable', source: 'fixture', checkpoints: [] } }));
    await page.route('**/*', route => new URL(route.request().url()).origin === new URL(baseURL).origin ? route.fallback() : route.abort());
}
async function setTheme(page: Page, theme: 'giorno' | 'grafite') {
    await page.evaluate((selected) => {
        localStorage.setItem('mediflow-theme', selected);
        document.documentElement.classList.remove('light', 'dark');
        document.documentElement.classList.add(selected);
    }, theme === 'giorno' ? 'light' : 'dark');
}
function deferred() {
    let release!: () => void;
    const promise = new Promise<void>(resolve => { release = resolve; });
    return { promise, release };
}

test('Indice Impostazioni: gerarchia, stati e risposta persa dopo PUT reale', async ({ baseURL }) => {
    test.setTimeout(180_000); requireSynthetic(baseURL);
    const baseline = process.env.SETTINGS_INDEX_BASELINE === '1', causal = process.env.SETTINGS_INDEX_CAUSAL === '1';
    const directory = process.env.SETTINGS_INDEX_SCREENSHOTS;
    const zoom = await openBrowserZoomFixture(baseURL!), page = zoom.page;
    await protect(page, baseURL!);
    const errors: string[] = [], writes: string[] = [], surfaces: unknown[] = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('request', request => { if (request.method() === 'PUT' && new URL(request.url()).pathname === '/api/settings/network.mode') writes.push(request.postData() ?? ''); });
    let gate = deferred(), hold = true, failRead = false, overviewReads = 0;
    await page.route('**/api/system/network-overview', async route => {
        overviewReads++;
        if (hold) await gate.promise;
        return failRead ? route.fulfill({ status: 503, json: { error: 'Lettura sintetica indisponibile' } }) : route.continue();
    });
    const value = page.getByTestId('settings-network-mode-value'), action = page.getByTestId('settings-network-mode-action');
    const capture = async (state: string) => {
        if (causal) return;
        if (directory) await mkdir(directory, { recursive: true });
        for (const theme of ['giorno', 'grafite'] as const) for (const size of ['1440', '768', '390', '320', 'zoom-200', 'zoom-400']) {
            await page.setViewportSize({ width: 1440, height: 1000 }); await zoom.setZoom(1);
            if (size.startsWith('zoom-')) await zoom.setZoom(size === 'zoom-200' ? 2 : 4); else await page.setViewportSize({ width: Number(size), height: 1000 });
            await setTheme(page, theme);
            await value.scrollIntoViewIfNeeded();
            await assertNoHorizontalOverflow(page, [{ label: 'pagina', selector: 'document' }, { label: 'accesso', selector: '[data-testid="settings-access-section"]' }]);
            if (directory) await page.screenshot({ path: `${directory}/${theme}-${size}-${state}.png`, animations: 'disabled' });
            surfaces.push({ theme, size, state, cssWidth: await page.evaluate(() => innerWidth) });
        }
        await zoom.setZoom(1); await page.setViewportSize({ width: 1440, height: 1000 });
    };
    try {
        await bootstrapUnlockedSession(page, '1234');
        expect(await page.evaluate(async () => (await fetch('/api/settings/network.mode', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ value: 'local-only' }) })).ok)).toBe(true);
        writes.length = 0;
        await openUnlockedDocument(page, '/settings/accesso');
        await expect(action).toBeDisabled(); await expect(value).toContainText('Lettura');
        await capture('lettura'); hold = false; gate.release();
        await expect(action).toBeEnabled();
        const original = await documentRequests(page).get(networkOverviewReadback); expect(original.ok()).toBe(true);
        const from = (await original.json()).session.operatingMode as string;
        expect(from).toBe('local-only');
        await expect(value).toContainText('Collegamento spento');
        expect(await page.locator('main .mf-button-primary:visible').count()).toBeLessThanOrEqual(1);
        await capture('indice');
        const details = page.locator('summary, [data-disclosure-control]').filter({ hasText: 'Dettagli della connessione' });
        await details.focus(); await expect(details).toBeFocused(); await page.keyboard.press('Enter');
        await expect(page.getByTestId('settings-devices-section').getByText(/Backup ed esportazioni restano gesti espliciti/u).last()).toBeVisible();
        await expect(page.getByTestId('settings-devices-section')).toContainText('Backup ed esportazioni restano gesti espliciti: vanno solo nella cartella che scegli tu.');
        await capture('dettagli'); await details.click();
        await action.focus(); await expect(action).toBeFocused();
        await page.keyboard.press('Tab'); await expect(page.getByRole('link', { name: 'Stato del sistema', exact: true })).toBeFocused();
        gate = deferred(); hold = true; overviewReads = 0;
        let committed: unknown;
        await page.route('**/api/settings/network.mode', async route => {
            const response = await fetchInterceptedRequest(route); expect(response.ok()).toBe(true);
            committed = await response.json();
            await route.abort('connectionreset');
        });
        await action.click();
        if (baseline && !causal) {
            await expect(page.getByText('La modalità non è cambiata. Riprova dalla diagnostica.', { exact: true })).toBeVisible();
            await expect(value).toContainText('Collegamento spento'); await expect(action).toBeEnabled();
        } else {
            await expect(page.getByText('Esito del cambio non verificato. Rileggo lo stato del collegamento.', { exact: true })).toBeVisible();
            await expect(value).toContainText('Non letto'); await expect(value).not.toContainText('Collegamento spento'); await expect(action).toBeDisabled();
            await expect(value.getByRole('button', { name: 'Riprova' })).toHaveCount(0);
        }
        const readback = await documentRequests(page).get(networkOverviewReadback); expect(readback.ok()).toBe(true);
        const actualMode = (await readback.json()).session.operatingMode;
        expect(actualMode).toBe('network-home-base'); expect(writes).toHaveLength(1);
        if (directory) await writeFile(`${directory}/lost-response-receipt.json`, JSON.stringify({ from, actualMode, committed, writes, observedValue: await value.innerText() }, null, 2));
        await capture('risposta-persa'); hold = false; gate.release();
        if (!baseline) { await expect(value).toContainText('Collegamento attivo'); await expect(action).toBeEnabled(); expect(writes).toHaveLength(1); expect(overviewReads).toBe(1); }
        await page.unroute('**/api/settings/network.mode');
        expect(await page.evaluate(async () => (await fetch('/api/settings/network.mode', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ value: 'local-only' }) })).ok)).toBe(true);
        failRead = true; await page.reload(); await unlockIfNeeded(page, process.env.E2E_PIN || '1234');
        await expect(value).toContainText('Non letto'); await expect(action).toBeDisabled();
        await capture('indisponibile'); failRead = false;
        expect(errors).toEqual([]);
        if (directory) await writeFile(`${directory}/surfaces.json`, JSON.stringify({ surfaces, errors, writes }, null, 2));
    } finally { hold = false; gate.release(); await zoom.close(); }
});

test('Indice Impostazioni: diniego reale, ricevuta positiva e riconciliazione non disponibile', async ({ baseURL }) => {
    test.setTimeout(90_000); requireSynthetic(baseURL);
    const zoom = await openBrowserZoomFixture(baseURL!), page = zoom.page;
    await protect(page, baseURL!);
    const directory = process.env.SETTINGS_INDEX_SCREENSHOTS;
    const writes: string[] = [], errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('request', request => { if (request.method() === 'PUT' && new URL(request.url()).pathname === '/api/settings/network.mode') writes.push(request.postData() ?? ''); });
    let responseGate = deferred(), putArrived = deferred();
    let scenario: 'denied' | 'confirmed' | 'unknown' = 'denied';
    let overviewReads = 0;
    const capture = async (state: string) => {
        if (!directory) return;
        await mkdir(directory, { recursive: true });
        for (const theme of ['giorno', 'grafite'] as const) for (const size of ['1440', '390', 'zoom-400']) {
            await page.setViewportSize({ width: 1440, height: 1000 }); await zoom.setZoom(1);
            if (size === 'zoom-400') await zoom.setZoom(4); else await page.setViewportSize({ width: Number(size), height: 1000 });
            await setTheme(page, theme);
            await page.getByTestId('settings-network-mode-value').scrollIntoViewIfNeeded();
            await assertNoHorizontalOverflow(page, [{ label: 'pagina', selector: 'document' }]);
            await page.screenshot({ path: `${directory}/${theme}-${size}-${state}.png`, animations: 'disabled' });
        }
        await zoom.setZoom(1); await page.setViewportSize({ width: 1440, height: 1000 });
    };
    try {
        await bootstrapUnlockedSession(page, '1234');
        expect(await page.evaluate(async () => (await fetch('/api/settings/network.mode', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ value: 'local-only' }) })).ok)).toBe(true);
        await openUnlockedDocument(page, '/settings/accesso');
        const value = page.getByTestId('settings-network-mode-value'), action = page.getByTestId('settings-network-mode-action');
        await expect(value).toContainText('Collegamento spento'); writes.length = 0;
        const denials: unknown[] = [];
        await page.route('**/api/settings/network.mode', async route => {
            if (scenario === 'denied') {
                const response = await fetchInterceptedRequest(route, { postData: '{}' });
                expect(response.status()).toBe(400); denials.push(await response.json());
                return route.fulfill({ response });
            }
            const response = await fetchInterceptedRequest(route); expect(response.ok()).toBe(true);
            putArrived.release(); await responseGate.promise;
            return scenario === 'unknown' ? route.abort('connectionreset') : route.fulfill({ response });
        });
        await action.click();
        await expect(page.getByText('Richiesta rifiutata. Il collegamento non è cambiato.', { exact: true })).toBeVisible();
        await expect(value).toContainText('Collegamento spento'); await expect(action).toBeEnabled();
        expect((await (await documentRequests(page).get(networkOverviewReadback)).json()).session.operatingMode).toBe('local-only');
        expect(writes).toHaveLength(1); await capture('diniego');
        scenario = 'confirmed'; writes.length = 0;
        await page.route('**/api/system/network-overview', route => { overviewReads++; return route.fulfill({ status: 503, json: { error: 'Dettagli sintetici indisponibili' } }); });
        await action.click(); await putArrived.promise;
        await expect(action).toHaveText('Aggiornamento'); await expect(action).toBeDisabled();
        await capture('aggiornamento'); responseGate.release();
        await expect(value).toContainText('Collegamento attivo');
        await expect(page.getByText('Collegamento aggiornato. I dettagli non sono ancora stati letti.', { exact: true })).toBeVisible();
        await expect(action).toBeEnabled(); expect(writes).toHaveLength(1); expect(overviewReads).toBe(1);
        await capture('ricevuta-senza-dettagli');
        scenario = 'unknown'; writes.length = 0; overviewReads = 0; responseGate = deferred(); putArrived = deferred();
        await action.click(); await putArrived.promise; responseGate.release();
        await expect(value).toContainText('Non letto');
        await expect(page.getByText('Esito del cambio non verificato e stato del collegamento non letto. Controlla in Stato del sistema.', { exact: true })).toBeVisible();
        await expect(value).not.toContainText('Collegamento attivo'); await expect(value).not.toContainText('Collegamento spento'); await expect(action).toBeDisabled();
        expect(writes).toHaveLength(1); expect(overviewReads).toBe(1);
        const readback = await documentRequests(page).get(networkOverviewReadback); expect(readback.ok()).toBe(true);
        expect((await readback.json()).session.operatingMode).toBe('local-only');
        await capture('riconciliazione-indisponibile');
        if (directory) await writeFile(`${directory}/update-states-receipt.json`, JSON.stringify({ denials, writes, overviewReads, errors, actualMode: 'local-only' }, null, 2));
        await page.unroute('**/api/system/network-overview');
        const retry = value.getByRole('button', { name: 'Riprova' });
        await expect(retry).toBeVisible();
        await retry.click();
        await expect(value).toContainText('Collegamento spento');
        await expect(action).toBeEnabled(); expect(writes).toHaveLength(1);
        await page.unroute('**/api/settings/network.mode');
        await page.reload(); await unlockIfNeeded(page, process.env.E2E_PIN || '1234'); await expect(value).toContainText('Collegamento spento');
        const devices = page.getByTestId('settings-devices-section');
        await expect(devices.getByRole('heading', { level: 1 })).toHaveCount(0);
        await expect(devices.getByRole('heading', { name: 'iPhone e iPad', level: 2, exact: true })).toHaveCSS('font-size', '17px');
        const appearance = page.locator('a[href="/settings/aspetto"]:visible');
        await appearance.focus(); await expect(appearance).toBeFocused(); await page.keyboard.press('Enter'); await expect(page).toHaveURL(/\/settings\/aspetto$/u);
        await page.goBack(); await expect(value).toContainText('Collegamento spento');
        const profile = page.locator('a[href="/settings/profilo"]:visible'); await profile.focus(); await page.keyboard.press('Enter'); await expect(page).toHaveURL(/\/settings\/profilo$/u);
        expect(errors).toEqual([]);
    } finally { responseGate.release(); await zoom.close(); }
});

type DeviceRead = 'ok' | 'interrotta' | 'incompleta' | 403 | 503;

async function openDevices(page: Page, baseURL: string | undefined, list: DeviceRead, overview: DeviceRead = 'ok') {
    requireSynthetic(baseURL);
    await protect(page, baseURL!);
    await bootstrapUnlockedSession(page, '1234');
    const calls: string[] = [];
    const server = { list, overview, calls };
    const client = { clientId: 'ipad-prova', deviceName: 'iPad di prova', clientPlatform: 'ipados',
        appVersion: null, grantedCapabilities: [], pairedAt: '2026-12-01T09:00:00Z', lastSeenAt: null };
    await page.route(/\/api\/(device-pairing|system\/network-overview|settings\/network\.mode|v1\/network\/pairing-clients\/.*)$/u, route => {
        const request = route.request(), path = new URL(request.url()).pathname;
        calls.push(`${request.method()} ${path}`);
        if (request.method() !== 'GET') return route.abort();
        const isList = path === '/api/device-pairing';
        const reply = isList ? server.list : server.overview;
        if (reply === 'interrotta') return route.abort('connectionreset');
        if (reply === 'incompleta') return route.fulfill({ json: isList ? null : { session: { operatingMode: 'unknown' } } });
        if (reply === 403) return route.fulfill({ status: 403, json: { code: 'LOCAL_ADMIN_REQUIRED' } });
        if (reply === 503) return route.fulfill({ status: 503, json: isList ? { code: 'PAIRING_UNAVAILABLE' } : { error: 'Lettura non disponibile' } });
        return route.fulfill({ json: isList ? { clients: [client] } : { session: { operatingMode: 'network-home-base' } } });
    });
    await openUnlockedDocument(page, '/settings/accesso');
    const devices = page.getByTestId('settings-devices-section');
    await expect(devices.getByTestId('settings-network-mode-value')).toContainText(overview === 'ok' ? 'Collegamento attivo' : 'Non letto');
    return { devices, server };
}

for (const failure of [503, 'interrotta'] as const) test(`iPhone e iPad, lettura elenco ${failure}: riprova solo la lettura`, async ({ page, baseURL }) => {
    const { devices, server } = await openDevices(page, baseURL, failure);
    const alert = devices.getByRole('alert').filter({ hasText: 'Elenco dei dispositivi non disponibile.' });
    await expect(alert).toBeVisible();
    await expect(devices).not.toContainText('Nessun dispositivo collegato');
    await expect(devices.getByRole('button', { name: /Collega un dispositivo|Scollega|Aggiorna elenco/u })).toHaveCount(0);
    server.calls.length = 0;
    server.list = 'ok';
    await alert.getByRole('button', { name: 'Riprova' }).click();
    const disconnect = devices.getByRole('button', { name: 'Scollega iPad di prova' });
    await expect(disconnect).toHaveAttribute('data-tooltip', 'Controlla il dispositivo da scollegare');
    await disconnect.click();
    await expect(devices.getByRole('button', { name: 'Conferma scollegamento' })).toBeEnabled();
    await expect(devices.getByRole('button', { name: 'Collega un dispositivo' })).toBeEnabled();
    expect(server.calls).toEqual(['GET /api/device-pairing']);
});

test('iPhone e iPad, 403 all’apertura e dopo l’aggiornamento nasconde elenco e comandi', async ({ page, baseURL }) => {
    const denied = page.waitForResponse('**/api/device-pairing');
    const { devices, server } = await openDevices(page, baseURL, 403);
    const controls = devices.getByRole('button', { name: /Collega un dispositivo|Scollega|Aggiorna elenco|Riprova|Mostra QR/u });
    expect((await denied).status()).toBe(403);
    await expect(devices.getByText('Lettura dei dispositivi…')).toHaveCount(0);
    await expect(controls).toHaveCount(0);
    await expect(devices).not.toContainText('Elenco dei dispositivi non disponibile.');
    server.list = 'ok';
    await openUnlockedDocument(page, '/settings/accesso');
    await expect(devices.getByText('iPad di prova')).toBeVisible();
    await devices.getByRole('button', { name: 'Collega un dispositivo' }).click();
    await expect(devices.getByLabel('PIN di conferma')).toBeVisible();
    server.calls.length = 0;
    server.list = 403;
    await devices.getByRole('button', { name: 'Aggiorna elenco' }).click();
    await expect(controls).toHaveCount(0);
    await expect(devices.getByLabel('PIN di conferma')).toHaveCount(0);
    await expect(devices).not.toContainText('iPad di prova');
    expect(server.calls).toEqual(['GET /api/device-pairing']);
});

test('iPhone e iPad, stato non letto: riprova senza cambiare la modalità', async ({ page, baseURL }) => {
    const { devices, server } = await openDevices(page, baseURL, 'ok', 503);
    const retry = devices.getByTestId('settings-network-mode-value').getByRole('button', { name: 'Riprova' });
    const action = devices.getByTestId('settings-network-mode-action');
    await expect(action).toBeDisabled();
    await expect(devices.getByRole('button', { name: 'Scollega iPad di prova' })).toBeEnabled();
    await expect(retry).toBeVisible();
    server.calls.length = 0;
    server.overview = 'interrotta';
    await retry.click();
    await expect.poll(() => server.calls).toEqual(['GET /api/system/network-overview']);
    await expect(retry).toBeVisible();
    await expect(action).toBeDisabled();
    server.overview = 'ok';
    await retry.click();
    await expect(action).toHaveText('Spegni il collegamento');
    await expect(action).toBeEnabled();
    expect(server.calls).toEqual(['GET /api/system/network-overview', 'GET /api/system/network-overview']);
});

test('iPhone e iPad, risposte incomplete: le due letture si recuperano separatamente', async ({ page, baseURL }) => {
    const { devices, server } = await openDevices(page, baseURL, 'incompleta', 'incompleta');
    await expect(devices.getByTestId('settings-network-mode-action')).toBeDisabled();
    await expect(devices.getByRole('button', { name: 'Riprova' })).toHaveCount(2);
    server.calls.length = 0;
    server.list = 'ok';
    await devices.getByRole('alert').filter({ hasText: 'Elenco dei dispositivi' }).getByRole('button', { name: 'Riprova' }).click();
    await expect(devices.getByRole('button', { name: 'Scollega iPad di prova' })).toBeEnabled();
    await expect(devices.getByRole('button', { name: 'Collega un dispositivo' })).toHaveCount(0);
    expect(server.calls).toEqual(['GET /api/device-pairing']);
    server.overview = 'ok';
    await devices.getByRole('button', { name: 'Riprova' }).click();
    await expect(devices.getByRole('button', { name: 'Collega un dispositivo' })).toBeEnabled();
    expect(server.calls).toEqual(['GET /api/device-pairing', 'GET /api/system/network-overview']);
});

test('Indice Impostazioni: tastiera e bersagli in compatto e zoom reale', async ({ baseURL }) => {
    test.setTimeout(90_000); requireSynthetic(baseURL);
    const zoom = await openBrowserZoomFixture(baseURL!), page = zoom.page;
    await protect(page, baseURL!);
    const writes: string[] = [];
    page.on('request', request => { if (request.method() === 'PUT' && new URL(request.url()).pathname === '/api/settings/network.mode') writes.push(request.url()); });
    try {
        await bootstrapUnlockedSession(page, '1234'); await openUnlockedDocument(page, '/settings/accesso');
        const action = page.getByTestId('settings-network-mode-action'); await expect(action).toBeEnabled();
        const details = page.getByRole('button', { name: 'Dettagli della connessione', exact: true });
        const diagnostic = page.getByRole('link', { name: 'Stato del sistema', exact: true });
        const directory = process.env.SETTINGS_INDEX_SCREENSHOTS;
        for (const theme of ['giorno', 'grafite'] as const) for (const size of ['1440', '768', '390', '320', 'zoom-200', 'zoom-400']) {
            await page.setViewportSize({ width: 1440, height: 1000 }); await zoom.setZoom(1);
            if (size.startsWith('zoom-')) await zoom.setZoom(size === 'zoom-200' ? 2 : 4); else await page.setViewportSize({ width: Number(size), height: 1000 });
            await setTheme(page, theme);
            await details.focus(); await expect(details).toBeFocused(); await page.keyboard.press('Enter'); await expect(details).toHaveAttribute('aria-expanded', 'true');
            await page.keyboard.press('Enter'); await expect(details).toHaveAttribute('aria-expanded', 'false');
            await page.keyboard.press('Tab'); await expect(action).toBeFocused();
            await page.keyboard.press('Tab'); await expect(diagnostic).toBeFocused(); await expect(page.getByRole('tooltip')).toHaveCount(0);
            await diagnostic.evaluate(element => element.scrollIntoView({ block: 'center' }));
            expect(await diagnostic.evaluate(element => { const box = element.getBoundingClientRect(), hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2); return { height: box.height, width: box.width, reachable: hit === element || element.contains(hit) }; })).toMatchObject({ reachable: true });
            const minimum = await page.evaluate(() => innerWidth <= 700 || matchMedia('(pointer: coarse)').matches ? 44 : 40);
            const box = await diagnostic.boundingBox(); expect(box!.height).toBeGreaterThanOrEqual(minimum); expect(box!.width).toBeGreaterThanOrEqual(44);
            await assertNoHorizontalOverflow(page, [{ label: 'pagina', selector: 'document' }]);
            if (directory) { await mkdir(directory, { recursive: true }); await page.screenshot({ path: `${directory}/${theme}-${size}-tastiera.png`, animations: 'disabled' }); }
        }
        const appearance = page.locator('a[href="/settings/aspetto"]:visible');
        await appearance.focus(); await page.keyboard.press('Enter'); await expect(page).toHaveURL(/\/settings\/aspetto$/u);
        expect(writes).toEqual([]);
    } finally { await zoom.close(); }
});
