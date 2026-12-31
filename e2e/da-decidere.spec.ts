import { demoIdentifier } from '../lib/fixtures/demo-identifiers.mjs';
import { expect, test } from './fixtures/isolated-runtime';
import { randomUUID, createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import Database from 'better-sqlite3';
import { agentVisitPassphrase, agentVisitPin, createSyntheticAgentMandate } from './agent-visit-utils';
import { completeAgentPairing, loadAgentVisitContext, prepareAndDepositAgentVisit, requestAgentVisitConfirmation, requestAgentPairing, retrieveAgentMandate } from '../packages/agent-client/src/visit-client';
import { sealAgentItemNode } from '../packages/agent-client/src/cassette-crypto';
import { documentRequests, fetchInterceptedRequest } from './fixtures/trusted-web-request';
import { assertSummaryLabelColumn } from './utils';

const fiscalCode = demoIdentifier(7);
const captures = process.env.MEDIFLOW_DA_DECIDERE_CAPTURES;
test.describe.configure({ retries: 0 });

type Runtime = { url: string; dataDirectory: string };
type Info = { outputPath: (...segments: string[]) => string };
type Page = Parameters<typeof createSyntheticAgentMandate>[0];

async function pairKitAndCreatePatient(page: Page, isolatedRuntime: Runtime, info: Info) {
    await createSyntheticAgentMandate(page);
    const credentials = info.outputPath('private-agent');
    mkdirSync(credentials, { mode: 0o700 });
    const pairing = await requestAgentPairing(credentials, isolatedRuntime.url, 'Kit sintetico Da decidere');
    await page.getByRole('button', { name: 'Aggiorna', exact: true }).click();
    await page.getByRole('button', { name: 'Approva ' + pairing.code, exact: true }).click();
    const access = await completeAgentPairing(credentials, pairing.requestId);
    if (access.status !== 'approved') throw new Error('Synthetic mandate unavailable');
    const patient = await page.evaluate(async cf => {
        const response = await fetch('/api/patients', { method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ firstName: 'Enote', lastName: 'Sintetica', taxCode: cf, birthDate: '1980-01-01T00:00:00.000Z', address: '', phone: '', diagnoses: [] }) });
        if (!response.ok) throw new Error('SYNTHETIC_PATIENT_SETUP_FAILED');
        return response.json() as Promise<{ id: string }>;
    }, fiscalCode);
    return { credentials, agentRef: access.agentRef, patient };
}

function syntheticSources(directory: string, patient: { taxCode: string; firstName?: string; lastName?: string } = { taxCode: fiscalCode }) {
    return async (lines: string[], documentDate: string | null, facts: unknown[], isNote = false) => {
        const pdf = await PDFDocument.create(), font = await pdf.embedFont(StandardFonts.Helvetica), sheet = pdf.addPage();
        lines.forEach((line, index) => sheet.drawText(line, { x: 40, y: 780 - index * 24, font, size: 11 }));
        const bytes = await pdf.save();
        const sha256 = createHash('sha256').update(bytes).digest('hex');
        const fileName = isNote ? 'nota-visita.pdf' : sha256 + '.pdf';
        writeFileSync(path.join(directory, fileName), bytes);
        return { sha256, fileName, patient, documentDate,
            documentType: isNote ? 'visita_specialistica' : 'altro', facts,
            coverage: { pages: null, unreadablePages: [], complete: false, note: 'Originale da rivedere dal medico' } };
    };
}

async function openDaDecidere(page: Page, url: string) {
    await page.goto(url + '/in-arrivo');
    await page.getByLabel('Passphrase', { exact: true }).fill(agentVisitPassphrase);
    await page.getByRole('button', { name: 'Sblocca', exact: true }).click();
    await expect(page).toHaveURL(/\/da-decidere$/u);
}

async function lockAndFillPassphrase(page: Page) {
    const locked = page.waitForResponse(response => response.url().endsWith('/api/auth/lock'));
    await page.getByRole('button', { name: 'Blocca', exact: true }).first().click();
    expect((await locked).ok()).toBe(true);
    await page.getByLabel('Passphrase', { exact: true }).fill(agentVisitPassphrase);
}

test('the physician decides a kit visit one proposal at a time, and the visit is never reported as applied in full', async ({ page, isolatedRuntime }, info) => {
    test.setTimeout(150000);
    const shot = async (name: string) => {
        await page.screenshot({ path: info.outputPath(name + '.png'), fullPage: true });
        if (captures) await page.screenshot({ path: path.join(captures, name + '.png'), fullPage: true });
    };
    const { credentials, agentRef, patient } = await pairKitAndCreatePatient(page, isolatedRuntime, info);

    const visitId = randomUUID();
    const directory = info.outputPath(visitId);
    mkdirSync(directory, { mode: 0o700 });
    const note = 'S: Controllo sintetico.\nO: Dati sintetici.\nA: Stabile.\nP: Vitamina D e visita pneumologica.';
    const therapy = 'Assume Dibase colecalciferolo 25.000 UI una fiala ogni 15 giorni, AIC 036588019, ATC A11CC05.';
    const service = 'Prescritta visita pneumologica di controllo.';
    const exemption = 'Confermata esenzione codice E30.';
    const source = syntheticSources(directory);
    const prescription = await source(['Paziente CF ' + fiscalCode, 'Data Prescrizione: 17/11/2026', therapy, service, exemption], null, [
        { kind: 'therapy', values: { drugName: 'Dibase', activePrinciple: 'colecalciferolo', dosage: '25.000 UI una fiala ogni 15 giorni', aic: '036588019', atc: 'A11CC05' }, quote: therapy },
        { kind: 'service_prescription', values: { serviceName: 'visita pneumologica di controllo' }, quote: service },
        { kind: 'exemption', values: { code: 'E30' }, quote: exemption },
    ]);
    const visitNote = await source(['Codice fiscale paziente: ' + fiscalCode, 'Data visita: 2026-11-17', ...note.split('\n')], '2026-11-17', [
        { kind: 'document_entry', values: { text: note, date: '2026-11-17' }, quote: note },
    ], true);
    const extraction = path.join(directory, 'estrazione-preparata.json');
    writeFileSync(extraction, JSON.stringify({ schema: 'mediflow.dossier_prepared_extraction.v1',
        preparedAt: new Date().toISOString(), preparedBy: 'Ambulatorio Codex', sources: [prescription, visitNote] }));
    const receipt = await prepareAndDepositAgentVisit(credentials, agentRef, extraction, fiscalCode, undefined, visitId);
    expect(receipt.status).toBe('closed');

    await openDaDecidere(page, isolatedRuntime.url);
    await expect(page.getByRole('heading', { name: 'Da decidere', exact: true, level: 1 })).toBeVisible();
    const visit = page.getByRole('region', { name: 'Visita ' + visitId });
    await expect(visit.getByText('Pronta da applicare', { exact: true })).toBeVisible({ timeout: 30000 });
    await expect(page.getByRole('complementary', { name: 'MediFlow', exact: true }).getByRole('link', { name: 'Da decidere', exact: true })).toHaveAttribute('aria-current', 'page');
    const proposal = (heading: string) => visit.locator('article').filter({ has: page.getByRole('heading', { name: heading, exact: true }) });
    await expect(proposal('Terapia proposta').getByRole('complementary', { name: 'Fonte' }).getByText(therapy)).toBeVisible();
    await shot('1-visita-da-decidere');

    const database = new Database(path.join(isolatedRuntime.dataDirectory, 'medical.db'), { readonly: true, fileMustExist: true });
    try {
        const therapies = () => database.prepare('SELECT drug_name AS drug, dosage, aic, atc FROM therapies WHERE patient_id = ?').all(patient.id);
        const services = () => database.prepare('SELECT id FROM service_prescriptions WHERE patient_id = ?').all(patient.id);
        const entries = () => database.prepare('SELECT id FROM entries WHERE patient_id = ?').all(patient.id);
        const events = (type: string) => database.prepare('SELECT actor_ref AS actor, occurred_at AS at, redacted_metadata AS metadata FROM audit_events WHERE event_type = ? AND (request_id = ? OR subject_ref = ?)')
            .all(type, visitId, visitId) as Array<{ actor: string; at: number; metadata: string }>;
        const exemptions = async () => ((await (await documentRequests(page).get('/api/patients/' + patient.id)).json()).exemptions ?? []) as string[];

        await proposal('Terapia proposta').getByRole('button', { name: 'Correggi', exact: true }).click();
        const correction = visit.getByRole('form', { name: 'Correggi terapia proposta' });
        const withoutCodes = correction.getByText('Senza codice AIC e ATC: valevano per il farmaco depositato.', { exact: true });
        await correction.getByLabel('Posologia', { exact: true }).fill('25.000 UI una fiala ogni 30 giorni');
        await expect(withoutCodes).toHaveCount(0);
        await correction.getByLabel('Farmaco', { exact: true }).fill('Colecalciferolo Sintetico');
        await expect(withoutCodes).toBeVisible();
        await shot('2-correggi-farmaco-e-dose');
        await correction.getByRole('button', { name: 'Tieni corretta', exact: true }).click();
        const decided = visit.getByRole('region', { name: 'Voci decise' });
        await expect(decided.getByText('Corretta in scheda', { exact: true })).toHaveCount(1);
        await expect(decided.getByText('ogni 15 giorni')).toHaveCount(0);
        expect(therapies()).toEqual([{ drug: 'Colecalciferolo Sintetico', dosage: '25.000 UI una fiala ogni 30 giorni', aic: null, atc: null }]);
        expect(services()).toEqual([]);
        expect(entries()).toEqual([]);
        await expect(visit.getByText('Decisa in parte', { exact: true })).toBeVisible();

        await proposal('Esenzione proposta').getByRole('button', { name: 'Scarta', exact: true }).click();
        await expect(decided.getByText('Scartata', { exact: true })).toHaveCount(1);
        expect(await exemptions()).toEqual([]);
        const [discard] = events('agent.item.discarded');
        expect(discard?.at).toBeGreaterThan(0);
        expect(discard?.actor).toBeTruthy();

        await proposal('Prestazione proposta').getByRole('button', { name: 'Tieni', exact: true }).click();
        await expect(decided.getByText('In scheda', { exact: true })).toHaveCount(1);
        expect(services()).toHaveLength(1);
        await shot('3-voci-decise');
        expect(events('agent.visit.applied')).toEqual([]);

        await visit.getByRole('button', { name: 'Applica le voci rimaste', exact: true }).click();
        await expect(visit).toHaveCount(0);
        expect(entries()).toHaveLength(1);
        expect(therapies()).toHaveLength(1);
        expect(await exemptions()).toEqual([]);
        expect(events('agent.visit.decided')).toHaveLength(1);
        expect(events('agent.visit.applied').map(event => JSON.parse(event.metadata).flags)).toEqual([['review']]);
        const incoming = await (await documentRequests(page).get('/api/agent-mandates/incoming?visit=' + visitId)).json();
        expect(incoming.discardedItemIds).toHaveLength(1);
        const index = await (await documentRequests(page).get('/api/agent-mandates/incoming')).json();
        expect(index.visits).not.toContainEqual(expect.objectContaining({ id: visitId }));
        await shot('4-visita-decisa');
    } finally { database.close(); }

    await page.getByRole('navigation', { name: 'Filtri', exact: true }).getByRole('link', { name: 'Documenti', exact: true }).click();
    await expect(page).toHaveURL(/\/da-decidere\?vista=documenti$/u);
    await expect(page.getByRole('button', { name: 'Scegli cartella', exact: true })).toBeVisible();
    await shot('5-filtro-documenti');
});

