import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { Socket } from 'node:net';
import { createRequire } from 'node:module';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test, { after } from 'node:test';
import { z } from 'zod';
import { bindSyntheticArchiveSessions, issueSyntheticWebSession, retireSyntheticWebSession } from './security/web-auth-lifecycle-owner-test-fixture';
import { retire } from './security/web-auth-lifecycle-owner-adapter';
import { startFakeLocalVoice } from './local-voice/fake-service.test-support.ts';
import { createLocalVoiceBridge } from './local-voice/web-bridge';

const load = createRequire(import.meta.url);
const dataDir = mkdtempSync(join(tmpdir(), 'mediflow-local-voice-route-'));
process.env.MEDIFLOW_DATA_DIR = dataDir;
const caller: { session: ReturnType<typeof issueSyntheticWebSession> | null } = { session: null };
(globalThis as unknown as Record<symbol, typeof caller>)[Symbol.for(dataDir)] = caller;
const authPath = join(dataDir, 'auth.cjs');
writeFileSync(authPath, `const state=globalThis[Symbol.for(${JSON.stringify(dataDir)})];
exports.requireSession=async()=>state.session;
exports.unauthorizedResponse=()=>Response.json({error:'Unauthorized'},{status:401});`, { mode: 0o600 });
const { registerHooks } = load('node:module') as {
    registerHooks: (hooks: { resolve: (specifier: string, context: unknown, next: (specifier: string, context: unknown) => { url: string }) => { url: string; shortCircuit?: boolean } }) => { deregister: () => void };
};
const hooks = registerHooks({ resolve(specifier, context, next) {
    return specifier === '@/lib/security/server-auth' ? { url: pathToFileURL(authPath).href, shortCircuit: true } : next(specifier, context);
} });
const generation = bindSyntheticArchiveSessions();
const newSession = (user: string) => issueSyntheticWebSession({ id: user, username: user, role: 'clinician' }, crypto.randomUUID());
const USER_A = newSession('voice-user-a');
const USER_B = newSession('voice-user-b');
const root = load('../app/api/local-voice/route.ts') as typeof import('../app/api/local-voice/route.ts');
const item = load('../app/api/local-voice/[id]/route.ts') as typeof import('../app/api/local-voice/[id]/route.ts');
const commands = load('../app/api/local-voice/[id]/commands/route.ts') as typeof import('../app/api/local-voice/[id]/commands/route.ts');
const audio = load('../app/api/local-voice/[id]/audio/route.ts') as typeof import('../app/api/local-voice/[id]/audio/route.ts');
const model = load('../app/api/local-voice/model/route.ts') as typeof import('../app/api/local-voice/model/route.ts');

const secret = crypto.randomBytes(32).toString('hex');
const lines = [
    { speaker: 'doctor' as const, text: 'Buongiorno, come va la pressione?' },
    { speaker: 'patient' as const, text: 'Bene, prendo il Ramipli ogni mattina.' },
];
const fake = await startFakeLocalVoice({ secret, lines, drugSuggestions: [{ original: 'Ramipli', replacement: 'Ramipril' }] });
process.env.MEDIFLOW_LOCAL_VOICE_URL = fake.url;
process.env.MEDIFLOW_LOCAL_VOICE_SECRET = secret;

after(async () => {
    hooks.deregister();
    await fake.close();
    process.once('exit', () => rmSync(dataDir, { recursive: true, force: true }));
});

const PATIENT_A = 'paziente:11111111-1111-4111-8111-111111111111';
const PATIENT_B = 'paziente:22222222-2222-4222-8222-222222222222';
const visit = crypto.randomUUID();
const scope = { session: USER_A.id, visit };
const BASE = 'http://127.0.0.1:3000';

function page(path: string, init: { method?: string; body?: BodyInit; json?: unknown; headers?: Record<string, string> } = {}) {
    const method = init.method ?? 'GET';
    const headers: Record<string, string> = { 'x-mediflow-voice-visit': visit, host: '127.0.0.1:3000', 'sec-fetch-site': 'same-origin', ...(method === 'GET' ? {} : { origin: BASE, 'x-mediflow-archive-generation': generation }) };
    if (init.json !== undefined) headers['content-type'] = 'application/json';
    if (init.body !== undefined) headers['content-type'] = 'application/octet-stream';
    return new Request(`${BASE}${path}`, { method, body: init.json !== undefined ? JSON.stringify(init.json) : init.body, headers: { ...headers, ...init.headers } });
}
const params = (id: string) => ({ params: Promise.resolve({ id }) });
const as = async <T>(session: typeof caller.session, run: () => Promise<T>) => { caller.session = session; try { return await run(); } finally { caller.session = null; } };
const block = (marker: number) => { const pcm = new Int16Array(800).fill(marker); return new Uint8Array(pcm.buffer); };
const sentToService = () => fake.state.requests.length;

