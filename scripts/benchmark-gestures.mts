import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { cpus, platform, release } from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { chromium, expect, request, type APIRequestContext, type APIResponse, type Browser, type CDPSession, type Page, type Request } from '@playwright/test';
import Database from 'better-sqlite3';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { isolatedChromeLaunch } from '../e2e/fixtures/secure-browser.ts';
import { localClientProofHeaders, trustedWebRequestHeaders } from '../e2e/fixtures/trusted-web-request.ts';
import { openPatientSection } from '../e2e/utils.ts';
import { syntheticTaxCode } from '../lib/patient-identity.test-support.ts';
import { sealAgentItemNode } from '../packages/agent-client/src/cassette-crypto.ts';
import { agentRequest } from '../packages/agent-client/src/visit-client.ts';
import { decryptData, encryptData } from '../lib/security/security.ts';
import { deriveUnlockMaterial, openUnlockWrapping } from '../lib/security/unlock-credential.ts';
import { installSearchObservation } from './observe-gesture-search.mjs';
import { standaloneDirectory } from './node-runtime-contract.mjs';
import { stopServer, trackClose } from '../visual-qualification/owned-server.mjs';

const root = path.resolve(import.meta.dirname, '..');
const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
const passphrase = 'Accesso al banco sintetico MediFlow';
const lockTitle = 'Sblocca MediFlow';
const searchSelector = '#ricerca-pazienti';
const rows = '[data-testid="lume-patient-row"]';
const worklist = '[data-testid="lume-worklist"]';
const sheet = '[data-testid="lume-scheda-header"]';
const receiptText = 'Registrata alle';
const noteText = 'Nota sintetica per il banco di misura.';
const timeout = 25_000;
const envKeys = ['PATH', 'HOME', 'SYSTEMROOT', 'WINDIR', 'TMPDIR', 'TMP', 'TEMP', 'LANG', 'LC_ALL', 'TZ'];
const osEnv = Object.fromEntries(envKeys.map(key => [key, process.env[key]]).filter(([, value]) => value !== undefined));
const interrupted = new AbortController();
const interrupt = (signal: NodeJS.Signals) => interrupted.abort(new Error(signal));
process.once('SIGTERM', interrupt);
process.once('SIGINT', interrupt);

const { values } = parseArgs({ options: {
  runs: { type: 'string', default: '20' },
  volumes: { type: 'string', default: '300,3000' },
  out: { type: 'string' },
  profile: { type: 'boolean' },
  budget: { type: 'string' },
  'opening-budget': { type: 'string' },
} });
const runs = Number(values.runs);
const volumes = values.volumes.split(',').map(Number);
assert(Number.isSafeInteger(runs) && runs >= 1 && runs <= 100, '--runs must be an integer from 1 to 100');
assert(volumes.every(n => Number.isSafeInteger(n) && n >= 20 && n <= 30_000), '--volumes must contain integers from 20 to 30000');
assert(new Set(volumes).size === volumes.length, '--volumes must be distinct');
const counters = ['patientReads', 'decryptions', 'patientResponseBytes'] as const;
type UnlockCounters = Record<typeof counters[number], number>;
const budgets: Record<string, UnlockCounters> | undefined = values.budget
  ? JSON.parse(await readFile(values.budget, 'utf8')) : undefined;
if (budgets) for (const volume of volumes) {
  for (const counter of counters) {
    const limit = budgets[volume]?.[counter];
    assert(Number.isSafeInteger(limit) && limit > 0, `Invalid budget for ${volume}/${counter}`);
  }
}

const openingBudgets: Record<string, OpenPatientCounters> | undefined = values['opening-budget']
  ? JSON.parse(await readFile(values['opening-budget'], 'utf8')) : undefined;
const openingCounterNames = ['patientReads', 'clinicalReads'] as const;
type OpenPatientCounters = Record<typeof openingCounterNames[number], number>;
if (openingBudgets) for (const volume of volumes) {
  for (const counter of openingCounterNames) {
    const limit = openingBudgets[volume]?.[counter];
    assert(Number.isSafeInteger(limit) && limit > 0, `Invalid opening budget for ${volume}/${counter}`);
  }
}

const openingResources = new Set([
  '/api/entries', '/api/checkups', '/api/attachments', '/api/therapies',
  '/api/observations', '/api/service-prescriptions', '/api/service-prescription-items',
  '/api/prosthetic-prescriptions', '/api/siss-handoffs',
]);

const bundle = standaloneDirectory(root);
const identity = JSON.parse(await readFile(path.join(bundle, 'mediflow-build-identity.json'), 'utf8'));
const contract = JSON.parse(await readFile(path.join(bundle, 'mediflow-runtime-contract.json'), 'utf8'));
const revision = git('rev-parse', 'HEAD');
assert.equal(identity.revision, revision, 'Run npm run build on the current commit before benchmarking');
assert.equal(git('diff', 'HEAD', '--name-only'), '', 'Tracked files differ from the production build');

