import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import bcrypt from 'bcryptjs';
import { readAgentCredential, readAgentRegistration } from '../../../../packages/agent-client/src/credentials.ts';
import { syntheticWebClientRequest } from '@/lib/security/loopback-ingress-test-fixture';

const directory = realpathSync(mkdtempSync(join(tmpdir(), 'mediflow-local-kit-route-')));
process.env.MEDIFLOW_DATA_DIR = directory;
process.env.MEDIFLOW_E2E_DISABLE_LEGACY_COPY = '1';
const nextEnvironmentBaseline = 'next/dist/server/node-environment-baseline.js';
await import(nextEnvironmentBaseline);
const { workAsyncStorage } = await import('next/dist/server/app-render/work-async-storage.external.js');
const { workUnitAsyncStorage } = await import('next/dist/server/app-render/work-unit-async-storage.external.js');
const { createRequestStoreForAPI } = await import('next/dist/server/async-storage/request-store.js');
const { NextRequest } = await import('next/server.js');
const { dbServer, openDbServer } = await import('@/lib/db-server');
const { readSqliteArchiveGeneration, rotateSqliteArchiveGeneration } = await import('@/lib/archive-generation');
const { issueSyntheticWebSessionContext, retireSyntheticWebSession } = await import('@/lib/security/web-auth-lifecycle-owner-test-fixture');
const { GET, POST, PUT } = await import('./route.ts');
const registrationRoutes = await import('../registrations/route.ts');
const mandateRoutes = await import('../route.ts');
const { createAgentMandateStore } = await import('@/lib/agent-mandate-store');
const { createAgentPairingStore } = await import('@/lib/agent-pairing-store');
const { createAgentRegistrationStore } = await import('@/lib/agent-registration-store');
const { LOCAL_KIT_CONTEXT_DIR_NAME } = await import('@/lib/security/agent-local-kit-files');
const { isTrustedWebMutationRequest } = await import('@/lib/security/request-transport');

const database = openDbServer();
const generation = readSqliteArchiveGeneration(database);
const origin = 'http://127.0.0.1:49182';
const route = '/api/agent-mandates/local-kit';
const pin = ['2', '4', '6', '8'].join('');
const wrongPin = ['8', '6', '4', '2'].join('');
const actor = { id: 'synthetic-kit-actor', username: ['synthetic', 'kit', 'account'].join('-'), role: 'admin' };
database.prepare('INSERT INTO users(id,username,role,password_hash,encrypted_master_key,salt) VALUES (?,?,?,?,?,?)')
    .run(actor.id, actor.username, actor.role, await bcrypt.hash(pin, 4), 'synthetic-wrapped-master', 'synthetic-salt');
test.after(() => {
    dbServer.$client.close();
    rmSync(directory, { recursive: true, force: true });
});

function session(t: TestContext) {
    const context = issueSyntheticWebSessionContext(actor, randomUUID());
    t.after(() => retireSyntheticWebSession(context.session));
    return context;
}

const kitHandlers = { GET, POST, PUT };
const registrationHandlers = { DELETE: registrationRoutes.DELETE, LIST: registrationRoutes.GET, EXTEND: registrationRoutes.POST, PATCH: registrationRoutes.PATCH };
const handlers = { ...kitHandlers, ...registrationHandlers, REVOKE_MANDATE: mandateRoutes.DELETE };

