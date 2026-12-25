import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { chromium, expect, type Browser, type Page, type Route } from '@playwright/test';
import { build } from 'esbuild';
import { secureLaunch } from '../e2e/fixtures/secure-browser';
import { LOCKED_FIELD_WRITE_MESSAGE } from '../lib/locked-field-write-admission';
import { PROSTHETICS_WRITE_REFUSALS } from '../lib/reference-data/prosthetics-catalog-contract';

const PATIENT_ID = 'synthetic-patient';
const SERVER_DETAIL = 'SQLITE_CONSTRAINT: UNIQUE constraint failed: synthetic.id';

let browser: Browser;
let script: string;
before(async () => {
    const bundle = await build({
        stdin: { contents: `import React from 'react';import {createRoot} from 'react-dom/client';
import {db} from './lib/db';
import {useServiceRegister,useProstheticRegister} from './lib/hooks/use-patient-registers';
import {ConfirmProvider} from './components/ui/confirm-dialog';
import {ToastProvider} from './components/ui/toast-provider';
import {PrivacyProvider} from './components/privacy-provider';
import ProstheticPrescriptionManager from './components/prosthetic-prescription-manager';
import ServicePrescriptionManager from './components/service-prescription-manager';
import SissHandoffDiary from './components/siss-handoff-diary';
import EditPatientPage from './app/patients/[id]/edit/page';
const modules = {
  prosthetic: () => <ProstheticPrescriptionManager register={useProstheticRegister("${PATIENT_ID}")} patientId="${PATIENT_ID}" />,
  service: () => <ServicePrescriptionManager register={useServiceRegister("${PATIENT_ID}")} patientId="${PATIENT_ID}" />,
  siss: () => <SissHandoffDiary patientId="${PATIENT_ID}" />,
  edit: () => <EditPatientPage />,
};
const Module = modules[new URLSearchParams(location.search).get('module')];
crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']).then(key => {
  db.setKey(key);
  createRoot(document.getElementById('root')).render(<PrivacyProvider><ToastProvider><ConfirmProvider><Module /></ConfirmProvider></ToastProvider></PrivacyProvider>);
});`, resolveDir: process.cwd(), loader: 'tsx' },
        bundle: true, write: false, outfile: 'fixture/bundle.js', platform: 'browser', format: 'iife',
        plugins: [{ name: 'navigation', setup(b) { b.onResolve({ filter: /^next\/navigation$/ }, () => ({ path: 'navigation', namespace: 'fixture' })); b.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({ contents: `export const usePathname=()=>'/patients/${PATIENT_ID}/edit';export const useParams=()=>({id:'${PATIENT_ID}'});export const useRouter=()=>({push(){},replace(){},back(){},refresh(){},prefetch(){}});export const useSearchParams=()=>new URLSearchParams();` })); } }],
        jsx: 'automatic', loader: { '.css': 'empty' },
        define: { 'process.env': '{}', 'process.env.NODE_ENV': '"production"' },
    });
    script = bundle.outputFiles.find(file => file.path.endsWith('.js'))!.text;
    browser = await chromium.launch(secureLaunch({ headless: true }));
});
after(async () => { await browser?.close(); });

type Failure = { status: number; body: unknown };
type ModuleName = 'prosthetic' | 'service' | 'siss' | 'edit';

const patient = (overrides: Record<string, unknown> = {}) => ({
    id: PATIENT_ID, firstName: 'Paziente', lastName: 'Sintetico', version: 3, isArchived: false,
    createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', ...overrides,
});

async function open(page: Page, module: ModuleName, failing: (route: Route) => boolean, failure: Failure, record = patient()) {
    await page.route('http://127.0.0.1/**', async route => {
        const url = new URL(route.request().url());
        if (!url.pathname.startsWith('/api/')) {
            return route.fulfill({ contentType: 'text/html', body: `<div id="root"></div><script>${script}</script>` });
        }
        if (failing(route)) return route.fulfill({ status: failure.status, json: failure.body });
        if (route.request().method() !== 'GET') return route.fulfill({ json: { id: 'created' } });
        if (url.pathname === `/api/patients/${PATIENT_ID}`) return route.fulfill({ json: record });
        if (url.pathname === '/api/prosthetics/catalog/sources') return route.fulfill({ json: { sources: [] } });
        return route.fulfill({ json: [] });
    });
    await page.goto(`http://127.0.0.1/?module=${module}`);
}

const writeTo = (method: string, pathname: string) => (route: Route) =>
    route.request().method() === method && new URL(route.request().url()).pathname === pathname;

async function assertReadable(page: Page, expected: string) {
    await expect(page.getByText(expected, { exact: true }).or(page.getByText(/Failed to/u))).toBeVisible();
    const text = await page.locator('body').innerText();
    for (const leak of ['Failed to', SERVER_DETAIL, '{', 'Internal Server Error', 'Bad Request', 'Conflict']) {
        assert.equal(text.includes(leak), false, `il medico legge ${JSON.stringify(leak)}`);
    }
    await expect(page.getByText(expected, { exact: true })).toBeVisible();
}