function diskImage(dir: string): Map<string, string> {
    const files = new Map<string, string>();
    for (const name of readdirSync(dir, { recursive: true }) as string[]) {
        const path = join(dir, name);
        if (statSync(path).isFile()) files.set(name, crypto.createHash('sha256').update(readFileSync(path)).digest('hex'));
    }
    return files;
}

test('refuses callers without a Web session, from another origin or channel, before reaching the service', async () => {
    const before = sentToService();
    assert.equal((await as(null, () => root.GET(page(`/api/local-voice?subject=${PATIENT_A}`)))).status, 401);
    assert.equal((await as(null, () => root.POST(page('/api/local-voice', { method: 'POST', json: { subject: PATIENT_A, mode: 'visit' } })))).status, 401);
    assert.equal((await as({ ...USER_A, authChannel: 'native' }, () => root.GET(page(`/api/local-voice?subject=${PATIENT_A}`)))).status, 403);
    const foreign = ['attacker', 'example'].join('.');
    const foreignOrigin = (() => { const url = new URL(BASE); url.hostname = foreign; return url.origin; })();
    const cases = [
        page('/api/local-voice', { method: 'POST', json: { subject: PATIENT_A, mode: 'visit' }, headers: { origin: foreignOrigin } }),
        page('/api/local-voice', { method: 'POST', json: { subject: PATIENT_A, mode: 'visit' }, headers: { 'sec-fetch-site': 'cross-site' } }),
        page(`/api/local-voice?subject=${PATIENT_A}`, { headers: { 'sec-fetch-site': 'same-site' } }),
        page(`/api/local-voice?subject=${PATIENT_A}`, { headers: { host: `${foreign}:3000` } }),
    ];
    for (const request of cases) assert.equal((await as(USER_A, () => request.method === 'GET' ? root.GET(request) : root.POST(request))).status, 403);
    const stale = page('/api/local-voice', { method: 'POST', json: { subject: PATIENT_A, mode: 'visit' }, headers: { 'x-mediflow-archive-generation': 'other' } });
    assert.equal((await as(USER_A, () => root.POST(stale))).status, 409);
    assert.equal(sentToService(), before);
});

test('a subject that is not an opaque patient or first-visit reference never reaches the service', async () => {
    const before = sentToService();
    for (const subject of ['paziente:Xdemo Zcase', 'altro:12345678', '', 'paziente:../../x']) {
        assert.equal((await as(USER_A, () => root.POST(page('/api/local-voice', { method: 'POST', json: { subject, mode: 'visit' } })))).status, 400);
    }
    assert.equal(sentToService(), before);
});

test('availability: service absent, model missing, ready', async () => {
    assert.deepEqual(await createLocalVoiceBridge({ endpoint: () => null, platform: 'linux' }).status(scope, PATIENT_A), { status: 200, body: { availability: 'unsupported', session: null } });
    assert.deepEqual(await createLocalVoiceBridge({ endpoint: () => null, platform: 'darwin' }).status(scope, PATIENT_A), { status: 200, body: { availability: 'off', session: null } });
    const silent = createLocalVoiceBridge({ endpoint: () => ({ url: 'http://127.0.0.1:9', secret }), platform: 'darwin' });
    assert.deepEqual((await silent.status(scope, PATIENT_A)).body, { availability: 'off', session: null });
    const impostor = createLocalVoiceBridge({ endpoint: () => ({ url: fake.url, secret: crypto.randomBytes(32).toString('hex') }) });
    assert.deepEqual((await impostor.status(scope, PATIENT_A)).body, { availability: 'off', session: null });

    fake.state.model = 'missing';
    const missing = await as(USER_A, () => root.GET(page(`/api/local-voice?subject=${PATIENT_A}`)));
    assert.equal(missing.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await missing.json(), { availability: 'model-missing', session: null });
    const refused = await as(USER_A, () => root.POST(page('/api/local-voice', { method: 'POST', json: { subject: PATIENT_A, mode: 'visit' } })));
    assert.equal(refused.status, 503);
    assert.deepEqual(await refused.json(), { error: 'model-missing' });
    fake.state.model = 'ready';
    assert.deepEqual(await (await as(USER_A, () => root.GET(page(`/api/local-voice?subject=${PATIENT_A}`)))).json(), { availability: 'ready', session: null });
});

