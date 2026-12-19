import type { BrowserContext, Locator, Page, TestInfo } from '@playwright/test';
import Database from 'better-sqlite3';
import { execFile, spawn } from 'node:child_process';
import { randomBytes, randomInt } from 'node:crypto';
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';

import { expect, test } from './fixtures/isolated-runtime';
import { agentVisitPin, createSyntheticAgentMandate } from './agent-visit-utils';
import { openSyntheticPatient } from './fixtures/synthetic-sheet';
import { syntheticMicrophone, wavAudio } from './local-voice-utils';
import { clinicalDayInRome } from '../lib/clinical-date';
import { openUnlockedDocument } from './utils';
import { startFakeLocalVoice } from '../lib/local-voice/fake-service.test-support';
import type { ClinicalProjection } from '../packages/aip/src/desktop-chat-channel';

test.describe.configure({ mode: 'serial', retries: 0 });
const secret = randomBytes(32).toString('hex');
let port = 0;
process.env.MEDIFLOW_LOCAL_VOICE_SECRET = secret;
test.use({ permissions: ['microphone'] });

const HOST = 'chatgpt_codex_local';
const hosts = { [HOST]: 'Codex in ChatGPT', claude_desktop: 'Claude Desktop' } as const;
const VOICES = [220, 330] as const;
const SPOKEN = [
    { speaker: 'doctor' as const, text: 'Buongiorno, come si chiama?' },
    { speaker: 'patient' as const, text: 'Mi chiamo Nomeqaf Inventato.' },
    { speaker: 'patient' as const, text: 'Prendo il Ramipril 5 milligrammi, anzi 10 milligrammi ogni mattina.' },
    { speaker: 'doctor' as const, text: 'Pressione 135 su 85, la terapia resta questa.' },
];
const SENTENCES = ['Buongiorno', 'Nomeqaf', 'Inventato', 'chiamo', 'milligrammi', 'anzi', 'mattina', 'Pressione', 'terapia resta', 'Ramipril'];
let fake: Awaited<ReturnType<typeof startFakeLocalVoice>> | null = null;
const service = () => { if (!fake) throw new Error('Synthetic voice service not running'); return fake; };
async function startService(model: 'ready' | 'missing' = 'ready') {
    await fake?.close();
    fake = await startFakeLocalVoice({ secret, port, model, lines: SPOKEN });
    port = Number(new URL(fake.url).port);
}

test.beforeAll(async () => {
    await startService();
    process.env.MEDIFLOW_LOCAL_VOICE_URL = service().url;
});

test.afterAll(async () => {
    await fake?.close();
    delete process.env.MEDIFLOW_LOCAL_VOICE_URL;
    delete process.env.MEDIFLOW_LOCAL_VOICE_SECRET;
});

function twoVoices() {
    const rate = 16_000;
    const turns = [0, 1, 0, 1, 0, 1].flatMap(voice => [{ hz: VOICES[voice], seconds: 0.8 }, { hz: 0, seconds: 0.2 }]);
    const samples = new Int16Array(turns.reduce((total, turn) => total + turn.seconds * rate, 0));
    let offset = 0;
    for (const turn of turns) {
        for (let index = 0; index < turn.seconds * rate; index += 1) {
            samples[offset + index] = turn.hz ? Math.round(Math.sin(2 * Math.PI * turn.hz * index / rate) * 9_000) : 0;
        }
        offset += turn.seconds * rate;
    }
    return { pcm16k: Buffer.from(samples.buffer).toString('base64'), samples: samples.length };
}

function voicesHeard(samples: Int16Array) {
    const window = 1_600;
    const heard = new Set<number>();
    for (let start = 0; start + window <= samples.length; start += window) {
        const slice = samples.subarray(start, start + window);
        if (slice.filter(sample => Math.abs(sample) < 200).length > window / 4) continue;
        let crossings = 0;
        for (let index = 1; index < slice.length; index += 1) if ((slice[index - 1] < 0) !== (slice[index] < 0)) crossings += 1;
        const hz = crossings / 2 / (window / 16_000);
        for (const voice of VOICES) if (Math.abs(hz - voice) < 20) heard.add(voice);
    }
    return [...heard].sort();
}

