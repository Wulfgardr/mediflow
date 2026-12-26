import { demoIdentifier } from '../../../lib/fixtures/demo-identifiers.mjs';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { AgentMandateDenied } from '../../../lib/agent-mandate-store';
import { AgentCassetteDenied } from '../../../lib/agent-cassette-store';
import { MANDATE_MAX_DURATION_MS, type AgentOperation } from '../../../lib/agent-mandate-contract';
import { agentCassetteFixture } from '../../../lib/test-fixtures/agent-cassette';
import { saveAgentCredential, saveAgentRegistration } from './credentials';

export const cf = demoIdentifier(1), sentinel = 'SYNTHETIC_CLI_VISIT_ONLY_6742';
export async function fixture(model: 'local' | 'openai' = 'local', scopes?: AgentOperation[]) {
    const f = await agentCassetteFixture(scopes, model), root = fs.mkdtempSync(path.join(os.tmpdir(), 'mediflow-agent-command-'));
    const files = path.join(root, 'input'), credentials = path.join(root, 'private'); fs.mkdirSync(files); fs.mkdirSync(credentials, { mode: 0o700 });
    const pdf = Buffer.from('%PDF-1.4\nCodice fiscale paziente: ' + cf + '\n' + sentinel);
    fs.writeFileSync(path.join(files, 'nota-visita.pdf'), pdf);
    const extraction = { schema: 'mediflow.dossier_prepared_extraction.v1', preparedAt: '2026-11-17T08:00:00Z', preparedBy: 'Synthetic fixture', sources: [{
        sha256: createHash('sha256').update(pdf).digest('hex'), fileName: 'nota-visita.pdf', patient: { taxCode: cf }, documentDate: '2026-11-17', documentType: 'visita_specialistica',
        facts: [{ kind: 'document_entry', values: { text: sentinel, date: '2026-11-17' }, quote: 'Passo sintetico della nota' },
            { kind: 'therapy', values: { drugName: 'Principio inventato', dosage: '5 mg sintetici', status: 'active' }, quote: 'Principio inventato 5 mg sintetici' },
            { kind: 'diagnosis', values: { description: 'Condizione inventata' }, quote: 'Condizione inventata per prova' },
            { kind: 'service_prescription', values: { serviceName: 'Prestazione inventata' }, quote: 'Prestazione inventata per prova' },
            { kind: 'exemption', values: { code: 'ZZ01' }, quote: 'Codice sintetico ZZ01' }], coverage: { complete: false, unreadablePages: [], pages: 1, note: 'Solo fixture' } }] };
    const transcription = path.join(files, 'trascrizione.txt'); fs.writeFileSync(transcription, 'Trascrizione sintetica della visita ' + sentinel);
    const file = path.join(files, 'estrazione-preparata.json'); fs.writeFileSync(file, JSON.stringify(extraction));
    const bodies: string[] = [], events: string[] = [];
    let closingOverride: Record<string, unknown> = {}, openingOverride: Record<string, unknown> = {};
    let confirmation: Record<string, unknown> = {};
    let afterNote: (() => void | Promise<void>) | undefined;
    let afterContext: (() => void) | undefined;
    let droppedOperation: string | undefined, identityTypes: unknown = ['cf', 'none'];
    let denied = false, operations = f.principal.operations, pulls = 0, contexts = 0, token = f.token;
    const longToken = 'mfr_' + 'X'.repeat(43), confirmationRef = randomUUID();
    async function serve(request: http.IncomingMessage, response: http.ServerResponse) {
        if (request.url?.startsWith('/api/agent/v1/pairings')) {
            try {
                if (request.method === 'POST') {
                    const chunks: Buffer[] = []; for await (const chunk of request) chunks.push(chunk);
                    const body = JSON.parse(Buffer.concat(chunks).toString());
                    const result = f.pairings.request(body.name, body.operations);
                    response.writeHead(201, { 'Content-Type': 'application/json' }).end(JSON.stringify({ receipt: result.request, pairingCredential: { claim: result.claim } }));
                } else {
                    const id = new URL(request.url, 'http://127.0.0.1').searchParams.get('requestId') ?? '';
                    const claim = request.headers.authorization?.slice('Pairing '.length) ?? '';
                    const result = f.pairings.poll(id, claim);
                    response.writeHead(result.receipt.status === 'pending' ? 202 : 200, { 'Content-Type': 'application/json' }).end(JSON.stringify(result));
                }
            } catch (error) {
                if (!(error instanceof AgentMandateDenied)) throw error;
                response.writeHead(401, { 'Content-Type': 'application/json' }).end('{}');
            }
            return;
        }
        if (request.url === '/api/agent/v1/mandate' && request.headers.authorization === 'Bearer ' + longToken) {
            pulls++;
            const issuedAt = Date.now();
            response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
                receipt: { agentRef: f.principal.agentRef, mandateRef: f.mandate.id, issuedAt, expiresAt: issuedAt + MANDATE_MAX_DURATION_MS },
                credential: { token },
            }));
            return;
        }
        if (request.headers.authorization !== 'Bearer ' + token) { response.writeHead(401, { 'Content-Type': 'application/json' }).end(JSON.stringify({ secret: token })); return; }
        if (request.url === '/api/agent/v1/confirmation' && request.method === 'POST') {
            const chunks: Buffer[] = [];
            for await (const chunk of request) chunks.push(chunk);
            const body = JSON.parse(Buffer.concat(chunks).toString());
            const row = f.rows().find(item => item.id === body.visitId);
            response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
                reference: confirmationRef, status: row?.status === 'closed' ? 'waiting' : 'not_applied', ignored: sentinel,
            }));
            return;
        }
        if (request.url === '/api/agent/v1/confirmation?reference=' + confirmationRef && request.method === 'GET') {
            response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ reference: confirmationRef, status: 'waiting', ...confirmation }));
            return;
        }
        if (request.url === '/api/agent/v1/context') {
            contexts++;
            const context = JSON.stringify({ ...f.principal, operations, identityTypes, actorRef: undefined, wrappedPrivateKey: undefined });
            afterContext?.(); afterContext = undefined;
            response.writeHead(200, { 'Content-Type': 'application/json' }).end(context); return;
        }
        const chunks: Buffer[] = []; for await (const chunk of request) chunks.push(chunk);
        const raw = Buffer.concat(chunks).toString(); bodies.push(raw);
        const body = JSON.parse(raw); events.push(body.operation);
        if (denied) { response.writeHead(403, { 'Content-Type': 'application/json' }).end(JSON.stringify({ secret: f.token, text: sentinel })); return; }
        try {
            const receipt = f.run(() => body.operation === 'visita.apri' ? f.store.open(f.principal, body.visitId, body.anchor, body.replaces)
                : body.operation === 'visita.chiudi' ? f.store.close(f.principal, body.visitId, body.expectedRevision)
                    : f.store.add(f.principal, body.visitId, body.expectedRevision, body.item));
            if (body.operation === 'visita.nota') await afterNote?.();
            if (droppedOperation && body.operation === droppedOperation) { droppedOperation = undefined; response.destroy(); return; }
            const sent = body.operation === 'visita.chiudi' ? { ...receipt, ...closingOverride }
                : body.operation === 'visita.apri' ? { ...receipt, ...openingOverride } : receipt;
            response.writeHead(201, { 'Content-Type': 'application/json' }).end(JSON.stringify({ receipt: sent }));
        } catch (error) { response.writeHead(error instanceof AgentCassetteDenied ? error.status : 409, { 'Content-Type': 'application/json' }).end('{}'); }
    }
    const server = http.createServer((request, response) => {
        void serve(request, response).catch(error => response.destroy(error));
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const endpoint = server.address();
    if (!endpoint || typeof endpoint === 'string') throw new Error('Missing local server port');
    const origin = 'http://127.0.0.1:' + endpoint.port;
    saveAgentCredential(credentials, { agentRef: f.principal.agentRef, mandateRef: f.mandate.id, token: f.token, expiresAt: f.mandate.expiresAt, origin });
    return { ...f, longToken, confirmationRef, identities: (value: unknown) => { identityTypes = value; }, onConfirmation: (value: Record<string, unknown>) => { confirmation = value; },
        onOpen: (change: Record<string, unknown>) => { openingOverride = change; },
        onClose: (change: Record<string, unknown>) => { closingOverride = change; }, pulls: () => pulls, contexts: () => contexts,
        afterContext: (action: () => void) => { afterContext = action; }, rotate: (next: string) => { token = next; },
        installRegistration: () => saveAgentRegistration(credentials, { agentRef: f.principal.agentRef, origin, token: longToken }),
        root, files, credentials, file, transcription, extraction, bodies, events, origin, afterNote: (action: () => void | Promise<void>) => { afterNote = action; }, drop: (operation = 'visita.nota') => { droppedOperation = operation; }, deny: () => { denied = true; }, allow: () => { denied = false; }, scope: (allowed: AgentOperation[] = ['visita.apri', 'visita.nota', 'visita.chiudi']) => { operations = allowed; },
        async cleanup() { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); f.database.close(); fs.rmSync(root, { recursive: true, force: true }); } };
}

