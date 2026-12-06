import 'server-only';
import { createHash } from 'node:crypto';
import { lstatSync } from 'node:fs';
import path from 'node:path';

export const SYNTHETIC_BENCH_RECOGNIZER_ENV = 'MEDIFLOW_E2E_SYNTHETIC_RECOGNIZER';
export const SYNTHETIC_BENCH_PORT = '3100';
export const SYNTHETIC_BENCH_NAMES = Object.freeze(['Bea Riva', 'Ada Sintetica', 'Ugo Lenti']);

type BenchEnvironment = Readonly<Record<string, string | undefined>>;
export type SyntheticBenchRecognizer = Readonly<{ kind: 'synthetic_bench' }>;
export type SyntheticBenchSpan = Readonly<{ type: 'person'; start: number; end: number; text: string; confidence: number }>;

const handles = new WeakSet<object>();
const EVIDENCE = createHash('sha256').update('mediflow.synthetic-bench-recognizer.v1').digest('hex');

function syntheticArchive(dataDirectory: string | undefined): boolean {
    if (!dataDirectory || !path.isAbsolute(dataDirectory)) return false;
    try { return lstatSync(path.join(dataDirectory, 'SYNTHETIC_ONLY')).isFile(); } catch { return false; }
}

/** The test recognizer exists only on the synthetic e2e bench: development server, bench port, bench flag, archive marked synthetic. */
export function syntheticBenchRecognizerAdmitted(env: BenchEnvironment = process.env): boolean {
    return env.NODE_ENV === 'development' && env[SYNTHETIC_BENCH_RECOGNIZER_ENV] === '1' && env.PORT === SYNTHETIC_BENCH_PORT
        && syntheticArchive(env.MEDIFLOW_DATA_DIR);
}

export function admitSyntheticBenchRecognizer(env: BenchEnvironment = process.env): SyntheticBenchRecognizer | null {
    if (!syntheticBenchRecognizerAdmitted(env)) return null;
    const handle: SyntheticBenchRecognizer = Object.freeze({ kind: 'synthetic_bench' });
    handles.add(handle);
    return handle;
}
export function isSyntheticBenchRecognizer(value: unknown): value is SyntheticBenchRecognizer {
    return !!value && typeof value === 'object' && handles.has(value);
}

export function createSyntheticBenchRunner(env: BenchEnvironment = process.env) {
    let closed = false;
    return Object.freeze({
        async extract(text: string): Promise<readonly SyntheticBenchSpan[]> {
            if (closed || !syntheticBenchRecognizerAdmitted(env) || typeof text !== 'string') throw new Error('local_redaction_failed');
            return SYNTHETIC_BENCH_NAMES.flatMap((name) => [...text.matchAll(new RegExp(name, 'gu'))].map((match) => Object.freeze({
                type: 'person' as const, start: match.index, end: match.index + name.length, text: name, confidence: 1 })));
        },
        async close() { closed = true; },
    });
}

/** Evidence for synthetic documents on the bench only; clinical text never passes this recognizer. */
export function syntheticBenchReadiness(dataClass: string, env: BenchEnvironment = process.env) {
    if (dataClass !== 'synthetic_nonclinical' || !syntheticBenchRecognizerAdmitted(env)) {
        throw new Error('redaction_evidence_denied');
    }
    return Object.freeze({ evidenceDigest: EVIDENCE, assertUnchanged() { if (!syntheticBenchRecognizerAdmitted(env)) throw new Error('readiness_changed'); } });
}
