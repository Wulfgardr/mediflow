import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import test from 'node:test';
import { chromium, expect, type Page, type Route } from '@playwright/test';
import { build } from 'esbuild';
import postcss from 'postcss';
import tailwind from '@tailwindcss/postcss';
import { secureLaunch } from '../e2e/fixtures/secure-browser';
import { clinicalInkMs, recordUndoMs } from '../lib/ui/clinical-tactile';

const origin = 'http://127.0.0.1:48976';
const entry = resolve('tests/clinical-tactile/browser.tsx');
const boundaries: Record<string, string> = {
    'next/link': 'FixtureLink as default', 'next/navigation': 'useRouter, usePathname',
    '@/components/security-provider': 'useSecurity',
    '@/lib/agent-incoming': 'currentDecisions, decideAgentVisitItem, canDiscardIncomingAgentVisit, readIncomingAgentPdf, stageNewAgentVisitItem, unused as agentIncomingSnapshot, unused as AGENT_UNANSWERED, unused as refreshAgentIncoming, unused as keepNewPatientIdentity, unused as chooseAgentRecipient, unused as discardIncomingAgentVisit, unused as applyReviewedAgentVisits, unused as applyReviewedAgentVisitAndCreatePatient',
    './document-viewer-preview.ts': 'readDocumentPreview, releaseDocumentPreview',
};

async function bundle() {
    const script = await build({ entryPoints: [entry], bundle: true, write: false, outfile: 'fixture.js', platform: 'browser',
        jsx: 'automatic', format: 'esm', logLevel: 'silent', define: { 'process.env.NODE_ENV': '"production"' },
        plugins: [{ name: 'synthetic-transport', setup(builder) {
            builder.onResolve({ filter: /.*/ }, ({ path }) => Object.hasOwn(boundaries, path) ? { path, namespace: 'fixture' } : undefined);
            builder.onLoad({ filter: /.*/, namespace: 'fixture' }, ({ path }) => ({ contents: `export { ${boundaries[path]} } from ${JSON.stringify(entry)}`, resolveDir: process.cwd() }));
        } }],
    });
    const file = resolve('app/globals.css');
    const globals = await postcss([tailwind()]).process(await readFile(file, 'utf8'), { from: file });
    return { js: script.outputFiles.find(f => f.path.endsWith('.js'))!.text,
        css: globals.css + script.outputFiles.find(f => f.path.endsWith('.css'))!.text };
}

function hold(page: Page, path: string) {
    const request = Promise.withResolvers<Route>();
    return page.route(origin + path, route => { request.resolve(route); }, { times: 1 }).then(() => request);
}

