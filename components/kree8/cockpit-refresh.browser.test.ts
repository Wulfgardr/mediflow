import assert from 'node:assert/strict';
import { after, before, test, type TestContext } from 'node:test';
import { chromium, expect, type Browser, type Page } from '@playwright/test';
import { build } from 'esbuild';
import { secureLaunch } from '../../e2e/fixtures/secure-browser';

declare global { interface Window { reread(table: string): void; pushed?: string[] } }

const origin = 'http://127.0.0.1:43873';
let browser: Browser;
let script: string;
let css: string;

before(async () => {
    const bundle = await build({ stdin: { loader: 'tsx', resolveDir: process.cwd(), contents: `
        import { useEffect, useState } from 'react';
        import { createRoot } from 'react-dom/client';
        import './app/lume-tokens.css';
        import './app/runtime-twin.css';
        import { db } from './lib/db';
        import { notifyDbChange } from './lib/live-query';
        import { checkAuthHealthRequest } from './lib/security/client-auth-api';
        import { RuntimeTwinDesignProvider } from './components/runtime-twin-design';
        import { ConfirmProvider } from './components/ui/confirm-dialog';
        import { ToastProvider } from './components/ui/toast-provider';
        import { PrivacyProvider } from './components/privacy-provider';
        import { Kree8ClinicalCockpit } from './components/kree8/kree8-clinical-cockpit';
        const replaceState = history.replaceState.bind(history);
        function Home() {
            const [search, setSearch] = useState(location.search);
            useEffect(() => { history.replaceState = (...args) => { replaceState(...args); setSearch(location.search); }; }, []);
            const params = new URLSearchParams(search);
            return <Kree8ClinicalCockpit initialArea={params.get('area')} initialPatientId={params.get('paziente') ?? undefined} />;
        }
        window.reread = table => notifyDbChange(table);
        async function render() {
            db.setKey(await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']));
            await checkAuthHealthRequest();
            createRoot(document.getElementById('root')).render(<RuntimeTwinDesignProvider><PrivacyProvider><ToastProvider><ConfirmProvider><Home /></ConfirmProvider></ToastProvider></PrivacyProvider></RuntimeTwinDesignProvider>);
        }
        void render();` },
    jsx: 'automatic', bundle: true, write: false, outfile: 'fixture/bundle.js', platform: 'browser',
    plugins: [{ name: 'navigation', setup(b) {
        b.onResolve({ filter: /^next\/navigation$/ }, () => ({ path: 'navigation', namespace: 'fixture' }));
        b.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({ contents: 'const router={push(href){(window.pushed??=[]).push(href)},replace(){},prefetch(){}};export const useRouter=()=>router;export const usePathname=()=>"/";export const useSearchParams=()=>new URLSearchParams(location.search);' }));
    } }],
    define: { 'process.env': '{}', 'process.env.NODE_ENV': '"production"' } });
    script = bundle.outputFiles.find(file => file.path.endsWith('.js'))!.text;
    css = bundle.outputFiles.find(file => file.path.endsWith('.css'))!.text;
    browser = await chromium.launch(secureLaunch({ headless: true }));
});
after(async () => browser?.close());

const patients = Array.from({ length: 40 }, (_, index) => ({ id: `synthetic-${index}`, firstName: 'Persona', lastName: 'Prova ' + String(index).padStart(2, '0'),
    taxCode: `SYNTHETIC${index}`, birthDate: null, isArchived: false, status: 'active', diagnoses: [], version: 1,
    createdAt: '2026-10-20T12:00:00.000Z', updatedAt: new Date(Date.UTC(2026, 9, 20, 12, 0, 60 - index)).toISOString() }));
const today = new Date(new Date().setHours(9, 0, 0, 0)).toISOString();

