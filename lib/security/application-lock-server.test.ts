import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterEach, test } from 'node:test';
import { pathToFileURL } from 'node:url';

import { createApplicationLockResponse } from './application-lock-server';
import { clearAllSessions, createSession, deleteSession, invalidateServerSessionForApplicationLock, peekSession, registerServerSessionResource } from './server-session';

afterEach(() => clearAllSessions());
const SYNTHETIC_USERNAME = `synthetic-${randomUUID()}`;
function createSyntheticSession() { return createSession({ id: 'synthetic-user', username: SYNTHETIC_USERNAME, role: 'clinician' }); }
const lock = invalidateServerSessionForApplicationLock;

test('confirms only after authority deletion and every disposer has run once', () => {
    const session = createSyntheticSession(); const events: string[] = [];
    registerServerSessionResource(session.id, (reason) => { assert.equal(peekSession(session.id), null); events.push(reason); });
    registerServerSessionResource(session.id, (reason) => { events.push(reason); });
    const attempt = lock(session.id);
    assert.equal(attempt.cleanupOutcome, 'completed'); assert.equal(attempt.authorityAbsent, true);
    assert.equal(attempt.sessionBeforeDeletion, session); assert.equal(peekSession(session.id), null);
    assert.deepEqual(events, ['application_locked', 'application_locked']);
});

test('confirms a completed valid stale-cookie retry for audit', () => {
    const session = createSyntheticSession(); deleteSession(session.id);
    const retry = lock(session.id);
    assert.equal(retry.cleanupOutcome, 'completed'); assert.equal(retry.sessionBeforeDeletion, null);
});

test('continues disposers and latches a disposal failure across retries', () => {
    const session = createSyntheticSession(); const events: string[] = [];
    registerServerSessionResource(session.id, () => { events.push('throwing'); throw new Error('synthetic cleanup failure'); });
    registerServerSessionResource(session.id, () => { events.push('continued'); });
    assert.equal(lock(session.id).cleanupOutcome, 'failed'); assert.equal(peekSession(session.id), null);
    assert.equal(lock(session.id).cleanupOutcome, 'failed'); assert.deepEqual(events, ['throwing', 'continued']);
});

test('records expired-session cleanup so a valid retry can confirm', () => {
    const session = createSyntheticSession(); session.expiresAt = 0; assert.equal(peekSession(session.id), null);
    assert.equal(lock(session.id).cleanupOutcome, 'completed');
});

test('a non-undefined result is unconfirmed without thenable assimilation', () => {
    const session = createSyntheticSession();
    registerServerSessionResource(session.id, (() => Promise.resolve()) as unknown as () => void);
    assert.equal(lock(session.id).cleanupOutcome, 'failed'); assert.equal(peekSession(session.id), null);
});

test('rejects callable Proxy and declared async cleanup before invocation', () => {
    const session = createSyntheticSession(); let called = false;
    const callableProxy = new Proxy(() => { called = true; }, {}); const declaredAsync = async () => { called = true; };
    assert.equal(registerServerSessionResource(session.id, callableProxy), null);
    assert.equal(registerServerSessionResource(session.id, declaredAsync), null); assert.equal(called, false);
});

test('supported callbacks ignore ambient Promise poison', () => {
    const session = createSyntheticSession(); const originalResolve = Promise.resolve; let calls = 0;
    registerServerSessionResource(session.id, () => { calls += 1; });
    try { Promise.resolve = (() => { throw new Error('ambient Promise poison'); }) as typeof Promise.resolve; assert.equal(lock(session.id).cleanupOutcome, 'completed'); }
    finally { Promise.resolve = originalResolve; }
    assert.equal(calls, 1);
});

