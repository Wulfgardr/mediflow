import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test, { after, afterEach, beforeEach } from 'node:test';
import { startFakeLocalVoice } from './fake-service.test-support.ts';
import { createLocalVoiceBridge, type LocalVoiceReply } from './web-bridge.ts';

type Gate = { open: () => void; promise: Promise<void> };
type Microphone = { onBlock: (pcm: Uint8Array) => void; onEnded?: () => void; closed: boolean };
const microphones = {
    opened: [] as Microphone[],
    gate: null as Gate | null,
    missing: false,
    residue: 0,
    emit(count: number, marker: number) {
        const live = microphones.opened.filter((item) => !item.closed).at(-1);
        assert.ok(live, 'no open microphone');
        for (let index = 0; index < count; index += 1) live.onBlock(new Uint8Array(new Int16Array(800).fill(marker + index).buffer));
    },
};
(globalThis as Record<string, unknown>).mediflowTestMicrophones = microphones;
const fakeMicrophoneDir = mkdtempSync(join(tmpdir(), 'mediflow-recorder-microphone-'));
const fakeMicrophonePath = join(fakeMicrophoneDir, 'microphone.mjs');
writeFileSync(fakeMicrophonePath, `
export class MicrophoneUnavailable extends Error { constructor(reason) { super(reason); this.reason = reason; } }
export async function openMicrophone(onBlock, onEnded) {
    const state = globalThis.mediflowTestMicrophones;
    const microphone = { onBlock, onEnded, closed: false };
    if (state.gate) await state.gate.promise;
    if (state.missing) throw new MicrophoneUnavailable('unsupported');
    state.opened.push(microphone);
    const flush = async () => {
        if (state.residue && !microphone.closed) onBlock(new Uint8Array(new Int16Array(800).fill(state.residue).buffer));
        state.residue = 0;
    };
    return { flush, close: async () => { microphone.closed = true; } };
}`);
const fakeMicrophone = pathToFileURL(fakeMicrophonePath).href;
const load = createRequire(import.meta.url);
const { registerHooks } = load('node:module') as {
    registerHooks: (hooks: { resolve: (specifier: string, context: { parentURL?: string }, next: (specifier: string, context: unknown) => { url: string }) => { url: string; shortCircuit?: boolean } }) => { deregister: () => void };
};
const hooks = registerHooks({ resolve(specifier, context, next) {
    return specifier === './microphone' && context.parentURL?.endsWith('/lib/local-voice/recorder.ts') ? { url: fakeMicrophone, shortCircuit: true } : next(specifier, context);
} });
const { LocalVoiceRecorder: Recorder } = await import('./recorder.ts');
const created: InstanceType<typeof Recorder>[] = [];
class LocalVoiceRecorder extends Recorder {
    constructor(subject: string, catalog?: () => readonly string[]) { super(subject, catalog); created.push(this); }
}
afterEach(() => { for (const recorder of created.splice(0)) recorder.dispose(); });

const secret = crypto.randomBytes(32).toString('hex');
const fake = await startFakeLocalVoice({ secret, lines: [{ speaker: 'doctor', text: 'Buongiorno.' }] });
const bridge = createLocalVoiceBridge({ endpoint: () => ({ url: fake.url, secret }) });
const USER = 'voice-recorder-user';
const SUBJECT = 'paziente:33333333-3333-4333-8333-333333333333';
const original = globalThis.fetch;
let currentScope = { session: USER, visit: '' };
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'http://127.0.0.1:3000');
    const method = init?.method ?? 'GET';
    const visit = new Headers(init?.headers).get('x-mediflow-voice-visit');
    assert.ok(visit);
    const scope = { session: USER, visit };
    const subject = url.searchParams.get('subject');
    const parts = url.pathname.split('/').filter(Boolean);
    const json = () => JSON.parse(String(init?.body ?? 'null'));
    let reply: LocalVoiceReply;
    if (parts.length === 2) {
        reply = method === 'GET' ? await bridge.status(scope, subject) : await bridge.create(scope, json());
        if (method === 'POST' && reply.status === 200) currentScope = scope;
    }
    else if (parts[3] === 'audio') reply = await bridge.audio(scope, parts[2], subject, url.searchParams.get('seq'), new Uint8Array(await (init!.body as Blob).arrayBuffer()));
    else if (parts[3] === 'commands') { const body = json(); reply = await bridge.command(scope, parts[2], body.subject, body.command); }
    else reply = method === 'DELETE' ? await bridge.discard(scope, parts[2], subject) : await bridge.snapshot(scope, parts[2], subject);
    return reply.status === 204 ? new Response(null, { status: 204 }) : Response.json(reply.body, { status: reply.status });
}) as typeof fetch;