test('a visit goes through in order, reaches only its user and its subject, and leaves nothing on disk', async (t) => {
    const addresses: string[] = [];
    const servicePort = new URL(fake.url).port;
    const connect = Socket.prototype.connect;
    t.mock.method(Socket.prototype, 'connect', function(this: Socket, ...args: unknown[]) {
        const options = Array.isArray(args[0]) ? args[0][0] : args[0];
        const target = options as { host?: string; port?: number };
        const address = `${target?.host}:${target?.port}`;
        addresses.push(address);
        if (address !== `127.0.0.1:${servicePort}`) throw new Error('Unexpected connection in local voice');
        return Reflect.apply(connect, this, args);
    });
    const disk = diskImage(dataDir);
    const created = await as(USER_A, () => root.POST(page('/api/local-voice', { method: 'POST', json: { subject: PATIENT_A, mode: 'visit', vocabulary: ['Ramipril', 7, 'Ramipril'] } })));
    assert.equal(created.status, 200);
    const session = await created.json() as { id: string; subject: string; state: string };
    assert.equal(session.subject, PATIENT_A);
    assert.equal(session.state, 'ready');
    assert.equal((session as unknown as { nextSequence: number }).nextSequence, 0);
    assert.deepEqual((fake.state.session as unknown as { vocabulary: string[] }).vocabulary, ['Ramipril']);
    const started = await as(USER_A, () => item.GET(page(`/api/local-voice/${session.id}?subject=${PATIENT_A}`), params(session.id)));
    assert.equal((await started.json() as { state: string }).state, 'preparing');

    const send = (seq: number, marker: number, subject = PATIENT_A, user = USER_A) =>
        as(user, () => audio.POST(page(`/api/local-voice/${session.id}/audio?subject=${subject}&seq=${seq}`, { method: 'POST', body: block(marker) }), params(session.id)));
    assert.equal((await send(0, 100)).status, 202);
    const [early, second] = await Promise.all([send(2, 300), send(1, 200)]);
    assert.equal(second.status, 202);
    assert.equal(early.status, 409);
    assert.equal((await send(2, 300)).status, 202);
    const repeated = await send(1, 200);
    assert.equal(repeated.status, 202);
    assert.deepEqual(await repeated.json(), { sequence: 1, repeated: true, expected: 3 });
    assert.deepEqual(fake.state.blocks.map((item) => new Int16Array(item.buffer, item.byteOffset, item.byteLength / 2)[0]), [100, 200, 300]);
    assert.equal((await send(3, 400, PATIENT_B)).status, 404);
    assert.equal((await send(3, 400, PATIENT_A, USER_B)).status, 404);
    assert.equal(fake.state.blocks.length, 3);

    const command = (name: string, subject = PATIENT_A, user = USER_A) =>
        as(user, () => commands.POST(page(`/api/local-voice/${session.id}/commands`, { method: 'POST', json: { subject, command: name } }), params(session.id)));
    assert.equal((await command('pause')).status, 200);
    assert.equal((await command('resume', PATIENT_B)).status, 404);
    assert.equal((await command('resume')).status, 200);
    assert.equal((await command('start')).status, 400);
    fake.state.stopFailures = 6;
    const notYet = await command('stop');
    assert.equal(notYet.status, 503);
    assert.deepEqual(await notYet.json(), { error: 'draining' });
    assert.notEqual(fake.state.session?.state, 'review');
    assert.equal((await command('stop')).status, 200);

    const read = (subject: string, user = USER_A) => as(user, () => item.GET(page(`/api/local-voice/${session.id}?subject=${subject}`), params(session.id)));
    const review = await (await read(PATIENT_A)).json() as { review: { text: string; drugSuggestions: unknown[] } };
    assert.equal(review.review.text, 'Medico: Buongiorno, come va la pressione?\nPaziente: Bene, prendo il Ramipli ogni mattina.');
    assert.equal(review.review.drugSuggestions.length, 1);
    for (const [subject, user] of [[PATIENT_B, USER_A], [PATIENT_A, USER_B]] as const) {
        const refused = await read(subject, user);
        assert.equal(refused.status, 404);
        assert.doesNotMatch(await refused.text(), /Ramipli|Buongiorno/u);
    }

    const reopened = await read(PATIENT_A, { ...USER_A, id: USER_B.id });
    assert.equal(reopened.status, 404);
    assert.deepEqual(await reopened.json(), { error: 'session-not-found' });
    const otherVisit = crypto.randomUUID();
    for (const header of ['', 'invalid']) {
        const denied = await as(USER_A, () => item.GET(page(`/api/local-voice/${session.id}?subject=${PATIENT_A}`, {
            headers: { 'x-mediflow-voice-visit': header },
        }), params(session.id)));
        assert.equal(denied.status, 400);
    }
    const wrongVisit = await as(USER_A, () => item.GET(page(`/api/local-voice/${session.id}?subject=${PATIENT_A}`, {
        headers: { 'x-mediflow-voice-visit': otherVisit },
    }), params(session.id)));
    assert.equal(wrongVisit.status, 404);
    const forModel = await as(USER_A, () => commands.POST(page(`/api/local-voice/${session.id}/commands`, {
        method: 'POST', headers: { 'x-mediflow-voice-visit': visit }, json: { command: 'prepare-model-text', subject: PATIENT_A, consentForRecording: session.id },
    }), params(session.id)));
    assert.deepEqual([forModel.status, await forModel.json()], [400, { error: 'request' }]);
    const otherStatus = await (await as(USER_B, () => root.GET(page(`/api/local-voice?subject=${PATIENT_A}`)))).json();
    assert.deepEqual(otherStatus.session, { id: null, state: 'review', own: false, foreign: { kind: 'other-user' } });
    const elsewhere = await (await as(USER_A, () => root.GET(page(`/api/local-voice?subject=${PATIENT_B}`)))).json();
    assert.deepEqual(elsewhere.session.foreign, { kind: 'patient', subject: PATIENT_A, patientId: PATIENT_A.slice('paziente:'.length) });
    assert.equal((await as(USER_A, () => root.POST(page('/api/local-voice', { method: 'POST', json: { subject: PATIENT_B, mode: 'visit' } })))).status, 409);

    fake.state.subjectOverride = PATIENT_B;
    const swapped = await read(PATIENT_A);
    assert.equal(swapped.status, 409);
    assert.deepEqual(await swapped.json(), { error: 'subject-mismatch' });
    fake.state.subjectOverride = null;

    assert.equal((await as(USER_B, () => item.DELETE(page(`/api/local-voice/${session.id}?subject=${PATIENT_A}`, { method: 'DELETE' }), params(session.id)))).status, 404);
    assert.equal((await as(USER_A, () => item.DELETE(page(`/api/local-voice/${session.id}?subject=${PATIENT_A}`, { method: 'DELETE' }), params(session.id)))).status, 204);
    assert.equal(fake.state.session, null);
    assert.deepEqual(diskImage(dataDir), disk);
    assert.deepEqual([...new Set(addresses)], [`127.0.0.1:${servicePort}`]);
});