type ServerRequest = {
  path: string; method: string; timestamp: number; ms: number; status: number;
  sqliteMs: number; sqliteCalls: number; sqliteWriteMs?: number; sqliteWrites?: number;
  jsonMs?: number; jsonCalls?: number; sqliteCommitMs?: number; sqliteCommits?: number;
};
type Gesture = 'coldStart' | 'unlockList' | 'openPatient' | 'search' | 'searchImmediate' | 'saveNote' | 'importDocument';
type AgentGesture = 'context' | 'openDeposit' | 'depositNote' | 'depositPdf' | 'closeDeposit';
type Surface = 'web' | 'headlessHttp' | 'agentCassette';
type Sample = {
  ms: number;
  phases?: Record<string, number>;
  requestBytes?: number;
  responseBytes?: number;
  requests?: ServerRequest[];
  browser?: BrowserSample;
  unlockCounters?: UnlockCounters;
  openPatientCounters?: OpenPatientCounters;
  openPatientRequests?: string[];
};
type BrowserSample = {
  ms: number;
  decryptions: number;
  crypto: Record<string, { calls: number; spanMs: number }>;
  resources: { path: string; firstByteMs: number; ms: number; bytes: number }[];
};
declare global {
  interface Window {
    searchObservation: { arm: (id: string) => void; sample: { ms: number } | null };
    gestureProbe: { arm: (trigger: string) => void; take: () => BrowserSample };
  }
}
type Cohort = {
  patients: number;
  cardinalities: Record<string, number>;
  fixtureSha256: string;
  audit?: Record<string, number>;
  samples: Record<Surface, Partial<Record<Gesture | AgentGesture, Sample[]>>>;
};
const report = {
  revision, buildId: identity.buildId, node: process.version, cpu: cpus()[0]?.model, os: platform(), release: release(),
  startedAt: new Date().toISOString(), finishedAt: null as string | null, profiled: Boolean(values.profile), runs, chrome: '', cohorts: [] as Cohort[],
};

async function freePort(): Promise<number> {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  assert(address && typeof address !== 'string' && address.port !== 3000);
  return address.port;
}

async function withServer<T>(data: string, action: (origin: string, requests: ServerRequest[], start: number, readyMs: number) => Promise<T>) {
  interrupted.signal.throwIfAborted();
  const port = await freePort();
  const origin = 'http://127.0.0.1:' + port;
  const start = performance.now();
  const probe = path.join(import.meta.dirname, 'benchmark-patient-list-server-probe.cjs');
  const args = values.profile ? ['--require', probe, 'server.js'] : ['server.js'];
  const child = spawn(process.execPath, args, {
    cwd: bundle, stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    env: { ...osEnv, HOME: data, USERPROFILE: data, NODE_ENV: 'production', HOSTNAME: '127.0.0.1', PORT: String(port),
      NEXT_TELEMETRY_DISABLED: '1', MEDIFLOW_APP_REVISION: revision,
      MEDIFLOW_APP_SOURCE_FINGERPRINT: identity.sourceFingerprint,
      MEDIFLOW_NEXT_DIST_DIR: contract.distDir, MEDIFLOW_DATA_DIR: data,
      MEDIFLOW_E2E_DISABLE_LEGACY_COPY: '1', MEDIFLOW_BENCHMARK_WRITE_PROFILE: '1' },
  });
  const closed = trackClose(child);
  let output = '';
  const collect = (chunk: Buffer) => { output = (output + chunk.toString()).slice(-16_000); };
  child.stdout?.on('data', collect);
  child.stderr?.on('data', collect);
  const requests: ServerRequest[] = [];
  child.on('message', (sample: ServerRequest) => {
    if (typeof sample.path !== 'string') return;
    requests.push(sample);
    if (requests.length > 2500) requests.shift();
  });
  const stop = () => child.kill('SIGTERM');
  interrupted.signal.addEventListener('abort', stop, { once: true });
  try {
    for (;;) {
      interrupted.signal.throwIfAborted();
      assert(child.exitCode === null && child.signalCode === null && performance.now() - start < timeout, 'Production server unavailable');
      if (!output.includes('✓ Ready in')) { await sleep(10); continue; }
      const response = await fetch(origin + '/api/system/revision', { signal: AbortSignal.timeout(500) }).catch(() => null);
      if (response?.ok) {
        const info = await response.json();
        assert.equal(info.sourceFingerprint, identity.sourceFingerprint, 'Unexpected runtime identity');
        break;
      }
      await sleep(10);
    }
    return await action(origin, requests, start, performance.now() - start);
  } catch (error) {
    console.error(output);
    throw error;
  } finally {
    interrupted.signal.removeEventListener('abort', stop);
    await stopServer(child, closed);
  }
}