function request(method: keyof typeof handlers, context: ReturnType<typeof session>, controlId = context.controlId, body?: unknown,
    headers: Record<string, string> = {}, whenRead?: () => void) {
    const endpoint = method === 'REVOKE_MANDATE' ? '/api/agent-mandates' : method in registrationHandlers ? '/api/agent-mandates/registrations' : route;
    const request = new NextRequest(syntheticWebClientRequest(origin + endpoint, {
        method: method === 'LIST' ? 'GET' : method === 'EXTEND' ? 'POST' : method === 'REVOKE_MANDATE' ? 'DELETE' : method,
        headers: {
            'Content-Type': 'application/json',
            Origin: origin,
            Host: new URL(origin).host,
            'Sec-Fetch-Site': 'same-origin',
            'x-mediflow-archive-generation': generation,
            Cookie: `mediflow_session=${context.session.id}; mediflow_auth_control=${controlId}`,
            ...headers,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
    }));
    assert.equal(isTrustedWebMutationRequest(request), headers.Origin === undefined, 'the synthetic request must have the route’s same-origin mutation headers');
    const { body: payload } = request;
    if (whenRead) Object.defineProperty(request, 'body', { get() { whenRead(); return payload; } });
    const store = createRequestStoreForAPI(request, request.nextUrl, { tags: [], expirationsByCacheKind: new Map() },
        undefined, undefined, undefined);
    return workAsyncStorage.run({ route: endpoint, page: endpoint, isStaticGeneration: false } as never, () =>
        workUnitAsyncStorage.run(store, () => handlers[method](request)));
}

async function connectionInput(operations = ['visita.nota']) {
    const kitPath = mkdtempSync(join(directory, 'kit-'));
    const credentials = join(kitPath, '.agente');
    const deposito = JSON.stringify({ origine: origin, credenziali: credentials, agente: null });
    writeFileSync(join(kitPath, 'deposito.json'), deposito, { mode: 0o600 });
    const keys = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
    const publicKey = Buffer.from(await crypto.subtle.exportKey('raw', keys.publicKey)).toString('base64');
    const mandate = { id: randomUUID(), durationMs: 43_200_000, operations, provider: 'openai',
        allowsClinicalEgress: true, publicKey, wrappedPrivateKey: 'ENC:' + 'A'.repeat(16) + ':' + 'A'.repeat(64) };
    return { credentials, deposito, body: { kitPath, mandate, pin } };
}

function registrationState() {
    return {
        mandates: database.prepare('SELECT id, revoked_at FROM agent_mandates ORDER BY id').all(),
        clients: database.prepare('SELECT id, mandate_ref, revoked_at FROM agent_clients ORDER BY id').all(),
        registrations: database.prepare('SELECT id, current_mandate_ref, revoked_at FROM agent_registrations ORDER BY id')
            .all() as { id: string; current_mandate_ref: string | null; revoked_at: number | null }[],
        grants: database.prepare('SELECT agent_ref, mandate_ref, unlock_ref FROM agent_unlock_grants ORDER BY mandate_ref')
            .all() as { agent_ref: string; mandate_ref: string; unlock_ref: string }[],
    };
}

test('POST denies a retired session and a mismatched control without changing the kit or the archive', async t => {
    const context = session(t);
    const other = session(t);
    const retired = session(t);
    retireSyntheticWebSession(retired.session);
    const before = registrationState();
    for (const [credential, control] of [[context, other.controlId], [retired, retired.controlId]] as const) {
        const { deposito, body } = await connectionInput();
        const response = await request('POST', credential, control, body);
        assert.equal(response.status, 403);
        assert.deepEqual(registrationState(), before);
        assert.deepEqual(readdirSync(body.kitPath), ['deposito.json']);
        assert.equal(readFileSync(join(body.kitPath, 'deposito.json'), 'utf8'), deposito);
    }
});

test('POST preserves the path and unreadable deposit errors even with a wrong PIN', async t => {
    const context = session(t);
    const { body } = await connectionInput();
    const before = registrationState();
    const attempts = database.prepare('SELECT failed_login_attempts FROM users WHERE id = ?').pluck();
    const previousAttempts = attempts.get(actor.id);
    const failPost = async (kitPath: string) => {
        const response = await request('POST', context, context.controlId, { ...body, kitPath, pin: wrongPin });
        assert.equal(response.status, 400);
        assert.equal((await response.json()).code, 'LOCAL_KIT_PATH_INVALID');
    };

    await failPost(join(body.kitPath, 'missing'));
    const depositPath = join(body.kitPath, 'deposito.json');
    const invalidCredentialsPath = JSON.stringify({ origine: origin, credenziali: join(directory, 'elsewhere'), agente: null });
    writeFileSync(depositPath, invalidCredentialsPath);
    await failPost(body.kitPath);
    assert.deepEqual(readdirSync(body.kitPath), ['deposito.json']);
    assert.equal(readFileSync(depositPath, 'utf8'), invalidCredentialsPath);

    const unreadableDeposit = '{';
    writeFileSync(depositPath, unreadableDeposit);
    await failPost(body.kitPath);
    assert.deepEqual(readdirSync(body.kitPath), ['deposito.json']);
    assert.equal(readFileSync(depositPath, 'utf8'), unreadableDeposit);
    assert.deepEqual(registrationState(), before);
    assert.equal(attempts.get(actor.id), previousAttempts);
});

test('PUT checks session control before saving and never prepares the credentials directory', async t => {
    const context = session(t);
    const other = session(t);
    const { body, deposito } = await connectionInput();
    const { kitPath } = body;
    const before = registrationState();
    const currentKit = async () => (await (await request('GET', context)).json()).kitPath;
    const previousKit = await currentKit();
    assert.equal((await request('PUT', context, other.controlId, { kitPath })).status, 403);
    assert.equal(await currentKit(), previousKit);
    assert.deepEqual(readdirSync(kitPath), ['deposito.json']);

    const saved = await request('PUT', context, context.controlId, { kitPath });
    assert.equal(saved.status, 200);
    assert.equal((await saved.json()).kitPath, kitPath);
    assert.equal(await currentKit(), kitPath);
    assert.deepEqual(readdirSync(kitPath), ['deposito.json']);
    assert.equal(readFileSync(join(kitPath, 'deposito.json'), 'utf8'), deposito);
    assert.deepEqual(registrationState(), before);
});

test('a refused mandate leaves the kit path, the filesystem and the audit unchanged', async t => {
    const context = session(t);
    const { body, deposito } = await connectionInput();
    const before = registrationState();
    const currentKit = async () => (await (await request('GET', context)).json()).kitPath;
    const previousPath = await currentKit();
    const settingUpdates = database.prepare("SELECT count(*) FROM audit_events WHERE event_type='settings.updated'").pluck();
    const previousUpdates = settingUpdates.get();
    const denied = await request('POST', context, context.controlId, {
        ...body,
        mandate: { ...body.mandate, allowsClinicalEgress: false },
    });

    assert.equal(denied.status, 403);
    assert.deepEqual(readdirSync(body.kitPath), ['deposito.json']);
    assert.equal(readFileSync(join(body.kitPath, 'deposito.json'), 'utf8'), deposito);
    assert.equal(await currentKit(), previousPath);
    assert.equal(settingUpdates.get(), previousUpdates);
    assert.deepEqual(registrationState(), before);
});

test('the real local kit route rejects a wrong PIN, then connects and renews the same registration', async t => {
    const context = session(t);
    const other = session(t);
    const retired = session(t);
    retireSyntheticWebSession(retired.session);
    const { credentials, deposito, body } = await connectionInput();
    assert.equal((await request('GET', context)).status, 200, 'the active fixture session must be admitted by the real route');

    const before = registrationState();
    const failedLoginEvents = database.prepare("SELECT count(*) FROM audit_events WHERE event_type = 'auth.login.failed'").pluck();
    const previousFailures = Number(failedLoginEvents.get());
    const lockout = database.prepare('SELECT failed_login_attempts, locked_until FROM users WHERE id = ?');
    const rejected = await request('POST', context, context.controlId, { ...body, pin: wrongPin });
    t.diagnostic(`Wrong PIN returned HTTP ${rejected.status}`);
    assert.equal(rejected.status, 403, 'an admitted POST with a wrong PIN must be denied');
    assert.equal((await rejected.json()).code, 'AGENT_LOCAL_KIT_DENIED');
    assert.deepEqual(registrationState(), before);
    const kitEntriesAfterWrongPin = readdirSync(body.kitPath);
    assert.equal(readFileSync(join(body.kitPath, 'deposito.json'), 'utf8'), deposito);
    assert.deepEqual(lockout.get(actor.id), { failed_login_attempts: 1, locked_until: null });
    assert.equal(failedLoginEvents.get(), previousFailures + 1);

    const response = await request('POST', context, context.controlId, body);
    t.diagnostic(`Correct PIN returned HTTP ${response.status}`);
    assert.equal(response.status, 201, 'the authenticated POST with a valid PIN must connect');
    assert.deepEqual(lockout.get(actor.id), { failed_login_attempts: 0, locked_until: null });
    const { agentRef, mandateRef, expiresAt } = await response.json();
    assert.equal(mandateRef, body.mandate.id);
    assert.ok(typeof agentRef === 'string');

    await t.test('POST connects with the host PIN and writes credentials usable by the agent client', () => {
        const access = readAgentCredential(credentials, agentRef);
        assert.ok(access, 'the agent client must find the credential written by POST');
        assert.equal(access.mandateRef, mandateRef);
        assert.equal(access.expiresAt, expiresAt);
        assert.equal(access.origin, origin);
        assert.ok(readAgentRegistration(credentials, agentRef));
        assert.deepEqual(database.prepare('SELECT id, revoked_at FROM agent_mandates WHERE id=?').get(mandateRef),
            { id: mandateRef, revoked_at: null });
    });

    await t.test('PATCH persists the current control’s renewal and denies foreign and retired controls without writes', async () => {
        const before = registrationState();
        const kitSnapshot = () => readdirSync(body.kitPath, { recursive: true, withFileTypes: true }).map(entry => {
            const path = join(entry.parentPath, entry.name);
            return entry.isDirectory() ? path : path + ':' + createHash('sha256').update(readFileSync(path)).digest('hex');
        }).sort();
        const kitBeforeRenewal = kitSnapshot();

        for (const control of [other.controlId, retired.controlId]) {
            assert.equal((await request('PATCH', context, control, { id: agentRef })).status, 403);
            assert.deepEqual(registrationState(), before);
            assert.deepEqual(kitSnapshot(), kitBeforeRenewal);
        }

        assert.equal((await request('PATCH', context, context.controlId, { id: agentRef })).status, 200);
        assert.deepEqual(kitSnapshot(), kitBeforeRenewal);
        const renewed = registrationState();
        assert.equal(renewed.grants.length, before.grants.length + 1, 'PATCH must persist an unlock grant');
        const grant = renewed.grants.find(row => row.agent_ref === agentRef && !before.grants.some(prior => prior.mandate_ref === row.mandate_ref));
        assert.ok(grant, 'the persisted grant must belong to this kit');
        assert.ok(grant.unlock_ref.length > 0);
        assert.notEqual(grant.mandate_ref, body.mandate.id);
        assert.equal(renewed.mandates.length, before.mandates.length + 1);
        assert.deepEqual(renewed.registrations, before.registrations.map(row => row.id === agentRef
            ? { id: agentRef, current_mandate_ref: grant.mandate_ref, revoked_at: null } : row));

        assert.equal((await request('PATCH', retired, retired.controlId, { id: agentRef })).status, 403);
        assert.deepEqual(registrationState(), renewed);
        assert.deepEqual(kitSnapshot(), kitBeforeRenewal);
    });

    await t.test('a wrong PIN must leave no new directory in the kit', () => {
        assert.deepEqual(kitEntriesAfterWrongPin, ['deposito.json']);
    });

    await t.test('revoking the local kit registration also removes its files', async () => {
        const contextDir = join(body.kitPath, LOCAL_KIT_CONTEXT_DIR_NAME);
        mkdirSync(contextDir, { mode: 0o700 });
        writeFileSync(join(contextDir, 'a'.repeat(64) + '.json'), 'synthetic context', { mode: 0o600 });

        const response = await request('DELETE', context, context.controlId, { id: agentRef });
        assert.equal(response.status, 200);
        assert.equal((await (await request('GET', context)).json()).connected, false);
        assert.deepEqual(readdirSync(contextDir), []);
        assert.deepEqual(readdirSync(credentials), []);
        assert.equal(JSON.parse(readFileSync(join(body.kitPath, 'deposito.json'), 'utf8')).agente, null);
    });
});

const historical = ['visita.apri', 'visita.nota', 'visita.chiudi'] as const;
const allergy = 'visita.proponi.allergia';

async function connectedKit(context: ReturnType<typeof session>) {
    const { credentials, body } = await connectionInput([...historical]);
    const response = await request('POST', context, context.controlId, body);
    assert.equal(response.status, 201);
    const { agentRef: id } = await response.json();
    const registration = readAgentRegistration(credentials, id), first = readAgentCredential(credentials, id);
    assert.ok(registration && first);
    const files = () => readdirSync(body.kitPath, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile())
        .map(entry => readFileSync(join(entry.parentPath, entry.name), 'utf8')).sort();
    return { id, name: 'Codex · Ambulatorio', token: registration.token, first: first.token, files, mandateRef: body.mandate.id, kitPath: body.kitPath, credentials };
}

async function pairedAgent(provider: 'openai' | 'anthropic' = 'openai') {
    const { body: { mandate } } = await connectionInput();
    const template = createAgentMandateStore(database).create({ ...mandate, operations: [...historical], provider }, actor.id, generation);
    const pairings = createAgentPairingStore(database);
    const { request: { id, code }, claim } = pairings.request('Agente abbinato a mano', [...historical]);
    pairings.approve(id, code, template.id, actor.id, generation, true);
    const credential = database.transaction(() => createAgentRegistrationStore(database).registrationCredential(id, claim)).immediate();
    assert.ok(credential);
    return { id, name: 'Agente abbinato a mano', token: credential.token, first: null, files: () => [], mandateRef: template.id };
}

for (const [agent, register] of [['il kit collegato', connectedKit], ['un agente abbinato a mano', () => pairedAgent()]] as const) test(`il PIN del medico aggiunge un permesso e ${agent} resta lo stesso`, async t => {
    const context = session(t), other = session(t);
    const { id, name, token, first, files } = await register(context);
    const registrations = createAgentRegistrationStore(database), pairings = createAgentPairingStore(database);
    const principal = (bearer: string) => database.transaction(() => registrations.principal(bearer)).immediate();
    const listed = async () => {
        const response = await request('LIST', context);
        assert.equal(response.status, 200);
        const rows: unknown = await response.json();
        assert.ok(Array.isArray(rows));
        return rows.filter(row => row.id === id).map(({ name, addable }) => ({ name, addable }));
    };
    const attempts = database.prepare('SELECT failed_login_attempts FROM users WHERE id=?').pluck();
    const before = registrationState(), stored = files();
    assert.deepEqual(await listed(), [{ name, addable: ['visita.proponi.controllo', allergy] }]);
    const refuse = async (status: number, body: unknown, controlId = context.controlId, headers = {}) => {
        const response = await request('EXTEND', context, controlId, body, headers);
        assert.equal(response.status, status, JSON.stringify([body, headers]));
        assert.deepEqual(registrationState(), before);
    };
    const gesture = { id, operations: [allergy], pin };
    for (const body of [{ id, operations: [allergy] }, { ...gesture, pin: '' }, { ...gesture, pin: null }, { ...gesture, extra: true },
        { ...gesture, id: 'non-un-id' }, { ...gesture, operations: [] }, { ...gesture, operations: [allergy, allergy] },
        { ...gesture, operations: ['visita.proponi.futuro'] }]) await refuse(400, body);
    await refuse(403, gesture, other.controlId);
    for (const headers of [{ 'x-mediflow-archive-generation': 'generazione-precedente' }, { Authorization: 'Bearer ' + token },
        { Origin: 'http://localhost:8080' }]) await refuse(403, gesture, context.controlId, headers);
    assert.equal(attempts.get(actor.id), 0);
    await refuse(403, { ...gesture, pin: wrongPin });
    assert.equal(attempts.get(actor.id), 1);
    for (const operations of [['chat.codex'], [allergy, 'chat.codex'], ['visita.proponi.terapia']]) await refuse(403, { ...gesture, operations });
    if (first) assert.equal(database.transaction(() => pairings.principal(first)).immediate()?.agentRef, id);

    const response = await request('EXTEND', context, context.controlId, gesture);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { status: 'extended' });
    assert.deepEqual(files(), stored);
    assert.deepEqual(await listed(), [{ name, addable: ['visita.proponi.controllo'] }]);
    const issued = registrations.retrieve(token);
    assert.equal(issued.agentRef, id);
    assert.equal(issued.expiresAt - issued.issuedAt, 86_400_000);
    assert.deepEqual(principal(issued.token)?.operations, [...historical, allergy]);
    if (first) assert.equal(database.transaction(() => pairings.principal(first)).immediate(), null);

    const extended = registrationState();
    assert.equal((await request('EXTEND', context, context.controlId, gesture)).status, 200);
    assert.deepEqual(registrationState(), extended);
    assert.equal((await request('DELETE', context, context.controlId, { id })).status, 200);
    assert.deepEqual(await listed(), [{ name, addable: [] }]);
    const revoked = registrationState();
    assert.equal((await request('EXTEND', context, context.controlId, gesture)).status, 403);
    assert.deepEqual(registrationState(), revoked);
});

