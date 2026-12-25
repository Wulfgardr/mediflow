import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import test, { after, beforeEach, type TestContext } from 'node:test';
import { setImmediate as settled, setTimeout as delay } from 'node:timers/promises';
import { startFakeLocalVoice } from './local-voice/fake-service.test-support.ts';
import { createLocalVoiceBridge, type LocalVoiceBridge } from './local-voice/web-bridge.ts';
import { installNetworkPatientCookieFixture, syntheticNetworkPatientAuthority } from './network-patient-authority-test-fixture.ts';

const CAPABILITY = 'network.compute.visit-draft';
const dataDir = mkdtempSync(join(process.env.MEDIFLOW_DATA_DIR!, 'visit-dictation-'));
process.env.MEDIFLOW_DATA_DIR = dataDir;
const cookies = new Map<string, string>();
const restoreHeaders = installNetworkPatientCookieFixture(dataDir, { cookies });
const { dbServer, openDbServer } = await import('./db-server.ts');
openDbServer();
const schema = await import('./schema.ts');
const { revokeNetworkPairedClient } = await import('./network-home-base-server.ts');
const { DictationError, resumeDictation, transcribeDictation } = await import('./local-voice/dictation.ts');
const { GET, POST } = await import('../app/api/v1/network/visit-dictation/route.ts');

dbServer.insert(schema.ambulatories).values([
    { id: 'studio-prova', name: 'Studio di prova', type: 'test', isDefault: true, version: 1 },
    { id: 'studio-due', name: 'Secondo studio di prova', type: 'test', isDefault: false, version: 1 },
]).onConflictDoNothing().run();
cookies.set('ambulatory_id', 'studio-prova');
const secret = crypto.randomBytes(32).toString('hex');
const fake = await startFakeLocalVoice({ secret });
process.env.MEDIFLOW_LOCAL_VOICE_URL = fake.url;
process.env.MEDIFLOW_LOCAL_VOICE_SECRET = secret;
const share = (value: LocalVoiceBridge) => Reflect.set(globalThis, 'mediflowLocalVoiceBridge', value);
const SPOKEN = [
    { speaker: 'doctor' as const, text: 'Prosegue Ramipli cinque milligrammi.', startMs: 400, endMs: 2_600 },
    { speaker: 'patient' as const, text: 'Pressione 140 su 85.', startMs: 7_100, endMs: 8_900 },
];
let bridge: LocalVoiceBridge;
let identity: ReturnType<typeof syntheticNetworkPatientAuthority>;
let clients = 0;

function authorize(capabilities = [CAPABILITY]) {
    clients += 1;
    identity = syntheticNetworkPatientAuthority(dbServer, 'studio-prova', { capabilities, clientId: `iphone-prova-${clients}` });
    assert.ok(identity.session);
    cookies.set('mediflow_session', identity.session.id);
}

beforeEach(() => {
    Object.assign(fake.state, { model: 'ready', lines: SPOKEN, drugSuggestions: [], session: null, blocks: [], requests: [], subjectOverride: null, stopFailures: 0, finalizes: true });
    bridge = createLocalVoiceBridge();
    share(bridge);
    cookies.set('ambulatory_id', 'studio-prova');
    authorize();
});
after(async () => {
    Reflect.deleteProperty(globalThis, 'mediflowLocalVoiceBridge');
    restoreHeaders();
    dbServer.$client.close();
    await fake.close();
});

function speech(seconds: number): Uint8Array<ArrayBuffer> {
    const pcm = new Int16Array(seconds * 16_000);
    for (let index = 0; index < pcm.length; index += 1) pcm[index] = Math.round(9_000 * Math.sin(index / 7)) + index % 101;
    return new Uint8Array(pcm.buffer);
}

function request(init: { method?: string; pcm?: Uint8Array<ArrayBuffer>; headers?: Record<string, string>; drop?: string } = {}) {
    const headers = new Headers(identity.request.headers);
    if (init.pcm) {
        headers.set('content-type', 'application/octet-stream');
        headers.set('content-length', String(init.pcm.byteLength));
    }
    for (const [name, value] of Object.entries(init.headers ?? {})) headers.set(name, value);
    if (init.drop) headers.delete(init.drop);
    return new Request('http://127.0.0.1/api/v1/network/visit-dictation', { method: init.method ?? 'POST', headers, ...(init.pcm ? { body: init.pcm } : {}) });
}