function installBrowserProbe({ profile, budget }: { profile: boolean; budget: boolean }) {
  let start = 0;
  let armed = '';
  let active = false;
  let decryptions = 0;
  let cryptoSpans: Record<string, { calls: number; first: number; last: number }> = {};
  const begin = () => {
    active = true;
    start = performance.now();
    cryptoSpans = {};
    decryptions = 0;
  };
  for (const event of ['click', 'input', 'change']) {
    document.addEventListener(event, () => {
      if (armed !== event) return;
      armed = '';
      begin();
    }, { capture: true });
  }
  if (profile || budget) {
    const methods = ['deriveBits', 'deriveKey', 'encrypt', 'decrypt'] as const;
    const subtle = Object.getPrototypeOf(crypto.subtle);
    for (const name of profile ? methods : ['decrypt'] as const) {
      const original = subtle[name] as (...args: unknown[]) => Promise<unknown>;
      subtle[name] = function (...args: unknown[]) {
        const pending = original.apply(this, args);
        if (!active) return pending;
        if (name === 'decrypt') decryptions++;
        if (!profile) return pending;
        const algorithm = args[0] as { name?: string } | string;
        const key = name + ':' + (typeof algorithm === 'string' ? algorithm : algorithm?.name);
        const span = cryptoSpans[key] ??= { calls: 0, first: performance.now(), last: 0 };
        span.calls++;
        void pending.then(() => { span.last = performance.now(); }, () => { span.last = performance.now(); });
        return pending;
      };
    }
  }
  window.gestureProbe = {
    arm: trigger => {
      active = false;
      armed = trigger;
    },
    take: () => {
      if (!active) throw new Error('The expected gesture event was not observed');
      const end = performance.now();
      active = false;
      const resources = profile ? performance.getEntriesByType('resource')
        .filter((entry): entry is PerformanceResourceTiming => entry instanceof PerformanceResourceTiming)
        .flatMap(entry => {
          const url = new URL(entry.name);
          if (url.origin !== location.origin || entry.responseEnd < start || entry.startTime > end) return [];
          const api = url.pathname.startsWith('/api/');
          const rsc = url.searchParams.has('_rsc');
          if (!api && !rsc) return [];
          return [{ path: url.pathname.replace(/\/patients\/[^/]+/u, '/patients/:id') + (rsc ? ' (RSC)' : ''),
            firstByteMs: entry.responseStart - start, ms: entry.duration, bytes: entry.encodedBodySize }];
        }) : [];
      return { ms: end - start, decryptions, resources, crypto: Object.fromEntries(Object.entries(cryptoSpans).map(([name, span]) =>
        [name, { calls: span.calls, spanMs: Math.max(0, span.last - span.first) }])) };
    },
  };
}

const absoluteNow = () => performance.timeOrigin + performance.now();
const pathOf = (url: string) => new URL(url).pathname;
const documentName = (iteration: number | 'warmup', surface: Surface) => `documento-sintetico-${surface}-${iteration}.pdf`;
const patient = (index: number) => ({
  id: 'perf-patient-' + String(index).padStart(6, '0'),
  firstName: 'Persona' + String(index).padStart(6, '0'),
});
const browserMetrics = async (cdp: CDPSession | undefined) => new Map(
  (await cdp?.send('Performance.getMetrics'))?.metrics.map(metric => [metric.name, metric.value]) ?? [],
);

type Ready = [selector: string, text?: string, exact?: boolean];

async function waitDom(page: Page, ...conditions: Ready[]) {
  try {
    await page.waitForFunction(conditions => conditions.every(([selector, text = '', exact]) =>
      [...document.querySelectorAll(selector)].some(node => {
        const content = (node.textContent ?? '').trim();
        return node.getBoundingClientRect().height > 0 && (exact ? content === text : content.includes(text));
      })), conditions, { timeout });
  } catch (error) {
    throw new Error('Readiness not reached: ' + JSON.stringify(conditions), { cause: error });
  }
}

async function sampleWeb(page: Page, requests: ServerRequest[], cdp: CDPSession | undefined, trigger: string,
  act: () => Promise<unknown>, ready: () => Promise<unknown>): Promise<Sample> {
  const before = await browserMetrics(cdp);
  await page.evaluate(event => window.gestureProbe.arm(event), trigger);
  const start = absoluteNow();
  await act();
  const observed = await ready();
  const browser = await page.evaluate(() => window.gestureProbe.take());
  if (typeof observed === 'number') browser.ms = observed;
  const end = absoluteNow();
  const after = await browserMetrics(cdp);
  const fields = ['ScriptDuration', 'LayoutDuration', 'RecalcStyleDuration', 'TaskDuration'];
  return { ms: browser.ms, ...(budgets ? { browser } : {}), ...(values.profile ? {
    browser, requests: inWindow(requests, start, end),
    phases: Object.fromEntries(fields.map(field => [field, 1000 * ((after.get(field) ?? 0) - (before.get(field) ?? 0))])),
  } : {}) };
}

function inWindow(requests: ServerRequest[], start: number, end: number) {
  return requests.filter(item => item.timestamp + item.ms >= start && item.timestamp <= end);
}

async function lockedPage(page: Page) {
  await page.goto('/?area=incarico', { waitUntil: 'domcontentloaded', timeout });
  await page.getByRole('heading', { name: lockTitle, exact: true }).waitFor({ timeout });
}

async function adoptPassphrase(page: Page, pin: string) {
  page.setDefaultTimeout(timeout);
  await lockedPage(page);
  await page.getByLabel('PIN operatore', { exact: true }).fill(pin);
  await page.getByRole('button', { name: 'Sblocca', exact: true }).click();
  await page.getByRole('navigation', { name: 'Navigazione principale', exact: true }).waitFor({ timeout });
  await page.getByRole('complementary', { name: 'MediFlow', exact: true }).getByRole('link', { name: 'Impostazioni', exact: true }).click();
  await page.getByRole('link', { name: 'Accesso', exact: true }).click();
  const form = page.getByTestId('settings-access-adopt');
  await form.getByLabel('PIN attuale', { exact: true }).fill(pin);
  await form.getByLabel('Nuova passphrase', { exact: true }).fill(passphrase);
  await form.getByLabel('Conferma nuova passphrase', { exact: true }).fill(passphrase);
  await form.getByRole('button', { name: 'Prepara il nuovo kit', exact: true }).click();
  const kit = page.getByTestId('recovery-kit');
  const download = page.waitForEvent('download');
  await kit.getByRole('button', { name: 'Scarica kit di recupero' }).click();
  const artifact = await download;
  try {
    await kit.getByRole('checkbox').check();
    await kit.getByRole('button', { name: 'Attiva la nuova passphrase' }).click();
    await expect(kit).toBeHidden({ timeout });
  } finally {
    await artifact.delete();
  }
}