test('«Rinnova» vale per il solo agente scelto: Codex e Claude restano separati, e chi è revocato non si rinnova', async t => {
    const context = session(t), other = session(t);
    const codex = await connectedKit(context), claude = await pairedAgent('anthropic');
    const registrations = createAgentRegistrationStore(database);
    const currentOf = (id: string) => registrationState().registrations.find(row => row.id === id)?.current_mandate_ref;
    const listed = async (id: string) => (await (await request('LIST', context)).json()).find((row: { id: string }) => row.id === id);
    const renew = (body: unknown, controlId = context.controlId, headers = {}) => request('PATCH', context, controlId, body, headers);
    const refuse = async (status: number, ...args: Parameters<typeof renew>) => {
        const before = registrationState();
        assert.equal((await renew(...args)).status, status);
        assert.deepEqual(registrationState(), before);
    };
    assert.equal((await listed(claude.id)).expiresAt, null);
    for (const body of [{}, { id: 'non-un-id' }, { id: claude.id, operations: [allergy] }]) await refuse(400, body);
    await refuse(403, { id: randomUUID() });
    await refuse(403, { id: claude.id }, other.controlId);
    await refuse(403, { id: claude.id }, context.controlId, { Origin: 'http://localhost:8080' });

    assert.equal((await renew({ id: claude.id })).status, 200);
    assert.equal(currentOf(codex.id), null);
    const issued = registrations.retrieve(claude.token), first = currentOf(claude.id);
    const principal = database.transaction(() => registrations.principal(issued.token)).immediate();
    assert.deepEqual([principal?.modelProvider, principal?.allowsClinicalEgress, principal?.operations], ['anthropic', true, [...historical]]);
    assert.equal((await listed(claude.id)).expiresAt, issued.expiresAt);

    assert.equal((await renew({ id: codex.id })).status, 200);
    assert.ok(currentOf(codex.id));
    assert.equal(currentOf(claude.id), first);

    createAgentMandateStore(database).revoke(issued.mandateRef, actor.id, generation);
    assert.equal((await listed(claude.id)).expiresAt, null);
    assert.equal((await renew({ id: claude.id })).status, 200);
    assert.notEqual(currentOf(claude.id), first);

    const beforeRevocation = registrationState();
    assert.equal((await request('DELETE', context, context.controlId, { id: claude.id, pendingVisits: 1 })).status, 409);
    assert.deepEqual(registrationState(), beforeRevocation);
    assert.equal((await request('DELETE', context, context.controlId, { id: claude.id, pendingVisits: 0 })).status, 200);
    await refuse(403, { id: claude.id });
    assert.throws(() => registrations.retrieve(claude.token), /AGENT_MANDATE_DENIED/);
    assert.equal(registrations.retrieve(codex.token).agentRef, codex.id);
});

