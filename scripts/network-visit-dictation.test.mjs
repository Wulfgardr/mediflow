import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { startFakeLocalVoice } from '../lib/local-voice/fake-service.test-support.ts';
import { pin, startDevicePairingFixture } from './fixtures/device-pairing-runtime.mjs';

const route = '/api/v1/network/visit-dictation';
const secret = randomBytes(32).toString('hex');
const temporary = mkdtempSync(join(tmpdir(), 'mediflow-visit-dictation-'));
const spoken = [
    { speaker: 'doctor', text: 'Prosegue Ramipli cinque milligrammi.', startMs: 400, endMs: 2_600 },
    { speaker: 'patient', text: 'Pressione 140 su 85.', startMs: 7_100, endMs: 8_900 },
];
let fixture, voice, phone;

before(async () => {
    voice = await startFakeLocalVoice({ secret });
    Object.assign(process.env, { MEDIFLOW_LOCAL_VOICE_URL: voice.url, MEDIFLOW_LOCAL_VOICE_SECRET: secret, TMPDIR: temporary });
    fixture = await startDevicePairingFixture();
});
beforeEach(async () => {
    Object.assign(voice.state, { model: 'ready', lines: spoken, session: null, blocks: [], requests: [], stopFailures: 0, finalizes: true });
    phone = await pair();
});
after(async () => {
    await fixture?.close();
    await voice?.close();
    rmSync(temporary, { recursive: true, force: true });
});

async function pair() {
    const offer = await fetch(fixture.httpOrigin + '/api/device-pairing', { method: 'POST', headers: fixture.webHeaders, body: JSON.stringify({ pin }) });
    assert.equal(offer.status, 201, await offer.clone().text());
    const link = new URL((await offer.json()).link);
    const json = { 'Content-Type': 'application/json' };
    const redeemed = await fixture.lan('/api/v1/network/pairing-offers/redeem', { method: 'POST', headers: json, body: JSON.stringify({
        offerId: link.searchParams.get('id'), secret: link.searchParams.get('secret'), clientPlatform: 'ios', deviceName: 'iPhone sintetico' }) });
    assert.equal(redeemed.status, 201, redeemed.text);
    const { clientId, pairedClientToken } = JSON.parse(redeemed.text);
    const paired = { 'x-mediflow-paired-client-id': clientId, 'x-mediflow-paired-client-token': pairedClientToken };
    const login = await fixture.lan('/api/auth/native/login', { method: 'POST', headers: { ...json, ...paired }, body: JSON.stringify({ verifier: fixture.verifier }) });
    assert.equal(login.status, 200, login.text);
    const cookie = login.headers['set-cookie'].find(value => value.startsWith('mediflow_session=')).split(';')[0];
    return { clientId, paired, session: { ...paired, Cookie: cookie } };
}

function speech(seconds) {
    const pcm = randomBytes(seconds * 32_000);
    for (let index = 1; index < pcm.length; index += 2) pcm[index] &= 0x1f;
    return pcm;
}

function send(pcm, headers = {}) {
    return fixture.lan(route, { method: 'POST', body: pcm, headers: {
        ...phone.session, 'Content-Type': 'application/octet-stream', 'Content-Length': String(pcm.length), ...headers } });
}

function refused(response, status, code) {
    assert.deepEqual([response.status, JSON.parse(response.text).code], [status, code], response.text);
    assert.equal(response.headers['cache-control'], 'no-store');
    assert.doesNotMatch(response.text, /Ramipli|Pressione|lines/u);
}

async function untilStop() {
    for (let attempt = 0; attempt < 500; attempt += 1) {
        if (voice.state.requests.filter(({ path }) => path.endsWith('/commands')).length >= 2) return;
        await delay(10);
    }
    assert.fail('the dictation never reached the end of the recording');
}

function traces(pcm) {
    const samples = [pcm.subarray(0, 32), pcm.subarray(pcm.length - 32), Buffer.from('Ramipli'), Buffer.from('Pressione 140')];
    return [fixture.directory, temporary].flatMap(root => readdirSync(root, { recursive: true }).map(name => join(root, name)))
        .filter(path => statSync(path).isFile() && samples.some(sample => readFileSync(path).includes(sample)));
}

test('a paired phone reads the availability, sends two minutes of audio through TLS and gets the text back; the Mac keeps nothing', async () => {
    const available = await fixture.lan(route, { headers: phone.session });
    assert.deepEqual([available.status, JSON.parse(available.text)], [200, { availability: 'ready' }]);
    const pcm = speech(120);
    voice.state.stopFailures = 2;
    const pending = send(pcm);
    await untilStop();
    assert.ok(Buffer.concat(voice.state.blocks).equals(pcm));
    const response = await pending;
    assert.equal(response.status, 200, response.text);
    assert.equal(response.headers['cache-control'], 'no-store');
    assert.deepEqual(JSON.parse(response.text), {
        durationMs: 120_000,
        lines: spoken.map(({ text, startMs, endMs }) => ({ text, startMs, endMs })),
        unrecognized: [{ startMs: 2_600, endMs: 7_100 }, { startMs: 8_900, endMs: 120_000 }],
    });
    assert.equal(voice.state.session, null);
    assert.deepEqual(traces(pcm), []);
});