test('a therapy from a prescription without a stated status asks the physician, and Tieni writes the chosen status once, with audit, on the visit chart', async ({ page, isolatedRuntime }, info) => {
    test.setTimeout(150000);
    const shot = async (name: string) => {
        await page.screenshot({ path: info.outputPath(name + '.png'), fullPage: true });
        if (captures) await page.screenshot({ path: path.join(captures, name + '.png'), fullPage: true });
    };
    const { credentials, agentRef, patient } = await pairKitAndCreatePatient(page, isolatedRuntime, info);
    const visitId = randomUUID();
    const directory = info.outputPath(visitId);
    mkdirSync(directory, { mode: 0o700 });
    const source = syntheticSources(directory);
    const drug = 'FARMACO SINTETICO 150MG 28 compresse';
    const recipe = await source(['Paziente CF ' + fiscalCode, 'Data Prescrizione: 23/11/2026', 'Rp/', drug, 'Confezioni: 1'], null, [
        { kind: 'therapy', values: { drugName: 'FARMACO SINTETICO 150MG' }, quote: drug },
    ]);
    const note = 'S: Ricetta sintetica.\nO: Dati sintetici.\nA: Stabile.\nP: Terapia dalla ricetta.';
    const visitNote = await source(['Codice fiscale paziente: ' + fiscalCode, 'Data visita: 2026-11-23', ...note.split('\n')], '2026-11-23', [
        { kind: 'document_entry', values: { text: note, date: '2026-11-23' }, quote: note },
    ], true);
    const extraction = path.join(directory, 'estrazione-preparata.json');
    writeFileSync(extraction, JSON.stringify({ schema: 'mediflow.dossier_prepared_extraction.v1',
        preparedAt: new Date().toISOString(), preparedBy: 'Ambulatorio Codex', sources: [recipe, visitNote] }));
    expect((await prepareAndDepositAgentVisit(credentials, agentRef, extraction, fiscalCode, undefined, visitId)).status).toBe('closed');

    await openDaDecidere(page, isolatedRuntime.url);
    const visit = page.getByRole('region', { name: 'Visita ' + visitId });
    const proposal = visit.locator('article').filter({ has: page.getByRole('heading', { name: 'Terapia proposta', exact: true }) });
    await expect(proposal.getByText('Il documento non indica lo stato della terapia.', { exact: true })).toBeVisible({ timeout: 30000 });
    await expect(proposal.getByText(/status|Campo obbligatorio|non valido/u)).toHaveCount(0);
    await expect(proposal.getByText('Manca lo stato', { exact: true })).toBeVisible();
    await expect(proposal.getByText('FARMACO SINTETICO 150MG', { exact: true }).first()).toBeVisible();
    await expect(proposal.getByText('23/11/2026', { exact: true })).toBeVisible();
    await expect(proposal.getByText('Non indicata nel documento', { exact: true })).toHaveCount(1);
    await expect(proposal.getByRole('button', { name: 'Apri Documento del 23/11/2026', exact: true })).toBeVisible();
    await expect(visit.getByRole('group', { name: 'Decidi Documento del 23/11/2026', exact: true })).toBeVisible();
    await expect(proposal.getByText(/[0-9a-f]{64}/u)).toHaveCount(0);
    const keep = proposal.getByRole('button', { name: 'Tieni', exact: true });
    await expect(keep).toBeDisabled();
    await expect(visit.getByRole('button', { name: 'Applica le voci chiare', exact: true })).toBeEnabled();
    await shot('6-ricetta-senza-stato');

    const database = new Database(path.join(isolatedRuntime.dataDirectory, 'medical.db'), { readonly: true, fileMustExist: true });
    try {
        const therapies = () => database.prepare('SELECT id, patient_id AS patientId, drug_name AS drug, status, dosage FROM therapies').all() as
            Array<{ id: string; patientId: string; drug: string; status: string; dosage: string }>;
        await proposal.getByRole('radio', { name: 'In corso', exact: true }).check();
        await expect(keep).toBeEnabled();
        await expect(keep).toHaveClass(/mf-button-secondary/u);
        await expect(proposal.getByText('Manca lo stato', { exact: true })).toHaveCount(0);
        await shot('7-ricetta-stato-scelto');
        await keep.click();
        await expect(visit.getByRole('region', { name: 'Voci decise' }).getByText('In scheda', { exact: true })).toHaveCount(1);
        const written = therapies();
        expect(written.map(({ patientId, drug, status, dosage }) => ({ patientId, drug, status, dosage })))
            .toEqual([{ patientId: patient.id, drug: 'FARMACO SINTETICO 150MG', status: 'active', dosage: 'non indicata nel documento' }]);
        expect(database.prepare("SELECT 1 FROM audit_events WHERE event_type = 'therapy.created' AND subject_ref = ?").all(written[0]!.id)).toHaveLength(1);
        const applied = database.prepare("SELECT redacted_metadata AS metadata FROM audit_events WHERE event_type = 'agent.item.applied' AND request_id = ?")
            .all(visitId) as Array<{ metadata: string }>;
        expect(applied).toHaveLength(1);
        expect(JSON.parse(applied[0]!.metadata).flags ?? []).not.toContain('corrected');
        await visit.getByRole('button', { name: 'Applica le voci rimaste', exact: true }).click();
        await expect(visit).toHaveCount(0);
        expect(therapies()).toHaveLength(1);
    } finally { database.close(); }
});