test('la revoca del mandato ferma l’app che ha approvato e chiede conferma se le app sono cambiate', async t => {
    const context = session(t), claude = await pairedAgent('anthropic'), other = await pairedAgent('anthropic');
    const registrations = createAgentRegistrationStore(database);
    for (const { id } of [claude, other]) assert.equal((await request('PATCH', context, context.controlId, { id })).status, 200);
    const revoke = (body: unknown, headers = {}) => request('REVOKE_MANDATE', context, context.controlId, body, headers);
    const before = registrationState(), id = claude.mandateRef;
    for (const [status, body, headers] of [
        [400, {}, {}], [400, { id, agents: claude.id }, {}], [400, { id, agents: [claude.id], extra: true }, {}],
        [409, { id }, {}], [409, { id, agents: [other.id] }, {}],
        [403, { id, agents: [claude.id] }, { Origin: 'http://localhost:8080' }], [403, { id: randomUUID(), agents: [] }, {}],
    ] as const) {
        assert.equal((await revoke(body, headers)).status, status);
        assert.deepEqual(registrationState(), before);
    }
    assert.equal(registrations.retrieve(claude.token).agentRef, claude.id);
    assert.equal((await revoke({ id, agents: [claude.id] })).status, 200);
    const after = registrationState();
    assert.throws(() => registrations.retrieve(claude.token), /AGENT_MANDATE_DENIED/);
    assert.equal((await request('PATCH', context, context.controlId, { id: claude.id })).status, 403);
    assert.equal(registrations.retrieve(other.token).agentRef, other.id);
    assert.equal((await revoke({ id, agents: [claude.id] })).status, 200);
    assert.deepEqual(registrationState(), after);
});

