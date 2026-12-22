import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { LOCAL_UI_READY_TIMEOUT_MS, LOCAL_UI_WEB_READY, createLocalUiSupervisorRuntime } from './portable-supervisor-local-ui.ts';
import type { PortableSupervisorProductionChildProcessesV1 } from './portable-supervisor-child-processes.ts';
import { LOCAL_UI_TOOL_ID, LOCAL_UI_RESULT, LOCAL_UI_UNKNOWN_INTENT_ERROR } from '../../packages/mcp/src/local-ui-contract.ts';
import { installLocalUiWebNavigation } from '../../scripts/local-ui-web-navigation.mjs';

import { fixture } from './local-ui-mcp-test-fixture.ts';

const SENTINEL = 'SYNTHETIC_CF_STORY_SECRET_757';

test('real MCP and parent admit only enum navigation before any clinical binding', async () => {
  const f = fixture();
  try {
    const listed = await f.request('tools/list', {});
    assert.deepEqual(listed.result.tools.map((tool: any) => tool.name), [LOCAL_UI_TOOL_ID]);
    const intents = ['search', 'identity', 'history', 'prescribing', 'new_patient_from_documents'];
    for (const intent of intents) {
      const result = await f.request('tools/call', { name: LOCAL_UI_TOOL_ID, arguments: { intent } });
      assert.deepEqual(result.result, { content: [{ type: 'text', text: 'continue_in_mediflow' }], structuredContent: LOCAL_UI_RESULT });
    }
    assert.deepEqual(f.web.map(frame => JSON.parse(frame).intent), intents);
    for (const input of [{ intent: 'patient_insight' }, { intent: 'document_synthesis' }, { intent: 'smart_import' }, { intent: SENTINEL }, {}]) {
      const result = await f.request('tools/call', { name: LOCAL_UI_TOOL_ID, arguments: input });
      assert.equal(result.result.isError, true);
      assert.equal(result.result.content[0].text, LOCAL_UI_UNKNOWN_INTENT_ERROR);
      assert.doesNotMatch(result.result.content[0].text, /pairing|startup/iu);
    }
    for (const input of [{ intent: 'search', patientId: SENTINEL },
      { intent: 'document_synthesis', source: SENTINEL }, { intent: 'history', profile: 'clinical' }, { intent: 'search', capability: SENTINEL },
      { intent: 'search', _meta: { secret: SENTINEL } }, { [SENTINEL]: 'history' }]) {
      const result = await f.request('tools/call', { name: LOCAL_UI_TOOL_ID, arguments: input });
      assert.equal(result.result.isError, true);
      assert.equal(result.result.content[0].text, 'MediFlow navigation unavailable. Complete startup or pairing in MediFlow, then retry. This request is no longer pending.');
    }
    for (const name of ['mediflow.patient.open_loops.read.v1', 'patient-profile.read.v1',
      'mediflow.terminology.search.v1', 'mediflow.semantic_query_plan.execute.v1',
      'mediflow.patient.checkup.status.transition.v1', SENTINEL]) {
      assert.ok((await f.request('tools/call', { name, arguments: { secret: SENTINEL } })).error);
    }
    await f.request('resources/read', { uri: `ui://${SENTINEL}` });
    await f.request('prompts/get', { name: SENTINEL });
    assert.deepEqual(f.web.map(frame => JSON.parse(frame).intent), intents);
    assert.doesNotMatch([...f.wire, ...f.stderr, ...f.web].join('\n'), new RegExp(SENTINEL));
    f.terminal(); await f.runtime.closed; assert.equal(f.stopped(), true);
    assert.equal(f.runtime.terminate(), false);
  } finally { f.runtime.terminate(); }
});

