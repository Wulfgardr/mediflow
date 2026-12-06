void import.meta.url;
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { mockOrdinaryModule } from '../chatgpt-execution/ordinary-module.test-support.ts';
import {
    REDACTION_RUNTIME_ADAPTER, REDACTION_RUNTIME_FILES, REDACTION_RUNTIME_MODEL, REDACTION_RUNTIME_PACKAGES,
    REDACTION_RUNTIME_REVISION, REDACTION_RUNTIME_SCHEMA, REDACTION_WORKER_SHA256,
} from '../redaction-runtime-identity.ts';

const FICTIONAL_NAME = 'Bea Riva';
const QUALIFIED = Object.freeze({ schema: REDACTION_RUNTIME_SCHEMA, adapter: REDACTION_RUNTIME_ADAPTER, model: REDACTION_RUNTIME_MODEL,
    revision: REDACTION_RUNTIME_REVISION, workerSha256: REDACTION_WORKER_SHA256, pythonSha256: 'a'.repeat(64),
    packages: REDACTION_RUNTIME_PACKAGES, files: REDACTION_RUNTIME_FILES });
mockOrdinaryModule(import.meta.url, '../gliner-redaction-runner', { namedExports: {
    readGlinerRuntimeObservation: () => QUALIFIED,
    createGlinerRedactionRunner: () => ({
        async extract(text: string) {
            return [...text.matchAll(new RegExp(FICTIONAL_NAME, 'gu'))].map((match) => ({
                type: 'person', start: match.index, end: match.index + FICTIONAL_NAME.length, text: FICTIONAL_NAME, confidence: 1 }));
        },
        async close() {},
    }),
} });

const { createProviderEgressBoundary } = await import('./provider-egress-boundary.ts');
const { createProviderEgressConsentRegistry } = await import('./provider-egress-consent.ts');
const settingsModule = await import('./provider-egress-settings.ts');
const { appendProviderEgressAudit } = await import('../ai-egress-audit.ts');
const { prepareDossierStepEntriesForProvider, runDossierStepEntriesWithProvider } = await import('../ai-providers/fabric/dossier-step-entries-provider-operation.ts');
const { fixtureStepMap, withStepText } = await import('../domain/documents/fixtures/dossier-step-entries-fixture.ts');

const root = mkdtempSync(path.join(os.tmpdir(), 'mediflow-provider-qualification-'));
const previous = process.env.MEDIFLOW_DATA_DIR;
process.env.MEDIFLOW_DATA_DIR = root;
after(() => {
    if (previous === undefined) delete process.env.MEDIFLOW_DATA_DIR; else process.env.MEDIFLOW_DATA_DIR = previous;
    rmSync(root, { recursive: true, force: true });
});
const ENV: Record<string, string> = { ANTHROPIC_API_KEY: 'sk-ant-api03-SYNTHETIC_SENTINEL_KEY_0123456789',
    OPENAI_API_KEY: 'sk-proj-SYNTHETIC_OPENAI_SENTINEL_0123456789', MEDIFLOW_ANTHROPIC_KEY_SCOPE: 'workspace_scoped',
    MEDIFLOW_ANTHROPIC_WORKSPACE_ID: 'wrkspc_SyntheticWorkspace0123456789' };
const configuration = { pythonExecutable: '/synthetic/python', workerPath: '/synthetic/worker', modelDirectory: '/synthetic/model' };

test('con le righe di qualifica del repository un modello senza misura non riceve testo clinico, anche con funzione accesa e dichiarazione', async () => {
    for (const [provider, model] of [['openai', 'gpt-6.2-astra'], ['anthropic', 'claude-opus-5-5']] as const) {
        let settings = settingsModule.applyProviderEgressSettingsChange(settingsModule.defaultProviderEgressSettings(),
            { kind: 'function', functionId: 'dossier_step_entries', provider, enabled: true });
        settings = settingsModule.applyProviderEgressSettingsChange(settings, { kind: 'declare', legalBasis: 'Base giuridica sintetica',
            processorAgreement: 'Accordo sintetico', retention: 'Ritenzione sintetica', declaredAt: '2026-12-06T10:00:00.000Z' });
        const calls: string[] = [];
        const consents = createProviderEgressConsentRegistry();
        const boundary = createProviderEgressBoundary({
            readSettings: async () => settings,
            readReadiness: () => ({ evidenceDigest: 'e'.repeat(64), assertUnchanged() {} }),
            appendAudit: (record) => appendProviderEgressAudit(record),
            consents,
            sources: { now: () => Date.now(), readEnv: (name: string) => ENV[name], fetch: async (url: string) => { calls.push(url); return new Response('{}'); } },
        });
        const base = fixtureStepMap('referto-endocrinologia');
        const map = withStepText(base, 1, 1, `Referto sintetico per ${FICTIONAL_NAME}.`);
        const ready = await prepareDossierStepEntriesForProvider({ map, currentSourceSha256: map.sourceSha256 }, { configuration });
        assert.equal(ready.kind, 'prepared');
        if (ready.kind !== 'prepared') return;
        assert.equal(ready.dataClass, 'redacted_clinical');
        const disclosure = consents.disclose({ sessionRef: 'session_synthetic', functionId: 'dossier_step_entries', provider, model,
            dataClass: ready.dataClass, payloadSha256: ready.preview.payloadSha256, payloadBytes: ready.preview.payloadBytes });
        consents.grant(disclosure.consentId, disclosure.revision, 'session_synthetic');
        const outcome = await runDossierStepEntriesWithProvider(ready, { boundary, provider, consentId: disclosure.consentId, sessionRef: 'session_synthetic' });
        assert.deepEqual(outcome, { kind: 'denied', code: 'model_unqualified' }, provider);
        assert.deepEqual(calls, []);
        await ready.close();
    }
});