test('revocare il mandato del kit lo scollega e ne toglie i file; se la pulizia fallisce resta da completare', async t => {
    const context = session(t);
    const previous = await (await request('GET', context)).json();
    assert.equal((await request('DELETE', context, context.controlId, { id: previous.agentRef })).status, 200);
    t.after(() => database.exec('DROP TRIGGER IF EXISTS synthetic_cleanup_failure'));
    for (const failure of ['nessuno', 'file', 'archivio']) {
        const kit = await connectedKit(context), deposito = join(kit.kitPath, 'deposito.json'), original = readFileSync(deposito, 'utf8');
        assert.equal((await request('PATCH', context, context.controlId, { id: kit.id })).status, 200);
        if (failure === 'file') writeFileSync(deposito, '{');
        if (failure === 'archivio') database.exec("CREATE TRIGGER synthetic_cleanup_failure BEFORE DELETE ON settings BEGIN SELECT RAISE(ABORT, 'synthetic'); END");
        const revoked = await request('REVOKE_MANDATE', context, context.controlId, { id: kit.mandateRef, agents: [kit.id] });
        assert.equal(revoked.status, 200, `guasto: ${failure}`);
        assert.deepEqual(await revoked.json(), { status: 'revoked', cleanupPending: failure !== 'nessuno' });
        assert.throws(() => createAgentRegistrationStore(database).retrieve(kit.token), /AGENT_MANDATE_DENIED/);
        const status = await (await request('GET', context)).json();
        assert.deepEqual([status.connected, status.cleanupPending], [false, failure === 'nessuno' ? undefined : true]);
        if (failure !== 'nessuno') {
            writeFileSync(deposito, original);
            database.exec('DROP TRIGGER IF EXISTS synthetic_cleanup_failure');
            assert.equal((await request('DELETE', context, context.controlId, { id: kit.id })).status, 200);
        }
        assert.equal((await (await request('GET', context)).json()).cleanupPending, undefined);
        assert.deepEqual(readdirSync(kit.credentials), []);
        assert.equal(JSON.parse(readFileSync(deposito, 'utf8')).agente, null);
    }
});

