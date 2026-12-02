import { expect, test } from './fixtures/isolated-runtime';
import { execFile, spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import path from 'node:path';
import { createSyntheticAgentMandate } from './agent-visit-utils';
import { openSyntheticPatient } from './fixtures/synthetic-sheet';
import type { ClinicalProjection } from '../packages/aip/src/desktop-chat-channel';

test('the selected Web chart authorizes reviewed visit facts for a real stdio client', async ({ page, isolatedRuntime }, info) => {
    test.setTimeout(150000);
    await createSyntheticAgentMandate(page, 'pin', false, true);
    const script = path.resolve('scripts/desktop-chat-mcp-stdio.mjs');
    const env = { ...process.env, MEDIFLOW_DESKTOP_CREDENTIALS: path.join(isolatedRuntime.dataDirectory, 'credentials') };
    const host = 'chatgpt_codex_local';
    const pairing = JSON.parse((await promisify(execFile)(process.execPath, [script, 'collega', host, isolatedRuntime.url], { env })).stdout);
    await page.getByRole('button', { name: 'Aggiorna', exact: true }).click();
    await page.getByRole('button', { name: 'Approva ' + pairing.code, exact: true }).click();
    const id = await page.evaluate(async () => {
        const response = await fetch('/api/patients', { method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ firstName: 'Elena', lastName: 'Sintetica', taxCode: 'RSSMRA80A01F205X', birthDate: '1980-01-01', diagnoses: [] }) });
        if (!response.ok) throw new Error('synthetic_patient_unavailable');
        return (await response.json()).id as string;
    });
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
        await dialog.getByLabel('Codice mostrato nella chat').fill(request);
        await dialog.getByRole('button', { name: 'Mostra anteprima' }).click();
        await expect(dialog.getByText('Segmento escluso · telefonata')).toBeVisible();
        await dialog.getByRole('checkbox', { name: /123 mm/ }).check();
        await dialog.getByRole('button', { name: 'Mostra anteprima' }).click();
        await expect(dialog.getByText('Visita rivista per Codex in ChatGPT')).toBeVisible();
        const shown = await dialog.locator('pre').textContent();
        for (const theme of ['giorno', 'grafite']) {
            await page.evaluate(value => {
                document.documentElement.classList.toggle('dark', value === 'grafite');
                document.documentElement.classList.toggle('light', value === 'giorno');
            }, theme);
            await dialog.screenshot({ path: info.outputPath('anteprima-' + theme + '.png') });
        }
        await dialog.getByRole('button', { name: 'Autorizza questi dati' }).click();
        const receipt = dialog.getByRole('status');
        await expect(receipt).toContainText('codice di consegna');
        const delivery = (await receipt.innerText()).match(/[a-f0-9]{32}$/u)![0];
        const read = await call('mediflow_leggi', { request, delivery });
        expect(read.content[0].text).toBe(shown);
        const p: ClinicalProjection = JSON.parse(shown!);
        expect(p.facts.map(f => f.value)).toEqual([{ kind: 'measurement', loinc: '8480-6', unit: 'mm[Hg]', value: 123 }]);
        const proposal = { version: 1, type: 'visit_note', action: 'refine', draftRevision: 0, patient: p.patient, source: p.source,
            revision: p.revision, items: p.facts.map(({ fact, reporters }) => ({ fact, reporters, routing: { disposition: 'patient_fact', section: 'findings' } })) };
        expect(JSON.parse((await call('mediflow_bozza_visita', { request, proposal })).content[0].text).status).toBe('refined');
        const final = { request, proposal: { ...proposal, draftRevision: 1, action: 'finish' } };
        expect(JSON.parse((await call('mediflow_bozza_visita', final)).content[0].text).status).toBe('deposited');
        await dialog.getByRole('button', { name: 'Chiudi e revoca' }).click();
        await expect.poll(async () => (await call('mediflow_bozza_visita', final)).isError).toBe(true);
    } finally { child.stdin.end(); await exited; }
});
