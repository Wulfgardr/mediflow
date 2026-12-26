import { demoIdentifier } from '../fixtures/demo-identifiers.mjs';
import { syntheticWebClientRequest as localRequest } from './loopback-ingress-test-fixture';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import Database from 'better-sqlite3';

const root = process.cwd();
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mediflow-web-setup-route-'));
process.env.MEDIFLOW_DATA_DIR = dataDir;
for (const fileName of fs.readdirSync(path.join(root, 'drizzle')).filter((name) => name.endsWith('.sql')).sort()) {
    const sqlite = new Database(path.join(dataDir, 'medical.db'));
    try {
        sqlite.exec(fs.readFileSync(path.join(root, 'drizzle', fileName), 'utf8').replace(/^-->\s+statement-breakpoint\s*$/gmu, ''));
    } finally { sqlite.close(); }
}

const { POST: setup } = await import('../../app/api/auth/setup/route.ts');
const { POST: login } = await import('../../app/api/auth/login/route.ts');
const { GET: check } = await import('../../app/api/auth/check/route.ts');
const { dbServer } = await import('../db-server.ts');
const { users, ambulatories, settings } = await import('../schema.ts');
const { retire } = await import('./web-auth-lifecycle-owner-adapter.ts');
const { completeExactWebP3Logout } = await import('./web-auth-logout-server.ts');

const transaction = dbServer.transaction.bind(dbServer);
const USERNAME = ['synthetic', 'recovery', 'admin'].join('-');
const PIN = ['0123', '4567'].join('');
type Control = Readonly<{ controlId: string; etag: string }>;
function request(pathname: string, body: Record<string, unknown>, control: Control): Request {
    return localRequest(`${['http:', '', '127.0.0.1'].join('/')}${pathname}`, {
        method: 'POST',
        headers: {
            'content-type': 'application/json',
            cookie: `mediflow_auth_control=${control.controlId}`,
            'if-match': control.etag,
            'idempotency-key': randomUUID(),
        },
        body: JSON.stringify(body),
    });
}
function cookieId(response: Response): string | null {
    const cookie = response.headers.get('set-cookie');
    return cookie?.match(/^mediflow_session=([^;]+)/u)?.[1] ?? null;
}
function responseCookie(response: Response, name: string): string {
    const cookie = typeof response.headers.getSetCookie === 'function'
        ? response.headers.getSetCookie().find((value) => value.startsWith(`${name}=`))
        : response.headers.get('set-cookie');
    assert.ok(cookie);
    return cookie.slice(`${name}=`.length).split(';', 1)[0];
}
async function bootstrapControl(): Promise<Control> {
    const response = await check(localRequest('http://127.0.0.1/api/auth/check'));
    assert.notEqual(response.status, 503);
    const etag = response.headers.get('etag');
    assert.ok(etag);
    return Object.freeze({ controlId: responseCookie(response, 'mediflow_auth_control'), etag });
}

test.after(() => {
    fs.rmSync(dataDir, { recursive: true, force: true });
});

test('setup rejects out-of-policy PINs before creating the first account or issuing a session', async () => {
    for (const password of ['012345678', 'AbC!09', '123', '1234\n']) {
        const response = await setup(request('/api/auth/setup', {
            username: USERNAME, password, encryptedMasterKey: 'synthetic-wrapped-key', salt: 'synthetic-salt',
        }, await bootstrapControl()));
        assert.equal(response.status, 400);
        assert.equal(cookieId(response), null);
        assert.equal(dbServer.select().from(users).get(), undefined);
    }
});