test('il blocco ritira solo la registrazione di quella sessione anche senza DELETE dalla pagina', async () => {
    const active = newSession('voice-user-a');
    const other = newSession('voice-user-a');
    const start = () => root.POST(page('/api/local-voice', { method: 'POST', json: { subject: PATIENT_A, mode: 'visit' } }));
    const response = await as(active, start);
    assert.equal(response.status, 200);
    const recording = z.object({ id: z.string().regex(/^[a-f0-9]{32}$/u) });
    const { id } = recording.parse(await response.json());
    const read = () => item.GET(page(`/api/local-voice/${id}?subject=${PATIENT_A}`), params(id));
    retireSyntheticWebSession(other);
    assert.equal((await as(active, read)).status, 200);
    assert.equal(retire(active, 'dispose').outcome, 'completed');
    assert.equal((await as(active, read)).status, 404);
    for (let i = 0; i < 100 && fake.state.session; i++) await new Promise(resolve => setImmediate(resolve));
    assert.equal(fake.state.session, null);
    assert.equal((await as(active, start)).status, 401);
    const next = await as(USER_B, start);
    assert.equal(next.status, 200);
    const { id: nextId } = recording.parse(await next.json());
    assert.notEqual(nextId, id);
    const discard = () => item.DELETE(page(`/api/local-voice/${nextId}?subject=${PATIENT_A}`, { method: 'DELETE' }), params(nextId));
    assert.equal((await as(USER_B, discard)).status, 204);
});

