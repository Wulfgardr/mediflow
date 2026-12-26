import { demoIdentifier } from '../lib/fixtures/demo-identifiers.mjs';
import { randomUUID } from 'node:crypto';
import { readAgentRegistration } from '../packages/agent-client/src/credentials';
import { sealAgentItemNode } from '../packages/agent-client/src/cassette-crypto';
import Database from 'better-sqlite3';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { agentVisitPassphrase, agentVisitPin, createSyntheticAgentMandate } from './agent-visit-utils';
import { expect, test as isolatedTest } from './fixtures/isolated-runtime';
import { createPrivateKit, defaultKitIn, seedExpiredContext, withControlKitHome } from './fixtures/agent-kit-control';
import { documentRequests } from './fixtures/trusted-web-request';
import { bootstrapUnlockedSession } from './utils';
import type { Page } from '@playwright/test';

const test = isolatedTest.extend<object, { controlKit: void }>({
    controlKit: [async ({}, use) => withControlKitHome(use), { scope: 'worker', auto: true }],
});

const kitEndpoint = '/api/agent-mandates/local-kit';

test('il medico rinnova, scollega e riprende la pulizia del kit nelle impostazioni Agenti', async ({ page, isolatedRuntime, request }, testInfo) => {
    test.setTimeout(180_000);
    const kitDir = defaultKitIn(path.resolve(isolatedRuntime.dataDirectory, '../home'));
    const credentialDir = path.join(kitDir, '.agente');
    createPrivateKit(kitDir);
    const expiredContext = seedExpiredContext(kitDir);
    writeFileSync(path.join(kitDir, 'deposito.json'), JSON.stringify({ origine: isolatedRuntime.url }), { mode: 0o600 });
    const responseFor = (method: string) => page.waitForResponse(response => (
        response.url() === isolatedRuntime.url + (method === 'DELETE' || method === 'PATCH' ? '/api/agent-mandates/registrations' : kitEndpoint) && response.request().method() === method
    ));
    await createSyntheticAgentMandate(page);
    await expect(page.getByRole('button', { name: 'Collega', exact: true })).toBeVisible();
    await page.getByText('Cartella del kit', { exact: true }).click();
    const kitPathField = page.getByLabel('Percorso cartella del kit', { exact: true });
    await expect(kitPathField).toHaveValue(kitDir);
    expect(existsSync(expiredContext)).toBe(false);

    await page.getByRole('button', { name: 'Collega', exact: true }).click();
    await page.getByLabel('PIN per collegare Codex', { exact: true }).fill(agentVisitPin);
    const connecting = responseFor('POST');
    await page.getByRole('button', { name: 'Consenti', exact: true }).click();
    expect((await connecting).status()).toBe(201);
    await expect(page.getByText(/^Collegato · attivo/u)).toBeVisible();
    expect(readdirSync(credentialDir)).toHaveLength(2);

    const database = new Database(path.join(isolatedRuntime.dataDirectory, 'medical.db'));
    try {
        const agentRef = database.prepare("SELECT value FROM settings WHERE key='agent.localKitAgentRef'").pluck().get();
        expect(typeof agentRef).toBe('string');
        database.prepare('UPDATE agent_clients SET expires_at=? WHERE id=?').run(Date.now() - 60_000, agentRef);
        await page.getByRole('button', { name: 'Aggiorna', exact: true }).click();
        await expect(page.getByText('Collegato · mandato da rinnovare', { exact: true })).toBeVisible();

        const renewing = responseFor('PATCH');
        await page.getByRole('button', { name: 'Rinnova ora', exact: true }).click();
        expect.soft((await renewing).status(), 'Rinnova ora').toBe(200);
        await expect.soft(page.getByText(/^Collegato · attivo/u)).toBeVisible();

        const registration = readAgentRegistration(credentialDir, String(agentRef))!;
        const renewed = await request.get(isolatedRuntime.url + '/api/agent/v1/mandate', { headers: { Authorization: 'Bearer ' + registration.token } });
        expect(renewed.status()).toBe(200);
        const { credential, receipt } = await renewed.json();
        const headers = { Authorization: 'Bearer ' + credential.token };
        const agentContext = await request.get(isolatedRuntime.url + '/api/agent/v1/context', { headers });
        const { publicKey } = await agentContext.json();
        const fiscalCode = demoIdentifier(7);
        const created = await documentRequests(page).post('/api/patients', { data: { firstName: 'Enote', lastName: 'Sintetica', taxCode: fiscalCode } });
        expect(created.status()).toBe(201);
        const patient = await created.json();
        const visitId = randomUUID(), itemId = randomUUID();
        const seal = (id: string, kind: 'anchor' | 'note', data: Record<string, string>) => {
            const bytes = Buffer.from(JSON.stringify(data));
            return { envelope: sealAgentItemNode(publicKey, { mandateRef: receipt.mandateRef, visitId, itemId: id, kind }, bytes), byteLength: bytes.length };
        };
        const deposit = (data: Record<string, unknown>) => request.post(isolatedRuntime.url + '/api/agent/v1/visits', { headers, data: { ...data, visitId } });
        expect((await deposit({ operation: 'visita.apri', anchor: seal(visitId, 'anchor', { fiscalCode }).envelope })).status()).toBe(201);
        expect((await deposit({ operation: 'visita.nota', expectedRevision: 1, item: { id: itemId, kind: 'note', documentHash: null,
            ...seal(itemId, 'note', { text: 'Nota sintetica' }) } })).status()).toBe(201);
        expect((await deposit({ operation: 'visita.chiudi', expectedRevision: 2 })).status()).toBe(201);

        const manifestPath = path.join(kitDir, 'deposito.json');
        const manifest = readFileSync(manifestPath);
        writeFileSync(manifestPath, '{');
        const disconnecting = responseFor('DELETE');
        await page.getByRole('button', { name: 'Scollega', exact: true }).click();
        await expect(page.getByRole('dialog')).toContainText('1 visita in attesa. Potrai ancora applicarla.');
        await page.getByRole('dialog').screenshot({ path: testInfo.outputPath('conteggio-prima-dello-scollegamento.png') });
        await page.getByRole('dialog').getByRole('button', { name: 'Scollega', exact: true }).click();
        const disconnection = await disconnecting;
        expect(disconnection.status(), 'Scollega').toBe(200);
        const retryCleanup = page.getByRole('button', { name: 'Riprova pulizia', exact: true });
        await expect(retryCleanup).toBeVisible();
        await expect(page.getByRole('button', { name: 'Collega', exact: true })).toHaveCount(0);
        await expect(page.getByRole('button', { name: 'Salva percorso', exact: true })).toBeDisabled();

        writeFileSync(manifestPath, manifest);
        const retrying = responseFor('DELETE');
        await retryCleanup.click();
        expect((await retrying).status()).toBe(200);
        await expect(page.getByRole('button', { name: 'Collega', exact: true })).toBeVisible();
        const client = database.prepare('SELECT revoked_at AS revokedAt FROM agent_clients WHERE id=?').get(agentRef) as { revokedAt: number | null };
        expect.soft(client.revokedAt).not.toBeNull();
        expect.soft(readdirSync(credentialDir)).toEqual([]);

        const otherKit = path.resolve(isolatedRuntime.dataDirectory, '../altro-kit');
        createPrivateKit(otherKit);
        writeFileSync(path.join(otherKit, 'deposito.json'), '{}', { mode: 0o600 });
        await kitPathField.fill(otherKit);
        const saving = responseFor('PUT');
        await page.getByRole('button', { name: 'Salva percorso', exact: true }).click();
        expect((await saving).status()).toBe(200);
        const saved = await documentRequests(page).get(kitEndpoint);
        expect(await saved.json()).toMatchObject({ kitPath: realpathSync(otherKit), kitPathConfigured: true });

        await page.goto(isolatedRuntime.url + '/da-decidere');
        await page.getByLabel('Passphrase', { exact: true }).fill(agentVisitPassphrase);
        await page.getByRole('button', { name: 'Sblocca', exact: true }).click();
        const review = page.getByRole('region', { name: 'Visita ' + visitId });
        await expect(review.getByText('Agente scollegato', { exact: true })).toBeVisible();
        await review.screenshot({ path: testInfo.outputPath('visita-dopo-lo-scollegamento.png') });
        await review.getByRole('button', { name: 'Applica la visita', exact: true }).click();
        await expect(review).toHaveCount(0);
        expect(database.prepare('SELECT patient_id FROM entries WHERE id=?').pluck().get(itemId)).toBe(patient.id);
        expect(database.prepare("SELECT proposer_ref,mandate_ref FROM audit_events WHERE event_type='agent.visit.applied' AND subject_ref=?").all(visitId))
            .toEqual([{ proposer_ref: agentRef, mandate_ref: receipt.mandateRef }]);
    } finally {
        database.close();
    }
});

