import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { access, readFile } from 'node:fs/promises';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
    AIP_BOOTSTRAP_BIND_MAX_FRAME_BYTES_V1,
    AIP_BOOTSTRAP_BIND_SCHEMA_V1,
    AIP_OPERATION_RPC_LATE_BIND_ENV_V1,
} from '../packages/aip/src/child-ipc-contract.ts';
import {
    AIP_OPERATION_RPC_ENV_KEY_V1,
    createAipAuthenticatedOperationRpcChildEnvironmentV1,
    createAipOperationRpcChildEnvironmentV1,
    createAipOperationRpcHostV1,
} from '../packages/aip/src/operation-rpc.ts';

const SERVER = fileURLToPath(new URL('./intelligent-host-mcp-stdio.mjs', import.meta.url));

function asFileImportUrl(value) {
    return value.startsWith('file:') ? new URL(value).href : pathToFileURL(value).href;
}

const STRIP_TYPES_LOADER = asFileImportUrl(process.env.MEDIFLOW_TEST_STRIP_TYPES_LOADER
    ?? fileURLToPath(new URL('./register-strip-types-loader.mjs', import.meta.url)));
const TEST_MODULE_ENV = process.env.MEDIFLOW_TEST_NODE_PATH
    ? { NODE_PATH: process.env.MEDIFLOW_TEST_NODE_PATH } : {};
const MODERN_VERSION = '2026-07-28';
const TEST_SERVICE_ENTRY_TIMEOUT_MS = 4_000;
const TEST_LONGEST_HOST_BUDGET_MS = 1_500;
const TEST_RESPONSE_OBSERVATION_TIMEOUT_MS = TEST_SERVICE_ENTRY_TIMEOUT_MS + TEST_LONGEST_HOST_BUDGET_MS + 1_000;
const META = Object.freeze({
    'io.modelcontextprotocol/protocolVersion': MODERN_VERSION,
    'io.modelcontextprotocol/clientCapabilities': {},
    'io.modelcontextprotocol/clientInfo': { name: 'mediflow-mcp-contract-test', version: '1.0.0' },
});

test('uses a file URL for the nested strip-types loader', () => {
    const loaderPath = fileURLToPath(new URL('./register-strip-types-loader.mjs', import.meta.url));
    const loaderUrl = pathToFileURL(loaderPath).href;
    assert.equal(asFileImportUrl(loaderPath), loaderUrl);
    assert.equal(asFileImportUrl(loaderUrl), loaderUrl);
    assert.equal(new URL(STRIP_TYPES_LOADER).protocol, 'file:');
});

test('keeps response observation beyond startup and the longest host budget', () => {
    assert.ok(TEST_RESPONSE_OBSERVATION_TIMEOUT_MS
        > TEST_SERVICE_ENTRY_TIMEOUT_MS + TEST_LONGEST_HOST_BUDGET_MS);
});

function withTimeout(promise, label) {
    return Promise.race([
        promise,
        new Promise((_, reject) => {
            const timer = setTimeout(() => reject(new Error(`Timed out: ${label}`)), TEST_RESPONSE_OBSERVATION_TIMEOUT_MS);
            timer.unref();
        }),
    ]);
}