const send = (seconds = 12) => POST(request({ pcm: speech(seconds) }));

async function refused(response: Response, status: number, code: string) {
    const body: { error: string; code: string } = await response.json();
    assert.deepEqual([response.status, body.code, Object.keys(body).sort()], [status, code, ['code', 'error']]);
    assert.match(body.error, /^[A-ZÈ].+\.$/u);
    assert.equal(response.headers.get('cache-control'), 'no-store');
}

function wrap(overrides: Partial<LocalVoiceBridge>) {
    share({ ...bridge, ...overrides });
}

function ending(change: (snapshot: Record<string, unknown>) => Record<string, unknown>) {
    wrap({ snapshot: async (...input) => {
        const reply = await bridge.snapshot(...input);
        const snapshot: Record<string, unknown> = Object(reply.body);
        return snapshot.state === 'review' ? { ...reply, body: { ...snapshot, ...change(snapshot) } } : reply;
    } });
}

function disk(): Map<string, string> {
    const files = new Map<string, string>();
    for (const name of readdirSync(dataDir, { recursive: true, encoding: 'utf8' })) {
        const path = join(dataDir, name);
        if (statSync(path).isFile() && !name.endsWith('-shm')) files.set(name, crypto.createHash('sha256').update(readFileSync(path)).digest('hex'));
    }
    return files;
}

test('without pairing, capability, session or the right ambulatory nothing reaches the voice service', async () => {
    const cases: Array<[number, () => Request]> = [
        [401, () => request({ pcm: speech(1), drop: 'x-mediflow-paired-client-token' })],
        [401, () => request({ pcm: speech(1), headers: { 'x-mediflow-paired-client-token': 'token-di-un-altro' } })],
        [403, () => request({ pcm: speech(1), headers: { 'x-mediflow-expected-ambulatory-id': 'altro-studio' } })],
        [401, () => { cookies.delete('mediflow_session'); return request({ pcm: speech(1) }); }],
        [403, () => { authorize(['network.replica.readonly-patients']); return request({ pcm: speech(1) }); }],
    ];
    for (const [status, build] of cases) {
        const denied = build();
        assert.equal((await POST(denied)).status, status);
        assert.equal(denied.bodyUsed, false);
        assert.equal((await GET(new Request(denied.url, { headers: denied.headers }))).status, status);
    }
    assert.deepEqual(fake.state.requests, []);
});

test('the dictation reaches the service whole and comes back as heard, with the silent stretches declared and nothing kept', async (t) => {
    const logged = (['log', 'info', 'warn', 'error', 'debug'] as const).map((level) => t.mock.method(console, level, () => undefined));
    const lent: Uint8Array[] = [];
    let heard: Buffer | undefined;
    let vocabulary: string[] | undefined;
    wrap({
        audio: async (caller, id, subject, sequence, pcm) => { lent.push(pcm); return bridge.audio(caller, id, subject, sequence, pcm); },
        command: async (...input) => {
            heard = Buffer.concat(fake.state.blocks);
            vocabulary = fake.state.session?.vocabulary;
            return bridge.command(...input);
        },
    });
    fake.state.drugSuggestions = [{ original: 'Ramipli', replacement: 'Ramipril' }];
    const before = disk();
    const response = await send(120);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await response.json(), {
        durationMs: 120_000,
        lines: SPOKEN.map(({ text, startMs, endMs }) => ({ text, startMs, endMs })),
        unrecognized: [{ startMs: 2_600, endMs: 7_100 }, { startMs: 8_900, endMs: 120_000 }],
    });
    assert.ok(heard?.equals(speech(120)));
    assert.deepEqual(vocabulary, []);
    assert.equal(lent.length, 4);
    assert.ok(lent.every((block) => block.every((byte) => byte === 0)));
    assert.equal(fake.state.session, null);
    assert.deepEqual(disk(), before);
    assert.deepEqual(logged.map(({ mock }) => mock.callCount()), [0, 0, 0, 0, 0]);
});

test('silence shorter than three seconds is not reported as unrecognized', async () => {
    fake.state.lines = [{ speaker: 'doctor', text: 'Pressione nella norma.', startMs: 2_999, endMs: 5_000 }, { speaker: 'doctor', text: 'Nessun edema.', startMs: 8_000, endMs: 9_001 }];
    assert.deepEqual((await (await send(12)).json()).unrecognized, [{ startMs: 5_000, endMs: 8_000 }]);
});

