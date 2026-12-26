import { demoIdentifier } from '../lib/fixtures/demo-identifiers.mjs';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, before, test } from 'node:test';
import { chromium, expect, type Browser, type Download, type Page, type Route } from '@playwright/test';
import { build } from 'esbuild';
import { secureLaunch } from '../e2e/fixtures/secure-browser';
import { LOCKED_FIELD_WRITE_MESSAGE } from '../lib/locked-field-write-admission';
import { WRITE_CONFLICT_MESSAGE } from '../lib/write-failure-message';
import { PROSTHETICS_WRITE_REFUSALS } from '../lib/reference-data/prosthetics-catalog-contract';

const PATIENT_ID = 'synthetic-patient';
const SERVER_DETAIL = 'SQLITE_CONSTRAINT: UNIQUE constraint failed: synthetic.id';

let browser: Browser;
let script: string;
before(async () => {
    const bundle = await build({
        stdin: { contents: `import React from 'react';import {createRoot} from 'react-dom/client';
import {db} from './lib/db';
import {observeArchiveGeneration} from './lib/security/client-auth-api';
import {useServiceRegister,useProstheticRegister} from './lib/hooks/use-patient-registers';
import {ConfirmProvider} from './components/ui/confirm-dialog';
import {ToastProvider} from './components/ui/toast-provider';
import {PrivacyProvider} from './components/privacy-provider';
import ProstheticPrescriptionManager from './components/prosthetic-prescription-manager';
import ServicePrescriptionManager from './components/service-prescription-manager';
import SissHandoffDiary from './components/siss-handoff-diary';
import EditPatientPage from './app/patients/[id]/edit/page';
import PatientSheetPage from './app/patients/[id]/modules/page';
const modules = {
  prosthetic: () => <ProstheticPrescriptionManager register={useProstheticRegister("${PATIENT_ID}")} patientId="${PATIENT_ID}" />,
  service: () => <ServicePrescriptionManager register={useServiceRegister("${PATIENT_ID}")} patientId="${PATIENT_ID}" />,
  siss: () => <SissHandoffDiary patientId="${PATIENT_ID}" />,
  edit: () => <EditPatientPage />,
  sheet: () => <PatientSheetPage />,
};
const Module = modules[new URLSearchParams(location.search).get('module')];
crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']).then(key => {
  db.setKey(key);
  observeArchiveGeneration('00000000-0000-4000-8000-000000000001');
  createRoot(document.getElementById('root')).render(<PrivacyProvider><ToastProvider><ConfirmProvider><Module /></ConfirmProvider></ToastProvider></PrivacyProvider>);
});`, resolveDir: process.cwd(), loader: 'tsx' },
        bundle: true, write: false, outfile: 'fixture/bundle.js', platform: 'browser', format: 'iife',
        plugins: [{ name: 'navigation', setup(b) {
            const stubs: Record<string, string> = {
                navigation: `export const usePathname=()=>'/patients/${PATIENT_ID}/edit';export const useParams=()=>({id:'${PATIENT_ID}'});export const useRouter=()=>({push(){},replace(){},back(){},refresh(){},prefetch(){}});export const useSearchParams=()=>new URLSearchParams();`,
                security: `const session={isAuthenticated:true,isLocked:false,user:{id:'synthetic-user'}};export const useSecurity=()=>session;`,
            };
            b.onResolve({ filter: /^next\/navigation$/ }, () => ({ path: 'navigation', namespace: 'fixture' }));
            b.onResolve({ filter: /security-provider$/ }, () => ({ path: 'security', namespace: 'fixture' }));
            b.onLoad({ filter: /.*/, namespace: 'fixture' }, ({ path }) => ({ contents: stubs[path] }));
        } }],
        jsx: 'automatic', loader: { '.css': 'empty' },
        define: { 'process.env': '{}', 'process.env.NODE_ENV': '"production"', 'import.meta.url': '"http://127.0.0.1/bundle.js"' },
    });
    script = bundle.outputFiles.find(file => file.path.endsWith('.js'))!.text;
    browser = await chromium.launch(secureLaunch({ headless: true }));
});
after(async () => { await browser?.close(); });

type Failure = { status: number; body: unknown };
type ModuleName = 'prosthetic' | 'service' | 'siss' | 'edit' | 'sheet';

const patient = (overrides: Record<string, unknown> = {}) => ({
    id: PATIENT_ID, firstName: 'Paziente', lastName: 'Sintetico', version: 3, isArchived: false,
    createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', ...overrides,
});