function put(cohort: Cohort, surface: Surface, gesture: Gesture | AgentGesture, sample: Sample) {
  const group = cohort.samples[surface][gesture] ??= [];
  group.push(sample);
}

async function webGestures(browser: Browser, origin: string, requests: ServerRequest[], cohort: Cohort,
  iteration: number, pdf: Buffer, record: boolean) {
  const context = await browser.newContext({ baseURL: origin, viewport: { width: 1440, height: 960 } });
  try {
    const page = await context.newPage();
    const active = new Set<Request>();
    let lastActivity = absoluteNow();
    page.on('request', request => {
      if (new URL(request.url()).origin !== origin) return;
      active.add(request);
      lastActivity = absoluteNow();
    });
    const settle = (request: Request) => {
      if (active.delete(request)) lastActivity = absoluteNow();
    };
    page.on('requestfinished', settle);
    page.on('requestfailed', settle);
    page.setDefaultTimeout(timeout);
    await page.addInitScript(installSearchObservation, { input: searchSelector, row: rows, worklist });
    await page.addInitScript(installBrowserProbe, { profile: Boolean(values.profile), budget: Boolean(budgets) });
    const cdp = values.profile ? await context.newCDPSession(page) : undefined;
    await cdp?.send('Performance.enable');
    await lockedPage(page);
    await page.getByLabel('Passphrase', { exact: true }).fill(passphrase);
    const save = (gesture: Gesture, sample: Sample) => { if (record) put(cohort, 'web', gesture, sample); };
    const measure = (trigger: string, act: () => Promise<unknown>, ready: () => Promise<unknown>) =>
      sampleWeb(page, requests, cdp, trigger, act, ready);

    const target = patient(iteration % cohort.patients);
    const armSearch = () => page.evaluate(id => window.searchObservation.arm(id), target.id);
    const searchInput = page.locator(searchSelector);
    const search = () => measure('input', () => searchInput.fill(target.firstName), async () => {
      const observed = await page.waitForFunction(() => window.searchObservation.sample, undefined, { timeout });
      try { return (await observed.jsonValue())!.ms; }
      finally { await observed.dispose(); }
    });
    await armSearch();

    const reads: Request[] = [];
    const onRequest = (request: Request) => {
      if (request.method() === 'GET' && pathOf(request.url()) === '/api/patients') reads.push(request);
    };
    if (budgets) page.on('request', onRequest);
    const unlock = await measure('click', () => page.getByRole('button', { name: 'Sblocca', exact: true }).click(), () =>
      waitDom(page, ['[data-testid="lume-worklist"] span', cohort.patients + ' risultati', true], [searchSelector + ':enabled'], [rows]));
    page.off('request', onRequest);
    if (budgets) {
      assert(reads.length > 0, 'No patient directory request observed');
      const sizes = await Promise.all(reads.map(async request => {
        const response = await request.response();
        assert(response && response.ok(), 'Patient directory request did not succeed');
        return (await response.body()).byteLength;
      }));
      assert(unlock.browser && unlock.browser.decryptions > 0, 'No unlock decryption observed');
      unlock.unlockCounters = { patientReads: reads.length, decryptions: unlock.browser.decryptions,
        patientResponseBytes: sizes.reduce((total, bytes) => total + bytes, 0) };
    }
    save('unlockList', unlock);
    if (budgets && unlock.unlockCounters) for (const counter of counters) {
      const actual = unlock.unlockCounters[counter];
      const limit = budgets[cohort.patients][counter];
      assert(actual <= limit, `Unlock budget exceeded for ${cohort.patients}/${counter}: ${actual} > ${limit}`);
    }

    save('searchImmediate', await search());
    await searchInput.fill('');
    await waitDom(page, [worklist + ' span', cohort.patients + ' risultati', true], [rows]);
    const settleRequests = () => expect.poll(() => active.size === 0 && absoluteNow() - lastActivity >= 120,
      { timeout, intervals: [25] }).toBe(true);
    await settleRequests();
    await page.evaluate(() => new Promise<void>(resolve => requestIdleCallback(() => resolve(), { timeout: 1000 })));
    await armSearch();
    save('search', await search());
    const patientResource = '/api/patients/' + target.id;
    const openingRequests: Request[] = [];
    const trackOpening = (request: Request) => {
      const url = new URL(request.url());
      if (url.origin === origin && request.method() === 'GET'
        && (url.pathname === patientResource || openingResources.has(url.pathname))) openingRequests.push(request);
    };
    if (openingBudgets) page.on('request', trackOpening);
    const opening = await measure('click', () => page.getByRole('link', { name: 'Apri scheda paziente', exact: true }).click(), () =>
      waitDom(page, [sheet, target.firstName], [sheet + ' a[href$="?voce=nuova"]', 'Nuova voce']));
    if (openingBudgets) {
      await settleRequests();
      page.off('request', trackOpening);
      const requested = openingRequests.map(request => {
        const url = new URL(request.url());
        return url.pathname === patientResource ? '/api/patients/:id' : url.pathname + (url.searchParams.has('patientId') ? '?patientId' : '');
      });
      opening.openPatientRequests = requested;
      opening.openPatientCounters = {
        patientReads: requested.filter(resource => resource === '/api/patients/:id').length,
        clinicalReads: requested.filter(resource => resource !== '/api/patients/:id').length,
      };
      for (const counter of openingCounterNames) {
        const actual = opening.openPatientCounters[counter];
        const limit = openingBudgets[cohort.patients][counter];
        assert(actual > 0 && actual <= limit, `Opening budget exceeded for ${cohort.patients}/${counter}: ${actual} (limit ${limit}); ${requested.join(', ')}`);
      }
    }
    save('openPatient', opening);

    await page.getByRole('link', { name: 'Nuova voce', exact: true }).click();
    await page.getByRole('textbox', { name: 'Resoconto clinico', exact: true }).fill(noteText);
    await page.getByRole('button', { name: 'Rivedi', exact: true }).click();
    const note = page.waitForResponse(response => response.request().method() === 'POST' && pathOf(response.url()) === '/api/entries');
    void note.catch(() => {});
    save('saveNote', await measure('click', () => page.getByRole('button', { name: 'Conferma e registra', exact: true }).click(),
      () => waitDom(page, ['[aria-label="Esito della registrazione"]', receiptText])));
    assert.equal((await note).status(), 201);
    await page.getByRole('link', { name: 'Chiudi la voce', exact: true }).click();

    await openPatientSection(page, 'documenti');
    await expect(page.locator('#documenti [data-document-area="list"]')).toHaveAttribute('aria-busy', 'false', { timeout });
    const name = documentName(record ? iteration : 'warmup', 'web');
    const attachment = page.waitForResponse(response => response.request().method() === 'POST' && pathOf(response.url()) === '/api/attachments');
    void attachment.catch(() => {});
    save('importDocument', await measure('change', () => page.locator('#documenti input[type="file"]')
      .setInputFiles({ name, mimeType: 'application/pdf', buffer: pdf }), () => waitDom(page, ['#documenti [data-document-area="list"]', name])));
    assert.equal((await attachment).status(), 201);
  } finally {
    await context.close();
  }
}

