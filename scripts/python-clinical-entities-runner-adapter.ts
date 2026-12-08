import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

type CorpusEntry = {
    id: string;
    inputText: string;
};

type RunnerMessage =
    | { type: 'ready' }
    | { type: 'startup_error'; error: string }
    | { type?: undefined; id: string | null; schemaVersion?: string; entities?: unknown[]; error?: string };

type PendingRequest = {
    resolve: (value: unknown) => void;
    reject: (error: Error) => void;
    timeout: NodeJS.Timeout;
};

export type PythonClinicalEntitiesRunnerConfig = {
    adapterName: string;
    runnerLabel: string;
    requestIdPrefix: string;
    envPrefix: string;
    venvDirectory: string;
    runnerFile: string;
    defaultRequestTimeoutMs: number;
    requestFields: () => Record<string, unknown>;
};

type RunnerClient = {
    analyze: (text: string) => Promise<unknown>;
    close: () => Promise<void>;
};

const SCRIPTS_DIRECTORY = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.dirname(SCRIPTS_DIRECTORY);

function envInteger(name: string, fallback: number) {
    return Number.parseInt(process.env[name] || String(fallback), 10);
}

function formatRunnerFailure(message: string, stderrLines: string[]) {
    const stderr = stderrLines.join('\n').trim();
    return stderr ? `${message}\n${stderr}` : message;
}

function parseMessage(line: string): RunnerMessage | null {
    try {
        return JSON.parse(line);
    } catch (error) {
        if (error instanceof SyntaxError) return null;
        throw error;
    }
}

function startRunnerClient(config: PythonClinicalEntitiesRunnerConfig, onExit: () => void) {
    const startupTimeoutMs = envInteger(`${config.envPrefix}_STARTUP_TIMEOUT_MS`, 300_000);
    const requestTimeoutMs = envInteger(`${config.envPrefix}_REQUEST_TIMEOUT_MS`, config.defaultRequestTimeoutMs);
    const closeTimeoutMs = envInteger(`${config.envPrefix}_CLOSE_TIMEOUT_MS`, 2_000);
    const defaultPython = path.join(PROJECT_ROOT, config.venvDirectory, 'bin', 'python');
    const python = process.env[`${config.envPrefix}_PYTHON`]
        || (fs.existsSync(defaultPython) ? defaultPython : 'python3.12');
    const child = spawn(python, [path.join(SCRIPTS_DIRECTORY, config.runnerFile)], {
        cwd: PROJECT_ROOT,
        env: {
            ...process.env,
            HF_HUB_DISABLE_TELEMETRY: '1',
            TRANSFORMERS_NO_ADVISORY_WARNINGS: '1',
        },
        stdio: ['pipe', 'pipe', 'pipe'],
    });
    const stdout = readline.createInterface({ input: child.stdout });
    const stderr = readline.createInterface({ input: child.stderr });
    const pending = new Map<string, PendingRequest>();
    let stderrLines: string[] = [];
    let nextId = 0;

    const exited = new Promise<void>((resolve) => {
        child.once('exit', () => {
            stdout.close();
            stderr.close();
            resolve();
        });
    });

    const failAllPending = (error: Error) => {
        for (const request of pending.values()) {
            clearTimeout(request.timeout);
            request.reject(error);
        }
        pending.clear();
    };

    const ready = new Promise<void>((resolve, reject) => {
        const startupTimeout = setTimeout(() => {
            reject(new Error(formatRunnerFailure(
                `${config.runnerLabel} did not become ready within ${startupTimeoutMs}ms.`,
                stderrLines,
            )));
        }, startupTimeoutMs);

        stdout.on('line', (line) => {
            const message = parseMessage(line);
            if (!message) return;
            if (message.type === 'ready') {
                clearTimeout(startupTimeout);
                resolve();
                return;
            }
            if (message.type === 'startup_error') {
                clearTimeout(startupTimeout);
                reject(new Error(formatRunnerFailure(message.error, stderrLines)));
                return;
            }
            const request = message.id ? pending.get(message.id) : undefined;
            if (!message.id || !request) return;
            clearTimeout(request.timeout);
            pending.delete(message.id);
            if (message.error) {
                request.reject(new Error(message.error));
                return;
            }
            request.resolve({ schemaVersion: message.schemaVersion, entities: message.entities });
        });

        stderr.on('line', (line) => {
            stderrLines = [...stderrLines.slice(-39), line];
        });

        child.once('error', (error) => {
            clearTimeout(startupTimeout);
            reject(error);
        });

        child.once('exit', (code, signal) => {
            clearTimeout(startupTimeout);
            const error = new Error(formatRunnerFailure(
                `${config.runnerLabel} exited before readiness (code=${code ?? 'null'}, signal=${signal ?? 'null'}).`,
                stderrLines,
            ));
            reject(error);
            failAllPending(error);
            onExit();
        });
    });

    process.once('exit', () => {
        if (!child.killed) child.kill();
    });

    const client: RunnerClient = {
        async analyze(text: string) {
            await ready;
            const id = `${config.requestIdPrefix}-${++nextId}`;
            const payload = JSON.stringify({ id, text, ...config.requestFields() });
            return new Promise<unknown>((resolve, reject) => {
                const timeout = setTimeout(() => {
                    pending.delete(id);
                    reject(new Error(`${config.runnerLabel} timed out after ${requestTimeoutMs}ms.`));
                }, requestTimeoutMs);
                pending.set(id, { resolve, reject, timeout });
                child.stdin.write(`${payload}\n`);
            });
        },
        async close() {
            if (!child.stdin.destroyed) child.stdin.end();
            if (!child.killed && child.exitCode === null && child.signalCode === null) child.kill();
            await Promise.race([
                exited,
                new Promise<void>((resolve) => {
                    setTimeout(() => {
                        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
                        resolve();
                    }, closeTimeoutMs);
                }),
            ]);
            await exited;
        },
    };
    return { client, ready };
}

export function createPythonClinicalEntitiesRunnerAdapter(config: PythonClinicalEntitiesRunnerConfig) {
    let runnerPromise: Promise<RunnerClient> | null = null;

    const getRunnerClient = () => {
        if (!runnerPromise) {
            const started = startRunnerClient(config, () => { runnerPromise = null; });
            runnerPromise = started.ready.then(() => started.client).catch((error) => {
                runnerPromise = null;
                throw error;
            });
        }
        return runnerPromise;
    };

    return {
        name: config.adapterName,
        async run(entry: CorpusEntry) {
            const client = await getRunnerClient();
            return client.analyze(entry.inputText);
        },
        async dispose() {
            if (!runnerPromise) return;
            const client = await runnerPromise.catch(() => null);
            runnerPromise = null;
            client?.close();
        },
    };
}
