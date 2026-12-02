import { randomUUID } from 'node:crypto';
import { readAgentRegistration } from '../packages/agent-client/src/credentials';
import { sealAgentItemNode } from '../packages/agent-client/src/cassette-crypto';
import Database from 'better-sqlite3';
import { mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { documentRequests } from './fixtures/trusted-web-request';
import { agentVisitPassphrase, agentVisitPin, createSyntheticAgentMandate } from './agent-visit-utils';
import { expect, test } from './fixtures/isolated-runtime';

const kitEndpoint = '/api/agent-mandates/local-kit';

test('il medico rinnova, scollega e riprende la pulizia del kit nelle impostazioni Agenti', async ({ page, isolatedRuntime, request }, testInfo) => {
    test.setTimeout(180_000);
    const kitDir = realpathSync(mkdtempSync(path.join(tmpdir(), 'mediflow-agent-kit-')));
    const credentialDir = path.join(kitDir, '.agente');
    let syntheticPathSaved = false;
    try {
        if (process.platform === 'win32') {
            execFileSync(process.execPath, ['--input-type=module', '-e',
                "import { restrictNewPrivateDirectory } from './scripts/windows-private-directory.mjs'; restrictNewPrivateDirectory(process.argv[1]);",
                kitDir], { cwd: path.resolve(__dirname, '..') });
        }
        writeFileSync(path.join(kitDir, 'deposito.json'), JSON.stringify({ origine: isolatedRuntime.url }), { mode: 0o600 });
        await page.route('**/api/agent-mandates/local-kit/context', async route => {
            if (syntheticPathSaved) return route.continue();
            if (route.request().method() === 'GET') return route.fulfill({ json: { count: 0 } });
            return route.abort();
        });
        await page.route('**/api/agent-mandates/local-kit', async route => {
            const request = route.request();
            if (request.method() === 'POST' || request.method() === 'PUT') {
                const body = request.postDataJSON() as { kitPath?: unknown } | null;
                if (body?.kitPath !== kitDir) return route.abort();
            } else if (request.method() !== 'GET' && !syntheticPathSaved) {
                return route.abort();
            }
            return route.continue();
        });

        const responseFor = (method: string) => page.waitForResponse(response => (
            response.url() === isolatedRuntime.url + (method === 'DELETE' ? '/api/agent-mandates/registrations' : kitEndpoint) && response.request().method() === method
        ));
        await createSyntheticAgentMandate(page);
        await expect(page.getByRole('button', { name: 'Collega', exact: true })).toBeVisible();
        await page.getByText('Cartella del kit', { exact: true }).click();
        const kitPathField = page.getByLabel('Percorso cartella del kit', { exact: true });
        await kitPathField.fill(kitDir);
        await expect(kitPathField).toHaveValue(kitDir);
        const saving = responseFor('PUT');
        await page.getByRole('button', { name: 'Salva percorso', exact: true }).click();
        expect((await saving).status()).toBe(200);
        syntheticPathSaved = true;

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
            const fiscalCode = 'RSSMRA80A01F205X';
            const created = await documentRequests(page).post('/api/patients', { data: { firstName: 'Elena', lastName: 'Sintetica', taxCode: fiscalCode } });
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
    } finally {
        rmSync(kitDir, { recursive: true, force: true });
    }
});