test('parent RPC denies clinical IDs, forged capabilities/profile and duplicate requests before services', async () => {
  let receive!: (frame: unknown) => void;
  const output: any[] = [], web: string[] = [];
  const children = { subscribeWeb(listener: (frame: unknown) => void) { listener(LOCAL_UI_WEB_READY); return () => {}; }, mcpPort: { subscribe(listener: typeof receive) { receive = listener; return () => {}; },
    publish(frame: string) { output.push(JSON.parse(frame)); } }, sendWeb(frame: string, done: (error: Error | null) => void) { web.push(frame); done(null); },
    onTerminal() { return () => {}; }, terminateAll() {} };
  const runtime = createLocalUiSupervisorRuntime(children as unknown as PortableSupervisorProductionChildProcessesV1);
  let sequence = 0;
  const call = (operationId: string, input: unknown, extras = {}) => {
    receive(JSON.stringify({ schemaVersion: 'mediflow.aip.operation.request.v1', method: 'call',
      requestId: `rpc_test_${++sequence}`, operationId, input, ...extras }));
  };
  const { OPERATION_DESCRIPTORS } = await import('../../packages/mcp/src/contracts.ts');
  for (const descriptor of OPERATION_DESCRIPTORS) call(descriptor.operationId, { secret: SENTINEL });
  call(LOCAL_UI_TOOL_ID, { intent: 'search', profile: 'clinical' });
  call(LOCAL_UI_TOOL_ID, { intent: 'search' }, { capabilityId: 'patient-profile.read.v1' });
  call(LOCAL_UI_TOOL_ID, { intent: SENTINEL });
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(output.every(frame => frame.outcome === 'denied'));
  assert.equal(web.length, 0);
  const frame = JSON.stringify({ schemaVersion: 'mediflow.aip.operation.request.v1', method: 'call',
    requestId: 'rpc_once', operationId: LOCAL_UI_TOOL_ID, input: { intent: 'search' } });
  receive(frame); receive(frame);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(web.length, 1); assert.ok(output.some(value => value.denialCode === 'request_conflict'));
  assert.doesNotMatch(JSON.stringify(output), new RegExp(SENTINEL));
  runtime.terminate(); receive(frame); assert.equal(web.length, 1);
});

test('private Web navigation opens a constant URL, broadcasts only to current documents and never replays', () => {
  const channel = new EventEmitter(), opened: string[] = [], seen: string[] = [];
  const target = {} as typeof globalThis;
  const close = installLocalUiWebNavigation(channel, 'http://127.0.0.1:12345', (url: string) => opened.push(url), target);
  const send = (intent: string, extras = {}) => channel.emit('message', JSON.stringify({ schemaVersion: 'mediflow.local-ui.navigation.v1', intent, requestId: '00000000-0000-0000-0000-000000000001', expiresAt: Date.now() + 5000, ...extras }));
  send('search'); send('history');
  assert.deepEqual(opened, ['http://127.0.0.1:12345/plugin-local-ui', 'http://127.0.0.1:12345/plugin-local-ui']);
  (target as unknown as Record<symbol, unknown>)[Symbol.for('mediflow.local-ui.navigation.v1')] = (intent: string) => { seen.push(intent); return true; };
  assert.deepEqual(seen, []);
  send('identity'); assert.deepEqual(seen, ['identity']);
  send(SENTINEL); send('search', { patientId: SENTINEL });
  assert.deepEqual(seen, ['identity']);
  channel.emit('disconnect'); send('history'); assert.deepEqual(seen, ['identity']); close();
});