const SERVER_ERROR: [string, Failure] = ['500 con JSON tecnico', { status: 500, body: { error: SERVER_DETAIL, code: 'internal_error' } }];
const VALIDATION_ERROR: [string, Failure] = ['400 di validazione', { status: 400, body: { error: 'Payload non valido' } }];
const SERVER_FAILURES: Array<[string, Failure]> = [
    SERVER_ERROR,
    VALIDATION_ERROR,
    ['409 per ID duplicato', { status: 409, body: { error: 'Prescription ID already exists' } }],
];

async function addProsthetic(page: Page) {
    await page.getByRole('button', { name: 'Nuova voce protesica' }).click();
    await page.getByLabel('Descrizione ausilio').fill('Deambulatore sintetico');
    await page.getByRole('button', { name: 'Salva voce' }).click();
}

for (const [label, failure] of SERVER_FAILURES) {
    test(`protesica: ${label} diventa un messaggio in italiano`, { timeout: 30_000 }, async t => {
        const page = await browser.newPage();
        t.after(() => page.close());
        await open(page, 'prosthetic', writeTo('POST', '/api/prosthetic-prescriptions'), failure);
        await addProsthetic(page);
        await assertReadable(page, 'Prescrizione non salvata. Controlla i dati e riprova.');
    });
}

test('protesica: il rifiuto 412 scritto per il medico resta leggibile', { timeout: 30_000 }, async t => {
    const page = await browser.newPage();
    t.after(() => page.close());
    await open(page, 'prosthetic', writeTo('POST', '/api/prosthetic-prescriptions'),
        { status: 412, body: { code: 'PROSTHETICS_CATALOG_REQUIRED', error: PROSTHETICS_WRITE_REFUSALS.CATALOG_REQUIRED } });
    await addProsthetic(page);
    await assertReadable(page, PROSTHETICS_WRITE_REFUSALS.CATALOG_REQUIRED);
});

test('protesica: il campo illeggibile rifiutato dal server resta leggibile', { timeout: 30_000 }, async t => {
    const page = await browser.newPage();
    t.after(() => page.close());
    await open(page, 'prosthetic', writeTo('POST', '/api/prosthetic-prescriptions'),
        { status: 400, body: { code: 'LOCKED_FIELD_PLACEHOLDER_REJECTED', error: LOCKED_FIELD_WRITE_MESSAGE, field: 'notes' } });
    await addProsthetic(page);
    await assertReadable(page, LOCKED_FIELD_WRITE_MESSAGE);
});

async function addService(page: Page, items = '') {
    await page.getByRole('button', { name: 'Nuova prestazione' }).click();
    await page.getByLabel(/^Nome prestazione/).fill('Visita sintetica');
    if (items) await page.getByLabel(/^Voci richieste - una per riga/).fill(items);
    await page.locator('form button[type=submit]').click();
}

const SERVICE_FAILURES: Array<[string, Failure, string]> = [
    [...SERVER_ERROR, 'Esito del salvataggio non confermato.'],
    [...VALIDATION_ERROR, 'Prestazione non salvata: dati della prescrizione non validi.'],
    ['400 per campo illeggibile', { status: 400, body: { code: 'LOCKED_FIELD_PLACEHOLDER_REJECTED', error: LOCKED_FIELD_WRITE_MESSAGE, field: 'serviceName' } }, LOCKED_FIELD_WRITE_MESSAGE],
];

for (const [label, failure, expected] of SERVICE_FAILURES) {
    for (const items of ['', 'Emocromo sintetico\nGlicemia sintetica']) {
        test(`prestazioni: ${label} ${items ? 'con più voci' : 'senza voci'} diventa un messaggio in italiano`, { timeout: 30_000 }, async t => {
            const page = await browser.newPage();
            t.after(() => page.close());
            const writes: string[] = [];
            page.on('request', request => { if (request.method() !== 'GET') writes.push(new URL(request.url()).pathname); });
            await open(page, 'service', writeTo('POST', '/api/service-prescription-sets'), failure);
            await addService(page, items);
            await assertReadable(page, expected);
            assert.deepEqual(writes, ['/api/service-prescription-sets']);
        });
    }
}