async function withHttp<T>(origin: string, action: (client: APIRequestContext) => Promise<T>) {
  const client = await request.newContext({ baseURL: origin, timeout, maxRedirects: 0, extraHTTPHeaders: localClientProofHeaders() });
  try { return await action(client); }
  finally { await client.dispose(); }
}

async function readJson(response: APIResponse, status: number, phases: Record<string, number>) {
  assert.equal(response.status(), status, pathOf(response.url()));
  const bytes = await response.body();
  const start = performance.now();
  const result = JSON.parse(bytes.toString('utf8'));
  phases.parseMs = (phases.parseMs ?? 0) + performance.now() - start;
  return { result, bytes: bytes.length };
}

async function encrypted(value: string, key: CryptoKey) {
  const cipher = await encryptData(value, key);
  return `ENC:${cipher.iv}:${cipher.data}`;
}

async function decrypted(value: string, key: CryptoKey) {
  if (!value.startsWith('ENC:')) return value;
  const [, iv, data] = value.split(':');
  const plaintext = await decryptData(data, iv, key);
  assert.equal(typeof plaintext, 'string');
  return plaintext as string;
}

async function httpGestures(origin: string, requests: ServerRequest[], cohort: Cohort,
  username: string, iteration: number, pdf: Buffer, record: boolean) {
  await withHttp(origin, async client => {
    const admission = { ...trustedWebRequestHeaders(origin), 'Content-Type': 'application/json' };
    const measure = async <T extends { responseBytes?: number; requestBytes?: number }>(gesture: Gesture,
      action: (phases: Record<string, number>) => Promise<T> | T) => {
      const phases: Record<string, number> = {};
      const start = performance.now();
      const value = await action(phases);
      const end = performance.now();
      if (record) put(cohort, 'headlessHttp', gesture, { ms: end - start, phases,
        requests: inWindow(requests, performance.timeOrigin + start, performance.timeOrigin + end),
        responseBytes: value.responseBytes, requestBytes: value.requestBytes });
      return value;
    };
    const checked = await client.get('/api/auth/check');
    const etag = checked.headers().etag;
    const bootstrap = (await readJson(checked, 200, {})).result;
    assert.equal(bootstrap.unlock.credential, 'passphrase');
    const { directory, key, headers } = await measure('unlockList', async phases => {
      const deriveStart = performance.now();
      const material = await deriveUnlockMaterial(passphrase, Buffer.from(bootstrap.unlock.salt, 'base64'));
      phases.kdfMs = performance.now() - deriveStart;
      const login = await readJson(await client.post('/api/auth/local-client/login', {
        headers: { ...admission, 'If-Match': etag, 'Idempotency-Key': crypto.randomUUID() },
        data: JSON.stringify({ username, verifier: material.verifier }),
      }), 200, phases);
      const decryptStart = performance.now();
      const key = await openUnlockWrapping(login.result.encryptedMasterKey, material.kek);
      phases.unwrapMs = performance.now() - decryptStart;
      const list = await readJson(await client.get('/api/patients'), 200, phases);
      assert.equal(list.result.length, cohort.patients);
      const start = performance.now();
      const directory = await Promise.all((list.result as { id: string; firstName: string; lastName: string }[]).map(async item => ({
        id: item.id, firstName: await decrypted(item.firstName, key), lastName: await decrypted(item.lastName, key),
      })));
      phases.identitiesMs = performance.now() - start;
      return { directory, key, headers: { ...admission, 'Content-Type': 'application/json',
        'x-mediflow-archive-generation': login.result.archiveGeneration as string }, responseBytes: login.bytes + list.bytes };
    });

    const target = patient(cohort.patients - 1 - iteration % cohort.patients);
    await measure('search', phases => {
      const start = performance.now();
      const matches = directory.filter(item => item.firstName.toLowerCase().includes(target.firstName.toLowerCase()));
      phases.filterMs = performance.now() - start;
      assert.deepEqual(matches.map(item => item.id), [target.id]);
      return { responseBytes: 0 };
    });
    await measure('openPatient', async phases => {
      const detail = await readJson(await client.get('/api/patients/' + target.id), 200, phases);
      assert.equal(detail.result.id, target.id);
      const start = performance.now();
      assert.equal(await decrypted(detail.result.firstName, key), target.firstName);
      assert.equal(typeof await decrypted(detail.result.notes, key), 'string');
      phases.decryptMs = performance.now() - start;
      return { responseBytes: detail.bytes };
    });
    const note = await measure('saveNote', async phases => {
      const start = performance.now();
      const note = await encrypted(noteText, key);
      const title = await encrypted('Nota sintetica', key);
      phases.encryptMs = performance.now() - start;
      const body = JSON.stringify({ patientId: target.id, type: 'note', title, content: note, date: new Date().toISOString() });
      const { result, bytes } = await readJson(await client.post('/api/entries', { headers, data: body }), 201, phases);
      assert.equal(typeof result.id, 'string');
      return { id: result.id, note, requestBytes: Buffer.byteLength(body), responseBytes: bytes };
    });
    const entries = await readJson(await client.get('/api/entries?patientId=' + target.id), 200, {});
    assert((entries.result as { id: string; content: string }[]).some(row => row.id === note.id && row.content === note.note));

    const attachment = await measure('importDocument', async phases => {
      const listed = await readJson(await client.get('/api/attachments?metadata=true&patientId=' + target.id), 200, phases);
      const name = documentName(record ? iteration : 'warmup', 'headlessHttp');
      const start = performance.now();
      const [encryptedName, encryptedPath, data] = await Promise.all([
        encrypted(name, key), encrypted('uploads/' + name, key),
        encrypted('data:application/pdf;base64,' + pdf.toString('base64'), key),
      ]);
      phases.encryptMs = performance.now() - start;
      const expectedCollection = (listed.result as { id: string; currentness: unknown }[]).map(({ id, currentness }) => ({ id, currentness }));
      const body = JSON.stringify({ patientId: target.id, name: encryptedName, path: encryptedPath, data,
        type: 'application/pdf', size: pdf.length, expectedCollection });
      const { result, bytes } = await readJson(await client.post('/api/attachments', { headers, data: body }), 201, phases);
      assert.equal(typeof result.id, 'string');
      return { id: result.id, data, requestBytes: Buffer.byteLength(body), responseBytes: bytes + listed.bytes };
    });
    const persisted = await readJson(await client.get('/api/attachments/' + attachment.id), 200, {});
    assert.equal(persisted.result.data, attachment.data);
  });
}

