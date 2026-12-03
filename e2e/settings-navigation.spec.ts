import { expect, test } from '@playwright/test';
import { openUnlockedDocument, bootstrapUnlockedSession } from './utils';

const firstView = ['/settings/profilo', '/settings/ambulatories', '/settings/accesso', '/settings/backup', '/settings/aspetto', '/settings/intelligenza', '/settings/avanzate'];
const advanced = ['/settings/repertori', '/settings/conservazione', '/settings/ai/modelli', '/settings/ai/funzioni#functions-advanced-title', '/settings/ai/governance',
    '/settings/compliance', '/settings/diagnostica', '/settings/sviluppo', '/settings/zona-pericolo'];
const capturesDirectory = process.env.SETTINGS_NAVIGATION_SCREENSHOTS;

for (const width of [1440, 768, 390]) test(`Impostazioni: sei voci e Avanzate, una destinazione corrente a ${width}`, async ({ page, baseURL }) => {
    test.setTimeout(120_000);
    if (process.env.MF085_SYNTHETIC_E2E !== '1' || !process.env.MEDIFLOW_DATA_DIR || !baseURL
        || new URL(baseURL).hostname !== '127.0.0.1') throw new Error('Runtime sintetico isolato richiesto');
    await page.setViewportSize({ width, height: 1000 });
    await page.route('**/api/siss/session-status', route => route.fulfill({ json: { status: 'unavailable', source: 'synthetic', checkpoints: [] } }));
    await bootstrapUnlockedSession(page, '1234');
    const writes: string[] = [];
    page.on('request', request => { if (['PUT', 'PATCH', 'DELETE'].includes(request.method()) || (request.method() === 'POST' && /^\/api\/(patients|ambulatories)(\/|$)/u.test(new URL(request.url()).pathname))) writes.push(`${request.method()} ${new URL(request.url()).pathname}`); });
    const capture = async (name: string, theme: string) => {
        if (capturesDirectory) await page.screenshot({ path: `${capturesDirectory}/dopo-${name}-${theme}-${width}.png`, animations: 'disabled' });
    };
    for (const theme of ['giorno', 'grafite']) {
        await openUnlockedDocument(page, '/settings');
        await page.getByRole('button', { name: theme === 'giorno' ? 'Tema Chiaro' : 'Tema Scuro', exact: true }).click();
        await expect(page.getByRole('button', { name: 'Tema Come il sistema', exact: true })).toBeVisible();
        const content = page.getByTestId('settings-subroute-content');
        const sidebar = page.getByTestId('settings-nav-sidebar');
        const visibleHrefs = () => sidebar.locator('a:visible').evaluateAll(links => links.map(link => link.getAttribute('href')));
        expect(await visibleHrefs()).toEqual(['/settings', ...firstView]);
        await expect(sidebar.locator('a:visible', { hasText: 'Avanzate' })).toHaveCount(1);
        await expect(content.getByRole('link', { name: /Panoramica|Apri aspetto/u })).toHaveCount(0);
        const index = content.getByRole('navigation', { name: 'Sezioni', exact: true });
        await expect(index).toBeVisible();
        expect(await index.locator('a').evaluateAll(links => links.map(link => link.getAttribute('href')))).toEqual(firstView);
        await expect(content.getByTestId('settings-network-mode-action')).toHaveCount(0);
        await expect(content.getByTestId('settings-devices-section')).toHaveCount(0);
        const rightEdges = await content.locator('[data-lume-control="theme"]:not(button), nav[aria-label="Sezioni"] a').evaluateAll(elements => elements.map(element => element.getBoundingClientRect().right));
        expect(rightEdges.length).toBe(1 + firstView.length);
        for (const edge of rightEdges.slice(2)) expect(Math.abs(rightEdges[1] - edge)).toBeLessThanOrEqual(2);
        if (width > 640) expect(Math.abs(rightEdges[0] - rightEdges[1])).toBeLessThanOrEqual(2);
        await capture('panoramica', theme);

        if (width >= 1024) {
            const toggle = page.getByTestId('settings-nav-toggle-avanzate');
            await expect(toggle).toHaveAttribute('aria-expanded', 'false');
            await toggle.click();
            await expect(toggle).toHaveAttribute('aria-expanded', 'true');
            expect(await visibleHrefs()).toEqual(['/settings', ...firstView, ...advanced]);
            await expect(sidebar.locator('a:visible').last()).toHaveText('Ripristino della configurazione iniziale');
            await capture('barra-avanzate-aperta', theme);
            await sidebar.locator('a[href="/settings/ai/governance"]:visible').click();
        } else {
            await sidebar.locator('a[href="/settings/avanzate"]:visible').click();
            await expect(page).toHaveURL(/\/settings\/avanzate$/u);
            const index = content.getByTestId('settings-advanced-section');
            await expect(page.getByRole('heading', { level: 1, name: 'Avanzate', exact: true })).toBeVisible();
            expect(await index.locator('a').evaluateAll(links => links.map(link => link.getAttribute('href')))).toEqual(advanced);
            await expect(index.getByRole('heading', { name: 'Azione irreversibile', exact: true })).toBeVisible();
            await capture('indice-avanzate', theme);
            await index.getByRole('link', { name: /Verifiche dei modelli/u }).click();
        }
        await expect(page).toHaveURL(/\/settings\/ai\/governance$/u);
        const current = sidebar.locator('a[aria-current="page"]:visible');
        await expect(current).toHaveCount(1);
        await expect(current).toHaveAttribute('href', '/settings/ai/governance');
        await expect(current).toHaveText('Verifiche dei modelli');
        await expect(page.getByRole('heading', { level: 1 })).toHaveText('Verifiche dei modelli');
        await expect(page.locator('main a[href="/settings/avanzate"]', { hasText: 'Avanzate' }).first()).toBeVisible();
        const back = content.getByRole('link', { name: 'Torna ad Avanzate', exact: true });
        if (width >= 1024) await expect(back).toBeHidden();
        else {
            await expect(back).toHaveAttribute('href', '/settings/avanzate');
            await expect.poll(() => current.evaluate(element => {
                const item = element.getBoundingClientRect(), strip = element.parentElement!.getBoundingClientRect();
                return item.left >= strip.left - 1 && item.right <= strip.right + 1;
            })).toBe(true);
            await expect(sidebar.getByText('Scorri per altre sezioni')).toBeVisible();
            const columnLeft = await content.evaluate(element => element.getBoundingClientRect().left + Number.parseFloat(getComputedStyle(element).paddingLeft));
            const arrow = await back.locator('svg').boundingBox();
            expect(Math.abs(columnLeft - arrow!.x)).toBeLessThanOrEqual(2);
        }
        const global = page.getByRole('complementary', { name: 'MediFlow', exact: true });
        await expect(global.locator('[aria-current="page"]:visible')).toHaveCount(1);
        await expect(global.locator('[aria-current="page"]:visible')).toHaveAccessibleName(/Impostazioni/u);
        const appearance = sidebar.locator('a[href="/settings/aspetto"]:visible');
        await appearance.focus(); await page.keyboard.press('Enter');
        await expect(page).toHaveURL(/\/settings\/aspetto$/u);
        await expect(content.locator('a[href="/settings"]', { hasText: 'Torna alle impostazioni' })).toHaveCount(1);
        await sidebar.locator('a[href="/settings/ambulatories"]:visible').click();
        await expect(page.getByRole('heading', { level: 1, name: 'Sedi e ambulatori', exact: true })).toBeVisible();
        const ambulatoryHeading = await content.getByRole('heading', { level: 2, name: 'Sedi configurate', exact: true }).evaluate(element => ({ font: getComputedStyle(element).font, caps: getComputedStyle(element).fontVariantCaps }));
        await sidebar.locator('a[href="/settings/intelligenza"]:visible').click();
        await expect(sidebar.locator('a[aria-current="page"]:visible')).toHaveText('Intelligenza e riservatezza');
        if (width < 1024) {
            for (const child of ['/settings/ai/chatgpt', '/settings/agenti']) await expect(sidebar.locator(`a[href="${child}"]:visible`)).toHaveCount(1);
            await capture('sezioni-intelligenza', theme);
        }
        await expect(page.getByRole('heading', { level: 1, name: 'Intelligenza e riservatezza', exact: true })).toBeVisible();
        const functionsHeading = await content.getByRole('heading', { level: 2, name: 'Funzioni', exact: true }).evaluate(element => ({ font: getComputedStyle(element).font, caps: getComputedStyle(element).fontVariantCaps }));
        expect(functionsHeading).toEqual(ambulatoryHeading);
        await expect(content.getByText('Intelligenza locale', { exact: true })).toHaveCount(0);

        await (width >= 1024 ? page.getByTestId('settings-search-trigger') : page.getByTestId('settings-search-trigger-mobile')).click();
        await page.getByTestId('settings-search-input').fill('repertori');
        const result = page.getByTestId('settings-search-result-repertori');
        await expect(result.locator('[data-settings-search-trail]')).toHaveText('Avanzate › Elenchi e codifiche');
        await capture('ricerca', theme);
        await page.keyboard.press('Enter');
        await expect(page).toHaveURL(/\/settings\/repertori$/u);
        await expect(sidebar.locator('a[aria-current="page"]:visible')).toHaveText('Elenchi e codifiche');
    }
    expect(writes).toEqual([]);
});

