import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import {
  answerLocalVoiceModelRequest, createLocalVoiceModelInstaller, hostAllowed, isLocalVoiceModelRequest, localVoiceInstallProfile,
  localVoiceModelView, localVoicePlanProfile, localVoiceServiceRow, runLocalVoiceModelInstallCli, startHostProxy,
} from './local-voice-model-install.mjs';
import { LOCAL_VOICE_MODEL_REQUEST, LOCAL_VOICE_MODEL_RESULT, requestLocalVoiceModel } from '../lib/local-voice/model-install.mjs';

const darwin = process.platform === 'darwin';
const HOSTS = ['huggingface.co', '.cdn.hf.co'];
const temp = name => realpathSync(mkdtempSync(path.join(os.tmpdir(), `mediflow-voce-${name}-`)));

function connect(port, target) {
  return new Promise((resolve, reject) => {
    const request = http.request({ host: '127.0.0.1', port, method: 'CONNECT', path: target });
    request.once('connect', response => { response.destroy(); request.destroy(); resolve(response.statusCode); });
    request.once('error', reject);
    request.end();
  });
}

test('the proxy opens tunnels only to the declared hosts on 443', async () => {
  assert.equal(hostAllowed('huggingface.co', HOSTS), true);
  assert.equal(hostAllowed('us.aws.cdn.hf.co', HOSTS), true);
  assert.equal(hostAllowed('cdn.hf.co', HOSTS), false);
  assert.equal(hostAllowed('huggingface.co.evil.example', HOSTS), false);
  assert.equal(hostAllowed('evilhuggingface.co', HOSTS), false);
  await assert.rejects(startHostProxy(['https://huggingface.co']), /local-voice-install-hosts/u);
  const proxy = await startHostProxy(HOSTS);
  try {
    assert.equal(await connect(proxy.port, 'example.com:443'), 403);
    assert.equal(await connect(proxy.port, 'huggingface.co:80'), 403);
    assert.equal(await connect(proxy.port, 'us.aws.cdn.hf.co.evil.example:443'), 403);
  } finally { await proxy.close(); }
});

