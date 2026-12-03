import './register-strip-types-loader.mjs';
import { fork } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import path from 'node:path';
import { readFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { fileURLToPath } from 'node:url';
function transportFingerprint() {
    const hash = createHash('sha256');
    for (const file of ['package-lock.json', 'scripts/desktop-chat-mcp-stdio.mjs', 'scripts/desktop-chat-child.mjs',
        'scripts/register-strip-types-loader.mjs', 'scripts/local-ui-runtime.mjs', 'lib/bounded-request-body.ts',
        'packages/aip/src/operation-rpc.ts', 'packages/aip/src/desktop-chat-channel.ts', 'packages/mcp/src/desktop-chat-ipc.ts',
        'packages/mcp/src/desktop-chat-server.ts', 'packages/mcp/src/desktop-chat-proposal-tools.ts', 'packages/mcp/src/local-ui-contract.ts', 'packages/agent-client/src/credentials.ts',
        'packages/agent-client/src/visit-client.ts']) {
        hash.update(file).update(createHash('sha256').update(readFileSync(new URL('../' + file, import.meta.url))).digest());
    }
    return hash.digest('hex');
}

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

async function main() {
    const { desktopCommand, startReceipt } = await import('../packages/aip/src/desktop-chat-channel.ts');
    const { createAipOperationRpcHostV1 } = await import('../packages/aip/src/operation-rpc.ts');
    const { localUiArgumentsSchema, LOCAL_UI_RESULT } = await import('../packages/mcp/src/local-ui-contract.ts');
    const { desktopRpc } = await import('../packages/mcp/src/desktop-chat-ipc.ts');
    const { PROPOSAL_OPERATIONS } = await import('../packages/mcp/src/desktop-chat-proposal-tools.ts');
    const { agentOrigin, agentRequest, completeAgentPairing, loadAgentVisitContext, requestAgentPairing } = await import('../packages/agent-client/src/visit-client.ts');
    const { defaultAgentCredentialDirectory, readAgentCredential, readAgentRegistration } = await import('../packages/agent-client/src/credentials.ts');
    const { createLocalUiRuntimeNavigator } = await import('./local-ui-runtime.mjs');
    const [mode, hostName, originValue, agentRef, ...extra] = process.argv.slice(2);
    const host = hostName === 'claude_desktop' ? { host: hostName, provider: 'anthropic' }
        : hostName === 'chatgpt_codex_local' ? { host: hostName, provider: 'openai' } : null;
    if (Number(process.versions.node.split('.')[0]) !== 24 || !host || extra.length) throw new Error();
    const origin = agentOrigin(originValue);
    const directory = path.join(process.env.MEDIFLOW_DESKTOP_CREDENTIALS || defaultAgentCredentialDirectory(), host.host, transportFingerprint());
    const scope = host.provider === 'openai' ? 'chat.codex' : 'chat.claude';
    if (mode === 'collega' && !agentRef) {
        const pairing = await requestAgentPairing(directory, origin, host.provider === 'openai' ? 'Codex in ChatGPT' : 'Claude Desktop',
            [scope, 'visita.apri', 'visita.nota', 'visita.chiudi', ...PROPOSAL_OPERATIONS]);
        process.stdout.write(JSON.stringify(pairing) + '\n');
        return;
    }
    if (mode !== 'stdio' || !/^[a-f0-9-]{36}$/u.test(agentRef ?? '')) throw new Error();
    const channel = randomBytes(16).toString('hex');
    const sourceRoot = fileURLToPath(new URL('../', import.meta.url));
    const lifetime = new AbortController();
    let navigate;
    async function authorize(signal) {
        if (!readAgentCredential(directory, agentRef) && !readAgentRegistration(directory, agentRef)) {
            await completeAgentPairing(directory, agentRef, signal);
        }
        const { access, modelProvider, allowsClinicalEgress, operations } = await loadAgentVisitContext(directory, agentRef, signal, origin);
        if (modelProvider !== host.provider || !allowsClinicalEgress || ![scope, ...PROPOSAL_OPERATIONS].every(operation => operations.includes(operation))) throw new Error();
        return access;
    }
    async function execute(input, signal) {
        if (input?.tool === 'catalog') {
            try { await authorize(signal); return true; }
            catch { return false; }
        }
        if (input?.tool === 'navigate') {
            const args = localUiArgumentsSchema.parse(input.args);
            navigate ??= createLocalUiRuntimeNavigator({ sourceRoot: path.resolve(sourceRoot),
                dataDir: process.env.MEDIFLOW_DATA_DIR, revision: process.env.MEDIFLOW_PLUGIN_EXPECTED_REVISION });
            await navigate(args.intent, signal);
            return LOCAL_UI_RESULT;
        }
        const command = desktopCommand.parse(input);
        const access = await authorize(signal);
        if (command.tool === 'start') return openRequestChannel(origin, access.token, { host, channel, command },
            AbortSignal.any([lifetime.signal, signal]), startReceipt);
        return agentRequest(origin, '/api/agent/v1/desktop-chat', 'Bearer ' + access.token, { host, channel, command }, signal);
    }
    const rpc = createAipOperationRpcHostV1({ operations: [{ ...desktopRpc, timeoutMs: 15000, execute }] });
    const child = fork(new URL('./desktop-chat-child.mjs', import.meta.url), [], {
        cwd: sourceRoot, env: {}, stdio: ['inherit', 'inherit', 'inherit', 'ipc'],
        execArgv: ['--disable-warning=ExperimentalWarning', '--import', new URL('./register-strip-types-loader.mjs', import.meta.url).href],
    });
    const link = rpc.attach({
        subscribe(fn) { child.on('message', fn); return () => child.off('message', fn); },
        publish(frame) { if (!child.connected) throw new Error(); child.send(frame, error => { if (error) stop(); }); },
    });
    function stop() {
        lifetime.abort();
        rpc.revoke(link);
        navigate?.close();
        if (child.connected) child.disconnect();
    }
    child.once('error', stop);
    child.once('disconnect', stop);
    child.once('exit', code => { stop(); process.exitCode = code ?? 1; });
    process.once('SIGTERM', stop);
    process.once('SIGINT', stop);
}
main().catch(() => { process.stderr.write('Collegamento a MediFlow non disponibile.\n'); process.exitCode = 1; });
