import { demoIdentifier } from '../fixtures/demo-identifiers.mjs';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import type { TestContext } from 'node:test';
import { installLoopbackIngress } from '../security/loopback-ingress.mjs';
import { readSqliteArchiveGeneration } from '../archive-generation';
import { createAgentMandateStore } from '../agent-mandate-store';
import { createAgentPairingStore } from '../agent-pairing-store';
import { issueSyntheticWebSessionContext, retireSyntheticWebSession } from '../security/web-auth-lifecycle-owner-test-fixture';
import { resolve } from '../security/web-auth-lifecycle-owner-adapter';
import { PROPOSAL_OPERATIONS } from '../../packages/aip/src/desktop-chat-channel';

export const SYNTHETIC_CLIENT = { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'synthetic', version: '1' } };

export function stdioClient(t: TestContext, command: string, args: string[], env: NodeJS.ProcessEnv) {
    const child = spawn(command, args, { env, stdio: 'pipe' });
    const output: string[] = [];
    child.stderr.on('data', data => output.push(data.toString()));
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    let sequence = 0;
    async function send(method: string, params: unknown) {
        const id = ++sequence;
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
        const result = await lines.next();
        assert.equal(result.done, false, output.join(''));
        output.push(result.value!);
        const frame = JSON.parse(result.value!);
        assert.equal(frame.id, id);
        return frame;
    }
    const exited = new Promise<void>(done => child.once('close', () => done()));
    const close = async () => { child.stdin.end(); await exited; };
    t.after(close);
    const call = async (name: string, input: unknown) => (await send('tools/call', { name, arguments: input })).result;
    const notify = () => { child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n'); };
    const open = async () => { const frame = await send('initialize', SYNTHETIC_CLIENT); notify(); return frame; };
    return { send, call, output, close, notify, open };
}

export async function desktopChatFixture(t: TestContext) {
    const root = mkdtempSync(join(tmpdir(), 'desktop chat '));
    process.env.MEDIFLOW_DATA_DIR = root;
    process.env.MEDIFLOW_E2E_DISABLE_LEGACY_COPY = '1';
    const env = { ...process.env, MEDIFLOW_DESKTOP_CREDENTIALS: join(root, 'host credentials') };
    const { openDbServer, dbServer } = await import('../db-server.ts');
    const database = openDbServer();
    const generation = readSqliteArchiveGeneration(database);
    const actor = 'synthetic-desktop-doctor', patientId = 'local-subject-sentinel', fiscalCode = demoIdentifier(1);
    database.prepare('INSERT INTO users(id,username,role,password_hash,encrypted_master_key,salt) VALUES (?,?,?,?,?,?)')
        .run(actor, actor, 'admin', 'synthetic', 'synthetic', 'synthetic');
    database.prepare('INSERT INTO patients(id,tax_code,first_name,last_name,address) VALUES (?,?,?,?,?)')
        .run(patientId, fiscalCode, 'PrivateGiven', 'PrivateFamily', 'PrivateAddress');
    for (const [id, value] of [['one', '125'], ['two', '130']]) {
        database.prepare("INSERT INTO observations(id,patient_id,code_system,code,display,unit_system,unit_code,value,observed_at,notes) VALUES (?,?,'LOINC','8480-6','PrivateLabel','UCUM','mm[Hg]',?,unixepoch(),'PrivatePhoneCall')")
            .run(id, patientId, value);
    }
    const web = issueSyntheticWebSessionContext({ id: actor, username: actor, role: 'admin' }, 'desktop-stdio');
    const session = resolve(web.session.id, web.controlId);
    assert(session.status === 'active');
    const keys = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const jwk = keys.publicKey.export({ format: 'jwk' });
    const publicKey = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x!, 'base64url'), Buffer.from(jwk.y!, 'base64url')]).toString('base64');
    const privateKey = keys.privateKey.export({ type: 'pkcs8', format: 'der' });
    installLoopbackIngress();
    const pairing = await import('../../app/api/agent/v1/pairings/route.ts');
    const context = await import('../../app/api/agent/v1/context/route.ts');
    const desktop = await import('../../app/api/agent/v1/desktop-chat/route.ts');
    const api = createServer(async (req, res) => {
        const controller = new AbortController();
        res.on('close', () => controller.abort());
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const request = new Request('http://127.0.0.1' + req.url, { signal: controller.signal, headers: req.headers as Record<string, string>,
            method: req.method, body: req.method === 'POST' ? Buffer.concat(chunks).toString() : undefined });
        const response = req.url?.startsWith('/api/agent/v1/pairings') ? await pairing[req.method === 'POST' ? 'POST' : 'GET'](request)
            : req.url === '/api/agent/v1/context' ? await context.GET(request) : await desktop.POST(request);
        res.writeHead(response.status, Object.fromEntries(response.headers)); if (response.body) {
            const reader = response.body.getReader();
            for (let next = await reader.read(); !next.done; next = await reader.read()) res.write(next.value);
        }
        res.end();
    });
    await new Promise<void>(done => api.listen(0, '127.0.0.1', done));
    const address = api.address(); assert(address && typeof address === 'object');
    const origin = 'http://127.0.0.1:' + address.port;
    t.after(() => { api.close(); retireSyntheticWebSession(web.session); dbServer.$client.close(); rmSync(root, { force: true, recursive: true }); });
    function approve(provider: 'anthropic' | 'openai', requestId: string, code: string) {
        const mandate = createAgentMandateStore(database).create({ id: randomUUID(), durationMs: 120000, provider,
            operations: [provider === 'openai' ? 'chat.codex' : 'chat.claude', 'visita.apri', 'visita.nota', 'visita.chiudi', ...PROPOSAL_OPERATIONS], allowsClinicalEgress: true, publicKey,
            wrappedPrivateKey: 'ENC:' + 'A'.repeat(16) + ':' + 'A'.repeat(64) }, actor, generation);
        createAgentPairingStore(database).approve(requestId, code, mandate.id, actor, generation);
        return mandate;
    }
    const select = () => ({ patientId, archiveGeneration: generation, selectionEpoch: 1, visitId: null });
    return { root, env, database, generation, actor, patientId, fiscalCode, session, privateKey, origin, approve, select };
}
