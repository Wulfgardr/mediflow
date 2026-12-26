import { demoIdentifier } from '../lib/fixtures/demo-identifiers.mjs';
import { expect, test } from './fixtures/isolated-runtime';
import Database from 'better-sqlite3';
import { execFile, spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import path from 'node:path';
import { createSyntheticAgentMandate } from './agent-visit-utils';
import { openSyntheticPatient } from './fixtures/synthetic-sheet';
import { createWhoCatalogStore } from '../lib/reference-data/icd11-embedded-store';
import type { ClinicalProjection } from '../packages/aip/src/desktop-chat-channel';

test('the chat deposits a note, a therapy, a new checkup and a diagnosis; the chart changes only at each gesture in Da decidere', async ({ page, isolatedRuntime }, info) => {
    test.setTimeout(240000);
    await createSyntheticAgentMandate(page, 'pin', false, true);
    const script = path.resolve('scripts/desktop-chat-mcp-stdio.mjs');
    const env = { ...process.env, MEDIFLOW_DESKTOP_CREDENTIALS: path.join(isolatedRuntime.dataDirectory, 'credentials') };
    const host = 'chatgpt_codex_local';
    const pairing = JSON.parse((await promisify(execFile)(process.execPath, [script, 'collega', host, isolatedRuntime.url], { env })).stdout);
    await page.getByRole('button', { name: 'Aggiorna', exact: true }).click();
    await page.getByRole('button', { name: 'Approva ' + pairing.code, exact: true }).click();
    const archive = path.join(isolatedRuntime.dataDirectory, 'medical.db');
    const writer = new Database(archive, { fileMustExist: true });
    try {
        writer.prepare("INSERT INTO drugs(aic,name,active_principle,atc) VALUES ('000000102','FARMACO SINTETICO','Metformina sintetica','A10BA02')").run();
    } finally { writer.close(); }
    const catalog = createWhoCatalogStore(path.join(isolatedRuntime.dataDirectory, 'icd11-catalog.sqlite'));
    try {
        const revision = catalog.status().revision;
        const preview = catalog.stage(readFileSync(path.resolve(__dirname, '../lib/reference-data/fixtures/icd11-simple-tabulation.synthetic.tsv')),
            revision, () => undefined, 'synthetic-e2e');
        catalog.activate(preview.previewId, revision, () => undefined, 'synthetic-e2e');
    } finally { catalog.close(); }
    const id = await page.evaluate(async taxCode => {
        const response = await fetch('/api/patients', { method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ firstName: 'Enote', lastName: 'Sintetica', taxCode, birthDate: '1980-01-01', diagnoses: [] }) });
        if (!response.ok) throw new Error('synthetic_patient_unavailable');
        return (await response.json()).id as string;
    }, demoIdentifier(7));
    await openSyntheticPatient(page, 'Sintetica', 'Sintetica', id);
    const database = new Database(archive, { readonly: true, fileMustExist: true });
    const chart = () => ({
        therapies: database.prepare('SELECT drug_name AS drug,dosage,atc,status FROM therapies WHERE patient_id=?').all(id),
        checkups: database.prepare('SELECT title,status,source FROM checkups WHERE patient_id=?').all(id),
        entries: database.prepare('SELECT COUNT(*) FROM entries WHERE patient_id=?').pluck().get(id),
        version: database.prepare('SELECT version FROM patients WHERE id=?').pluck().get(id),
    });
    const audited = (type: string) => database.prepare("SELECT COUNT(*) FROM audit_events WHERE event_type=? AND outcome='success'").pluck().get(type);
    const child = spawn(process.execPath, [script, 'stdio', host, isolatedRuntime.url, pairing.requestId], { env });
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    const exited = new Promise<void>(resolve => child.once('close', () => resolve()));
    const wire: string[] = [];
    let seq = 0;
    async function send(method: string, params: object) {
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: ++seq, method, params }) + '\n');
        const reply = await lines.next();
        expect(reply.done).toBe(false);
        wire.push(reply.value!);
        const frame = JSON.parse(reply.value!);
        expect(frame.id).toBe(seq);
        return frame.result;
    }
    const call = (name: string, args: object) => send('tools/call', { name, arguments: args });
    try {
        await send('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'fixture', version: '1' } });
        child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
        expect((await send('tools/list', {})).tools.map((tool: { name: string }) => tool.name)).toContain('mediflow_proponi');
        const started = await call('mediflow_richiedi', { operation: 'reviewed_visit', segments: [
            { kind: 'candidate', dayOffset: 0, value: { kind: 'measurement', loinc: '8480-6', unit: 'mm[Hg]', value: 131 } },
            { kind: 'phone_call' },
        ] });
        const { request } = JSON.parse(started.content[0].text);
        await page.getByRole('button', { name: 'Azioni', exact: true }).click();
        await page.getByRole('menuitem', { name: 'Collega questa chat' }).click();
        const dialog = page.getByRole('dialog', { name: 'Collega questa chat' });
        await dialog.getByLabel('Codice mostrato nella chat').fill(request);
        await dialog.getByRole('button', { name: 'Mostra anteprima' }).click();
        await dialog.getByRole('checkbox', { name: /131 mm/ }).check();
        await dialog.getByRole('button', { name: 'Mostra anteprima' }).click();
        await expect(dialog.getByText('Visita rivista per Codex in ChatGPT')).toBeVisible();
        const shown = await dialog.locator('pre').textContent();
        await dialog.getByRole('button', { name: 'Autorizza questi dati' }).click();
        const receipt = dialog.getByRole('status');
        await expect(receipt).toContainText('codice di consegna');
        const delivery = (await receipt.innerText()).match(/[a-f0-9]{32}$/u)![0];
        expect((await call('mediflow_leggi', { request, delivery })).content[0].text).toBe(shown);
        const p: ClinicalProjection = JSON.parse(shown!);
        const before = chart();
        const proposal = { version: 1, type: 'visit_note', action: 'finish', draftRevision: 0, patient: p.patient, source: p.source, revision: p.revision,
            items: p.facts.map(({ fact, reporters }) => ({ fact, reporters, routing: { disposition: 'patient_fact', section: 'findings' } })),
            proposals: [{ type: 'therapy', evidence: [p.facts[0].fact], atc: 'A10BA02', dose: 500, unit: 'mg' },
                { type: 'checkup', evidence: [], dayOffset: 30 }, { type: 'diagnosis', evidence: [], icd11: 'AA00' }] };
        expect((await call('mediflow_proponi', { request, proposal: { ...proposal, proposals: [{ ...proposal.proposals[0], atc: 'C09AA05' }] } })).isError).toBe(true);
        expect((await call('mediflow_proponi', { request, proposal: { ...proposal, proposals: [{ ...proposal.proposals[1], title: 'Testo libero' }] } })).isError).toBe(true);
        for (let attempt = 0; attempt < 2; attempt++) {
            expect(JSON.parse((await call('mediflow_proponi', { request, proposal })).content[0].text)).toEqual({ draftRevision: 1, status: 'deposited', items: 4 });
        }
        expect(chart()).toEqual(before);
        expect(database.prepare('SELECT COUNT(*) FROM agent_cassettes').pluck().get()).toBe(1);
        for (const local of ['Sintetica', demoIdentifier(7), 'Metformina sintetica', 'Synthetic amber condition', id]) expect(wire.join('\n')).not.toContain(local);

        await expect(dialog.getByRole('status')).toContainText('Proposta ricevuta');
        const inbox = dialog.getByRole('link', { name: 'Rivedi la proposta' });
        await expect(inbox).toBeVisible();
        await dialog.screenshot({ path: info.outputPath('proposta-ricevuta.png') });
        await inbox.click();
        const visit = page.getByRole('region', { name: /^Visita / });
        await expect(visit.getByText('Decidi una per una le ipotesi del modello.', { exact: true })).toBeVisible({ timeout: 30000 });
        await expect(visit.getByRole('button', { name: 'Applica le voci chiare', exact: true })).toBeEnabled();
        await expect(visit.getByRole('button', { name: 'Applica la visita', exact: true })).toHaveCount(0);
        const voce = (heading: string) => visit.locator('article').filter({ has: page.getByRole('heading', { name: heading, exact: true }) });
        await expect(voce('Nota')).toContainText('131 mmHg');
        const therapy = voce('Terapia proposta'), checkup = voce('Controllo proposto'), diagnosis = voce('Diagnosi proposta');
        await expect(therapy.getByRole('complementary', { name: 'Fonte' })).toContainText('Dai fatti in scheda');
        await expect(therapy.getByRole('complementary', { name: 'Fonte' })).toContainText('131 mmHg');
        await expect(therapy).toContainText('Metformina sintetica · 500 mg');
        await expect(checkup.getByRole('complementary', { name: 'Fonte' })).toContainText('Ipotesi del modello');
        await expect(diagnosis).toContainText('AA00 · Synthetic amber condition');
        await expect(diagnosis.getByRole('complementary', { name: 'Fonte' })).toContainText('Ipotesi del modello');
        for (const theme of ['giorno', 'grafite']) {
            await page.evaluate(value => {
                document.documentElement.classList.toggle('dark', value === 'grafite');
                document.documentElement.classList.toggle('light', value === 'giorno');
            }, theme);
            await page.screenshot({ path: info.outputPath('quattro-voci-' + theme + '.png'), fullPage: true });
        }
        expect(chart()).toEqual(before);

        await checkup.getByRole('button', { name: 'Tieni', exact: true }).click();
        const decided = visit.getByRole('region', { name: 'Voci decise' });
        await expect(decided.getByText('In scheda', { exact: true })).toHaveCount(1);
        expect(chart()).toMatchObject({ therapies: [], checkups: [{ title: 'Controllo', status: 'pending', source: 'ai_suggestion' }], entries: 0 });
        expect(audited('checkup.created')).toBe(1);

        await therapy.getByRole('button', { name: 'Correggi', exact: true }).click();
        const correction = visit.getByRole('form', { name: 'Correggi terapia proposta' });
        await correction.getByLabel('Posologia', { exact: true }).fill('500 mg due volte al giorno');
        await correction.getByRole('button', { name: 'Tieni corretta', exact: true }).click();
        await expect(decided.getByText('Corretta in scheda', { exact: true })).toHaveCount(1);
        expect(chart().therapies).toEqual([{ drug: 'Metformina sintetica', dosage: '500 mg due volte al giorno', atc: 'A10BA02', status: 'active' }]);

        await diagnosis.getByRole('button', { name: 'Scarta', exact: true }).click();
        await expect(decided.getByText('Scartata', { exact: true })).toHaveCount(1);
        expect(audited('agent.item.discarded')).toBe(1);
        await expect(visit.getByRole('button', { name: 'Applica le voci rimaste', exact: true })).toBeEnabled();
        await page.screenshot({ path: info.outputPath('voci-decise.png'), fullPage: true });

        await voce('Nota').getByRole('button', { name: 'Tieni', exact: true }).click();
        await expect(page.getByRole('heading', { name: 'Nessuna visita in attesa', exact: true })).toBeVisible({ timeout: 30000 });
        expect(chart()).toMatchObject({ entries: 1, checkups: [{ title: 'Controllo', status: 'pending', source: 'ai_suggestion' }] });
        expect([audited('checkup.created'), audited('therapy.created'), audited('agent.item.applied'), audited('agent.item.discarded')]).toEqual([1, 1, 3, 1]);
        expect((await call('mediflow_proponi', { request, proposal })).isError).toBe(true);
        expect(database.prepare('SELECT COUNT(*) FROM agent_cassettes').pluck().get()).toBe(1);
    } finally { database.close(); child.stdin.end(); await exited; }
});