const agentOperations = ['visita.apri', 'visita.nota', 'visita.allega', 'visita.chiudi'] as const;
const agentLabels = ['Aprire una visita', 'Depositare note', 'Allegare PDF', 'Chiudere una visita'];
const visitPath = '/api/agent/v1/visits';

async function pairAgent(browser: Browser, origin: string, pin: string) {
  const context = await browser.newContext({ baseURL: origin });
  try {
    const page = await context.newPage();
    page.setDefaultTimeout(timeout);
    await lockedPage(page);
    await page.getByLabel('Passphrase', { exact: true }).fill(passphrase);
    await page.getByRole('button', { name: 'Sblocca', exact: true }).click();
    await page.getByRole('navigation', { name: 'Navigazione principale', exact: true }).waitFor();
    await page.getByRole('complementary', { name: 'MediFlow', exact: true }).getByRole('link', { name: 'Impostazioni', exact: true }).click();
    await page.getByRole('link', { name: 'Agenti', exact: true }).click();
    await page.locator('#mandato-nuovo select').selectOption('local');
    const checkboxes = await page.locator('#mandato-nuovo fieldset').getByRole('checkbox').all();
    for (const checkbox of checkboxes) {
      const label = (await checkbox.locator('..').innerText()).trim();
      await checkbox.setChecked(agentLabels.includes(label));
    }
    await page.getByLabel('PIN di conferma', { exact: true }).fill(pin);
    const created = page.waitForResponse(response => response.request().method() === 'POST' && pathOf(response.url()) === '/api/agent-mandates');
    void created.catch(() => {});
    await page.getByRole('button', { name: 'Crea mandato', exact: true }).click();
    assert.equal((await created).status(), 201);
    const pairing = await agentRequest(origin, '/api/agent/v1/pairings', undefined, { name: 'Banco sintetico', operations: agentOperations });
    const { receipt, pairingCredential } = pairing as { receipt: { id: string; code: string }; pairingCredential: { claim: string } };
    await page.getByRole('button', { name: 'Aggiorna', exact: true }).click();
    const approval = page.getByRole('button', { name: 'Approva ' + receipt.code, exact: true });
    await approval.click();
    await approval.waitFor({ state: 'hidden' });
    const issued = await agentRequest(origin, `/api/agent/v1/pairings?requestId=${receipt.id}`, 'Pairing ' + pairingCredential.claim);
    const token = (issued.credential as { token: string }).token;
    assert.equal(typeof token, 'string');
    return 'Bearer ' + token;
  } finally { await context.close(); }
}