test('Impostazioni: le ancore storiche della panoramica portano ancora alla loro pagina', async ({ page, baseURL }) => {
    if (process.env.MF085_SYNTHETIC_E2E !== '1' || !baseURL || new URL(baseURL).hostname !== '127.0.0.1') throw new Error('Runtime sintetico isolato richiesto');
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.route('**/api/siss/session-status', route => route.fulfill({ json: { status: 'unavailable', source: 'synthetic', checkpoints: [] } }));
    await bootstrapUnlockedSession(page, '1234');
    for (const [anchor, target] of [['#account', '/settings/profilo'], ['#ai', '/settings/intelligenza'], ['#backups', '/settings/backup'],
        ['#data', '/settings/repertori'], ['#operations', '/settings/diagnostica'], ['#appearance', '/settings/aspetto']]) {
        await openUnlockedDocument(page, `/settings${anchor}`);
        await expect(page).toHaveURL(new RegExp(`${target.replaceAll('/', '\\/')}$`, 'u'));
    }
    for (const anchor of ['#who-setup', '#candidati-pacchetti']) {
        await openUnlockedDocument(page, `/settings/repertori${anchor}`);
        await expect(page.locator(anchor)).toBeAttached();
    }
});

test('Fabric: titolo del piano unico e titoli interni secondo la scala di sezione', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.route('**/api/siss/session-status', route => route.fulfill({ json: { status: 'unavailable', source: 'synthetic', checkpoints: [] } }));
    await bootstrapUnlockedSession(page, '1234');
    await page.getByRole('link', { name: 'Impostazioni', exact: true }).click();
    await page.locator('a[href="/settings/intelligenza"]:visible').first().click();
    await expect(page.getByRole('heading', { level: 1 })).toHaveCount(1);
    await page.getByText('Dettagli tecnici: fornitori, sedi di esecuzione, uscite e registro', { exact: true }).click();
    for (const name of ['Sintesi, importazione e revisione del trattamento', 'Lettura dei documenti']) {
        const heading = page.getByRole('heading', { level: 3, name, exact: true });
        await expect(heading).toBeVisible();
        await expect.poll(() => heading.evaluate(element => {
            const style = getComputedStyle(element);
            return { size: Number.parseFloat(style.fontSize), weight: style.fontWeight,
                spacing: Number.parseFloat(style.letterSpacing), caps: style.fontVariantCaps };
        })).toEqual({ size: 12, weight: '600', spacing: 0.6, caps: 'all-small-caps' });
    }
});