async function waitFor(predicate, label) {
    const deadline = Date.now() + TEST_SERVICE_ENTRY_TIMEOUT_MS;
    while (Date.now() < deadline) {
        if (predicate()) return;
        await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error(`Timed out: ${label}`);
}

function startServer(bound = false, options = {}) {
    const late = bound === 'late';
    const authenticated = bound === 'authenticated';
    const environment = bound === true ? createAipOperationRpcChildEnvironmentV1(`aipb_${'1'.repeat(32)}`)
        : authenticated ? createAipAuthenticatedOperationRpcChildEnvironmentV1(`aipb_${'1'.repeat(32)}`)
        : late ? { [AIP_OPERATION_RPC_ENV_KEY_V1]: AIP_OPERATION_RPC_LATE_BIND_ENV_V1 } : {};
    const child = spawn(process.execPath, ['--experimental-strip-types', '--import', STRIP_TYPES_LOADER, SERVER], {
        env: { ...environment, ...TEST_MODULE_ENV },
        stdio: bound ? ['pipe', 'pipe', 'pipe', 'ipc'] : ['pipe', 'pipe', 'pipe'],
    });
    const attachHost = () => {
        const host = createAipOperationRpcHostV1({ operations: [{
            operationId: 'mediflow.terminology.search.v1', capabilityId: 'mediflow.terminology.search.v1',
            serviceRef: options.terminologyServiceRef ?? 'AipTerminologySearchServiceV1',
            maximumStage: 'read_only', timeoutMs: options.timeoutMs ?? 250,
            execute: options.terminology ?? (async () => ({ status: 'synthetic' })),
        }, {
            operationId: 'mediflow.patient.open_loops.read.v1',
            capabilityId: 'mediflow.patient.open_loops.read.v1', serviceRef: 'PatientOpenLoopsReadServiceV1',
            maximumStage: 'read_only', timeoutMs: options.timeoutMs ?? 250,
            execute: options.openLoops ?? (async () => ({ status: 'synthetic' })),
        }, {
            operationId: 'mediflow.patient.open_loops.follow_up.propose.v1',
            capabilityId: 'mediflow.patient.open_loops.follow_up.propose.v1',
            serviceRef: options.proposalServiceRef ?? 'PatientOpenLoopsFollowUpProposalServiceV1',
            maximumStage: 'proposal_only', timeoutMs: options.timeoutMs ?? 250,
            execute: options.proposal ?? (async () => ({ status: 'synthetic' })),
        }, {
            operationId: 'mediflow.semantic_query_plan.execute.v1',
            capabilityId: 'mediflow.semantic_query_plan.execute.v1',
            serviceRef: options.semanticServiceRef ?? 'SemanticQueryOperationServiceV1',
            maximumStage: 'read_only', timeoutMs: options.timeoutMs ?? 250,
            execute: options.semantic ?? (async () => ({ status: 'synthetic' })),
        }, ...(options.profile ? [{
            operationId: 'patient-profile.read.v1', capabilityId: 'patient-profile.read.v1',
            serviceRef: 'PatientProfileQueryHostPortV1', maximumStage: 'read_only', timeoutMs: 250,
            execute: options.profile,
        }] : [])] });
        host.attach({
            subscribe: (listener) => { child.on('message', listener); return () => child.off('message', listener); },
            publish: (frame) => { child.send(frame); },
        });
        return host;
    };
    if (bound === true) attachHost();
    let bootstrapRequests = 0;
    const bootstrapRefs = [];
    if (late || authenticated) {
        const onBootstrap = (frame) => {
            let decoded;
            try { decoded = typeof frame === 'string' ? JSON.parse(frame) : null; } catch { return; }
            if (decoded?.schemaVersion !== 'mediflow.aip.bootstrap.v1' || decoded.operation !== 'bootstrap') return;
            bootstrapRequests += 1;
            bootstrapRefs.push(decoded.bootstrapRef);
            child.off('message', onBootstrap);
            attachHost();
            child.send(JSON.stringify({
                schemaVersion: 'mediflow.aip.bootstrap.result.v1', outcome: 'connected',
            }));
        };
        child.on('message', onBootstrap);
    }
    const pending = new Map();
    const protocolMessages = [];
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
        stdout += chunk;
        for (;;) {
            const newline = stdout.indexOf('\n');
            if (newline < 0) break;
            const line = stdout.slice(0, newline); stdout = stdout.slice(newline + 1);
            if (!line) continue;
            const message = JSON.parse(line); protocolMessages.push(message);
            if ('id' in message && pending.has(message.id)) {
                const resolve = pending.get(message.id); pending.delete(message.id); resolve(message);
            }
        }
    });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    let nextId = 1;
    const begin = (method, params = {}, modern = true) => {
        const id = nextId++;
        const message = { jsonrpc: '2.0', id, method, params: modern ? { ...params, _meta: META } : params };
        const response = new Promise((resolve) => pending.set(id, resolve));
        child.stdin.write(`${JSON.stringify(message)}\n`);
        return { id, response: withTimeout(response, method) };
    };
    const send = (method, params = {}, modern = true) => begin(method, params, modern).response;
    const notify = (method, params = {}) => child.stdin.write(`${JSON.stringify({
        jsonrpc: '2.0', method, params: { ...params, _meta: META },
    })}\n`);
    const stop = async () => {
        if (child.exitCode === null && !child.killed) child.stdin.end();
        await withTimeout(new Promise((resolve) => child.once('exit', resolve)), 'server exit');
    };
    const bind = (bootstrapRef = `aipb_${'1'.repeat(32)}`, extra = {}) => child.send(JSON.stringify({
        schemaVersion: AIP_BOOTSTRAP_BIND_SCHEMA_V1, operation: 'bind', bootstrapRef, ...extra,
    }));
    return { begin, bind, bootstrapRefs: () => [...bootstrapRefs], bootstrapRequests: () => bootstrapRequests, child, notify,
        protocolMessages, send, stop, stderr: () => stderr };
}

