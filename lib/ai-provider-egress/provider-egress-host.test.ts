import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { SYNTHETIC_BENCH_PORT, SYNTHETIC_BENCH_RECOGNIZER_ENV, syntheticBenchReadiness } from '../ai-preparation/synthetic-bench-recognizer.ts';
import * as host from './provider-egress-host.ts';
import { providerEgressReadiness } from './provider-egress-readiness.ts';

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

const TERMS = Object.freeze({ functionId: 'dossier_step_entries' as const, provider: 'anthropic' as const, model: 'claude-opus-5-5',
    dataClass: 'synthetic_nonclinical' as const, payloadSha256: 'a'.repeat(64), payloadBytes: 10 });
const FORGED: unknown[] = [undefined, null, {}, Object.freeze(Object.create(null)), 'sessione',
    { id: 'sessione-a', userId: 'utente-a', role: 'admin', authChannel: 'web', expiresAt: Date.now() + 60_000 },
    { session: { id: 'sessione-a', userId: 'utente-a' }, body: {}, proof: {} }];
const consentMissing = (error: unknown) => (error as { code?: unknown }).code === 'consent_missing';

test('l’host esporta solo le operazioni delle rotte: nessuna consegna il confine o il registro dei consensi', () => {
    assert.deepEqual(Object.keys(host).filter((key) => !['__esModule', 'default', 'module.exports'].includes(key)).sort(), ['discloseProviderEgress', 'providerCredentialConfigured', 'providerEgressRedactionConfiguration',
        'sendConfirmedProviderEgress', 'withdrawProviderEgress']);
});

test('aprire e confermare un consenso chiede la prova di sessione rilasciata dalla guardia delle rotte, non un oggetto costruito a mano', async () => {
    const realFetch = globalThis.fetch;
    let fetches = 0;
    globalThis.fetch = (async () => { fetches += 1; return new Response('{}', { status: 500 }); }) as typeof fetch;
    try {
        const operations = host as unknown as Record<string, (...args: unknown[]) => unknown>;
        for (const [index, proof] of FORGED.entries()) {
            assert.throws(() => operations.discloseProviderEgress(proof, TERMS), consentMissing, `falso ${index}`);
            await assert.rejects(Promise.resolve().then(() => operations.sendConfirmedProviderEgress(proof,
                { consentId: 'consenso', revision: 'revisione', prepared: {}, provider: 'anthropic' })), consentMissing, `falso ${index}`);
        }
    } finally { globalThis.fetch = realFetch; }
    assert.equal(fetches, 0);
});