test('WUL-973: Da decidere keeps closed deposits after lock and renewal, including a legacy transcription without a PDF', async ({ page, isolatedRuntime }, info) => {
    test.setTimeout(150000);
    await createSyntheticAgentMandate(page);
    const credentials = info.outputPath('private-agent');
    mkdirSync(credentials, { mode: 0o700 });
    const name = 'Kit sintetico WUL-973';
    const pairing = await requestAgentPairing(credentials, isolatedRuntime.url, name);
    await page.getByRole('button', { name: 'Aggiorna', exact: true }).click();
    await page.getByLabel('Rinnova allo sblocco', { exact: true }).check();
    await page.getByLabel('PIN per ' + name, { exact: true }).fill(agentVisitPin);
    await page.getByRole('button', { name: 'Approva ' + pairing.code, exact: true }).click();
    const access = await completeAgentPairing(credentials, pairing.requestId);
    if (access.status !== 'registered') throw new Error('Synthetic agent registration unavailable');

    const lockAndUnlock = async () => {
        await lockAndFillPassphrase(page);
        const renewed = page.waitForResponse(response => response.url().endsWith('/api/agent-mandates/unlock'));
        await page.getByRole('button', { name: 'Sblocca', exact: true }).click();
        expect((await renewed).status()).toBe(204);
        await expect(page.getByRole('navigation', { name: 'Navigazione principale', exact: true })).toBeVisible();
    };
    await lockAndUnlock();
    const mandateA = await retrieveAgentMandate(credentials, access.agentRef);
    const context = await loadAgentVisitContext(credentials, access.agentRef);
    const legacyId = randomUUID(), openId = randomUUID(), preparedId = randomUUID();
    const anotherCf = demoIdentifier(11);
    const call = async (data: object) => {
        const response = await fetch(isolatedRuntime.url + '/api/agent/v1/visits', {
            method: 'POST', headers: { Authorization: 'Bearer ' + context.access.token, 'Content-Type': 'application/json' },
            body: JSON.stringify(data),
        });
        expect(response.ok).toBe(true);
        return (await response.json()).receipt as { revision: number; status: string };
    };
    const seal = (visitId: string, itemId: string, kind: 'anchor' | 'transcription', value: object) => {
        const bytes = new TextEncoder().encode(JSON.stringify(value));
        return { envelope: sealAgentItemNode(context.publicKey, { mandateRef: mandateA.mandateRef, visitId, itemId, kind }, bytes), byteLength: bytes.byteLength };
    };
    const open = (visitId: string) => call({ operation: 'visita.apri', visitId,
        anchor: seal(visitId, visitId, 'anchor', { fiscalCode: anotherCf }).envelope });
    const started = await open(legacyId);
    const transcriptId = randomUUID();
    const added = await call({ operation: 'visita.trascrizione', visitId: legacyId, expectedRevision: started.revision, item: {
        id: transcriptId, kind: 'transcription', ...seal(legacyId, transcriptId, 'transcription', { text: 'Trascrizione sintetica' }), documentHash: null,
    } });
    expect((await call({ operation: 'visita.chiudi', visitId: legacyId, expectedRevision: added.revision })).status).toBe('closed');
    expect((await open(openId)).status).toBe('open');

    const directory = info.outputPath('prepared');
    mkdirSync(directory, { mode: 0o700 });
    const note = 'Nota sintetica della visita.';
    const pdf = await syntheticSources(directory, { taxCode: fiscalCode, firstName: 'Qax', lastName: 'Sintetica' })(
        ['Paziente CF ' + fiscalCode, note], '2026-11-27', [{ kind: 'document_entry', values: { text: note }, quote: note }], true);
    const extraction = path.join(directory, 'prepared.json');
    writeFileSync(extraction, JSON.stringify({ schema: 'mediflow.dossier_prepared_extraction.v1',
        preparedAt: new Date().toISOString(), preparedBy: 'Ambulatorio Codex', sources: [pdf] }));
    const receipt = await prepareAndDepositAgentVisit(credentials, access.agentRef, extraction, fiscalCode, undefined, preparedId);
    expect(receipt).toMatchObject({ status: 'closed', mandateRef: mandateA.mandateRef });

    await lockAndUnlock();
    const mandateB = await retrieveAgentMandate(credentials, access.agentRef);
    expect(mandateB.mandateRef).not.toBe(mandateA.mandateRef);
    const database = new Database(path.join(isolatedRuntime.dataDirectory, 'medical.db'), { readonly: true, fileMustExist: true });
    try {
        expect(database.prepare('SELECT revoked_at FROM agent_mandates WHERE id=?').pluck().get(mandateA.mandateRef)).toEqual(expect.any(Number));
        await page.getByRole('button', { name: 'Riduci navigazione', exact: true }).click();
        await page.setViewportSize({ width: 440, height: 850 });
        const nav = page.getByRole('navigation', { name: 'Navigazione principale', exact: true });
        const incoming = nav.getByRole('link', { name: /^Da decidere/u });
        await expect.soft(incoming.locator('small')).toBeVisible({ timeout: 5000 });
        await expect.soft(incoming.locator('small')).toHaveText('3', { timeout: 10000 });
        await incoming.click();
        const region = (id: string) => page.getByRole('region', { name: 'Visita ' + id });
        const apply = (id: string) => region(id).getByRole('button', { name: /applica la visita/iu });
        const newName = (id: string) => region(id).getByLabel('Nome', { exact: true });
        const lastName = (id: string) => region(id).getByLabel('Cognome', { exact: true });
        await expect.soft(region(openId).getByRole('alert')).toHaveText('Il deposito della visita non è concluso.', { timeout: 3000 });
        await expect(region(openId).getByRole('button', { name: /applica la visita/iu })).toHaveCount(0);
        await expect.soft(newName(legacyId)).toHaveValue('', { timeout: 3000 });
        await expect.soft(newName(preparedId)).toHaveValue('Qax', { timeout: 3000 });
        await expect.soft(lastName(preparedId)).toHaveValue('Sintetica', { timeout: 3000 });
        if (await newName(legacyId).isVisible()) {
            await expect(apply(legacyId)).toBeDisabled();
            await newName(legacyId).fill('Qaw');
            await lastName(legacyId).fill('Sintetica');
            const privacy = page.getByTestId('privacy-mode-header-toggle');
            await privacy.click();
            await expect(privacy).toHaveAttribute('aria-pressed', 'true');
            await expect(page.getByRole('region', { name: /^Visita /u })).toHaveCount(0);
            await expect(page.getByText('Trascrizione sintetica', { exact: true })).toBeHidden();
            await expect(page.getByLabel('Codice fiscale', { exact: true }).filter({ visible: true })).toHaveCount(0);
            await privacy.click();
            await expect(newName(legacyId)).toHaveValue('Qaw');
            await expect(lastName(legacyId)).toHaveValue('Sintetica');
            const cf = region(legacyId).getByLabel('Codice fiscale', { exact: true });
            await expect(cf).toHaveValue(anotherCf);
            await cf.fill('ERRATO');
            await expect(apply(legacyId)).toBeDisabled();
            await expect(region(legacyId).getByText('Controlla il codice fiscale della visita.', { exact: true })).toBeVisible();
            await cf.fill(demoIdentifier(40));
        }
        if (await newName(preparedId).isVisible()) await newName(preparedId).fill('Qax Xdema');
        await page.screenshot({ path: info.outputPath('prima-della-conferma.png'), fullPage: true });
        for (const id of [legacyId, preparedId]) {
            await expect.soft(apply(id)).toBeEnabled({ timeout: 3000 });
            if (await apply(id).isEnabled()) await apply(id).click();
            await expect.soft(region(id)).toHaveCount(0, { timeout: 5000 });
        }
        const patient = database.prepare('SELECT first_name, last_name, tax_code FROM patients WHERE id=?');
        expect.soft(patient.get(legacyId)).toEqual({ first_name: 'Qaw', last_name: 'Sintetica', tax_code: demoIdentifier(40) });
        expect.soft(patient.get(preparedId)).toEqual({ first_name: 'Qax Xdema', last_name: 'Sintetica', tax_code: fiscalCode });
        const entries = database.prepare('SELECT count(*) FROM entries WHERE patient_id=?').pluck();
        expect.soft(entries.get(legacyId)).toBe(1);
        expect.soft(entries.get(preparedId)).toBe(1);
        const applied = database.prepare("SELECT mandate_ref AS mandate, proposer_ref AS proposer FROM audit_events WHERE event_type='agent.visit.applied' AND subject_ref=?");
        for (const id of [legacyId, preparedId]) expect.soft(applied.all(id)).toEqual([{ mandate: mandateA.mandateRef, proposer: access.agentRef }]);
        await expect.soft(incoming.locator('small')).toHaveText('1');
        await page.screenshot({ path: info.outputPath('dopo-la-conferma.png'), fullPage: true });
    } finally { database.close(); }
});

async function openVisitDecisionFixture(page: Page, runtime: Runtime, info: Info, more: Array<Array<['note' | 'transcription', object]>> = []) {
    const { credentials, agentRef, patient } = await pairKitAndCreatePatient(page, runtime, info);
    const context = await loadAgentVisitContext(credentials, agentRef);
    const { mandateRef, token } = context.access;
    const call = async (body: object) => {
        const response = await fetch(runtime.url + '/api/agent/v1/visits', {
            method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
        });
        expect(response.ok).toBe(true);
        return (await response.json()).receipt as { revision: number; status: string };
    };
    const operations = { pdf: 'visita.allega', note: 'visita.nota', transcription: 'visita.trascrizione', therapy: 'visita.proponi.terapia' };
    const deposit = async (anchor: object, items: Array<[keyof typeof operations, object, string?]>) => {
        const visitId = randomUUID();
        const seal = (itemId: string, kind: keyof typeof operations | 'anchor', value: object) => {
            const bytes = new TextEncoder().encode(JSON.stringify(value));
            return { envelope: sealAgentItemNode(context.publicKey, { mandateRef, visitId, itemId, kind }, bytes), byteLength: bytes.byteLength };
        };
        let receipt = await call({ operation: 'visita.apri', visitId, anchor: seal(visitId, 'anchor', anchor).envelope });
        for (const [kind, value, documentHash = null] of items) {
            const id = randomUUID();
            receipt = await call({ operation: operations[kind], visitId, expectedRevision: receipt.revision,
                item: { id, kind, ...seal(id, kind, value), documentHash } });
        }
        receipt = await call({ operation: 'visita.chiudi', visitId, expectedRevision: receipt.revision });
        expect(receipt.status).toBe('closed');
        return visitId;
    };
    const ready = await deposit({ fiscalCode }, [['note', { text: 'Nota sintetica pronta.' }]]);
    const newChart = await deposit({ fiscalCode: demoIdentifier(11), firstName: 'Qax', lastName: 'Sintetica' },
        [['note', { text: 'Nota sintetica da tenere.' }], ['transcription', { text: 'Trascrizione sintetica da scartare.' }]]);
    const blocked = await deposit({ fiscalCode }, [['therapy', { values: { drugName: 'Farmaco sintetico', status: 'active' } }]]);
    const extra: string[] = [];
    for (const items of more) extra.push(await deposit({ fiscalCode }, items));
    await openDaDecidere(page, runtime.url);
    const visit = (id: string) => page.getByRole('region', { name: 'Visita ' + id });
    for (const id of [ready, newChart, blocked, ...extra]) await expect(visit(id)).toBeVisible({ timeout: 30000 });
    return { visit, ready, newChart, blocked, patient, extra, deposit, credentials, agentRef, token };
}

test('WUL-852: codice corretto con voci rimandate, la terapia va nella scheda appena creata', async ({ page, isolatedRuntime }, info) => {
    test.setTimeout(150000);
    await page.setViewportSize({ width: 1440, height: 900 });
    const { visit, deposit, credentials, agentRef, token } = await openVisitDecisionFixture(page, isolatedRuntime, info);
    const original = demoIdentifier(40), corrected = demoIdentifier(1);
    const line = 'FARMACO SINTETICO 150MG 28 compresse';
    const { sha256, fileName } = await syntheticSources(info.outputPath(''), { taxCode: corrected })(
        ['Paziente CF ' + corrected, 'Data Prescrizione: 23/11/2026', 'Rp/', line], null, []);
    const id = await deposit({ fiscalCode: original, firstName: 'Qax', lastName: 'Prova' }, [
        ['pdf', { name: fileName, base64: readFileSync(info.outputPath(fileName)).toString('base64') }, sha256],
        ['therapy', { values: { drugName: 'FARMACO SINTETICO 150MG' }, quote: line, source: { sha256, fileName } }],
    ]);
    await page.getByRole('button', { name: 'Aggiorna', exact: true }).click();
    const section = visit(id), code = section.getByLabel('Codice fiscale', { exact: true });
    await expect(code).toHaveValue(original);
    await code.fill(corrected);
    await section.getByRole('button', { name: 'Crea scheda e applica le voci chiare', exact: true }).click();
    await expect(code).toHaveCount(0);
    await openDaDecidere(page, isolatedRuntime.url);
    await expect(section.getByRole('link', { name: 'Apri scheda' })).toHaveAttribute('href', '/patients/' + id + '/modules');
    await expect(section.getByText(corrected, { exact: true })).toBeVisible();
    await expect(section.getByText(original, { exact: true })).toHaveCount(0);
    const detail = '/api/agent-mandates/incoming?visit=' + id;
    expect((await (await documentRequests(page).get(detail)).json()).recipientIds).toEqual([id]);
    expect((await page.request.get(detail, { headers: { Authorization: 'Bearer ' + token } })).status()).toBe(404);
    const receipt = await requestAgentVisitConfirmation(credentials, agentRef, { reference: id });
    expect(receipt.outcome).toEqual({ stato: 'parziale', registrate: 1, giaInScheda: 0, corrette: 0, scartate: 0, restano: 1 });
    await section.getByRole('radio', { name: 'In corso', exact: true }).check();
    await section.getByRole('button', { name: 'Applica le voci rimaste', exact: true }).click();
    await expect(section).toHaveCount(0);
    const database = new Database(path.join(isolatedRuntime.dataDirectory, 'medical.db'), { readonly: true, fileMustExist: true });
    try {
        expect(database.prepare('SELECT patient_id, tax_code FROM therapies JOIN patients ON patients.id=therapies.patient_id').all())
            .toEqual([{ patient_id: id, tax_code: corrected }]);
    } finally { database.close(); }
});

async function captureVisitDecision(page: Page, info: Info, name: string) {
    for (const colorScheme of ['light', 'dark'] as const) {
        try {
            await page.emulateMedia({ colorScheme });
            await expect(page.locator('html')).toHaveClass(new RegExp('\\b' + colorScheme + '\\b'));
            const filename = name + '-' + colorScheme + '.png';
            await page.screenshot({ path: captures ? path.join(captures, filename) : info.outputPath(filename), fullPage: true });
        } finally { await page.emulateMedia({ colorScheme: 'light' }); }
    }
}

