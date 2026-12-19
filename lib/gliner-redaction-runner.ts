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
const failure = () => new Error('local_redaction_unavailable');

/** Decode exact Python code-point spans into the canonical UTF-16 contract. */
export function decodeGlinerEntities(text: string, input: unknown): readonly NeuralRedactionSpan[] {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw failure();
    const offsets = [0];
    for (const point of text) offsets.push(offsets[offsets.length - 1] + point.length);
    const spans: NeuralRedactionSpan[] = [];
    for (const [label, entries] of Object.entries(input)) {
        if (!Object.hasOwn(LABELS, label) || !Array.isArray(entries)) throw failure();
        for (const entry of entries) {
            if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw failure();
            const { start, end, confidence, text: value } = entry;
            if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start || end >= offsets.length
                || typeof confidence !== 'number' || !Number.isFinite(confidence) || confidence < 0 || confidence > 1
                || typeof value !== 'string' || text.slice(offsets[start], offsets[end]) !== value || spans.length >= 512) throw failure();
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
    let closed = false;
    let busy = false;
    let sequence = 0;
    let buffer = Buffer.alloc(0);
    let pending: { resolve(value: unknown): void; reject(reason: Error): void } | undefined;
    let exit: Promise<void> = Promise.resolve();
    let closing: Promise<void> | undefined;
    let installed: string | undefined;
    let privateDirectory: string | undefined;
    function installedFingerprint(): string {
        const values = [pythonExecutable, workerPath, ...Object.keys(REDACTION_RUNTIME_FILES).map(name => path.join(modelDirectory, name))];
        return JSON.stringify(values.map(name => {
            const resolved = realpathSync(name), info = statSync(resolved, { bigint: true });
            if (!info.isFile() || Number(info.mode) & 0o022) throw failure();
            return [resolved, String(info.dev), String(info.ino), String(info.size), String(info.mtimeNs), String(info.ctimeNs)];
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
    async function exchange(start: () => void, signal?: AbortSignal): Promise<unknown> {
        if (closed || signal?.aborted) throw failure();
        let timer: ReturnType<typeof setTimeout> | undefined;
        const cancel = () => { void close(); };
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
        exit = new Promise(resolve => spawned.once('close', () => { resolve(); void close(); }));
        spawned.on('error', () => { void close(); });
        spawned.stdin.on('error', () => { void close(); });
        spawned.stderr.resume(); // Never retain diagnostics containing source content.
        spawned.stdout.on('data', (chunk: Buffer) => {
            if (closed) return;
            if (buffer.length + chunk.length > 262_144) { void close(); return; }
            buffer = Buffer.concat([buffer, chunk]);
            const newline = buffer.indexOf(10);
            if (newline < 0) return;
            if (!pending || newline + 1 !== buffer.length) { void close(); return; }
            try {
                pending.resolve(JSON.parse(buffer.toString('utf8', 0, newline)));
                pending = undefined;
                buffer = Buffer.alloc(0);
            } catch { void close(); }
        });
    }
    const api = Object.freeze({
        async extract(text: string, signal?: AbortSignal): Promise<readonly NeuralRedactionSpan[]> {
            if (closed || busy || typeof text !== 'string' || !text || text.length > 12_000 || !text.isWellFormed()) throw failure();
            busy = true;
            try {
                if (!child) {
                    // Legacy unbound workers remain usable only for local tests;
                    // egress requires the privately recorded observed identity.
                    try {
                        if (createHash('sha256').update(readFileSync(workerPath)).digest('hex') === REDACTION_WORKER_SHA256) installed = installedFingerprint();
                    } catch { installed = undefined; }
                    const greeting = await exchange(startWorker, signal) as Record<string, unknown>;
                    if (!greeting || greeting.ready !== GLINER_REDACTION_REVISION || ![1, 2].includes(Object.keys(greeting).length)) throw failure();
                    if (Object.hasOwn(greeting, 'runtimeIdentity')) {
                        const identity = parseRedactionRuntimeIdentity(greeting.runtimeIdentity);
                        if (!identity || !installed || createHash('sha256').update(readFileSync(pythonExecutable)).digest('hex') !== identity.pythonSha256) throw failure();
                        checkInstalled(); runtimeObservations.set(api, identity);
                    } else if (Object.keys(greeting).length !== 1) throw failure();
                }
                checkInstalled();
                const id = ++sequence;
                const result = await exchange(() => child!.stdin.write(JSON.stringify({ id, text }) + '\n'), signal) as Record<string, unknown>;
                if (closed || !result || Object.keys(result).length !== 2 || result.id !== id || !Object.hasOwn(result, 'entities')) throw failure();
                checkInstalled();
                return decodeGlinerEntities(text, result.entities);
            } catch { await close(); throw failure(); }
            finally { busy = false; }
        },
        close,
    });
    return api;
}