after(async () => {
    globalThis.fetch = original;
    hooks.deregister();
    await fake.close();
    rmSync(fakeMicrophoneDir, { recursive: true, force: true });
});
beforeEach(async () => {
    microphones.opened.length = 0;
    microphones.gate = null;
    microphones.missing = false;
    microphones.residue = 0;
    if (fake.state.session) await bridge.discard(currentScope, fake.state.session.id, SUBJECT);
    fake.state.requests.length = 0;
});

const settle = async (check: () => boolean, label: string) => {
    for (let attempt = 0; attempt < 100 && !check(); attempt += 1) await new Promise((resolve) => setTimeout(resolve, 50));
    assert.ok(check(), label);
};
const gate = (): Gate => { let open = () => {}; const promise = new Promise<void>((resolve) => { open = resolve; }); return { open, promise }; };
const markers = () => fake.state.blocks.map((block) => new Int16Array(block.buffer, block.byteOffset, 1)[0]);

test('la ripresa nella visita aperta consegna tutti i blocchi e la chiusura cancella la sessione', async () => {
    const first = new LocalVoiceRecorder(SUBJECT);
    await first.refresh();
    await first.start('visit', []);
    await settle(() => first.getSnapshot().snapshot?.state === 'preparing', 'preparing');
    microphones.emit(3, 100);
    await settle(() => fake.state.blocks.length === 3, 'three blocks before the pause');
    await first.pause();
    assert.equal(fake.state.session?.state, 'paused');
    await first.resume();
    await settle(() => first.getSnapshot().snapshot?.state === 'preparing' || first.getSnapshot().snapshot?.state === 'recording', 'resumed');
    microphones.emit(4, 200);
    await settle(() => fake.state.blocks.length === 7, 'every block after the resume reaches the service');
    assert.deepEqual(markers(), [100, 101, 102, 200, 201, 202, 203]);
    first.dispose();
    await settle(() => fake.state.session === null, 'session discarded');
    assert.deepEqual(fake.state.blocks, []);
});

test('una conferma di duplicato per un blocco mai mandato non vale come consegna', async (t) => {
    const recorder = new LocalVoiceRecorder(SUBJECT);
    await recorder.refresh();
    await recorder.start('visit', []);
    await settle(() => recorder.getSnapshot().snapshot?.state === 'preparing', 'preparing');
    microphones.emit(2, 300);
    await settle(() => fake.state.blocks.length === 2, 'two blocks');
    const session = fake.state.session!.id;
    assert.equal((await bridge.audio(currentScope, session, SUBJECT, '2', new Uint8Array(new Int16Array(800).fill(399).buffer))).status, 202);
    const sent: Array<[string | null, number]> = [];
    const throughBridge = globalThis.fetch;
    t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input), 'http://127.0.0.1');
        if (url.pathname.endsWith('/audio') && init?.body instanceof Blob) {
            sent.push([url.searchParams.get('seq'), new Int16Array(await init.body.arrayBuffer())[0]]);
        }
        return throughBridge(input, init);
    });
    microphones.emit(2, 310);
    await settle(() => fake.state.blocks.length === 5, 'blocks sent after someone else advanced the sequence still arrive');
    assert.deepEqual(markers(), [300, 301, 399, 310, 311]);
    assert.deepEqual(sent, [['2', 310], ['3', 310], ['4', 311]]);
    recorder.dispose();
});