test('WUL-852: il medico sceglie il nome letto nel dettato, riconosce gli omonimi e chiude la visita senza rideposito', async ({ page, isolatedRuntime }, info) => {
    test.setTimeout(240000);
    const { visit, deposit } = await openVisitDecisionFixture(page, isolatedRuntime, info);
    const code = demoIdentifier(11), otherCode = demoIdentifier(40);
    const addChart = (firstName: string, lastName: string, birthYear: number) => page.evaluate(async chart => {
        const response = await fetch('/api/patients', { method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ...chart, identifierType: 'none', taxCode: '', birthDatePrecision: 'estimated', address: '', phone: '', diagnoses: [] }) });
        if (!response.ok) throw new Error('SYNTHETIC_PATIENT_SETUP_FAILED');
        const { id }: { id: string } = await response.json();
        return id;
    }, { firstName, lastName, birthYear });
    const namesake = await addChart('Xdemo Xunit', 'Zcase', 1950);
    const unlinked = await addChart('Xunit', 'Zsample', 1978);
    const named = await deposit({ fiscalCode: code }, [['transcription', { text: `È qui la figlia, la signora Xdema Zcase. Visito il signor Xdemo Zcase, stabile. Codice fiscale ${code}.` }]]);
    const unnamed = await deposit({ fiscalCode: otherCode }, [['transcription', { text: 'Controllo sintetico, stabile.' }]]);
    await page.getByRole('button', { name: 'Aggiorna', exact: true }).click();
    const section = visit(named);
    await expect(section).toBeVisible({ timeout: 30000 });
    const field = (label: string) => section.getByLabel(label, { exact: true });
    const create = section.getByRole('button', { name: 'Crea scheda e applica la visita', exact: true });
    const daughter = section.getByRole('button', { name: 'Zcase Xdema', exact: true });
    const patientName = section.getByRole('button', { name: 'Zcase Xdemo', exact: true });
    const similar = section.getByRole('group', { name: 'Schede con un nome simile', exact: true });
    const layouts = async (name: string) => {
        for (const width of [390, 1440]) for (const colorScheme of ['light', 'dark'] as const) {
            await page.setViewportSize({ width, height: 1700 });
            await page.emulateMedia({ colorScheme, reducedMotion: 'reduce' });
            await expect(page.locator('html')).toHaveClass(new RegExp('\\b' + colorScheme + '\\b'));
            expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
            await section.screenshot({ path: path.join(captures ?? info.outputPath(), `wul-852-${name}-${width}-${colorScheme}.png`) });
        }
        await page.emulateMedia({ colorScheme: 'light', reducedMotion: null });
    };

    await expect(field('Nome')).toHaveValue('');
    await expect(field('Cognome')).toHaveValue('');
    await expect(create).toBeDisabled();
    await expect(section.getByText('Dal codice: uomo, nato il 10/12/85', { exact: true })).toBeVisible();
    await expect(daughter).toHaveAccessibleDescription(/figlia, la signora Xdema Zcase[\s\S]*familiare o un accompagnatore/u);
    await expect(patientName).toHaveAttribute('aria-pressed', 'false');
    const matchesCode = section.getByText('Il nome corrisponde al codice: verifica che sia il paziente.', { exact: true });
    await expect(matchesCode).toHaveCount(0);
    await expect(visit(unnamed).getByRole('status').filter({ hasText: 'Nessun nome trovato che corrisponda al codice.' })).toBeVisible();
    await layouts('nomi-letti');

    await field('Codice fiscale').fill(otherCode);
    await expect(patientName).toHaveCount(0);
    await expect(similar.getByRole('listitem').filter({ hasText: 'Zsample Xunit' })).toContainText('Se è la stessa persona, la visita non si collega: è stata depositata con un altro codice fiscale.');
    await field('Codice fiscale').fill(code);
    await patientName.focus();
    await page.keyboard.press('Enter');
    await expect(patientName).toBeFocused();
    await expect(patientName).toHaveAttribute('aria-pressed', 'true');
    await expect(field('Nome')).toHaveValue('Xdemo');
    await expect(field('Cognome')).toHaveValue('Zcase');
    await expect(matchesCode).toBeVisible();
    await expect(create).toBeDisabled();
    await expect(section.getByText('Controlla le schede con un nome simile.', { exact: true })).toBeVisible();
    const distinct = similar.getByRole('checkbox', { name: 'È un’altra persona', exact: true });
    await expect(distinct).toHaveCount(1);
    await expect(distinct).not.toBeChecked();
    await expect(distinct).toHaveAccessibleDescription(/Zcase Xdemo Xunit.*anno stimato 1950 · senza codice fiscale/u);
    await layouts('omonimo');
    await distinct.focus();
    await page.keyboard.press('Space');
    await expect(create).toBeEnabled();
    await field('Cognome').fill('Zcase ');
    await expect(distinct).not.toBeChecked();
    await distinct.check();
    await field('Codice fiscale').fill(code.toLowerCase());
    await distinct.check();
    await similar.getByRole('link', { name: 'Apri scheda', exact: true }).click();
    await expect(page).toHaveURL(/\/patients\/[^/]+\/modules/u);
    await page.goBack();
    await expect(field('Codice fiscale')).toHaveValue(code.toLowerCase());
    await expect(field('Nome')).toHaveValue('Xdemo');
    await expect(field('Cognome')).toHaveValue('Zcase ');
    await expect(distinct).toBeChecked();
    await page.evaluate(async id => {
        const response = await fetch('/api/patients/' + id, { method: 'PUT', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ version: 1, birthYear: 1952 }) });
        if (!response.ok) throw new Error('SYNTHETIC_PATIENT_UPDATE_FAILED');
    }, namesake);
    await expect(similar.getByRole('listitem')).toContainText('anno stimato 1952');
    await expect(distinct).not.toBeChecked();
    await expect(create).toBeDisabled();
    await distinct.check();

    const loadedAt = await page.evaluate(() => performance.timeOrigin);
    await lockAndFillPassphrase(page);
    await page.getByRole('button', { name: 'Sblocca', exact: true }).click();
    await expect(section).toBeVisible({ timeout: 30000 });
    expect(await page.evaluate(() => performance.timeOrigin)).toBe(loadedAt);
    await expect(field('Codice fiscale')).toHaveValue(code);
    await expect(field('Nome')).toHaveValue('');
    await expect(field('Cognome')).toHaveValue('');
    await patientName.click();
    await expect(distinct).not.toBeChecked();
    await distinct.check();

    const database = new Database(path.join(isolatedRuntime.dataDirectory, 'medical.db'), { readonly: true, fileMustExist: true });
    try {
        const written = () => ['patients', 'entries', 'audit_events'].map(table => database.prepare(`SELECT count(*) FROM ${table}`).pluck().get());
        let before: unknown[] | undefined;
        await page.route('**/api/agent-mandates/incoming', async route => {
            if (route.request().method() === 'POST' && !before) {
                await addChart('Xdemo', 'Zcase', 1985);
                before = written();
            }
            await route.continue();
        });
        const refused = page.waitForResponse(response => response.url().endsWith('/api/agent-mandates/incoming') && response.request().method() === 'POST');
        await create.click();
        expect((await refused).status()).toBe(409);
        await expect(section.getByText('C’è già una scheda con un nome simile. Controllala prima di crearne una nuova.', { exact: true })).toBeVisible();
        expect(written()).toEqual(before);
        await expect(distinct).toHaveCount(2);
        for (const year of [1952, 1985]) await expect(similar.getByRole('listitem').filter({ hasText: `anno stimato ${year}` })).toHaveCount(1);
        await expect(create).toBeDisabled();
        await layouts('omonimo-dopo-conferma');
        await similar.getByRole('checkbox', { checked: false }).check();
        await create.click();
        await expect(section).toHaveCount(0);
        expect(database.prepare('SELECT first_name AS firstName, last_name AS lastName, tax_code AS taxCode FROM patients WHERE id = ?').get(named))
            .toEqual({ firstName: 'Xdemo', lastName: 'Zcase', taxCode: code });
        expect(database.prepare('SELECT count(*) FROM entries WHERE patient_id = ?').pluck().get(named)).toBe(1);
        await expect(visit(unnamed).getByRole('listitem').filter({ hasText: 'Zsample Xunit' }))
            .toContainText('Se è la stessa persona, scrivi il codice fiscale nella sua scheda: la visita si collega da sola.');
        await page.goto(isolatedRuntime.url + '/patients/' + unlinked + '/edit');
        await page.getByLabel('Passphrase', { exact: true }).fill(agentVisitPassphrase);
        await page.getByRole('button', { name: 'Sblocca', exact: true }).click();
        await page.getByLabel('Identificativo', { exact: true }).selectOption('cf');
        await page.getByLabel('Codice fiscale', { exact: true }).fill(otherCode);
        await page.getByRole('button', { name: 'Aggiorna scheda', exact: true }).click();
        await expect.poll(() => database.prepare('SELECT tax_code FROM patients WHERE id = ?').pluck().get(unlinked)).toBe(otherCode);
        await openDaDecidere(page, isolatedRuntime.url);
        await expect(visit(unnamed).getByRole('heading', { name: 'Zsample Xunit', exact: true })).toBeVisible({ timeout: 30000 });
        await expect(visit(unnamed).getByRole('heading', { name: 'Nuova scheda', exact: true })).toHaveCount(0);
    } finally { database.close(); }
});

test('WUL-976: the batch reports progress, then the number and reasons for visits left in the queue', async ({ page, isolatedRuntime }, info) => {
    test.setTimeout(150000);
    const { visit, ready, newChart, blocked } = await openVisitDecisionFixture(page, isolatedRuntime, info);
    await captureVisitDecision(page, info, 'wul-976-coda');
    const privacy = page.getByTestId('privacy-mode-header-toggle');
    await privacy.click();
    await expect(page.getByRole('button', { name: 'Applica la visita pronta', exact: true })).toHaveCount(0);
    await expect(visit(ready)).toBeHidden();
    await privacy.click();
    let release!: () => void, started!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const submitting = new Promise<void>(resolve => { started = resolve; });
    await page.route('**/api/agent-mandates/incoming', async route => {
        if (route.request().method() === 'POST') {
            started();
            await held;
        }
        await route.continue();
    });
    await page.getByRole('button', { name: 'Applica la visita pronta', exact: true }).click();
    try {
        await submitting;
        const progress = page.getByRole('progressbar', { name: 'Applicazione in corso. 0 su 1' });
        await expect.soft(progress).toBeVisible({ timeout: 3000 });
        if (await progress.isVisible()) await captureVisitDecision(page, info, 'wul-976-avanzamento');
    } finally { release(); }
    await expect(visit(ready)).toHaveCount(0);
    await expect(visit(newChart)).toBeVisible();
    await expect(visit(blocked)).toBeVisible();
    const summary = page.getByRole('status').filter({ hasText: '1 applicata, 2 restano' });
    await expect.soft(summary).toBeVisible({ timeout: 3000 });
    await expect.soft(summary.getByText('Scheda da creare')).toBeVisible({ timeout: 3000 });
    await expect.soft(summary.getByText('Manca una nota, una trascrizione o un PDF.')).toBeVisible({ timeout: 3000 });
    if (await summary.isVisible()) await captureVisitDecision(page, info, 'wul-976-riepilogo');
});

