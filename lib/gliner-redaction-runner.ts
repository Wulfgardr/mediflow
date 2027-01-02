import 'server-only';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, statSync, realpathSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { pythonExecutablesForSandbox, seatbeltProfile } from '../scripts/seatbelt-profile.mjs';
import { parseRedactionRuntimeIdentity } from './ai-redaction-evidence';
import { REDACTION_RUNTIME_FILES, REDACTION_WORKER_SHA256, type RedactionRuntimeIdentity } from './redaction-runtime-identity';
const runtimeObservations = new WeakMap<object, RedactionRuntimeIdentity>();
export function readGlinerRuntimeObservation(runner: object): RedactionRuntimeIdentity | null {
    return runtimeObservations.get(runner) ?? null;
}

import type { RedactionEntityType } from './redaction-contracts';

export const GLINER_REDACTION_REVISION = 'c153999da5f4c509df4322b0c6a1baf3d2c284d7';
export type NeuralRedactionSpan = Readonly<{ type: RedactionEntityType; start: number; end: number; text: string; confidence: number }>;
const LABELS: Readonly<Record<string, RedactionEntityType>> = Object.freeze({ person: 'person', full_name: 'person', date_of_birth: 'date', sensitive_date: 'date', document_date: 'date', email: 'email', phone_number: 'phone', address: 'address', street_address: 'address', city: 'address', state_or_region: 'address', postal_code: 'address', tax_id: 'tax_id', government_id: 'identifier', national_id_number: 'identifier', sensitive_account_id: 'identifier' });
const UNIT_SEPARATOR = '\n\u241e\n';
const fileSha256 = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex');
const failure = () => new Error('local_redaction_unavailable');