async function open(page: Page, module: ModuleName, failing: (route: Route) => boolean, failure: Failure, record = patient(), rows: Record<string, unknown[]> = {}) {
    await page.route('http://127.0.0.1/**', async route => {
        const url = new URL(route.request().url());
        if (!url.pathname.startsWith('/api/')) {
            return route.fulfill({ contentType: 'text/html; charset=utf-8', body: `<div id="root"></div><script>${script}</script>` });
        }
        if (failing(route)) return route.fulfill({ status: failure.status, json: failure.body });
        if (route.request().method() !== 'GET') return route.fulfill({ json: { id: 'created' } });
        if (url.pathname === `/api/patients/${PATIENT_ID}`) return route.fulfill({ json: record });
        if (url.pathname === '/api/prosthetics/catalog/sources') return route.fulfill({ json: { sources: [] } });
        return route.fulfill({ json: rows[url.pathname] ?? [] });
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

const PRESCRIPTION = { id: 'synthetic-prosthetic', patientId: PATIENT_ID, description: 'Deambulatore sintetico', category: 'standard',
    status: 'delivered', source: 'manual', prescribedAt: '2026-01-01T00:00:00.000Z', version: 2 };
const CONFLICT: Failure = { status: 409, body: { code: 'VERSION_CONFLICT', entity: 'prosthetic_prescription', recordId: PRESCRIPTION.id, expectedVersion: 2, currentVersion: 3 } };

for (const [action, method, fallback] of [
    ['collaudo', 'PUT', 'Collaudo non registrato. Riprova.'],
    ['eliminazione', 'DELETE', 'Voce protesica non eliminata. Riprova.'],
] as const) {
    const refusals: Array<[string, Failure, string]> = [
        [...SERVER_ERROR, fallback],
        ['409 di versione', CONFLICT, WRITE_CONFLICT_MESSAGE],
    ];
    for (const [label, failure, expected] of refusals) {
        test(`protesica: ${action} con ${label} mostra il motivo`, { timeout: 30_000 }, async t => {
            const page = await browser.newPage();
            t.after(() => page.close());
            await open(page, 'prosthetic', writeTo(method, `/api/prosthetic-prescriptions/${PRESCRIPTION.id}`), failure, patient(),
                { '/api/prosthetic-prescriptions': [PRESCRIPTION] });
            if (action === 'collaudo') await page.getByRole('button', { name: 'Collaudo', exact: true }).click();
            else {
                await page.getByRole('button', { name: `Azioni voce protesica ${PRESCRIPTION.description}` }).click();
                await page.getByRole('menuitem', { name: 'Elimina voce protesica' }).click();
                await page.getByRole('dialog').getByRole('button', { name: 'Elimina', exact: true }).click();
            }
            await assertReadable(page, expected);
        });
    }
}

const DIARY = [{ id: 'synthetic-visit', patientId: PATIENT_ID, type: 'visit', title: 'Visita sintetica', content: 'Visita inventata',
    date: '2026-01-02T09:00:00.000Z', attachments: [], version: 1 }];
const SHEET_ROWS = { '/api/entries': DIARY };
const sheetPatient = () => patient({ taxCode: demoIdentifier(120) });
const CONTEXT_PATH = '/api/agent-mandates/local-kit/context';

async function chooseSheetAction(page: Page, name: string) {
    await page.getByRole('button', { name: 'Azioni', exact: true }).click();
    await page.getByRole('menuitem', { name, exact: true }).click();
}

async function printedText(download: Download) {
    const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
    const pdf = await getDocument({ data: new Uint8Array(await readFile(await download.path())), verbosity: 0 }).promise;
    const printed: string[] = [];
    for (let number = 1; number <= pdf.numPages; number += 1) {
        const content = await (await pdf.getPage(number)).getTextContent();
        printed.push(...content.items.map((item: { str?: string }) => item.str ?? ''));
    }
    await pdf.destroy();
    return printed.join(' ');
}

test('scheda: PDF e contesto per Codex portano ciò che è stato registrato altrove a scheda aperta', { timeout: 30_000 }, async t => {
    const page = await browser.newPage();
    t.after(() => page.close());
    const archive: { record: ReturnType<typeof patient>; rows: Record<string, unknown[]> } = { record: sheetPatient(), rows: SHEET_ROWS };
    await open(page, 'sheet', () => false, { status: 500, body: {} });
    await page.route('**/api/**', async route => {
        const { pathname } = new URL(route.request().url());
        if (route.request().method() !== 'GET') return route.fallback();
        if (pathname === `/api/patients/${PATIENT_ID}`) return route.fulfill({ json: archive.record });
        return pathname in archive.rows ? route.fulfill({ json: archive.rows[pathname] }) : route.fallback();
    });
    await page.reload();
    await expect(page.getByText('Visita inventata').first()).toBeVisible();
    archive.record = patient({ taxCode: demoIdentifier(120), version: 4, exemptions: ['013'],
        allergies: [{ substance: 'Penicillina', severity: 'severe' }],
        diagnoses: [{ system: 'ICD-10', code: 'I10', description: 'Diagnosi sintetica', date: '2026-01-03T09:00:00.000Z' }] });
    const scale = { ...DIARY[0], type: 'scale', content: '' };
    archive.rows = {
        '/api/entries': [...DIARY,
            { ...DIARY[0], id: 'synthetic-deleted', content: 'Visita cestinata', deletedAt: '2026-01-04T09:00:00.000Z' },
            { ...scale, id: 'synthetic-scale', metadata: { title: 'Scala valida', score: 0 } },
            { ...scale, id: 'synthetic-deleted-scale', metadata: { title: 'Scala cestinata', score: 9 }, deletedAt: '2026-01-04T09:00:00.000Z' }],
        '/api/checkups': [{ id: 'synthetic-checkup', patientId: PATIENT_ID, title: 'Controllo sintetico', date: '2026-02-01T09:00:00.000Z', status: 'pending', version: 1 }],
    };
    const download = page.waitForEvent('download');
    await chooseSheetAction(page, 'Report PDF');
    const printed = await printedText(await download);
    for (const expected of ['Penicillina · Grave', '013', 'Diagnosi sintetica', 'Visita inventata', 'Scala valida']) assert.ok(printed.includes(expected), printed);
    assert.ok(!printed.includes('cestinata'), printed);
    const request = page.waitForRequest(sent => new URL(sent.url()).pathname === CONTEXT_PATH);
    await chooseSheetAction(page, 'Invia a Codex');
    const { context } = (await request).postDataJSON();
    assert.deepEqual(context.allergies, [{ substance: 'Penicillina', severity: 'severe' }]);
    assert.deepEqual(context.exemptions, [{ code: '013' }]);
    assert.equal(context.diagnoses[0].description, 'Diagnosi sintetica');
    assert.equal(context.openCheckups[0].title, 'Controllo sintetico');
});

for (const field of ['allergies', 'diagnoses', 'exemptions']) {
    test(`scheda: ${field} non leggibili, nessun contesto per Codex`, { timeout: 30_000 }, async t => {
        const page = await browser.newPage();
        t.after(() => page.close());
        const sent: string[] = [];
        page.on('request', request => { if (request.method() === 'POST') sent.push(new URL(request.url()).pathname); });
        await open(page, 'sheet', () => false, { status: 500, body: {} }, { ...sheetPatient(), [field]: 'Contenuto cifrato non leggibile con la chiave di questa sessione.' }, SHEET_ROWS);
        await chooseSheetAction(page, 'Invia a Codex');
        await assertReadable(page, 'Contesto non inviato a Codex. Controlla che allergie, diagnosi ed esenzioni siano leggibili.');
        assert.equal(sent.includes(CONTEXT_PATH), false);
    });
}

test('scheda: controlli negati, nessun contesto per Codex', { timeout: 30_000 }, async t => {
    const page = await browser.newPage();
    t.after(() => page.close());
    const sent: string[] = [];
    page.on('request', request => { if (request.method() === 'POST') sent.push(new URL(request.url()).pathname); });
    await open(page, 'sheet', writeTo('GET', '/api/checkups'), { status: 401, body: {} }, sheetPatient(), SHEET_ROWS);
    await chooseSheetAction(page, 'Invia a Codex');
    await assertReadable(page, 'Impossibile inviare il contesto a Codex.');
    assert.equal(sent.includes(CONTEXT_PATH), false);
});

for (const [label, pathname, status] of [
    ['diario non letto', '/api/entries', 500],
    ['diario negato', '/api/entries', 401],
    ['terapie negate', '/api/therapies', 401],
    ['osservazioni negate', '/api/observations', 401],
    ['anagrafica negata a scheda aperta', `/api/patients/${PATIENT_ID}`, 401],
    ['paziente non più presente a scheda aperta', `/api/patients/${PATIENT_ID}`, 404],
] as const) {
    test(`scheda: ${label}, nessun PDF e nessun contesto per Codex`, { timeout: 30_000 }, async t => {
        const page = await browser.newPage();
        t.after(() => page.close());
        const downloads: string[] = [];
        const sent: string[] = [];
        page.on('download', download => downloads.push(download.suggestedFilename()));
        page.on('request', request => { if (request.method() === 'POST') sent.push(new URL(request.url()).pathname); });
        let opened = !pathname.startsWith('/api/patients/');
        await open(page, 'sheet', route => opened && writeTo('GET', pathname)(route), { status, body: { error: SERVER_DETAIL } }, sheetPatient(), SHEET_ROWS);
        await page.getByRole('button', { name: 'Azioni', exact: true }).waitFor();
        opened = true;
        await chooseSheetAction(page, 'Report PDF');
        await assertReadable(page, 'Report PDF non creato. Riprova.');
        await chooseSheetAction(page, 'Invia a Codex');
        await assertReadable(page, 'Impossibile inviare il contesto a Codex.');
        assert.deepEqual(downloads, []);
        assert.equal(sent.includes(CONTEXT_PATH), false);
    });
}

test('scheda: con il diario ancora in lettura, PDF e contesto per Codex aspettano le visite', { timeout: 30_000 }, async t => {
    const page = await browser.newPage();
    t.after(() => page.close());
    let release = () => {};
    const reading = new Promise<void>(resolve => { release = resolve; });
    await open(page, 'sheet', () => false, { status: 500, body: {} }, sheetPatient(), SHEET_ROWS);
    await page.route('**/api/entries?**', async route => { await reading; await route.fulfill({ json: DIARY }); });
    await page.reload();
    const downloads: string[] = [];
    page.on('download', download => downloads.push(download.suggestedFilename()));
    await chooseSheetAction(page, 'Report PDF');
    await chooseSheetAction(page, 'Invia a Codex');
    await page.waitForTimeout(500);
    assert.deepEqual(downloads, []);
    const context = page.waitForRequest(request => new URL(request.url()).pathname === CONTEXT_PATH);
    const download = page.waitForEvent('download');
    release();
    assert.equal((await context).postDataJSON().context.recentNotes[0].text, 'Visita inventata');
    const printed = await printedText(await download);
    assert.ok(printed.includes('Visita inventata'), printed);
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

test('scheda: un solo Report PDF per volta, di nuovo disponibile dopo un errore', { timeout: 30_000 }, async t => {
    const page = await browser.newPage();
    t.after(() => page.close());
    await open(page, 'sheet', () => false, { status: 500, body: {} }, sheetPatient(), SHEET_ROWS);
    await expect(page.getByText('Visita inventata').first()).toBeVisible();
    let answer: { status: number; json: unknown } = { status: 500, json: { error: SERVER_DETAIL } };
    let release = () => {};
    let reading = new Promise<void>(resolve => { release = resolve; });
    let reads = 0;
    await page.route(`**/api/patients/${PATIENT_ID}`, async route => {
        reads += 1;
        await reading;
        await route.fulfill(answer.status === 200 ? { json: sheetPatient() } : answer);
    });
    const downloads: string[] = [];
    page.on('download', download => downloads.push(download.suggestedFilename()));
    const trigger = page.getByRole('button', { name: 'Azioni', exact: true });
    const report = page.getByRole('menuitem', { name: /^Report PDF/u });
    const openMenu = async () => { if (!await report.isVisible()) await trigger.click(); };
    await openMenu();
    await report.dblclick();
    await expect.poll(() => reads).toBe(1);
    await openMenu();
    await report.click({ force: true });
    await page.waitForTimeout(300);
    assert.equal(reads, 1);
    await openMenu();
    await expect(report).toBeDisabled();
    await expect(report).toHaveText('Report PDF in preparazione…');
    release();
    await assertReadable(page, 'Report PDF non creato. Riprova.');
    await expect(report).toBeEnabled();
    answer = { status: 200, json: null };
    reading = Promise.resolve();
    const download = page.waitForEvent('download');
    await report.click();
    await download;
    await page.waitForTimeout(300);
    assert.equal(downloads.length, 1);
    assert.equal(reads, 2);
});