test('an unpaired phone, a closed session and another ambulatory never reach the voice service', async () => {
    const pcm = speech(1);
    const anonymous = { 'x-mediflow-paired-client-id': '', 'x-mediflow-paired-client-token': '' };
    for (const [headers, status] of [[anonymous, 401], [{ Cookie: '' }, 401], [{ 'x-mediflow-expected-ambulatory-id': 'altro-studio' }, 403]]) {
        assert.equal((await send(pcm, headers)).status, status);
        assert.equal((await fixture.lan(route, { headers: { ...phone.session, ...headers } })).status, status);
    }
    for (const method of ['PUT', 'DELETE']) assert.equal((await fixture.lan(route, { method, headers: phone.session })).status, 403);
    assert.deepEqual(voice.state.requests, []);
});

test('audio of another format, odd, without a length or over two minutes is refused at the boundary', async () => {
    refused(await send(speech(1), { 'Content-Type': 'audio/wav' }), 400, 'DICTATION_INVALID');
    refused(await send(speech(1).subarray(1)), 400, 'DICTATION_INVALID');
    refused(await fixture.lan(route, { method: 'POST', headers: { ...phone.session, 'Content-Type': 'application/octet-stream', 'Transfer-Encoding': 'chunked' }, body: speech(1) }), 400, 'DICTATION_INVALID');
    refused(await send(Buffer.alloc(3_840_002)), 413, 'DICTATION_TOO_LONG');
    assert.deepEqual(voice.state.requests, []);
});

test('no recognized words and a missing model are different errors', async () => {
    voice.state.lines = [];
    refused(await send(speech(2)), 422, 'DICTATION_NO_WORDS');
    voice.state.model = 'missing';
    refused(await send(speech(2)), 503, 'VOICE_MODEL_MISSING');
    assert.deepEqual(JSON.parse((await fixture.lan(route, { headers: phone.session })).text), { availability: 'model-missing' });
});

test('a recording open on the Web and the dictation of a phone do not touch each other', async () => {
    const web = { ...fixture.webHeaders, 'x-mediflow-voice-visit': '3f0a7f52-6a0c-4d7e-9a53-0b6d3c5b1e11' };
    const subject = 'prima-visita:3f0a7f52-6a0c-4d7e-9a53-0b6d3c5b1e11';
    const open = () => fetch(fixture.httpOrigin + '/api/local-voice', { method: 'POST', headers: web, body: JSON.stringify({ subject, mode: 'visit' }) });
    const recording = await open();
    assert.equal(recording.status, 200, await recording.clone().text());
    const { id } = await recording.json();
    refused(await send(speech(2)), 409, 'VOICE_RECORDING_OPEN');
    assert.equal(voice.state.session.id, id);
    const discarded = await fetch(`${fixture.httpOrigin}/api/local-voice/${id}?subject=${subject}`, { method: 'DELETE', headers: web });
    assert.equal(discarded.status, 204, await discarded.clone().text());
    voice.state.requests = [];
    voice.state.stopFailures = 2;
    const pending = send(speech(2));
    await untilStop();
    assert.equal((await open()).status, 409);
    assert.equal((await pending).status, 200);
});

test('of three dictations sent together two are served in turn and one is told to try later', async () => {
    voice.state.stopFailures = 2;
    const answers = await Promise.all([1, 2, 3].map(() => send(speech(2))));
    assert.deepEqual(answers.map(({ status }) => status).sort(), [200, 200, 503]);
    refused(answers.find(({ status }) => status === 503), 503, 'DICTATION_QUEUE_FULL');
    assert.equal(voice.state.requests.filter(({ method, path }) => method === 'POST' && path === '/v1/sessions').length, 2);
});

test('a phone revoked while the Mac transcribes gets no text', async () => {
    voice.state.stopFailures = 4;
    const pending = send(speech(2));
    await untilStop();
    const revoked = await fetch(`${fixture.httpOrigin}/api/v1/network/pairing-clients/${phone.clientId}`, { method: 'DELETE', headers: fixture.webHeaders });
    assert.equal(revoked.status, 200, await revoked.clone().text());
    const response = await pending;
    assert.equal(response.status, 401);
    assert.doesNotMatch(response.text, /Ramipli|Pressione/u);
    assert.equal(voice.state.session, null);
});

test('killing the server halfway leaves neither audio nor text on disk', async () => {
    const pcm = speech(120);
    voice.state.stopFailures = 5;
    const lost = send(pcm).then(({ status }) => status, () => 'interrupted');
    await untilStop();
    assert.ok(Buffer.concat(voice.state.blocks).equals(pcm));
    const killed = once(fixture.server, 'exit');
    fixture.server.kill('SIGKILL');
    assert.deepEqual(await killed, [null, 'SIGKILL']);
    assert.notEqual(await lost, 200);
    assert.deepEqual(traces(pcm), []);
});