test('decisioni e cartelle nella postazione Web', { timeout: 55_000 }, async t => {
    const assets = await bundle();
    const browser = await chromium.launch(secureLaunch({ headless: true }));
    t.after(() => browser.close());
    async function open(reducedMotion: 'reduce' | 'no-preference' = 'no-preference', search = '') {
        const page = await browser.newPage({ reducedMotion, viewport: { width: 1280, height: 900 } });
        const errors: string[] = [];
        page.on('pageerror', err => errors.push(err.message));
        await page.route('**/*', async route => {
            const { origin: host, pathname } = new URL(route.request().url());
            if (host !== origin) return route.abort();
            if (pathname === '/') return route.fulfill({ contentType: 'text/html', body: '<!doctype html><html lang="it"><link rel="stylesheet" href="/fixture.css"><div id="root"></div><script type="module" src="/fixture.js"></script></html>' });
            if (pathname === '/fixture.js') return route.fulfill({ contentType: 'text/javascript', body: assets.js });
            if (pathname === '/fixture.css') return route.fulfill({ contentType: 'text/css', body: assets.css });
            if (pathname === '/api/auth/check') return route.fulfill({ json: { status: 'ok', hasSession: true, archiveGeneration: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' }, headers: { ETag: '"synthetic"' } });
            if (pathname.startsWith('/api/patients/')) return route.fulfill({ json: { id: pathname.split('/').at(-1), lastName: 'Sintetica', firstName: pathname.split('/').at(-1) } });
            return route.abort();
        });
        await page.addInitScript(() => {
            Object.defineProperty(navigator, 'vibrate', { value: (ms: number) => { document.documentElement.dataset.pulse = String(ms); return true; } });
            window.addEventListener('prefetch', event => { document.documentElement.dataset.prefetch = (event as CustomEvent<string>).detail; });
        });
        await page.goto(origin + '/' + search);
        try { await expect(page.getByRole('button', { name: 'Tieni', exact: true }).first()).toBeVisible({ timeout: 4000 }); }
        catch (error) { throw new Error(errors.join('\n') || 'La coda non si è aperta', { cause: error }); }
        return page;
    }

    for (const motion of ['no-preference', 'reduce'] as const) await t.test(`la correzione sopravvive al rifiuto e riceve il sigillo solo dopo la risposta (${motion})`, async () => {
        const page = await open(motion);
        try {
            const row = page.getByRole('article').filter({ hasText: 'Farmaco sintetico' });
            await row.getByRole('button', { name: 'Correggi' }).click();
            const dose = row.getByLabel('Posologia');
            await dose.fill('Dose corretta');
            const submit = row.getByRole('button', { name: 'Tieni corretta' });
            const refusal = await hold(page, '/decision');
            await submit.click();
            const saving = row.locator('[data-decision="saving"]');
            await expect(saving).toHaveText('In salvataggio…');
            await expect(page.locator('[data-ink="dry"]')).toHaveCount(0);
            await (await refusal.promise).fulfill({ status: 409 });
            await expect(row.getByRole('alert')).toHaveText('Decisione non confermata.');
            await expect(dose).toHaveValue('Dose corretta');
            await expect(submit).toBeEnabled();
            const success = await hold(page, '/decision');
            await submit.click();
            const request = await success.promise;
            assert.equal(request.request().postDataJSON().correction.dosage, 'Dose corretta');
            await page.clock.install();
            await page.clock.pauseAt(new Date(Date.now() + 1000));
            await request.fulfill({ json: {} });
            const ink = row.locator('[data-decision="committed"]');
            await expect(ink).toHaveText('Corretta in scheda');
            await expect(row.getByText('Farmaco sintetico · Dose corretta', { exact: true })).toBeVisible();
            await expect(row.getByRole('definition').filter({ hasText: 'Dose corretta' })).toHaveCount(1);
            await expect(row).not.toContainText('Dose iniziale');
            const animation = await ink.locator('.lume-point').evaluate(node => getComputedStyle(node).animationName);
            assert.equal(animation === 'none', motion === 'reduce');
            assert.equal(await page.locator('html').getAttribute('data-pulse'), motion === 'reduce' ? null : '10');
            await page.clock.runFor(clinicalInkMs - 1);
            await expect(ink).toHaveCount(1);
            await page.clock.runFor(1);
            await expect(row).toHaveCount(0);
            await expect(page.getByRole('region', { name: 'Voci decise' })).toContainText('Corretta in scheda');
        } finally { await page.close(); }
    });

    await t.test('la ricevuta riporta il valore e l’unità della correzione confermata', async () => {
        const page = await open('no-preference', '?observation');
        try {
            const row = page.getByRole('article');
            await row.getByRole('button', { name: 'Correggi' }).click();
            await row.getByLabel('Valore', { exact: true }).fill('1000');
            await row.getByLabel('Codice unità').fill('mg');
            const pending = await hold(page, '/decision');
            await row.getByRole('button', { name: 'Tieni corretta' }).click();
            const request = await pending.promise;
            await page.clock.install();
            await page.clock.pauseAt(new Date(Date.now() + 500));
            await request.fulfill({ json: {} });
            await expect(row.locator('[data-decision="committed"]')).toHaveText('Corretta in scheda');
            await expect(row.getByText('Misura sintetica · 1000 mg', { exact: true })).toBeVisible();
            await expect(row.getByText('mg', { exact: true })).toBeVisible();
            await expect(row).not.toContainText('grammi');
        } finally { await page.close(); }
    });

    await t.test('la prima visita conserva solo una scelta locale reversibile', async () => {
        const page = await open('no-preference', '?first');
        try {
            let posts = 0;
            page.on('request', request => { if (request.method() === 'POST') posts++; });
            const row = page.getByRole('article');
            await row.getByRole('button', { name: 'Tieni', exact: true }).click();
            await expect(row.getByText('Da tenere')).toBeVisible();
            await expect(page.locator('[data-decision], [data-ink="dry"]')).toHaveCount(0);
            await row.getByRole('button', { name: 'Annulla scelta' }).click();
            await expect(row.getByRole('button', { name: 'Tieni', exact: true })).toBeVisible();
            assert.equal(posts, 0);
        } finally { await page.close(); }
    });

    await t.test('l’ultima decisione rimane leggibile anche dopo la rilettura della coda vuota', async () => {
        const page = await open();
        try {
            await page.route(origin + '/decision', route => route.fulfill({ json: {} }));
            await page.getByRole('article').getByRole('button', { name: 'Tieni' }).click();
            await expect(page.getByRole('region', { name: 'Voci decise' })).toContainText('In scheda');
            const last = await hold(page, '/decision');
            await page.getByRole('button', { name: 'Scarta', exact: true }).click();
            await page.clock.install();
            await page.clock.pauseAt(new Date(Date.now() + 500));
            await (await last.promise).fulfill({ json: {} });
            await expect(page.getByRole('region', { name: 'PDF della visita' }).locator('[data-decision="committed"]')).toHaveText('Scartata');
            await expect(page.getByText('Nessuna visita in attesa')).toHaveCount(0);
            await page.clock.runFor(clinicalInkMs);
            await expect(page.getByText('Nessuna visita in attesa')).toBeVisible();
            await expect(page.getByRole('status').filter({ hasText: 'Visita completata e tolta dalla coda.' })).toBeVisible();
            await expect(page.getByRole('status').filter({ hasText: 'Visita completata e tolta dalla coda.' })).toBeFocused();
        } finally { await page.close(); }
    });

    await t.test('WUL-976: ogni Tieni chiude l’attesa con un esito visibile, anche se la rete cade', async () => {
        const page = await open();
        try {
            const row = page.getByRole('article').filter({ hasText: 'Farmaco sintetico' });
            const keep = row.getByRole('button', { name: 'Tieni', exact: true });
            const failing = await hold(page, '/decision');
            await keep.click();
            await expect(row.locator('[data-decision="saving"]')).toHaveText('In salvataggio…');
            await (await failing.promise).abort('internetdisconnected');
            await expect(page.locator('[data-decision]')).toHaveCount(0);
            await expect(page.getByRole('alert').filter({ hasText: 'La voce non è stata salvata. Riprova.' })).toBeVisible();
            await expect(keep).toBeEnabled();
            await page.route(origin + '/decision', route => route.fulfill({ json: {} }));
            await keep.click();
            await expect(page.getByRole('region', { name: 'Voci decise' }).filter({ hasText: 'ne resta 1' })).toBeVisible();
            await page.getByRole('button', { name: 'Tieni', exact: true }).click();
            await expect(page.getByText('Nessuna visita in attesa')).toBeVisible();
            await expect(page.getByRole('status').filter({ hasText: 'Visita completata e tolta dalla coda.' })).toBeVisible();
            await expect(page.getByRole('status').filter({ hasText: 'Visita completata e tolta dalla coda.' })).toBeFocused();
        } finally { await page.close(); }
    });

    await t.test('chi passa a un altro comando mentre salva mantiene il focus dopo l’ultima decisione', async () => {
        const page = await open();
        try {
            await page.route(origin + '/decision', route => route.fulfill({ json: {} }));
            await page.getByRole('article').getByRole('button', { name: 'Tieni' }).click();
            await expect(page.getByRole('region', { name: 'Voci decise' })).toContainText('In scheda');
            const pending = await hold(page, '/decision');
            await page.getByRole('button', { name: 'Scarta', exact: true }).click();
            const request = await pending.promise;
            const lock = page.getByRole('button', { name: 'Blocca', exact: true }).last();
            await lock.focus();
            await expect(lock).toBeFocused();
            await request.fulfill({ json: {} });
            await expect(page.getByText('Nessuna visita in attesa')).toBeVisible();
            await expect(lock).toBeFocused();
        } finally { await page.close(); }
    });

    await t.test('Blocca ritira anche una decisione che riceve la risposta a schermata chiusa', async () => {
        const page = await open();
        try {
            const pending = await hold(page, '/decision');
            await page.getByRole('article').getByRole('button', { name: 'Tieni' }).click();
            await expect(page.locator('[data-decision="saving"]')).toBeVisible();
            await page.getByRole('button', { name: 'Blocca', exact: true }).last().click();
            await expect(page.getByText('Sessione bloccata')).toBeVisible();
            const finished = page.waitForResponse(origin + '/decision');
            await (await pending.promise).fulfill({ json: {} });
            await (await finished).finished();
            await expect(page.locator('[data-decision]')).toHaveCount(0);
            assert.equal(await page.locator('html').getAttribute('data-pulse'), null);
        } finally { await page.close(); }
    });

    await t.test('il menu di navigazione tollera un breve vuoto di focus e chiude subito su Escape', async () => {
        const page = await open();
        try {
            const nav = page.getByRole('navigation', { name: 'Sezioni della vista' });
            await nav.getByRole('button', { name: 'Altro' }).click();
            const item = nav.getByRole('menuitem');
            await expect(item).toBeFocused();
            await page.clock.install();
            await page.clock.pauseAt(new Date(Date.now() + 500));
            const blur = () => item.evaluate(node => { if (node instanceof HTMLElement) node.blur(); });
            await blur();
            await page.clock.runFor(139);
            await item.focus();
            await page.clock.runFor(140);
            await expect(item).toBeFocused();
            await blur();
            await page.clock.runFor(139);
            await expect(item).toHaveCount(1);
            await page.clock.runFor(1);
            await expect(item).toHaveCount(0);
            await nav.getByRole('button', { name: 'Altro' }).press('Enter');
            await item.press('Escape');
            await expect(item).toHaveCount(0);
        } finally { await page.close(); }
    });

    await t.test('chiusura, ripristino, scadenza, prefetch e blocco nello stesso evento', async () => {
        const page = await open();
        try {
            const bar = page.getByRole('navigation', { name: 'Cartelle aperte' });
            for (const id of ['one', 'two', 'three']) await page.getByRole('button', { name: id, exact: true }).click();
            const tabs = bar.locator(':scope > [data-active]');
            await expect(tabs).toHaveCount(3);
            await bar.evaluate(node => { node.style.maxWidth = '245px'; });
            await expect.poll(() => bar.evaluate(node => {
                const active = node.querySelector('[data-active="true"]')!.getBoundingClientRect();
                const bounds = node.getBoundingClientRect();
                return active.left >= bounds.left - 1 && active.right <= bounds.right + 1;
            })).toBe(true);
            const other = bar.getByRole('link', { name: 'Sintetica One', exact: true });
            await page.clock.install();
            await page.clock.pauseAt(new Date(Date.now() + 500));
            await other.dispatchEvent('pointerenter', { pointerType: 'mouse' });
            await page.clock.runFor(80);
            await other.dispatchEvent('pointerleave', { pointerType: 'mouse' });
            await page.clock.runFor(20);
            assert.equal(await page.locator('html').getAttribute('data-prefetch'), null);
            await other.focus();
            await page.clock.runFor(90);
            await expect(page.locator('html')).toHaveAttribute('data-prefetch', '/patients/one/modules');
            await bar.getByRole('button', { name: 'Chiudi cartella 2' }).dispatchEvent('click');
            await expect(tabs).toHaveCount(2);
            await page.getByRole('button', { name: 'Annulla', exact: true }).dispatchEvent('click');
            await expect(tabs).toHaveText(['Sintetica One', 'Sintetica Two', 'Sintetica Three']);
            await bar.getByRole('link', { name: 'Chiudi cartella 3' }).dispatchEvent('click');
            await expect(page).toHaveURL(/area=incarico$/);
            await page.getByRole('link', { name: 'Annulla' }).dispatchEvent('click');
            await expect(page).toHaveURL(/patients\/three\/modules$/);
            await bar.getByRole('button', { name: 'Chiudi cartella 1' }).dispatchEvent('click');
            await page.clock.runFor(recordUndoMs);
            await expect(page.getByText('Cartella chiusa')).toHaveCount(0);
            await bar.getByRole('button', { name: 'Chiudi cartella 1' }).dispatchEvent('click');
            await expect(page.getByText('Cartella chiusa')).toBeVisible();
            await page.getByRole('button', { name: 'Blocca', exact: true }).last().dispatchEvent('click');
            await expect(page.locator('html')).toHaveAttribute('data-lock-same-event', 'true');
            await expect(page.getByText('Sessione bloccata')).toBeVisible();
            await expect(page.getByText('Annulla', { exact: true })).toHaveCount(0);
        } finally { await page.close(); }
    });

    await t.test('il pannello di anteprima mantiene la geometria durante la lettura', async () => {
        const page = await open();
        try {
            const ready = await hold(page, '/preview');
            await page.getByRole('region', { name: 'PDF della visita' }).getByRole('button').first().click();
            const loading = page.getByTestId('document-preview-loading');
            await expect(loading).toBeVisible();
            const bounds = await loading.boundingBox();
            assert.ok(bounds && bounds.height > 100 && bounds.width > 100);
            await page.evaluate(() => {
                const observer = new PerformanceObserver(list => {
                    const entries = list.getEntries() as (PerformanceEntry & { value: number })[];
                    document.documentElement.dataset.shifts = String(Number(document.documentElement.dataset.shifts) + entries.reduce((sum, item) => sum + item.value, 0));
                });
                document.documentElement.dataset.shifts = '0';
                observer.observe({ type: 'layout-shift' });
            });
            await (await ready.promise).fulfill({ body: 'Testo sintetico' });
            const text = page.getByTestId('document-preview-text');
            await expect(text).toBeVisible();
            assert.deepEqual(await text.boundingBox(), bounds);
            await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
            assert.equal(await page.locator('html').getAttribute('data-shifts'), '0');
        } finally { await page.close(); }
    });
});