async function open(t: TestContext, search: string, cookie = true) {
    const page = await browser.newPage({ viewport: { width: 1024, height: 800 } });
    const errors: string[] = [];
    t.after(async () => { await page.close(); assert.deepEqual(errors, []); });
    page.setDefaultTimeout(4_000);
    page.on('pageerror', error => errors.push(error.message));
    const archiveGeneration = crypto.randomUUID();
    const server: { status: number; held: string; release: () => void; wait?: Promise<void> } = { status: 200, held: '', release: () => {} };
    const hold = (path: string) => { server.held = path; server.wait = new Promise<void>(resolve => { server.release = () => { server.held = ''; resolve(); }; }); };
    const rows: Record<string, unknown[]> = { '/api/patients': patients,
        '/api/checkups': [{ id: 'check-a', patientId: patients[0]!.id, title: 'Controllo inventato', date: today, status: 'pending', version: 1 }],
        '/api/entries': [{ id: 'entry-a', patientId: patients[0]!.id, title: 'Voce prova', content: 'Testo inventato', date: today, type: 'note', attachments: [], version: 1 }] };
    if (cookie) await page.context().addCookies([{ name: 'ambulatory_id', value: 'synthetic', url: origin }]);
    await page.route('**/*', async route => {
        const url = new URL(route.request().url());
        if (url.origin !== origin) { errors.push(url.origin); return route.abort(); }
        if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: '<!doctype html><html lang="it" data-lume="true"><link rel="stylesheet" href="/bundle.css"><style>.sr-only{position:absolute;width:1px;height:1px;overflow:hidden}</style><div id="root"></div><script src="/bundle.js"></script></html>' });
        if (url.pathname === '/bundle.js') return route.fulfill({ contentType: 'text/javascript', body: script });
        if (url.pathname === '/bundle.css') return route.fulfill({ contentType: 'text/css', body: css });
        if (url.pathname === '/api/auth/check') return route.fulfill({ json: { status: 'ok', archiveGeneration }, headers: { ETag: '"synthetic-account"' } });
        if (url.pathname === '/api/system/territorial-packs') return route.fulfill({ json: { schemaVersion: 'mediflow.territorial-packs.v1', status: 'ready', preset: 'core+it+lom', revision: 1 } });
        if (url.pathname === server.held) await server.wait;
        if (url.pathname === '/api/patients' && server.status !== 200) return route.fulfill({ status: server.status, json: { error: 'SYNTHETIC' } });
        if (url.pathname.startsWith('/api/') && route.request().method() === 'GET') return route.fulfill({ json: rows[url.pathname] ?? (url.pathname.startsWith('/api/patients/') ? patients.find(row => url.pathname.endsWith(`/${row.id}`)) : []) });
        return route.abort();
    });
    return { page, server, hold, start: () => page.goto(`${origin}/${search}`), reread: (table: string) => page.evaluate(value => window.reread(value), table) };
}

const top = (page: Page, selector: string) => page.locator(selector).first().evaluate(element => element.getBoundingClientRect().top);

for (const cookie of [true, false]) for (const { search, row, endpoint, notice } of [
    { search: '?area=turno', row: '[data-record-tray="appuntamenti"] li', endpoint: '/api/checkups', notice: 'Aggiornamento in corso. Sono mostrati gli ultimi appuntamenti letti.' },
    { search: '?area=turno', row: '[data-record-tray="diario-recente"] li', endpoint: '/api/entries', notice: 'Aggiornamento in corso. Sono mostrate le ultime voci lette.' },
    { search: '?area=diario', row: '[data-testid="lume-diario-entry"]', endpoint: '/api/entries', notice: 'Aggiornamento del diario in corso. Sono mostrate le ultime voci lette.' },
]) test(`${search} ${endpoint}, ambulatorio ${cookie ? 'scelto' : 'predefinito'}: la rilettura non sposta le righe`, async t => {
    const { page, hold, server, start } = await open(t, search, cookie);
    hold(endpoint);
    await start();
    await expect(page.locator('[data-view-state="loading"]')).toHaveCount(1);
    server.release();
    await expect(page.locator(row)).toHaveCount(1);
    await expect(page.locator('[data-view-state="loading"]')).toHaveCount(0);
    const before = await top(page, row);
    hold(endpoint);
    await page.getByRole('button', { name: 'Aggiorna', exact: true }).click();
    const status = page.getByRole('status').filter({ hasText: notice });
    await expect(status).toBeVisible();
    assert.equal(await top(page, row), before);
    const heading = await page.locator('[aria-busy="true"] > h2').first().evaluate(element => { const range = document.createRange(); range.selectNodeContents(element); const { right, bottom } = range.getBoundingClientRect(); return { right, bottom }; });
    const shown = (await status.boundingBox())!;
    assert.ok(shown.x > heading.right && shown.y < heading.bottom && shown.x + shown.width <= 1024);
    server.release();
    await expect(status).toHaveCount(0);
    assert.equal(await top(page, row), before);
});