test('keeps the committed setup recoverable through ordinary login when final P3 issue denies', async () => {
    const failedControl = await bootstrapControl();
    const originalError = console.error;
    let failedCommit: Response;
    try {
        console.error = () => undefined;
        dbServer.transaction = ((callback: Parameters<typeof dbServer.transaction>[0]) => transaction((tx) => {
            callback(tx);
            throw new Error('synthetic transaction failure after setup writes');
        })) as typeof dbServer.transaction;
        failedCommit = await setup(request('/api/auth/setup', {
            username: USERNAME, password: PIN,
            encryptedMasterKey: 'synthetic-wrapped-key', salt: 'synthetic-salt',
            displayName: 'Synthetic Recovery Operator', ambulatoryName: 'Synthetic Recovery Ambulatory',
        }, failedControl));
    } finally {
        console.error = originalError;
        dbServer.transaction = transaction;
    }
    assert.equal(failedCommit.status, 500);
    assert.equal(failedCommit.headers.get('set-cookie'), null);
    assert.deepEqual(await dbServer.select({ id: users.id }).from(users).limit(1), []);
    assert.deepEqual(await dbServer.select().from(ambulatories), []);

    const setupControl = await bootstrapControl();
    let successorEtag: string | null = null;
    dbServer.transaction = ((callback: Parameters<typeof dbServer.transaction>[0]) => {
        const result = transaction(callback);
        const receipt = retire(null, 'lock', {
            controlId: setupControl.controlId,
            ifMatch: setupControl.etag.slice(1, -1),
            idempotencyKey: randomUUID(),
        });
        assert.equal(receipt.outcome, 'completed');
        successorEtag = receipt.etag ? `"${receipt.etag}"` : null;
        return result;
    }) as typeof dbServer.transaction;

    let setupResponse: Response;
    try {
        setupResponse = await setup(request('/api/auth/setup', {
            username: USERNAME, password: PIN,
            encryptedMasterKey: 'synthetic-wrapped-key', salt: 'synthetic-salt',
            displayName: 'Synthetic Recovery Operator', ambulatoryName: 'Synthetic Recovery Ambulatory',
            doctorTaxCode: demoIdentifier(7).toLowerCase(),
        }, setupControl));
    } finally { dbServer.transaction = transaction; }

    assert.equal(setupResponse.status, 409);
    assert.deepEqual(await setupResponse.json(), {
        error: 'Setup completed. Sign in to continue.', code: 'SETUP_COMMITTED_AUTH_UNAVAILABLE',
    });
    assert.equal(setupResponse.headers.get('set-cookie'), null);
    const persisted = await dbServer.select({ id: users.id }).from(users).limit(1);
    assert.match(persisted[0]?.id ?? '', /^[0-9a-f-]{36}$/u);
    const savedSettings = await dbServer.select().from(settings);
    assert.equal(savedSettings.find((row) => row.key === `accountProfile.doctorTaxCode:${persisted[0]?.id}`)?.value, demoIdentifier(7));
    const initialAmbulatories = await dbServer.select().from(ambulatories);
    assert.equal(initialAmbulatories.length, 1);
    assert.equal(initialAmbulatories[0]?.name, 'Synthetic Recovery Ambulatory');
    assert.equal(initialAmbulatories[0]?.isDefault, true);
    assert.equal(initialAmbulatories[0]?.version, 1);

    assert.ok(successorEtag);
    const retryControl = await bootstrapControl();
    const retrySetup = await setup(request('/api/auth/setup', {}, retryControl));
    assert.equal(retrySetup.status, 409);
    assert.deepEqual(await retrySetup.json(), { error: 'Setup already completed', code: 'SETUP_ALREADY_COMPLETED' });
    assert.equal(retrySetup.headers.get('set-cookie'), null);
    assert.deepEqual(await dbServer.select().from(ambulatories), initialAmbulatories);

    const loginControl = await bootstrapControl();
    const loginResponse = await login(request('/api/auth/login', { username: USERNAME, password: PIN }, loginControl));
    assert.equal(loginResponse.status, 200);
    const loginBody = await loginResponse.json() as Record<string, unknown>;
    assert.equal(loginBody.id, persisted[0]?.id);
    const sessionId = cookieId(loginResponse);
    assert.ok(sessionId);
    const logout = await completeExactWebP3Logout(
        { name: 'mediflow_session', value: sessionId },
        { name: 'mediflow_auth_control', value: loginControl.controlId },
        localRequest('http://127.0.0.1/api/auth/logout', { method: 'POST' }),
    );
    assert.equal(logout.status, 204);
});

test('two independent first setups commit only one account and its settings', async () => {
    dbServer.delete(users).run();
    dbServer.delete(ambulatories).run();
    dbServer.delete(settings).where((await import('drizzle-orm')).eq(settings.key, 'clinicName')).run();
    const attempts = await Promise.all(['alpha', 'beta'].map(async name => request('/api/auth/setup', {
        username: name, password: PIN, encryptedMasterKey: 'synthetic-wrapped-key', salt: 'synthetic-salt',
        ambulatoryName: name, displayName: name,
    }, await bootstrapControl())));
    const responses = await Promise.all(attempts.map(setup));
    assert.deepEqual(responses.map(r => r.status).sort(), [200, 409]);
    const loser = responses.find(r => r.status === 409)!;
    assert.equal(cookieId(loser), null);
    assert.equal((await loser.json()).code, 'SETUP_ALREADY_COMPLETED');
    const names = dbServer.select().from(users).all().map(row => row.username);
    assert.equal(names.length, 1);
    assert.deepEqual(dbServer.select().from(ambulatories).all().map(row => row.name), names);
    assert.equal(dbServer.select().from(settings).all().find(row => row.key === 'doctorName')?.value, names[0]);
});