async function holdKitRequest(page: Page, url: string, method: string) {
    let release!: () => void, reached!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const held = new Promise<void>(resolve => { reached = resolve; });
    let pending = true;
    await page.route(url, async route => {
        if (!pending || route.request().method() !== method) return route.fallback();
        pending = false;
        reached();
        await gate;
        await route.continue();
    });
    return { held, release };
}

test('la cartella indicata dal plugin si collega senza codici e le risposte lente non sostituiscono il percorso digitato', async ({ page, isolatedRuntime }) => {
    test.setTimeout(120_000);
    const home = path.resolve(isolatedRuntime.dataDirectory, '../home');
    const downloads = path.join(home, 'Downloads');
    mkdirSync(downloads, { recursive: true, mode: 0o700 });
    const configured = spawnSync(process.execPath, [path.resolve(__dirname, '../plugins/mediflow-ambulatorio/start.mjs'), 'configura', isolatedRuntime.url, downloads], {
        env: { ...process.env, HOME: home, MEDIFLOW_AMBULATORIO_HOME: path.join(home, '.mediflow-ambulatorio') }, encoding: 'utf8',
    });
    expect(configured.status, configured.stderr).toBe(0);
    const kit = configured.stdout.trim().split(': ').pop()!;
    const url = isolatedRuntime.url + kitEndpoint;
    await createSyntheticAgentMandate(page);
    await page.getByText('Cartella del kit', { exact: true }).click();
    const field = page.getByLabel('Percorso cartella del kit', { exact: true });
    const save = page.getByRole('button', { name: 'Salva percorso', exact: true });

    const reading = await holdKitRequest(page, url, 'GET');
    await page.getByRole('button', { name: 'Aggiorna', exact: true }).click();
    try {
        await reading.held;
        await field.fill(kit);
    } finally { reading.release(); }
    await expect(page.getByText('Stato aggiornato.', { exact: true })).toBeVisible();
    await expect(field).toHaveValue(kit);

    const saving = await holdKitRequest(page, url, 'PUT');
    const sent = page.waitForRequest(request => request.url() === url && request.method() === 'PUT');
    await save.click();
    try {
        expect((await sent).postDataJSON()).toEqual({ kitPath: kit });
        await saving.held;
        await field.fill(kit + '-altra');
    } finally { saving.release(); }
    await expect(page.getByText('Percorso salvato.', { exact: true })).toBeVisible();
    await expect(field).toHaveValue(kit + '-altra');

    await field.fill('  ' + kit + '  ');
    const normalized = page.waitForResponse(response => response.url() === url && response.request().method() === 'PUT');
    await save.click();
    expect((await normalized).status()).toBe(200);
    await expect(field).toHaveValue(kit);
    await page.getByRole('button', { name: 'Collega', exact: true }).click();
    await page.getByLabel('PIN per collegare Codex', { exact: true }).fill(agentVisitPin);
    const connecting = page.waitForResponse(response => response.url() === url && response.request().method() === 'POST');
    await page.getByRole('button', { name: 'Consenti', exact: true }).click();
    expect((await connecting).status()).toBe(201);
    await expect(page.getByText(/^Collegato · attivo/u)).toBeVisible();
    const manifest = path.join(kit, 'deposito.json');
    expect(statSync(manifest).mode & 0o777).toBe(0o600);
    const deposito = JSON.parse(readFileSync(manifest, 'utf8'));
    expect(deposito).toMatchObject({ origine: isolatedRuntime.url, credenziali: path.join(kit, 'credenziali'), agente: expect.stringMatching(/^[a-f0-9-]{36}$/u) });
    expect(readdirSync(deposito.credenziali).sort()).toEqual([deposito.agente + '.json', deposito.agente + '.registration.json']);
});

const seededAccount = test.extend({ existingPin: agentVisitPin });

seededAccount('il fixture conserva il kit predefinito isolato anche al riavvio', async ({ isolatedRuntime, page }) => {
    const kitPath = defaultKitIn(path.resolve(isolatedRuntime.dataDirectory, '../home'));
    async function expectDefaultKit() {
        await bootstrapUnlockedSession(page, agentVisitPin);
        const response = await documentRequests(page).get(kitEndpoint);
        expect(response.status()).toBe(200);
        expect(await response.json()).toMatchObject({ kitPath, kitPathConfigured: false });
    }
    await expectDefaultKit();
    await isolatedRuntime.restart();
    await expectDefaultKit();
});
