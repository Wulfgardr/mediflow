import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { chromium, expect } from '@playwright/test';
import { stopServer, trackClose } from '../visual-qualification/owned-server.mjs';
import './register-strip-types-loader.mjs';

const { isolatedChromeLaunch } = await import('../e2e/fixtures/secure-browser.ts');
const { unlockIfNeeded, openPatientSection } = await import('../e2e/utils.ts');
const { documentRequests } = await import('../e2e/fixtures/trusted-web-request.ts');
const { encryptedFixture } = await import('./seed-performance-baseline.mjs');

const root = path.resolve(import.meta.dirname, '..');
const { values } = parseArgs({ options: {
    bundle: { type: 'string', default: path.join(root, '.next/standalone') },
    patients: { type: 'string', default: '200' },
    runs: { type: 'string', default: '3' },
    'poll-seconds': { type: 'string', default: '32' },
    encoding: { type: 'string', default: 'browser' },
    out: { type: 'string' },
} });

function natural(name, min, max) {
    const value = Number(values[name]);
    if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error(`Invalid --${name}`);
    return value;
}

const patients = natural('patients', 2, 3000);
const runs = natural('runs', 1, 20);
const pollSeconds = natural('poll-seconds', 0, 120);
if (!values.out || !['browser', 'identity'].includes(values.encoding)) throw new Error('Specify --out and a supported --encoding');

async function listen(server) {
    const ready = once(server, 'listening');
    server.listen(0, '127.0.0.1');
    await ready;
    return server.address().port;
}

async function freePort() {
    const server = net.createServer();
    const port = await listen(server);
    await new Promise(resolve => server.close(resolve));
    return port;
}

async function tcpMeter(targetPort) {
    let written = 0;
    let read = 0;
    const sockets = new Set();
    const listener = net.createServer(client => {
        const upstream = net.createConnection(targetPort, '127.0.0.1');
        sockets.add(client);
        sockets.add(upstream);
        for (const [source, peer] of [[client, upstream], [upstream, client]]) {
            source.on('error', () => peer.destroy());
            source.on('close', () => { sockets.delete(source); peer.destroy(); });
        }
        client.on('data', chunk => { written += chunk.length; });
        upstream.on('data', chunk => { read += chunk.length; });
        client.pipe(upstream);
        upstream.pipe(client);
    });
    const port = await listen(listener);
    return {
        origin: `http://127.0.0.1:${port}`,
        snapshot: () => ({ written, read }),
        close: async () => {
            for (const socket of sockets) socket.destroy();
            await new Promise(resolve => listener.close(resolve));
        },
    };
}

async function start(bundle, dataDir, port) {
    const [contract, identity] = await Promise.all(['mediflow-runtime-contract.json', 'mediflow-build-identity.json']
        .map(async name => JSON.parse(await readFile(path.join(bundle, name), 'utf8'))));
    const env = {
        PATH: process.env.PATH,
        HOME: dataDir,
        TMPDIR: dataDir,
        NODE_ENV: 'production',
        HOSTNAME: '127.0.0.1',
        PORT: String(port),
        MEDIFLOW_APP_REVISION: identity.revision,
        MEDIFLOW_APP_SOURCE_FINGERPRINT: identity.sourceFingerprint,
        MEDIFLOW_NEXT_DIST_DIR: contract.distDir,
        MEDIFLOW_DATA_DIR: dataDir,
        MEDIFLOW_E2E_DISABLE_LEGACY_COPY: '1',
    };
    const child = spawn(process.execPath, ['server.js'], { cwd: bundle, stdio: ['ignore', 'inherit', 'inherit'], env });
    return { child, closed: trackClose(child), identity };
}

async function ready(server, port) {
    const url = `http://127.0.0.1:${port}/api/system/revision`;
    for (let attempt = 0; attempt < 120; attempt++) {
        if (server.exitCode !== null || server.signalCode !== null) throw new Error('Benchmark server exited during startup');
        if ((await fetch(url, { signal: AbortSignal.timeout(1000) }).catch(() => null))?.ok) return;
        await sleep(250);
    }
    throw new Error('Benchmark server did not start');
}

function requestPath(value) {
    const url = new URL(value);
    url.searchParams.delete('_rsc');
    for (const key of ['patientId', 'id']) {
        if (url.searchParams.has(key)) url.searchParams.set(key, ':id');
    }
    return `${url.pathname.replace(/perf-patient-[0-9]+(?:-document-[0-9]+)?/gu, ':id')}${url.search}`;
}

