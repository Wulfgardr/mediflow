import { spawn } from 'node:child_process';
import { mkdirSync, realpathSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { localVoiceBinary, localVoiceExecutables, localVoiceModelsDirectory, pinnedLocalVoiceEntry, stageVerifiedBinary, verifyLocalVoiceBinary, localVoiceProgramDiagnosis } from './local-voice-service.mjs';
import { LOCAL_VOICE_MODEL_COMMANDS, LOCAL_VOICE_MODEL_REQUEST, LOCAL_VOICE_MODEL_RESULT } from '../lib/local-voice/model-install.mjs';

const CURL = '/usr/bin/curl';
const HOST_RE = /^\.?[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/u;

/** @param {string} host @param {readonly string[]} allowed */
export function hostAllowed(host, allowed) {
  const name = host.toLowerCase();
  return allowed.some(entry => entry.startsWith('.') ? name.endsWith(entry) && name.length > entry.length : name === entry);
}

/** Seatbelt filters network peers only by port, never by name: the installer may reach one loopback port, the proxy below. */
export function localVoiceInstallProfile({ executables, models, proxyPort }) {
  if (!Number.isInteger(proxyPort) || proxyPort < 1 || proxyPort > 65535) throw new Error('local-voice-install-proxy-port');
  if (!path.isAbsolute(models)) throw new Error('local-voice-install-models');
  return '(version 1) (allow default) (deny network*)'
    + ` (allow network-outbound (remote ip "localhost:${proxyPort}"))`
    + ` (deny file-write*) (allow file-write* (subpath ${JSON.stringify(models)}) (literal "/dev/null"))`
    + ` (deny process-exec) (allow process-exec ${executables.map(file => `(literal ${JSON.stringify(file)})`).join(' ')})`
    + ' (deny lsopen) (deny appleevent-send)';
}

/** Reading the plan needs neither network nor writes. */
export function localVoicePlanProfile(executables) {
  return '(version 1) (allow default) (deny network*) (deny file-write*)'
    + ` (deny process-exec) (allow process-exec ${executables.map(file => `(literal ${JSON.stringify(file)})`).join(' ')})`
    + ' (deny lsopen) (deny appleevent-send)';
}

/** A CONNECT proxy on the loopback that opens tunnels only to the hosts the installer declares, on port 443. */
export async function startHostProxy(allowed, { log = () => {} } = {}) {
  if (!Array.isArray(allowed) || !allowed.length || allowed.some(host => typeof host !== 'string' || !HOST_RE.test(host))) throw new Error('local-voice-install-hosts');
  const sockets = new Set();
  const server = http.createServer((_request, response) => { response.writeHead(405).end(); });
  server.on('connect', (request, client, head) => {
    sockets.add(client); client.once('close', () => sockets.delete(client));
    const match = /^([^:]+):(\d+)$/u.exec(request.url ?? '');
    if (!match || match[2] !== '443' || !hostAllowed(match[1], allowed)) {
      log(`Voce: connessione rifiutata verso ${request.url ?? '?'}`);
      client.end('HTTP/1.1 403 Forbidden\r\n\r\n');
      return;
    }
    const upstream = net.connect(443, match[1], () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) upstream.write(head);
      upstream.pipe(client); client.pipe(upstream);
    });
    sockets.add(upstream); upstream.once('close', () => sockets.delete(upstream));
    const close = () => { upstream.destroy(); client.destroy(); };
    upstream.on('error', close); client.on('error', close);
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const address = server.address();
  return {
    port: typeof address === 'object' && address ? address.port : 0,
    close: () => new Promise(resolve => { for (const socket of sockets) socket.destroy(); server.close(() => resolve()); }),
  };
}

function lines(stream, onEvent) {
  let buffer = '';
  stream.setEncoding('utf8');
  stream.on('data', chunk => {
    buffer += chunk;
    let newline;
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, newline); buffer = buffer.slice(newline + 1);
      try { onEvent(JSON.parse(line)); } catch { onEvent({ event: 'failed', reason: 'output' }); }
    }
    if (buffer.length > 4096) buffer = '';
  });
}

const idle = Object.freeze({ phase: 'idle', received: 0, total: 0, reason: null });

/**
 * One installation at a time, started only by an explicit request. The verified binary runs `install-model` in its own
 * Seatbelt profile, with HTTPS through the host proxy; the voice service itself never downloads.
 * @param {{ binary: string, expectedSha256: string, expectedBytes?: number, models?: string, home?: string, log?: (message: string) => void, onFinish?: () => void, platform?: NodeJS.Platform, spawnImpl?: typeof spawn, proxy?: typeof startHostProxy }} options
 */