async function capture(info: TestInfo, target: Page | Locator, name: string) {
    const file = info.outputPath(name);
    await target.screenshot({ path: file });
    await info.attach(name, { path: file, contentType: 'image/png' });
}

async function connectChat(page: Page, origin: string, dataDirectory: string, host: keyof typeof hosts = HOST) {
    await createSyntheticAgentMandate(page, 'pin', false, host === 'claude_desktop' ? 'claude' : true);
    const script = path.resolve('scripts/desktop-chat-mcp-stdio.mjs');
    const env = { ...process.env, MEDIFLOW_DESKTOP_CREDENTIALS: path.join(dataDirectory, 'credentials') };
    const pairing = JSON.parse((await promisify(execFile)(process.execPath, [script, 'collega', host, origin], { env })).stdout);
    await page.getByRole('button', { name: 'Aggiorna', exact: true }).click();
    await page.getByRole('button', { name: 'Approva ' + pairing.code, exact: true }).click();
    const child = spawn(process.execPath, [script, 'stdio', host, origin, pairing.requestId], { env });
    const transcript: string[] = [];
    child.stderr.on('data', chunk => transcript.push(chunk.toString()));
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    const exited = new Promise<void>(resolve => child.once('close', () => resolve()));
    let seq = 0;
    async function send(method: string, params: object) {
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: ++seq, method, params }) + '\n');
        const reply = await lines.next();
        expect(reply.done).toBe(false);
        transcript.push(reply.value!);
        const frame = JSON.parse(reply.value!);
        expect(frame.id).toBe(seq);
        return frame.result;
    }
    await send('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'fixture', version: '1' } });
    child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
    const call = (name: string, args: object) => send('tools/call', { name, arguments: args });
    return {
        call,
        async ask() { return JSON.parse((await call('mediflow_richiedi', { operation: 'recorded_visit' })).content[0].text).request as string; },
        transcript: () => transcript.join('\n'),
        async close() { child.stdin.end(); await exited; },
    };
}

async function syntheticChart(page: Page, dataDirectory: string, lastName: string) {
    const db = new Database(path.join(dataDirectory, 'medical.db'), { fileMustExist: true });
    try { db.prepare("INSERT OR IGNORE INTO drugs(aic,name,atc) VALUES ('000000977','RAMIPRIL SINTETICO','C09AA05')").run(); } finally { db.close(); }
    const taxCode = 'STP' + String(randomInt(10 ** 13)).padStart(13, '0');
    const id = await page.evaluate(async ({ surname, code }) => {
        const response = await fetch('/api/patients', { method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ firstName: 'Nomexy', lastName: surname, identifierType: 'stp', taxCode: code, birthDate: '1955-01-01', diagnoses: [] }) });
        if (!response.ok) throw new Error('synthetic_patient_unavailable');
        const patientId = (await response.json()).id as string;
        const therapy = await fetch('/api/therapies', { method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ patientId, drugName: 'Ramipril', activePrinciple: 'Ramipril', atc: 'C09AA05', dosage: '5 mg al mattino',
                status: 'active', startDate: '2026-01-10T08:00:00.000Z' }) });
        if (!therapy.ok) throw new Error('synthetic_therapy_unavailable');
        return patientId;
    }, { surname: lastName, code: taxCode });
    return { id, lastName, taxCode };
}

async function record(page: Page, pcm: ReturnType<typeof twoVoices>, during?: () => Promise<void>) {
    const recorder = page.getByTestId('local-voice-recorder');
    await recorder.getByRole('button', { name: 'Ascolta la visita' }).click();
    await expect(recorder.getByTestId('local-voice-indicator')).toContainText('In registrazione', { timeout: 15_000 });
    await expect.poll(() => service().samples().length, { timeout: 60_000 }).toBeGreaterThan(pcm.samples + 8_000);
    if (during) {
        await during();
        await page.bringToFront();
        await expect(recorder.getByTestId('local-voice-indicator')).toContainText('In registrazione');
    }
    await recorder.getByRole('button', { name: 'Termina' }).click();
    const review = recorder.getByTestId('local-voice-review');
    await expect(review).toBeVisible({ timeout: 15_000 });
    return { recorder, review };
}