async function cassetteGestures(origin: string, requests: ServerRequest[], cohort: Cohort, credential: string,
  iteration: number, pdf: Buffer, record: boolean) {
  const measure = async <T,>(gesture: AgentGesture, action: (phases: Record<string, number>) => Promise<T>) => {
    const phases: Record<string, number> = {};
    const start = performance.now();
    const result = await action(phases);
    const end = performance.now();
    if (record) put(cohort, 'agentCassette', gesture, { ms: end - start, phases,
      requests: inWindow(requests, performance.timeOrigin + start, performance.timeOrigin + end) });
    return result;
  };
  const context = await measure('context', () => agentRequest(origin, '/api/agent/v1/context', credential));
  assert.equal(context.modelProvider, 'local');
  assert.equal(context.allowsClinicalEgress, false);
  const { mandateRef, publicKey } = context as { mandateRef: string; publicKey: string };
  const visitId = randomUUID();
  const visit = async (body: Record<string, unknown>, revision: number, itemCount: number, status = 'open') => {
    const response = await agentRequest(origin, visitPath, credential, { visitId, ...body });
    const receipt = response.receipt as { visitId: string; revision: number; itemCount: number; status: string };
    assert.equal(receipt.visitId, visitId);
    assert.equal(receipt.revision, revision);
    assert.equal(receipt.itemCount, itemCount);
    assert.equal(receipt.status, status);
  };
  const seal = (phases: Record<string, number>, kind: 'anchor' | 'note' | 'pdf', itemId: string, value: unknown) => {
    const start = performance.now();
    const bytes = Buffer.from(JSON.stringify(value));
    const envelope = sealAgentItemNode(publicKey, { mandateRef, visitId, itemId, kind }, bytes);
    phases.serializeAndEncryptMs = performance.now() - start;
    return { id: itemId, kind, envelope, byteLength: bytes.length };
  };
  await measure('openDeposit', phases => {
    const { envelope } = seal(phases, 'anchor', visitId, { fiscalCode: syntheticTaxCode(iteration % cohort.patients) });
    return visit({ operation: 'visita.apri', anchor: envelope }, 1, 0);
  });
  await measure('depositNote', phases => visit({ operation: 'visita.nota', expectedRevision: 1,
    item: { ...seal(phases, 'note', randomUUID(), { text: noteText }), documentHash: null },
  }, 2, 1));
  await measure('depositPdf', phases => visit({ operation: 'visita.allega', expectedRevision: 2,
    item: { ...seal(phases, 'pdf', randomUUID(), { name: 'documento-sintetico.pdf', base64: pdf.toString('base64') }),
      documentHash: createHash('sha256').update(pdf).digest('hex') },
  }, 3, 2));
  await measure('closeDeposit', () => visit({ operation: 'visita.chiudi', expectedRevision: 3 }, 4, 2, 'closed'));
}

function verifyAudit(data: string) {
  const database = new Database(path.join(data, 'medical.db'), { readonly: true, fileMustExist: true });
  try {
    const expected = { 'entry.created': 2 * (runs + 1), 'attachment.created': 2 * (runs + 1),
      'agent.item.deposited': 2 * (runs + 1) };
    const count = database.prepare("SELECT count(*) as n FROM audit_events WHERE event_type = ? AND outcome = 'success'");
    for (const [event, n] of Object.entries(expected)) assert.equal((count.get(event) as { n: number }).n, n, event);
    return expected;
  } finally { database.close(); }
}