const terminologyOutput = Object.freeze({
    schemaVersion: 'mediflow.terminology.search.output.v1', operationId: 'mediflow.terminology.search.v1',
    capabilityId: 'mediflow.terminology.search.v1', applicationServiceRef: 'AipTerminologySearchServiceV1',
    outcome: 'read', items: [{ system: 'LOINC', code: 'synthetic-code', display: 'Synthetic display', version: null }],
    receipt: { schemaVersion: 'mediflow.terminology.search.receipt.v1', receiptRef: 'aiptr_synthetic_0001',
        operationId: 'mediflow.terminology.search.v1', capabilityId: 'mediflow.terminology.search.v1',
        outcome: 'read', system: 'LOINC', resultCount: 1, catalogSource: 'local-pilot-catalog', egress: 'none',
        writesPerformed: 0, fabricDependency: 'none', timestamp: 1_000 },
});
const openLoopsOutput = Object.freeze({
    schemaVersion: 'mediflow.patient.open_loops.read.result.v1',
    operationId: 'mediflow.patient.open_loops.read.v1', capabilityId: 'mediflow.patient.open_loops.read.v1',
    outcome: 'read', items: [{ loopRef: `aipl_${'1'.repeat(64)}`, kind: 'results_pending',
        temporalState: 'open', openedAt: 900, dueAt: 1_100, revision: 1 }], truncated: false, snapshotRevision: 7,
    receipt: { schemaVersion: 'mediflow.patient.open_loops.read.receipt.v1', receiptRef: `aipr_${'2'.repeat(64)}`,
        operationId: 'mediflow.patient.open_loops.read.v1', capabilityId: 'mediflow.patient.open_loops.read.v1',
        outcome: 'read', ownerRefHash: `sha256:${'3'.repeat(64)}`, leaseRefHash: `sha256:${'4'.repeat(64)}`,
        receiptRefHash: `sha256:${'5'.repeat(64)}`, generation: 1, revocationGeneration: 0, selectionEpoch: 2,
        snapshotRevision: 7, itemCount: 1, truncated: false, timestamp: 1_000 },
});
const proposalOutput = Object.freeze({
    schemaVersion: 'mediflow.patient.open_loops.follow_up.proposal.v1',
    operationId: 'mediflow.patient.open_loops.follow_up.propose.v1',
    capabilityId: 'mediflow.patient.open_loops.follow_up.propose.v1',
    applicationServiceRef: 'PatientOpenLoopsFollowUpProposalServiceV1', outcome: 'proposed',
    maximumStage: 'proposal_only', reviewRequired: true, writesPerformed: 0, apply: 'none',
    proposalRef: `aipfp_${'6'.repeat(64)}`, basedOnSnapshotRevision: 7,
    items: [{ loopRef: `aipl_${'1'.repeat(64)}`, action: 'review_result' }],
    receipt: { schemaVersion: 'mediflow.patient.open_loops.follow_up.proposal.receipt.v1',
        receiptRef: `aipfr_${'7'.repeat(64)}`,
        operationId: 'mediflow.patient.open_loops.follow_up.propose.v1',
        capabilityId: 'mediflow.patient.open_loops.follow_up.propose.v1',
        applicationServiceRef: 'PatientOpenLoopsFollowUpProposalServiceV1', outcome: 'proposed',
        proposalRefHash: `sha256:${'8'.repeat(64)}`, receiptRefHash: `sha256:${'9'.repeat(64)}`,
        sourceReceiptRefHash: `sha256:${'a'.repeat(64)}`, basedOnSnapshotRevision: 7,
        itemCount: 1, truncated: false, maximumStage: 'proposal_only', reviewRequired: true,
        writesPerformed: 0, apply: 'none', egress: 'none', timestamp: 1_001 },
});
const semanticArguments = Object.freeze({
    budget: { maxSteps: 2, maxDurationMs: 250, maxOutputBytes: 32_768 },
    explanation: 'Search local terminology and read selected open loops.',
    steps: [{ stepRef: 'step_terminology', operationId: 'mediflow.terminology.search.v1',
        input: { system: 'LOINC', query: '  synthetic   query ', limit: 3 } },
    { stepRef: 'step_open_loops', operationId: 'mediflow.patient.open_loops.read.v1', input: {} }],
});
const semanticInput = Object.freeze({
    schemaVersion: 'mediflow.semantic-query-operation.input.v1',
    operationId: 'mediflow.semantic_query_plan.execute.v1', budget: semanticArguments.budget,
    explanation: semanticArguments.explanation,
    steps: [{ stepRef: 'step_terminology', operationId: 'mediflow.terminology.search.v1',
        input: { schemaVersion: 'mediflow.terminology.search.input.v1',
            operationId: 'mediflow.terminology.search.v1', system: 'LOINC', query: 'synthetic query', limit: 3 } },
    { stepRef: 'step_open_loops', operationId: 'mediflow.patient.open_loops.read.v1',
        input: { schemaVersion: 'mediflow.patient.open_loops.read.input.v1',
            operationId: 'mediflow.patient.open_loops.read.v1' } }],
});
const semanticOutput = Object.freeze({
    schemaVersion: 'mediflow.semantic-query-execution.result.v1', outcome: 'read_completed',
    steps: [{ stepRef: 'step_terminology', operationId: 'mediflow.terminology.search.v1',
        output: terminologyOutput },
    { stepRef: 'step_open_loops', operationId: 'mediflow.patient.open_loops.read.v1', output: openLoopsOutput }],
    receipt: { schemaVersion: 'mediflow.headless.receipt.v1', requestRef: `sqrq_${'b'.repeat(64)}`,
        actionRef: `sqra_${'c'.repeat(64)}`, capabilityId: 'mediflow.semantic_query_plan.execute.v1',
        outcome: 'orchestration', policyDecision: 'allowed',
        revisionBinding: { generation: 1, revocationGeneration: 0, selectionEpoch: 2 },
        operationCount: 2, durationMs: 4, createdAt: 1_002, writesPerformed: 0, applyPolicy: 'none' },
});

test('registers the static surface before a one-shot inherited-IPC late binding', async (context) => {
    const server = startServer('late');
    context.after(() => { if (server.child.exitCode === null) server.child.kill(); });
    await server.send('server/discover');
    const beforeList = await server.send('tools/list');
    assert.deepEqual(beforeList.result.tools.map((tool) => tool.name), [
        'mediflow.system.headless_status.v1', 'mediflow.system.capabilities.v1',
        'mediflow.terminology.search.v1', 'mediflow.patient.open_loops.read.v1',
        'mediflow.patient.open_loops.follow_up.propose.v1', 'mediflow.semantic_query_plan.execute.v1',
        'mediflow.patient.checkup.status.transition.v1', 'patient-profile.read.v1',
    ]);
    const unboundCalls = [
        ['patient-profile.read.v1', { kind: 'open', contractVersion: 1, projection: 'notes', expectedSelectionEpoch: 2 }],
        ['mediflow.system.headless_status.v1', {}],
        ['mediflow.system.capabilities.v1', {}],
        ['mediflow.terminology.search.v1', { system: 'LOINC', query: 'synthetic', limit: 1 }],
        ['mediflow.patient.open_loops.read.v1', {}],
        ['mediflow.patient.open_loops.follow_up.propose.v1', {}],
        ['mediflow.semantic_query_plan.execute.v1', semanticArguments],
        ['mediflow.patient.checkup.status.transition.v1', {
            checkupRef: `hcsr_${'1'.repeat(64)}`, targetStatus: 'completed', expectedRevision: 1,
        }],
    ];
    for (const [name, argumentsValue] of unboundCalls) {
        const beforeCall = await server.send('tools/call', { name, arguments: argumentsValue });
        assert.equal(beforeCall.result.isError, true);
        assert.equal(beforeCall.result.content[0].text, 'MediFlow operation denied: host_unbound.');
    }
    server.bind();
    await waitFor(() => server.bootstrapRequests() === 1, 'late bootstrap request');
    await new Promise((resolve) => setTimeout(resolve, 20));
    const afterCall = await server.send('tools/call', {
        name: 'mediflow.system.capabilities.v1', arguments: {},
    });
    assert.equal(afterCall.result.structuredContent.operations.length, 4);
    assert.equal(server.bootstrapRequests(), 1);
    assert.deepEqual(server.bootstrapRefs(), [`aipb_${'1'.repeat(32)}`]);
    await server.stop();
    assert.equal(server.stderr(), '');
});