async function refused(context: BrowserContext, patientId: string, request: string) {
    const tab = await context.newPage();
    try {
        await openUnlockedDocument(tab, `/patients/${patientId}/modules`, agentVisitPin);
        await tab.getByRole('button', { name: 'Azioni', exact: true }).click();
        await tab.getByRole('menuitem', { name: 'Collega questa chat' }).click();
        const dialog = tab.getByRole('dialog', { name: 'Collega questa chat' });
        await dialog.getByLabel('Codice mostrato nella chat').fill(request);
        await dialog.getByRole('button', { name: 'Mostra anteprima' }).click();
        await expect(dialog.getByRole('status')).toHaveText('Richiesta chiusa o scaduta. Richiedi una nuova anteprima.');
        await expect(dialog.getByRole('checkbox')).toHaveCount(0);
    } finally { await tab.close(); }
}

async function checkIdentity(recorder: Locator) {
    const identity = recorder.getByTestId('voice-identity');
    await expect(identity).toContainText('Inventato');
    await expect(recorder.getByTestId('local-voice-take')).toBeDisabled();
    await expect(recorder.getByRole('button', { name: 'Prepara per la chat' })).toBeDisabled();
    await identity.getByRole('checkbox', { name: /Ho verificato/u }).check();
}

async function share(page: Page) {
    const recorder = page.getByTestId('local-voice-recorder');
    await checkIdentity(recorder);
    await recorder.getByRole('button', { name: 'Prepara per la chat' }).click();
    const region = recorder.getByRole('region', { name: 'Collega questa chat' });
    await expect(region).toBeVisible();
    await expect(recorder.getByRole('button', { name: 'Prepara per la chat' })).toHaveCount(0);
    return region;
}

async function unobscured(target: Locator, message: string) {
    await expect.poll(() => target.evaluate(element => {
        const { left, top, width, height } = element.getBoundingClientRect();
        return element.contains(document.elementFromPoint(left + width / 2, top + height / 2));
    }), { timeout: 1_800, message }).toBe(true);
}

async function authorize(page: Page, request: string, approve: RegExp[], evidence?: { info: TestInfo; name: string; host?: keyof typeof hosts }) {
    const dialog = page.getByTestId('local-voice-recorder').getByRole('region', { name: 'Collega questa chat' });
    await dialog.getByLabel('Codice mostrato nella chat').fill(request);
    await dialog.getByRole('button', { name: 'Mostra anteprima' }).click();
    await expect(dialog.getByRole('group', { name: 'Fatti dal testo rivisto' })).toBeVisible();
    for (const label of approve) await dialog.getByRole('checkbox', { name: label }).check();
    await dialog.getByRole('button', { name: 'Mostra anteprima' }).click();
    const recipient = dialog.getByText('Visita registrata per ' + hosts[evidence?.host ?? HOST], { exact: true });
    await expect(recipient).toBeVisible();
    if (evidence) {
        await capture(evidence.info, page, 'pagina-' + evidence.name);
        await unobscured(recipient, 'Il destinatario deve essere leggibile sotto la testata della scheda');
        await unobscured(dialog.getByRole('listitem').first(), 'Il primo dato scelto deve essere leggibile prima di autorizzare');
        await expect(recipient).toBeFocused();
        const details = dialog.locator('summary');
        const timer = dialog.getByRole('timer');
        await details.focus();
        await expect(timer).not.toHaveText((await timer.innerText()).trim());
        await expect(details).toBeFocused();
    }
    const shown = (await dialog.locator('pre').textContent())!;
    if (evidence) await capture(evidence.info, dialog, evidence.name);
    await dialog.getByRole('button', { name: 'Autorizza questi dati' }).click();
    await expect(dialog.getByRole('status')).toContainText('codice di consegna');
    if (evidence) await unobscured(dialog.getByRole('status').locator('code'), 'Il codice di consegna deve essere visibile');
    const delivery = (await dialog.getByRole('status').innerText()).match(/[a-f0-9]{32}$/u)![0];
    return { dialog, shown, delivery };
}