type Heard = [startMs: number, endMs: number, text: string];
const OPENING: Heard = [0, 3_688, 'Visita a domicilio di oggi, paziente vigile e orientato.'];

async function unrecognized(heard: Heard[]) {
    fake.state.lines = heard.map(([startMs, endMs, text]) => ({ speaker: 'doctor', text, startMs, endMs }));
    const body: { lines: Array<{ text: string }>; unrecognized: Array<{ startMs: number; endMs: number }> } = await (await send(18)).json();
    assert.deepEqual(body.lines.map(({ text }) => text), heard.map(([, , text]) => text));
    return body.unrecognized.map(({ startMs, endMs }) => [startMs, endMs]);
}

test('softly spoken phrases that the engine drops are declared, though the next line covers their time', async () => {
    const closing = 'Prossimo controllo fra due settimane.';
    assert.deepEqual(await unrecognized([OPENING, [4_152, 17_024, closing]]), [[3_688, 18_000]]);
    assert.deepEqual(await unrecognized([OPENING, [4_152, 9_728, closing], [9_900, 17_024, 'Prosegue furosemide 25 mg a giorni alterni. Richiesti emocromo e creatinina entro 10 giorni.']]), [[3_688, 9_900]]);
    assert.deepEqual(await unrecognized([OPENING, [4_152, 17_852, `La figlia si occupa della terapia e conferma che le dosi vengono assunte con regolarità. ${closing}`]]), [[3_688, 18_000]]);
});

test('thanks invented by the engine in place of a soft phrase do not count as recognized words', async () => {
    assert.deepEqual(await unrecognized([OPENING, [4_280, 5_672, 'Grazie a tutti.'], [7_640, 8_680, 'Grazie.'], [9_336, 10_760, 'grazie'],
        [11_192, 17_500, 'La figlia ringrazia e dice grazie a tutti, poi conferma che le dosi vengono assunte con regolarità.']]), [[3_688, 11_192]]);
});

test('a slow voice, figures and short answers raise no doubt', async () => {
    assert.deepEqual(await unrecognized([OPENING, [3_960, 7_144, 'Pressione arteriosa 140 su 85.'], [7_300, 12_692, 'Peso 72 kg, temperatura 36,8.'],
        [13_600, 14_400, 'Sì.'], [15_300, 17_140, 'nessuna allergia']]), []);
    assert.deepEqual(await unrecognized([OPENING, [3_960, 12_660, 'Pressione 135.80, frequenza 72, saturazione 97%.'], [13_600, 17_140, 'Edemi modesti alle caviglie, invariati.']]), []);
});

test('audio of another format, empty, odd, truncated or longer than two minutes is refused before the service', async () => {
    const pcm = speech(1);
    const invalid = [
        request({ pcm, headers: { 'content-type': 'audio/wav' } }),
        request({ pcm, headers: { 'content-type': 'application/json' } }),
        request({ pcm, drop: 'content-length' }),
        request({ pcm: new Uint8Array(0) }),
        request({ pcm: pcm.slice(0, 31_999) }),
        request({ pcm: pcm.slice(0, 16_000), headers: { 'content-length': '32000' } }),
        request({ pcm, headers: { 'content-length': '16000' } }),
        request({ pcm, headers: { 'content-length': '-32000' } }),
    ];
    for (const item of invalid) await refused(await POST(item), 400, 'DICTATION_INVALID');
    await refused(await POST(request({ pcm: new Uint8Array(3_840_002) })), 413, 'DICTATION_TOO_LONG');
    assert.deepEqual(fake.state.requests, []);
});

test('truncated audio is erased before the refusal', async () => {
    const received = speech(1);
    const truncated = request({ pcm: received, headers: { 'content-length': '64000' } });
    Object.defineProperty(truncated, 'arrayBuffer', { value: async () => received.buffer });
    await refused(await POST(truncated), 400, 'DICTATION_INVALID');
    assert.ok(received.every((byte) => byte === 0));
});

test('availability tells apart a ready voice, a missing model and a stopped service', async () => {
    const availability = async () => {
        const response = await GET(request({ method: 'GET' }));
        assert.deepEqual([response.status, response.headers.get('cache-control')], [200, 'no-store']);
        return response.json();
    };
    assert.deepEqual(await availability(), { availability: 'ready' });
    fake.state.model = 'missing';
    assert.deepEqual(await availability(), { availability: 'model-missing' });
    fake.state.model = 'incomplete';
    assert.deepEqual(await availability(), { availability: 'model-incomplete' });
    share(createLocalVoiceBridge({ endpoint: () => null, platform: 'darwin' }));
    assert.deepEqual(await availability(), { availability: 'off' });
    assert.ok(fake.state.requests.every(({ method }) => method === 'GET'));
});

