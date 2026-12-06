import { evidenceHash, parseRedactionRuntimeIdentity, redactionIdentityDigest } from './ai-redaction-evidence';
import { REDACTION_RUNTIME_ADAPTER, REDACTION_RUNTIME_SCHEMA, REDACTION_RUNTIME_MODEL, REDACTION_RUNTIME_REVISION, REDACTION_WORKER_SHA256, REDACTION_RUNTIME_PACKAGES, REDACTION_RUNTIME_FILES } from './redaction-runtime-identity';

export function syntheticRedactionEvidence(paths: Readonly<{ corpusPath: string }> = { corpusPath: '/synthetic/corpus.json' }) {
    const generatedAt = '2026-09-12T00:00:00.000Z';
    const identity = { schema: String(REDACTION_RUNTIME_SCHEMA), adapter: String(REDACTION_RUNTIME_ADAPTER), model: String(REDACTION_RUNTIME_MODEL),
        revision: String(REDACTION_RUNTIME_REVISION), workerSha256: REDACTION_WORKER_SHA256, pythonSha256: 'a'.repeat(64),
        packages: { ...REDACTION_RUNTIME_PACKAGES } as Record<string, string>, files: { ...REDACTION_RUNTIME_FILES } as Record<string, string> };
    const corpus = [{ id: 'synthetic-critical-1', inputText: 'Email: fixture@example.invalid', gold: { redactedText: 'Email: {{EMAIL_1}}',
        entities: [{ type: 'email', text: 'fixture@example.invalid', critical: true }], forbiddenTokens: ['fixture@example.invalid'] } }];
    const benchmark = { generatedAt, schemaVersion: 'mediflow.redaction.v1', corpusPath: paths.corpusPath, corpusSize: 1,
        adapter: String(REDACTION_RUNTIME_ADAPTER), metrics: { contractValidRate: 1, entityRecall: 1, criticalRecall: 1, forbiddenLeakRate: 0,
            offsetIntegrityRate: 1, avgLatencyMs: 1, p95LatencyMs: 1, recallByType: { email: { goldCount: 1, matchedCount: 1, recall: 1,
                criticalGoldCount: 1, criticalMatchedCount: 1, criticalRecall: 1 } } },
        cases: [{ id: corpus[0].id, latencyMs: 1, contractValid: true, entityRecall: 1, criticalRecall: 1, forbiddenLeakCount: 0,
            leakedForbiddenTokens: [], missingEntities: [], offsetIntegrityRate: 1 }] };
    const corpusSha256 = evidenceHash(JSON.stringify(corpus));
    const validation = { schemaVersion: 'mediflow.redaction-runtime-validation.v1', generatedAt, corpusPath: paths.corpusPath,
        adapterModule: String(REDACTION_RUNTIME_ADAPTER), shadowReady: true, failures: [], benchmark,
        runtimeBinding: { identity, corpusSha256, benchmarkSha256: evidenceHash(JSON.stringify(benchmark)) } };
    const validationSha256 = evidenceHash(JSON.stringify(validation));
    const rollout = { generatedAt, lane: 'redaction', status: 'shadow-ready', currentState: 'shadow-ready', selectedModel: String(REDACTION_RUNTIME_MODEL),
        blockers: [], evidence: { fallbackWritten: true, licenseClear: true, owner: 'synthetic-review-owner', maxAgeDays: 30, reportGeneratedAt: generatedAt },
        runtimeBinding: { validationSha256, identityDigest: redactionIdentityDigest(parseRedactionRuntimeIdentity(identity)!) } };
    return { validation, validationSha256, corpus, corpusSha256, rollout, observed: identity, now: Date.parse(generatedAt) + 1000 };
}