function requestTrace(page, origin) {
    let pending = new Set();
    let results = [];
    let lastActivity = performance.now();

    page.on('request', request => {
        if (new URL(request.url()).origin !== origin) return;
        pending.add(request);
        lastActivity = performance.now();
    });
    page.on('requestfailed', request => {
        if (!pending.delete(request)) return;
        lastActivity = performance.now();
        results.push({ path: requestPath(request.url()), failure: request.failure()?.errorText });
    });
    page.on('requestfinished', request => {
        if (!pending.has(request)) return;
        const result = (async () => {
            const response = await request.response();
            const sizes = await request.sizes();
            const [encoding, type] = await Promise.all([response.headerValue('content-encoding'), response.headerValue('content-type')]);
            return {
                method: request.method(),
                path: requestPath(request.url()),
                resource: request.resourceType(),
                status: response.status(),
                encoding: encoding ?? 'identity',
                type: type?.split(';')[0] ?? null,
                ...sizes,
                requestHeadersSize: sizes.requestHeadersSize + Buffer.byteLength(new URL(request.url()).search),
            };
        })().catch(error => ({ path: requestPath(request.url()), failure: error.message }));
        results.push(result);
        pending.delete(request);
        lastActivity = performance.now();
    });

    return {
        settle: async () => {
            const deadline = performance.now() + 10000;
            do {
                await sleep(50);
                if (pending.size === 0 && performance.now() - lastActivity >= 400) return;
            } while (performance.now() < deadline);
            throw new Error('Browser requests did not settle');
        },
        take: async () => {
            const snapshot = results;
            results = [];
            pending = new Set();
            return Promise.all(snapshot);
        },
    };
}

const therapyName = 'Terapia sintetica per misura HTTP';

async function seedTherapy(browser, origin, pin) {
    const context = await browser.newContext({ baseURL: origin });
    try {
        const page = await context.newPage();
        await page.goto('/?area=incarico');
        await expect(page.getByRole('heading', { name: 'Sblocca MediFlow', exact: true })).toBeVisible();
        await unlockIfNeeded(page, pin);
        const row = page.getByTestId('lume-patient-row').first();
        const patientId = await row.getAttribute('data-patient-id');
        const result = await documentRequests(page).post('/api/therapies', { data: {
            id: '98eca767-57d1-4376-960b-ea7f11dbfafe',
            patientId,
            drugName: therapyName,
            dosage: 'Dose sintetica',
            motivation: encryptedFixture('Motivazione sintetica', 'wire-therapy:motivation'),
            startDate: '2026-07-17T08:00:00.000Z',
            status: 'active',
        } });
        expect(result.status()).toBe(201);
    } finally {
        await context.close();
    }
}