test('a missing model, a stopped service and a broken engine are errors, never an empty text', async () => {
    fake.state.model = 'missing';
    await refused(await send(), 503, 'VOICE_MODEL_MISSING');
    fake.state.model = 'ready';
    for (const [fault, status, code] of [['model-invalid', 503, 'VOICE_MODEL_MISSING'], ['audio-lost', 502, 'DICTATION_FAILED'], ['engine-failed', 502, 'DICTATION_FAILED']] as const) {
        ending(() => ({ state: 'error', fault }));
        await refused(await send(), status, code);
        assert.equal(fake.state.session, null, fault);
    }
    share(createLocalVoiceBridge({ endpoint: () => null }));
    await refused(await send(), 503, 'VOICE_OFF');
    share(createLocalVoiceBridge({ endpoint: () => ({ url: 'http://127.0.0.1:9', secret }) }));
    await refused(await send(), 503, 'VOICE_OFF');
});

test('a dictation without recognized words is an error', async () => {
    fake.state.lines = [];
    await refused(await send(), 422, 'DICTATION_NO_WORDS');
    assert.equal(fake.state.session, null);
});

test('audio lost on the way to the engine gives no partial text', async () => {
    wrap({ audio: async (caller, id, subject, sequence, pcm) => sequence === '1'
        ? { status: 502, body: { error: 'failed' } } : bridge.audio(caller, id, subject, sequence, pcm) });
    await refused(await send(60), 502, 'DICTATION_FAILED');
    ending(() => ({ limitReached: true }));
    await refused(await send(), 502, 'DICTATION_FAILED');
    assert.equal(fake.state.session, null);
});

test('a recording open on the Web is left alone', async () => {
    const visit = { session: 'sessione-web', visit: crypto.randomUUID() };
    const subject = `prima-visita:${visit.visit}`;
    const opened: { id: string } = Object((await bridge.create(visit, { subject, mode: 'visit' })).body);
    await refused(await send(), 409, 'VOICE_RECORDING_OPEN');
    assert.equal(fake.state.session?.id, opened.id);
    assert.equal((await bridge.snapshot(visit, opened.id, subject)).status, 200);
    assert.deepEqual((await bridge.status({ ...visit, session: 'altro-medico' }, subject)).body, {
        availability: 'ready', session: { id: null, state: 'preparing', own: false, foreign: { kind: 'other-user' } },
    });
    assert.equal((await bridge.discard(visit, opened.id, subject)).status, 204);
    assert.equal((await send()).status, 200);
});

test('one dictation at a time: the second waits, the third is refused, then the way is free', async (t) => {
    let open = 0;
    let highest = 0;
    let opened = 0;
    const { promise: held, resolve: release } = Promise.withResolvers<void>();
    t.after(() => release());
    const { promise: started, resolve: start } = Promise.withResolvers<void>();
    wrap({
        create: async (...input) => {
            open += 1;
            opened += 1;
            highest = Math.max(highest, open);
            start();
            return bridge.create(...input);
        },
        command: async (...input) => { await held; return bridge.command(...input); },
        discard: async (...input) => { const reply = await bridge.discard(...input); open -= 1; return reply; },
    });
    const first = send();
    const second = send(11);
    await started;
    await refused(await send(10), 503, 'DICTATION_QUEUE_FULL');
    const third = speech(1);
    await assert.rejects(transcribeDictation(third), { code: 'DICTATION_QUEUE_FULL' });
    assert.ok(third.every((byte) => byte === 0));
    release();
    assert.deepEqual([(await first).status, (await second).status], [200, 200]);
    assert.deepEqual([highest, opened, open], [1, 2, 0]);
    assert.equal((await send()).status, 200);
});

test('a phone revoked while the Mac transcribes gets no text', async () => {
    wrap({ command: async (...input) => {
        const revoked = await revokeNetworkPairedClient(identity.pairedClient.clientId, { actorRef: 'synthetic-patient-operator', sourceSurface: 'web' });
        assert.equal(revoked.conflict, false);
        return bridge.command(...input);
    } });
    const response = await send();
    assert.equal(response.status, 401);
    assert.doesNotMatch(await response.text(), /Ramipli|Pressione/u);
    assert.equal(fake.state.session, null);
});