export function createLocalVoiceModelInstaller({ binary, expectedSha256, expectedBytes, home = process.env.HOME ?? '', models = localVoiceModelsDirectory({ HOME: home }), log = () => {}, onFinish = () => {}, platform = process.platform, spawnImpl = spawn, proxy = startHostProxy }) {
  let state = { ...idle };
  let running = null;
  let starting = null;
  let cancelOnStart = false;
  let plan = null;
  const env = proxyPort => ({ PATH: '/usr/bin:/bin', HOME: home, ...(models ? { MEDIFLOW_LOCAL_VOICE_MODELS: models } : {}),
    ...(process.env.MEDIFLOW_NETWORK_DISABLED ? { MEDIFLOW_NETWORK_DISABLED: process.env.MEDIFLOW_NETWORK_DISABLED } : {}),
    ...(proxyPort ? { HTTPS_PROXY: `http://127.0.0.1:${proxyPort}`, https_proxy: `http://127.0.0.1:${proxyPort}` } : {}) });
  const staged = () => {
    if (platform !== 'darwin') throw new Error('local-voice-install-unsupported');
    const check = verifyLocalVoiceBinary(binary, { expectedSha256, expectedBytes, platform });
    if (!check.ok) throw new Error(`local-voice-binary-${check.reason}`);
    const stage = stageVerifiedBinary(check.bytes);
    return { ...stage, executables: [...localVoiceExecutables(stage.stagedBinary, check.bytes), CURL] };
  };
  const readPlan = () => new Promise((resolve, reject) => {
    let stage;
    try { stage = staged(); } catch (error) { reject(error); return; }
    const child = spawnImpl('/usr/bin/sandbox-exec', ['-p', localVoicePlanProfile(stage.executables.filter(file => file !== CURL)),
      stage.executables[0], 'install-model', 'plan'], { env: env(null), stdio: ['ignore', 'pipe', 'ignore'] });
    let value = null;
    lines(child.stdout, event => { if (event?.event === 'plan') value = event; });
    child.once('error', error => { stage.cleanup(); reject(error); });
    child.once('exit', () => {
      stage.cleanup();
      if (value && typeof value.directory === 'string' && path.isAbsolute(value.directory) && Array.isArray(value.hosts) && Number.isSafeInteger(value.total)) resolve(value);
      else reject(new Error('local-voice-install-plan'));
    });
  });
  return {
    state: () => ({ ...state }),
    view: () => ({ ...state, ...(plan ? { plan: { total: plan.total, source: plan.source } } : {}) }),
    async plan() { plan = await readPlan(); return plan; },
    start() {
      if (running) return Promise.resolve({ ...state });
      starting ??= launch().finally(() => { starting = null; cancelOnStart = false; });
      return starting;
    },
    cancel() {
      if (starting && !running) cancelOnStart = true;
      if (!running) return { ...state };
      running.cancelled = true;
      running.child.stdin.end('cancel\n');
      return { ...state };
    },
    stop() { if (running) { running.cancelled = true; running.child.stdin.end('cancel\n'); } },
  };

  async function launch() {
    const current = plan ?? await readPlan();
    plan = current;
    mkdirSync(current.directory, { recursive: true, mode: 0o700 });
    const directory = realpathSync(current.directory);
    const tunnel = await proxy(current.hosts, { log });
    let stage;
    try { stage = staged(); } catch (error) { await tunnel.close(); throw error; }
    state = { phase: 'running', received: 0, total: current.total, reason: null };
    const child = spawnImpl('/usr/bin/sandbox-exec', ['-p', localVoiceInstallProfile({ executables: stage.executables, models: directory, proxyPort: tunnel.port }),
      stage.executables[0], 'install-model'], { env: env(tunnel.port), stdio: ['pipe', 'pipe', 'ignore'] });
    child.stdin.on('error', () => {});
    running = { child, cancelled: cancelOnStart };
    if (cancelOnStart) child.stdin.end('cancel\n');
    lines(child.stdout, event => {
      if (event?.event === 'progress' && state.phase === 'running') state = { ...state, received: event.received, total: event.total };
      else if (event?.event === 'done') state = { phase: 'done', received: event.total, total: event.total, reason: null };
      else if (event?.event === 'failed') state = { phase: event.reason === 'cancelled' ? 'cancelled' : 'failed', received: 0, total: state.total, reason: event.reason ?? 'failed' };
    });
    const finish = () => {
      if (state.phase === 'running') state = { phase: running?.cancelled ? 'cancelled' : 'failed', received: 0, total: state.total, reason: running?.cancelled ? 'cancelled' : 'exited' };
      running = null; plan = null; stage.cleanup(); void tunnel.close();
      log(`Voce: installazione del modello ${state.phase === 'done' ? 'completata' : `non completata (${state.reason})`}.`);
      onFinish();
    };
    child.once('error', finish);
    child.once('exit', finish);
    log('Voce: installazione del modello avviata.');
    return { ...state };
  }
}