test('se l’orologio arretra la scadenza lontana non interrompe la visita appena aperta', async t => {
    const active = newSession('voice-long');
    t.mock.method(Date, 'now', () => active.expiresAt - 3_000_000_000);
    const start = () => root.POST(page('/api/local-voice', { method: 'POST', json: { subject: PATIENT_A, mode: 'visit' } }));
    assert.equal((await as(active, start)).status, 200);
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.ok(fake.state.session);
    assert.equal(retire(active, 'dispose').outcome, 'completed');
    for (let i = 0; i < 100 && fake.state.session; i++) await new Promise(resolve => setImmediate(resolve));
    assert.equal(fake.state.session, null);
});

test('la scadenza libera il servizio senza richieste dalla pagina o un nuovo accesso', async t => {
    const active = newSession('voice-expiring');
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: active.expiresAt - 2_000 });
    const start = () => root.POST(page('/api/local-voice', { method: 'POST', json: { subject: PATIENT_A, mode: 'visit' } }));
    assert.equal((await as(active, start)).status, 200);
    t.mock.timers.tick(1_999);
    assert.ok(fake.state.session);
    t.mock.timers.tick(2);
    for (let i = 0; i < 100 && fake.state.session; i++) await new Promise(resolve => setImmediate(resolve));
    assert.equal(fake.state.session, null);
});

test('a service that answers for another subject at creation is told to forget it', async () => {
    const original = fake.state.subjectOverride;
    fake.state.subjectOverride = PATIENT_B;
    const response = await as(USER_A, () => root.POST(page('/api/local-voice', { method: 'POST', json: { subject: PATIENT_A, mode: 'visit' } })));
    fake.state.subjectOverride = original;
    assert.equal(response.status, 409);
    assert.equal(fake.state.session, null);
});

test('after the Web server restarts, a session nobody can read any more neither blocks recording nor keeps its text in the service', async () => {
    const endpoint = () => ({ url: fake.url, secret });
    const before = createLocalVoiceBridge({ endpoint });
    const created = await before.create(scope, { subject: PATIENT_A, mode: 'visit' });
    assert.equal(created.status, 200);
    const id = (created.body as { id: string }).id;
    await before.snapshot(scope, id, PATIENT_A);
    assert.equal((await before.command(scope, id, PATIENT_A, 'stop')).status, 200);
    assert.equal(fake.state.session?.state, 'review');

    const restarted = createLocalVoiceBridge({ endpoint });
    assert.equal((await restarted.snapshot(scope, id, PATIENT_A)).status, 404);
    assert.deepEqual((await restarted.status(scope, PATIENT_A)).body, { availability: 'ready', session: null });
    const again = await restarted.create(scope, { subject: PATIENT_A, mode: 'visit' });
    assert.equal(again.status, 200, JSON.stringify(again.body));
    assert.notEqual((again.body as { id: string }).id, id);
    assert.notEqual(fake.state.session?.id, id);
    await restarted.discard(scope, (again.body as { id: string }).id, PATIENT_A);
    assert.equal(fake.state.session, null);
});

test('the model route asks only a launcher, refuses other callers and accepts only start and cancel', async () => {
    assert.equal((await as(null, () => model.GET(page('/api/local-voice/model')))).status, 401);
    assert.equal((await as({ ...USER_A, authChannel: 'native' }, () => model.GET(page('/api/local-voice/model')))).status, 403);
    assert.equal((await as(USER_A, () => model.POST(page('/api/local-voice/model', { method: 'POST', json: { command: 'start' }, headers: { origin: 'http://localhost:4000' } })))).status, 403);
    for (const body of [{ command: 'read' }, { command: 'start', source: 'altro-host/m.bin' }, {}]) {
        assert.equal((await as(USER_A, () => model.POST(page('/api/local-voice/model', { method: 'POST', json: body })))).status, 400);
    }
    const read = await as(USER_A, () => model.GET(page('/api/local-voice/model')));
    assert.equal(read.status, 200);
    assert.deepEqual(await read.json(), { phase: 'unavailable', received: 0, total: 0, reason: 'launcher' });
    const start = await as(USER_A, () => model.POST(page('/api/local-voice/model', { method: 'POST', json: { command: 'start' } })));
    assert.equal(start.status, 202);
    assert.equal((await start.json()).phase, 'unavailable');
});