for (const cookie of [true, false]) test(`Pazienti, ambulatorio ${cookie ? 'scelto' : 'predefinito'}: la rilettura tiene elenco, scorrimento e anteprima; una lettura fallita li toglie`, async t => {
    const { page, hold, server, start, reread } = await open(t, '?area=incarico', cookie);
    await start();
    const list = page.getByTestId('lume-patient-list');
    await expect(list).toBeVisible();
    await list.evaluate(element => { element.scrollTop = 600; });
    const scrolled = await list.evaluate(element => element.scrollTop);
    assert.ok(scrolled > 0);
    hold('/api/patients');
    const requested = page.waitForRequest(request => new URL(request.url()).pathname === '/api/patients');
    await reread('patients');
    await requested;
    await expect(page.getByText('40 risultati', { exact: true })).toBeVisible();
    await expect(page.getByTestId('lume-patient-lens')).toBeVisible();
    assert.equal(await list.evaluate(element => element.scrollTop), scrolled);
    server.status = 503;
    server.release();
    await expect(page.getByRole('alert')).toContainText('Lista pazienti non disponibile');
    await expect(list).toHaveCount(0);
    server.status = 200;
    hold('/api/patients');
    const retried = page.waitForRequest(request => new URL(request.url()).pathname === '/api/patients');
    await page.getByRole('button', { name: 'Riprova', exact: true }).click();
    await retried;
    await expect(page.getByRole('status', { name: 'Caricamento pazienti', exact: true })).toBeVisible();
    await expect(list).toHaveCount(0);
    server.release();
    await expect(list).toBeVisible();
});

for (const area of ['turno', 'diario']) test(`${area}: con l’ambulatorio predefinito le righe non restano se la lettura dei pazienti fallisce`, async t => {
    const { page, hold, server, start } = await open(t, `?area=${area}`, false);
    await start();
    const rows = page.locator('[data-record-tray] li, [data-testid="lume-diario-entry"]');
    await expect(rows).toHaveCount(area === 'turno' ? 2 : 1);
    server.status = 503;
    await page.getByRole('button', { name: 'Aggiorna', exact: true }).click();
    await expect(page.getByRole('alert').first()).toBeVisible();
    await expect(rows).toHaveCount(0);
    server.status = 200;
    hold('/api/patients');
    const retried = page.waitForRequest(request => new URL(request.url()).pathname === '/api/patients');
    await page.getByRole('button', { name: 'Riprova', exact: true }).first().click();
    await retried;
    await expect(page.locator('[data-view-state="loading"]').first()).toBeVisible();
    await expect(rows).toHaveCount(0);
    server.release();
    await expect(rows).toHaveCount(area === 'turno' ? 2 : 1);
});

for (const area of ['incarico', 'turno', 'diario']) test(`${area}: scegliere un ambulatorio al posto del predefinito toglie le righe in rilettura`, async t => {
    const { page, hold, server, start } = await open(t, `?area=${area}`, false);
    await start();
    const rows = page.locator('[data-testid="lume-patient-row"], [data-record-tray] li, [data-testid="lume-diario-entry"]');
    await expect(rows.first()).toBeVisible();
    await page.context().addCookies([{ name: 'ambulatory_id', value: 'synthetic-b', url: origin }]);
    hold('/api/patients');
    await page.evaluate(() => window.reread('patients'));
    await expect(rows).toHaveCount(0);
    server.release();
});