test('preserves the pre-bound authenticated bootstrap path', async (context) => {
    const server = startServer('authenticated');
    context.after(() => { if (server.child.exitCode === null) server.child.kill(); });
    await waitFor(() => server.bootstrapRequests() === 1, 'pre-bound authenticated bootstrap');
    const capabilities = await server.send('tools/call', {
        name: 'mediflow.system.capabilities.v1', arguments: {},
    });
    assert.equal(capabilities.result.structuredContent.operations.length, 4);
    assert.deepEqual(server.bootstrapRefs(), [`aipb_${'1'.repeat(32)}`]);
    await server.stop();
    assert.equal(server.stderr(), '');
});

test('fails closed on malformed, non-string and oversized late-bind frames', async (context) => {
    const frames = [
        JSON.stringify({ schemaVersion: AIP_BOOTSTRAP_BIND_SCHEMA_V1, operation: 'bind',
            bootstrapRef: `aipb_${'1'.repeat(32)}`, extra: 'forbidden' }),
        { schemaVersion: AIP_BOOTSTRAP_BIND_SCHEMA_V1, operation: 'bind',
            bootstrapRef: `aipb_${'1'.repeat(32)}` },
        'x'.repeat(AIP_BOOTSTRAP_BIND_MAX_FRAME_BYTES_V1 + 1),
    ];
    for (const frame of frames) {
        const server = startServer('late');
        context.after(() => { if (server.child.exitCode === null) server.child.kill(); });
        await server.send('server/discover');
        const disconnected = new Promise((resolve) => server.child.once('disconnect', resolve));
        server.child.send(frame);
        await withTimeout(disconnected, 'late-bind fail-closed disconnect');
        const denied = await server.send('tools/call', {
            name: 'mediflow.system.headless_status.v1', arguments: {},
        });
        assert.equal(denied.result.content[0].text, 'MediFlow operation denied: host_unbound.');
        assert.equal(server.bootstrapRequests(), 0);
        await server.stop();
        assert.equal(server.stderr(), '');
    }
});

test('accepts exactly one late binding and terminally rejects replay or a second reference', async (context) => {
    for (const secondRef of [`aipb_${'1'.repeat(32)}`, `aipb_${'2'.repeat(32)}`]) {
        const server = startServer('late');
        context.after(() => { if (server.child.exitCode === null) server.child.kill(); });
        await server.send('server/discover');
        server.bind();
        await waitFor(() => server.bootstrapRequests() === 1, 'first late bootstrap request');
        await new Promise((resolve) => setTimeout(resolve, 20));
        const bound = await server.send('tools/call', {
            name: 'mediflow.system.capabilities.v1', arguments: {},
        });
        assert.equal(bound.result.structuredContent.operations.length, 4);
        const disconnected = new Promise((resolve) => server.child.once('disconnect', resolve));
        server.bind(secondRef);
        await withTimeout(disconnected, 'second late-bind disconnect');
        const denied = await server.send('tools/call', {
            name: 'mediflow.system.headless_status.v1', arguments: {},
        });
        assert.equal(denied.result.content[0].text, 'MediFlow operation denied: host_unbound.');
        assert.equal(server.bootstrapRequests(), 1);
        await server.stop();
        assert.equal(server.stderr(), '');
    }
});

test('discovers status, capabilities, two reads, one proposal and semantic orchestration', async (context) => {
    await access(SERVER);
    const server = startServer(true);
    context.after(() => { if (server.child.exitCode === null) server.child.kill(); });
    const discovered = await server.send('server/discover');
    assert.deepEqual(discovered.result.supportedVersions, [MODERN_VERSION]);
    assert.ok(discovered.result.capabilities.tools);

    const listed = await server.send('tools/list');
    assert.deepEqual(listed.result.tools.map((tool) => tool.name), [
        'mediflow.system.headless_status.v1', 'mediflow.system.capabilities.v1',
        'mediflow.terminology.search.v1', 'mediflow.patient.open_loops.read.v1',
        'mediflow.patient.open_loops.follow_up.propose.v1', 'mediflow.semantic_query_plan.execute.v1',
        'mediflow.patient.checkup.status.transition.v1', 'patient-profile.read.v1',
    ]);
    assert.equal(listed.result.tools.every((tool) => tool.annotations.readOnlyHint === true
        && tool.annotations.destructiveHint === false && tool.annotations.openWorldHint === false), true);
    assert.deepEqual(listed.result.tools.map((tool) => tool._meta['mediflow/maximumStage']),
        ['read_only', 'read_only', 'read_only', 'read_only', 'proposal_only', 'read_only', 'proposal_only', 'read_only']);
    const status = await server.send('tools/call', { name: 'mediflow.system.headless_status.v1', arguments: {} });
    assert.equal(status.result.structuredContent.dataScope, 'non_phi_system_status');
    assert.equal(status.result._meta['mediflow/workflow'].next, 'choose_operation');
    const capabilities = await server.send('tools/call', { name: 'mediflow.system.capabilities.v1', arguments: {} });
    assert.deepEqual(capabilities.result.structuredContent.operations.map((item) => item.operationId), [
        'mediflow.terminology.search.v1', 'mediflow.patient.open_loops.read.v1',
        'mediflow.patient.open_loops.follow_up.propose.v1', 'mediflow.semantic_query_plan.execute.v1',
    ]);
    assert.equal(capabilities.result.structuredContent.operations.every((item) => !('serviceRef' in item)), true);
    assert.doesNotMatch(JSON.stringify({ status, capabilities }), /patientId|patientName|secret|token|database|path/iu);
    await server.stop();
    assert.equal(server.stderr(), '');
});

