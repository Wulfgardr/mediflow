import { fork } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { createInterface } from 'node:readline';
import path from 'node:path';
import { request as httpRequest } from 'node:http';
import { desktopChannels, desktopOperations, desktopCommand, startReceipt } from '../packages/aip/src/desktop-chat-channel.ts';
import { createAipOperationRpcHostV1 } from '../packages/aip/src/operation-rpc.ts';
import { localUiArgumentsSchema, LOCAL_UI_RESULT } from '../packages/mcp/src/local-ui-contract.ts';
import { desktopRpc } from '../packages/mcp/src/desktop-chat-ipc.ts';
import { AgentClientError, agentOrigin, agentRequest, completeAgentPairing, loadAgentVisitContext, requestAgentPairing } from '../packages/agent-client/src/agent-link.ts';
import { agentPrivateDirectory, defaultAgentCredentialDirectory, readAgentCredential, readAgentRegistration } from '../packages/agent-client/src/credentials.ts';
import { createLocalUiRuntimeNavigator } from './local-ui-runtime.mjs';

const AGENT_REF = /^[a-f0-9-]{36}$/u;
const LINK = 'link.json';

function openRequestChannel(origin, token, body, signal, schema) {
    return new Promise((resolve, reject) => {
        const payload = JSON.stringify(body);
        const request = httpRequest(new URL('/api/agent/v1/desktop-chat', origin), { method: 'POST', agent: false, signal,
            headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } });
        const deadline = setTimeout(() => request.destroy(new Error()), 15_000);
        request.once('close', () => clearTimeout(deadline));
        request.once('error', reject);
        request.once('response', response => {
            if (response.statusCode !== 200 || response.headers['content-type'] !== 'application/x-ndjson') {
                request.destroy(new Error()); return;
            }
            let bytes = Buffer.alloc(0), received = false;
            response.on('data', chunk => {
                if (received || bytes.length + chunk.length > 256) { request.destroy(new Error()); return; }
                bytes = Buffer.concat([bytes, chunk]);
                if (bytes.at(-1) !== 10) return;
                try {
                    const receipt = schema.parse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)));
                    clearTimeout(deadline); received = true; resolve(receipt);
                } catch { request.destroy(new Error()); }
            });
            response.once('error', reject);
            response.once('end', () => { if (!received) reject(new Error()); });
        });
        request.end(payload);
    });
}

function replaceLink(hostDirectory, fingerprint, link) {
    const hostRoot = agentPrivateDirectory(hostDirectory), root = agentPrivateDirectory(path.join(hostRoot, fingerprint));
    for (const name of fs.readdirSync(hostRoot)) if (name !== fingerprint) fs.rmSync(path.join(hostRoot, name), { recursive: true });
    for (const name of fs.readdirSync(root)) if (name !== `pairing-${link.agentRef}.json`) fs.rmSync(path.join(root, name), { recursive: true });
    const temporary = path.join(root, `.link-${randomUUID()}.tmp`);
    fs.writeFileSync(temporary, JSON.stringify(link), { flag: 'wx', mode: 0o600 });
    fs.renameSync(temporary, path.join(root, LINK));
}

function readLink(directory) {
    let descriptor;
    try { descriptor = fs.openSync(path.join(directory, LINK), fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0)); }
    catch { return null; }
    try {
        const stat = fs.fstatSync(descriptor);
        if (!stat.isFile() || stat.nlink !== 1 || stat.size > 512
            || process.platform !== 'win32' && (stat.uid !== process.getuid() || (stat.mode & 0o7777) !== 0o600)) return null;
        const link = JSON.parse(fs.readFileSync(descriptor, 'utf8'));
        return Object.keys(link).join() === 'agentRef,origin' && AGENT_REF.test(link.agentRef) && agentOrigin(link.origin) === link.origin ? link : null;
    } catch { return null; }
    finally { fs.closeSync(descriptor); }
}

async function guidedPairing(target, hostDirectory, pair) {
    const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
    const lines = input[Symbol.asyncIterator]();
    const ask = async prompt => {
        process.stdout.write(prompt + '\n');
        return (await lines.next()).value?.trim() ?? '';
    };
    try {
        const port = await ask('Collega ' + target.label + ' a MediFlow sul Mac.\nScrivi il numero di porta mostrato in Impostazioni → Assistenti collegati. Lascia vuoto per annullare.');
        if (!port) return console.log('Annullato.');
        if (!/^[1-9][0-9]{0,4}$/u.test(port) || Number(port) > 65535) return console.log('Porta non valida. Inserisci solo il numero indicato da MediFlow.');
        if (fs.existsSync(hostDirectory) && fs.readdirSync(agentPrivateDirectory(hostDirectory)).length
            && await ask('Questo passaggio sostituisce il collegamento di ' + target.label + ' sul Mac. Scrivi SOSTITUISCI per continuare.') !== 'SOSTITUISCI') {
            return console.log('Annullato. Il collegamento precedente rimane invariato.');
        }
        const { code } = await pair(new URL('http://127.0.0.1:' + port).origin);
        console.log('Codice per ' + target.label + '   ' + code + '\nIn Impostazioni → Assistenti collegati scegli «Aggiorna richieste». Confronta app e codice prima di approvare.\nNon inserire il codice nella chat.');
    } catch (error) {
        console.error(error instanceof AgentClientError && error.code === 'AGENT_ACCESS_DENIED'
            ? 'MediFlow non ha autorizzato il collegamento. Sblocca MediFlow e controlla le autorizzazioni per gli assistenti.'
            : 'Richiesta non completata. Controlla che MediFlow sia aperto su questo Mac e verifica la porta. Poi riapri la guida.');
        process.exitCode = 1;
    } finally {
        if (process.stdin.isTTY) await ask('Premi Invio per chiudere.');
        input.close();
    }
}