test('the installer profile denies starting other programs and is checked by the Seatbelt guard', () => {
  const profile = localVoiceInstallProfile({ executables: ['/tmp/mediflow-voice', '/usr/bin/curl'], models: '/tmp/modelli', proxyPort: 4100 });
  for (const rule of ['(deny network*)', '(allow network-outbound (remote ip "localhost:4100"))', '(deny file-write*)',
    '(allow file-write* (subpath "/tmp/modelli") (literal "/dev/null"))', '(deny process-exec)', '(deny lsopen)', '(deny appleevent-send)']) {
    assert.ok(profile.includes(rule), rule);
  }
  assert.doesNotMatch(profile, /allow network-outbound \(remote ip "\*/u);
  assert.throws(() => localVoiceInstallProfile({ executables: [], models: 'relativa', proxyPort: 4100 }), /models/u);
  assert.throws(() => localVoiceInstallProfile({ executables: [], models: '/tmp/m', proxyPort: 0 }), /proxy-port/u);
  assert.ok(localVoicePlanProfile(['/tmp/mediflow-voice']).includes('(deny file-write*)'));
  const guard = spawnSync(process.execPath, ['scripts/check-seatbelt-profiles.mjs'], { encoding: 'utf8' });
  assert.equal(guard.status, 0, guard.stderr || guard.stdout);
});

test('under the installer profile curl reaches nothing but the proxy and writes only in the models folder', { skip: !darwin && 'Seatbelt solo su macOS' }, async () => {
  const root = temp('profilo');
  const models = path.join(root, 'modelli');
  mkdirSync(models);
  const source = path.join(root, 'fonte.bin');
  writeFileSync(source, 'sintetico');
  const proxy = await startHostProxy(HOSTS);
  try {
    const profile = localVoiceInstallProfile({ executables: ['/usr/bin/curl'], models, proxyPort: proxy.port });
    const curl = (args, env = {}) => spawnSync('/usr/bin/sandbox-exec', ['-p', profile, '/usr/bin/curl', '--silent', '--max-time', '10', ...args],
      { env: { PATH: '/usr/bin:/bin', ...env } }).status;
    assert.notEqual(curl(['--noproxy', '*', '--output', path.join(models, 'diretto'), 'https://example.com/']), 0, 'uscita diretta');
    assert.notEqual(curl(['--output', path.join(models, 'altro'), 'https://example.com/'], { HTTPS_PROXY: `http://127.0.0.1:${proxy.port}` }), 0, 'altro host via proxy');
    assert.equal(existsSync(path.join(models, 'altro')), false);
    assert.equal(curl(['--output', path.join(models, 'dentro.bin'), `file://${source}`]), 0, 'scrittura nella cartella dei modelli');
    assert.notEqual(curl(['--output', path.join(root, 'fuori.bin'), `file://${source}`]), 0, 'scrittura fuori dalla cartella');
    assert.equal(existsSync(path.join(root, 'fuori.bin')), false);
  } finally { await proxy.close(); rmSync(root, { recursive: true, force: true }); }
});

function fakeInstaller(root, mode) {
  const models = path.join(root, 'modelli');
  const runs = path.join(models, 'esecuzioni');
  const script = path.join(root, `mediflow-voice-${mode}`);
  writeFileSync(script, `#!/bin/bash
if [ "$2" = "plan" ]; then
  if [ -f "${models}/a.bin" ]; then s=ready; else s=missing; fi
  printf '{"event":"plan","status":"%s","directory":"${models}","total":1000,"source":"huggingface.co","hosts":["huggingface.co",".cdn.hf.co"],"files":[]}\\n' "$s"
  exit 0
fi
printf 'x' >> "${models}/esecuzioni"
printf '{"event":"progress","received":400,"total":1000}\\n'
${mode === 'wait' ? `read line
if [ "$line" = "cancel" ]; then printf '{"event":"failed","reason":"cancelled","received":0,"total":1000}\\n'; exit 1; fi` : ''}
printf 'sintetico' > "${models}/a.bin"
printf '{"event":"done","status":"ready","received":1000,"total":1000}\\n'
`, { mode: 0o755 });
  const sha = crypto.createHash('sha256').update(readFileSync(script)).digest('hex');
  let proxied = null;
  const proxy = async hosts => { proxied = hosts; return { port: 4100, close: async () => {} }; };
  const installer = createLocalVoiceModelInstaller({ binary: script, expectedSha256: sha, models, home: root, proxy });
  return { installer, models, proxied: () => proxied, runs: () => existsSync(runs) ? readFileSync(runs, 'utf8').length : 0 };
}

const settle = async (installer, phase) => { for (let i = 0; i < 400 && installer.state().phase !== phase; i++) await new Promise(resolve => setTimeout(resolve, 25)); };

test('a start runs the verified binary under Seatbelt, ends ready, and a repeat runs it again to verify the files', { skip: !darwin && 'Seatbelt solo su macOS' }, async () => {
  const root = temp('installa');
  try {
    const { installer, models, proxied, runs } = fakeInstaller(root, 'done');
    assert.equal((await installer.plan()).status, 'missing');
    assert.equal(installer.view().plan.total, 1000);
    assert.equal((await installer.start()).phase, 'running');
    assert.deepEqual(proxied(), HOSTS);
    await settle(installer, 'done');
    assert.deepEqual(installer.state(), { phase: 'done', received: 1000, total: 1000, reason: null });
    assert.equal(readFileSync(path.join(models, 'a.bin'), 'utf8'), 'sintetico');
    assert.equal(runs(), 1);
    assert.equal((await installer.plan()).status, 'ready');
    assert.equal((await installer.start()).phase, 'running');
    await settle(installer, 'done');
    assert.equal(runs(), 2);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('cancel stops the run and leaves no model file', { skip: !darwin && 'Seatbelt solo su macOS' }, async () => {
  const root = temp('annulla');
  try {
    const { installer, models } = fakeInstaller(root, 'wait');
    await installer.start();
    installer.cancel();
    await settle(installer, 'cancelled');
    assert.equal(installer.state().phase, 'cancelled');
    assert.equal(installer.state().reason, 'cancelled');
    assert.equal(existsSync(path.join(models, 'a.bin')), false);
    const read = await answerLocalVoiceModelRequest(installer, { requestId: crypto.randomUUID(), command: 'read' });
    assert.equal(read.phase, 'cancelled');
    assert.deepEqual(read.plan, { status: 'missing', total: 1000, source: 'huggingface.co' });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('the IPC answer carries only state; bad frames are not requests', async () => {
  assert.equal(isLocalVoiceModelRequest({ type: LOCAL_VOICE_MODEL_REQUEST, requestId: crypto.randomUUID(), command: 'start' }), true);
  for (const frame of [{ type: LOCAL_VOICE_MODEL_REQUEST, requestId: crypto.randomUUID(), command: 'start', url: 'https://evil.example' },
    { type: LOCAL_VOICE_MODEL_REQUEST, requestId: 'x', command: 'start' }, { type: LOCAL_VOICE_MODEL_REQUEST, requestId: crypto.randomUUID(), command: 'remove' }]) {
    assert.equal(isLocalVoiceModelRequest(frame), false);
  }
  const requestId = crypto.randomUUID();
  assert.deepEqual(await answerLocalVoiceModelRequest(null, { requestId, command: 'start' }),
    { type: LOCAL_VOICE_MODEL_RESULT, requestId, phase: 'unavailable', received: 0, total: 0, reason: 'not-installed' });
  assert.deepEqual(await answerLocalVoiceModelRequest(null, { requestId, command: 'read' }, 'program'),
    { type: LOCAL_VOICE_MODEL_RESULT, requestId, phase: 'unavailable', received: 0, total: 0, reason: 'program' });
});

test('the Web asks over the channel and reads the answer to its own request', async () => {
  const channel = new EventEmitter();
  channel.connected = true;
  channel.send = (frame, done) => {
    done(null);
    setImmediate(() => {
      channel.emit('message', { type: LOCAL_VOICE_MODEL_RESULT, requestId: 'altro', phase: 'done', received: 1, total: 1, reason: null });
      channel.emit('message', { type: LOCAL_VOICE_MODEL_RESULT, requestId: frame.requestId, phase: 'running', received: 5, total: 10, reason: null });
    });
  };
  assert.deepEqual(await requestLocalVoiceModel('start', channel), { phase: 'running', received: 5, total: 10, reason: null });
  assert.equal((await requestLocalVoiceModel('start', { connected: false })).phase, 'unavailable');
  assert.equal((await requestLocalVoiceModel('remove', channel)).phase, 'unavailable');
});

test('the launcher row says size and source before the download and offers one action at a time', () => {
  const plan = { total: 574_926_293, source: 'huggingface.co' };
  assert.deepEqual(localVoiceModelView('missing', { phase: 'idle', received: 0, total: 0, reason: null, plan }),
    { detail: 'Manca il modello della voce.', action: { command: 'start', label: 'Installa il modello (575 MB da huggingface.co)' } });
  assert.deepEqual(localVoiceModelView('missing', { phase: 'running', received: 287_463_147, total: 574_926_293, reason: null, plan }),
    { detail: 'Installazione del modello: 50%.', action: { command: 'cancel', label: 'Annulla' } });
  assert.equal(localVoiceModelView('missing', { phase: 'failed', received: 0, total: 0, reason: 'hash-mismatch', plan }).detail,
    'Installazione non riuscita: i file ricevuti non corrispondono a quelli attesi.');
  assert.equal(localVoiceModelView('ready', { phase: 'done', received: 1, total: 1, reason: null, plan }), null);
  assert.equal(localVoiceModelView('stopped', { phase: 'idle', received: 0, total: 0, reason: null, plan }), null);
  for (const text of ['Manca il modello della voce.', 'Installazione del modello: 50%.']) assert.doesNotMatch(text, /—/u);
});

test('the command line refuses when no pinned voice program exists', async () => {
  const messages = [];
  const root = temp('cli');
  try {
    mkdirSync(path.join(root, 'scripts'));
    writeFileSync(path.join(root, 'scripts/local-voice-binary.json'), '{}');
    const code = await runLocalVoiceModelInstallCli({ root, version: '0.0.0', log: message => messages.push(message), env: {} });
    assert.equal(code, 1);
    assert.match(messages.join('\n'), /non è disponibile|non è installato/u);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('the command line names the technical cause: program absent or fingerprint different', { skip: !darwin && 'Seatbelt solo su macOS' }, async () => {
  const root = temp('cli-causa');
  try {
    const binary = path.join(root, 'mediflow-voice');
    mkdirSync(path.join(root, 'scripts'));
    writeFileSync(path.join(root, 'scripts/local-voice-binary.json'), JSON.stringify({ schemaVersion: 1, version: '0.9.1', binary: 'mediflow-voice', relativePath: 'x',
      platforms: { [`darwin-${process.arch}`]: { sha256: 'a'.repeat(64), bytes: 9 } } }));
    const run = async () => { const messages = []; const code = await runLocalVoiceModelInstallCli({ root, version: '0.9.1', log: message => messages.push(message), env: { MEDIFLOW_LOCAL_VOICE_BINARY: binary, HOME: root } }); return { code, text: messages.join('\n') }; };
    assert.deepEqual(await run(), { code: 1, text: 'Voce locale non disponibile: programma assente.' });
    writeFileSync(binary, 'sintetico', { mode: 0o755 });
    assert.deepEqual(await run(), { code: 1, text: 'Voce locale non disponibile: impronta diversa dal manifesto.' });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('the voice row keeps its generic detail without a plan and carries the action with one', () => {
  assert.deepEqual(localVoiceServiceRow('stopped', 'Non attiva.', undefined), { id: 'voice', title: 'Registrazione della visita', detail: 'Non attiva.', ready: false });
  const row = localVoiceServiceRow('missing', 'Manca il modello della voce.', { phase: 'idle', received: 0, total: 0, reason: null, plan: { total: 885_098, source: 'huggingface.co' } });
  assert.deepEqual(row.action, { command: 'start', label: 'Installa il modello (1 MB da huggingface.co)' });
});

function scriptedInstaller(root, { status = 'missing', proxyDelay = 20, proxyFailures = 0 } = {}) {
  const binary = path.join(root, 'mediflow-voice');
  writeFileSync(binary, 'programma sintetico', { mode: 0o755 });
  const models = path.join(root, 'modelli');
  const installs = [];
  const spawnImpl = (command, args) => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stdin = new PassThrough();
    child.stdin.text = '';
    child.stdin.on('data', chunk => { child.stdin.text += chunk; });
    if (args.at(-1) === 'plan') {
      setImmediate(() => {
        child.stdout.end(JSON.stringify({ event: 'plan', status, directory: models, total: 10, source: 'huggingface.co', hosts: HOSTS, files: [] }) + '\n');
        child.emit('exit', 0);
      });
    } else installs.push(child);
    return child;
  };
  let failures = proxyFailures;
  const proxy = async () => {
    await new Promise(resolve => setTimeout(resolve, proxyDelay));
    if (failures > 0) { failures -= 1; throw new Error('proxy-sintetico'); }
    return { port: 4100, close: async () => {} };
  };
  let ended = 0;
  const installer = createLocalVoiceModelInstaller({ binary, expectedSha256: crypto.createHash('sha256').update('programma sintetico').digest('hex'),
    models, home: root, platform: 'darwin', spawnImpl, proxy, onFinish: () => { ended += 1; } });
  const finish = async (child, event) => {
    const before = ended;
    child.stdout.end(JSON.stringify(event) + '\n');
    setImmediate(() => child.emit('exit', 0));
    for (let i = 0; i < 400 && ended === before; i++) await new Promise(resolve => setTimeout(resolve, 5));
  };
  return { installer, installs, finish };
}

test('two concurrent starts run one installation and the second gets the state of the first', async () => {
  const root = temp('concorrenti');
  try {
    const { installer, installs, finish } = scriptedInstaller(root);
    const [first, second] = await Promise.all([installer.start(), installer.start()]);
    assert.equal(installs.length, 1);
    assert.deepEqual(second, first);
    assert.equal(first.phase, 'running');
    installer.cancel();
    assert.equal(installs[0].stdin.text, 'cancel\n');
    await finish(installs[0], { event: 'failed', reason: 'cancelled' });
    assert.equal(installer.state().phase, 'cancelled');
    await installer.start();
    assert.equal(installs.length, 2);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a start that fails releases the reservation, and a cancel during the start reaches the process', async () => {
  const root = temp('prenotazione');
  try {
    const { installer, installs } = scriptedInstaller(root, { proxyFailures: 1 });
    await assert.rejects(installer.start(), /proxy-sintetico/u);
    assert.equal(installs.length, 0);
    const started = installer.start();
    installer.cancel();
    await started;
    assert.equal(installs.length, 1);
    assert.equal(installs[0].stdin.text, 'cancel\n');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a model whose sizes look ready is still verified by the installer on an explicit request', async () => {
  const root = temp('impronte');
  try {
    const { installer, installs, finish } = scriptedInstaller(root, { status: 'ready' });
    assert.equal((await installer.start()).phase, 'running');
    assert.equal(installs.length, 1);
    await finish(installs[0], { event: 'done', status: 'ready', received: 10, total: 10 });
    assert.equal(installer.state().phase, 'done');
  } finally { rmSync(root, { recursive: true, force: true }); }
});