test('lists the static tool but denies execution when its host service binding is not exact', async (context) => {
    let calls = 0;
    const server = startServer(true, { terminologyServiceRef: 'AipTerminologySearchServiceV2',
        terminology: () => { calls += 1; return terminologyOutput; } });
    context.after(() => { if (server.child.exitCode === null) server.child.kill(); });
    await server.send('server/discover');
    const listed = await server.send('tools/list');
    assert.deepEqual(listed.result.tools.map((tool) => tool.name), [
        'mediflow.system.headless_status.v1', 'mediflow.system.capabilities.v1',
        'mediflow.terminology.search.v1',
        'mediflow.patient.open_loops.read.v1',
        'mediflow.patient.open_loops.follow_up.propose.v1', 'mediflow.semantic_query_plan.execute.v1',
        'mediflow.patient.checkup.status.transition.v1', 'patient-profile.read.v1',
    ]);
    const denied = await server.send('tools/call', { name: 'mediflow.terminology.search.v1',
        arguments: { system: 'LOINC', query: 'synthetic', limit: 1 } });
    assert.equal(denied.result.isError, true);
    assert.equal(denied.result.content[0].text, 'MediFlow operation denied: operation_denied.');
    assert.equal(calls, 0);
    await server.stop();
});

test('calls only the two canonical read inputs and returns minimized validated outputs', async (context) => {
    const observed = [];
    const server = startServer(true, {
        terminology: async (input) => { observed.push(input); return terminologyOutput; },
        openLoops: async (input) => { observed.push(input); return openLoopsOutput; },
    });
    context.after(() => { if (server.child.exitCode === null) server.child.kill(); });
    const terminology = await server.send('tools/call', { name: 'mediflow.terminology.search.v1',
        arguments: { system: 'LOINC', query: '  synthetic   query ', limit: 3 } });
    assert.deepEqual(terminology.result.structuredContent, terminologyOutput);
    assert.equal(terminology.result.content[0].text, 'Codici trovati · 1');
    assert.equal(terminology.result._meta['mediflow/workflow'].channel, 'headless');
    const loops = await server.send('tools/call', {
        name: 'mediflow.patient.open_loops.read.v1', arguments: {},
    });
    assert.deepEqual(loops.result.structuredContent, openLoopsOutput);
    assert.equal(loops.result.content[0].text, 'Attività aperte · 1');
    assert.equal(loops.result._meta['mediflow/workflow'].state, 'read');
    assert.equal(observed.every((input) => Object.getPrototypeOf(input) === null && Object.isFrozen(input)), true);
    assert.deepEqual(observed.map((input) => ({ ...input })), [{ schemaVersion: 'mediflow.terminology.search.input.v1',
        operationId: 'mediflow.terminology.search.v1', system: 'LOINC', query: 'synthetic query', limit: 3 }, {
        schemaVersion: 'mediflow.patient.open_loops.read.input.v1',
        operationId: 'mediflow.patient.open_loops.read.v1',
    }]);
    assert.doesNotMatch(JSON.stringify({ terminology, loops }), /patientId|patientName|birth|authority|provider/i);
    await server.stop();
    assert.equal(server.stderr(), '');
});

test('calls the named follow-up proposal tool with an exact empty caller input', async (context) => {
    const observed = [];
    const server = startServer(true, {
        proposal: async (input) => { observed.push(input); return proposalOutput; },
    });
    context.after(() => { if (server.child.exitCode === null) server.child.kill(); });
    const proposal = await server.send('tools/call', {
        name: 'mediflow.patient.open_loops.follow_up.propose.v1', arguments: {},
    });
    assert.deepEqual(proposal.result.structuredContent, proposalOutput);
    assert.equal(proposal.result.content[0].text, 'Proposte da rivedere · 1. Nessuna modifica alla scheda.');
    assert.equal(proposal.result._meta['mediflow/workflow'].next, 'review_proposal');
    assert.deepEqual(observed.map((input) => ({ ...input })), [{
        schemaVersion: 'mediflow.patient.open_loops.follow_up.propose.input.v1',
        operationId: 'mediflow.patient.open_loops.follow_up.propose.v1',
    }]);
    assert.doesNotMatch(JSON.stringify(proposal), /patientId|patientName|birth|diagnosis|reasoning|prompt|authority/iu);
    await server.stop();
    assert.equal(server.stderr(), '');
});

