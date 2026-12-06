import assert from 'node:assert/strict';
import test from 'node:test';

const { officialProviderComposition, officialProviderConfiguration } = await import('./official-provider-dispatch.ts');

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