async function correct(page: Page, review: Locator, text: string) {
    const withdrawn = page.waitForResponse(response => response.url().endsWith('/reviewed-visit') && response.request().postDataJSON()?.text === null);
    await review.fill(text);
    expect((await withdrawn).status()).toBe(204);
}

function receipts(dataDirectory: string) {
    const db = new Database(path.join(dataDirectory, 'medical.db'), { readonly: true, fileMustExist: true });
    try {
        return db.prepare(`SELECT outcome,subject_ref AS subject,mandate_ref AS mandate,model_provider AS provider,proposer_ref AS proposer,
            redacted_metadata AS metadata FROM audit_events WHERE redacted_metadata LIKE '%desktop_chat_release%' ORDER BY rowid`).all() as
            { outcome: string; subject: string; mandate: string; provider: string; proposer: string; metadata: string }[];
    } finally { db.close(); }
}

function temporaryFiles(root: string): string[] {
    return readdirSync(root, { withFileTypes: true }).flatMap(entry => {
        const full = path.join(root, entry.name);
        if (entry.isSymbolicLink()) return [];
        return entry.isDirectory() ? temporaryFiles(full) : [full];
    });
}

test('la visita registrata e rivista arriva alla chat solo come fatti approvati, legati alla revisione', async ({ page, context, isolatedRuntime }, info) => {
    test.setTimeout(300_000);
    const pcm = twoVoices();
    await syntheticMicrophone(page, { pcm16k: pcm.pcm16k });
    const chat = await connectChat(page, isolatedRuntime.url, isolatedRuntime.dataDirectory);
    try {
        const chart = await syntheticChart(page, isolatedRuntime.dataDirectory, 'Registrata');
        await openSyntheticPatient(page, chart.lastName, chart.lastName, chart.id);
        await page.getByRole('link', { name: 'Registra la visita' }).click();

        const { recorder, review } = await record(page, pcm, async () => {
            await expect(page.getByTestId('local-voice-live')).toBeVisible();
            const live = await chat.ask();
            await refused(context, chart.id, live);
            expect((await chat.call('mediflow_leggi', { request: live, delivery: live })).isError).toBe(true);
        });
        expect(service().state.session?.subject).toBe('paziente:' + chart.id);
        expect(voicesHeard(service().samples())).toEqual([...VOICES]);
        await expect(review).toHaveValue(/^Medico: Buongiorno.*\nPaziente: Mi chiamo Nomeqaf Inventato\./u);
        await capture(info, recorder, '1-testo-rivisto.png');

        await refused(context, chart.id, await chat.ask());
        await checkIdentity(recorder);
        await recorder.getByTestId('local-voice-take').click();
        await expect(page.getByRole('textbox', { name: 'Resoconto clinico', exact: true })).toContainText('Nomeqaf Inventato');
        await expect.poll(() => service().state.session).toBeNull();
        expect(chat.transcript()).not.toMatch(/C09AA05|8480-6|"facts"|"projection"/u);
        for (const sentence of SENTENCES) expect(chat.transcript()).not.toContain(sentence);

        await record(page, pcm);
        await capture(info, await share(page), '2-collega-questa-chat.png');
        const request = await chat.ask();
        const first = await authorize(page, request, [/10 mg/u, /135 mm/u], { info, name: '3-anteprima-visita-registrata.png' });
        const read = await chat.call('mediflow_leggi', { request, delivery: first.delivery });
        expect(read.content[0].text).toBe(first.shown);
        const projection: ClinicalProjection = JSON.parse(first.shown);
        expect(projection).toMatchObject({ operation: 'recorded_visit', coverage: 'partial' });
        expect(projection.facts.map(f => f.value)).toEqual([
            { kind: 'therapy', atc: 'C09AA05', status: 'active', dose: 10, unit: 'mg' },
            { kind: 'measurement', loinc: '8480-6', value: 135, unit: 'mm[Hg]' }]);
        await expect(review).toHaveValue(/Nomeqaf Inventato/u);

        const reviewed = await review.inputValue();
        await correct(page, review, reviewed.replace('Nomeqaf', 'Nomedemov'));
        await expect(first.dialog).toHaveCount(0);
        const proposal = { version: 1, type: 'visit_note', action: 'refine', draftRevision: 0, patient: projection.patient, source: projection.source,
            revision: projection.revision, items: projection.facts.map(({ fact, reporters }) => ({ fact, reporters, routing: { disposition: 'patient_fact', section: 'findings' } })) };
        expect((await chat.call('mediflow_bozza_visita', { request, proposal })).isError).toBe(true);

        await expect(recorder.getByRole('button', { name: 'Prepara per la chat' })).toBeVisible();
        await share(page);
        const unread = await chat.ask();
        const second = await authorize(page, unread, [/10 mg/u]);
        await correct(page, review, reviewed);
        await expect(second.dialog).toHaveCount(0);
        expect((await chat.call('mediflow_leggi', { request: unread, delivery: second.delivery })).isError).toBe(true);
        await capture(info, page, '4-correzione-dopo-il-rilascio.png');

        const rows = receipts(isolatedRuntime.dataDirectory);
        expect(rows).toEqual([{ outcome: 'success', provider: 'openai', mandate: expect.any(String), proposer: expect.any(String),
            subject: expect.stringMatching(/^[a-f0-9]{32}$/u), metadata: JSON.stringify({ flags: ['desktop_chat_release', 'host:' + HOST, 'operation:recorded_visit'] }) }]);
        writeFileSync(info.outputPath('ricevute.json'), JSON.stringify(rows, null, 2));
        const audit = JSON.stringify(rows);
        for (const sentence of SENTENCES) expect(audit).not.toContain(sentence);

        const wire = chat.transcript();
        writeFileSync(info.outputPath('trascritto-stdio.txt'), wire);
        for (const secretValue of [...SENTENCES, 'Nomedemov', 'Nomexy', chart.lastName, chart.taxCode, chart.id, rows[0].subject]) {
            expect(wire).not.toContain(secretValue);
        }
        const heard = Buffer.from(service().samples().buffer).subarray(16_000, 16_064);
        const temporary = path.dirname(isolatedRuntime.dataDirectory);
        for (const file of temporaryFiles(temporary)) {
            expect(file).not.toMatch(/\.(wav|aiff?|pcm|raw|webm|ogg|m4a)$/iu);
            if (statSync(file).size < 64 * 1024 * 1024) expect(readFileSync(file).includes(heard), file).toBe(false);
        }
    } finally { await chat.close(); }
});