test('Impostazioni: ogni sezione si scarica quando il medico la indica o la raggiunge da tastiera', async ({ page, baseURL }) => {
    if (process.env.MF085_SYNTHETIC_E2E !== '1' || !baseURL || new URL(baseURL).hostname !== '127.0.0.1') throw new Error('Runtime sintetico isolato richiesto');
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.route('**/api/siss/session-status', route => route.fulfill({ json: { status: 'unavailable', source: 'synthetic', checkpoints: [] } }));
    await bootstrapUnlockedSession(page, '1234');
    const sections: string[] = [];
    page.on('request', request => {
        const { pathname } = new URL(request.url());
        if (pathname.startsWith('/settings/') && request.resourceType() === 'fetch') sections.push(pathname);
    });
    await openUnlockedDocument(page, '/settings');
    await expect(page.getByTestId('settings-overview-section')).toBeVisible();
    await page.waitForLoadState('networkidle');
    expect(sections).toEqual([]);

    await page.getByTestId('settings-nav-profilo').hover();
    await expect.poll(() => sections).toContain('/settings/profilo');
    expect(new Set(sections)).toEqual(new Set(['/settings/profilo']));

    await page.getByTestId('settings-nav-aspetto').focus();
    await expect.poll(() => sections).toContain('/settings/aspetto');
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(/\/settings\/aspetto$/u);
    await expect(page.getByTestId('settings-nav-aspetto')).toHaveAttribute('aria-current', 'page');

    await page.getByTestId('settings-nav-toggle-avanzate').click();
    expect(new Set(sections)).toEqual(new Set(['/settings/profilo', '/settings/aspetto']));
    await page.getByTestId('settings-nav-ai-governance').click();
    await expect(page).toHaveURL(/\/settings\/ai\/governance$/u);
    await expect(page.getByRole('heading', { level: 1 })).toHaveCount(1);
});

