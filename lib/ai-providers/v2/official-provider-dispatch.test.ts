import assert from 'node:assert/strict';
import test from 'node:test';

import * as dispatch from './official-provider-dispatch.ts';

const { officialProviderComposition, officialProviderConfiguration } = dispatch;

const call = (dataClass: 'synthetic_nonclinical' | 'redacted_clinical') => ({ provider: 'anthropic' as const, operation: 'dossier_step_entries' as const,
    dataClass, consentRef: 'consent.sintetico', redactionReceiptSha256: 'a'.repeat(64) });

test('il punto di invio rifiuta da sé una classe dei dati che la riga di qualifica non ammette', () => {
    assert.ok(officialProviderComposition(call('synthetic_nonclinical'), () => undefined));
    assert.equal(officialProviderComposition(call('redacted_clinical'), () => undefined), null);
});

test('chiave e workspace si leggono con le fonti iniettate, non dall’ambiente del processo', () => {
    for (const name of ['ANTHROPIC_API_KEY', 'MEDIFLOW_ANTHROPIC_KEY_SCOPE', 'MEDIFLOW_ANTHROPIC_WORKSPACE_ID']) delete process.env[name];
    const sources = (env: Record<string, string>) => ({ now: () => Date.now(), readEnv: (name: string) => env[name], fetch: async () => new Response('') });
    const key = 'sk-ant-api03-SYNTHETIC_SENTINEL_KEY_0123456789';
    const workspace = { MEDIFLOW_ANTHROPIC_KEY_SCOPE: 'workspace_scoped', MEDIFLOW_ANTHROPIC_WORKSPACE_ID: 'wrkspc_SyntheticWorkspace0123456789' };
    assert.equal(officialProviderConfiguration('anthropic', 'dossier_step_entries', sources({ ANTHROPIC_API_KEY: key, ...workspace })), 'ready');
    assert.equal(officialProviderConfiguration('anthropic', 'dossier_step_entries', sources({ ANTHROPIC_API_KEY: key })), 'configuration_incomplete');
    assert.equal(officialProviderConfiguration('anthropic', 'dossier_step_entries', sources({ ...workspace })), 'credential_missing');
    assert.equal(officialProviderConfiguration('anthropic', 'dossier_step_entries', sources({ ANTHROPIC_API_KEY: 'corta', ...workspace })), 'credential_missing');
    assert.equal(officialProviderConfiguration('openai', 'dossier_step_entries', sources({ ANTHROPIC_API_KEY: key })), 'credential_missing');
    assert.equal(officialProviderConfiguration('openai', 'dossier_step_entries', sources({ OPENAI_API_KEY: 'sk-proj-SYNTHETIC_OPENAI_SENTINEL_0123456789' })), 'ready');
});

test('il punto di invio esporta solo ciò che usano il confine e la sonda sintetica, e nulla di ciò che esporta restituisce la chiave', async () => {
    assert.deepEqual(Object.keys(dispatch).filter((key) => !['__esModule', 'default', 'module.exports'].includes(key)).sort(), ['ANTHROPIC_WORKSPACE_AUTHORITY_V1_SCHEMA', 'OFFICIAL_PROVIDER_IDS', 'executeOfficialProviderComposition',
        'isOfficialProviderTitle', 'officialProviderComposition', 'officialProviderConfiguration']);
    const env: Record<string, string> = { OPENAI_API_KEY: 'sk-proj-SYNTHETIC_OPENAI_SENTINEL_0123456789', ANTHROPIC_API_KEY: 'sk-ant-api03-SYNTHETIC_SENTINEL_KEY_0123456789',
        MEDIFLOW_ANTHROPIC_KEY_SCOPE: 'workspace_scoped', MEDIFLOW_ANTHROPIC_WORKSPACE_ID: 'wrkspc_SyntheticWorkspace0123456789' };
    const seen = new Set<unknown>();
    const leaks: string[] = [];
    const scan = (value: unknown, where: string) => {
        if (typeof value === 'string') { if (value.includes('SYNTHETIC_OPENAI_SENTINEL') || value.includes('SYNTHETIC_SENTINEL_KEY')) leaks.push(where); return; }
        if ((typeof value !== 'object' && typeof value !== 'function') || value === null || seen.has(value)) return;
        seen.add(value);
        for (const key of Reflect.ownKeys(value)) {
            const descriptor = Object.getOwnPropertyDescriptor(value, key);
            if (descriptor && 'value' in descriptor) scan(descriptor.value, `${where}.${String(key)}`);
        }
        if (value instanceof Error) { scan(value.message, `${where}.message`); scan(value.cause, `${where}.cause`); }
    };
    for (const provider of ['openai', 'anthropic'] as const) {
        const sources = Object.freeze({ now: () => Date.now(), readEnv: (name: string) => env[name], fetch: async () => new Response('{}', { status: 500 }) });
        scan(dispatch.officialProviderConfiguration(provider, 'dossier_step_entries', sources), `${provider}.configuration`);
        const composition = dispatch.officialProviderComposition({ ...call('synthetic_nonclinical'), provider }, (name) => env[name]);
        assert.ok(composition);
        scan(composition, `${provider}.composition`);
        await dispatch.executeOfficialProviderComposition(composition, sources, 'Testo sintetico.').then((result) => scan(result, `${provider}.result`),
            (error: unknown) => scan(error, `${provider}.error`));
    }
    assert.deepEqual(leaks, []);
});