test('a phone moved to another ambulatory while the Mac transcribes gets no text', async () => {
    wrap({ command: async (...input) => { cookies.set('ambulatory_id', 'studio-due'); return bridge.command(...input); } });
    const response = await POST(request({ pcm: speech(2), headers: { 'x-mediflow-expected-ambulatory-id': 'studio-prova' } }));
    assert.equal(response.status, 403);
    assert.doesNotMatch(await response.text(), /Ramipli|Pressione/u);
    assert.equal(fake.state.session, null);
});

test('every dictation opens the voice under its own random reference', async () => {
    const opened: string[] = [];
    wrap({ create: async (caller, input) => {
        opened.push(caller.session, String(input.subject).replace('dettato:', ''));
        assert.equal(caller.session, caller.visit);
        return bridge.create(caller, input);
    } });
    for (let index = 0; index < 2; index += 1) assert.equal((await send(1)).status, 200);
    assert.equal(new Set(opened).size, 2);
    for (const reference of opened) assert.match(reference, /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u);
});

const endless: Partial<LocalVoiceBridge> = { snapshot: async (...input) => {
    const reply = await bridge.snapshot(...input);
    const snapshot: Record<string, unknown> = Object(reply.body);
    return snapshot.state === 'review' ? { ...reply, body: { ...snapshot, state: 'finalizing', review: null } } : reply;
} };

const answer = (run: Promise<unknown>) => Promise.race([
    run.then(() => 'text', (error: unknown) => error instanceof DictationError ? error.code : String(error)), delay(1_000, 'no answer', { ref: false }),
]);

test('a voice service stuck at any step does not delay the answer past the deadline', async (t) => {
    const stuck: Record<string, (held: Promise<void>) => Partial<LocalVoiceBridge>> = {
        create: (held) => ({ create: async (...input) => { await held; return bridge.create(...input); } }),
        reading: (held) => ({ snapshot: async (...input) => { await held; return bridge.snapshot(...input); } }),
        audio: (held) => ({ audio: async (...input) => { await held; return bridge.audio(...input); } }),
        stop: (held) => ({ command: async (...input) => { await held; return bridge.command(...input); } }),
        discard: (held) => ({ discard: async (...input) => { await held; return bridge.discard(...input); } }),
    };
    for (const [step, hold] of Object.entries(stuck)) {
        const { promise: held, resolve: release } = Promise.withResolvers<void>();
        t.after(() => release());
        wrap({ ...endless, ...hold(held) });
        const pcm = speech(1);
        assert.equal(await answer(transcribeDictation(pcm, 200, 100)), 'DICTATION_FAILED', step);
        assert.ok(pcm.every((byte) => byte === 0));
        release();
        share(bridge);
        assert.equal((await send(1)).status, 200, step);
        assert.equal(fake.state.session, null, step);
    }
});

test('a dictation that expires while waiting is told at once and never opens the voice', async (t) => {
    let opened = 0;
    const { promise: held, resolve: release } = Promise.withResolvers<void>();
    t.after(() => release());
    wrap({
        create: async (...input) => { opened += 1; return bridge.create(...input); },
        command: async (...input) => { await held; return bridge.command(...input); },
    });
    const first = transcribeDictation(speech(1));
    for (let expiry = 0; expiry < 3; expiry += 1) {
        assert.equal(await answer(transcribeDictation(speech(1), 100)), 'DICTATION_FAILED');
    }
    const next = answer(transcribeDictation(speech(1)));
    await delay(100);
    assert.equal(opened, 1);
    release();
    assert.equal((await first).lines.length, 2);
    assert.equal(await next, 'text');
    assert.equal((await send(1)).status, 200);
    assert.equal(opened, 3);
});

async function told(t: TestContext, run: Promise<unknown>, steps: ReadonlyArray<readonly [number, string]>) {
    let code = '';
    void answer(run).then((outcome) => { code = outcome; });
    for (const [elapsedMs, expected] of steps) {
        for (let turn = 0; turn < 50; turn += 1) await settled();
        t.mock.timers.tick(elapsedMs);
        for (let turn = 0; turn < 50; turn += 1) await settled();
        assert.equal(code, expected);
    }
}

