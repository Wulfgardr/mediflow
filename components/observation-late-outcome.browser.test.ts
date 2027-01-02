import assert from 'node:assert/strict';
import { after, before, describe, test, type TestContext } from 'node:test';
import { chromium, expect, type Browser, type Page, type Route } from '@playwright/test';
import { build } from 'esbuild';
import { secureLaunch } from '../e2e/fixtures/secure-browser';

let browser: Browser;
let script: string;
before(async () => {
    const bundle = await build({
        stdin: { contents: `import {useState} from 'react';import {createRoot} from 'react-dom/client';import {flushSync} from 'react-dom';
import {db} from './lib/db';
import {readPatientSection} from './lib/patient-opening';
import {useLiveQueryState} from './lib/live-query';
import {observeArchiveGeneration} from './lib/security/client-auth-api';
import {ConfirmProvider} from './components/ui/confirm-dialog';
import {ToastProvider} from './components/ui/toast-provider';
import {PrivacyProvider} from './components/privacy-provider';
import ObservationManager from './components/observation-manager';
function Sheet({id}) {
  const {data,loading,error,refresh} = useLiveQueryState(() => readPatientSection(id,'observations'), [id], undefined, ['observations']);
  return <section aria-label={id}><ObservationManager patientId={id} records={data} observationsLoading={loading} observationsError={error} refresh={refresh} /></section>;
}
function App() {
  const [id,setId] = useState('patient-a');
  window.show = next => flushSync(() => setId(next));
  return id && <Sheet key={id} id={id} />;
}
window.newSession = async () => db.setKey(await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt','decrypt']));
window.endSession = () => db.setKey(null);
void window.newSession().then(() => {
  observeArchiveGeneration('00000000-0000-4000-8000-000000000001');
  createRoot(document.getElementById('root')).render(<PrivacyProvider><ToastProvider><ConfirmProvider><App /></ConfirmProvider></ToastProvider></PrivacyProvider>);
});`, resolveDir: process.cwd(), loader: 'tsx' },
        bundle: true, write: false, outfile: 'fixture/bundle.js', platform: 'browser', format: 'iife',
        plugins: [{ name: 'navigation', setup(b) {
            b.onResolve({ filter: /^next\/navigation$/ }, () => ({ path: 'navigation', namespace: 'fixture' }));
            b.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({ contents: `export const usePathname=()=>'/';export const useParams=()=>({});export const useRouter=()=>({});export const useSearchParams=()=>new URLSearchParams();` }));
        } }],
        jsx: 'automatic', loader: { '.css': 'empty' },
        define: { 'process.env': '{}', 'process.env.NODE_ENV': '"production"', 'import.meta.url': '"http://127.0.0.1/bundle.js"' },
    });
    script = bundle.outputFiles.find(file => file.path.endsWith('.js'))!.text;
    browser = await chromium.launch(secureLaunch({ headless: true }));
});
after(async () => { await browser?.close(); });

type Row = { id: string; patientId: string; value: unknown; version: number; [field: string]: unknown };
type Reply = (route: Route, store: () => { status: number; json: unknown }) => Promise<unknown>;
const delivered: Reply = (route, store) => route.fulfill(store());
const replyLost: Reply = (route, store) => { store(); return route.abort('failed'); };
const neverArrived: Reply = route => route.abort('failed');

async function sheet(t: TestContext) {
    const page = await browser.newPage();
    t.after(() => page.close());
    const rows: Row[] = [], sent: Row[] = [], network = { reply: delivered };
    await page.route('http://127.0.0.1/**', async route => {
        const url = new URL(route.request().url());
        if (!url.pathname.startsWith('/api/')) return route.fulfill({ contentType: 'text/html; charset=utf-8', body: `<div id="root"></div><script>${script}</script>` });
        assert.equal(url.pathname, '/api/observations');
        if (route.request().method() === 'GET') return route.fulfill({ json: rows.filter(row => row.patientId === url.searchParams.get('patientId')) });
        const row: Row = { ...route.request().postDataJSON(), version: 1 };
        sent.push(row);
        return network.reply(route, () => {
            if (rows.some(stored => stored.id === row.id)) return { status: 409, json: { error: 'Conflict' } };
            rows.push(row);
            return { status: 201, json: { id: row.id, version: 1 } };
        });
    });
    await page.goto('http://127.0.0.1/');
    const value = page.getByLabel('Valore', { exact: true });
    return {
        page, rows, sent, network, value,
        warning: page.getByText('Salvataggio da verificare.', { exact: true }),
        async fill(typed: string) {
            if (!await value.isVisible()) await page.getByRole('button', { name: 'Nuova misura', exact: true }).click();
            await page.getByLabel('Parametro', { exact: true }).selectOption('2339-0');
            await value.fill(typed);
        },
        submit: () => page.getByRole('button', { name: 'Registra parametro', exact: true }).click(),
        show: (id: string | null) => page.evaluate(next => Reflect.get(window, 'show')(next), id),
        session: (change: 'newSession' | 'endSession') => page.evaluate(name => Reflect.get(window, name)(), change),
        empty: (id: string) => expect(page.getByLabel(id, { exact: true }).getByText('Nessuna misura registrata.')).toHaveCount(1),
        measures: () => summary(page),
    };
}
const summary = (page: Page) => page.locator('table').first().locator('tbody tr td:nth-child(2)');