test('la sessione chiusa mentre arriva la richiesta di rinnovo non emette un mandato', async t => {
    const { id } = await pairedAgent(), context = session(t), before = registrationState();
    let closed = false;
    const response = await request('PATCH', context, context.controlId, { id }, {}, () => {
        closed = true;
        retireSyntheticWebSession(context.session);
    });
    assert.equal(closed, true, 'la rotta deve aver letto la richiesta');
    assert.equal(response.status, 403);
    assert.deepEqual(registrationState(), before);
});

test('la sessione chiusa o l’archivio sostituito durante la verifica del PIN non aggiungono permessi', async t => {
    let interrupt: (() => void) | null = null;
    database.function('synthetic_pin_checked', () => { if (interrupt) queueMicrotask(interrupt); interrupt = null; return 1; });
    database.exec(`CREATE TRIGGER synthetic_pin_checked AFTER UPDATE OF failed_login_attempts ON users BEGIN SELECT synthetic_pin_checked(); END`);
    const { id } = await pairedAgent();
    const before = registrationState();
    const closing = session(t), replaced = session(t);
    for (const [context, action] of [
        [closing, () => retireSyntheticWebSession(closing.session)],
        [replaced, () => { database.transaction(() => rotateSqliteArchiveGeneration(database)).immediate(); }],
    ] as const) {
        interrupt = action;
        const response = await request('EXTEND', context, context.controlId, { id, operations: [allergy], pin });
        assert.equal(interrupt, null, 'il PIN giusto deve essere stato verificato');
        assert.equal(response.status, 403);
        assert.deepEqual(registrationState(), before);
    }
});