export async function syntheticPdf(directory: string, name: string, lines: string[]) {
    const document = await PDFDocument.create();
    const font = await document.embedFont(StandardFonts.Helvetica);
    const page = document.addPage();
    lines.forEach((text, index) => page.drawText(text, { x: 50, y: 780 - 22 * index, font, size: 11 }));
    fs.writeFileSync(path.join(directory, name), await document.save());
}

export async function ambulatorioFixture(environment: Partial<NodeJS.ProcessEnv> = {}) {
    const f = await fixture('openai');
    const home = path.join(f.root, 'ambulatorio');
    const files = path.join(f.root, 'downloads');
    fs.mkdirSync(files);
    const env = { ...process.env, ...environment, HOME: f.root, MEDIFLOW_AMBULATORIO_HOME: home };
    const setup = spawnSync(process.execPath, ['plugins/mediflow-ambulatorio/start.mjs', 'configura', f.origin, files], { env, encoding: 'utf8' });
    if (setup.status !== 0) throw new Error('Ambulatorio configura failed: ' + setup.stderr);
    const configFile = path.join(home, 'config.json');
    const moved = path.join(f.root, 'checkout-cambiato');
    fs.mkdirSync(moved);
    fs.writeFileSync(configFile, JSON.stringify({ ...JSON.parse(fs.readFileSync(configFile, 'utf8')), repository: moved }));
    const credentials = path.join(home, 'credenziali');
    saveAgentCredential(credentials, {
        agentRef: f.principal.agentRef, mandateRef: f.mandate.id, token: f.token, expiresAt: f.mandate.expiresAt, origin: f.origin,
    });
    const { args: serverArgs } = JSON.parse(fs.readFileSync('plugins/mediflow-ambulatorio/.mcp.json', 'utf8')).mcpServers['mediflow-visit-agent'];
    let lastStep: { state: string; next: string; channel: string; hint: string } | undefined;
    let lastHint: string | undefined;
    const launch = () => {
        const child = spawn(process.execPath, serverArgs, { cwd: moved, env });
        const closed = new Promise<void>(resolve => child.once('close', () => resolve()));
        const replies = createInterface(child.stdout)[Symbol.asyncIterator]();
        let sequence = 0;
        const send = async (name: string, args: Record<string, unknown>) => {
            const id = ++sequence;
            child.stdin.write(JSON.stringify({
                jsonrpc: '2.0', id, method: 'tools/call',
                params: {
                    name, arguments: args,
                    _meta: {
                        'io.modelcontextprotocol/protocolVersion': '2026-07-28',
                        'io.modelcontextprotocol/clientCapabilities': {},
                        'io.modelcontextprotocol/clientInfo': { name: 'synthetic-visit-documents-test', version: '1' },
                    },
                },
            }) + '\n');
            const reply = await replies.next();
            if (reply.done) throw new Error(`Ambulatorio closed before replying to ${name}`);
            const response = JSON.parse(reply.value);
            if (response.id !== id || !response.result) throw new Error('Unexpected MCP reply for ' + name);
            lastStep = response.result._meta?.['mediflow/workflow'];
            lastHint = response.result.content?.[1]?.text;
            return response.result.isError
                ? JSON.parse(response.result.content[0].text)
                : response.result.structuredContent;
        };
        const stop = async () => {
            child.stdin.end();
            if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
            await closed;
        };
        return { send, stop, pid: child.pid };
    };
    let session = launch();
    const deadline = setTimeout(() => { void session.stop(); }, 60000);
    return {
        ...f, files, home, credentials,
        pid: () => session.pid, step: () => lastStep, hint: () => lastHint,
        send: (name: string, args: Record<string, unknown>) => session.send(name, args),
        async restart() {
            await session.stop();
            session = launch();
        },
        async dispose() {
            clearTimeout(deadline);
            await session.stop();
            await f.cleanup();
        },
    };
}