test('production registrations remain declared synchronous void callbacks', () => {
    const broker = readFileSync(new URL('./server-session-projection-broker.ts', import.meta.url), 'utf8');
    const owner = readFileSync(new URL('./server-session-projection-owner.ts', import.meta.url), 'utf8');
    assert.doesNotMatch(`${broker}\n${owner}`, /registerServerSessionResource\([^\n]*async/u);
});

test('route delegates the exact cookie to the P3 application-lock service', () => {
    const route = readFileSync(new URL('../../app/api/auth/lock/route.ts', import.meta.url), 'utf8');
    assert.match(route, /const sessionId = webAuthSessionIdFromRequest\(request\)/u);
    assert.match(route, /const mutation = webAuthControlMutationFromRequest\(request\)/u);
    assert.match(route, /completeExactWebP3ApplicationLock\(cookie, mutation, request\)/u);
    assert.doesNotMatch(route, /invalidateServerSessionForApplicationLock/u);
    assert.doesNotMatch(route, /serverSessionProjectionOwnerRegistry|writeAuditEvent|peekSession/u);
    assert.doesNotMatch(route, /cookies\.(set|delete)|maxAge\s*:\s*0/u);
});

test('route delegates a missing session locator without notifying the supervisor', () => {
    const routeUrl = pathToFileURL(new URL('../../app/api/auth/lock/route.ts', import.meta.url).pathname).href;
    const toDataModule = (source: string) => `data:text/javascript,${encodeURIComponent(source)}`;
    const program = `
        import { registerHooks } from 'node:module';
        const routeUrl = ${JSON.stringify(pathToFileURL(new URL('../../app/api/auth/lock/route.ts', import.meta.url).pathname).href)};
        const modules = new Map([
            ['@/lib/security/server-session', ${JSON.stringify(toDataModule("export const SESSION_COOKIE_NAME = 'mediflow_session';"))}],
            ['@/lib/security/web-auth-control-transport', ${JSON.stringify(toDataModule("export function webAuthSessionIdFromRequest() { return null; } export function resolveWebAuthControlSession() { throw new Error('missing locator cannot resolve an active session'); } export function webAuthControlMutationFromRequest() { return Object.freeze({ controlId: 'synthetic-control', ifMatch: 'synthetic-etag', idempotencyKey: 'synthetic-key' }); }"))}],
            ['@/lib/security/web-auth-application-lock-server', ${JSON.stringify(toDataModule("export async function completeExactWebP3ApplicationLock(cookie, mutation) { globalThis.calls = (globalThis.calls ?? 0) + 1; globalThis.cookie = cookie; globalThis.mutation = mutation; return new Response(JSON.stringify({ schemaVersion: 'mediflow.application-lock-receipt.v1', state: 'server_invalidation_unconfirmed' }), { status: 409, headers: { 'Content-Type': 'application/json' } }); }"))}],
            ['@/lib/security/portable-supervisor-web-lifecycle', ${JSON.stringify(toDataModule("export async function completePortableSupervisorWebLifecycleMutationV1(result, operation) { throw new Error('missing locator cannot notify the supervisor'); }"))}],
        ]);
        registerHooks({ resolve(specifier, context, nextResolve) {
            if (context.parentURL === routeUrl && modules.has(specifier)) return { shortCircuit: true, url: modules.get(specifier), format: 'module' };
            return nextResolve(specifier, context);
        } });
        let unhandled = 0;
        process.on('unhandledRejection', () => { unhandled += 1; });
        const { POST } = await import(routeUrl);
        const response = await POST(new Request('http://127.0.0.1/api/auth/lock', { method: 'POST' }));
        await new Promise((resolve) => setImmediate(resolve));
        const observed = { status: response.status, body: await response.json(), calls: globalThis.calls, cookie: globalThis.cookie, mutation: globalThis.mutation, unhandled };
        const expected = { status: 409, body: { schemaVersion: 'mediflow.application-lock-receipt.v1', state: 'server_invalidation_unconfirmed' }, calls: 1, cookie: { name: 'mediflow_session', value: null }, mutation: { controlId: 'synthetic-control', ifMatch: 'synthetic-etag', idempotencyKey: 'synthetic-key' }, unhandled: 0 };
        if (JSON.stringify(observed) !== JSON.stringify(expected)) process.exitCode = 1;
    `;
    const child = spawnSync(process.execPath, ['--experimental-strip-types', '--input-type=module', '--eval', program], { encoding: 'utf8' });
    assert.equal(child.status, 0, child.stderr || child.stdout || routeUrl);
});

test('HTTP responses expose only the exact receipt and never clear the fixed bearer cookie', async () => {
    const confirmed = createApplicationLockResponse({ schemaVersion: 'mediflow.application-lock-receipt.v1', state: 'server_invalidation_confirmed' });
    const unconfirmed = createApplicationLockResponse({ schemaVersion: 'mediflow.application-lock-receipt.v1', state: 'server_invalidation_unconfirmed' });
    assert.equal(confirmed.status, 200); assert.deepEqual(await confirmed.json(), { schemaVersion: 'mediflow.application-lock-receipt.v1', state: 'server_invalidation_confirmed' });
    assert.equal(confirmed.headers.get('set-cookie'), null);
    assert.equal(unconfirmed.status, 409); assert.deepEqual(await unconfirmed.json(), { schemaVersion: 'mediflow.application-lock-receipt.v1', state: 'server_invalidation_unconfirmed' });
    assert.equal(unconfirmed.headers.get('set-cookie'), null);
});