for (const host of [HOST, 'claude_desktop'] as const) test('file differito, ' + hosts[host] + ' riceve solo le misure scelte e il giorno relativo della visita', async ({ page, isolatedRuntime }, info) => {
    test.setTimeout(120_000);
    await startService();
    const chat = await connectChat(page, isolatedRuntime.url, isolatedRuntime.dataDirectory, host);
    try {
        const chart = await syntheticChart(page, isolatedRuntime.dataDirectory, 'Differita');
        await openSyntheticPatient(page, chart.lastName, chart.lastName, chart.id);
        await page.getByRole('link', { name: 'Registra la visita' }).click();
        const recorder = page.getByTestId('local-voice-recorder');
        await recorder.getByRole('button', { name: 'Trascrivi un file' }).click();
        const file = wavAudio(Buffer.from(twoVoices().pcm16k, 'base64'));
        await recorder.getByTestId('recorded-audio').setInputFiles(file);
        const review = recorder.getByTestId('local-voice-review');
        await expect(review).toHaveValue(/Nomeqaf Inventato/u);
        const when = recorder.getByLabel('Data e ora della visita', { exact: true });
        const prepare = recorder.getByRole('button', { name: 'Prepara per la chat' });
        await expect(prepare).toHaveCount(0);
        await when.fill('2099-12-01T10:20');
        await expect(prepare).toHaveCount(0);
        const ago = (days: number) => new Date(Date.parse(clinicalDayInRome()) - days * 86_400_000).toISOString().slice(0, 10);
        await when.fill(ago(1) + 'T09:30');
        await expect(prepare).toBeVisible();
        await page.setViewportSize({ width: 390, height: 844 });
        const sharing = await share(page);
        await expect(sharing.getByText(/codice fiscale valido/u)).toBeVisible();
        const stale = await chat.ask();
        const first = await authorize(page, stale, [/135 mm.*ieri/u], { info, host, name: 'file-telefono.png' });
        const withdrawn = page.waitForResponse(r => r.url().endsWith('/reviewed-visit') && r.request().postDataJSON().text === null);
        await when.fill(ago(3) + 'T10:20');
        await expect(first.dialog).toHaveCount(0);
        expect((await withdrawn).status()).toBe(204);
        expect((await chat.call('mediflow_leggi', { request: stale, delivery: first.delivery })).isError).toBe(true);

        await page.setViewportSize({ width: 1280, height: 720 });
        await share(page);
        const request = await chat.ask();
        const fresh = await authorize(page, request, [/135 mm.*3 giorni fa/u], {
            info, host, name: host === HOST ? 'file-anteprima.png' : 'file-anteprima-claude.png',
        });
        const read = await chat.call('mediflow_leggi', { request, delivery: fresh.delivery });
        expect(read.content[0].text).toBe(fresh.shown);
        const projection: ClinicalProjection = JSON.parse(fresh.shown);
        expect(projection.facts).toMatchObject([{ dayOffset: -3, value: { kind: 'measurement', value: 135, unit: 'mm[Hg]' } }]);
        expect(projection.coverage).toBe('partial');
        expect(read._meta['mediflow/workflow']).toEqual({
            version: 1, channel: 'desktop_chat', state: 'partial', next: 'check_source',
            hint: 'La lettura è parziale. Controlla la fonte in MediFlow.',
        });
        expect(read.content).toHaveLength(1);
        expect(read).not.toHaveProperty('structuredContent');
        const wire = chat.transcript();
        for (const secretValue of [...SENTENCES, chart.lastName, chart.taxCode, chart.id, file.name, ago(1), ago(3), '10:20', 'C09AA05']) {
            expect(wire).not.toContain(secretValue);
        }
        await expect(review).toHaveValue(/Nomeqaf Inventato/u);
        await expect(when).toHaveValue(ago(3) + 'T10:20');
        await expect(fresh.dialog.getByRole('status')).toContainText('Leggi la risposta nella chat');
        await expect(fresh.dialog).not.toContainText('Lascia aperta la scheda per ricevere la proposta');
        await expect(recorder.getByRole('link', { name: 'Rivedi la proposta' })).toHaveCount(0);
        await page.route('**/reviewed-visit', route => route.fulfill({ status: 503 }), { times: 1 });
        await recorder.getByRole('button', { name: 'Chiudi il collegamento' }).click();
        await expect(fresh.dialog).toHaveCount(0);
        await expect(recorder.getByTestId('local-voice-notice')).toContainText('Chiusura non confermata');
        const retry = recorder.getByRole('button', { name: 'Riprova a chiudere' });
        await retry.click();
        await expect(retry).toHaveCount(0);
        await expect(prepare).toBeVisible();
        await review.fill('Solo un saluto.');
        await prepare.click();
        await expect(recorder.getByRole('region', { name: 'Collega questa chat' })).toHaveCount(0);
        await expect(recorder.getByTestId('local-voice-notice')).toContainText('Nessuna misura o terapia');
        await expect(recorder.getByTestId('local-voice-take')).toBeEnabled();
    } finally { await chat.close(); }
});