test('chiuso mentre il microfono si apre: il microfono si chiude e nessuna sessione nasce', async () => {
    microphones.gate = gate();
    const recorder = new LocalVoiceRecorder(SUBJECT);
    await recorder.refresh();
    const starting = recorder.start('visit', []);
    recorder.dispose();
    microphones.gate.open();
    await starting;
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(microphones.opened.length, 1);
    assert.equal(microphones.opened[0].closed, true);
    assert.equal(fake.state.requests.filter((item) => item.path === '/v1/sessions').length, 0);
    assert.equal(fake.state.session, null);
});

test('chiuso mentre il microfono si riapre dopo la pausa: nessuna ripresa e microfono chiuso', async () => {
    const recorder = new LocalVoiceRecorder(SUBJECT);
    await recorder.refresh();
    await recorder.start('visit', []);
    await settle(() => recorder.getSnapshot().snapshot?.state === 'preparing', 'preparing');
    microphones.emit(1, 500);
    await settle(() => fake.state.blocks.length === 1, 'one block');
    await recorder.pause();
    microphones.gate = gate();
    const resuming = recorder.resume();
    recorder.dispose();
    microphones.gate.open();
    await resuming;
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.ok(microphones.opened.every((item) => item.closed));
    assert.equal(fake.state.session, null);
    assert.equal(fake.state.requests.filter((item) => item.path.endsWith('/commands')).length, 2);
});

test('due schede aperte: la scheda di un altro paziente non riceve né consegna il testo, e una risposta per un altro soggetto non si consegna', async (t) => {
    const OTHER = 'paziente:44444444-4444-4444-8444-444444444444';
    const recorder = new LocalVoiceRecorder(SUBJECT);
    await recorder.refresh();
    await recorder.start('visit', []);
    await settle(() => recorder.getSnapshot().snapshot?.state === 'preparing', 'preparing');
    microphones.emit(1, 500);
    await settle(() => fake.state.blocks.length === 1, 'one block');
    await recorder.stop();
    await settle(() => recorder.getSnapshot().phase === 'review', 'review');

    const elsewhere = new LocalVoiceRecorder(OTHER);
    await elsewhere.refresh();
    assert.equal(elsewhere.getSnapshot().phase, 'foreign');
    assert.equal(elsewhere.getSnapshot().review, null);
    assert.equal(await elsewhere.take(), null);
    assert.equal(fake.state.session?.state, 'review');

    fake.state.subjectOverride = OTHER;
    const late = new LocalVoiceRecorder(SUBJECT);
    await late.refresh();
    fake.state.subjectOverride = null;
    assert.equal(late.getSnapshot().review, null);
    assert.equal(await late.take(), null);
    const fetchThroughBridge = globalThis.fetch;
    const unavailable = t.mock.method(globalThis, 'fetch', (input: RequestInfo | URL, init?: RequestInit) =>
        init?.method === 'DELETE' ? Promise.resolve(new Response(null, { status: 503 })) : fetchThroughBridge(input, init));
    assert.equal(await recorder.take(), null);
    assert.equal(fake.state.session?.state, 'review');
    unavailable.mock.restore();
    assert.equal(await recorder.take(), 'Medico: Buongiorno.');
    assert.equal(await recorder.take(), null);
    assert.equal(fake.state.session, null);
});

test('la chiusura durante la consegna invalida anche una cancellazione già confermata dal servizio', async (t) => {
    const recorder = new LocalVoiceRecorder(SUBJECT);
    await recorder.refresh();
    await recorder.start('visit', []);
    await settle(() => recorder.getSnapshot().snapshot?.state === 'preparing', 'preparing');
    microphones.emit(1, 600);
    await settle(() => fake.state.blocks.length === 1, 'one block');
    await recorder.stop();
    await settle(() => recorder.getSnapshot().phase === 'review', 'review');
    const transport = globalThis.fetch;
    const deleted = gate();
    const deliver = gate();
    t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
        const response = await transport(input, init);
        if (init?.method === 'DELETE') {
            deleted.open();
            await deliver.promise;
        }
        return response;
    });
    const taking = recorder.take();
    await deleted.promise;
    assert.equal(await recorder.take(), null);
    recorder.dispose();
    deliver.open();
    assert.equal(await taking, null);
});