test('WUL-976: a new chart saves pending choices atomically and omits the discarded item', async ({ page, isolatedRuntime }, info) => {
    test.setTimeout(150000);
    const { visit, newChart } = await openVisitDecisionFixture(page, isolatedRuntime, info);
    const section = visit(newChart);
    const note = section.locator('article').filter({ hasText: 'Nota sintetica da tenere.' });
    const transcript = section.locator('details').filter({ hasText: 'Trascrizione sintetica da scartare.' });
    await expect(note.getByRole('button', { name: 'Tieni', exact: true })).toBeVisible({ timeout: 3000 });
    await transcript.locator('summary').click();
    await transcript.getByRole('button', { name: 'Scarta', exact: true }).click();
    await note.getByRole('button', { name: 'Tieni', exact: true }).click();
    await expect(transcript.getByText('Da scartare', { exact: true })).toBeVisible();
    const database = new Database(path.join(isolatedRuntime.dataDirectory, 'medical.db'), { readonly: true, fileMustExist: true });
    try {
        const audits = database.prepare("SELECT event_type AS type FROM audit_events WHERE request_id = ? AND event_type IN ('patient.created', 'agent.item.applied', 'agent.item.discarded')");
        expect(audits.all(newChart)).toEqual([]);
        await page.getByRole('button', { name: 'Aggiorna', exact: true }).click();
        await expect(note.getByText('Da tenere', { exact: true })).toBeVisible();
        await captureVisitDecision(page, info, 'wul-976-scelte-in-sospeso');
        await section.getByRole('button', { name: 'Crea scheda e applica la visita', exact: true }).click();
        await expect(section).toHaveCount(0);
        expect(database.prepare('SELECT first_name AS name FROM patients WHERE id = ?').get(newChart)).toEqual({ name: 'Qax' });
        expect(database.prepare('SELECT id FROM entries WHERE patient_id = ?').all(newChart)).toHaveLength(1);
        expect(audits.all(newChart)).toEqual(expect.arrayContaining([
            { type: 'patient.created' }, { type: 'agent.item.applied' }, { type: 'agent.item.discarded' },
        ]));
    } finally { database.close(); }
});

test('WUL-976: a blocked visit exposes item choices and a confirmed discard leaves an audit', async ({ page, isolatedRuntime }, info) => {
    test.setTimeout(150000);
    const { visit, blocked, patient } = await openVisitDecisionFixture(page, isolatedRuntime, info);
    const section = visit(blocked);
    const discardVisit = section.getByRole('button', { name: 'Scarta la visita', exact: true });
    await expect.soft(section.getByRole('button', { name: 'Scarta', exact: true })).toBeEnabled({ timeout: 3000 });
    await expect.soft(section.getByRole('button', { name: 'Tieni', exact: true })).toBeDisabled({ timeout: 3000 });
    await expect(discardVisit).toBeEnabled({ timeout: 3000 });
    await discardVisit.click();
    const dialog = page.getByRole('dialog', { name: 'Scartare la visita?' });
    await expect(dialog).toBeVisible();
    await captureVisitDecision(page, info, 'wul-976-conferma-scarto');
    await dialog.getByRole('button', { name: 'Annulla', exact: true }).click();
    await expect(section).toBeVisible();
    const database = new Database(path.join(isolatedRuntime.dataDirectory, 'medical.db'), { readonly: true, fileMustExist: true });
    try {
        const discards = database.prepare("SELECT actor_ref AS actor, proposer_ref AS proposer FROM audit_events WHERE event_type = 'agent.visit.discarded' AND subject_ref = ?");
        expect(discards.all(blocked)).toEqual([]);
        await discardVisit.click();
        await dialog.getByRole('button', { name: 'Scarta la visita', exact: true }).click();
        await expect(section).toHaveCount(0);
        expect(discards.all(blocked)).toEqual([{ actor: expect.any(String), proposer: expect.any(String) }]);
        expect(database.prepare('SELECT id FROM therapies WHERE patient_id = ?').all(patient.id)).toEqual([]);
        await page.getByRole('button', { name: 'Aggiorna', exact: true }).click();
        await expect(section).toHaveCount(0);
    } finally { database.close(); }
});

test('WUL-976: a first visit applies the therapy status chosen before creating the chart', async ({ page, isolatedRuntime }, info) => {
    test.setTimeout(150000);
    const { credentials, agentRef } = await pairKitAndCreatePatient(page, isolatedRuntime, info);
    const directory = info.outputPath('first-visit');
    mkdirSync(directory, { mode: 0o700 });
    const taxCode = demoIdentifier(11);
    const source = syntheticSources(directory, { taxCode, firstName: 'Qax', lastName: 'Sintetica' });
    const drug = 'FARMACO SINTETICO 150MG 28 compresse';
    const recipe = await source(['Paziente CF ' + taxCode, 'Data Prescrizione: 23/11/2026', 'Rp/', drug, 'Confezioni: 1'], null, [
        { kind: 'therapy', values: { drugName: 'FARMACO SINTETICO 150MG' }, quote: drug },
    ]);
    const extraction = path.join(directory, 'estrazione-preparata.json');
    writeFileSync(extraction, JSON.stringify({ schema: 'mediflow.dossier_prepared_extraction.v1',
        preparedAt: new Date().toISOString(), preparedBy: 'Ambulatorio Codex', sources: [recipe] }));
    const visitId = randomUUID();
    expect((await prepareAndDepositAgentVisit(credentials, agentRef, extraction, taxCode, undefined, visitId)).status).toBe('closed');

    await openDaDecidere(page, isolatedRuntime.url);
    const visit = page.getByRole('region', { name: 'Visita ' + visitId });
    const apply = visit.getByRole('button', { name: 'Crea scheda e applica la visita', exact: true });
    await expect(visit.getByRole('button', { name: 'Crea scheda e applica le voci chiare', exact: true })).toBeEnabled();
    await expect(apply).toHaveCount(0);
    await expect(visit.getByRole('button', { name: 'Tieni', exact: true }).first()).toBeVisible();
    await visit.getByRole('radio', { name: 'Sospesa', exact: true }).check();
    await expect(visit.getByText(/serve la data di inizio/u)).toBeVisible();
    await expect(apply).toHaveCount(0);
    await visit.getByRole('button', { name: 'Correggi', exact: true }).click();
    const correction = visit.getByRole('form', { name: 'Correggi terapia proposta' });
    await correction.getByLabel('Dal', { exact: true }).fill('2026-10-01');
    await correction.getByRole('combobox').selectOption('suspended');
    await correction.getByRole('button', { name: 'Tieni corretta', exact: true }).click();
    await expect(apply).toBeEnabled();
    await expect(page.getByRole('button', { name: /^Applica (la visita pronta|le \d+ visite pronte)$/u })).toHaveCount(0);
    await apply.click();
    await expect(visit).toHaveCount(0);

    const database = new Database(path.join(isolatedRuntime.dataDirectory, 'medical.db'), { readonly: true, fileMustExist: true });
    try {
        expect(database.prepare('SELECT status FROM therapies WHERE patient_id = ?').all(visitId)).toEqual([{ status: 'suspended' }]);
        expect(database.prepare("SELECT 1 FROM audit_events WHERE event_type = 'patient.created' AND request_id = ?").all(visitId)).toHaveLength(1);
    } finally { database.close(); }
});

