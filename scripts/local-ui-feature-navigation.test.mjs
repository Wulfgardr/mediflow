import assert from 'node:assert/strict';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import Database from 'better-sqlite3';
import { chromium, expect } from '@playwright/test';
import { fetchInterceptedRequest } from '../e2e/fixtures/trusted-web-request.ts';
import { isolatedChromeLaunch } from '../e2e/fixtures/secure-browser.ts';
import { archiveBrowserPort } from './local-ui-runtime.mjs';
import { prepareLauncherState } from './launcher-state.mjs';
import { packageLocalUiPlugin } from './package-local-ui-plugin.mjs';
import { randomSyntheticTaxCode } from '../lib/patient-identity.test-support.ts';

const success = { content: [{ type: 'text', text: 'continue_in_mediflow' }], structuredContent: { status: 'continue_in_mediflow' } };
const denial = { isError: true, content: [{ type: 'text', text: 'MediFlow navigation unavailable. Complete startup or pairing in MediFlow, then retry. This request is no longer pending.' }] };
const unknownIntent = { isError: true, content: [{ type: 'text', text: 'MediFlow destination not available. Valid destinations: search, identity, history, prescribing, new_patient_from_documents.' }] };

function mcp(child) {
    let id = 0;
    const replies = new Map();
    createInterface({ input: child.stdout }).on('line', line => {
        const reply = JSON.parse(line);
        replies.get(reply.id)?.(reply.result ?? reply.error);
    });
    const send = frame => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n');
    const request = async (method, params) => {
        const current = ++id;
        let timer;
        try {
            return await new Promise((resolve, reject) => {
                timer = setTimeout(reject, 15_000, new Error(`MCP timeout: ${method}`));
                replies.set(current, resolve);
                send({ id: current, method, params });
            });
        } finally {
            clearTimeout(timer);
            replies.delete(current);
        }
    };
    return { request, send, navigate: args => request('tools/call', {
        name: 'mediflow.local_ui.navigate.v1', arguments: args,
    }) };
}

function clinicalSnapshot(data) {
    const db = new Database(path.join(data, 'medical.db'), { readonly: true, fileMustExist: true });
    try {
        return db.transaction(() => Object.fromEntries([
            'patients', 'entries', 'entry_revisions', 'attachments', 'document_diagnosis_proposals',
            'therapies', 'observations', 'checkups', 'service_prescriptions', 'service_prescription_items',
            'prosthetic_prescriptions', 'patients_to_ambulatories',
        ].map(table => [table, db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()])))();
    } finally { db.close(); }
}

async function saveSetting(page, key, value) {
    const status = await page.evaluate(async ({ key, value }) => (await fetch('/api/settings', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ key, value }),
    })).status, { key, value });
    assert.equal(status, 200);
}

async function createPatient(page, lastName, notes) {
    return page.evaluate(async ({ lastName, notes }) => {
        const response = await fetch('/api/patients', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ firstName: 'Paziente', lastName, notes, taxCode: `TST${crypto.randomUUID().replaceAll('-', '').slice(0, 13)}` }),
        });
        if (response.status !== 201) throw new Error(`Synthetic patient: ${response.status}`);
        return (await response.json()).id;
    }, { lastName, notes });
}