test('la pagina fuori dal loopback non apre il microfono e non invoca fetch', async (t) => {
    Object.defineProperty(globalThis, 'window', { configurable: true, value: { location: { hostname: 'example.invalid' } } });
    const network = t.mock.method(globalThis, 'fetch', () => { throw new Error('unexpected network request'); });
    try {
        const recorder = new LocalVoiceRecorder(SUBJECT);
        await recorder.refresh();
        await recorder.start('visit', []);
        assert.equal(recorder.getSnapshot().phase, 'unavailable');
        assert.equal(network.mock.callCount(), 0);
        assert.equal(microphones.opened.length, 0);
    } finally { Reflect.deleteProperty(globalThis, 'window'); }
});

test('una registrazione già scartata dal servizio non consegna la copia in revisione', async () => {
    const recorder = new LocalVoiceRecorder(SUBJECT);
    await recorder.refresh();
    await recorder.start('visit', []);
    await settle(() => recorder.getSnapshot().snapshot?.state === 'preparing', 'preparing');
    microphones.emit(1, 700);
    await settle(() => fake.state.blocks.length === 1, 'one block');
    await recorder.stop();
    await settle(() => recorder.getSnapshot().phase === 'review', 'review');
    assert.equal((await bridge.discard(currentScope, fake.state.session!.id, SUBJECT)).status, 204);
    assert.equal(await recorder.take(), null);
    assert.equal(recorder.getSnapshot().review, null);
});

const detach = () => {
    const live = microphones.opened.filter((item) => !item.closed).at(-1);
    assert.ok(live?.onEnded, 'the recorder listens for the end of the track');
    live.onEnded();
};

test('microfono staccato: i blocchi catturati arrivano e la stessa sessione continua sul microfono di sistema', async () => {
    const recorder = new LocalVoiceRecorder(SUBJECT);
    await recorder.refresh();
    await recorder.start('visit', []);
    await settle(() => recorder.getSnapshot().snapshot?.state === 'preparing', 'preparing');
    const session = fake.state.session!.id;
    microphones.emit(2, 800);
    await settle(() => fake.state.blocks.length === 2, 'two blocks');
    microphones.residue = 850;
    detach();
    await settle(() => recorder.getSnapshot().notice === 'microphone-switched', 'switched notice');
    assert.equal(microphones.opened.length, 2);
    assert.equal(microphones.opened.at(0)?.closed, true);
    microphones.emit(2, 900);
    await settle(() => fake.state.blocks.length === 5, 'the residue and the new blocks reach the same session');
    assert.deepEqual(markers(), [800, 801, 850, 900, 901]);
    assert.equal(fake.state.session?.id, session);
    await new Promise((resolve) => setTimeout(resolve, 700));
    assert.equal(recorder.getSnapshot().notice, 'microphone-switched', 'the poll keeps the notice');
    assert.equal(recorder.getSnapshot().phase, 'live');
});

test('microfono staccato senza altri microfoni: pausa sicura, audio consegnato e testo conservato', async () => {
    const recorder = new LocalVoiceRecorder(SUBJECT);
    await recorder.refresh();
    await recorder.start('visit', []);
    await settle(() => recorder.getSnapshot().snapshot?.state === 'preparing', 'preparing');
    microphones.emit(1, 950);
    await settle(() => fake.state.blocks.length === 1, 'one block');
    microphones.residue = 960;
    microphones.missing = true;
    detach();
    await settle(() => recorder.getSnapshot().notice === 'microphone-paused', 'paused notice');
    assert.equal(fake.state.session?.state, 'paused');
    assert.equal(recorder.getSnapshot().pending, null);
    assert.deepEqual(markers(), [950, 960]);
    assert.ok(microphones.opened.every((item) => item.closed));
    microphones.missing = false;
    await recorder.resume();
    microphones.emit(1, 970);
    await settle(() => fake.state.blocks.length === 3, 'resumed on a new microphone');
    assert.deepEqual(markers(), [950, 960, 970]);
    await recorder.stop();
    await settle(() => recorder.getSnapshot().phase === 'review', 'review');
    assert.equal(recorder.getSnapshot().review?.text, 'Medico: Buongiorno.');
});

