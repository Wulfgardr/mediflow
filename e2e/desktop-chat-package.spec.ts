import { demoIdentifier } from '../lib/fixtures/demo-identifiers.mjs';
import { expect, test } from './fixtures/isolated-runtime';
import Database from 'better-sqlite3';
import { unzipSync } from 'fflate';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { cpSync, mkdirSync, writeFileSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import path from 'node:path';
import { createSyntheticAgentMandate } from './agent-visit-utils';
import { openSyntheticPatient } from './fixtures/synthetic-sheet';

const run = promisify(execFile);
const packager = path.resolve('scripts/package-desktop-chat.mjs');
const CARD_URI = 'ui://mediflow-desktop/card-v1.html';
const HOST_PAGE = `<!doctype html><html lang="it"><head><meta charset="utf-8"><title>Host sintetico</title></head>
<body><iframe id="card" title="MediFlow" sandbox="allow-scripts" style="width:720px;height:480px;border:0"></iframe><script>
const frame = document.getElementById('card');
window.received = [];
window.deliver = (method, params) => frame.contentWindow.postMessage({ jsonrpc: '2.0', method, params }, '*');
window.addEventListener('message', async event => {
  if (event.source !== frame.contentWindow) return;
  const message = event.data;
  window.received.push(message);
  const reply = result => frame.contentWindow.postMessage({ jsonrpc: '2.0', id: message.id, result }, '*');
  if (message.method === 'ui/initialize') reply({ protocolVersion: '2026-01-26', hostInfo: { name: 'synthetic-host', version: '1' }, hostCapabilities: { serverTools: {} }, hostContext: { theme: 'light' } });
  else if (message.method === 'tools/call') reply(await window.callServerTool(message.params));
  else if (message.method === 'ui/notifications/size-changed') frame.style.height = Math.max(240, message.params.height) + 'px';
});
</script></body></html>`;

for (const recipient of ['chatgpt_codex_local', 'claude_desktop'] as const) test(recipient + ' pairs, renders the ui:// card and deposits from it; a revoked release empties the card', async ({ page, context, isolatedRuntime }, info) => {
    test.setTimeout(240000);
    const work = realpathSync(mkdtempSync(path.join(tmpdir(), 'mediflow-desktop-package-')));
    const data = realpathSync(isolatedRuntime.dataDirectory);
    const revision = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    const delivered = JSON.parse((await run(process.execPath, ['--input-type=module', '-e', `
        const { packageDesktopChat } = await import(${JSON.stringify(packager)});
        process.stdout.write(JSON.stringify(await packageDesktopChat(${JSON.stringify(path.join(work, 'delivery'))}, ${JSON.stringify(data)}, { admit: () => ${JSON.stringify(revision)} })));
    `])).stdout);
    const installed = path.join(work, 'installed');
    const claude = recipient === 'claude_desktop';
    if (claude) {
        for (const [name, bytes] of Object.entries(unzipSync(readFileSync(delivered.mcpb)))) {
            const target = path.resolve(installed, name);
            expect(target.startsWith(installed + path.sep)).toBe(true);
            mkdirSync(path.dirname(target), { recursive: true });
            writeFileSync(target, bytes, { flag: 'wx' });
        }
    } else cpSync(path.join(delivered.codexMarketplace, 'plugins/mediflow-desktop'), installed, { recursive: true });
    const roster = () => readdirSync(installed, { recursive: true }).map(String).sort();
    const shipped = roster();
    const verify = async () => JSON.parse((await run(process.execPath, [packager, 'verifica', installed])).stdout);
    expect(await verify()).toEqual({ version: delivered.version, revision, fingerprint: delivered.fingerprint });
    const manifest = JSON.parse(readFileSync(path.join(installed, claude ? 'manifest.json' : '.mcp.json'), 'utf8'));
    const server = claude ? manifest.server.mcp_config : manifest.mcpServers['mediflow-desktop'];
    const launcher = claude ? server.command : path.join(installed, server.command);
    const argv = server.args.map((arg: string) => arg.replace('${__dirname}', installed));
    expect(argv.slice(-2)).toEqual(['stdio', recipient]);
    const prefix = argv.slice(0, -2);
    const env = { ...process.env, MEDIFLOW_DESKTOP_CREDENTIALS: path.join(work, 'credentials') };

    await createSyntheticAgentMandate(page, 'pin', false, claude ? 'claude' : true);
    const mandate = page.locator('#mandato-nuovo');
    const assistants = mandate.getByRole('group', { name: 'Quale assistente usi?' });
    await expect(assistants.getByRole('button', { pressed: true })).toHaveText([claude ? 'Claude Desktop' : 'Codex in ChatGPT']);
    await expect(mandate.locator('.mf-button-primary')).toHaveText(['Crea mandato']);
    const guide = mandate.getByRole('status').filter({ hasText: 'Con l’estensione installata' });
    await expect(guide).toContainText('Prepara le chat.command', { timeout: 2400 });
    await expect(guide).toContainText('Collega ' + (claude ? 'Claude Desktop' : 'Codex in ChatGPT') + '.command');
    await expect(guide).toContainText(claude ? '.mcpb' : 'Installa in ChatGPT.command', { timeout: 2000 });
    await expect(guide).not.toContainText(claude ? 'Installa in ChatGPT.command' : '.mcpb');
    await expect(guide).toContainText('porta ' + new URL(isolatedRuntime.url).port);
    await expect(guide).toContainText('direttamente al fornitore');
    await guide.screenshot({ path: info.outputPath(claude ? 'primo-claude.png' : 'primo-chatgpt.png') });
    const code = claude ? await new Promise<string>((resolve, reject) => {
        const child = execFile(path.join(work, 'delivery', 'Collega Claude Desktop.command'), [], { env, timeout: 15_000 }, (error, stdout) => {
            const result = /Codice per Claude Desktop\s+([0-9A-F]{8})\b/u.exec(stdout);
            if (error || !result?.[1]) reject(new Error('Il pacchetto non ha mostrato il codice di abbinamento.'));
            else resolve(result[1]);
        });
        child.stdin!.end(new URL(isolatedRuntime.url).port + '\n');
    }) : JSON.parse((await run(launcher, [...prefix, 'collega', recipient, isolatedRuntime.url], { env })).stdout).code;
    await guide.getByRole('link', { name: 'Richieste di abbinamento' }).click();
    await page.getByRole('button', { name: 'Aggiorna richieste', exact: true }).click();
    await page.getByRole('button', { name: 'Approva ' + code, exact: true }).click();
    const id = await page.evaluate(async taxCode => {
        const response = await fetch('/api/patients', { method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ firstName: 'Enote', lastName: 'Sintetica', taxCode, birthDate: '1980-01-01', diagnoses: [] }) });
        if (!response.ok) throw new Error('synthetic_patient_unavailable');
        return (await response.json()).id as string;
    }, demoIdentifier(7));
    await openSyntheticPatient(page, 'Sintetica', 'Sintetica', id);
    const database = new Database(path.join(data, 'medical.db'), { readonly: true, fileMustExist: true });
    const cassettes = () => database.prepare('SELECT COUNT(*) FROM agent_cassettes').pluck().get();
    const chart = () => JSON.stringify(['entries', 'therapies', 'checkups', 'observations'].map(table => database.prepare(`SELECT * FROM ${table} WHERE patient_id=?`).all(id)));

    const launchAt = performance.now();
    const child = spawn(launcher, argv, { env });
    const metrics: Array<{ method: string; ms: number; bytes: number }> = [];
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    const exited = new Promise<void>(resolve => child.once('close', () => resolve()));
    const wire: string[] = [], stderr: string[] = [];
    child.stderr.on('data', chunk => stderr.push(String(chunk)));
    let sequence = 0;
    async function send(method: string, params: object) {
        const at = performance.now();
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: ++sequence, method, params }) + '\n');
        const reply = await lines.next();
        expect(reply.done, stderr.join('')).toBe(false);
        wire.push(reply.value!);
        const frame = JSON.parse(reply.value!);
        expect(frame.id).toBe(sequence);
        const label = 'name' in params && typeof params.name === 'string' ? params.name : method;
        metrics.push({ method: label, ms: performance.now() - (sequence === 1 ? launchAt : at), bytes: Buffer.byteLength(reply.value!) });
        return frame.result;
    }
    const call = (name: string, args: object) => send('tools/call', { name, arguments: args });
    const host = await context.newPage();
    const problems: string[] = [];
    host.on('console', message => { if (['error', 'warning'].includes(message.type())) problems.push(message.text()); });
    host.on('pageerror', error => problems.push(error.message));
    const requested: string[] = [];
    host.on('request', request => requested.push(request.url()));
    const fromCard: { name: string; arguments: Record<string, unknown> }[] = [];
    const refine = Promise.withResolvers<void>();
    await host.exposeFunction('callServerTool', async (params: { name: string; arguments: Record<string, unknown> }) => {
        fromCard.push(params);
        if (params.name === 'mediflow_bozza_visita') await refine.promise;
        return params.name === 'mediflow_apri' ? { content: [{ type: 'text', text: 'continue_in_mediflow' }] } : call(params.name, params.arguments);
    });
    await host.setContent(HOST_PAGE);
    if (claude) {
        await host.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' });
        await host.locator('#card').evaluate(node => { node.style.width = '320px'; node.style.height = '620px'; });
    }
    const card = host.frameLocator('#card');
    const heading = card.getByRole('heading', { level: 1 });
    const status = card.getByRole('status');
    const focused = () => card.locator(':focus');
    const deliver = (method: string, params: object) => host.evaluate(([name, value]) => (window as never as { deliver(method: string, params: object): void }).deliver(name as string, value as object), [method, params]);

    async function consent(request: string) {
        await page.getByRole('button', { name: 'Azioni', exact: true }).click();
        await page.getByRole('menuitem', { name: 'Collega questa chat' }).click();
        const dialog = page.getByRole('dialog', { name: 'Collega questa chat' });
        await dialog.getByLabel('Codice mostrato nella chat').fill(request);
        await dialog.getByRole('button', { name: 'Mostra anteprima' }).click();
        await dialog.getByRole('checkbox', { name: /131 mm/ }).check();
        await dialog.getByRole('button', { name: 'Mostra anteprima' }).click();
        await expect(dialog).toContainText(claude ? 'Claude Desktop' : 'Codex in ChatGPT');
        const shown = await dialog.locator('pre').textContent();
        await dialog.getByRole('button', { name: 'Autorizza questi dati' }).click();
        await expect(dialog.getByRole('status')).toContainText('codice di consegna');
        await expect(dialog.getByRole('status')).toContainText(claude ? 'Claude Desktop' : 'Codex in ChatGPT');
        return { dialog, shown: shown!, delivery: (await dialog.getByRole('status').innerText()).match(/[a-f0-9]{32}$/u)![0] };
    }

    try {
        await send('initialize', { protocolVersion: '2025-11-25', capabilities: { extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] } } },
            clientInfo: { name: 'synthetic-host', version: '1' } });
        child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
        const tools: { name: string; _meta?: { ui: { resourceUri: string } } }[] = (await send('tools/list', {})).tools;
        expect(tools.map(tool => tool.name).sort()).toEqual(['mediflow_apri', 'mediflow_bozza_visita', 'mediflow_leggi', 'mediflow_proponi', 'mediflow_richiedi']);
        expect(tools.filter(tool => tool._meta?.ui.resourceUri === CARD_URI).map(tool => tool.name)).not.toContain('mediflow_apri');
        const [resource] = (await send('resources/read', { uri: CARD_URI })).contents;
        expect(resource.mimeType).toBe('text/html;profile=mcp-app');
        expect(resource._meta.ui.csp).toEqual({ connectDomains: [], resourceDomains: [], frameDomains: [], baseUriDomains: [] });

        async function render(name: string, args: object) {
            await host.evaluate(html => {
                (window as never as { received: unknown[] }).received = [];
                (document.getElementById('card') as HTMLIFrameElement).srcdoc = html;
            }, resource.text);
            await host.waitForFunction(() => (window as never as { received: { method?: string }[] }).received.some(message => message.method === 'ui/notifications/initialized'));
            await deliver('ui/notifications/tool-input', { arguments: args });
            const result = await call(name, args);
            await deliver('ui/notifications/tool-result', result);
            await expect.poll(() => card.locator('body').evaluate(body => body.scrollWidth - body.clientWidth)).toBeLessThanOrEqual(1);
            return result;
        }
        const segments = [{ kind: 'candidate', dayOffset: 0, value: { kind: 'measurement', loinc: '8480-6', unit: 'mm[Hg]', value: 131 } }, { kind: 'phone_call' }];

        const started = await render('mediflow_richiedi', { operation: 'reviewed_visit', segments });
        const { request } = JSON.parse(started.content[0].text);
        expect(started._meta['mediflow/workflow']).toMatchObject({ channel: 'desktop_chat', state: 'awaiting_web_consent', next: 'authorize_preview' });
        await expect(heading).toHaveText('Codice per MediFlow');
        await expect(card.getByRole('textbox', { name: 'Codice', exact: true })).toHaveValue(request);
        await expect(status).toContainText('Collega questa chat');
        await expect(card.getByText(/entro un minuto/)).toBeVisible();
        expect(await card.getByRole('textbox', { name: 'Codice', exact: true }).evaluate(input => input.scrollWidth - input.clientWidth)).toBeLessThanOrEqual(1);
        await host.screenshot({ path: info.outputPath('carta-codice.png') });
        await card.getByRole('button', { name: 'Apri MediFlow', exact: true }).click();
        await expect(status).toHaveText('Continua in MediFlow.');
        expect(fromCard).toEqual([{ name: 'mediflow_apri', arguments: { intent: 'search' } }]);

        const first = await consent(request);
        const before = chart();
        const read = await render('mediflow_leggi', { request, delivery: first.delivery });
        expect(read.content[0].text).toBe(first.shown);
        await expect(heading).toHaveText('Visita rivista');
        await expect(status).toHaveText('1 fatto');
        const fact = card.getByRole('listitem');
        await expect(fact).toHaveCount(1);
        await expect(fact).toContainText('Pressione arteriosa sistolica, 131 mmHg · oggi');
        const routing = card.getByRole('combobox', { name: /Pressione arteriosa sistolica/ });
        await expect(routing).toHaveValue('findings');
        await routing.focus();
        await host.keyboard.press('Tab');
        await expect(focused()).toHaveText('Aggiorna la bozza');
        await host.keyboard.press('Tab');
        await expect(focused()).toHaveText('Deposita in Da decidere');
        await routing.selectOption('third_party');
        await expect(card.getByText('Nella nota 0 · Esclusi 1')).toBeVisible();
        expect(cassettes()).toBe(0);
        await expect(card.getByRole('button', { name: 'Deposita in Da decidere' })).toBeDisabled();
        await expect(card.getByRole('button', { name: 'Aggiorna la bozza' })).toBeDisabled();
        await routing.selectOption('assessment');
        await expect(card.getByText('Nella nota 1 · Esclusi 0')).toBeVisible();
        await host.screenshot({ path: info.outputPath('carta-fatti-giorno.png') });
        await deliver('ui/notifications/host-context-changed', { theme: 'dark' });
        await expect(card.locator('html')).toHaveAttribute('data-theme', 'grafite');
        await host.screenshot({ path: info.outputPath('carta-fatti-grafite.png') });

        await card.getByRole('button', { name: 'Aggiorna la bozza', exact: true }).click();
        await expect(routing).toBeDisabled();
        await expect(card.getByRole('button', { name: 'Deposita in Da decidere' })).toBeDisabled();
        refine.resolve();
        await expect(status).toHaveText('Bozza aggiornata.');
        await expect(card.getByText('Bozza 1', { exact: true })).toBeVisible();
        await expect(routing).toBeEnabled();
        expect(fromCard.at(-1)).toMatchObject({ name: 'mediflow_bozza_visita', arguments: { request, proposal: { action: 'refine', draftRevision: 0,
            items: [{ routing: { disposition: 'patient_fact', section: 'assessment' } }] } } });
        expect(cassettes()).toBe(0);
        await card.getByRole('button', { name: 'Deposita in Da decidere', exact: true }).click();
        await expect(heading).toHaveText('Depositata in Da decidere');
        await expect(heading).toBeFocused();
        await expect(card.getByRole('listitem')).toHaveCount(0);
        expect(cassettes()).toBe(1);
        expect(chart()).toBe(before);
        await host.screenshot({ path: info.outputPath('carta-depositata.png') });
        await first.dialog.getByRole('button', { name: 'Chiudi il collegamento' }).click();

        const again = JSON.parse((await call('mediflow_richiedi', { operation: 'reviewed_visit', segments })).content[0].text).request;
        const second = await consent(again);
        await render('mediflow_leggi', { request: again, delivery: second.delivery });
        await expect(card.getByRole('listitem')).toHaveCount(1);
        await second.dialog.getByRole('button', { name: 'Chiudi il collegamento' }).click();
        await card.getByRole('button', { name: 'Deposita in Da decidere', exact: true }).click();
        await expect(heading).toHaveText('Non disponibile');
        await expect(heading).toBeFocused();
        await expect(status).toHaveText('Operazione non disponibile. Verifica la richiesta nella scheda MediFlow.');
        await expect(card.getByRole('listitem')).toHaveCount(0);
        await expect(card.getByRole('button')).toHaveCount(0);
        expect(cassettes()).toBe(1);
        await host.screenshot({ path: info.outputPath('carta-revocata.png') });

        const third = JSON.parse((await call('mediflow_richiedi', { operation: 'reviewed_visit', segments })).content[0].text).request;
        const granted = await consent(third);
        await host.clock.install();
        await render('mediflow_leggi', { request: third, delivery: granted.delivery });
        await expect(card.getByRole('listitem')).toHaveCount(1);
        await host.clock.fastForward(5 * 60_000 + 1);
        await expect(heading).toHaveText('Vista chiusa');
        await expect(card.getByRole('listitem')).toHaveCount(0);
        await render('mediflow_leggi', { request: third, delivery: granted.delivery });
        await expect(heading).toHaveText('Non disponibile');
        await deliver('ui/notifications/tool-cancelled', { reason: 'synthetic' });
        await expect(heading).toHaveText('Richiesta annullata');

        expect(problems).toEqual([]);
        expect(requested.filter(url => !url.startsWith('about:'))).toEqual([]);
        for (const local of ['Sintetica', 'Enote', demoIdentifier(7), id, data, work]) expect(wire.join('\n')).not.toContain(local);
        expect(roster()).toEqual(shipped);
        expect(await verify()).toEqual({ version: delivered.version, revision, fingerprint: delivered.fingerprint });
        child.stdin.end();
        await exited;
        expect(stderr).toEqual([]);
        expect((await fetch(isolatedRuntime.url + '/api/auth/check')).status).toBe(200);
        expect(cassettes()).toBe(1);
        writeFileSync(info.outputPath('misure.json'), JSON.stringify(metrics));
    } finally { refine.resolve(); database.close(); child.stdin.end(); await exited; rmSync(work, { recursive: true, force: true }); }
});
