import assert from 'node:assert/strict';
import { after, before, test, type TestContext } from 'node:test';
import { chromium, expect, type Browser, type Page } from '@playwright/test';
import { build } from 'esbuild';
import { secureLaunch } from '../../e2e/fixtures/secure-browser';

const origin = 'http://127.0.0.1:43871';
let browser: Browser;
let script: string;
let css: string;
const summary = { totalEvents: 200, outcomes: { success: 193, failure: 1, denied: 6 }, importedEvents: 200,
    importedIsTruncated: true, unattestedEvents: 2, unattestedIsTruncated: false, distinctActors: 3,
    isTruncated: true, topEventTypes: [{ eventType: 'synthetic.event', count: 40 }] };

before(async () => {
    const bundle = await build({ stdin: { loader: 'tsx', resolveDir: process.cwd(), contents: `
        import { createRoot } from 'react-dom/client';
        import './app/lume-tokens.css';
        import './app/runtime-twin.css';
        import { db } from './lib/db';
        import { checkAuthHealthRequest } from './lib/security/client-auth-api';
        import { RuntimeTwinDesignProvider } from './components/runtime-twin-design';
        import { ConfirmProvider } from './components/ui/confirm-dialog';
        import Analytics from './app/analytics/page';
        import { RepertoriArea } from './components/kree8/areas/repertori-area';
        import Services from './components/service-prescription-manager';
        import Prosthetics from './components/prosthetic-prescription-manager';
        import { useServiceRegister, useProstheticRegister } from './lib/hooks/use-patient-registers';
        const ServicePanel = () => <Services patientId="synthetic" register={useServiceRegister('synthetic')} />;
        const ProstheticPanel = () => <Prosthetics patientId="synthetic" register={useProstheticRegister('synthetic')} />;
        const views = { '/analytics': <Analytics />, '/repertori': <RepertoriArea />,
            '/prestazioni': <ServicePanel />, '/protesica': <ProstheticPanel /> };
        async function render() {
            db.setKey(await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']));
            await checkAuthHealthRequest();
            createRoot(document.getElementById('root')).render(<RuntimeTwinDesignProvider><ConfirmProvider>{views[location.pathname]}</ConfirmProvider></RuntimeTwinDesignProvider>);
        }
        void render();` },
    jsx: 'automatic', bundle: true, write: false, outfile: 'fixture/bundle.js', platform: 'browser',
    define: { 'process.env': '{}', 'process.env.NODE_ENV': '"production"' } });
    script = bundle.outputFiles.find(file => file.path.endsWith('.js'))!.text;
    css = bundle.outputFiles.find(file => file.path.endsWith('.css'))!.text;
    browser = await chromium.launch(secureLaunch({ headless: true }));
});
after(async () => browser?.close());

async function open(t: TestContext, path: string, responses: Record<string, unknown> = {}): Promise<Page> {
    const page = await browser.newPage();
    const errors: string[] = [];
    t.after(async () => { await page.close(); assert.deepEqual(errors, []); });
    const archiveGeneration = crypto.randomUUID();
    page.setDefaultTimeout(4_000);
    page.on('pageerror', error => errors.push(error.message));
    await page.route('**/*', async route => {
        const url = new URL(route.request().url());
        if (url.origin !== origin) { errors.push(url.origin); return route.abort(); }
        if (url.pathname === path) return route.fulfill({ contentType: 'text/html', body: '<!doctype html><html lang="it" data-lume="true"><meta name="viewport" content="width=device-width"><link rel="stylesheet" href="/bundle.css"><div id="root"></div><script src="/bundle.js"></script></html>' });
        if (url.pathname === '/bundle.js') return route.fulfill({ contentType: 'text/javascript', body: script });
        if (url.pathname === '/bundle.css') return route.fulfill({ contentType: 'text/css', body: css });
        if (url.pathname === '/api/auth/check') return route.fulfill({ json: { status: 'ok', archiveGeneration }, headers: { ETag: '"synthetic-account"' } });
        if (url.pathname === '/api/prosthetics/catalog/sources') return route.fulfill({ json: { sources: [] } });
        if (Object.hasOwn(responses, url.pathname)) return route.fulfill({ json: responses[url.pathname] });
        if (url.pathname.startsWith('/api/') && route.request().method() === 'GET') return route.fulfill({ json: [] });
        return route.abort();
    });
    await page.goto(origin + path);
    return page;
}

