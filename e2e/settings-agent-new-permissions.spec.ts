import { demoIdentifier } from '../lib/fixtures/demo-identifiers.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import type { Page, TestInfo } from '@playwright/test';
import { AGENT_OPERATIONS } from '../lib/agent-mandate-contract';
import { readAgentRegistration } from '../packages/agent-client/src/credentials';
import { completeAgentPairing, loadAgentVisitContext, prepareAndDepositAgentVisit, requestAgentPairing } from '../packages/agent-client/src/visit-client';
import { agentVisitPassphrase, agentVisitPin, createSyntheticAgentMandate } from './agent-visit-utils';
import { createPrivateKit, defaultKitIn, withControlKitHome } from './fixtures/agent-kit-control';
import { expect, test as isolatedTest } from './fixtures/isolated-runtime';
import { documentRequests } from './fixtures/trusted-web-request';
import { assertNoHorizontalOverflow } from './utils';

const test = isolatedTest.extend<object, { controlKit: void }>({
    controlKit: [async ({}, use) => withControlKitHome(use), { scope: 'worker', auto: true }],
});
test.describe.configure({ retries: 0 });

const fiscalCode = demoIdentifier(7);
const registrationsEndpoint = '/api/agent-mandates/registrations';
const added = ['visita.proponi.controllo', 'visita.proponi.allergia'];

async function visitWithAllergy(directory: string, substance: string) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const note = `Controllo sintetico. Riferita allergia a ${substance}.`;
    const allergy = `Allergia a ${substance}.`;
    const pdf = await PDFDocument.create(), font = await pdf.embedFont(StandardFonts.Helvetica), sheet = pdf.addPage();
    ['Codice fiscale paziente: ' + fiscalCode, 'Data visita: 2026-11-17', note, allergy]
        .forEach((line, index) => sheet.drawText(line, { x: 40, y: 780 - index * 24, font, size: 11 }));
    const bytes = await pdf.save(), extraction = path.join(directory, 'estrazione-preparata.json');
    writeFileSync(path.join(directory, 'nota-visita.pdf'), bytes);
    writeFileSync(extraction, JSON.stringify({ schema: 'mediflow.dossier_prepared_extraction.v1', preparedAt: new Date().toISOString(), preparedBy: 'Ambulatorio sintetico',
        sources: [{ sha256: createHash('sha256').update(bytes).digest('hex'), fileName: 'nota-visita.pdf', patient: { taxCode: fiscalCode }, documentDate: '2026-11-17',
            documentType: 'visita_specialistica', coverage: { pages: null, unreadablePages: [], complete: false, note: 'Originale da rivedere dal medico' }, facts: [
                { kind: 'document_entry', values: { text: note, date: '2026-11-17' }, quote: note },
                { kind: 'allergy', values: { substance }, quote: allergy },
            ] }] }));
    return extraction;
}

async function capture(page: Page, info: TestInfo, section: string, name: string) {
    for (const theme of ['light', 'dark']) for (const width of [390, 1440]) {
        await page.setViewportSize({ width, height: 1000 });
        await page.evaluate(value => {
            document.documentElement.classList.remove('light', 'dark');
            document.documentElement.classList.add(value);
            document.documentElement.style.colorScheme = value;
        }, theme);
        await assertNoHorizontalOverflow(page, [{ label: name, selector: 'document' }]);
        await page.locator(section).screenshot({ path: info.outputPath(`${name}-${theme}-${width}.png`), animations: 'disabled' });
    }
    await page.setViewportSize({ width: 1440, height: 1000 });
}

function extensionResponse(page: Page) {
    return page.waitForResponse(response => response.url().endsWith(registrationsEndpoint) && response.request().method() === 'POST');
}