test('restricted parent composition contains no clinical owner, lease, port or service imports', () => {
  const source = readFileSync(new URL('./portable-supervisor-local-ui.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /create.*(?:Owner|Lease|Mirror|Audit)|patient-profile|checkup|db-server|authenticated-agent-launcher/u);
});

 test('cold first tools/call waits for private Web transport readiness, cancellation never replays', async () => {
  const f = fixture(false);
  try {
    await f.request('tools/list', {});
    const call = f.request('tools/call', { name: LOCAL_UI_TOOL_ID, arguments: { intent: 'search' } });
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(f.web.length, 0);
    f.ready(); assert.equal((await call).result.structuredContent.status, 'continue_in_mediflow');
    assert.equal(f.web.length, 1);
  } finally { f.runtime.terminate(); }
  const cancelled = fixture(false);
  try {
    await cancelled.request('tools/list', {});
    void cancelled.request('tools/call', { name: LOCAL_UI_TOOL_ID, arguments: { intent: 'history' } }).catch(() => {});
    await new Promise(resolve => setTimeout(resolve, 30));
    cancelled.runtime.terminate(); cancelled.ready();
    assert.equal(cancelled.web.length, 0);

  } finally { cancelled.runtime.terminate(); }
});

async function waitForFrame(predicate: () => boolean) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error('synthetic_frame_timeout');
}

test('MCP cancellation before readiness cancels only that RPC and a new call in the same session succeeds', async () => {
  const f = fixture(false);
  const exited = new Promise(resolve => f.child.once('exit', resolve));
  try {
    await f.request('tools/list', {});
    const id = f.detachedRequest('tools/call', { name: LOCAL_UI_TOOL_ID, arguments: { intent: 'history' } });
    await waitForFrame(() => f.childFrames.some(frame => frame.method === 'call'));
    const original = f.childFrames.find(frame => frame.method === 'call')!;
    f.notify('notifications/cancelled', { requestId: id, reason: 'synthetic per-request cancellation' });
    await new Promise(resolve => setTimeout(resolve, 50));
    f.ready();
    const next = await f.request('tools/call', { name: LOCAL_UI_TOOL_ID, arguments: { intent: 'search' } });
    assert.deepEqual(next.result.structuredContent, LOCAL_UI_RESULT);
    assert.deepEqual(f.web.map(frame => JSON.parse(frame).intent), ['search']);
    const cancel = f.childFrames.find(frame => frame.method === 'cancel');
    assert.equal(cancel?.targetRequestId, original.requestId);
    assert.notEqual(cancel?.requestId, original.requestId);
    assert.equal(f.stopped(), false);
    assert.equal(f.wire.some(frame => JSON.parse(frame).id === id), false);
  } finally { f.runtime.terminate(); await exited; }
});

async function cancelBeforeReadiness(f: ReturnType<typeof fixture>) {
  const before = f.childFrames.length;
  const id = f.detachedRequest('tools/call', { name: LOCAL_UI_TOOL_ID, arguments: { intent: 'identity' } });
  await waitForFrame(() => f.childFrames.length > before);
  const call = f.childFrames[before];
  assert.equal(call.method, 'call');
  f.notify('notifications/cancelled', { requestId: id });
  await waitForFrame(() => f.parentFrames.some(frame => frame.targetRequestId === call.requestId));
  assert.equal(f.parentFrames.find(frame => frame.targetRequestId === call.requestId)?.outcome, 'cancelled');
}

test('the real RPC budget boundary rejects new calls without sacrificing cancellation', async () => {
  const f = fixture(false);
  const exited = new Promise(resolve => f.child.once('exit', resolve));
  try {
    await f.request('tools/list', {});
    const timedOut = await f.request('tools/call', { name: LOCAL_UI_TOOL_ID, arguments: { intent: 'search' } }, 11_000);
    assert.equal(timedOut.result.isError, true);
    for (let round = 0; round < 127; round++) await cancelBeforeReadiness(f);
    assert.equal(f.childFrames.length, 255);
    const id = f.detachedRequest('tools/call', { name: LOCAL_UI_TOOL_ID, arguments: { intent: 'history' } });
    await waitForFrame(() => f.childFrames.length > 255 || f.wire.some(frame => JSON.parse(frame).id === id));
    f.notify('notifications/cancelled', { requestId: id });
    if (f.childFrames.length > 255) {
      await waitForFrame(() => f.parentFrames.some(frame => frame.requestId === f.childFrames[256]?.requestId));
    }
    f.ready(); await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(f.web, []);
    assert.equal(f.childFrames.length, 255);
    const denied = JSON.parse(f.wire.find(frame => JSON.parse(frame).id === id)!);
    assert.deepEqual(denied.result, { isError: true, content: [{ type: 'text', text: 'MediFlow navigation unavailable. Complete startup or pairing in MediFlow, then retry. This request is no longer pending.' }] });
    assert.equal(f.stopped(), false);
    assert.equal((await f.request('tools/list', {})).result.tools.length, 1);
    assert.deepEqual(f.stderr, []);
  } finally { f.runtime.terminate(); await exited; }
});

test('all eight concurrent in-flight calls retain cancellation capacity at the real RPC limit', async () => {
  const f = fixture(false);
  const exited = new Promise(resolve => f.child.once('exit', resolve));
  try {
    await f.request('tools/list', {});
    for (let round = 0; round < 120; round++) await cancelBeforeReadiness(f);
    const ids = Array.from({ length: 8 }, () => f.detachedRequest('tools/call', {
      name: LOCAL_UI_TOOL_ID, arguments: { intent: 'history' },
    }));
    await waitForFrame(() => f.childFrames.length === 248);
    const calls = f.childFrames.slice(-8);
    assert.ok(calls.every(frame => frame.method === 'call'));
    const refused = await f.request('tools/call', { name: LOCAL_UI_TOOL_ID, arguments: { intent: 'search' } });
    assert.equal(refused.result.isError, true);
    for (const id of ids) f.notify('notifications/cancelled', { requestId: id });
    await waitForFrame(() => f.childFrames.filter(frame => frame.method === 'cancel').length === 128);
    const cancels = f.childFrames.filter(frame => frame.method === 'cancel').slice(-8);
    await waitForFrame(() => cancels.every(cancel => f.parentFrames.some(frame => frame.requestId === cancel.requestId)));
    f.ready(); await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(f.web, []);
    assert.equal(f.childFrames.length, 256);
    assert.deepEqual(cancels.map(frame => frame.targetRequestId), calls.map(frame => frame.requestId));
    assert.ok(cancels.every(cancel => f.parentFrames.find(frame => frame.requestId === cancel.requestId)?.outcome === 'cancelled'));
    assert.ok(ids.every(id => !f.wire.some(frame => JSON.parse(frame).id === id)));
    assert.equal(f.stopped(), false);
    assert.deepEqual(f.stderr, []);
  } finally { f.runtime.terminate(); await exited; }
});

test('Web dispatch rejects expired requests and cancellation only withdraws the matching intent', () => {
  const channel = new EventEmitter(), seen: string[] = [];
  const target = { [Symbol.for('mediflow.local-ui.navigation.v1')]: (intent: string) => { seen.push(intent); return true; } };
  const close = installLocalUiWebNavigation(channel, 'http://127.0.0.1:12345', () => assert.fail('unexpected open'), target as unknown as typeof globalThis);
  const first = '00000000-0000-0000-0000-000000000001', second = '00000000-0000-0000-0000-000000000002';
  const send = (requestId: string, expiresAt = Date.now() + 5000) => channel.emit('message', JSON.stringify({
    schemaVersion: 'mediflow.local-ui.navigation.v1', intent: 'history', requestId, expiresAt }));
  const cancel = (requestId: string) => channel.emit('message', JSON.stringify({ schemaVersion: 'mediflow.local-ui.cancel.v1', requestId }));
  send(first, Date.now() - 1); assert.deepEqual(seen, []);
  send(first); send(second); cancel(first); assert.deepEqual(seen, ['history', 'history']);
  cancel(second); assert.deepEqual(seen, ['history', 'history', 'reset']);
  close();
});


test('the production readiness deadline for a cold first search is eight seconds', () => {
  assert.equal(LOCAL_UI_READY_TIMEOUT_MS, 8_000);
});

test('five cold first searches expire with retry guidance and never replay after readiness', async t => {
  const deadlines = [750, 750, 750, 750, undefined];
  for (const [session, readyTimeoutMs] of deadlines.entries()) {
    await t.test(`cold session ${session + 1}`, async () => {
      const f = fixture(false, undefined, readyTimeoutMs);
      const exited = new Promise(resolve => f.child.once('exit', resolve));
      try {
        await f.request('tools/list', {});
        const started = performance.now();
        const first = await f.request('tools/call', { name: LOCAL_UI_TOOL_ID, arguments: { intent: 'search' } }, 11_000);
        assert.ok(performance.now() - started >= (readyTimeoutMs ?? LOCAL_UI_READY_TIMEOUT_MS) - 50);
        assert.deepEqual(first.result, { isError: true, content: [{ type: 'text', text:
          'MediFlow navigation unavailable. Complete startup or pairing in MediFlow, then retry. This request is no longer pending.' }] });
        assert.equal(f.web.length, 0);
        f.ready();
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(f.web.length, 0);
        const second = await f.request('tools/call', { name: LOCAL_UI_TOOL_ID, arguments: { intent: 'search' } });
        assert.deepEqual(second.result.structuredContent, LOCAL_UI_RESULT);
        assert.equal(f.web.length, 1);
        assert.doesNotMatch([...f.wire, ...f.stderr, ...f.web].join(''), new RegExp(SENTINEL));
      } finally { f.runtime.terminate(); await exited; }
    });
  }
});
