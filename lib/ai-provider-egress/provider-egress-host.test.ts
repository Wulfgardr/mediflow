import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { SYNTHETIC_BENCH_PORT, SYNTHETIC_BENCH_RECOGNIZER_ENV, syntheticBenchReadiness } from '../ai-preparation/synthetic-bench-recognizer.ts';
import { providerEgressReadiness } from './provider-egress-host.ts';

const root = mkdtempSync(path.join(os.tmpdir(), 'mediflow-provider-egress-host-'));
const saved = { ...process.env };
after(() => {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
    rmSync(root, { recursive: true, force: true });
});
const marked = path.join(root, 'banco');
mkdirSync(marked);
writeFileSync(path.join(marked, 'SYNTHETIC_ONLY'), 'Banco e2e sintetico\n');
Object.assign(process.env, { NODE_ENV: 'development', [SYNTHETIC_BENCH_RECOGNIZER_ENV]: '1', PORT: SYNTHETIC_BENCH_PORT, MEDIFLOW_DATA_DIR: marked });

test('con il banco ammesso l’evidenza del banco vale solo per le preparazioni fatte dal riconoscitore del banco', () => {
    const bench = syntheticBenchReadiness('synthetic_nonclinical');
    assert.equal(providerEgressReadiness({ observed: null, recognizer: 'synthetic_bench', dataClass: 'synthetic_nonclinical' }).evidenceDigest, bench.evidenceDigest);
    for (const dataClass of ['synthetic_nonclinical', 'redacted_clinical'] as const) {
        assert.throws(() => providerEgressReadiness({ observed: null, recognizer: 'installed', dataClass }), dataClass);
    }
    assert.throws(() => providerEgressReadiness({ observed: null, recognizer: 'synthetic_bench', dataClass: 'redacted_clinical' }), /redaction_evidence_denied/u);
});