const JARGON = /home.?base|\bnodo\b|canale dati/iu;

test('Impostazioni: la panoramica e le voci di primo livello parlano senza gergo tecnico', async ({ page, baseURL }) => {
    test.setTimeout(120_000);
    if (process.env.MF085_SYNTHETIC_E2E !== '1' || !process.env.MEDIFLOW_DATA_DIR || !baseURL || new URL(baseURL).hostname !== '127.0.0.1') throw new Error('Runtime sintetico isolato richiesto');
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.route('**/api/siss/session-status', route => route.fulfill({ json: { status: 'unavailable', source: 'synthetic', checkpoints: [] } }));
    await bootstrapUnlockedSession(page, '1234');
    for (const route of ['/settings', ...firstView]) {
        await openUnlockedDocument(page, route);
        await expect(page.getByRole('heading', { level: 1 })).toHaveCount(1);
        await page.waitForLoadState('networkidle').catch(() => undefined);
        const words = await page.locator('[data-runtime-settings]').evaluate(root => {
            for (const details of root.querySelectorAll('details')) details.open = true;
            for (const control of root.querySelectorAll<HTMLButtonElement>('[data-disclosure-control][aria-expanded="false"]')) control.click();
            return [...root.querySelectorAll('*')].flatMap(element => {
                const own = [...element.childNodes].filter(node => node.nodeType === Node.TEXT_NODE).map(node => node.textContent ?? '');
                return [...own, ...['aria-label', 'title', 'placeholder', 'alt'].map(name => element.getAttribute(name) ?? '')];
            }).filter(text => text.trim());
        });
        expect(words.filter(text => JARGON.test(text)), route).toEqual([]);
    }
});

test('Impostazioni: la ricerca apre il blocco che il medico cerca', async ({ page, baseURL }) => {
    test.setTimeout(120_000);
    if (process.env.MF085_SYNTHETIC_E2E !== '1' || !process.env.MEDIFLOW_DATA_DIR || !baseURL || new URL(baseURL).hostname !== '127.0.0.1') throw new Error('Runtime sintetico isolato richiesto');
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.route('**/api/siss/session-status', route => route.fulfill({ json: { status: 'unavailable', source: 'synthetic', checkpoints: [] } }));
    await bootstrapUnlockedSession(page, '1234');
    const writes: string[] = [];
    page.on('request', request => { if (['PUT', 'PATCH', 'DELETE', 'POST'].includes(request.method()) && new URL(request.url()).pathname.startsWith('/api/settings')) writes.push(request.url()); });
    const search = async (query: string, resultId: string, trail: string) => {
        await page.keyboard.press(process.platform === 'darwin' ? 'Meta+k' : 'Control+k');
        await page.getByTestId('settings-search-input').fill(query);
        const result = page.getByTestId(`settings-search-result-${resultId}`);
        await expect(result.locator('[data-settings-search-trail]')).toHaveText(trail);
        await page.keyboard.press('Enter');
    };
    await openUnlockedDocument(page, '/settings');
    await search('pin', 'accesso', 'Accesso e dispositivi › Cambio PIN');
    await expect(page).toHaveURL(/\/settings\/accesso#cambio-pin$/u);
    const pin = page.getByRole('button', { name: 'Cambio PIN', exact: true });
    await expect(pin).toHaveAttribute('aria-expanded', 'true');
    await expect(page.locator('#current-pin')).toBeVisible();
    await expect(page.getByRole('button', { name: /Passa dal PIN alla passphrase|Sblocco con passphrase/u })).toHaveAttribute('aria-expanded', 'false');

    await search('home-base', 'accesso', 'Accesso e dispositivi › iPhone e iPad');
    await expect(page).toHaveURL(/\/settings\/accesso#iphone-ipad$/u);
    await expect(page.getByTestId('settings-devices-section')).toBeInViewport();
    await expect(page.getByTestId('settings-network-mode-value')).toContainText('Collegamento');

    await search('repertori', 'repertori', 'Avanzate › Elenchi e codifiche');
    await expect(page).toHaveURL(/\/settings\/repertori$/u);
    await search('cambiare pin', 'accesso', 'Accesso e dispositivi › Cambio PIN');
    await expect(page).toHaveURL(/\/settings\/accesso#cambio-pin$/u);
    await expect(page.getByRole('button', { name: 'Cambio PIN', exact: true })).toHaveAttribute('aria-expanded', 'true');
    await search('esce dal mac', 'intelligenza', 'Intelligenza e riservatezza');
    await expect(page).toHaveURL(/\/settings\/intelligenza$/u);
    expect(writes).toEqual([]);
});