test('calls the named semantic query tool with only strict allowlisted steps', async (context) => {
    const observed = [];
    const server = startServer(true, {
        semantic: async (input) => { observed.push(input); return semanticOutput; },
    });
    context.after(() => { if (server.child.exitCode === null) server.child.kill(); });
    const semantic = await server.send('tools/call', {
        name: 'mediflow.semantic_query_plan.execute.v1', arguments: semanticArguments,
    });
    assert.deepEqual(semantic.result.structuredContent, semanticOutput);
    assert.equal(semantic.result.content[0].text, 'Letture completate · 2. Nessuna modifica alla scheda.');
    assert.equal(semantic.result._meta['mediflow/workflow'].next, 'show_result');
    assert.deepEqual(JSON.parse(JSON.stringify(observed)), [semanticInput]);
    assert.equal(semantic.result.structuredContent.receipt.writesPerformed, 0);
    assert.equal(semantic.result.structuredContent.receipt.applyPolicy, 'none');
    assert.doesNotMatch(JSON.stringify(semantic), /patientId|ambulatoryId|authority|provider|venue|sql/iu);
    await server.stop();
    assert.equal(server.stderr(), '');
});

test('rejects a semantic result beyond the caller duration budget', async (context) => {
    const server = startServer(true, { semantic: async () => semanticOutput });
    context.after(() => { if (server.child.exitCode === null) server.child.kill(); });
    const response = await server.send('tools/call', {
        name: 'mediflow.semantic_query_plan.execute.v1',
        arguments: { ...semanticArguments,
            budget: { ...semanticArguments.budget, maxDurationMs: semanticOutput.receipt.durationMs - 1 } },
    });
    assert.equal(response.result.isError, true);
    assert.equal(response.result.content[0].text, 'MediFlow operation denied: protocol_invalid.');
    await server.stop();
});

test('rejects a semantic result beyond the caller UTF-8 output budget', async (context) => {
    const utf8Terminology = { ...terminologyOutput,
        items: [{ ...terminologyOutput.items[0], display: 'é'.repeat(100) }] };
    const oversized = { ...semanticOutput, steps: [
        { ...semanticOutput.steps[0], output: utf8Terminology }, semanticOutput.steps[1],
    ] };
    const json = JSON.stringify(oversized);
    const utf8Bytes = Buffer.byteLength(json, 'utf8');
    assert.ok(utf8Bytes > json.length);
    const server = startServer(true, { semantic: async () => oversized });
    context.after(() => { if (server.child.exitCode === null) server.child.kill(); });
    const response = await server.send('tools/call', {
        name: 'mediflow.semantic_query_plan.execute.v1',
        arguments: { ...semanticArguments,
            budget: { ...semanticArguments.budget, maxOutputBytes: json.length } },
    });
    assert.equal(response.result.isError, true);
    assert.equal(response.result.content[0].text, 'MediFlow operation denied: protocol_invalid.');
    await server.stop();
});

test('rejects caller-supplied patient scope and authority before every host service', async (context) => {
    let calls = 0;
    const server = startServer(true, { terminology: () => { calls += 1; return terminologyOutput; },
        openLoops: () => { calls += 1; return openLoopsOutput; },
        proposal: () => { calls += 1; return proposalOutput; },
        semantic: () => { calls += 1; return semanticOutput; } });
    context.after(() => { if (server.child.exitCode === null) server.child.kill(); });
    const forgedLoops = await server.send('tools/call', { name: 'mediflow.patient.open_loops.read.v1',
        arguments: { patientId: 'caller-selected' } });
    const forgedTerminology = await server.send('tools/call', { name: 'mediflow.terminology.search.v1',
        arguments: { system: 'LOINC', query: 'synthetic', limit: 1, authority: 'caller' } });
    const forgedProposal = await server.send('tools/call', {
        name: 'mediflow.patient.open_loops.follow_up.propose.v1',
        arguments: { text: 'forbidden freeform', authority: 'caller' },
    });
    const forgedSemantic = await server.send('tools/call', {
        name: 'mediflow.semantic_query_plan.execute.v1',
        arguments: { ...semanticArguments, sourceRefs: ['caller'], provider: 'caller' },
    });
    assert.equal(forgedLoops.error?.code === -32602 || forgedLoops.result?.isError === true, true);
    assert.equal(forgedTerminology.error?.code === -32602 || forgedTerminology.result?.isError === true, true);
    assert.equal(forgedProposal.error?.code === -32602 || forgedProposal.result?.isError === true, true);
    assert.equal(forgedSemantic.error?.code === -32602 || forgedSemantic.result?.isError === true, true);
    assert.doesNotMatch(JSON.stringify({ forgedLoops, forgedTerminology, forgedProposal, forgedSemantic }),
        /caller-selected|forbidden freeform|"caller"/u);
    assert.equal(calls, 0);
    await server.stop();
});

test('propagates MCP cancellation to child RPC and discards the late service completion', async (context) => {
    let entered = false; let signal; let finish;
    const server = startServer(true, { terminology: (_input, serviceSignal) => {
        entered = true; signal = serviceSignal;
        return new Promise((resolve) => { finish = resolve; });
    } });
    context.after(() => { if (server.child.exitCode === null) server.child.kill(); });
    const call = server.begin('tools/call', { name: 'mediflow.terminology.search.v1',
        arguments: { system: 'LOINC', query: 'synthetic', limit: 1 } });
    void call.response.catch(() => undefined);
    await waitFor(() => entered, 'service entry');
    server.notify('notifications/cancelled', { requestId: call.id, reason: 'synthetic cancellation' });
    await waitFor(() => signal?.aborted === true, 'RPC abort propagation');
    finish(terminologyOutput);
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(server.protocolMessages.filter((message) => message.id === call.id).length, 0);
    await server.stop();
});

test('maps the host budget denial without publishing a later service result', async (context) => {
    let finish;
    const server = startServer(true, { timeoutMs: 15, terminology: () => new Promise((resolve) => { finish = resolve; }) });
    context.after(() => { if (server.child.exitCode === null) server.child.kill(); });
    const call = server.begin('tools/call', { name: 'mediflow.terminology.search.v1',
        arguments: { system: 'LOINC', query: 'synthetic', limit: 1 } });
    const response = await call.response;
    assert.equal(response.result.isError, true);
    assert.equal(response.result.content[0].text, 'MediFlow operation denied: timeout.');
    finish(terminologyOutput);
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(server.protocolMessages.filter((message) => message.id === call.id).length, 1);
    await server.stop();
});