test('WUL-852: la visita aperta mostra cinque righe dalla scheda, una scheda alla volta, e una lettura fallita non ferma la conferma', async ({ page, isolatedRuntime }, info) => {
    test.setTimeout(180000);
    const reads: string[] = [];
    page.on('request', request => { if (new URL(request.url()).pathname === '/api/prosthetic-prescriptions' && request.method() === 'GET') reads.push(request.url()); });
    const { visit, ready, newChart, blocked, patient, extra: [stepwise = ''] } = await openVisitDecisionFixture(page, isolatedRuntime, info, [
        [['note', { text: 'Nota sintetica da tenere per prima.' }], ['transcription', { text: 'Trascrizione sintetica rimasta.' }]],
    ]);
    const line = (id: string, name: string) => visit(id).getByRole('group', { name, exact: true });
    const toggle = (id: string) => visit(id).getByRole('button', { name: 'Dalla scheda', exact: true });
    await expect(line(ready, 'Cambiato dall’ultima visita')).toContainText('Nessuna visita registrata');
    await expect(toggle(blocked)).toHaveAttribute('aria-expanded', 'false');
    await expect(toggle(newChart)).toHaveCount(0);
    expect(reads).toHaveLength(1);

    await page.evaluate(async patientId => {
        for (const drugName of ['Farmaco uno', 'Farmaco due', 'Farmaco tre', 'Farmaco dubbio']) {
            const response = await fetch('/api/therapies', { method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ patientId, drugName, dosage: '1 al mattino', status: drugName === 'Farmaco dubbio' ? 'unverified' : 'active', startDate: '2026-01-12T12:00:00Z' }) });
            if (!response.ok) throw new Error('SYNTHETIC_THERAPY_SETUP_FAILED');
        }
        const post = async (name: string, body: Record<string, unknown>) => {
            const response = await fetch('/api/' + name, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ patientId, ...body }) });
            if (!response.ok) throw new Error('SYNTHETIC_SERVICE_SETUP_FAILED');
        };
        const prescriptionId = crypto.randomUUID();
        await post('service-prescriptions', { id: prescriptionId, prescribedAt: '2026-01-12T12:00:00Z', status: 'performed', category: 'imaging', serviceName: 'Esami sintetici', source: 'manual' });
        await post('service-prescription-items', { prescriptionId, ordinal: 0, matchStatus: 'manual', serviceName: 'TC sintetica', status: 'report_received', reportReceivedAt: '2026-01-20T12:00:00Z' });
        await post('service-prescription-items', { prescriptionId, ordinal: 1, matchStatus: 'manual', serviceName: 'Emocromo sintetico', status: 'performed' });
    }, patient.id);
    await toggle(blocked).click();
    await expect(toggle(ready)).toHaveAttribute('aria-expanded', 'false');
    await expect(page.getByRole('group', { name: 'Da chiarire', exact: true })).toHaveCount(1);
    const known = line(blocked, 'Da sapere subito');
    await expect(known.getByRole('listitem')).toHaveText([/Allergie non registrate/u, /Farmaco/u]);
    await known.getByText('+2', { exact: true }).click();
    await expect(known.getByRole('listitem')).toHaveCount(4);
    await expect(known.getByRole('link', { name: /Farmaco uno/u })).toHaveAttribute('href', `/patients/${patient.id}/modules#terapie`);
    await expect(line(blocked, 'In sospeso e dati mancanti').getByRole('link', { name: /Da verificare\s*1 terapia\s*Farmaco dubbio/u })).toHaveAttribute('href', `/patients/${patient.id}/modules#terapie`);
    expect(reads).toHaveLength(2);
    for (const width of [1440, 1024]) {
        await page.setViewportSize({ width, height: 900 });
        await assertSummaryLabelColumn(page, known.locator('xpath=..'));
        await captureVisitDecision(page, info, 'wul-852-cinque-righe-' + width);
    }

    await toggle(stepwise).click();
    await expect(line(stepwise, 'Cambiato dall’ultima visita')).toContainText('Nessuna visita registrata');
    const beforeKeeping = reads.length;
    await visit(stepwise).locator('article').filter({ hasText: 'Nota sintetica da tenere per prima.' }).getByRole('button', { name: 'Tieni', exact: true }).click();
    await expect(visit(stepwise).getByRole('region', { name: 'Voci decise' })).toContainText('ne resta 1');
    await expect.poll(() => reads.length).toBeGreaterThan(beforeKeeping);
    await page.waitForLoadState('networkidle');
    await expect(line(stepwise, 'Cambiato dall’ultima visita')).toContainText('Nessuna visita registrata');
    await page.getByRole('button', { name: 'Aggiorna', exact: true }).click();
    await page.waitForLoadState('networkidle');

    const failing = (pathname: string) => page.route(url => url.pathname === pathname, route => route.request().method() === 'GET' ? route.fulfill({ status: 500, json: {} }) : route.fallback());
    await failing('/api/patients/' + patient.id);
    await toggle(ready).click();
    await expect(visit(ready).getByRole('alert')).toContainText('Scheda non letta.');
    await expect(visit(ready).getByRole('button', { name: 'Applica la visita', exact: true })).toBeEnabled();
    await page.unrouteAll({ behavior: 'wait' });
    const failSections = async () => { for (const name of ['therapies', 'entries', 'observations', 'attachments', 'prosthetic-prescriptions']) await failing('/api/' + name); };
    const retry = visit(ready).getByRole('button', { name: 'Riprova', exact: true });
    await failSections();
    await retry.click();
    await expect(line(ready, 'Da chiarire')).toContainText('Terapie non lette');
    await expect(line(ready, 'Da chiarire')).toContainText('Documenti non letti');
    await expect(line(ready, 'Cambiato dall’ultima visita')).toContainText('Diario non letto');
    await expect(line(ready, 'Ultimi risultati')).toContainText('Parametri non letti');
    for (const name of ['Da chiarire', 'Da sapere subito', 'Cambiato dall’ultima visita', 'Ultimi risultati']) await expect(line(ready, name)).not.toContainText(/nessun/iu);
    await captureVisitDecision(page, info, 'wul-852-sezioni-non-lette');
    await expect(visit(ready).getByRole('alert')).toContainText('Scheda letta solo in parte.');
    await page.unrouteAll({ behavior: 'wait' });
    await retry.click();
    await expect(line(ready, 'Da sapere subito')).toContainText('Farmaco');
    await expect(visit(ready)).not.toContainText(/non lett/iu);
    await expect(retry).toHaveCount(0);
    const results = line(ready, 'Ultimi risultati'), waiting = line(ready, 'In sospeso e dati mancanti');
    await expect(results.getByRole('link', { name: /TC sintetica/u })).toHaveAttribute('href', `/patients/${patient.id}/modules#prestazioni`);
    await expect(waiting).toContainText('1 referto su 2');
    await failing('/api/service-prescription-items');
    await toggle(ready).click();
    await toggle(ready).click();
    await expect(visit(ready).getByRole('alert')).toContainText('Scheda letta solo in parte.');
    for (const row of [line(ready, 'Cambiato dall’ultima visita'), results, waiting]) await expect(row).toContainText('Prestazioni non lette');
    await expect(results).not.toContainText(/nessun/iu);
    await expect(waiting).not.toContainText('senza referto');
    await page.unrouteAll({ behavior: 'wait' });
    await retry.click();
    await expect(results).toContainText('TC sintetica');
    await expect(retry).toHaveCount(0);
    await failSections();
    await toggle(ready).click();
    await toggle(ready).click();
    await expect(line(ready, 'Da chiarire')).toContainText('Terapie non lette');
    const lock = page.getByRole('button', { name: 'Blocca', exact: true }).first();
    await page.route('**/api/agent-mandates/incoming', async route => {
        if (route.request().method() === 'POST') {
            await lock.focus();
            await expect(lock).toBeFocused();
        }
        await route.fallback();
    });
    await visit(ready).getByRole('button', { name: 'Applica la visita', exact: true }).click();
    await expect(visit(ready)).toHaveCount(0);
    await expect(page.getByRole('status').filter({ hasText: 'Visita applicata e tolta dalla coda.' })).toBeVisible();
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await expect(lock).toBeFocused();

    await page.unrouteAll({ behavior: 'wait' });
    await toggle(blocked).click();
    await known.getByRole('link', { name: /Allergie non registrate/u }).click();
    await expect(page).toHaveURL(new RegExp(`/patients/${patient.id}/modules#clinica$`, 'u'));
    await expect(page.locator('#clinica').getByRole('region', { name: /^Allergie/u })).toContainText('Allergie non registrate.');
});

test('una risposta persa dopo Tieni lascia la decisione incerta senza ripetere la scrittura', async ({ page, isolatedRuntime }, info) => {
    const { visit, patient, extra: [id] } = await openVisitDecisionFixture(page, isolatedRuntime, info, [
        [['note', { text: 'Prima nota sintetica.' }], ['transcription', { text: 'Seconda voce sintetica.' }]],
    ]);
    if (!id) throw new Error('Visita sintetica mancante');
    const note = visit(id).locator('article').filter({ hasText: 'Prima nota sintetica.' });
    let requests = 0;
    const endpoint = '**/api/agent-mandates/incoming/items';
    let release: () => void = () => undefined;
    const delayed = new Promise<void>(resolve => { release = resolve; });
    await page.route('**/api/agent-mandates/incoming**', async route => {
        if (requests && route.request().method() === 'GET') await delayed;
        await route.fallback();
    });
    await page.route(endpoint, async route => {
        requests += 1;
        if (requests === 1) {
            const response = await fetchInterceptedRequest(route);
            expect(response.status()).toBe(200);
            const receipt = await response.json();
            expect(receipt).toMatchObject({ visitId: id, status: 'decided', decision: 'keep', visitState: 'partial' });
            const database = new Database(path.join(isolatedRuntime.dataDirectory, 'medical.db'), { readonly: true, fileMustExist: true });
            try {
                const events = database.prepare("SELECT event_id, subject_ref, json_extract(redacted_metadata, '$.resourceVersion') AS version FROM audit_events WHERE request_id=? AND event_type='agent.item.applied'").all(id);
                expect(events).toEqual([{ event_id: receipt.eventId, subject_ref: receipt.itemId, version: receipt.patientVersion }]);
                expect(database.prepare('SELECT version FROM patients WHERE id=?').get(patient.id)).toEqual({ version: receipt.patientVersion });
            } finally { database.close(); }
        }
        await route.abort('internetdisconnected');
    });
    try {
        await note.getByRole('button', { name: 'Tieni', exact: true }).click();
        await expect(note.getByRole('alert')).toHaveText('Ricevuta non verificabile. Controlla la visita prima di decidere di nuovo.');
        await expect(visit(id).locator('[data-decision="saving"]')).toHaveCount(0);
    } finally { release(); }
    await expect(visit(id).getByRole('region', { name: 'Voci decise' })).toContainText('ne resta 1', { timeout: 20000 });
    expect(requests).toBe(1);
});

test('WUL-976: Tieni, la visita singola e tutte le visite pronte mostrano attesa ed esito, anche quando la rete cade', async ({ page, isolatedRuntime }, info) => {
    test.setTimeout(180000);
    const { visit, ready, newChart, blocked, extra: [stepwise, second] } = await openVisitDecisionFixture(page, isolatedRuntime, info, [
        [['note', { text: 'Nota sintetica da tenere per prima.' }], ['transcription', { text: 'Trascrizione sintetica rimasta.' }]],
        [['note', { text: 'Seconda nota sintetica pronta.' }]],
    ]);
    const section = visit(stepwise!);
    const note = section.locator('article').filter({ hasText: 'Nota sintetica da tenere per prima.' });
    const started = Date.now();
    await note.getByRole('button', { name: 'Tieni', exact: true }).click();
    await expect(section.getByRole('region', { name: 'Voci decise' })).toContainText('ne resta 1');
    await expect(section.getByRole('region', { name: 'Voci decise' }).locator('li[aria-current="true"]')).toContainText('In scheda');
    await expect(page.getByRole('status').filter({ hasText: 'Voci ancora da decidere' })).toHaveCount(0);
    info.annotations.push({ type: 'tieni-ms', description: String(Date.now() - started) });
    await expect(section.getByRole('region', { name: 'Voci decise' }).getByText('In scheda', { exact: true })).toHaveCount(1);
    await expect(section.locator('[data-decision="saving"]')).toHaveCount(0);
    await captureVisitDecision(page, info, 'wul-976-tieni-esito');

    const transcript = section.locator('details').filter({ hasText: 'Trascrizione sintetica rimasta.' });
    if (await transcript.getAttribute('open') === null) await transcript.locator('summary').click();
    await page.route('**/api/agent-mandates/incoming/items', route => route.abort('internetdisconnected'), { times: 1 });
    const keepTranscript = transcript.getByRole('button', { name: 'Tieni', exact: true });
    await keepTranscript.click();
    await expect(transcript.getByRole('alert')).toHaveText('Ricevuta non verificabile. Controlla la visita prima di decidere di nuovo.');
    await expect(section.locator('[data-decision="saving"]')).toHaveCount(0);
    await expect(keepTranscript).toBeEnabled();

    let release!: () => void, posted!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const submitting = new Promise<void>(resolve => { posted = resolve; });
    let silent = true;
    await page.evaluate(() => {
        const timeout = AbortSignal.timeout.bind(AbortSignal);
        AbortSignal.timeout = milliseconds => timeout(milliseconds === 60000 ? 1500 : milliseconds);
    });
    await page.route('**/api/agent-mandates/incoming', async route => {
        if (route.request().method() === 'POST') {
            posted();
            await held;
        } else if (silent) return;
        await route.continue();
    });
    await section.getByRole('button', { name: 'Applica le voci rimaste', exact: true }).click();
    try {
        await submitting;
        await expect(section.getByRole('button', { name: 'Applicazione in corso…', exact: true })).toBeDisabled();
        await captureVisitDecision(page, info, 'wul-976-visita-in-corso');
    } finally { release(); }
    await expect(section).toHaveCount(0);
    const applied = page.getByRole('status').filter({ hasText: 'Visita applicata e tolta dalla coda.' });
    await expect(applied).not.toContainText('Sintetica');
    await expect(applied).toBeFocused();
    const outdated = page.getByRole('alert').filter({ hasText: 'La coda non è aggiornata: MediFlow non ha risposto.' });
    await expect(outdated).toBeVisible();
    await expect(applied).toBeVisible();
    await captureVisitDecision(page, info, 'wul-852-applicata-coda-non-aggiornata');
    silent = false;
    await page.getByRole('button', { name: 'Aggiorna', exact: true }).click();
    await expect(outdated).toHaveCount(0);

    await page.getByRole('button', { name: 'Applica le 2 visite pronte', exact: true }).click();
    const summary = page.getByRole('status').filter({ hasText: '2 applicate, 2 restano' });
    await expect(summary).toBeVisible();
    for (const id of [ready, second!]) await expect(visit(id)).toHaveCount(0);
    for (const id of [newChart, blocked]) await expect(visit(id)).toBeVisible();
    await captureVisitDecision(page, info, 'wul-976-tutte-pronte');
    const database = new Database(path.join(isolatedRuntime.dataDirectory, 'medical.db'), { readonly: true, fileMustExist: true });
    try {
        const applied = database.prepare("SELECT count(*) FROM audit_events WHERE event_type = 'agent.visit.applied' AND subject_ref = ?").pluck();
        for (const id of [stepwise!, ready, second!]) expect(applied.get(id)).toBe(1);
    } finally { database.close(); }
});