function holdCreate(t: TestContext) {
    const { promise: held, resolve: release } = Promise.withResolvers<void>();
    t.after(() => release());
    const voice = { opened: 0, release };
    wrap({ create: async (...input) => { voice.opened += 1; await held; return bridge.create(...input); } });
    return voice;
}

test('without other limits a transcription ends within six minutes', async (t) => {
    const voice = holdCreate(t);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    await told(t, transcribeDictation(speech(1)), [[339_999, ''], [1, ''], [9_999, ''], [1, 'DICTATION_FAILED']]);
    t.mock.timers.reset();
    voice.release();
    share(bridge);
    assert.equal((await send(1)).status, 200);
});

test('a voice service busy for longer than its session lasts still gives the text', async (t) => {
    for (const step of ['audio', 'command'] as const) {
        const { promise: held, resolve: release } = Promise.withResolvers<void>();
        t.after(() => release());
        const { promise: reached, resolve: reach } = Promise.withResolvers<void>();
        bridge = createLocalVoiceBridge({ leaseMs: 300 });
        wrap(step === 'audio'
            ? { audio: async (...input) => { reach(); await held; return bridge.audio(...input); } }
            : { command: async (...input) => { reach(); await held; return bridge.command(...input); } });
        const run = answer(transcribeDictation(speech(1), 5_000, 1_000, 50));
        await reached;
        await delay(600);
        release();
        assert.equal(await run, 'text', step);
        assert.equal(fake.state.session, null, step);
    }
});

test('without other limits the session is renewed before its five minutes run out', async (t) => {
    const { promise: held, resolve: release } = Promise.withResolvers<void>();
    t.after(() => release());
    const { promise: reached, resolve: reach } = Promise.withResolvers<void>();
    let renewed = 0;
    wrap({
        snapshot: async (...input) => { renewed += 1; return bridge.snapshot(...input); },
        command: async (...input) => { reach(); await held; return bridge.command(...input); },
    });
    t.mock.timers.enable({ apis: ['setInterval'] });
    const run = answer(transcribeDictation(speech(1)));
    await reached;
    renewed = 0;
    t.mock.timers.tick(299_999);
    const whileBusy = renewed;
    release();
    assert.equal(await run, 'text');
    assert.ok(whileBusy > 0);
    renewed = 0;
    t.mock.timers.tick(299_999);
    assert.equal(renewed, 0);
});

test('a long transcription goes on after the answer at three minutes, and the same audio sent again picks it up once', async (t) => {
    const voice = holdCreate(t);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    await told(t, resumeDictation(identity.pairedClient.clientId, speech(1)), [[169_999, ''], [1, 'DICTATION_PENDING']]);
    t.mock.timers.reset();
    const again = [send(1), send(1)];
    await delay(50);
    voice.release();
    for (const response of await Promise.all(again)) {
        assert.equal(response.status, 200);
        const { lines }: { lines: Array<{ text: string }> } = await response.json();
        assert.deepEqual(lines.map(({ text }) => text), SPOKEN.map(({ text }) => text));
    }
    assert.equal(voice.opened, 1);
    assert.equal((await send(1)).status, 200);
    assert.equal(voice.opened, 2);
});

test('a text finished while the phone was away waits for that phone, that audio and not forever', async (t) => {
    const voice = holdCreate(t);
    assert.equal(await answer(resumeDictation('telefono-a', speech(1), 50, 900)), 'DICTATION_PENDING');
    voice.release();
    await delay(400);
    assert.equal(fake.state.session, null);
    await resumeDictation('telefono-b', speech(1));
    await resumeDictation('telefono-a', speech(2));
    assert.equal(voice.opened, 3);
    const repeated = speech(1);
    assert.equal((await resumeDictation('telefono-a', repeated)).lines.length, 2);
    assert.equal(voice.opened, 3);
    assert.ok(repeated.every((byte) => byte === 0));
    const slow = holdCreate(t);
    assert.equal(await answer(resumeDictation('telefono-a', speech(1), 50, 500)), 'DICTATION_PENDING');
    slow.release();
    await delay(700);
    assert.equal((await resumeDictation('telefono-a', speech(1))).lines.length, 2);
    assert.equal(slow.opened, 2);
});