async function productionFixture(t, respond, seedProvider, { startFromPlugin = false } = {}) {
    const root = fs.realpathSync(fs.mkdtempSync('/tmp/mf-navigation-'));
    const data = path.join(root, 'data'), home = path.join(root, 'home'), bin = path.join(root, 'bin');
    for (const directory of [data, home, bin]) fs.mkdirSync(directory, { mode: 0o700 });
    const opener = path.join(bin, process.platform === 'darwin' ? 'open' : 'xdg-open');
    const openerLog = `${opener}.urls`;
    fs.writeFileSync(openerLog, '');
    const openedUrls = () => fs.readFileSync(openerLog, 'utf8').split('\n').slice(0, -1);
    fs.writeFileSync(opener, '#!/bin/sh\nprintf "%s\\n" "$1" >> "$0.urls"\n', { mode: 0o700 });
    fs.writeFileSync(path.join(bin, 'ollama'), '#!/bin/sh\nexit 0\n', { mode: 0o700 });

    let browser;
    let pluginLauncherActive;
    const children = [];
    const provider = http.createServer(respond);
    t.after(async () => {
        try {
            await browser?.close();
            for (const { child } of children.toReversed()) {
                if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
            }
            try {
                await expect.poll(() => children.every(({ child }) => child.exitCode !== null || child.signalCode !== null), { timeout: 15_000 }).toBe(true);
            } finally {
                for (const { child } of children) {
                    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
                }
            }
        } finally {
            provider.closeAllConnections();
            await new Promise(resolve => provider.close(resolve));
            if (pluginLauncherActive) {
                await expect.poll(() => fs.existsSync(pluginLauncherActive), { timeout: 30_000 }).toBe(false);
            }
            fs.rmSync(root, { recursive: true, force: true });
        }
    });
    await new Promise(resolve => provider.listen(0, '127.0.0.1', resolve));
    const env = {
        HOME: home, XDG_CONFIG_HOME: path.join(home, 'config'), TMPDIR: root,
        DISPLAY: ':0', PATH: [bin, path.dirname(process.execPath), '/usr/bin', '/usr/sbin', '/bin', '/opt/homebrew/bin'].join(path.delimiter),
        MEDIFLOW_DATA_DIR: data, MEDIFLOW_E2E_DISABLE_LEGACY_COPY: '1', MEDIFLOW_NETWORK_DISABLED: '1',
        NEXT_TELEMETRY_DISABLED: '1',
    };
    const port = await archiveBrowserPort(data, { env, home });
    const baseURL = `http://127.0.0.1:${port}`;
    execFileSync(process.execPath, ['scripts/prepare-e2e-db.mjs'], { env: { ...env, E2E_PIN: '1234' } });
    seedProvider?.(env, data);
    const destination = path.join(root, 'plugin');
    packageLocalUiPlugin(destination, data);

    const run = (command, args, options) => {
        const child = spawn(command, args, { env: { ...env, ...options }, stdio: ['pipe', 'pipe', 'pipe'] });
        const record = { child, stderr: '' };
        child.stderr.on('data', chunk => { record.stderr += chunk; });
        children.push(record);
        return record;
    };
    const connectClient = async () => {
        const plugin = run(path.join(destination, 'bin', 'mediflow-local-ui'), []).child;
        const client = mcp(plugin);
        const initialized = await client.request('initialize', { protocolVersion: '2025-03-26', capabilities: {},
            clientInfo: { name: 'synthetic-navigation', version: '1' } });
        assert.equal(initialized.serverInfo.name, 'mediflow-local-ui');
        client.send({ method: 'notifications/initialized' });
        const listed = await client.request('tools/list', {});
        assert.deepEqual(listed.tools.map(tool => tool.name), ['mediflow.local_ui.navigate.v1']);
        return { client, plugin };
    };
    let initial;
    if (startFromPlugin) {
        const settings = prepareLauncherState(process.cwd(), { env, home });
        pluginLauncherActive = path.join(settings.lockDirectory, 'active');
        fs.writeFileSync(settings.preferencesFile, JSON.stringify({ schemaVersion: 1, choice: 'web' }), { mode: 0o600 });
        initial = await connectClient();
        const first = await initial.client.navigate({ intent: 'search' });
        assert.deepEqual(first, first.isError ? denial : success);
        await expect.poll(() => fetch(baseURL + '/api/system/revision').then(r => r.ok, () => false), { timeout: 45_000 }).toBe(true);
    } else {
        const launcher = run(process.execPath, ['scripts/mediflow.mjs', '--scelta', 'web', '--senza-browser'], { PORT: String(port) });
        launcher.child.stdout.resume();
        await expect.poll(() => {
            assert.equal(launcher.child.exitCode, null, launcher.stderr);
            return launcher.stderr;
        }, { timeout: 45_000 }).toContain('Pronto:');
    }

    browser = await chromium.launch({
        ...isolatedChromeLaunch(baseURL),
        channel: process.env.CI ? undefined : 'chrome',
    });
    const page = await browser.newPage({ baseURL });
    await page.goto('/');
    const pin = page.getByLabel('PIN operatore').first();
    const renew = page.getByRole('button', { name: 'Rinnova accesso', exact: true });
    await expect.poll(async () => {
        if (await pin.isEnabled({ timeout: 250 }).catch(() => false)) return true;
        if (await renew.isEnabled({ timeout: 250 }).catch(() => false)) await renew.click({ timeout: 1000 }).catch(() => {});
        return false;
    }, { timeout: 25_000 }).toBe(true);
    await pin.fill('1234');
    await page.getByRole('button', { name: 'Sblocca', exact: true }).click();
    await expect(pin).toBeHidden();

    const openFolder = async (patient, navigate = () => page.goto(`/patients/${patient}/modules`)) => {
        await Promise.all([
            page.waitForResponse(response => response.url().endsWith('/api/plugin-local-ui/events') && response.status() === 200),
            navigate(),
        ]);
        await expect(page).toHaveURL(new URL(`/patients/${patient}/modules`, baseURL).href);
        await expect.poll(() => page.evaluate(() => performance.getEntriesByType('resource')
            .some(entry => entry.name.includes('/api/patient-profile/selection-epoch')))).toBe(true);
        await expect(page.getByTestId('patient-profile-notes')).not.toContainText('Lettura delle note in corso…');
    };
    const confirmation = page.getByRole('button', { name: 'Apri sulla cartella aperta', exact: true });
    const pair = async () => {
        const { client, plugin } = await connectClient();
        const previousCount = openedUrls().length;
        const pairing = client.navigate({ intent: 'search' });
        await expect(page.getByText('Consenti a Codex/Claude di aprire schermate qui?', { exact: true })).toBeVisible();
        await expect.poll(() => openedUrls().length).toBeGreaterThan(previousCount);
        const pairingUrl = openedUrls().at(-1);
        assert.match(pairingUrl, /^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}\/[a-f0-9-]{36}$/u);
        const codePage = await fetch(pairingUrl).then(response => response.text());
        const code = codePage.match(/<code[^>]*>([a-f0-9]{24})<\/code>/u)?.[1];
        assert.ok(code);
        await page.getByLabel('Codice di abbinamento', { exact: true }).fill(code);
        await page.getByRole('button', { name: 'Consenti', exact: true }).click();
        await expect(page.getByRole('button', { name: 'Revoca il collegamento del plugin', exact: true })).toBeVisible();
        const firstReceipt = await pairing;
        if (firstReceipt.isError) assert.deepEqual(firstReceipt, denial);
        else {
            assert.deepEqual(firstReceipt, success);
            await expect(confirmation).toBeVisible();
            await page.getByTestId('plugin-local-ui-navigation').getByRole('button', { name: 'Annulla', exact: true }).click();
        }
        await expect(confirmation).toHaveCount(0);
        return { client, plugin };
    };
    return { data, page, provider, initial, pair, openFolder, confirmation };
}