describe('late and repeated outcomes of a measure', { concurrency: 4 }, () => {
    for (const path of ['A-B-A', 'new session'] as const) for (const [name, answer] of [['delivered', delivered], ['reply lost', replyLost]] as const) {
        test(`${path}, ${name}: a measure stored after the sheet was read again appears in it`, async t => {
            const view = await sheet(t);
            const gate = Promise.withResolvers<void>();
            view.network.reply = async (route, store) => { await gate.promise; return answer(route, store); };
            await view.fill('8,5');
            await view.submit();
            await expect.poll(() => view.sent.length).toBe(1);
            if (path === 'A-B-A') {
                await view.show('patient-b');
                await view.empty('patient-b');
            } else {
                await view.session('endSession');
                await view.show(null);
                await view.session('newSession');
            }
            await view.show('patient-a');
            await view.empty('patient-a');
            await view.fill('6,5');
            gate.resolve();
            await expect.poll(() => view.rows.length).toBe(1);
            await expect(view.measures()).toHaveText([/^8,5/u]);
            await expect(view.value).toHaveValue('6,5');
            await expect(view.warning).toHaveCount(0);
            await expect(view.page.getByText('Esito del salvataggio non confermato')).toHaveCount(0);
            assert.equal(view.sent.length, 1);
        });
    }

    test('an unverified measure is sent again under the next session with the same id and content', async t => {
        for (const [first, stored] of [[neverArrived, 0], [replyLost, 1]] as const) {
            const view = await sheet(t);
            view.network.reply = first;
            await view.fill('8,5');
            await view.submit();
            await expect(view.warning).toBeVisible();
            assert.equal(view.rows.length, stored);
            await view.session('newSession');
            view.network.reply = delivered;
            await view.submit();
            await expect.poll(() => view.sent.length).toBe(2);
            if (stored) await expect(view.warning).toBeVisible();
            else await expect(view.warning).toHaveCount(0);
            await expect(view.measures()).toHaveText([/^8,5/u]);
            const [before, again] = view.sent.map(row => ({ ...row, createdAt: undefined }));
            assert.deepEqual(again, before);
            assert.equal(view.rows.length, 1);
        }
    });

    test('an equal measure from another operation does not settle the one that never arrived', async t => {
        const view = await sheet(t);
        view.network.reply = async route => {
            view.rows.push({ ...view.sent[0]!, id: 'another-operation' });
            return route.abort('failed');
        };
        await view.fill('8,5');
        await view.submit();
        await expect(view.measures()).toHaveText([/^8,5/u]);
        await expect(view.warning).toBeVisible();
        await expect(view.value).toHaveValue('8,5');
        view.network.reply = delivered;
        await view.submit();
        await expect(view.warning).toHaveCount(0);
        assert.deepEqual(view.rows.map(row => row.id), ['another-operation', view.sent[0]!.id]);
        assert.equal(view.sent[1]!.id, view.sent[0]!.id);
    });

    test('a receipt for another id or version does not settle a second request either', async t => {
        const view = await sheet(t);
        view.network.reply = neverArrived;
        await view.fill('8,5');
        await view.submit();
        await expect(view.warning).toBeVisible();
        for (const change of [{ id: 'another-operation' }, { version: 2 }]) {
            const count = view.sent.length;
            view.network.reply = route => route.fulfill({ status: 201, json: { id: view.sent[0]!.id, version: 1, ...change } });
            await view.submit();
            await expect.poll(() => view.sent.length).toBe(count + 1);
            await expect(view.page.getByRole('button', { name: 'Registra parametro', exact: true })).toBeEnabled();
            await expect(view.warning).toBeVisible();
            await expect(view.value).toHaveValue('8,5');
        }
        view.network.reply = delivered;
        await view.submit();
        await expect(view.warning).toHaveCount(0);
        assert.deepEqual([view.rows.length, new Set(view.sent.map(row => row.id)).size], [1, 1]);
    });
});