export async function runDesktopChat({ argv, fingerprint, child, childExecArgv, childCwd, navigation }) {
    const [mode, hostName, ...rest] = argv;
    const target = desktopChannels.find(item => item.recipient.host === hostName);
    if (Number(process.versions.node.split('.')[0]) !== 24 || !target || !/^[a-f0-9]{64}$/u.test(fingerprint)) throw new Error();
    const host = target.recipient;
    const hostDirectory = path.join(process.env.MEDIFLOW_DESKTOP_CREDENTIALS || defaultAgentCredentialDirectory(), host.host);
    const directory = path.join(hostDirectory, fingerprint);
    const required = desktopOperations(target);
    const pair = async origin => {
        const pairing = await requestAgentPairing(directory, origin, target.label, required);
        replaceLink(hostDirectory, fingerprint, { agentRef: pairing.requestId, origin });
        return pairing;
    };
    if (mode === 'abbina' && !rest.length) return guidedPairing(target, hostDirectory, pair);
    if (mode === 'collega' && rest.length === 1) {
        process.stdout.write(JSON.stringify(await pair(agentOrigin(rest[0]))) + '\n');
        return;
    }
    if (mode === 'scollega' && !rest.length) {
        fs.rmSync(agentPrivateDirectory(hostDirectory), { recursive: true });
        process.stdout.write(JSON.stringify({ status: 'unlinked' }) + '\n');
        return;
    }
    if (mode !== 'stdio' || ![0, 2].includes(rest.length)) throw new Error();
    const link = rest.length ? { origin: agentOrigin(rest[0]), agentRef: rest[1] } : readLink(directory);
    if (link && !AGENT_REF.test(link.agentRef ?? '')) throw new Error();
    const channel = randomBytes(16).toString('hex');
    const lifetime = new AbortController();
    let navigate;
    async function authorize(signal) {
        if (!link) throw new Error();
        if (!readAgentCredential(directory, link.agentRef) && !readAgentRegistration(directory, link.agentRef)) {
            await completeAgentPairing(directory, link.agentRef, signal);
        }
        const { access, modelProvider, allowsClinicalEgress, operations } = await loadAgentVisitContext(directory, link.agentRef, signal, link.origin);
        if (modelProvider !== host.provider || !allowsClinicalEgress || !required.every(operation => operations.includes(operation))) throw new Error();
        return access;
    }
    async function execute(input, signal) {
        if (input?.tool === 'catalog') {
            try { await authorize(signal); return true; }
            catch { return false; }
        }
        if (input?.tool === 'navigate') {
            const args = localUiArgumentsSchema.parse(input.args);
            navigate ??= createLocalUiRuntimeNavigator(navigation);
            await navigate(args.intent, signal);
            return LOCAL_UI_RESULT;
        }
        const command = desktopCommand.parse(input);
        const access = await authorize(signal);
        if (command.tool === 'start') return openRequestChannel(link.origin, access.token, { host, channel, command },
            AbortSignal.any([lifetime.signal, signal]), startReceipt);
        return agentRequest(link.origin, '/api/agent/v1/desktop-chat', 'Bearer ' + access.token, { host, channel, command }, signal);
    }
    const rpc = createAipOperationRpcHostV1({ operations: [{ ...desktopRpc, timeoutMs: 15000, execute }] });
    const server = fork(child, [], { cwd: childCwd, env: {}, stdio: ['inherit', 'inherit', 'inherit', 'ipc'], execArgv: childExecArgv });
    const attached = rpc.attach({
        subscribe(fn) { server.on('message', fn); return () => server.off('message', fn); },
        publish(frame) { if (!server.connected) throw new Error(); server.send(frame, error => { if (error) stop(); }); },
    });
    function stop() {
        lifetime.abort();
        rpc.revoke(attached);
        navigate?.close();
        if (server.connected) server.disconnect();
    }
    server.once('error', stop);
    server.once('disconnect', stop);
    server.once('exit', code => { stop(); process.exitCode = code ?? 1; });
    process.once('SIGTERM', stop);
    process.once('SIGINT', stop);
}