/** Web requests reach the launcher on the existing IPC channel: three commands, nothing else. */
export async function answerLocalVoiceModelRequest(installer, frame, absence = 'not-installed') {
  const reply = state => ({ type: LOCAL_VOICE_MODEL_RESULT, requestId: frame.requestId, ...state });
  if (!installer) return reply({ phase: 'unavailable', received: 0, total: 0, reason: absence });
  try {
    if (frame.command === 'start') return reply(await installer.start());
    if (frame.command === 'cancel') return reply(installer.cancel());
    const current = installer.state();
    if (current.phase === 'running') return reply(current);
    const plan = await installer.plan();
    return reply({ ...current, plan: { status: plan.status, total: plan.total, source: plan.source } });
  } catch (error) {
    return reply({ phase: 'failed', received: 0, total: 0, reason: error instanceof Error ? error.message : 'failed' });
  }
}

export function isLocalVoiceModelRequest(frame) {
  return frame?.type === LOCAL_VOICE_MODEL_REQUEST && typeof frame.requestId === 'string' && /^[a-f0-9-]{36}$/u.test(frame.requestId)
    && LOCAL_VOICE_MODEL_COMMANDS.includes(frame.command) && Object.keys(frame).sort().join(',') === 'command,requestId,type';
}

const REASONS = {
  unreachable: 'il server non risponde', interrupted: 'il collegamento si è interrotto', refused: 'il server ha rifiutato la richiesta',
  write: 'non si può scrivere nella cartella del modello', 'hash-mismatch': 'i file ricevuti non corrispondono a quelli attesi',
  'network-disabled': 'le uscite di rete sono disattivate', cancelled: 'annullata',
};

const megabytes = bytes => `${Math.max(1, Math.round(bytes / 1_000_000))} MB`;

/** What the launcher row says about the model and which single action it offers. */
export function localVoiceModelView(voice, model) {
  if (!model || !['missing', 'incomplete', 'ready'].includes(voice)) return null;
  if (model.phase === 'running') {
    const percent = model.total ? Math.floor((model.received / model.total) * 100) : 0;
    return { detail: `Installazione del modello: ${percent}%.`, action: { command: 'cancel', label: 'Annulla' } };
  }
  if (voice === 'ready') return null;
  const offer = model.plan ? { command: 'start', label: `Installa il modello (${megabytes(model.plan.total)} da ${model.plan.source})` } : null;
  if (model.phase === 'failed' || model.phase === 'cancelled') {
    return { detail: `Installazione ${model.phase === 'cancelled' ? 'annullata' : `non riuscita: ${REASONS[model.reason] ?? 'errore imprevisto'}`}.`, action: offer && { ...offer, label: 'Riprova' } };
  }
  return offer ? { detail: voice === 'missing' ? 'Manca il modello della voce.' : 'Il modello della voce è incompleto.', action: offer } : null;
}

/** `--installa-voce`: the same installation, from the terminal, with the size and the source said before it starts. */
export async function runLocalVoiceModelInstallCli({ root, version, log, env = process.env, signals = process, every = 1000 }) {
  const pinned = pinnedLocalVoiceEntry(root, { version });
  if (!pinned.ok) { log('La voce locale non è disponibile su questo computer.'); return 1; }
  const installer = createLocalVoiceModelInstaller({ binary: localVoiceBinary(root, env), expectedSha256: pinned.entry.sha256,
    expectedBytes: pinned.entry.bytes, models: localVoiceModelsDirectory(env), home: env.HOME ?? '', log });
  let plan;
  try { plan = await installer.plan(); }
  catch (error) { log(`Voce locale non disponibile: ${localVoiceProgramDiagnosis(/^local-voice-binary-(.+)$/u.exec(error instanceof Error ? error.message : '')?.[1] ?? 'invalid')}.`); return 1; }
  log(plan.status === 'ready' ? 'Il modello della voce è presente: ne verifico le impronte. Ctrl+C annulla.'
    : `Scarico il modello della voce: ${megabytes(plan.total)} da ${plan.source}. Ctrl+C annulla.`);
  const cancel = () => installer.cancel();
  signals.once('SIGINT', cancel);
  try {
    await installer.start();
    let shown = -10;
    await new Promise(resolve => {
      const timer = setInterval(() => {
        const current = installer.state();
        if (current.phase !== 'running') { clearInterval(timer); resolve(); return; }
        const percent = current.total ? Math.floor((current.received / current.total) * 100) : 0;
        if (percent >= shown + 10) { shown = percent - (percent % 10); log(`${percent}%`); }
      }, every);
    });
  } finally { signals.off('SIGINT', cancel); }
  const outcome = installer.state();
  if (outcome.phase === 'done') { log('Modello della voce installato.'); return 0; }
  log(outcome.phase === 'cancelled' ? 'Installazione annullata: nessun file lasciato a metà.' : `Installazione non riuscita: ${REASONS[outcome.reason] ?? 'errore imprevisto'}.`);
  return 1;
}

/** The launcher row of the voice: the model state replaces the generic detail and carries its one action. */
export function localVoiceServiceRow(voice, detail, model) {
  const view = localVoiceModelView(voice, model);
  return { id: 'voice', title: 'Registrazione della visita', detail: view?.detail ?? detail, ready: voice === 'ready', ...(view?.action ? { action: view.action } : {}) };
}