async function coldStarts(data: string, cohort: Cohort, credential: string) {
  for (let iteration = 0; iteration < runs; iteration++) {
    await withServer(data, async (origin, requests, start, serverReadyMs) => {
      await withHttp(origin, async client => {
        const value = await readJson(await client.get('/api/auth/check'), 200, {});
        assert.equal(value.result.isSetup, true);
        assert.equal(value.result.unlock.credential, 'passphrase');
        put(cohort, 'headlessHttp', 'coldStart', { ms: performance.now() - start,
          phases: { serverReadyMs, authReadyMs: performance.now() - start - serverReadyMs },
          requests: inWindow(requests, performance.timeOrigin + start, absoluteNow()) });
      });
    });
    await withServer(data, async (origin, requests, start, serverReadyMs) => {
      const response = await agentRequest(origin, '/api/agent/v1/context', credential);
      assert.equal(response.modelProvider, 'local');
      const end = performance.now();
      put(cohort, 'agentCassette', 'coldStart', { ms: end - start,
        phases: { serverReadyMs, contextReadyMs: end - start - serverReadyMs },
        requests: inWindow(requests, performance.timeOrigin + start, performance.timeOrigin + end) });
    });
    await withServer(data, async (origin, requests, start, serverReadyMs) => {
      const browser = await chromium.launch(isolatedChromeLaunch(origin));
      try {
        const browserReadyMs = performance.now() - start;
        const page = await browser.newPage({ baseURL: origin, viewport: { width: 1440, height: 960 } });
        await lockedPage(page);
        await waitDom(page, ['input[type="password"]:enabled']);
        await expect(page.getByLabel('Passphrase', { exact: true })).toBeEditable({ timeout });
        const end = performance.now();
        put(cohort, 'web', 'coldStart', { ms: end - start,
          phases: { serverReadyMs, browserLaunchMs: browserReadyMs - serverReadyMs, pageReadyMs: end - start - browserReadyMs },
          requests: inWindow(requests, performance.timeOrigin + start, performance.timeOrigin + end) });
      } finally { await browser.close(); }
    });
  }
}

function stats(samples: number[]) {
  const ordered = [...samples].sort((a, b) => a - b);
  const n = ordered.length;
  const median = (ordered[Math.floor((n - 1) / 2)] + ordered[Math.floor(n / 2)]) / 2;
  const q = (fraction: number) => ordered[Math.ceil(fraction * n) - 1];
  return { n, median, p95: q(0.95), iqr: q(0.75) - q(0.25), min: ordered[0], max: ordered[n - 1] };
}

async function writeReport() {
  const cohorts = report.cohorts.map(cohort => ({
    ...cohort, summary: Object.fromEntries(Object.entries(cohort.samples).map(([surface, samples]) =>
      [surface, Object.fromEntries(Object.entries(samples).map(([gesture, series]) => [gesture, stats(series.map(sample => sample.ms))]))])),
  }));
  const content = JSON.stringify({ ...report, pdfBytes: pdf.length, cohorts }, null, 2) + '\n';
  if (values.out) await writeFile(values.out, content, { mode: 0o600 });
  else process.stdout.write(content);
}

const pdfDocument = await PDFDocument.create({ updateMetadata: false });
const font = await pdfDocument.embedFont(StandardFonts.Helvetica);
const pdfPage = pdfDocument.addPage();
pdfPage.drawText('Documento sintetico per il banco MediFlow', { x: 40, y: 720, size: 14, font });
const pdf = Buffer.from(await pdfDocument.save({ useObjectStreams: false }));
const directory = await mkdtemp(path.join(root, 'tmp-gesture-benchmark-'));
try {
  for (const count of volumes) {
    interrupted.signal.throwIfAborted();
    const data = path.join(directory, String(count));
    await mkdir(data, { mode: 0o700 });
    const seeded = JSON.parse(execFileSync(process.execPath,
      ['--import', path.join(import.meta.dirname, 'register-strip-types-loader.mjs'),
        path.join(import.meta.dirname, 'seed-performance-baseline.mjs'), '--data-dir', data, '--patients', String(count)],
      { cwd: root, env: { ...osEnv, HOME: data, USERPROFILE: data, MEDIFLOW_DATA_DIR: data, MEDIFLOW_E2E_DISABLE_LEGACY_COPY: '1' }, encoding: 'utf8' }));
    const cohort: Cohort = { patients: count, cardinalities: seeded.cardinalities, fixtureSha256: seeded.logicalSHA256,
      samples: { web: {}, headlessHttp: {}, agentCassette: {} } };
    report.cohorts.push(cohort);
    console.error(`Synthetic fixture ready: ${count} patients, ${pdf.length}-byte PDF, revision ${revision}`);
    const credential = await withServer(data, async (origin, requests) => {
      const browser = await chromium.launch(isolatedChromeLaunch(origin));
      const closeOnAbort = () => { void browser.close().catch(() => {}); };
      interrupted.signal.addEventListener('abort', closeOnAbort, { once: true });
      report.chrome = browser.version();
      try {
        const settings = await browser.newContext({ baseURL: origin });
        try { await adoptPassphrase(await settings.newPage(), seeded.login.pin); }
        finally { await settings.close(); }
        const credential = await pairAgent(browser, origin, seeded.login.pin);
        for (let iteration = -1; iteration < runs; iteration++) {
          interrupted.signal.throwIfAborted();
          const index = iteration < 0 ? Math.floor(count / 2) : iteration;
          await webGestures(browser, origin, requests, cohort, index, pdf, iteration >= 0);
          await httpGestures(origin, requests, cohort, seeded.login.username, index, pdf, iteration >= 0);
          await cassetteGestures(origin, requests, cohort, credential, index, pdf, iteration >= 0);
          console.error(`${count}: warm gesture iteration ${iteration + 1}/${runs}`);
        }
        return credential;
      } finally {
        interrupted.signal.removeEventListener('abort', closeOnAbort);
        await browser.close();
      }
    });
    cohort.audit = verifyAudit(data);
    await coldStarts(data, cohort, credential);
    console.error(`${count}: completed ${runs} independent cold starts per surface`);
  }
  report.finishedAt = new Date().toISOString();
} finally {
  await rm(directory, { recursive: true, force: true });
  await writeReport();
}