test('Codex già collegato riceve i nuovi permessi con un PIN e resta lo stesso agente', async ({ page, isolatedRuntime }, info) => {
    test.setTimeout(240_000);
    const kit = defaultKitIn(path.resolve(isolatedRuntime.dataDirectory, '../home'));
    const credentials = path.join(kit, '.agente');
    createPrivateKit(kit);
    writeFileSync(path.join(kit, 'deposito.json'), JSON.stringify({ origine: isolatedRuntime.url }), { mode: 0o600 });
    await createSyntheticAgentMandate(page);
    const connection = isolatedRuntime.url + '/api/agent-mandates/local-kit';
    await page.route(connection, async route => {
        if (route.request().method() !== 'POST') return route.fallback();
        const body = route.request().postDataJSON();
        await route.continue({ postData: JSON.stringify({ ...body, mandate: { ...body.mandate, operations: AGENT_OPERATIONS } }) });
    });
    await page.getByRole('button', { name: 'Collega', exact: true }).click();
    await page.getByLabel('PIN per collegare Codex', { exact: true }).fill(agentVisitPin);
    await page.getByRole('button', { name: 'Consenti', exact: true }).click();
    await expect(page.getByText(/^Collegato · attivo/u)).toBeVisible();
    await page.unroute(connection);
    const created = await documentRequests(page).post('/api/patients', { data: { firstName: 'Enote', lastName: 'Sintetica', taxCode: fiscalCode } });
    expect(created.status()).toBe(201);
    const patient = await created.json();

    const database = new Database(path.join(isolatedRuntime.dataDirectory, 'medical.db'), { readonly: true, fileMustExist: true });
    try {
        const connectedAgent = () => String(database.prepare("SELECT value FROM settings WHERE key='agent.localKitAgentRef'").pluck().get());
        const agentRef = connectedAgent(), registration = readAgentRegistration(credentials, agentRef);
        expect(registration).not.toBeNull();
        const deposit = async (substance: string) => {
            const visitId = randomUUID();
            const extraction = await visitWithAllergy(info.outputPath(visitId), substance);
            return prepareAndDepositAgentVisit(credentials, agentRef, extraction, fiscalCode, undefined, visitId);
        };
        const before = await deposit('Penicillina');
        expect(before).toMatchObject({ status: 'closed', skipped: [{ kind: 'allergy', operation: 'visita.proponi.allergia' }] });

        const card = page.locator('#codex-ambulatorio');
        const row = card.getByText('Nuovi permessi: proporre controlli, proporre allergie', { exact: true });
        const field = card.getByLabel('PIN per Codex · Ambulatorio', { exact: true });
        const authorize = card.getByRole('button', { name: 'Autorizza', exact: true });
        await expect(row).toBeVisible();
        await expect(page.locator('#client').getByText(/^Nuovi permessi/u)).toHaveCount(0);
        await capture(page, info, '#codex-ambulatorio', 'codex-riga');
        await row.focus();
        await page.keyboard.press('Enter');
        await expect(card.getByText('Valgono dalla prossima visita. L’accesso si rinnova per 24 ore.', { exact: true })).toBeVisible();
        await expect(authorize).toBeDisabled();
        await page.keyboard.press('Tab');
        await expect(field).toBeFocused();
        await capture(page, info, '#codex-ambulatorio', 'codex-pin');

        await field.pressSequentially('13571357');
        const refusing = extensionResponse(page);
        await page.keyboard.press('Enter');
        expect((await refusing).status()).toBe(403);
        await expect(card.getByRole('alert')).toHaveText('Operazione non riuscita. Riprova.');
        await expect(field).toHaveValue('');
        await capture(page, info, '#codex-ambulatorio', 'codex-pin-errato');

        await field.fill(agentVisitPin);
        await page.keyboard.press('Tab');
        await expect(authorize).toBeFocused();
        const extending = extensionResponse(page);
        await page.keyboard.press('Enter');
        const extension = await extending;
        expect(extension.status()).toBe(200);
        expect(extension.request().postDataJSON()).toEqual({ id: agentRef, operations: added, pin: agentVisitPin });
        await expect(card.getByRole('status')).toHaveText('Permessi aggiunti.');
        await expect(row).toHaveCount(0);
        await capture(page, info, '#codex-ambulatorio', 'codex-permessi-aggiunti');

        const after = await deposit('Lattice');
        expect(after).toMatchObject({ agentRef, status: 'closed' });
        expect(after).not.toHaveProperty('skipped');
        expect(after.mandateRef).not.toBe(before.mandateRef);
        expect(connectedAgent()).toBe(agentRef);
        expect(readAgentRegistration(credentials, agentRef)).toEqual(registration);

        await page.goto(isolatedRuntime.url + '/da-decidere');
        await page.getByLabel('Passphrase', { exact: true }).fill(agentVisitPassphrase);
        await page.getByRole('button', { name: 'Sblocca', exact: true }).click();
        const earlier = page.getByRole('region', { name: 'Visita ' + before.visitId });
        await earlier.getByRole('button', { name: 'Applica la visita', exact: true }).click();
        await expect(earlier).toHaveCount(0);
        expect(database.prepare('SELECT count(*) FROM entries WHERE patient_id=?').pluck().get(patient.id)).toBe(1);
        expect(database.prepare("SELECT proposer_ref,mandate_ref FROM audit_events WHERE event_type='agent.visit.applied' AND subject_ref=?").all(before.visitId))
            .toEqual([{ proposer_ref: agentRef, mandate_ref: before.mandateRef }]);
        const complete = page.getByRole('region', { name: 'Visita ' + after.visitId });
        await expect(complete.getByText('Lattice', { exact: false }).first()).toBeVisible();
        await complete.screenshot({ path: info.outputPath('visita-con-allergia.png'), animations: 'disabled' });

        const unlocked = await deposit('Polline');
        expect(unlocked).toMatchObject({ agentRef, status: 'closed' });
        expect(unlocked).not.toHaveProperty('skipped');
        expect([before.mandateRef, after.mandateRef]).not.toContain(unlocked.mandateRef);
        expect(readAgentRegistration(credentials, agentRef)).toEqual(registration);
        const flags = JSON.stringify({ flags: added.map(operation => 'operation:' + operation) });
        expect(database.prepare(`SELECT mandate_ref,redacted_metadata FROM audit_events
            WHERE event_type='agent.mandate.renewed' AND redacted_metadata IS NOT NULL ORDER BY rowid`).all())
            .toEqual([after, unlocked].map(({ mandateRef }) => ({ mandate_ref: mandateRef, redacted_metadata: flags })));
    } finally { database.close(); }
});