test('in revisione S/O/A/P è un gesto esplicito che conserva il testo', async () => {
    const recorder = new LocalVoiceRecorder(SUBJECT);
    await recorder.refresh();
    await recorder.start('visit', []);
    await settle(() => recorder.getSnapshot().snapshot?.state === 'preparing', 'preparing');
    microphones.emit(1, 990);
    await settle(() => fake.state.blocks.length === 1, 'one block');
    await recorder.stop();
    await settle(() => recorder.getSnapshot().phase === 'review', 'review');
    assert.equal(recorder.getSnapshot().review?.text, 'Medico: Buongiorno.');
    recorder.soap();
    recorder.soap();
    assert.equal(recorder.getSnapshot().review?.text, 'S: Soggettivo\nMedico: Buongiorno.\n\nO: Obiettivo\n\nA: Valutazione\n\nP: Piano\n');
});

test('in revisione i suggerimenti uniscono motore, dizionario ambulatoriale e catalogo caricato, senza toccare il testo', async () => {
    const lines = fake.state.lines;
    fake.state.lines = [{ speaker: 'doctor', text: 'Prende Ramipli e Nitroglicerna.' }];
    try {
        const recorder = new LocalVoiceRecorder(SUBJECT, () => ['NITROGLICERINA']);
        await recorder.refresh();
        await recorder.start('visit', []);
        await settle(() => recorder.getSnapshot().snapshot?.state === 'preparing', 'preparing');
        microphones.emit(1, 995);
        await settle(() => fake.state.blocks.length === 1, 'one block');
        await recorder.stop();
        await settle(() => recorder.getSnapshot().phase === 'review', 'review');
        const review = recorder.getSnapshot().review!;
        assert.equal(review.text, 'Medico: Prende Ramipli e Nitroglicerna.');
        assert.deepEqual(review.suggestions.map((item) => [item.original, item.replacement]), [['Ramipli', 'Ramipril'], ['Nitroglicerna', 'Nitroglicerina']]);
    } finally { fake.state.lines = lines; }
});

for (const delivered of [false, true]) test('una risposta persa ' + (delivered ? 'dopo' : 'prima di') + ' accettare il blocco non salta né duplica parole', async t => {
    const recorder = new LocalVoiceRecorder(SUBJECT);
    await recorder.refresh();
    await recorder.start('visit', []);
    await settle(() => recorder.getSnapshot().snapshot?.state === 'preparing', 'preparing');
    const throughBridge = globalThis.fetch;
    let lost = false;
    t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
        if (!lost && String(input).includes('/audio?')) {
            lost = true;
            if (delivered) await throughBridge(input, init);
            throw new TypeError('risposta persa');
        }
        return throughBridge(input, init);
    });
    microphones.emit(3, 700);
    await recorder.stop();
    assert.equal(lost, true);
    assert.deepEqual(markers(), [700, 701, 702]);
    assert.equal(recorder.getSnapshot().phase, 'review');
});

test('prima del passaggio alla scheda, un errore di preparazione o un testo cambiato conservano la revisione', async () => {
    const recorder = new LocalVoiceRecorder(SUBJECT);
    await recorder.refresh();
    await recorder.start('visit', []);
    await settle(() => recorder.getSnapshot().snapshot?.state === 'preparing', 'preparing');
    microphones.emit(1, 650);
    await recorder.stop();
    let delivered = '';
    assert.equal(await recorder.take(() => { throw new RangeError('glyph'); }), null);
    assert.equal(recorder.getSnapshot().notice, 'file-encoding');
    assert.equal(fake.state.session?.state, 'review');
    assert.equal(await recorder.take(text => {
        recorder.edit('Correzione');
        return () => { delivered = text; };
    }), null);
    assert.equal(delivered, '');
    assert.equal(fake.state.session?.state, 'review');
    assert.equal(await recorder.take(text => () => { delivered = text; }), 'Correzione');
    assert.equal(delivered, 'Correzione');
    assert.equal(fake.state.session, null);
});