test('copertura visita: una terapia pendente e una sola allergia da registrare', async ({ page, isolatedRuntime }, info) => {
    test.setTimeout(120000);
    const { credentials, agentRef } = await pairKitAndCreatePatient(page, isolatedRuntime, info);
    const visitId = randomUUID();
    const directory = info.outputPath(visitId);
    mkdirSync(directory, { mode: 0o700 });
    const therapy = 'Assume ramipril 5 mg';
    const note = 'S: Allergica alla penicillina.\nP: ' + therapy;
    const source = syntheticSources(directory);
    const visitNote = await source(['Codice fiscale paziente: ' + fiscalCode, 'Data visita: 2026-11-17', ...note.split('\n')], '2026-11-17', [
        { kind: 'document_entry', values: { text: note, date: '2026-11-17' }, quote: note },
        { kind: 'therapy', values: { drugName: 'ramipril', dosage: '5 mg', status: 'active' }, quote: therapy },
    ], true);
    const extraction = path.join(directory, 'estrazione-preparata.json');
    writeFileSync(extraction, JSON.stringify({ schema: 'mediflow.dossier_prepared_extraction.v1',
        preparedAt: new Date().toISOString(), preparedBy: 'Ambulatorio sintetico', sources: [visitNote] }));
    const receipt = await prepareAndDepositAgentVisit(credentials, agentRef, extraction, fiscalCode, undefined, visitId);
    expect(receipt.status).toBe('closed');
    await openDaDecidere(page, isolatedRuntime.url);
    const visit = page.getByRole('region', { name: 'Visita ' + visitId });
    await expect(visit.getByRole('heading', { name: 'Terapia proposta' })).toBeVisible({ timeout: 30000 });
    const summary = visit.getByText('Dalle visite · 1 da verificare', { exact: true });
    await summary.click();
    await expect(visit.getByRole('button', { name: 'Verifica farmaco' })).toHaveCount(0);
    await visit.getByRole('button', { name: 'Verifica allergia' }).click();
    await expect(visit.locator('input[name="allergies.0.substance"]')).toHaveValue('penicillina');
    await visit.getByRole('button', { name: 'Aggiorna scheda' }).click();
    await expect(summary).toHaveCount(0);
    const loaded = page.waitForResponse(res => res.url().includes('/clinical-entry/catalogs?part=diagnoses') && res.ok());
    await openDaDecidere(page, isolatedRuntime.url);
    await loaded;
    await expect(visit.getByRole('heading', { name: 'Terapia proposta' })).toBeVisible({ timeout: 30000 });
    await expect(visit.getByText(/Dalle visite ·/)).toHaveCount(0);
});

test('WUL-849 tre voci chiare, due da decidere e scelta del codice', async ({ page, isolatedRuntime }, info) => {
    test.setTimeout(150000);
    const { credentials, agentRef, patient } = await pairKitAndCreatePatient(page, isolatedRuntime, info);
    const visitId = randomUUID(), directory = info.outputPath(visitId);
    mkdirSync(directory, { mode: 0o700 });
    const therapyId = randomUUID();
    await page.evaluate(async ({ id, patientId }) => {
        const response = await fetch('/api/therapies', { method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ id, patientId, drugName: 'Ramipril', dosage: '2,5 mg', status: 'active', startDate: '2026-10-01T08:00:00.000Z' }) });
        if (!response.ok) throw new Error('SYNTHETIC_THERAPY_SETUP_FAILED');
    }, { id: therapyId, patientId: patient.id });
    const note = 'Controllo sintetico della terapia.';
    const update = { kind: 'therapy', quote: 'Continua Ramipril 5 mg', values: { drugName: 'Ramipril', dosage: '5 mg' } };
    const diagnosis = (description: string, proposedCode: string) => ({ kind: 'diagnosis', quote: 'Diagnosi: ' + description,
        values: { description, proposedCode, proposedSystem: 'ICD-11', codeStatus: 'proposto' } });
    const clear = diagnosis('insufficienza renale cronica G5', 'GB61.5');
    const unclear = diagnosis('ipertensione arteriosa', 'BA00');
    const therapy = { kind: 'therapy', quote: 'Prescritto Farmaco se febbre', values: { drugName: 'Farmaco', status: 'active' } };
    const source = await syntheticSources(directory)(['Paziente CF ' + fiscalCode, 'Data visita: 2026-11-23', note, clear.quote, unclear.quote, therapy.quote, update.quote],
        '2026-11-23', [{ kind: 'document_entry', values: { text: note, date: '2026-11-23' }, quote: note }, clear, unclear, therapy, update], true);
    const extraction = path.join(directory, 'estrazione-preparata.json');
    writeFileSync(extraction, JSON.stringify({ schema: 'mediflow.dossier_prepared_extraction.v1',
        preparedAt: new Date().toISOString(), preparedBy: 'Ambulatorio Codex', sources: [source] }));
    expect((await prepareAndDepositAgentVisit(credentials, agentRef, extraction, fiscalCode, undefined, visitId)).status).toBe('closed');
    await openDaDecidere(page, isolatedRuntime.url);
    const visit = page.getByRole('region', { name: 'Visita ' + visitId });
    await expect(visit.getByText('Chronic kidney disease, stage 5', { exact: true })).toBeVisible({ timeout: 30000 });
    const database = new Database(path.join(isolatedRuntime.dataDirectory, 'medical.db'), { readonly: true, fileMustExist: true });
    try {
        const applied = () => database.prepare("SELECT subject_ref FROM audit_events WHERE event_type='agent.item.applied' AND request_id=?").all(visitId).length;
        expect(applied()).toBe(0);
        await visit.getByRole('button', { name: 'Applica le voci chiare' }).click();
        await expect.poll(applied).toBe(3);
        await page.goto(isolatedRuntime.url + '/patients/' + patient.id + '/edit');
        await page.getByLabel('Passphrase', { exact: true }).fill(agentVisitPassphrase);
        await page.getByRole('button', { name: 'Sblocca', exact: true }).click();
        await expect(page.locator('input[name="diagnoses.0.code"]')).toHaveValue('GB61.5');
        await expect(page.locator('input[name="diagnoses.0.description"]')).toHaveValue(clear.values.description);
        await openDaDecidere(page, isolatedRuntime.url);
        await visit.getByRole('radio', { name: /BA00 · Essential hypertension/u }).check();
        await visit.getByRole('button', { name: 'Conferma diagnosi' }).click();
        await expect.poll(applied).toBe(4);
        const rows = () => database.prepare('SELECT id, dosage, start_date, version FROM therapies WHERE patient_id=?').all(patient.id);
        const saved = { id: therapyId, start_date: Date.parse('2026-10-01T08:00:00.000Z') / 1000 };
        expect(rows()).toEqual([{ ...saved, dosage: '2,5 mg', version: 1 }]);
        await expect(visit.getByText(/In scheda: Ramipril: 2,5 mg/)).toBeVisible();
        await expect(visit.getByText('La dose è diversa. Controlla la fonte e modifica la terapia nella scheda.')).toBeVisible();
        await expect(visit.getByRole('button', { name: 'Aggiorna la terapia in scheda' })).toHaveCount(0);
        const changed = visit.locator('article').filter({ hasText: 'Ramipril' });
        await expect(changed.getByRole('button', { name: 'Tieni', exact: true })).toBeDisabled();
        await expect(changed.getByRole('button', { name: 'Correggi', exact: true })).toBeEnabled();
        await expect(changed.getByRole('button', { name: 'Scarta', exact: true })).toBeEnabled();
        expect(applied()).toBe(4);
        expect(rows()).toEqual([{ ...saved, dosage: '2,5 mg', version: 1 }]);
        await expect(visit.getByRole('radio', { name: 'Da verificare' })).toBeVisible();
        await changed.getByRole('button', { name: 'Correggi', exact: true }).click();
        const correction = visit.getByRole('form', { name: 'Correggi terapia proposta' });
        await correction.getByLabel('Posologia', { exact: true }).fill('2,5 mg');
        await correction.getByRole('combobox').selectOption('completed');
        await correction.getByLabel('Dal', { exact: true }).fill('2026-10-01');
        await correction.getByLabel('Al', { exact: true }).fill('2026-11-20');
        const endpoint = '/api/agent-mandates/incoming/items';
        const once = page.waitForRequest(request => new URL(request.url()).pathname === endpoint && request.method() === 'POST');
        await page.route('**' + endpoint, route => route.abort('internetdisconnected'), { times: 1 });
        await correction.getByRole('button', { name: 'Tieni corretta', exact: true }).click();
        const posted = await once;
        const data = posted.postDataJSON();
        expect(data.item).toMatchObject({ kind: 'therapy', therapyTarget: { therapyId, expectedVersion: 1 },
            values: { dosage: '2,5 mg', status: 'completed' } });
        const headers = { 'x-mediflow-read-proofs': posted.headers()['x-mediflow-read-proofs'] ?? '' };
        const audits = () => database.prepare("SELECT event_id FROM audit_events WHERE subject_ref=? AND event_type='therapy.updated'").all(therapyId);
        const api = documentRequests(page);
        for (const change of [{ endDate: '2026-09-01T00:00:00.000Z', startDate: null }, { dosage: '5 mg' }]) {
            const wrong = { ...data, item: { ...data.item, values: { ...data.item.values, ...change } } };
            const denied = await api.post(endpoint, { headers, data: wrong });
            expect(denied.status()).toBe(409);
            expect(await denied.json()).toMatchObject({ status: 'not_decided', code: 'INCOMING_ITEM_DENIED' });
            expect(rows()).toEqual([{ ...saved, dosage: '2,5 mg', version: 1 }]);
            expect(audits()).toHaveLength(0);
            expect(applied()).toBe(4);
        }
        const accepted = await api.post(endpoint, { headers, data });
        expect(accepted.status()).toBe(200);
        const receipt = await accepted.json();
        expect(receipt).toMatchObject({ status: 'decided', decision: 'correct', visitId, itemId: data.item.id });
        const repeat = await api.post(endpoint, { headers, data });
        expect(repeat.status()).toBe(200);
        expect((await repeat.json()).eventId).toBe(receipt.eventId);
        expect(applied()).toBe(5);
        expect(audits()).toHaveLength(1);
        expect(rows()).toEqual([{ ...saved, dosage: '2,5 mg', version: 2 }]);
        expect(database.prepare('SELECT status, end_date FROM therapies WHERE id=?').get(therapyId))
            .toEqual({ status: 'completed', end_date: Date.parse('2026-11-20T00:00:00.000Z') / 1000 });
    } finally { database.close(); }
});