test('nessuna fonte per la chat da annullamento, cambio paziente, prima visita, modello mancante o microfono negato', async ({ page, context, isolatedRuntime }, info) => {
    test.setTimeout(300_000);
    await startService();
    const pcm = twoVoices();
    await syntheticMicrophone(page, { pcm16k: pcm.pcm16k });
    const chat = await connectChat(page, isolatedRuntime.url, isolatedRuntime.dataDirectory);
    try {
        const first = await syntheticChart(page, isolatedRuntime.dataDirectory, 'Annullata');
        const second = await syntheticChart(page, isolatedRuntime.dataDirectory, 'Seconda');
        await openSyntheticPatient(page, first.lastName, first.lastName, first.id);
        await page.getByRole('link', { name: 'Registra la visita' }).click();

        const { recorder } = await record(page, pcm);
        await share(page);
        await recorder.getByRole('button', { name: 'Scarta' }).click();
        await page.getByRole('dialog', { name: 'Scartare la registrazione?' }).getByRole('button', { name: 'Scarta' }).click();
        await expect.poll(() => service().state.session).toBeNull();
        await refused(context, first.id, await chat.ask());

        await record(page, pcm);
        await share(page);
        const leave = page.getByRole('dialog', { name: 'Scartare la registrazione?' });
        await Promise.all([
            openSyntheticPatient(page, second.lastName, second.lastName, second.id),
            leave.getByRole('button', { name: 'Scarta ed esci', exact: true }).click({ timeout: 10_000 }),
        ]);
        await expect.poll(() => service().state.session).toBeNull();
        await refused(context, first.id, await chat.ask());
        await refused(context, second.id, await chat.ask());
        await capture(info, page, '5-cambio-paziente.png');

        await openUnlockedDocument(page, '/patients/new#registrazione', agentVisitPin);
        const firstVisit = await record(page, pcm);
        expect(service().state.session?.subject).toMatch(/^prima-visita:/u);
        await expect(firstVisit.recorder.getByRole('button', { name: 'Prepara per la chat' })).toHaveCount(0);
        await capture(info, page, '6-prima-visita-senza-chat.png');
        await firstVisit.recorder.getByRole('button', { name: 'Scarta' }).click();
        await page.getByRole('dialog', { name: 'Scartare la registrazione?' }).getByRole('button', { name: 'Scarta' }).click();
        await expect.poll(() => service().state.session).toBeNull();

        await startService('missing');
        await openUnlockedDocument(page, `/patients/${first.id}/modules?voce=nuova`, agentVisitPin);
        await expect(page.getByTestId('local-voice-notice')).toHaveText('Manca il modello della voce su questo Mac.');
        await expect(page.getByTestId('local-voice-recorder').getByRole('button')).toHaveCount(0);
        await refused(context, first.id, await chat.ask());

        await startService();
        const denied = await context.newPage();
        await denied.addInitScript(() => {
            navigator.mediaDevices.getUserMedia = async () => { throw new DOMException('denied', 'NotAllowedError'); };
        });
        await openUnlockedDocument(denied, `/patients/${first.id}/modules?voce=nuova`, agentVisitPin);
        await denied.getByTestId('local-voice-recorder').getByRole('button', { name: 'Ascolta la visita' }).click();
        await expect(denied.getByTestId('local-voice-notice')).toHaveText('Il browser non ha il permesso di usare il microfono.');
        expect(service().state.requests.filter(item => item.path === '/v1/sessions')).toEqual([]);
        await refused(context, first.id, await chat.ask());
        await capture(info, denied, '7-microfono-negato.png');
        await denied.close();

        expect(receipts(isolatedRuntime.dataDirectory)).toEqual([]);
        for (const sentence of SENTENCES) expect(chat.transcript()).not.toContain(sentence);
        expect(chat.transcript()).not.toMatch(/C09AA05|8480-6|"facts"/u);
    } finally { await chat.close(); }
});
