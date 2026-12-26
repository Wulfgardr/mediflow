import { demoIdentifier } from '../lib/fixtures/demo-identifiers.mjs';
import { expect, test } from './fixtures/isolated-runtime';
import { execFile, spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import path from 'node:path';
import { createSyntheticAgentMandate } from './agent-visit-utils';
import { openSyntheticPatient } from './fixtures/synthetic-sheet';
import type { ClinicalProjection } from '../packages/aip/src/desktop-chat-channel';

for (const withCode of [true, false]) test(withCode ? 'con codice fiscale la chat legge la visita e deposita la proposta'
    : 'senza identificativo la scheda avvisa prima dell’invio che la proposta resta in chat', async ({ page, isolatedRuntime }, info) => {
    test.setTimeout(150000);
    await createSyntheticAgentMandate(page, 'pin', false, true);
    const script = path.resolve('scripts/desktop-chat-mcp-stdio.mjs');
    const env = { ...process.env, MEDIFLOW_DESKTOP_CREDENTIALS: path.join(isolatedRuntime.dataDirectory, 'credentials') };
    const host = 'chatgpt_codex_local';
    const pairing = JSON.parse((await promisify(execFile)(process.execPath, [script, 'collega', host, isolatedRuntime.url], { env })).stdout);
    await page.getByRole('button', { name: 'Aggiorna', exact: true }).click();
    await page.getByRole('button', { name: 'Approva ' + pairing.code, exact: true }).click();
    const id = await page.evaluate(async (identity) => {
        const response = await fetch('/api/patients', { method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ firstName: 'Enote', lastName: 'Sintetica', ...identity, birthDate: '1980-01-01', diagnoses: [] }) });
        if (!response.ok) throw new Error('synthetic_patient_unavailable');
        return (await response.json()).id as string;
    }, withCode ? { taxCode: demoIdentifier(7) } : { identifierType: 'none', taxCode: '' });
    await openSyntheticPatient(page, 'Sintetica', 'Sintetica', id);
    const child = spawn(process.execPath, [script, 'stdio', host, isolatedRuntime.url, pairing.requestId], { env });
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    const exited = new Promise<void>(resolve => child.once('close', () => resolve()));
    let seq = 0;
    async function send(method: string, params: object) {
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: ++seq, method, params }) + '\n');
        const reply = await lines.next();
        expect(reply.done).toBe(false);
        const frame = JSON.parse(reply.value!);
        expect(frame.id).toBe(seq);
        return frame.result;
    }
    const call = (name: string, args: object) => send('tools/call', { name, arguments: args });
    try {
        await send('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'fixture', version: '1' } });
        child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
        const started = await call('mediflow_richiedi', { operation: 'reviewed_visit', segments: [
            { kind: 'candidate', dayOffset: 0, value: { kind: 'measurement', loinc: '8480-6', unit: 'mm[Hg]', value: 123 } },
            { kind: 'phone_call' }, { kind: 'candidate', dayOffset: 0, value: { kind: 'checkup', status: 'cancelled' } },
        ] });
        const { request } = JSON.parse(started.content[0].text);
        await page.getByRole('button', { name: 'Azioni', exact: true }).click();
        await page.getByRole('menuitem', { name: 'Collega questa chat' }).click();
        const dialog = page.getByRole('dialog', { name: 'Collega questa chat' });
        const code = dialog.getByLabel('Codice mostrato nella chat');
        const next = dialog.getByRole('button', { name: 'Mostra anteprima' });
        await expect(code).toBeFocused();
        await expect(dialog).toContainText('Chiedi alla chat');
        const limit = dialog.getByText(/codice fiscale valido/u);
        if (withCode) await expect(limit).toHaveCount(0);
        else await expect(limit).toBeVisible();
        await code.fill(request + 'a');
        await expect(next).toBeDisabled();
        await expect(code).toHaveAttribute('aria-invalid', 'true');
        await code.fill(request);
        await expect(dialog.getByLabel('Pagina dei risultati')).toBeHidden();
        await code.press('Enter');
        await expect(dialog.getByText('Segmento escluso · telefonata')).toBeVisible();
        await expect(next).toBeDisabled();
        await expect(dialog.getByLabel('Pagina dei risultati')).toHaveCount(0);
        await expect(dialog.getByText('Visita rivista per Codex in ChatGPT')).toBeVisible();
        await dialog.getByRole('checkbox', { name: /123 mm/ }).check();
        await expect(dialog.getByText('1 di 2 selezionati')).toBeVisible();
        await dialog.getByRole('button', { name: 'Mostra anteprima' }).click();
        await expect(dialog.getByText('Visita rivista per Codex in ChatGPT')).toBeVisible();
        const shown = await dialog.locator('pre').textContent();
        const remaining = dialog.getByRole('timer');
        await expect(remaining).toHaveText(/\d+ s/u);
        const before = await remaining.innerText();
        await expect(remaining).not.toHaveText(before, { timeout: 3500 });
        for (const theme of ['giorno', 'grafite']) {
            await page.evaluate(value => {
                document.documentElement.classList.toggle('dark', value === 'grafite');
                document.documentElement.classList.toggle('light', value === 'giorno');
            }, theme);
            await dialog.screenshot({ path: info.outputPath('anteprima-' + theme + '.png') });
        }
        const arrived = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
        let confirmed = 0;
        await page.route('**/api/agent-mandates/desktop-chat', async route => {
            if (route.request().postDataJSON().action === 'confirm') {
                confirmed++;
                arrived.resolve();
                await release.promise;
            }
            await route.continue();
        });
        const confirm = dialog.getByRole('button', { name: 'Autorizza questi dati' });
        if (withCode) await expect(limit).toHaveCount(0);
        else await expect(limit).toBeVisible();
        await confirm.click();
        await arrived.promise;
        await expect(confirm).toBeDisabled();
        await expect(remaining).toHaveCount(0);
        await expect(dialog.getByRole('status')).toContainText('Autorizzazione in corso');
        release.resolve();
        const receipt = dialog.getByRole('status');
        await expect(receipt).toContainText('codice di consegna');
        await expect(receipt).toContainText('Codex in ChatGPT');
        await expect(dialog.getByRole('link', { name: 'Rivedi la proposta' })).toHaveCount(0);
        const delivery = (await receipt.innerText()).match(/[a-f0-9]{32}$/u)![0];
        expect(confirmed).toBe(1);
        await expect(next).toHaveCount(0);
        await expect(code).toHaveCount(0);
        await expect(dialog.locator('pre')).toHaveCount(0);
        const selectCode = dialog.getByRole('button', { name: 'Seleziona il codice' });
        await selectCode.click();
        expect(await page.evaluate(() => window.getSelection()?.toString())).toBe(delivery);
        await dialog.screenshot({ path: info.outputPath('consegna.png') });
        const read = await call('mediflow_leggi', { request, delivery });
        expect(read.content[0].text).toBe(shown);
        await expect(receipt).toContainText('Codex in ChatGPT ha ricevuto i dati');
        await expect(receipt).toContainText(withCode ? 'Lascia aperta la scheda' : 'Leggi la risposta nella chat');
        if (!withCode) await expect(receipt).not.toContainText('Lascia aperta la scheda');
        await expect(dialog).not.toContainText(delivery);
        await expect(selectCode).toHaveCount(0);
        const p: ClinicalProjection = JSON.parse(shown!);
        expect(p.facts.map(f => f.value)).toEqual([{ kind: 'measurement', loinc: '8480-6', unit: 'mm[Hg]', value: 123 }]);
        const proposal = { version: 1, type: 'visit_note', action: 'refine', draftRevision: 0, patient: p.patient, source: p.source,
            revision: p.revision, items: p.facts.map(({ fact, reporters }) => ({ fact, reporters, routing: { disposition: 'patient_fact', section: 'findings' } })) };
        expect(JSON.parse((await call('mediflow_bozza_visita', { request, proposal })).content[0].text).status).toBe('refined');
        const final = { request, proposal: { ...proposal, draftRevision: 1, action: 'finish' } };
        if (!withCode) {
            expect((await call('mediflow_bozza_visita', final)).isError).toBe(true);
            await expect(receipt).toHaveText('Hai già inviato i dati. Leggi la risposta nella chat.');
            await expect(dialog.getByRole('link', { name: 'Rivedi la proposta' })).toHaveCount(0);
            await expect(code).toBeEmpty();
            await code.fill(request);
            await expect(receipt).toBeHidden();
            await expect(dialog).not.toContainText('Hai già inviato i dati.');
            await expect(next).toBeEnabled();
            return;
        }
        expect(JSON.parse((await call('mediflow_bozza_visita', final)).content[0].text).status).toBe('deposited');
        await expect(receipt).toContainText('Da decidere');
        await dialog.getByRole('button', { name: 'Chiudi il collegamento' }).click();
        await expect.poll(async () => (await call('mediflow_bozza_visita', final)).isError).toBe(true);
    } finally { child.stdin.end(); await exited; }
});