test('WUL-918 il medico conferma l’allergia attribuita a un familiare, mai la terapia', async ({ page, isolatedRuntime }, info) => {
    test.setTimeout(150000);
    const { credentials, agentRef, patient } = await pairKitAndCreatePatient(page, isolatedRuntime, info);
    const visitId = randomUUID(), directory = info.outputPath(visitId);
    mkdirSync(directory, { mode: 0o700 });
    const allergy = { kind: 'allergy', quote: 'allergica alla penicillina', values: { substance: 'Penicillina' } };
    const bisoprolol = { kind: 'therapy', quote: 'prende Bisoprololo 2,5 mg al mattino', values: { drugName: 'Bisoprololo', dosage: '2,5 mg al mattino', status: 'active' } };
    const exemption = { kind: 'exemption', quote: 'esenzione 013 per diabete mellito', values: { code: '013' } };
    const source = await syntheticSources(directory)(['Codice fiscale paziente: ' + fiscalCode, 'Data visita: 2026-11-23',
        `La moglie è ${allergy.quote}.`, `La sorella ${bisoprolol.quote}.`, `Il paziente ha ${exemption.quote}.`], '2026-11-23', [allergy, bisoprolol, exemption], true);
    const extraction = path.join(directory, 'visita.json');
    writeFileSync(extraction, JSON.stringify({ schema: 'mediflow.dossier_prepared_extraction.v1', sources: [source] }));
    await prepareAndDepositAgentVisit(credentials, agentRef, extraction, fiscalCode, undefined, visitId);
    await openDaDecidere(page, isolatedRuntime.url);
    const visit = page.getByRole('region', { name: 'Visita ' + visitId });
    const database = new Database(path.join(isolatedRuntime.dataDirectory, 'medical.db'), { readonly: true, fileMustExist: true });
    try {
        const drugs = () => database.prepare('SELECT drug_name FROM therapies WHERE patient_id=?').pluck().all(patient.id);
        const applied = () => database.prepare("SELECT count(*) FROM audit_events WHERE event_type='agent.item.applied' AND request_id=?").pluck().get(visitId);
        const item = (name: string) => visit.locator('article').filter({ has: page.getByRole('group', { name: 'Decidi ' + name }) });
        await expect(visit.getByRole('button', { name: 'È del paziente', exact: true })).toHaveCount(1, { timeout: 30000 });
        await expect(item('Penicillina').getByText(/La moglie è allergica alla penicillina.*Controlla a chi si riferisce/u)).toBeVisible();
        await expect(item('Penicillina').getByRole('button', { name: 'Tieni', exact: true })).toHaveCount(0);
        await expect(item('Bisoprololo').getByRole('button', { name: 'Tieni', exact: true })).toBeDisabled();
        await expect(item('Esenzione 013').getByRole('button', { name: 'Tieni', exact: true })).toBeEnabled();
        await visit.screenshot({ path: info.outputPath('familiare-da-confermare.png'), animations: 'disabled' });
        await visit.getByRole('button', { name: 'Applica le voci chiare' }).click();
        await expect(item('Esenzione 013')).toHaveCount(0);
        const clear = Number(applied());
        await item('Penicillina').getByRole('button', { name: 'È del paziente', exact: true }).click();
        await expect.poll(applied).toBe(clear + 1);
        await expect(visit.getByText('Confermata in scheda', { exact: true })).toBeVisible();
        await visit.screenshot({ path: info.outputPath('familiare-confermato.png'), animations: 'disabled' });
        await item('Bisoprololo').getByRole('button', { name: 'Scarta', exact: true }).click();
        await expect(visit).toHaveCount(0);
        expect(drugs()).toEqual([]);
        expect(applied()).toBe(clear + 1);
    } finally { database.close(); }
});

test('diagnosi e allergia conservano la provenienza dopo il cambio del telefono', async ({ page, isolatedRuntime }, info) => {
    test.setTimeout(150000);
    const { credentials, agentRef, patient } = await pairKitAndCreatePatient(page, isolatedRuntime, info);
    const visitId = randomUUID();
    const directory = info.outputPath(visitId);
    mkdirSync(directory, { mode: 0o700 });
    const source = syntheticSources(directory);
    const header = ['Codice fiscale paziente: ' + fiscalCode, 'Data visita: 2026-11-17'];
    const diagnosis = (description: string, quote: string) => ({ kind: 'diagnosis', values: { description }, quote });
    const written = diagnosis('Asma bronchiale', 'Diagnosi di Asma bronchiale.');
    const doubt = diagnosis('Celiachia', 'Sospetta Celiachia.');
    const reported = diagnosis('Fibrillazione atriale', 'La figlia riferisce Fibrillazione atriale nota.');
    const allergy = { kind: 'allergy', values: { substance: 'Penicillina' }, quote: 'La paziente riferisce allergia alla Penicillina.' };
    const sources = [
        await source([...header, written.quote, doubt.quote], '2026-11-17', [written, doubt]),
        await source([...header, reported.quote, allergy.quote], '2026-11-17', [reported, allergy], true),
    ];
    const extraction = path.join(directory, 'visita.json');
    writeFileSync(extraction, JSON.stringify({ schema: 'mediflow.dossier_prepared_extraction.v1', sources }));
    await prepareAndDepositAgentVisit(credentials, agentRef, extraction, fiscalCode, undefined, visitId);
    await openDaDecidere(page, isolatedRuntime.url);
    const visit = page.getByRole('region', { name: 'Visita ' + visitId });
    await expect(visit.getByRole('button', { name: 'Applica le voci chiare' })).toBeEnabled({ timeout: 30000 });
    const pending = visit.locator('article').filter({ hasText: 'Celiachia' });
    await expect(pending.getByRole('button', { name: 'Tieni', exact: true })).toBeDisabled();
    await pending.getByRole('radio', { name: 'Da accertare' }).check();
    await visit.getByRole('button', { name: 'Applica la visita' }).click();
    await expect(visit).toHaveCount(0);
    const open = async (path: string) => {
        await page.goto(isolatedRuntime.url + '/patients/' + patient.id + path);
        await page.getByLabel('Passphrase', { exact: true }).fill(agentVisitPassphrase);
        await page.getByRole('button', { name: 'Sblocca', exact: true }).click();
    };
    const verify = async () => {
        for (const [name, label] of [['Asma bronchiale', 'Con riscontro'], ['Fibrillazione atriale', 'Riferito · familiare'], ['Celiachia', 'Da accertare']] as const) {
            await expect(page.getByRole('row').filter({ hasText: name }).first()).toContainText(label);
        }
        await expect(page.getByText(/Penicillina · Riferito · paziente/u).first()).toBeVisible();
    };
    await open('/modules');
    await verify();
    await open('/edit');
    await page.locator('input[name="phone"]').fill('123456789');
    await page.getByRole('button', { name: 'Aggiorna scheda' }).click();
    await expect(page).toHaveURL(/\/modules$/u);
    await open('/modules');
    await verify();
});

test('la conferma di gruppo conserva la provenienza modificata dal medico', async ({ page, isolatedRuntime }, info) => {
    test.setTimeout(150000);
    const { credentials, agentRef, patient } = await pairKitAndCreatePatient(page, isolatedRuntime, info);
    const visitId = randomUUID();
    const directory = info.outputPath(visitId);
    mkdirSync(directory, { mode: 0o700 });
    const source = syntheticSources(directory);
    const header = ['Codice fiscale paziente: ' + fiscalCode, 'Data visita: 2026-11-17'];
    const diagnosis = (description: string, quote: string) => ({ kind: 'diagnosis', values: { description }, quote });
    const written = diagnosis('Asma bronchiale', 'Diagnosi di Asma bronchiale.');
    const sources = [await source([...header, written.quote], '2026-11-17', [written])];
    const extraction = path.join(directory, 'visita.json');
    writeFileSync(extraction, JSON.stringify({ schema: 'mediflow.dossier_prepared_extraction.v1', sources }));
    await prepareAndDepositAgentVisit(credentials, agentRef, extraction, fiscalCode, undefined, visitId);
    await openDaDecidere(page, isolatedRuntime.url);
    const visit = page.getByRole('region', { name: 'Visita ' + visitId });
    await visit.getByRole('radio', { name: 'Da accertare' }).check();
    await page.getByRole('button', { name: 'Applica la visita pronta', exact: true }).click();
    await expect(visit).toHaveCount(0);
    await page.goto(isolatedRuntime.url + '/patients/' + patient.id + '/modules');
    await page.getByLabel('Passphrase', { exact: true }).fill(agentVisitPassphrase);
    await page.getByRole('button', { name: 'Sblocca', exact: true }).click();
    await expect(page.getByRole('row').filter({ hasText: 'Asma bronchiale' }).first()).toContainText('Da accertare');
});