test('Pazienti: con pagina ritirata le righe non restano', async t => {
    const retired = await open(t, '?area=incarico');
    await retired.start();
    await expect(retired.page.getByTestId('lume-patient-list')).toBeVisible();
    await retired.page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true })));
    await expect(retired.page.getByTestId('lume-patient-list')).toHaveCount(0);
});

test('Pazienti: la lettura dei controlli non sposta le righe e il suo errore resta visibile', async t => {
    const { page, hold, server, start } = await open(t, '?area=incarico');
    hold('/api/checkups');
    await start();
    const row = '[data-testid="lume-patient-row"]';
    await expect(page.locator(row).first()).toContainText('Lettura controlli…');
    await expect(page.getByRole('status').filter({ hasText: 'Lettura dei controlli in corso…' })).toHaveCount(1);
    const before = await top(page, row);
    server.release();
    await expect(page.locator(row).first()).toContainText('Controllo inventato');
    assert.equal(await top(page, row), before);
    await page.route('**/api/checkups*', route => route.fulfill({ status: 503, json: { error: 'SYNTHETIC' } }));
    await page.evaluate(() => window.reread('checkups'));
    await expect(page.getByRole('alert')).toContainText('Impossibile leggere i controlli');
    await expect(page.getByRole('button', { name: 'Riprova controlli', exact: true })).toBeVisible();
});

test('SISS: dopo la ricarica resta il paziente scelto, non il primo della lista', async t => {
    const { page, start } = await open(t, `?area=incarico&paziente=${patients[1]!.id}`);
    await start();
    await page.getByRole('searchbox', { name: 'Cerca nella lista pazienti' }).fill('Prova 07');
    await expect(page.getByTestId('lume-patient-lens')).toContainText('Prova 07');
    await page.getByRole('button', { name: 'Altre azioni paziente' }).click();
    await page.getByRole('menuitem', { name: 'Prepara SISS' }).click();
    const title = page.getByRole('heading', { level: 1 });
    await expect(title).toBeFocused();
    await expect(page).toHaveURL(/area=handoff&paziente=synthetic-7$/u);
    await page.reload();
    await expect(page.getByTestId('lume-handoff-case')).toContainText('Prova 07');
    await page.getByRole('button', { name: 'Documenti', exact: true }).click();
    await expect(page.getByTestId('lume-review-case')).toContainText('Prova 07');
    await expect(page).toHaveURL(/area=revisione&paziente=synthetic-7$/u);
});

for (const area of ['handoff', 'revisione', 'scheda']) test(`${area}: senza paziente chiede di sceglierlo, senza elenco non afferma nulla`, async t => {
    const { page, hold, server, start } = await open(t, `?area=${area}`);
    const claims = page.getByText(/CF richiesto|Non risultano evidenze|Caso non selezionato|Nessun paziente selezionato/u);
    hold('/api/patients');
    await start();
    await expect(page.getByText('Caricamento pazienti', { exact: true })).toBeVisible();
    await expect(claims).toHaveCount(0);
    server.status = 503;
    server.release();
    await expect(page.getByRole('alert')).toContainText('Lista pazienti non disponibile');
    await expect(claims).toHaveCount(0);
    server.status = 200;
    await page.getByRole('button', { name: 'Riprova', exact: true }).click();
    await expect(page.getByText('Nessun paziente selezionato', { exact: true })).toBeVisible();
    await expect(page.getByRole('heading', { level: 1 })).toBeFocused();
    await expect(page.getByText(/Prova/u)).toHaveCount(0);
    await expect(page.getByRole('navigation', { name: 'Sezioni del paziente' })).toHaveCount(0);
    assert.deepEqual(await page.evaluate(() => window.pushed ?? []), []);
    await page.getByRole('button', { name: 'Scegli paziente', exact: true }).click();
    await expect(page.getByTestId('lume-patient-list')).toBeVisible();
});