const absentCatalog = { state: 'absent', enabled: false, revision: 0, manifest: null, previousAvailable: false, searchEngine: 'fts5' };
test('Repertori distingue la lettura fallita, lo zero e il catalogo presente ma disattivato', async t => {
    const responses: Record<string, unknown> = { '/api/exemptions': { count: 3 }, '/api/prosthetics/catalog/status': { count: 2, sourceCount: 1 },
        '/api/drugs': {}, '/api/icd/catalog': absentCatalog };
    const page = await open(t, '/repertori', responses);
    await expect(page.getByRole('alert')).toContainText('Repertori non leggibili');
    responses['/api/drugs'] = { count: 0 };
    await page.getByRole('button', { name: 'Riprova' }).click();
    await expect(page.locator('header')).toContainText('5 voci indicizzate');
    const details = page.getByRole('region', { name: 'Dettaglio Farmaci AIFA' });
    await expect(details.getByRole('link', { name: 'Apri le impostazioni dei repertori' })).toHaveAttribute('href', '/settings/repertori');
    await expect(details).toContainText('Per caricare il prontuario');
    const exemptions = page.getByRole('button', { name: 'Mostra dettaglio repertorio Codifiche esenzioni' });
    await exemptions.click();
    const settings = page.getByRole('link', { name: 'Apri le impostazioni dei repertori', exact: true });
    await expect(settings).toHaveAttribute('href', '/settings/repertori');
    const who = page.getByRole('button', { name: 'Mostra dettaglio repertorio ICD-11 WHO' });
    await expect(who.locator('..')).not.toContainText('MMS');
    await who.focus(); await page.keyboard.press('Enter');
    await expect(page.getByRole('region', { name: 'Dettaglio ICD-11 WHO' })).toContainText('MMS 2026-01. WHO, CC BY-ND 3.0 IGO.');
    responses['/api/icd/catalog'] = { ...absentCatalog, state: 'ready', manifest: { releaseId: '2026-01', language: 'en', categories: 4 } };
    await page.reload();
    await expect(page.locator('header')).toContainText('2 di 4 cataloghi disponibili');
    await expect(page.locator('header')).toContainText('9 voci indicizzate');
    await expect(who.locator('..')).toContainText('Disattivato');
    responses['/api/drugs'] = { count: 8 };
    responses['/api/exemptions'] = { count: 0 };
    responses['/api/prosthetics/catalog/status'] = { count: 0, sourceCount: 0 };
    await page.reload();
    await expect(details.getByRole('link', { name: 'Apri le impostazioni dei repertori' })).toHaveAttribute('href', '/settings/repertori');
    await exemptions.click();
    await expect(settings).toHaveAttribute('href', '/settings/repertori');
    const prosthetics = page.getByRole('button', { name: 'Mostra dettaglio repertorio Protesica e ausili' });
    await prosthetics.click();
    await expect(settings).toHaveAttribute('href', '/settings/repertori');
    responses['/api/icd/catalog'] = { ...absentCatalog, state: 'ready', manifest: { releaseId: '2026-01', language: 'en' } };
    await page.reload();
    await expect(page.locator('header')).toContainText('Totale indicizzato incompleto');
    responses['/api/icd/catalog'] = absentCatalog;
    responses['/api/prosthetics/catalog/status'] = { count: 0 };
    await page.reload();
    await expect(prosthetics.locator('..')).toContainText('Stato non leggibile');
    await expect(page.locator('header')).toContainText('Totale indicizzato incompleto');
});

test('Analisi mostra gli esiti e il limite del conteggio prima di aprire la provenienza con la tastiera', async t => {
    const page = await open(t, '/analytics', { '/api/system/audit': summary });
    const audit = page.locator('#audit');
    await expect(audit.getByText('193 completati · 1 errore · 6 negati')).toBeVisible();
    await expect(audit.getByText(/primi 200 eventi locali/)).toBeVisible();
    const toggle = audit.getByRole('button', { name: 'Provenienza, autori e tipo di evento' });
    const eventCode = audit.getByText('synthetic.event', { exact: true });
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await expect(eventCode).toBeHidden();
    await toggle.focus(); await page.keyboard.press('Enter');
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await expect(eventCode).toBeVisible();
    await expect(audit.getByText('200 o più')).toBeVisible();
    await toggle.click();
    await expect(eventCode).toBeHidden();
});

for (const [path, name, details] of [
    ['/prestazioni', 'Nuova prestazione', 'Codifica, prenotazione, referto e note'],
    ['/protesica', 'Nuova voce protesica', 'Misure, fornitore, collaudo e note'],
]) {
    test(`${name} indica i tre riferimenti accettati`, async t => {
        const page = await open(t, path);
        await page.getByRole('button', { name, exact: true }).click();
        await page.getByRole('button', { name: details, exact: true }).click();
        const field = page.getByPlaceholder('Nome del file, codice dell’allegato o riferimento della pratica');
        await field.fill('allegato-sintetico.pdf');
        assert.equal(await field.inputValue(), 'allegato-sintetico.pdf');
    });
}