test('prestazioni: un 401 sul Riprova di un invio non confermato conserva Riprova e gli stessi ID', { timeout: 30_000 }, async t => {
    const page = await browser.newPage();
    t.after(() => page.close());
    const bodies: string[] = [];
    page.on('request', request => { if (request.method() === 'POST') bodies.push(request.postData() ?? ''); });
    const failure: Failure = { status: 500, body: { error: SERVER_DETAIL } };
    await open(page, 'service', writeTo('POST', '/api/service-prescription-sets'), failure);
    await addService(page, 'Emocromo sintetico\nGlicemia sintetica');
    await assertReadable(page, 'Esito del salvataggio non confermato.');
    Object.assign(failure, { status: 401, body: { error: 'Unauthorized' } });
    await page.getByRole('button', { name: 'Riprova', exact: true }).click();
    await assertReadable(page, 'Prestazione non salvata: sessione scaduta, sblocca e riprova.');
    await expect(page.getByRole('button', { name: 'Riprova', exact: true })).toBeVisible();
    await expect(page.getByLabel(/^Nome prestazione/)).toBeDisabled();
    assert.equal(bodies.length, 2);
    assert.equal(bodies[1], bodies[0]);
});

for (const [label, failure] of [['404', { status: 404, body: { error: 'Patient not found' } }], ...SERVER_FAILURES] as Array<[string, Failure]>) {
    test(`diario SISS: ${label} diventa un messaggio in italiano`, { timeout: 30_000 }, async t => {
        const page = await browser.newPage();
        t.after(() => page.close());
        await open(page, 'siss', writeTo('POST', '/api/siss-handoffs'), failure);
        await page.getByRole('button', { name: 'Registra passaggio' }).click();
        await page.locator('form button[type=submit]').click();
        await assertReadable(page, 'Passaggio SISS non salvato. Riprova.');
    });
}

const EDIT_FAILURES: Array<[string, Failure]> = [
    SERVER_ERROR,
    ['400 di validazione', { status: 400, body: { error: 'Invalid patient payload' } }],
];

for (const [label, failure] of EDIT_FAILURES) {
    test(`scheda: archiviazione con ${label} diventa un messaggio in italiano`, { timeout: 30_000 }, async t => {
        const page = await browser.newPage();
        t.after(() => page.close());
        await open(page, 'edit', writeTo('PUT', `/api/patients/${PATIENT_ID}`), failure);
        await page.getByRole('button', { name: 'Archivia', exact: true }).click();
        await page.getByRole('dialog').getByRole('button', { name: 'Archivia' }).click();
        await assertReadable(page, 'Ricarica la pagina e riprova.');
    });

    test(`scheda: riattivazione con ${label} diventa un messaggio in italiano`, { timeout: 30_000 }, async t => {
        const page = await browser.newPage();
        t.after(() => page.close());
        await open(page, 'edit', writeTo('PUT', `/api/patients/${PATIENT_ID}`), failure, patient({ isArchived: true, archiveReason: 'assigned_mmg' }));
        await page.getByRole('button', { name: 'Riattiva', exact: true }).click();
        await page.getByRole('dialog').getByRole('button', { name: 'Riattiva' }).click();
        await assertReadable(page, 'Ricarica la pagina e riprova.');
    });

    test(`scheda: eliminazione con ${label} diventa un messaggio in italiano`, { timeout: 30_000 }, async t => {
        const page = await browser.newPage();
        t.after(() => page.close());
        await open(page, 'edit', writeTo('DELETE', `/api/patients/${PATIENT_ID}`), failure);
        await page.getByRole('button', { name: 'Elimina', exact: true }).click();
        await page.getByRole('dialog').getByRole('textbox').fill('Duplicato sintetico');
        await page.getByRole('dialog').getByRole('button', { name: 'Sposta nel cestino' }).click();
        await assertReadable(page, 'Ricarica la pagina e riprova.');
    });
}

const READ_FAILURES: Array<[string, Failure]> = [
    ['errore di lettura', SERVER_ERROR[1]],
    ['scheda assente', { status: 404, body: { error: 'Not found' } }],
];
for (const [label, failure] of READ_FAILURES) {
    test(`scheda: ${label} si dichiara e si può riprovare`, { timeout: 30_000 }, async t => {
        const page = await browser.newPage();
        t.after(() => page.close());
        let failing = true;
        await open(page, 'edit', route => failing && writeTo('GET', `/api/patients/${PATIENT_ID}`)(route), failure);
        await expect(page.getByRole('alert')).toContainText('Scheda non disponibile');
        await expect(page.getByText('Caricamento scheda...')).toHaveCount(0);
        failing = false;
        await page.getByRole('button', { name: 'Riprova' }).click();
        await expect(page.getByRole('button', { name: 'Archivia', exact: true })).toBeVisible();
    });
}

test('scheda: l’eliminazione dice dove si ripristina', { timeout: 30_000 }, async t => {
    const page = await browser.newPage();
    t.after(() => page.close());
    await open(page, 'edit', () => false, SERVER_ERROR[1]);
    await page.getByRole('button', { name: 'Elimina', exact: true }).click();
    await expect(page.getByRole('dialog')).toContainText('si può ripristinare dall’app per iPhone e iPad');
});