test('cancels the host when the client budget expires and drops the late result', async (context) => {
    let entered = false; let signal; let finish;
    const server = startServer(true, { timeoutMs: TEST_LONGEST_HOST_BUDGET_MS, terminology: (_input, serviceSignal) => {
        entered = true; signal = serviceSignal;
        return new Promise((resolve) => { finish = resolve; });
    } });
    context.after(() => { if (server.child.exitCode === null) server.child.kill(); });
    const call = server.begin('tools/call', { name: 'mediflow.terminology.search.v1',
        arguments: { system: 'LOINC', query: 'synthetic', limit: 1 } });
    void call.response.catch(() => undefined);
    await waitFor(() => entered, 'service entry');
    const response = await call.response;
    assert.equal(response.result.isError, true);
    assert.equal(response.result.content[0].text, 'MediFlow operation denied: timeout.');
    await waitFor(() => signal?.aborted === true, 'client-budget RPC abort propagation');
    finish(terminologyOutput);
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(server.protocolMessages.filter((message) => message.id === call.id).length, 1);
    await server.stop();
});

test('rejects hostile service output without reflecting it to the MCP caller', async (context) => {
    let calls = 0;
    const server = startServer(true, { terminology: () => {
        calls += 1; return calls === 1 ? { ...terminologyOutput, patientName: 'sensitive-value' } : terminologyOutput;
    } });
    context.after(() => { if (server.child.exitCode === null) server.child.kill(); });
    const response = await server.send('tools/call', { name: 'mediflow.terminology.search.v1',
        arguments: { system: 'LOINC', query: 'synthetic', limit: 1 } });
    assert.equal(response.result.isError, true);
    assert.equal(response.result.content[0].text, 'MediFlow operation denied: protocol_invalid.');
    assert.doesNotMatch(JSON.stringify(response), /sensitive-value|patientName/u);
    const retry = await server.send('tools/call', { name: 'mediflow.terminology.search.v1',
        arguments: { system: 'LOINC', query: 'synthetic', limit: 1 } });
    assert.equal(retry.result.content[0].text, 'MediFlow operation denied: host_unbound.');
    assert.equal(calls, 1);
    await server.stop();
});

test('rejects a non-closed-world follow-up proposal without reflecting clinical text', async (context) => {
    let calls = 0;
    const server = startServer(true, { proposal: () => {
        calls += 1; return { ...proposalOutput, diagnosis: 'sensitive-value' };
    } });
    context.after(() => { if (server.child.exitCode === null) server.child.kill(); });
    const response = await server.send('tools/call', {
        name: 'mediflow.patient.open_loops.follow_up.propose.v1', arguments: {},
    });
    assert.equal(response.result.isError, true);
    assert.equal(response.result.content[0].text, 'MediFlow operation denied: protocol_invalid.');
    assert.doesNotMatch(JSON.stringify(response), /sensitive-value|diagnosis/u);
    const retry = await server.send('tools/call', {
        name: 'mediflow.patient.open_loops.follow_up.propose.v1', arguments: {},
    });
    assert.equal(retry.result.content[0].text, 'MediFlow operation denied: host_unbound.');
    assert.equal(calls, 1);
    await server.stop();
});

test('rejects a non-closed-world semantic result without reflecting clinical text', async (context) => {
    let calls = 0;
    const server = startServer(true, { semantic: () => {
        calls += 1; return { ...semanticOutput, diagnosis: 'sensitive-value' };
    } });
    context.after(() => { if (server.child.exitCode === null) server.child.kill(); });
    const response = await server.send('tools/call', {
        name: 'mediflow.semantic_query_plan.execute.v1', arguments: semanticArguments,
    });
    assert.equal(response.result.isError, true);
    assert.equal(response.result.content[0].text, 'MediFlow operation denied: protocol_invalid.');
    assert.doesNotMatch(JSON.stringify(response), /sensitive-value|diagnosis/u);
    const retry = await server.send('tools/call', {
        name: 'mediflow.semantic_query_plan.execute.v1', arguments: semanticArguments,
    });
    assert.equal(retry.result.content[0].text, 'MediFlow operation denied: host_unbound.');
    assert.equal(calls, 1);
    await server.stop();
});

test('rejects a legacy initialize and remains usable for a modern opening', async () => {
    const server = startServer();
    const legacy = await server.send('initialize', {
        protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'legacy', version: '1' },
    }, false);
    assert.equal(legacy.error.code, -32022);
    assert.deepEqual(legacy.error.data.supported, [MODERN_VERSION]);
    const modern = await server.send('server/discover');
    assert.deepEqual(modern.result.supportedVersions, [MODERN_VERSION]);
    await server.stop();
});

test('fails unknown tools in-band and survives malformed JSON without stdout noise', async (context) => {
    const server = startServer();
    context.after(() => { if (server.child.exitCode === null) server.child.kill(); });
    server.child.stdin.write('{not-json}\n');
    const response = await server.send('tools/call', { name: 'unknown.tool', arguments: {} });
    assert.ok(response.error || response.result?.isError === true);
    const valid = await server.send('tools/list');
    assert.equal(valid.result.tools.length, 8);
    await server.stop();
    assert.equal(server.protocolMessages.every((message) => message.jsonrpc === '2.0'), true);
});