test('un agente abbinato a mano riceve i nuovi permessi da App collegate', async ({ page, isolatedRuntime }, info) => {
    test.setTimeout(180_000);
    await createSyntheticAgentMandate(page);
    const credentials = info.outputPath('private-agent');
    mkdirSync(credentials, { mode: 0o700 });
    const pairing = await requestAgentPairing(credentials, isolatedRuntime.url, 'Agente di prova', [...AGENT_OPERATIONS]);
    await page.getByRole('button', { name: 'Aggiorna', exact: true }).click();
    await page.getByLabel('Rinnova allo sblocco', { exact: true }).check();
    await page.getByLabel('PIN per Agente di prova', { exact: true }).fill(agentVisitPin);
    await page.getByRole('button', { name: 'Approva ' + pairing.code, exact: true }).click();
    await expect(page.getByText('Agente di prova abbinato.', { exact: true })).toBeVisible();
    const { agentRef } = await completeAgentPairing(credentials, pairing.requestId);
    if (!agentRef) throw new Error('Synthetic registration unavailable');
    const registration = readAgentRegistration(credentials, agentRef);

    const apps = page.locator('#client');
    const row = apps.getByText('Nuovi permessi: proporre controlli, proporre allergie', { exact: true });
    await expect(row).toBeVisible();
    await expect(page.locator('#codex-ambulatorio').getByText(/^Nuovi permessi/u)).toHaveCount(0);
    await row.click();
    await apps.getByLabel('PIN per Agente di prova', { exact: true }).fill(agentVisitPin);
    await capture(page, info, '#client', 'app-collegate-pin');
    const extending = extensionResponse(page);
    await apps.getByRole('button', { name: 'Autorizza', exact: true }).click();
    expect((await extending).status()).toBe(200);
    await expect(apps.getByRole('status')).toHaveText('Permessi aggiunti.');
    await expect(row).toHaveCount(0);
    await capture(page, info, '#client', 'app-collegate-permessi-aggiunti');
    const context = await loadAgentVisitContext(credentials, agentRef);
    expect(context.operations).toEqual([...AGENT_OPERATIONS, ...added]);
    expect(readAgentRegistration(credentials, agentRef)).toEqual(registration);
});