test('two dictations of the same length keep each its own text', async (t) => {
    const voice = holdCreate(t);
    const other = speech(1).reverse();
    assert.equal(await answer(resumeDictation('telefono-a', speech(1), 50)), 'DICTATION_PENDING');
    voice.release();
    await delay(400);
    fake.state.lines = [{ speaker: 'doctor', text: 'Nessun edema.', startMs: 0, endMs: 900 }];
    assert.deepEqual((await resumeDictation('telefono-a', other)).lines.map(({ text }) => text), ['Nessun edema.']);
    assert.deepEqual((await resumeDictation('telefono-a', speech(1))).lines.map(({ text }) => text), SPOKEN.map(({ text }) => text));
    assert.equal(voice.opened, 2);
});

test('without other limits a text nobody collects is forgotten ten minutes after the audio arrived', async (t) => {
    for (const [elapsedMs, opened] of [[599_999, 1], [600_000, 2]] as const) {
        const voice = holdCreate(t);
        t.mock.timers.enable({ apis: ['setTimeout'] });
        const phone = `telefono-${elapsedMs}`;
        await told(t, resumeDictation(phone, speech(1)), [[170_000, 'DICTATION_PENDING']]);
        voice.release();
        for (let step = 0; step < 100; step += 1) {
            for (let turn = 0; turn < 50; turn += 1) await settled();
            t.mock.timers.tick(100);
        }
        assert.equal(fake.state.session, null);
        t.mock.timers.tick(elapsedMs - 180_000);
        t.mock.timers.reset();
        assert.equal((await resumeDictation(phone, speech(1))).lines.length, 2);
        assert.equal(voice.opened, opened);
    }
});

test('a transcription that fails while the phone is away starts again with the next request', async (t) => {
    const voice = holdCreate(t);
    fake.state.lines = [];
    assert.equal(await answer(resumeDictation('telefono-a', speech(1), 50)), 'DICTATION_PENDING');
    voice.release();
    await delay(400);
    fake.state.lines = SPOKEN;
    assert.equal((await resumeDictation('telefono-a', speech(1))).lines.length, 2);
    assert.equal(voice.opened, 2);
});

test('after the deadline the voice is no longer read, so a failed discard is repeated on time', async () => {
    let reads = 0;
    bridge = createLocalVoiceBridge({ leaseMs: 400 });
    wrap({
        snapshot: async (...input) => { reads += 1; return endless.snapshot!(...input); },
        discard: async () => ({ status: 503, body: { error: 'off' } }),
    });
    assert.equal(await answer(transcribeDictation(speech(1), 250)), 'DICTATION_FAILED');
    const seen = reads;
    assert.notEqual(fake.state.session, null);
    await delay(700);
    assert.equal(reads, seen);
    assert.equal(fake.state.session, null);
});

test('a stop refused by the voice service is told at once', async () => {
    wrap({ command: async () => ({ status: 409, body: { error: 'not-allowed' } }) });
    assert.equal(await answer(transcribeDictation(speech(1))), 'DICTATION_FAILED');
    assert.equal(fake.state.session, null);
});

test('text already recognized is not lost when the voice service does not forget in time', async (t) => {
    const { promise: held, resolve: release } = Promise.withResolvers<void>();
    t.after(() => release());
    wrap({ discard: async (...input) => { await held; return bridge.discard(...input); } });
    assert.equal(await answer(transcribeDictation(speech(1), 5_000, 100)), 'text');
});

test('a transcription that never ends is stopped, discarded and leaves the way free', async () => {
    wrap(endless);
    const pcm = speech(12);
    await assert.rejects(transcribeDictation(pcm, 300), { code: 'DICTATION_FAILED' });
    assert.equal(fake.state.session, null);
    assert.ok(pcm.every((byte) => byte === 0));
    share(bridge);
    assert.equal((await send()).status, 200);
});

test('an unexpected failure is logged without words, audio or identifiers', async (t) => {
    const errors = t.mock.method(console, 'error', () => undefined);
    const broken = [{ text: 'Prosegue Ramipli', startMs: 'zero', endMs: 900 }, { text: '', startMs: 0, endMs: 900 }];
    for (const line of broken) {
        ending(() => ({ review: { text: 'Ramipli', lines: [line] } }));
        await refused(await send(), 502, 'DICTATION_FAILED');
    }
    assert.deepEqual(errors.mock.calls.map(({ arguments: entry }) => entry), broken.map(() => [JSON.stringify({
        event: 'server.failure', level: 'error', operation: 'API POST /api/v1/network/visit-dictation error', kind: 'error',
    })]));
    assert.equal(fake.state.session, null);
});