function inferenceWindows(text: string): readonly (readonly [number, number])[] {
    const windows: [number, number][] = [];
    let start = 0;
    while (text.length - start > (start ? 1_500 : 1_800)) {
        const origin = start, floor = start + 750, limit = start + 1_500;
        const wholeCharacter = (offset: number) => offset - Number(!text.slice(origin, offset).isWellFormed());
        const separator = text.lastIndexOf(UNIT_SEPARATOR, limit);
        if (separator >= floor) {
            windows.push([start, separator]);
            start = separator + UNIT_SEPARATOR.length;
            continue;
        }
        const tail = text.slice(floor, limit);
        const blank = /[^]*\n/u.exec(tail) ?? /[^]*\s/u.exec(tail);
        const cut = blank ? floor + blank[0].length : wholeCharacter(limit);
        windows.push([start, cut]);
        const overlap = Math.max(wholeCharacter(cut - 160), text.lastIndexOf(UNIT_SEPARATOR, cut - 1) + UNIT_SEPARATOR.length);
        start = Math.max(overlap, overlap + text.slice(overlap - 1, Math.min(cut, overlap + 80)).search(/\s/u));
    }
    if (start < text.length) windows.push([start, text.length]);
    return windows;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const isWithin = (value: unknown, minimum: number, maximum: number): value is number => typeof value === 'number' && value >= minimum && value <= maximum;

/** Decode exact Python code-point spans into the canonical UTF-16 contract. */
export function decodeGlinerEntities(text: string, input: unknown): readonly NeuralRedactionSpan[] {
    if (!isRecord(input)) throw failure();
    const offsets = [0];
    for (const point of text) offsets.push((offsets.at(-1) ?? 0) + point.length);
    const spans: NeuralRedactionSpan[] = [];
    for (const [label, entries] of Object.entries(input)) {
        if (!Object.hasOwn(LABELS, label) || !Array.isArray(entries)) throw failure();
        for (const entry of entries) {
            if (!isRecord(entry)) throw failure();
            const { start, end, confidence, text: value } = entry;
            if (!isWithin(start, 0, offsets.length - 1) || !isWithin(end, start + 1, offsets.length - 1) || ![start, end].every(Number.isInteger)
                || !isWithin(confidence, 0, 1) || typeof value !== 'string' || text.slice(offsets[start], offsets[end]) !== value || spans.length >= 512) throw failure();
            spans.push(Object.freeze({ type: LABELS[label], start: offsets[start], end: offsets[end], text: value, confidence }));
        }
    }
    return Object.freeze(spans);
}

export function glinerSandboxProfile(pythonExecutable: string, privateDirectory: string, workerPath = pythonExecutable, modelDirectory = privateDirectory): string {
    if (typeof privateDirectory !== 'string' || !path.isAbsolute(privateDirectory) || /[\x00-\x1f\x7f"\\]/u.test(privateDirectory)
        || path.dirname(privateDirectory) === privateDirectory || path.dirname(modelDirectory) === modelDirectory) throw failure();
    const programs = pythonExecutablesForSandbox(pythonExecutable);
    const runtime = path.resolve(path.dirname(programs[0] ?? pythonExecutable), '..');
    const environment = path.resolve(path.dirname(pythonExecutable), '..');
    const prefix = existsSync(path.join(environment, 'pyvenv.cfg')) ? realpathSync(environment) : runtime;
    const roots = new Set(['/System/Library', '/usr/lib', privateDirectory, modelDirectory, path.join(runtime, 'lib'), path.join(prefix, 'lib')]);
    const files = ['/', '/dev/null', '/dev/random', '/dev/urandom', workerPath, ...programs,
        path.join(runtime, 'Python'), path.join(runtime, 'Python3'), path.join(prefix, 'pyvenv.cfg')];
    const pythonLibraries = '^/(opt/homebrew|usr/local)/Cellar/(openssl@[0-9]+|xz|sqlite|mpdecimal|zstd)/[^/]+/lib/'
        + 'lib(crypto|ssl|lzma|sqlite3|mpdec|zstd)([.][0-9]+)*[.]dylib$';
    return seatbeltProfile({
        programs,
        rules: `(deny network*) (deny process-fork) (deny file-read-data) (deny file-write*)
            (allow file-read-data (regex #"${pythonLibraries}")
                ${[...roots].map(dir => `(subpath ${JSON.stringify(dir)})`).join(' ')}
                ${files.map(file => `(literal ${JSON.stringify(file)})`).join(' ')})
            (allow file-write* (literal "/dev/null")) (allow file-write* (subpath "${privateDirectory}"))`,
    });
}

/** Host-only local installation paths. This runner never grants remote admission. */
export function createGlinerRedactionRunner(config: Readonly<{ pythonExecutable: string; workerPath: string; modelDirectory: string }>) {
    const { pythonExecutable: requestedPython, workerPath, modelDirectory } = config;
    for (const value of [requestedPython, workerPath, modelDirectory]) if (typeof value !== 'string' || !path.isAbsolute(value) || value.includes('\0')) throw failure();
    if (process.platform !== 'darwin') throw failure();
    const [target, developerPython] = pythonExecutablesForSandbox(requestedPython);
    const pythonExecutable = target === '/usr/bin/python3' ? developerPython ?? requestedPython : requestedPython;
    let child: ChildProcessWithoutNullStreams | undefined;
    let closed = false, busy = false, sequence = 0, buffer = Buffer.alloc(0);
    let pending: { resolve(value: unknown): void; reject(reason: Error): void } | undefined;
    let exit: Promise<void> = Promise.resolve(), closing: Promise<void> | undefined;
    let installed: string | undefined, privateDirectory: string | undefined;
    function installedFingerprint(): string {
        return JSON.stringify([pythonExecutable, workerPath, ...Object.keys(REDACTION_RUNTIME_FILES).map(name => path.join(modelDirectory, name))].map(name => {
            const resolved = realpathSync(name), info = statSync(resolved, { bigint: true });
            if (!info.isFile() || Number(info.mode) & 0o022) throw failure();
            return [resolved, ...[info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].map(String)];
        }));
    }
    function checkInstalled() { if (installed !== undefined && installedFingerprint() !== installed) throw failure(); }
    function close(): Promise<void> {
        if (closing) return closing;
        closed = true;
        pending?.reject(failure()); pending = undefined;
        buffer = Buffer.alloc(0);
        child?.stdin.destroy();
        child?.kill('SIGTERM');
        closing = (async () => {
            const kill = setTimeout(() => child?.kill('SIGKILL'), 500);
            try { await exit; } finally { clearTimeout(kill); child = undefined; }
            if (privateDirectory) await rm(privateDirectory, { recursive: true, force: true }).catch(() => {
                throw new Error('local_redaction_cleanup_unconfirmed');
            });
        })();
        void closing.catch(() => { closing = undefined; });
        return closing;
    }
    const cancel = () => { void close(); };
    async function exchange(start: () => void, signal?: AbortSignal): Promise<unknown> {
        if (closed || signal?.aborted) throw failure();
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
            return await new Promise((resolve, reject) => {
                pending = { resolve, reject };
                timer = setTimeout(cancel, 120_000);
                signal?.addEventListener('abort', cancel, { once: true });
                start();
            });
        } finally { clearTimeout(timer); signal?.removeEventListener('abort', cancel); }
    }
    function startWorker() {
        privateDirectory = mkdtempSync(path.join(realpathSync(tmpdir()), 'mediflow-gliner-'));
        const profile = glinerSandboxProfile(pythonExecutable, privateDirectory, realpathSync(workerPath), realpathSync(modelDirectory));
        const spawned = spawn('/usr/bin/sandbox-exec', ['-p', profile, pythonExecutable, '-I', '-B', workerPath, modelDirectory], {
            env: { TMPDIR: privateDirectory, NODE_ENV: 'production', PATH: '/usr/bin:/bin', PYTHONUNBUFFERED: '1', HF_HUB_OFFLINE: '1', TRANSFORMERS_OFFLINE: '1', HF_HUB_DISABLE_IMPLICIT_TOKEN: '1', HF_HUB_DISABLE_TELEMETRY: '1', TOKENIZERS_PARALLELISM: 'false' },
            cwd: privateDirectory, stdio: 'pipe',
        });
        child = spawned;
        exit = new Promise(resolve => spawned.once('close', () => { resolve(); cancel(); }));
        for (const source of [spawned, spawned.stdin]) source.on('error', cancel);
        spawned.stderr.resume();
        spawned.stdout.on('data', (chunk: Buffer) => {
            if (closed) return;
            if (buffer.length + chunk.length > 262_144) return cancel();
            buffer = Buffer.concat([buffer, chunk]);
            const newline = buffer.indexOf(10);
            if (newline < 0) return;
            if (!pending || newline + 1 !== buffer.length) return cancel();
            try {
                pending.resolve(JSON.parse(buffer.toString('utf8', 0, newline)));
                pending = undefined;
                buffer = Buffer.alloc(0);
            } catch { cancel(); }
        });
    }
    const api = Object.freeze({
        async extract(text: string, signal?: AbortSignal): Promise<readonly NeuralRedactionSpan[]> {
            if (closed || busy || typeof text !== 'string' || !text || text.length > 12_000 || !text.isWellFormed()) throw failure();
            busy = true;
            try {
                if (!child) {
                    try {
                        if (fileSha256(workerPath) === REDACTION_WORKER_SHA256) installed = installedFingerprint();
                    } catch { installed = undefined; }
                    const greeting = await exchange(startWorker, signal);
                    if (!isRecord(greeting)) throw failure();
                    const bound = Object.hasOwn(greeting, 'runtimeIdentity');
                    if (greeting.ready !== GLINER_REDACTION_REVISION || Object.keys(greeting).length !== 1 + Number(bound)) throw failure();
                    if (bound) {
                        const identity = parseRedactionRuntimeIdentity(greeting.runtimeIdentity);
                        if (!identity || !installed || fileSha256(pythonExecutable) !== identity.pythonSha256) throw failure();
                        checkInstalled(); runtimeObservations.set(api, identity);
                    }
                }
                const spans = new Map<string, NeuralRedactionSpan>();
                for (const [windowStart, windowEnd] of inferenceWindows(text)) {
                    checkInstalled();
                    const id = ++sequence, part = text.slice(windowStart, windowEnd);
                    const result = await exchange(() => child!.stdin.write(JSON.stringify({ id, text: part }) + '\n'), signal);
                    if (closed || !isRecord(result) || Object.keys(result).length !== 2 || result.id !== id || !Object.hasOwn(result, 'entities')) throw failure();
                    checkInstalled();
                    const decoded = decodeGlinerEntities(part, result.entities);
                    if (part.length === text.length) return decoded;
                    for (const span of decoded) {
                        const start = span.start + windowStart, end = span.end + windowStart, key = `${span.type}:${start}:${end}`;
                        const confidence = Math.max(span.confidence, spans.get(key)?.confidence ?? 0);
                        spans.set(key, Object.freeze({ ...span, start, end, confidence }));
                        if (spans.size > 512 || text.slice(start, end) !== span.text) throw failure();
                    }
                }
                return Object.freeze([...spans.values()]);
            } catch { await close(); throw failure(); }
            finally { busy = false; }
        },
        close,
    });
    return api;
}

export type WarmGlinerPool = ReturnType<typeof createWarmGlinerPool>;
export function createWarmGlinerPool({ idleTimeoutMs = 30_000, maxWorkerAgeMs = 600_000, maxRequestsPerWorker = 64 }: Readonly<{ idleTimeoutMs?: number; maxWorkerAgeMs?: number; maxRequestsPerWorker?: number }> = {}) {
    const limits = [[idleTimeoutMs, 120_000], [maxWorkerAgeMs, 600_000], [maxRequestsPerWorker, 128]];
    if (!Number.isInteger(maxRequestsPerWorker) || limits.some(([value, maximum]) => !isWithin(value, 1, maximum))) throw failure();
    type Worker = { key: string; createdAt: number; requests: number; runner: ReturnType<typeof createGlinerRedactionRunner>; idle?: ReturnType<typeof setTimeout> };
    const warm = new Map<string, Worker>();
    const unclosed = new Set<Worker>();
    const turns = new Map<string, Promise<void>>();
    let generation = 0;
    function takeTurn(key: string, finished: Promise<unknown>): Promise<void> {
        const previous = turns.get(key) ?? Promise.resolve();
        turns.set(key, finished.then(() => previous));
        return previous;
    }
    async function retire(worker: Worker): Promise<boolean> {
        clearTimeout(worker.idle);
        if (warm.get(worker.key) === worker) warm.delete(worker.key);
        const closing = Promise.allSettled([worker.runner.close()]);
        void takeTurn(worker.key, closing);
        const [outcome] = await closing;
        if (outcome.status === 'fulfilled') unclosed.delete(worker);
        return outcome.status === 'fulfilled';
    }
    return Object.freeze({
        async extract(configuration: Parameters<typeof createGlinerRedactionRunner>[0], text: string, signal?: AbortSignal) {
            const { pythonExecutable, workerPath, modelDirectory } = configuration;
            const key = JSON.stringify([pythonExecutable, workerPath, modelDirectory]);
            const requested = generation;
            const guard = () => { if (signal?.aborted || generation !== requested) throw failure(); };
            guard();
            const turn = Promise.withResolvers<void>(), detached = Promise.withResolvers<void>();
            const detach = () => detached.resolve();
            const previous = takeTurn(key, turn.promise);
            signal?.addEventListener('abort', detach);
            try {
                await Promise.race([previous, detached.promise]);
                guard();
                const worker = warm.get(key) ?? { key, createdAt: Date.now(), requests: 0, runner: createGlinerRedactionRunner({ pythonExecutable, workerPath, modelDirectory }) };
                warm.set(key, worker); unclosed.add(worker);
                clearTimeout(worker.idle); worker.requests++;
                try {
                    const spans = await worker.runner.extract(text, signal);
                    guard();
                    const remaining = worker.createdAt + maxWorkerAgeMs - Date.now();
                    if (worker.requests >= maxRequestsPerWorker || remaining <= 0) await retire(worker);
                    else worker.idle = setTimeout(() => { void retire(worker); }, Math.min(idleTimeoutMs, remaining)).unref();
                    guard();
                    return Object.freeze({ spans, runtimeIdentity: readGlinerRuntimeObservation(worker.runner) });
                } catch (cause) {
                    await retire(worker);
                    throw new Error('local_redaction_unavailable', { cause });
                }
            } finally { signal?.removeEventListener('abort', detach); turn.resolve(); }
        },
        size: () => warm.size,
        async closeAll(): Promise<void> {
            generation++;
            const closed = await Promise.all([...unclosed].map(retire));
            if (closed.includes(false)) throw new Error('local_redaction_cleanup_unconfirmed');
        },
    });
}