test('bounds the stdio frame and keeps the source isolated from app authority', async () => {
    const source = await readFile(SERVER, 'utf8');
    assert.match(source, /maxBufferSize:\s*65_536/u);
    assert.doesNotMatch(source, /(?:@\/|lib\/|better-sqlite3|next\/|node:(?:net|http)|process\.env)/u);
    const server = startServer();
    server.child.stdin.end(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'server/discover', params: { pad: 'x'.repeat(70_000), _meta: META } })}\n`);
    await withTimeout(new Promise((resolve) => server.child.once('exit', resolve)), 'oversized frame rejection');
    assert.equal(server.protocolMessages.length, 0);
    assert.equal(server.stderr(), 'MCP stdio transport error\n');
});

test('le note vuote lo dicono anche nella chat che mostra soltanto il testo', async context => {
    const name = 'patient-profile.read.v1';
    const value = { schemaVersion: 'mediflow.patient.profile-view.v1', operationId: name, contractVersion: 1,
        handle: 'pph_' + 'a'.repeat(64), projection: 'notes', patientAlias: 'Paziente-' + 'b'.repeat(24),
        currentness: { revision: 1, selectionEpoch: 2, observedAt: 1000, expiresAt: 2000 }, profile: { notes: null } };
    const server = startServer(true, { profile: async () => value });
    context.after(() => { if (server.child.exitCode === null) server.child.kill(); });
    for (const notes of [null, '', '  ', 'contenuto sintetico']) {
        value.profile.notes = notes;
        const { result } = await server.send('tools/call', { name, arguments: {
            kind: 'open', contractVersion: 1, projection: 'notes', expectedSelectionEpoch: 2,
        } });
        assert.deepEqual(result.structuredContent, value);
        const empty = !notes?.trim();
        assert.equal(result._meta['mediflow/workflow'].state, empty ? 'empty' : 'read');
        assert.equal(result.content[0].text.includes('Nessuna nota'), empty);
        assert.equal(result.content[0].text.includes(value.patientAlias), true);
        assert.doesNotMatch(JSON.stringify(result._meta), /Paziente-|pph_|contenuto sintetico/u);
    }
    await server.stop();
    assert.equal(server.stderr(), '');
});

test('anche senza leggere i metadati una chat sa come riprendere un collegamento assente', async context => {
    const server = startServer(false);
    context.after(() => { if (server.child.exitCode === null) server.child.kill(); });
    const { result } = await server.send('tools/call', { name: 'mediflow.terminology.search.v1',
        arguments: { system: 'LOINC', query: 'synthetic', limit: 5 } });
    assert.equal(result.isError, true);
    assert.equal(result.content[0].text, 'MediFlow operation denied: host_unbound.');
    assert.equal(result._meta['mediflow/workflow'].next, 'connect_host');
    assert.match(result.content.map(x => x.text).join(' '), /Apri e sblocca MediFlow/u);
    assert.doesNotMatch(JSON.stringify(result), /synthetic|aipl_|aipr_|selectionEpoch/iu);
    await server.stop();
});

test('una risposta limitata e una selezione vuota danno indicazioni diverse senza duplicare i dati', async (context) => {
    const server = startServer(true, {
        openLoops: async () => ({ ...openLoopsOutput, truncated: true, receipt: { ...openLoopsOutput.receipt, truncated: true } }),
        terminology: async () => ({ ...terminologyOutput, items: [], receipt: { ...terminologyOutput.receipt, resultCount: 0 } }),
    });
    context.after(() => { if (server.child.exitCode === null) server.child.kill(); });
    const partial = await server.send('tools/call', { name: 'mediflow.patient.open_loops.read.v1', arguments: {} });
    const empty = await server.send('tools/call', { name: 'mediflow.terminology.search.v1', arguments: { system: 'LOINC', query: 'synthetic', limit: 5 } });
    assert.equal(partial.result._meta['mediflow/workflow'].next, 'check_source');
    assert.equal(partial.result._meta['mediflow/workflow'].state, 'partial');
    assert.match(partial.result.content[0].text, /parziale/u);
    assert.equal(empty.result._meta['mediflow/workflow'].next, 'report_empty');
    assert.equal(empty.result._meta['mediflow/workflow'].state, 'empty');
    assert.doesNotMatch(JSON.stringify([partial.result._meta, empty.result._meta]), /synthetic|aipl_|aipr_|hash|receipt|selectionEpoch/iu);
    await server.stop();
    assert.equal(server.stderr(), '');
});

for (const mismatch of ['system', 'limit']) test('lettura combinata, il risultato terminologico rispetta ' + mismatch + ' richiesto', async context => {
    let reply = semanticOutput;
    const server = startServer(true, { semantic: async () => reply });
    context.after(() => { if (server.child.exitCode === null) server.child.kill(); });
    const args = structuredClone(semanticArguments);
    if (mismatch === 'system') args.steps[0].input.system = 'UCUM';
    else {
        args.steps[0].input.limit = 1;
        const original = semanticOutput.steps[0].output;
        const output = { ...original, items: [...original.items, { ...original.items[0], code: 'synthetic-second' }],
            receipt: { ...original.receipt, resultCount: 2 } };
        assert.ok(output.items.length > args.steps[0].input.limit);
        reply = { ...semanticOutput, steps: [{ ...semanticOutput.steps[0], output }, semanticOutput.steps[1]] };
    }
    const response = await server.send('tools/call', { name: 'mediflow.semantic_query_plan.execute.v1', arguments: args });
    assert.equal(response.result.isError, true);
    assert.equal(response.result.structuredContent, undefined);
    assert.doesNotMatch(JSON.stringify(response.result), /synthetic-(?:code|second)/u);
    await server.stop();
});