async function runScenario(browser, meter, pin) {
    const context = await browser.newContext({
        baseURL: meter.origin,
        viewport: { width: 1440, height: 960 },
        ...(values.encoding === 'identity' ? { extraHTTPHeaders: { 'Accept-Encoding': 'identity' } } : {}),
    });
    try {
        const page = await context.newPage();
        const trace = requestTrace(page, meter.origin);
        const sample = {};
        const phase = async (label, action) => {
            const before = meter.snapshot();
            await action();
            await trace.settle();
            const after = meter.snapshot();
            sample[label] = {
                requestBytes: after.written - before.written,
                responseBytes: after.read - before.read,
                requests: await trace.take(),
            };
            console.error(`${label}: ${sample[label].requestBytes + sample[label].responseBytes} B`);
        };
        const rows = page.getByTestId('lume-patient-row');

        await phase('cold-home-list', async () => {
            await page.goto('/?area=incarico');
            await expect(page.getByRole('heading', { name: 'Sblocca MediFlow', exact: true })).toBeVisible();
            await unlockIfNeeded(page, pin);
            await expect(rows.first()).toBeVisible();
        });
        const patientId = await rows.first().getAttribute('data-patient-id');
        const patientName = await rows.first().locator('strong').innerText();
        await phase('patient-search', async () => {
            const field = page.getByRole('searchbox', { name: 'Cerca nella lista pazienti', exact: true });
            await field.fill(patientName);
            await expect(rows).toHaveCount(1);
            await field.clear();
        });
        await phase('open-chart', async () => {
            await rows.first().dblclick();
            await expect(page.getByTestId('lume-scheda-header')).toContainText(patientName);
        });
        await phase('patient-diaries-therapies-attachments', async () => {
            await openPatientSection(page, 'diario');
            await openPatientSection(page, 'terapie');
            await expect(page.locator('#terapie').getByText(therapyName, { exact: true })).toBeVisible();
            await openPatientSection(page, 'documenti');
            const documents = await documentRequests(page).get(`/api/attachments?patientId=${patientId}&metadataOnly=true`);
            expect(documents.status()).toBe(200);
            const [first] = await documents.json();
            expect(first).toHaveProperty('id');
            const attachment = await documentRequests(page).get(`/api/attachments/${first.id}`);
            expect(attachment.status()).toBe(200);
            expect((await attachment.json()).data).toMatch(/^ENC:/u);
        });
        await phase('warm-list-return', async () => {
            await page.locator('nav[aria-label="Cartelle aperte"] a').first().click();
            await expect(rows.first()).toBeVisible();
        });
        await phase('global-diary', async () => {
            const navigation = page.getByRole('navigation', { name: 'Navigazione principale', exact: true });
            await navigation.getByRole('link', { name: 'Diario', exact: true }).click();
            await expect(page.getByTestId('lume-diario-entry').first()).toBeVisible();
        });
        if (pollSeconds) await phase('idle-polling', () => sleep(pollSeconds * 1000));
        await phase('settings', async () => {
            await page.locator('a[href="/settings"]:visible').first().click();
            await expect(page.getByTestId('settings-overview-section')).toBeVisible();
        });
        return sample;
    } finally {
        await context.close();
    }
}

const dataDir = await mkdtemp(path.join(os.tmpdir(), 'mediflow-wire-'));
let server;
let meter;
let browser;
const interrupted = new AbortController();
const interrupt = () => {
    interrupted.abort(new Error('Wire benchmark interrupted'));
    void browser?.close().catch(() => undefined);
    server?.child.kill('SIGTERM');
};
process.once('SIGINT', interrupt);
process.once('SIGTERM', interrupt);
try {
    const env = { PATH: process.env.PATH, HOME: dataDir, TMPDIR: dataDir, MEDIFLOW_DATA_DIR: dataDir, MEDIFLOW_E2E_DISABLE_LEGACY_COPY: '1' };
    const seeded = execFileSync(process.execPath, ['scripts/run-strip-types.mjs', 'scripts/seed-performance-baseline.mjs',
        '--data-dir', dataDir, '--patients', String(patients)], { cwd: root, env, encoding: 'utf8' });
    const { cardinalities, logicalSHA256, login } = JSON.parse(seeded.slice(seeded.indexOf('{')));
    const port = await freePort();
    server = await start(path.resolve(values.bundle), dataDir, port);
    await ready(server.child, port);
    meter = await tcpMeter(port);
    browser = await chromium.launch(isolatedChromeLaunch(meter.origin));
    await seedTherapy(browser, meter.origin, login.pin);
    const samples = [];
    for (let run = 0; run < runs; run++) {
        interrupted.signal.throwIfAborted();
        const phases = await runScenario(browser, meter, login.pin);
        interrupted.signal.throwIfAborted();
        const totals = Object.values(phases).reduce((sum, stage) => ({
            requestBytes: sum.requestBytes + stage.requestBytes,
            responseBytes: sum.responseBytes + stage.responseBytes,
        }), { requestBytes: 0, responseBytes: 0 });
        samples.push({ totals, phases });
        const report = {
            protocol: 'HTTP/1.1 TCP payload at a transparent browser-to-Next loopback tap',
            browser: browser.version(),
            node: process.version,
            revision: server.identity.revision,
            buildId: server.identity.buildId,
            fixture: { cardinalities: { ...cardinalities, therapies: 1 }, seedLogicalSHA256: logicalSHA256 },
            pollSeconds,
            encoding: values.encoding,
            samples,
        };
        await writeFile(values.out, JSON.stringify(report, null, 2) + '\n');
    }
} finally {
    try {
        await browser?.close();
    } finally {
        try {
            await meter?.close();
        } finally {
            if (server) await stopServer(server.child, server.closed);
            await rm(dataDir, { recursive: true, force: true });
            process.removeListener('SIGINT', interrupt);
            process.removeListener('SIGTERM', interrupt);
        }
    }
}