test('real packaged local-ui requests reveal the three Web functions after confirmation', {
    skip: process.env.MEDIFLOW_NAVIGATION_REAL !== '1' || process.platform === 'win32',
    timeout: 180_000,
}, async t => {
    const providerCalls = [];
    const { data, page, provider, pair, openFolder, confirmation } = await productionFixture(t, (request, response) => {
        providerCalls.push(`${request.method} ${request.url}`);
        response.writeHead(503).end();
    });
    await saveSetting(page, 'aiUrl', `http://127.0.0.1:${provider.address().port}`);
    for (const lane of ['PatientInsight', 'DocumentSynthesis', 'SmartImport']) await saveSetting(page, `ai${lane}KillSwitch`, 'disabled');
    const withSources = await createPatient(page, 'Sintetico A', 'Nota sintetica per la prova.');
    const noSources = await createPatient(page, 'Sintetico B');
    await openFolder(withSources);
    await page.evaluate(() => { window.location.hash = 'documenti'; });
    await expect(page.locator('#documenti [data-document-area="list"]')).toHaveAttribute('aria-busy', 'false');
    await expect(page.getByRole('button', { name: 'Carica documenti', exact: true })).toBeVisible();
    await page.locator('#documenti input[type="file"]').setInputFiles({ name: 'Fonte sintetica.txt',
        mimeType: 'text/plain', buffer: Buffer.from('Testo sintetico per la verifica di navigazione.') });
    await expect(page.getByRole('status').filter({ hasText: '1 allegato salvato' })).toBeVisible();

    const { client } = await pair();

    const generationRequests = [];
    page.on('request', request => {
        if (request.method() === 'POST' && /^\/api\/(?:ai\/|proxy\/ollama\/)/u.test(new URL(request.url()).pathname)) generationRequests.push(new URL(request.url()).pathname);
    });
    const before = clinicalSnapshot(data);
    const pending = async (intent, label, patient = 'Sintetico A') => {
        const beforeUrl = page.url();
        assert.deepEqual(await client.navigate({ intent }), success);
        await expect(page.getByTestId('plugin-local-ui-navigation')).toContainText(label);
        await expect(page.getByTestId('plugin-local-ui-navigation')).toContainText(patient);
        await expect(confirmation).toBeVisible();
        assert.equal(page.url(), beforeUrl);
    };
    const reveal = async (intent, label, anchor, locator, patient, state = 'disponibilita-iniziale') => {
        await pending(intent, label, patient);
        await confirmation.click();
        await expect(page).toHaveURL(new RegExp(`#${anchor}$`));
        await expect(locator).toBeVisible();
        await expect(confirmation).toHaveCount(0);
        if (process.env.MEDIFLOW_NAVIGATION_EVIDENCE) {
            await page.screenshot({ path: path.join(process.env.MEDIFLOW_NAVIGATION_EVIDENCE, `${intent}-${patient ?? 'A'}-${state}.png`) });
        }
    };

    assert.deepEqual(await client.navigate({ intent: 'identity', source: 'SYNTHETIC_EXTRA' }), denial);
    await expect(confirmation).toHaveCount(0);
    for (const retired of ['patient_insight', 'document_synthesis', 'smart_import']) {
        assert.deepEqual(await client.navigate({ intent: retired }), unknownIntent);
    }

    await openFolder(withSources);
    await reveal('identity', 'Anagrafica', 'identita', page.locator('#identita'));
    await reveal('history', 'Storia clinica e fonti', 'timeline', page.locator('#timeline'));
    await reveal('prescribing', 'Guida alla prescrizione', 'plugin-prescribing', page.getByRole('navigation', { name: 'Tipo di prescrizione' }));

    await pending('identity', 'Anagrafica');
    await openFolder(noSources);
    await expect(confirmation).toHaveCount(0);
    assert.equal(new URL(page.url()).hash, '');

    await pending('history', 'Storia clinica e fonti', 'Sintetico B');
    await expect(confirmation).toHaveCount(0, { timeout: 18_000 });
    await pending('search', 'Ricerca locale', 'Sintetico B');
    await confirmation.click();
    await expect(page).toHaveURL(/\/\?area=incarico$/u);
    await page.getByRole('searchbox', { name: 'Cerca nella lista pazienti' }).fill('Sintetico B');
    await page.getByRole('option').filter({ hasText: 'Sintetico B' }).click();
    const openSelected = page.getByRole('link', { name: 'Apri scheda paziente', exact: true });
    await expect(openSelected).toHaveAttribute('href', `/patients/${noSources}/modules`);
    await openFolder(noSources, () => openSelected.click());

    await pending('prescribing', 'Guida alla prescrizione', 'Sintetico B');
    await page.getByRole('button', { name: 'Blocca', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Sblocca MediFlow', exact: true })).toBeVisible();
    await expect(confirmation).toHaveCount(0);
    assert.equal(new URL(page.url()).hash, '');
    assert.deepEqual(generationRequests, []);
    assert.deepEqual(providerCalls, []);
    assert.deepEqual(clinicalSnapshot(data), before);
});

async function syntheticLetter(taxCode) {
    const pdf = await PDFDocument.create();
    const font = await pdf.embedFont(StandardFonts.Helvetica);
    const sheet = pdf.addPage([595, 842]);
    ['Lettera di dimissione sintetica', 'Cognome: Sintetica', 'Nome: Enote', `Codice fiscale paziente: ${taxCode}`, 'Data referto: 02/02/2025']
        .forEach((line, index) => sheet.drawText(line, { x: 40, y: 800 - index * 40, size: 11, font }));
    return Buffer.from(await pdf.save());
}

test('real packaged local-ui opens Nuova scheda dai documenti after confirmation, also without a patient', {
    skip: process.env.MEDIFLOW_NAVIGATION_REAL !== '1' || process.platform === 'win32',
    timeout: 240_000,
}, async t => {
    const providerCalls = [];
    const { data, page, provider, pair, openFolder } = await productionFixture(t, (request, response) => {
        providerCalls.push(`${request.method} ${request.url}`);
        response.writeHead(503).end();
    });
    await saveSetting(page, 'aiUrl', `http://127.0.0.1:${provider.address().port}`);
    const open = await createPatient(page, 'Sintetico A');
    await openFolder(open);
    const { client } = await pair();
    const frames = [];
    const network = await page.context().newCDPSession(page);
    network.on('Network.eventSourceMessageReceived', frame => { frames.push(`${frame.eventId} ${frame.data}`); });
    await network.send('Network.enable');

    const intent = 'new_patient_from_documents';
    const fileName = 'Referto sintetico allegato.pdf';
    const prompt = page.getByTestId('plugin-local-ui-navigation');
    const confirmation = page.getByRole('button', { name: 'Apri la nuova scheda', exact: true });
    const entry = new URL('/patients/new#documento', page.url()).href;
    const before = clinicalSnapshot(data);

    for (const extra of [{ attachment: fileName }, { files: [{ name: fileName, mimeType: 'application/pdf' }] }, { uri: `file:///tmp/${fileName}` }]) {
        assert.deepEqual(await client.navigate({ intent, ...extra }), denial);
    }
    await expect(prompt).toHaveCount(0);
    assert.deepEqual(await client.request('tools/call', { name: 'mediflow.local_ui.navigate.v1', arguments: { intent },
        _meta: { attachments: [{ name: fileName, mimeType: 'application/pdf' }] } }), success);
    await expect(prompt).toContainText('Nuova scheda dai documenti: scegli i documenti in questa finestra.');
    await expect(prompt).not.toContainText('Sintetico A');
    await prompt.getByRole('button', { name: 'Annulla', exact: true }).click();
    await expect(prompt).toHaveCount(0);
    assert.equal(new URL(page.url()).pathname, `/patients/${open}/modules`);

    assert.deepEqual(await client.navigate({ intent }), success);
    await confirmation.click();
    await expect(page).toHaveURL(entry);
    const create = page.locator('#documento').getByTestId('patient-document-create');
    await expect(create.getByRole('button', { name: 'Scegli i documenti', exact: true })).toBeVisible();
    assert.deepEqual(clinicalSnapshot(data), before);

    await Promise.all([
        page.waitForResponse(response => response.url().endsWith('/api/plugin-local-ui/events') && response.status() === 200),
        page.goto('/plugin-local-ui'),
    ]);
    assert.deepEqual(await client.navigate({ intent }), success);
    await expect(prompt).toContainText('Nuova scheda dai documenti');
    await confirmation.click();
    await expect(page).toHaveURL(entry);
    if (process.env.MEDIFLOW_NAVIGATION_EVIDENCE) {
        await page.screenshot({ path: path.join(process.env.MEDIFLOW_NAVIGATION_EVIDENCE, `${intent}-senza-paziente.png`) });
    }
    assert.deepEqual(clinicalSnapshot(data), before);

    const choose = async files => {
        const [chooser] = await Promise.all([page.waitForEvent('filechooser'),
            create.getByRole('button', { name: 'Scegli i documenti', exact: true }).click()]);
        await chooser.setFiles(files);
    };
    await choose([]);
    await expect(page.getByTestId('dossier-group')).toHaveCount(0);
    await expect(create.getByRole('button', { name: 'Scegli i documenti', exact: true })).toBeVisible();
    assert.deepEqual(clinicalSnapshot(data), before);

    const taxCode = randomSyntheticTaxCode();
    const letter = { name: 'Lettera sintetica.pdf', mimeType: 'application/pdf', buffer: await syntheticLetter(taxCode) };
    const panel = page.getByTestId('dossier-import');
    const group = panel.getByTestId('dossier-group');
    const review = group.getByTestId('dossier-new-patient').getByTestId('patient-document-create');
    await choose([letter]);
    await expect(group).toHaveAttribute('data-identity', 'unmatched_cf', { timeout: 120_000 });
    await review.getByRole('button', { name: 'Avvia la revisione del documento' }).click();
    await expect(review.getByRole('heading', { name: 'Revisione dei dati' })).toBeVisible({ timeout: 60_000 });
    await review.getByRole('button', { name: 'Annulla e ritira', exact: true }).click();
    await expect(review.getByRole('heading', { name: 'Revisione dei dati' })).toHaveCount(0);
    assert.deepEqual(clinicalSnapshot(data), before);
    await panel.getByRole('button', { name: 'Scegli altri documenti', exact: true }).click();
    await expect(group).toHaveCount(0);

    await choose([letter]);
    await expect(group).toHaveAttribute('data-identity', 'unmatched_cf', { timeout: 120_000 });
    await review.getByRole('button', { name: 'Avvia la revisione del documento' }).click();
    await expect(review.getByRole('heading', { name: 'Revisione dei dati' })).toBeVisible({ timeout: 60_000 });
    await review.getByRole('button', { name: 'Usa tutte le proposte' }).click();
    await expect(review.getByLabel('Codice fiscale', { exact: true })).toHaveValue(taxCode);
    assert.deepEqual(clinicalSnapshot(data), before);
    await review.getByRole('button', { name: 'Prosegui alla conferma' }).click();
    await review.getByLabel('PIN di conferma').fill('1234');
    await review.getByRole('button', { name: 'Conferma creazione con PIN' }).click();
    await expect(review.getByRole('heading', { name: 'Scheda creata', exact: true })).toBeVisible({ timeout: 30_000 });
    if (process.env.MEDIFLOW_NAVIGATION_EVIDENCE) {
        await page.screenshot({ path: path.join(process.env.MEDIFLOW_NAVIGATION_EVIDENCE, `${intent}-scheda-creata.png`) });
    }

    const after = clinicalSnapshot(data);
    const created = after.patients.filter(row => !before.patients.some(old => old.id === row.id));
    assert.equal(created.length, 1);
    assert.equal(after.patients.length, before.patients.length + 1);
    const stored = after.attachments.filter(row => !before.attachments.some(old => old.id === row.id));
    assert.ok(stored.length > 0);
    assert.ok(stored.every(row => row.patient_id === created[0].id));
    for (const table of ['therapies', 'observations', 'service_prescriptions', 'prosthetic_prescriptions']) assert.deepEqual(after[table], before[table]);
    assert.ok(frames.length > 0);
    for (const frame of frames) assert.match(frame, /^(?:[a-f0-9-]{36}\/(?:initial|[a-f0-9-]{36}) [a-z_]+|[a-f0-9-]{36} reset| ?revoke| )$/u);
    assert.ok(!frames.some(frame => frame.includes('Referto') || frame.includes(taxCode)));
    assert.deepEqual(providerCalls, []);
});
